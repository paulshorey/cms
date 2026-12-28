import { testAdminUrl, validateTestUrl } from "../server/test-database.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./fixture.ts";
import {
  chunkSms,
  readSmsConfig,
  sendSms,
  SmsError,
  type SmsConfig,
} from "../server/sms.ts";
import { migrate, provision, SchemaError, verifySchema } from "@cms/core";
import pg from "pg";
import {
  ConfigError,
  describeDatabaseTarget,
  hash,
  devTarget,
  validateDatabaseTargetForEnv,
  normalizeDatabaseUrl,
  ownerUsername,
  poolFor,
  validateStartupConfig,
} from "../server/config.ts";
import { storage } from "../server/files.ts";

const sampleSmsConfig: SmsConfig = {
  accountSid: "AC" + "1".repeat(32),
  username: "AC" + "1".repeat(32),
  password: "secret-auth-token",
  from: "+15551234567",
  to: "+15557654321",
};

function parseResetSms(message: string) {
  const account = /^Account: (.+)$/m.exec(message)?.[1];
  const requestId = /^Request: ([0-9a-f-]+)$/m.exec(message)?.[1];
  const code = /^Code: ([0-9a-f]{32})$/m.exec(message)?.[1];
  return { account, requestId, code };
}

test("SMS config, chunking and Twilio submission validation", async () => {
  assert.throws(
    () => readSmsConfig({}),
    (err) => err instanceof SmsError && err.code === "configuration_missing",
  );
  const tokenConfig = readSmsConfig({
    TWILIO_ACCOUNT_SID: "AC" + "a".repeat(32),
    TWILIO_AUTH_TOKEN: "token-123",
    TWILIO_FROM_NUMBER: "+15551112222",
    TWILIO_TO_NUMBER: "+15553334444",
  });
  assert.equal(tokenConfig.username, "AC" + "a".repeat(32));
  assert.equal(tokenConfig.password, "token-123");

  const apiKeyConfig = readSmsConfig({
    TWILIO_ACCOUNT_SID: "AC" + "b".repeat(32),
    TWILIO_API_KEY_SID: "SK" + "c".repeat(32),
    TWILIO_API_KEY_SECRET: "key-secret",
    TWILIO_FROM_NUMBER: "+15551112222",
    TWILIO_TO_NUMBER: "+15553334444",
  });
  assert.equal(apiKeyConfig.username, "SK" + "c".repeat(32));
  assert.equal(apiKeyConfig.password, "key-secret");

  assert.throws(
    () =>
      readSmsConfig({
        TWILIO_ACCOUNT_SID: "AC" + "b".repeat(32),
        TWILIO_API_KEY_SID: "bad-key",
        TWILIO_API_KEY_SECRET: "key-secret",
        TWILIO_FROM_NUMBER: "+15551112222",
        TWILIO_TO_NUMBER: "+15553334444",
      }),
    SmsError,
  );

  assert.deepEqual(chunkSms("hello"), ["hello"]);
  const emojis = "🌲".repeat(701); // 1,402 UTF-16 code units across 701 code points
  const pages = chunkSms(emojis);
  assert.equal(pages.length, 2);
  assert(pages[0].startsWith("🌲".repeat(700)));
  assert(pages[0].endsWith("\n[Page: 1 of 2]"));
  assert.equal(pages[1], "🌲\n[Page: 2 of 2]");
  assert.throws(() => chunkSms(""), SmsError);
  assert.throws(() => chunkSms("a".repeat(6000)), SmsError);

  const calls: { url: string; auth: string; body: string }[] = [];
  await sendSms("Reset code test", sampleSmsConfig, {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        auth: String(
          (init?.headers as Record<string, string>)?.Authorization ?? "",
        ),
        body: String(init?.body ?? ""),
      });
      return Response.json({ sid: "SM" + "d".repeat(32), status: "queued" });
    }) as typeof fetch,
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `https://api.twilio.com/2010-04-01/Accounts/${sampleSmsConfig.accountSid}/Messages.json`,
  );
  assert.equal(
    calls[0].auth,
    "Basic " +
      Buffer.from(
        `${sampleSmsConfig.username}:${sampleSmsConfig.password}`,
      ).toString("base64"),
  );
  assert.match(calls[0].body, /Body=Reset\+code\+test/);

  await assert.rejects(
    () =>
      sendSms("fail", sampleSmsConfig, {
        fetch: (async () =>
          Response.json({ code: 21211 }, { status: 400 })) as typeof fetch,
      }),
    (err) => err instanceof SmsError && err.code === "21211",
  );
  await assert.rejects(
    () =>
      sendSms("bad status", sampleSmsConfig, {
        fetch: (async () =>
          Response.json({
            sid: "SM" + "e".repeat(32),
            status: "failed",
          })) as typeof fetch,
      }),
    (err) => err instanceof SmsError && err.code === "not_accepted",
  );
  let attempts = 0;
  await assert.rejects(
    () =>
      sendSms("timeout", sampleSmsConfig, {
        fetch: (async () => {
          attempts++;
          throw new DOMException("Timeout", "TimeoutError");
        }) as typeof fetch,
      }),
    (err) => err instanceof SmsError && err.code === "request_failed",
  );
  assert.equal(attempts, 1);
});

