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
let store: string;
let ownerB: string;
let hq: string;
let unga: string;
let shiftId: string;
let wanjiru: string; // the shop's regular, KES 5,000 credit
let otieno: string;  // no credit allowed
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
  if (method === "POST") headers["idempotency-key"] = opts.key ?? `customers-test-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const login = async (businessCode: string, email: string, password: string) =>
  (await call("POST", "/auth/login", { body: { businessCode, email, password } })).body?.token as string;

async function addStaff(email: string, name: string, roleId: string) {
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, $2, $3, $4) returning id`,
    [A.tenantId, email, name, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, u.rows[0].id, roleId]);
  return login("shop-a", email, "staff-password");
}

/** unga costs KES 200.00 a packet */
const sell = (payments: unknown[], opts: { qty?: number; customerId?: string | null; token?: string } = {}) => {
  const qty = opts.qty ?? 1;
  return call("POST", "/sales", { token: opts.token ?? cashier, body: {
    branchId: hq, lines: [{ productId: unga, qtyMilli: qty * 1_000 }], expectedTotalCents: qty * 20_000,
    payments, customerId: opts.customerId === undefined ? wanjiru : opts.customerId,
  } });
};
const customer = async (id: string, token = cashier) => (await call("GET", `/customers/${id}`, { token })).body;
const pay = (id: string, body: Record<string, unknown>, opts: { token?: string; key?: string } = {}) =>
  call("POST", `/customers/${id}/payments`, { token: opts.token ?? cashier, key: opts.key, body: { branchId: hq, ...body } });

