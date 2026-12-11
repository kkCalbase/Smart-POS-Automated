"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, fieldErrors, type MpesaSettings } from "@/lib/api";

interface Draft {
  environment: "SANDBOX" | "PRODUCTION";
  kind: "TILL" | "PAYBILL";
  shortcode: string;
  tillNumber: string;
  accountReference: string;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
}

const EMPTY: Draft = {
  environment: "SANDBOX", kind: "TILL", shortcode: "", tillNumber: "", accountReference: "",
  consumerKey: "", consumerSecret: "", passkey: "",
};

/**
 * Connects the business's M-Pesa till or paybill, so the till can send payment prompts
 * to customers' phones. The keys are write-only: once saved they are never shown again,
 * and leaving a key box empty keeps the saved one.
 */
export function MpesaSettingsCard() {
  const [saved, setSaved] = useState<MpesaSettings | null>(null);
  const [d, setD] = useState<Draft>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);

  const load = (s: MpesaSettings) => {
    setSaved(s);
    if (s.configured) {
      setD({
        ...EMPTY, environment: s.environment!, kind: s.kind!, shortcode: s.shortcode!,
        tillNumber: s.tillNumber ?? "", accountReference: s.accountReference ?? "",
      });
    }
  };
  useEffect(() => {
    api<MpesaSettings>("/mpesa/settings").then(load).catch(() => setNotice({ ok: false, text: "Could not load the M-Pesa settings" }));
  }, []);

  if (!saved) return null;
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => { setD({ ...d, [k]: v }); setNotice(null); };

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy("save");
    setErrors({});
    try {
      load(await api<MpesaSettings>("/mpesa/settings", {
        method: "PUT",
        body: JSON.stringify({
          environment: d.environment, kind: d.kind, shortcode: d.shortcode, accountReference: d.accountReference,
          tillNumber: d.kind === "TILL" ? d.tillNumber : "",
          consumerKey: d.consumerKey, consumerSecret: d.consumerSecret, passkey: d.passkey,
        }),
      }));
      setNotice({ ok: true, text: "M-Pesa details saved. Use Test connection to check them with Safaricom." });
    } catch (err) {
      setErrors(fieldErrors(err));
      setNotice({ ok: false, text: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setBusy("test");
    try {
      const r = await api<{ environment: string }>("/mpesa/settings/test", { method: "POST" });
      setNotice({ ok: true, text: `Connected: Safaricom accepted the keys (${r.environment === "SANDBOX" ? "sandbox" : "live"}).` });
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : "Could not reach M-Pesa" });
    } finally {
      setBusy(null);
    }
  }

  const keyPlaceholder = saved.configured ? "Saved. Leave empty to keep it" : "";
  return (
    <form className="card stack mpesa-settings" onSubmit={save}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>M-Pesa payment prompts</h3>
        {saved.configured
          ? <span className={`pill ${saved.environment === "PRODUCTION" ? "good" : "warn"}`}>{saved.environment === "PRODUCTION" ? "Live" : "Sandbox (test money)"}</span>
          : <span className="pill">Not connected</span>}
      </div>
      <p className="muted" style={{ margin: 0 }}>
        The till sends the amount to the customer&apos;s phone; they enter their M-Pesa PIN and the sale completes on its own.
        You get these details from Safaricom&apos;s Daraja portal (developer.safaricom.co.ke): sandbox keys straight away,
        live keys once Safaricom approves your till or paybill (&ldquo;Go Live&rdquo;).
      </p>
      {!saved.canSave && (
        <div className="alert error">
          M-Pesa keys cannot be saved yet: the API needs a DATA_ENCRYPTION_KEY in its .env file to keep them encrypted.
        </div>
      )}

      <div className="form-grid">
        <label>
          Environment
          <select value={d.environment} onChange={(e) => set("environment", e.target.value as Draft["environment"])}>
            <option value="SANDBOX">Sandbox: testing, no real money</option>
            <option value="PRODUCTION">Live: real payments</option>
          </select>
        </label>
        <label>
          Customers pay to
          <select value={d.kind} onChange={(e) => set("kind", e.target.value as Draft["kind"])}>
            <option value="TILL">A till number (Buy Goods)</option>
            <option value="PAYBILL">A paybill number</option>
          </select>
        </label>
        <Field label={d.kind === "TILL" ? "Store number (head office)" : "Paybill number"} error={errors.shortcode}>
          <input value={d.shortcode} onChange={(e) => set("shortcode", e.target.value)} inputMode="numeric" placeholder="174379" />
        </Field>
        {d.kind === "TILL" ? (
          <Field label="Till number" error={errors.tillNumber}>
            <input value={d.tillNumber} onChange={(e) => set("tillNumber", e.target.value)} inputMode="numeric" placeholder="The number on your till sticker" />
          </Field>
        ) : (
          <Field label="Account number shown to customers (optional)" error={errors.accountReference}>
            <input value={d.accountReference} onChange={(e) => set("accountReference", e.target.value)} maxLength={12} placeholder="Up to 12 characters" />
          </Field>
        )}
        <Field label={`Consumer key${saved.keyHint ? ` (saved, ends ${saved.keyHint})` : ""}`} error={errors.consumerKey}>
          <input value={d.consumerKey} onChange={(e) => set("consumerKey", e.target.value)} autoComplete="off" placeholder={keyPlaceholder} />
        </Field>
        <Field label="Consumer secret" error={errors.consumerSecret}>
          <input type="password" value={d.consumerSecret} onChange={(e) => set("consumerSecret", e.target.value)} autoComplete="new-password" placeholder={keyPlaceholder} />
        </Field>
        <Field label="Passkey" error={errors.passkey}>
          <input type="password" value={d.passkey} onChange={(e) => set("passkey", e.target.value)} autoComplete="new-password" placeholder={keyPlaceholder} />
        </Field>
      </div>
      {d.environment === "SANDBOX" && (
        <p className="muted small" style={{ margin: 0 }}>
          Sandbox: use store and till number 174379 with the passkey shown on Daraja&apos;s test credentials page,
          and the consumer key and secret of your own sandbox app.
        </p>
      )}
      {!saved.callbacks && saved.configured && (
        <p className="muted small" style={{ margin: 0 }}>
          This server has no public address for Safaricom to call back, so tills check each payment with Safaricom every few seconds.
          That confirms the payment but not its M-Pesa code, so receipts show &ldquo;M-Pesa&rdquo; without the code. Once the server is
          online with MPESA_CALLBACK_URL set, codes print on receipts.
        </p>
      )}

      {notice && <div className={`alert ${notice.ok ? "ok" : "error"}`} role="status">{notice.text}</div>}
      <div className="row">
        <button type="submit" disabled={busy !== null || !saved.canSave}>{busy === "save" ? "Saving…" : saved.configured ? "Save M-Pesa details" : "Connect M-Pesa"}</button>
        {saved.configured && (
          <button type="button" className="secondary" disabled={busy !== null} onClick={test}>{busy === "test" ? "Checking…" : "Test connection"}</button>
        )}
        {saved.updatedAt && <span className="muted small">Last changed by {saved.updatedBy ?? "someone"}, {new Date(saved.updatedAt).toLocaleString("en-KE")}</span>}
      </div>
    </form>
  );
}

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label>
      {label}
      {children}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}