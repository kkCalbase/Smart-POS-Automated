"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { formatMoney } from "@kyapta/money";
import {
  api, displayPhone, fieldErrors, type Branch, type BusinessSettings, type CustomerDetail, type CustomerPayment, type LedgerEntry,
} from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { AgePill, daysOwing } from "@/components/customer-bits";
import { CustomerPaymentForm } from "@/components/customer-payment";
import { PaymentReceipt } from "@/components/payment-receipt";
import { downloadCsv, shillings } from "@/lib/csv";
import { nairobiDay } from "@/lib/dates";
import { toCents } from "@/lib/money-input";

const money = (c: number) => formatMoney(c).replace("KES ", "");
const METHOD = { CASH: "cash", MPESA: "M-Pesa", CARD: "card" } as const;

/** One statement line in words: "Sale HQ-RCP-000012", "Payment HQ-PAY-000003 · M-Pesa TLA1B2C3D4". */
function describe(e: LedgerEntry): string {
  switch (e.kind) {
    case "SALE": return `Sale ${e.saleNumber}`;
    case "VOID": return `Sale ${e.saleNumber} voided`;
    case "PAYMENT": return `Payment ${e.number} · ${METHOD[e.method!]}${e.reference ? ` ${e.reference}` : ""}`;
    case "REFUND": return `Goods returned (${e.refundNumber})`;
    case "ADJUSTMENT": return `Correction: ${e.note}`;
  }
}