beforeAll(async () => {
  db = await createTestDatabase();
  const o = { fullName: "Owner", password: "a-long-password" };
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", kraPin: "P051234567X", vatRegistered: true, branch: { code: "HQ", name: "A HQ" }, owner: { ...o, email: "owner@a.test" },
  });
  B = await provisionTenant(db.adminUrl, { slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" }, owner: { ...o, email: "owner@b.test" } });
  hq = A.branchId;
  app = await createApp(loadConfig({ DATABASE_URL: db.appUrl } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("shop-a", "owner@a.test", "a-long-password");
  ownerB = await login("shop-b", "owner@b.test", "a-long-password");
  cashier = await addStaff("cashier@a.test", "Wanjiku", A.roleIds.Cashier!);
  store = await addStaff("store@a.test", "Kamau", A.roleIds.Storekeeper!);
  shiftId = (await call("POST", "/shifts", { token: cashier, body: { branchId: hq, openingFloatCents: 100_000 } })).body.id;
  unga = (await call("POST", "/products", { token: owner, body: { name: "Unga 2kg", sellingPriceCents: 20_000, taxCategory: "ZERO_RATED" } })).body.id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("customers", () => {
  it("a cashier adds a customer; the phone is stored the M-Pesa way", async () => {
    const r = await call("POST", "/customers", { token: cashier, body: { name: "Wanjiru Kamau", phone: "0712 345 678" } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "Wanjiru Kamau", phone: "254712345678", creditLimitCents: 0, balanceCents: 0, availableCents: 0, statement: [] });
    wanjiru = r.body.id;
    otieno = (await call("POST", "/customers", { token: cashier, body: { name: "Otieno Ouma" } })).body.id;
  });

  it("checks the phone number and the KRA PIN", async () => {
    const r = await call("POST", "/customers", { token: cashier, body: { name: "X Y", phone: "0812", kraPin: "12345" } });
    expect(r.status).toBe(400);
    expect(r.body.issues.map((i: { path: string; message: string }) => `${i.path}: ${i.message}`)).toEqual([
      "phone: Enter a Kenyan mobile number, e.g. 0712 345 678",
      "kraPin: A KRA PIN looks like P051234567X",
    ]);
  });

  it("two customers cannot share a phone number", async () => {
    const r = await call("POST", "/customers", { token: cashier, body: { name: "Someone Else", phone: "+254712345678" } });
    expect(r.status).toBe(409);
    expect(r.body.issues[0]).toEqual({ path: "phone", message: "Already used by Wanjiru Kamau" });
  });

  it("only a manager gives credit", async () => {
    expect((await call("POST", "/customers", { token: cashier, body: { name: "Credit Seeker", creditLimitCents: 100_000 } })).status).toBe(403);
    expect((await call("PATCH", `/customers/${wanjiru}`, { token: cashier, body: { creditLimitCents: 500_000 } })).status).toBe(403);
    const r = await call("PATCH", `/customers/${wanjiru}`, { token: owner, body: { creditLimitCents: 500_000 } });
    expect(r.body).toMatchObject({ creditLimitCents: 500_000, availableCents: 500_000 });
    const audit = (await admin("select before, after from audit_logs where action = 'customer.update'")).rows[0];
    expect(audit).toEqual({ before: { creditLimitCents: 0 }, after: { creditLimitCents: 500_000 } });
  });

  it("a storekeeper cannot see customers; another business cannot see ours", async () => {
    expect((await call("GET", "/customers", { token: store })).status).toBe(403);
    expect((await call("GET", `/customers/${wanjiru}`, { token: ownerB })).status).toBe(404);
    expect((await call("GET", "/customers", { token: ownerB })).body.customers).toEqual([]);
  });

  it("finds customers by name or by any part of their phone", async () => {
    const byName = await call("GET", "/customers?search=wanj", { token: cashier });
    expect(byName.body.customers.map((c: { name: string }) => c.name)).toEqual(["Wanjiru Kamau"]);
    const byPhone = await call("GET", "/customers?search=0712 345", { token: cashier });
    expect(byPhone.body.customers.map((c: { name: string }) => c.name)).toEqual(["Wanjiru Kamau"]);
  });
});

describe("selling on account", () => {
  it("a sale on account needs a customer", async () => {
    const r = await sell([{ method: "ACCOUNT", amountCents: 20_000 }], { customerId: null });
    expect(r.status).toBe(400);
    expect(r.body.issues[0]).toMatchObject({ path: "customerId", message: "Choose the customer who will pay later" });
  });

  it("refuses a customer with no credit allowed", async () => {
    const r = await sell([{ method: "ACCOUNT", amountCents: 20_000 }], { customerId: otieno });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Otieno Ouma has no credit allowed. A manager can set a credit limit.");
  });

  it("puts the whole sale on account, and the receipt shows what they owe now", async () => {
    const r = await sell([{ method: "ACCOUNT", amountCents: 40_000 }], { qty: 2 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ amountDueCents: 40_000, changeCents: 0, roundingCents: 0 });
    expect(r.body.payments).toEqual([{ method: "ACCOUNT", amountCents: 40_000, reference: null }]);
    expect(r.body.customer).toEqual({ id: wanjiru, name: "Wanjiru Kamau", balanceAfterCents: 40_000 });
    const c = await customer(wanjiru);
    expect(c).toMatchObject({ balanceCents: 40_000, availableCents: 460_000 });
    expect(c.statement).toEqual([expect.objectContaining({ kind: "SALE", amountCents: 40_000, balanceAfterCents: 40_000, saleNumber: r.body.number })]);
  });

  it("part now, part later: cash and account on one sale", async () => {
    const r = await sell([{ method: "CASH", amountCents: 5_000 }, { method: "ACCOUNT", amountCents: 15_000 }]);
    expect(r.status).toBe(201);
    expect(r.body.customer.balanceAfterCents).toBe(55_000);
  });

  it("a customer can be named on a sale they pay for in full", async () => {
    const r = await sell([{ method: "CASH", amountCents: 20_000 }], { customerId: otieno });
    expect(r.body.customer).toEqual({ id: otieno, name: "Otieno Ouma", balanceAfterCents: null });
    expect((await customer(otieno)).balanceCents).toBe(0);
  });

  it("stops at the credit limit and says how much is left", async () => {
    const r = await sell([{ method: "ACCOUNT", amountCents: 460_000 }], { qty: 23 });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Wanjiru Kamau can take only KES 4,450.00 more on account (owes KES 550.00 of KES 5,000.00)");
  });

  it("two tills cannot both spend the last of the credit", async () => {
    // KES 4,450 left: two sales of KES 3,000 at the same moment, only one fits
    const [a, b] = await Promise.all([
      sell([{ method: "ACCOUNT", amountCents: 300_000 }], { qty: 15 }),
      sell([{ method: "ACCOUNT", amountCents: 300_000 }], { qty: 15 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect((await customer(wanjiru)).balanceCents).toBe(355_000);
  });

  it("voiding a sale on account takes it off the account", async () => {
    const sale = (await sell([{ method: "ACCOUNT", amountCents: 20_000 }])).body;
    expect((await customer(wanjiru)).balanceCents).toBe(375_000);
    const v = await call("POST", `/sales/${sale.id}/void`, { token: owner, body: { reason: "Rang up twice" } });
    expect(v.status).toBe(201);
    const c = await customer(wanjiru);
    expect(c.balanceCents).toBe(355_000);
    expect(c.statement.at(-1)).toMatchObject({ kind: "VOID", amountCents: -20_000, saleNumber: sale.number });
  });

  it("a closed account can still be named but takes no more credit", async () => {
    await call("PATCH", `/customers/${wanjiru}`, { token: owner, body: { isActive: false } });
    const r = await sell([{ method: "ACCOUNT", amountCents: 20_000 }]);
    expect(r.body.message).toBe("Wanjiru Kamau's account is closed");
    expect((await customer(wanjiru)).availableCents).toBe(0);
    await call("PATCH", `/customers/${wanjiru}`, { token: owner, body: { isActive: true } });
  });

  it("a storekeeper cannot sell on account", async () => {
    // the storekeeper cannot sell at all; the rule that matters is sales.credit, checked with the till's own role
    await admin(`delete from role_permissions where role_id = $1 and permission_code = 'sales.credit'`, [A.roleIds.Cashier]);
    const cashier2 = await login("shop-a", "cashier@a.test", "staff-password");
    const r = await sell([{ method: "ACCOUNT", amountCents: 20_000 }], { token: cashier2 });
    expect(r.status).toBe(403);
    expect(r.body.message).toBe("You do not have permission to sell on account");
    await admin(`insert into role_permissions (tenant_id, role_id, permission_code) values ($1, $2, 'sales.credit')`, [A.tenantId, A.roleIds.Cashier]);
  });
});

describe("paying back", () => {
  it("cannot pay more than is owed", async () => {
    const r = await pay(wanjiru, { method: "CASH", amountCents: 400_000 });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Wanjiru Kamau owes only KES 3,550.00");
    expect((await pay(otieno, { method: "CASH", amountCents: 100 })).body.message).toBe("Otieno Ouma owes nothing");
  });

  it("cash goes into the receiver's open drawer: no shift, no cash payment", async () => {
    const r = await pay(wanjiru, { method: "CASH", amountCents: 50_000 }, { token: owner });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("NO_OPEN_SHIFT");
  });

  it("takes a cash payment with a numbered receipt, and the drawer expects it", async () => {
    const before = (await call("GET", `/shifts/${shiftId}`, { token: owner })).body.expectedCashCents;
    const r = await pay(wanjiru, { method: "CASH", amountCents: 50_000 }, { key: "pay-twice-key" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      number: "HQ-PAY-000001", method: "CASH", amountCents: 50_000, balanceAfterCents: 305_000,
      customerName: "Wanjiru Kamau", receivedBy: "Wanjiku",
    });
    const shift = (await call("GET", `/shifts/${shiftId}`, { token: owner })).body;
    expect(shift).toMatchObject({ accountPaymentsCount: 1, accountPaymentsCents: 50_000, expectedCashCents: before + 50_000 });
    // the cashier's own view of an open shift stays blind
    expect((await call("GET", `/shifts/${shiftId}`, { token: cashier })).body).not.toHaveProperty("accountPaymentsCents");
  });

  it("a double tap records one payment", async () => {
    const again = await pay(wanjiru, { method: "CASH", amountCents: 50_000 }, { key: "pay-twice-key" });
    expect(again.body.number).toBe("HQ-PAY-000001");
    expect((await customer(wanjiru)).balanceCents).toBe(305_000);
  });

  it("one M-Pesa code pays for one thing: an account or a sale, not both", async () => {
    expect((await pay(wanjiru, { method: "MPESA", amountCents: 50_000, reference: "TLD1B2C3D4" })).body.balanceAfterCents).toBe(255_000);
    const onSale = await sell([{ method: "MPESA", amountCents: 20_000, reference: "TLD1B2C3D4" }], { customerId: null });
    expect(onSale.status).toBe(409);
    expect(onSale.body.message).toBe("This M-Pesa code was already used for customer payment HQ-PAY-000002");

    const sale = (await sell([{ method: "MPESA", amountCents: 20_000, reference: "TLE1B2C3D4" }], { customerId: null })).body;
    const onAccount = await pay(wanjiru, { method: "MPESA", amountCents: 20_000, reference: "TLE1B2C3D4" });
    expect(onAccount.status).toBe(409);
    expect(onAccount.body.message).toBe(`This M-Pesa code was already used on sale ${sale.number}`);
    expect((await pay(wanjiru, { method: "MPESA", amountCents: 50_050, reference: "TLF1B2C3D4" })).body.issues[0].message).toBe("M-Pesa takes whole shillings only");
  });

  it("a paid M-Pesa prompt can clear a debt, once", async () => {
    const r = await admin(`insert into mpesa_requests (tenant_id, branch_id, requested_by, phone, amount_cents, status, callback_token_hash, sent_at, checkout_request_id, receipt_number, paid_at)
      select $1, $2, created_by, '254712345678', 55000, 'PAID', '\\x00', now(), 'ws_CO_DEBT', 'TLG1B2C3D4', now() from customers where id = $3 returning id`, [A.tenantId, hq, wanjiru]);
    const requestId = r.rows[0].id;
    const p = await pay(wanjiru, { method: "MPESA", amountCents: 55_000, mpesaRequestId: requestId });
    expect(p.body).toMatchObject({ method: "MPESA", reference: "TLG1B2C3D4", balanceAfterCents: 200_000 });
    const again = await pay(wanjiru, { method: "MPESA", amountCents: 55_000, mpesaRequestId: requestId });
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("This M-Pesa payment has already been used to pay a customer's account");
    expect((await call("GET", `/mpesa/unclaimed?branchId=${hq}`, { token: cashier })).body).toEqual([]);
  });

  it("card payments need no drawer", async () => {
    const r = await pay(wanjiru, { method: "CARD", amountCents: 10_000, reference: "AUTH77" }, { token: owner });
    expect(r.body).toMatchObject({ method: "CARD", balanceAfterCents: 190_000 });
  });
});

describe("refunds on account sales", () => {
  it("goods back from a sale on account come off what the customer owes", async () => {
    const sale = (await sell([{ method: "ACCOUNT", amountCents: 40_000 }], { qty: 2 })).body;
    expect(sale.customer.balanceAfterCents).toBe(230_000);
    const r = await call("POST", "/refunds", { token: owner, body: {
      saleId: sale.id, branchId: hq, lines: [{ saleLineId: sale.lines[0].id, qtyMilli: 1_000 }],
      restock: true, method: "ACCOUNT", reason: "Packet was torn",
    } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ method: "ACCOUNT", amountCents: 20_000 });
    const c = await customer(wanjiru);
    expect(c.balanceCents).toBe(210_000);
    expect(c.statement.at(-1)).toMatchObject({ kind: "REFUND", amountCents: -20_000, refundNumber: r.body.number });
  });

  it("no customer, no account to refund to; and never more than is owed", async () => {
    const plain = (await sell([{ method: "CASH", amountCents: 20_000 }], { customerId: null })).body;
    const r = await call("POST", "/refunds", { token: owner, body: {
      saleId: plain.id, branchId: hq, lines: [{ saleLineId: plain.lines[0].id, qtyMilli: 1_000 }],
      restock: true, method: "ACCOUNT", reason: "Changed mind",
    } });
    expect(r.body.message).toBe("This sale has no customer, so there is no account to put the refund on");

    const paid = (await sell([{ method: "CASH", amountCents: 20_000 }], { customerId: otieno })).body;
    const o = await call("POST", "/refunds", { token: owner, body: {
      saleId: paid.id, branchId: hq, lines: [{ saleLineId: paid.lines[0].id, qtyMilli: 1_000 }],
      restock: true, method: "ACCOUNT", reason: "Changed mind",
    } });
    expect(o.body.message).toBe("Otieno Ouma owes nothing now: refund in cash, M-Pesa or card");
  });
});

describe("corrections and the statement", () => {
  it("only a manager corrects a balance, and must say why", async () => {
    expect((await call("POST", `/customers/${otieno}/adjustments`, { token: cashier, body: { branchId: hq, amountCents: 150_000, reason: "Old book" } })).status).toBe(403);
    expect((await call("POST", `/customers/${otieno}/adjustments`, { token: owner, body: { branchId: hq, amountCents: 150_000, reason: "" } })).body.issues[0].message)
      .toBe("Say why the balance is being changed");
    const r = await call("POST", `/customers/${otieno}/adjustments`, { token: owner, body: { branchId: hq, amountCents: 150_000, reason: "Brought over from the old credit book" } });
    expect(r.body).toMatchObject({ balanceCents: 150_000 });
    expect(r.body.statement.at(-1)).toMatchObject({ kind: "ADJUSTMENT", amountCents: 150_000, note: "Brought over from the old credit book", by: "Owner" });
  });

  it("every running balance adds up, and each balance equals its ledger", async () => {
    const c = await customer(wanjiru);
    let running = 0;
    for (const e of c.statement) {
      running += e.amountCents;
      expect(e.balanceAfterCents).toBe(running);
    }
    expect(running).toBe(c.balanceCents);
    const off = await admin(`select c.name from customers c
      where c.balance_cents <> coalesce((select sum(amount_cents) from customer_ledger l where l.customer_id = c.id), 0)`);
    expect(off.rows).toEqual([]);
  });

  it("the ledger is history: the app cannot change or delete a line", async () => {
    const c = new pg.Client({ connectionString: db.appUrl });
    await c.connect();
    try {
      await c.query("select set_config('app.tenant_id', $1, false)", [A.tenantId]);
      await expect(c.query("update customer_ledger set amount_cents = 1")).rejects.toThrow(/permission denied/);
      await expect(c.query("delete from customer_ledger")).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });

  it("ages each debt: payments clear the oldest first", async () => {
    // Otieno's KES 1,500 from the old book is 45 days old; a new KES 200 sale today
    await admin(`update customer_ledger set created_at = now() - interval '45 days' where kind = 'ADJUSTMENT'`);
    await call("PATCH", `/customers/${otieno}`, { token: owner, body: { creditLimitCents: 500_000 } });
    await sell([{ method: "ACCOUNT", amountCents: 20_000 }], { customerId: otieno });
    let o = await customer(otieno);
    expect(o.aging).toEqual({ d0_30: 20_000, d31_60: 150_000, d61_90: 0, d90Plus: 0 });
    // paying KES 1,000 clears most of the old debt, not today's
    await pay(otieno, { method: "CARD", amountCents: 100_000 });
    o = await customer(otieno);
    expect(o.aging).toEqual({ d0_30: 20_000, d31_60: 50_000, d61_90: 0, d90Plus: 0 });
  });

  it("lists who owes what, most first, with the totals", async () => {
    const r = await call("GET", "/customers?owing=true", { token: cashier });
    expect(r.body.customers.map((c: { name: string; balanceCents: number }) => [c.name, c.balanceCents])).toEqual([
      ["Wanjiru Kamau", 210_000], ["Otieno Ouma", 70_000],
    ]);
    expect(r.body.totals).toEqual({ owedCents: 280_000, customersOwing: 2, over60Cents: 0 });
  });

  it("reports show credit sold, money paid back, and what is owed now", async () => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
    const r = await call("GET", `/reports/summary?from=${day}&to=${day}`, { token: owner });
    expect(r.body.accounts).toMatchObject({ owedNowCents: 280_000, customersOwing: 2 });
    // payments today: 50,000 cash + 50,000 + 55,000 M-Pesa + 10,000 + 100,000 card
    expect(r.body.accounts).toMatchObject({ paidBackCents: 265_000, paymentsCount: 5 });
    expect(r.body.byMethod.ACCOUNT).toBe(r.body.accounts.soldOnAccountCents);
  });
});