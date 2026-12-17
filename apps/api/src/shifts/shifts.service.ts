import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
} from "@nestjs/common";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { branches, customerLedger, refunds, salePayments, sales, shiftCashMovements, shifts, users, type Tx } from "@kyapta/db";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import type { RequestContext } from "../common/context.js";

const TIME_ZONE = "Africa/Nairobi";
/** Kenyan notes, in shillings, as counted in the drawer. */
export const NOTES = [1000, 500, 200, 100, 50] as const;

export type MovementKind = "PAY_IN" | "PAY_OUT" | "DROP";

export interface Denominations {
  notes: Partial<Record<"1000" | "500" | "200" | "100" | "50", number>>;
  coinsCents: number;
}

export interface ShiftReport {
  id: string;
  branchId: string;
  branchName: string;
  cashierId: string;
  cashier: string | null;
  status: "OPEN" | "CLOSED";
  openedAt: string;
  closedAt: string | null;
  closedBy: string | null;
  openingFloatCents: number;
  sales: {
    count: number; voided: number; totalCents: number; taxCents: number; discountCents: number;
    byMethod: { CASH: number; MPESA: number; CARD: number; ACCOUNT: number };
  };
  movements: { kind: MovementKind; amountCents: number; reason: string; user: string | null; createdAt: string }[];
  payInsCents: number;
  payOutsCents: number;
  dropsCents: number;
  /** cash refunds paid out of this drawer (Feature 7) */
  refundsCount: number;
  refundsCents: number;
  /** cash customers paid off their accounts into this drawer (Feature 11) */
  accountPaymentsCount: number;
  accountPaymentsCents: number;
  expectedCashCents: number;
  countedCashCents: number | null;
  varianceCents: number | null;
  denominations: Denominations | null;
  closeNote: string | null;
}

