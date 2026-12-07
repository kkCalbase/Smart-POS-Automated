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
let owner: string;
let manager: string;
let cashier: string;
let ownerB: string;
const p: Record<string, string> = {};
let cashierShift: string;
let sale1: Sale; // 2 sugar (VAT), 1 bread (zero-rated), 1.5 kg tomatoes (exempt) = 705.00 cash
let keyN = 0;

type Sale = { id: string; number: string; lines: { id: string; name: string; qtyMilli: number; totalCents: number; taxCents: number; refundedQtyMilli: number }[] };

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
  if (method === "POST") headers["idempotency-key"] = opts.key ?? `refund-test-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(business: string, email: string, password = "staff-password") {
  return (await call("POST", "/auth/login", { body: { businessCode: business, email, password } })).body?.token as string;
}

async function addStaff(email: string, name: string, roleId: string) {
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, $2, $3, $4) returning id`,
    [A.tenantId, email, name, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, u.rows[0].id, roleId]);
}

const stockOf = async (name: string) =>
  (await call("GET", `/stock?branchId=${hq}&q=${encodeURIComponent(name)}`, { token: owner })).body.items[0].qtyMilli;
const line = (sale: Sale, name: string) => sale.lines.find((l) => l.name === name)!;
const expected = async (shiftId: string) => (await call("GET", `/shifts/${shiftId}`, { token: manager })).body.expectedCashCents;

function refund(token: string, body: Record<string, unknown>, key?: string) {
  return call("POST", "/refunds", { token, key, body: { branchId: hq, restock: true, reason: "Customer returned it", ...body } });
}

beforeAll(async () => {
  db = await createTestDatabase();
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", kraPin: "P051234567X", vatRegistered: true,
    branch: { code: "HQ", name: "A HQ" }, owner: { fullName: "Owner", email: "owner@a.test", password: "a-long-password" },
  });
  await provisionTenant(db.adminUrl, {
    slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" },
    owner: { fullName: "Owner B", email: "owner@b.test", password: "a-long-password" },
  });
  hq = A.branchId;
  await addStaff("cashier@a.test", "Wanjiku", A.roleIds.Cashier!);
  await addStaff("manager@a.test", "Mwangi", A.roleIds["Branch Manager"]!);

  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("shop-a", "owner@a.test", "a-long-password");
  ownerB = await login("shop-b", "owner@b.test", "a-long-password");
  manager = await login("shop-a", "manager@a.test");
  cashier = await login("shop-a", "cashier@a.test");

  const add = async (key: string, body: Record<string, unknown>) => {
    p[key] = (await call("POST", "/products", { token: owner, body })).body.id;
  };
  await add("sugar", { name: "Sugar 2kg", sellingPriceCents: 23_000 });
  await add("bread", { name: "Bread 400g", sellingPriceCents: 6_500, taxCategory: "ZERO_RATED" });
  await add("tomatoes", { name: "Tomatoes", unit: "KG", sellingPriceCents: 12_000, taxCategory: "EXEMPT" });
  await call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [
    { productId: p.sugar, qtyMilli: 20_000 }, { productId: p.bread, qtyMilli: 20_000 }, { productId: p.tomatoes, qtyMilli: 20_000 },
  ] } });

  cashierShift = (await call("POST", "/shifts", { token: cashier, body: { branchId: hq, openingFloatCents: 100_000 } })).body.id;
  sale1 = (await call("POST", "/sales", { token: cashier, body: {
    branchId: hq, expectedTotalCents: 70_500, payments: [{ method: "CASH", amountCents: 100_000 }],
    lines: [{ productId: p.sugar, qtyMilli: 2_000 }, { productId: p.bread, qtyMilli: 1_000 }, { productId: p.tomatoes, qtyMilli: 1_500 }],
  } })).body;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("refunding part of a sale", () => {
  let cn1: { id: string };

  it("cashiers cannot give refunds", async () => {
    const r = await refund(cashier, { saleId: sale1.id, method: "MPESA", reference: "RFD4H7Q2XP", lines: [{ saleLineId: line(sale1, "Sugar 2kg").id, qtyMilli: 1_000 }] });
    expect(r.status).toBe(403);
  });

  it("one item back by M-Pesa: a numbered credit note for exactly what it cost, VAT included", async () => {
    const sugar = line(sale1, "Sugar 2kg");
    const before = await stockOf("sugar");
    const r = await refund(manager, { saleId: sale1.id, method: "MPESA", reference: "rfd4h7q2xp", lines: [{ saleLineId: sugar.id, qtyMilli: 1_000 }] }, "refund-one-sugar");
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      number: "HQ-CN-000001", saleNumber: sale1.number, method: "MPESA", reference: "RFD4H7Q2XP", refundedBy: "Mwangi",
      totalCents: 23_000, taxCents: Math.round(sugar.taxCents / 2), amountCents: 23_000, restock: true,
    });
    expect(await stockOf("sugar")).toBe(before + 1_000);
    cn1 = r.body;
  });

  it("a double-click pays out once", async () => {
    const r = await refund(manager, { saleId: sale1.id, method: "MPESA", reference: "rfd4h7q2xp", lines: [{ saleLineId: line(sale1, "Sugar 2kg").id, qtyMilli: 1_000 }] }, "refund-one-sugar");
    expect(r.body).toMatchObject({ id: cn1.id, replayed: true });
  });

  it("the sale now shows what has come back", async () => {
    const s = (await call("GET", `/sales/${sale1.id}`, { token: cashier })).body;
    expect(line(s, "Sugar 2kg").refundedQtyMilli).toBe(1_000);
    expect(s.refunds).toEqual([expect.objectContaining({ number: "HQ-CN-000001", amountCents: 23_000 })]);
  });

  it("never more than was sold", async () => {
    const r = await refund(manager, { saleId: sale1.id, method: "MPESA", reference: "RFD4H7Q2XQ", lines: [{ saleLineId: line(sale1, "Sugar 2kg").id, qtyMilli: 2_000 }] });
    expect(r.status).toBe(400);
    expect(r.body.issues[0].message).toBe("Only 1 of Sugar 2kg can still be refunded");
  });

  it("an item from another sale is refused", async () => {
    const r = await refund(manager, { saleId: sale1.id, method: "CARD", lines: [{ saleLineId: crypto.randomUUID(), qtyMilli: 1_000 }] });
    expect(r.body.issues[0].message).toBe("That item is not on this sale");
  });
});

