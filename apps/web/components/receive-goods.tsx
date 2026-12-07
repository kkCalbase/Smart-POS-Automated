"use client";

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { formatMoney, parseMoney } from "@kyapta/money";
import { api, fieldErrors, type Product, type StockReceipt } from "@/lib/api";
import { formatQty, isWholeUnit, parseQtyInput, unitShort } from "@/lib/quantity";

interface Line {
  product: Pick<Product, "id" | "name" | "unit" | "barcode" | "costPriceCents">;
  qty: string;
  cost: string;
}

export function ReceiveGoods({ branchId, canSeeCost, onCancel, onDone }: {
  branchId: string; canSeeCost: boolean; onCancel: () => void; onDone: (r: StockReceipt) => void;
}) {
  const [supplierName, setSupplierName] = useState("");
  const [supplierRef, setSupplierRef] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // one key per delivery: a double-click or retry never adds the stock twice
  const [key] = useState(() => crypto.randomUUID());

  function add(p: Line["product"]) {
    setErrors({});
    setLines((ls) => {
      const i = ls.findIndex((l) => l.product.id === p.id);
      if (i === -1) {
        return [...ls, { product: p, qty: "1", cost: p.costPriceCents == null ? "" : (p.costPriceCents / 100).toFixed(2) }];
      }
      // scanned again: one more
      const q = parseQtyInput(ls[i]!.qty, p.unit) ?? 0;
      return ls.map((l, j) => (j === i ? { ...l, qty: formatQty(q + 1000, undefined, false).replace(/,/g, "") } : l));
    });
  }

  const update = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const remove = (i: number) => setLines((ls) => ls.filter((_, j) => j !== i));

  const parsed = lines.map((l) => ({
    qty: parseQtyInput(l.qty, l.product.unit),
    cost: l.cost.trim() ? safeMoney(l.cost) : null,
  }));
  const total = parsed.reduce((s, p) => s + (p.qty && p.cost ? Math.round((p.qty * p.cost) / 1000) : 0), 0);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const local: Record<string, string> = {};
    if (lines.length === 0) local.form = "Add at least one product";
    lines.forEach((l, i) => {
      const p = parsed[i]!;
      if (!p.qty) local[`lines.${i}.qtyMilli`] = isWholeUnit(l.product.unit) ? "Whole number above 0" : "A number above 0";
      if (l.cost.trim() && p.cost === null) local[`lines.${i}.unitCostCents`] = "Not a valid price";
    });
    if (Object.keys(local).length) return setErrors(local);

    setBusy(true);
    setErrors({});
    try {
      const receipt = await api<StockReceipt>("/stock/receipts", {
        method: "POST",
        idempotencyKey: key,
        body: JSON.stringify({
          branchId, supplierName, supplierRef,
          lines: lines.map((l, i) => ({
            productId: l.product.id, qtyMilli: parsed[i]!.qty,
            unitCostCents: canSeeCost ? parsed[i]!.cost : null,
          })),
        }),
      });
      onDone(receipt);
    } catch (err) {
      const fe = fieldErrors(err);
      setErrors(Object.keys(fe).length ? { ...fe, form: err instanceof Error ? err.message : "" } : { form: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <h3>Receive goods</h3>
      <div className="form-grid">
        <label>
          Supplier
          <input value={supplierName} onChange={(e) => setSupplierName(e.target.value)} maxLength={120} placeholder="e.g. Jumla Wholesalers" />
        </label>
        <label>
          Their invoice or delivery note no.
          <input value={supplierRef} onChange={(e) => setSupplierRef(e.target.value)} maxLength={60} placeholder="Optional" />
        </label>
      </div>

      <ProductPicker onPick={add} />

      {lines.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Product</th><th style={{ width: 150 }}>Quantity</th>
                {canSeeCost && <th style={{ width: 160 }}>Buying price each (KES)</th>}
                {canSeeCost && <th className="num">Line total</th>}
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => {
                const p = parsed[i]!;
                return (
                  <tr key={l.product.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{l.product.name}</div>
                      {errors[`lines.${i}.productId`] && <span className="field-error">{errors[`lines.${i}.productId`]}</span>}
                    </td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <input value={l.qty} onChange={(e) => update(i, { qty: e.target.value })} inputMode="decimal" aria-label={`Quantity of ${l.product.name}`} />
                        <span className="muted small">{unitShort(l.product.unit)}</span>
                      </div>
                      {errors[`lines.${i}.qtyMilli`] && <span className="field-error">{errors[`lines.${i}.qtyMilli`]}</span>}
                    </td>
                    {canSeeCost && (
                      <td>
                        <input value={l.cost} onChange={(e) => update(i, { cost: e.target.value })} inputMode="decimal" placeholder="Optional" aria-label={`Buying price of ${l.product.name}`} />
                        {errors[`lines.${i}.unitCostCents`] && <span className="field-error">{errors[`lines.${i}.unitCostCents`]}</span>}
                      </td>
                    )}
                    {canSeeCost && <td className="num">{p.qty && p.cost !== null ? formatMoney(Math.round((p.qty * p.cost) / 1000)) : "—"}</td>}
                    <td><button type="button" className="secondary small" onClick={() => remove(i)} aria-label={`Remove ${l.product.name}`}>✕</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {canSeeCost && lines.length > 0 && (
        <p className="small" style={{ textAlign: "right", margin: 0 }}>
          Delivery total: <strong>{formatMoney(total)}</strong>
          <br /><span className="muted">A new buying price here also updates the product&apos;s cost.</span>
        </p>
      )}
      {errors.form && <div className="alert error" role="alert">{errors.form}</div>}

      <div className="row">
        <button type="submit" disabled={busy || lines.length === 0}>
          {busy ? "Saving…" : `Receive ${lines.length} product${lines.length === 1 ? "" : "s"}`}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Type a name or scan a barcode. Enter picks the first match, which is how scanners finish. */
export function ProductPicker({ onPick }: { onPick: (p: Product) => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Product[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!q.trim()) return setResults([]);
    const t = setTimeout(async () => {
      try {
        const r = await api<{ items: Product[] }>(`/products?limit=8&q=${encodeURIComponent(q.trim())}`);
        setResults(r.items);
        setMessage(r.items.length ? null : `No product matches "${q.trim()}"`);
      } catch {
        setResults([]);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [q]);

  function pick(p: Product) {
    onPick(p);
    setQ("");
    setResults([]);
    input.current?.focus();
  }

  async function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    e.preventDefault(); // never submit the delivery from the search box
    const text = q.trim();
    if (!text) return;
    try {
      // a scanner types the whole barcode then Enter: look it up exactly
      pick(await api<Product>(`/products/lookup?code=${encodeURIComponent(text)}`));
    } catch {
      if (results[0]) pick(results[0]);
      else setMessage(`No product with barcode or SKU "${text}"`);
    }
  }

  return (
    <div className="picker">
      <label>
        Add a product
        <input ref={input} value={q} onChange={(e) => { setQ(e.target.value); setMessage(null); }} onKeyDown={onKey}
          placeholder="Scan a barcode or type a name, then Enter" autoFocus />
      </label>
      {results.length > 0 && (
        <ul className="picker-list" role="listbox">
          {results.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => pick(p)}>
                <span>{p.name}</span>
                <span className="muted small">{p.barcode ?? p.sku ?? ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {message && <span className="muted small">{message}</span>}
    </div>
  );
}

function safeMoney(text: string): number | null {
  try {
    const c = parseMoney(text);
    return c >= 0 ? c : null;
  } catch {
    return null;
  }
}