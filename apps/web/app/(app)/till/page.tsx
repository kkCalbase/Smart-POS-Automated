"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { cashRound, formatMoney, parseMoney, priceCart, type CartResult, type TaxCategory } from "@kyapta/money";
import { api, ApiError, type Branch, type BusinessSettings, type PaymentMethod, type Product, type Sale, type Shift } from "@/lib/api";
import { isWholeUnit, parseQtyInput, unitShort } from "@/lib/quantity";
import { useMe } from "@/components/app-shell";
import { ProductPicker } from "@/components/receive-goods";
import { SaleReceipt } from "@/components/sale-receipt";
import { OpenShiftForm } from "@/components/shift-forms";

/** Kenya's standard VAT rate; the server applies the same rate and checks the total. */
const VAT_BP = 1600;

type Mode = PaymentMethod | "SPLIT";
interface CartLine { product: Product; qty: string }

/**
 * The till. Scan or search to add products, take payment, print the receipt.
 * Totals here use the same @kyapta/money code as the server, and the server
 * re-prices the sale: if a price changed meanwhile, the sale is stopped.
 */
export default function TillPage() {
  const { can } = useMe();
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  // the open shift decides the branch; undefined while loading, null when there is none
  const [shift, setShift] = useState<Shift | null | undefined>(undefined);
  const branchId = shift?.branchId ?? "";
  const [cart, setCart] = useState<CartLine[]>([]);
  const [discount, setDiscount] = useState("");
  const [mode, setMode] = useState<Mode>("CASH");
  const [tendered, setTendered] = useState("");
  const [mpesaCode, setMpesaCode] = useState("");
  const [mpesaAmount, setMpesaAmount] = useState("");
  const [cardRef, setCardRef] = useState("");
  const [cardAmount, setCardAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Sale | null>(null);
  // one key per sale: a double-tap or a retry after a network blip never charges twice
  const [key, setKey] = useState(() => crypto.randomUUID());
  const newSaleButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    api<BusinessSettings>("/settings").then(setSettings).catch(() => setError("Could not load business settings"));
    api<Branch[]>("/branches").then(setBranches).catch(() => setError("Could not load branches"));
    api<Shift | null>("/shifts/current").then(setShift).catch(() => setError("Could not load your shift"));
  }, []);

  useEffect(() => { if (done) newSaleButton.current?.focus(); }, [done]);

  if (!can("sales.sell")) return <div className="alert error">You do not have permission to sell.</div>;
  if (shift === undefined) return <p className="muted">Loading…</p>;
  if (shift === null) {
    return (
      <div className="stack" style={{ maxWidth: 560 }}>
        <h1>Till</h1>
        {error && <div className="alert error">{error}</div>}
        {branches.length > 0 && <OpenShiftForm branches={branches} onOpened={(s) => { setShift(s); setError(null); }} />}
      </div>
    );
  }

  // ----------------------------------------------------------- totals
  const quantities = cart.map((l) => parseQtyInput(l.qty, l.product.unit));
  const discountCents = discount.trim() ? safeMoney(discount) : 0;
  let priced: CartResult | null = null;
  let priceError: string | null = null;
  if (settings && cart.length && quantities.every((q) => q)) {
    try {
      priced = priceCart(
        cart.map((l, i) => ({
          unitPrice: l.product.sellingPriceCents,
          quantity: quantities[i]!,
          taxCategory: (settings.vatRegistered ? l.product.taxCategory : "NON_VAT") as TaxCategory,
          rateBp: VAT_BP,
        })),
        { pricesIncludeTax: settings.pricesIncludeTax, cartDiscount: discountCents ?? 0 },
      );
    } catch {
      priceError = "The discount is larger than the sale";
    }
  }
  const total = priced?.total ?? 0;
  const roundingStep = settings?.cashRoundingCents ?? 0;
  const due = mode === "CASH" && roundingStep > 0 && priced ? cashRound(total, roundingStep).rounded : total;

  // ----------------------------------------------------------- payments
  const payments: { method: PaymentMethod; amountCents: number; reference: string | null }[] = [];
  let paymentProblem: string | null = null;
  if (mode === "CASH") {
    const cash = tendered.trim() ? safeMoney(tendered) : due;
    if (cash === null) paymentProblem = "Enter the cash received";
    else payments.push({ method: "CASH", amountCents: cash, reference: null });
  } else if (mode === "MPESA") {
    payments.push({ method: "MPESA", amountCents: due, reference: mpesaCode.trim().toUpperCase() });
    if (!/^[A-Z0-9]{10}$/i.test(mpesaCode.trim())) paymentProblem = "Enter the 10-character M-Pesa code";
  } else if (mode === "CARD") {
    payments.push({ method: "CARD", amountCents: due, reference: cardRef.trim() || null });
  } else {
    const m = mpesaAmount.trim() ? safeMoney(mpesaAmount) : 0;
    const c = cardAmount.trim() ? safeMoney(cardAmount) : 0;
    if (m === null || c === null) paymentProblem = "Check the amounts";
    else {
      if (m > 0) {
        payments.push({ method: "MPESA", amountCents: m, reference: mpesaCode.trim().toUpperCase() });
        if (!/^[A-Z0-9]{10}$/i.test(mpesaCode.trim())) paymentProblem = "Enter the 10-character M-Pesa code";
      }
      if (c > 0) payments.push({ method: "CARD", amountCents: c, reference: cardRef.trim() || null });
      const rest = due - m - c;
      const cash = tendered.trim() ? safeMoney(tendered) : Math.max(rest, 0);
      if (cash === null) paymentProblem = "Enter the cash received";
      else if (cash > 0) payments.push({ method: "CASH", amountCents: cash, reference: null });
      if (m + c > due) paymentProblem = "M-Pesa and card cannot be more than the amount due";
    }
  }
  const paid = payments.reduce((s, p) => s + p.amountCents, 0);
  const change = paid - due;
  if (!paymentProblem && priced && change < 0) paymentProblem = `Short by ${formatMoney(-change)}`;
  const ready = Boolean(priced) && !priceError && !paymentProblem && !busy && branchId;

  // ----------------------------------------------------------- actions
  function add(p: Product) {
    setError(null);
    setCart((c) => {
      const i = c.findIndex((l) => l.product.id === p.id);
      if (i === -1) return [...c, { product: p, qty: "1" }];
      const q = (parseQtyInput(c[i]!.qty, p.unit) ?? 0) + 1000;
      return c.map((l, j) => (j === i ? { ...l, qty: String(q / 1000) } : l));
    });
  }
  const setQty = (i: number, qty: string) => setCart((c) => c.map((l, j) => (j === i ? { ...l, qty } : l)));
  const step = (i: number, by: number) => {
    const q = (quantities[i] ?? 0) + by * 1000;
    if (q <= 0) return setCart((c) => c.filter((_, j) => j !== i));
    setQty(i, String(q / 1000));
  };

  function reset() {
    setCart([]); setDiscount(""); setMode("CASH"); setTendered(""); setMpesaCode(""); setMpesaAmount("");
    setCardRef(""); setCardAmount(""); setError(null); setDone(null); setKey(crypto.randomUUID());
  }

  async function complete() {
    if (!ready || !priced) return;
    setBusy(true);
    setError(null);
    try {
      const sale = await api<Sale>("/sales", {
        method: "POST", idempotencyKey: key,
        body: JSON.stringify({
          branchId, cartDiscountCents: discountCents ?? 0, expectedTotalCents: priced.total, payments,
          lines: cart.map((l, i) => ({ productId: l.product.id, qtyMilli: quantities[i] })),
        }),
      });
      setDone(sale);
    } catch (err) {
      if (err instanceof ApiError && (err.body as { code?: string } | null)?.code === "NO_OPEN_SHIFT") {
        // the shift was closed meanwhile (for example by a manager): open a new one to carry on
        setShift(await api<Shift | null>("/shifts/current"));
      }
      if (err instanceof ApiError && err.status === 409 && err.message.startsWith("Prices have changed")) {
        // fetch the new prices so the cashier can read the new total to the customer
        const fresh = await Promise.all(cart.map((l) => api<Product>(`/products/${l.product.id}`)));
        setCart((c) => c.map((l, i) => ({ ...l, product: fresh[i]! })));
      }
      setError(err instanceof Error ? err.message : "The sale did not go through");
    } finally {
      setBusy(false);
    }
  }

  const notes = quickCash(due);

  return (
    <div className="till">
      <section className="till-cart card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>Sale</h2>
          <span className="muted small">
            {shift.branchName} · shift since {new Date(shift.openedAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}
            {" · "}<Link href="/shift">Cash-up</Link>
          </span>
        </div>

        <ProductPicker onPick={add} />

        {cart.length === 0 ? (
          <p className="muted till-empty">Scan a barcode or search for a product to start a sale.</p>
        ) : (
          <div className="table-wrap">
            <table className="till-lines">
              <thead><tr><th>Item</th><th style={{ width: 190 }}>Qty</th><th className="num">Price</th><th className="num">Total</th></tr></thead>
              <tbody>
                {cart.map((l, i) => (
                  <tr key={l.product.id}>
                    <td><strong>{l.product.name}</strong></td>
                    <td>
                      <div className="qty-stepper">
                        <button type="button" className="secondary small" onClick={() => step(i, -1)} aria-label={`One less ${l.product.name}`}>−</button>
                        <input value={l.qty} onChange={(e) => setQty(i, e.target.value)} inputMode="decimal" aria-label={`Quantity of ${l.product.name}`}
                          className={quantities[i] ? "" : "invalid"} />
                        <button type="button" className="secondary small" onClick={() => step(i, 1)} aria-label={`One more ${l.product.name}`}>+</button>
                        <span className="muted small">{unitShort(l.product.unit)}</span>
                      </div>
                      {!quantities[i] && <span className="field-error">{isWholeUnit(l.product.unit) ? "Whole number" : "e.g. 1.25"}</span>}
                    </td>
                    <td className="num">{formatMoney(l.product.sellingPriceCents).replace("KES ", "")}</td>
                    <td className="num"><strong>{quantities[i] ? formatMoney(Math.round((quantities[i]! * l.product.sellingPriceCents) / 1000)).replace("KES ", "") : "—"}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {cart.length > 0 && (
          <div className="row">
            <button type="button" className="secondary small" onClick={reset}>Clear sale</button>
            <span className="muted small">{cart.length} item{cart.length === 1 ? "" : "s"}</span>
          </div>
        )}
      </section>

      <aside className="till-pay card stack">
        <div className="till-totals">
          {(priced?.discount ?? 0) > 0 && <Row label="Subtotal" value={formatMoney(priced!.gross)} />}
          {(priced?.discount ?? 0) > 0 && <Row label="Discount" value={`−${formatMoney(priced!.discount)}`} />}
          {settings?.vatRegistered && <Row label="VAT" value={formatMoney(priced?.tax ?? 0)} muted />}
          <div className="till-total"><span>Total</span><strong>{formatMoney(total)}</strong></div>
          {due !== total && <Row label={`To pay (cash, rounded)`} value={formatMoney(due)} />}
        </div>

        {can("sales.discount_small") && (
          <label className="small">
            Discount (KES)
            <input value={discount} onChange={(e) => setDiscount(e.target.value)} inputMode="decimal" placeholder="0.00" />
            {discountCents === null && <span className="field-error">Not a valid amount</span>}
            {priceError && <span className="field-error">{priceError}</span>}
            {!can("sales.discount_large") && <span className="muted">Up to 10% of the sale</span>}
          </label>
        )}

        <div className="segmented pay-modes">
          {(["CASH", "MPESA", "CARD", "SPLIT"] as Mode[]).map((m) => (
            <button key={m} type="button" className={mode === m ? "on" : ""} onClick={() => { setMode(m); setTendered(""); }}>
              {m === "CASH" ? "Cash" : m === "MPESA" ? "M-Pesa" : m === "CARD" ? "Card" : "Split"}
            </button>
          ))}
        </div>

        {(mode === "MPESA" || mode === "SPLIT") && (
          <div className="form-grid">
            {mode === "SPLIT" && <label>M-Pesa amount<input value={mpesaAmount} onChange={(e) => setMpesaAmount(e.target.value)} inputMode="decimal" placeholder="0.00" /></label>}
            <label>
              M-Pesa code
              <input value={mpesaCode} onChange={(e) => setMpesaCode(e.target.value.toUpperCase())} maxLength={10} placeholder="SLK4H7Q2XP" autoComplete="off" />
            </label>
          </div>
        )}
        {(mode === "CARD" || mode === "SPLIT") && (
          <div className="form-grid">
            {mode === "SPLIT" && <label>Card amount<input value={cardAmount} onChange={(e) => setCardAmount(e.target.value)} inputMode="decimal" placeholder="0.00" /></label>}
            <label>Card slip no. (optional)<input value={cardRef} onChange={(e) => setCardRef(e.target.value)} maxLength={40} /></label>
          </div>
        )}
        {(mode === "CASH" || mode === "SPLIT") && (
          <label>
            {mode === "SPLIT" ? "Cash received for the rest" : "Cash received"}
            <input value={tendered} onChange={(e) => setTendered(e.target.value)} inputMode="decimal"
              placeholder={mode === "CASH" ? `${(due / 100).toFixed(2)} (exact)` : "0.00"}
              onKeyDown={(e) => e.key === "Enter" && complete()} />
          </label>
        )}
        {mode === "CASH" && priced && (
          <div className="row wrap" style={{ gap: 6 }}>
            {notes.map((n) => (
              <button key={n} type="button" className="secondary small" onClick={() => setTendered((n / 100).toFixed(2))}>
                {n === due ? "Exact" : formatMoney(n).replace(".00", "")}
              </button>
            ))}
          </div>
        )}

        {priced && change > 0 && <div className="till-change"><span>Change</span><strong>{formatMoney(change)}</strong></div>}
        {priced && paymentProblem && <p className="field-error" style={{ margin: 0 }}>{paymentProblem}</p>}
        {error && <div className="alert error" role="alert">{error}</div>}

        <button type="button" className="till-complete" disabled={!ready} onClick={complete}>
          {busy ? "Completing…" : priced ? `Complete sale · ${formatMoney(due)}` : "Complete sale"}
        </button>
      </aside>

      {done && (
        <div className="till-done" role="dialog" aria-label="Sale complete">
          <div className="card stack">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>Sale complete</h3>
              {done.changeCents > 0 && <span className="till-change-badge">Change {formatMoney(done.changeCents)}</span>}
            </div>
            <SaleReceipt sale={done} settings={settings} />
            <div className="row">
              <button type="button" className="secondary" onClick={() => window.print()}>Print receipt</button>
              <button type="button" ref={newSaleButton} onClick={reset}>New sale</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return <div className={`receipt-row${muted ? " muted" : ""}`}><span>{label}</span><span>{value}</span></div>;
}

/** Exact, then the next round amounts a customer is likely to hand over. */
function quickCash(due: number): number[] {
  const out = new Set<number>([due]);
  for (const note of [5_000, 10_000, 50_000, 100_000]) {
    const up = Math.ceil(due / note) * note;
    if (up > due) out.add(up);
  }
  return [...out].sort((a, b) => a - b).slice(0, 4);
}

function safeMoney(text: string): number | null {
  try {
    const c = parseMoney(text);
    return c >= 0 ? c : null;
  } catch {
    return null;
  }
}