import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./fixture.ts";
import {
  LOGIN_IP_GLOBAL_LIMIT,
  LOGIN_SUBJECT_GLOBAL_LIMIT,
  LOGIN_SUBJECT_IP_LIMIT,
} from "@cms/core";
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
