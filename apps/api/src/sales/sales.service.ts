import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
} from "@nestjs/common";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { cashRound, priceCart, type TaxCategory } from "@kyapta/money";
import { branches, customerLedger, customers, products, refunds, saleLines, salePayments, sales, shifts, tenants, users, type Tx } from "@kyapta/db";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { NumberingService } from "../tenancy/numbering.service.js";
import { StockService } from "../stock/stock.service.js";
import { ShiftsService } from "../shifts/shifts.service.js";
import type { RequestContext } from "../common/context.js";
import { claimPromptPayment, refuseCodeUsedElsewhere } from "../mpesa/claims.js";
import { checkCredit, lockCustomer, postToAccount } from "../customers/ledger.js";

/** Kenya's standard VAT rate in basis points (16%). */
export const STANDARD_VAT_BP = 1600;
/** Cart discounts above this share of the sale need sales.discount_large. */
const SMALL_DISCOUNT_BP = 1000; // 10%
const WHOLE_UNITS = new Set(["PCS", "PACK", "BOX", "DOZEN"]);
/** Kenyan businesses keep their books in East Africa Time. */
const TIME_ZONE = "Africa/Nairobi";

export type PaymentMethod = "CASH" | "MPESA" | "CARD" | "ACCOUNT";

export interface SaleInput {
  branchId: string;
  lines: { productId: string; qtyMilli: number }[];
  cartDiscountCents: number;
  payments: { method: PaymentMethod; amountCents: number; reference: string | null; mpesaRequestId?: string | null }[];
  /** who the sale is for; required when part of it goes on account (Feature 11) */
  customerId?: string | null;
  /** what the till showed; if the server's total differs, prices changed and the cashier must look again */
  expectedTotalCents: number;
}

/**
 * The till (Feature 5). Rules enforced here, not in the screen:
 *  - the server prices every sale itself from the catalog; the till's total is only a check
 *  - VAT follows the business settings at the moment of sale, and is recorded per line
 *  - cash totals are rounded (per settings) only when the whole sale is paid in cash
 *  - M-Pesa moves whole shillings only: a sale paid wholly by M-Pesa rounds down to the
 *    shilling (the shop gives up the cents), and a payment by prompt must be paid, at
 *    this branch, for exactly its amount, and goes on one sale only (Feature 10)
 *  - M-Pesa and card never give change, and an M-Pesa code can be used only once
 *  - discounts need sales.discount_small, and above 10% sales.discount_large
 *  - each sale takes stock off through the stock ledger; stock may go below zero
 *    (the shelf is the truth, the count gets fixed later) rather than block a customer
 *  - sales are never edited; voiding needs sales.void and a reason, and puts the stock back
 *  - every sale belongs to the cashier's open shift; a sale in a closed shift cannot be voided
 *  - a sale with refunds cannot be voided (Feature 7); the day's takings are shown net of refunds
 */
