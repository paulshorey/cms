import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./fixture.ts";
import { sortedTree } from "@cms/core/order";
import {
  Fault,
  LOGIN_IP_GLOBAL_LIMIT,
  LOGIN_SUBJECT_GLOBAL_LIMIT,
  LOGIN_SUBJECT_IP_LIMIT,
  SUBTREE_API_KEY_PATTERN,
  WORKSPACE_API_KEY_PATTERN,
  authenticateApiKey,
  changeAccountPassword,
  completeLoginAttempt,
  createApiKey,
  reserveLoginAttempt,
  resetPasswordWithCode,
  revokeOtherAccountSessions,
  rotateApiKey,
  sessionSummaryKey,
} from "@cms/core";
import { application } from "../server/app.ts";
import { hash, verifyAccountPassword } from "../server/config.ts";
import type { SmsConfig } from "../server/sms.ts";

const sampleSmsConfig: SmsConfig = {
  accountSid: "AC" + "1".repeat(32),
  username: "AC" + "1".repeat(32),
  password: "secret-auth-token",
  from: "+15551234567",
  to: "+15557654321",
};

test("PostgreSQL login throttling and TRUST_PROXY_HOPS=2 client IP extraction", async (t) => {
  // TRUST_PROXY_HOPS=2 behind Cloudflare + Railway extracts real client IP for per-account+IP, account-global, and IP-global throttling.
  {
    const { origin, db, password } = await fixture(t, {
      secure: true,
      trustProxyHops: 2,
    });
    const postLogin = async (
      username: string,
      pass: string,
      clientIp: string,
      edgeIp = "10.0.0.2",
    ) => {
      const res = await fetch(origin + "/api/v1/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CMS": "1",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": `${clientIp}, ${edgeIp}`,
        },
        body: JSON.stringify({ username, password: pass }),
      });
      return {
        status: res.status,
        retryAfter: Number(res.headers.get("retry-after") ?? "0"),
        cookie: res.headers.get("set-cookie") ?? "",
        body: await res.json(),
      };
    };

    // 5 failures for paul from attacker IP 198.51.100.77 trigger 429 on 6th try,
    // while paul from legitimate IP 203.0.113.9 still signs in and gets __Host-cms cookie!
    for (let i = 0; i < LOGIN_SUBJECT_IP_LIMIT; i++) {
      const r = await postLogin("paul", "wrong-pass", "198.51.100.77");
      assert.equal(r.status, 401);
    }
    const pairBlocked = await postLogin("paul", password, "198.51.100.77");
    assert.equal(pairBlocked.status, 429);
    assert.equal(pairBlocked.body.code, "rate_limited");
    assert.ok(pairBlocked.retryAfter >= 1);

    const legitLogin = await postLogin("paul", password, "203.0.113.9");
    assert.equal(legitLogin.status, 200);
    assert.match(legitLogin.cookie, /^__Host-cms=/);

    // Pre-mint an API key for editor before testing botnet 20-IP lockout on editor.
    const editorLogin = await postLogin("editor", password, "203.0.113.8");
    assert.equal(editorLogin.status, 200);
    const editorCookie = editorLogin.cookie.split(";")[0];
    const editorKeyRes = await fetch(origin + "/api/v1/api-keys", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editorLogin.body.accountId,
        "X-Forwarded-Proto": "https",
        "X-Forwarded-For": "203.0.113.8, 10.0.0.2",
        cookie: editorCookie,
      },
      body: JSON.stringify({
        name: "Editor Bot",
        scope: "read",
        allWorkspaces: true,
        currentPassword: password,
      }),
    });
    assert.equal(editorKeyRes.status, 201);
    const editorToken = (await editorKeyRes.json()).token as string;

    // 20 failed attempts for editor across 20 distinct IPs trigger account-wide 429 on 21st IP,
    // while editor's existing session and API key remain active!
    for (let i = 0; i < LOGIN_SUBJECT_GLOBAL_LIMIT; i++) {
      const r = await postLogin("editor", "bad-guess", `192.0.2.${10 + i}`);
      assert.equal(r.status, 401);
    }
    const botnetBlocked = await postLogin("editor", password, "192.0.2.250");
    assert.equal(botnetBlocked.status, 429);

    const keyDuringLockout = await fetch(origin + "/api/v1/me", {
      headers: {
        Authorization: `Bearer ${editorToken}`,
        "X-Forwarded-Proto": "https",
        "X-Forwarded-For": "198.51.100.200, 10.0.0.2",
      },
    });
    assert.equal(keyDuringLockout.status, 200);
    const listedKeys = await (
      await fetch(origin + "/api/v1/api-keys", {
        headers: {
          "X-Expected-Account-Id": editorLogin.body.accountId,
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.8, 10.0.0.2",
          cookie: editorCookie,
        },
      })
    ).json();
    assert.equal(listedKeys[0].lastUsedIp, "198.51.100.200");

    // 25 failed attempts from one IP across distinct usernames over 15 minutes (even below 20/min burst) trigger IP-wide 429.
    for (let i = 0; i < 10; i++) {
      await db.query(
        "INSERT INTO login_attempts(subject_lower, ip, attempted_at) VALUES($1, $2, now() - interval '5 minutes')",
        [`earlier_spray_${i}`, "198.51.100.99"],
      );
    }
    for (let i = 10; i < LOGIN_IP_GLOBAL_LIMIT; i++) {
      const r = await postLogin(`spray_${i}`, "bad-guess", "198.51.100.99");
      assert.equal(r.status, 401);
    }
    const sprayBlocked = await postLogin("viewer", password, "198.51.100.99");
    assert.equal(sprayBlocked.status, 429);
  }
});

test("CMS_REGISTRATION off and invite modes with per-IP invite throttling", async (t) => {
  {
    const closed = await fixture(t, { registration: "off" });
    const cfgOff = await (
      await fetch(closed.origin + "/api/v1/auth-config")
    ).json();
    assert.equal(cfgOff.registration, "off");
    const regOff = await fetch(closed.origin + "/api/v1/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "blocked", password: "password123" }),
    });
    assert.equal(regOff.status, 403);
    assert.equal((await regOff.json()).code, "registration_closed");

    const invite = await fixture(t, {
      secure: true,
      trustProxyHops: 1,
      registration: "invite",
      signupCode: "team-secret-2027",
    });
    const cfgInv = await (
      await fetch(invite.origin + "/api/v1/auth-config")
    ).json();
    assert.equal(cfgInv.registration, "invite");

    const postInvite = async (
      username: string,
      inviteCode: string,
      ip: string,
    ) => {
      const r = await fetch(invite.origin + "/api/v1/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CMS": "1",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": ip,
        },
        body: JSON.stringify({
          username,
          password: "password123",
          inviteCode,
        }),
      });
      return { status: r.status, body: await r.json() };
    };

    // 22 bad invite guesses across rotating external IPs do NOT DoS-lock out a legitimate invited user on their own IP!
    for (let i = 0; i < 22; i++) {
      const bad = await postInvite(
        `bot_${i}`,
        "wrong-code",
        `192.0.2.${i + 1}`,
      );
      assert.equal(bad.status, 403);
      assert.equal(bad.body.code, "invalid_invite_code");
    }
    const goodInv = await postInvite(
      "invited",
      "  team-secret-2027  ",
      "203.0.113.50",
    );
    assert.equal(goodInv.status, 201);

    // 5 bad invite guesses from a single attacker IP lock out that IP on the 6th attempt.
    for (let i = 0; i < LOGIN_SUBJECT_IP_LIMIT; i++) {
      const bad = await postInvite("victim", "wrong-code", "198.51.100.55");
      assert.equal(bad.status, 403);
    }
    const ipLockedInvite = await postInvite(
      "victim",
      "team-secret-2027",
      "198.51.100.55",
    );
    assert.equal(ipLockedInvite.status, 429);
  }
});

test("session idle timeout expires inactive browser sessions", async (t) => {
  {
    const idle = await fixture(t, { sessionIdleTimeoutMs: 60 });
    const paul = await idle.client("paul");
    assert.equal((await paul.call("/me")).username, "paul");
    await wait(90);
    await paul.call("/me", undefined, 401);
  }
});

test("active session listing, single and other-session revocation, password change, key rotation, and reset with key revocation", async (t) => {
  {
    const messages: string[] = [];
    const { origin, db, password, drainPasswordResets } = await fixture(t, {
      passwordReset: {
        readConfig: () => sampleSmsConfig,
        send: async (m) => {
          messages.push(m);
        },
      },
    });
    const signInUa = async (ua: string, pass = password) => {
      const res = await fetch(origin + "/api/v1/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CMS": "1",
          "User-Agent": ua,
        },
        body: JSON.stringify({ username: "paul", password: pass }),
      });
      assert.equal(res.status, 200);
      const cookie = res.headers.get("set-cookie")!.split(";")[0];
      const { accountId } = await res.json();
      return { cookie, accountId };
    };

    const s1 = await signInUa("Mozilla/5.0 (Macintosh) Chrome/130.0");
    const s2 = await signInUa("Mozilla/5.0 (iPhone) Version/18.0 Safari/605.1");
    const s3 = await signInUa("Mozilla/5.0 (X11; Linux) Firefox/135.0");

    const rawSids = new Set(
      (await db.query<{ sid: string }>("SELECT sid FROM session")).rows.map(
        (r) => r.sid,
      ),
    );
    const sessionsRes = await fetch(origin + "/api/v1/sessions", {
      headers: { cookie: s1.cookie, "X-Expected-Account-Id": s1.accountId },
    });
    assert.equal(sessionsRes.status, 200);
    const sessions = (await sessionsRes.json()) as {
      id: string;
      current: boolean;
      userAgent: string | null;
    }[];
    assert.equal(sessions.length, 3);
    assert.equal(sessions[0].current, true);
    for (const s of sessions) {
      assert.match(s.id, /^[0-9a-f]{16}$/);
      assert.equal(rawSids.has(s.id), false);
    }

    // Cannot revoke current session via DELETE /sessions/:id
    const selfDel = await fetch(`${origin}/api/v1/sessions/${sessions[0].id}`, {
      method: "DELETE",
      headers: {
        cookie: s1.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": s1.accountId,
      },
    });
    assert.equal(selfDel.status, 422);
    assert.equal((await selfDel.json()).code, "cannot_revoke_current_session");

    // Revoke s2 specifically
    const iphoneSession = sessions.find((s) =>
      s.userAgent?.includes("iPhone"),
    )!;
    const delS2 = await fetch(`${origin}/api/v1/sessions/${iphoneSession.id}`, {
      method: "DELETE",
      headers: {
        cookie: s1.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": s1.accountId,
      },
    });
    assert.equal(delS2.status, 200);
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s2.cookie } }))
        .status,
      401,
    );
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s3.cookie } }))
        .status,
      200,
    );

    // Revoke all other sessions rotates s1's cookie (invalidating any stolen copy of old s1.cookie) and kills s3
    const oldS1Cookie = s1.cookie;
    const revOthers = await fetch(origin + "/api/v1/sessions/revoke-others", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: s1.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": s1.accountId,
      },
      body: "{}",
    });
    assert.equal(revOthers.status, 200);
    assert.equal((await revOthers.json()).revokedCount, 1);
    const rotatedS1Cookie = revOthers.headers.get("set-cookie")!.split(";")[0];
    assert.notEqual(rotatedS1Cookie, oldS1Cookie);
    s1.cookie = rotatedS1Cookie;
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: oldS1Cookie } }))
        .status,
      401,
    );
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s3.cookie } }))
        .status,
      401,
    );
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s1.cookie } }))
        .status,
      200,
    );

    // A stale session row with outdated credentialVersion never appears in GET /sessions
    await db.query(
      "INSERT INTO session(sid, sess, expire) VALUES($1, $2, now() + interval '1 day')",
      [
        "stale-zombie-sid",
        JSON.stringify({
          cookie: { originalMaxAge: 86400000 },
          accountId: s1.accountId,
          credentialVersion: 0,
        }),
      ],
    );
    const activeAfterRevoke = (await (
      await fetch(origin + "/api/v1/sessions", {
        headers: { cookie: s1.cookie, "X-Expected-Account-Id": s1.accountId },
      })
    ).json()) as { id: string }[];
    assert.equal(activeAfterRevoke.length, 1);

    // Create an API key, rotate it, and verify revision attribution survives rotation
    const me1 = await (
      await fetch(origin + "/api/v1/me", { headers: { cookie: s1.cookie } })
    ).json();
    const wId = me1.workspaces[0].id as string;
    const createdKey = await (
      await fetch(origin + "/api/v1/api-keys", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: s1.cookie,
          "X-CMS": "1",
          "X-Expected-Account-Id": s1.accountId,
        },
        body: JSON.stringify({
          name: "Rotatable Agent",
          scope: "write",
          allWorkspaces: false,
          workspaceIds: [wId],
          expiresInDays: 30,
          currentPassword: password,
        }),
      })
    ).json();

    const itemId = randomUUID();
    await fetch(`${origin}/api/v1/workspaces/${wId}/commands`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${createdKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        op: "create",
        mutationId: randomUUID(),
        itemId,
        baseVersion: "0",
        data: { parentId: null, body: "Before rotation" },
      }),
    });

    // Wrong password rejected on rotate
    const badRotate = await fetch(
      `${origin}/api/v1/api-keys/${createdKey.key.id}/rotate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: s1.cookie,
          "X-CMS": "1",
          "X-Expected-Account-Id": s1.accountId,
        },
        body: JSON.stringify({ currentPassword: "wrong" }),
      },
    );
    assert.equal(badRotate.status, 401);

    const rotatedRes = await fetch(
      `${origin}/api/v1/api-keys/${createdKey.key.id}/rotate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: s1.cookie,
          "X-CMS": "1",
          "X-Expected-Account-Id": s1.accountId,
        },
        body: JSON.stringify({ currentPassword: password }),
      },
    );
    assert.equal(rotatedRes.status, 201);
    const rotated = await rotatedRes.json();
    assert.equal(rotated.revokedKeyId, createdKey.key.id);
    assert.notEqual(rotated.token, createdKey.token);
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { Authorization: `Bearer ${createdKey.token}` },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { Authorization: `Bearer ${rotated.token}` },
        })
      ).status,
      200,
    );

    // Signed-in password change rotates s1's cookie (invalidating pre-change s1.cookie), revokes s4, and keeps API key when revokeApiKeys=false
    const s4 = await signInUa("Mozilla/5.0 Second Mac", password);
    const prePwCookie = s1.cookie;
    const newPass1 = "updated-secret-pass-1";
    const pwChange = await fetch(origin + "/api/v1/account/password", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: s1.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": s1.accountId,
      },
      body: JSON.stringify({
        currentPassword: password,
        newPassword: newPass1,
        revokeApiKeys: false,
      }),
    });
    assert.equal(pwChange.status, 200);
    assert.equal((await pwChange.json()).revokedSessions, 1);
    const postPwCookie = pwChange.headers.get("set-cookie")!.split(";")[0];
    assert.notEqual(postPwCookie, prePwCookie);
    s1.cookie = postPwCookie;
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: prePwCookie } }))
        .status,
      401,
    );
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s1.cookie } }))
        .status,
      200,
    );
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s4.cookie } }))
        .status,
      401,
    );
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { Authorization: `Bearer ${rotated.token}` },
        })
      ).status,
      200,
    );

    // Password reset with revokeApiKeys: true revokes BOTH sessions and active API keys
    const resetReq = await (
      await fetch(origin + "/api/v1/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CMS": "1" },
        body: JSON.stringify({ username: "paul" }),
      })
    ).json();
    await drainPasswordResets();
    const code = /^Code: ([0-9a-f]{32})$/m.exec(messages[0])![1];
    const resetDone = await fetch(origin + "/api/v1/password-reset/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({
        requestId: resetReq.requestId,
        code,
        password: "recovered-pass-2027",
        revokeApiKeys: true,
      }),
    });
    assert.equal(resetDone.status, 200);
    assert.equal(
      (await fetch(origin + "/api/v1/me", { headers: { cookie: s1.cookie } }))
        .status,
      401,
    );
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { Authorization: `Bearer ${rotated.token}` },
        })
      ).status,
      401,
    );
  }
});

