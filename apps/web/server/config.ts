import pg from "pg";
import { promisify } from "node:util";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import {
  accountExists,
  findAccountByIdForLogin,
  findAccountForLogin,
  migrate,
  provision,
} from "@cms/core";
import { usernameSchema, type RegistrationMode } from "@cms/core/model";
import { z } from "zod";

const derive = promisify(scrypt);

export function serverConfig(env: NodeJS.ProcessEnv) {
  const secure = !!env.RAILWAY_PROJECT_ID || env.NODE_ENV === "production";
  const trustProxyHops = env.TRUST_PROXY_HOPS
    ? z.coerce.number().int().min(1).max(10).parse(env.TRUST_PROXY_HOPS)
    : 1;
  const rawReg = env.CMS_REGISTRATION?.trim();
  const registration: RegistrationMode = rawReg
    ? z.enum(["open", "invite", "off"]).parse(rawReg)
    : "open";
  const signupCode =
    registration === "invite"
      ? z
          .string()
          .trim()
          .min(
            8,
            "CMS_SIGNUP_CODE must be at least 8 characters when CMS_REGISTRATION=invite",
          )
          .max(512)
          .parse(env.CMS_SIGNUP_CODE)
      : undefined;
  return {
    secure,
    host: secure ? "0.0.0.0" : env.HOST?.trim() || "0.0.0.0",
    port: Number(env.PORT ?? 4380),
    tailscaleHost: secure ? undefined : env.TAILSCALE_DEV_HOST,
    trustProxyHops,
    registration,
    signupCode,
  };
}

export function verifySignupCode(expected: string, provided?: string) {
  const candidate = (provided ?? "").trim();
  if (!candidate) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(a, b);
}

const RAILWAY_PROXY_HOST = /^[a-z0-9-]+\.proxy\.rlwy\.net$/i;

export function normalizeDatabaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    return url;
  }
  const host = parsed.hostname.replace(/\.$/, "");
  const sslModes = parsed.searchParams.getAll("sslmode");
  if (
    !RAILWAY_PROXY_HOST.test(host) ||
    sslModes.length === 0 ||
    !sslModes.every((mode) => mode.toLowerCase() === "require") ||
    parsed.searchParams.has("uselibpqcompat") ||
    parsed.searchParams.has("sslrootcert")
  ) {
    return url;
  }
  parsed.searchParams.set("uselibpqcompat", "true");
  return parsed.toString();
}

export function poolFor(
  url = z.string().min(1).parse(process.env.DATABASE_URL),
) {
  const pool = new pg.Pool({
    connectionString: normalizeDatabaseUrl(url),
    connectionTimeoutMillis: 5000,
    max: 12,
    options: "-c timezone=UTC",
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

async function checkPasswordHash(
  row:
    | {
        id: string;
        auth_subject: string;
        password_hash: string;
        credential_version: number;
        session_version?: number;
      }
    | undefined,
  password: string,
) {
  const [salt, digest] = String(row?.password_hash ?? "missing:").split(":");
  const candidate = (await derive(password, salt, 64)) as Buffer;
  const expected =
    digest && /^[0-9a-f]{128}$/i.test(digest)
      ? Buffer.from(digest, "hex")
      : undefined;
  return row && expected && timingSafeEqual(candidate, expected)
    ? {
        accountId: row.id,
        username: row.auth_subject,
        credentialVersion: row.credential_version,
        sessionVersion: row.session_version ?? 0,
      }
    : undefined;
}

export async function login(pool: pg.Pool, subject: string, password: string) {
  const row = await findAccountForLogin(pool, subject);
  return checkPasswordHash(row, password);
}

export async function verifyPasswordForAccount(
  row:
    | {
        id: string;
        auth_subject: string;
        password_hash: string;
        credential_version: number;
        session_version?: number;
      }
    | undefined,
  password: string,
) {
  return checkPasswordHash(row, password);
}

export async function verifyAccountPassword(
  pool: pg.Pool,
  accountId: string,
  password: string,
) {
  const row = await findAccountByIdForLogin(pool, accountId);
  return checkPasswordHash(row, password);
}

export function ownerUsername(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.OWNER_USERNAME?.trim();
  return raw ? usernameSchema.parse(raw) : "paul";
}

export async function install(pool: pg.Pool) {
  await migrate(pool);
  if (process.env.OWNER_PASSWORD) {
    const owner = ownerUsername();
    const ownerPassword = z.string().min(16).parse(process.env.OWNER_PASSWORD);
    if (!(await accountExists(pool, owner)))
      await provision(pool, owner, await hash(ownerPassword));
  }
}
