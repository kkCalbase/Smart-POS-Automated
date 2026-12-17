import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { and, asc, eq, sql } from "drizzle-orm";
import { cashRound } from "@kyapta/money";
import { branches, refundLines, refunds, saleLines, sales, shifts, tenants, users, type Tx } from "@kyapta/db";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { NumberingService } from "../tenancy/numbering.service.js";
import { StockService } from "../stock/stock.service.js";
import { ShiftsService } from "../shifts/shifts.service.js";
import { kes, lockCustomer, postToAccount } from "../customers/ledger.js";
import type { RequestContext } from "../common/context.js";

const WHOLE_UNITS = new Set(["PCS", "PACK", "BOX", "DOZEN"]);

export interface RefundInput {
  saleId: string;
  branchId: string;
  lines: { saleLineId: string; qtyMilli: number }[];
  restock: boolean;
  /** ACCOUNT: taken off what the customer owes (Feature 11) */
  method: "CASH" | "MPESA" | "CARD" | "ACCOUNT";
  reference: string | null;
  shiftId: string | null;
  reason: string;
}

/**
 * Refunds (Feature 7). Rules enforced here, not in the screen:
 *  - only completed sales can be refunded, and never more than was sold (counting earlier refunds);
 *    the sale is locked while a refund is written, so two refunds at once cannot both take the last item
 *  - the refund is worked out from what was actually charged on each line, so discounts and VAT
 *    come back in proportion; returning everything that is left refunds exactly what is left
 *  - cash refunds come out of an open drawer at the branch, never more than it holds, rounded like cash sales
 *  - M-Pesa refunds need the reversal code
 *  - returned goods go back into stock unless marked as damaged (restock: false)
 *  - every refund is a numbered credit note, written once and never edited, and is audited
 */
