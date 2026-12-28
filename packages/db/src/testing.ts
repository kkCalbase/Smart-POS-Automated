import { randomBytes } from "node:crypto";
import pg from "pg";
import { migrate } from "./migrate.js";
import { loadEnv, requireEnv } from "./env.js";

export interface TestDatabase {
  adminUrl: string;
  appUrl: string;
  name: string;
  drop(): Promise<void>;
}

function withDatabase(url: string, db: string, user?: { name: string; password: string }): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) {
    u.username = user.name;
    u.password = user.password;
  }
  return u.toString();
}

export async function createTestDatabase(): Promise<TestDatabase> {
  loadEnv();
  const base = requireEnv("DATABASE_ADMIN_URL");
  const name = `kyapta_test_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const adminUrl = withDatabase(base, name);
  await migrate(adminUrl, () => {});
  const appUrl = withDatabase(base, name, { name: "kyapta_app", password: "kyapta_app" });
  return {
    adminUrl,
    appUrl,
    name,
    async drop() {
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}