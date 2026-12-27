import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { migrate, provision } from "@cms/core";
import { describeDatabaseTarget, poolFor, hash } from "../server/config.ts";
import { storage } from "../server/files.ts";
import { application } from "../server/app.ts";
import type { SmsConfig } from "../server/sms.ts";
import type { RegistrationMode } from "@cms/core/model";

export async function fixture(
  t: TestContext,
  options: {
    secure?: boolean;
    tailscaleHost?: string;
    trustProxyHops?: number;
    registration?: RegistrationMode;
    signupCode?: string;
    sessionIdleTimeoutMs?: number;
    sessionMaxAgeMs?: number;
    passwordReset?: {
      readConfig?: () => SmsConfig;
      send?: (message: string, config: SmsConfig) => Promise<void>;
    };
  } = {},
) {
  const adminURL = new URL(
    process.env.CMS_TEST_ADMIN_URL ?? "postgresql://127.0.0.1/postgres",
  );
  assert(["localhost", "127.0.0.1", "[::1]"].includes(adminURL.hostname));
  const admin = poolFor(adminURL.href),
    name = "cms_test_" + randomUUID().replaceAll("-", "");
  try {
    await admin.query("CREATE DATABASE " + name);
  } catch (err) {
    await admin.end().catch(() => {});
    const target = describeDatabaseTarget(adminURL.href);
    const code = (err as { code?: string })?.code;
    throw new Error(
      `Failed to connect to local test PostgreSQL (${target}${code ? `, ${code}` : ""}). Start PostgreSQL 16+ locally (e.g. brew services start postgresql@18) or set CMS_TEST_ADMIN_URL.`,
      { cause: err },
    );
  }
  const url = new URL(adminURL);
  url.pathname = "/" + name;
  const db = poolFor(url.href);
  const dir = await mkdtemp(join(tmpdir(), "cms-"));
  const files = storage(dir, {});
  let drain: (() => Promise<void> | undefined) | undefined;
  let drainResets: (() => Promise<void> | undefined) | undefined;
  t.after(async () => {
    await drain?.();
    await drainResets?.();
    await db.end();
    await admin.query("DROP DATABASE " + name);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate(db);
  await migrate(db);
  const password = randomUUID(),
    secret = randomUUID(),
    encoded = await hash(password);
  for (const username of ["paul", "editor", "viewer", "other"])
    await provision(db, username, encoded);
  const app = application({
    pool: db,
    secret,
    storage: files,
    limit: 1024 * 32,
    secure: options.secure ?? false,
    tailscaleHost: options.tailscaleHost,
    trustProxyHops: options.trustProxyHops,
    registration: options.registration,
    signupCode: options.signupCode,
    sessionIdleTimeoutMs: options.sessionIdleTimeoutMs,
    sessionMaxAgeMs: options.sessionMaxAgeMs,
    passwordReset: options.passwordReset,
  });
  drain = app.locals.transferWorker?.idle;
  drainResets = app.locals.drainPasswordResets;
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  async function client(username: string) {
    let cookie = "",
      actor = "";
    async function call(
      path: string,
      body?: unknown,
      status = 200,
      method = body ? "POST" : "GET",
      expected = actor,
    ) {
      const form = body instanceof FormData || body instanceof Blob;
      const response = await fetch(origin + "/api/v1" + path, {
        method,
        headers: {
          "X-CMS": "1",
          "X-Expected-Account-Id": expected,
          cookie,
          ...(form ? {} : { "Content-Type": "application/json" }),
        },
        body: form ? body : JSON.stringify(body),
      });
      if (response.headers.get("set-cookie"))
        cookie = response.headers.get("set-cookie")!.split(";")[0];
      const data = response.headers
        .get("content-type")
        ?.includes("application/json")
        ? await response.json()
        : await response.text();
      assert.equal(
        response.status,
        status,
        path + " " + JSON.stringify(data).slice(0, 300),
      );
      assert.match(response.headers.get("cache-control")!, /no-store/);
      return data;
    }
    actor = (await call("/login", { username, password })).accountId;
    const w = (await call("/me")).workspaces[0].id;
    async function binary(path: string) {
      const response = await fetch(origin + "/api/v1" + path, {
        headers: { cookie, "X-Expected-Account-Id": actor },
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control")!, /no-store/);
      return Buffer.from(await response.arrayBuffer());
    }
    return { actor, call, w, path: "/workspaces/" + w, binary };
  }
  return {
    db,
    files,
    dir,
    client,
    origin,
    password,
    url,
    drainPasswordResets: () => drainResets?.(),
  };
}
