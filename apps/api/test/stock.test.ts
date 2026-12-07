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
let owner: string;
let ownerB: string;
let storekeeper: string;
let hq: string;       // shop A head office branch id
let westlands: string; // shop A second branch id
let sugar: string;     // product ids
let tomatoes: string;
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
  if (method === "POST") headers["idempotency-key"] = opts.key ?? `stock-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(businessCode: string, email: string, password: string) {
  return (await call("POST", "/auth/login", { body: { businessCode, email, password } })).body?.token as string;
}

const level = async (branchId: string, q: string, token = owner) =>
  (await call("GET", `/stock?branchId=${branchId}&q=${encodeURIComponent(q)}`, { token })).body.items[0];

beforeAll(async () => {
  db = await createTestDatabase();
  const o = { fullName: "Owner", password: "a-long-password" };
  A = await provisionTenant(db.adminUrl, { slug: "shop-a", name: "Shop A", branch: { code: "HQ", name: "A HQ" }, owner: { ...o, email: "owner@a.test" } });
  await provisionTenant(db.adminUrl, { slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" }, owner: { ...o, email: "owner@b.test" } });
  hq = A.branchId;
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, 'store@a.test', 'Wanjiru', $2) returning id`,
    [A.tenantId, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, u.rows[0].id, A.roleIds.Storekeeper]);

  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("shop-a", "owner@a.test", "a-long-password");
  ownerB = await login("shop-b", "owner@b.test", "a-long-password");
  storekeeper = await login("shop-a", "store@a.test", "staff-password");

  westlands = (await call("POST", "/branches", { token: owner, body: { code: "WL", name: "Westlands" } })).body.id;
  sugar = (await call("POST", "/products", { token: owner, body: { name: "Sugar 2kg", sku: "SUG", sellingPriceCents: 23_000, costPriceCents: 20_500 } })).body.id;
  tomatoes = (await call("POST", "/products", { token: owner, body: { name: "Tomatoes", unit: "KG", sellingPriceCents: 12_000, costPriceCents: 8_000, taxCategory: "EXEMPT" } })).body.id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("stock levels", () => {
  it("every active product is listed, at zero and out of stock before any delivery", async () => {
    const r = await call("GET", `/stock?branchId=${hq}`, { token: owner });
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: { product: { name: string }; qtyMilli: number; status: string }) => [i.product.name, i.qtyMilli, i.status]))
      .toEqual([["Sugar 2kg", 0, "OUT"], ["Tomatoes", 0, "OUT"]]);
    expect(r.body.summary).toMatchObject({ products: 2, out: 2, low: 0, valueCents: 0 });
  });

  it("an unknown branch is refused", async () => {
    expect((await call("GET", `/stock?branchId=${crypto.randomUUID()}`, { token: owner })).status).toBe(404);
  });
});

