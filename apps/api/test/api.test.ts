import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { INestApplication } from "@nestjs/common";
import pg from "pg";
import { hashSecret, provisionTenant, type ProvisionResult } from "@kyapta/db";
import { createTestDatabase, type TestDatabase } from "@kyapta/db/testing";
import { createApp } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";

let db: TestDatabase;
let app: INestApplication;
let base: string;
let A: ProvisionResult;
let B: ProvisionResult;
let cashierId: string;

async function admin(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: db.adminUrl });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

async function call(method: string, path: string, opts: { token?: string; body?: unknown; key?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.key) headers["idempotency-key"] = opts.key;
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

async function login(businessCode: string, email: string, password: string, kind: "WEB" | "POS" = "WEB") {
  return call("POST", "/auth/login", { body: { businessCode, email, password, kind, deviceId: kind === "POS" ? "till-01" : undefined } });
}

beforeAll(async () => {
  db = await createTestDatabase();
  const owner = { fullName: "Owner", password: "a-long-password", pin: "1234" };
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", branch: { code: "HQ", name: "A HQ" },
    owner: { ...owner, email: "owner@a.test" },
  });
  B = await provisionTenant(db.adminUrl, {
    slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" },
    owner: { ...owner, email: "owner@b.test" },
  });
  const r = await admin(
    `insert into users (tenant_id, email, full_name, password_hash, pin_hash) values ($1, 'cashier@a.test', 'Wanjiku', $2, $3) returning id`,
    [A.tenantId, await hashSecret("cashier-password"), await hashSecret("4321")],
  );
  cashierId = r.rows[0].id;
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, cashierId, A.roleIds.Cashier]);

  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl, WEB_ORIGIN: "http://localhost:3000" } as NodeJS.ProcessEnv));
  await app.listen(0);
  const addr = app.getHttpServer().address();
  base = `http://127.0.0.1:${addr.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("health", () => {
  it("is public and checks the database", async () => {
    const r = await call("GET", "/health");
    expect(r.status).toBe(200);
    expect(r.body.db).toBe("ok");
  });
});

describe("login", () => {
  it("rejects a wrong password and an unknown business with the same message", async () => {
    const wrong = await login("shop-a", "owner@a.test", "nope");
    const unknown = await login("no-such-shop", "owner@a.test", "nope");
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.message).toBe(unknown.body.message);
  });

  it("validates input", async () => {
    const r = await call("POST", "/auth/login", { body: { businessCode: "shop-a" } });
    expect(r.status).toBe(400);
  });

  it("signs in, sets a cookie for the back office and returns the caller's permissions", async () => {
    const r = await login("shop-a", "owner@a.test", "a-long-password");
    expect(r.status).toBe(200);
    expect(r.body.token).toMatch(/^kys_/);
    expect(r.headers.get("set-cookie")).toContain("kyapta_session=");
    expect(r.headers.get("set-cookie")).toContain("HttpOnly");
    const me = await call("GET", "/auth/me", { token: r.body.token });
    expect(me.status).toBe(200);
    expect(me.body.tenant.slug).toBe("shop-a");
    expect(me.body.permissions).toContain("branches.manage");
  });

  it("locks the account after 5 failed attempts", async () => {
    await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, 'victim@b.test', 'V', $2)`,
      [B.tenantId, await hashSecret("right-password")]);
    for (let i = 0; i < 5; i++) expect((await login("shop-b", "victim@b.test", "bad")).status).toBe(401);
    const locked = await login("shop-b", "victim@b.test", "right-password");
    expect(locked.status).toBe(401);
    expect(locked.body.message).toMatch(/locked/);
  });

  it("requires a session everywhere else", async () => {
    expect((await call("GET", "/branches")).status).toBe(401);
    expect((await call("GET", "/branches", { token: "kys_forged" })).status).toBe(401);
  });
});

describe("tenant isolation through the API", () => {
  it("lists only the caller's branches", async () => {
    const a = (await login("shop-a", "owner@a.test", "a-long-password")).body.token;
    const b = (await login("shop-b", "owner@b.test", "a-long-password")).body.token;
    const ra = await call("GET", "/branches", { token: a });
    const rb = await call("GET", "/branches", { token: b });
    expect(ra.body.map((x: { id: string }) => x.id)).toContain(A.branchId);
    expect(ra.body.map((x: { id: string }) => x.id)).not.toContain(B.branchId);
    expect(rb.body.map((x: { id: string }) => x.id)).toEqual([B.branchId]);
  });
});

describe("permissions", () => {
  it("blocks a cashier from creating branches", async () => {
    const t = (await login("shop-a", "cashier@a.test", "cashier-password")).body.token;
    const r = await call("POST", "/branches", { token: t, key: "cashier-try-1", body: { code: "WL", name: "Westlands" } });
    expect(r.status).toBe(403);
    expect(r.body.missing).toEqual(["branches.manage"]);
    expect((await call("GET", "/audit-logs", { token: t })).status).toBe(403);
  });
});

