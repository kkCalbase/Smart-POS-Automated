"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiError, type TillInfo } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [till, setTill] = useState<TillInfo | null>(null);

  // On a computer set up as a till, staff sign in with their PIN instead.
  // "?manager" keeps this page, so a manager can still sign in with email here.
  useEffect(() => {
    api<TillInfo>("/till").then((t) => {
      if (new URLSearchParams(window.location.search).has("manager")) setTill(t);
      else router.replace("/till-lock");
    }).catch(() => undefined);
  }, [router]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api("/auth/login", {
        method: "POST",
        body: JSON.stringify({
          businessCode: String(form.get("businessCode") ?? "").trim().toLowerCase(),
          email: String(form.get("email") ?? "").trim(),
          password: String(form.get("password") ?? ""),
          kind: "WEB",
        }),
      });
      router.replace("/dashboard");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Cannot reach the Kyapta server. Check your connection.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ minHeight: "calc(100vh - 6px)", display: "grid", placeItems: "center", padding: 24 }}>
      <div className="card stack" style={{ width: "100%", maxWidth: 420 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/kyapta-logo.png" alt="Kyapta Solutions" style={{ width: 220, alignSelf: "center", margin: "8px 0 4px" }} />
        <h2 style={{ fontSize: 20 }}>Sign in to your business</h2>
        <form className="stack" onSubmit={onSubmit}>
          <label>
            Business code
            <input name="businessCode" placeholder="e.g. demo-duka" autoComplete="organization" required minLength={3} />
          </label>
          <label>
            Email
            <input name="email" type="email" autoComplete="username" required />
          </label>
          <label>
            Password
            <input name="password" type="password" autoComplete="current-password" required />
          </label>
          {error && <div className="alert error" role="alert">{error}</div>}
          <button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        </form>
        {till && (
          <p className="small" style={{ textAlign: "center", margin: 0 }}>
            This computer is {till.till.name}. <Link href="/till-lock">Back to the staff screen</Link>
          </p>
        )}
        <p className="muted" style={{ textAlign: "center", margin: 0 }}>Smart Business Solutions for a Digital Africa</p>
      </div>
    </main>
  );
}