@Injectable()
export class SalesService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(ShiftsService) private readonly shifts: ShiftsService,
  ) {}

  /** Runs inside the idempotency transaction, so a double-tap on "Complete sale" never charges twice. */
  async create(tx: Tx, ctx: RequestContext, input: SaleInput) {
    const branch = await this.branch(tx, input.branchId);
    const shiftId = await this.shifts.requireOpenShift(tx, ctx, branch.id);
    const [settings] = await tx.select({
      vatRegistered: tenants.vatRegistered, pricesIncludeTax: tenants.pricesIncludeTax,
      cashRoundingCents: tenants.cashRoundingCents,
    }).from(tenants);

    // 1. the products, as they are now
    const found = await tx.select({
      id: products.id, name: products.name, unit: products.unit, status: products.status,
      sellingPriceCents: products.sellingPriceCents, taxCategory: products.taxCategory,
      costPriceCents: products.costPriceCents,
    }).from(products).where(inArray(products.id, input.lines.map((l) => l.productId)));
    const byId = new Map(found.map((p) => [p.id, p]));
    const issues: { path: string; message: string }[] = [];
    input.lines.forEach((l, i) => {
      const p = byId.get(l.productId);
      if (!p) return issues.push({ path: `lines.${i}.productId`, message: "Product not found" });
      if (p.status !== "ACTIVE") issues.push({ path: `lines.${i}.productId`, message: `${p.name} is no longer on sale` });
      if (WHOLE_UNITS.has(p.unit) && l.qtyMilli % 1000 !== 0) {
        issues.push({ path: `lines.${i}.qtyMilli`, message: `${p.name} is sold in whole units` });
      }
    });
    if (issues.length) throw new BadRequestException({ message: "Check the items in the cart", issues });

    // 2. price it, with the same library the till uses
    const items = input.lines.map((l) => ({ ...l, product: byId.get(l.productId)! }));
    const gross = items.reduce((s, it) => s + Math.round((it.product.sellingPriceCents * it.qtyMilli) / 1000), 0);
    this.checkDiscount(ctx, input.cartDiscountCents, gross);
    const cart = priceCart(
      items.map((it) => ({
        unitPrice: it.product.sellingPriceCents,
        quantity: it.qtyMilli,
        taxCategory: (settings!.vatRegistered ? it.product.taxCategory : "NON_VAT") as TaxCategory,
        rateBp: STANDARD_VAT_BP,
      })),
      { pricesIncludeTax: settings!.pricesIncludeTax, cartDiscount: input.cartDiscountCents },
    );
    if (cart.total !== input.expectedTotalCents) {
      throw new ConflictException({
        message: "Prices have changed since this cart was started. Check the new total with the customer.",
        totalCents: cart.total,
      });
    }

    // 3. payments
    const allCash = input.payments.every((p) => p.method === "CASH");
    const allMpesa = input.payments.every((p) => p.method === "MPESA");
    const step = settings!.cashRoundingCents;
    const { rounded: amountDue, adjustment: rounding } =
      allCash && step > 0 ? cashRound(cart.total, step)
      : allMpesa ? { rounded: cart.total - (cart.total % 100), adjustment: -(cart.total % 100) }
      : { rounded: cart.total, adjustment: 0 };
    const paid = input.payments.reduce((s, p) => s + p.amountCents, 0);
    const nonCash = input.payments.filter((p) => p.method !== "CASH").reduce((s, p) => s + p.amountCents, 0);
    if (nonCash > amountDue) {
      throw new BadRequestException({
        message: "M-Pesa and card payments cannot be more than the amount due: they never give change",
        issues: [{ path: "payments", message: "Reduce the M-Pesa or card amount" }],
      });
    }
    if (paid < amountDue) {
      throw new BadRequestException({
        message: `Payment is short by KES ${((amountDue - paid) / 100).toFixed(2)}`,
        issues: [{ path: "payments", message: "Not enough paid" }],
      });
    }

    // M-Pesa: a prompt payment must be paid and unused; a typed code must not be one that came by prompt
    const payments: { method: PaymentMethod; amountCents: number; reference: string | null; mpesaRequestId: string | null }[] = [];
    for (const p of input.payments) {
      let reference = p.reference;
      if (p.method === "MPESA" && p.mpesaRequestId) {
        reference = await claimPromptPayment(tx, { requestId: p.mpesaRequestId, branchId: branch.id, amountCents: p.amountCents });
      } else if (p.method === "MPESA" && reference) {
        await refuseCodeUsedElsewhere(tx, reference, "sale");
      }
      payments.push({
        ...p, reference: p.method === "ACCOUNT" ? null : reference,
        mpesaRequestId: p.method === "MPESA" ? p.mpesaRequestId ?? null : null,
      });
    }

    // a customer on the sale: any open account; the part on account must fit their credit limit
    const customerId = input.customerId ?? null;
    const onAccount = payments.find((p) => p.method === "ACCOUNT")?.amountCents ?? 0;
    if (customerId) {
      const c = onAccount > 0 ? await checkCredit(tx, ctx, customerId, onAccount) : await lockCustomer(tx, customerId);
      if (!c.isActive && onAccount === 0) {
        throw new BadRequestException({ message: `${c.name}'s account is closed`, issues: [{ path: "customerId", message: "Closed" }] });
      }
    }

    // 4. save it, numbered, and take the stock off
    const number = await this.numbering.next(tx, branch.code, "RECEIPT");
    const [sale] = await tx.insert(sales).values({
      tenantId: ctx.tenantId, branchId: branch.id, number, cashierId: ctx.userId, shiftId,
      pricesIncludeTax: settings!.pricesIncludeTax, vatRegistered: settings!.vatRegistered,
      grossCents: cart.gross, discountCents: cart.discount, netCents: cart.net, taxCents: cart.tax,
      totalCents: cart.total, roundingCents: rounding, amountDueCents: amountDue,
      paidCents: paid, changeCents: paid - amountDue, customerId,
    }).returning({ id: sales.id });

    await tx.insert(saleLines).values(items.map((it, i) => {
      const r = cart.lines[i]!;
      return {
        tenantId: ctx.tenantId, saleId: sale!.id, lineNo: i + 1, productId: it.product.id,
        name: it.product.name, unit: it.product.unit, qtyMilli: it.qtyMilli,
        unitPriceCents: it.product.sellingPriceCents, discountCents: r.discount,
        taxCategory: r.taxCategory, rateBp: r.rateBp, netCents: r.net, taxCents: r.tax, totalCents: r.total,
        // the buying price at the moment of sale, so profit reports never change afterwards
        unitCostCents: it.product.costPriceCents,
      };
    }));
    await mpesaOnce(() => tx.insert(salePayments).values(payments.map((p) => ({
      tenantId: ctx.tenantId, saleId: sale!.id, method: p.method, amountCents: p.amountCents,
      reference: p.reference, mpesaRequestId: p.mpesaRequestId,
    }))));
    if (customerId && onAccount > 0) {
      await postToAccount(tx, ctx, { customerId, branchId: branch.id, kind: "SALE", amountCents: onAccount, saleId: sale!.id });
    }
    for (const it of items) {
      await this.stock.move(tx, ctx, {
        branchId: branch.id, productId: it.product.id, kind: "SALE", change: -it.qtyMilli, saleId: sale!.id,
      });
    }
    if (cart.discount > 0) {
      await this.audit.record(tx, ctx, {
        action: "sale.discount", entityType: "sale", entityId: sale!.id,
        after: { number, discountCents: cart.discount, grossCents: cart.gross },
      });
    }
    return this.detail(tx, sale!.id);
  }

  /** The day's sales for a branch, with totals by payment method (voided sales excluded from totals). */
  list(ctx: RequestContext, branchId: string, date: string | undefined, limit: number) {
    return this.tdb.run(ctx, async (tx) => {
      await this.branch(tx, branchId);
      const day = date ?? new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
      const onDay = and(
        eq(sales.branchId, branchId),
        sql`(${sales.createdAt} at time zone ${TIME_ZONE})::date = ${day}::date`,
      );
      const rows = await tx
        .select({
          id: sales.id, number: sales.number, totalCents: sales.totalCents, amountDueCents: sales.amountDueCents,
          status: sales.status, cashier: users.fullName, createdAt: sales.createdAt,
          items: sql<number>`(select count(*) from sale_lines l where l.sale_id = ${sales.id})`.mapWith(Number),
          methods: sql<string[]>`(select array_agg(distinct p.method) from sale_payments p where p.sale_id = ${sales.id})`,
        })
        .from(sales).leftJoin(users, eq(users.id, sales.cashierId))
        .where(onDay).orderBy(desc(sales.createdAt)).limit(limit);

      const [totals] = await tx.select({
        count: sql<number>`count(*) filter (where ${sales.status} = 'COMPLETED')`.mapWith(Number),
        voided: sql<number>`count(*) filter (where ${sales.status} = 'VOIDED')`.mapWith(Number),
        totalCents: sql<number>`coalesce(sum(${sales.amountDueCents}) filter (where ${sales.status} = 'COMPLETED'), 0)`.mapWith(Number),
        taxCents: sql<number>`coalesce(sum(${sales.taxCents}) filter (where ${sales.status} = 'COMPLETED'), 0)`.mapWith(Number),
      }).from(sales).where(onDay);

      // money taken per method: cash is what stayed in the drawer (paid minus change)
      const byMethod = await tx.select({
        method: salePayments.method,
        amountCents: sql<number>`sum(${salePayments.amountCents})`.mapWith(Number),
      }).from(salePayments).innerJoin(sales, eq(sales.id, salePayments.saleId))
        .where(and(onDay, eq(sales.status, "COMPLETED"))).groupBy(salePayments.method);
      const [change] = await tx.select({ cents: sql<number>`coalesce(sum(${sales.changeCents}), 0)`.mapWith(Number) })
        .from(sales).where(and(onDay, eq(sales.status, "COMPLETED")));
      const methods = { CASH: 0, MPESA: 0, CARD: 0, ACCOUNT: 0 } as Record<PaymentMethod, number>;
      for (const m of byMethod) methods[m.method as PaymentMethod] = m.amountCents;
      methods.CASH -= change!.cents;

      // refunds given at this branch on this day, whenever the original sale was
      const refundRows = await tx.select({
        id: refunds.id, number: refunds.number, saleId: refunds.saleId, saleNumber: sales.number,
        method: refunds.method, amountCents: refunds.amountCents, refundedBy: users.fullName, createdAt: refunds.createdAt,
      }).from(refunds)
        .innerJoin(sales, eq(sales.id, refunds.saleId))
        .leftJoin(users, eq(users.id, refunds.refundedBy))
        .where(and(eq(refunds.branchId, branchId), sql`(${refunds.createdAt} at time zone ${TIME_ZONE})::date = ${day}::date`))
        .orderBy(desc(refunds.createdAt));
      const refundsCents = refundRows.reduce((t, r) => t + r.amountCents, 0);
      for (const r of refundRows) methods[r.method as PaymentMethod] -= r.amountCents;

      return {
        date: day,
        summary: {
          ...totals!, byMethod: methods,
          refunds: { count: refundRows.length, amountCents: refundsCents },
          netCents: totals!.totalCents - refundsCents,
        },
        items: rows.map((r) => ({ ...r, methods: r.methods ?? [], createdAt: r.createdAt.toISOString() })),
        refunds: refundRows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
      };
    });
  }

  get(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, (tx) => this.detail(tx, id));
  }

  /** Find a receipt by its number, e.g. from the slip a customer brings back. */
  findByNumber(ctx: RequestContext, number: string) {
    return this.tdb.run(ctx, async (tx) => {
      const [s] = await tx.select({ id: sales.id }).from(sales).where(eq(sales.number, number.trim().toUpperCase()));
      if (!s) throw new NotFoundException(`No receipt ${number.trim().toUpperCase()}`);
      return this.detail(tx, s.id);
    });
  }

  /** Runs inside the idempotency transaction. */
  async void(tx: Tx, ctx: RequestContext, id: string, reason: string) {
    const [sale] = await tx.select({ id: sales.id, number: sales.number, status: sales.status, branchId: sales.branchId, shiftId: sales.shiftId })
      .from(sales).where(eq(sales.id, id)).for("update");
    if (!sale) throw new NotFoundException("Sale not found");
    if (sale.status === "VOIDED") throw new ConflictException(`${sale.number} is already voided`);
    const [refunded] = await tx.select({ id: refunds.id }).from(refunds).where(eq(refunds.saleId, id)).limit(1);
    if (refunded) throw new ConflictException(`${sale.number} has refunds, so it can no longer be voided`);
    if (sale.shiftId) {
      // the shift's cash has been counted and its report frozen: the money is no longer in that drawer
      const [shift] = await tx.select({ status: shifts.status }).from(shifts).where(eq(shifts.id, sale.shiftId)).for("share");
      if (shift?.status === "CLOSED") {
        throw new ConflictException(`${sale.number} was in a shift that has been cashed up, so it can no longer be voided`);
      }
    }

    await tx.update(sales).set({ status: "VOIDED", voidedAt: new Date(), voidedBy: ctx.userId, voidReason: reason })
      .where(eq(sales.id, id));
    // a sale on account comes off the customer's account
    const [charged] = await tx.select({ customerId: customerLedger.customerId, amountCents: customerLedger.amountCents })
      .from(customerLedger).where(and(eq(customerLedger.saleId, id), eq(customerLedger.kind, "SALE")));
    if (charged) {
      await postToAccount(tx, ctx, {
        customerId: charged.customerId, branchId: sale.branchId, kind: "VOID", amountCents: -charged.amountCents,
        saleId: id, note: `Void of ${sale.number}`,
      });
    }
    const lines = await tx.select({ productId: saleLines.productId, qtyMilli: saleLines.qtyMilli })
      .from(saleLines).where(eq(saleLines.saleId, id));
    for (const l of lines) {
      await this.stock.move(tx, ctx, {
        branchId: sale.branchId, productId: l.productId, kind: "RETURN", change: l.qtyMilli,
        saleId: id, note: `Void of ${sale.number}`,
      });
    }
    await this.audit.record(tx, ctx, {
      action: "sale.void", entityType: "sale", entityId: id,
      before: { status: "COMPLETED" }, after: { status: "VOIDED", number: sale.number }, reason,
    });
    return this.detail(tx, id);
  }

  // ------------------------------------------------------------------ helpers

  private checkDiscount(ctx: RequestContext, discount: number, gross: number) {
    if (discount === 0) return;
    const deny = (message: string) => new ForbiddenException({ message, issues: [{ path: "cartDiscountCents", message }] });
    if (discount >= gross) {
      throw new BadRequestException({ message: "The discount must be less than the sale", issues: [{ path: "cartDiscountCents", message: "Too large" }] });
    }
    if (!ctx.permissions.has("sales.discount_small")) throw deny("You do not have permission to give discounts");
    if (discount * 10_000 > gross * SMALL_DISCOUNT_BP && !ctx.permissions.has("sales.discount_large")) {
      throw deny("Discounts above 10% need a manager");
    }
  }

  private async detail(tx: Tx, id: string) {
    const cashier = users;
    const [s] = await tx.select({
      id: sales.id, number: sales.number, branchId: sales.branchId, branchCode: branches.code, branchName: branches.name,
      cashier: cashier.fullName, status: sales.status, pricesIncludeTax: sales.pricesIncludeTax,
      vatRegistered: sales.vatRegistered, grossCents: sales.grossCents, discountCents: sales.discountCents,
      netCents: sales.netCents, taxCents: sales.taxCents, totalCents: sales.totalCents,
      roundingCents: sales.roundingCents, amountDueCents: sales.amountDueCents, paidCents: sales.paidCents,
      changeCents: sales.changeCents, voidedAt: sales.voidedAt, voidReason: sales.voidReason, createdAt: sales.createdAt,
      customerId: sales.customerId, customerName: customers.name,
    }).from(sales)
      .innerJoin(branches, eq(branches.id, sales.branchId))
      .leftJoin(cashier, eq(cashier.id, sales.cashierId))
      .leftJoin(customers, eq(customers.id, sales.customerId))
      .where(eq(sales.id, id));
    if (!s) throw new NotFoundException("Sale not found");
    const lines = await tx.select({
      id: saleLines.id, productId: saleLines.productId, name: saleLines.name, unit: saleLines.unit, qtyMilli: saleLines.qtyMilli,
      unitPriceCents: saleLines.unitPriceCents, discountCents: saleLines.discountCents, taxCategory: saleLines.taxCategory,
      netCents: saleLines.netCents, taxCents: saleLines.taxCents, totalCents: saleLines.totalCents,
      refundedQtyMilli: sql<number>`coalesce((select sum(r.qty_milli) from refund_lines r where r.sale_line_id = sale_lines.id), 0)`.mapWith(Number),
    }).from(saleLines).where(eq(saleLines.saleId, id)).orderBy(asc(saleLines.lineNo));
    const saleRefunds = await tx.select({
      id: refunds.id, number: refunds.number, method: refunds.method, amountCents: refunds.amountCents, createdAt: refunds.createdAt,
    }).from(refunds).where(eq(refunds.saleId, id)).orderBy(asc(refunds.createdAt));
    // a prompt payment's M-Pesa code may arrive after the sale, with Safaricom's callback
    const payments = await tx.select({
      method: salePayments.method, amountCents: salePayments.amountCents,
      reference: sql<string | null>`coalesce(sale_payments.reference, (select m.receipt_number from mpesa_requests m where m.id = sale_payments.mpesa_request_id))`,
    }).from(salePayments).where(eq(salePayments.saleId, id));
    // the receipt shows what the customer owed right after this sale went on their account
    const [charged] = s.customerId
      ? await tx.select({ balanceAfter: customerLedger.balanceAfter }).from(customerLedger)
        .where(and(eq(customerLedger.saleId, id), eq(customerLedger.kind, "SALE")))
      : [];
    const { customerId, customerName, ...rest } = s;
    return {
      ...rest,
      customer: customerId ? { id: customerId, name: customerName!, balanceAfterCents: charged?.balanceAfter ?? null } : null,
      createdAt: s.createdAt.toISOString(),
      voidedAt: s.voidedAt?.toISOString() ?? null,
      lines,
      payments,
      refunds: saleRefunds.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    };
  }

  private async branch(tx: Tx, id: string) {
    const [b] = await tx.select({ id: branches.id, code: branches.code }).from(branches).where(eq(branches.id, id));
    if (!b) throw new NotFoundException("Branch not found");
    return b;
  }
}

/** The same M-Pesa code twice is either a mistake or fraud: refuse it. */
async function mpesaOnce<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const pg = ((err as { cause?: unknown }).cause ?? err) as { code?: string; constraint?: string };
    if (pg.code === "23505" && pg.constraint === "sale_payments_request_once") {
      throw new ConflictException("This M-Pesa payment is already on another sale");
    }
    if (pg.code === "23505" && pg.constraint === "sale_payments_mpesa_once") {
      throw new ConflictException({
        message: "This M-Pesa code has already been used on another sale",
        issues: [{ path: "payments", message: "Check the M-Pesa code on the customer's message" }],
      });
    }
    throw err;
  }
}