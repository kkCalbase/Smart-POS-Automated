import { Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { IdempotencyService } from "../tenancy/idempotency.service.js";
import { SalesService } from "./sales.service.js";

const cents = z.number().int().min(0).max(100_000_000_000);

const Payment = z.object({
  /** ACCOUNT: the customer pays this part later (Feature 11) */
  method: z.enum(["CASH", "MPESA", "CARD", "ACCOUNT"]),
  amountCents: cents.min(1, "Enter the amount paid"),
  reference: z.string().trim().toUpperCase().max(40).transform((v) => (v === "" ? null : v)).nullable().default(null),
  /** paid by a prompt on the customer's phone (Feature 10) instead of a typed-in code */
  mpesaRequestId: z.string().uuid().nullable().default(null),
}).refine((p) => p.method !== "MPESA" || p.mpesaRequestId !== null || (p.reference !== null && /^[A-Z0-9]{10}$/.test(p.reference)), {
  path: ["reference"], message: "Enter the 10-character M-Pesa code from the customer's message, e.g. SLK4H7Q2XP",
}).refine((p) => p.mpesaRequestId === null || p.method === "MPESA", {
  path: ["mpesaRequestId"], message: "Only M-Pesa payments come from a prompt",
}).refine((p) => p.method !== "MPESA" || p.amountCents % 100 === 0, {
  path: ["amountCents"], message: "M-Pesa takes whole shillings only",
});

const CreateSale = z.object({
  branchId: z.string().uuid("Choose a branch"),
  lines: z.array(z.object({
    productId: z.string().uuid(),
    qtyMilli: z.number().int().min(1, "Quantity must be more than zero").max(1_000_000_000),
  })).min(1, "The cart is empty").max(500),
  cartDiscountCents: cents.default(0),
  payments: z.array(Payment).min(1, "Add a payment").max(5),
  expectedTotalCents: cents,
  /** who the sale is for; needed when part of it goes on account */
  customerId: z.string().uuid().nullable().default(null),
}).strict().refine((s) => s.customerId !== null || s.payments.every((p) => p.method !== "ACCOUNT"), {
  path: ["customerId"], message: "Choose the customer who will pay later",
}).refine((s) => s.payments.filter((p) => p.method === "ACCOUNT").length <= 1, {
  path: ["payments"], message: "Put the amount on account once",
});

const ListQuery = z.object({
  branchId: z.string().uuid("Choose a branch"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-07").optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const VoidBody = z.object({
  reason: z.string().trim().min(3, "Say why the sale is being voided").max(300),
}).strict();

@Controller("sales")
export class SalesController {
  constructor(
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /** Complete a sale at the till. Send an Idempotency-Key so a retry never charges twice. */
  @Post()
  @RequirePermission("sales.sell")
  async create(@Ctx() ctx: RequestContext, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    const input = parseBody(CreateSale, body);
    const { value, replayed } = await this.idem.run(ctx, key, input, (tx) => this.sales.create(tx, ctx, input));
    return { ...value, replayed };
  }

  /** GET /sales?branchId=...&date=2026-12-07 (default: today in Nairobi) */
  @Get()
  @RequirePermission("sales.sell")
  list(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    const q = parseBody(ListQuery, query);
    return this.sales.list(ctx, q.branchId, q.date, q.limit);
  }

  /** GET /sales/by-number/HQ-RCP-000123 */
  @Get("by-number/:number")
  @RequirePermission("sales.sell")
  byNumber(@Ctx() ctx: RequestContext, @Param("number") number: string) {
    return this.sales.findByNumber(ctx, number);
  }

  @Get(":id")
  @RequirePermission("sales.sell")
  get(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.sales.get(ctx, id);
  }

  @Post(":id/void")
  @RequirePermission("sales.void")
  async void(
    @Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string,
    @Body() body: unknown, @Headers("idempotency-key") key?: string,
  ) {
    const { reason } = parseBody(VoidBody, body);
    const { value, replayed } = await this.idem.run(ctx, key, { id, reason }, (tx) => this.sales.void(tx, ctx, id, reason));
    return { ...value, replayed };
  }
}