test("account registration creates Personal workspace, validates fields and enforces case-insensitive uniqueness", async (t) => {
  const { origin, db } = await fixture(t);

  async function post(
    path: string,
    body: unknown,
    headers: Record<string, string> = { "X-CMS": "1" },
  ) {
    const response = await fetch(origin + "/api/v1" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
      body: await response.json(),
    };
  }

  // CSRF header required
  assert.equal(
    (await post("/register", { username: "alice", password: "password1" }, {}))
      .status,
    403,
  );

  // Username and password validation
  assert.equal(
    (await post("/register", { username: "   ", password: "password1" })).body
      .code,
    "invalid_username",
  );
  assert.equal(
    (
      await post("/register", {
        username: "a\u0007b",
        password: "password1",
      })
    ).body.code,
    "invalid_username",
  );
  assert.equal(
    (await post("/register", { username: "alice", password: "1234567" })).body
      .code,
    "invalid_password",
  );
  assert.equal(
    (await post("/register", { username: "alice", password: "        " })).body
      .code,
    "invalid_password",
  );

  // Valid registration with arbitrary character types (spaces, punctuation, emoji) and captureAttempt
  const attempt = randomUUID();
  const password = "my 🌲 pass! 1";
  const created = await post("/register", {
    username: "  Alice  ",
    password,
    captureAttempt: attempt,
  });
  assert.equal(created.status, 201);
  assert.ok(created.body.accountId);
  assert.ok(created.cookie);

  const meRes = await fetch(origin + "/api/v1/me", {
    headers: {
      cookie: created.cookie,
      "X-Expected-Account-Id": created.body.accountId,
    },
  });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.accountId, created.body.accountId);
  assert.equal(me.username, "Alice");
  assert.equal(me.captureAttempt, attempt);
  assert.equal(me.workspaces.length, 1);
  assert.equal(me.workspaces[0].name, "Personal");
  assert.equal(me.workspaces[0].role, "owner");
  assert.equal(me.workspaces[0].revision, "0");

  // Case-insensitive uniqueness on duplicate signup
  const dup = await post("/register", {
    username: "alice",
    password: "another password",
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "username_taken");

  // Concurrent signup race for same username differing only in case
  const [r1, r2] = await Promise.all([
    post("/register", { username: "RaceUser", password: "password one" }),
    post("/register", { username: "raceuser", password: "password two" }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);

  // Case-insensitive login with the created password, and long 1024-char password support
  const loggedIn = await post("/login", { username: "ALICE", password });
  assert.equal(loggedIn.status, 200);
  assert.equal(loggedIn.body.accountId, created.body.accountId);

  const longPassword = "x".repeat(1024);
  const longUser = await post("/register", {
    username: "longpass",
    password: longPassword,
  });
  assert.equal(longUser.status, 201);
  assert.equal(
    (await post("/login", { username: "longpass", password: longPassword }))
      .status,
    200,
  );
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int n FROM workspaces WHERE owner_id=$1 AND name='Personal'",
        [longUser.body.accountId],
      )
    ).rows[0].n,
    1,
  );
});

