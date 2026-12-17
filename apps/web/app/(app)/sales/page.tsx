"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { formatMoney } from "@kyapta/money";
import { api, type Branch, type BusinessSettings, type Refund, type Sale, type SalesDay } from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { METHOD_LABEL, SaleReceipt } from "@/components/sale-receipt";
import { RefundForm } from "@/components/refund-form";
import { CreditNote } from "@/components/credit-note";

/** Today's date in Nairobi, as YYYY-MM-DD. */
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" });

type Panel = { kind: "sale"; sale: Sale; refunding: boolean } | { kind: "refund"; refund: Refund } | null;

/**
 * Sales for one branch and day: takings by payment method net of refunds, every
 * receipt, reprinting, finding an old receipt by its number, voiding (same shift)
 * and refunding (any time) for people allowed to.
 */
export default function SalesPage() {
  const { can } = useMe();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [date, setDate] = useState(today);
  const [day, setDay] = useState<SalesDay | null>(null);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [find, setFind] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // /sales?receipt=HQ-RCP-000012 (from a customer's statement) opens that receipt
    const asked = new URLSearchParams(window.location.search).get("receipt");
    if (asked) {
      api<Sale>(`/sales/by-number/${encodeURIComponent(asked)}`)
        .then((sale) => setPanel({ kind: "sale", sale, refunding: false })).catch(() => setError(`Receipt ${asked} not found`));
    }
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

  async function showSale(id: string) {
    setNotice(null);
    setPanel({ kind: "sale", sale: await api<Sale>(`/sales/${id}`), refunding: false });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function showRefund(id: string) {
    setNotice(null);
    setPanel({ kind: "refund", refund: await api<Refund>(`/refunds/${id}`) });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /** Find a receipt by the number printed on it, from any day. */
  async function findReceipt(e: FormEvent) {
    e.preventDefault();
    if (!find.trim()) return;
    setNotice(null);
    try {
      setPanel({ kind: "sale", sale: await api<Sale>(`/sales/by-number/${encodeURIComponent(find.trim())}`), refunding: false });
      setFind("");
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Receipt not found");
    }
  }

  if (!can("sales.sell")) return <div className="alert error">You do not have permission to view sales.</div>;

  const s = day?.summary;
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Sales</h1>
          <p className="muted">
            {day ? `${s!.count} sale${s!.count === 1 ? "" : "s"}${s!.voided ? `, ${s!.voided} voided` : ""}${s!.refunds.count ? `, ${s!.refunds.count} refund${s!.refunds.count === 1 ? "" : "s"}` : ""}` : "Loading…"}
          </p>
        </div>
        <div className="row wrap">
          <form onSubmit={findReceipt} className="row" style={{ gap: 6 }}>
            <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find receipt no. e.g. HQ-RCP-000123" style={{ width: 250 }} aria-label="Find a receipt by number" />
            <button type="submit" className="secondary">Find</button>
          </form>
          {branches.length > 1 && (
            <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setPanel(null); }} style={{ width: "auto" }}>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          )}
          <input type="date" value={date} max={today()} onChange={(e) => { setDate(e.target.value || today()); setPanel(null); }} style={{ width: "auto" }} />
        </div>
      </div>

      {s && (
        <div className="stat-row">
          <Stat label="Takings" value={formatMoney(s.totalCents)} />
          {s.refunds.count > 0 && <Stat label="Refunds" value={`−${formatMoney(s.refunds.amountCents)}`} />}
          <Stat label={s.refunds.count > 0 ? "Net takings" : "Total"} value={formatMoney(s.netCents)} strong />
          <Stat label="Cash" value={formatMoney(s.byMethod.CASH)} />
          <Stat label="M-Pesa" value={formatMoney(s.byMethod.MPESA)} />
          <Stat label="Card" value={formatMoney(s.byMethod.CARD)} />
          {(s.byMethod.ACCOUNT ?? 0) !== 0 && <Stat label="On account" value={formatMoney(s.byMethod.ACCOUNT)} />}
          {settings?.vatRegistered && <Stat label="VAT on sales" value={formatMoney(s.taxCents)} />}
        </div>
      )}

      {notice && <div className="alert ok">{notice}</div>}
      {error && <div className="alert error" role="alert">{error}</div>}

      {panel?.kind === "sale" && (
        <section className="card sale-detail">
          <SaleReceipt sale={panel.sale} settings={settings} />
          <div className="stack" style={{ flex: 1, minWidth: 300 }}>
            <div className="row wrap">
              <button type="button" className="secondary" onClick={() => window.print()}>Print receipt</button>
              {canRefund(panel.sale) && can("sales.refund") && !panel.refunding && (
                <button type="button" onClick={() => setPanel({ ...panel, refunding: true })}>Refund items</button>
              )}
              <button type="button" className="secondary" onClick={() => setPanel(null)}>Close</button>
            </div>

            {panel.sale.refunds.length > 0 && (
              <div className="stack" style={{ gap: 4 }}>
                <strong>Refunds on this sale</strong>
                {panel.sale.refunds.map((r) => (
                  <button key={r.id} type="button" className="linklike" style={{ textAlign: "left" }} onClick={() => showRefund(r.id)}>
                    {r.number}: {formatMoney(r.amountCents)} by {METHOD_LABEL[r.method]}, {new Date(r.createdAt).toLocaleDateString("en-KE")}
                  </button>
                ))}
              </div>
            )}

            {panel.refunding && (
              <RefundForm sale={panel.sale} branchId={branchId}
                onCancel={() => setPanel({ ...panel, refunding: false })}
                onDone={async (r) => {
                  setPanel({ kind: "refund", refund: r });
                  setNotice(`${r.number} saved: give the customer ${formatMoney(r.amountCents)} by ${METHOD_LABEL[r.method]}`);
                  await load();
                }} />
            )}

            {panel.sale.status === "COMPLETED" && panel.sale.refunds.length === 0 && can("sales.void") && !panel.refunding && (
              <VoidForm sale={panel.sale} onDone={async (voided) => {
                setPanel({ kind: "sale", sale: voided, refunding: false });
                setNotice(`${voided.number} voided; the stock has been put back`);
                await load();
              }} />
            )}
            {panel.sale.status === "VOIDED" && (
              <div className="alert error">Voided {new Date(panel.sale.voidedAt!).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}: {panel.sale.voidReason}</div>
            )}
          </div>
        </section>
      )}

      {panel?.kind === "refund" && (
        <section className="card sale-detail">
          <CreditNote refund={panel.refund} settings={settings} />
          <div className="stack">
            <div className="row">
              <button type="button" className="secondary" onClick={() => window.print()}>Print credit note</button>
              <button type="button" className="secondary" onClick={() => showSale(panel.refund.saleId)}>Open {panel.refund.saleNumber}</button>
              <button type="button" className="secondary" onClick={() => setPanel(null)}>Close</button>
            </div>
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
              <tr key={r.id} className={`clickable-row${r.status === "VOIDED" ? " dimmed" : ""}`} onClick={() => showSale(r.id)}>
                <td><code>{r.number}</code></td>
                <td className="small">{time(r.createdAt)}</td>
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

      {day && day.refunds.length > 0 && (
        <section className="stack">
          <h3 style={{ margin: 0 }}>Refunds</h3>
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <table>
              <thead><tr><th>Credit note</th><th>Time</th><th>For receipt</th><th>By</th><th>Paid back by</th><th className="num">Amount</th></tr></thead>
              <tbody>
                {day.refunds.map((r) => (
                  <tr key={r.id} className="clickable-row" onClick={() => showRefund(r.id)}>
                    <td><code>{r.number}</code></td>
                    <td className="small">{time(r.createdAt)}</td>
                    <td className="small"><code>{r.saleNumber}</code></td>
                    <td className="small">{r.refundedBy}</td>
                    <td className="small">{METHOD_LABEL[r.method]}</td>
                    <td className="num"><strong>−{formatMoney(r.amountCents).replace("KES ", "")}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

/** Something is still left to refund on a completed sale. */
function canRefund(sale: Sale) {
  return sale.status === "COMPLETED" && sale.lines.some((l) => l.refundedQtyMilli < l.qtyMilli);
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="stat">
      <span className="muted small">{label}</span>
      <strong style={strong ? undefined : { fontSize: 18 }}>{value}</strong>
    </div>
  );
}

/** Voiding is for mistakes in the same shift: it cancels the whole sale and puts the stock back. */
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
        For a mistake made in this shift: the whole receipt is cancelled and the stock goes back.
        If the customer is returning goods later, use Refund items instead.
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