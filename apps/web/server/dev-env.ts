import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  access as fsAccess,
  chmod,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SchemaError, verifySchema } from "@cms/core";
import {
  describeDatabaseTarget,
  isLocalDatabaseUrl,
  isRailwayInternalDatabaseUrl,
  poolFor,
  validateStartupConfig,
} from "./config.ts";

const exec = promisify(execFile);

export const CMS_RAILWAY_PROJECT_ID = "4aca05eb-4793-4607-b6d1-fbfa4b0087b4";
export const CMS_RAILWAY_DEV_ENVIRONMENT_ID =
  "e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab";
export const RAILWAY_GRAPHQL_ENDPOINT =
  "https://backboard.railway.com/graphql/v2";

export const SYNCED_DEV_KEYS = [
  "DATABASE_URL",
  "BUCKET",
  "ENDPOINT",
  "REGION",
  "ACCESS_KEY_ID",
  "SECRET_ACCESS_KEY",
] as const;

export type SyncedDevEnv = Record<(typeof SYNCED_DEV_KEYS)[number], string>;

const STRONG_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ENV_PATH = join(WEB_ROOT, ".env");

function stripUnquotedComment(raw: string, nodeEnv: boolean): string {
  if (nodeEnv) {
    const hash = raw.indexOf("#");
    return (hash === -1 ? raw : raw.slice(0, hash)).trim();
  }
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteEnvValue(raw: string, nodeEnv = false): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const quote = trimmed[0];
  if (quote === "'" || (nodeEnv && (quote === '"' || quote === "`"))) {
    const close = trimmed.indexOf(quote, 1);
    if (close !== -1) {
      const rest = trimmed.slice(close + 1).trim();
      if (!rest || rest.startsWith("#")) return trimmed.slice(1, close);
    }
  } else if (quote === '"') {
    let out = "";
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === "n") {
          out += "\n";
          i++;
          continue;
        }
        if (['"', "\\", "$", "`"].includes(next)) {
          out += next;
          i++;
          continue;
        }
      }
      if (ch === '"') {
        const rest = trimmed.slice(i + 1).trim();
        if (!rest || rest.startsWith("#")) return out;
        break;
      }
      out += ch;
    }
  }
  return stripUnquotedComment(trimmed, nodeEnv);
}

export function extractShellSecret(
  content: string,
  name: string,
): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid environment variable name: ${name}`);
  }
  let found: string | undefined;
  const pattern = new RegExp(`^(?:export\\s+)?${name}\\s*=(.*)$`);
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = pattern.exec(trimmed);
    if (!match) continue;
    const val = unquoteEnvValue(match[1], false);
    if (val) found = val;
  }
  return found;
}

export function ensureRequiredSslMode(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("${{")) {
    throw new Error("DATABASE_PUBLIC_URL is missing or unresolved");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("DATABASE_PUBLIC_URL is not a valid PostgreSQL URL");
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      "DATABASE_PUBLIC_URL must use postgresql:// or postgres://",
    );
  }
  if (isLocalDatabaseUrl(trimmed)) {
    throw new Error("DATABASE_PUBLIC_URL must not point to a local database");
  }
  if (isRailwayInternalDatabaseUrl(trimmed)) {
    throw new Error(
      "DATABASE_PUBLIC_URL must not point to a private *.railway.internal host",
    );
  }
  const modes = parsed.searchParams
    .getAll("sslmode")
    .map((m) => m.trim().toLowerCase());
  if (modes.length === 0) {
    parsed.searchParams.set("sslmode", "require");
  } else if (modes.length !== 1 || !STRONG_SSL_MODES.has(modes[0])) {
    throw new Error(
      "DATABASE_PUBLIC_URL must use sslmode=require, verify-ca, or verify-full",
    );
  }
  return parsed.toString();
}

export function formatEnvValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Environment values must be single-line strings");
  }
  if (!/[#\s"'`]/.test(value)) {
    return value;
  }
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes("`")) return `\`${value}\``;
  if (!value.includes('"') && !value.includes("\\n")) return `"${value}"`;
  throw new Error(
    "Environment value cannot be safely quoted for Node --env-file",
  );
}

