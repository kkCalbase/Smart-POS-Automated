"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { formatMoney } from "@kyapta/money";
import { api, type Branch, type BusinessSettings, type Sale, type SalesDay } from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { METHOD_LABEL, SaleReceipt } from "@/components/sale-receipt";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
export default function SalesPage() {
  const { can } = useMe();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [date, setDate] = useState(today);
  const [day, setDay] = useState<SalesDay | null>(null);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [open, setOpen] = useState<Sale | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<BusinessSettings>("/settings").then(setSettings).catch(() => undefined);
    api<Branch[]>("/branches").then((b) => { setBranches(b); setBranchId(b[0]?.id ?? ""); })
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load branches"));
  }, []);

  const load = useCallback(async () => {
    if (!branchId) return;
    try {
      setDay(await api<SalesDay>(`/sales?branchId=${branchId}&date=${date}`));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load sales");
    }
  }, [branchId, date]);

  useEffect(() => { void load(); }, [load]);

  async function show(id: string) {
    setNotice(null);
    setOpen(await api<Sale>(`/sales/${id}`));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  if (!can("sales.sell")) return <div className="alert error">You do not have permission to view sales.</div>;

  const s = day?.summary;
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Sales</h1>
          <p className="muted">{day ? `${s!.count} sale${s!.count === 1 ? "" : "s"}${s!.voided ? `, ${s!.voided} voided` : ""}` : "Loading…"}</p>
        </div>
        <div className="row">
          {branches.length > 1 && (
            <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setOpen(null); }} style={{ width: "auto" }}>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          )}
          <input type="date" value={date} max={today()} onChange={(e) => { setDate(e.target.value || today()); setOpen(null); }} style={{ width: "auto" }} />
        </div>
      </div>

      {s && (
        <div className="stat-row">
          <Stat label="Takings" value={formatMoney(s.totalCents)} strong />
          <Stat label="Cash in drawer" value={formatMoney(s.byMethod.CASH)} />
          <Stat label="M-Pesa" value={formatMoney(s.byMethod.MPESA)} />
          <Stat label="Card" value={formatMoney(s.byMethod.CARD)} />
          {settings?.vatRegistered && <Stat label="VAT collected" value={formatMoney(s.taxCents)} />}
        </div>
      )}

      {notice && <div className="alert ok">{notice}</div>}
      {error && <div className="alert error" role="alert">{error}</div>}

      {open && (
        <section className="card sale-detail">
          <SaleReceipt sale={open} settings={settings} />
          <div className="stack" style={{ minWidth: 260 }}>
            <div className="row">
              <button type="button" className="secondary" onClick={() => window.print()}>Print receipt</button>
              <button type="button" className="secondary" onClick={() => setOpen(null)}>Close</button>
            </div>
            {open.status === "COMPLETED" && can("sales.void") && (
              <VoidForm sale={open} onDone={async (voided) => {
                setOpen(voided);
                setNotice(`${voided.number} voided; the stock has been put back`);
                await load();
              }} />
            )}
            {open.status === "VOIDED" && (
              <div className="alert error">Voided {new Date(open.voidedAt!).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}: {open.voidReason}</div>
            )}
          </div>
        </section>
      )}

      <section className="card" style={{ padding: 0, overflow: "hidden" }}>
        <table>
          <thead>
            <tr><th>Receipt</th><th>Time</th><th>Cashier</th><th className="num">Items</th><th>Paid by</th><th className="num">Amount</th><th /></tr>
          </thead>
          <tbody>
            {day?.items.length === 0 && (
              <tr><td colSpan={7} className="muted" style={{ textAlign: "center", padding: 28 }}>No sales on this day.</td></tr>
            )}
            {day?.items.map((r) => (
              <tr key={r.id} className={`clickable-row${r.status === "VOIDED" ? " dimmed" : ""}`} onClick={() => show(r.id)}>
                <td><code>{r.number}</code></td>
                <td className="small">{new Date(r.createdAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</td>
                <td className="small">{r.cashier}</td>
                <td className="num">{r.items}</td>
                <td className="small">{r.methods.map((m) => METHOD_LABEL[m]).join(" + ")}</td>
                <td className="num"><strong>{formatMoney(r.amountDueCents).replace("KES ", "")}</strong></td>
                <td>{r.status === "VOIDED" && <span className="pill bad">Voided</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="stat">
      <span className="muted small">{label}</span>
      <strong style={strong ? undefined : { fontSize: 18 }}>{value}</strong>
    </div>
  );
}

/** Voiding is permanent and puts the stock back, so it asks for a reason. */
function VoidForm({ sale, onDone }: { sale: Sale; onDone: (s: Sale) => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => crypto.randomUUID());

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onDone(await api<Sale>(`/sales/${sale.id}/void`, { method: "POST", idempotencyKey: key, body: JSON.stringify({ reason }) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not void");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack void-form" onSubmit={submit}>
      <h3 style={{ margin: 0 }}>Void this sale</h3>
      <p className="muted small" style={{ margin: 0 }}>
        The receipt stays on record marked VOIDED and the stock goes back. Give the customer their money back separately.
      </p>
      <label>
        Reason
        <input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} maxLength={300} placeholder="e.g. Rang up the wrong items" />
      </label>
      {error && <div className="alert error">{error}</div>}
      <button type="submit" className="danger" disabled={busy || reason.trim().length < 3}>{busy ? "Voiding…" : `Void ${sale.number}`}</button>
    </form>
  );
}