test("forgot password fails safely when Twilio is unconfigured", async (t) => {
  const { origin } = await fixture(t, {
    passwordReset: {
      readConfig: () => {
        throw new SmsError("configuration_missing");
      },
    },
  });
  const response = await fetch(origin + "/api/v1/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "paul" }),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "recovery_unavailable");
});

test("operator-verified password reset issues one-time code, caps SMS sends, and revokes all sessions", async (t) => {
  const messages: string[] = [];
  const { origin, db, client, password, drainPasswordResets } = await fixture(
    t,
    {
      passwordReset: {
        readConfig: () => sampleSmsConfig,
        send: async (message) => {
          messages.push(message);
        },
      },
    },
  );

  async function post(path: string, body: unknown) {
    const response = await fetch(origin + "/api/v1" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  // Establish two active sessions for paul (including a simulated pre-migration session without credentialVersion)
  const sessionA = await client("paul");
  const sessionB = await client("paul");
  await db.query(
    `UPDATE session
     SET sess = (sess::jsonb - 'credentialVersion')::json
     WHERE sess->>'accountId' = $1`,
    [sessionA.actor],
  );
  // Pre-migration session without credentialVersion works while account is still at version 0.
  await sessionA.call("/me", undefined, 200);

  // Unknown account returns identical 200 { requestId } and sends no SMS.
  const unknownReq = await post("/password-reset/request", {
    username: "nobody-here",
  });
  assert.equal(unknownReq.status, 200);
  assert.match(unknownReq.body.requestId, /^[0-9a-f-]{36}$/);
  await drainPasswordResets();
  assert.equal(messages.length, 0);

  // Existing account (case-insensitive) sends one SMS with requestId and 32-hex code.
  const req1 = await post("/password-reset/request", { username: "PAUL" });
  assert.equal(req1.status, 200);
  await drainPasswordResets();
  assert.equal(messages.length, 1);
  const parsed = parseResetSms(messages[0]);
  assert.equal(parsed.account, "paul");
  assert.equal(parsed.requestId, req1.body.requestId);
  assert.ok(parsed.code);

  // Only SHA-256 hash is stored in DB, never plaintext code.
  const stored = (
    await db.query(
      "SELECT code_hash FROM password_resets WHERE request_id=$1",
      [req1.body.requestId],
    )
  ).rows[0];
  assert.equal(
    stored.code_hash,
    createHash("sha256").update(parsed.code).digest("hex"),
  );

  // Per-account 5-minute cooldown suppresses repeat SMS while keeping public response identical.
  const reqCooldown = await post("/password-reset/request", {
    username: "paul",
  });
  assert.equal(reqCooldown.status, 200);
  await drainPasswordResets();
  assert.equal(messages.length, 1);

  // Request for another account; test mismatched code and 30-minute expiry.
  const otherReq = await post("/password-reset/request", { username: "other" });
  assert.equal(otherReq.status, 200);
  await drainPasswordResets();
  assert.equal(messages.length, 2);
  const otherParsed = parseResetSms(messages[1]);
  assert.ok(otherParsed.code);

  assert.equal(
    (
      await post("/password-reset/complete", {
        requestId: otherReq.body.requestId,
        code: parsed.code,
        password: "new password 1",
      })
    ).body.code,
    "invalid_reset_code",
  );
  await db.query(
    "UPDATE password_resets SET requested_at = now() - interval '31 minutes' WHERE request_id=$1",
    [otherReq.body.requestId],
  );
  assert.equal(
    (
      await post("/password-reset/complete", {
        requestId: otherReq.body.requestId,
        code: otherParsed.code,
        password: "new password 1",
      })
    ).body.code,
    "invalid_reset_code",
  );

  // Concurrent redemption of paul's valid code is strictly single-use.
  const nextPassword = "reset pass! 2027";
  const [c1, c2] = await Promise.all([
    post("/password-reset/complete", {
      requestId: req1.body.requestId,
      code: parsed.code.toUpperCase(),
      password: nextPassword,
    }),
    post("/password-reset/complete", {
      requestId: req1.body.requestId,
      code: parsed.code,
      password: nextPassword,
    }),
  ]);
  assert.deepEqual([c1.status, c2.status].sort(), [200, 422]);

  // Replay fails, code_hash is cleared while rate-limit row remains, credential_version incremented.
  assert.equal(
    (
      await post("/password-reset/complete", {
        requestId: req1.body.requestId,
        code: parsed.code,
        password: "another pass",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await db.query(
        "SELECT code_hash FROM password_resets WHERE request_id=$1",
        [req1.body.requestId],
      )
    ).rows[0].code_hash,
    null,
  );
  assert.equal(
    (
      await db.query("SELECT credential_version FROM accounts WHERE id=$1", [
        sessionA.actor,
      ])
    ).rows[0].credential_version,
    1,
  );

  // Both previously active sessions are immediately revoked.
  await sessionA.call("/me", undefined, 401);
  await sessionB.call("/me", undefined, 401);

  // Even if an in-flight login re-inserts a session row carrying stale credentialVersion 0
  // for sessionA's cookie, the next request rejects it with 401 and destroys the row.
  const preResetSessions = await db.query(
    "SELECT count(*)::int n FROM session WHERE sess->>'accountId'=$1",
    [sessionA.actor],
  );
  assert.equal(preResetSessions.rows[0].n, 0);
  const raceSession = await client("other");
  await db.query(
    `UPDATE session
     SET sess = jsonb_set(jsonb_set(sess::jsonb, '{accountId}', to_jsonb($1::text)), '{credentialVersion}', '0'::jsonb)::json
     WHERE sess->>'accountId' = $2`,
    [sessionA.actor, raceSession.actor],
  );
  await raceSession.call("/me", undefined, 401, "GET", sessionA.actor);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int n FROM session WHERE sess->>'accountId'=$1",
        [sessionA.actor],
      )
    ).rows[0].n,
    0,
  );

  // Old password rejected, new password accepted.
  assert.equal(
    (await post("/login", { username: "paul", password })).status,
    401,
  );
  const relogin = await post("/login", {
    username: "paul",
    password: nextPassword,
  });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.body.accountId, sessionA.actor);
});

test("password reset enforces global 5-per-15-minute and 20-per-day caps under concurrency", async (t) => {
  const messages: string[] = [];
  const { origin, db, drainPasswordResets } = await fixture(t, {
    passwordReset: {
      readConfig: () => sampleSmsConfig,
      send: async (message) => {
        messages.push(message);
      },
    },
  });

  const encoded = await hash("password123");
  const users = Array.from({ length: 6 }, (_, i) => `capuser${i}`);
  for (const name of users) await provision(db, name, encoded);

  await Promise.all(
    users.map((username) =>
      fetch(origin + "/api/v1/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CMS": "1" },
        body: JSON.stringify({ username }),
      }),
    ),
  );
  await drainPasswordResets();
  assert.equal(messages.length, 5);

  // Move those 5 rows back 20 minutes and fill 15 more rows from 2 hours ago (total 20 in last 24h).
  await db.query(
    "UPDATE password_resets SET requested_at = now() - interval '20 minutes'",
  );
  const paulId = (
    await db.query("SELECT id FROM accounts WHERE auth_subject='paul'")
  ).rows[0].id;
  for (let i = 0; i < 15; i++) {
    await db.query(
      "INSERT INTO password_resets(request_id,account_id,credential_version,code_hash,requested_at) VALUES($1,$2,0,NULL,now() - interval '2 hours')",
      [randomUUID(), paulId],
    );
  }
  await fetch(origin + "/api/v1/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "paul" }),
  });
  await drainPasswordResets();
  assert.equal(messages.length, 5);

  // Age one row past 24 hours so pruning frees a slot.
  await db.query(
    `UPDATE password_resets SET requested_at = now() - interval '25 hours'
     WHERE request_id = (SELECT request_id FROM password_resets LIMIT 1)`,
  );
  await fetch(origin + "/api/v1/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "paul" }),
  });
  await drainPasswordResets();
  assert.equal(messages.length, 6);
});

