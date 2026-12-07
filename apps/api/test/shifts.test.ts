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
let owner: string;
let manager: string;
let cashier: string;
let cashier2: string;
let bread: string; // 65.00, a business that is not VAT registered, rounding to the nearest shilling
let shiftId: string;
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

async function call(method: string, path: string, opts: { token?: string; body?: unknown; key?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (method === "POST") headers["idempotency-key"] = opts.key ?? `shift-test-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(email: string, password = "staff-password") {
  return (await call("POST", "/auth/login", { body: { businessCode: "shop-a", email, password } })).body?.token as string;
}

async function addStaff(email: string, name: string, roleId: string) {
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, $2, $3, $4) returning id`,
    [A.tenantId, email, name, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, u.rows[0].id, roleId]);
}

/** Sell `n` loaves of bread (65.00 each). */
function sellBread(token: string, n: number, payments: unknown[], branchId = hq) {
  return call("POST", "/sales", { token, body: {
    branchId, lines: [{ productId: bread, qtyMilli: n * 1000 }], expectedTotalCents: n * 6_500, payments,
  } });
}

beforeAll(async () => {
  db = await createTestDatabase();
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", branch: { code: "HQ", name: "A HQ" },
    owner: { fullName: "Owner", email: "owner@a.test", password: "a-long-password" },
  });
  hq = A.branchId;
  await addStaff("cashier@a.test", "Wanjiku", A.roleIds.Cashier!);
  await addStaff("cashier2@a.test", "Otieno", A.roleIds.Cashier!);
  await addStaff("manager@a.test", "Mwangi", A.roleIds["Branch Manager"]!);

  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("owner@a.test", "a-long-password");
  manager = await login("manager@a.test");
  cashier = await login("cashier@a.test");
  cashier2 = await login("cashier2@a.test");
  westlands = (await call("POST", "/branches", { token: owner, body: { code: "WL", name: "Westlands" } })).body.id;
  bread = (await call("POST", "/products", { token: owner, body: { name: "Bread", sellingPriceCents: 6_500 } })).body.id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("opening a shift", () => {
  it("nobody can sell without an open shift", async () => {
    const r = await sellBread(cashier, 1, [{ method: "CASH", amountCents: 6_500 }]);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "NO_OPEN_SHIFT", message: "Open a shift before selling" });
  });

  it("a cashier opens a shift with the float in the drawer", async () => {
    expect((await call("GET", "/shifts/current", { token: cashier })).body).toBeNull();
    const r = await call("POST", "/shifts", { token: cashier, body: { branchId: hq, openingFloatCents: 200_000 } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "OPEN", cashier: "Wanjiku", openingFloatCents: 200_000, blind: true });
    shiftId = r.body.id;
  });

  it("only one open shift at a time, anywhere", async () => {
    const r = await call("POST", "/shifts", { token: cashier, body: { branchId: westlands, openingFloatCents: 0 } });
    expect(r.status).toBe(409);
  });

  it("selling at a different branch from the open shift is refused", async () => {
    const r = await sellBread(cashier, 1, [{ method: "CASH", amountCents: 6_500 }], westlands);
    expect(r.body.message).toMatch(/another branch/);
  });
});

describe("during the shift", () => {
  it("sales are added to the shift", async () => {
    // cash 195.00 paid with 200.00 (change 5), cash 65.00 paid with 100.00 (change 35): 260.00 stays in the drawer
    expect((await sellBread(cashier, 3, [{ method: "CASH", amountCents: 20_000 }])).status).toBe(201);
    expect((await sellBread(cashier, 1, [{ method: "CASH", amountCents: 10_000 }])).status).toBe(201);
    expect((await sellBread(cashier, 2, [{ method: "MPESA", amountCents: 13_000, reference: "SLK4H7Q2XP" }])).status).toBe(201);
    expect((await sellBread(cashier, 1, [{ method: "CARD", amountCents: 6_500 }])).status).toBe(201);
  });

  it("the cashier records a drop to the safe and a pay-in of change", async () => {
    expect((await call("POST", `/shifts/${shiftId}/movements`, { token: cashier, body: { kind: "DROP", amountCents: 100_000, reason: "To the safe" } })).status).toBe(201);
    expect((await call("POST", `/shifts/${shiftId}/movements`, { token: cashier, body: { kind: "PAY_IN", amountCents: 50_000, reason: "Change from the bank" } })).status).toBe(201);
  });

  it("paying out from the drawer needs a manager", async () => {
    const r = await call("POST", `/shifts/${shiftId}/movements`, { token: cashier, body: { kind: "PAY_OUT", amountCents: 5_000, reason: "Cleaner" } });
    expect(r.status).toBe(403);
    const ok = await call("POST", `/shifts/${shiftId}/movements`, { token: manager, body: { kind: "PAY_OUT", amountCents: 5_000, reason: "Paid the cleaner" } });
    expect(ok.status).toBe(201);
  });

  it("nothing can take out more cash than the drawer holds", async () => {
    const r = await call("POST", `/shifts/${shiftId}/movements`, { token: cashier, body: { kind: "DROP", amountCents: 10_000_000, reason: "Too much" } });
    expect(r.status).toBe(400);
  });

  it("the cashier's view is blind: no expected cash while the shift is open", async () => {
    const r = await call("GET", "/shifts/current", { token: cashier });
    expect(r.body).toMatchObject({ id: shiftId, blind: true, sales: { count: 4, voided: 0 } });
    expect(r.body).not.toHaveProperty("expectedCashCents");
    expect(r.body.sales).not.toHaveProperty("byMethod");
  });

  it("a manager sees the expected cash: float + cash sales + pay-ins − pay-outs − drops", async () => {
    const r = await call("GET", `/shifts/${shiftId}`, { token: manager });
    expect(r.body).toMatchObject({
      blind: false,
      sales: { count: 4, totalCents: 45_500, byMethod: { CASH: 26_000, MPESA: 13_000, CARD: 6_500 } },
      payInsCents: 50_000, payOutsCents: 5_000, dropsCents: 100_000,
      expectedCashCents: 200_000 + 26_000 + 50_000 - 5_000 - 100_000, // 1,710.00
    });
  });

  it("another cashier cannot see this shift", async () => {
    expect((await call("GET", `/shifts/${shiftId}`, { token: cashier2 })).status).toBe(404);
    expect((await call("GET", `/shifts?branchId=${hq}`, { token: cashier2 })).status).toBe(403);
  });
});