test("subtree-scoped API keys, atomic POST W/commands/batch, and archived-item discovery & recovery", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const pubId = randomUUID(),
    post1 = randomUUID(),
    privId = randomUUID(),
    secret1 = randomUUID(),
    outsideMutation = randomUUID();

  // Seed Published and Private Notes branches via atomic batch as human owner!
  const seedBatchId = randomUUID();
  const seedRes = await paul.call(`${paul.path}/commands/batch`, {
    batchId: seedBatchId,
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: pubId,
        baseVersion: "0",
        data: { parentId: null, body: "Published" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: post1,
        baseVersion: "0",
        data: { parentId: pubId, body: "Welcome post" },
      },
      {
        op: "create",
        mutationId: outsideMutation,
        itemId: privId,
        baseVersion: "0",
        data: { parentId: null, body: "Private Notes" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: secret1,
        baseVersion: "0",
        data: {
          parentId: privId,
          body: "Secret tax ID",
          targetId: post1,
          taskStatus: "Private status",
        },
      },
      {
        op: "setLink",
        mutationId: randomUUID(),
        itemId: post1,
        baseVersion: "1",
        data: { targetId: secret1, present: true },
      },
    ],
  });
  assert.equal(seedRes.changed, true);
  assert.equal(seedRes.workspaceRevision, "1");
  assert.equal(seedRes.results.length, 5);

  // Attach a private file to secret1
  const privForm = new FormData();
  privForm.set("mutationId", randomUUID());
  privForm.set("baseVersion", "1");
  privForm.set("file", new Blob(["Private bytes"]), "private.txt");
  const privFile = (
    await paul.call(`${paul.path}/items/${secret1}/attachments`, privForm)
  ).attachment.id as string;

  // Subtree validation: empty/omitted workspaceIds returns workspaces_required first,
  // while allWorkspaces=true or multiple distinct workspaces returns invalid_root_scope.
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "Missing Subtree Workspace",
          scope: "read",
          allWorkspaces: false,
          rootItemId: pubId,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "workspaces_required",
  );
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "Empty Subtree Workspaces",
          scope: "read",
          allWorkspaces: false,
          workspaceIds: [],
          rootItemId: pubId,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "workspaces_required",
  );
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "Multi-Workspace Subtree",
          scope: "read",
          allWorkspaces: false,
          workspaceIds: [w, randomUUID()],
          rootItemId: pubId,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "invalid_root_scope",
  );
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "Invalid Subtree",
          scope: "read",
          allWorkspaces: true,
          rootItemId: pubId,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "invalid_root_scope",
  );

  const subWrite = await paul.call(
    "/api-keys",
    {
      name: "Published Subtree Agent",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: pubId,
      currentPassword: password,
    },
    201,
  );
  assert.equal(subWrite.key.rootItemId, pubId);
  assert.equal(subWrite.key.rootItemLabel, "Published");

  const subRead = await paul.call(
    "/api-keys",
    {
      name: "Published Reader",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: pubId,
      currentPassword: password,
    },
    201,
  );

  async function bearer(
    token: string,
    path: string,
    options: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) {
    const isForm = options.body instanceof FormData;
    const res = await fetch(origin + "/api/v1" + path, {
      method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body !== undefined && !isForm
          ? { "Content-Type": "application/json" }
          : {}),
        ...(options.headers ?? {}),
      },
      body:
        options.body === undefined
          ? undefined
          : isForm
            ? (options.body as FormData)
            : JSON.stringify(options.body),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body:
        text && res.headers.get("content-type")?.includes("json")
          ? JSON.parse(text)
          : text,
    };
  }

  // /me exposes rootItemId
  const meSub = await bearer(subWrite.token, "/me");
  assert.equal(meSub.status, 200);
  assert.equal(meSub.body.rootItemId, pubId);

  // GET /snapshot without ?root defaults to pubId subtree, excludes Private Notes and cross-branch links, and binds ETag to :pubId
  const snapSub = await bearer(subRead.token, `${paul.path}/snapshot`);
  assert.equal(snapSub.status, 200);
  assert.deepEqual(
    snapSub.body.items.map((i: { id: string }) => i.id),
    [pubId, post1],
  );
  assert.deepEqual(snapSub.body.links, []);
  assert.equal(snapSub.body.taskStatuses, undefined);
  for (const taskStatus of ["Private status", "New label"]) {
    const result = await bearer(subWrite.token, `${paul.path}/commands`, {
      body: {
        op: "setFields",
        mutationId: randomUUID(),
        itemId: post1,
        baseVersion: "2",
        data: { taskStatus },
      },
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "insufficient_scope");
  }
  const subEtag = snapSub.headers.get("etag")!;
  assert.ok(subEtag.includes(pubId));
  assert.equal(
    (
      await bearer(subRead.token, `${paul.path}/snapshot`, {
        headers: { "If-None-Match": subEtag },
      })
    ).status,
    304,
  );

  // Subtree key cannot read outside snapshot root, outside items, outside files, outside history, or outside receipts,
  // and item detail inside subtree strips outgoing/backlink references to secret1!
  assert.equal(
    (await bearer(subRead.token, `${paul.path}/snapshot?root=${privId}`))
      .status,
    404,
  );
  const postDetail = await bearer(subRead.token, `${paul.path}/items/${post1}`);
  assert.equal(postDetail.status, 200);
  assert.deepEqual(postDetail.body.outgoing, []);
  assert.deepEqual(postDetail.body.backlinks, []);
  assert.equal(
    (await bearer(subWrite.token, `${paul.path}/items/${privId}`)).status,
    404,
  );
  assert.equal(
    (await bearer(subWrite.token, `${paul.path}/items/${secret1}/history`))
      .status,
    404,
  );
  assert.equal(
    (
      await bearer(
        subWrite.token,
        `${paul.path}/items/${secret1}/attachments/${privFile}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (await bearer(subWrite.token, `${paul.path}/receipts/${outsideMutation}`))
      .status,
    404,
  );

  // Subtree write boundary checks: cannot create root sibling, create under privId, move/archive pubId, move post1 out, link out, or setRootSort
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Escape to root" },
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: privId, body: "Escape to private" },
        },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "setArchived",
          mutationId: randomUUID(),
          itemId: pubId,
          baseVersion: "1",
          data: { archived: true },
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "move",
          mutationId: randomUUID(),
          itemId: pubId,
          baseVersion: "1",
          data: { parentId: null },
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "move",
          mutationId: randomUUID(),
          itemId: post1,
          baseVersion: "2",
          data: { parentId: privId },
        },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "setLink",
          mutationId: randomUUID(),
          itemId: post1,
          baseVersion: "2",
          data: { targetId: privId, present: true },
        },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "setRootSort",
          mutationId: randomUUID(),
          itemId: w,
          baseVersion: "1",
          data: { mode: "name" },
        },
      })
    ).status,
    403,
  );

  // File-first upload boundary checks on subtree key
  const rootUpload = new FormData();
  rootUpload.set("mutationId", randomUUID());
  rootUpload.set("baseVersion", "0");
  rootUpload.set("parentId", "root");
  rootUpload.set("file", new Blob(["Root escape"]), "escape.txt");
  assert.equal(
    (
      await bearer(
        subWrite.token,
        `${paul.path}/items/${randomUUID()}/attachments`,
        { body: rootUpload },
      )
    ).status,
    403,
  );

  // Atomic batch write inside subtree: creates parent + 2 children + link + edits post1 in ONE transaction & ONE revision bump!
  const sectionId = randomUUID(),
    childA = randomUUID(),
    childB = randomUUID(),
    batchId = randomUUID(),
    innerM1 = randomUUID();
  const batchPayload = {
    batchId,
    commands: [
      {
        op: "create",
        mutationId: innerM1,
        itemId: sectionId,
        baseVersion: "0",
        data: { parentId: pubId, body: "Docs Section" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: childA,
        baseVersion: "0",
        data: {
          parentId: sectionId,
          body: "Install guide",
          taskStatus: "open",
        },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: childB,
        baseVersion: "0",
        data: {
          parentId: sectionId,
          body: "API reference",
          targetId: childA,
        },
      },
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: post1,
        baseVersion: "2",
        data: { body: "Welcome post v3" },
      },
    ],
  };
  const batchRes = await bearer(subWrite.token, `${paul.path}/commands/batch`, {
    body: batchPayload,
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.body.changed, true);
  assert.equal(batchRes.body.workspaceRevision, "3"); // 1 (seed) -> 2 (privFile) -> 3 (entire batch!)
  assert.equal(batchRes.body.results.length, 4);

  // Idempotent retry returns identical receipt without incrementing revision
  const batchRetry = await bearer(
    subWrite.token,
    `${paul.path}/commands/batch`,
    { body: batchPayload },
  );
  assert.equal(batchRetry.status, 200);
  assert.deepEqual(batchRetry.body, batchRes.body);
  assert.equal(
    (await bearer(subWrite.token, `${paul.path}/receipts/${batchId}`)).status,
    200,
  );
  assert.equal(
    (await bearer(subWrite.token, `${paul.path}/receipts/${innerM1}`)).status,
    200,
  );

  // Duplicate mutationId inside batch -> 422 duplicate_mutation
  const dupId = randomUUID();
  const dupBatch = await bearer(subWrite.token, `${paul.path}/commands/batch`, {
    body: {
      batchId: randomUUID(),
      commands: [
        {
          op: "create",
          mutationId: dupId,
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: pubId, body: "One" },
        },
        {
          op: "create",
          mutationId: dupId,
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: pubId, body: "Two" },
        },
      ],
    },
  });
  assert.equal(dupBatch.status, 422);
  assert.equal(dupBatch.body.code, "duplicate_mutation");

  // Atomic rollback: if command 2 fails, command 1's item is completely rolled back
  const rolledBackItem = randomUUID();
  const failedBatch = await bearer(
    subWrite.token,
    `${paul.path}/commands/batch`,
    {
      body: {
        batchId: randomUUID(),
        commands: [
          {
            op: "create",
            mutationId: randomUUID(),
            itemId: rolledBackItem,
            baseVersion: "0",
            data: { parentId: pubId, body: "Must roll back" },
          },
          {
            op: "setText",
            mutationId: randomUUID(),
            itemId: post1,
            baseVersion: "999", // stale version!
            data: { body: "Boom" },
          },
        ],
      },
    },
  );
  assert.equal(failedBatch.status, 409);
  assert.equal(failedBatch.body.code, "stale_version");
  assert.equal(
    (await db.query("SELECT 1 FROM items WHERE id=$1", [rolledBackItem]))
      .rowCount,
    0,
  );

  // Archived discovery & recovery: archive sectionId (inside pubId) and privId (outside pubId)
  await bearer(subWrite.token, `${paul.path}/commands`, {
    body: {
      op: "setArchived",
      mutationId: randomUUID(),
      itemId: sectionId,
      baseVersion: "1",
      data: { archived: true },
    },
  });
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: privId,
    baseVersion: "1",
    data: { archived: true },
  });

  // Read-only key cannot access /archived or ?includeArchived=true
  assert.equal(
    (await bearer(subRead.token, `${paul.path}/archived`)).status,
    403,
  );
  assert.equal(
    (
      await bearer(
        subRead.token,
        `${paul.path}/items/${sectionId}?includeArchived=true`,
      )
    ).status,
    403,
  );

  // Subtree write key sees ONLY archived items under pubId (sectionId + childA + childB), NEVER privId or secret1!
  const subArchived = await bearer(subWrite.token, `${paul.path}/archived`);
  assert.equal(subArchived.status, 200);
  assert.deepEqual(
    subArchived.body.items.map(
      (i: { id: string; canUnarchive: boolean; hiddenByAncestor: boolean }) => [
        i.id,
        i.canUnarchive,
        i.hiddenByAncestor,
      ],
    ),
    [
      [sectionId, true, false],
      [childA, false, true],
      [childB, false, true],
    ],
  );
  assert.equal(
    (
      await bearer(
        subWrite.token,
        `${paul.path}/items/${privId}?includeArchived=true`,
      )
    ).status,
    404,
  );

  // Subtree write key inspects sectionId with ?includeArchived=true and unarchives it!
  const archivedDetail = await bearer(
    subWrite.token,
    `${paul.path}/items/${sectionId}?includeArchived=true`,
  );
  assert.equal(archivedDetail.status, 200);
  assert.equal(archivedDetail.body.canUnarchive, true);
  const unarchiveRes = await bearer(subWrite.token, `${paul.path}/commands`, {
    body: {
      op: "setArchived",
      mutationId: randomUUID(),
      itemId: sectionId,
      baseVersion: archivedDetail.body.version,
      data: { archived: false },
    },
  });
  assert.equal(unarchiveRes.status, 200);
  const restoredSnap = await bearer(subRead.token, `${paul.path}/snapshot`);
  assert.equal(restoredSnap.body.items.length, 5);

  // If the workspace owner archives pubId itself, subtree keys immediately receive 404 across snapshot, archived, and commands
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: pubId,
    baseVersion: "1",
    data: { archived: true },
  });
  assert.equal(
    (await bearer(subRead.token, `${paul.path}/snapshot`)).status,
    404,
  );
  assert.equal(
    (await bearer(subWrite.token, `${paul.path}/archived`)).status,
    404,
  );
  assert.equal(
    (
      await bearer(subWrite.token, `${paul.path}/commands`, {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: pubId, body: "Blocked while root archived" },
        },
      })
    ).status,
    404,
  );
});

test("concurrent metadata-refreshing request cannot resurrect an individually revoked session", async (t) => {
  {
    const { origin, db, password } = await fixture(t);
    const loginSession = async (ua: string) => {
      const res = await fetch(origin + "/api/v1/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CMS": "1",
          "User-Agent": ua,
        },
        body: JSON.stringify({ username: "paul", password }),
      });
      assert.equal(res.status, 200);
      const cookie = res.headers.get("set-cookie")!.split(";")[0];
      const { accountId } = (await res.json()) as { accountId: string };
      return { cookie, accountId };
    };

    const owner = await loginSession("Mozilla/5.0 Owner Mac");
    const target = await loginSession("Mozilla/5.0 Revoked Laptop");
    const me = await (
      await fetch(origin + "/api/v1/me", { headers: { cookie: owner.cookie } })
    ).json();
    const w = me.workspaces[0].id as string;

    const listed = (await (
      await fetch(origin + "/api/v1/sessions", {
        headers: {
          cookie: owner.cookie,
          "X-Expected-Account-Id": owner.accountId,
        },
      })
    ).json()) as { id: string; current: boolean }[];
    const targetSummary = listed.find((s) => !s.current)!;
    assert.ok(targetSummary);

    const sids = (
      await db.query<{ sid: string }>(
        "SELECT sid FROM session WHERE sess->>'accountId' = $1",
        [owner.accountId],
      )
    ).rows;
    const targetSid = sids.find(
      (r) => sessionSummaryKey(r.sid) === targetSummary.id,
    )!.sid;

    // Backdate target's lastSeenAt past 5-minute touch threshold so its next request mutates req.session.
    const oldSeen = new Date(Date.now() - 10 * 60_000).toISOString();
    await db.query(
      "UPDATE session SET sess = jsonb_set(sess::jsonb, '{lastSeenAt}', to_jsonb($2::text))::json WHERE sid = $1",
      [targetSid, oldSeen],
    );

    const locker = await db.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", [
        w,
      ]);

      const inflight = fetch(`${origin}/api/v1/workspaces/${w}/commands`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: target.cookie,
          "X-CMS": "1",
          "X-Expected-Account-Id": target.accountId,
        },
        body: JSON.stringify({
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "In-flight write" },
        }),
      });

      for (let i = 0; i < 100; i++) {
        const waiting = await db.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if (waiting.rowCount) break;
        await wait(10);
      }

      const delRes = await fetch(
        `${origin}/api/v1/sessions/${targetSummary.id}`,
        {
          method: "DELETE",
          headers: {
            cookie: owner.cookie,
            "X-CMS": "1",
            "X-Expected-Account-Id": owner.accountId,
          },
        },
      );
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).revoked, true);

      await locker.query("ROLLBACK");
      const finished = await inflight;
      // Write-lock credential revalidation rejects the queued write once targetSid was revoked,
      // and neither touchAccountSession nor SessionStore resurrects the deleted session row.
      assert.equal(finished.status, 401);
      assert.equal(finished.headers.get("set-cookie"), null);
      assert.equal(
        ((await finished.json()) as { code: string }).code,
        "unauthenticated",
      );
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      locker.release();
    }

    assert.equal(
      (await db.query("SELECT 1 FROM session WHERE sid = $1", [targetSid]))
        .rowCount,
      0,
    );
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { cookie: target.cookie },
        })
      ).status,
      401,
    );
  }
});

test("credential-version and live-session revalidation across password verification and transaction execution", async (t) => {
  {
    const messages: string[] = [];
    const { origin, db, password, drainPasswordResets } = await fixture(t, {
      passwordReset: {
        readConfig: () => sampleSmsConfig,
        send: async (m) => {
          messages.push(m);
        },
      },
    });
    const loginPaul = async (pass: string) => {
      const r = await fetch(origin + "/api/v1/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CMS": "1" },
        body: JSON.stringify({ username: "paul", password: pass }),
      });
      assert.equal(r.status, 200);
      const cookie = r.headers.get("set-cookie")!.split(";")[0];
      const { accountId } = (await r.json()) as { accountId: string };
      return { cookie, accountId };
    };

    const s0 = await loginPaul(password);
    const verifiedBeforeReset = await verifyAccountPassword(
      db,
      s0.accountId,
      password,
    );
    assert.equal(verifiedBeforeReset?.credentialVersion, 0);

    const initialKey = await createApiKey(
      db,
      s0.accountId,
      { name: "Pre-reset Key", scope: "read", allWorkspaces: true },
      { expectedCredentialVersion: 0 },
    );

    // Owner completes password reset with revokeApiKeys=true before stale operations commit.
    const reqReset = await (
      await fetch(origin + "/api/v1/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CMS": "1" },
        body: JSON.stringify({ username: "paul" }),
      })
    ).json();
    await drainPasswordResets();
    const code = /^Code: ([0-9a-f]{32})$/m.exec(messages[0])![1];
    const recoveredPass = "authoritative-reset-pass-1";
    const didReset = await resetPasswordWithCode(
      db,
      reqReset.requestId,
      code,
      () => hash(recoveredPass),
      { revokeApiKeys: true },
    );
    assert.equal(didReset, true);

    await assert.rejects(
      () =>
        createApiKey(
          db,
          s0.accountId,
          { name: "Stale Key Mint", scope: "write", allWorkspaces: true },
          { expectedCredentialVersion: 0 },
        ),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );
    await assert.rejects(
      () =>
        rotateApiKey(db, s0.accountId, initialKey.key.id, {
          sessionGuard: { expectedCredentialVersion: 0 },
        }),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );
    await assert.rejects(
      () =>
        changeAccountPassword(db, s0.accountId, 0, () =>
          hash("attacker-overwrite-pass"),
        ),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );
    await assert.rejects(
      () => revokeOtherAccountSessions(db, s0.accountId, "stale-sid", 0),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );

    // Authoritative reset password, revoked keys, and zero surviving sessions remain intact.
    assert.ok(await verifyAccountPassword(db, s0.accountId, recoveredPass));
    assert.equal(
      await verifyAccountPassword(db, s0.accountId, "attacker-overwrite-pass"),
      undefined,
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL",
          [s0.accountId],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (
        await db.query("SELECT 1 FROM session WHERE sess->>'accountId' = $1", [
          s0.accountId,
        ])
      ).rowCount,
      0,
    );

    // Also verify individual session deletion blocks stale operations even when credential_version matches.
    const sA = await loginPaul(recoveredPass);
    const sB = await loginPaul(recoveredPass);
    const sids = (
      await db.query<{ sid: string }>(
        "SELECT sid FROM session WHERE sess->>'accountId' = $1",
        [sA.accountId],
      )
    ).rows;
    const listedSessions = (await (
      await fetch(origin + "/api/v1/sessions", {
        headers: { cookie: sA.cookie, "X-Expected-Account-Id": sA.accountId },
      })
    ).json()) as { id: string; current: boolean }[];
    const sBKey = listedSessions.find((s) => !s.current)!.id;
    const sBSid = sids.find((r) => sessionSummaryKey(r.sid) === sBKey)!.sid;

    const delB = await fetch(`${origin}/api/v1/sessions/${sBKey}`, {
      method: "DELETE",
      headers: {
        cookie: sA.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": sA.accountId,
      },
    });
    assert.equal(delB.status, 200);

    await assert.rejects(
      () =>
        createApiKey(
          db,
          sA.accountId,
          { name: "Revoked Session Key", scope: "read", allWorkspaces: true },
          { expectedCredentialVersion: 1, currentSessionId: sBSid },
        ),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );
    await assert.rejects(
      () =>
        changeAccountPassword(
          db,
          sA.accountId,
          1,
          () => hash("revoked-session-pass"),
          { currentSessionId: sBSid },
        ),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );
    await assert.rejects(
      () => revokeOtherAccountSessions(db, sA.accountId, sBSid, 1),
      (e: unknown) => e instanceof Fault && e.status === 401,
    );
  }
});

test("concurrent multi-instance PostgreSQL login throttle admission, reservation release, and cooldown recovery", async (t) => {
  {
    const {
      origin: origin1,
      db,
      files,
      password,
    } = await fixture(t, {
      secure: true,
      trustProxyHops: 1,
    });
    const app2 = application({
      pool: db,
      secret: randomUUID(),
      storage: files,
      limit: 1024 * 32,
      secure: true,
      trustProxyHops: 1,
    });
    const server2 = app2.listen(0, "127.0.0.1");
    await once(server2, "listening");
    const addr2 = server2.address();
    assert(addr2 && typeof addr2 === "object");
    const origin2 = "http://127.0.0.1:" + addr2.port;

    try {
      const origins = [origin1, origin2];
      const attemptLogin = async (
        idx: number,
        username: string,
        pass: string,
        ip: string,
      ) => {
        const res = await fetch(origins[idx % 2] + "/api/v1/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CMS": "1",
            "X-Forwarded-Proto": "https",
            "X-Forwarded-For": ip,
          },
          body: JSON.stringify({ username, password: pass }),
        });
        return res.status;
      };

      // Pair boundary (5): 12 concurrent failures for paul from one IP across two servers.
      const pairStatuses = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          attemptLogin(i, "paul", "wrong-pass", "198.51.100.10"),
        ),
      );
      assert.equal(
        pairStatuses.filter((s) => s === 401).length,
        LOGIN_SUBJECT_IP_LIMIT,
      );
      assert.equal(
        pairStatuses.filter((s) => s === 429).length,
        12 - LOGIN_SUBJECT_IP_LIMIT,
      );

      // Account-global boundary (20): 28 concurrent failures for editor from 28 distinct IPs across two servers.
      const subjectStatuses = await Promise.all(
        Array.from({ length: 28 }, (_, i) =>
          attemptLogin(i, "editor", "wrong-pass", `192.0.2.${i + 1}`),
        ),
      );
      assert.equal(
        subjectStatuses.filter((s) => s === 401).length,
        LOGIN_SUBJECT_GLOBAL_LIMIT,
      );
      assert.equal(
        subjectStatuses.filter((s) => s === 429).length,
        28 - LOGIN_SUBJECT_GLOBAL_LIMIT,
      );

      // IP-global boundary (25): 32 concurrent failures (16 per instance, below 20/min local limiter) from one IP.
      const ipStatuses = await Promise.all(
        Array.from({ length: 32 }, (_, i) =>
          attemptLogin(i, `spray_target_${i}`, "wrong-pass", "198.51.100.200"),
        ),
      );
      assert.equal(
        ipStatuses.filter((s) => s === 401).length,
        LOGIN_IP_GLOBAL_LIMIT,
      );
      assert.equal(
        ipStatuses.filter((s) => s === 429).length,
        32 - LOGIN_IP_GLOBAL_LIMIT,
      );

      // Reservation release preserves failures that arrived AFTER the successful login started.
      const earlyFail = await reserveLoginAttempt(db, "viewer", "203.0.113.77");
      assert.equal(earlyFail.allowed, true);
      await completeLoginAttempt(db, earlyFail.reservation, "failed");

      const validStart = await reserveLoginAttempt(
        db,
        "viewer",
        "203.0.113.77",
      );
      assert.equal(validStart.allowed, true);

      const laterFail = await reserveLoginAttempt(db, "viewer", "203.0.113.77");
      assert.equal(laterFail.allowed, true);
      await completeLoginAttempt(db, laterFail.reservation, "failed");

      await completeLoginAttempt(db, validStart.reservation, "success");
      const remainingViewer = await db.query(
        "SELECT id::text FROM login_attempts WHERE subject_lower = 'acct:viewer' AND ip = '203.0.113.77'",
      );
      assert.deepEqual(
        remainingViewer.rows.map((r) => r.id),
        [laterFail.reservation.attemptId],
      );

      // Cooldown expiry (>15 min) restores login admission on paul's throttled pair.
      await db.query(
        "UPDATE login_attempts SET attempted_at = now() - interval '16 minutes' WHERE subject_lower = 'acct:paul' AND ip = '198.51.100.10'",
      );
      assert.equal(
        await attemptLogin(0, "paul", password, "198.51.100.10"),
        200,
      );
    } finally {
      app2.locals.transferWorker?.stop();
      server2.close();
      server2.closeAllConnections();
      await app2.locals.transferWorker?.idle();
      await app2.locals.drainPasswordResets?.();
    }
  }
});

test("subtree-scoped history reference redaction, nested root parent masking, batch conflict attribution, legacy reset hashes, and rotation TTL recovery", async (t) => {
  {
    const { origin, db, client, password } = await fixture(t);
    const paul = await client("paul");
    const w = paul.w;

    const privAncestor = randomUUID(),
      nestedPub = randomUUID(),
      pubSibling = randomUUID(),
      otherPriv = randomUUID(),
      migratedItem = randomUUID();

    await paul.call(`${paul.path}/commands/batch`, {
      batchId: randomUUID(),
      commands: [
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: privAncestor,
          baseVersion: "0",
          data: { parentId: null, body: "Private Company Root" },
        },
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: nestedPub,
          baseVersion: "0",
          data: { parentId: privAncestor, body: "Shared Knowledge Base" },
        },
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: pubSibling,
          baseVersion: "0",
          data: { parentId: nestedPub, body: "Public Glossary" },
        },
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: otherPriv,
          baseVersion: "0",
          data: { parentId: null, body: "Private Incubator" },
        },
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: migratedItem,
          baseVersion: "0",
          data: {
            parentId: otherPriv,
            body: "Pre-publication draft v1",
            targetId: otherPriv,
          },
        },
      ],
    });

    // v2: edit text while still in private branch; v3: move into nestedPub; v4: link to pubSibling; v5: link to privAncestor
    await paul.call(`${paul.path}/commands`, {
      op: "setText",
      mutationId: randomUUID(),
      itemId: migratedItem,
      baseVersion: "1",
      data: { body: "Ready for publication v2" },
    });
    await paul.call(`${paul.path}/commands`, {
      op: "move",
      mutationId: randomUUID(),
      itemId: migratedItem,
      baseVersion: "2",
      data: { parentId: nestedPub },
    });
    await paul.call(`${paul.path}/commands`, {
      op: "setLink",
      mutationId: randomUUID(),
      itemId: migratedItem,
      baseVersion: "3",
      data: { targetId: pubSibling, present: true },
    });
    await paul.call(`${paul.path}/commands`, {
      op: "setLink",
      mutationId: randomUUID(),
      itemId: migratedItem,
      baseVersion: "4",
      data: { targetId: privAncestor, present: true },
    });

    const nestedKey = await paul.call(
      "/api-keys",
      {
        name: "Nested KB Agent",
        scope: "write",
        allWorkspaces: false,
        workspaceIds: [w],
        rootItemId: nestedPub,
        expiresInDays: 14,
        currentPassword: password,
      },
      201,
    );

    const callKey = async (
      token: string,
      path: string,
      body?: unknown,
      method = body ? "POST" : "GET",
    ) => {
      const res = await fetch(origin + "/api/v1" + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    };

    // Nested rootItemId masks its outside parentId (privAncestor) in both snapshot and detail.
    const snap = await callKey(nestedKey.token, `${paul.path}/snapshot`);
    assert.equal(snap.status, 200);
    const snapRoot = snap.body.items.find(
      (i: { id: string }) => i.id === nestedPub,
    );
    assert.equal(snapRoot.parentId, null);
    const rootDetail = await callKey(
      nestedKey.token,
      `${paul.path}/items/${nestedPub}`,
    );
    assert.equal(rootDetail.body.parentId, null);

    // Live detail on migratedItem exposes only internal link (pubSibling), never otherPriv or privAncestor.
    const liveMigrated = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}`,
    );
    assert.equal(liveMigrated.status, 200);
    assert.equal(liveMigrated.body.parentId, nestedPub);
    assert.deepEqual(liveMigrated.body.outgoing, [pubSibling]);

    // History timeline retains prior text revisions per policy while redacting outside UUIDs across all versions!
    const histList = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}/history`,
    );
    assert.equal(histList.status, 200);
    assert.equal(histList.body.length, 5);
    assert.equal(histList.body[4].preview, "Pre-publication draft v1");

    const v1 = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}/history/1`,
    );
    assert.equal(v1.body.state.parentId, null);
    assert.equal(v1.body.change.targetId, null);

    const v2 = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}/history/2`,
    );
    assert.equal(v2.body.state.parentId, null);

    const v3 = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}/history/3`,
    );
    assert.equal(v3.body.state.parentId, nestedPub);
    assert.equal(v3.body.change.previousParent, null);

    const v4 = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}/history/4`,
    );
    assert.equal(v4.body.change.targetId, pubSibling);

    const v5 = await callKey(
      nestedKey.token,
      `${paul.path}/items/${migratedItem}/history/5`,
    );
    assert.equal(v5.body.change.targetId, null);

    // Owner session still sees full unredacted history references.
    const ownerV3 = await paul.call(
      `${paul.path}/items/${migratedItem}/history/3`,
    );
    assert.equal(ownerV3.change.previousParent, otherPriv);

    // 5. Failed batch returns committed post-rollback current state (not uncommitted earlier batch edits) + commandIndex & mutationId.
    const revBeforeFail = (
      await callKey(nestedKey.token, `${paul.path}/snapshot`)
    ).body.revision;
    const failBatchId = randomUUID(),
      failM0 = randomUUID(),
      failM1 = randomUUID();
    const sameItemFail = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      {
        batchId: failBatchId,
        commands: [
          {
            op: "setText",
            mutationId: failM0,
            itemId: pubSibling,
            baseVersion: "1",
            data: { body: "Uncommitted glossary v2" },
          },
          {
            op: "setText",
            mutationId: failM1,
            itemId: pubSibling,
            baseVersion: "1", // stale relative to Command 0!
            data: { body: "Conflicting glossary edit" },
          },
        ],
      },
    );
    assert.equal(sameItemFail.status, 409);
    assert.equal(sameItemFail.body.code, "stale_version");
    assert.equal(sameItemFail.body.commandIndex, 1);
    assert.equal(sameItemFail.body.mutationId, failM1);
    assert.equal(sameItemFail.body.current.version, "1");
    assert.equal(sameItemFail.body.current.body, "Public Glossary");

    const freshSibling = await callKey(
      nestedKey.token,
      `${paul.path}/items/${pubSibling}`,
    );
    assert.deepEqual(sameItemFail.body.current, freshSibling.body);
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM mutation_receipts WHERE mutation_id = ANY($1::uuid[])",
          [[failBatchId, failM0, failM1]],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (await callKey(nestedKey.token, `${paul.path}/snapshot`)).body.revision,
      revBeforeFail,
    );

    // If an item was created in Command 0 and fails stale_version in Command 1, current is omitted after rollback.
    const ephemeralId = randomUUID();
    const createdFail = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      {
        batchId: randomUUID(),
        commands: [
          {
            op: "create",
            mutationId: randomUUID(),
            itemId: ephemeralId,
            baseVersion: "0",
            data: { parentId: nestedPub, body: "Ephemeral" },
          },
          {
            op: "setText",
            mutationId: randomUUID(),
            itemId: ephemeralId,
            baseVersion: "9",
            data: { body: "Stale on ephemeral" },
          },
        ],
      },
    );
    assert.equal(createdFail.status, 409);
    assert.equal(createdFail.body.commandIndex, 1);
    assert.equal(createdFail.body.current, undefined);

    // Corrected batch chaining v1 -> v2 -> v3 commits once, and retry returns identical receipt.
    const fixedPayload = {
      batchId: failBatchId,
      commands: [
        {
          op: "setText",
          mutationId: failM0,
          itemId: pubSibling,
          baseVersion: "1",
          data: { body: "Glossary v2" },
        },
        {
          op: "setText",
          mutationId: failM1,
          itemId: pubSibling,
          baseVersion: "2",
          data: { body: "Glossary v3" },
        },
      ],
    };
    const fixedCommit = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      fixedPayload,
    );
    assert.equal(fixedCommit.status, 200);
    assert.equal(
      BigInt(fixedCommit.body.workspaceRevision),
      BigInt(revBeforeFail) + 1n,
    );
    const fixedRetry = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      fixedPayload,
    );
    assert.equal(fixedRetry.status, 200);
    assert.deepEqual(fixedRetry.body, fixedCommit.body);

    // Reused individual mutationId inside a new batch reports commandIndex & mutationId, leaves zero changes, and succeeds after replacement.
    const revBeforeReuse = fixedCommit.body.workspaceRevision;
    const reuseBatchId = randomUUID(),
      freshM0 = randomUUID();
    const reusedInner = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      {
        batchId: reuseBatchId,
        commands: [
          {
            op: "setText",
            mutationId: freshM0,
            itemId: pubSibling,
            baseVersion: "3",
            data: { body: "Should not commit on reuse" },
          },
          {
            op: "setText",
            mutationId: failM1, // already committed in fixedCommit!
            itemId: pubSibling,
            baseVersion: "4",
            data: { body: "Reused inner mutationId" },
          },
        ],
      },
    );
    assert.equal(reusedInner.status, 409);
    assert.equal(reusedInner.body.code, "mutation_reused");
    assert.equal(reusedInner.body.commandIndex, 1);
    assert.equal(reusedInner.body.mutationId, failM1);
    assert.equal(
      (await callKey(nestedKey.token, `${paul.path}/items/${pubSibling}`)).body
        .body,
      "Glossary v3",
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM mutation_receipts WHERE mutation_id = ANY($1::uuid[])",
          [[reuseBatchId, freshM0]],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (await callKey(nestedKey.token, `${paul.path}/snapshot`)).body.revision,
      revBeforeReuse,
    );

    const correctedReusePayload = {
      batchId: reuseBatchId,
      commands: [
        {
          op: "setText",
          mutationId: freshM0,
          itemId: pubSibling,
          baseVersion: "3",
          data: { body: "Glossary v4" },
        },
        {
          op: "setText",
          mutationId: randomUUID(),
          itemId: pubSibling,
          baseVersion: "4",
          data: { body: "Glossary v5" },
        },
      ],
    };
    const reuseRecovered = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      correctedReusePayload,
    );
    assert.equal(reuseRecovered.status, 200);
    assert.equal(
      BigInt(reuseRecovered.body.workspaceRevision),
      BigInt(revBeforeReuse) + 1n,
    );
    const reuseReplay = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      correctedReusePayload,
    );
    assert.deepEqual(reuseReplay.body, reuseRecovered.body);

    // Deferred content_required failure attributes the final offending command (itemId, commandIndex, mutationId),
    // rolls back earlier valid commands, preserves mid-batch temporary empty states when replaced in the same batch,
    // and replays idempotently after correction.
    const revBeforeContentFail = reuseRecovered.body.workspaceRevision;
    const contentBatchId = randomUUID(),
      contentM0 = randomUUID(),
      contentM1 = randomUUID(),
      emptyTargetId = randomUUID();
    const contentFail = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      {
        batchId: contentBatchId,
        commands: [
          {
            op: "setText",
            mutationId: contentM0,
            itemId: pubSibling,
            baseVersion: "5",
            data: { body: "Rolled back when command 1 lacks content" },
          },
          {
            op: "create",
            mutationId: contentM1,
            itemId: emptyTargetId,
            baseVersion: "0",
            data: { parentId: nestedPub, body: "   " },
          },
        ],
      },
    );
    assert.equal(contentFail.status, 422);
    assert.equal(contentFail.body.code, "content_required");
    assert.equal(contentFail.body.itemId, emptyTargetId);
    assert.equal(contentFail.body.commandIndex, 1);
    assert.equal(contentFail.body.mutationId, contentM1);
    assert.equal(
      (await callKey(nestedKey.token, `${paul.path}/items/${pubSibling}`)).body
        .body,
      "Glossary v5",
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM mutation_receipts WHERE mutation_id = ANY($1::uuid[])",
          [[contentBatchId, contentM0, contentM1]],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (await callKey(nestedKey.token, `${paul.path}/snapshot`)).body.revision,
      revBeforeContentFail,
    );

    // Temporary mid-batch content clear (clearing text in command 0 and setting taskStatus in command 1) succeeds!
    const correctedContentPayload = {
      batchId: contentBatchId,
      commands: [
        {
          op: "setText",
          mutationId: contentM0,
          itemId: pubSibling,
          baseVersion: "5",
          data: { body: "" },
        },
        {
          op: "setFields",
          mutationId: randomUUID(),
          itemId: pubSibling,
          baseVersion: "6",
          data: { taskStatus: "open" as const },
        },
        {
          op: "setText",
          mutationId: randomUUID(),
          itemId: pubSibling,
          baseVersion: "7",
          data: { body: "Glossary v8" },
        },
        {
          op: "create",
          mutationId: contentM1,
          itemId: emptyTargetId,
          baseVersion: "0",
          data: { parentId: nestedPub, body: "Non-empty child" },
        },
      ],
    };
    const contentFixed = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      correctedContentPayload,
    );
    assert.equal(contentFixed.status, 200);
    assert.equal(
      BigInt(contentFixed.body.workspaceRevision),
      BigInt(revBeforeContentFail) + 1n,
    );
    const contentReplay = await callKey(
      nestedKey.token,
      `${paul.path}/commands/batch`,
      correctedContentPayload,
    );
    assert.deepEqual(contentReplay.body, contentFixed.body);

    // 6. Legacy pre-007 command receipt hash compatibility for setSort with reset array.
    await paul.call(`${paul.path}/commands`, {
      op: "setSort",
      mutationId: randomUUID(),
      itemId: pubSibling,
      baseVersion: "8",
      data: { mode: "name" },
    });
    const sortMutId = randomUUID();
    const sortCommand = {
      op: "setSort" as const,
      mutationId: sortMutId,
      itemId: nestedPub,
      baseVersion: "1",
      data: {
        mode: "created" as const,
        reset: [{ id: pubSibling, version: "9" }],
      },
    };
    const sortAck = await paul.call(`${paul.path}/commands`, sortCommand);
    const legacyObjCanonical = (v: unknown): string =>
      v && typeof v === "object"
        ? "{" +
          Object.entries(v)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(
              ([k, val]) => JSON.stringify(k) + ":" + legacyObjCanonical(val),
            )
            .join(",") +
          "}"
        : JSON.stringify(v);
    const legacyHash = createHash("sha256")
      .update(legacyObjCanonical({ w, ...sortCommand }))
      .digest("hex");
    await db.query(
      "UPDATE mutation_receipts SET request_hash = $2 WHERE mutation_id = $1",
      [sortMutId, legacyHash],
    );
    const legacyReplay = await paul.call(`${paul.path}/commands`, sortCommand);
    assert.deepEqual(legacyReplay, sortAck);
    assert.equal(
      (
        await paul.call(
          `${paul.path}/commands`,
          { ...sortCommand, data: { mode: "modified", reset: [] } },
          409,
        )
      ).code,
      "mutation_reused",
    );

    // 7. Key rotation renews TTL on an expired key and supports recovery after a lost rotation response.
    await db.query(
      `UPDATE api_keys
       SET created_at = now() - interval '20 days',
           expires_at = now() - interval '6 days'
       WHERE id = $1`,
      [nestedKey.key.id],
    );
    assert.equal((await callKey(nestedKey.token, "/me")).status, 401);

    const firstRotate = await paul.call(
      `/api-keys/${nestedKey.key.id}/rotate`,
      { currentPassword: password },
      201,
    );
    const renewedDurationDays =
      (Date.parse(firstRotate.key.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(renewedDurationDays > 13.5 && renewedDurationDays <= 14.1);
    assert.equal((await callKey(firstRotate.token, "/me")).status, 200);

    // Simulate lost rotation response: retrying the old keyId gives 409 key_already_revoked,
    // while GET /api-keys lists the active replacement key which can be rotated cleanly.
    const retryOld = await paul.call(
      `/api-keys/${nestedKey.key.id}/rotate`,
      { currentPassword: password },
      409,
    );
    assert.equal(retryOld.code, "key_already_revoked");
    const keysAfterLoss = (await paul.call("/api-keys")) as {
      id: string;
      name: string;
      revokedAt: string | null;
    }[];
    const replacementSummary = keysAfterLoss.find(
      (k) => k.name === "Nested KB Agent" && k.revokedAt === null,
    )!;
    assert.equal(replacementSummary.id, firstRotate.key.id);
    const recoveredRotate = await paul.call(
      `/api-keys/${replacementSummary.id}/rotate`,
      { currentPassword: password },
      201,
    );
    assert.equal((await callKey(firstRotate.token, "/me")).status, 401);
    assert.equal((await callKey(recoveredRotate.token, "/me")).status, 200);
  }
});

test("viewer subtree key metadata hides archived or ancestor-hidden root labels and cms_s1_ tokens protect cross-version transitions", async (t) => {
  const { db, client, password } = await fixture(t);
  const paul = await client("paul");
  const viewer = await client("viewer");
  const w = paul.w;

  // Grant viewer access on paul's workspace to viewer account.
  await paul.call(
    `${paul.path}/members/${viewer.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );

  const parentSection = randomUUID(),
    textBranch = randomUUID(),
    fileBranch = randomUUID();
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: parentSection,
        baseVersion: "0",
        data: { parentId: null, body: "Confidential Roadmap Parent" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: textBranch,
        baseVersion: "0",
        data: { parentId: parentSection, body: "Secret Acquisition Plan" },
      },
    ],
  });

  // Create an attachment-only root item under parentSection.
  const fileForm = new FormData();
  fileForm.set("mutationId", randomUUID());
  fileForm.set("baseVersion", "0");
  fileForm.set("parentId", parentSection);
  fileForm.set("file", new Blob(["Attachment bytes"]), "secret-spec.txt");
  await paul.call(`${paul.path}/items/${fileBranch}/attachments`, fileForm);

  // Viewer creates subtree read keys for textBranch, fileBranch, plus a revoked subtree key and a workspace-wide key.
  const viewerTextKey = await viewer.call(
    "/api-keys",
    {
      name: "Viewer Text Subtree",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: textBranch,
      currentPassword: password,
    },
    201,
  );
  const viewerFileKey = await viewer.call(
    "/api-keys",
    {
      name: "Viewer File Subtree",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: fileBranch,
      currentPassword: password,
    },
    201,
  );
  const viewerRevokedSubtreeKey = await viewer.call(
    "/api-keys",
    {
      name: "Viewer Revoked Subtree",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: textBranch,
      currentPassword: password,
    },
    201,
  );
  await viewer.call(
    `/api-keys/${viewerRevokedSubtreeKey.key.id}`,
    undefined,
    200,
    "DELETE",
  );
  const viewerWorkspaceKey = await viewer.call(
    "/api-keys",
    {
      name: "Viewer Workspace Wide",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );

  // Cross-version token format guarantee:
  // - Workspace-wide credentials use cms_k1_... (accepted by pre-007 WORKSPACE_API_KEY_PATTERN)
  // - Subtree credentials use cms_s1_... (rejected by pre-007 WORKSPACE_API_KEY_PATTERN so old releases never widen scope!)
  assert.equal(WORKSPACE_API_KEY_PATTERN.test(viewerWorkspaceKey.token), true);
  assert.equal(SUBTREE_API_KEY_PATTERN.test(viewerWorkspaceKey.token), false);
  assert.equal(SUBTREE_API_KEY_PATTERN.test(viewerTextKey.token), true);
  assert.equal(WORKSPACE_API_KEY_PATTERN.test(viewerTextKey.token), false);
  assert.equal(SUBTREE_API_KEY_PATTERN.test(viewerFileKey.token), true);

  // Pre-007 release authenticateApiKey gated on WORKSPACE_API_KEY_PATTERN: rejects cms_s1_ while accepting cms_k1_.
  const pre007Authenticate = async (tok: string) =>
    WORKSPACE_API_KEY_PATTERN.test(tok)
      ? authenticateApiKey(db, tok)
      : undefined;
  assert.equal(await pre007Authenticate(viewerTextKey.token), undefined);
  assert.ok(await pre007Authenticate(viewerWorkspaceKey.token));

  // Rotation preserves cms_s1_ on subtree keys and cms_k1_ on workspace keys.
  const rotatedSubtree = await viewer.call(
    `/api-keys/${viewerTextKey.key.id}/rotate`,
    { currentPassword: password },
    201,
  );
  assert.equal(SUBTREE_API_KEY_PATTERN.test(rotatedSubtree.token), true);
  assert.equal(rotatedSubtree.key.rootItemId, textBranch);
  const rotatedWorkspace = await viewer.call(
    `/api-keys/${viewerWorkspaceKey.key.id}/rotate`,
    { currentPassword: password },
    201,
  );
  assert.equal(WORKSPACE_API_KEY_PATTERN.test(rotatedWorkspace.token), true);
  assert.equal(rotatedWorkspace.key.rootItemId, null);

  // While active, viewer sees labels on text, attachment-only, and revoked subtree keys.
  const labelsById = async () => {
    const list = (await viewer.call("/api-keys")) as {
      id: string;
      rootItemLabel: string | null;
      workspaces: { id: string }[];
    }[];
    return new Map(list.map((k) => [k.id, k]));
  };
  const initialMap = await labelsById();
  assert.equal(
    initialMap.get(rotatedSubtree.key.id)?.rootItemLabel,
    "Secret Acquisition Plan",
  );
  assert.equal(
    initialMap.get(viewerFileKey.key.id)?.rootItemLabel,
    "secret-spec.txt",
  );
  assert.equal(
    initialMap.get(viewerRevokedSubtreeKey.key.id)?.rootItemLabel,
    "Secret Acquisition Plan",
  );

  // 1) Owner directly archives textBranch and fileBranch (and edits archived text before archiving):
  // viewer's GET /api-keys omits rootItemLabel on active, attachment-only, and revoked keys!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: textBranch,
    baseVersion: "1",
    data: { archived: true },
  });
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: fileBranch,
    baseVersion: "1",
    data: { archived: true },
  });
  const afterDirectArchive = await labelsById();
  assert.equal(
    afterDirectArchive.get(rotatedSubtree.key.id)?.rootItemLabel,
    null,
  );
  assert.equal(
    afterDirectArchive.get(viewerFileKey.key.id)?.rootItemLabel,
    null,
  );
  assert.equal(
    afterDirectArchive.get(viewerRevokedSubtreeKey.key.id)?.rootItemLabel,
    null,
  );

  // 2) Unarchiving restores labels immediately.
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: textBranch,
    baseVersion: "2",
    data: { archived: false },
  });
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: fileBranch,
    baseVersion: "2",
    data: { archived: false },
  });
  const afterRestore1 = await labelsById();
  assert.equal(
    afterRestore1.get(rotatedSubtree.key.id)?.rootItemLabel,
    "Secret Acquisition Plan",
  );
  assert.equal(
    afterRestore1.get(viewerFileKey.key.id)?.rootItemLabel,
    "secret-spec.txt",
  );

  // 3) Owner archives ancestor parentSection: inherited archive hides all descendant labels (text, file-only, and revoked)!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: parentSection,
    baseVersion: "1",
    data: { archived: true },
  });
  const afterAncestorArchive = await labelsById();
  assert.equal(
    afterAncestorArchive.get(rotatedSubtree.key.id)?.rootItemLabel,
    null,
  );
  assert.equal(
    afterAncestorArchive.get(viewerFileKey.key.id)?.rootItemLabel,
    null,
  );
  assert.equal(
    afterAncestorArchive.get(viewerRevokedSubtreeKey.key.id)?.rootItemLabel,
    null,
  );

  // 4) Unarchiving ancestor restores labels again.
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: parentSection,
    baseVersion: "2",
    data: { archived: false },
  });
  const afterAncestorRestore = await labelsById();
  assert.equal(
    afterAncestorRestore.get(rotatedSubtree.key.id)?.rootItemLabel,
    "Secret Acquisition Plan",
  );
  assert.equal(
    afterAncestorRestore.get(viewerFileKey.key.id)?.rootItemLabel,
    "secret-spec.txt",
  );

  // 5) Removing viewer's workspace membership continues to redact workspace list and rootItemLabel.
  await paul.call(
    `${paul.path}/members/${viewer.actor}`,
    undefined,
    200,
    "DELETE",
  );
  const afterMembershipLoss = await labelsById();
  assert.equal(
    afterMembershipLoss.get(rotatedSubtree.key.id)?.rootItemLabel,
    null,
  );
  assert.deepEqual(
    afterMembershipLoss.get(rotatedSubtree.key.id)?.workspaces,
    [],
  );
});

