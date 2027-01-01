import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  access as fsAccess,
  writeFile,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";
import { SchemaError, verifySchema } from "@cms/core";
import {
  describeDatabaseTarget,
  CMS_RAILWAY_DEV_ENVIRONMENT_ID,
  CMS_RAILWAY_PROJECT_ID,
  devTarget,
  S3_KEYS,
  validateDevUrl,
  poolFor,
  validateStartupConfig,
} from "./config.ts";
import { testAdminUrl } from "./test-database.ts";

const exec = promisify(execFile);

export const RAILWAY_GRAPHQL_ENDPOINT =
  "https://backboard.railway.com/graphql/v2";

const SYNCED_DEV_KEYS = ["DATABASE_URL", ...S3_KEYS] as const;
export type SyncedDevEnv = Record<(typeof SYNCED_DEV_KEYS)[number], string>;

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ENV_PATH = join(WEB_ROOT, ".env");

export function ensureRequiredSslMode(raw: string): string {
  const url = URL.parse(raw);
  if (!url || raw.includes("${{"))
    throw new Error("Missing or invalid Railway dev DATABASE_PUBLIC_URL.");
  if (!url.searchParams.has("sslmode"))
    url.searchParams.set("sslmode", "require");
  return validateDevUrl(url.href).href;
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
  const source = existing ?? "# Synced from Railway dev by pnpm env:sync";
  const current = parseEnv(source);
  const generatedSessionSecret =
    (current.SESSION_SECRET?.trim().length ?? 0) < 32;
  const values = new Map<string, string>();
  if (!current.PORT?.trim()) values.set("PORT", defaults.port);
  if (generatedSessionSecret)
    values.set("SESSION_SECRET", defaults.sessionSecret);

  for (const key of SYNCED_DEV_KEYS) values.set(key, updates[key]);
  values.set("CMS_DEV_TARGET", devTarget(updates));

  // Retain comments and unrelated overrides verbatim. Confirm Node parses the
  // resulting file exactly as intended before replacing a working config.
  const lines = source.split(/\r?\n/).filter((line) => {
    const key = /^\s*(?:export\s+)?(\w+)\s*=/.exec(line)?.[1];
    return !key || !values.has(key);
  });
  while (lines.at(-1) === "") lines.pop();
  for (const [key, value] of values)
    lines.push(key + "=" + formatEnvValue(value));
  const content = lines.join("\n") + "\n";
  const parsed = parseEnv(content);
  for (const [key, value] of Object.entries({
    ...current,
    ...Object.fromEntries(values),
  })) {
    if (parsed[key] !== value)
      throw new Error(
        "Cannot safely update apps/web/.env. Check multiline assignments.",
      );
  }
  return { content, generatedSessionSecret };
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
  if (payload.errors?.length)
    throw new Error(
      "Railway API could not read the CMS dev configuration. Check token access.",
    );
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
  if (meta.project?.id !== CMS_RAILWAY_PROJECT_ID) {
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
  const webValues = {} as Record<(typeof S3_KEYS)[number], string>;
  for (const key of S3_KEYS) {
    const raw = (vars.web?.[key] ?? "").trim();
    if (!raw || raw.includes("${{")) {
      throw new Error(
        `Missing or unresolved ${key} on Railway dev apps/web service`,
      );
    }
    webValues[key] = raw;
  }
  if (!webValues.BUCKET.startsWith("files-"))
    throw new Error(
      "Refusing to sync production bucket or unknown bucket into local dev.",
    );
  return { DATABASE_URL: databaseUrl, ...webValues };
}

async function writePrivateFileAtomic(path: string, content: string) {
  const tmpPath = join(dirname(path), `.env.sync.${randomUUID()}`);
  try {
    await writeFile(tmpPath, content, { flag: "wx", mode: 0o600, flush: true });
    await rename(tmpPath, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST")
      await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function checkS3Access(env: SyncedDevEnv) {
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

// Configuration and connectivity are prerequisites for installing credentials.
// Report schema readiness separately for branches ahead of deployed dev.
function localDevConfig(env: NodeJS.ProcessEnv) {
  if (
    env.RAILWAY_PROJECT_ID ||
    env.RAILWAY_ENVIRONMENT_ID ||
    env.NODE_ENV === "test"
  )
    throw new Error(
      "Unset Railway runtime selectors and test mode before checking local dev.",
    );
  const { databaseTarget } = validateStartupConfig(env);
  return { databaseTarget, settings: env as SyncedDevEnv };
}

async function probeDev(env: SyncedDevEnv) {
  let newer = 0;
  let schemaError: SchemaError | undefined;
  const pool = poolFor(env.DATABASE_URL);
  try {
    newer = await verifySchema(pool);
  } catch (err) {
    if (!(err instanceof SchemaError))
      throw new Error(
        "Cannot connect to Railway dev PostgreSQL. Check credentials and network.",
      );
    schemaError = err;
  } finally {
    await pool.end().catch(() => {});
  }
  try {
    await checkS3Access(env);
  } catch {
    throw new Error(
      "Cannot access the Railway dev bucket. Check credentials and network.",
    );
  }
  return { schemaError, newer };
}

export async function syncDevEnv(
  path: string,
  synced: SyncedDevEnv,
  probe = probeDev,
) {
  const existing = await readFile(path, "utf8").catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    },
  );
  const { content, generatedSessionSecret } = mergeEnvContent(
    existing,
    synced,
    {
      port: "4380",
      sessionSecret: randomBytes(32).toString("hex"),
    },
  );
  const { settings } = localDevConfig(parseEnv(content));
  const status = await probe(settings);
  await writePrivateFileAtomic(path, content);
  return { ...status, generatedSessionSecret };
}

function reportSchema({
  newer,
  schemaError,
}: Awaited<ReturnType<typeof probeDev>>) {
  if (schemaError) {
    console.error("[fail] " + schemaError.message);
    process.exitCode = 1;
  } else if (newer) {
    console.warn(
      "[warn] Database has " +
        newer +
        " newer migration(s). Required migrations verified.",
    );
  } else console.log("[ok] Required migrations verified.");
}

async function syncCommand() {
  const token = process.env.RAILWAY_API_TOKEN?.trim();
  if (!token)
    throw new Error(
      "Export RAILWAY_API_TOKEN or set it in ~/.secrets.sh before running pnpm env:sync.",
    );
  const synced = await resolveRailwayDevConfig(token);
  const status = await syncDevEnv(DEFAULT_ENV_PATH, synced);
  console.log(
    "Synced apps/web/.env (0600). Railway dev PostgreSQL and S3 are reachable.",
  );
  console.log(
    status.generatedSessionSecret
      ? "Generated local SESSION_SECRET."
      : "Preserved local SESSION_SECRET.",
  );
  reportSchema(status);
}

function fail(message: string) {
  console.error("[fail] " + message);
  process.exitCode = 1;
}

async function doctorCommand(args: string[]) {
  if (Number(process.versions.node.split(".")[0]) !== 24)
    fail("Expected Node 24. Run nvm use.");
  else console.log("[ok] Node " + process.versions.node);

  const info = await stat(DEFAULT_ENV_PATH).catch(() => null);
  if (!info) fail("Missing apps/web/.env. Run pnpm env:sync.");
  else if (info.mode & 0o077)
    console.warn(
      "[warn] Group or other users can read apps/web/.env. Run chmod 600 apps/web/.env.",
    );
  else console.log("[ok] Private apps/web/.env");

  try {
    const { databaseTarget, settings } = localDevConfig(process.env);
    const status = await probeDev(settings);
    console.log(
      "[ok] Railway dev PostgreSQL " +
        databaseTarget +
        " and bucket " +
        settings.BUCKET +
        " reachable.",
    );
    reportSchema(status);
  } catch (err) {
    fail(
      err instanceof Error ? err.message : "Invalid Railway dev configuration.",
    );
  }
  if (args.includes("--dev")) return;

  const useCluster =
    !process.env.CMS_TEST_ADMIN_URL &&
    (process.env.CMS_TEST_ISOLATED === "1" ||
      !(await exec("pg_isready", [
        "-q",
        "-h",
        "127.0.0.1",
        "-p",
        "5432",
        "-d",
        "postgres",
        "-t",
        "1",
      ]).then(
        () => true,
        () => false,
      )));
  let major = 0;
  if (useCluster) {
    console.log(
      "[ok] Tests can start a disposable PostgreSQL cluster with the following tools.",
    );
  } else
    try {
      const url = testAdminUrl();
      const admin = poolFor(url.href);
      try {
        const result = await admin.query("SHOW server_version_num");
        major = Math.floor(Number(result.rows[0].server_version_num) / 10000);
        if (major < 16) fail("Local tests require PostgreSQL 16+.");
        else
          console.log(
            "[ok] Test PostgreSQL " +
              major +
              " on " +
              describeDatabaseTarget(url.href),
          );
      } finally {
        await admin.end().catch(() => {});
      }
    } catch {
      fail(
        "Cannot connect to local test PostgreSQL. Check CMS_TEST_ADMIN_URL and the loopback server.",
      );
    }
  const tools = ["pg_dump", "pg_restore"];
  if (useCluster) tools.unshift("initdb", "pg_ctl");
  for (const tool of tools) {
    try {
      const { stdout } = await exec(tool, ["--version"]);
      const version = parsePgToolMajorVersion(stdout);
      if (useCluster && version && !major) major = version;
      if (!version || version < 16 || (major && version !== major))
        fail("Use " + tool + " matching your local PostgreSQL major version.");
      else console.log("[ok] " + stdout.trim());
    } catch {
      fail("Add " + tool + " to PATH.");
    }
  }
  try {
    const { chromium } = await import("playwright");
    await fsAccess(chromium.executablePath());
    console.log("[ok] Playwright Chromium");
  } catch {
    fail(
      "Install Chromium with pnpm --filter @cms/web exec playwright install chromium.",
    );
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === "sync") await syncCommand();
    else if (command === "check") await doctorCommand(args);
    else throw new Error("Expected sync or check.");
  } catch (err) {
    fail(err instanceof Error ? err.message : "Unable to verify environment.");
  }
}
