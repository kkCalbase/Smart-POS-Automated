import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  branches, productCategories, products, stockLevels, stockMovements, stockReceiptLines, stockReceipts, users, type Tx,
} from "@kyapta/db";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { NumberingService } from "../tenancy/numbering.service.js";
import type { RequestContext } from "../common/context.js";

/** Units that can only be counted in whole numbers; KG, G, L, ML and M may have decimals. */
const WHOLE_UNITS = new Set(["PCS", "PACK", "BOX", "DOZEN"]);
export const ADJUST_REASONS = ["COUNT", "DAMAGED", "EXPIRED", "THEFT", "OWN_USE", "FOUND", "OTHER"] as const;
export type AdjustReason = (typeof ADJUST_REASONS)[number];

export interface StockListQuery {
  branchId: string;
  q?: string;
  categoryId?: string;
  filter: "ALL" | "LOW" | "OUT";
  limit: number;
  offset: number;
}

export interface ReceiveInput {
  branchId: string;
  supplierName: string | null;
  supplierRef: string | null;
  note: string | null;
  lines: { productId: string; qtyMilli: number; unitCostCents: number | null }[];
}

export interface AdjustInput {
  branchId: string;
  productId: string;
  /** COUNT: qtyMilli is what was counted on the shelf. CHANGE: qtyMilli is added (or removed if negative). */
  mode: "COUNT" | "CHANGE";
  qtyMilli: number;
  reason: AdjustReason;
  note: string | null;
}

/**
 * Stock per branch (Feature 4). Rules enforced here, not in the screen:
 *  - every change is a row in the append-only stock_movements ledger, written in the
 *    same transaction as the running total, so the two can never disagree
 *  - totals are updated with a single atomic UPDATE ... RETURNING (or a row lock), so two
 *    tills or two storekeepers at once can never lose a change
 *  - an adjustment needs a reason and cannot take stock below zero
 *  - pieces, packs and boxes are whole numbers; kg, litres and metres may have decimals
 *  - buying costs are only seen and set by people with finance.view_cost
 */