test("revoke-others preserves pending SMS password reset while password change and reset completion invalidate older codes and surviving sessions", async (t) => {
  const messages: string[] = [];
  const { origin, db, password, drainPasswordResets } = await fixture(t, {
    passwordReset: {
      readConfig: () => sampleSmsConfig,
      send: async (m) => {
        messages.push(m);
      },
    },
  });

  const signInPaul = async (ua: string, pass: string = password) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "User-Agent": ua,
      },
      body: JSON.stringify({ username: "paul", password: pass }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const { accountId } = (await res.json()) as { accountId: string };
    return { cookie, accountId };
  };

  const ownerSess = await signInPaul("Mozilla/5.0 Owner");
  const stolenSess = await signInPaul("Mozilla/5.0 Stolen Session");

  // 1. Legitimate owner requests a password reset code.
  const resetReq1 = await (
    await fetch(origin + "/api/v1/password-reset/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "paul" }),
    })
  ).json();
  await drainPasswordResets();
  assert.equal(messages.length, 1);
  const code1 = /^Code: ([0-9a-f]{32})$/m.exec(messages[0])![1];

  // 2. Attacker holding stolenSess repeatedly invokes revoke-others without knowing the password.
  for (let round = 0; round < 2; round++) {
    const rev = await fetch(origin + "/api/v1/sessions/revoke-others", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: stolenSess.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": stolenSess.accountId,
      },
      body: "{}",
    });
    assert.equal(rev.status, 200);
    stolenSess.cookie = rev.headers.get("set-cookie")!.split(";")[0];
  }
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: ownerSess.cookie },
      })
    ).status,
    401,
  );

  // 3. Owner's pending SMS reset code remains valid, updates the password, and revokes the attacker's rotated session!
  const recoveredPass = "owner-recovered-pass-2027";
  const complete1 = await fetch(origin + "/api/v1/password-reset/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({
      requestId: resetReq1.requestId,
      code: code1,
      password: recoveredPass,
    }),
  });
  assert.equal(complete1.status, 200);
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: stolenSess.cookie },
      })
    ).status,
    401,
  );

  // 4. An actual password change continues to invalidate older reset codes.
  await db.query(
    "UPDATE password_resets SET requested_at = now() - interval '10 minutes' WHERE account_id = $1",
    [ownerSess.accountId],
  );
  const freshOwner = await signInPaul(
    "Mozilla/5.0 Owner Recovered",
    recoveredPass,
  );
  const resetReq2 = await (
    await fetch(origin + "/api/v1/password-reset/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "paul" }),
    })
  ).json();
  await drainPasswordResets();
  assert.equal(messages.length, 2);
  const code2 = /^Code: ([0-9a-f]{32})$/m.exec(messages[1])![1];

  const changedPass = "owner-changed-pass-2027";
  const pwRes = await fetch(origin + "/api/v1/account/password", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: freshOwner.cookie,
      "X-CMS": "1",
      "X-Expected-Account-Id": freshOwner.accountId,
    },
    body: JSON.stringify({
      currentPassword: recoveredPass,
      newPassword: changedPass,
    }),
  });
  assert.equal(pwRes.status, 200);

  const staleReset = await fetch(origin + "/api/v1/password-reset/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({
      requestId: resetReq2.requestId,
      code: code2,
      password: "should-not-apply-2027",
    }),
  });
  assert.equal(staleReset.status, 422);
  assert.equal((await staleReset.json()).code, "invalid_reset_code");
});

