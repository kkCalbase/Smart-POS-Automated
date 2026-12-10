import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { INestApplication } from "@nestjs/common";
import pg from "pg";
import { hashSecret, provisionTenant, type ProvisionResult } from "@kyapta/db";
import { createTestDatabase, type TestDatabase } from "@kyapta/db/testing";
import { createApp } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { startFakeDaraja } from "./fake-daraja.js";

let db: TestDatabase;
let app: INestApplication;
let daraja: Awaited<ReturnType<typeof startFakeDaraja>>;
let base: string;
let A: ProvisionResult;
let B: ProvisionResult;
let owner: string;
let cashier: string;
let ownerB: string;
let hq: string;
let sugar: string;
let keyN = 0;

// Safaricom's published sandbox shortcode and passkey; the keys are made up
const PASSKEY = "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919";
const CREDS = { key: "sandbox-consumer-key-A1B2", secret: "sandbox-consumer-secret-XYZ" };
const TILL = { environment: "SANDBOX", kind: "TILL", shortcode: "174379", tillNumber: "174379", accountReference: null };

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
  if (method === "POST") headers["idempotency-key"] = opts.key ?? `mpesa-test-key-${++keyN}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const login = async (businessCode: string, email: string, password: string) =>
  (await call("POST", "/auth/login", { body: { businessCode, email, password } })).body?.token as string;

const push = (body: Record<string, unknown> = {}, key?: string, token = cashier) =>
  call("POST", "/mpesa/stk-push", { token, key, body: { branchId: hq, phone: "0712 345 678", amountCents: 67_500, ...body } });
const status = (id: string, token = cashier) => call("GET", `/mpesa/stk-push/${id}`, { token });
/** pretend the prompt went out a minute ago, so the next status call asks Safaricom */
const age = (id: string) => admin("update mpesa_requests set created_at = now() - interval '1 minute', last_checked_at = null where id = $1", [id]);
const checkoutOf = async (id: string) => (await admin("select checkout_request_id from mpesa_requests where id = $1", [id])).rows[0].checkout_request_id as string;
/** the prompt is paid, as Safaricom would report it to a status check */
async function paidByCheck(id: string) {
  daraja.results.set(await checkoutOf(id), { code: "0", desc: "The service request is processed successfully." });
  await age(id);
  return status(id);
}
/** the sugar costs 675.75; paid wholly by M-Pesa the customer owes 675.00 */
const sellByPrompt = (requestId: string, amountCents = 67_500, token = cashier) => call("POST", "/sales", { token, body: {
  branchId: hq, lines: [{ productId: sugar, qtyMilli: 1_000 }], expectedTotalCents: 67_575,
  payments: [{ method: "MPESA", amountCents, mpesaRequestId: requestId }],
} });
function callbackBody(checkoutId: string, code: number, receipt?: string, amount = 675) {
  return { Body: { stkCallback: {
    MerchantRequestID: "29115-x", CheckoutRequestID: checkoutId, ResultCode: code,
    ResultDesc: code === 0 ? "The service request is processed successfully." : "Request cancelled by user",
    ...(code === 0 ? { CallbackMetadata: { Item: [
      { Name: "Amount", Value: amount }, { Name: "MpesaReceiptNumber", Value: receipt },
      { Name: "TransactionDate", Value: 20261210103000 }, { Name: "PhoneNumber", Value: 254712345678 },
    ] } } : {}),
  } } };
}
/** the callback address Safaricom was given for a request (it carries the secret token) */
const callbackPath = (id: string) => new URL(daraja.pushes.find((p) => p.CallBackURL.includes(id))!.CallBackURL).pathname;

beforeAll(async () => {
  db = await createTestDatabase();
  daraja = await startFakeDaraja(CREDS);
  const o = { fullName: "Owner", password: "a-long-password" };
  A = await provisionTenant(db.adminUrl, {
    slug: "shop-a", name: "Shop A", kraPin: "P051234567X", vatRegistered: true, branch: { code: "HQ", name: "A HQ" }, owner: { ...o, email: "owner@a.test" },
  });
  B = await provisionTenant(db.adminUrl, { slug: "shop-b", name: "Shop B", branch: { code: "HQ", name: "B HQ" }, owner: { ...o, email: "owner@b.test" } });
  hq = A.branchId;
  const u = await admin(`insert into users (tenant_id, email, full_name, password_hash) values ($1, 'cashier@a.test', 'Wanjiku', $2) returning id`,
    [A.tenantId, await hashSecret("staff-password")]);
  await admin(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3)`, [A.tenantId, u.rows[0].id, A.roleIds.Cashier!]);

  app = await createApp(loadConfig({
    DATABASE_URL: db.appUrl,
    DATA_ENCRYPTION_KEY: "0f".repeat(32),
    MPESA_CALLBACK_URL: "https://pos.example.test",
    MPESA_DARAJA_URL: daraja.url,
  } as NodeJS.ProcessEnv));
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  owner = await login("shop-a", "owner@a.test", "a-long-password");
  ownerB = await login("shop-b", "owner@b.test", "a-long-password");
  cashier = await login("shop-a", "cashier@a.test", "staff-password");
  await call("POST", "/shifts", { token: cashier, body: { branchId: hq, openingFloatCents: 0 } });
  sugar = (await call("POST", "/products", { token: owner, body: { name: "Sugar 2kg", sellingPriceCents: 67_575 } })).body.id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await daraja?.close();
  await db?.drop();
});

