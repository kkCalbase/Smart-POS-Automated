import { z } from "zod";

/** An empty line in .env (KEY=) means "not set". */
const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const Env = z.object({
  DATABASE_URL: z.string().url(),
  API_PORT: z.coerce.number().int().positive().default(
  Number(process.env.PORT) || 4000
),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().max(168).default(12),
  POS_SESSION_TTL_HOURS: z.coerce.number().int().positive().max(720).default(72),
  /** 32 random bytes as 64 hex characters. Encrypts each business's M-Pesa keys at rest. */
  DATA_ENCRYPTION_KEY: optional(z.string().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters (32 bytes)")),
  /** This API's public https address, for Safaricom's payment callbacks. Unset on a laptop: the till then asks Safaricom instead. */
  MPESA_CALLBACK_URL: optional(z.string().url().startsWith("https://", "must start with https://")),
  /** Only for tests: send Daraja calls here instead of Safaricom. */
  MPESA_DARAJA_URL: optional(z.string().url()),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}

export const CONFIG = Symbol("CONFIG");
export const DB = Symbol("DB");
export const POOL = Symbol("POOL");