test("scoped attachment upload retries honor existing receipts after item or parent archiving and reject items moved outside subtree", async (t) => {
  const { origin, dir, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const subRoot = randomUUID(),
    subFolder = randomUUID(),
    docItem = randomUUID(),
    fileFirstItem = randomUUID();

  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subRoot,
        baseVersion: "0",
        data: { parentId: null, body: "Agent Root" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subFolder,
        baseVersion: "0",
        data: { parentId: subRoot, body: "Staging Folder" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: docItem,
        baseVersion: "0",
        data: { parentId: subRoot, body: "Report Doc" },
      },
    ],
  });

  const subWrite = await paul.call(
    "/api-keys",
    {
      name: "Upload Retry Agent",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: subRoot,
      currentPassword: password,
    },
    201,
  );

  const countStoredFiles = async () =>
    (await readdir(dir, { recursive: true, withFileTypes: true })).filter((d) =>
      d.isFile(),
    ).length;

  const uploadWithKey = async (
    targetItemId: string,
    fields: { mutationId: string; baseVersion: string; parentId?: string },
    content: string,
    filename: string,
  ) => {
    const form = new FormData();
    form.set("mutationId", fields.mutationId);
    form.set("baseVersion", fields.baseVersion);
    if (fields.parentId !== undefined) form.set("parentId", fields.parentId);
    form.set("file", new Blob([content]), filename);
    const res = await fetch(
      `${origin}/api/v1${paul.path}/items/${targetItemId}/attachments`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${subWrite.token}` },
        body: form,
      },
    );
    return { status: res.status, body: await res.json() };
  };

  // 1. Existing-item upload commits, item is archived inside subtree, retry returns identical receipt with zero extra storage write.
  const mExisting = randomUUID();
  const up1 = await uploadWithKey(
    docItem,
    { mutationId: mExisting, baseVersion: "1" },
    "Existing item attachment",
    "report.txt",
  );
  assert.equal(up1.status, 200);
  const filesAfterUp1 = await countStoredFiles();

  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: docItem,
    baseVersion: "2",
    data: { archived: true },
  });
  const revAfterArchive1 = (await paul.call(`${paul.path}/snapshot`)).revision;

  const up1Retry = await uploadWithKey(
    docItem,
    { mutationId: mExisting, baseVersion: "1" },
    "Existing item attachment",
    "report.txt",
  );
  assert.equal(up1Retry.status, 200);
  assert.deepEqual(up1Retry.body, up1.body);
  assert.equal(await countStoredFiles(), filesAfterUp1);
  assert.equal(
    (await paul.call(`${paul.path}/snapshot`)).revision,
    revAfterArchive1,
  );
  const archivedDocDetail = await paul.call(
    `${paul.path}/items/${docItem}?includeArchived=true`,
  );
  assert.equal(archivedDocDetail.attachments.length, 1);

  // 2. First-file upload commits, created item moves elsewhere in subtree and original parent is archived: retry still returns receipt!
  const mFirstFile = randomUUID();
  const up2 = await uploadWithKey(
    fileFirstItem,
    { mutationId: mFirstFile, baseVersion: "0", parentId: subFolder },
    "File-first payload",
    "first.txt",
  );
  assert.equal(up2.status, 200);
  const filesAfterUp2 = await countStoredFiles();

  await paul.call(`${paul.path}/commands`, {
    op: "move",
    mutationId: randomUUID(),
    itemId: fileFirstItem,
    baseVersion: "1",
    data: { parentId: subRoot },
  });
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: subFolder,
    baseVersion: "1",
    data: { archived: true },
  });
  const revAfterMoveAndArchive = (await paul.call(`${paul.path}/snapshot`))
    .revision;

  const up2Retry = await uploadWithKey(
    fileFirstItem,
    { mutationId: mFirstFile, baseVersion: "0", parentId: subFolder },
    "File-first payload",
    "first.txt",
  );
  assert.equal(up2Retry.status, 200);
  assert.deepEqual(up2Retry.body, up2.body);
  assert.equal(await countStoredFiles(), filesAfterUp2);
  assert.equal(
    (await paul.call(`${paul.path}/snapshot`)).revision,
    revAfterMoveAndArchive,
  );

  // 3. Moving the acknowledged item OUTSIDE the subtree causes retry to be rejected (404 unavailable).
  await paul.call(`${paul.path}/commands`, {
    op: "move",
    mutationId: randomUUID(),
    itemId: fileFirstItem,
    baseVersion: "2",
    data: { parentId: null },
  });
  const up2Outside = await uploadWithKey(
    fileFirstItem,
    { mutationId: mFirstFile, baseVersion: "0", parentId: subFolder },
    "File-first payload",
    "first.txt",
  );
  assert.equal(up2Outside.status, 404);
  assert.equal(await countStoredFiles(), filesAfterUp2);
});

test("30-day absolute session lifetime caps metadata refreshes, rejects expired sessions across /me, /sessions, and transactions, and upgrades legacy sessions", async (t) => {
  const { origin, db, password } = await fixture(t);
  const signIn = async (ua: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "User-Agent": ua,
      },
      body: JSON.stringify({ username: "paul", password }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const { accountId } = (await res.json()) as { accountId: string };
    return { cookie, accountId };
  };

  const control = await signIn("Mozilla/5.0 Control");
  const overMaxAge = await signIn("Mozilla/5.0 Over30Days");
  const nearDeadline = await signIn("Mozilla/5.0 Near30Days");
  const legacyPre007 = await signIn("Mozilla/5.0 Legacy");

  const rows = (
    await db.query<{ sid: string; sess: { userAgent?: string } }>(
      "SELECT sid, sess FROM session WHERE sess->>'accountId' = $1",
      [control.accountId],
    )
  ).rows;
  const sidFor = (needle: string) =>
    rows.find((r) => r.sess.userAgent?.includes(needle))!.sid;
  const overSid = sidFor("Over30Days");
  const nearSid = sidFor("Near30Days");
  const legacySid = sidFor("Legacy");

  // 1. overMaxAge: createdAt 31 days ago, recent lastSeenAt (1 min ago), and future stored expire (+10 days).
  const thirtyOneDaysAgo = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const oneMinAgo = new Date(Date.now() - 60_000).toISOString();
  await db.query(
    `UPDATE session
     SET sess = jsonb_set(jsonb_set(sess::jsonb, '{createdAt}', to_jsonb($2::text)), '{lastSeenAt}', to_jsonb($3::text))::json,
         expire = now() + interval '10 days'
     WHERE sid = $1`,
    [overSid, thirtyOneDaysAgo, oneMinAgo],
  );

  // Excluded from GET /sessions and rejected by transactional session guard AND GET /me!
  const listed1 = (await (
    await fetch(origin + "/api/v1/sessions", {
      headers: {
        cookie: control.cookie,
        "X-Expected-Account-Id": control.accountId,
      },
    })
  ).json()) as { userAgent: string | null }[];
  assert.equal(
    listed1.some((s) => s.userAgent?.includes("Over30Days")),
    false,
  );
  await assert.rejects(
    () =>
      createApiKey(
        db,
        control.accountId,
        { name: "Over30 Key", scope: "read", allWorkspaces: true },
        {
          expectedCredentialVersion: 0,
          expectedSessionVersion: 0,
          currentSessionId: overSid,
          maxAgeMs: 30 * 86_400_000,
        },
      ),
    (e: unknown) => e instanceof Fault && e.status === 401,
  );
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: overMaxAge.cookie },
      })
    ).status,
    401,
  );
  assert.equal(
    (await db.query("SELECT 1 FROM session WHERE sid = $1", [overSid]))
      .rowCount,
    0,
  );

  // 2. nearDeadline: createdAt 29.9 days ago, lastSeenAt 10 minutes ago (triggers metadata touch).
  // Both DB expire and GET /sessions expiresAt stay capped at createdAt + 30 days (~0.1 day from now, NOT renewed to +30 days!).
  const createdNearMs = Date.now() - 29.9 * 86_400_000;
  const createdNearIso = new Date(createdNearMs).toISOString();
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  await db.query(
    `UPDATE session
     SET sess = jsonb_set(jsonb_set(sess::jsonb, '{createdAt}', to_jsonb($2::text)), '{lastSeenAt}', to_jsonb($3::text))::json
     WHERE sid = $1`,
    [nearSid, createdNearIso, tenMinAgo],
  );
  const nearSessionsRes = await fetch(origin + "/api/v1/sessions", {
    headers: {
      cookie: nearDeadline.cookie,
      "X-Expected-Account-Id": nearDeadline.accountId,
    },
  });
  assert.equal(nearSessionsRes.status, 200);
  const nearSummary = (
    (await nearSessionsRes.json()) as {
      current: boolean;
      expiresAt: string;
    }[]
  ).find((s) => s.current)!;
  const expectedCapMs = createdNearMs + 30 * 86_400_000;
  assert.ok(
    Math.abs(Date.parse(nearSummary.expiresAt) - expectedCapMs) < 5_000,
    `expected capped expiresAt near ${new Date(expectedCapMs).toISOString()}, got ${nearSummary.expiresAt}`,
  );
  const dbNearExpire = (
    await db.query<{ expire: Date }>(
      "SELECT expire FROM session WHERE sid = $1",
      [nearSid],
    )
  ).rows[0].expire.getTime();
  assert.ok(Math.abs(dbNearExpire - expectedCapMs) < 5_000);

  // 3. Pre-007 legacy session missing createdAt, lastSeenAt, and sessionVersion upgrades cleanly without abrupt sign-out.
  await db.query(
    `UPDATE session
     SET sess = (sess::jsonb - 'createdAt' - 'lastSeenAt' - 'sessionVersion')::json
     WHERE sid = $1`,
    [legacySid],
  );
  const legacyMe = await fetch(origin + "/api/v1/me", {
    headers: { cookie: legacyPre007.cookie },
  });
  assert.equal(legacyMe.status, 200);
  const upgradedRow = (
    await db.query<{ sess: { createdAt?: string; lastSeenAt?: string } }>(
      "SELECT sess FROM session WHERE sid = $1",
      [legacySid],
    )
  ).rows[0];
  assert.equal(typeof upgradedRow.sess.createdAt, "string");
  assert.equal(typeof upgradedRow.sess.lastSeenAt, "string");

  // 4. Non-UTC host/database timezone difference: 1-hour session lifetime stays consistent across
  // connect-pg-simple writes, OID 1114 Date parsing, GET /sessions, and transactional SET LOCAL TIME ZONE 'UTC'.
  const oneHourMs = 60 * 60_000;
  const tzFx = await fixture(t, {
    sessionIdleTimeoutMs: oneHourMs,
    sessionMaxAgeMs: oneHourMs,
  });
  const dbName = (
    await tzFx.db.query<{ name: string }>("SELECT current_database() AS name")
  ).rows[0].name;
  await tzFx.db.query(
    `ALTER DATABASE ${dbName} SET timezone = 'Pacific/Auckland'`,
  );
  assert.equal(
    (
      await tzFx.db.query<{ tz: string }>(
        "SELECT current_setting('TIMEZONE') AS tz",
      )
    ).rows[0].tz,
    "UTC",
  );
  const prevTz = process.env.TZ;
  process.env.TZ = "America/Halifax";
  try {
    const beforeLoginMs = Date.now();
    const tzClient = await tzFx.client("paul");
    const tzSessions = (await tzClient.call("/sessions")) as {
      current: boolean;
      expiresAt: string;
    }[];
    const currentTzSession = tzSessions.find((s) => s.current)!;
    assert.ok(
      Math.abs(
        Date.parse(currentTzSession.expiresAt) - (beforeLoginMs + oneHourMs),
      ) < 10_000,
      `expected ~1h session expiresAt under mismatched TZ, got ${currentTzSession.expiresAt}`,
    );
    const rawExpireMs = (
      await tzFx.db.query<{ expire: Date }>(
        "SELECT expire FROM session ORDER BY expire DESC LIMIT 1",
      )
    ).rows[0].expire.getTime();
    assert.ok(
      Math.abs(rawExpireMs - (beforeLoginMs + oneHourMs)) < 10_000,
      "OID 1114 session.expire parser must interpret UTC timestamp independent of process.env.TZ",
    );
    const tzWrite = await tzClient.call(`${tzClient.path}/commands`, {
      op: "create",
      mutationId: randomUUID(),
      itemId: randomUUID(),
      baseVersion: "0",
      data: {
        parentId: null,
        body: "Write succeeds across database/process timezone mismatch",
      },
    });
    assert.equal(tzWrite.version, "1");
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test("scoped snapshot exposes inherited boundary rootSort from hidden ancestor overrides so sortedTree and automatic-sort moves match", async (t) => {
  const { origin, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  // Workspace rootSort remains default "manual", while hidden ancestor Projects overrides childSort to "name".
  const projectsId = randomUUID(),
    publishedId = randomUUID(),
    zebraId = randomUUID(),
    appleId = randomUUID(),
    subFolderId = randomUUID(),
    mangoId = randomUUID(),
    bananaId = randomUUID();

  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: projectsId,
        baseVersion: "0",
        data: { parentId: null, body: "Projects" },
      },
      {
        op: "setSort",
        mutationId: randomUUID(),
        itemId: projectsId,
        baseVersion: "1",
        data: { mode: "name" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: publishedId,
        baseVersion: "0",
        data: { parentId: projectsId, body: "Published documents" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: zebraId,
        baseVersion: "0",
        data: { parentId: publishedId, body: "Zebra" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: appleId,
        baseVersion: "0",
        data: { parentId: publishedId, body: "Apple" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subFolderId,
        baseVersion: "0",
        data: { parentId: publishedId, body: "Guides" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: mangoId,
        baseVersion: "0",
        data: { parentId: subFolderId, body: "Mango" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: bananaId,
        baseVersion: "0",
        data: { parentId: subFolderId, body: "Banana" },
      },
    ],
  });

  const subKey = await paul.call(
    "/api-keys",
    {
      name: "Published Docs Agent",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: publishedId,
      currentPassword: password,
    },
    201,
  );

  const snapRes = await fetch(origin + "/api/v1" + paul.path + "/snapshot", {
    headers: { Authorization: `Bearer ${subKey.token}` },
  });
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();

  // Scoped root keeps childSort: null and parentId: null while rootSort carries inherited "name" from Projects.
  assert.equal(snap.rootSort, "name");
  const rootEntry = snap.items.find(
    (i: { id: string }) => i.id === publishedId,
  );
  assert.equal(rootEntry.parentId, null);
  assert.equal(rootEntry.childSort, null);
  assert.deepEqual(
    snap.items.map((i: { body: string }) => i.body),
    ["Published documents", "Apple", "Guides", "Banana", "Mango", "Zebra"],
  );

  // Rebuilding through shared sortedTree reproduces identical preorder and resolved inherited modes!
  const rebuilt = sortedTree(snap, () => undefined);
  assert.deepEqual(
    [...rebuilt.visible.values()].map((i) => i.body),
    ["Published documents", "Apple", "Guides", "Banana", "Mango", "Zebra"],
  );
  assert.equal(rebuilt.modes.get(publishedId), "name");
  assert.equal(rebuilt.modes.get(subFolderId), "name");

  // Agent uses the resolved mode from rebuilt.modes.get(publishedId) to move Banana under Published documents.
  const moveRes = await fetch(origin + "/api/v1" + paul.path + "/commands", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${subKey.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      op: "move",
      mutationId: randomUUID(),
      itemId: bananaId,
      baseVersion: "1",
      data: {
        parentId: publishedId,
        slot: { mode: rebuilt.modes.get(publishedId)! },
      },
    }),
  });
  assert.equal(moveRes.status, 200);

  const afterMove = await (
    await fetch(origin + "/api/v1" + paul.path + "/snapshot", {
      headers: { Authorization: `Bearer ${subKey.token}` },
    })
  ).json();
  assert.deepEqual(
    afterMove.items.map((i: { body: string }) => i.body),
    ["Published documents", "Apple", "Banana", "Guides", "Mango", "Zebra"],
  );
});

test("in-flight metadata-refreshing request on the same browser does not overwrite rotated cookies from revoke-others or password change", async (t) => {
  const { origin, db, password } = await fixture(t);

  const loginJar = async (pass: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "paul", password: pass }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const { accountId } = (await res.json()) as { accountId: string };
    return { cookie, accountId };
  };

  let browserCookie = "";
  const applyResponseCookie = (res: Response) => {
    const raw = res.headers.get("set-cookie");
    if (raw) browserCookie = raw.split(";")[0];
  };

  const started = await loginJar(password);
  browserCookie = started.cookie;
  const accountId = started.accountId;
  const me = await (
    await fetch(origin + "/api/v1/me", { headers: { cookie: browserCookie } })
  ).json();
  const w = me.workspaces[0].id as string;

  // Helper to run an overlapping metadata-refreshing write while the same browser rotates its session.
  const exerciseRotationRace = async (
    rotateRequest: () => Promise<Response>,
  ) => {
    const preRotationCookie = browserCookie;
    const oldSeen = new Date(Date.now() - 10 * 60_000).toISOString();
    await db.query(
      "UPDATE session SET sess = jsonb_set(sess::jsonb, '{lastSeenAt}', to_jsonb($2::text))::json WHERE sess->>'accountId' = $1",
      [accountId, oldSeen],
    );

    const locker = await db.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", [
        w,
      ]);

      const delayedWrite = fetch(`${origin}/api/v1/workspaces/${w}/commands`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: browserCookie,
          "X-CMS": "1",
          "X-Expected-Account-Id": accountId,
        },
        body: JSON.stringify({
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Delayed same-browser write" },
        }),
      });

      for (let i = 0; i < 100; i++) {
        const waiting = await db.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if (waiting.rowCount) break;
        await wait(10);
      }

      // Rotation finishes FIRST and delivers a new replacement Set-Cookie.
      const rotRes = await rotateRequest();
      assert.equal(rotRes.status, 200);
      applyResponseCookie(rotRes);
      const rotatedCookie = browserCookie;
      assert.notEqual(rotatedCookie, preRotationCookie);

      // Delayed pre-rotation write finishes SECOND: write-lock revalidation rejects the retired
      // pre-rotation session (401) without emitting any Set-Cookie that could overwrite or clear rotatedCookie!
      const retryMutId = randomUUID();
      const retryItemId = randomUUID();
      await locker.query("ROLLBACK");
      const delayedRes = await delayedWrite;
      assert.equal(delayedRes.status, 401);
      assert.equal(delayedRes.headers.get("set-cookie"), null);
      applyResponseCookie(delayedRes);
      assert.equal(browserCookie, rotatedCookie);

      // Retrying the queued write with the active rotatedCookie commits cleanly (200) without re-emitting Set-Cookie.
      const retriedWrite = await fetch(
        `${origin}/api/v1/workspaces/${w}/commands`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            cookie: browserCookie,
            "X-CMS": "1",
            "X-Expected-Account-Id": accountId,
          },
          body: JSON.stringify({
            op: "create",
            mutationId: retryMutId,
            itemId: retryItemId,
            baseVersion: "0",
            data: { parentId: null, body: "Retried with rotated cookie" },
          }),
        },
      );
      assert.equal(retriedWrite.status, 200);
      assert.equal(retriedWrite.headers.get("set-cookie"), null);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      locker.release();
    }

    // Browser remains authenticated with its replacement cookie, while pre-rotation cookie is 401.
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { cookie: browserCookie },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(origin + "/api/v1/me", {
          headers: { cookie: preRotationCookie },
        })
      ).status,
      401,
    );
  };

  // 1. Overlapping revoke-others
  await exerciseRotationRace(() =>
    fetch(origin + "/api/v1/sessions/revoke-others", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: browserCookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": accountId,
      },
      body: "{}",
    }),
  );

  // 2. Overlapping password change
  const updatedPassword = "rotated-cookie-stays-valid-2027";
  await exerciseRotationRace(() =>
    fetch(origin + "/api/v1/account/password", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: browserCookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": accountId,
      },
      body: JSON.stringify({
        currentPassword: password,
        newPassword: updatedPassword,
      }),
    }),
  );
});

test("snapshot ETag distinguishes unrestricted ?root= representations from subtree-pinned credentials and deferred content_required ignores trailing structural commands", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const parentA = randomUUID(),
    branchB = randomUUID(),
    otherDest = randomUUID(),
    childText = randomUUID();

  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: parentA,
        baseVersion: "0",
        data: { parentId: null, body: "Parent A" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: branchB,
        baseVersion: "0",
        data: { parentId: parentA, body: "Nested Branch B" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: otherDest,
        baseVersion: "0",
        data: { parentId: branchB, body: "Destination Folder" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: childText,
        baseVersion: "0",
        data: { parentId: branchB, body: "Initial text content" },
      },
    ],
  });

  const wsRead = await paul.call(
    "/api-keys",
    {
      name: "Workspace Reader",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );
  const pinnedRead = await paul.call(
    "/api-keys",
    {
      name: "Pinned Branch B Reader",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: branchB,
      currentPassword: password,
    },
    201,
  );
  const pinnedWrite = await paul.call(
    "/api-keys",
    {
      name: "Pinned Branch B Writer",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: branchB,
      currentPassword: password,
    },
    201,
  );

  const getSubSnap = async (token: string, etag?: string) => {
    const res = await fetch(
      `${origin}/api/v1${paul.path}/snapshot?root=${branchB}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          ...(etag ? { "If-None-Match": etag } : {}),
        },
      },
    );
    const text = await res.text();
    return {
      status: res.status,
      etag: res.headers.get("etag")!,
      body: text ? JSON.parse(text) : null,
    };
  };

  // 1. Unrestricted workspace key sees branchB.parentId === parentA; pinned key sees branchB.parentId === null; ETags differ!
  const unres1 = await getSubSnap(wsRead.token);
  assert.equal(unres1.status, 200);
  assert.equal(
    unres1.body.items.find((i: { id: string }) => i.id === branchB).parentId,
    parentA,
  );

  const pinned1 = await getSubSnap(pinnedRead.token);
  assert.equal(pinned1.status, 200);
  assert.equal(
    pinned1.body.items.find((i: { id: string }) => i.id === branchB).parentId,
    null,
  );
  assert.notEqual(unres1.etag, pinned1.etag);

  // Cross-submitting validators returns 200 with the caller's proper representation, while matching repeats return 304.
  const pinnedWithUnresTag = await getSubSnap(pinnedRead.token, unres1.etag);
  assert.equal(pinnedWithUnresTag.status, 200);
  assert.equal(
    pinnedWithUnresTag.body.items.find((i: { id: string }) => i.id === branchB)
      .parentId,
    null,
  );

  const unresWithPinnedTag = await getSubSnap(wsRead.token, pinned1.etag);
  assert.equal(unresWithPinnedTag.status, 200);
  assert.equal(
    unresWithPinnedTag.body.items.find((i: { id: string }) => i.id === branchB)
      .parentId,
    parentA,
  );

  assert.equal((await getSubSnap(wsRead.token, unres1.etag)).status, 304);
  assert.equal((await getSubSnap(pinnedRead.token, pinned1.etag)).status, 304);

  // 2. Deferred content_required attributes the offending creation command (ignoring trailing move and setSort)
  // while allowing existing items to clear content in a batch.
  const revBefore = pinned1.body.revision;
  const newEmptyId = randomUUID(),
    newEmptiedId = randomUUID(),
    failBatchId = randomUUID(),
    createEmptyMutId = randomUUID(),
    moveNewMutId = randomUUID(),
    sortNewMutId = randomUUID();

  const postBatch = async (payload: unknown) => {
    const res = await fetch(`${origin}/api/v1${paul.path}/commands/batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pinnedWrite.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  };

  // Creating a new empty item fails at index 0, ignoring trailing structural move (index 1) and setSort (index 2).
  const failBatch = await postBatch({
    batchId: failBatchId,
    commands: [
      {
        op: "create",
        mutationId: createEmptyMutId,
        itemId: newEmptyId,
        baseVersion: "0",
        data: { parentId: branchB, body: "   " },
      },
      {
        op: "move",
        mutationId: moveNewMutId,
        itemId: newEmptyId,
        baseVersion: "1",
        data: { parentId: otherDest },
      },
      {
        op: "setSort",
        mutationId: sortNewMutId,
        itemId: newEmptyId,
        baseVersion: "2",
        data: { mode: "name" },
      },
    ],
  });
  assert.equal(failBatch.status, 422);
  assert.equal(failBatch.body.code, "content_required");
  assert.equal(failBatch.body.itemId, newEmptyId);
  assert.equal(failBatch.body.commandIndex, 0);
  assert.equal(failBatch.body.mutationId, createEmptyMutId);

  // Creating a new item with text and clearing it in the same batch still fails at the clearing command (index 1),
  // ignoring trailing structural move (index 2) and setSort (index 3).
  const emptiedBatchId = randomUUID(),
    createTempMutId = randomUUID(),
    clearNewMutId = randomUUID(),
    moveEmptiedMutId = randomUUID(),
    sortEmptiedMutId = randomUUID();
  const failEmptiedBatch = await postBatch({
    batchId: emptiedBatchId,
    commands: [
      {
        op: "create",
        mutationId: createTempMutId,
        itemId: newEmptiedId,
        baseVersion: "0",
        data: { parentId: branchB, body: "Temporary text" },
      },
      {
        op: "setText",
        mutationId: clearNewMutId,
        itemId: newEmptiedId,
        baseVersion: "1",
        data: { body: "" },
      },
      {
        op: "move",
        mutationId: moveEmptiedMutId,
        itemId: newEmptiedId,
        baseVersion: "2",
        data: { parentId: otherDest },
      },
      {
        op: "setSort",
        mutationId: sortEmptiedMutId,
        itemId: newEmptiedId,
        baseVersion: "3",
        data: { mode: "name" },
      },
    ],
  });
  assert.equal(failEmptiedBatch.status, 422);
  assert.equal(failEmptiedBatch.body.code, "content_required");
  assert.equal(failEmptiedBatch.body.itemId, newEmptiedId);
  assert.equal(failEmptiedBatch.body.commandIndex, 1);
  assert.equal(failEmptiedBatch.body.mutationId, clearNewMutId);

  // Verify complete rollback: no new items, no revision bump, no receipts.
  assert.equal((await getSubSnap(pinnedRead.token)).body.revision, revBefore);
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM mutation_receipts WHERE mutation_id = ANY($1::uuid[])",
        [
          [
            failBatchId,
            createEmptyMutId,
            moveNewMutId,
            sortNewMutId,
            emptiedBatchId,
            createTempMutId,
            clearNewMutId,
            moveEmptiedMutId,
            sortEmptiedMutId,
          ],
        ],
      )
    ).rowCount,
    0,
  );

  // Resubmitting with corrected index 0 creation payload commits once and replays idempotently.
  const fixedCreatePayload = {
    batchId: failBatchId,
    commands: [
      {
        op: "create",
        mutationId: createEmptyMutId,
        itemId: newEmptyId,
        baseVersion: "0",
        data: { parentId: branchB, body: "Created non-empty text" },
      },
      {
        op: "move",
        mutationId: moveNewMutId,
        itemId: newEmptyId,
        baseVersion: "1",
        data: { parentId: otherDest },
      },
      {
        op: "setSort",
        mutationId: sortNewMutId,
        itemId: newEmptyId,
        baseVersion: "2",
        data: { mode: "name" },
      },
    ],
  };
  const committedCreate = await postBatch(fixedCreatePayload);
  assert.equal(committedCreate.status, 200);
  assert.equal(
    BigInt(committedCreate.body.workspaceRevision),
    BigInt(revBefore) + 1n,
  );
  const replayedCreate = await postBatch(fixedCreatePayload);
  assert.equal(replayedCreate.status, 200);
  assert.deepEqual(replayedCreate.body, committedCreate.body);

  // Clearing text on an ALREADY-EXISTING item in a batch (with move + setSort) succeeds and replays idempotently!
  const clearExistingBatch = {
    batchId: randomUUID(),
    commands: [
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: childText,
        baseVersion: "1",
        data: { body: "" },
      },
      {
        op: "move",
        mutationId: randomUUID(),
        itemId: childText,
        baseVersion: "2",
        data: { parentId: otherDest },
      },
      {
        op: "setSort",
        mutationId: randomUUID(),
        itemId: childText,
        baseVersion: "3",
        data: { mode: "name" },
      },
    ],
  };
  const clearedExisting = await postBatch(clearExistingBatch);
  assert.equal(clearedExisting.status, 200);
  assert.equal(
    BigInt(clearedExisting.body.workspaceRevision),
    BigInt(revBefore) + 2n,
  );
  const emptiedChild = await paul.call(`${paul.path}/items/${childText}`);
  assert.equal(emptiedChild.body, "");
  assert.equal(emptiedChild.parentId, otherDest);
  assert.equal(emptiedChild.childSort, "name");
  const replayedClear = await postBatch(clearExistingBatch);
  assert.equal(replayedClear.status, 200);
  assert.deepEqual(replayedClear.body, clearedExisting.body);
});

test("revoke-all serializes cleanly with concurrent key rotation and creation, delayed 401 responses never clear rotated or fresh login cookies, and no-op batches preserve revision while persisting receipts", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const bearerMe = (token: string) =>
    fetch(origin + "/api/v1/me", {
      headers: { Authorization: `Bearer ${token}` },
    });

  // --- Part 1: Concurrent revoke-all vs. key rotation & key creation across separate DB connections ---
  const keyA = await paul.call(
    "/api-keys",
    {
      name: "Rotatable Key A",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );

  const waitForLockWaiters = async (minWaiters: number) => {
    for (let i = 0; i < 150; i++) {
      const waiting = await db.query<{ n: number }>(
        "SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if ((waiting.rows[0]?.n ?? 0) >= minWaiters) return;
      await wait(10);
    }
    assert.fail(`Timed out waiting for ${minWaiters} lock waiter(s)`);
  };

  // 1a. Hold rotation open AFTER it locks accounts + keyA, marks keyA revoked, and inserts replacementB
  // (blocked on FOR KEY SHARE of workspaces during INSERT INTO api_key_workspaces), then start revoke-all!
  const wsGate = await db.connect();
  try {
    await wsGate.query("BEGIN");
    await wsGate.query("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", [
      w,
    ]);

    const rotPromise = paul.call(
      `/api-keys/${keyA.key.id}/rotate`,
      { currentPassword: password },
      201,
    );
    await waitForLockWaiters(1);

    // Start revoke-all concurrently while rotation is uncommitted; it must wait on the account lock.
    const revAllPromise = paul.call("/api-keys/revoke-all", {});
    await waitForLockWaiters(2);

    // Release workspace FK lock so rotation commits first, followed immediately by revoke-all.
    await wsGate.query("ROLLBACK");
    const [rotResult, revAllResult] = await Promise.all([
      rotPromise,
      revAllPromise,
    ]);
    assert.equal(revAllResult.revokedCount, 1);

    // Replacement token B MUST be revoked and zero active keys may remain!
    assert.equal((await bearerMe(keyA.token)).status, 401);
    assert.equal((await bearerMe(rotResult.token)).status, 401);
    const activeLeft = (
      await db.query<{ n: number }>(
        "SELECT count(*)::int n FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())",
        [paul.actor],
      )
    ).rows[0].n;
    assert.equal(activeLeft, 0);
  } finally {
    await wsGate.query("ROLLBACK").catch(() => {});
    wsGate.release();
  }

  // 1b. Reverse ordering: hold revoke-all open AFTER it locks accounts (blocked on a row lock on sibling keyD),
  // start rotation on keyC, then release -> revoke-all commits first and rotation rejects with 409 key_already_revoked!
  const keyC = await paul.call(
    "/api-keys",
    {
      name: "Target Key C",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );
  const keyD = await paul.call(
    "/api-keys",
    {
      name: "Sibling Key D",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );

  const keyGate = await db.connect();
  try {
    await keyGate.query("BEGIN");
    await keyGate.query("SELECT id FROM api_keys WHERE id = $1 FOR UPDATE", [
      keyD.key.id,
    ]);

    const revFirstPromise = paul.call("/api-keys/revoke-all", {});
    await waitForLockWaiters(1);

    const rotSecondPromise = paul.call(
      `/api-keys/${keyC.key.id}/rotate`,
      { currentPassword: password },
      409,
    );
    await waitForLockWaiters(2);

    await keyGate.query("ROLLBACK");
    const [revFirst, rotSecond] = await Promise.all([
      revFirstPromise,
      rotSecondPromise,
    ]);
    assert.equal(revFirst.revokedCount, 2);
    assert.equal(rotSecond.code, "key_already_revoked");
    assert.equal((await bearerMe(keyC.token)).status, 401);
    assert.equal((await bearerMe(keyD.token)).status, 401);
  } finally {
    await keyGate.query("ROLLBACK").catch(() => {});
    keyGate.release();
  }

  // 1c. Concurrent createApiKey open when revoke-all starts -> revoke-all waits and revokes the newly created key!
  const createGate = await db.connect();
  try {
    await createGate.query("BEGIN");
    await createGate.query(
      "SELECT id FROM workspaces WHERE id = $1 FOR UPDATE",
      [w],
    );

    const createPromise = paul.call(
      "/api-keys",
      {
        name: "Concurrent Created Key",
        scope: "read",
        allWorkspaces: false,
        workspaceIds: [w],
        currentPassword: password,
      },
      201,
    );
    await waitForLockWaiters(1);

    const revDuringCreatePromise = paul.call("/api-keys/revoke-all", {});
    await waitForLockWaiters(2);

    await createGate.query("ROLLBACK");
    const [createdRes, revRes] = await Promise.all([
      createPromise,
      revDuringCreatePromise,
    ]);
    assert.equal(revRes.revokedCount, 1);
    assert.equal((await bearerMe(createdRes.token)).status, 401);
  } finally {
    await createGate.query("ROLLBACK").catch(() => {});
    createGate.release();
  }

  // --- Part 2: Delayed passive 401 after loading old session into memory MUST NOT erase rotated or newly logged-in browser cookies ---
  const loginBrowser = async (username: string, pass: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username, password: pass }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const { accountId } = (await res.json()) as { accountId: string };
    return { cookie, accountId };
  };

  let jar = await loginBrowser("other", password);
  let browserCookie = jar.cookie;
  const otherId = jar.accountId;

  const applySetCookieHeader = (res: Response) => {
    const raw = res.headers.get("set-cookie");
    if (!raw) return;
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    const val = eq >= 0 ? pair.slice(eq + 1) : "";
    browserCookie = val ? pair : "";
  };

  const exerciseDelayed401Race = async (
    rotateCall: (cookie: string) => Promise<Response>,
  ) => {
    const staleCookie = browserCookie;
    let releasePausedCheck!: () => void;
    let markPaused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    const gatePromise = new Promise<void>((resolve) => {
      releasePausedCheck = resolve;
    });

    const origQuery = db.query.bind(db);
    let intercepted = false;
    (db as unknown as { query: typeof db.query }).query = (async (
      ...args: Parameters<typeof db.query>
    ) => {
      const sql = typeof args[0] === "string" ? args[0] : "";
      if (
        !intercepted &&
        sql.includes(
          "SELECT 1 FROM accounts WHERE id=$1 AND credential_version=$2 AND session_version=$3",
        )
      ) {
        intercepted = true;
        markPaused();
        await gatePromise;
      }
      return (origQuery as (...a: unknown[]) => unknown)(...args);
    }) as typeof db.query;

    try {
      // Background request loads stale session into req.session, then pauses right before checking versions.
      const backgroundReq = fetch(origin + "/api/v1/me", {
        headers: { cookie: staleCookie },
      });
      await pausedPromise;
      // Restore db.query immediately so rotation and subsequent checks run unintercepted.
      (db as unknown as { query: typeof db.query }).query = origQuery;

      const rotRes = await rotateCall(staleCookie);
      assert.equal(rotRes.status, 200);
      applySetCookieHeader(rotRes);
      const replacementCookie = browserCookie;
      assert.ok(replacementCookie);
      assert.notEqual(replacementCookie, staleCookie);

      // Resume older request -> fails version check with 401 and arrives LAST at the browser.
      releasePausedCheck();
      const delayed401 = await backgroundReq;
      assert.equal(delayed401.status, 401);
      assert.equal(delayed401.headers.get("set-cookie"), null);
      applySetCookieHeader(delayed401);
      assert.equal(browserCookie, replacementCookie);

      // Replacement cookie stays authenticated; original cookie remains unusable.
      assert.equal(
        (
          await fetch(origin + "/api/v1/me", {
            headers: { cookie: browserCookie },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(origin + "/api/v1/me", {
            headers: { cookie: staleCookie },
          })
        ).status,
        401,
      );
    } finally {
      (db as unknown as { query: typeof db.query }).query = origQuery;
      releasePausedCheck();
    }
  };

  // Exercise delayed-401 arrival race for both revoke-others and password change!
  await exerciseDelayed401Race((cookie) =>
    fetch(origin + "/api/v1/sessions/revoke-others", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": otherId,
      },
      body: "{}",
    }),
  );

  const nextOtherPass = "other-rotated-pass-2027!";
  await exerciseDelayed401Race((cookie) =>
    fetch(origin + "/api/v1/account/password", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": otherId,
      },
      body: JSON.stringify({
        currentPassword: password,
        newPassword: nextOtherPass,
      }),
    }),
  );

  // Idle-expired passive 401 also omits Set-Cookie, whereas explicit POST /logout clears the cookie.
  const expiredJar = await loginBrowser("other", nextOtherPass);
  await db.query(
    "UPDATE session SET sess = jsonb_set(sess::jsonb, '{lastSeenAt}', to_jsonb($1::text))::json WHERE sess->>'accountId' = $2 AND sid <> ''",
    [new Date(Date.now() - 20 * 86_400_000).toISOString(), otherId],
  );
  const passiveExpiredRes = await fetch(origin + "/api/v1/me", {
    headers: { cookie: expiredJar.cookie },
  });
  assert.equal(passiveExpiredRes.status, 401);
  assert.equal(passiveExpiredRes.headers.get("set-cookie"), null);

  const freshJar = await loginBrowser("other", nextOtherPass);
  browserCookie = freshJar.cookie;
  applySetCookieHeader(passiveExpiredRes);
  assert.equal(browserCookie, freshJar.cookie);

  const logoutRes = await fetch(origin + "/api/v1/logout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: browserCookie,
      "X-CMS": "1",
      "X-Expected-Account-Id": otherId,
    },
    body: "{}",
  });
  assert.equal(logoutRes.status, 200);
  assert.ok(logoutRes.headers.get("set-cookie"));
  applySetCookieHeader(logoutRes);
  assert.equal(browserCookie, "");

  // --- Part 3: No-op, mixed, replayed, reused, and failed-then-retried batch revision & receipt contract ---
  const item1 = randomUUID(),
    item2 = randomUUID();
  const seedBatch = await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: item1,
        baseVersion: "0",
        data: { parentId: null, body: "Same text 1" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: item2,
        baseVersion: "0",
        data: { parentId: null, body: "Same text 2" },
      },
    ],
  });
  const baseRevision = String(seedBatch.workspaceRevision);

  // 3a. Fresh batch containing only unchanged commands -> changed: false, unchanged revision, receipts persisted.
  const noopBatchId = randomUUID(),
    noopMut1 = randomUUID(),
    noopMut2 = randomUUID();
  const noopPayload = {
    batchId: noopBatchId,
    commands: [
      {
        op: "setText",
        mutationId: noopMut1,
        itemId: item1,
        baseVersion: "1",
        data: { body: "Same text 1" },
      },
      {
        op: "setText",
        mutationId: noopMut2,
        itemId: item2,
        baseVersion: "1",
        data: { body: "Same text 2" },
      },
    ],
  };
  const noopAck = await paul.call(`${paul.path}/commands/batch`, noopPayload);
  assert.equal(noopAck.changed, false);
  assert.equal(noopAck.workspaceRevision, baseRevision);
  assert.equal(
    noopAck.results.every((r: { changed: boolean }) => r.changed === false),
    true,
  );
  assert.deepEqual(
    await paul.call(`${paul.path}/receipts/${noopBatchId}`),
    noopAck,
  );
  assert.deepEqual(
    await paul.call(`${paul.path}/receipts/${noopMut1}`),
    noopAck.results[0],
  );

  // 3b. Exact replay of unchanged batch -> original response and unchanged revision.
  const noopReplay = await paul.call(
    `${paul.path}/commands/batch`,
    noopPayload,
  );
  assert.deepEqual(noopReplay, noopAck);
  assert.equal(
    (await paul.call(`${paul.path}/snapshot`)).revision,
    baseRevision,
  );

  // 3c. Reuse of batchId with different commands -> 409 mutation_reused.
  const reusedErr = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: noopBatchId,
      commands: [
        {
          op: "setText",
          mutationId: noopMut1,
          itemId: item1,
          baseVersion: "1",
          data: { body: "Different text" },
        },
      ],
    },
    409,
  );
  assert.equal(reusedErr.code, "mutation_reused");

  // 3d. Mixed changed and unchanged commands -> changed: true and exactly one revision increment.
  const mixedAck = await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: item1,
        baseVersion: "1",
        data: { body: "Same text 1" },
      },
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: item2,
        baseVersion: "1",
        data: { body: "Changed text 2" },
      },
    ],
  });
  assert.equal(mixedAck.changed, true);
  assert.equal(mixedAck.results[0].changed, false);
  assert.equal(mixedAck.results[1].changed, true);
  assert.equal(BigInt(mixedAck.workspaceRevision), BigInt(baseRevision) + 1n);

  // 3e. Failed batch followed by a corrected retry reusing the uncommitted batchId and mutationIds -> 1 commit, no residual effects.
  const retryBatchId = randomUUID(),
    retryMut1 = randomUUID(),
    retryMut2 = randomUUID();
  const failedAttempt = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: retryBatchId,
      commands: [
        {
          op: "setText",
          mutationId: retryMut1,
          itemId: item1,
          baseVersion: "1",
          data: { body: "Tentative item1 edit" },
        },
        {
          op: "setText",
          mutationId: retryMut2,
          itemId: item2,
          baseVersion: "1",
          data: { body: "Stale baseVersion on item2" },
        },
      ],
    },
    409,
  );
  assert.equal(failedAttempt.code, "stale_version");
  assert.equal(failedAttempt.commandIndex, 1);
  assert.equal((await paul.call(`${paul.path}/items/${item1}`)).version, "1");

  const succeededRetry = await paul.call(`${paul.path}/commands/batch`, {
    batchId: retryBatchId,
    commands: [
      {
        op: "setText",
        mutationId: retryMut1,
        itemId: item1,
        baseVersion: "1",
        data: { body: "Committed item1 edit" },
      },
      {
        op: "setText",
        mutationId: retryMut2,
        itemId: item2,
        baseVersion: "2",
        data: { body: "Committed item2 edit" },
      },
    ],
  });
  assert.equal(succeededRetry.changed, true);
  assert.equal(
    BigInt(succeededRetry.workspaceRevision),
    BigInt(mixedAck.workspaceRevision) + 1n,
  );
});

test("single-command and batch individual receipts retain pre-007 reset hash format, stale unarchive conflicts return committed archived state, and pre-007 sessions are rejected once session_version advances", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");
  const w = paul.w;
  await paul.call(
    `/workspaces/${w}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );

  // Exact pre-007 canonical serializer from origin/main (Object.entries on arrays).
  const pre007Canonical = (value: unknown): string => {
    if (value && typeof value === "object")
      return (
        "{" +
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, v]) => JSON.stringify(key) + ":" + pre007Canonical(v))
          .join(",") +
        "}"
      );
    return JSON.stringify(value);
  };

  // --- Part 1: Reverse-direction receipt compatibility (007 -> pre-007) for setSort & setRootSort with reset arrays ---
  const parentSortId = randomUUID(),
    childSortId = randomUUID(),
    batchChildSortId = randomUUID();
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: parentSortId,
        baseVersion: "0",
        data: { parentId: null, body: "Sorted Parent" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: childSortId,
        baseVersion: "0",
        data: { parentId: parentSortId, body: "Child Override" },
      },
      {
        op: "setSort",
        mutationId: randomUUID(),
        itemId: childSortId,
        baseVersion: "1",
        data: { mode: "created-desc" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: batchChildSortId,
        baseVersion: "0",
        data: { parentId: null, body: "Root Override" },
      },
      {
        op: "setSort",
        mutationId: randomUUID(),
        itemId: batchChildSortId,
        baseVersion: "1",
        data: { mode: "modified-desc" },
      },
    ],
  });

  // 1a. Single-command setSort with reset committed on 007 stores exact pre-007 request_hash!
  const setSortMutId = randomUUID();
  const setSortCmd = {
    op: "setSort" as const,
    mutationId: setSortMutId,
    itemId: parentSortId,
    baseVersion: "1",
    data: {
      mode: "name" as const,
      reset: [{ id: childSortId, version: "2" }],
    },
  };
  const setSortAck = await paul.call(`${paul.path}/commands`, setSortCmd);
  const expectedPre007SortHash = createHash("sha256")
    .update(pre007Canonical({ w, ...setSortCmd }))
    .digest("hex");

  const storedSortReceipt = (
    await db.query<{ request_hash: string; result: unknown }>(
      "SELECT request_hash, result FROM mutation_receipts WHERE workspace_id = $1 AND actor_id = $2 AND mutation_id = $3",
      [w, paul.actor, setSortMutId],
    )
  ).rows[0];
  assert.equal(storedSortReceipt.request_hash, expectedPre007SortHash);

  const histCountBeforeRetry = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int n FROM item_revisions WHERE workspace_id = $1",
      [w],
    )
  ).rows[0].n;
  const revBeforeRetry = (await paul.call(`${paul.path}/snapshot`)).revision;

  // Lost-response retry returns identical receipt with zero extra revisions or history rows.
  const retriedSortAck = await paul.call(`${paul.path}/commands`, setSortCmd);
  assert.deepEqual(retriedSortAck, setSortAck);
  assert.equal(
    (await paul.call(`${paul.path}/snapshot`)).revision,
    revBeforeRetry,
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int n FROM item_revisions WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n,
    histCountBeforeRetry,
  );

  // 1b. Single-command setRootSort with reset inside a batch ALSO stores exact pre-007 request_hash on its individual receipt!
  const snapBeforeRootSort = await paul.call(`${paul.path}/snapshot`);
  const rootSortMutId = randomUUID();
  const rootSortCmd = {
    op: "setRootSort" as const,
    mutationId: rootSortMutId,
    itemId: w,
    baseVersion: String(snapBeforeRootSort.sortVersion),
    data: {
      mode: "name" as const,
      reset: [
        { id: parentSortId, version: "2" },
        { id: batchChildSortId, version: "2" },
      ],
    },
  };
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [rootSortCmd],
  });
  const storedRootReceipt = (
    await db.query<{ request_hash: string }>(
      "SELECT request_hash FROM mutation_receipts WHERE workspace_id = $1 AND actor_id = $2 AND mutation_id = $3",
      [w, paul.actor, rootSortMutId],
    )
  ).rows[0];
  assert.equal(
    storedRootReceipt.request_hash,
    createHash("sha256")
      .update(pre007Canonical({ w, ...rootSortCmd }))
      .digest("hex"),
  );

  // --- Part 2: Stale unarchive conflict recovery (single & batch, session & subtree write key) ---
  const subRoot = randomUUID(),
    archTarget = randomUUID(),
    outsideNote = randomUUID();
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: outsideNote,
        baseVersion: "0",
        data: { parentId: null, body: "Outside subtree note" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subRoot,
        baseVersion: "0",
        data: { parentId: null, body: "Subtree Root" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: archTarget,
        baseVersion: "0",
        data: {
          parentId: subRoot,
          body: "Draft v1",
          targetId: outsideNote,
        },
      },
    ],
  });

  const subWriteKey = await editor.call(
    "/api-keys",
    {
      name: "Subtree Recovery Writer",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: subRoot,
      currentPassword: password,
    },
    201,
  );
  const callBearer = async (path: string, body?: unknown) => {
    const res = await fetch(origin + "/api/v1" + path, {
      method: body !== undefined ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${subWriteKey.token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  // Archive archTarget at v1 -> becomes v2; then restore (v3), edit (v4), and re-archive (v5)!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: archTarget,
    baseVersion: "1",
    data: { archived: true },
  });
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: archTarget,
        baseVersion: "2",
        data: { archived: false },
      },
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: archTarget,
        baseVersion: "3",
        data: { body: "Edited before re-archiving v4" },
      },
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: archTarget,
        baseVersion: "4",
        data: { archived: true },
      },
    ],
  });

  // 2a. Stale single-command unarchive under workspace session returns committed archived detail at v5!
  const staleSessionUnarch = await paul.call(
    `${paul.path}/commands`,
    {
      op: "setArchived",
      mutationId: randomUUID(),
      itemId: archTarget,
      baseVersion: "2",
      data: { archived: false },
    },
    409,
  );
  assert.equal(staleSessionUnarch.code, "stale_version");
  assert.ok(staleSessionUnarch.current);
  assert.equal(staleSessionUnarch.current.version, "5");
  assert.equal(staleSessionUnarch.current.archived, true);
  assert.equal(staleSessionUnarch.current.canUnarchive, true);
  assert.equal(
    staleSessionUnarch.current.body,
    "Edited before re-archiving v4",
  );
  assert.deepEqual(staleSessionUnarch.current.outgoing, [outsideNote]);

  // 2b. Stale single-command unarchive under subtree write key returns subtree-filtered committed archived detail!
  const staleSubSingle = await callBearer(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: archTarget,
    baseVersion: "2",
    data: { archived: false },
  });
  assert.equal(staleSubSingle.status, 409);
  assert.equal(staleSubSingle.body.code, "stale_version");
  assert.equal(staleSubSingle.body.current.version, "5");
  assert.equal(staleSubSingle.body.current.archived, true);
  assert.equal(staleSubSingle.body.current.canUnarchive, true);
  assert.deepEqual(
    staleSubSingle.body.current.outgoing,
    [],
    "links outside the pinned subtree must remain filtered in stale unarchive current",
  );

  // 2c. Stale batch unarchive (with an earlier create command that must roll back) under BOTH workspace session and subtree write key!
  const rolledBackCreateId = randomUUID();
  const staleUnarchMut = randomUUID();
  const staleSubBatch = await callBearer(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: rolledBackCreateId,
        baseVersion: "0",
        data: { parentId: subRoot, body: "Must roll back" },
      },
      {
        op: "setArchived",
        mutationId: staleUnarchMut,
        itemId: archTarget,
        baseVersion: "2",
        data: { archived: false },
      },
    ],
  });
  assert.equal(staleSubBatch.status, 409);
  assert.equal(staleSubBatch.body.code, "stale_version");
  assert.equal(staleSubBatch.body.commandIndex, 1);
  assert.equal(staleSubBatch.body.mutationId, staleUnarchMut);
  assert.equal(staleSubBatch.body.current.version, "5");
  assert.equal(staleSubBatch.body.current.archived, true);
  assert.equal(staleSubBatch.body.current.canUnarchive, true);
  assert.deepEqual(staleSubBatch.body.current.outgoing, []);
  assert.equal(
    (await db.query("SELECT 1 FROM items WHERE id = $1", [rolledBackCreateId]))
      .rowCount,
    0,
  );

  const staleSessionBatch = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: randomUUID(),
      commands: [
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Session rollback item" },
        },
        {
          op: "setArchived",
          mutationId: staleUnarchMut,
          itemId: archTarget,
          baseVersion: "2",
          data: { archived: false },
        },
      ],
    },
    409,
  );
  assert.equal(staleSessionBatch.code, "stale_version");
  assert.equal(staleSessionBatch.current.version, "5");
  assert.deepEqual(staleSessionBatch.current.outgoing, [outsideNote]);

  // 2d. Ephemeral item created + archived ONLY inside a failed batch omits current on stale unarchive!
  const ephemeralArchId = randomUUID();
  const ephemeralStale = await callBearer(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: ephemeralArchId,
        baseVersion: "0",
        data: { parentId: subRoot, body: "Ephemeral archived item" },
      },
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: ephemeralArchId,
        baseVersion: "1",
        data: { archived: true },
      },
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: ephemeralArchId,
        baseVersion: "99",
        data: { archived: false },
      },
    ],
  });
  assert.equal(ephemeralStale.status, 409);
  assert.equal(ephemeralStale.body.code, "stale_version");
  assert.equal(ephemeralStale.body.commandIndex, 2);
  assert.equal("current" in ephemeralStale.body, false);

  // Inaccessible archived item outside the pinned subtree never leaks current on single or batch unarchive attempts!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: outsideNote,
    baseVersion: "1",
    data: { archived: true },
  });
  const outsideSingleUnarch = await callBearer(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: outsideNote,
    baseVersion: "1",
    data: { archived: false },
  });
  assert.equal(outsideSingleUnarch.status, 404);
  assert.equal("current" in outsideSingleUnarch.body, false);
  const outsideBatchUnarch = await callBearer(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: outsideNote,
        baseVersion: "1",
        data: { archived: false },
      },
    ],
  });
  assert.equal(outsideBatchUnarch.status, 404);
  assert.equal("current" in outsideBatchUnarch.body, false);

  // 2e. Reviewed retry using staleSubBatch.body.current.version ("5") succeeds cleanly!
  const recoveredUnarch = await callBearer(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: archTarget,
    baseVersion: staleSubBatch.body.current.version,
    data: { archived: false },
  });
  assert.equal(recoveredUnarch.status, 200);
  assert.equal(recoveredUnarch.body.version, "6");
  assert.equal(
    (await callBearer(`${paul.path}/items/${archTarget}`)).status,
    200,
  );

  // --- Part 3: Pre-007 session format vs. nonzero accounts.session_version during release transition ---
  const loginRaw = async (username: string, pass: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username, password: pass }),
    });
    assert.equal(res.status, 200);
    return {
      cookie: res.headers.get("set-cookie")!.split(";")[0],
      accountId: ((await res.json()) as { accountId: string }).accountId,
    };
  };

  const viewerLogin1 = await loginRaw("viewer", password);
  // While accounts.session_version === 0, a pre-007 session lacking sessionVersion works seamlessly.
  await db.query(
    "UPDATE session SET sess = (sess::jsonb - 'sessionVersion')::json WHERE sess->>'accountId' = $1",
    [viewerLogin1.accountId],
  );
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: viewerLogin1.cookie },
      })
    ).status,
    200,
  );

  // Viewer invokes POST /sessions/revoke-others on 007+ -> accounts.session_version advances to 1.
  const revViewer = await fetch(origin + "/api/v1/sessions/revoke-others", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: viewerLogin1.cookie,
      "X-CMS": "1",
      "X-Expected-Account-Id": viewerLogin1.accountId,
    },
    body: "{}",
  });
  assert.equal(revViewer.status, 200);
  const viewer007Cookie = revViewer.headers.get("set-cookie")!.split(";")[0];

  // Simulate a fresh login created by an older pre-007 instance during mixed-version overlap or rollback:
  // valid signed cookie + valid credentialVersion + future expire, but NO sessionVersion key in sess JSON!
  const legacyTransitionLogin = await loginRaw("viewer", password);
  await db.query(
    "UPDATE session SET sess = (sess::jsonb - 'sessionVersion' - 'createdAt' - 'lastSeenAt')::json WHERE sess->>'accountId' = $1 AND NOT (sess::jsonb ? 'replacedMarker')",
    [viewerLogin1.accountId],
  );
  // Keep viewer007Cookie untouched by restoring its sessionVersion=1; strip sessionVersion only on legacyTransitionLogin's row:
  const allViewerSessions = (
    await db.query<{ sid: string; sess: Record<string, unknown> }>(
      "SELECT sid, sess FROM session WHERE sess->>'accountId' = $1 ORDER BY expire DESC",
      [viewerLogin1.accountId],
    )
  ).rows;
  assert.equal(allViewerSessions.length, 2);
  // Restore sessionVersion: 1 on the older sid (viewer007Cookie) and leave the newer sid without sessionVersion:
  const rawLegacySid = decodeURIComponent(
    legacyTransitionLogin.cookie.split("=")[1],
  )
    .slice(2)
    .split(".")[0];
  for (const row of allViewerSessions) {
    if (row.sid !== rawLegacySid) {
      await db.query(
        "UPDATE session SET sess = jsonb_set(sess::jsonb, '{sessionVersion}', '1'::jsonb)::json WHERE sid = $1",
        [row.sid],
      );
    }
  }

  // 007+ strictly rejects the pre-007-format session (0 !== 1) with 401 and destroys its row without clearing cookies!
  const rejectedLegacy = await fetch(origin + "/api/v1/me", {
    headers: { cookie: legacyTransitionLogin.cookie },
  });
  assert.equal(rejectedLegacy.status, 401);
  assert.equal(rejectedLegacy.headers.get("set-cookie"), null);
  assert.equal(
    (await db.query("SELECT 1 FROM session WHERE sid = $1", [rawLegacySid]))
      .rowCount,
    0,
  );

  // Meanwhile the 007+ session with sessionVersion=1 remains live, and signing in on 007+ recovers cleanly!
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: viewer007Cookie },
      })
    ).status,
    200,
  );
  const recovered007Login = await loginRaw("viewer", password);
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: recovered007Login.cookie },
      })
    ).status,
    200,
  );
});

