import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { Public, RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { MpesaService } from "./mpesa.service.js";
import { normalizeKenyanPhone } from "./phone.js";

const shortcode = z.string().trim().regex(/^[0-9]{5,7}$/, "5 to 7 digits");
/** an empty secret box on an update means "keep the saved one" */
const secret = z.string().trim().max(200).transform((v) => (v === "" ? undefined : v)).optional();

const Settings = z.object({
  environment: z.enum(["SANDBOX", "PRODUCTION"]),
  kind: z.enum(["TILL", "PAYBILL"]),
  shortcode,
  tillNumber: z.string().trim().transform((v) => (v === "" ? null : v)).nullable().default(null)
    .refine((v) => v === null || /^[0-9]{5,7}$/.test(v), "5 to 7 digits"),
  accountReference: z.string().trim().transform((v) => (v === "" ? null : v)).nullable().default(null)
    .refine((v) => v === null || /^[A-Za-z0-9 -]{1,12}$/.test(v), "Up to 12 letters or numbers"),
  consumerKey: secret,
  consumerSecret: secret,
  passkey: secret,
}).strict().refine((v) => v.kind === "PAYBILL" || v.tillNumber !== null, {
  path: ["tillNumber"], message: "Enter the till number customers pay to",
});

const Push = z.object({
  branchId: z.string().uuid("Choose a branch"),
  phone: z.string().transform((v, c) => {
    const p = normalizeKenyanPhone(v);
    if (!p) c.addIssue({ code: "custom", message: "Enter a Safaricom number, e.g. 0712 345 678" });
    return p ?? "";
  }),
  amountCents: z.number().int()
    .min(100, "M-Pesa needs at least KES 1")
    .max(25_000_000, "M-Pesa takes at most KES 250,000 in one payment")
    .refine((v) => v % 100 === 0, "M-Pesa takes whole shillings only"),
}).strict();

const BranchQuery = z.object({ branchId: z.string().uuid("Choose a branch") });

@Controller("mpesa")
export class MpesaController {
  constructor(@Inject(MpesaService) private readonly mpesa: MpesaService) {}

  @Get("settings")
  @RequirePermission("settings.manage")
  settings(@Ctx() ctx: RequestContext) {
    return this.mpesa.getSettings(ctx);
  }

  @Put("settings")
  @RequirePermission("settings.manage")
  save(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    return this.mpesa.saveSettings(ctx, parseBody(Settings, body));
  }

  @Post("settings/test")
  @HttpCode(200)
  @RequirePermission("settings.manage")
  test(@Ctx() ctx: RequestContext) {
    return this.mpesa.testConnection(ctx);
  }

  /** Whether the till can send prompts. */
  @Get("ready")
  @RequirePermission("sales.sell")
  ready(@Ctx() ctx: RequestContext) {
    return this.mpesa.ready(ctx);
  }

  /** Send a payment prompt to the customer's phone. */
  @Post("stk-push")
  @RequirePermission("sales.sell")
  push(@Ctx() ctx: RequestContext, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    return this.mpesa.push(ctx, key, parseBody(Push, body));
  }

  @Get("stk-push/:id")
  @RequirePermission("sales.sell")
  status(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.mpesa.status(ctx, id);
  }

  /** Paid by prompt but not on a sale yet, at one branch. */
  @Get("unclaimed")
  @RequirePermission("sales.sell")
  unclaimed(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    return this.mpesa.unclaimed(ctx, parseBody(BranchQuery, query).branchId);
  }

  /** Safaricom calls this when a prompt ends. No session: the token in the address is the proof. */
  @Public()
  @Post("callback/:id/:token")
  @HttpCode(200)
  async callback(@Param("id", ParseUUIDPipe) id: string, @Param("token") token: string, @Body() body: unknown) {
    await this.mpesa.callback(id, token, body);
    return { ResultCode: 0, ResultDesc: "Accepted" };
  }
}