describe("cash refunds", () => {
  it("need the drawer the cash comes from", async () => {
    const r = await refund(manager, { saleId: sale1.id, method: "CASH", lines: [{ saleLineId: line(sale1, "Tomatoes").id, qtyMilli: 500 }] });
    expect(r.status).toBe(400);
    expect(r.body.issues[0].path).toBe("shiftId");
  });

  it("come out of the drawer: its expected cash drops by the refund", async () => {
    const before = await expected(cashierShift);
    const r = await refund(manager, { saleId: sale1.id, method: "CASH", shiftId: cashierShift, lines: [{ saleLineId: line(sale1, "Tomatoes").id, qtyMilli: 500 }] });
    expect(r.body).toMatchObject({ number: "HQ-CN-000002", totalCents: 6_000, amountCents: 6_000 }); // 0.5 kg × 120.00
    expect(await expected(cashierShift)).toBe(before - 6_000);
  });

  it("cannot take more than the drawer holds", async () => {
    const empty = (await call("POST", "/shifts", { token: manager, body: { branchId: hq, openingFloatCents: 0 } })).body.id;
    const r = await refund(manager, { saleId: sale1.id, method: "CASH", shiftId: empty, lines: [{ saleLineId: line(sale1, "Bread 400g").id, qtyMilli: 1_000 }] });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("That drawer only holds KES 0.00");
    await call("POST", `/shifts/${empty}/close`, { token: manager, body: { countedCashCents: 0 } });
    const closed = await refund(manager, { saleId: sale1.id, method: "CASH", shiftId: empty, lines: [{ saleLineId: line(sale1, "Bread 400g").id, qtyMilli: 1_000 }] });
    expect(closed.status).toBe(409);
  });

  it("show on the shift's report", async () => {
    const r = await call("GET", `/shifts/${cashierShift}`, { token: manager });
    expect(r.body).toMatchObject({ refundsCount: 1, refundsCents: 6_000 });
  });
});