describe("connecting M-Pesa in Settings", () => {
  it("starts unconnected, and the till offers no prompts yet", async () => {
    expect((await call("GET", "/mpesa/settings", { token: owner })).body).toMatchObject({ configured: false, canSave: true, callbacks: true });
    expect((await call("GET", "/mpesa/ready", { token: cashier })).body).toEqual({ ready: false, environment: null });
    expect((await push()).status).toBe(409);
  });

  it("only managers with settings.manage can see or change the M-Pesa details", async () => {
    expect((await call("GET", "/mpesa/settings", { token: cashier })).status).toBe(403);
    expect((await call("PUT", "/mpesa/settings", { token: cashier, body: TILL })).status).toBe(403);
  });

  it("the first save needs all three keys, and a till needs its till number", async () => {
    const r = await call("PUT", "/mpesa/settings", { token: owner, body: TILL });
    expect(r.status).toBe(400);
    expect(r.body.issues.map((i: { path: string }) => i.path)).toEqual(["consumerKey", "consumerSecret", "passkey"]);
    const t = await call("PUT", "/mpesa/settings", { token: owner, body: { ...TILL, tillNumber: "", consumerKey: "k", consumerSecret: "s", passkey: "p" } });
    expect(t.body.issues[0]).toMatchObject({ path: "tillNumber", message: "Enter the till number customers pay to" });
  });

  it("saves the keys encrypted, and never sends them back or writes them to the audit log", async () => {
    const r = await call("PUT", "/mpesa/settings", { token: owner, body: { ...TILL, consumerKey: CREDS.key, consumerSecret: "wrong-secret", passkey: PASSKEY } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ configured: true, environment: "SANDBOX", kind: "TILL", shortcode: "174379", keyHint: "A1B2", updatedBy: "Owner" });
    const everything = JSON.stringify(r.body) + JSON.stringify((await call("GET", "/mpesa/settings", { token: owner })).body);
    for (const s of [CREDS.key, "wrong-secret", PASSKEY]) expect(everything).not.toContain(s);

    const row = (await admin("select consumer_key_enc, consumer_secret_enc, passkey_enc from mpesa_settings")).rows[0];
    for (const v of Object.values(row) as string[]) expect(v).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain(PASSKEY);

    const audit = (await admin("select before, after from audit_logs where action = 'mpesa.settings'")).rows;
    expect(audit[0].after).toMatchObject({ shortcode: "174379", keysChanged: ["consumerKey", "consumerSecret", "passkey"] });
    for (const s of [CREDS.key, "wrong-secret", PASSKEY]) expect(JSON.stringify(audit)).not.toContain(s);
  });

  it("Test connection says plainly when Safaricom refuses the keys", async () => {
    const r = await call("POST", "/mpesa/settings/test", { token: owner });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/did not accept the consumer key and secret/);
  });

  it("fixing one key keeps the others, and then the connection works", async () => {
    const r = await call("PUT", "/mpesa/settings", { token: owner, body: { ...TILL, consumerKey: "", consumerSecret: CREDS.secret, passkey: "" } });
    expect(r.body.keyHint).toBe("A1B2");
    expect((await call("POST", "/mpesa/settings/test", { token: owner })).body).toEqual({ ok: true, environment: "SANDBOX" });
    expect((await admin("select after from audit_logs where action = 'mpesa.settings' order by seq desc limit 1")).rows[0].after.keysChanged).toEqual(["consumerSecret"]);
  });

  it("the till now offers prompts", async () => {
    expect((await call("GET", "/mpesa/ready", { token: cashier })).body).toEqual({ ready: true, environment: "SANDBOX" });
  });
});

