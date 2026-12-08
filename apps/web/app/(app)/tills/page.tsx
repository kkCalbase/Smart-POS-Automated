"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { api, fieldErrors, type Branch, type TillDevice } from "@/lib/api";
import { useMe } from "@/components/app-shell";

const when = (iso: string) => new Date(iso).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" });

/**
 * Tills: shop computers where cashiers sign in with a PIN. Set this computer up
 * as a till, see the tills you have, and remove one that is lost or replaced.
 */
export default function TillsPage() {
  const router = useRouter();
  const { me, can } = useMe();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [tills, setTills] = useState<TillDevice[] | null>(null);
  const [branchId, setBranchId] = useState("");
  const [name, setName] = useState("Till 1");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmSetup, setConfirmSetup] = useState(false);

  const load = useCallback(async () => setTills(await api<TillDevice[]>("/tills")), []);
  useEffect(() => {
    api<Branch[]>("/branches").then((b) => { setBranches(b); setBranchId(b[0]?.id ?? ""); }).catch(() => undefined);
    void load();
  }, [load]);

  if (!can("reports.view")) return <div className="alert error">Only managers can set up tills.</div>;

  async function setUp(e: FormEvent) {
    e.preventDefault();
    if (!confirmSetup) return setConfirmSetup(true);
    setBusy(true);
    setErrors({});
    try {
      await api("/tills", { method: "POST", body: JSON.stringify({ branchId, name }) });
      router.replace("/till-lock");
    } catch (err) {
      const fe = fieldErrors(err);
      setErrors({ ...fe, form: err instanceof Error ? err.message : "Could not set up the till" });
      setConfirmSetup(false);
    } finally {
      setBusy(false);
    }
  }

  async function remove(t: TillDevice) {
    setNotice(null);
    await api(`/tills/${t.id}/remove`, { method: "POST" });
    setNotice(`${t.name} removed. Anyone signed in on it has been signed out.`);
    await load();
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Tills</h1>
          <p className="muted">Shop computers where cashiers sign in by tapping their name and typing their PIN.</p>
        </div>
      </div>
      {notice && <div className="alert ok">{notice}</div>}

      {me.sessionKind === "WEB" && (
        <form className="card stack" onSubmit={setUp} style={{ maxWidth: 640 }}>
          <h3 style={{ margin: 0 }}>Make this computer a till</h3>
          <p className="muted small" style={{ margin: 0 }}>
            Do this on the computer at the counter. You will be signed out here, and this computer will show the
            staff screen from then on. Give each cashier a 4-digit till PIN on the Staff page.
          </p>
          <div className="form-grid">
            <label>
              Branch
              <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setConfirmSetup(false); }}>
                {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
              </select>
            </label>
            <label>
              Till name
              <input value={name} onChange={(e) => { setName(e.target.value); setConfirmSetup(false); }} maxLength={40} placeholder="Till 1" />
              {errors.name && <span className="field-error">{errors.name}</span>}
            </label>
          </div>
          {errors.form && !errors.name && <div className="alert error">{errors.form}</div>}
          {confirmSetup && <div className="alert">You will be signed out and this computer becomes <strong>{name}</strong>. Press again to continue.</div>}
          <div>
            <button type="submit" disabled={busy || !branchId || !name.trim()}>
              {busy ? "Setting up…" : confirmSetup ? `Yes, make this ${name}` : "Make this computer a till"}
            </button>
          </div>
        </form>
      )}

      <section className="card" style={{ padding: 0, overflow: "hidden" }}>
        <table>
          <thead><tr><th>Till</th><th>Branch</th><th>Set up</th><th>Last used</th><th className="num">Signed in now</th><th /></tr></thead>
          <tbody>
            {tills?.length === 0 && <tr><td colSpan={6} className="muted" style={{ textAlign: "center", padding: 24 }}>No tills yet.</td></tr>}
            {tills?.map((t) => (
              <tr key={t.id} className={t.revokedAt ? "dimmed" : undefined}>
                <td><strong>{t.name}</strong>{t.revokedAt && <span className="pill bad" style={{ marginLeft: 8 }}>Removed</span>}</td>
                <td>{t.branchName}</td>
                <td className="small">{when(t.createdAt)} by {t.createdBy}</td>
                <td className="small">{t.lastSeenAt ? when(t.lastSeenAt) : "—"}</td>
                <td className="num">{t.revokedAt ? "—" : t.signedIn}</td>
                <td style={{ textAlign: "right" }}>
                  {!t.revokedAt && <button type="button" className="secondary small" onClick={() => remove(t)}>Remove</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}