"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type AuditRow, type Branch } from "@/lib/api";
import { useMe } from "@/components/app-shell";
import { DashboardSnapshot } from "@/components/dashboard-snapshot";

export default function Dashboard() {
  const { me, can } = useMe();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [audit, setAudit] = useState<AuditRow[] | null>(null);
  const [chain, setChain] = useState<{ checked: number; brokenAt: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingKey, setPendingKey] = useState(() => crypto.randomUUID());

  const load = useCallback(async () => {
    try {
      setBranches(await api<Branch[]>("/branches"));
      if (can("audit.view")) {
        setAudit(await api<AuditRow[]>("/audit-logs?limit=10"));
        setChain(await api("/audit-logs/verify"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    }
  }, [can]);

  useEffect(() => {
    void load();
  }, [load]);

  async function addBranch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const b = await api<Branch>("/branches", {
        method: "POST",
        idempotencyKey: pendingKey,
        body: JSON.stringify({
          code: String(form.get("code") ?? "").trim().toUpperCase(),
          name: String(form.get("name") ?? "").trim(),
        }),
      });
      setNotice(`Branch ${b.code} — ${b.name} created`);
      setPendingKey(crypto.randomUUID()); // a new key only after success, so retries are safe
      formEl.reset();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create branch");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Dashboard</h1>
          <p className="muted">
            Business code <code>{me.tenant.slug}</code>
            {me.tenant.kraPin && <> · KRA PIN <code>{me.tenant.kraPin}</code></>}
            {me.tenant.vatRegistered && <> · VAT registered</>}
          </p>
        </div>
      </div>

      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert ok">{notice}</div>}

      <DashboardSnapshot />

      <div className="grid-2">
        <section className="card stack">
          <h3>Branches</h3>
          <table>
            <thead><tr><th>Code</th><th>Name</th><th>Created</th></tr></thead>
            <tbody>
              {branches.map((b) => (
                <tr key={b.id}>
                  <td><code>{b.code}</code></td>
                  <td>{b.name}</td>
                  <td className="muted">{new Date(b.createdAt).toLocaleDateString("en-KE")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {can("branches.manage") && (
            <form className="row wrap" onSubmit={addBranch} style={{ alignItems: "flex-end" }}>
              <label style={{ width: 110 }}>Code<input name="code" placeholder="WL" required pattern="[A-Za-z0-9]{2,8}" /></label>
              <label style={{ flex: 1, minWidth: 180 }}>Name<input name="name" placeholder="Westlands" required minLength={2} /></label>
              <button type="submit" disabled={busy}>{busy ? "Saving…" : "Add branch"}</button>
            </form>
          )}
        </section>

        <section className="card stack">
          <h3>Your permissions</h3>
          <div className="row wrap" style={{ gap: 6 }}>
            {me.permissions.map((p) => <span key={p} className="pill">{p}</span>)}
          </div>
        </section>
      </div>

      {audit && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h3>Recent activity</h3>
            {chain && (
              <span className={`pill ${chain.brokenAt === null ? "good" : "bad"}`}>
                {chain.brokenAt === null
                  ? `Audit trail intact · ${chain.checked} entries verified`
                  : `Tampering detected at entry ${chain.brokenAt}`}
              </span>
            )}
          </div>
          <table>
            <thead><tr><th>#</th><th>When</th><th>Action</th><th>Record</th></tr></thead>
            <tbody>
              {audit.map((a) => (
                <tr key={a.seq}>
                  <td>{a.seq}</td>
                  <td className="muted">{new Date(a.occurredAt).toLocaleString("en-KE")}</td>
                  <td><code>{a.action}</code></td>
                  <td className="muted">{a.entityType}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}