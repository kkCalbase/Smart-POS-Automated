import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { desc, eq, sql } from "drizzle-orm";
import { branches, customerLedger, customers, refunds, sales, users, type Tx } from "@kyapta/db";
import type { RequestContext } from "../common/context.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { IdempotencyService } from "../tenancy/idempotency.service.js";
import { NumberingService } from "../tenancy/numbering.service.js";
import { ShiftsService } from "../shifts/shifts.service.js";
import { claimPromptPayment, refuseCodeUsedElsewhere } from "../mpesa/claims.js";
import { kes, lockCustomer, postToAccount } from "./ledger.js";

export interface CustomerInput {
  name: string;
  phone: string | null;
  kraPin: string | null;
  notes: string | null;
  creditLimitCents?: number;
  isActive?: boolean;
}

export interface PaymentInput {
  branchId: string;
  method: "CASH" | "MPESA" | "CARD";
  amountCents: number;
  reference: string | null;
  mpesaRequestId: string | null;
  note: string | null;
}


const AGING = sql`
  with charges as (
    select l.customer_id, l.created_at, l.amount_cents,
           coalesce(sum(l.amount_cents) over (partition by l.customer_id order by l.created_at desc, l.id desc
                    rows between unbounded preceding and 1 preceding), 0) as newer
      from customer_ledger l where l.amount_cents > 0
  ), owed as (
    select ch.customer_id, ch.created_at,
           least(ch.amount_cents, greatest(0, c.balance_cents - ch.newer)) as cents
      from charges ch join customers c on c.id = ch.customer_id
     where c.balance_cents > 0
  )
  select customer_id,
         coalesce(sum(cents) filter (where created_at >= now() - interval '30 days'), 0) as d0_30,
         coalesce(sum(cents) filter (where created_at <  now() - interval '30 days' and created_at >= now() - interval '60 days'), 0) as d31_60,
         coalesce(sum(cents) filter (where created_at <  now() - interval '60 days' and created_at >= now() - interval '90 days'), 0) as d61_90,
         coalesce(sum(cents) filter (where created_at <  now() - interval '90 days'), 0) as d90_plus,
         min(created_at) filter (where cents > 0) as oldest_unpaid
    from owed group by customer_id`;

const n = (v: unknown) => Number(v ?? 0);