test("verifySchema and server startup enforce required migrations, allow rollback rows and handle duplicate SIGTERM", async (t) => {
  const adminURL = testAdminUrl();
  const admin = poolFor(adminURL.href);
  const name = "cms_schema_test_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE DATABASE " + name);
  const url = new URL(adminURL);
  url.pathname = "/" + name;
  const db = poolFor(url.href);
  const dir = await mkdtemp(join(tmpdir(), "cms-schema-"));
  const children = new Set<ChildProcess>();
  const stopChild = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.kill("SIGKILL");
    await exited;
  };
  t.after(async () => {
    for (const child of children) await stopChild(child);
    await db.end();
    await admin.query("DROP DATABASE " + name);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });

  // Unmigrated database fails verifySchema cleanly.
  await assert.rejects(
    () => verifySchema(db),
    (err) =>
      err instanceof SchemaError &&
      /001_baseline\.sql/.test(err.message) &&
      /missing required migrations/.test(err.message),
  );

  const secret = "s".repeat(40);
  const runServer = (
    port = "0",
    overrides: Record<string, string | undefined> = {},
  ) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "server/main.ts"],
      {
        cwd: new URL("..", import.meta.url),
        env: {
          ...process.env,
          NODE_ENV: "test",
          RAILWAY_PROJECT_ID: "",
          RAILWAY_ENVIRONMENT_ID: "",
          BUCKET: "",
          ENDPOINT: "",
          REGION: "",
          ACCESS_KEY_ID: "",
          SECRET_ACCESS_KEY: "",
          DATABASE_URL: url.href,
          SESSION_SECRET: secret,
          STORAGE_DIR: dir,
          HOST: "127.0.0.1",
          PORT: port,
          CMS_TRANSFERS: "off",
          ...overrides,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.add(child);
    child.once("exit", () => children.delete(child));
    return child;
  };

  // Server refuses local database URL in non-test dev mode (no STORAGE_DIR) before connecting.
  {
    const child = runServer("0", { NODE_ENV: "development", STORAGE_DIR: "" });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>(
      (resolve) => child.once("exit", (c, s) => resolve([c, s])),
    );
    assert.equal(code, 1);
    assert.match(stderr, /"reason":"config"/);
    assert.match(stderr, /pnpm env:sync/);
    assert.equal(stderr.includes(secret), false);
    assert.equal(stderr.includes(url.href), false);
  }

  // Server refuses to start before migrations are applied and does not leak secrets.
  {
    const child = runServer();
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>(
      (resolve) => child.once("exit", (c, s) => resolve([c, s])),
    );
    assert.equal(code, 1);
    assert.equal(stdout.includes("CMS ready"), false);
    assert.match(stderr, /startup_failed/);
    assert.match(stderr, /missing required migrations/);
    assert.equal(stderr.includes(secret), false);
    assert.equal(stderr.includes(url.href), false);
  }

  // After migrating, verifySchema succeeds and tolerates extra newer rollback rows.
  await migrate(db);
  await verifySchema(db);
  await db.query(
    "INSERT INTO schema_migrations(name,sha) VALUES('999_future.sql','deadbeef')",
  );
  await verifySchema(db);
  await db.query("DELETE FROM schema_migrations WHERE name='999_future.sql'");

  // Missing required migrations and modified checksums are rejected.
  const removed = (
    await db.query<{ name: string; sha: string }>(
      "DELETE FROM schema_migrations WHERE name IN ('005_account_recovery.sql','006_api_keys.sql') RETURNING name,sha",
    )
  ).rows;
  await assert.rejects(
    () => verifySchema(db),
    (err) =>
      err instanceof SchemaError &&
      err.message.includes("005_account_recovery.sql") &&
      err.message.includes("006_api_keys.sql"),
  );
  for (const row of removed)
    await db.query("INSERT INTO schema_migrations(name,sha) VALUES($1,$2)", [
      row.name,
      row.sha,
    ]);

  const originalSha = (
    await db.query<{ sha: string }>(
      "SELECT sha FROM schema_migrations WHERE name='001_baseline.sql'",
    )
  ).rows[0].sha;
  await db.query(
    "UPDATE schema_migrations SET sha='tampered' WHERE name='001_baseline.sql'",
  );
  await assert.rejects(
    () => verifySchema(db),
    (err) =>
      err instanceof SchemaError &&
      err.message.includes("Modified migration 001_baseline.sql"),
  );
  await db.query(
    "UPDATE schema_migrations SET sha=$1 WHERE name='001_baseline.sql'",
    [originalSha],
  );
  await verifySchema(db);

  // Migrated server boots cleanly and ignores duplicate SIGTERM delivered while draining.
  {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        if (!addr || typeof addr === "string") {
          probe.close();
          reject(new Error("Could not reserve ephemeral port"));
          return;
        }
        probe.close((err) => (err ? reject(err) : resolve(addr.port)));
      });
    });
    const child = runServer(String(port));
    let stdout = "";
    let stderr = "";
    let conn: net.Socket | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Server did not print CMS ready: " + stderr)),
          15000,
        );
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
          if (stdout.includes("CMS ready")) {
            clearTimeout(timeout);
            resolve();
          }
        });
        child.stderr.on("data", (chunk) => (stderr += String(chunk)));
        child.once("exit", (code) => {
          clearTimeout(timeout);
          reject(new Error(`Server exited early (${code}): ${stderr}`));
        });
      });

      // Hold an active in-flight HTTP request (confirmed via 100 Continue) so server.close() stays pending across both signals.
      conn = await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
          socket.write(
            "POST /api/v1/login HTTP/1.1\r\n" +
              "Host: 127.0.0.1\r\n" +
              "X-CMS: 1\r\n" +
              "Content-Type: application/json\r\n" +
              "Content-Length: 2\r\n" +
              "Expect: 100-continue\r\n" +
              "Connection: close\r\n\r\n",
          );
        });
        let received = "";
        const onData = (chunk: Buffer) => {
          received += String(chunk);
          if (received.includes("100 Continue")) {
            socket.off("data", onData);
            socket.off("close", onClose);
            resolve(socket);
          }
        };
        const onClose = () =>
          reject(new Error("Socket closed before 100 Continue: " + received));
        socket.on("data", onData);
        socket.once("close", onClose);
        socket.once("error", reject);
      });
      const exitPromise = new Promise<[number | null, NodeJS.Signals | null]>(
        (resolve) => child.once("exit", (c, s) => resolve([c, s])),
      );
      child.kill("SIGTERM");

      // Wait until the listening socket stops accepting new connections (proving the first SIGTERM ran).
      const deadline = Date.now() + 5000;
      let stoppedListening = false;
      while (Date.now() < deadline) {
        const refused = await new Promise<boolean>((resolve) => {
          const probe = net.createConnection({ host: "127.0.0.1", port });
          probe.once("connect", () => {
            probe.destroy();
            resolve(false);
          });
          probe.once("error", () => resolve(true));
        });
        if (refused) {
          stoppedListening = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(stoppedListening, true, "server did not enter shutdown");
      assert.equal(child.exitCode, null, "server exited before second SIGTERM");
      assert.equal(
        child.signalCode,
        null,
        "server terminated before second SIGTERM",
      );

      // Deliver a second SIGTERM while shutdown is in progress; the process must stay alive until drained.
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        child.signalCode,
        null,
        "second SIGTERM terminated server during graceful shutdown",
      );

      // Finish the in-flight request so server.close() completes cleanly.
      conn.end("{}");
      const [code, signal] = await exitPromise;
      assert.equal(code, 0, stderr);
      assert.equal(signal, null, stderr);
      assert.equal(stderr.includes("Called end on pool more than once"), false);
    } finally {
      conn?.destroy();
      await stopChild(child);
    }
  }
});