export function mergeEnvContent(
  existing: string | null,
  updates: SyncedDevEnv,
  defaults: { port: string; sessionSecret: string },
): { content: string; generatedSessionSecret: boolean } {
  const syncedSet = new Set<string>(SYNCED_DEV_KEYS);
  const seen = new Set<string>();
  const lines: string[] = [];
  let hasValidSessionSecret = false;
  let generatedSessionSecret = false;

  if (existing === null) {
    lines.push(
      "# Synced from Railway dev by `pnpm env:sync` (see apps/web/.env.example for optional overrides).",
    );
  } else {
    for (const rawLine of existing.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      const match =
        trimmed && !trimmed.startsWith("#")
          ? /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(trimmed)
          : null;
      if (!match) {
        lines.push(rawLine);
        continue;
      }
      const key = match[1];
      const value = unquoteEnvValue(match[2], true);
      if (syncedSet.has(key)) {
        if (!seen.has(key)) {
          lines.push(
            `${key}=${formatEnvValue(updates[key as keyof SyncedDevEnv])}`,
          );
          seen.add(key);
        }
        continue;
      }
      if (key === "SESSION_SECRET") {
        if (seen.has(key)) continue;
        seen.add(key);
        if (value.length >= 32) {
          hasValidSessionSecret = true;
          lines.push(rawLine);
        } else {
          generatedSessionSecret = true;
          hasValidSessionSecret = true;
          lines.push(
            `SESSION_SECRET=${formatEnvValue(defaults.sessionSecret)}`,
          );
        }
        continue;
      }
      if (key === "PORT") {
        if (seen.has(key)) continue;
        seen.add(key);
        lines.push(value ? rawLine : `PORT=${formatEnvValue(defaults.port)}`);
        continue;
      }
      seen.add(key);
      lines.push(rawLine);
    }
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
  }

  for (const key of SYNCED_DEV_KEYS) {
    if (!seen.has(key)) {
      lines.push(`${key}=${formatEnvValue(updates[key])}`);
      seen.add(key);
    }
  }
  if (!seen.has("PORT")) {
    lines.push(`PORT=${formatEnvValue(defaults.port)}`);
  }
  if (!hasValidSessionSecret) {
    generatedSessionSecret = true;
    lines.push(`SESSION_SECRET=${formatEnvValue(defaults.sessionSecret)}`);
  }

  return {
    content: lines.join("\n") + "\n",
    generatedSessionSecret,
  };
}

export function parsePgToolMajorVersion(output: string): number | null {
  const match = /\b(\d+)(?:\.\d+)?\b/.exec(output);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) && major > 0 ? major : null;
}

