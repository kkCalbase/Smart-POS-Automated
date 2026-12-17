"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { formatMoney } from "@kyapta/money";
import { api, type Branch, type ReportSummary } from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { DailyChart } from "@/components/daily-chart";
import { METHOD_LABEL } from "@/components/sale-receipt";
import { addDays, firstOfMonth, nairobiDay, shortDay } from "@/lib/dates";
import { downloadCsv, shillings } from "@/lib/csv";
import { formatQty } from "@/lib/quantity";

const money = (c: number) => formatMoney(c).replace("KES ", "");
const VAT_LABEL: Record<string, string> = {
  STANDARD: "Standard-rated (16%)", ZERO_RATED: "Zero-rated", EXEMPT: "Exempt", NON_VAT: "Not VAT registered",
};

type Preset = "today" | "yesterday" | "7d" | "30d" | "month" | "lastMonth" | "custom";

function range(p: Preset, today: string): [string, string] {
  switch (p) {
    case "today": return [today, today];
    case "yesterday": return [addDays(today, -1), addDays(today, -1)];
    case "7d": return [addDays(today, -6), today];
    case "30d": return [addDays(today, -29), today];
    case "month": return [firstOfMonth(today), today];
    case "lastMonth": return [firstOfMonth(today, 1), addDays(firstOfMonth(today), -1)];
    default: return [today, today];
  }
}

/**
 * Reports: how the business is doing over any dates and branch. Takings and
 * refunds, profit (for people who may see buying prices), payment methods, best
 * sellers, cashiers, branches, and the VAT figures for the monthly KRA return.
 */
