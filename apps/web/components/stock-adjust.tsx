"use client";

import { useState, type FormEvent } from "react";
import { api, fieldErrors, type StockItem } from "@/lib/api";
import { formatQty, isWholeUnit, parseQtyInput, unitShort } from "@/lib/quantity";

export const REASON_LABEL: Record<string, string> = {
  COUNT: "Stock count", DAMAGED: "Damaged", EXPIRED: "Expired", THEFT: "Theft or missing",
  OWN_USE: "Used in the shop", FOUND: "Found extra", OTHER: "Other",
};

export function StockAdjust({ item, branchId, onCancel, onDone }: {
  item: StockItem; branchId: string; onCancel: () => void; onDone: (message: string) => void;
}) {
  const { product } = item;
  const [mode, setMode] = useState<"COUNT" | "CHANGE">("COUNT");
  const [qty, setQty] = useState("");
  const [reason, setReason] = useState("COUNT");
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID());

  const value = parseQtyInput(qty, product.unit, mode === "CHANGE");
  const change = value === null ? null : mode === "COUNT" ? value - item.qtyMilli : value;
  const after = change === null ? null : item.qtyMilli + change;

  function switchMode(m: "COUNT" | "CHANGE") {
    setMode(m);
    setQty("");
    setReason(m === "COUNT" ? "COUNT" : "DAMAGED");
    setErrors({});
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (value === null || (mode === "CHANGE" && value === 0)) {
      return setErrors({ qtyMilli: isWholeUnit(product.unit) ? "Enter a whole number" : "Enter a number, e.g. 2.5" });
    }
    setBusy(true);
    setErrors({});
    try {
      const r = await api<{ changed: boolean; qtyMilli: number; changeMilli?: number; message?: string }>("/stock/adjustments", {
        method: "POST", idempotencyKey: key,
        body: JSON.stringify({ branchId, productId: product.id, mode, qtyMilli: value, reason, note }),
      });
      onDone(r.changed
        ? `${product.name}: ${signed(r.changeMilli!, product.unit)}, now ${formatQty(r.qtyMilli, product.unit)}`
        : `${product.name}: ${r.message}`);
    } catch (err) {
      const fe = fieldErrors(err);
      setErrors(Object.keys(fe).length ? { ...fe, form: err instanceof Error ? err.message : "" } : { form: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3>Adjust {product.name}</h3>
        <span className="muted">In stock now: <strong>{formatQty(item.qtyMilli, product.unit)}</strong></span>
      </div>

      <div className="segmented" role="radiogroup">
        <button type="button" className={mode === "COUNT" ? "on" : ""} onClick={() => switchMode("COUNT")}>I counted</button>
        <button type="button" className={mode === "CHANGE" ? "on" : ""} onClick={() => switchMode("CHANGE")}>Add or remove</button>
      </div>

      <div className="form-grid">
        <label>
          {mode === "COUNT" ? `How many are there? (${unitShort(product.unit)})` : `How many to add (use - to remove), ${unitShort(product.unit)}`}
          <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="decimal" autoFocus
            placeholder={mode === "COUNT" ? "What is on the shelf" : "e.g. -2"} />
          {errors.qtyMilli && <span className="field-error">{errors.qtyMilli}</span>}
        </label>
        <label>
          Reason
          <select value={reason} onChange={(e) => setReason(e.target.value)}>
            {Object.entries(REASON_LABEL).map(([r, label]) => <option key={r} value={r}>{label}</option>)}
          </select>
          {errors.reason && <span className="field-error">{errors.reason}</span>}
        </label>
        <label>
          Note {reason === "OTHER" ? "(required)" : "(optional)"}
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="What happened" />
          {errors.note && <span className="field-error">{errors.note}</span>}
        </label>
      </div>

      {change !== null && change !== 0 && (
        <p className={`small ${after! < 0 ? "field-error" : "muted"}`} style={{ margin: 0 }}>
          {signed(change, product.unit)} → {formatQty(after!, product.unit)} in stock
          {after! < 0 && " — stock cannot go below zero"}
        </p>
      )}
      {change === 0 && <p className="small muted" style={{ margin: 0 }}>That matches the system. Nothing will change.</p>}
      {errors.form && <div className="alert error" role="alert">{errors.form}</div>}

      <div className="row">
        <button type="submit" disabled={busy}>{busy ? "Saving…" : "Save adjustment"}</button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function signed(milli: number, unit: StockItem["product"]["unit"]) {
  return `${milli > 0 ? "+" : "−"}${formatQty(Math.abs(milli), unit)}`;
}