@Injectable()
export class CustomersService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(ShiftsService) private readonly shifts: ShiftsService,
  ) {}

  list(ctx: RequestContext, q: { search?: string; owing?: boolean }) {
    return this.tdb.run(ctx, async (tx) => {
      const term = q.search?.trim() ?? "";
      const digits = term.replace(/\D/g, "").replace(/^0/, "");
      const res = await tx.execute(sql`
        with aging as (${AGING})
        select c.id, c.name, c.phone, c.kra_pin, c.credit_limit_cents, c.balance_cents, c.is_active,
               a.d0_30, a.d31_60, a.d61_90, a.d90_plus, a.oldest_unpaid,
               (select max(l.created_at) from customer_ledger l where l.customer_id = c.id) as last_activity
          from customers c left join aging a on a.customer_id = c.id
         where (${term} = '' or c.name ilike ${"%" + term + "%"} or (${digits.length >= 3} and c.phone like ${"%" + digits + "%"}))
           and (${!q.owing} or c.balance_cents > 0)
         order by (c.balance_cents > 0) desc, c.balance_cents desc, lower(c.name)
         limit 300`);
      const list = (res.rows as Record<string, unknown>[]).map(row);
      const [t] = (await tx.execute(sql`
        with aging as (${AGING})
        select coalesce(sum(c.balance_cents) filter (where c.balance_cents > 0), 0) as owed,
               count(*) filter (where c.balance_cents > 0) as owing,
               (select coalesce(sum(d61_90 + d90_plus), 0) from aging) as over60
          from customers c`)).rows as Record<string, unknown>[];
      return { customers: list, totals: { owedCents: n(t!.owed), customersOwing: n(t!.owing), over60Cents: n(t!.over60) } };
    });
  }

  /** One customer, their debt by age, and their statement with a running balance. */
  get(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, (tx) => this.detail(tx, id));
  }

  create(ctx: RequestContext, input: CustomerInput) {
    if ((input.creditLimitCents ?? 0) > 0 && !ctx.permissions.has("customers.credit")) {
      throw new ForbiddenException("Only a manager can give credit");
    }
    return this.tdb.run(ctx, async (tx) => {
      await this.phoneFree(tx, input.phone, null);
      const [c] = await tx.insert(customers).values({
        tenantId: ctx.tenantId, name: input.name, phone: input.phone, kraPin: input.kraPin, notes: input.notes,
        creditLimitCents: input.creditLimitCents ?? 0, createdBy: ctx.userId,
      }).returning();
      await this.audit.record(tx, ctx, {
        action: "customer.create", entityType: "customer", entityId: c!.id,
        after: { name: c!.name, phone: c!.phone, creditLimitCents: c!.creditLimitCents },
      });
      return this.detail(tx, c!.id);
    });
  }

  update(ctx: RequestContext, id: string, input: Partial<CustomerInput>) {
    return this.tdb.run(ctx, async (tx) => {
      const old = await lockCustomer(tx, id);
      if (input.creditLimitCents !== undefined && input.creditLimitCents !== old.creditLimitCents && !ctx.permissions.has("customers.credit")) {
        throw new ForbiddenException("Only a manager can change a credit limit");
      }
      if (input.phone !== undefined) await this.phoneFree(tx, input.phone, id);
      const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
      await tx.update(customers).set({ ...changes, updatedAt: new Date() }).where(eq(customers.id, id));
      const pick = (o: Record<string, unknown>) => Object.fromEntries(Object.keys(changes).map((k) => [k, o[k]]));
      await this.audit.record(tx, ctx, {
        action: "customer.update", entityType: "customer", entityId: id,
        before: pick(old as unknown as Record<string, unknown>), after: changes,
      });
      return this.detail(tx, id);
    });
  }

  /** Money paid off an account. Idempotent: a double tap records one payment. */
  async receivePayment(ctx: RequestContext, key: string | undefined, id: string, input: PaymentInput) {
    const { value } = await this.idem.run(ctx, key, { id, ...input }, async (tx) => {
      const c = await lockCustomer(tx, id);
      const [branch] = await tx.select({ id: branches.id, code: branches.code }).from(branches).where(eq(branches.id, input.branchId));
      if (!branch) throw new NotFoundException("Branch not found");
      const refuse = (path: string, message: string) => new BadRequestException({ message, issues: [{ path, message }] });
      if (c.balanceCents <= 0) throw refuse("amountCents", `${c.name} owes nothing`);
      if (input.amountCents > c.balanceCents) {
        throw refuse("amountCents", `${c.name} owes only ${kes(c.balanceCents)}`);
      }

      let shiftId: string | null = null;
      let reference = input.reference;
      if (input.method === "CASH") {
        shiftId = await this.shifts.requireOpenShift(tx, ctx, branch.id); // the cash goes into this drawer
      } else if (input.method === "MPESA" && input.mpesaRequestId) {
        reference = await claimPromptPayment(tx, { requestId: input.mpesaRequestId, branchId: branch.id, amountCents: input.amountCents });
      } else if (input.method === "MPESA") {
        await refuseCodeUsedElsewhere(tx, reference!, "account");
      }

      const number = await this.numbering.next(tx, branch.code, "PAYMENT");
      const posted = await postToAccount(tx, ctx, {
        customerId: id, branchId: branch.id, kind: "PAYMENT", amountCents: -input.amountCents, number,
        method: input.method, reference, mpesaRequestId: input.method === "MPESA" ? input.mpesaRequestId : null,
        shiftId, note: input.note,
      });
      await this.audit.record(tx, ctx, {
        action: "customer.payment", entityType: "customer", entityId: id,
        after: { number, amountCents: input.amountCents, method: input.method, reference, balanceAfterCents: posted.balanceAfter },
      });
      return { entryId: posted.id };
    });
    return this.tdb.run(ctx, (tx) => this.receipt(tx, value.entryId));
  }

  /** A manager's correction: a debt from the old book (+), or one written off (−). */
  adjust(ctx: RequestContext, id: string, input: { branchId: string; amountCents: number; reason: string }) {
    return this.tdb.run(ctx, async (tx) => {
      const c = await lockCustomer(tx, id);
      const [branch] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId));
      if (!branch) throw new NotFoundException("Branch not found");
      const posted = await postToAccount(tx, ctx, {
        customerId: id, branchId: branch.id, kind: "ADJUSTMENT", amountCents: input.amountCents, note: input.reason,
      });
      await this.audit.record(tx, ctx, {
        action: "customer.adjust", entityType: "customer", entityId: id,
        before: { balanceCents: c.balanceCents }, after: { balanceCents: posted.balanceAfter, amountCents: input.amountCents },
        reason: input.reason,
      });
      return this.detail(tx, id);
    });
  }

  // inside

  private async detail(tx: Tx, id: string) {
    const res = await tx.execute(sql`
      with aging as (${AGING})
      select c.id, c.name, c.phone, c.kra_pin, c.credit_limit_cents, c.balance_cents, c.is_active,
             a.d0_30, a.d31_60, a.d61_90, a.d90_plus, a.oldest_unpaid,
             (select max(l.created_at) from customer_ledger l where l.customer_id = c.id) as last_activity,
             c.notes, c.created_at
        from customers c left join aging a on a.customer_id = c.id
       where c.id = ${id}`);
    const r = (res.rows as Record<string, unknown>[])[0];
    if (!r) throw new NotFoundException("Customer not found");
    const entries = await tx.select({
      id: customerLedger.id, kind: customerLedger.kind, amountCents: customerLedger.amountCents,
      balanceAfterCents: customerLedger.balanceAfter, number: customerLedger.number, method: customerLedger.method,
      reference: sql<string | null>`coalesce(customer_ledger.reference, (select m.receipt_number from mpesa_requests m where m.id = customer_ledger.mpesa_request_id))`,
      note: customerLedger.note, saleId: customerLedger.saleId, saleNumber: sales.number,
      refundNumber: refunds.number, branch: branches.code, by: users.fullName, createdAt: customerLedger.createdAt,
    }).from(customerLedger)
      .innerJoin(branches, eq(branches.id, customerLedger.branchId))
      .leftJoin(sales, eq(sales.id, customerLedger.saleId))
      .leftJoin(refunds, eq(refunds.id, customerLedger.refundId))
      .leftJoin(users, eq(users.id, customerLedger.createdBy))
      .where(eq(customerLedger.customerId, id))
      .orderBy(desc(customerLedger.createdAt), desc(customerLedger.id))
      .limit(500);
    return {
      ...row(r),
      notes: (r.notes as string | null) ?? null,
      createdAt: new Date(r.created_at as string).toISOString(),
      // oldest first, as a statement reads
      statement: entries.reverse().map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    };
  }

  /** A payment, laid out for its printed receipt. */
  private async receipt(tx: Tx, entryId: string) {
    const [p] = await tx.select({
      id: customerLedger.id, number: customerLedger.number, method: customerLedger.method,
      reference: sql<string | null>`coalesce(customer_ledger.reference, (select m.receipt_number from mpesa_requests m where m.id = customer_ledger.mpesa_request_id))`,
      amountCents: sql<number>`-${customerLedger.amountCents}`.mapWith(Number), balanceAfterCents: customerLedger.balanceAfter,
      customerId: customers.id, customerName: customers.name, branchName: branches.name,
      receivedBy: users.fullName, note: customerLedger.note, createdAt: customerLedger.createdAt,
    }).from(customerLedger)
      .innerJoin(customers, eq(customers.id, customerLedger.customerId))
      .innerJoin(branches, eq(branches.id, customerLedger.branchId))
      .leftJoin(users, eq(users.id, customerLedger.createdBy))
      .where(eq(customerLedger.id, entryId));
    if (!p) throw new NotFoundException("Payment not found");
    return { ...p, createdAt: p.createdAt.toISOString() };
  }

  /** Two customers cannot share a phone number: it is how the till finds them. */
  private async phoneFree(tx: Tx, phone: string | null | undefined, exceptId: string | null) {
    if (!phone) return;
    const [other] = await tx.select({ id: customers.id, name: customers.name }).from(customers).where(eq(customers.phone, phone));
    if (other && other.id !== exceptId) {
      throw new ConflictException({
        message: `${other.name} already has this phone number`,
        issues: [{ path: "phone", message: `Already used by ${other.name}` }],
      });
    }
  }
}

/** A customer row as the screens see it. */
function row(r: Record<string, unknown>) {
  const balance = n(r.balance_cents);
  const limit = n(r.credit_limit_cents);
  return {
    id: r.id as string,
    name: r.name as string,
    phone: (r.phone as string | null) ?? null,
    kraPin: (r.kra_pin as string | null) ?? null,
    creditLimitCents: limit,
    balanceCents: balance,
    /** what they can still take on account */
    availableCents: r.is_active ? Math.max(0, limit - balance) : 0,
    isActive: Boolean(r.is_active),
    aging: { d0_30: n(r.d0_30), d31_60: n(r.d31_60), d61_90: n(r.d61_90), d90Plus: n(r.d90_plus) },
    oldestUnpaidAt: r.oldest_unpaid ? new Date(r.oldest_unpaid as string).toISOString() : null,
    lastActivityAt: r.last_activity ? new Date(r.last_activity as string).toISOString() : null,
  };
}