test("ownerUsername defaults to paul, trims valid overrides, and rejects invalid usernames", () => {
  assert.equal(ownerUsername({}), "paul");
  assert.equal(ownerUsername({ OWNER_USERNAME: "   " }), "paul");
  assert.equal(ownerUsername({ OWNER_USERNAME: " admin_1 " }), "admin_1");
  assert.throws(() => ownerUsername({ OWNER_USERNAME: "bad\u0000name" }));
  assert.throws(() => ownerUsername({ OWNER_USERNAME: "a".repeat(65) }));
});

test("normalizeDatabaseUrl enables libpq sslmode=require compatibility only for Railway TCP proxies", () => {
  const railway =
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require";
  const normalized = normalizeDatabaseUrl(railway);
  assert.equal(
    normalized,
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require&uselibpqcompat=true",
  );
  assert.deepEqual(new pg.Client({ connectionString: normalized }).ssl, {
    rejectUnauthorized: false,
  });

  // Handles postgres: scheme, uppercase hostnames, and trailing DNS dot.
  assert.equal(
    normalizeDatabaseUrl(
      "postgres://postgres:pw@SHINKANSEN.PROXY.RLWY.NET.:32122/railway?sslmode=REQUIRE",
    ),
    "postgres://postgres:pw@SHINKANSEN.PROXY.RLWY.NET.:32122/railway?sslmode=REQUIRE&uselibpqcompat=true",
  );

  // Preserves explicit TLS overrides, stricter verification modes, custom CA certs, non-Railway hosts, and loopback test URLs.
  for (const unchanged of [
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require&uselibpqcompat=true",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require&uselibpqcompat=false",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require&sslrootcert=/etc/ssl/ca.pem",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=verify-full",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway?sslmode=verify-ca",
    "postgresql://postgres:pw@shinkansen.proxy.rlwy.net:32122/railway",
    "postgresql://postgres:pw@db.example.com:5432/cms?sslmode=require",
    "postgresql://127.0.0.1/postgres",
    "postgresql:///postgres?host=/tmp",
    "host=127.0.0.1 dbname=postgres",
  ]) {
    assert.equal(normalizeDatabaseUrl(unchanged), unchanged);
  }
});