describe("sending a prompt to the customer's phone", () => {
  it("checks the phone number and the amount first", async () => {
    expect((await push({ phone: "0812 345 678" })).body.issues[0]).toMatchObject({ path: "phone", message: "Enter a Safaricom number, e.g. 0712 345 678" });
    expect((await push({ amountCents: 67_575 })).body.issues[0].message).toBe("M-Pesa takes whole shillings only");
    expect((await push({ amountCents: 50 })).body.issues[0].message).toBe("M-Pesa needs at least KES 1");
    expect(daraja.pushes).toHaveLength(0);
  });

  it("sends Safaricom exactly what Daraja needs, and shows only a masked phone", async () => {
    const r = await push();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "PENDING", amountCents: 67_500, phone: "0712 *** 678", receiptNumber: null, used: false });
    expect(JSON.stringify(r.body)).not.toContain("712345678");

    const sent = daraja.pushes.at(-1)!;
    expect(sent.Timestamp).toMatch(/^2\d{13}$/);
    expect(Buffer.from(sent.Password, "base64").toString()).toBe(`174379${PASSKEY}${sent.Timestamp}`);
    expect(sent).toMatchObject({
      BusinessShortCode: "174379", TransactionType: "CustomerBuyGoodsOnline", Amount: 675,
      PartyA: "254712345678", PartyB: "174379", PhoneNumber: "254712345678", AccountReference: "ShopA", TransactionDesc: "Payment",
    });
    expect(sent.CallBackURL).toMatch(new RegExp(`^https://pos\\.example\\.test/mpesa/callback/${r.body.id}/[A-Za-z0-9_-]{43}$`));
  });

  it("a double tap sends one prompt, not two", async () => {
    const before = daraja.pushes.length;
    const a = await push({ phone: "254722000111" }, "double-tap-key-1");
    const b = await push({ phone: "254722000111" }, "double-tap-key-1");
    expect(b.body.id).toBe(a.body.id);
    expect(daraja.pushes.length).toBe(before + 1);
  });

  it("waits while the customer is on the prompt, then sees the payment", async () => {
    const id = (await push({ phone: "0711 000 001" })).body.id;
    const asked = daraja.queries.length;
    expect((await status(id)).body.status).toBe("PENDING");
    expect(daraja.queries.length).toBe(asked); // too soon: Safaricom is not asked yet

    await age(id);
    expect((await status(id)).body.status).toBe("PENDING"); // "The transaction is being processed"
    expect(daraja.queries.length).toBe(asked + 1);
    expect((await status(id)).body.status).toBe("PENDING");
    expect(daraja.queries.length).toBe(asked + 1); // checked a moment ago: not again yet

    const paid = await paidByCheck(id);
    expect(paid.body).toMatchObject({ status: "PAID", receiptNumber: null, message: null });
  });

  it("tells the cashier why a prompt failed", async () => {
    const id = (await push({ phone: "0711 000 002" })).body.id;
    daraja.results.set(await checkoutOf(id), { code: "1032", desc: "Request cancelled by user" });
    await age(id);
    expect((await status(id)).body).toMatchObject({ status: "FAILED", message: "The customer cancelled the M-Pesa prompt." });
  });

  it("when Safaricom refuses to send, the cashier hears why and the request is closed", async () => {
    daraja.state.nextPushError = { status: 400, body: { requestId: "x", errorCode: "400.002.02", errorMessage: "Bad Request - Invalid PhoneNumber" } };
    const r = await push({ phone: "0799 999 999" });
    expect(r.status).toBe(502);
    expect(r.body.message).toBe("M-Pesa did not accept the phone number. Check it is a Safaricom number.");
    const row = (await admin("select status, result_code from mpesa_requests where phone = '254799999999'")).rows[0];
    expect(row).toEqual({ status: "FAILED", result_code: "NOT_SENT" });
  });
});

