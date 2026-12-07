"use client";

import { useState, type FormEvent } from "react";
import { formatMoney, parseMoney } from "@kyapta/money";
import { api, fieldErrors, type Branch, type CashMovementKind, type Shift } from "@/lib/api";

const NOTES = [1000, 500, 200, 100, 50] as const;

export const MOVEMENT_LABEL: Record<CashMovementKind, string> = {
  DROP: "Cash drop to safe", PAY_IN: "Pay-in (change added)", PAY_OUT: "Pay-out (spent from drawer)",
};

function safeMoney(text: string): number | null {
  try {
    const c = parseMoney(text);
    return c >= 0 ? c : null;
  } catch {
    return null;
  }
}

/** Start a shift: count the float you were given and type it in. */
export function OpenShiftForm({ branches, onOpened }: { branches: Branch[]; onOpened: (s: Shift) => void }) {
  const [branchId, setBranchId] = useState(branches[0]?.id ?? "");
  const [float, setFloat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID());

  async function submit(e: FormEvent) {
    e.preventDefault();
    const cents = float.trim() ? safeMoney(float) : 0;
    if (cents === null) return setError("Enter the float, e.g. 2000");
    setBusy(true);
    setError(null);
    try {
      onOpened(await api<Shift>("/shifts", { method: "POST", idempotencyKey: key, body: JSON.stringify({ branchId, openingFloatCents: cents }) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open the shift");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack open-shift" onSubmit={submit}>
      <h3 style={{ margin: 0 }}>Open a shift</h3>
      <p className="muted small" style={{ margin: 0 }}>Count the cash you are starting with (the float) before you sell.</p>
      <div className="form-grid">
        {branches.length > 1 && (
          <label>
            Branch
            <select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          </label>
        )}
        <label>
          Float in the drawer (KES)
          <input value={float} onChange={(e) => setFloat(e.target.value)} inputMode="decimal" placeholder="e.g. 2000" autoFocus />
        </label>
      </div>
      {error && <div className="alert error">{error}</div>}
      <div><button type="submit" disabled={busy || !branchId}>{busy ? "Opening…" : "Open shift"}</button></div>
    </form>
  );
}

/** Cash taken out of, or put into, the drawer during the shift. */
export function MovementForm({ shift, canPayOut, onSaved }: { shift: Shift; canPayOut: boolean; onSaved: (s: Shift, message: string) => void }) {
  const [kind, setKind] = useState<CashMovementKind>("DROP");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());

  async function submit(e: FormEvent) {
    e.preventDefault();
    const cents = safeMoney(amount);
    if (!cents) return setErrors({ amountCents: "Enter an amount" });
    setBusy(true);
    setErrors({});
    try {
      const s = await api<Shift>(`/shifts/${shift.id}/movements`, {
        method: "POST", idempotencyKey: key, body: JSON.stringify({ kind, amountCents: cents, reason }),
      });
      onSaved(s, `${MOVEMENT_LABEL[kind]}: ${formatMoney(cents)} recorded`);
      setAmount(""); setReason(""); setKey(crypto.randomUUID());
    } catch (err) {
      const fe = fieldErrors(err);
      setErrors(Object.keys(fe).length ? fe : { form: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <h3 style={{ margin: 0 }}>Cash in or out of the drawer</h3>
      <div className="form-grid">
        <label>
          What
          <select value={kind} onChange={(e) => setKind(e.target.value as CashMovementKind)}>
            <option value="DROP">{MOVEMENT_LABEL.DROP}</option>
            <option value="PAY_IN">{MOVEMENT_LABEL.PAY_IN}</option>
            {canPayOut && <option value="PAY_OUT">{MOVEMENT_LABEL.PAY_OUT}</option>}
          </select>
        </label>
        <label>
          Amount (KES)
          <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0.00" />
          {errors.amountCents && <span className="field-error">{errors.amountCents}</span>}
        </label>
        <label>
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200}
            placeholder={kind === "PAY_OUT" ? "e.g. Paid the cleaner" : kind === "DROP" ? "e.g. To the safe" : "e.g. Change from the bank"} />
          {errors.reason && <span className="field-error">{errors.reason}</span>}
        </label>
      </div>
      {errors.form && <div className="alert error">{errors.form}</div>}
      <div><button type="submit" className="secondary" disabled={busy || reason.trim().length < 3}>{busy ? "Saving…" : "Record"}</button></div>
    </form>
  );
}

/**
 * Count the drawer note by note and close the shift. The count is blind: the
 * cashier does not see what the system expects until the shift is closed.
 */
export function CloseShiftForm({ shift, onClosed }: { shift: Shift; onClosed: (s: Shift) => void }) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [coins, setCoins] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [key] = useState(() => crypto.randomUUID());

  const counts = NOTES.map((n) => {
    const t = notes[n]?.trim() ?? "";
    return t === "" ? 0 : /^\d+$/.test(t) ? Number(t) : NaN;
  });
  const coinsCents = coins.trim() ? safeMoney(coins) : 0;
  const valid = counts.every((c) => Number.isFinite(c)) && coinsCents !== null;
  const total = valid ? counts.reduce((s, c, i) => s + c * NOTES[i]! * 100, 0) + coinsCents! : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (total === null) return setError("Check the counts: whole numbers of notes, and coins in shillings");
    if (!confirm) return setConfirm(true);
    setBusy(true);
    setError(null);
    try {
      const noteCounts = Object.fromEntries(NOTES.map((n, i) => [String(n), counts[i]!]).filter(([, c]) => (c as number) > 0));
      onClosed(await api<Shift>(`/shifts/${shift.id}/close`, {
        method: "POST", idempotencyKey: key,
        body: JSON.stringify({ countedCashCents: total, denominations: { notes: noteCounts, coinsCents }, note }),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not close the shift");
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <h3 style={{ margin: 0 }}>Count the drawer and close</h3>
      <p className="muted small" style={{ margin: 0 }}>
        Take all the cash out and count it, including the float. Leave M-Pesa and card out: the system has those.
      </p>
      <div className="count-grid">
        {NOTES.map((n, i) => (
          <label key={n} className="count-row">
            <span>KES {n.toLocaleString("en-KE")} notes</span>
            <input value={notes[n] ?? ""} onChange={(e) => { setNotes({ ...notes, [n]: e.target.value }); setConfirm(false); }}
              inputMode="numeric" placeholder="0" aria-label={`Number of ${n} shilling notes`} />
            <span className="num muted">{Number.isFinite(counts[i]) ? formatMoney(counts[i]! * n * 100).replace("KES ", "") : "—"}</span>
          </label>
        ))}
        <label className="count-row">
          <span>Coins (total KES)</span>
          <input value={coins} onChange={(e) => { setCoins(e.target.value); setConfirm(false); }} inputMode="decimal" placeholder="0" aria-label="Coins total" />
          <span className="num muted">{coinsCents === null ? "—" : formatMoney(coinsCents).replace("KES ", "")}</span>
        </label>
        <div className="count-row count-total">
          <span>Counted</span><span /><strong className="num">{total === null ? "—" : formatMoney(total)}</strong>
        </div>
      </div>
      <label>
        Note (optional)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Anything the manager should know" />
      </label>
      {error && <div className="alert error">{error}</div>}
      {confirm && total !== null && (
        <div className="alert">You counted <strong>{formatMoney(total)}</strong>. Closing cannot be undone. Press again to close.</div>
      )}
      <div>
        <button type="submit" className={confirm ? "danger" : ""} disabled={busy || total === null}>
          {busy ? "Closing…" : confirm ? "Yes, close the shift" : "Close shift"}
        </button>
      </div>
    </form>
  );
}