test("pre-007 legacy sessions past their original cookie deadline fail on their first request despite future DB expire, and per-command batch validation errors report commandIndex and mutationId", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const signInWithUa = async (ua: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "User-Agent": ua,
      },
      body: JSON.stringify({ username: "other", password }),
    });
    assert.equal(res.status, 200);
    return {
      cookie: res.headers.get("set-cookie")!.split(";")[0],
      accountId: ((await res.json()) as { accountId: string }).accountId,
    };
  };

  const control = await signInWithUa("Mozilla/5.0 ControlSession");
  const expiredLegacy = await signInWithUa("Mozilla/5.0 ExpiredLegacyCookie");
  const unexpiredLegacy = await signInWithUa(
    "Mozilla/5.0 UnexpiredLegacyCookie",
  );

  const otherId = control.accountId;
  const otherWorkspaceId = (
    (await (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: control.cookie },
      })
    ).json()) as { workspaces: { id: string }[] }
  ).workspaces[0].id;

  const rows = (
    await db.query<{ sid: string; sess: { userAgent?: string } }>(
      "SELECT sid, sess FROM session WHERE sess->>'accountId' = $1",
      [otherId],
    )
  ).rows;
  const expiredLegacySid = rows.find((r) =>
    r.sess.userAgent?.includes("ExpiredLegacyCookie"),
  )!.sid;
  const unexpiredLegacySid = rows.find((r) =>
    r.sess.userAgent?.includes("UnexpiredLegacyCookie"),
  )!.sid;

  // 1. Construct two pre-007 legacy sessions (no createdAt, lastSeenAt, or sessionVersion) both having a future DB expire (+25 days):
  // - expiredLegacy has cookie.expires 1 day in the PAST (original 30-day deadline already passed).
  // - unexpiredLegacy has cookie.expires 10 days in the FUTURE (created 20 days ago, 10 days remaining).
  const oneDayAgoIso = new Date(Date.now() - 86_400_000).toISOString();
  const tenDaysAheadMs = Date.now() + 10 * 86_400_000;
  const tenDaysAheadIso = new Date(tenDaysAheadMs).toISOString();

  await db.query(
    `UPDATE session
     SET sess = jsonb_set(
           (sess::jsonb - 'createdAt' - 'lastSeenAt' - 'sessionVersion'),
           '{cookie,expires}',
           to_jsonb($2::text)
         )::json,
         expire = now() + interval '25 days'
     WHERE sid = $1`,
    [expiredLegacySid, oneDayAgoIso],
  );
  await db.query(
    `UPDATE session
     SET sess = jsonb_set(
           (sess::jsonb - 'createdAt' - 'lastSeenAt' - 'sessionVersion'),
           '{cookie,expires}',
           to_jsonb($2::text)
         )::json,
         expire = now() + interval '25 days'
     WHERE sid = $1`,
    [unexpiredLegacySid, tenDaysAheadIso],
  );

  // Expired legacy session is excluded from GET /sessions and rejected by transactional session guards BEFORE any request uses it!
  const listedSessions = (await (
    await fetch(origin + "/api/v1/sessions", {
      headers: {
        cookie: control.cookie,
        "X-Expected-Account-Id": otherId,
      },
    })
  ).json()) as { userAgent: string | null }[];
  assert.equal(
    listedSessions.some((s) => s.userAgent?.includes("ExpiredLegacyCookie")),
    false,
  );
  assert.equal(
    listedSessions.some((s) => s.userAgent?.includes("UnexpiredLegacyCookie")),
    true,
  );

  await assert.rejects(
    () =>
      createApiKey(
        db,
        otherId,
        { name: "Blocked Legacy Key", scope: "read", allWorkspaces: true },
        {
          expectedCredentialVersion: 0,
          expectedSessionVersion: 0,
          currentSessionId: expiredLegacySid,
          maxAgeMs: 30 * 86_400_000,
        },
      ),
    (e: unknown) => e instanceof Fault && e.status === 401,
  );

  // First authenticated request using expiredLegacy attempts an ordinary workspace write -> MUST fail 401 immediately with zero writes!
  const attemptedItemId = randomUUID();
  const firstWriteRes = await fetch(
    `${origin}/api/v1/workspaces/${otherWorkspaceId}/commands`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: expiredLegacy.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": otherId,
      },
      body: JSON.stringify({
        op: "create",
        mutationId: randomUUID(),
        itemId: attemptedItemId,
        baseVersion: "0",
        data: { parentId: null, body: "Must never be created" },
      }),
    },
  );
  assert.equal(firstWriteRes.status, 401);
  assert.equal((await firstWriteRes.json()).code, "unauthenticated");
  assert.equal(
    (await db.query("SELECT 1 FROM items WHERE id = $1", [attemptedItemId]))
      .rowCount,
    0,
  );
  assert.equal(
    (await db.query("SELECT 1 FROM session WHERE sid = $1", [expiredLegacySid]))
      .rowCount,
    0,
  );

  // Subsequent retry remains rejected (401).
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { cookie: expiredLegacy.cookie },
      })
    ).status,
    401,
  );

  // Otherwise identical unexpired legacy session upgrades cleanly on its first request and caps DB expire to cookie.expires (+10 days)!
  const okLegacyWriteId = randomUUID();
  const okLegacyRes = await fetch(
    `${origin}/api/v1/workspaces/${otherWorkspaceId}/commands`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: unexpiredLegacy.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": otherId,
      },
      body: JSON.stringify({
        op: "create",
        mutationId: randomUUID(),
        itemId: okLegacyWriteId,
        baseVersion: "0",
        data: {
          parentId: null,
          body: "Created by valid upgraded legacy session",
        },
      }),
    },
  );
  assert.equal(okLegacyRes.status, 200);
  const upgradedRow = (
    await db.query<{
      expire: Date;
      sess: { createdAt?: string; lastSeenAt?: string };
    }>("SELECT expire, sess FROM session WHERE sid = $1", [unexpiredLegacySid])
  ).rows[0];
  assert.equal(typeof upgradedRow.sess.createdAt, "string");
  assert.ok(
    Date.now() - Date.parse(upgradedRow.sess.createdAt!) > 14 * 86_400_000,
  );
  assert.equal(typeof upgradedRow.sess.lastSeenAt, "string");
  assert.ok(Math.abs(upgradedRow.expire.getTime() - tenDaysAheadMs) < 5_000);

  // 2. Per-command batch validation & duplicate_mutation report commandIndex and mutationId without leaking user input!
  const dupMut = randomUUID();
  const dupBatchErr = await paul.call(
    `/workspaces/${w}/commands/batch`,
    {
      batchId: randomUUID(),
      commands: [
        {
          op: "create",
          mutationId: dupMut,
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "First" },
        },
        {
          op: "create",
          mutationId: dupMut,
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Second" },
        },
      ],
    },
    422,
  );
  assert.equal(dupBatchErr.code, "duplicate_mutation");
  assert.equal(dupBatchErr.commandIndex, 1);
  assert.equal(dupBatchErr.mutationId, dupMut);

  const badDateMut = randomUUID();
  const badFieldErr = await paul.call(
    `/workspaces/${w}/commands/batch`,
    {
      batchId: randomUUID(),
      commands: [
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Valid 0" },
        },
        {
          op: "create",
          mutationId: badDateMut,
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, dateValue: "not-a-date" },
        },
      ],
    },
    422,
  );
  assert.equal(badFieldErr.code, "invalid_request");
  assert.equal(badFieldErr.commandIndex, 1);
  assert.equal(badFieldErr.mutationId, badDateMut);
});

