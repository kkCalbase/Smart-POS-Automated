import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  BadGatewayException, BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import pg from "pg";
import { branches, mpesaRequests, mpesaSettings, salePayments, tenants, users, type Tx } from "@kyapta/db";
import { CONFIG, POOL, type Config } from "../config.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { IdempotencyService } from "../tenancy/idempotency.service.js";
import type { RequestContext } from "../common/context.js";
import { DarajaClient, DarajaError, type DarajaAccount } from "./daraja.js";
import { SecretBox } from "./secret-box.js";
import { maskPhone } from "./phone.js";

export interface MpesaSettingsInput {
  environment: "SANDBOX" | "PRODUCTION";
  kind: "TILL" | "PAYBILL";
  shortcode: string;
  tillNumber: string | null;
  accountReference: string | null;
  /** left out (or empty) on an update = keep the saved one */
  consumerKey?: string;
  consumerSecret?: string;
  passkey?: string;
}

type RequestRow = typeof mpesaRequests.$inferSelect;

/** Safaricom's result codes, in words a cashier can say to the customer. */
const RESULT_MESSAGES: Record<string, string> = {
  "1": "The customer does not have enough money in M-Pesa.",
  "1001": "The customer's phone is busy with another M-Pesa payment. Wait a moment and send again.",
  "1019": "The M-Pesa prompt expired before the customer answered.",
  "1025": "M-Pesa could not send the prompt. Send it again.",
  "1032": "The customer cancelled the M-Pesa prompt.",
  "1037": "The customer's phone did not respond. Check it is on and has signal, then send again.",
  "2001": "The customer entered the wrong M-Pesa PIN.",
  "9999": "M-Pesa could not send the prompt. Send it again.",
};
const resultMessage = (code: string, desc: string) =>
  RESULT_MESSAGES[code] ?? `M-Pesa did not complete the payment (${code}${desc ? `: ${desc}` : ""}).`;

/** How often a waiting till may make us ask Safaricom (Daraja limits these calls). */
const CHECK_EVERY_SECONDS = 4;
/** Give the customer a moment to see the prompt before the first check. */
const FIRST_CHECK_AFTER_SECONDS = 5;
/** A request claimed for sending but with no Safaricom id after this long never got there. */
const SEND_TIMEOUT_SECONDS = 60;
/** Unanswered prompts this recent are checked again when the list is opened. */
const RECHECK_MINUTES = 15;
/** "Paid, not on a sale yet" looks back this far. */
const UNCLAIMED_HOURS = 24;

/**
 * M-Pesa payment prompts (STK push), Feature 10.
 *
 *  - each business connects its own till or paybill; the Daraja keys are sealed with
 *    DATA_ENCRYPTION_KEY before they reach the database and are never sent back out
 *  - a prompt is recorded first and sent second, outside the database transaction, and
 *    a one-time claim on sent_at means a retried or doubled request never sends twice
 *  - Safaricom's callback (when the API has a public address) and the till's checks
 *    (always) both settle a prompt; whichever is first wins, the callback adds the code
 *  - a paid prompt that never made it onto a sale stays listed for the branch, so the
 *    money is never lost when a browser closes at the wrong moment
 */
@Injectable()
export class MpesaService {
  private readonly log = new Logger("Mpesa");
  private readonly daraja: DarajaClient;
  private readonly box: SecretBox | null;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(POOL) private readonly pool: pg.Pool,
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {
    this.daraja = new DarajaClient(config.MPESA_DARAJA_URL);
    this.box = config.DATA_ENCRYPTION_KEY ? new SecretBox(config.DATA_ENCRYPTION_KEY) : null;
  }

  //  settings

  /** What a manager sees in Settings. Never the keys themselves. */
  getSettings(ctx: RequestContext) {
    return this.tdb.run(ctx, async (tx) => {
      const [s] = await tx.select({
        environment: mpesaSettings.environment, kind: mpesaSettings.kind, shortcode: mpesaSettings.shortcode,
        tillNumber: mpesaSettings.tillNumber, accountReference: mpesaSettings.accountReference,
        keyHint: mpesaSettings.keyHint, updatedAt: mpesaSettings.updatedAt, updatedBy: users.fullName,
      }).from(mpesaSettings).leftJoin(users, eq(users.id, mpesaSettings.updatedBy));
      return {
        configured: Boolean(s),
        ...(s ?? {}),
        /** false until DATA_ENCRYPTION_KEY is set: keys cannot be saved without it */
        canSave: this.box !== null,
        /** true when Safaricom can call back; otherwise tills ask Safaricom every few seconds */
        callbacks: Boolean(this.config.MPESA_CALLBACK_URL),
      };
    });
  }

