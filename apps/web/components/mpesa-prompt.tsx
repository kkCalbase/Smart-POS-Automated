"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@kyapta/money";
import { api, fieldErrors, type MpesaRequest } from "@/lib/api";

/** How often the till asks the server while the customer is on the prompt. */
const POLL_MS = 3_000;
/** How often the "Paid, not on a sale yet" list looks for late payments. */
const LIST_REFRESH_MS = 10_000;
/** M-Pesa prompts close after about a minute; after this, suggest sending again. */
const SLOW_AFTER_S = 60;

/**
 * "Send to phone": sends the amount to the customer's phone as an M-Pesa prompt and
 * waits for Safaricom to confirm. When it does, `onPaid` hands the payment to the till,
 * which completes the sale. Paid prompts that never made it onto a sale (the browser
 * closed, the sale failed, the customer paid after the cashier stopped waiting) are
 * listed underneath, so the money is never lost.
 */
export function MpesaPrompt({ branchId, amountCents, disabled, onPaid, onWaitingChange, useLabel = "Use for this sale" }: {
  branchId: string;
  /** whole shillings: M-Pesa cannot take cents */
  amountCents: number;
  disabled: boolean;
  onPaid: (payment: MpesaRequest) => void;
  onWaitingChange: (waiting: boolean) => void;
  /** the button on a paid prompt that is not used yet */
  useLabel?: string;
}) {
  const [phone, setPhone] = useState("");
  const [request, setRequest] = useState<MpesaRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [unclaimed, setUnclaimed] = useState<MpesaRequest[]>([]);
  // one key per prompt: a double tap or a retry never sends the customer two prompts
  const key = useRef(crypto.randomUUID());
  const paidHandled = useRef<string | null>(null);

  const loadUnclaimed = useCallback(() => {
    api<MpesaRequest[]>(`/mpesa/unclaimed?branchId=${branchId}`).then(setUnclaimed).catch(() => undefined);
  }, [branchId]);
  useEffect(loadUnclaimed, [loadUnclaimed]);
  /** a customer who paid after the cashier stopped waiting turns up here within a few seconds */
  const waitingNow = useRef(false);

  const waiting = request?.status === "PENDING";
  useEffect(() => onWaitingChange(waiting), [waiting, onWaitingChange]);
  waitingNow.current = waiting;
  useEffect(() => {
    const t = setInterval(() => { if (!waitingNow.current) loadUnclaimed(); }, LIST_REFRESH_MS);
    return () => clearInterval(t);
  }, [loadUnclaimed]);

  // while the customer is on the prompt: ask every few seconds, and count the seconds
  useEffect(() => {
    if (!waiting || !request) return;
    const started = Date.parse(request.createdAt);
    const tick = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1_000);
    const poll = setInterval(() => {
      api<MpesaRequest>(`/mpesa/stk-push/${request.id}`).then(setRequest).catch(() => undefined);
    }, POLL_MS);
    return () => { clearInterval(tick); clearInterval(poll); };
  }, [waiting, request?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // paid: hand it to the till once, then get ready for the next one
  useEffect(() => {
    if (request?.status !== "PAID" || paidHandled.current === request.id) return;
    paidHandled.current = request.id;
    onPaid(request);
    setRequest(null);
    key.current = crypto.randomUUID();
    setTimeout(loadUnclaimed, 1_500);
  }, [request, onPaid, loadUnclaimed]);

  async function send() {
    setSending(true);
    setError(null);
    setRequest(null);
    setElapsed(0);
    try {
      const r = await api<MpesaRequest>("/mpesa/stk-push", {
        method: "POST", idempotencyKey: key.current,
        body: JSON.stringify({ branchId, phone, amountCents }),
      });
      setRequest(r);
      if (r.status === "FAILED") { setError(r.message); key.current = crypto.randomUUID(); }
    } catch (err) {
      // "Enter a Safaricom number…" says more than "Invalid request"
      const field = Object.values(fieldErrors(err))[0];
      setError(field ?? (err instanceof Error ? err.message : "Could not send the prompt"));
      key.current = crypto.randomUUID();
    } finally {
      setSending(false);
    }
  }

  async function checkNow() {
    if (request) setRequest(await api<MpesaRequest>(`/mpesa/stk-push/${request.id}`).catch(() => request));
  }

  function stopWaiting() {
    setRequest(null);
    key.current = crypto.randomUUID();
    loadUnclaimed();
  }

  const failed = request?.status === "FAILED" ? request : null;
  return (
    <div className="mpesa-prompt stack">
      {waiting && request ? (
        <div className="mpesa-waiting" role="status" aria-live="polite">
          <div className="spinner" aria-hidden />
          <div className="stack" style={{ gap: 4 }}>
            <strong>Waiting for the customer to pay {formatMoney(request.amountCents)}</strong>
            <span className="muted small">
              Prompt sent to {request.phone}. Ask them to enter their M-Pesa PIN. · {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
            </span>
            {elapsed >= SLOW_AFTER_S && (
              <span className="small">No answer yet. The prompt closes after about a minute: if they missed it, stop waiting and send again.</span>
            )}
            <div className="row" style={{ gap: 8, marginTop: 4 }}>
              <button type="button" className="secondary small" onClick={checkNow}>Check now</button>
              <button type="button" className="secondary small" onClick={stopWaiting}>Stop waiting</button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <label>
            Customer&apos;s M-Pesa number
            <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="off"
              placeholder="0712 345 678" onKeyDown={(e) => e.key === "Enter" && !disabled && phone.trim() && send()} />
          </label>
          {(failed || error) && <div className="alert error" role="alert">{failed?.message ?? error}</div>}
          <button type="button" className="till-complete" disabled={disabled || sending || !phone.trim()} onClick={send}>
            {sending ? "Sending…" : failed || error ? `Send again · ${formatMoney(amountCents)}` : `Send to phone · ${formatMoney(amountCents)}`}
          </button>
        </>
      )}

      {unclaimed.length > 0 && !waiting && (
        <div className="mpesa-unclaimed stack">
          <span className="small"><strong>Paid by M-Pesa, not on a sale yet</strong></span>
          {unclaimed.map((u) => (
            <div key={u.id} className="row" style={{ justifyContent: "space-between", gap: 8 }}>
              <span className="small">
                {formatMoney(u.amountCents)} · {u.phone}
                {u.receiptNumber ? ` · ${u.receiptNumber}` : ""}
                <span className="muted"> · {new Date(u.paidAt ?? u.createdAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span>
              </span>
              {u.amountCents === amountCents && !disabled
                ? <button type="button" className="secondary small" onClick={() => onPaid(u)}>{useLabel}</button>
                : <span className="muted small">{disabled ? "" : "Different amount"}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}