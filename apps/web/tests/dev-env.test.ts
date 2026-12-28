import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv, promisify } from "node:util";
import {
  CMS_RAILWAY_DEV_ENVIRONMENT_ID,
  CMS_RAILWAY_PROJECT_ID,
  CMS_RAILWAY_PROD_ENVIRONMENT_ID,
  validateStartupConfig,
  validateDatabaseTargetForEnv,
} from "../server/config.ts";
import {
  ensureRequiredSslMode,
  syncDevEnv,
  formatEnvValue,
  mergeEnvContent,
  parsePgToolMajorVersion,
  resolveRailwayDevConfig,
  type SyncedDevEnv,
} from "../server/dev-env.ts";

const exec = promisify(execFile);

test("ensureRequiredSslMode validates Railway public URLs and requires encrypted transport", () => {
  assert.equal(
    ensureRequiredSslMode(
      "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway",
    ),
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require",
  );
  assert.equal(
    ensureRequiredSslMode(
      "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=verify-full",
    ),
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=verify-full",
  );

  for (const invalid of [
    "",
    "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@host:5432/railway",
    "https://example.com/railway",
    "postgresql://localhost/cms_local",
    "postgresql:///cms_local?host=/tmp",
    "postgresql://postgres:pw@postgres.railway.internal:5432/railway?sslmode=require",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=disable",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=prefer",
  ]) {
    assert.throws(() => ensureRequiredSslMode(invalid), invalid);
  }
});

test("formatEnvValue round-trips special characters cleanly through Node --env-file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cms-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cases: Record<string, string> = {
    PLAIN: "files-dev-123",
    WITH_HASH: "abc#def$ghi\\jkl",
    WITH_SINGLE: "p'w#1$2\\nliteral",
    WITH_SINGLE_AND_BACKTICK: "p'w`1#2",
    WITH_BOTH: `mix'and"quote#ok`,
    URL_VAL:
      "postgresql://postgres:p#w@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require",
  };
  const envFile = join(dir, ".env");
  const lines = Object.entries(cases).map(
    ([k, v]) => `${k}=${formatEnvValue(v)}`,
  );
  await writeFile(envFile, lines.join("\n") + "\n", "utf8");

  const { stdout } = await exec(process.execPath, [
    `--env-file=${envFile}`,
    "-e",
    `console.log(JSON.stringify(${JSON.stringify(Object.keys(cases))}.map((k) => [k, process.env[k]])))`,
  ]);
  assert.deepEqual(
    Object.fromEntries(JSON.parse(stdout) as [string, string][]),
    cases,
  );
  assert.throws(() => formatEnvValue("line1\nline2"));
});

