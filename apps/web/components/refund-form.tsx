"use client";

import { useEffect, useState, type FormEvent } from "react";
import { formatMoney } from "@kyapta/money";
import { api, fieldErrors, type PaymentMethod, type Refund, type Sale, type ShiftDay } from "@/lib/api";
import { formatQty, parseQtyInput, unitShort } from "@/lib/quantity";

/**
 * Refund some or all of a sale. Choose how many of each item came back; the
 * amount follows what the customer actually paid for them (discounts and VAT
 * included). The server works out the final figure and prints it on the credit note.
 */
export function RefundForm({ sale, branchId, onCancel, onDone }: {
  sale: Sale; branchId: string; onCancel: () => void; onDone: (r: Refund) => void;
}) {
  const [qty, setQty] = useState<Record<string, string>>({});
  const [restock, setRestock] = useState(true);
  const [method, setMethod] = useState<PaymentMethod>(sale.payments[0]?.method ?? "CASH");
  const [reference, setReference] = useState("");
  const [shiftId, setShiftId] = useState("");
  const [reason, setReason] = useState("");
  const [drawers, setDrawers] = useState<ShiftDay["items"]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID());

  // open till drawers at this branch, for cash refunds
  useEffect(() => {
    api<ShiftDay>(`/shifts?branchId=${branchId}`)
      .then((d) => {
        const open = d.items.filter((s) => s.status === "OPEN");
        setDrawers(open);
        setShiftId(open[0]?.id ?? "");
      })
      .catch(() => setDrawers([]));
  }, [branchId]);

  const rows = sale.lines.map((l) => {
    const left = l.qtyMilli - l.refundedQtyMilli;
    const text = qty[l.id] ?? "";
    const milli = text.trim() === "" ? 0 : parseQtyInput(text, l.unit);
    const bad = milli === null || milli > left;
    // an estimate in proportion to the line; the server's figure is final
    const cents = !bad && milli ? Math.round((l.totalCents * milli) / l.qtyMilli) : 0;
    return { line: l, left, milli, bad, cents };
  });
  const chosen = rows.filter((r) => r.milli && !r.bad);
  const estimate = chosen.reduce((t, r) => t + r.cents, 0);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (rows.some((r) => r.bad)) return setErrors({ form: "Check the quantities: you cannot refund more than is left" });
    if (!chosen.length) return setErrors({ form: "Type how many of each item came back" });
    setBusy(true);
    setErrors({});
    try {
      onDone(await api<Refund>("/refunds", {
        method: "POST", idempotencyKey: key,
        body: JSON.stringify({
          saleId: sale.id, branchId, restock, method, reason,
          reference: method === "CASH" || method === "ACCOUNT" ? null : reference,
          shiftId: method === "CASH" ? shiftId || null : null,
          lines: chosen.map((r) => ({ saleLineId: r.line.id, qtyMilli: r.milli })),
        }),
      }));
    } catch (err) {
      const fe = fieldErrors(err);
      setErrors({ ...fe, form: err instanceof Error ? err.message : "Could not refund" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack refund-form" onSubmit={submit}>
      <h3 style={{ margin: 0 }}>Refund items from {sale.number}</h3>
      <table>
        <thead><tr><th>Item</th><th className="num">Sold</th><th className="num">Can refund</th><th style={{ width: 150 }}>Coming back</th><th className="num">About</th></tr></thead>
        <tbody>
          {rows.map(({ line: l, left, bad, cents }) => (
            <tr key={l.id} className={left === 0 ? "dimmed" : undefined}>
              <td>{l.name}</td>
              <td className="num">{formatQty(l.qtyMilli, l.unit)}</td>
              <td className="num">{formatQty(left, l.unit)}</td>
              <td>
                {left > 0 ? (
                  <div className="row" style={{ gap: 6 }}>
                    <input value={qty[l.id] ?? ""} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })} inputMode="decimal"
                      placeholder="0" className={bad ? "invalid" : ""} aria-label={`How many ${l.name} came back`} style={{ width: 70 }} />
                    <button type="button" className="secondary small" onClick={() => setQty({ ...qty, [l.id]: String(left / 1000) })}>All</button>
                    <span className="muted small">{unitShort(l.unit)}</span>
                  </div>
                ) : <span className="muted small">Already refunded</span>}
              </td>
              <td className="num">{cents ? formatMoney(cents).replace("KES ", "") : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <label className="check">
        <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
        Put the items back in stock (untick for damaged or expired goods)
      </label>

      <div className="form-grid">
        <label>
          Pay back by
          <select value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
            <option value="CASH">Cash from a till drawer</option>
            <option value="MPESA">M-Pesa</option>
            <option value="CARD">Card</option>
            {sale.customer && <option value="ACCOUNT">Take it off {sale.customer.name}&apos;s account</option>}
          </select>
          {errors.method && <span className="field-error">{errors.method}</span>}
        </label>
        {method === "CASH" && (
          <label>
            Cash comes out of
            <select value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
              {drawers.length === 0 && <option value="">No till drawer is open</option>}
              {drawers.map((d) => <option key={d.id} value={d.id}>{d.cashier}&apos;s drawer</option>)}
            </select>
            {errors.shiftId && <span className="field-error">{errors.shiftId}</span>}
          </label>
        )}
        {method === "MPESA" && (
          <label>
            M-Pesa code of the money sent back
            <input value={reference} onChange={(e) => setReference(e.target.value.toUpperCase())} maxLength={10} placeholder="RFD4H7Q2XP" />
            {errors.reference && <span className="field-error">{errors.reference}</span>}
          </label>
        )}
        {method === "CARD" && (
          <label>
            Card reversal slip no. (optional)
            <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={40} />
          </label>
        )}
        <label>
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="e.g. Wrong size, customer returned it" />
          {errors.reason && <span className="field-error">{errors.reason}</span>}
        </label>
      </div>

      {errors.form && <div className="alert error" role="alert">{errors.form}</div>}
      <div className="row">
        <button type="submit" className="danger" disabled={busy || !chosen.length || reason.trim().length < 3 || (method === "CASH" && !shiftId)}>
          {busy ? "Refunding…" : `Refund about ${formatMoney(estimate)}`}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}