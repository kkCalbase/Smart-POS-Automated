"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { api, ApiError, type Me } from "@/lib/api";

/**
 * The signed-in frame around every back-office page: sidebar, top bar and the
 * current user. It loads /auth/me once and shares it with every page through
 * useMe(), so pages don't each ask "who am I?". If the session is missing or
 * expired, it sends the person to the sign-in page.
 */

interface Session {
  me: Me;
  can: (permission: string) => boolean;
  refresh: () => Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

export function useMe(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useMe must be used inside <AppShell>");
  return s;
}

/** Sidebar entries. `permission` hides an entry from people who can't use it. */
const NAV: { href: string; label: string; permission?: string }[] = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/till", label: "Till", permission: "sales.sell" },
  { href: "/sales", label: "Sales", permission: "sales.sell" },
  { href: "/shift", label: "Cash-up", permission: "sales.sell" },
  { href: "/products", label: "Products", permission: "catalog.view" },
  { href: "/stock", label: "Stock", permission: "catalog.view" },
  { href: "/staff", label: "Staff", permission: "users.manage" },
  { href: "/settings", label: "Settings", permission: "settings.manage" },
];

export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setMe(await api<Me>("/auth/me"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) router.replace("/login");
      else setError("Cannot reach the Kyapta server. Check that the API is running.");
    }
  }, [router]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function signOut() {
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    router.replace("/login");
  }

  if (!me) {
    return <main className="center-screen muted">{error ?? "Loading…"}</main>;
  }

  const can = (p: string) => me.permissions.includes(p);
  const roleNames = me.roles.map((r) => r.name).join(", ");

  return (
    <SessionContext.Provider value={{ me, can, refresh }}>
      <div className="shell">
        <aside className="sidebar">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/kyapta-logo.png" alt="Kyapta Solutions" className="sidebar-logo" />
          <nav>
            {NAV.filter((item) => !item.permission || can(item.permission)).map((item) => (
              <Link key={item.href} href={item.href}
                className={`nav-link${pathname.startsWith(item.href) ? " active" : ""}`}>
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="sidebar-foot muted">Innovate • Automate • Grow</div>
        </aside>

        <div className="shell-main">
          <header className="topbar">
            <div>
              <strong>{me.tenant.name}</strong>
              <span className="muted"> · {me.tenant.slug}</span>
              {me.tenant.status !== "ACTIVE" && <span className="pill warn" style={{ marginLeft: 8 }}>{me.tenant.status}</span>}
            </div>
            <div className="row">
              <div style={{ textAlign: "right" }}>
                <div style={{ fontWeight: 600 }}>{me.user.fullName}</div>
                <div className="muted small">{roleNames}</div>
              </div>
              <button className="secondary" onClick={signOut}>Sign out</button>
            </div>
          </header>
          <main className="page">{children}</main>
        </div>
      </div>
    </SessionContext.Provider>
  );
}