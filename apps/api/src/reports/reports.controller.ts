import { Controller, Get, Inject, Query } from "@nestjs/common";
import { z } from "zod";
import { Ctx, type RequestContext } from "../common/context.js";
import { RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { ReportsService } from "./reports.service.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-08")
  // 2026-02-30 would quietly become 2 March: a real date reads back unchanged
  .refine((d) => { const t = Date.parse(`${d}T00:00:00Z`); return !Number.isNaN(t) && new Date(t).toISOString().startsWith(d); }, "Not a real date");

const SummaryQuery = z.object({
  from: day,
  to: day,
  branchId: z.string().uuid().optional(),
});

@Controller("reports")
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  /** GET /reports/summary?from=2026-12-01&to=2026-12-08[&branchId=...] */
  @Get("summary")
  @RequirePermission("reports.view")
  summary(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    return this.reports.summary(ctx, parseBody(SummaryQuery, query));
  }

  /** Stock running out and tills still open, for the dashboard. */
  @Get("alerts")
  @RequirePermission("reports.view")
  alerts(@Ctx() ctx: RequestContext) {
    return this.reports.alerts(ctx);
  }
}