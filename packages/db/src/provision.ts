import pg from "pg";
import { DEFAULT_ROLES, DEFAULT_SEQUENCES } from "./roles.js";
import { hashSecret } from "./passwords.js";

export interface ProvisionInput {
  slug: string;
  name: string;
  kraPin?: string;
  vatRegistered?: boolean;
  branch: { code: string; name: string };
  owner: { fullName: string; email: string; password: string; pin?: string };
}

export interface ProvisionResult {
  tenantId: string;
  branchId: string;
  ownerId: string;
  roleIds: Record<string, string>;
}

export async function provisionTenant(adminUrl: string, input: ProvisionInput): Promise<ProvisionResult> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("begin");
    const tenant = await client.query<{ id: string }>(
      `insert into tenants (slug, name, kra_pin, vat_registered) values ($1, $2, $3, $4) returning id`,
      [input.slug, input.name, input.kraPin ?? null, input.vatRegistered ?? false],
    );
    const tenantId = tenant.rows[0]!.id;
    const branch = await client.query<{ id: string }>(
      `insert into branches (tenant_id, code, name) values ($1, $2, $3) returning id`,
      [tenantId, input.branch.code, input.branch.name],
    );
    const branchId = branch.rows[0]!.id;

    const roleIds: Record<string, string> = {};
    for (const [name, perms] of Object.entries(DEFAULT_ROLES)) {
      const r = await client.query<{ id: string }>(
        `insert into roles (tenant_id, name, is_system) values ($1, $2, true) returning id`,
        [tenantId, name],
      );
      const roleId = r.rows[0]!.id;
      roleIds[name] = roleId;
      for (const code of perms) {
        await client.query(
          `insert into role_permissions (tenant_id, role_id, permission_code) values ($1, $2, $3)`,
          [tenantId, roleId, code],
        );
      }
    }

    const owner = await client.query<{ id: string }>(
      `insert into users (tenant_id, email, full_name, password_hash, pin_hash)
       values ($1, $2, $3, $4, $5) returning id`,
      [
        tenantId,
        input.owner.email,
        input.owner.fullName,
        await hashSecret(input.owner.password),
        input.owner.pin ? await hashSecret(input.owner.pin) : null,
      ],
    );
    const ownerId = owner.rows[0]!.id;
    await client.query(
      `insert into user_roles (tenant_id, user_id, role_id, branch_id) values ($1, $2, $3, null)`,
      [tenantId, ownerId, roleIds.Owner],
    );

    for (const s of DEFAULT_SEQUENCES) {
      await client.query(
        `insert into document_sequences (tenant_id, scope, doc_type, prefix) values ($1, $2, $3, $4)`,
        [tenantId, input.branch.code, s.docType, `${input.branch.code}-${s.prefix}`],
      );
    }
    await client.query("commit");
    return { tenantId, branchId, ownerId, roleIds };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    await client.end();
  }
}