describe("what comes back", () => {
  it("damaged goods are refunded but not put back on the shelf", async () => {
    const before = await stockOf("bread");
    const r = await refund(manager, { saleId: sale1.id, method: "CARD", restock: false, reason: "Mouldy", lines: [{ saleLineId: line(sale1, "Bread 400g").id, qtyMilli: 1_000 }] });
    expect(r.body).toMatchObject({ restock: false, totalCents: 6_500 });
    expect(await stockOf("bread")).toBe(before);
  });

  it("returning everything that is left refunds exactly what is left, to the cent", async () => {
    const r = await refund(manager, { saleId: sale1.id, method: "CARD", lines: [
      { saleLineId: line(sale1, "Sugar 2kg").id, qtyMilli: 1_000 }, { saleLineId: line(sale1, "Tomatoes").id, qtyMilli: 1_000 },
    ] });
    expect(r.status).toBe(201);
    const s = (await call("GET", `/sales/${sale1.id}`, { token: manager })).body;
    const refunded = s.refunds.reduce((t: number, x: { amountCents: number }) => t + x.amountCents, 0);
    expect(refunded).toBe(70_500);
    expect(s.lines.every((l: { qtyMilli: number; refundedQtyMilli: number }) => l.qtyMilli === l.refundedQtyMilli)).toBe(true);
  });

  it("a discounted item is refunded at the discounted price", async () => {
    await call("POST", "/shifts", { token: owner, body: { branchId: hq, openingFloatCents: 0 } });
    const sale = (await call("POST", "/sales", { token: owner, body: {
      branchId: hq, lines: [{ productId: p.sugar, qtyMilli: 2_000 }], cartDiscountCents: 4_600, expectedTotalCents: 41_400,
      payments: [{ method: "CARD", amountCents: 41_400 }],
    } })).body;
    const r = await refund(manager, { saleId: sale.id, method: "CARD", lines: [{ saleLineId: sale.lines[0].id, qtyMilli: 1_000 }] });
    expect(r.body.totalCents).toBe(20_700); // half of 414.00, not half of 460.00
  });

  it("two refunds of the last item at the same moment: only one goes through", async () => {
    const sale = (await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: p.bread, qtyMilli: 1_000 }], expectedTotalCents: 6_500, payments: [{ method: "CARD", amountCents: 6_500 }],
    } })).body;
    const body = { saleId: sale.id, method: "CARD", lines: [{ saleLineId: sale.lines[0].id, qtyMilli: 1_000 }] };
    const [a, b] = await Promise.all([refund(manager, body), refund(owner, body)]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
  });
});

describe("refunds and voids", () => {
  it("a sale with refunds cannot be voided", async () => {
    const r = await call("POST", `/sales/${sale1.id}/void`, { token: manager, body: { reason: "Changed mind" } });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/has refunds/);
  });

  it("a voided sale cannot be refunded", async () => {
    const sale = (await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: p.bread, qtyMilli: 1_000 }], expectedTotalCents: 6_500, payments: [{ method: "CARD", amountCents: 6_500 }],
    } })).body;
    await call("POST", `/sales/${sale.id}/void`, { token: manager, body: { reason: "Wrong item" } });
    const r = await refund(manager, { saleId: sale.id, method: "CARD", lines: [{ saleLineId: sale.lines[0].id, qtyMilli: 1_000 }] });
    expect(r.status).toBe(409);
  });
});

describe("finding sales and the day's figures", () => {
  it("a receipt can be found by its number, as printed", async () => {
    const r = await call("GET", `/sales/by-number/${sale1.number.toLowerCase()}`, { token: cashier });
    expect(r.body.id).toBe(sale1.id);
    expect((await call("GET", "/sales/by-number/HQ-RCP-999999", { token: cashier })).status).toBe(404);
  });

  it("the day shows refunds, and takings net of them", async () => {
    const r = await call("GET", `/sales?branchId=${hq}`, { token: manager });
    const s = r.body.summary;
    const refunded = r.body.refunds.reduce((t: number, x: { amountCents: number }) => t + x.amountCents, 0);
    expect(s.refunds).toEqual({ count: r.body.refunds.length, amountCents: refunded });
    expect(s.netCents).toBe(s.totalCents - refunded);
    expect(s.byMethod.CASH + s.byMethod.MPESA + s.byMethod.CARD).toBe(s.netCents);
  });
});

describe("protection", () => {
  it("another business cannot see or refund these sales", async () => {
    const r = await call("GET", `/sales/by-number/${sale1.number}`, { token: ownerB });
    expect(r.status).toBe(404);
  });

  it("refunds can never be changed or deleted, even directly in the database", async () => {
    const c = new pg.Client({ connectionString: db.appUrl });
    await c.connect();
    try {
      for (const q of ["update refunds set amount_cents = 1", "delete from refunds", "update refund_lines set qty_milli = 1"]) {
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