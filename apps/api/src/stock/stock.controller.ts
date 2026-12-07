import { Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { IdempotencyService } from "../tenancy/idempotency.service.js";
import { ADJUST_REASONS, StockService } from "./stock.service.js";

const MAX_QTY = 1_000_000_000; // a million units, in thousandths
const optionalText = (max: number) =>
  z.string().trim().max(max).transform((v) => (v === "" ? null : v)).nullable().default(null);

const ListQuery = z.object({
  branchId: z.string().uuid("Choose a branch"),
  q: z.string().trim().max(100).optional().transform((v) => v || undefined),
  categoryId: z.string().uuid().optional(),
  filter: z.enum(["ALL", "LOW", "OUT"]).default("ALL"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const Receive = z.object({
  branchId: z.string().uuid("Choose a branch"),
  supplierName: optionalText(120),
  supplierRef: optionalText(60),
  note: optionalText(300),
  lines: z.array(z.object({
    productId: z.string().uuid("Choose a product"),
    qtyMilli: z.number().int().min(1, "Quantity must be more than zero").max(MAX_QTY),
    unitCostCents: z.number().int().min(0).max(100_000_000_000).nullable().default(null),
  })).min(1, "Add at least one product").max(500),
}).strict();

const Adjust = z.object({
  branchId: z.string().uuid("Choose a branch"),
  productId: z.string().uuid("Choose a product"),
  mode: z.enum(["COUNT", "CHANGE"]),
  qtyMilli: z.number().int().min(-MAX_QTY).max(MAX_QTY),
  reason: z.enum(ADJUST_REASONS, "Choose a reason"),
  note: optionalText(300),
}).strict()
  .refine((v) => v.mode !== "COUNT" || v.qtyMilli >= 0, { path: ["qtyMilli"], message: "A count cannot be negative" })
  .refine((v) => v.mode !== "CHANGE" || v.qtyMilli !== 0, { path: ["qtyMilli"], message: "Enter how many to add or remove" });

const ReorderLevel = z.object({
  reorderLevelMilli: z.number().int().min(0, "Cannot be negative").max(MAX_QTY),
}).strict();

const BranchQuery = z.object({
  branchId: z.string().uuid("Choose a branch"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller("stock")
export class StockController {
  constructor(
    @Inject(StockService) private readonly stock: StockService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /** GET /stock?branchId=...&filter=LOW */
  @Get()
  @RequirePermission("catalog.view")
  list(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    return this.stock.list(ctx, parseBody(ListQuery, query));
  }

  /** GET /stock/movements/:productId?branchId=... : the ledger for one product */
  @Get("movements/:productId")
  @RequirePermission("catalog.view")
  movements(@Ctx() ctx: RequestContext, @Param("productId", ParseUUIDPipe) productId: string, @Query() query: unknown) {
    const q = parseBody(BranchQuery, query);
    return this.stock.movements(ctx, q.branchId, productId, q.limit);
  }

  @Put("levels/:branchId/:productId")
  @RequirePermission("inventory.receive")
  setReorderLevel(
    @Ctx() ctx: RequestContext,
    @Param("branchId", ParseUUIDPipe) branchId: string,
    @Param("productId", ParseUUIDPipe) productId: string,
    @Body() body: unknown,
  ) {
    return this.stock.setReorderLevel(ctx, branchId, productId, parseBody(ReorderLevel, body).reorderLevelMilli);
  }

  @Get("receipts")
  @RequirePermission("catalog.view")
  receipts(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    const q = parseBody(BranchQuery, query);
    return this.stock.listReceipts(ctx, q.branchId, q.limit);
  }

  @Get("receipts/:id")
  @RequirePermission("catalog.view")
  receipt(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.stock.getReceipt(ctx, id);
  }

  /** Receive a delivery: one goods received note (GRN) with its lines. */
  @Post("receipts")
  @RequirePermission("inventory.receive")
  async receive(@Ctx() ctx: RequestContext, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    const input = parseBody(Receive, body);
    const { value, replayed } = await this.idem.run(ctx, key, input, (tx) => this.stock.receive(tx, ctx, input));
    return { ...value, replayed };
  }

  /** Correct stock after a count, damage, theft and so on. Always needs a reason. */
  @Post("adjustments")
  @RequirePermission("inventory.adjust")
  async adjust(@Ctx() ctx: RequestContext, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    const input = parseBody(Adjust, body);
    const { value, replayed } = await this.idem.run(ctx, key, input, (tx) => this.stock.adjust(tx, ctx, input));
    return { ...value, replayed };
  }
}