test("storage requires bucket configuration unless tests provide an explicit local directory", () => {
  assert.throws(() => storage(undefined, {}), /Bucket configuration required/);
  assert.throws(
    () => storage(undefined, { BUCKET: "   " }),
    /Bucket configuration required/,
  );
  assert.throws(
    () =>
      storage(undefined, {
        RAILWAY_PROJECT_ID: "4aca05eb-4793-4607-b6d1-fbfa4b0087b4",
        RAILWAY_ENVIRONMENT_ID: "e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab",
        STORAGE_DIR: "/tmp/cms-test-storage",
      }),
    /Bucket configuration required/,
  );
  assert.doesNotThrow(() => storage("/tmp/cms-test-storage", {}));
  assert.doesNotThrow(() =>
    storage(undefined, { STORAGE_DIR: "/tmp/cms-test-storage" }),
  );
});

test("describeDatabaseTarget and validateStartupConfig fail closed without leaking credentials", () => {
  const railwayPublic =
    "postgresql://postgres:supersecret@shinkansen.proxy.rlwy.net:32122/railway?sslmode=require";
  const railwayInternal =
    "postgresql://postgres:supersecret@postgres.railway.internal:5432/railway";

  assert.equal(
    describeDatabaseTarget(railwayPublic),
    "shinkansen.proxy.rlwy.net:32122/railway",
  );
  assert.equal(
    describeDatabaseTarget("postgresql:///cms_local?host=/tmp"),
    "local-socket/cms_local",
  );
  assert.equal(
    describeDatabaseTarget(railwayPublic).includes("supersecret"),
    false,
  );

  const dev = {
    DATABASE_URL: railwayPublic,
    SESSION_SECRET: "s".repeat(32),
    BUCKET: "files-dev",
    ENDPOINT: "https://t3.storageapi.dev",
    REGION: "iad",
    ACCESS_KEY_ID: "ak_test",
    SECRET_ACCESS_KEY: "sk_test",
  };
  const validDevEnv = { ...dev, CMS_DEV_TARGET: devTarget(dev) };
  const cfg = validateStartupConfig(validDevEnv);
  assert.equal(cfg.databaseTarget, "shinkansen.proxy.rlwy.net:32122/railway");
  assert.equal(cfg.bucket, "files-dev");

  // Local dev rejects local databases, private Railway hosts, short secrets, and incomplete S3 config.
  assert.throws(
    () =>
      validateStartupConfig({
        ...validDevEnv,
        DATABASE_URL: "postgresql:///cms_local?host=/tmp",
      }),
    (err) => err instanceof ConfigError && /pnpm env:sync/.test(err.message),
  );
  assert.throws(
    () =>
      validateStartupConfig({
        ...validDevEnv,
        DATABASE_URL: railwayInternal,
      }),
    (err) =>
      err instanceof ConfigError && /DATABASE_PUBLIC_URL/.test(err.message),
  );
  assert.throws(
    () => validateStartupConfig({ ...validDevEnv, SESSION_SECRET: "short" }),
    (err) => err instanceof ConfigError && /SESSION_SECRET/.test(err.message),
  );
  assert.throws(
    () => validateStartupConfig({ ...validDevEnv, BUCKET: "" }),
    (err) => err instanceof ConfigError && /BUCKET/.test(err.message),
  );
  assert.throws(
    () => validateStartupConfig({ ...validDevEnv, SECRET_ACCESS_KEY: "" }),
    (err) =>
      err instanceof ConfigError && /SECRET_ACCESS_KEY/.test(err.message),
  );

  // Railway runtime allows private internal DB host.
  const prodCfg = validateStartupConfig({
    ...validDevEnv,
    RAILWAY_PROJECT_ID: "4aca05eb-4793-4607-b6d1-fbfa4b0087b4",
    RAILWAY_ENVIRONMENT_ID: "e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab",
    DATABASE_URL: railwayInternal,
  });
  assert.equal(prodCfg.secure, true);
  assert.equal(
    prodCfg.databaseTarget,
    "postgres.railway.internal:5432/railway",
  );

  // Explicit test STORAGE_DIR allows local loopback DB without S3 credentials.
  const testCfg = validateStartupConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://127.0.0.1/cms_test_1",
    SESSION_SECRET: "s".repeat(32),
    STORAGE_DIR: "/tmp/cms-test-storage",
  });
  assert.equal(testCfg.databaseTarget, "127.0.0.1/cms_test_1");
  assert.equal(testCfg.bucket, undefined);
});