describe("closing the shift", () => {
  let report: Record<string, unknown>;

  it("notes and coins must add up to the counted total", async () => {
    const r = await call("POST", `/shifts/${shiftId}/close`, { token: cashier, body: {
      countedCashCents: 170_000, denominations: { notes: { "1000": 1, "500": 1 }, coinsCents: 0 },
    } });
    expect(r.status).toBe(400);
  });

  it("counting the drawer closes the shift and shows over or short", async () => {
    const r = await call("POST", `/shifts/${shiftId}/close`, { token: cashier, body: {
      countedCashCents: 170_000, denominations: { notes: { "1000": 1, "500": 1, "100": 2 }, coinsCents: 0 },
      note: "Busy afternoon",
    } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      status: "CLOSED", closedBy: "Wanjiku", expectedCashCents: 171_000, countedCashCents: 170_000,
      varianceCents: -1_000, closeNote: "Busy afternoon",
    });
    report = r.body;
  });

  it("the Z report is frozen: reading it later gives exactly the same figures", async () => {
    const r = await call("GET", `/shifts/${shiftId}`, { token: cashier });
    expect(r.body).toEqual({ ...report, blind: false });
  });

  it("a closed shift takes no more sales, movements, or closing", async () => {
    expect((await sellBread(cashier, 1, [{ method: "CASH", amountCents: 6_500 }])).body.code).toBe("NO_OPEN_SHIFT");
    expect((await call("POST", `/shifts/${shiftId}/movements`, { token: cashier, body: { kind: "PAY_IN", amountCents: 100, reason: "Late" } })).status).toBe(409);
    expect((await call("POST", `/shifts/${shiftId}/close`, { token: cashier, body: { countedCashCents: 0 } })).status).toBe(409);
  });

  it("a sale in a cashed-up shift can no longer be voided", async () => {
    const sales = (await call("GET", `/sales?branchId=${hq}`, { token: manager })).body.items;
    const r = await call("POST", `/sales/${sales[0].id}/void`, { token: manager, body: { reason: "Too late" } });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/cashed up/);
  });

  it("is logged with the variance", async () => {
    const logs = (await call("GET", "/audit-logs?limit=100", { token: owner })).body;
    expect(logs.find((l: { action: string }) => l.action === "shift.close"))
      .toMatchObject({ after: { expectedCashCents: 171_000, countedCashCents: 170_000, varianceCents: -1_000 } });
  });
});

describe("managers", () => {
  it("see every shift of the day with its over or short", async () => {
    const r = await call("GET", `/shifts?branchId=${hq}`, { token: manager });
    expect(r.body.items).toEqual([expect.objectContaining({
      id: shiftId, cashier: "Wanjiku", status: "CLOSED", salesCount: 4, varianceCents: -1_000,
    })]);
  });

  it("a void during an open shift comes off the expected cash", async () => {
    const open = await call("POST", "/shifts", { token: cashier2, body: { branchId: hq, openingFloatCents: 50_000 } });
    const sale = await sellBread(cashier2, 2, [{ method: "CASH", amountCents: 13_000 }]);
    await call("POST", `/sales/${sale.body.id}/void`, { token: manager, body: { reason: "Customer changed mind" } });
    const r = await call("GET", `/shifts/${open.body.id}`, { token: manager });
    expect(r.body).toMatchObject({ sales: { count: 0, voided: 1 }, expectedCashCents: 50_000 });
  });

  it("can close a shift a cashier left open", async () => {
    const open = (await call("GET", `/shifts?branchId=${hq}`, { token: manager })).body.items.find((s: { status: string }) => s.status === "OPEN");
    const r = await call("POST", `/shifts/${open.id}/close`, { token: manager, body: { countedCashCents: 50_000, note: "Otieno left early" } });
    expect(r.body).toMatchObject({ status: "CLOSED", cashier: "Otieno", closedBy: "Mwangi", varianceCents: 0 });
  });
});

describe("protection", () => {
  it("a closed shift cannot be changed, even directly in the database", async () => {
    const c = new pg.Client({ connectionString: db.appUrl });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
      await expect(c.query("update shifts set counted_cash_cents = 171000 where id = $1", [shiftId])).rejects.toThrow(/closed shift cannot be changed/);
      await c.query("rollback");
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
      await expect(c.query("delete from shift_cash_movements")).rejects.toThrow(/permission denied/);
      await c.query("rollback");
    } finally {
      await c.end();
    }
  });
});