describe("Safaricom's callback", () => {
  it("ignores a callback without the right secret token", async () => {
    const id = (await push({ phone: "0711 000 003" })).body.id;
    const checkout = await checkoutOf(id);
    const r = await call("POST", `/mpesa/callback/${id}/not-the-token`, { body: callbackBody(checkout, 0, "TLA1B2C3D4") });
    expect(r.body).toEqual({ ResultCode: 0, ResultDesc: "Accepted" });
    expect((await status(id)).body.status).toBe("PENDING");
    // the right token, but a callback about some other prompt
    await call("POST", callbackPath(id), { body: callbackBody("ws_CO_SOMEONE_ELSE", 0, "TLA1B2C3D4") });
    expect((await status(id)).body.status).toBe("PENDING");
  });

  it("marks the prompt paid with its M-Pesa code", async () => {
    const id = (await push({ phone: "0711 000 004" })).body.id;
    await call("POST", callbackPath(id), { body: callbackBody(await checkoutOf(id), 0, "tla1b2c3d4") });
    expect((await status(id)).body).toMatchObject({ status: "PAID", receiptNumber: "TLA1B2C3D4" });
  });

  it("a failed prompt stays failed, and a paid one stays paid", async () => {
    const id = (await push({ phone: "0711 000 005" })).body.id;
    const checkout = await checkoutOf(id);
    await call("POST", callbackPath(id), { body: callbackBody(checkout, 1032) });
    await call("POST", callbackPath(id), { body: callbackBody(checkout, 0, "TLA9Z9Z9Z9") });
    expect((await status(id)).body).toMatchObject({ status: "FAILED", message: "The customer cancelled the M-Pesa prompt." });
  });
});