@Injectable()
export class ShiftsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** The caller's open shift (and a live summary), or null. */
  current(ctx: RequestContext) {
    return this.tdb.run(ctx, async (tx) => {
      const [s] = await tx.select({ id: shifts.id }).from(shifts)
        .where(and(eq(shifts.cashierId, ctx.userId), eq(shifts.status, "OPEN")));
      return s ? this.view(ctx, await this.report(tx, s.id)) : null;
    });
  }

  /** Runs inside the idempotency transaction. */
  async open(tx: Tx, ctx: RequestContext, branchId: string, openingFloatCents: number) {
    const [b] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId));
    if (!b) throw new NotFoundException("Branch not found");
    const [mine] = await tx.select({ id: shifts.id }).from(shifts)
      .where(and(eq(shifts.cashierId, ctx.userId), eq(shifts.status, "OPEN")));
    if (mine) throw new ConflictException("You already have an open shift. Close it before opening another.");
    const [s] = await tx.insert(shifts).values({
      tenantId: ctx.tenantId, branchId, cashierId: ctx.userId, openingFloatCents,
    }).returning({ id: shifts.id });
    await this.audit.record(tx, ctx, {
      action: "shift.open", entityType: "shift", entityId: s!.id, after: { branchId, openingFloatCents },
    });
    return this.view(ctx, await this.report(tx, s!.id));
  }

  /** Cash put in or taken out of the drawer, with a reason. Runs inside the idempotency transaction. */
  async addMovement(tx: Tx, ctx: RequestContext, shiftId: string, kind: MovementKind, amountCents: number, reason: string) {
    const shift = await this.lockOpen(tx, ctx, shiftId);
    if (kind === "PAY_OUT" && !ctx.permissions.has("finance.expense")) {
      throw new ForbiddenException("Paying out from the drawer needs a manager (finance.expense)");
    }
    if (kind !== "PAY_IN") {
      const r = await this.report(tx, shift.id);
      if (amountCents > r.expectedCashCents) {
        throw new BadRequestException({
          message: "That is more cash than the drawer should hold",
          issues: [{ path: "amountCents", message: "More than the cash in the drawer" }],
        });
      }
    }
    await tx.insert(shiftCashMovements).values({ tenantId: ctx.tenantId, shiftId, kind, amountCents, reason, userId: ctx.userId });
    await this.audit.record(tx, ctx, {
      action: "shift.cash_movement", entityType: "shift", entityId: shiftId, after: { kind, amountCents }, reason,
    });
    return this.view(ctx, await this.report(tx, shiftId));
  }

  /** Count the drawer and close. Runs inside the idempotency transaction. */
  async close(tx: Tx, ctx: RequestContext, shiftId: string, input: {
    countedCashCents: number; denominations: Denominations | null; note: string | null;
  }) {
    const shift = await this.lockOpen(tx, ctx, shiftId);
    if (input.denominations) {
      const fromNotes = NOTES.reduce((s, n) => s + (input.denominations!.notes[String(n) as "1000"] ?? 0) * n * 100, 0);
      if (fromNotes + input.denominations.coinsCents !== input.countedCashCents) {
        throw new BadRequestException({
          message: "The notes and coins do not add up to the counted total",
          issues: [{ path: "denominations", message: "Recount the notes and coins" }],
        });
      }
    }
    const r = await this.report(tx, shift.id);
    const variance = input.countedCashCents - r.expectedCashCents;
    const closedAt = new Date();
    const [closer] = await tx.select({ name: users.fullName }).from(users).where(eq(users.id, ctx.userId));
    const frozen: ShiftReport = {
      ...r, status: "CLOSED", closedAt: closedAt.toISOString(), closedBy: closer?.name ?? null,
      countedCashCents: input.countedCashCents, varianceCents: variance,
      denominations: input.denominations, closeNote: input.note,
    };
    await tx.update(shifts).set({
      status: "CLOSED", closedAt, closedBy: ctx.userId, expectedCashCents: r.expectedCashCents,
      countedCashCents: input.countedCashCents, varianceCents: variance,
      denominations: input.denominations, closeNote: input.note, report: frozen,
    }).where(eq(shifts.id, shift.id));
    await this.audit.record(tx, ctx, {
      action: "shift.close", entityType: "shift", entityId: shift.id,
      after: { expectedCashCents: r.expectedCashCents, countedCashCents: input.countedCashCents, varianceCents: variance },
      reason: input.note,
    });
    return frozen;
  }

  /** Shifts at a branch on a day, for managers (reports.view). */
  list(ctx: RequestContext, branchId: string, date: string | undefined) {
    return this.tdb.run(ctx, async (tx) => {
      const day = date ?? new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
      const rows = await tx.select({
        id: shifts.id, status: shifts.status, cashier: users.fullName, openedAt: shifts.openedAt, closedAt: shifts.closedAt,
        openingFloatCents: shifts.openingFloatCents, expectedCashCents: shifts.expectedCashCents,
        countedCashCents: shifts.countedCashCents, varianceCents: shifts.varianceCents,
        salesCount: sql<number>`(select count(*) from sales s where s.shift_id = ${shifts.id} and s.status = 'COMPLETED')`.mapWith(Number),
      }).from(shifts).leftJoin(users, eq(users.id, shifts.cashierId))
        .where(and(eq(shifts.branchId, branchId), sql`(${shifts.openedAt} at time zone ${TIME_ZONE})::date = ${day}::date`))
        .orderBy(desc(shifts.openedAt));
      return {
        date: day,
        items: rows.map((r) => ({ ...r, openedAt: r.openedAt.toISOString(), closedAt: r.closedAt?.toISOString() ?? null })),
      };
    });
  }

  get(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, async (tx) => this.view(ctx, await this.report(tx, id)));
  }
  async requireOpenShift(tx: Tx, ctx: RequestContext, branchId: string): Promise<string> {
    const [s] = await tx.select({ id: shifts.id, branchId: shifts.branchId }).from(shifts)
      .where(and(eq(shifts.cashierId, ctx.userId), eq(shifts.status, "OPEN"))).for("share");
    if (!s) throw new ConflictException({ code: "NO_OPEN_SHIFT", message: "Open a shift before selling" });
    if (s.branchId !== branchId) {
      throw new ConflictException({ code: "NO_OPEN_SHIFT", message: "Your open shift is at another branch. Close it there first." });
    }
    return s.id;
  }

  /** What the drawer should hold right now: refunds check this before paying out cash. */
  async expectedCash(tx: Tx, shiftId: string): Promise<number> {
    return (await this.report(tx, shiftId)).expectedCashCents;
  }

  // helpers

  private async lockOpen(tx: Tx, ctx: RequestContext, id: string) {
    const [s] = await tx.select({ id: shifts.id, status: shifts.status, cashierId: shifts.cashierId })
      .from(shifts).where(eq(shifts.id, id)).for("update");
    if (!s || !this.mayAccess(ctx, s.cashierId)) throw new NotFoundException("Shift not found");
    if (s.status !== "OPEN") throw new ConflictException("This shift is already closed");
    return s;
  }

  private mayAccess(ctx: RequestContext, cashierId: string) {
    return cashierId === ctx.userId || ctx.permissions.has("reports.view");
  }

  /** The cashier counting their own open shift does not see what the system expects. */
  private view(ctx: RequestContext, r: ShiftReport) {
    if (!this.mayAccess(ctx, r.cashierId)) throw new NotFoundException("Shift not found");
    const blind = r.status === "OPEN" && !ctx.permissions.has("reports.view");
    if (!blind) return { ...r, blind: false };
    const { expectedCashCents: _e, payInsCents: _i, payOutsCents: _o, dropsCents: _d, refundsCents: _r, accountPaymentsCents: _a, ...rest } = r;
    return { ...rest, sales: { count: r.sales.count, voided: r.sales.voided }, blind: true };
  }

  /** The shift's figures: frozen if closed, worked out from the sales if open. */
  private async report(tx: Tx, id: string): Promise<ShiftReport> {
    const [s] = await tx.select({
      id: shifts.id, branchId: shifts.branchId, branchName: branches.name, cashierId: shifts.cashierId,
      cashier: users.fullName, status: shifts.status, openedAt: shifts.openedAt,
      openingFloatCents: shifts.openingFloatCents, report: shifts.report,
    }).from(shifts)
      .innerJoin(branches, eq(branches.id, shifts.branchId))
      .leftJoin(users, eq(users.id, shifts.cashierId))
      .where(eq(shifts.id, id));
    if (!s) throw new NotFoundException("Shift not found");
    if (s.status === "CLOSED") return s.report as ShiftReport;

    const done = and(eq(sales.shiftId, id), eq(sales.status, "COMPLETED"));
    const [agg] = await tx.select({
      count: sql<number>`count(*) filter (where ${sales.status} = 'COMPLETED')`.mapWith(Number),
      voided: sql<number>`count(*) filter (where ${sales.status} = 'VOIDED')`.mapWith(Number),
      totalCents: sql<number>`coalesce(sum(${sales.amountDueCents}) filter (where ${sales.status} = 'COMPLETED'), 0)`.mapWith(Number),
      taxCents: sql<number>`coalesce(sum(${sales.taxCents}) filter (where ${sales.status} = 'COMPLETED'), 0)`.mapWith(Number),
      discountCents: sql<number>`coalesce(sum(${sales.discountCents}) filter (where ${sales.status} = 'COMPLETED'), 0)`.mapWith(Number),
      changeCents: sql<number>`coalesce(sum(${sales.changeCents}) filter (where ${sales.status} = 'COMPLETED'), 0)`.mapWith(Number),
    }).from(sales).where(eq(sales.shiftId, id));
    const paid = await tx.select({
      method: salePayments.method, cents: sql<number>`sum(${salePayments.amountCents})`.mapWith(Number),
    }).from(salePayments).innerJoin(sales, eq(sales.id, salePayments.saleId)).where(done).groupBy(salePayments.method);
    const byMethod = { CASH: 0, MPESA: 0, CARD: 0, ACCOUNT: 0 };
    for (const p of paid) byMethod[p.method as keyof typeof byMethod] = p.cents;
    byMethod.CASH -= agg!.changeCents; // cash that stayed in the drawer

    const moves = await tx.select({
      kind: shiftCashMovements.kind, amountCents: shiftCashMovements.amountCents, reason: shiftCashMovements.reason,
      user: users.fullName, createdAt: shiftCashMovements.createdAt,
    }).from(shiftCashMovements).leftJoin(users, eq(users.id, shiftCashMovements.userId))
      .where(eq(shiftCashMovements.shiftId, id)).orderBy(asc(shiftCashMovements.createdAt));
    const total = (k: MovementKind) => moves.filter((m) => m.kind === k).reduce((t, m) => t + m.amountCents, 0);
    const payIns = total("PAY_IN");
    const payOuts = total("PAY_OUT");
    const drops = total("DROP");
    const [cashRefunds] = await tx.select({
      count: sql<number>`count(*)`.mapWith(Number),
      cents: sql<number>`coalesce(sum(${refunds.amountCents}), 0)`.mapWith(Number),
    }).from(refunds).where(and(eq(refunds.shiftId, id), eq(refunds.method, "CASH")));
    const [debts] = await tx.select({
      count: sql<number>`count(*)`.mapWith(Number),
      cents: sql<number>`coalesce(-sum(${customerLedger.amountCents}), 0)`.mapWith(Number),
    }).from(customerLedger).where(and(eq(customerLedger.shiftId, id), eq(customerLedger.kind, "PAYMENT"), eq(customerLedger.method, "CASH")));

    return {
      id: s.id, branchId: s.branchId, branchName: s.branchName, cashierId: s.cashierId, cashier: s.cashier,
      status: "OPEN", openedAt: s.openedAt.toISOString(), closedAt: null, closedBy: null,
      openingFloatCents: s.openingFloatCents,
      sales: { count: agg!.count, voided: agg!.voided, totalCents: agg!.totalCents, taxCents: agg!.taxCents, discountCents: agg!.discountCents, byMethod },
      movements: moves.map((m) => ({ ...m, kind: m.kind as MovementKind, createdAt: m.createdAt.toISOString() })),
      payInsCents: payIns, payOutsCents: payOuts, dropsCents: drops,
      refundsCount: cashRefunds!.count, refundsCents: cashRefunds!.cents,
      accountPaymentsCount: debts!.count, accountPaymentsCents: debts!.cents,
      expectedCashCents: s.openingFloatCents + byMethod.CASH + debts!.cents + payIns - payOuts - drops - cashRefunds!.cents,
      countedCashCents: null, varianceCents: null, denominations: null, closeNote: null,
    };
  }
}