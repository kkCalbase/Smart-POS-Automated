"use client";

import { useCallback, useEffect, useState } from "react";
import { formatMoney } from "@kyapta/money";
import { api, type Branch, type BusinessSettings, type Shift, type ShiftDay } from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { CloseShiftForm, MovementForm, OpenShiftForm } from "@/components/shift-forms";
import { ShiftReport } from "@/components/shift-report";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" });

export default function ShiftPage() {
  const { me, can } = useMe();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [mine, setMine] = useState<Shift | null | undefined>(undefined);
  const [closed, setClosed] = useState<Shift | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<BusinessSettings>("/settings").then(setSettings).catch(() => undefined);
    api<Branch[]>("/branches").then(setBranches).catch(() => undefined);
    api<Shift | null>("/shifts/current").then(setMine).catch((err) => setError(err instanceof Error ? err.message : "Could not load your shift"));
  }, []);

  if (!can("sales.sell")) return <div className="alert error">You do not have permission to use the till.</div>;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Cash-up</h1>
          <p className="muted">
            {mine ? `Your shift at ${mine.branchName} has been open since ${time(mine.openedAt)}` : mine === null ? "You have no open shift" : "Loading…"}
          </p>
        </div>
      </div>

      {notice && <div className="alert ok">{notice}</div>}
      {error && <div className="alert error">{error}</div>}

      {closed && (
        <section className="card shift-closed">
          <ShiftReport shift={closed} settings={settings} />
          <div className="stack">
            <h3 style={{ margin: 0 }}>Shift closed</h3>
            <Verdict cents={closed.varianceCents!} />
            <div className="row">
              <button type="button" className="secondary" onClick={() => window.print()}>Print Z report</button>
              <button type="button" className="secondary" onClick={() => setClosed(null)}>Done</button>
            </div>
          </div>
        </section>
      )}

      {mine === null && !closed && branches.length > 0 && (
        <OpenShiftForm branches={me.till ? branches.filter((b) => b.id === me.till!.branchId) : branches} onOpened={(s) => { setMine(s); setNotice("Shift open. You can start selling."); }} />
      )}

      {mine && (
        <>
          <div className="stat-row">
            <Stat label="Opening float" value={formatMoney(mine.openingFloatCents)} />
            <Stat label="Sales this shift" value={String(mine.sales.count)} />
            {mine.sales.voided > 0 && <Stat label="Voided" value={String(mine.sales.voided)} />}
            {mine.expectedCashCents !== undefined && <Stat label="Expected cash" value={formatMoney(mine.expectedCashCents)} />}
          </div>
          <div className="shift-grid">
            <MovementForm shift={mine} canPayOut={can("finance.expense")} onSaved={(s, m) => { setMine(s); setNotice(m); }} />
            <CloseShiftForm key={mine.id} shift={mine} onClosed={(s) => { setMine(null); setClosed(s); setNotice(null); }} />
          </div>
          {mine.movements.length > 0 && (
            <section className="card stack">
              <h3 style={{ margin: 0 }}>Cash moved this shift</h3>
              <table>
                <tbody>
                  {mine.movements.map((m, i) => (
                    <tr key={i}>
                      <td className="small">{time(m.createdAt)}</td><td>{m.kind === "DROP" ? "Cash drop" : m.kind === "PAY_IN" ? "Pay-in" : "Pay-out"}</td>
                      <td className="small">{m.reason}</td><td className="small">{m.user}</td>
                      <td className="num">{m.kind === "PAY_IN" ? "+" : "−"}{formatMoney(m.amountCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}

      {can("reports.view") && branches.length > 0 && <ShiftsToday branches={branches} settings={settings} refreshKey={closed?.id ?? mine?.id ?? ""} />}
    </div>
  );
}

function Verdict({ cents }: { cents: number }) {
  if (cents === 0) return <div className="alert ok">The drawer balances exactly.</div>;
  return cents < 0
    ? <div className="alert error">The drawer is <strong>short by {formatMoney(-cents)}</strong>.</div>
    : <div className="alert">The drawer is <strong>over by {formatMoney(cents)}</strong>.</div>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="stat"><span className="muted small">{label}</span><strong>{value}</strong></div>;
}

/** For managers: every shift at a branch on a day, with its over or short. */
function ShiftsToday({ branches, settings, refreshKey }: { branches: Branch[]; settings: BusinessSettings | null; refreshKey: string }) {
  const [branchId, setBranchId] = useState(branches[0]!.id);
  const [date, setDate] = useState(today);
  const [day, setDay] = useState<ShiftDay | null>(null);
  const [open, setOpen] = useState<Shift | null>(null);

  const load = useCallback(async () => {
    setDay(await api<ShiftDay>(`/shifts?branchId=${branchId}&date=${date}`));
  }, [branchId, date]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  return (
    <section className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>All shifts</h2>
        <div className="row">
          {branches.length > 1 && (
            <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setOpen(null); }} style={{ width: "auto" }}>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          )}
          <input type="date" value={date} max={today()} onChange={(e) => { setDate(e.target.value || today()); setOpen(null); }} style={{ width: "auto" }} />
        </div>
      </div>

      {open && (
        <section className="card shift-closed">
          <ShiftReport shift={open} settings={settings} />
          <div className="stack" style={{ minWidth: 280 }}>
            <div className="row">
              <button type="button" className="secondary" onClick={() => window.print()}>Print</button>
              <button type="button" className="secondary" onClick={() => setOpen(null)}>Close</button>
            </div>
            {open.status === "OPEN" && (
              <CloseShiftForm key={open.id} shift={open} onClosed={async (s) => { setOpen(s); await load(); }} />
            )}
          </div>
        </section>
      )}

      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        <table>
          <thead>
            <tr><th>Cashier</th><th>Opened</th><th>Closed</th><th className="num">Sales</th><th className="num">Expected</th><th className="num">Counted</th><th className="num">Over / short</th></tr>
          </thead>
          <tbody>
            {day?.items.length === 0 && <tr><td colSpan={7} className="muted" style={{ textAlign: "center", padding: 24 }}>No shifts on this day.</td></tr>}
            {day?.items.map((s) => (
              <tr key={s.id} className="clickable-row" onClick={async () => setOpen(await api<Shift>(`/shifts/${s.id}`))}>
                <td>{s.cashier}</td>
                <td className="small">{time(s.openedAt)}</td>
                <td className="small">{s.closedAt ? time(s.closedAt) : <span className="pill warn">Open</span>}</td>
                <td className="num">{s.salesCount}</td>
                <td className="num">{s.expectedCashCents === null ? "—" : formatMoney(s.expectedCashCents).replace("KES ", "")}</td>
                <td className="num">{s.countedCashCents === null ? "—" : formatMoney(s.countedCashCents).replace("KES ", "")}</td>
                <td className="num">
                  {s.varianceCents === null ? "—" : s.varianceCents === 0 ? <span className="pill good">Exact</span>
                    : <span className={`pill ${s.varianceCents < 0 ? "bad" : "warn"}`}>{s.varianceCents < 0 ? "Short " : "Over "}{formatMoney(Math.abs(s.varianceCents)).replace("KES ", "")}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}