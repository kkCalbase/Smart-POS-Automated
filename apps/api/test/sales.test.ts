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
let owner: string;
let cashier: string;
let storekeeper: string;
let ownerB: string;
let hq: string;
const p: Record<string, string> = {}; // product ids by short name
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
  if (method === "POST") headers["idempotency-key"] = opts.key ?? `sales-test-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(businessCode: string, email: string, password: string) {
  return (await call("POST", "/auth/login", { body: { businessCode, email, password } })).body?.token as string;
}

async function addStaff(tenantId: string, email: string, roleId: string) {
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, $2, 'Achieng', $3) returning id`,
    [tenantId, email, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [tenantId, u.rows[0].id, roleId]);
}

const stockOf = async (name: string) =>
  (await call("GET", `/stock?branchId=${hq}&q=${encodeURIComponent(name)}`, { token: owner })).body.items[0].qtyMilli;

/** The basket from the settings preview: VAT 63.45, total 675.75 */
const basket = () => [
  { productId: p.sugar!, qtyMilli: 2_000 },  // 2 × 230.00, VAT 16%
  { productId: p.bread!, qtyMilli: 1_000 },  // 65.00, zero-rated
  { productId: p.maize!, qtyMilli: 1_000 },  // 150.75, exempt
];

function sale(token: string, body: Record<string, unknown>, key?: string) {
  return call("POST", "/sales", { token, key, body: { branchId: hq, lines: basket(), expectedTotalCents: 67_575, ...body } });
}

beforeAll(async () => {
  db = await createTestDatabase();
  const o = { fullName: "Owner", password: "a-long-password" };
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", kraPin: "P051234567X", vatRegistered: true,
    branch: { code: "HQ", name: "A HQ" }, owner: { ...o, email: "owner@a.test" },
  });
  B = await provisionTenant(db.adminUrl, { slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" }, owner: { ...o, email: "owner@b.test" } });
  hq = A.branchId;
  await addStaff(A.tenantId, "cashier@a.test", A.roleIds.Cashier!);
  await addStaff(A.tenantId, "store@a.test", A.roleIds.Storekeeper!);

  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("shop-a", "owner@a.test", "a-long-password");
  ownerB = await login("shop-b", "owner@b.test", "a-long-password");
  cashier = await login("shop-a", "cashier@a.test", "staff-password");
  storekeeper = await login("shop-a", "store@a.test", "staff-password");
  // since Feature 6, selling needs an open shift
  await call("POST", "/shifts", { token: cashier, body: { branchId: hq, openingFloatCents: 0 } });
  await call("POST", "/shifts", { token: owner, body: { branchId: hq, openingFloatCents: 0 } });
  await call("POST", "/shifts", { token: ownerB, body: { branchId: B.branchId, openingFloatCents: 0 } });

  const add = async (key: string, body: Record<string, unknown>) => {
    p[key] = (await call("POST", "/products", { token: owner, body })).body.id;
  };
  await add("sugar", { name: "Sugar 2kg", sellingPriceCents: 23_000 });
  await add("bread", { name: "Bread 400g", sellingPriceCents: 6_500, taxCategory: "ZERO_RATED" });
  await add("maize", { name: "Maize flour 2kg", sellingPriceCents: 15_075, taxCategory: "EXEMPT" });
  await add("tomatoes", { name: "Tomatoes", unit: "KG", sellingPriceCents: 12_000, taxCategory: "EXEMPT" });
  await call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [
    { productId: p.sugar, qtyMilli: 20_000 }, { productId: p.bread, qtyMilli: 20_000 },
    { productId: p.maize, qtyMilli: 20_000 }, { productId: p.tomatoes, qtyMilli: 10_000 },
  ] } });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("a cash sale", () => {
  let first: { id: string; number: string };

  it("is priced by the server, rounded to the nearest shilling, numbered, and gives change", async () => {
    const r = await sale(cashier, { payments: [{ method: "CASH", amountCents: 100_000 }] }, "cash-sale-one");
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      number: "HQ-RCP-000001", status: "COMPLETED", cashier: "Achieng", vatRegistered: true,
      grossCents: 67_575, taxCents: 6_345, netCents: 61_230, totalCents: 67_575,
      roundingCents: 25, amountDueCents: 67_600, paidCents: 100_000, changeCents: 32_400,
    });
    expect(r.body.lines.map((l: { name: string; taxCategory: string; taxCents: number }) => [l.name, l.taxCategory, l.taxCents]))
      .toEqual([["Sugar 2kg", "STANDARD", 6_345], ["Bread 400g", "ZERO_RATED", 0], ["Maize flour 2kg", "EXEMPT", 0]]);
    first = r.body;
  });

  it("takes the stock off", async () => {
    expect(await stockOf("sugar")).toBe(18_000);
    expect(await stockOf("bread")).toBe(19_000);
  });

  it("a double-tap on Complete sale records it once", async () => {
    const r = await sale(cashier, { payments: [{ method: "CASH", amountCents: 100_000 }] }, "cash-sale-one");
    expect(r.body).toMatchObject({ id: first.id, number: "HQ-RCP-000001", replayed: true });
    expect(await stockOf("sugar")).toBe(18_000);
  });

  it("refuses a payment that is short, saying by how much", async () => {
    const r = await sale(cashier, { payments: [{ method: "CASH", amountCents: 50_000 }] });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Payment is short by KES 176.00");
  });

  it("stops the sale if prices changed after the cart was started", async () => {
    const r = await sale(cashier, { expectedTotalCents: 60_000, payments: [{ method: "CASH", amountCents: 100_000 }] });
    expect(r.status).toBe(409);
    expect(r.body.totalCents).toBe(67_575);
  });
});

