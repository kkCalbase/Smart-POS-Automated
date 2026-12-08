import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pg from "pg";
import { branches, sessions, tenants, tills, users } from "@kyapta/db";
import { POOL } from "../config.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { AuthService } from "../auth/auth.service.js";
import { hashToken, newSessionToken } from "../auth/tokens.js";
import type { RequestContext } from "../common/context.js";

const BLOCKED_TENANT = new Set(["SUSPENDED", "CANCELLED"]);

export interface TillKey { id: string; tenantId: string; branchId: string; name: string }

@Injectable()
export class TillsService {
  constructor(
    @Inject(POOL) private readonly pool: pg.Pool,
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  /** Turns the manager's computer into a till. Their own session ends, so the till starts at the staff screen. */
  create(ctx: RequestContext, branchId: string, name: string) {
    if (ctx.sessionKind !== "WEB") throw new ForbiddenException("Sign in with your email and password to set up a till");
    return this.tdb.run(ctx, async (tx) => {
      const [b] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId));
      if (!b) throw new NotFoundException("Branch not found");
      const { token, hash } = newSessionToken();
      const [till] = await tx.insert(tills).values({ tenantId: ctx.tenantId, branchId, name, tokenHash: hash, createdBy: ctx.userId })
        .returning({ id: tills.id })
        .catch((err: unknown) => {
          const code = ((err as { cause?: { code?: string } }).cause ?? err) as { code?: string };
          if (code.code === "23505") throw new ConflictException({ message: `There is already a till called "${name}" at this branch`, issues: [{ path: "name", message: "Choose another name" }] });
          throw err;
        });
      await tx.update(sessions).set({ revokedAt: sql`now()` }).where(eq(sessions.id, ctx.sessionId));
      await this.audit.record(tx, ctx, { action: "till.create", entityType: "till", entityId: till!.id, after: { name, branchId } });
      return { id: till!.id, name, token };
    });
  }

  list(ctx: RequestContext) {
    return this.tdb.run(ctx, async (tx) => {
      const rows = await tx.select({
        id: tills.id, name: tills.name, branchName: branches.name, createdBy: users.fullName,
        createdAt: tills.createdAt, lastSeenAt: tills.lastSeenAt, revokedAt: tills.revokedAt,
        signedIn: sql<number>`(select count(*) from sessions s where s.device_id = ${tills.id}::text
                                 and s.revoked_at is null and s.expires_at > now())`.mapWith(Number),
      }).from(tills)
        .innerJoin(branches, eq(branches.id, tills.branchId))
        .leftJoin(users, eq(users.id, tills.createdBy))
        .orderBy(sql`${tills.revokedAt} is not null`, desc(tills.createdAt));
      return rows.map((r) => ({
        ...r, createdAt: r.createdAt.toISOString(), lastSeenAt: r.lastSeenAt?.toISOString() ?? null,
        revokedAt: r.revokedAt?.toISOString() ?? null,
      }));
    });
  }

  /** A lost or stolen till: cut it off and sign out anyone on it. */
  revoke(ctx: RequestContext, id: string) {
    return this.tdb.run(ctx, async (tx) => {
      const [t] = await tx.update(tills).set({ revokedAt: sql`now()`, revokedBy: ctx.userId })
        .where(and(eq(tills.id, id), isNull(tills.revokedAt))).returning({ name: tills.name });
      if (!t) throw new NotFoundException("Till not found, or already removed");
      await tx.update(sessions).set({ revokedAt: sql`now()` })
        .where(and(eq(sessions.deviceId, id), isNull(sessions.revokedAt)));
      await this.audit.record(tx, ctx, { action: "till.remove", entityType: "till", entityId: id, after: { name: t.name } });
      return { removed: true };
    });
  }

  //  the till itself (no one signed in)

  /** Which business and till this computer is, and who can sign in here. */
  async info(token: string | null) {
    const till = await this.resolve(token);
    return this.tdb.runForTenant(till.tenantId, async (tx) => {
      await tx.update(tills).set({ lastSeenAt: sql`now()` }).where(eq(tills.id, till.id));
      const [business] = await tx.select({ name: tenants.name }).from(tenants);
      const [branch] = await tx.select({ name: branches.name }).from(branches).where(eq(branches.id, till.branchId));
      const staff = await this.auth.tillRoster(tx, till.branchId);
      return { till: { id: till.id, name: till.name }, business: business!.name, branch: branch!.name, staff };
    });
  }

  async signIn(token: string | null, userId: string, pin: string, ip: string | null) {
    return this.auth.tillSignIn(await this.resolve(token), userId, pin, ip);
  }

  private async resolve(token: string | null): Promise<TillKey> {
    if (!token) throw new UnauthorizedException({ code: "NOT_A_TILL", message: "This computer is not set up as a till" });
    const res = await this.pool.query<{
      till_id: string; tenant_id: string; branch_id: string; name: string; revoked_at: Date | null; tenant_status: string;
    }>("select * from auth_find_till($1)", [hashToken(token)]);
    const t = res.rows[0];
    if (!t || t.revoked_at) throw new UnauthorizedException({ code: "NOT_A_TILL", message: "This till has been removed. A manager can set it up again." });
    if (BLOCKED_TENANT.has(t.tenant_status)) throw new ForbiddenException("This business account is suspended. Contact Kyapta support.");
    return { id: t.till_id, tenantId: t.tenant_id, branchId: t.branch_id, name: t.name };
  }
}