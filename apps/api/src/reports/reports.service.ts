import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "@kyapta/db";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import type { RequestContext } from "../common/context.js";

const TZ = "Africa/Nairobi";
const MAX_DAYS = 366;
type Method = "CASH" | "MPESA" | "CARD";

export interface ReportQuery { from: string; to: string; branchId?: string }

/**
 * Reports (Feature 9): read-only figures for managers (reports.view).
 *  - sales count on the day they were made, refunds on the day they were given (Nairobi time)
 *  - takings are what customers paid (after cash rounding); net takings take refunds off
 *  - profit = sales excluding VAT − cost of goods sold. Goods that come back into stock give
 *    their cost back; damaged returns do not. Each sale line remembers its buying price;
 *    older sales use the product's current one, and the report says how much that covers
 *  - the VAT summary is net of refunds, split as the KRA VAT3 return asks: standard-rated,
 *    zero-rated and exempt sales
 *  - buying prices and profit are only shown to people with finance.view_cost
 */
@Injectable()
export class ReportsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb) {}

  summary(ctx: RequestContext, q: ReportQuery) {
    const days = daysBetween(q.from, q.to);
    if (days < 1) throw new BadRequestException({ message: "The start date must be on or before the end date", issues: [{ path: "from", message: "After the end date" }] });
    if (days > MAX_DAYS) throw new BadRequestException({ message: "Choose a range of at most a year", issues: [{ path: "from", message: "Range too long" }] });
    const canSeeCost = ctx.permissions.has("finance.view_cost");

    return this.tdb.run(ctx, async (tx) => {
      const on = (alias: string, col = "created_at") =>
        sql`(${sql.raw(`${alias}.${col}`)} at time zone ${TZ})::date between ${q.from}::date and ${q.to}::date`;
      const at = (alias: string) => (q.branchId ? sql`and ${sql.raw(alias)}.branch_id = ${q.branchId}::uuid` : sql``);
      const cost = sql.raw("coalesce(l.unit_cost_cents, p.cost_price_cents)");

      // ---------------------------------------------------------------- totals
      const [s] = await rows<Record<string, string>>(tx, sql`
        select count(*) filter (where status = 'COMPLETED') as count,
               count(*) filter (where status = 'VOIDED') as voided,
               coalesce(sum(amount_due_cents) filter (where status = 'COMPLETED'), 0) as takings,
               coalesce(sum(tax_cents) filter (where status = 'COMPLETED'), 0) as tax,
               coalesce(sum(net_cents) filter (where status = 'COMPLETED'), 0) as net,
               coalesce(sum(discount_cents) filter (where status = 'COMPLETED'), 0) as discount,
               coalesce(sum(change_cents) filter (where status = 'COMPLETED'), 0) as change
          from sales s where ${on("s")} ${at("s")}`);
      const [r] = await rows<Record<string, string>>(tx, sql`
        select count(*) as count, coalesce(sum(amount_cents), 0) as amount,
               coalesce(sum(tax_cents), 0) as tax, coalesce(sum(net_cents), 0) as net
          from refunds r where ${on("r")} ${at("r")}`);
      const salesCount = n(s!.count);
      const takings = n(s!.takings);
      const refunds = n(r!.amount);
      const revenue = n(s!.net) - n(r!.net);

      // ----------------------------------------------------------------- profit
      let profit: Record<string, number> | undefined;
      if (canSeeCost) {
        const [c] = await rows<Record<string, string>>(tx, sql`
          select coalesce(sum(round(l.qty_milli * ${cost} / 1000.0)), 0) as cogs,
                 coalesce(sum(l.net_cents) filter (where l.unit_cost_cents is null and p.cost_price_cents is not null), 0) as estimated,
                 coalesce(sum(l.net_cents) filter (where ${cost} is null), 0) as unknown
            from sale_lines l join sales s on s.id = l.sale_id join products p on p.id = l.product_id
           where s.status = 'COMPLETED' and ${on("s")} ${at("s")}`);
        const [back] = await rows<Record<string, string>>(tx, sql`
          select coalesce(sum(round(rl.qty_milli * ${cost} / 1000.0)) filter (where r.restock), 0) as cogs
            from refund_lines rl join refunds r on r.id = rl.refund_id
            join sale_lines l on l.id = rl.sale_line_id join products p on p.id = rl.product_id
           where ${on("r")} ${at("r")}`);
        const cogs = n(c!.cogs) - n(back!.cogs);
        profit = {
          cogsCents: cogs,
          grossProfitCents: revenue - cogs,
          marginBp: revenue > 0 ? Math.round(((revenue - cogs) * 10_000) / revenue) : 0,
          estimatedCostSalesCents: n(c!.estimated), // sold before sale lines kept their cost
          noCostSalesCents: n(c!.unknown),          // products with no buying price at all
        };
      }

      // ------------------------------------------------------------------ daily
      const daily = new Map<string, { date: string; salesCount: number; takingsCents: number; refundsCents: number; netCents: number }>();
      for (const d of eachDay(q.from, q.to)) daily.set(d, { date: d, salesCount: 0, takingsCents: 0, refundsCents: 0, netCents: 0 });
      for (const row of await rows<Record<string, string>>(tx, sql`
        select to_char((s.created_at at time zone ${TZ})::date, 'YYYY-MM-DD') as d, count(*) as count, sum(amount_due_cents) as takings
          from sales s where s.status = 'COMPLETED' and ${on("s")} ${at("s")} group by 1`)) {
        const day = daily.get(row.d!)!;
        day.salesCount = n(row.count);
        day.takingsCents = n(row.takings);
      }
      for (const row of await rows<Record<string, string>>(tx, sql`
        select to_char((r.created_at at time zone ${TZ})::date, 'YYYY-MM-DD') as d, sum(amount_cents) as amount
          from refunds r where ${on("r")} ${at("r")} group by 1`)) {
        daily.get(row.d!)!.refundsCents = n(row.amount);
      }
      for (const day of daily.values()) day.netCents = day.takingsCents - day.refundsCents;

      // ------------------------------------------------------- payment methods
      const byMethod: Record<Method, number> = { CASH: 0, MPESA: 0, CARD: 0 };
      for (const row of await rows<Record<string, string>>(tx, sql`
        select p.method, sum(p.amount_cents) as amount from sale_payments p join sales s on s.id = p.sale_id
         where s.status = 'COMPLETED' and ${on("s")} ${at("s")} group by p.method`)) byMethod[row.method as Method] += n(row.amount);
      byMethod.CASH -= n(s!.change);
      for (const row of await rows<Record<string, string>>(tx, sql`
        select method, sum(amount_cents) as amount from refunds r where ${on("r")} ${at("r")} group by method`)) byMethod[row.method as Method] -= n(row.amount);

      // ------------------------------------------------------------ best sellers
      const top = await rows<Record<string, string>>(tx, sql`
        with sold as (
          select l.product_id, sum(l.qty_milli) as qty, sum(l.total_cents) as total, sum(l.net_cents) as net,
                 sum(round(l.qty_milli * ${cost} / 1000.0)) as cogs
            from sale_lines l join sales s on s.id = l.sale_id join products p on p.id = l.product_id
           where s.status = 'COMPLETED' and ${on("s")} ${at("s")} group by l.product_id
        ), back as (
          select rl.product_id, sum(rl.qty_milli) as qty, sum(rl.total_cents) as total, sum(rl.net_cents) as net,
                 coalesce(sum(round(rl.qty_milli * ${cost} / 1000.0)) filter (where r.restock), 0) as cogs
            from refund_lines rl join refunds r on r.id = rl.refund_id
            join sale_lines l on l.id = rl.sale_line_id join products p on p.id = rl.product_id
           where ${on("r")} ${at("r")} group by rl.product_id
        )
        select p.id, p.name, p.unit,
               coalesce(sold.qty, 0) - coalesce(back.qty, 0) as qty,
               coalesce(sold.total, 0) - coalesce(back.total, 0) as total,
               coalesce(sold.net, 0) - coalesce(back.net, 0) as net,
               coalesce(sold.cogs, 0) - coalesce(back.cogs, 0) as cogs,
               p.cost_price_cents is not null as has_cost
          from sold full outer join back using (product_id)
          join products p on p.id = product_id
         order by 5 desc, p.name limit 20`);

      // ---------------------------------------------------------------- cashiers
      const cashiers = await rows<Record<string, string>>(tx, sql`
        select u.id, u.full_name as name,
               count(*) filter (where s.status = 'COMPLETED') as count,
               coalesce(sum(s.amount_due_cents) filter (where s.status = 'COMPLETED'), 0) as takings,
               count(*) filter (where s.status = 'VOIDED') as voided,
               coalesce(sum(s.discount_cents) filter (where s.status = 'COMPLETED'), 0) as discount
          from sales s join users u on u.id = s.cashier_id
         where ${on("s")} ${at("s")} group by u.id, u.full_name order by 4 desc`);
      const variance = new Map((await rows<Record<string, string>>(tx, sql`
        select cashier_id, count(*) as shifts, sum(variance_cents) as variance,
               count(*) filter (where variance_cents < 0) as short
          from shifts sh where sh.status = 'CLOSED' and ${on("sh", "closed_at")} ${at("sh")} group by cashier_id`))
        .map((v) => [v.cashier_id!, v]));

      // ---------------------------------------------------------------- branches
      const branches = q.branchId ? null : await rows<Record<string, string>>(tx, sql`
        select b.id, b.code, b.name,
               (select count(*) from sales s where s.branch_id = b.id and s.status = 'COMPLETED' and ${on("s")}) as count,
               (select coalesce(sum(amount_due_cents), 0) from sales s where s.branch_id = b.id and s.status = 'COMPLETED' and ${on("s")}) as takings,
               (select coalesce(sum(amount_cents), 0) from refunds r where r.branch_id = b.id and ${on("r")}) as refunds
          from branches b order by b.code`);

      // --------------------------------------------------------------------- VAT
      const vat = new Map<string, { category: string; salesExVatCents: number; vatCents: number; salesCents: number }>();
      for (const c of ["STANDARD", "ZERO_RATED", "EXEMPT", "NON_VAT"]) vat.set(c, { category: c, salesExVatCents: 0, vatCents: 0, salesCents: 0 });
      for (const row of await rows<Record<string, string>>(tx, sql`
        select l.tax_category as c, sum(l.net_cents) as net, sum(l.tax_cents) as tax, sum(l.total_cents) as total
          from sale_lines l join sales s on s.id = l.sale_id
         where s.status = 'COMPLETED' and ${on("s")} ${at("s")} group by 1`)) {
        const v = vat.get(row.c!)!;
        v.salesExVatCents += n(row.net); v.vatCents += n(row.tax); v.salesCents += n(row.total);
      }
      for (const row of await rows<Record<string, string>>(tx, sql`
        select l.tax_category as c, sum(rl.net_cents) as net, sum(rl.tax_cents) as tax, sum(rl.total_cents) as total
          from refund_lines rl join refunds r on r.id = rl.refund_id join sale_lines l on l.id = rl.sale_line_id
         where ${on("r")} ${at("r")} group by 1`)) {
        const v = vat.get(row.c!)!;
        v.salesExVatCents -= n(row.net); v.vatCents -= n(row.tax); v.salesCents -= n(row.total);
      }

      return {
        from: q.from, to: q.to, branchId: q.branchId ?? null,
        totals: {
          salesCount, voidedCount: n(s!.voided), takingsCents: takings,
          refundsCount: n(r!.count), refundsCents: refunds, netTakingsCents: takings - refunds,
          averageSaleCents: salesCount ? Math.round(takings / salesCount) : 0,
          discountCents: n(s!.discount), vatCents: n(s!.tax) - n(r!.tax), salesExVatCents: revenue,
          ...(profit && { profit }),
        },
        daily: [...daily.values()],
        byMethod,
        topProducts: top.map((t) => ({
          productId: t.id, name: t.name, unit: t.unit, qtyMilli: n(t.qty), salesCents: n(t.total), salesExVatCents: n(t.net),
          ...(canSeeCost && { profitCents: t.has_cost ? n(t.net) - n(t.cogs) : null }),
        })),
        cashiers: cashiers.map((c) => {
          const v = variance.get(c.id!);
          return {
            userId: c.id, name: c.name, salesCount: n(c.count), takingsCents: n(c.takings),
            averageSaleCents: n(c.count) ? Math.round(n(c.takings) / n(c.count)) : 0,
            voidedCount: n(c.voided), discountCents: n(c.discount),
            shiftsClosed: v ? n(v.shifts) : 0, shiftsShort: v ? n(v.short) : 0, varianceCents: v ? n(v.variance) : 0,
          };
        }),
        branches: branches?.map((b) => ({
          branchId: b.id, code: b.code, name: b.name, salesCount: n(b.count),
          takingsCents: n(b.takings), refundsCents: n(b.refunds), netTakingsCents: n(b.takings) - n(b.refunds),
        })) ?? null,
        vat: [...vat.values()].filter((v) => v.salesCents !== 0 || v.category !== "NON_VAT"),
      };
    });
  }

  /** What needs attention now: stock running out and tills still open. */
  alerts(ctx: RequestContext) {
    return this.tdb.run(ctx, async (tx) => {
      const [stock] = await rows<Record<string, string>>(tx, sql`
        select count(*) filter (where coalesce(sl.qty_milli, 0) <= 0) as out,
               count(*) filter (where coalesce(sl.qty_milli, 0) > 0 and sl.qty_milli <= sl.reorder_level_milli) as low
          from products p cross join branches b
          left join stock_levels sl on sl.product_id = p.id and sl.branch_id = b.id
         where p.status = 'ACTIVE'`);
      const running = await rows<Record<string, string>>(tx, sql`
        select p.name, p.unit, b.name as branch, sl.qty_milli as qty, sl.reorder_level_milli as reorder
          from stock_levels sl join products p on p.id = sl.product_id join branches b on b.id = sl.branch_id
         where p.status = 'ACTIVE' and sl.reorder_level_milli > 0 and sl.qty_milli <= sl.reorder_level_milli
         order by sl.qty_milli::numeric / sl.reorder_level_milli, p.name limit 6`);
      const open = await rows<Record<string, string>>(tx, sql`
        select sh.id, u.full_name as cashier, b.name as branch, sh.opened_at
          from shifts sh join users u on u.id = sh.cashier_id join branches b on b.id = sh.branch_id
         where sh.status = 'OPEN' order by sh.opened_at`);
      return {
        stock: { outCount: n(stock!.out), lowCount: n(stock!.low) },
        runningLow: running.map((x) => ({ name: x.name, unit: x.unit, branch: x.branch, qtyMilli: n(x.qty), reorderLevelMilli: n(x.reorder) })),
        openShifts: open.map((o) => ({ id: o.id, cashier: o.cashier, branch: o.branch, openedAt: new Date(o.opened_at!).toISOString() })),
      };
    });
  }
}

async function rows<T>(tx: Tx, query: SQL): Promise<T[]> {
  return (await tx.execute(query)).rows as T[];
}

const n = (v: string | number | null | undefined) => (v == null ? 0 : Number(v));

function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}