  saveSettings(ctx: RequestContext, input: MpesaSettingsInput) {
    const box = this.requireBox();
    return this.tdb.run(ctx, async (tx) => {
      const [old] = await tx.select().from(mpesaSettings);
      const missing = (["consumerKey", "consumerSecret", "passkey"] as const).filter((k) => !old && !input[k]);
      if (missing.length) {
        throw new BadRequestException({
          message: "Enter the consumer key, consumer secret and passkey",
          issues: missing.map((k) => ({ path: k, message: "Required the first time" })),
        });
      }
      const values = {
        environment: input.environment, kind: input.kind, shortcode: input.shortcode,
        tillNumber: input.kind === "TILL" ? input.tillNumber : null,
        accountReference: input.accountReference,
        consumerKeyEnc: input.consumerKey ? box.seal(input.consumerKey) : old!.consumerKeyEnc,
        consumerSecretEnc: input.consumerSecret ? box.seal(input.consumerSecret) : old!.consumerSecretEnc,
        passkeyEnc: input.passkey ? box.seal(input.passkey) : old!.passkeyEnc,
        keyHint: input.consumerKey ? input.consumerKey.slice(-4) : old!.keyHint,
        updatedBy: ctx.userId, updatedAt: new Date(),
      };
      await tx.insert(mpesaSettings).values({ tenantId: ctx.tenantId, ...values })
        .onConflictDoUpdate({ target: mpesaSettings.tenantId, set: values });
      // the audit log says which keys changed, never what they are
      const shown = (v: typeof values | typeof old) => v && {
        environment: v.environment, kind: v.kind, shortcode: v.shortcode, tillNumber: v.tillNumber,
        accountReference: v.accountReference, keyHint: v.keyHint,
      };
      await this.audit.record(tx, ctx, {
        action: "mpesa.settings", entityType: "mpesa_settings", entityId: ctx.tenantId,
        before: shown(old) ?? null,
        after: { ...shown(values), keysChanged: (["consumerKey", "consumerSecret", "passkey"] as const).filter((k) => input[k]) },
      });
    }).then(() => this.getSettings(ctx));
  }

  /** "Test connection": asks Safaricom for a token with the saved keys. */
  async testConnection(ctx: RequestContext) {
    const account = await this.tdb.run(ctx, (tx) => this.account(tx));
    if (!account) throw new BadRequestException("Save the M-Pesa details first");
    try {
      await this.daraja.token(account, true);
    } catch (err) {
      throw new BadRequestException(err instanceof DarajaError ? err.message : "Could not reach M-Pesa");
    }
    return { ok: true, environment: account.environment };
  }

  /** Whether the till should offer "Send to phone". */
  ready(ctx: RequestContext) {
    return this.tdb.run(ctx, async (tx) => {
      const [s] = await tx.select({ environment: mpesaSettings.environment }).from(mpesaSettings);
      return { ready: Boolean(s && this.box), environment: s?.environment ?? null };
    });
  }

  //  prompts