test("verified SMS password reset retires account-specific login throttles across pair and rotating IPs while preserving IP-wide spray limits and rejecting invalid or replayed reset codes", async (t) => {
  const smsMessages: string[] = [];
  const { origin, db, password, drainPasswordResets } = await fixture(t, {
    secure: true,
    trustProxyHops: 1,
    passwordReset: {
      readConfig: () => sampleSmsConfig,
      send: async (msg) => {
        smsMessages.push(msg);
      },
    },
  });

  const postLogin = async (username: string, pass: string, ip: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-For": ip,
      },
      body: JSON.stringify({ username, password: pass }),
    });
    return {
      status: res.status,
      cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "",
      body: await res.json(),
    };
  };

  const requestResetCode = async (username: string) => {
    const beforeLen = smsMessages.length;
    const reqRes = await fetch(origin + "/api/v1/password-reset/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username }),
    });
    assert.equal(reqRes.status, 200);
    const { requestId } = (await reqRes.json()) as { requestId: string };
    await drainPasswordResets();
    assert.equal(smsMessages.length, beforeLen + 1);
    const code = /^Code: ([0-9a-f]{32})$/m.exec(smsMessages[beforeLen])![1];
    return { requestId, code };
  };

  // --- 1. Reach per-account+IP threshold (5 failures), verify invalid/expired codes CANNOT clear throttle, then complete valid reset and sign in immediately! ---
  const ownerIp = "198.51.100.40";
  for (let i = 0; i < LOGIN_SUBJECT_IP_LIMIT; i++) {
    const r = await postLogin("paul", "wrong-pass-" + i, ownerIp);
    assert.equal(r.status, 401);
  }
  // Repeated throttled retries from ownerIp (exceeding 20 total unsuccessful /login requests on this instance)
  // must remain governed by the PostgreSQL account throttle rather than locking out post-recovery sign-in.
  for (let extra = 0; extra < 16; extra++) {
    assert.equal((await postLogin("paul", password, ownerIp)).status, 429);
  }

  const reset1 = await requestResetCode("paul");

  // Invalid reset code must NOT clear login_attempts!
  const invalidReset = await fetch(origin + "/api/v1/password-reset/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({
      requestId: reset1.requestId,
      code: "0".repeat(32),
      password: "should-not-apply-2027",
    }),
  });
  assert.equal(invalidReset.status, 422);
  assert.equal((await postLogin("paul", password, ownerIp)).status, 429);

  // Expired reset request must NOT clear login_attempts!
  const expiredReqId = randomUUID(),
    expiredCode = "f".repeat(32);
  await db.query(
    `INSERT INTO password_resets(request_id, account_id, credential_version, code_hash, requested_at)
     SELECT $1, id, credential_version, encode(sha256($2::bytea), 'hex'), now() - interval '31 minutes'
     FROM accounts WHERE lower(auth_subject) = 'paul'`,
    [expiredReqId, expiredCode],
  );
  const expiredAttempt = await fetch(
    origin + "/api/v1/password-reset/complete",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({
        requestId: expiredReqId,
        code: expiredCode,
        password: "expired-should-fail-2027",
      }),
    },
  );
  assert.equal(expiredAttempt.status, 422);
  assert.equal((await postLogin("paul", password, ownerIp)).status, 429);

  // Valid password reset succeeds -> paul can sign in IMMEDIATELY from ownerIp with newPass1!
  const newPass1 = "recovered-paul-pass-1!";
  const okReset1 = await fetch(origin + "/api/v1/password-reset/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({
      requestId: reset1.requestId,
      code: reset1.code,
      password: newPass1,
    }),
  });
  assert.equal(okReset1.status, 200);

  const loginAfterReset1 = await postLogin("paul", newPass1, ownerIp);
  assert.equal(loginAfterReset1.status, 200);

  // Replaying the same reset request after a lost response returns 422 without disturbing newPass1 or the new session!
  const replayedReset1 = await fetch(
    origin + "/api/v1/password-reset/complete",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({
        requestId: reset1.requestId,
        code: reset1.code,
        password: "replay-must-not-overwrite!",
      }),
    },
  );
  assert.equal(replayedReset1.status, 422);
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: {
          cookie: loginAfterReset1.cookie,
          "X-Forwarded-Proto": "https",
        },
      })
    ).status,
    200,
  );
  assert.equal((await postLogin("paul", newPass1, ownerIp)).status, 200);

  // --- 2. Reach account-wide threshold (20 across rotating IPs) AND IP-wide spray threshold (25 on sprayIp), then reset ---
  // Age the earlier password_resets row past 5 minutes so we can request a second reset for paul.
  await db.query(
    "UPDATE password_resets SET requested_at = now() - interval '10 minutes'",
  );

  // Exercise all 25 failed attempts over HTTP from sprayIp (4 against paul + 21 against other accounts)
  // so PostgreSQL's LOGIN_IP_GLOBAL_LIMIT (25) is proven directly end-to-end without DB seeding workarounds.
  const sprayIp = "203.0.113.250";
  for (let i = 0; i < 4; i++) {
    assert.equal(
      (await postLogin("paul", "spray-paul-" + i, sprayIp)).status,
      401,
    );
  }
  for (let i = 0; i < LOGIN_IP_GLOBAL_LIMIT - 4; i++) {
    assert.equal(
      (await postLogin(`nonexistent_${i}`, "spray-other-" + i, sprayIp)).status,
      401,
    );
  }
  assert.equal(
    (await postLogin("other", password, sprayIp)).status,
    429,
    "sprayIp must be throttled at the 25-attempt IP-wide ceiling",
  );

  // Add 16 more failures against paul from 4 rotating botnet IPs (4 + 16 = 20 = LOGIN_SUBJECT_GLOBAL_LIMIT).
  for (let bot = 1; bot <= 4; bot++) {
    for (let j = 0; j < 4; j++) {
      assert.equal(
        (await postLogin("paul", `bot-${bot}-${j}`, `198.51.100.${100 + bot}`))
          .status,
        401,
      );
    }
  }
  // Clean device IP is now blocked from signing into paul due to the 20-attempt account-wide cap!
  const cleanDeviceIp = "198.51.100.77";
  assert.equal((await postLogin("paul", newPass1, cleanDeviceIp)).status, 429);

  // Complete a second verified SMS reset for paul -> cleanDeviceIp signs in immediately, while sprayIp stays IP-throttled!
  const reset2 = await requestResetCode("paul");
  const newPass2 = "recovered-paul-pass-2!";
  const okReset2 = await fetch(origin + "/api/v1/password-reset/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({
      requestId: reset2.requestId,
      code: reset2.code,
      password: newPass2,
    }),
  });
  assert.equal(okReset2.status, 200);

  assert.equal(
    (await postLogin("paul", newPass2, cleanDeviceIp)).status,
    200,
    "account-wide lockout must be cleared immediately by verified password reset",
  );
  assert.equal(
    (await postLogin("other", password, sprayIp)).status,
    429,
    "resetting paul's password must NOT reset independent IP-wide spray protection on sprayIp",
  );
  assert.equal(
    (await postLogin("paul", newPass2, sprayIp)).status,
    429,
    "sprayIp remains subject to its 25-attempt IP-wide cooldown",
  );
});

