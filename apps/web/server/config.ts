import pg from "pg";
import { promisify } from "node:util";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import {
  accountExists,
  findAccountForLogin,
  migrate,
  provision,
} from "@cms/core";
import { z } from "zod";
const derive = promisify(scrypt);
export function serverConfig(env: NodeJS.ProcessEnv) {
  const secure = !!env.RAILWAY_PROJECT_ID || env.NODE_ENV === "production";
  return {
    secure,
    host: secure ? "0.0.0.0" : env.HOST?.trim() || "0.0.0.0",
    port: Number(env.PORT ?? 4380),
    tailscaleHost: secure ? undefined : env.TAILSCALE_DEV_HOST,
  };
}
export function poolFor(
  url = z.string().min(1).parse(process.env.DATABASE_URL),
) {
  const pool = new pg.Pool({
    connectionString: url,
    connectionTimeoutMillis: 5000,
    max: 12,
  });
  pool.on("error", () => console.error("database connection lost"));
  return pool;
}
export async function hash(password: string) {
  const salt = randomBytes(24).toString("hex");
  return (
    salt + ":" + ((await derive(password, salt, 64)) as Buffer).toString("hex")
  );
}
export async function login(pool: pg.Pool, subject: string, password: string) {
  const row = await findAccountForLogin(pool, subject);
  const [salt, digest] = String(row?.password_hash ?? "missing:").split(":");
  const candidate = (await derive(password, salt, 64)) as Buffer;
  const expected =
    digest && /^[0-9a-f]{128}$/i.test(digest)
      ? Buffer.from(digest, "hex")
      : undefined;
  return row && expected && timingSafeEqual(candidate, expected)
    ? {
        accountId: row.id,
        credentialVersion: row.credential_version,
      }
    : undefined;
}
export async function install(pool: pg.Pool) {
  await migrate(pool);
  if (process.env.OWNER_PASSWORD) {
    const ownerPassword = z.string().min(16).parse(process.env.OWNER_PASSWORD);
    if (!(await accountExists(pool, "paul")))
      await provision(pool, "paul", await hash(ownerPassword));
  }
}
