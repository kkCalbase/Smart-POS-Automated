import { Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { IdempotencyService } from "../tenancy/idempotency.service.js";
import { ShiftsService } from "./shifts.service.js";

const cents = z.number().int().min(0).max(100_000_000_000);
const count = z.number().int().min(0, "Cannot be negative").max(100_000);

const OpenShift = z.object({
  branchId: z.string().uuid("Choose a branch"),
  openingFloatCents: cents,
}).strict();

const Movement = z.object({
  kind: z.enum(["PAY_IN", "PAY_OUT", "DROP"]),
  amountCents: cents.min(1, "Enter an amount"),
  reason: z.string().trim().min(3, "Say what the cash is for").max(200),
}).strict();

const CloseShift = z.object({
  countedCashCents: cents,
  denominations: z.object({
    notes: z.object({ "1000": count, "500": count, "200": count, "100": count, "50": count }).partial().strict(),
    coinsCents: cents,
  }).strict().nullable().default(null),
  note: z.string().trim().max(300).transform((v) => (v === "" ? null : v)).nullable().default(null),
}).strict();

const ListQuery = z.object({
  branchId: z.string().uuid("Choose a branch"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-07").optional(),
});

@Controller("shifts")
export class ShiftsController {
  constructor(
    @Inject(ShiftsService) private readonly shifts: ShiftsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /** The caller's open shift, or null. */
  @Get("current")
  @RequirePermission("sales.sell")
  current(@Ctx() ctx: RequestContext) {
    return this.shifts.current(ctx);
  }

  /** All shifts at a branch on a day: managers only. */
  @Get()
  @RequirePermission("reports.view")
  list(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    const q = parseBody(ListQuery, query);
    return this.shifts.list(ctx, q.branchId, q.date);
  }

  @Get(":id")
  @RequirePermission("sales.sell")
  get(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.shifts.get(ctx, id);
  }

  @Post()
  @RequirePermission("sales.sell")
  async open(@Ctx() ctx: RequestContext, @Body() body: unknown, @Headers("idempotency-key") key?: string) {
    const input = parseBody(OpenShift, body);
    const { value } = await this.idem.run(ctx, key, input, (tx) => this.shifts.open(tx, ctx, input.branchId, input.openingFloatCents));
    return value;
  }

  /** Cash drop to the safe, pay-in of change, or pay-out to a supplier. */
  @Post(":id/movements")
  @RequirePermission("sales.sell")
  async movement(
    @Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string,
    @Body() body: unknown, @Headers("idempotency-key") key?: string,
  ) {
    const m = parseBody(Movement, body);
    const { value } = await this.idem.run(ctx, key, { id, ...m }, (tx) => this.shifts.addMovement(tx, ctx, id, m.kind, m.amountCents, m.reason));
    return value;
  }

  /** Count the drawer and close the shift. Returns the Z report. */
  @Post(":id/close")
  @RequirePermission("sales.sell")
  async close(
    @Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string,
    @Body() body: unknown, @Headers("idempotency-key") key?: string,
  ) {
    const input = parseBody(CloseShift, body);
    const { value } = await this.idem.run(ctx, key, { id, ...input }, (tx) => this.shifts.close(tx, ctx, id, input));
    return value;
  }
}