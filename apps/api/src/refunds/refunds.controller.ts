import { Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { IdempotencyService } from "../tenancy/idempotency.service.js";
import { RefundsService } from "./refunds.service.js";

const CreateRefund = z.object({
  saleId: z.string().uuid(),
  branchId: z.string().uuid("Choose the branch where the goods came back"),
  lines: z.array(z.object({
    saleLineId: z.string().uuid(),
    qtyMilli: z.number().int().min(1, "Quantity must be more than zero").max(1_000_000_000),
  })).min(1, "Choose at least one item to refund").max(500),
  restock: z.boolean(),
  method: z.enum(["CASH", "MPESA", "CARD", "ACCOUNT"]),
  reference: z.string().trim().toUpperCase().max(40).transform((v) => (v === "" ? null : v)).nullable().default(null),
  shiftId: z.string().uuid().nullable().default(null),
  reason: z.string().trim().min(3, "Say why the goods came back").max(300),
}).strict().refine((r) => r.method !== "MPESA" || (r.reference !== null && /^[A-Z0-9]{10}$/.test(r.reference)), {
  path: ["reference"], message: "Enter the 10-character M-Pesa code of the money sent back",
});

@Controller("refunds")
export class RefundsController {
  constructor(
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /** Refund some or all of a sale. Send an Idempotency-Key so a retry never pays out twice. */
  @Post()
  @RequirePermission("sales.refund")
  async create(@Ctx() ctx: RequestContext, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    const input = parseBody(CreateRefund, body);
    const { value, replayed } = await this.idem.run(ctx, key, input, (tx) => this.refunds.create(tx, ctx, input));
    return { ...value, replayed };
  }

  /** The credit note, for printing. */
  @Get(":id")
  @RequirePermission("sales.sell")
  get(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.refunds.get(ctx, id);
  }
}