export default function ReportsPage() {
  const { can } = useMe();
  const today = nairobiDay();
  const [preset, setPreset] = useState<Preset>("7d");
  const [[from, to], setDates] = useState<[string, string]>(() => range("7d", today));
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [data, setData] = useState<ReportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => { api<Branch[]>("/branches").then(setBranches).catch(() => undefined); }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<ReportSummary>(`/reports/summary?from=${from}&to=${to}${branchId ? `&branchId=${branchId}` : ""}`));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the report");
    } finally {
      setLoading(false);
    }
  }, [from, to, branchId]);
  useEffect(() => { void load(); }, [load]);

  if (!can("reports.view")) return <div className="alert error">You do not have permission to see reports.</div>;

  const pick = (p: Preset) => { setPreset(p); if (p !== "custom") setDates(range(p, today)); };
  const t = data?.totals;
  const branchName = branches.find((b) => b.id === branchId)?.name ?? "All branches";
  const file = (what: string) => `kyapta-${what}-${from}-to-${to}.csv`;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Reports</h1>
          <p className="muted">{branchName} · {from === to ? shortDay(from) : `${shortDay(from)} to ${shortDay(to)}`}{loading ? " · updating…" : ""}</p>
        </div>
      </div>

      {/* filters: one row, above everything they change */}
      <div className="row wrap filters">
        <div className="segmented">
          {([["today", "Today"], ["yesterday", "Yesterday"], ["7d", "7 days"], ["30d", "30 days"], ["month", "This month"], ["lastMonth", "Last month"]] as [Preset, string][]).map(([p, label]) => (
            <button key={p} type="button" className={preset === p ? "on" : ""} onClick={() => pick(p)}>{label}</button>
          ))}
        </div>
        <input type="date" value={from} max={to} onChange={(e) => { setPreset("custom"); setDates([e.target.value || from, to]); }} style={{ width: "auto" }} aria-label="From" />
        <span className="muted">to</span>
        <input type="date" value={to} min={from} max={today} onChange={(e) => { setPreset("custom"); setDates([from, e.target.value || to]); }} style={{ width: "auto" }} aria-label="To" />
        {branches.length > 1 && (
          <select value={branchId} onChange={(e) => setBranchId(e.target.value)} style={{ width: "auto" }}>
            <option value="">All branches</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
          </select>
        )}
      </div>

      {error && <div className="alert error">{error}</div>}

      {t && data && (
        <>
          <div className="stat-row">
            <Tile label="Net takings" value={formatMoney(t.netTakingsCents)} hero />
            <Tile label="Sales" value={String(t.salesCount)} sub={t.salesCount ? `average ${formatMoney(t.averageSaleCents)}` : undefined} />
            <Tile label="Refunds" value={formatMoney(t.refundsCents)} sub={t.refundsCount ? `${t.refundsCount} credit note${t.refundsCount === 1 ? "" : "s"}` : undefined} />
            {t.profit && <Tile label="Gross profit" value={formatMoney(t.profit.grossProfitCents)} sub={`${(t.profit.marginBp / 100).toFixed(1)}% margin`} />}
            <Tile label="VAT collected" value={formatMoney(t.vatCents)} />
          </div>
          {t.profit && (t.profit.noCostSalesCents > 0 || t.profit.estimatedCostSalesCents > 0) && (
            <p className="muted small" style={{ margin: 0 }}>
              {t.profit.noCostSalesCents > 0 && <>Profit leaves out {formatMoney(t.profit.noCostSalesCents)} of sales of products with no buying price. </>}
              {t.profit.estimatedCostSalesCents > 0 && <>For {formatMoney(t.profit.estimatedCostSalesCents)} of older sales, today&apos;s buying price is used.</>}
            </p>
          )}

          <section className="card stack">
            <SectionHead title="Net takings by day" onExport={() => downloadCsv(file("daily"),
              ["Date", "Sales", "Takings (KES)", "Refunds (KES)", "Net takings (KES)"],
              data.daily.map((d) => [d.date, d.salesCount, shillings(d.takingsCents), shillings(d.refundsCents), shillings(d.netCents)]))} />
            <DailyChart label="Net takings by day" width={1060} height={240} days={data.daily.map((d) => ({
              date: d.date, cents: d.netCents,
              detail: `${d.salesCount} sale${d.salesCount === 1 ? "" : "s"}${d.refundsCents ? `, refunds ${formatMoney(d.refundsCents)}` : ""}`,
            }))} />
            <details>
              <summary className="small">Show as a table</summary>
              <table>
                <thead><tr><th>Day</th><th className="num">Sales</th><th className="num">Takings</th><th className="num">Refunds</th><th className="num">Net</th></tr></thead>
                <tbody>
                  {data.daily.map((d) => (
                    <tr key={d.date}><td>{shortDay(d.date)}</td><td className="num">{d.salesCount}</td><td className="num">{money(d.takingsCents)}</td>
                      <td className="num">{d.refundsCents ? `−${money(d.refundsCents)}` : "—"}</td><td className="num"><strong>{money(d.netCents)}</strong></td></tr>
                  ))}
                </tbody>
              </table>
            </details>
          </section>

          <div className="report-grid">
            <section className="card stack">
              <SectionHead title="How customers paid" />
              <table>
                <tbody>
                  {(["CASH", "MPESA", "CARD", ...(data.byMethod.ACCOUNT ? ["ACCOUNT" as const] : [])] as const).map((m) => (
                    <tr key={m}><td>{METHOD_LABEL[m]}</td><td className="num">{money(data.byMethod[m])}</td>
                      <td className="num muted small">{t.netTakingsCents > 0 ? `${Math.round((data.byMethod[m] / t.netTakingsCents) * 100)}%` : ""}</td></tr>
                  ))}
                  <tr className="total-row"><td>Net takings</td><td className="num">{money(t.netTakingsCents)}</td><td /></tr>
                </tbody>
              </table>
              <p className="muted small" style={{ margin: 0 }}>Cash is after change given; each method is after refunds paid by it.
                {data.byMethod.ACCOUNT ? " On account is sold now, paid later." : ""}</p>
            </section>

            <section className="card stack">
              <SectionHead title="Customer credit" />
              <table>
                <tbody>
                  <tr><td>Sold on account</td><td className="num">{money(data.accounts.soldOnAccountCents)}</td></tr>
                  <tr><td>Paid back by customers ({data.accounts.paymentsCount})</td><td className="num">{money(data.accounts.paidBackCents)}</td></tr>
                  <tr className="total-row"><td>Owed to you now, all branches</td><td className="num">{money(data.accounts.owedNowCents)}</td></tr>
                </tbody>
              </table>
              <p className="muted small" style={{ margin: 0 }}>
                {data.accounts.customersOwing} customer{data.accounts.customersOwing === 1 ? "" : "s"} owe money. <Link href="/customers">See who</Link>
              </p>
            </section>

            <section className="card stack">
              <SectionHead title="VAT for the KRA return" onExport={() => downloadCsv(file("vat"),
                ["Category", "Sales excluding VAT (KES)", "VAT (KES)", "Sales including VAT (KES)"],
                data.vat.map((v) => [VAT_LABEL[v.category]!, shillings(v.salesExVatCents), shillings(v.vatCents), shillings(v.salesCents)]))} />
              <table>
                <thead><tr><th>Sales</th><th className="num">Excl. VAT</th><th className="num">VAT</th></tr></thead>
                <tbody>
                  {data.vat.map((v) => (
                    <tr key={v.category}><td>{VAT_LABEL[v.category]}</td><td className="num">{money(v.salesExVatCents)}</td><td className="num">{money(v.vatCents)}</td></tr>
                  ))}
                  <tr className="total-row"><td>Total</td>
                    <td className="num">{money(data.vat.reduce((s, v) => s + v.salesExVatCents, 0))}</td>
                    <td className="num">{money(data.vat.reduce((s, v) => s + v.vatCents, 0))}</td></tr>
                </tbody>
              </table>
              <p className="muted small" style={{ margin: 0 }}>After refunds. Output VAT only: VAT you paid on purchases is not tracked yet.</p>
            </section>
          </div>

          <section className="card stack">
            <SectionHead title="Best sellers" onExport={() => downloadCsv(file("products"),
              ["Product", "Quantity", "Sales incl. VAT (KES)", "Sales excl. VAT (KES)", ...(t.profit ? ["Gross profit (KES)"] : [])],
              data.topProducts.map((p) => [p.name, p.qtyMilli / 1000, shillings(p.salesCents), shillings(p.salesExVatCents),
                ...(t.profit ? [p.profitCents == null ? "" : shillings(p.profitCents)] : [])]))} />
            {data.topProducts.length === 0 ? <p className="muted" style={{ margin: 0 }}>Nothing sold in these dates.</p> : (
              <table>
                <thead><tr><th>Product</th><th className="num">Sold</th><th className="num">Sales</th>{t.profit && <><th className="num">Profit</th><th className="num">Margin</th></>}</tr></thead>
                <tbody>
                  {data.topProducts.map((p) => (
                    <tr key={p.productId}>
                      <td>{p.name}</td><td className="num">{formatQty(p.qtyMilli, p.unit)}</td><td className="num"><strong>{money(p.salesCents)}</strong></td>
                      {t.profit && <>
                        <td className="num">{p.profitCents == null ? <span className="muted" title="No buying price">—</span> : money(p.profitCents)}</td>
                        <td className="num">{p.profitCents == null || p.salesExVatCents <= 0 ? "—" : <MarginPill bp={Math.round((p.profitCents * 10_000) / p.salesExVatCents)} />}</td>
                      </>}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card stack">
            <SectionHead title="Cashiers" onExport={() => downloadCsv(file("cashiers"),
              ["Cashier", "Sales", "Takings (KES)", "Average sale (KES)", "Voids", "Discounts (KES)", "Shifts closed", "Shifts short", "Over/short (KES)"],
              data.cashiers.map((c) => [c.name, c.salesCount, shillings(c.takingsCents), shillings(c.averageSaleCents), c.voidedCount,
                shillings(c.discountCents), c.shiftsClosed, c.shiftsShort, shillings(c.varianceCents)]))} />
            {data.cashiers.length === 0 ? <p className="muted" style={{ margin: 0 }}>No sales in these dates.</p> : (
              <table>
                <thead><tr><th>Cashier</th><th className="num">Sales</th><th className="num">Takings</th><th className="num">Average</th><th className="num">Voids</th><th className="num">Discounts</th><th className="num">Cash-ups</th><th className="num">Over / short</th></tr></thead>
                <tbody>
                  {data.cashiers.map((c) => (
                    <tr key={c.userId}>
                      <td>{c.name}</td><td className="num">{c.salesCount}</td><td className="num"><strong>{money(c.takingsCents)}</strong></td>
                      <td className="num">{money(c.averageSaleCents)}</td>
                      <td className="num">{c.voidedCount || "—"}</td><td className="num">{c.discountCents ? money(c.discountCents) : "—"}</td>
                      <td className="num">{c.shiftsClosed ? `${c.shiftsClosed}${c.shiftsShort ? ` (${c.shiftsShort} short)` : ""}` : "—"}</td>
                      <td className="num">{c.shiftsClosed === 0 ? "—" : c.varianceCents === 0 ? <span className="pill good">Exact</span>
                        : <span className={`pill ${c.varianceCents < 0 ? "bad" : "warn"}`}>{c.varianceCents < 0 ? "Short " : "Over "}{money(Math.abs(c.varianceCents))}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {data.branches && data.branches.length > 1 && (
            <section className="card stack">
              <SectionHead title="Branches" />
              <table>
                <thead><tr><th>Branch</th><th className="num">Sales</th><th className="num">Takings</th><th className="num">Refunds</th><th className="num">Net takings</th></tr></thead>
                <tbody>
                  {data.branches.map((b) => (
                    <tr key={b.branchId} className="clickable-row" onClick={() => setBranchId(b.branchId)}>
                      <td>{b.code} · {b.name}</td><td className="num">{b.salesCount}</td><td className="num">{money(b.takingsCents)}</td>
                      <td className="num">{b.refundsCents ? `−${money(b.refundsCents)}` : "—"}</td><td className="num"><strong>{money(b.netTakingsCents)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function Tile({ label, value, sub, hero }: { label: string; value: string; sub?: string; hero?: boolean }) {
  return (
    <div className={`stat${hero ? " hero" : ""}`}>
      <span className="muted small">{label}</span>
      <strong>{value}</strong>
      {sub && <span className="muted small">{sub}</span>}
    </div>
  );
}

function SectionHead({ title, onExport }: { title: string; onExport?: () => void }) {
  return (
    <div className="row" style={{ justifyContent: "space-between" }}>
      <h3 style={{ margin: 0 }}>{title}</h3>
      {onExport && <button type="button" className="secondary small" onClick={onExport}>Export to Excel</button>}
    </div>
  );
}

function MarginPill({ bp }: { bp: number }) {
  return <span className={`pill ${bp < 0 ? "bad" : bp < 1000 ? "warn" : "good"}`}>{(bp / 100).toFixed(1)}%</span>;
}