@Injectable()
export class RefundsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(ShiftsService) private readonly shifts: ShiftsService,
  ) {}

  /** Runs inside the idempotency transaction, so a double-click never pays out twice. */
  async create(tx: Tx, ctx: RequestContext, input: RefundInput) {
    const [sale] = await tx.select({ id: sales.id, number: sales.number, status: sales.status, customerId: sales.customerId })
      .from(sales).where(eq(sales.id, input.saleId)).for("update");
    if (!sale) throw new NotFoundException("Sale not found");
    if (sale.status !== "COMPLETED") throw new ConflictException(`${sale.number} was voided, so there is nothing to refund`);
    const [branch] = await tx.select({ id: branches.id, code: branches.code }).from(branches).where(eq(branches.id, input.branchId));
    if (!branch) throw new NotFoundException("Branch not found");

    // what was sold, and what has already come back
    const sold = await this.linesWithRefunds(tx, sale.id);
    const byId = new Map(sold.map((l) => [l.id, l]));
    const issues: { path: string; message: string }[] = [];
    const seen = new Set<string>();
    input.lines.forEach((l, i) => {
      const s = byId.get(l.saleLineId);
      if (!s) return issues.push({ path: `lines.${i}.saleLineId`, message: "That item is not on this sale" });
      if (seen.has(l.saleLineId)) issues.push({ path: `lines.${i}.saleLineId`, message: `${s.name} is listed twice` });
      seen.add(l.saleLineId);
      const left = s.qtyMilli - s.refundedQtyMilli;
      if (l.qtyMilli > left) {
        issues.push({ path: `lines.${i}.qtyMilli`, message: left === 0 ? `${s.name} has already been refunded` : `Only ${left / 1000} of ${s.name} can still be refunded` });
      }
      if (WHOLE_UNITS.has(s.unit) && l.qtyMilli % 1000 !== 0) {
        issues.push({ path: `lines.${i}.qtyMilli`, message: `${s.name} is refunded in whole units` });
      }
    });
    if (issues.length) throw new BadRequestException({ message: "Check the items being returned", issues });

    // the money: in proportion to what each line actually cost the customer
    const lines = input.lines.map((l) => {
      const s = byId.get(l.saleLineId)!;
      const all = l.qtyMilli === s.qtyMilli - s.refundedQtyMilli;
      const total = all ? s.totalCents - s.refundedTotalCents : Math.round((s.totalCents * l.qtyMilli) / s.qtyMilli);
      const tax = all ? s.taxCents - s.refundedTaxCents : Math.round((s.taxCents * l.qtyMilli) / s.qtyMilli);
      return { sold: s, qtyMilli: l.qtyMilli, totalCents: total, taxCents: tax, netCents: total - tax };
    });
    const total = lines.reduce((t, l) => t + l.totalCents, 0);
    const tax = lines.reduce((t, l) => t + l.taxCents, 0);
    if (total <= 0) throw new BadRequestException("Nothing to refund: these items were free");

    let amount = total;
    let rounding = 0;
    if (input.method === "CASH") {
      ({ amount, rounding } = await this.cashFromDrawer(tx, input.shiftId, branch.id, total));
    }
    if (input.method === "ACCOUNT") {
      // only what the customer still owes can come off; the rest goes back another way
      const refuse = (message: string) => new BadRequestException({ message, issues: [{ path: "method", message }] });
      if (!sale.customerId) throw refuse("This sale has no customer, so there is no account to put the refund on");
      const c = await lockCustomer(tx, sale.customerId);
      if (total > c.balanceCents) {
        throw refuse(c.balanceCents <= 0
          ? `${c.name} owes nothing now: refund in cash, M-Pesa or card`
          : `${c.name} owes only ${kes(c.balanceCents)}: refund in cash, M-Pesa or card`);
      }
    }

    const number = await this.numbering.next(tx, branch.code, "CREDIT_NOTE");
    const [refund] = await tx.insert(refunds).values({
      tenantId: ctx.tenantId, branchId: branch.id, saleId: sale.id, number,
      shiftId: input.method === "CASH" ? input.shiftId : null, refundedBy: ctx.userId,
      reason: input.reason, restock: input.restock, method: input.method, reference: input.reference,
      netCents: total - tax, taxCents: tax, totalCents: total, roundingCents: rounding, amountCents: amount,
    }).returning({ id: refunds.id });
    if (input.method === "ACCOUNT") {
      await postToAccount(tx, ctx, {
        customerId: sale.customerId!, branchId: branch.id, kind: "REFUND", amountCents: -amount, refundId: refund!.id,
        note: `Refund ${number} of ${sale.number}`,
      });
    }
    await tx.insert(refundLines).values(lines.map((l) => ({
      tenantId: ctx.tenantId, refundId: refund!.id, saleLineId: l.sold.id, productId: l.sold.productId,
      qtyMilli: l.qtyMilli, netCents: l.netCents, taxCents: l.taxCents, totalCents: l.totalCents,
    })));
    if (input.restock) {
      for (const l of lines) {
        await this.stock.move(tx, ctx, {
          branchId: branch.id, productId: l.sold.productId, kind: "RETURN", change: l.qtyMilli,
          saleId: sale.id, note: `Refund ${number}`,
        });
      }
    }
    await this.audit.record(tx, ctx, {
      action: "sale.refund", entityType: "sale", entityId: sale.id,
      after: { number, sale: sale.number, amountCents: amount, method: input.method, restock: input.restock },
      reason: input.reason,
    });
    return this.detail(tx, refund!.id);
  }

  get(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, (tx) => this.detail(tx, id));
  }

  /** Each line of a sale with how much of it has been refunded so far. */
  async linesWithRefunds(tx: Tx, saleId: string) {
    return tx.select({
      id: saleLines.id, productId: saleLines.productId, name: saleLines.name, unit: saleLines.unit,
      qtyMilli: saleLines.qtyMilli, totalCents: saleLines.totalCents, taxCents: saleLines.taxCents,
      refundedQtyMilli: sql<number>`coalesce((select sum(r.qty_milli) from refund_lines r where r.sale_line_id = sale_lines.id), 0)`.mapWith(Number),
      refundedTotalCents: sql<number>`coalesce((select sum(r.total_cents) from refund_lines r where r.sale_line_id = sale_lines.id), 0)`.mapWith(Number),
      refundedTaxCents: sql<number>`coalesce((select sum(r.tax_cents) from refund_lines r where r.sale_line_id = sale_lines.id), 0)`.mapWith(Number),
    }).from(saleLines).where(eq(saleLines.saleId, saleId)).orderBy(asc(saleLines.lineNo));
  }

  // ------------------------------------------------------------------ helpers

  /** A cash refund comes out of an open drawer at this branch, and cannot take more than it holds. */
  private async cashFromDrawer(tx: Tx, shiftId: string | null, branchId: string, total: number) {
    if (!shiftId) {
      throw new BadRequestException({ message: "Choose the till drawer the cash comes from", issues: [{ path: "shiftId", message: "Required for cash" }] });
    }
    const [shift] = await tx.select({ status: shifts.status, branchId: shifts.branchId })
      .from(shifts).where(eq(shifts.id, shiftId)).for("share");
    if (!shift || shift.branchId !== branchId) throw new NotFoundException("That till drawer is not at this branch");
    if (shift.status !== "OPEN") throw new ConflictException("That till drawer has been cashed up. Choose an open one.");
    const [settings] = await tx.select({ step: tenants.cashRoundingCents }).from(tenants);
    const { rounded, adjustment } = settings!.step > 0 ? cashRound(total, settings!.step) : { rounded: total, adjustment: 0 };
    const inDrawer = await this.shifts.expectedCash(tx, shiftId);
    if (rounded > inDrawer) {
      throw new BadRequestException({
        message: `That drawer only holds KES ${(inDrawer / 100).toFixed(2)}`,
        issues: [{ path: "shiftId", message: "Not enough cash in this drawer" }],
      });
    }
    return { amount: rounded, rounding: adjustment };
  }

  private async detail(tx: Tx, id: string) {
    const [r] = await tx.select({
      id: refunds.id, number: refunds.number, saleId: refunds.saleId, saleNumber: sales.number,
      branchName: branches.name, refundedBy: users.fullName, reason: refunds.reason, restock: refunds.restock,
      method: refunds.method, reference: refunds.reference, netCents: refunds.netCents, taxCents: refunds.taxCents,
      totalCents: refunds.totalCents, roundingCents: refunds.roundingCents, amountCents: refunds.amountCents,
      vatRegistered: sales.vatRegistered, createdAt: refunds.createdAt,
    }).from(refunds)
      .innerJoin(sales, eq(sales.id, refunds.saleId))
      .innerJoin(branches, eq(branches.id, refunds.branchId))
      .leftJoin(users, eq(users.id, refunds.refundedBy))
      .where(eq(refunds.id, id));
    if (!r) throw new NotFoundException("Refund not found");
    const lines = await tx.select({
      name: saleLines.name, unit: saleLines.unit, qtyMilli: refundLines.qtyMilli,
      taxCategory: saleLines.taxCategory, totalCents: refundLines.totalCents, taxCents: refundLines.taxCents,
    }).from(refundLines).innerJoin(saleLines, eq(saleLines.id, refundLines.saleLineId))
      .where(and(eq(refundLines.refundId, id))).orderBy(asc(saleLines.lineNo));
    return { ...r, createdAt: r.createdAt.toISOString(), lines };
  }
}