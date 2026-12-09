import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { INestApplication } from "@nestjs/common";
import pg from "pg";
import { hashSecret, provisionTenant, type ProvisionResult } from "@kyapta/db";
import { createTestDatabase, type TestDatabase } from "@kyapta/db/testing";
import { createApp } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";

/*
 * One trading day, worked out by hand (VAT-registered, prices include VAT):
 *   S1 today     2 sugar (230, cost 200, VAT) + 1 bread (65, cost 50, zero-rated) = 525.00, cash 600 → change 75
 *   S2 yesterday 1 maize flour (150, cost 120, exempt), M-Pesa
 *   S3 today     1 chewing gum (10, no buying price, VAT), card
 *   S4 today     1 bread, voided
 *   refunds today: 1 sugar back to stock (M-Pesa 230), 1 bread damaged (card 65)
 */

let db: TestDatabase;
let app: INestApplication;
let base: string;
let A: ProvisionResult;
let hq: string;
let owner: string;
let manager: string;
let viewer: string;  // reports.view but not finance.view_cost
let cashier: string;
let shiftId: string;
const p: Record<string, string> = {};
let keyN = 0;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
const yesterday = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date(Date.now() - 86_400_000));

async function admin(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: db.adminUrl });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (method === "POST") headers["idempotency-key"] = `report-test-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(email: string, password = "staff-password") {
  return (await call("POST", "/auth/login", { body: { businessCode: "shop-a", email, password } })).body?.token as string;
}

async function staff(email: string, name: string, roleId: string) {
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, $2, $3, $4) returning id`,
    [A.tenantId, email, name, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, u.rows[0].id, roleId]);
}

const sell = (lines: [string, number][], total: number, payments: unknown[]) =>
  call("POST", "/sales", { token: cashier, body: {
    branchId: hq, lines: lines.map(([k, q]) => ({ productId: p[k], qtyMilli: q * 1000 })), expectedTotalCents: total, payments,
  } });

const report = (token: string, from = today, to = today, extra = "") =>
  call("GET", `/reports/summary?from=${from}&to=${to}${extra}`, { token });

beforeAll(async () => {
  db = await createTestDatabase();
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", kraPin: "P051234567X", vatRegistered: true,
    branch: { code: "HQ", name: "Nairobi CBD" }, owner: { fullName: "Owner", email: "owner@a.test", password: "a-long-password" },
  });
  hq = A.branchId;
  await staff("cashier@a.test", "Wanjiku", A.roleIds.Cashier!);
  await staff("manager@a.test", "Mwangi", A.roleIds["Branch Manager"]!);
  const role = await admin(`insert into roles (tenant_id, name) values ($1, 'Supervisor') returning id`, [A.tenantId]);
  await admin(`insert into role_permissions (tenant_id, role_id, permission_code) values ($1, $2, 'reports.view')`, [A.tenantId, role.rows[0].id]);
  await staff("viewer@a.test", "Supervisor", role.rows[0].id);

  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("owner@a.test", "a-long-password");
  manager = await login("manager@a.test");
  viewer = await login("viewer@a.test");
  cashier = await login("cashier@a.test");
  await call("POST", "/branches", { token: owner, body: { code: "WL", name: "Westlands" } });

  const add = async (key: string, body: Record<string, unknown>) => { p[key] = (await call("POST", "/products", { token: owner, body })).body.id; };
  await add("sugar", { name: "Sugar 2kg", sellingPriceCents: 23_000, costPriceCents: 20_000 });
  await add("bread", { name: "Bread 400g", sellingPriceCents: 6_500, costPriceCents: 5_000, taxCategory: "ZERO_RATED" });
  await add("maize", { name: "Maize flour 2kg", sellingPriceCents: 15_000, costPriceCents: 12_000, taxCategory: "EXEMPT" });
  await add("gum", { name: "Chewing gum", sellingPriceCents: 1_000 });
  await call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [
    { productId: p.sugar, qtyMilli: 10_000 }, { productId: p.bread, qtyMilli: 10_000 }, { productId: p.maize, qtyMilli: 10_000 },
  ] } });
  await call("PUT", `/stock/levels/${hq}/${p.sugar}`, { token: owner, body: { reorderLevelMilli: 20_000 } }); // so sugar shows as low

  shiftId = (await call("POST", "/shifts", { token: cashier, body: { branchId: hq, openingFloatCents: 0 } })).body.id;
  const s1 = (await sell([["sugar", 2], ["bread", 1]], 52_500, [{ method: "CASH", amountCents: 60_000 }])).body;
  const s2 = (await sell([["maize", 1]], 15_000, [{ method: "MPESA", amountCents: 15_000, reference: "MZE4H7Q2XP" }])).body;
  await admin(`update sales set created_at = created_at - interval '1 day' where id = $1`, [s2.id]); // yesterday
  await sell([["gum", 1]], 1_000, [{ method: "CARD", amountCents: 1_000 }]);
  const s4 = (await sell([["bread", 1]], 6_500, [{ method: "CASH", amountCents: 6_500 }])).body;
  await call("POST", `/sales/${s4.id}/void`, { token: manager, body: { reason: "Rang up twice" } });

  const line = (name: string) => s1.lines.find((l: { name: string }) => l.name === name).id;
  await call("POST", "/refunds", { token: manager, body: {
    saleId: s1.id, branchId: hq, restock: true, method: "MPESA", reference: "RFD4H7Q2XP", reason: "Bought two by mistake",
    lines: [{ saleLineId: line("Sugar 2kg"), qtyMilli: 1_000 }],
  } });
  await call("POST", "/refunds", { token: manager, body: {
    saleId: s1.id, branchId: hq, restock: false, method: "CARD", reason: "Mouldy",
    lines: [{ saleLineId: line("Bread 400g"), qtyMilli: 1_000 }],
  } });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("today's figures", () => {
  let r: Awaited<ReturnType<typeof report>>;
  beforeAll(async () => { r = await report(owner); });

  it("takings, refunds and net takings", () => {
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({
      salesCount: 2, voidedCount: 1, takingsCents: 53_500, refundsCount: 2, refundsCents: 29_500,
      netTakingsCents: 24_000, averageSaleCents: 26_750,
    });
  });

  it("VAT is net of refunds; sales excluding VAT likewise", () => {
    // sugar 460.00 → VAT 63.45, gum 10.00 → VAT 1.38; refunded 1 sugar → VAT 31.73 back
    expect(r.body.totals).toMatchObject({ vatCents: 6_345 + 138 - 3_173, salesExVatCents: 20_690 });
  });

  it("profit: sales excluding VAT − cost of goods; restocked returns give their cost back, damaged ones do not", () => {
    // cost 2 sugar (400) + 1 bread (50) − 1 sugar back in stock (200) = 250.00
    expect(r.body.totals.profit).toMatchObject({
      cogsCents: 25_000, grossProfitCents: 20_690 - 25_000, noCostSalesCents: 862, estimatedCostSalesCents: 0,
    });
  });

  it("money by payment method, after change and refunds, adds up to net takings", () => {
    expect(r.body.byMethod).toEqual({ CASH: 52_500, MPESA: -23_000, CARD: 1_000 - 6_500 });
  });

  it("best sellers, net of what came back", () => {
    expect(r.body.topProducts.map((t: { name: string; qtyMilli: number; salesCents: number; profitCents: number | null }) =>
      [t.name, t.qtyMilli, t.salesCents, t.profitCents])).toEqual([
      ["Sugar 2kg", 1_000, 23_000, 19_828 - 20_000],
      ["Chewing gum", 1_000, 1_000, null],   // no buying price: profit unknown
      ["Bread 400g", 0, 0, -5_000],          // sold and returned damaged: the cost is lost
    ]);
  });

  it("the VAT summary is split as the KRA return asks", () => {
    const byCat = Object.fromEntries(r.body.vat.map((v: { category: string; salesExVatCents: number; vatCents: number }) => [v.category, [v.salesExVatCents, v.vatCents]]));
    expect(byCat).toEqual({ STANDARD: [20_690, 3_310], ZERO_RATED: [0, 0], EXEMPT: [0, 0] });
  });

  it("each cashier's sales, voids and cash-up", async () => {
    await call("POST", `/shifts/${shiftId}/close`, { token: cashier, body: { countedCashCents: 52_000 } }); // 5.00 short
    const again = await report(owner);
    expect(again.body.cashiers).toEqual([expect.objectContaining({
      name: "Wanjiku", salesCount: 2, takingsCents: 53_500, voidedCount: 1, shiftsClosed: 1, shiftsShort: 1, varianceCents: -500,
    })]);
  });

  it("every branch, when no branch is chosen", () => {
    expect(r.body.branches.map((b: { code: string; netTakingsCents: number }) => [b.code, b.netTakingsCents])).toEqual([["HQ", 24_000], ["WL", 0]]);
  });
});

