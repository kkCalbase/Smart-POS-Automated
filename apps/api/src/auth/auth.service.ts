import { ForbiddenException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import pg from "pg";
import {
  branches, dummyHash, isValidPin, rolePermissions, roles, sessions, tenants, tills, userRoles, users,
  verifySecret, type Tx,
} from "@kyapta/db";
import { CONFIG, POOL, type Config } from "../config.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../tenancy/audit.service.js";
import { hashToken, newSessionToken } from "./tokens.js";
import type { RequestContext } from "../common/context.js";

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const BLOCKED_TENANT = new Set(["SUSPENDED", "CANCELLED"]);

export interface LoginInput {
  businessCode: string;
  email: string;
  password: string;
  kind: "WEB" | "POS";
  deviceId?: string;
  ip: string | null;
}

export interface SessionOut {
  token: string;
  expiresAt: string;
  userId: string;
  tenantId: string;
}

const GENERIC = "Business code, email or password is incorrect";

@Injectable()
export class AuthService {
  constructor(
    @Inject(POOL) private readonly pool: pg.Pool,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private ttlHours(kind: "WEB" | "POS") {
    return kind === "POS" ? this.config.POS_SESSION_TTL_HOURS : this.config.SESSION_TTL_HOURS;
  }

  /** Password login. Same error and timing whether the user exists or not. */
  async login(input: LoginInput): Promise<SessionOut> {
    const found = await this.pool.query<{
      tenant_id: string; tenant_status: string; user_id: string; password_hash: string | null;
      user_status: string; failed_logins: number; locked_until: Date | null;
    }>("select * from auth_find_user($1, $2)", [input.businessCode.trim().toLowerCase(), input.email.trim()]);
    const row = found.rows[0];

    if (!row) {
      await verifySecret(await dummyHash(), input.password);
      throw new UnauthorizedException(GENERIC);
    }
    const actor = { tenantId: row.tenant_id, userId: row.user_id, ip: input.ip, deviceId: input.deviceId ?? null };

    if (row.locked_until && row.locked_until > new Date()) {
      throw new UnauthorizedException("Account is locked after too many failed attempts. Try again later.");
    }
    const ok = await verifySecret(row.password_hash, input.password);
    if (!ok || row.user_status !== "ACTIVE") {
      await this.tdb.runForTenant(row.tenant_id, async (tx) => {
        const failed = row.failed_logins + 1;
        await tx.update(users).set({
          failedLogins: failed,
          lockedUntil: failed >= MAX_FAILED ? sql`now() + make_interval(mins => ${LOCK_MINUTES})` : null,
        }).where(eq(users.id, row.user_id));
        await this.audit.record(tx, actor, { action: "auth.login_failed", entityType: "user", entityId: row.user_id });
      });
      throw new UnauthorizedException(GENERIC);
    }
    if (BLOCKED_TENANT.has(row.tenant_status)) {
      throw new ForbiddenException("This business account is suspended. Contact Kyapta support.");
    }

    return this.tdb.runForTenant(row.tenant_id, async (tx) => {
      await tx.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, row.user_id));
      const out = await this.createSession(tx, row.tenant_id, row.user_id, input.kind, input.deviceId, input.ip);
      await this.audit.record(tx, actor, { action: "auth.login", entityType: "user", entityId: row.user_id, after: { kind: input.kind } });
      return out;
    });
  }

  
  async pinSwitch(ctx: RequestContext, userId: string, pin: string): Promise<SessionOut> {
    if (ctx.sessionKind !== "POS") throw new ForbiddenException("PIN sign-in only works on a POS terminal");
    return this.signInWithPin(ctx.tenantId, userId, pin, {
      deviceId: ctx.deviceId ?? undefined, ip: ctx.ip, ttlHours: this.ttlHours("POS"),
      audit: { action: "auth.pin_switch", after: { from: ctx.userId } },
    });
  }

  /**
   * Till mode (Feature 8): on a computer set up as a till, a cashier taps their name
   * and enters their PIN. Only people who can sell at the till's branch are allowed.
   * The session lasts one working day, and is tied to the till so removing the till
   * signs them out.
   */
  async tillSignIn(till: { id: string; tenantId: string; branchId: string; name: string }, userId: string, pin: string, ip: string | null) {
    const allowed = await this.tdb.runForTenant(till.tenantId, async (tx) =>
      (await this.tillRoster(tx, till.branchId)).some((p) => p.id === userId));
    if (!allowed) throw new UnauthorizedException("Wrong PIN");
    return this.signInWithPin(till.tenantId, userId, pin, {
      deviceId: till.id, ip, ttlHours: this.config.SESSION_TTL_HOURS,
      audit: { action: "auth.pin_login", after: { till: till.name } },
    });
  }

  /** Staff who can sign in at a till at this branch: active, with a PIN, allowed to sell there. */
  async tillRoster(tx: Tx, branchId: string): Promise<{ id: string; fullName: string }[]> {
    return tx.selectDistinct({ id: users.id, fullName: users.fullName })
      .from(users)
      .innerJoin(userRoles, eq(userRoles.userId, users.id))
      .innerJoin(rolePermissions, eq(rolePermissions.roleId, userRoles.roleId))
      .where(and(
        eq(users.status, "ACTIVE"),
        sql`${users.pinHash} is not null`,
        eq(rolePermissions.permissionCode, "sales.sell"),
        sql`(${userRoles.branchId} is null or ${userRoles.branchId} = ${branchId})`,
      ))
      .orderBy(users.fullName);
  }

  /** Checks a PIN with the same lockout as passwords, and opens a session if it is right. */
  private async signInWithPin(tenantId: string, userId: string, pin: string, opts: {
    deviceId?: string; ip: string | null; ttlHours: number;
    audit: { action: string; after: Record<string, unknown> };
  }): Promise<SessionOut> {
    if (!isValidPin(pin)) throw new UnauthorizedException("PIN must be 4 digits");
    const actor = { tenantId, userId, ip: opts.ip, deviceId: opts.deviceId ?? null };
    return this.tdb.runForTenant(tenantId, async (tx) => {
      const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
      if (!u || u.status !== "ACTIVE" || !u.pinHash) return "WRONG" as const;
      if (u.lockedUntil && u.lockedUntil > new Date()) return "LOCKED" as const;
      const ok = await verifySecret(u.pinHash, pin);
      if (!ok) {
        const failed = u.failedLogins + 1;
        await tx.update(users).set({
          failedLogins: failed,
          lockedUntil: failed >= MAX_FAILED ? sql`now() + make_interval(mins => ${LOCK_MINUTES})` : null,
        }).where(eq(users.id, u.id));
        await this.audit.record(tx, actor, { action: "auth.pin_failed", entityType: "user", entityId: u.id });
        return failed >= MAX_FAILED ? "LOCKED" as const : "WRONG" as const;
      }
      await tx.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, u.id));
      const out = await this.createSession(tx, tenantId, u.id, "POS", opts.deviceId, opts.ip, opts.ttlHours);
      await this.audit.record(tx, actor, { action: opts.audit.action, entityType: "user", entityId: u.id, after: opts.audit.after });
      return out;
    }).then((out) => {
      // the failed-attempt counter must commit, so the error is thrown after the transaction
      if (out === "LOCKED") throw new UnauthorizedException(`Too many wrong PINs. Try again in ${LOCK_MINUTES} minutes or ask a manager.`);
      if (out === "WRONG") throw new UnauthorizedException("Wrong PIN");
      return out;
    });
  }

  async logout(ctx: RequestContext): Promise<void> {
    await this.tdb.run(ctx, async (tx) => {
      await tx.update(sessions).set({ revokedAt: sql`now()` })
        .where(and(eq(sessions.id, ctx.sessionId), isNull(sessions.revokedAt)));
      await this.audit.record(tx, ctx, { action: "auth.logout", entityType: "session", entityId: ctx.sessionId });
    });
  }

  /** Resolve a bearer token to a request context. Null if invalid, expired or revoked. */
  async resolve(token: string, ip: string | null): Promise<RequestContext | null> {
    const res = await this.pool.query<{
      session_id: string; tenant_id: string; user_id: string; kind: "WEB" | "POS"; expires_at: Date;
      revoked_at: Date | null; tenant_status: string; user_status: string; device_id: string | null;
    }>("select * from auth_find_session($1)", [hashToken(token)]);
    const s = res.rows[0];
    if (!s || s.revoked_at || s.expires_at <= new Date() || s.user_status !== "ACTIVE") return null;
    if (BLOCKED_TENANT.has(s.tenant_status)) return null;

    const perms = await this.tdb.runForTenant(s.tenant_id, (tx) => this.permissionsOf(tx, s.user_id));
    return {
      tenantId: s.tenant_id,
      tenantStatus: s.tenant_status,
      userId: s.user_id,
      sessionId: s.session_id,
      sessionKind: s.kind,
      permissions: perms,
      ip,
      deviceId: s.device_id,
    };
  }

  async permissionsOf(tx: Tx, userId: string): Promise<Set<string>> {
    const rows = await tx
      .selectDistinct({ code: rolePermissions.permissionCode })
      .from(userRoles)
      .innerJoin(rolePermissions, eq(rolePermissions.roleId, userRoles.roleId))
      .where(eq(userRoles.userId, userId));
    return new Set(rows.map((r) => r.code));
  }

  async me(ctx: RequestContext) {
    return this.tdb.run(ctx, async (tx) => {
      const [u] = await tx.select({ id: users.id, fullName: users.fullName, email: users.email })
        .from(users).where(eq(users.id, ctx.userId));
      const [t] = await tx.select({ id: tenants.id, name: tenants.name, slug: tenants.slug, status: tenants.status,
        kraPin: tenants.kraPin, vatRegistered: tenants.vatRegistered }).from(tenants);
      const myRoles = await tx.select({ name: roles.name, branchId: userRoles.branchId })
        .from(userRoles).innerJoin(roles, eq(roles.id, userRoles.roleId)).where(eq(userRoles.userId, ctx.userId));
      // signed in at a till (Feature 8): which one, so the till screens can use its branch
      const [till] = ctx.deviceId && /^[0-9a-f-]{36}$/i.test(ctx.deviceId)
        ? await tx.select({ id: tills.id, name: tills.name, branchId: tills.branchId, branchName: branches.name })
          .from(tills).innerJoin(branches, eq(branches.id, tills.branchId)).where(eq(tills.id, ctx.deviceId))
        : [];
      return {
        user: u, tenant: t, roles: myRoles, permissions: [...ctx.permissions].sort(), sessionKind: ctx.sessionKind,
        till: till ?? null,
      };
    });
  }

  private async createSession(tx: Tx, tenantId: string, userId: string, kind: "WEB" | "POS",
                              deviceId: string | undefined, ip: string | null, ttlHours = this.ttlHours(kind)): Promise<SessionOut> {
    const { token, hash } = newSessionToken();
    const expiresAt = new Date(Date.now() + ttlHours * 3600_000);
    await tx.insert(sessions).values({ tenantId, userId, tokenHash: hash, kind, deviceId: deviceId ?? null, ip, expiresAt });
    return { token, expiresAt: expiresAt.toISOString(), userId, tenantId };
  }
}