export default function CustomerPage() {
  const { id } = useParams<{ id: string }>();
  const { me, can } = useMe();
  const [c, setC] = useState<CustomerDetail | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [promptReady, setPromptReady] = useState(false);
  const [receipt, setReceipt] = useState<CustomerPayment | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<CustomerDetail>(`/customers/${id}`).then(setC).catch((err) => setError(err instanceof Error ? err.message : "Could not load the customer"));
  }, [id]);
  useEffect(() => {
    load();
    api<Branch[]>("/branches").then((b) => setBranches(me.till ? b.filter((x) => x.id === me.till!.branchId) : b)).catch(() => undefined);
    api<BusinessSettings>("/settings").then(setSettings).catch(() => undefined);
    api<{ ready: boolean }>("/mpesa/ready").then((r) => setPromptReady(r.ready)).catch(() => undefined);
  }, [load, me.till]);

  if (error) return <div className="alert error">{error}</div>;
  if (!c) return <p className="muted">Loading…</p>;

  function exportStatement() {
    downloadCsv(`statement-${c!.name.replace(/\W+/g, "-").toLowerCase()}-${nairobiDay()}.csv`,
      ["Date", "Details", "Branch", "By", "Amount (KES)", "Balance (KES)"],
      c!.statement.map((e) => [new Date(e.createdAt).toLocaleString("en-KE"), describe(e), e.branch, e.by ?? "", shillings(e.amountCents), shillings(e.balanceAfterCents)]));
  }

  const owes = c.balanceCents;
  const a = c.aging;
  return (
    <div className="stack">
      <Link href="/customers" className="small">← Customers</Link>
      <div className="page-head">
        <div>
          <h1>{c.name} {!c.isActive && <span className="pill">Account closed</span>}</h1>
          <p className="muted">{[displayPhone(c.phone), c.kraPin && `KRA PIN ${c.kraPin}`, `customer since ${new Date(c.createdAt).toLocaleDateString("en-KE", { month: "short", year: "numeric" })}`].filter(Boolean).join(" · ")}</p>
        </div>
      </div>

      <div className="stat-row">
        <div className="stat hero">
          <span className="muted small">{owes < 0 ? "In credit" : "Owes"}</span>
          <strong>{formatMoney(Math.abs(owes))}</strong>
          {owes > 0 && <span className="small">oldest unpaid: <AgePill days={daysOwing(c)} /></span>}
        </div>
        <div className="stat"><span className="muted small">Credit limit</span><strong>{c.creditLimitCents ? formatMoney(c.creditLimitCents) : "No credit"}</strong></div>
        <div className="stat"><span className="muted small">Can still take on account</span><strong>{formatMoney(c.availableCents)}</strong></div>
      </div>

      {owes > 0 && (
        <section className="card stack">
          <h3 style={{ margin: 0 }}>What is owed, by age</h3>
          <div className="aging">
            {([["0–30 days", a.d0_30, ""], ["31–60 days", a.d31_60, "warn"], ["61–90 days", a.d61_90, "bad"], ["Over 90 days", a.d90Plus, "bad"]] as const).map(([label, v, tone]) => (
              <div key={label} className={`aging-cell ${v > 0 ? tone : "zero"}`}>
                <span className="muted small">{label}</span><strong>{money(v)}</strong>
              </div>
            ))}
          </div>
          <p className="muted small" style={{ margin: 0 }}>Payments clear the oldest debt first.</p>
        </section>
      )}

      <div className="report-grid">
        {can("sales.sell") && owes > 0 && branches.length > 0 && (
          <CustomerPaymentForm key={c.balanceCents} customer={c} branches={branches} promptReady={promptReady}
            onPaid={(p) => { setReceipt(p); load(); }} />
        )}
        {can("customers.manage") && <DetailsCard c={c} branches={branches} onSaved={setC} />}
      </div>

      <section className="card stack print-area print-a4">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h3 style={{ margin: 0 }}>Statement{settings ? ` · ${settings.name}` : ""}</h3>
          <div className="row no-print" style={{ gap: 8 }}>
            <button type="button" className="secondary small" onClick={() => window.print()}>Print statement</button>
            {c.statement.length > 0 && <button type="button" className="secondary small" onClick={exportStatement}>Export to Excel</button>}
          </div>
        </div>
        <p className="muted small print-only" style={{ margin: 0 }}>{c.name} · {displayPhone(c.phone)} · printed {new Date().toLocaleString("en-KE")}</p>
        {c.statement.length === 0 ? <p className="muted" style={{ margin: 0 }}>Nothing on this account yet.</p> : (
          <table>
            <thead><tr><th>Date</th><th>Details</th><th>By</th><th className="num">Owes more</th><th className="num">Paid / off</th><th className="num">Balance</th></tr></thead>
            <tbody>
              {c.statement.map((e) => (
                <tr key={e.id}>
                  <td className="small">{new Date(e.createdAt).toLocaleString("en-KE", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
                  <td>{e.saleId ? <Link href={`/sales?receipt=${encodeURIComponent(e.saleNumber ?? "")}`}>{describe(e)}</Link> : describe(e)}
                    {e.note && e.kind !== "ADJUSTMENT" && <div className="muted small">{e.note}</div>}</td>
                  <td className="small">{e.by}<div className="muted small">{e.branch}</div></td>
                  <td className="num">{e.amountCents > 0 ? money(e.amountCents) : ""}</td>
                  <td className="num">{e.amountCents < 0 ? money(-e.amountCents) : ""}</td>
                  <td className="num"><strong>{money(e.balanceAfterCents)}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row print-only" style={{ justifyContent: "flex-end" }}><strong>{owes < 0 ? "In credit" : "Owes"} {formatMoney(Math.abs(owes))}</strong></div>
      </section>

      {receipt && (
        <div className="till-done" role="dialog" aria-label="Payment received">
          <div className="card stack">
            <h2 style={{ margin: 0 }}>Payment received</h2>
            <PaymentReceipt payment={receipt} settings={settings} />
            <div className="row">
              <button type="button" className="secondary" onClick={() => window.print()}>Print receipt</button>
              <button type="button" onClick={() => setReceipt(null)} autoFocus>Done</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Name, phone, PIN; the credit limit and corrections for managers; closing the account. */
function DetailsCard({ c, branches, onSaved }: { c: CustomerDetail; branches: Branch[]; onSaved: (c: CustomerDetail) => void }) {
  const { can } = useMe();
  const [name, setName] = useState(c.name);
  const [phone, setPhone] = useState(c.phone ? `0${c.phone.slice(3)}` : "");
  const [kraPin, setKraPin] = useState(c.kraPin ?? "");
  const [limit, setLimit] = useState((c.creditLimitCents / 100).toFixed(0));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fix, setFix] = useState({ open: false, amount: "", direction: "+" as "+" | "-", reason: "" });

  async function patch(body: Record<string, unknown>, done: string) {
    setBusy(true);
    setErrors({});
    try {
      onSaved(await api<CustomerDetail>(`/customers/${c.id}`, { method: "PATCH", body: JSON.stringify(body) }));
      setNotice(done);
    } catch (err) {
      const f = fieldErrors(err);
      setErrors(Object.keys(f).length ? f : { form: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  function save(e: FormEvent) {
    e.preventDefault();
    const creditLimitCents = toCents(limit || "0");
    if (creditLimitCents === null) return setErrors({ creditLimitCents: "Enter an amount like 5000" });
    void patch({ name, phone, kraPin, ...(can("customers.credit") && { creditLimitCents }) }, "Saved");
  }

  async function correct(e: FormEvent) {
    e.preventDefault();
    const cents = toCents(fix.amount);
    if (!cents) return setErrors({ fix: "Enter the amount" });
    setBusy(true);
    try {
      onSaved(await api<CustomerDetail>(`/customers/${c.id}/adjustments`, {
        method: "POST",
        body: JSON.stringify({ branchId: branches[0]?.id, amountCents: fix.direction === "+" ? cents : -cents, reason: fix.reason }),
      }));
      setFix({ open: false, amount: "", direction: "+", reason: "" });
      setNotice("Balance corrected");
    } catch (err) {
      const f = fieldErrors(err);
      setErrors({ fix: f.reason ?? f.amountCents ?? (err instanceof Error ? err.message : "Could not correct the balance") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>Details</h3>
      <form className="stack" onSubmit={save}>
        <div className="form-grid">
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />{errors.name && <span className="field-error">{errors.name}</span>}</label>
          <label>Phone<input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" />{errors.phone && <span className="field-error">{errors.phone}</span>}</label>
          <label>KRA PIN<input value={kraPin} onChange={(e) => setKraPin(e.target.value.toUpperCase())} maxLength={11} />{errors.kraPin && <span className="field-error">{errors.kraPin}</span>}</label>
          {can("customers.credit") && (
            <label>Credit limit, KES<input value={limit} onChange={(e) => setLimit(e.target.value)} inputMode="decimal" />
              {errors.creditLimitCents && <span className="field-error">{errors.creditLimitCents}</span>}</label>
          )}
        </div>
        {errors.form && <div className="alert error">{errors.form}</div>}
        {notice && <div className="alert ok" role="status">{notice}</div>}
        <div className="row">
          <button type="submit" disabled={busy}>Save</button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => patch({ isActive: !c.isActive }, c.isActive ? "Account closed: no more credit" : "Account reopened")}>
            {c.isActive ? "Close account" : "Reopen account"}
          </button>
        </div>
      </form>

      {can("customers.credit") && (fix.open ? (
        <form className="stack fix-balance" onSubmit={correct}>
          <strong className="small">Correct the balance</strong>
          <div className="segmented">
            <button type="button" className={fix.direction === "+" ? "on" : ""} onClick={() => setFix({ ...fix, direction: "+" })}>Add a debt</button>
            <button type="button" className={fix.direction === "-" ? "on" : ""} onClick={() => setFix({ ...fix, direction: "-" })}>Write off</button>
          </div>
          <div className="form-grid">
            <label>Amount, KES<input value={fix.amount} onChange={(e) => setFix({ ...fix, amount: e.target.value })} inputMode="decimal" /></label>
            <label>Why<input value={fix.reason} onChange={(e) => setFix({ ...fix, reason: e.target.value })} maxLength={300}
              placeholder={fix.direction === "+" ? "e.g. Brought over from the old credit book" : "e.g. Customer moved away, cannot be collected"} /></label>
          </div>
          {errors.fix && <span className="field-error">{errors.fix}</span>}
          <div className="row">
            <button type="submit" disabled={busy || fix.reason.trim().length < 3}>Save correction</button>
            <button type="button" className="secondary" onClick={() => setFix({ ...fix, open: false })}>Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" className="linklike small" style={{ alignSelf: "flex-start" }} onClick={() => setFix({ ...fix, open: true })}>
          Correct the balance (e.g. bring over a debt from your old book)
        </button>
      ))}
    </div>
  );
}