describe("date ranges and branches", () => {
  it("a range has one row per day, including days with nothing", async () => {
    const r = await report(owner, yesterday, today);
    expect(r.body.daily).toEqual([
      { date: yesterday, salesCount: 1, takingsCents: 15_000, refundsCents: 0, netCents: 15_000 },
      { date: today, salesCount: 2, takingsCents: 53_500, refundsCents: 29_500, netCents: 24_000 },
    ]);
    expect(r.body.totals.salesCount).toBe(3);
  });

  it("filtering to one branch", async () => {
    const westlands = (await call("GET", "/branches", { token: owner })).body.find((b: { code: string }) => b.code === "WL").id;
    const r = await report(owner, today, today, `&branchId=${westlands}`);
    expect(r.body.totals).toMatchObject({ salesCount: 0, netTakingsCents: 0 });
    expect(r.body.branches).toBeNull();
  });

  it("refuses back-to-front or over-long ranges", async () => {
    expect((await report(owner, today, yesterday)).status).toBe(400);
    expect((await report(owner, "2024-01-01", "2026-01-01")).status).toBe(400);
    expect((await report(owner, "2026-02-30", today)).status).toBe(400);
  });
});

describe("who sees what", () => {
  it("cashiers cannot see reports", async () => {
    expect((await report(cashier)).status).toBe(403);
    expect((await call("GET", "/reports/alerts", { token: cashier })).status).toBe(403);
  });

  it("without finance.view_cost there is no profit or cost anywhere", async () => {
    const r = await report(viewer);
    expect(r.status).toBe(200);
    expect(r.body.totals).not.toHaveProperty("profit");
    expect(r.body.topProducts[0]).not.toHaveProperty("profitCents");
  });
});

describe("alerts for the dashboard", () => {
  it("stock running low and tills still open", async () => {
    await call("POST", "/shifts", { token: manager, body: { branchId: hq, openingFloatCents: 0 } });
    const r = await call("GET", "/reports/alerts", { token: owner });
    expect(r.body.runningLow).toEqual([expect.objectContaining({ name: "Sugar 2kg", branch: "Nairobi CBD", reorderLevelMilli: 20_000 })]);
    expect(r.body.stock.lowCount).toBe(1);
    expect(r.body.openShifts).toEqual([expect.objectContaining({ cashier: "Mwangi", branch: "Nairobi CBD" })]);
  });
});