describe("selling with a prompt payment", () => {
  it("completes the sale: paid wholly by M-Pesa, 675.75 is rounded down to 675.00", async () => {
    const id = (await push({ phone: "0711 000 010" })).body.id;
    await call("POST", callbackPath(id), { body: callbackBody(await checkoutOf(id), 0, "TLB1B2C3D4") });
    const r = await sellByPrompt(id);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ totalCents: 67_575, roundingCents: -75, amountDueCents: 67_500, changeCents: 0 });
    expect(r.body.payments).toEqual([{ method: "MPESA", amountCents: 67_500, reference: "TLB1B2C3D4" }]);
    expect((await status(id)).body.used).toBe(true);
  });

  it("one prompt payment pays for one sale only", async () => {
    const id = (await push({ phone: "0711 000 011" })).body.id;
    await paidByCheck(id);
    expect((await sellByPrompt(id)).status).toBe(201);
    const again = await sellByPrompt(id);
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("This M-Pesa payment is already on another sale");
  });

  it("refuses a prompt that is not paid, failed, or for another amount", async () => {
    const waiting = (await push({ phone: "0711 000 012" })).body.id;
    expect((await sellByPrompt(waiting)).body.message).toBe("The customer has not paid yet");

    const failed = (await push({ phone: "0711 000 013" })).body.id;
    await call("POST", callbackPath(failed), { body: callbackBody(await checkoutOf(failed), 2001) });
    expect((await sellByPrompt(failed)).body.message).toBe("This M-Pesa request did not go through");

    const small = (await push({ phone: "0711 000 014", amountCents: 50_000 })).body.id;
    await paidByCheck(small);
    const r = await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: sugar, qtyMilli: 1_000 }], expectedTotalCents: 67_575,
      payments: [{ method: "MPESA", amountCents: 67_500, mpesaRequestId: small }],
    } });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("This M-Pesa payment was for KES 500.00, not KES 675.00");
  });

  it("the M-Pesa code arrives after the sale: the receipt shows it from then on", async () => {
    const id = (await push({ phone: "0711 000 015" })).body.id;
    await paidByCheck(id);
    const sale = (await sellByPrompt(id)).body;
    expect(sale.payments[0].reference).toBeNull();
    await call("POST", callbackPath(id), { body: callbackBody(await checkoutOf(id), 0, "TLC1B2C3D4") });
    expect((await call("GET", `/sales/${sale.id}`, { token: cashier })).body.payments[0].reference).toBe("TLC1B2C3D4");
  });

  it("a code that came by prompt cannot also be typed in by hand", async () => {
    const r = await call("POST", "/sales", { token: cashier, body: {
      branchId: hq, lines: [{ productId: sugar, qtyMilli: 1_000 }], expectedTotalCents: 67_575,
      payments: [{ method: "MPESA", amountCents: 67_500, reference: "TLA1B2C3D4" }],
    } });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/came in from a payment prompt/);
  });

  it("lists paid prompts that are not on a sale yet, so the money is never lost", async () => {
    const r = await call("GET", `/mpesa/unclaimed?branchId=${hq}`, { token: cashier });
    expect(r.status).toBe(200);
    // paid but never sold: the first check test, the callback test (TLA1…) and the 500 one; used ones are gone
    const seen = r.body.map((x: { receiptNumber: string | null; amountCents: number }) => `${x.receiptNumber ?? "no code yet"} ${x.amountCents}`);
    expect(seen.sort()).toEqual(["TLA1B2C3D4 67500", "no code yet 50000", "no code yet 67500"]);
    expect(r.body.every((x: { phone: string; used: boolean }) => /^07\d\d \*\*\* \d{3}$/.test(x.phone) && !x.used)).toBe(true);
  });

  it("a customer who pays after the cashier stopped waiting still shows up in the list", async () => {
    const id = (await push({ phone: "0711 000 016", amountCents: 20_000 })).body.id;
    // the till stopped asking; the customer paid a minute later
    daraja.results.set(await checkoutOf(id), { code: "0" });
    await age(id);
    const r = await call("GET", `/mpesa/unclaimed?branchId=${hq}`, { token: cashier });
    expect(r.body.find((x: { id: string }) => x.id === id)).toMatchObject({ status: "PAID", amountCents: 20_000 });
  });

  it("another business can neither see nor use the payment", async () => {
    const id = (await call("GET", `/mpesa/unclaimed?branchId=${hq}`, { token: cashier })).body[0].id;
    expect((await status(id, ownerB)).status).toBe(404);
    expect((await call("GET", `/mpesa/unclaimed?branchId=${hq}`, { token: ownerB })).body).toEqual([]);
    expect((await call("POST", "/mpesa/stk-push", { token: ownerB, body: { branchId: B.branchId, phone: "0712345678", amountCents: 100 } })).status).toBe(409);
  });
});