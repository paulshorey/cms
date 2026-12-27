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
const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]"]);
const REQUIRED_S3_ENV_KEYS = [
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
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "postgresql:" || parsed.protocol === "postgres:"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function parseLibpqKeyword(raw: string, key: string): string | undefined {
  const match = new RegExp(
    `(?:^|\\s)${key}=(?:'([^']*)'|"([^"]*)"|(\\S+))`,
  ).exec(raw);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function normalizedHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

export function describeDatabaseTarget(url: string): string {
  const trimmed = url.trim();
  const parsed = parsePgUrl(trimmed);
  if (parsed) {
    const host = normalizedHost(parsed.hostname);
    const dbPath =
      parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "/";
    if (host) {
      return `${host}${parsed.port ? `:${parsed.port}` : ""}${dbPath}`;
    }
    return `local-socket${dbPath}`;
  }
  const host = parseLibpqKeyword(trimmed, "host");
  const port = parseLibpqKeyword(trimmed, "port");
  const dbname = parseLibpqKeyword(trimmed, "dbname");
  if (host || dbname) {
    const hostLabel =
      !host || host.startsWith("/")
        ? "local-socket"
        : `${normalizedHost(host)}${port ? `:${port}` : ""}`;
    return `${hostLabel}/${dbname ?? ""}`;
  }
  return "database";
}

export function isLocalDatabaseUrl(url: string): boolean {
  const trimmed = url.trim();
  const parsed = parsePgUrl(trimmed);
  if (parsed) {
    const host = normalizedHost(parsed.hostname);
    if (LOCAL_HOSTS.has(host)) return true;
    const queryHost = parsed.searchParams.get("host")?.trim();
    if (
      queryHost &&
      (queryHost.startsWith("/") || LOCAL_HOSTS.has(normalizedHost(queryHost)))
    )
      return true;
    return false;
  }
  const host = parseLibpqKeyword(trimmed, "host");
  if (!host) return true;
  return host.startsWith("/") || LOCAL_HOSTS.has(normalizedHost(host));
}

export function isRailwayInternalDatabaseUrl(url: string): boolean {
  const parsed = parsePgUrl(url.trim());
  if (parsed) {
    return normalizedHost(parsed.hostname).endsWith(".railway.internal");
  }
  const host = parseLibpqKeyword(url.trim(), "host");
  return !!host && normalizedHost(host).endsWith(".railway.internal");
}

export function validateDatabaseTargetForEnv(
  env: NodeJS.ProcessEnv,
  options: { allowLocalFlag?: boolean } = {},
): { databaseUrl: string; databaseTarget: string } {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ConfigError(
      "Missing DATABASE_URL. Run pnpm env:sync to configure apps/web/.env for Railway dev.",
    );
  }
  const databaseTarget = describeDatabaseTarget(databaseUrl);
  const onRailway = !!env.RAILWAY_PROJECT_ID;
  const allowLocal =
    !!env.STORAGE_DIR?.trim() ||
    (!!options.allowLocalFlag && env.CMS_ALLOW_LOCAL_DB === "1");
  if (!onRailway && !allowLocal) {
    if (isLocalDatabaseUrl(databaseUrl)) {
      throw new ConfigError(
        `DATABASE_URL points to a local database (${databaseTarget}), but local development uses the shared Railway dev database and S3 bucket. Run pnpm env:sync to update apps/web/.env.`,
        databaseTarget,
      );
    }
    if (isRailwayInternalDatabaseUrl(databaseUrl)) {
      throw new ConfigError(
        `DATABASE_URL points to a private Railway hostname (${databaseTarget}) that is unreachable outside Railway. Run pnpm env:sync or use Railway's DATABASE_PUBLIC_URL.`,
        databaseTarget,
      );
    }
  }
  return { databaseUrl, databaseTarget };
}

export function validateStartupConfig(env: NodeJS.ProcessEnv) {
  const { databaseUrl, databaseTarget } = validateDatabaseTargetForEnv(env);
  const sessionSecret = env.SESSION_SECRET?.trim() ?? "";
  if (sessionSecret.length < 32) {
    throw new ConfigError(
      "SESSION_SECRET must be at least 32 characters. Run pnpm env:sync or set a random 32+ character value in apps/web/.env.",
      databaseTarget,
    );
  }
  const bucket = env.BUCKET?.trim() || undefined;
  const localDir = env.STORAGE_DIR?.trim() || undefined;
  if (!bucket && (env.RAILWAY_PROJECT_ID || !localDir)) {
    throw new ConfigError(
      "Missing S3 bucket configuration (BUCKET, ENDPOINT, REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY). Run pnpm env:sync to configure apps/web/.env for Railway dev.",
      databaseTarget,
    );
  }
  if (bucket) {
    const missing = REQUIRED_S3_ENV_KEYS.filter((key) => !env[key]?.trim());
    if (missing.length) {
      throw new ConfigError(
        `Missing S3 configuration (${missing.join(", ")}). Run pnpm env:sync to configure apps/web/.env for Railway dev.`,
        databaseTarget,
      );
    }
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
  const host = normalizedHost(parsed.hostname);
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
