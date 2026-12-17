"use client";

import { useState, type FormEvent } from "react";
import { api, fieldErrors, type Customer, type CustomerDetail } from "@/lib/api";
import { toCents } from "@/lib/money-input";

/** Days since the oldest debt that is still unpaid. */
export function daysOwing(c: Pick<Customer, "oldestUnpaidAt">): number | null {
  return c.oldestUnpaidAt ? Math.floor((Date.now() - Date.parse(c.oldestUnpaidAt)) / 86_400_000) : null;
}

export function AgePill({ days }: { days: number | null }) {
  if (days === null) return <span className="muted">—</span>;
  return <span className={`pill ${days > 60 ? "bad" : days > 30 ? "warn" : ""}`}>{days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"}`}</span>;
}

/** Name and phone is enough to start; a manager can give credit straight away. */
export function NewCustomer({ canGiveCredit, onCreated, onCancel, compact, initialName = "" }: {
  canGiveCredit: boolean;
  /** what the cashier already typed in the search box */
  initialName?: string;
  onCreated: (c: CustomerDetail) => void;
  onCancel: () => void;
  compact?: boolean;
}) {
  const [name, setName] = useState(initialName.trim());
  const [phone, setPhone] = useState("");
  const [kraPin, setKraPin] = useState("");
  const [limit, setLimit] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    const creditLimitCents = limit.trim() ? toCents(limit) : 0;
    if (creditLimitCents === null) return setErrors({ creditLimitCents: "Enter an amount like 5000" });
    setBusy(true);
    try {
      onCreated(await api<CustomerDetail>("/customers", {
        method: "POST",
        body: JSON.stringify({ name, phone, kraPin, ...(canGiveCredit && { creditLimitCents }) }),
      }));
    } catch (err) {
      const f = fieldErrors(err);
      setErrors(Object.keys(f).length ? f : { form: err instanceof Error ? err.message : "Could not add the customer" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={compact ? "stack" : "card stack"} onSubmit={save}>
      {!compact && <h3 style={{ margin: 0 }}>New customer</h3>}
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={120} />
          {errors.name && <span className="field-error">{errors.name}</span>}</label>
        <label>Phone<input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="0712 345 678" />
          {errors.phone && <span className="field-error">{errors.phone}</span>}</label>
        {!compact && (
          <label>KRA PIN (optional)<input value={kraPin} onChange={(e) => setKraPin(e.target.value.toUpperCase())} maxLength={11} placeholder="P051234567X" />
            {errors.kraPin && <span className="field-error">{errors.kraPin}</span>}</label>
        )}
        {canGiveCredit && (
          <label>Credit limit, KES (optional)<input value={limit} onChange={(e) => setLimit(e.target.value)} inputMode="decimal" placeholder="0 = pays on the spot" />
            {errors.creditLimitCents && <span className="field-error">{errors.creditLimitCents}</span>}</label>
        )}
      </div>
      {errors.form && <div className="alert error">{errors.form}</div>}
      <div className="row">
        <button type="submit" disabled={busy || name.trim().length < 2}>{busy ? "Adding…" : "Add customer"}</button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}