describe("receiving deliveries", () => {
  it("a delivery gets the branch's next GRN number and adds to stock", async () => {
    const r = await call("POST", "/stock/receipts", { token: owner, key: "delivery-grn-1", body: {
      branchId: hq, supplierName: "Jumla Wholesalers", supplierRef: "INV-881",
      lines: [{ productId: sugar, qtyMilli: 40_000, unitCostCents: 20_500 }, { productId: tomatoes, qtyMilli: 12_500 }],
    } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ number: "HQ-GRN-000001", supplierName: "Jumla Wholesalers", receivedBy: "Owner", replayed: false });
    expect(r.body.lines).toHaveLength(2);
    expect((await level(hq, "sugar")).qtyMilli).toBe(40_000);
    expect((await level(hq, "tomatoes")).qtyMilli).toBe(12_500); // 12.5 kg
  });

  it("sending the same delivery twice (a double-click) adds the stock only once", async () => {
    const r = await call("POST", "/stock/receipts", { token: owner, key: "delivery-grn-1", body: {
      branchId: hq, supplierName: "Jumla Wholesalers", supplierRef: "INV-881",
      lines: [{ productId: sugar, qtyMilli: 40_000, unitCostCents: 20_500 }, { productId: tomatoes, qtyMilli: 12_500 }],
    } });
    expect(r.body).toMatchObject({ number: "HQ-GRN-000001", replayed: true });
    expect((await level(hq, "sugar")).qtyMilli).toBe(40_000);
  });

  it("each branch has its own stock and its own GRN numbers", async () => {
    const r = await call("POST", "/stock/receipts", { token: owner, body: { branchId: westlands, lines: [{ productId: sugar, qtyMilli: 5_000 }] } });
    expect(r.body.number).toBe("WL-GRN-000001");
    expect((await level(westlands, "sugar")).qtyMilli).toBe(5_000);
    expect((await level(hq, "sugar")).qtyMilli).toBe(40_000);
  });

  it("a new buying price on a delivery becomes the product's cost", async () => {
    await call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [{ productId: sugar, qtyMilli: 10_000, unitCostCents: 21_000 }] } });
    expect((await call("GET", `/products/${sugar}`, { token: owner })).body.costPriceCents).toBe(21_000);
    expect((await level(hq, "sugar")).qtyMilli).toBe(50_000);
  });

  it("checks every line: whole pieces, no product twice", async () => {
    const r = await call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [
      { productId: sugar, qtyMilli: 1_500 }, { productId: sugar, qtyMilli: 1_000 },
    ] } });
    expect(r.status).toBe(400);
    expect(r.body.issues.map((i: { path: string }) => i.path)).toEqual(["lines.0.qtyMilli", "lines.1.productId"]);
  });

  it("an archived product cannot be received", async () => {
    const gum = (await call("POST", "/products", { token: owner, body: { name: "Gum", sellingPriceCents: 1_000 } })).body.id;
    await call("PATCH", `/products/${gum}`, { token: owner, body: { status: "ARCHIVED" } });
    const r = await call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [{ productId: gum, qtyMilli: 1_000 }] } });
    expect(r.body.issues[0].message).toMatch(/archived/);
  });

  it("ten deliveries at the same moment are all counted (no lost updates)", async () => {
    const before = (await level(hq, "tomatoes")).qtyMilli;
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      call("POST", "/stock/receipts", { token: owner, body: { branchId: hq, lines: [{ productId: tomatoes, qtyMilli: 1_000 }] } })));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.number)).size).toBe(10);
    expect((await level(hq, "tomatoes")).qtyMilli).toBe(before + 10_000);
  });

  it("lists the branch's deliveries, newest first, with their total cost", async () => {
    const r = await call("GET", `/stock/receipts?branchId=${hq}&limit=50`, { token: owner });
    expect(r.body.at(-1)).toMatchObject({ number: "HQ-GRN-000001", lines: 2, totalCostCents: null }); // tomatoes had no cost
    expect(r.body.find((x: { number: string }) => x.number === "HQ-GRN-000002").totalCostCents).toBe(210_000);
  });
});

describe("storekeepers", () => {
  it("can receive deliveries without prices, but never see or enter buying prices", async () => {
    const ok = await call("POST", "/stock/receipts", { token: storekeeper, body: { branchId: hq, lines: [{ productId: sugar, qtyMilli: 2_000 }] } });
    expect(ok.status).toBe(201);
    expect(ok.body.lines[0]).not.toHaveProperty("unitCostCents");
    const priced = await call("POST", "/stock/receipts", { token: storekeeper, body: { branchId: hq, lines: [{ productId: sugar, qtyMilli: 1_000, unitCostCents: 1 }] } });
    expect(priced.status).toBe(403);
    const list = await call("GET", `/stock?branchId=${hq}`, { token: storekeeper });
    expect(list.body.items[0]).not.toHaveProperty("valueCents");
    expect(list.body.summary).not.toHaveProperty("valueCents");
  });

  it("cannot adjust stock (that needs inventory.adjust)", async () => {
    const r = await call("POST", "/stock/adjustments", { token: storekeeper, body: { branchId: hq, productId: sugar, mode: "CHANGE", qtyMilli: -1_000, reason: "DAMAGED" } });
    expect(r.status).toBe(403);
  });
});

