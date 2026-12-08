"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiError, type TillInfo } from "@/lib/api";

export default function TillLockPage() {
  const router = useRouter();
  const [info, setInfo] = useState<TillInfo | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [who, setWho] = useState<TillInfo["staff"][number] | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    api<TillInfo>("/till")
      .then(setInfo)
      .catch(async (err) => {
        setProblem(err instanceof ApiError ? err.message : "Cannot reach the Kyapta server. Check the connection.");
        // a removed till forgets its key, so this computer is an ordinary one again
        if (err instanceof ApiError && err.status === 401) await api("/till/forget", { method: "POST" }).catch(() => undefined);
      });
  }, []);

  const submit = useCallback(async (code: string) => {
    if (!who || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await api("/till/sign-in", { method: "POST", body: JSON.stringify({ userId: who.id, pin: code }) });
      router.replace("/till");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in");
      setPin("");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [who, router]);

  const press = useCallback((digit: string) => {
    setError(null);
    setPin((p) => {
      if (p.length >= 4) return p;
      const next = p + digit;
      if (next.length === 4) void submit(next);
      return next;
    });
  }, [submit]);

  // the keyboard works too: digits, Backspace, Escape to go back
  useEffect(() => {
    if (!who) return;
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") setPin((p) => p.slice(0, -1));
      else if (e.key === "Escape") { setWho(null); setPin(""); setError(null); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [who, press]);

  if (problem) {
    return (
      <main className="till-lock">
        <div className="card stack" style={{ maxWidth: 440, textAlign: "center" }}>
          <h2 style={{ margin: 0 }}>Till not available</h2>
          <p className="muted" style={{ margin: 0 }}>{problem}</p>
          <Link href="/login?manager">Sign in with email and password</Link>
        </div>
      </main>
    );
  }
  if (!info) return <main className="till-lock muted">Loading…</main>;

  return (
    <main className="till-lock">
      <div className="till-lock-card card stack">
        <div className="till-lock-head">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/kyapta-logo.png" alt="Kyapta Solutions" style={{ width: 150 }} />
          <div style={{ textAlign: "right" }}>
            <strong>{info.business}</strong>
            <div className="muted small">{info.branch} · {info.till.name}</div>
          </div>
        </div>

        {!who ? (
          <>
            <h2 style={{ margin: 0 }}>Who is selling?</h2>
            {info.staff.length === 0 ? (
              <div className="alert">
                Nobody can sign in here yet. A manager needs to give staff a till PIN on the Staff page.
              </div>
            ) : (
              <div className="staff-grid">
                {info.staff.map((s) => (
                  <button key={s.id} type="button" className="staff-tile" onClick={() => { setWho(s); setPin(""); setError(null); }}>
                    <span className="staff-initials">{initials(s.fullName)}</span>
                    <span>{s.fullName}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="pin-pad stack">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>Hello, {who.fullName.split(" ")[0]}</h2>
              <button type="button" className="secondary small" onClick={() => { setWho(null); setPin(""); setError(null); }}>Not me</button>
            </div>
            <p className="muted" style={{ margin: 0 }}>Enter your 4-digit PIN</p>
            <div className="pin-dots" aria-label={`${pin.length} of 4 digits entered`}>
              {[0, 1, 2, 3].map((i) => <span key={i} className={i < pin.length ? "on" : ""} />)}
            </div>
            {error && <div className="alert error" role="alert">{error}</div>}
            <div className="pin-keys">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
                <button key={d} type="button" className="secondary" onClick={() => press(d)} disabled={busy}>{d}</button>
              ))}
              <button type="button" className="secondary" onClick={() => setPin("")} disabled={busy}>Clear</button>
              <button type="button" className="secondary" onClick={() => press("0")} disabled={busy}>0</button>
              <button type="button" className="secondary" onClick={() => setPin((p) => p.slice(0, -1))} disabled={busy} aria-label="Delete">⌫</button>
            </div>
          </div>
        )}

        <p className="muted small" style={{ textAlign: "center", margin: 0 }}>
          Manager? <Link href="/login?manager">Sign in with email</Link>
        </p>
      </div>
    </main>
  );
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");
}