test("only explicit loopback test databases can be used for destructive fixtures", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"])
    assert.equal(
      validateTestUrl(`postgresql://${host}:5432/postgres`).hostname,
      host,
    );
  for (const raw of [
    "postgresql://other.invalid/postgres",
    "postgresql://127.0.0.1/postgres?host=other.invalid",
    "postgresql://127.0.0.1/postgres?dbname=other",
    "https://localhost/postgres",
    "postgres:///postgres",
    "invalid",
  ])
    assert.throws(() => validateTestUrl(raw), /loopback/);
});

test("server and admin both reject dev target mixups before connecting", () => {
  const dev = {
    DATABASE_URL:
      "postgresql://dev.proxy.rlwy.net:12345/railway?sslmode=require",
    BUCKET: "files-dev",
    ENDPOINT: "https://t3.storageapi.dev",
    REGION: "iad",
    ACCESS_KEY_ID: "test",
    SECRET_ACCESS_KEY: "test",
    SESSION_SECRET: "x".repeat(32),
  };
  const synced = { ...dev, CMS_DEV_TARGET: devTarget(dev) };
  for (const override of [
    { BUCKET: "production-files-example" },
    { BUCKET: "files-other" },
    { ENDPOINT: "https://other.invalid" },
    { REGION: "other" },
    { DATABASE_URL: dev.DATABASE_URL.replace("12345", "43210") },
    { DATABASE_URL: dev.DATABASE_URL + "&host=other.invalid" },
    { DATABASE_URL: dev.DATABASE_URL.replace("require", "disable") },
    { STORAGE_DIR: "/tmp/files", BUCKET: "" },
    {
      NODE_ENV: "test",
      STORAGE_DIR: "/tmp/files",
      DATABASE_URL: "postgresql://localhost/cms_test_1",
    },
  ]) {
    for (const validate of [
      validateStartupConfig,
      validateDatabaseTargetForEnv,
    ])
      assert.throws(() => validate({ ...synced, ...override }), ConfigError);
  }
});