describe("adjustments", () => {
  it("a stock count sets the quantity to what was counted and records the difference", async () => {
    const before = (await level(hq, "sugar")).qtyMilli; // 52
    const r = await call("POST", "/stock/adjustments", { token: owner, body: {
      branchId: hq, productId: sugar, mode: "COUNT", qtyMilli: 49_000, reason: "COUNT", note: "Monthly count",
    } });
    expect(r.body).toMatchObject({ changed: true, qtyMilli: 49_000, changeMilli: 49_000 - before });
    const logs = (await call("GET", "/audit-logs?limit=50", { token: owner })).body;
    expect(logs.find((l: { action: string }) => l.action === "stock.adjust")).toMatchObject({ entityId: sugar });
  });

  it("a count that matches the system changes nothing", async () => {
    const r = await call("POST", "/stock/adjustments", { token: owner, body: { branchId: hq, productId: sugar, mode: "COUNT", qtyMilli: 49_000, reason: "COUNT" } });
    expect(r.body).toMatchObject({ changed: false, qtyMilli: 49_000 });
  });

  it("removing damaged goods takes them off", async () => {
    const r = await call("POST", "/stock/adjustments", { token: owner, body: { branchId: hq, productId: tomatoes, mode: "CHANGE", qtyMilli: -1_250, reason: "DAMAGED" } });
    expect(r.body.changed).toBe(true);
    expect(r.body.changeMilli).toBe(-1_250);
  });

  it("stock can never go below zero, and Other needs a note", async () => {
    const below = await call("POST", "/stock/adjustments", { token: owner, body: { branchId: hq, productId: sugar, mode: "CHANGE", qtyMilli: -100_000, reason: "THEFT" } });
    expect(below.status).toBe(400);
    expect(below.body.issues[0].path).toBe("qtyMilli");
    const other = await call("POST", "/stock/adjustments", { token: owner, body: { branchId: hq, productId: sugar, mode: "CHANGE", qtyMilli: -1_000, reason: "OTHER" } });
    expect(other.body.issues[0].path).toBe("note");
  });

  it("rejects half a piece and an unknown reason", async () => {
    const r = await call("POST", "/stock/adjustments", { token: owner, body: { branchId: hq, productId: sugar, mode: "CHANGE", qtyMilli: -500, reason: "DAMAGED" } });
    expect(r.status).toBe(400);
    const bad = await call("POST", "/stock/adjustments", { token: owner, body: { branchId: hq, productId: sugar, mode: "CHANGE", qtyMilli: -1_000, reason: "LOST" } });
    expect(bad.body.issues[0].path).toBe("reason");
  });
});

describe("low stock and history", () => {
  it("a reorder level makes a product show as low, and the filters find it", async () => {
    const r = await call("PUT", `/stock/levels/${hq}/${sugar}`, { token: storekeeper, body: { reorderLevelMilli: 50_000 } });
    expect(r.body).toMatchObject({ qtyMilli: 49_000, reorderLevelMilli: 50_000 });
    expect((await level(hq, "sugar")).status).toBe("LOW");
    const low = await call("GET", `/stock?branchId=${hq}&filter=LOW`, { token: owner });
    expect(low.body.items.map((i: { product: { name: string } }) => i.product.name)).toEqual(["Sugar 2kg"]);
    expect(low.body.summary).toMatchObject({ low: 1 });
    const out = await call("GET", `/stock?branchId=${westlands}&filter=OUT`, { token: owner });
    expect(out.body.items.map((i: { product: { name: string } }) => i.product.name)).toEqual(["Tomatoes"]);
  });

  it("stock value is quantity times buying price, for those allowed to see it", async () => {
    const r = await call("GET", `/stock?branchId=${hq}&q=sugar`, { token: owner });
    expect(r.body.items[0].valueCents).toBe(49 * 21_000);
    // the summary covers the whole branch, not just the search
    expect(r.body.total).toBe(1);
    expect(r.body.summary.products).toBe(2);
  });

  it("the history shows every movement with who did it and the balance after", async () => {
    const r = await call("GET", `/stock/movements/${sugar}?branchId=${hq}`, { token: owner });
    const moves = r.body.map((m: { kind: string; changeMilli: number; balanceAfterMilli: number }) => [m.kind, m.changeMilli, m.balanceAfterMilli]);
    expect(moves).toEqual([["ADJUST", -3_000, 49_000], ["RECEIVE", 2_000, 52_000], ["RECEIVE", 10_000, 50_000], ["RECEIVE", 40_000, 40_000]]);
    expect(r.body[0]).toMatchObject({ reason: "COUNT", note: "Monthly count", user: "Owner" });
    expect(r.body.at(-1)).toMatchObject({ receiptNumber: "HQ-GRN-000001" });
  });
});

describe("protection", () => {
  it("another business cannot see this business's branches or stock", async () => {
    expect((await call("GET", `/stock?branchId=${hq}`, { token: ownerB })).status).toBe(404);
    expect((await call("POST", "/stock/receipts", { token: ownerB, body: { branchId: hq, lines: [{ productId: sugar, qtyMilli: 1_000 }] } })).status).toBe(404);
  });

  it("the ledger cannot be edited or deleted, even directly in the database", async () => {
    const c = new pg.Client({ connectionString: db.appUrl });
    await c.connect();
    try {
      for (const sql of ["update stock_movements set qty_change_milli = 1", "delete from stock_movements", "delete from stock_receipts"]) {
        await c.query("begin");
        await c.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
        await expect(c.query(sql)).rejects.toThrow(/permission denied/);
        await c.query("rollback");
      }
    } finally {
      await c.end();
    }
  });
});