test("batch stale_version conflict recovery returns committed archived or ancestor-hidden detail when an earlier command in the failed batch unarchived the item or its parent", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const subRoot = randomUUID(),
    archivedBranch = randomUUID(),
    hiddenChild = randomUUID(),
    outsideRef = randomUUID();

  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: outsideRef,
        baseVersion: "0",
        data: { parentId: null, body: "Outside Subtree Target" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subRoot,
        baseVersion: "0",
        data: { parentId: null, body: "Scoped Root" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: archivedBranch,
        baseVersion: "0",
        data: {
          parentId: subRoot,
          body: "Branch v1",
          targetId: outsideRef,
        },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: hiddenChild,
        baseVersion: "0",
        data: {
          parentId: archivedBranch,
          body: "Child v1",
          targetId: outsideRef,
        },
      },
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: hiddenChild,
        baseVersion: "1",
        data: { body: "Child v2 before parent archive" },
      },
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: archivedBranch,
        baseVersion: "1",
        data: { archived: true },
      },
    ],
  });
  // Committed state now: archivedBranch is archived at v2 (canUnarchive: true, hiddenByAncestor: false);
  // hiddenChild is unarchived row at v2 hidden by archivedBranch (archived: false, hiddenByAncestor: true, canUnarchive: false).

  const subWrite = await paul.call(
    "/api-keys",
    {
      name: "Subtree Restore+Edit Writer",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: subRoot,
      currentPassword: password,
    },
    201,
  );
  const callSubBatch = async (payload: unknown) => {
    const res = await fetch(`${origin}/api/v1${paul.path}/commands/batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subWrite.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  };

  const revBefore = (await paul.call(`${paul.path}/snapshot`)).revision;
  const histBefore = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int n FROM item_revisions WHERE workspace_id = $1",
      [w],
    )
  ).rows[0].n;
  const receiptsBefore = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int n FROM mutation_receipts WHERE workspace_id = $1",
      [w],
    )
  ).rows[0].n;

  // --- 1. Unarchive parent in Command 0 + stale child edit in Command 1 (browser session AND subtree write key) ---
  const bParentChild = randomUUID(),
    mUnarchParent = randomUUID(),
    mEditChild = randomUUID();
  const sessionChildStale = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: bParentChild,
      commands: [
        {
          op: "setArchived",
          mutationId: mUnarchParent,
          itemId: archivedBranch,
          baseVersion: "2",
          data: { archived: false },
        },
        {
          op: "setText",
          mutationId: mEditChild,
          itemId: hiddenChild,
          baseVersion: "1", // stale! committed is "2"
          data: { body: "Child atomic restore+edit" },
        },
      ],
    },
    409,
  );
  assert.equal(sessionChildStale.code, "stale_version");
  assert.equal(sessionChildStale.commandIndex, 1);
  assert.equal(sessionChildStale.mutationId, mEditChild);
  assert.ok(sessionChildStale.current);
  assert.equal(sessionChildStale.current.id, hiddenChild);
  assert.equal(sessionChildStale.current.version, "2");
  assert.equal(
    sessionChildStale.current.body,
    "Child v2 before parent archive",
  );
  assert.equal(sessionChildStale.current.archived, false);
  assert.equal(sessionChildStale.current.hiddenByAncestor, true);
  assert.equal(sessionChildStale.current.canUnarchive, false);
  assert.deepEqual(sessionChildStale.current.outgoing, [outsideRef]);

  const subChildStale = await callSubBatch({
    batchId: bParentChild,
    commands: [
      {
        op: "setArchived",
        mutationId: mUnarchParent,
        itemId: archivedBranch,
        baseVersion: "2",
        data: { archived: false },
      },
      {
        op: "setText",
        mutationId: mEditChild,
        itemId: hiddenChild,
        baseVersion: "1",
        data: { body: "Child atomic restore+edit" },
      },
    ],
  });
  assert.equal(subChildStale.status, 409);
  assert.equal(subChildStale.body.code, "stale_version");
  assert.equal(subChildStale.body.commandIndex, 1);
  assert.equal(subChildStale.body.mutationId, mEditChild);
  assert.equal(subChildStale.body.current.version, "2");
  assert.equal(subChildStale.body.current.hiddenByAncestor, true);
  assert.deepEqual(
    subChildStale.body.current.outgoing,
    [],
    "subtree write key fallback detail must still filter outside links",
  );

  // --- 2. Unarchive item in Command 0 + stale edit of THAT SAME item in Command 1 (browser session AND subtree write key) ---
  const bSameItem = randomUUID(),
    mUnarchSelf = randomUUID(),
    mEditSelf = randomUUID();
  const sessionSelfStale = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: bSameItem,
      commands: [
        {
          op: "setArchived",
          mutationId: mUnarchSelf,
          itemId: archivedBranch,
          baseVersion: "2", // becomes "3" in-tx
          data: { archived: false },
        },
        {
          op: "setText",
          mutationId: mEditSelf,
          itemId: archivedBranch,
          baseVersion: "2", // stale relative to Command 0's v3!
          data: { body: "Branch atomic restore+edit" },
        },
      ],
    },
    409,
  );
  assert.equal(sessionSelfStale.code, "stale_version");
  assert.equal(sessionSelfStale.commandIndex, 1);
  assert.equal(sessionSelfStale.mutationId, mEditSelf);
  assert.equal(sessionSelfStale.current.id, archivedBranch);
  assert.equal(sessionSelfStale.current.version, "2");
  assert.equal(sessionSelfStale.current.archived, true);
  assert.equal(sessionSelfStale.current.canUnarchive, true);
  assert.equal(sessionSelfStale.current.hiddenByAncestor, false);
  assert.deepEqual(sessionSelfStale.current.outgoing, [outsideRef]);

  const subSelfStale = await callSubBatch({
    batchId: bSameItem,
    commands: [
      {
        op: "setArchived",
        mutationId: mUnarchSelf,
        itemId: archivedBranch,
        baseVersion: "2",
        data: { archived: false },
      },
      {
        op: "setText",
        mutationId: mEditSelf,
        itemId: archivedBranch,
        baseVersion: "2",
        data: { body: "Branch atomic restore+edit" },
      },
    ],
  });
  assert.equal(subSelfStale.status, 409);
  assert.equal(subSelfStale.body.current.version, "2");
  assert.equal(subSelfStale.body.current.archived, true);
  assert.equal(subSelfStale.body.current.canUnarchive, true);
  assert.deepEqual(subSelfStale.body.current.outgoing, []);

  // Confirm archived state, item versions, workspace revision, history rows, and receipts are completely untouched!
  const archCheck = await paul.call(
    `${paul.path}/items/${archivedBranch}?includeArchived=true`,
  );
  assert.equal(archCheck.archived, true);
  assert.equal(archCheck.version, "2");
  const childCheck = await paul.call(
    `${paul.path}/items/${hiddenChild}?includeArchived=true`,
  );
  assert.equal(childCheck.version, "2");
  assert.equal(childCheck.hiddenByAncestor, true);
  assert.equal((await paul.call(`${paul.path}/snapshot`)).revision, revBefore);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int n FROM item_revisions WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n,
    histBefore,
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int n FROM mutation_receipts WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n,
    receiptsBefore,
  );

  // --- 3. Retry with reviewed, corrected versions using the uncommitted batchId & mutationIds -> commits once! ---
  const correctedCommit = await callSubBatch({
    batchId: bParentChild,
    commands: [
      {
        op: "setArchived",
        mutationId: mUnarchParent,
        itemId: archivedBranch,
        baseVersion: subSelfStale.body.current.version, // "2" -> becomes "3"
        data: { archived: false },
      },
      {
        op: "setText",
        mutationId: mEditSelf,
        itemId: archivedBranch,
        baseVersion: "3",
        data: { body: "Branch restored and edited atomically" },
      },
      {
        op: "setText",
        mutationId: mEditChild,
        itemId: hiddenChild,
        baseVersion: subChildStale.body.current.version, // "2" -> becomes "3"
        data: { body: "Child restored and edited atomically" },
      },
    ],
  });
  assert.equal(correctedCommit.status, 200);
  assert.equal(
    BigInt(correctedCommit.body.workspaceRevision),
    BigInt(revBefore) + 1n,
  );
  assert.equal(
    (await paul.call(`${paul.path}/items/${archivedBranch}`)).body,
    "Branch restored and edited atomically",
  );
  assert.equal(
    (await paul.call(`${paul.path}/items/${hiddenChild}`)).body,
    "Child restored and edited atomically",
  );
});

test("batch stale_version conflict recovery on an active item omits archived and ancestor-hidden outgoing/backlink relationships identically to single-command conflicts across sessions and subtree write keys", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const subRoot = randomUUID(),
    activeHub = randomUUID(),
    activePeer = randomUUID(),
    directArchived = randomUUID(),
    archivedAncestor = randomUUID(),
    hiddenDescendant = randomUUID();

  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subRoot,
        baseVersion: "0",
        data: { parentId: null, body: "Subtree Boundary" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: activeHub,
        baseVersion: "0",
        data: { parentId: subRoot, body: "Active Hub v1" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: activePeer,
        baseVersion: "0",
        data: {
          parentId: subRoot,
          body: "Active Peer",
          targetId: activeHub,
        },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: directArchived,
        baseVersion: "0",
        data: {
          parentId: subRoot,
          body: "Direct Archived Endpoint",
          targetId: activeHub,
        },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: archivedAncestor,
        baseVersion: "0",
        data: { parentId: subRoot, body: "Archived Ancestor" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: hiddenDescendant,
        baseVersion: "0",
        data: {
          parentId: archivedAncestor,
          body: "Ancestor-Hidden Endpoint",
          targetId: activeHub,
        },
      },
      {
        op: "setLink",
        mutationId: randomUUID(),
        itemId: activeHub,
        baseVersion: "1",
        data: { targetId: activePeer, present: true },
      },
      {
        op: "setLink",
        mutationId: randomUUID(),
        itemId: activeHub,
        baseVersion: "2",
        data: { targetId: directArchived, present: true },
      },
      {
        op: "setLink",
        mutationId: randomUUID(),
        itemId: activeHub,
        baseVersion: "3",
        data: { targetId: hiddenDescendant, present: true },
      },
      // Archive directArchived and archivedAncestor, and advance activeHub to v5!
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: directArchived,
        baseVersion: "1",
        data: { archived: true },
      },
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: archivedAncestor,
        baseVersion: "1",
        data: { archived: true },
      },
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: activeHub,
        baseVersion: "4",
        data: { body: "Active Hub v5" },
      },
    ],
  });

  const subKey = await paul.call(
    "/api-keys",
    {
      name: "Active Conflict Relations Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      rootItemId: subRoot,
      currentPassword: password,
    },
    201,
  );

  // Ordinary active detail only exposes activePeer in outgoing and backlinks!
  const activeItemDetail = await paul.call(`${paul.path}/items/${activeHub}`);
  assert.deepEqual(activeItemDetail.outgoing, [activePeer]);
  assert.deepEqual(activeItemDetail.backlinks, [activePeer]);

  // 1. Browser session: compare single-command stale_version vs. batch stale_version on activeHub
  const singleSessionConflict = await paul.call(
    `${paul.path}/commands`,
    {
      op: "setText",
      mutationId: randomUUID(),
      itemId: activeHub,
      baseVersion: "1",
      data: { body: "Stale single edit" },
    },
    409,
  );
  const batchSessionConflict = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: randomUUID(),
      commands: [
        {
          op: "setText",
          mutationId: randomUUID(),
          itemId: activeHub,
          baseVersion: "1",
          data: { body: "Stale batch edit" },
        },
      ],
    },
    409,
  );
  assert.deepEqual(batchSessionConflict.current.outgoing, [activePeer]);
  assert.deepEqual(batchSessionConflict.current.backlinks, [activePeer]);
  assert.deepEqual(batchSessionConflict.current, singleSessionConflict.current);
  assert.deepEqual(batchSessionConflict.current, activeItemDetail);

  // 2. Subtree write API key: compare single-command stale_version vs. batch stale_version on activeHub
  const singleKeyRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/commands`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        op: "setText",
        mutationId: randomUUID(),
        itemId: activeHub,
        baseVersion: "1",
        data: { body: "Stale key single edit" },
      }),
    },
  );
  assert.equal(singleKeyRes.status, 409);
  const singleKeyConflict = (await singleKeyRes.json()) as {
    current: Record<string, unknown>;
  };

  const batchKeyRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/commands/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId: randomUUID(),
        commands: [
          {
            op: "setText",
            mutationId: randomUUID(),
            itemId: activeHub,
            baseVersion: "1",
            data: { body: "Stale key batch edit" },
          },
        ],
      }),
    },
  );
  assert.equal(batchKeyRes.status, 409);
  const batchKeyConflict = (await batchKeyRes.json()) as {
    current: { outgoing: string[]; backlinks: string[] };
  };
  assert.deepEqual(batchKeyConflict.current.outgoing, [activePeer]);
  assert.deepEqual(batchKeyConflict.current.backlinks, [activePeer]);
  assert.deepEqual(batchKeyConflict.current, singleKeyConflict.current);

  // 3. Archived recovery conflict on directArchived STILL includes archived-inclusive relationships (`activeHub`)!
  const archivedBatchConflict = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: randomUUID(),
      commands: [
        {
          op: "setArchived",
          mutationId: randomUUID(),
          itemId: directArchived,
          baseVersion: "1",
          data: { archived: false },
        },
      ],
    },
    409,
  );
  assert.equal(archivedBatchConflict.current.archived, true);
  assert.deepEqual(archivedBatchConflict.current.outgoing, [activeHub]);
  assert.deepEqual(archivedBatchConflict.current.backlinks, [activeHub]);

  // 4. Archive-then-stale-unarchive in one failed batch on an item that is ACTIVE in committed state:
  // after rollback, committed activeHub is still active at v5, so `current` must match ordinary active detail
  // (omitting archived/ancestor-hidden links and archive metadata) across both browser sessions and subtree write keys!
  const beforeCounts = (
    await db.query<{
      rev: string;
      ver: string;
      histCount: number;
      receiptCount: number;
    }>(
      `SELECT
         (SELECT revision::text FROM workspaces WHERE id = $1) AS rev,
         (SELECT version::text FROM items WHERE workspace_id = $1 AND id = $2) AS ver,
         (SELECT count(*)::int FROM item_revisions WHERE workspace_id = $1) AS "histCount",
         (SELECT count(*)::int FROM mutation_receipts WHERE workspace_id = $1) AS "receiptCount"`,
      [w, activeHub],
    )
  ).rows[0];

  const retryBatchId = randomUUID(),
    mTempArchive = randomUUID(),
    mTempUnarchive = randomUUID();
  const reverseSessionConflict = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId: retryBatchId,
      commands: [
        {
          op: "setArchived",
          mutationId: mTempArchive,
          itemId: activeHub,
          baseVersion: "5",
          data: { archived: true },
        },
        {
          op: "setArchived",
          mutationId: mTempUnarchive,
          itemId: activeHub,
          baseVersion: "5",
          data: { archived: false },
        },
      ],
    },
    409,
  );
  assert.equal(reverseSessionConflict.commandIndex, 1);
  assert.equal(reverseSessionConflict.mutationId, mTempUnarchive);
  assert.deepEqual(reverseSessionConflict.current, activeItemDetail);
  assert.equal("canUnarchive" in reverseSessionConflict.current, false);
  assert.equal("hiddenByAncestor" in reverseSessionConflict.current, false);

  const reverseKeyRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/commands/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId: randomUUID(),
        commands: [
          {
            op: "setArchived",
            mutationId: randomUUID(),
            itemId: activeHub,
            baseVersion: "5",
            data: { archived: true },
          },
          {
            op: "setArchived",
            mutationId: randomUUID(),
            itemId: activeHub,
            baseVersion: "5",
            data: { archived: false },
          },
        ],
      }),
    },
  );
  assert.equal(reverseKeyRes.status, 409);
  const reverseKeyConflict = (await reverseKeyRes.json()) as {
    commandIndex: number;
    current: Record<string, unknown>;
  };
  assert.equal(reverseKeyConflict.commandIndex, 1);
  assert.deepEqual(reverseKeyConflict.current, singleKeyConflict.current);
  assert.equal("canUnarchive" in reverseKeyConflict.current, false);
  assert.equal("hiddenByAncestor" in reverseKeyConflict.current, false);

  // Failed batches left versions, workspace revision, item_revisions, and mutation_receipts completely unchanged!
  const afterRollbackCounts = (
    await db.query<{
      rev: string;
      ver: string;
      histCount: number;
      receiptCount: number;
    }>(
      `SELECT
         (SELECT revision::text FROM workspaces WHERE id = $1) AS rev,
         (SELECT version::text FROM items WHERE workspace_id = $1 AND id = $2) AS ver,
         (SELECT count(*)::int FROM item_revisions WHERE workspace_id = $1) AS "histCount",
         (SELECT count(*)::int FROM mutation_receipts WHERE workspace_id = $1) AS "receiptCount"`,
      [w, activeHub],
    )
  ).rows[0];
  assert.deepEqual(afterRollbackCounts, beforeCounts);

  // Corrected retry reusing the original batchId and mutationIds succeeds once and replays idempotently!
  const correctedReverse = await paul.call(`${paul.path}/commands/batch`, {
    batchId: retryBatchId,
    commands: [
      {
        op: "setArchived",
        mutationId: mTempArchive,
        itemId: activeHub,
        baseVersion: "5",
        data: { archived: true },
      },
      {
        op: "setArchived",
        mutationId: mTempUnarchive,
        itemId: activeHub,
        baseVersion: "6",
        data: { archived: false },
      },
    ],
  });
  assert.equal(correctedReverse.changed, true);
  assert.equal(correctedReverse.results[1].version, "7");
  assert.equal(
    BigInt(correctedReverse.workspaceRevision),
    BigInt(beforeCounts.rev) + 1n,
  );
  const replayedReverse = await paul.call(`${paul.path}/commands/batch`, {
    batchId: retryBatchId,
    commands: [
      {
        op: "setArchived",
        mutationId: mTempArchive,
        itemId: activeHub,
        baseVersion: "5",
        data: { archived: true },
      },
      {
        op: "setArchived",
        mutationId: mTempUnarchive,
        itemId: activeHub,
        baseVersion: "6",
        data: { archived: false },
      },
    ],
  });
  assert.deepEqual(replayedReverse, correctedReverse);
});