describe("M-Pesa, card and split payments", () => {
  it("M-Pesa moves whole shillings: paid wholly by M-Pesa, 675.75 rounds down to 675.00", async () => {
    const r = await sale(cashier, { payments: [{ method: "MPESA", amountCents: 67_500, reference: "slk4h7q2xp" }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ totalCents: 67_575, roundingCents: -75, amountDueCents: 67_500, changeCents: 0 });
    expect(r.body.payments).toEqual([{ method: "MPESA", amountCents: 67_500, reference: "SLK4H7Q2XP" }]);
  });

  it("an M-Pesa amount with cents is refused", async () => {
    const r = await sale(cashier, { payments: [{ method: "MPESA", amountCents: 67_575, reference: "SLK4H7Q2XZ" }] });
    expect(r.status).toBe(400);
    expect(r.body.issues[0]).toMatchObject({ path: "payments.0.amountCents", message: "M-Pesa takes whole shillings only" });
  });

  it("the same M-Pesa code cannot be used twice", async () => {
    const r = await sale(cashier, { payments: [{ method: "MPESA", amountCents: 67_500, reference: "SLK4H7Q2XP" }] });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/already been used/);
  });

  it("a badly typed M-Pesa code is refused", async () => {
    const r = await sale(cashier, { payments: [{ method: "MPESA", amountCents: 67_500, reference: "12345" }] });
    expect(r.status).toBe(400);
    expect(r.body.issues[0].path).toBe("payments.0.reference");
  });

  it("M-Pesa or card cannot be more than the amount due (they never give change)", async () => {
    const r = await sale(cashier, { payments: [{ method: "CARD", amountCents: 70_000, reference: "1234" }] });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/never give change/);
  });

  it("part M-Pesa, part cash: no rounding, change comes from the cash", async () => {
    const r = await sale(cashier, { payments: [
      { method: "MPESA", amountCents: 50_000, reference: "SLK4H7Q2XQ" },
      { method: "CASH", amountCents: 20_000 },
    ] });
    expect(r.body).toMatchObject({ roundingCents: 0, amountDueCents: 67_575, paidCents: 70_000, changeCents: 2_425 });
  });
});

