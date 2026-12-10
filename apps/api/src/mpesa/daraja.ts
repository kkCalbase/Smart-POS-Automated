import { createHash } from "node:crypto";

/** One business's M-Pesa account, with its keys decrypted (in memory only). */
export interface DarajaAccount {
  environment: "SANDBOX" | "PRODUCTION";
  kind: "TILL" | "PAYBILL";
  shortcode: string;          // paybill number, or the store number (head office) of a till
  tillNumber: string | null;  // Buy Goods till the money goes to
  accountReference: string | null;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
}

/** Safaricom refused something; the message is safe to show to a manager or cashier. */
export class DarajaError extends Error {
  constructor(message: string, readonly code: string | null = null) {
    super(message);
  }
}

export type QueryResult = { state: "PENDING" } | { state: "DONE"; resultCode: string; resultDesc: string };

const HOSTS = { SANDBOX: "https://sandbox.safaricom.co.ke", PRODUCTION: "https://api.safaricom.co.ke" } as const;
/** Daraja answers "still being processed" with this error while the customer is entering their PIN. */
const STILL_PROCESSING = "500.001.1001";

/**
 * A small client for Safaricom Daraja's Lipa na M-Pesa Online (STK push) API.
 * Access tokens last an hour; they are cached per account and refreshed a minute early.
 */
export class DarajaClient {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  /** `override` sends every call to another address (tests use a fake Daraja). */
  constructor(private readonly override?: string) {}

  private host(a: DarajaAccount) {
    return this.override ?? HOSTS[a.environment];
  }

  /** Gets an access token; also how "Test connection" in Settings checks the keys. */
  async token(a: DarajaAccount, fresh = false): Promise<string> {
    // the secret is part of the cache key, so new keys in Settings take effect at once
    const id = `${a.environment}:${a.consumerKey}:${createHash("sha256").update(a.consumerSecret).digest("hex").slice(0, 16)}`;
    const hit = this.tokens.get(id);
    if (!fresh && hit && hit.expiresAt > Date.now()) return hit.token;

    const basic = Buffer.from(`${a.consumerKey}:${a.consumerSecret}`).toString("base64");
    const res = await this.send(`${this.host(a)}/oauth/v1/generate?grant_type=client_credentials`, {
      method: "GET", headers: { authorization: `Basic ${basic}` },
    });
    const body = await readJson(res);
    if (!res.ok || typeof body?.access_token !== "string") {
      this.tokens.delete(id);
      throw new DarajaError(
        a.environment === "SANDBOX"
          ? "Safaricom did not accept the consumer key and secret. Check you copied them from your sandbox app."
          : "Safaricom did not accept the consumer key and secret. Check they are from your live (Go Live) app.",
        "AUTH",
      );
    }
    const seconds = Number(body.expires_in) || 3599;
    this.tokens.set(id, { token: body.access_token, expiresAt: Date.now() + (seconds - 60) * 1000 });
    return body.access_token;
  }

  /** Sends the payment prompt to the customer's phone. */
  async stkPush(a: DarajaAccount, p: { phone: string; amountShillings: number; callbackUrl: string; reference: string }) {
    const timestamp = darajaTimestamp();
    const body = await this.post(a, "/mpesa/stkpush/v1/processrequest", {
      BusinessShortCode: a.shortcode,
      Password: darajaPassword(a.shortcode, a.passkey, timestamp),
      Timestamp: timestamp,
      TransactionType: a.kind === "TILL" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
      Amount: p.amountShillings,
      PartyA: p.phone,
      PartyB: a.kind === "TILL" ? a.tillNumber : a.shortcode,
      PhoneNumber: p.phone,
      CallBackURL: p.callbackUrl,
      AccountReference: p.reference.slice(0, 12),
      TransactionDesc: "Payment",
    });
    if (body.ResponseCode !== "0" || typeof body.CheckoutRequestID !== "string") {
      throw new DarajaError(friendlyError(body), body.errorCode ?? body.ResponseCode ?? null);
    }
    return {
      merchantRequestId: String(body.MerchantRequestID ?? ""),
      checkoutRequestId: body.CheckoutRequestID as string,
    };
  }

  /** Asks Safaricom how a prompt ended. PENDING while the customer is still on it. */
  async stkQuery(a: DarajaAccount, checkoutRequestId: string): Promise<QueryResult> {
    const timestamp = darajaTimestamp();
    let body: Record<string, any>;
    try {
      body = await this.post(a, "/mpesa/stkpushquery/v1/query", {
        BusinessShortCode: a.shortcode,
        Password: darajaPassword(a.shortcode, a.passkey, timestamp),
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      });
    } catch (err) {
      // still on the customer's phone, or Daraja asking us to slow down: ask again later
      if (err instanceof DarajaError && (err.code === STILL_PROCESSING || err.code === "RATE")) return { state: "PENDING" };
      throw err;
    }
    if (body.ResultCode === undefined || body.ResultCode === null) return { state: "PENDING" };
    return { state: "DONE", resultCode: String(body.ResultCode), resultDesc: String(body.ResultDesc ?? "") };
  }

  private async post(a: DarajaAccount, path: string, payload: unknown, retried = false): Promise<Record<string, any>> {
    const res = await this.send(`${this.host(a)}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${await this.token(a, retried)}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    // an expired or revoked token: get a new one and try once more
    if (res.status === 401 && !retried) return this.post(a, path, payload, true);
    const body = (await readJson(res)) ?? {};
    if (res.status === 429) throw new DarajaError("M-Pesa is busy. Try again in a moment.", "RATE");
    if (!res.ok) throw new DarajaError(friendlyError(body), body.errorCode ?? String(res.status));
    return body;
  }

  private async send(url: string, init: RequestInit) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new DarajaError("Could not reach M-Pesa. Check the internet connection and try again.", "NETWORK");
    }
  }
}

/** YYYYMMDDHHmmss in Kenyan time, as Daraja expects. */
export function darajaTimestamp(at = new Date()): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(at).map((p) => [p.type, p.value]),
  );
  return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
}

/** base64(shortcode + passkey + timestamp) */
export function darajaPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

async function readJson(res: Response): Promise<Record<string, any> | null> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Daraja's error messages, in words a cashier can act on. */
function friendlyError(body: Record<string, any>): string {
  const msg = String(body.errorMessage ?? body.ResponseDescription ?? "").trim();
  if (/phone/i.test(msg)) return "M-Pesa did not accept the phone number. Check it is a Safaricom number.";
  if (/shortcode|PartyB/i.test(msg)) return "M-Pesa did not recognise the till or paybill number. Check it in Settings.";
  if (/password|passkey/i.test(msg)) return "M-Pesa did not accept the passkey. Check it in Settings.";
  if (/amount/i.test(msg)) return "M-Pesa did not accept the amount.";
  if (/token/i.test(msg)) return "M-Pesa rejected the sign-in. Check the keys in Settings.";
  return msg ? `M-Pesa said: ${msg}` : "M-Pesa did not accept the request. Try again.";
}