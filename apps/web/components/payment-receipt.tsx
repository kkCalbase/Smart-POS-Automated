"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { formatMoney } from "@kyapta/money";
import { api, fieldErrors, type Branch, type CustomerDetail, type CustomerPayment, type MpesaRequest } from "@/lib/api";
import { toCents } from "@/lib/money-input";
import { MpesaPrompt } from "./mpesa-prompt";

type Method = "CASH" | "MPESA" | "CARD";

export function CustomerPaymentForm({ customer, branches, promptReady, onPaid }: {
  customer: CustomerDetail;
  branches: Branch[];
  promptReady: boolean;
  onPaid: (p: CustomerPayment) => void;
}) {
  const [branchId, setBranchId] = useState(branches[0]?.id ?? "");
  const [method, setMethod] = useState<Method>("CASH");
  const [mpesaHow, setMpesaHow] = useState<"PROMPT" | "CODE">(promptReady ? "PROMPT" : "CODE");
  const [amount, setAmount] = useState((customer.balanceCents / 100).toFixed(2));
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  // one key per payment: a double tap records it once
  const [key, setKey] = useState(() => crypto.randomUUID());

  useEffect(() => { if (!branchId && branches[0]) setBranchId(branches[0].id); }, [branches, branchId]);
  const cents = toCents(amount);
  const tooMuch = cents !== null && cents > customer.balanceCents;
  const byPrompt = method === "MPESA" && promptReady && mpesaHow === "PROMPT";

  async function submit(extra: { mpesaRequestId?: string; amountCents?: number } = {}) {
    const amountCents = extra.amountCents ?? cents;
    if (!amountCents) return setErrors({ amountCents: "Enter the amount paid" });
    setBusy(true);
    setErrors({});
    try {
      const p = await api<CustomerPayment>(`/customers/${customer.id}/payments`, {
        method: "POST", idempotencyKey: key,
        body: JSON.stringify({
          branchId, method, amountCents, note,
          reference: method === "CASH" ? null : reference,
          mpesaRequestId: extra.mpesaRequestId ?? null,
        }),
      });
      setKey(crypto.randomUUID());
      setReference("");
      setNote("");
      onPaid(p);
    } catch (err) {
      const f = fieldErrors(err);
      setErrors(Object.keys(f).length ? f : { form: err instanceof Error ? err.message : "Could not record the payment" });
    } finally {
      setBusy(false);
    }
  }

  // the prompt calls back long after this render: always use the form as it is now
  const latestSubmit = useRef(submit);
  latestSubmit.current = submit;
  const onPromptPaid = useCallback((r: MpesaRequest) => void latestSubmit.current({ mpesaRequestId: r.id, amountCents: r.amountCents }), []);
  const onWaiting = useCallback((w: boolean) => setWaiting(w), []);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!byPrompt) void submit();
  }

  return (
    <form className="card stack" onSubmit={onSubmit} inert={busy}>
      <h3 style={{ margin: 0 }}>Receive a payment</h3>
      <div className="form-grid">
        <label>
          Amount paid, KES
          <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" disabled={waiting} />
          {tooMuch && <span className="field-error">{customer.name} owes only {formatMoney(customer.balanceCents)}</span>}
          {errors.amountCents && <span className="field-error">{errors.amountCents}</span>}
        </label>
        {branches.length > 1 && (
          <label>
            At
            <select value={branchId} onChange={(e) => setBranchId(e.target.value)} disabled={waiting}>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          </label>
        )}
      </div>
      <div className="segmented">
        {(["CASH", "MPESA", "CARD"] as const).map((m) => (
          <button key={m} type="button" className={method === m ? "on" : ""} disabled={waiting} onClick={() => setMethod(m)}>
            {m === "CASH" ? "Cash" : m === "MPESA" ? "M-Pesa" : "Card"}
          </button>
        ))}
      </div>
      {method === "CASH" && <p className="muted small" style={{ margin: 0 }}>The cash goes into your open till drawer and is counted at cash-up.</p>}
      {method === "MPESA" && promptReady && (
        <div className="segmented">
          <button type="button" className={mpesaHow === "PROMPT" ? "on" : ""} disabled={waiting} onClick={() => setMpesaHow("PROMPT")}>Send to phone</button>
          <button type="button" className={mpesaHow === "CODE" ? "on" : ""} disabled={waiting} onClick={() => setMpesaHow("CODE")}>Type the code</button>
        </div>
      )}
      {byPrompt && branchId && (
        cents !== null && cents % 100 !== 0
          ? <p className="field-error" style={{ margin: 0 }}>M-Pesa takes whole shillings only</p>
          : <MpesaPrompt branchId={branchId} amountCents={cents ?? 0} disabled={!cents || cents < 100 || tooMuch || busy}
              onPaid={onPromptPaid} onWaitingChange={onWaiting} useLabel="Use for this payment" />
      )}
      {method === "MPESA" && !byPrompt && (
        <label>
          M-Pesa code
          <input value={reference} onChange={(e) => setReference(e.target.value.toUpperCase())} maxLength={10} placeholder="SLK4H7Q2XP" />
          {errors.reference && <span className="field-error">{errors.reference}</span>}
        </label>
      )}
      {method === "CARD" && (
        <label>Card slip / approval no. (optional)<input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={40} /></label>
      )}
      {!byPrompt && (
        <label>Note (optional)<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="e.g. paid by her son" /></label>
      )}
      {errors.form && <div className="alert error" role="alert">{errors.form}</div>}
      {!byPrompt && (
        <button type="submit" disabled={busy || !cents || tooMuch}>
          {busy ? "Saving…" : `Record payment${cents ? ` · ${formatMoney(cents)}` : ""}`}
        </button>
      )}
    </form>
  );
}