describe("discounts", () => {
  it("a cashier may give up to 10%", async () => {
    const r = await sale(cashier, { cartDiscountCents: 5_000, expectedTotalCents: 62_575, payments: [{ method: "CASH", amountCents: 70_000 }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ discountCents: 5_000, totalCents: 62_575 });
    // the discount is spread over the lines, and the VAT falls with it
    expect(r.body.taxCents).toBeLessThan(6_345);
  });

  it("more than 10% needs a manager", async () => {
    const r = await sale(cashier, { cartDiscountCents: 20_000, expectedTotalCents: 47_575, payments: [{ method: "CASH", amountCents: 50_000 }] });
    expect(r.status).toBe(403);
    expect(r.body.message).toBe("Discounts above 10% need a manager");
    const ok = await sale(owner, { cartDiscountCents: 20_000, expectedTotalCents: 47_575, payments: [{ method: "CASH", amountCents: 50_000 }] });
    expect(ok.status).toBe(201);
  });

  it("is recorded in the audit log", async () => {
    const logs = (await call("GET", "/audit-logs?limit=100", { token: owner })).body;
    expect(logs.filter((l: { action: string }) => l.action === "sale.discount")).toHaveLength(2);
  });
});

describe("what can be sold", () => {
  it("weighed goods can be sold in fractions, pieces cannot", async () => {
    const kg = await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: p.tomatoes, qtyMilli: 1_250 }], expectedTotalCents: 15_000,
      payments: [{ method: "CASH", amountCents: 15_000 }],
    } });
    expect(kg.body).toMatchObject({ totalCents: 15_000 }); // 1.25 kg × 120.00
    const half = await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: p.sugar, qtyMilli: 1_500 }], expectedTotalCents: 34_500,
      payments: [{ method: "CASH", amountCents: 50_000 }],
    } });
    expect(half.status).toBe(400);
    expect(half.body.issues[0].path).toBe("lines.0.qtyMilli");
  });

  it("an archived product cannot be sold", async () => {
    const gum = (await call("POST", "/products", { token: owner, body: { name: "Gum", sellingPriceCents: 1_000 } })).body.id;
    await call("PATCH", `/products/${gum}`, { token: owner, body: { status: "ARCHIVED" } });
    const r = await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: gum, qtyMilli: 1_000 }], expectedTotalCents: 1_000, payments: [{ method: "CASH", amountCents: 1_000 }],
    } });
    expect(r.body.issues[0].message).toMatch(/no longer on sale/);
  });

  it("selling more than the system shows is allowed: the shelf is the truth", async () => {
    const before = await stockOf("maize");
    const r = await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: p.maize, qtyMilli: before + 2_000 }],
      expectedTotalCents: Math.round(((before + 2_000) * 15_075) / 1000), payments: [{ method: "CARD", amountCents: Math.round(((before + 2_000) * 15_075) / 1000), reference: null }],
    } });
    expect(r.status).toBe(201);
    expect(await stockOf("maize")).toBe(-2_000);
  });

  it("only people with sales.sell can sell", async () => {
    expect((await sale(storekeeper, { payments: [{ method: "CASH", amountCents: 100_000 }] })).status).toBe(403);
  });

  it("a business that is not VAT registered charges no VAT", async () => {
    const bread = (await call("POST", "/products", { token: ownerB, body: { name: "Bread", sellingPriceCents: 6_500 } })).body.id;
    const r = await call("POST", "/sales", { token: ownerB, body: {
      branchId: B.branchId, lines: [{ productId: bread, qtyMilli: 2_000 }], expectedTotalCents: 13_000,
      payments: [{ method: "CASH", amountCents: 13_000 }],
    } });
    expect(r.body).toMatchObject({ number: "HQ-RCP-000001", vatRegistered: false, taxCents: 0, totalCents: 13_000 });
    expect(r.body.lines[0].taxCategory).toBe("NON_VAT");
  });
});

describe("the day's sales and voiding", () => {
  it("lists today's sales with totals by payment method; cash is net of change", async () => {
    const r = await call("GET", `/sales?branchId=${hq}`, { token: cashier });
    expect(r.status).toBe(200);
    const s = r.body.summary;
    expect(s.count).toBe(r.body.items.length);
    const due = r.body.items.reduce((t: number, i: { amountDueCents: number }) => t + i.amountDueCents, 0);
    expect(s.totalCents).toBe(due);
    expect(s.byMethod.CASH + s.byMethod.MPESA + s.byMethod.CARD).toBe(s.totalCents);
  });

  it("a cashier cannot void; a manager can, with a reason, and the stock goes back", async () => {
    const list = (await call("GET", `/sales?branchId=${hq}`, { token: owner })).body;
    const first = list.items.find((i: { number: string }) => i.number === "HQ-RCP-000001");
    expect((await call("POST", `/sales/${first.id}/void`, { token: cashier, body: { reason: "Customer changed mind" } })).status).toBe(403);
    expect((await call("POST", `/sales/${first.id}/void`, { token: owner, body: { reason: "" } })).status).toBe(400);

    const sugarBefore = await stockOf("sugar");
    const r = await call("POST", `/sales/${first.id}/void`, { token: owner, body: { reason: "Rang up the wrong items" } });
    expect(r.body).toMatchObject({ status: "VOIDED", voidReason: "Rang up the wrong items" });
    expect(await stockOf("sugar")).toBe(sugarBefore + 2_000);

    const again = await call("POST", `/sales/${first.id}/void`, { token: owner, body: { reason: "Twice" } });
    expect(again.status).toBe(409);

    const after = (await call("GET", `/sales?branchId=${hq}`, { token: owner })).body.summary;
    expect(after).toMatchObject({ voided: 1, count: list.summary.count - 1, totalCents: list.summary.totalCents - 67_600 });
  });
});

describe("protection", () => {
  it("another business cannot see these sales", async () => {
    const id = (await call("GET", `/sales?branchId=${hq}`, { token: owner })).body.items[0].id;
    expect((await call("GET", `/sales/${id}`, { token: ownerB })).status).toBe(404);
  });

  it("a sale's amounts can never be changed or deleted, even directly in the database", async () => {
    const c = new pg.Client({ connectionString: db.appUrl });
    await c.connect();
    try {
      for (const q of ["update sales set total_cents = 1", "delete from sales", "update sale_lines set qty_milli = 1", "delete from sale_payments"]) {
        await c.query("begin");
        await c.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
        await expect(c.query(q)).rejects.toThrow(/permission denied/);
        await c.query("rollback");
      }
    } finally {
      await c.end();
    }
  });
});