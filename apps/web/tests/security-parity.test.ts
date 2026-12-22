import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./fixture.ts";
import {
  Fault,
  LOGIN_IP_GLOBAL_LIMIT,
  LOGIN_SUBJECT_GLOBAL_LIMIT,
  LOGIN_SUBJECT_IP_LIMIT,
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

test("PostgreSQL login throttling, TRUST_PROXY_HOPS=2, registration modes, session management, idle timeout, password change and key rotation", async (t) => {
  // 1. TRUST_PROXY_HOPS=2 behind Cloudflare + Railway extracts real client IP for per-account+IP, account-global, and IP-global throttling.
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

  // 2. CMS_REGISTRATION="off" and CMS_REGISTRATION="invite"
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

  // 3. Session idle expiry
  {
    const idle = await fixture(t, { sessionIdleTimeoutMs: 60 });
    const paul = await idle.client("paul");
    assert.equal((await paul.call("/me")).username, "paul");
    await wait(90);
    await paul.call("/me", undefined, 401);
  }

  // 4. Active session listing (opaque IDs), single-session & other-session revocation, password change, key rotation, and reset with key revocation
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
        data: { parentId: privId, body: "Secret tax ID", targetId: post1 },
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

  // Subtree validation: rootItemId requires single workspace (not allWorkspaces)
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

test("review regressions: concurrent session revocation, credential-version races, multi-instance login throttling, scoped history redaction, batch rollback current state, legacy reset hashes, and rotation recovery", async (t) => {
  // 1. Concurrent metadata-refreshing request cannot resurrect an individually revoked session.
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
      assert.equal(finished.status, 200);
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

  // 2. Credential-version & live-session races between password verification and transaction execution.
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

  // 3. Concurrent multi-instance PostgreSQL login throttle across two independent servers sharing one DB.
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

  // 4. Subtree-scoped history redaction, nested root parent masking, failed batch post-rollback current state, legacy reset hashes, and rotation recovery.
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

    // 6. Legacy pre-007 command receipt hash compatibility for setSort with reset array.
    await paul.call(`${paul.path}/commands`, {
      op: "setSort",
      mutationId: randomUUID(),
      itemId: pubSibling,
      baseVersion: "3",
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
        reset: [{ id: pubSibling, version: "4" }],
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
