import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Ctx, clientIp, type RequestContext } from "../common/context.js";
import { Public, RequirePermission } from "../common/decorators.js";
import { parseBody } from "../common/zod.js";
import { readCookie, SESSION_COOKIE, TILL_COOKIE } from "../auth/tokens.js";
import { TillsService } from "./tills.service.js";

const CreateTill = z.object({
  branchId: z.string().uuid("Choose a branch"),
  name: z.string().trim().min(1, "Give the till a name, e.g. Till 1").max(40),
}).strict();

const SignIn = z.object({
  userId: z.string().uuid(),
  pin: z.string().regex(/^\d{4}$/, "PIN must be 4 digits"),
}).strict();

const secure = () => process.env.NODE_ENV === "production";

@Controller()
export class TillsController {
  constructor(@Inject(TillsService) private readonly tills: TillsService) {}

  // managers

  /** Make this computer a till. Sets the till key and ends the manager's own session here. */
  @Post("tills")
  @RequirePermission("reports.view")
  async create(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const input = parseBody(CreateTill, body);
    const till = await this.tills.create(ctx, input.branchId, input.name);
    res.cookie(TILL_COOKIE, till.token, {
      httpOnly: true, sameSite: "lax", secure: secure(), path: "/", maxAge: 400 * 24 * 3600_000,
    });
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    return { id: till.id, name: till.name };
  }

  @Get("tills")
  @RequirePermission("reports.view")
  list(@Ctx() ctx: RequestContext) {
    return this.tills.list(ctx);
  }

  @Post("tills/:id/remove")
  @HttpCode(200)
  @RequirePermission("reports.view")
  remove(@Ctx() ctx: RequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.tills.revoke(ctx, id);
  }

  // the till screen

  /** Who can sign in at this till. Works before anyone is signed in, using the till key. */
  @Public()
  @Get("till")
  info(@Req() req: Request) {
    return this.tills.info(readCookie(req.headers.cookie, TILL_COOKIE));
  }

  /** A cashier taps their name and enters their PIN. */
  @Public()
  @Post("till/sign-in")
  @HttpCode(200)
  async signIn(@Req() req: Request, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const { userId, pin } = parseBody(SignIn, body);
    const session = await this.tills.signIn(readCookie(req.headers.cookie, TILL_COOKIE), userId, pin, clientIp(req));
    res.cookie(SESSION_COOKIE, session.token, {
      httpOnly: true, sameSite: "lax", secure: secure(), path: "/", expires: new Date(session.expiresAt),
    });
    return { userId: session.userId, expiresAt: session.expiresAt };
  }

  /** Stop using this computer as a till (it forgets the key; a manager should also remove it). */
  @Public()
  @Post("till/forget")
  @HttpCode(204)
  forget(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(TILL_COOKIE, { path: "/" });
  }
}