test("mergeEnvContent updates Railway dev keys while preserving local settings and comments", () => {
  const updates: SyncedDevEnv = {
    DATABASE_URL:
      "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require",
    BUCKET: "files-dev",
    ENDPOINT: "https://t3.storageapi.dev",
    REGION: "iad",
    ACCESS_KEY_ID: "ak_123",
    SECRET_ACCESS_KEY: "sk#456",
  };

  // Existing stale .env with export prefix, local DB, valid SESSION_SECRET, custom comment & PORT
  const existing = [
    "# custom note",
    "export DATABASE_URL=postgresql:///cms_local?host=/tmp",
    "DATABASE_URL=postgresql://localhost/dup",
    "PORT=4390",
    "export SESSION_SECRET=" + "a".repeat(64),
    "TAILSCALE_DEV_HOST=mac.tailnet.ts.net",
  ].join("\n");

  const updated = mergeEnvContent(existing, updates, {
    port: "4380",
    sessionSecret: "b".repeat(64),
  });
  assert.equal(updated.generatedSessionSecret, false);
  assert.match(updated.content, /^# custom note/m);
  assert.match(updated.content, /^PORT=4390$/m);
  assert.match(updated.content, /^export SESSION_SECRET=a{64}$/m);
  assert.match(updated.content, /^TAILSCALE_DEV_HOST=mac\.tailnet\.ts\.net$/m);
  assert.match(updated.content, /^BUCKET=files-dev$/m);
  assert.match(updated.content, /^SECRET_ACCESS_KEY='sk#456'$/m);
  assert.equal(
    updated.content.match(/^(?:export\s+)?DATABASE_URL=/gm)?.length,
    1,
  );

  // Fresh creation generates a local SESSION_SECRET and default PORT.
  const fresh = mergeEnvContent(null, updates, {
    port: "4380",
    sessionSecret: "c".repeat(64),
  });
  assert.equal(fresh.generatedSessionSecret, true);
  assert.match(fresh.content, /^PORT=4380$/m);
  assert.match(fresh.content, /^SESSION_SECRET=c{64}$/m);
});

test("parsePgToolMajorVersion extracts PostgreSQL major version", () => {
  assert.equal(
    parsePgToolMajorVersion("pg_dump (PostgreSQL) 18.7 (Homebrew)"),
    18,
  );
  assert.equal(parsePgToolMajorVersion("pg_restore (PostgreSQL) 16.4"), 16);
  assert.equal(parsePgToolMajorVersion("unknown"), null);
});

test("resolveRailwayDevConfig resolves dev services and blocks production buckets", async () => {
  const mockFetch = (
    bucketName: string,
    dbUrl = "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway",
  ): typeof fetch => {
    let calls = 0;
    return (async (_input, init) => {
      calls++;
      const body = JSON.parse(String(init?.body)) as {
        variables: Record<string, string>;
      };
      if (calls === 1) {
        assert.equal(body.variables.projectId, CMS_RAILWAY_PROJECT_ID);
        return new Response(
          JSON.stringify({
            data: {
              project: {
                id: CMS_RAILWAY_PROJECT_ID,
                name: "CMS",
                environments: {
                  edges: [
                    {
                      node: { id: CMS_RAILWAY_DEV_ENVIRONMENT_ID, name: "dev" },
                    },
                  ],
                },
                services: {
                  edges: [
                    { node: { id: "svc-web", name: "apps/web" } },
                    { node: { id: "svc-pg", name: "Postgres" } },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      assert.equal(body.variables.envId, CMS_RAILWAY_DEV_ENVIRONMENT_ID);
      return new Response(
        JSON.stringify({
          data: {
            web: {
              BUCKET: bucketName,
              ENDPOINT: "https://t3.storageapi.dev",
              REGION: "iad",
              ACCESS_KEY_ID: "ak_dev",
              SECRET_ACCESS_KEY: "sk_dev",
            },
            pg: {
              DATABASE_PUBLIC_URL: dbUrl,
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
  };

  const resolved = await resolveRailwayDevConfig(
    "tok",
    mockFetch("files-dev-1"),
  );
  assert.equal(
    resolved.DATABASE_URL,
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require",
  );
  assert.equal(resolved.BUCKET, "files-dev-1");

  await assert.rejects(
    () =>
      resolveRailwayDevConfig("tok", mockFetch("production-files-should-fail")),
    /Refusing to sync production bucket/,
  );
});

const dev = {
  DATABASE_URL: "postgresql://dev.proxy.rlwy.net:1000/railway?sslmode=require",
  BUCKET: "files-dev",
  REGION: "iad",
  ENDPOINT: "https://t3.storageapi.dev",
  ACCESS_KEY_ID: "test",
  SECRET_ACCESS_KEY: "test",
};

test("sync installs the checked dev pair atomically and preserves working configuration if a probe fails", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cms-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, ".env");
  const success = async () => ({ newer: 0, schemaError: undefined });
  await syncDevEnv(path, dev, success);
  const initial = await readFile(path, "utf8");
  const env = parseEnv(initial);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(validateStartupConfig(env).bucket, dev.BUCKET);
  await assert.rejects(
    syncDevEnv(path, { ...dev, BUCKET: "files-new" }, async () => {
      throw Error("no connectivity");
    }),
    /no connectivity/,
  );
  assert.equal(await readFile(path, "utf8"), initial);
  await syncDevEnv(path, dev, success);
  assert.equal(await readFile(path, "utf8"), initial);
  for (const params of [
    "&database=prod",
    "&port=5432",
    "&hostaddr=127.0.0.1",
    "&sslmode=disable",
    "&host=localhost",
    "&options=foo",
  ]) {
    assert.throws(() =>
      validateDatabaseTargetForEnv({
        ...env,
        DATABASE_URL: dev.DATABASE_URL + params,
      }),
    );
  }
  assert.throws(() => validateDatabaseTargetForEnv(dev), /pnpm env:sync/);
  assert.throws(
    () =>
      validateDatabaseTargetForEnv({
        ...env,
        NODE_ENV: "test",
        STORAGE_DIR: dir,
        BUCKET: "",
      }),
    /loopback/,
  );
});

test("deployed runtime must pair the private CMS database with the environment's bucket", () => {
  const deployed = {
    ...dev,
    DATABASE_URL: "postgresql://postgres.railway.internal:5432/railway",
    RAILWAY_PROJECT_ID: CMS_RAILWAY_PROJECT_ID,
    RAILWAY_ENVIRONMENT_ID: CMS_RAILWAY_PROD_ENVIRONMENT_ID,
    BUCKET: "production-files-example",
  };
  assert.doesNotThrow(() => validateDatabaseTargetForEnv(deployed));
  for (const override of [
    { RAILWAY_PROJECT_ID: "wrong-project" },
    { RAILWAY_ENVIRONMENT_ID: CMS_RAILWAY_DEV_ENVIRONMENT_ID },
    { RAILWAY_ENVIRONMENT_ID: "wrong-environment" },
    { DATABASE_URL: dev.DATABASE_URL },
    { DATABASE_URL: deployed.DATABASE_URL + "?host=other.invalid" },
    { BUCKET: "files-dev" },
    { ENDPOINT: "https://user:pass@example.invalid" },
    { STORAGE_DIR: "/tmp" },
    { NODE_ENV: "test" },
  ])
    assert.throws(() =>
      validateDatabaseTargetForEnv({ ...deployed, ...override }),
    );
});
