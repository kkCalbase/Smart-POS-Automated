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
let hq: string;
let westlands: string;
const ids: Record<string, string> = {};
let tillCookie: string; // "kyapta_till=..." as the browser would send it
let keyN = 0;

async function admin(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: db.adminUrl });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

/** Like a browser: sends cookies, and hands back the cookies the server set. */
async function call(method: string, path: string, opts: { token?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (method === "POST") headers["idempotency-key"] = `till-test-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  const cookies = Object.fromEntries(res.headers.getSetCookie().map((c) => {
    const [pair] = c.split(";");
    const [k, ...v] = pair!.split("=");
    return [k, { value: v.join("="), raw: c }];
  }));
  return { status: res.status, body: text ? JSON.parse(text) : null, cookies };
}

async function login(business: string, email: string, password = "staff-password") {
  return (await call("POST", "/auth/login", { body: { businessCode: business, email, password } })).body?.token as string;
}

async function person(name: string, roleId: string, opts: { pin?: string; email?: string; branchId?: string | null; status?: string } = {}) {
  const u = await admin(
    `insert into users (tenant_id, email, full_name, password_hash, pin_hash, status) values ($1, $2, $3, $4, $5, $6) returning id`,
    [A.tenantId, opts.email ?? null, name, opts.email ? await hashSecret("staff-password") : null,
      opts.pin ? await hashSecret(opts.pin) : null, opts.status ?? "ACTIVE"],
  );
  await admin(`insert into user_roles (tenant_id, user_id, role_id, branch_id) values ($1, $2, $3, $4)`,
    [A.tenantId, u.rows[0].id, roleId, opts.branchId ?? null]);
  ids[name] = u.rows[0].id;
}

const signIn = (name: string, pin: string, cookie = tillCookie) =>
  call("POST", "/till/sign-in", { cookie, body: { userId: ids[name], pin } });

beforeAll(async () => {
  db = await createTestDatabase();
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", branch: { code: "HQ", name: "Nairobi CBD" },
    owner: { fullName: "Owner", email: "owner@a.test", password: "a-long-password" },
  });
  await provisionTenant(db.adminUrl, {
    slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" },
    owner: { fullName: "Owner B", email: "owner@b.test", password: "a-long-password" },
  });
  hq = A.branchId;
  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  westlands = (await call("POST", "/branches", { token: await login("shop-a", "owner@a.test", "a-long-password"), body: { code: "WL", name: "Westlands" } })).body.id;

  await person("Mwangi", A.roleIds["Branch Manager"]!, { email: "manager@a.test", pin: "1111" });
  await person("Wanjiku", A.roleIds.Cashier!, { pin: "4321" });                    // no email at all
  await person("Achieng", A.roleIds.Cashier!, { pin: "2468", branchId: hq });       // HQ only
  await person("Otieno", A.roleIds.Cashier!, { pin: "1357", branchId: westlands }); // Westlands only
  await person("Kamau", A.roleIds.Cashier!);                                         // no PIN yet
  await person("Njeri", A.roleIds.Cashier!, { pin: "9999", status: "DISABLED" });
  await person("Wairimu", A.roleIds.Storekeeper!, { pin: "8642" });                // cannot sell
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("setting up a till", () => {
  it("a cashier cannot turn a computer into a till, and without a till key PINs do nothing", async () => {
    await person("Chebet", A.roleIds.Cashier!, { email: "chebet@a.test", pin: "5555" });
    const r = await call("POST", "/tills", { token: await login("shop-a", "chebet@a.test"), body: { branchId: hq, name: "Till 1" } });
    expect(r.status).toBe(403);
    const pin = await call("POST", "/till/sign-in", { body: { userId: ids.Wanjiku, pin: "4321" } });
    expect(pin.body.code).toBe("NOT_A_TILL");
  });

  it("a manager does: the browser gets a till key and the manager is signed out", async () => {
    const token = await login("shop-a", "manager@a.test");
    const r = await call("POST", "/tills", { token, body: { branchId: hq, name: "Till 1" } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "Till 1" });
    expect(r.cookies.kyapta_till!.raw).toMatch(/HttpOnly/i);
    expect(r.cookies.kyapta_session!.value).toBe(""); // cleared
    expect((await call("GET", "/auth/me", { token })).status).toBe(401);
    tillCookie = `kyapta_till=${r.cookies.kyapta_till!.value}`;
  });

  it("two tills at a branch cannot share a name", async () => {
    const token = await login("shop-a", "manager@a.test");
    const r = await call("POST", "/tills", { token, body: { branchId: hq, name: "till 1" } });
    expect(r.status).toBe(409);
  });
});

describe("the till's staff screen", () => {
  it("shows only people with a PIN who may sell at this branch", async () => {
    const r = await call("GET", "/till", { cookie: tillCookie });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ business: "Shop A", branch: "Nairobi CBD", till: { name: "Till 1" } });
    expect(r.body.staff.map((s: { fullName: string }) => s.fullName)).toEqual(["Achieng", "Chebet", "Mwangi", "Wanjiku"]);
  });

  it("a computer without a till key is told so", async () => {
    const r = await call("GET", "/till");
    expect(r.status).toBe(401);
    expect(r.body.code).toBe("NOT_A_TILL");
  });
});

describe("signing in with a PIN", () => {
  let cashierCookie: string;

  it("the right PIN signs the cashier in at this till, even with no email", async () => {
    const r = await signIn("Wanjiku", "4321");
    expect(r.status).toBe(200);
    cashierCookie = `kyapta_session=${r.cookies.kyapta_session!.value}`;
    const me = await call("GET", "/auth/me", { cookie: cashierCookie });
    expect(me.body).toMatchObject({
      user: { fullName: "Wanjiku" }, sessionKind: "POS", till: { name: "Till 1", branchId: hq, branchName: "Nairobi CBD" },
    });
  });

  it("and they can open a shift and sell", async () => {
    const shift = await call("POST", "/shifts", { cookie: cashierCookie, body: { branchId: hq, openingFloatCents: 0 } });
    expect(shift.status).toBe(201);
  });

  it("is recorded in the audit log with the till's name", async () => {
    const token = await login("shop-a", "owner@a.test", "a-long-password");
    const logs = (await call("GET", "/audit-logs?limit=50", { token })).body;
    expect(logs.find((l: { action: string }) => l.action === "auth.pin_login")).toMatchObject({ entityId: ids.Wanjiku, after: { till: "Till 1" } });
  });

  it("locking the till signs the cashier out, and the till stays set up", async () => {
    expect((await call("POST", "/auth/logout", { cookie: cashierCookie })).status).toBe(204);
    expect((await call("GET", "/auth/me", { cookie: cashierCookie })).status).toBe(401);
    expect((await call("GET", "/till", { cookie: tillCookie })).status).toBe(200);
  });

  it("a wrong PIN is refused", async () => {
    const r = await signIn("Achieng", "0000");
    expect(r.status).toBe(401);
    expect(r.body.message).toBe("Wrong PIN");
  });

  it("five wrong PINs lock that person, even with the right PIN after", async () => {
    for (let i = 0; i < 4; i++) await signIn("Achieng", "0000"); // 5 wrong in total
    const r = await signIn("Achieng", "2468");
    expect(r.status).toBe(401);
    expect(r.body.message).toMatch(/Too many wrong PINs/);
  });

  it("people not on this till's screen cannot sign in here, whatever the PIN", async () => {
    for (const [name, pin] of [["Otieno", "1357"], ["Wairimu", "8642"], ["Njeri", "9999"], ["Kamau", "1234"]] as const) {
      const r = await signIn(name, pin);
      expect(r.status, name).toBe(401);
      expect(r.body.message, name).toBe("Wrong PIN");
    }
  });
});

describe("managing tills", () => {
  let tillId: string;

  it("managers see the tills and who is signed in on them", async () => {
    await signIn("Mwangi", "1111");
    const token = await login("shop-a", "owner@a.test", "a-long-password");
    const r = await call("GET", "/tills", { token });
    expect(r.body).toEqual([expect.objectContaining({ name: "Till 1", branchName: "Nairobi CBD", createdBy: "Mwangi", signedIn: 1, revokedAt: null })]);
    tillId = r.body[0].id;
  });

  it("another business cannot remove it", async () => {
    const r = await call("POST", `/tills/${tillId}/remove`, { token: await login("shop-b", "owner@b.test", "a-long-password") });
    expect(r.status).toBe(404);
  });

  it("removing a lost till cuts it off and signs out everyone on it", async () => {
    const on = await signIn("Wanjiku", "4321");
    const cookie = `kyapta_session=${on.cookies.kyapta_session!.value}`;
    const token = await login("shop-a", "owner@a.test", "a-long-password");
    expect((await call("POST", `/tills/${tillId}/remove`, { token })).status).toBe(200);
    expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
    const r = await call("GET", "/till", { cookie: tillCookie });
    expect(r.status).toBe(401);
    expect(r.body.message).toMatch(/removed/);
    expect((await signIn("Wanjiku", "4321")).status).toBe(401);
  });
});

describe("protection", () => {
  it("the till key is never stored, only its hash", async () => {
    const rows = await admin("select token_hash from tills");
    const key = decodeURIComponent(tillCookie.split("=")[1]!);
    expect(rows.rows.every((r: { token_hash: Buffer }) => !r.token_hash.toString().includes(key))).toBe(true);
  });
});