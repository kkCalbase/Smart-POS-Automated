# Kyapta Solutions

Multi-tenant, offline-first retail and wholesale commerce platform: POS, inventory, invoicing, purchasing, payments, KRA eTIMS and M-Pesa.
**Innovate • Automate • Grow.**

This repository is **Sprint 0: the foundation**. Every later module (catalog, inventory, POS, invoicing) is built on the patterns here.

## What's in the box

| Path | What it is |
| --- | --- |
| `packages/money` | Money and VAT rules shared by the server and the offline POS: integer cents, quantities in thousandths, VAT-inclusive and exclusive pricing, per-line tax, cart discount allocation, cash rounding |
| `packages/db` | PostgreSQL schema and migrations, **Row-Level Security** on every tenant table, append-only hash-chained audit log, gap-free document numbering, idempotency keys, tenant provisioning, seed |
| `apps/api` | NestJS REST API: login (password + 4-digit POS PIN switching), sessions, RBAC permission guard, read-only/suspended subscription handling, idempotent writes, audit log + chain verification, branches |
| `apps/web` | Next.js back office: sign-in and a dashboard (branches, permissions, audit log) |

## Rules every module must follow

1. **Touch tenant data only through `TenantDb.run(ctx, tx => …)`.** It opens a transaction with `app.tenant_id` set; PostgreSQL RLS filters every query. The API connects as `kyapta_app`, which cannot bypass RLS.
2. **Money is integer cents** (`@kyapta/money`). Never floats. Quantities are integer thousandths.
3. **Writes that create things take an `Idempotency-Key`** and run through `IdempotencyService.run`, so retries and offline re-sends never duplicate.
4. **Every change writes an audit row in the same transaction** (`AuditService.record`).
5. **Guard routes with `@RequirePermission("…")`.** Routes are private by default; `@Public()` opts out.
6. **Ledgers are append-only.** Corrections are new entries, never edits (audit log today; stock and journal next).

## Run it locally

Requirements: Node 22+, pnpm 10, Docker (or a local PostgreSQL 16).

```bash
cp .env.example .env
pnpm install
pnpm db:up                         # PostgreSQL in Docker
export $(grep -v '^#' .env | xargs)
pnpm db:migrate && pnpm db:seed    # demo business "demo-duka"
pnpm build
pnpm --filter @kyapta/api dev      # http://localhost:4000
pnpm --filter @kyapta/web dev

```bash
export DATABASE_ADMIN_URL=postgres://kyapta_admin:kyapta_admin@localhost:5432/kyapta
pnpm test
```

Each integration test run creates and drops its own database. Covered today (55 tests):

- **Money:** VAT extraction and addition, discounts before tax, exact cart-discount allocation, cash rounding, 2,000 randomised carts where net + tax always equals total
- **Tenant isolation:** no tenant set = no rows; a tenant cannot read, update, delete or insert another tenant's data, even by ID; cannot escalate role; setting does not leak across pooled connections
- **Audit:** per-tenant hash chain, updates and deletes refused, tampering by a database admin detected
- **Numbering:** gap-free under 40 concurrent requests with rollbacks
- **API:** login errors don't reveal whether a business or user exists, lockout after 5 failures, permissions enforced, idempotent create (retry replays, different body = 422, 8 racing requests create one branch), PIN switching only on POS sessions and only within the business, read-only and suspended subscriptions, logout revokes

## API so far

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/health` | public |
| POST | `/auth/login` | public (`kind: WEB` sets an httpOnly cookie; `POS` returns a Bearer token) |
| POST | `/auth/pin-switch` | POS session |
| POST | `/auth/logout` | signed in |
| GET | `/auth/me` | signed in |
| GET | `/branches` | signed in |
| POST | `/branches` | `branches.manage` + `Idempotency-Key` |
| GET | `/audit-logs` | `audit.view` |
| GET | `/audit-logs/verify` | `audit.view` |

## Next: Sprint 1

Onboarding endpoint (wraps `provisionTenant`), user and role management screens, warehouses and locations, tenant settings, plans/limits/feature flags, terminal registration.
