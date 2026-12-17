import { Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { normalizeKenyanPhone } from "../mpesa/phone.js";
import { CustomersService } from "./customers.service.js";

const empty = (v: string) => (v === "" ? null : v);
const phone = z.string().trim().transform((v, c) => {
  if (v === "") return null;
  const p = normalizeKenyanPhone(v);
  if (!p) c.addIssue({ code: "custom", message: "Enter a Kenyan mobile number, e.g. 0712 345 678" });
  return p;
});
const kraPin = z.string().trim().toUpperCase().transform(empty).nullable()
  .refine((v) => v === null || /^[AP][0-9]{9}[A-Z]$/.test(v), "A KRA PIN looks like P051234567X");
const money = z.number().int().max(100_000_000_000);

const Details = {
  name: z.string().trim().min(2, "Enter the customer's name").max(120),
  phone: phone.nullable(),
  kraPin,
  notes: z.string().trim().max(500).transform(empty).nullable(),
  creditLimitCents: money.min(0, "The credit limit cannot be negative"),
};

const Create = z.object({
  ...Details,
  phone: Details.phone.default(null),
  kraPin: Details.kraPin.default(null),
  notes: Details.notes.default(null),
  creditLimitCents: Details.creditLimitCents.default(0),
}).strict();

const Update = z.object({
  name: Details.name.optional(),
  phone: Details.phone.optional(),
  kraPin: Details.kraPin.optional(),
  notes: Details.notes.optional(),
  creditLimitCents: Details.creditLimitCents.optional(),
  isActive: z.boolean().optional(),
}).strict();

const Payment = z.object({
  branchId: z.string().uuid("Choose a branch"),
  method: z.enum(["CASH", "MPESA", "CARD"]),
  amountCents: money.min(1, "Enter the amount paid"),
  reference: z.string().trim().toUpperCase().max(40).transform(empty).nullable().default(null),
  mpesaRequestId: z.string().uuid().nullable().default(null),
  note: z.string().trim().max(300).transform(empty).nullable().default(null),
}).strict().refine((p) => p.method !== "MPESA" || p.mpesaRequestId !== null || (p.reference !== null && /^[A-Z0-9]{10}$/.test(p.reference)), {
  path: ["reference"], message: "Enter the 10-character M-Pesa code from the customer's message, e.g. SLK4H7Q2XP",
}).refine((p) => p.method !== "MPESA" || p.amountCents % 100 === 0, {
  path: ["amountCents"], message: "M-Pesa takes whole shillings only",
}).refine((p) => p.mpesaRequestId === null || p.method === "MPESA", {
  path: ["mpesaRequestId"], message: "Only M-Pesa payments come from a prompt",
});

const Adjust = z.object({
  branchId: z.string().uuid("Choose a branch"),
  amountCents: money.min(-100_000_000_000).refine((v) => v !== 0, "Enter an amount"),
  reason: z.string().trim().min(3, "Say why the balance is being changed").max(300),
}).strict();

const ListQuery = z.object({
  search: z.string().max(80).optional(),
  owing: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
});

@Controller("customers")
export class CustomersController {
  constructor(@Inject(CustomersService) private readonly customers: CustomersService) {}

  /** GET /customers?search=wanjiru&owing=true */
  @Get()
  @RequirePermission("customers.view")
  list(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    return this.customers.list(ctx, parseBody(ListQuery, query));
  }

  @Get(":id")
  @RequirePermission("customers.view")
  get(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.customers.get(ctx, id);
  }

  @Post()
  @RequirePermission("customers.manage")
  create(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    return this.customers.create(ctx, parseBody(Create, body));
  }

  @Patch(":id")
  @RequirePermission("customers.manage")
  update(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.customers.update(ctx, id, parseBody(Update, body));
  }

  /** Money paid off the account: cash into the till drawer, M-Pesa (code or prompt), or card. */
  @Post(":id/payments")
  @RequirePermission("sales.sell")
  pay(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    return this.customers.receivePayment(ctx, key, id, parseBody(Payment, body));
  }

  /** A manager's correction, with a reason: a debt from the old book, or one written off. */
  @Post(":id/adjustments")
  @RequirePermission("customers.credit")
  adjust(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.customers.adjust(ctx, id, parseBody(Adjust, body));
  }
}