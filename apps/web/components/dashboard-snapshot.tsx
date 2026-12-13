"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatMoney } from "@kyapta/money";
import { api, type ReportAlerts, type ReportSummary, type Shift } from "@/lib/api";
import { useMe } from "./app-shell";
import { DailyChart } from "./daily-chart";
import { addDays, nairobiDay } from "@/lib/dates";
import { formatQty } from "@/lib/quantity";

/**
 * The top of the dashboard. Managers see today against the same day last week,
 * the last two weeks, best sellers, and what needs attention. Cashiers see their
 * shift and a way into the till.
 */
export function DashboardSnapshot() {
  const { me, can } = useMe();
  if (can("reports.view")) return <ManagerSnapshot />;
  if (can("sales.sell")) return <CashierSnapshot name={me.user.fullName} />;
  return null;
}

function ManagerSnapshot() {
  const today = nairobiDay();
  const [now, setNow] = useState<ReportSummary | null>(null);
  const [lastWeek, setLastWeek] = useState<ReportSummary | null>(null);
  const [fortnight, setFortnight] = useState<ReportSummary | null>(null);
  const [week, setWeek] = useState<ReportSummary | null>(null);
  const [alerts, setAlerts] = useState<ReportAlerts | null>(null);

  useEffect(() => {
    const get = (from: string, to: string) => api<ReportSummary>(`/reports/summary?from=${from}&to=${to}`);
    get(today, today).then(setNow).catch(() => undefined);
    get(addDays(today, -7), addDays(today, -7)).then(setLastWeek).catch(() => undefined);
    get(addDays(today, -13), today).then(setFortnight).catch(() => undefined);
    get(addDays(today, -6), today).then(setWeek).catch(() => undefined);
    api<ReportAlerts>("/reports/alerts").then(setAlerts).catch(() => undefined);
  }, [today]);

  const t = now?.totals;
  return (
    <div className="stack">
      <div className="stat-row">
        <Compare label="Net takings today" cents={t?.netTakingsCents} before={lastWeek?.totals.netTakingsCents} hero />
        <Compare label="Sales today" count={t?.salesCount} before={lastWeek?.totals.salesCount} />
        {t?.profit && <Compare label="Gross profit today" cents={t.profit.grossProfitCents} before={lastWeek?.totals.profit?.grossProfitCents} />}
        {now && now.accounts.owedNowCents > 0 && (
          <div className="stat">
            <span className="muted small">Owed to you</span>
            <strong>{formatMoney(now.accounts.owedNowCents)}</strong>
            <Link href="/customers" className="small">{now.accounts.customersOwing} customer{now.accounts.customersOwing === 1 ? "" : "s"}</Link>
          </div>
        )}
        <div className="stat">
          <span className="muted small">Needs attention</span>
          <strong style={{ fontSize: 18 }}>
            {alerts ? `${alerts.stock.lowCount} low · ${alerts.stock.outCount} out` : "…"}
          </strong>
          <Link href="/stock" className="small">Stock</Link>
        </div>
      </div>

      <div className="report-grid wide-left">
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3 style={{ margin: 0 }}>Last 14 days</h3>
            <Link href="/reports" className="small">All reports</Link>
          </div>
          {fortnight && <DailyChart label="Net takings, last 14 days" height={190} days={fortnight.daily.map((d) => ({
            date: d.date, cents: d.netCents, detail: `${d.salesCount} sale${d.salesCount === 1 ? "" : "s"}`,
          }))} />}
        </section>

        <section className="card stack">
          <h3 style={{ margin: 0 }}>Best sellers, 7 days</h3>
          {week?.topProducts.length === 0 && <p className="muted" style={{ margin: 0 }}>No sales yet.</p>}
          <table>
            <tbody>
              {week?.topProducts.slice(0, 5).map((p) => (
                <tr key={p.productId}>
                  <td>{p.name}</td><td className="num muted small">{formatQty(p.qtyMilli, p.unit)}</td>
                  <td className="num"><strong>{formatMoney(p.salesCents).replace("KES ", "")}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>

      {alerts && (alerts.runningLow.length > 0 || alerts.openShifts.length > 0) && (
        <div className="report-grid">
          {alerts.runningLow.length > 0 && (
            <section className="card stack">
              <h3 style={{ margin: 0 }}>Running low</h3>
              <table>
                <tbody>
                  {alerts.runningLow.map((x, i) => (
                    <tr key={i}>
                      <td>{x.name}<div className="muted small">{x.branch}</div></td>
                      <td className="num"><span className="pill warn">{formatQty(x.qtyMilli, x.unit)}</span></td>
                      <td className="num muted small">reorder at {formatQty(x.reorderLevelMilli, x.unit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {alerts.openShifts.length > 0 && (
            <section className="card stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <h3 style={{ margin: 0 }}>Tills open now</h3>
                <Link href="/shift" className="small">Cash-up</Link>
              </div>
              <table>
                <tbody>
                  {alerts.openShifts.map((s) => (
                    <tr key={s.id}>
                      <td>{s.cashier}<div className="muted small">{s.branch}</div></td>
                      <td className="num small">since {new Date(s.openedAt).toLocaleString("en-KE", { weekday: "short", hour: "2-digit", minute: "2-digit" })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

/** Today's figure, with the change against the same weekday last week. */
function Compare({ label, cents, count, before, hero }: { label: string; cents?: number; count?: number; before?: number; hero?: boolean }) {
  const value = cents ?? count;
  const shown = value === undefined ? "…" : cents !== undefined ? formatMoney(cents) : String(count);
  let change: string | null = null;
  let tone = "";
  if (value !== undefined && before !== undefined) {
    if (before === 0) change = value === 0 ? "same as last week" : "none this day last week";
    else {
      const pct = Math.round(((value - before) / Math.abs(before)) * 100);
      change = `${pct > 0 ? "▲" : pct < 0 ? "▼" : "="} ${Math.abs(pct)}% vs last ${new Date().toLocaleDateString("en-KE", { weekday: "long" })}`;
      tone = pct > 0 ? "up" : pct < 0 ? "down" : "";
    }
  }
  return (
    <div className={`stat${hero ? " hero" : ""}`}>
      <span className="muted small">{label}</span>
      <strong>{shown}</strong>
      {change && <span className={`small change ${tone}`}>{change}</span>}
    </div>
  );
}

function CashierSnapshot({ name }: { name: string }) {
  const [shift, setShift] = useState<Shift | null | undefined>(undefined);
  useEffect(() => { api<Shift | null>("/shifts/current").then(setShift).catch(() => setShift(null)); }, []);
  return (
    <section className="card stack" style={{ maxWidth: 560 }}>
      <h2 style={{ margin: 0 }}>Hello, {name.split(" ")[0]}</h2>
      <p className="muted" style={{ margin: 0 }}>
        {shift === undefined ? "…" : shift
          ? `Your shift at ${shift.branchName} is open, with ${shift.sales.count} sale${shift.sales.count === 1 ? "" : "s"} so far.`
          : "You have no open shift. Open one on the till to start selling."}
      </p>
      <div className="row">
        <Link href="/till" className="button-link">Go to the till</Link>
        {shift && <Link href="/shift" className="button-link secondary">Cash-up</Link>}
      </div>
    </section>
  );
}