describe("idempotent writes", () => {
  let token: string;
  beforeAll(async () => {
    token = (await login("shop-a", "owner@a.test", "a-long-password")).body.token;
  });

  it("requires an Idempotency-Key", async () => {
    const r = await call("POST", "/branches", { token, body: { code: "MSA", name: "Mombasa" } });
    expect(r.status).toBe(400);
  });

  it("creates once and replays on retry", async () => {
    const first = await call("POST", "/branches", { token, key: "branch-msa-0001", body: { code: "MSA", name: "Mombasa" } });
    const again = await call("POST", "/branches", { token, key: "branch-msa-0001", body: { code: "MSA", name: "Mombasa" } });
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);
    expect(again.status).toBe(201);
    expect(again.body.replayed).toBe(true);
    expect(again.body.id).toBe(first.body.id);
  });

  it("rejects the same key with a different body", async () => {
    const r = await call("POST", "/branches", { token, key: "branch-msa-0001", body: { code: "KSM", name: "Kisumu" } });
    expect(r.status).toBe(422);
  });

  it("creates exactly one branch when 8 identical requests race", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      call("POST", "/branches", { token, key: "branch-nkr-race", body: { code: "NKR", name: "Nakuru" } })));
    const ids = new Set(results.filter((r) => r.status === 201).map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const count = await admin(`select count(*)::int as n from branches where tenant_id = $1 and code = 'NKR'`, [A.tenantId]);
    expect(count.rows[0].n).toBe(1);
  });

  it("gives a new branch its own document sequences", async () => {
    const r = await admin(`select prefix from document_sequences where tenant_id = $1 and scope = 'MSA' order by prefix`, [A.tenantId]);
    expect(r.rows.map((x) => x.prefix)).toContain("MSA-INV-");
  });
});

describe("audit log", () => {
  it("records changes and verifies the hash chain", async () => {
    const token = (await login("shop-a", "owner@a.test", "a-long-password")).body.token;
    const logs = await call("GET", "/audit-logs?limit=200", { token });
    const actions = logs.body.map((l: { action: string }) => l.action);
    expect(actions).toContain("branch.create");
    expect(actions).toContain("auth.login");
    const ok = await call("GET", "/audit-logs/verify", { token });
    expect(ok.body.brokenAt).toBeNull();
    expect(ok.body.checked).toBeGreaterThan(3);
  });

  it("detects tampering even by a database administrator", async () => {
    await admin("alter table audit_logs disable trigger audit_logs_no_update");
    await admin(`update audit_logs set after = '{"name":"edited"}' where tenant_id = $1 and action = 'branch.create'`, [A.tenantId]);
    await admin("alter table audit_logs enable trigger audit_logs_no_update");
    const token = (await login("shop-a", "owner@a.test", "a-long-password")).body.token;
    const r = await call("GET", "/audit-logs/verify", { token });
    expect(r.body.brokenAt).not.toBeNull();
  });
});

describe("POS cashier switching with PIN", () => {
  it("only works from a POS session", async () => {
    const web = (await login("shop-a", "owner@a.test", "a-long-password")).body.token;
    const r = await call("POST", "/auth/pin-switch", { token: web, body: { userId: cashierId, pin: "4321" } });
    expect(r.status).toBe(403);
  });

  it("switches to the cashier with the right PIN and refuses a wrong one", async () => {
    const pos = (await login("shop-a", "owner@a.test", "a-long-password", "POS")).body.token;
    const bad = await call("POST", "/auth/pin-switch", { token: pos, body: { userId: cashierId, pin: "0000" } });
    expect(bad.status).toBe(401);
    const good = await call("POST", "/auth/pin-switch", { token: pos, body: { userId: cashierId, pin: "4321" } });
    expect(good.status).toBe(200);
    const me = await call("GET", "/auth/me", { token: good.body.token });
    expect(me.body.user.fullName).toBe("Wanjiku");
    expect(me.body.permissions).toEqual(["catalog.view", "customers.manage", "customers.view", "sales.credit", "sales.discount_small", "sales.sell"]);
    expect(me.body.sessionKind).toBe("POS");
  });

  it("cannot switch to a user from another business", async () => {
    const pos = (await login("shop-b", "owner@b.test", "a-long-password", "POS")).body.token;
    const r = await call("POST", "/auth/pin-switch", { token: pos, body: { userId: cashierId, pin: "4321" } });
    expect(r.status).toBe(401);
  });
});

describe("subscription states", () => {
  it("lets a read-only business read but not write", async () => {
    const token = (await login("shop-b", "owner@b.test", "a-long-password")).body.token;
    await admin(`update tenants set status = 'READ_ONLY' where id = $1`, [B.tenantId]);
    expect((await call("GET", "/branches", { token })).status).toBe(200);
    expect((await call("POST", "/branches", { token, key: "ro-attempt-1", body: { code: "RO", name: "No" } })).status).toBe(403);
    await admin(`update tenants set status = 'SUSPENDED' where id = $1`, [B.tenantId]);
    expect((await call("GET", "/branches", { token })).status).toBe(401);
    await admin(`update tenants set status = 'ACTIVE' where id = $1`, [B.tenantId]);
  });
});

describe("logout", () => {
  it("revokes the session", async () => {
    const token = (await login("shop-a", "owner@a.test", "a-long-password")).body.token;
    expect((await call("POST", "/auth/logout", { token })).status).toBe(204);
    expect((await call("GET", "/auth/me", { token })).status).toBe(401);
  });
});