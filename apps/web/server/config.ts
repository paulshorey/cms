import pg from "pg";
import { validateTestUrl } from "./test-database.ts";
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
export const CMS_RAILWAY_PROJECT_ID = "4aca05eb-4793-4607-b6d1-fbfa4b0087b4";
export const CMS_RAILWAY_DEV_ENVIRONMENT_ID =
  "e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab";
export const CMS_RAILWAY_PROD_ENVIRONMENT_ID =
  "416d1151-7baa-4709-80a1-83409cba630e";
export const S3_KEYS = [
  "BUCKET",
  "ENDPOINT",
  "REGION",
  "ACCESS_KEY_ID",
  "SECRET_ACCESS_KEY",
] as const;

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly target?: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function parsePgUrl(raw: string): URL | null {
  const parsed = URL.parse(raw);
  return parsed?.protocol === "postgresql:" || parsed?.protocol === "postgres:"
    ? parsed
    : null;
}

export function describeDatabaseTarget(url: string): string {
  const parsed = parsePgUrl(url);
  if (
    !parsed ||
    !/^[\w.:\[\]-]*$/.test(parsed.hostname) ||
    !/^\/[\w.-]*$/.test(parsed.pathname)
  )
    return "database";
  return (parsed.host || "local-socket") + parsed.pathname;
}

// Pin the non-secret routing information obtained from the dev environment.
// Detect stale or overridden settings without requiring Railway access at boot.
export function devTarget(env: NodeJS.ProcessEnv): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        describeDatabaseTarget(env.DATABASE_URL ?? ""),
        env.BUCKET,
        env.ENDPOINT,
        env.REGION,
      ]),
    )
    .digest("hex");
}

export function validateDevUrl(raw: string): URL {
  const url = parsePgUrl(raw);
  // pg accepts host, port and other connection overrides in the query.
  // Permit only the TLS settings used with the public proxy.
  if (
    !url ||
    !RAILWAY_PROXY_HOST.test(url.hostname) ||
    !url.port ||
    url.pathname !== "/railway" ||
    url.hash ||
    !["require", "verify-ca", "verify-full"].includes(
      url.searchParams.get("sslmode") ?? "",
    ) ||
    [...url.searchParams.keys()].some(
      (key) =>
        !["sslmode", "sslrootcert", "uselibpqcompat"].includes(key) ||
        url.searchParams.getAll(key).length !== 1,
    )
  )
    throw new ConfigError(
      "Expected Railway dev DATABASE_PUBLIC_URL with TLS. Check shell overrides and run pnpm env:sync.",
    );
  return url;
}

export function validateDatabaseTargetForEnv(env: NodeJS.ProcessEnv) {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl)
    throw new ConfigError(
      "Missing DATABASE_URL. For local development run pnpm env:sync.",
    );
  const databaseTarget = describeDatabaseTarget(databaseUrl);
  const onRailway = !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  const bucket = env.BUCKET?.trim();
  if (env.NODE_ENV === "test") {
    try {
      validateTestUrl(databaseUrl);
    } catch {
      throw new ConfigError(
        "Tests require a loopback PostgreSQL URL without query parameters.",
      );
    }
    if (
      onRailway ||
      !env.STORAGE_DIR?.trim() ||
      S3_KEYS.some((key) => env[key]?.trim())
    )
      throw new ConfigError(
        "Tests require temporary STORAGE_DIR and no Railway or S3 settings.",
      );
    return { databaseUrl, databaseTarget, bucket: undefined };
  }

  if (env.STORAGE_DIR?.trim())
    throw new ConfigError(
      "STORAGE_DIR is reserved for isolated tests. Unset it and run pnpm env:sync.",
    );
  if (!onRailway) validateDevUrl(databaseUrl);
  const missing = S3_KEYS.filter((key) => !env[key]?.trim());
  if (missing.length)
    throw new ConfigError(
      "Missing S3 configuration (" +
        missing.join(", ") +
        "). For local development run pnpm env:sync.",
      databaseTarget,
    );
  const endpoint = URL.parse(env.ENDPOINT!);
  if (
    !endpoint ||
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search ||
    endpoint.pathname !== "/"
  )
    throw new ConfigError(
      "Expected an HTTPS S3 ENDPOINT without credentials, path or query.",
    );

  if (onRailway) {
    // Railway private DNS is scoped to this service's environment.
    const production =
      env.RAILWAY_ENVIRONMENT_ID === CMS_RAILWAY_PROD_ENVIRONMENT_ID;
    const parsed = parsePgUrl(databaseUrl);
    if (
      env.RAILWAY_PROJECT_ID !== CMS_RAILWAY_PROJECT_ID ||
      (!production &&
        env.RAILWAY_ENVIRONMENT_ID !== CMS_RAILWAY_DEV_ENVIRONMENT_ID) ||
      !parsed ||
      parsed.host !== "postgres.railway.internal:5432" ||
      parsed.pathname !== "/railway" ||
      parsed.search ||
      parsed.hash ||
      !bucket?.startsWith(production ? "production-files-" : "files-")
    )
      throw new ConfigError(
        "Check the CMS Railway environment and private database and bucket references.",
      );
  } else if (
    !bucket?.startsWith("files-") ||
    env.CMS_DEV_TARGET !== devTarget(env)
  ) {
    throw new ConfigError(
      "Database and bucket must match the synced Railway dev settings. Check shell overrides and run pnpm env:sync.",
      databaseTarget,
    );
  }
  return { databaseUrl, databaseTarget, bucket };
}

export function validateStartupConfig(env: NodeJS.ProcessEnv) {
  const { databaseUrl, databaseTarget, bucket } =
    validateDatabaseTargetForEnv(env);
  const sessionSecret = env.SESSION_SECRET?.trim() ?? "";
  if (sessionSecret.length < 32) {
    throw new ConfigError(
      "SESSION_SECRET must be at least 32 characters. Run pnpm env:sync or set a random 32+ character value in apps/web/.env.",
      databaseTarget,
    );
  }
  let server: ReturnType<typeof serverConfig>;
  let limit: number | undefined;
  try {
    server = serverConfig(env);
    limit = z.coerce
      .number()
      .int()
      .positive()
      .optional()
      .parse(env.UPLOAD_LIMIT_BYTES);
  } catch (err) {
    throw new ConfigError(
      err instanceof z.ZodError
        ? "Invalid server environment configuration: " +
            err.issues.map((issue) => issue.message).join("; ")
        : err instanceof Error
          ? err.message
          : "Invalid server environment configuration",
      databaseTarget,
    );
  }
  return {
    databaseUrl,
    databaseTarget,
    sessionSecret,
    bucket,
    limit,
    ...server,
  };
}

export function normalizeDatabaseUrl(url: string): string {
  const parsed = parsePgUrl(url);
  if (!parsed) return url;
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