  /** Records the prompt (idempotently), then sends it to Safaricom once. */
  async push(ctx: RequestContext, key: string | undefined, input: { branchId: string; phone: string; amountCents: number }) {
    const { value } = await this.idem.run(ctx, key, input, async (tx) => {
      const [branch] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId));
      if (!branch) throw new NotFoundException("Branch not found");
      if (!(await this.account(tx))) {
        throw new ConflictException("M-Pesa prompts are not set up. A manager can connect M-Pesa in Settings.");
      }
      const id = randomUUID();
      await tx.insert(mpesaRequests).values({
        id, tenantId: ctx.tenantId, branchId: input.branchId, requestedBy: ctx.userId,
        phone: input.phone, amountCents: input.amountCents,
        callbackTokenHash: sha256(this.callbackToken(id)),
      });
      return { id };
    });
    await this.send(ctx, value.id);
    return this.view(ctx, value.id);
  }

  /** The till asks this every few seconds while the customer is on the prompt. */
  async status(ctx: RequestContext, id: string) {
    const r = await this.row(ctx, id);
    if (r.status === "PENDING") {
      if (!r.checkoutRequestId) {
        if (r.sentAt && r.sentAt.getTime() < Date.now() - SEND_TIMEOUT_SECONDS * 1000) {
          await this.settle(ctx.tenantId, id, { status: "FAILED", resultCode: "NOT_SENT", resultMessage: "The request did not reach M-Pesa. Send it again." });
        }
      } else if (r.createdAt.getTime() < Date.now() - FIRST_CHECK_AFTER_SECONDS * 1000) {
        await this.check(ctx, r);
      }
    }
    return this.view(ctx, id);
  }

  /** Paid prompts at a branch that are not on a sale (browser closed, sale failed, paid late). */
  async unclaimed(ctx: RequestContext, branchId: string) {
    // prompts nobody is waiting on any more: without a callback, only asking finds out if they were paid
    const open = await this.tdb.run(ctx, (tx) => tx.select().from(mpesaRequests).where(and(
      eq(mpesaRequests.branchId, branchId), eq(mpesaRequests.status, "PENDING"), sql`${mpesaRequests.checkoutRequestId} is not null`,
      gt(mpesaRequests.createdAt, sql`now() - make_interval(mins => ${RECHECK_MINUTES})`),
      sql`${mpesaRequests.createdAt} < now() - make_interval(secs => ${FIRST_CHECK_AFTER_SECONDS})`,
    )).orderBy(desc(mpesaRequests.createdAt)).limit(5));
    for (const r of open) await this.check(ctx, r);

    return this.tdb.run(ctx, async (tx) => {
      const rows = await tx.select().from(mpesaRequests)
        .leftJoin(salePayments, eq(salePayments.mpesaRequestId, mpesaRequests.id))
        .where(and(
          eq(mpesaRequests.branchId, branchId), eq(mpesaRequests.status, "PAID"), isNull(salePayments.id),
          gt(mpesaRequests.createdAt, sql`now() - make_interval(hours => ${UNCLAIMED_HOURS})`),
        ))
        .orderBy(desc(mpesaRequests.createdAt));
      return rows.map((x) => present(x.mpesa_requests, false));
    });
  }

  /**
   * Safaricom's callback. The secret token in the address proves which request it is
   * for; anything that does not match is ignored. Safaricom always gets "Accepted".
   */
  async callback(id: string, token: string, body: unknown) {
    try {
      const found = await this.pool.query<{ tenant_id: string; checkout_request_id: string | null }>(
        "select * from mpesa_find_request($1, $2)", [id, sha256(token)],
      );
      const req = found.rows[0];
      const stk = (body as { Body?: { stkCallback?: Record<string, any> } })?.Body?.stkCallback;
      if (!req || !stk || stk.CheckoutRequestID !== req.checkout_request_id) return;

      const code = String(stk.ResultCode);
      if (code !== "0") {
        await this.settle(req.tenant_id, id, { status: "FAILED", resultCode: code, resultMessage: resultMessage(code, String(stk.ResultDesc ?? "")) });
        return;
      }
      const items = new Map<string, unknown>(
        ((stk.CallbackMetadata?.Item ?? []) as { Name: string; Value?: unknown }[]).map((i) => [i.Name, i.Value]),
      );
      const receipt = String(items.get("MpesaReceiptNumber") ?? "").toUpperCase();
      const amount = Math.round(Number(items.get("Amount")) * 100);
      await this.tdb.runForTenant(req.tenant_id, async (tx) => {
        const [r] = await tx.select().from(mpesaRequests).where(eq(mpesaRequests.id, id)).for("update");
        if (!r || r.status === "FAILED") return;
        if (amount !== r.amountCents) {
          this.log.warn(`Callback for ${id}: paid ${amount} cents, asked for ${r.amountCents}`);
          return;
        }
        await tx.update(mpesaRequests).set({
          status: "PAID", resultCode: "0", paidAt: r.paidAt ?? new Date(),
          receiptNumber: /^[A-Z0-9]{10}$/.test(receipt) ? receipt : r.receiptNumber,
        }).where(eq(mpesaRequests.id, id));
      });
    } catch (err) {
      this.log.error(`M-Pesa callback for ${id} failed: ${(err as Error).message}`);
    }
  }

  //  inside

  private async send(ctx: RequestContext, id: string) {
    // only one caller ever gets to send a given prompt
    const claimed = await this.tdb.run(ctx, async (tx) => {
      const rows = await tx.update(mpesaRequests).set({ sentAt: new Date() })
        .where(and(eq(mpesaRequests.id, id), isNull(mpesaRequests.sentAt))).returning();
      if (!rows[0]) return null;
      const account = await this.account(tx);
      const [t] = await tx.select({ name: tenants.name }).from(tenants);
      return { row: rows[0], account: account!, reference: account?.accountReference ?? accountReference(t!.name) };
    });
    if (!claimed) return;
    let sent: { merchantRequestId: string; checkoutRequestId: string };
    try {
      sent = await this.daraja.stkPush(claimed.account, {
        phone: claimed.row.phone,
        amountShillings: claimed.row.amountCents / 100,
        callbackUrl: this.callbackUrl(id),
        reference: claimed.reference,
      });
    } catch (err) {
      // Safaricom refused it, or could not be reached: no prompt went out
      const message = err instanceof DarajaError ? err.message : "Could not reach M-Pesa. Try again.";
      await this.settle(ctx.tenantId, id, { status: "FAILED", resultCode: "NOT_SENT", resultMessage: message });
      throw new BadGatewayException(message);
    }
    // the prompt is on the customer's phone now: never mark it failed from here on
    await this.tdb.run(ctx, (tx) => tx.update(mpesaRequests).set({
      merchantRequestId: sent.merchantRequestId, checkoutRequestId: sent.checkoutRequestId,
    }).where(eq(mpesaRequests.id, id)));
  }

  /** Asks Safaricom about a waiting prompt, at most once every few seconds across all tills. */
  private async check(ctx: RequestContext, r: RequestRow) {
    const mayCheck = await this.tdb.run(ctx, async (tx) => {
      const rows = await tx.update(mpesaRequests).set({ lastCheckedAt: new Date() }).where(and(
        eq(mpesaRequests.id, r.id), eq(mpesaRequests.status, "PENDING"),
        sql`(${mpesaRequests.lastCheckedAt} is null or ${mpesaRequests.lastCheckedAt} < now() - make_interval(secs => ${CHECK_EVERY_SECONDS}))`,
      )).returning({ id: mpesaRequests.id });
      return rows[0] ? this.account(tx) : null;
    });
    if (!mayCheck) return;
    try {
      const q = await this.daraja.stkQuery(mayCheck, r.checkoutRequestId!);
      if (q.state === "PENDING") return;
      await this.settle(ctx.tenantId, r.id, q.resultCode === "0"
        ? { status: "PAID", resultCode: "0", paidAt: new Date() }
        : { status: "FAILED", resultCode: q.resultCode, resultMessage: resultMessage(q.resultCode, q.resultDesc) });
    } catch (err) {
      // the till keeps waiting and asks again; Safaricom's callback may still settle it
      this.log.warn(`Checking M-Pesa request ${r.id}: ${(err as Error).message}`);
    }
  }

  /** PENDING -> PAID or FAILED, once. A settled prompt never changes back. */
  private settle(tenantId: string, id: string, set: Partial<typeof mpesaRequests.$inferInsert>) {
    return this.tdb.runForTenant(tenantId, (tx) =>
      tx.update(mpesaRequests).set(set).where(and(eq(mpesaRequests.id, id), eq(mpesaRequests.status, "PENDING"))));
  }

  private async row(ctx: RequestContext, id: string) {
    const [r] = await this.tdb.run(ctx, (tx) => tx.select().from(mpesaRequests).where(eq(mpesaRequests.id, id)));
    if (!r) throw new NotFoundException("M-Pesa request not found");
    return r;
  }

  private view(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, async (tx) => {
      const [x] = await tx.select({
        r: mpesaRequests,
        used: sql<boolean>`exists (select 1 from sale_payments p where p.mpesa_request_id = mpesa_requests.id)`,
      }).from(mpesaRequests).where(eq(mpesaRequests.id, id));
      if (!x) throw new NotFoundException("M-Pesa request not found");
      return present(x.r, x.used);
    });
  }

  private async account(tx: Tx): Promise<DarajaAccount | null> {
    const [s] = await tx.select().from(mpesaSettings);
    if (!s || !this.box) return null;
    return {
      environment: s.environment as DarajaAccount["environment"], kind: s.kind as DarajaAccount["kind"],
      shortcode: s.shortcode, tillNumber: s.tillNumber, accountReference: s.accountReference,
      consumerKey: this.box.open(s.consumerKeyEnc), consumerSecret: this.box.open(s.consumerSecretEnc),
      passkey: this.box.open(s.passkeyEnc),
    };
  }

  private requireBox(): SecretBox {
    if (!this.box) {
      throw new ServiceUnavailableException(
        "M-Pesa keys cannot be saved yet: DATA_ENCRYPTION_KEY is not set in the API's .env file",
      );
    }
    return this.box;
  }

  /** A per-request secret for the callback address, derived so it never needs storing. */
  private callbackToken(id: string) {
    return createHmac("sha256", this.config.DATA_ENCRYPTION_KEY ?? "").update(`mpesa-callback:${id}`).digest("base64url");
  }

  private callbackUrl(id: string) {
    const base = this.config.MPESA_CALLBACK_URL;
    // Daraja insists on a callback address; without a public one, tills ask Safaricom instead
    return base ? `${base.replace(/\/+$/, "")}/mpesa/callback/${id}/${this.callbackToken(id)}` : "https://example.com/kyapta/no-callback";
  }
}

function present(r: RequestRow, used: boolean) {
  return {
    id: r.id, branchId: r.branchId, status: r.status as "PENDING" | "PAID" | "FAILED",
    amountCents: r.amountCents, phone: maskPhone(r.phone), receiptNumber: r.receiptNumber,
    message: r.status === "FAILED" ? r.resultMessage : null,
    used, createdAt: r.createdAt, paidAt: r.paidAt,
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** Daraja allows 12 characters: "Demo Duka Ltd" -> "DemoDukaLtd" */
function accountReference(name: string) {
  return name.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "Kyapta";
}