@Injectable()
export class StockService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
  ) {}

  // ------------------------------------------------------------------ levels

  list(ctx: RequestContext, query: StockListQuery) {
    return this.tdb.run(ctx, async (tx) => {
      await this.branch(tx, query.branchId);
      const qty = sql<number>`coalesce(${stockLevels.qtyMilli}, 0)`.mapWith(Number);
      const reorder = sql<number>`coalesce(${stockLevels.reorderLevelMilli}, 0)`.mapWith(Number);
      const isOut = sql`coalesce(${stockLevels.qtyMilli}, 0) <= 0`;
      const isLow = sql`coalesce(${stockLevels.qtyMilli}, 0) > 0 and coalesce(${stockLevels.qtyMilli}, 0) <= coalesce(${stockLevels.reorderLevelMilli}, 0)`;

      const base: SQL[] = [eq(products.status, "ACTIVE")];
      if (query.categoryId) base.push(eq(products.categoryId, query.categoryId));
      if (query.q) {
        const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        base.push(or(ilike(products.name, like), ilike(products.sku, like), eq(products.barcode, query.q))!);
      }
      const filtered = [...base];
      if (query.filter === "OUT") filtered.push(isOut);
      if (query.filter === "LOW") filtered.push(isLow);

      const join = and(eq(stockLevels.productId, products.id), eq(stockLevels.branchId, query.branchId));
      const canSeeCost = ctx.permissions.has("finance.view_cost");

      const rows = await tx
        .select({
          id: products.id, name: products.name, sku: products.sku, barcode: products.barcode, unit: products.unit,
          costPriceCents: products.costPriceCents, categoryName: productCategories.name,
          qtyMilli: qty, reorderLevelMilli: reorder,
        })
        .from(products)
        .leftJoin(stockLevels, join)
        .leftJoin(productCategories, eq(productCategories.id, products.categoryId))
        .where(and(...filtered))
        .orderBy(asc(products.name))
        .limit(query.limit)
        .offset(query.offset);

      // how many rows match the search and tab, for paging
      const [{ matching } = { matching: 0 }] = await tx
        .select({ matching: sql<number>`count(*)`.mapWith(Number) })
        .from(products)
        .leftJoin(stockLevels, join)
        .where(and(...filtered));

      // the whole branch, whatever is being searched: the cards and tab counts
      const [summary] = await tx
        .select({
          total: sql<number>`count(*)`.mapWith(Number),
          low: sql<number>`count(*) filter (where ${isLow})`.mapWith(Number),
          out: sql<number>`count(*) filter (where ${isOut})`.mapWith(Number),
          valueCents: sql<number>`coalesce(sum(round(greatest(${stockLevels.qtyMilli}, 0) * ${products.costPriceCents} / 1000.0)), 0)`.mapWith(Number),
        })
        .from(products)
        .leftJoin(stockLevels, join)
        .where(eq(products.status, "ACTIVE"));

      return {
        items: rows.map((r) => ({
          product: { id: r.id, name: r.name, sku: r.sku, barcode: r.barcode, unit: r.unit, category: r.categoryName },
          qtyMilli: r.qtyMilli,
          reorderLevelMilli: r.reorderLevelMilli,
          status: r.qtyMilli <= 0 ? "OUT" : r.qtyMilli <= r.reorderLevelMilli ? "LOW" : "OK",
          ...(canSeeCost && {
            valueCents: r.costPriceCents == null ? null : Math.round((Math.max(r.qtyMilli, 0) * r.costPriceCents) / 1000),
          }),
        })),
        total: matching,
        summary: {
          products: summary!.total, low: summary!.low, out: summary!.out,
          ...(canSeeCost && { valueCents: summary!.valueCents }),
        },
      };
    });
  }

  /** Below this quantity the product shows as "low" on the Stock page. */
  setReorderLevel(ctx: RequestContext, branchId: string, productId: string, levelMilli: number) {
    return this.tdb.run(ctx, async (tx) => {
      await this.branch(tx, branchId);
      const product = await this.product(tx, productId);
      wholeUnits(product, levelMilli, "Reorder level");
      const before = await this.level(tx, ctx, branchId, productId);
      await tx.update(stockLevels).set({ reorderLevelMilli: levelMilli, updatedAt: new Date() })
        .where(and(eq(stockLevels.branchId, branchId), eq(stockLevels.productId, productId)));
      await this.audit.record(tx, ctx, {
        action: "stock.reorder_level", entityType: "product", entityId: productId,
        before: { branchId, reorderLevelMilli: before.reorderLevelMilli }, after: { branchId, reorderLevelMilli: levelMilli },
      });
      return { productId, branchId, qtyMilli: before.qtyMilli, reorderLevelMilli: levelMilli };
    });
  }

  // ---------------------------------------------------------------- receiving

  /** Runs inside the idempotency transaction, so a double-click never receives a delivery twice. */
  async receive(tx: Tx, ctx: RequestContext, input: ReceiveInput) {
    const branch = await this.branch(tx, input.branchId);
    if (input.lines.some((l) => l.unitCostCents !== null) && !ctx.permissions.has("finance.view_cost")) {
      throw new ForbiddenException({
        message: "You do not have permission to enter buying prices",
        issues: [{ path: "lines", message: "Leave the cost empty, or ask someone with finance.view_cost" }],
      });
    }

    const ids = input.lines.map((l) => l.productId);
    const found = await tx.select({ id: products.id, name: products.name, unit: products.unit, status: products.status, costPriceCents: products.costPriceCents })
      .from(products).where(inArray(products.id, ids));
    const byId = new Map(found.map((p) => [p.id, p]));
    const issues: { path: string; message: string }[] = [];
    const seen = new Set<string>();
    input.lines.forEach((l, i) => {
      const p = byId.get(l.productId);
      if (!p) return issues.push({ path: `lines.${i}.productId`, message: "Product not found" });
      if (p.status !== "ACTIVE") issues.push({ path: `lines.${i}.productId`, message: `${p.name} is archived` });
      if (seen.has(l.productId)) issues.push({ path: `lines.${i}.productId`, message: `${p.name} is on the delivery twice` });
      if (WHOLE_UNITS.has(p.unit) && l.qtyMilli % 1000 !== 0) {
        issues.push({ path: `lines.${i}.qtyMilli`, message: `${p.name} is counted in whole units` });
      }
      seen.add(l.productId);
    });
    if (issues.length) throw new BadRequestException({ message: "Check the delivery lines", issues });

    const number = await this.numbering.next(tx, branch.code, "GRN");
    const [receipt] = await tx.insert(stockReceipts).values({
      tenantId: ctx.tenantId, branchId: branch.id, number, supplierName: input.supplierName,
      supplierRef: input.supplierRef, note: input.note, receivedBy: ctx.userId,
    }).returning({ id: stockReceipts.id });

    for (const line of input.lines) {
      await tx.insert(stockReceiptLines).values({
        tenantId: ctx.tenantId, receiptId: receipt!.id, productId: line.productId,
        qtyMilli: line.qtyMilli, unitCostCents: line.unitCostCents,
      });
      await this.move(tx, ctx, {
        branchId: branch.id, productId: line.productId, kind: "RECEIVE", change: line.qtyMilli, receiptId: receipt!.id,
      });
      // the latest buying price becomes the product's cost, so margins stay current
      const p = byId.get(line.productId)!;
      if (line.unitCostCents !== null && line.unitCostCents !== p.costPriceCents) {
        await tx.update(products).set({ costPriceCents: line.unitCostCents }).where(eq(products.id, line.productId));
        await this.audit.record(tx, ctx, {
          action: "product.update", entityType: "product", entityId: line.productId,
          before: { costPriceCents: p.costPriceCents }, after: { costPriceCents: line.unitCostCents }, reason: `Delivery ${number}`,
        });
      }
    }

    await this.audit.record(tx, ctx, {
      action: "stock.receive", entityType: "stock_receipt", entityId: receipt!.id,
      after: { number, branch: branch.code, supplierName: input.supplierName, supplierRef: input.supplierRef, lines: input.lines.length },
    });
    return this.receiptDetail(tx, ctx, receipt!.id);
  }

  listReceipts(ctx: RequestContext, branchId: string, limit: number) {
    return this.tdb.run(ctx, async (tx) => {
      await this.branch(tx, branchId);
      const rows = await tx
        .select({
          id: stockReceipts.id, number: stockReceipts.number, supplierName: stockReceipts.supplierName,
          supplierRef: stockReceipts.supplierRef, createdAt: stockReceipts.createdAt, receivedBy: users.fullName,
          lines: sql<number>`(select count(*) from stock_receipt_lines l where l.receipt_id = ${stockReceipts.id})`.mapWith(Number),
          totalCostCents: sql<number | null>`(select case when bool_and(l.unit_cost_cents is not null)
              then sum(round(l.qty_milli * l.unit_cost_cents / 1000.0)) end
            from stock_receipt_lines l where l.receipt_id = ${stockReceipts.id})`.mapWith((v) => (v == null ? null : Number(v))),
        })
        .from(stockReceipts)
        .leftJoin(users, eq(users.id, stockReceipts.receivedBy))
        .where(eq(stockReceipts.branchId, branchId))
        .orderBy(desc(stockReceipts.createdAt))
        .limit(limit);
      const canSeeCost = ctx.permissions.has("finance.view_cost");
      return rows.map(({ totalCostCents, createdAt, ...r }) => ({
        ...r, createdAt: createdAt.toISOString(), ...(canSeeCost && { totalCostCents }),
      }));
    });
  }

  getReceipt(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, (tx) => this.receiptDetail(tx, ctx, id));
  }

  private async receiptDetail(tx: Tx, ctx: RequestContext, id: string) {
    const [r] = await tx
      .select({
        id: stockReceipts.id, number: stockReceipts.number, branchId: stockReceipts.branchId,
        supplierName: stockReceipts.supplierName, supplierRef: stockReceipts.supplierRef, note: stockReceipts.note,
        receivedBy: users.fullName, createdAt: stockReceipts.createdAt,
      })
      .from(stockReceipts).leftJoin(users, eq(users.id, stockReceipts.receivedBy))
      .where(eq(stockReceipts.id, id));
    if (!r) throw new NotFoundException("Delivery not found");
    const lines = await tx
      .select({
        productId: stockReceiptLines.productId, name: products.name, unit: products.unit,
        qtyMilli: stockReceiptLines.qtyMilli, unitCostCents: stockReceiptLines.unitCostCents,
      })
      .from(stockReceiptLines).innerJoin(products, eq(products.id, stockReceiptLines.productId))
      .where(eq(stockReceiptLines.receiptId, id))
      .orderBy(asc(products.name));
    const canSeeCost = ctx.permissions.has("finance.view_cost");
    return {
      ...r,
      createdAt: r.createdAt.toISOString(),
      lines: lines.map(({ unitCostCents, ...l }) => ({ ...l, ...(canSeeCost && { unitCostCents }) })),
    };
  }

  // adjustments

  /** Runs inside the idempotency transaction. */
  async adjust(tx: Tx, ctx: RequestContext, input: AdjustInput) {
    await this.branch(tx, input.branchId);
    const product = await this.product(tx, input.productId);
    wholeUnits(product, input.qtyMilli, "Quantity");
    if (input.reason === "OTHER" && !input.note) {
      throw new BadRequestException({ message: "Say what happened", issues: [{ path: "note", message: "A note is required when the reason is Other" }] });
    }

    const current = await this.level(tx, ctx, input.branchId, input.productId, true);
    const change = input.mode === "COUNT" ? input.qtyMilli - current.qtyMilli : input.qtyMilli;
    if (change === 0) {
      return { changed: false, qtyMilli: current.qtyMilli, message: "The count matches the system; nothing to change" };
    }
    if (current.qtyMilli + change < 0) {
      throw new BadRequestException({
        message: `Only ${current.qtyMilli / 1000} in stock: you cannot remove ${-change / 1000}`,
        issues: [{ path: "qtyMilli", message: "This would leave less than zero in stock" }],
      });
    }

    const balance = await this.move(tx, ctx, {
      branchId: input.branchId, productId: input.productId, kind: "ADJUST", change, reason: input.reason, note: input.note,
    });
    await this.audit.record(tx, ctx, {
      action: "stock.adjust", entityType: "product", entityId: input.productId,
      before: { branchId: input.branchId, qtyMilli: current.qtyMilli },
      after: { branchId: input.branchId, qtyMilli: balance, change, reason: input.reason },
      reason: input.note,
    });
    return { changed: true, qtyMilli: balance, changeMilli: change };
  }

  // history

  movements(ctx: RequestContext, branchId: string, productId: string, limit: number) {
    return this.tdb.run(ctx, async (tx) => {
      await this.branch(tx, branchId);
      const rows = await tx
        .select({
          id: stockMovements.id, kind: stockMovements.kind, changeMilli: stockMovements.qtyChangeMilli,
          balanceAfterMilli: stockMovements.balanceAfterMilli, reason: stockMovements.reason, note: stockMovements.note,
          receiptNumber: stockReceipts.number, user: users.fullName, createdAt: stockMovements.createdAt,
        })
        .from(stockMovements)
        .leftJoin(stockReceipts, eq(stockReceipts.id, stockMovements.receiptId))
        .leftJoin(users, eq(users.id, stockMovements.userId))
        .where(and(eq(stockMovements.branchId, branchId), eq(stockMovements.productId, productId)))
        .orderBy(desc(stockMovements.id))
        .limit(limit);
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }

  //  helpers

  private async move(tx: Tx, ctx: RequestContext, m: {
    branchId: string; productId: string; kind: string; change: number;
    reason?: string; note?: string | null; receiptId?: string;
  }): Promise<number> {
    const [level] = await tx
      .insert(stockLevels)
      .values({ tenantId: ctx.tenantId, branchId: m.branchId, productId: m.productId, qtyMilli: m.change })
      .onConflictDoUpdate({
        target: [stockLevels.tenantId, stockLevels.branchId, stockLevels.productId],
        set: { qtyMilli: sql`${stockLevels.qtyMilli} + ${m.change}`, updatedAt: sql`now()` },
      })
      .returning({ qtyMilli: stockLevels.qtyMilli });
    await tx.insert(stockMovements).values({
      tenantId: ctx.tenantId, branchId: m.branchId, productId: m.productId, kind: m.kind,
      qtyChangeMilli: m.change, balanceAfterMilli: level!.qtyMilli, reason: m.reason ?? null,
      note: m.note ?? null, receiptId: m.receiptId ?? null, userId: ctx.userId,
    });
    return level!.qtyMilli;
  }

  /** The level row for a product in a branch, created at zero if it does not exist yet. */
  private async level(tx: Tx, ctx: RequestContext, branchId: string, productId: string, lock = false) {
    await tx.insert(stockLevels).values({ tenantId: ctx.tenantId, branchId, productId }).onConflictDoNothing();
    const q = tx.select({ qtyMilli: stockLevels.qtyMilli, reorderLevelMilli: stockLevels.reorderLevelMilli })
      .from(stockLevels)
      .where(and(eq(stockLevels.branchId, branchId), eq(stockLevels.productId, productId)));
    const [row] = lock ? await q.for("update") : await q;
    return row!;
  }

  private async branch(tx: Tx, id: string) {
    const [b] = await tx.select({ id: branches.id, code: branches.code }).from(branches).where(eq(branches.id, id));
    if (!b) throw new NotFoundException("Branch not found");
    return b;
  }

  private async product(tx: Tx, id: string) {
    const [p] = await tx.select({ id: products.id, name: products.name, unit: products.unit }).from(products).where(eq(products.id, id));
    if (!p) throw new NotFoundException("Product not found");
    return p;
  }
}

function wholeUnits(product: { name: string; unit: string }, qtyMilli: number, label: string) {
  if (WHOLE_UNITS.has(product.unit) && qtyMilli % 1000 !== 0) {
    throw new BadRequestException({
      message: `${product.name} is counted in whole units`,
      issues: [{ path: label === "Quantity" ? "qtyMilli" : "reorderLevelMilli", message: `${label} must be a whole number` }],
    });
  }
}