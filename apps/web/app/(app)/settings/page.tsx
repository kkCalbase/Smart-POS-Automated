"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, fieldErrors, type BusinessSettings } from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { ReceiptPreview } from "@/components/receipt-preview";
import { MpesaSettingsCard } from "@/components/mpesa-settings";

/**
 * Business settings: the details printed on every receipt and invoice.
 * The form edits a local copy; the receipt on the right redraws as you type;
 * Save sends only the fields you changed.
 */
export default function SettingsPage() {
  const { can, refresh } = useMe();
  const [saved, setSaved] = useState<BusinessSettings | null>(null);
  const [draft, setDraft] = useState<BusinessSettings | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<BusinessSettings>("/settings")
      .then((s) => { setSaved(s); setDraft(s); })
      .catch((err) => setErrors({ form: err instanceof Error ? err.message : "Could not load settings" }));
  }, []);

  if (!can("settings.manage")) {
    return <div className="alert error">You do not have permission to change business settings.</div>;
  }
  if (!draft || !saved) {
    return <p className="muted">{errors.form ?? "Loading…"}</p>;
  }

  const set = <K extends keyof BusinessSettings>(key: K, value: BusinessSettings[K]) => {
    setDraft({ ...draft, [key]: value });
    setNotice(null);
  };
  const changed = (Object.keys(draft) as (keyof BusinessSettings)[]).filter((k) => draft[k] !== saved[k]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setErrors({});
    try {
      const body = Object.fromEntries(changed.map((k) => [k, draft[k] ?? ""]));
      const next = await api<BusinessSettings>("/settings", { method: "PATCH", body: JSON.stringify(body) });
      setSaved(next);
      setDraft(next);
      setNotice("Settings saved");
      await refresh(); // the business name in the top bar updates too
    } catch (err) {
      const fe = fieldErrors(err);
      setErrors(Object.keys(fe).length ? { ...fe, form: err instanceof ApiError ? err.message : "" } : { form: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Business settings</h1>
          <p className="muted">These details appear on every receipt and invoice.</p>
        </div>
      </div>

      {notice && <div className="alert ok">{notice}</div>}
      {errors.form && <div className="alert error" role="alert">{errors.form}</div>}

      <div className="settings-layout">
        <form className="stack" onSubmit={save}>
          <section className="card stack">
            <h3>Business details</h3>
            <div className="form-grid">
              <Field label="Legal business name" error={errors.name}>
                <input value={draft.name} onChange={(e) => set("name", e.target.value)} required minLength={2} />
              </Field>
              <Field label="KRA PIN" error={errors.kraPin}>
                <input value={draft.kraPin ?? ""} onChange={(e) => set("kraPin", e.target.value.toUpperCase() || null)}
                  placeholder="P051234567X" maxLength={11} />
              </Field>
              <Field label="Phone" error={errors.phone}>
                <input value={draft.phone ?? ""} onChange={(e) => set("phone", e.target.value || null)} placeholder="0712 345 678" />
              </Field>
              <Field label="Email" error={errors.email}>
                <input type="email" value={draft.email ?? ""} onChange={(e) => set("email", e.target.value || null)} />
              </Field>
            </div>
            <Field label="Physical address" error={errors.address}>
              <input value={draft.address ?? ""} onChange={(e) => set("address", e.target.value || null)}
                placeholder="Building, street, town" maxLength={300} />
            </Field>
            <p className="muted small">Business code <code>{saved.slug}</code> is used to sign in and cannot be changed.</p>
          </section>

          <section className="card stack">
            <h3>Tax</h3>
            <label className="check">
              <input type="checkbox" checked={draft.vatRegistered} onChange={(e) => set("vatRegistered", e.target.checked)} />
              The business is registered for VAT with KRA
            </label>
            {draft.vatRegistered && !draft.kraPin && <span className="field-error">Add your KRA PIN above first.</span>}
            <label className="check">
              <input type="checkbox" checked={draft.pricesIncludeTax} onChange={(e) => set("pricesIncludeTax", e.target.checked)} />
              Selling prices already include VAT (normal for shops)
            </label>
            <p className="muted small">
              {draft.pricesIncludeTax
                ? "A KES 116 price means the customer pays KES 116, of which KES 16 is VAT."
                : "A KES 100 price means the customer pays KES 116: VAT is added at checkout. Common for wholesale."}
            </p>
          </section>

          <section className="card stack">
            <h3>Receipts</h3>
            <Field label="Message at the bottom of receipts" error={errors.receiptFooter}>
              <input value={draft.receiptFooter ?? ""} onChange={(e) => set("receiptFooter", e.target.value || null)}
                placeholder="Thank you for shopping with us!" maxLength={300} />
            </Field>
            <Field label="Round cash totals to" error={errors.cashRoundingCents}>
              <select value={draft.cashRoundingCents}
                onChange={(e) => set("cashRoundingCents", Number(e.target.value) as BusinessSettings["cashRoundingCents"])}>
                <option value={0}>No rounding</option>
                <option value={100}>Nearest KES 1</option>
                <option value={500}>Nearest KES 5</option>
                <option value={1000}>Nearest KES 10</option>
              </select>
            </Field>
            <p className="muted small">Card payments are never rounded. M-Pesa moves whole shillings only, so a sale paid wholly by M-Pesa drops the cents.</p>
          </section>

          <div className="row">
            <button type="submit" disabled={busy || changed.length === 0}>
              {busy ? "Saving…" : changed.length ? `Save ${changed.length} change${changed.length > 1 ? "s" : ""}` : "Saved"}
            </button>
            {changed.length > 0 && (
              <button type="button" className="secondary" onClick={() => { setDraft(saved); setErrors({}); }}>Discard</button>
            )}
          </div>
        </form>

        <aside className="stack">
          <h3>Receipt preview</h3>
          <ReceiptPreview s={draft} />
        </aside>
      </div>

      <MpesaSettingsCard />
    </div>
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