async function railwayGraphql<T>(
  token: string,
  query: string,
  variables: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const response = await fetchImpl(RAILWAY_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`Railway API request failed with HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    data?: T;
    errors?: { message?: string }[];
  };
  if (payload.errors?.length) {
    const messages = payload.errors
      .map((e) => e.message ?? "GraphQL error")
      .join("; ");
    throw new Error(`Railway API error: ${messages}`);
  }
  if (!payload.data) {
    throw new Error("Railway API returned an empty response");
  }
  return payload.data;
}

export async function resolveRailwayDevConfig(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SyncedDevEnv> {
  const meta = await railwayGraphql<{
    project: {
      id: string;
      name: string;
      environments: { edges: { node: { id: string; name: string } }[] };
      services: { edges: { node: { id: string; name: string } }[] };
    } | null;
  }>(
    token,
    `query($projectId: String!) {
      project(id: $projectId) {
        id
        name
        environments { edges { node { id name } } }
        services { edges { node { id name } } }
      }
    }`,
    { projectId: CMS_RAILWAY_PROJECT_ID },
    fetchImpl,
  );
  if (!meta.project) {
    throw new Error("CMS Railway project not found for the provided token");
  }
  const envNode = meta.project.environments.edges
    .map((e) => e.node)
    .find((n) => n.id === CMS_RAILWAY_DEV_ENVIRONMENT_ID);
  if (!envNode || envNode.name.toLowerCase() !== "dev") {
    throw new Error("Expected Railway dev environment was not found");
  }
  const services = meta.project.services.edges.map((e) => e.node);
  const webService = services.find((s) => s.name === "apps/web");
  const pgService = services.find((s) => s.name === "Postgres");
  if (!webService || !pgService) {
    throw new Error(
      "Expected Railway services apps/web and Postgres were not found",
    );
  }

  const vars = await railwayGraphql<{
    web: Record<string, string | null>;
    pg: Record<string, string | null>;
  }>(
    token,
    `query($projectId: String!, $envId: String!, $webId: String!, $pgId: String!) {
      web: variables(projectId: $projectId, environmentId: $envId, serviceId: $webId)
      pg: variables(projectId: $projectId, environmentId: $envId, serviceId: $pgId)
    }`,
    {
      projectId: CMS_RAILWAY_PROJECT_ID,
      envId: CMS_RAILWAY_DEV_ENVIRONMENT_ID,
      webId: webService.id,
      pgId: pgService.id,
    },
    fetchImpl,
  );

  const databaseUrl = ensureRequiredSslMode(vars.pg?.DATABASE_PUBLIC_URL ?? "");
  const requiredWebKeys = [
    "BUCKET",
    "ENDPOINT",
    "REGION",
    "ACCESS_KEY_ID",
    "SECRET_ACCESS_KEY",
  ] as const;
  const webValues = {} as Record<(typeof requiredWebKeys)[number], string>;
  for (const key of requiredWebKeys) {
    const raw = (vars.web?.[key] ?? "").trim();
    if (!raw || raw.includes("${{")) {
      throw new Error(
        `Missing or unresolved ${key} on Railway dev apps/web service`,
      );
    }
    webValues[key] = raw;
  }
  if (webValues.BUCKET.toLowerCase().startsWith("production-")) {
    throw new Error(
      `Refusing to sync production bucket (${webValues.BUCKET}) into local dev .env`,
    );
  }
  const endpointUrl = new URL(webValues.ENDPOINT);
  if (endpointUrl.protocol !== "https:") {
    throw new Error("Railway dev S3 ENDPOINT must use https://");
  }

  return {
    DATABASE_URL: databaseUrl,
    ...webValues,
  };
}

async function loadRailwayApiToken(env: NodeJS.ProcessEnv = process.env) {
  const direct = env.RAILWAY_API_TOKEN?.trim();
  if (direct) return direct;
  const secretsPath = join(homedir(), ".secrets.sh");
  try {
    const content = await readFile(secretsPath, "utf8");
    const extracted = extractShellSecret(content, "RAILWAY_API_TOKEN");
    if (extracted) return extracted;
  } catch {
    // Fall through to actionable error below.
  }
  throw new Error(
    "Missing RAILWAY_API_TOKEN. Export RAILWAY_API_TOKEN or add it to ~/.secrets.sh, or copy Railway dev's DATABASE_PUBLIC_URL and files bucket variables into apps/web/.env manually.",
  );
}

async function writePrivateFileAtomic(path: string, content: string) {
  const tmpPath = join(dirname(path), `.env.sync.${randomUUID()}`);
  const handle = await open(tmpPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await handle.close();
  try {
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function checkS3Access(env: {
  BUCKET: string;
  ENDPOINT: string;
  REGION: string;
  ACCESS_KEY_ID: string;
  SECRET_ACCESS_KEY: string;
}) {
  const client = new S3Client({
    endpoint: env.ENDPOINT,
    region: env.REGION,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: env.ACCESS_KEY_ID,
      secretAccessKey: env.SECRET_ACCESS_KEY,
    },
  });
  try {
    await client.send(new HeadBucketCommand({ Bucket: env.BUCKET }), {
      abortSignal: AbortSignal.timeout(10000),
    });
  } finally {
    client.destroy();
  }
}

async function syncCommand() {
  const token = await loadRailwayApiToken();
  const synced = await resolveRailwayDevConfig(token);
  let existing: string | null = null;
  try {
    existing = await readFile(DEFAULT_ENV_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const { content, generatedSessionSecret } = mergeEnvContent(
    existing,
    synced,
    {
      port: "4380",
      sessionSecret: randomBytes(32).toString("hex"),
    },
  );
  await writePrivateFileAtomic(DEFAULT_ENV_PATH, content);

  const dbTarget = describeDatabaseTarget(synced.DATABASE_URL);
  const endpointHost = new URL(synced.ENDPOINT).hostname;
  let schemaStatus = "schema verified";
  const pool = poolFor(synced.DATABASE_URL);
  try {
    await verifySchema(pool);
  } catch (err) {
    if (err instanceof SchemaError) {
      schemaStatus = `schema needs attention: ${err.message}`;
    } else {
      throw new Error(
        `Synced apps/web/.env, but could not connect to Railway dev database (${dbTarget})`,
      );
    }
  } finally {
    await pool.end().catch(() => {});
  }

  let s3Status = "bucket reachable";
  let s3Failed = false;
  try {
    await checkS3Access(synced);
  } catch {
    s3Failed = true;
    s3Status = "bucket check failed (verify credentials/network)";
  }

  console.log(`Synced apps/web/.env (mode 0600)`);
  console.log(`  db:      ${dbTarget} (${schemaStatus})`);
  console.log(
    `  storage: s3:${synced.BUCKET} (${synced.REGION}, ${endpointHost}; ${s3Status})`,
  );
  console.log(
    `  session: ${generatedSessionSecret ? "generated new local SESSION_SECRET" : "preserved existing SESSION_SECRET"}`,
  );
  if (s3Failed) process.exitCode = 1;
}

type CheckResult = {
  level: "ok" | "warn" | "fail";
  label: string;
  detail: string;
  fix?: string;
};

async function doctorCommand(args: string[]) {
  const devOnly = args.includes("--dev");
  const results: CheckResult[] = [];
  const record = (result: CheckResult) => {
    results.push(result);
    const tag =
      result.level === "ok"
        ? "[ok]  "
        : result.level === "warn"
          ? "[warn]"
          : "[fail]";
    console.log(`${tag} ${result.label}: ${result.detail}`);
    if (result.fix) console.log(`       fix: ${result.fix}`);
  };

  // 1. Node runtime
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor === 24) {
    record({
      level: "ok",
      label: "Node runtime",
      detail: `v${process.versions.node}`,
    });
  } else {
    record({
      level: "fail",
      label: "Node runtime",
      detail: `v${process.versions.node} (expected 24.x)`,
      fix: "nvm use",
    });
  }

  // 2. apps/web/.env presence & mode
  try {
    const info = await stat(DEFAULT_ENV_PATH);
    const mode = info.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      record({
        level: "warn",
        label: "apps/web/.env",
        detail: `present (mode 0${mode.toString(8)}, group/other readable)`,
        fix: "chmod 600 apps/web/.env",
      });
    } else {
      record({
        level: "ok",
        label: "apps/web/.env",
        detail: `present (mode 0${mode.toString(8)})`,
      });
    }
  } catch {
    record({
      level: "fail",
      label: "apps/web/.env",
      detail: "missing",
      fix: "pnpm env:sync",
    });
  }

  // 3. Startup config + Railway dev DB + S3 bucket
  let startup: ReturnType<typeof validateStartupConfig> | null = null;
  try {
    startup = validateStartupConfig(process.env);
    record({
      level: "ok",
      label: "Dev config",
      detail: `db=${startup.databaseTarget}, bucket=${startup.bucket ?? "local"}`,
    });
  } catch (err) {
    record({
      level: "fail",
      label: "Dev config",
      detail: err instanceof Error ? err.message : "Invalid configuration",
      fix: "pnpm env:sync",
    });
  }

  if (startup) {
    const pool = poolFor(startup.databaseUrl);
    try {
      await verifySchema(pool);
      record({
        level: "ok",
        label: "Railway dev DB",
        detail: `${startup.databaseTarget} connected and migrations verified`,
      });
    } catch (err) {
      record({
        level: "fail",
        label: "Railway dev DB",
        detail:
          err instanceof SchemaError
            ? `${startup.databaseTarget}: ${err.message}`
            : `Failed to connect to ${startup.databaseTarget} (${(err as { code?: string })?.code ?? "connection error"})`,
        fix:
          err instanceof SchemaError
            ? "pnpm db:migrate"
            : "pnpm env:sync (or verify Railway dev network access)",
      });
    } finally {
      await pool.end().catch(() => {});
    }

    if (startup.bucket) {
      try {
        await checkS3Access({
          BUCKET: startup.bucket,
          ENDPOINT: process.env.ENDPOINT!.trim(),
          REGION: process.env.REGION!.trim(),
          ACCESS_KEY_ID: process.env.ACCESS_KEY_ID!.trim(),
          SECRET_ACCESS_KEY: process.env.SECRET_ACCESS_KEY!.trim(),
        });
        record({
          level: "ok",
          label: "Railway dev S3",
          detail: `bucket ${startup.bucket} reachable`,
        });
      } catch (err) {
        record({
          level: "fail",
          label: "Railway dev S3",
          detail: `Could not access bucket ${startup.bucket} (${err instanceof Error ? err.name : "error"})`,
          fix: "pnpm env:sync",
        });
      }
    }
  }

  if (!devOnly) {
    // 4. Local Postgres for pnpm verify
    const testUrlRaw =
      process.env.CMS_TEST_ADMIN_URL ?? "postgresql://127.0.0.1/postgres";
    const testTarget = describeDatabaseTarget(testUrlRaw);
    let localPgMajor: number | null = null;
    try {
      const parsed = new URL(testUrlRaw);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
        throw new Error("CMS_TEST_ADMIN_URL must target a loopback host");
      }
      const admin = poolFor(parsed.href);
      try {
        const res = await admin.query<{ server_version_num: string }>(
          "SHOW server_version_num",
        );
        localPgMajor = Math.floor(
          Number(res.rows[0]?.server_version_num ?? "0") / 10000,
        );
        if (localPgMajor >= 16) {
          record({
            level: "ok",
            label: "Local test Postgres",
            detail: `${testTarget} (PostgreSQL ${localPgMajor})`,
          });
        } else {
          record({
            level: "fail",
            label: "Local test Postgres",
            detail: `${testTarget} is PostgreSQL ${localPgMajor} (requires 16+)`,
            fix: "brew install postgresql@18 && brew services start postgresql@18",
          });
        }
      } finally {
        await admin.end().catch(() => {});
      }
    } catch (err) {
      record({
        level: "fail",
        label: "Local test Postgres",
        detail: `Cannot connect to ${testTarget} (${(err as { code?: string })?.code ?? (err instanceof Error ? err.message : "error")})`,
        fix: "brew services start postgresql@18 (or set CMS_TEST_ADMIN_URL)",
      });
    }

    // 5. pg_dump & pg_restore version parity
    const minPgToolMajor = Math.max(localPgMajor ?? 16, 16);
    for (const tool of ["pg_dump", "pg_restore"] as const) {
      try {
        const { stdout } = await exec(tool, ["--version"]);
        const versionText = stdout.trim();
        const major = parsePgToolMajorVersion(versionText);
        if (major !== null && major < minPgToolMajor) {
          record({
            level: "fail",
            label: tool,
            detail: localPgMajor
              ? `${versionText} is older than local PostgreSQL ${localPgMajor}`
              : `${versionText} is older than required PostgreSQL 16+`,
            fix: `Ensure PostgreSQL ${minPgToolMajor}'s bin directory precedes older versions on PATH`,
          });
        } else {
          record({
            level: "ok",
            label: tool,
            detail: versionText,
          });
        }
      } catch {
        record({
          level: "fail",
          label: tool,
          detail: "not found on PATH",
          fix: "Add PostgreSQL 18 bin directory to PATH (e.g. /opt/homebrew/opt/postgresql@18/bin)",
        });
      }
    }

    // 6. Playwright Chromium
    try {
      const { chromium } = await import("playwright");
      const execPath = chromium.executablePath();
      await fsAccess(execPath);
      record({
        level: "ok",
        label: "Playwright Chromium",
        detail: "installed",
      });
    } catch {
      record({
        level: "fail",
        label: "Playwright Chromium",
        detail: "not installed",
        fix: "pnpm --filter @cms/web exec playwright install chromium",
      });
    }
  }

  if (results.some((r) => r.level === "fail")) {
    process.exitCode = 1;
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "sync") {
    await syncCommand();
  } else if (command === "check" || command === "doctor") {
    await doctorCommand(rest);
  } else {
    throw new Error("Expected 'sync' or 'check'");
  }
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
