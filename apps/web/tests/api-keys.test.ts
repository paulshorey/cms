import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fixture } from "./fixture.ts";
import { API_KEY_PATTERN, MAX_ACTIVE_API_KEYS } from "@cms/core";
import { sortedTree } from "@cms/core/order";
import type { SmsConfig } from "../server/sms.ts";

const sampleSmsConfig: SmsConfig = {
  accountSid: "AC" + "1".repeat(32),
  username: "AC" + "1".repeat(32),
  password: "secret-auth-token",
  from: "+15551234567",
  to: "+15557654321",
};

test("scoped API keys enforce workspace isolation, least-privilege scopes, non-fallback auth and history attribution", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");
  const other = await client("other");

  const websiteId = randomUUID();
  await paul.call("/workspaces", { id: websiteId, name: "Website" });
  // Share Website as viewer with editor so we can test write-key minting restriction & downgrade.
  await paul.call(
    `/workspaces/${websiteId}/members/${editor.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );

  // Seed an item + attachment in Website and an item + attachment in Personal.
  const webRoot = randomUUID();
  const webRootMutation = randomUUID();
  await paul.call(`/workspaces/${websiteId}/commands`, {
    op: "create",
    mutationId: webRootMutation,
    itemId: webRoot,
    baseVersion: "0",
    data: { parentId: null, body: "Homepage" },
  });
  const form = new FormData();
  form.set("mutationId", randomUUID());
  form.set("baseVersion", "1");
  form.set("file", new Blob(["Site asset"]), "hero.txt");
  const uploaded = await paul.call(
    `/workspaces/${websiteId}/items/${webRoot}/attachments`,
    form,
  );
  const fileId = uploaded.attachment.id as string;

  const personalItem = randomUUID();
  const personalMutation = randomUUID();
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: personalMutation,
    itemId: personalItem,
    baseVersion: "0",
    data: { parentId: null, body: "Private tax note" },
  });
  const personalForm = new FormData();
  personalForm.set("mutationId", randomUUID());
  personalForm.set("baseVersion", "1");
  personalForm.set("file", new Blob(["Private file"]), "tax.txt");
  const personalUploaded = await paul.call(
    `${paul.path}/items/${personalItem}/attachments`,
    personalForm,
  );
  const personalFileId = personalUploaded.attachment.id as string;

  // Helper for pure Bearer requests (no cookie, no X-CMS, no X-Expected-Account-Id).
  async function bearer(
    token: string,
    path: string,
    {
      method,
      body,
      headers = {},
    }: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) {
    const isForm = body instanceof FormData || body instanceof Blob;
    const response = await fetch(origin + "/api/v1" + path, {
      method: method ?? (body !== undefined ? "POST" : "GET"),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && !isForm
          ? { "Content-Type": "application/json" }
          : {}),
        ...headers,
      },
      body:
        body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body:
        text && response.headers.get("content-type")?.includes("json")
          ? JSON.parse(text)
          : text,
    };
  }

  // Validation & step-up password checks on POST /api-keys
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        { name: "No password", scope: "read", allWorkspaces: true },
        422,
      )
    ).code,
    "invalid_request",
  );
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "Wrong password",
          scope: "read",
          allWorkspaces: true,
          currentPassword: "wrong-password",
        },
        401,
      )
    ).code,
    "invalid_current_password",
  );
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "   ",
          scope: "read",
          allWorkspaces: true,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "invalid_name",
  );
  assert.equal(
    (
      await paul.call(
        "/api-keys",
        {
          name: "Empty spaces",
          scope: "read",
          allWorkspaces: false,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "workspaces_required",
  );
  assert.equal(
    (
      await editor.call(
        "/api-keys",
        {
          name: "Bad write key",
          scope: "write",
          allWorkspaces: false,
          workspaceIds: [websiteId],
          currentPassword: password,
        },
        403,
      )
    ).code,
    "forbidden",
  );
  assert.equal(
    (
      await other.call(
        "/api-keys",
        {
          name: "Outsider key",
          scope: "read",
          allWorkspaces: false,
          workspaceIds: [websiteId],
          currentPassword: password,
        },
        404,
      )
    ).code,
    "unavailable",
  );

  // Create read-only key scoped to Website
  const readCreated = await paul.call(
    "/api-keys",
    {
      name: "Website Reader",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [websiteId],
      expiresInDays: 90,
      currentPassword: password,
    },
    201,
  );
  assert.match(readCreated.token, API_KEY_PATTERN);
  assert(readCreated.token.startsWith(readCreated.key.keyPrefix + "_"));

  // DB stores only SHA-256 hash, never plaintext token
  const dbRow = (
    await db.query("SELECT token_hash FROM api_keys WHERE id=$1", [
      readCreated.key.id,
    ])
  ).rows[0];
  assert.equal(
    dbRow.token_hash,
    createHash("sha256").update(readCreated.token).digest("hex"),
  );

  // List keys exposes metadata only, never token/hash
  const listed = await paul.call("/api-keys");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "Website Reader");
  assert.equal("token" in listed[0], false);
  assert.equal("token_hash" in listed[0], false);

  // Read-only key /me filters workspaces and reports viewer role + api_key authMode
  const readMe = await bearer(readCreated.token, "/me");
  assert.equal(readMe.status, 200);
  assert.equal(readMe.body.authMode, "api_key");
  assert.equal(readMe.body.scope, "read");
  assert.equal(readMe.body.transfers, false);
  assert.equal(readMe.body.guestMerge, false);
  assert.equal(readMe.body.workspaces.length, 1);
  assert.equal(readMe.body.workspaces[0].id, websiteId);
  assert.equal(readMe.body.workspaces[0].role, "viewer");

  // Read-only key can read Website snapshot, item detail, and attachment
  const snapRes = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/snapshot`,
  );
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.body.role, "viewer");
  assert.equal(snapRes.body.items.length, 1);
  assert.equal(
    (
      await bearer(
        readCreated.token,
        `/workspaces/${websiteId}/items/${webRoot}`,
      )
    ).status,
    200,
  );
  const dlRes = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/items/${webRoot}/attachments/${fileId}`,
  );
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.body, "Site asset");

  // Read-only key CANNOT read history, history/:version, receipts, write commands, upload files, or access Personal
  const readHist = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/items/${webRoot}/history`,
  );
  assert.equal(readHist.status, 403);
  assert.equal(readHist.body.code, "insufficient_scope");
  const readHistVer = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/items/${webRoot}/history/1`,
  );
  assert.equal(readHistVer.status, 403);
  assert.equal(readHistVer.body.code, "insufficient_scope");
  const readReceipt = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/receipts/${webRootMutation}`,
  );
  assert.equal(readReceipt.status, 403);
  assert.equal(readReceipt.body.code, "insufficient_scope");
  const readCmd = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/commands`,
    {
      body: {
        op: "create",
        mutationId: randomUUID(),
        itemId: randomUUID(),
        baseVersion: "0",
        data: { parentId: null, body: "Blocked" },
      },
    },
  );
  assert.equal(readCmd.status, 403);
  assert.equal(readCmd.body.code, "insufficient_scope");
  const readUploadForm = new FormData();
  readUploadForm.set("mutationId", randomUUID());
  readUploadForm.set("baseVersion", "2");
  readUploadForm.set("file", new Blob(["Blocked upload"]), "blocked.txt");
  const readUpload = await bearer(
    readCreated.token,
    `/workspaces/${websiteId}/items/${webRoot}/attachments`,
    { body: readUploadForm },
  );
  assert.equal(readUpload.status, 403);
  assert.equal(readUpload.body.code, "insufficient_scope");

  // Out-of-allowlist workspace (Personal) is 404 across snapshot, items, attachments, receipts, commands, and uploads
  assert.equal(
    (await bearer(readCreated.token, paul.path + "/snapshot")).status,
    404,
  );
  assert.equal(
    (await bearer(readCreated.token, `${paul.path}/items/${personalItem}`))
      .status,
    404,
  );
  assert.equal(
    (
      await bearer(
        readCreated.token,
        `${paul.path}/items/${personalItem}/attachments/${personalFileId}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(
        readCreated.token,
        `${paul.path}/receipts/${personalMutation}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(readCreated.token, paul.path + "/commands", {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Out of scope" },
        },
      })
    ).status,
    404,
  );
  const outUploadForm = new FormData();
  outUploadForm.set("mutationId", randomUUID());
  outUploadForm.set("baseVersion", "2");
  outUploadForm.set("file", new Blob(["Out of scope"]), "out.txt");
  assert.equal(
    (
      await bearer(
        readCreated.token,
        `${paul.path}/items/${personalItem}/attachments`,
        { body: outUploadForm },
      )
    ).status,
    404,
  );

  // Wrong X-Expected-Account-Id is still rejected when supplied on Bearer requests
  assert.equal(
    (
      await bearer(readCreated.token, "/me", {
        headers: { "X-Expected-Account-Id": other.actor },
      })
    ).status,
    403,
  );

  // Invalid Authorization header alongside a valid session cookie MUST NOT fall back to cookie!
  const goodCookie = (
    await fetch(origin + "/api/v1/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({
        username: "cookiecheck",
        password: "password123",
      }),
    })
  ).headers
    .get("set-cookie")!
    .split(";")[0];
  const badBearerWithCookie = await fetch(origin + "/api/v1/me", {
    headers: {
      cookie: goodCookie,
      Authorization: "Bearer cms_k1_00000000_" + "a".repeat(43),
    },
  });
  assert.equal(badBearerWithCookie.status, 401);
  assert.equal((await badBearerWithCookie.json()).code, "invalid_token");

  const basicWithCookie = await fetch(origin + "/api/v1/me", {
    headers: { cookie: goodCookie, Authorization: "Basic dXNlcjpwYXNz" },
  });
  assert.equal(basicWithCookie.status, 401);

  // Public cookie-only routes still enforce CSRF even if Authorization: Bearer is sent,
  // including trailing slashes and uppercase variants.
  for (const path of [
    "/login",
    "/login/",
    "/LOGIN",
    "/password-reset/request/",
  ]) {
    const csrfBypassAttempt = await fetch(origin + "/api/v1" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${readCreated.token}`,
      },
      body: JSON.stringify({ username: "paul", password: "x" }),
    });
    assert.equal(csrfBypassAttempt.status, 403, `POST ${path} expected 403`);
    assert.equal((await csrfBypassAttempt.json()).code, "csrf", `POST ${path}`);
  }

  // Non-GET authenticated requests with malformed Authorization headers return 401 invalid_token (not 403 csrf)
  for (const authHeader of ["Basic dXNlcjpwYXNz", "Bearer", ""]) {
    const malformedWrite = await fetch(
      origin + `/api/v1/workspaces/${websiteId}/commands`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(
      malformedWrite.status,
      401,
      `auth=${JSON.stringify(authHeader)}`,
    );
    assert.equal(
      (await malformedWrite.json()).code,
      "invalid_token",
      `auth=${JSON.stringify(authHeader)}`,
    );
  }

  // Create write key scoped to Website — works WITHOUT X-CMS or cookies and attributes revisions!
  const writeCreated = await paul.call(
    "/api-keys",
    {
      name: "Claude Agent",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [websiteId],
      expiresInDays: 30,
      currentPassword: password,
    },
    201,
  );
  const agentItemId = randomUUID();
  const agentCreate = await bearer(
    writeCreated.token,
    `/workspaces/${websiteId}/commands`,
    {
      body: {
        op: "create",
        mutationId: randomUUID(),
        itemId: agentItemId,
        baseVersion: "0",
        data: { parentId: webRoot, body: "Agent post" },
      },
    },
  );
  assert.equal(agentCreate.status, 200);
  assert.equal(agentCreate.body.changed, true);

  // Agent can also upload an attachment via multipart without X-CMS
  const agentUploadForm = new FormData();
  agentUploadForm.set("mutationId", randomUUID());
  agentUploadForm.set("baseVersion", "1");
  agentUploadForm.set("file", new Blob(["Agent file"]), "agent.txt");
  const agentUpload = await bearer(
    writeCreated.token,
    `/workspaces/${websiteId}/items/${agentItemId}/attachments`,
    { body: agentUploadForm },
  );
  assert.equal(agentUpload.status, 200);
  assert.equal(agentUpload.body.attachment.originalName, "agent.txt");

  // History list and single-version detail both record apiKeyId and apiKeyName
  const hist = await bearer(
    writeCreated.token,
    `/workspaces/${websiteId}/items/${agentItemId}/history`,
  );
  assert.equal(hist.status, 200);
  assert.equal(hist.body.length, 2);
  assert.equal(hist.body[0].apiKeyId, writeCreated.key.id);
  assert.equal(hist.body[0].apiKeyName, "Claude Agent");
  const histDetail = await bearer(
    writeCreated.token,
    `/workspaces/${websiteId}/items/${agentItemId}/history/1`,
  );
  assert.equal(histDetail.status, 200);
  assert.equal(histDetail.body.apiKeyId, writeCreated.key.id);
  assert.equal(histDetail.body.apiKeyName, "Claude Agent");

  // Write key CANNOT call session-only admin/key/workspace/transfer/guest routes
  for (const [method, path, body] of [
    ["GET", `/workspaces/${websiteId}/members`, undefined],
    [
      "PUT",
      `/workspaces/${websiteId}/members/${other.actor}`,
      { role: "viewer" },
    ],
    ["POST", "/workspaces", { id: randomUUID(), name: "Rogue" }],
    ["GET", "/api-keys", undefined],
    [
      "POST",
      "/api-keys",
      { name: "Backdoor", scope: "write", allWorkspaces: true },
    ],
    ["POST", "/api-keys/revoke-all", {}],
    [
      "POST",
      `/api-keys/${readCreated.key.id}/rotate`,
      { currentPassword: password },
    ],
    ["DELETE", `/api-keys/${readCreated.key.id}`, undefined],
    [
      "POST",
      "/account/password",
      { currentPassword: password, newPassword: "newpassword123" },
    ],
    ["GET", "/sessions", undefined],
    ["POST", "/sessions/revoke-others", {}],
    ["DELETE", "/sessions/0123456789abcdef", undefined],
    ["POST", "/logout", {}],
    ["GET", "/transfers", undefined],
    ["GET", `/guest/targets/${websiteId}`, undefined],
  ] as const) {
    const res = await bearer(writeCreated.token, path, { method, body });
    assert.equal(res.status, 403, `${method} ${path} expected 403`);
    assert.equal(res.body.code, "session_required", `${method} ${path}`);
  }

  // Write key cannot access Personal workspace across reads, writes, receipts, or uploads
  assert.equal(
    (await bearer(writeCreated.token, paul.path + "/snapshot")).status,
    404,
  );
  assert.equal(
    (await bearer(writeCreated.token, `${paul.path}/items/${personalItem}`))
      .status,
    404,
  );
  assert.equal(
    (
      await bearer(
        writeCreated.token,
        `${paul.path}/items/${personalItem}/attachments/${personalFileId}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(
        writeCreated.token,
        `${paul.path}/receipts/${personalMutation}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await bearer(writeCreated.token, paul.path + "/commands", {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Blocked write outside allowlist" },
        },
      })
    ).status,
    404,
  );
  const blockedWriteUpload = new FormData();
  blockedWriteUpload.set("mutationId", randomUUID());
  blockedWriteUpload.set("baseVersion", "2");
  blockedWriteUpload.set("file", new Blob(["No"]), "no.txt");
  assert.equal(
    (
      await bearer(
        writeCreated.token,
        `${paul.path}/items/${personalItem}/attachments`,
        { body: blockedWriteUpload },
      )
    ).status,
    404,
  );

  // Live workspace membership intersection: downgrade/revoke immediately restricts an existing key
  await paul.call(
    `/workspaces/${websiteId}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const editorKey = await editor.call(
    "/api-keys",
    {
      name: "Shared Agent",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [websiteId],
      currentPassword: password,
    },
    201,
  );
  assert.equal(
    (
      await bearer(editorKey.token, `/workspaces/${websiteId}/commands`, {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Editor write ok" },
        },
      })
    ).status,
    200,
  );
  // Downgrade to viewer -> write immediately blocked, read still works
  await paul.call(
    `/workspaces/${websiteId}/members/${editor.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );
  assert.equal(
    (
      await bearer(editorKey.token, `/workspaces/${websiteId}/commands`, {
        body: {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Blocked after downgrade" },
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (await bearer(editorKey.token, `/workspaces/${websiteId}/snapshot`)).body
      .role,
    "viewer",
  );
  // Revoke membership completely -> 404
  await paul.call(
    `/workspaces/${websiteId}/members/${editor.actor}`,
    undefined,
    200,
    "DELETE",
  );
  assert.equal(
    (await bearer(editorKey.token, `/workspaces/${websiteId}/snapshot`)).status,
    404,
  );

  // Soft-revoking Claude Agent invalidates key immediately while preserving history attribution
  await other.call(
    `/api-keys/${writeCreated.key.id}`,
    undefined,
    404,
    "DELETE",
  );
  await paul.call(`/api-keys/${writeCreated.key.id}`, undefined, 200, "DELETE");
  assert.equal((await bearer(writeCreated.token, "/me")).status, 401);
  const histAfterRevoke = await paul.call(
    `/workspaces/${websiteId}/items/${agentItemId}/history`,
  );
  assert.equal(histAfterRevoke[0].apiKeyName, "Claude Agent");

  // Throttled last_used_at: set on first use, stays unchanged within 5-minute window
  const firstUsed = (
    await db.query("SELECT last_used_at FROM api_keys WHERE id=$1", [
      readCreated.key.id,
    ])
  ).rows[0].last_used_at;
  assert.ok(firstUsed);
  await bearer(readCreated.token, "/me");
  const secondUsed = (
    await db.query("SELECT last_used_at FROM api_keys WHERE id=$1", [
      readCreated.key.id,
    ])
  ).rows[0].last_used_at;
  assert.equal(secondUsed, firstUsed);

  // Expired key is rejected
  await db.query(
    "UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id=$1",
    [readCreated.key.id],
  );
  assert.equal((await bearer(readCreated.token, "/me")).status, 401);
});

test("snapshot ETag / 304 conditional reads, ?root subtree filtering, active key cap, and password-reset key independence", async (t) => {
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
  const paul = await client("paul");
  const blogId = randomUUID(),
    postZ = randomUUID(),
    postA = randomUUID(),
    otherRoot = randomUUID(),
    grandchildZ = randomUUID(),
    grandchildB = randomUUID();

  // Create Blog branch (sorted by name) and an unrelated root with a cross-branch link.
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: randomUUID(),
    itemId: blogId,
    baseVersion: "0",
    data: { parentId: null, body: "Blog" },
  });
  await paul.call(paul.path + "/commands", {
    op: "setSort",
    mutationId: randomUUID(),
    itemId: blogId,
    baseVersion: "1",
    data: { mode: "name" },
  });
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: randomUUID(),
    itemId: postZ,
    baseVersion: "0",
    data: { parentId: blogId, body: "Zebra post" },
  });
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: randomUUID(),
    itemId: postA,
    baseVersion: "0",
    data: { parentId: blogId, body: "Alpha post" },
  });
  // Create two children under postA (which has childSort=null and inherits "name" from blogId)
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: randomUUID(),
    itemId: grandchildZ,
    baseVersion: "0",
    data: { parentId: postA, body: "Zeta comment", targetId: postZ },
  });
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: randomUUID(),
    itemId: grandchildB,
    baseVersion: "0",
    data: { parentId: postA, body: "Beta comment" },
  });
  await paul.call(paul.path + "/commands", {
    op: "create",
    mutationId: randomUUID(),
    itemId: otherRoot,
    baseVersion: "0",
    data: { parentId: null, body: "Private scratchpad", targetId: blogId },
  });
  // Link from inside Blog to outside Blog should be excluded from ?root=blogId links
  await paul.call(paul.path + "/commands", {
    op: "setLink",
    mutationId: randomUUID(),
    itemId: postA,
    baseVersion: "1",
    data: { targetId: otherRoot, present: true },
  });

  const { token } = await paul.call(
    "/api-keys",
    {
      name: "Website",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [paul.w],
      currentPassword: password,
    },
    201,
  );

  // Full snapshot ETag + Vary + 304 Not Modified
  const full1 = await fetch(origin + "/api/v1" + paul.path + "/snapshot", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(full1.status, 200);
  const fullEtag = full1.headers.get("etag")!;
  assert.ok(fullEtag);
  const vary = (full1.headers.get("vary") ?? "").toLowerCase();
  assert.match(vary, /\bauthorization\b/);
  assert.match(vary, /\bcookie\b/);
  const full304 = await fetch(origin + "/api/v1" + paul.path + "/snapshot", {
    headers: {
      Authorization: `Bearer ${token}`,
      "If-None-Match": fullEtag,
    },
  });
  assert.equal(full304.status, 304);
  assert.equal(await full304.text(), "");
  assert.equal(full304.headers.get("etag"), fullEtag);

  // 35 concurrent valid Bearer requests from one IP never trip the 30/min invalid-Bearer cap
  const burst = await Promise.all(
    Array.from({ length: 35 }, () =>
      fetch(origin + "/api/v1" + paul.path + "/snapshot", {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": fullEtag,
        },
      }),
    ),
  );
  assert.equal(
    burst.every((r) => r.status === 304),
    true,
  );

  // Subtree snapshot ?root=blogId returns only Blog + descendants in sorted name order
  const sub1 = await fetch(
    origin + "/api/v1" + paul.path + "/snapshot?root=" + blogId,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(sub1.status, 200);
  const subEtag = sub1.headers.get("etag")!;
  assert.notEqual(subEtag, fullEtag);
  const subData = await sub1.json();
  assert.deepEqual(
    subData.items.map((i: { body: string }) => i.body),
    ["Blog", "Alpha post", "Beta comment", "Zeta comment", "Zebra post"],
  );
  // Only internal subtree links survive (Zeta comment -> Zebra post), not outside links
  assert.deepEqual(subData.links, [{ sourceId: grandchildZ, targetId: postZ }]);

  // Nested subtree ?root=postA (childSort=null) still inherits "name" sort from ancestor blogId
  const nestedSub = await fetch(
    origin + "/api/v1" + paul.path + "/snapshot?root=" + postA,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(nestedSub.status, 200);
  const nestedData = await nestedSub.json();
  assert.deepEqual(
    nestedData.items.map((i: { body: string }) => i.body),
    ["Alpha post", "Beta comment", "Zeta comment"],
  );
  assert.deepEqual(nestedData.links, []);
  // Calling sortedTree with snapshot.items[0].parentId reconstructs the exact nested subtree hierarchy & inherited order.
  const nestedReconstructed = sortedTree(
    nestedData,
    (id: string) =>
      nestedData.attachments.find((f: { itemId: string }) => f.itemId === id)
        ?.originalName,
    nestedData.items[0]?.parentId ?? null,
  );
  assert.deepEqual(
    [...nestedReconstructed.visible.values()].map((i) => i.body),
    ["Alpha post", "Beta comment", "Zeta comment"],
  );
  assert.equal(nestedReconstructed.modes.get(postA), "name");

  const sub304 = await fetch(
    origin + "/api/v1" + paul.path + "/snapshot?root=" + blogId,
    {
      headers: { Authorization: `Bearer ${token}`, "If-None-Match": subEtag },
    },
  );
  assert.equal(sub304.status, 304);

  // Mutating workspace invalidates ETag
  await paul.call(paul.path + "/commands", {
    op: "setText",
    mutationId: randomUUID(),
    itemId: postA,
    baseVersion: "2",
    data: { body: "Alpha post updated" },
  });
  const subAfterEdit = await fetch(
    origin + "/api/v1" + paul.path + "/snapshot?root=" + blogId,
    {
      headers: { Authorization: `Bearer ${token}`, "If-None-Match": subEtag },
    },
  );
  assert.equal(subAfterEdit.status, 200);
  assert.notEqual(subAfterEdit.headers.get("etag"), subEtag);

  // Archiving the subtree root makes ?root=blogId return 404 even with the latest ETag
  const latestSubEtag = subAfterEdit.headers.get("etag")!;
  await paul.call(paul.path + "/commands", {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: blogId,
    baseVersion: "2",
    data: { archived: true },
  });
  const subArchived = await fetch(
    origin + "/api/v1" + paul.path + "/snapshot?root=" + blogId,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "If-None-Match": latestSubEtag,
      },
    },
  );
  assert.equal(subArchived.status, 404);

  // Password reset revokes browser session while keeping website API key active
  const reqRes = await fetch(origin + "/api/v1/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "paul" }),
  });
  const { requestId } = await reqRes.json();
  await drainPasswordResets();
  const code = /^Code: ([0-9a-f]{32})$/m.exec(messages[0])![1];
  const resetRes = await fetch(origin + "/api/v1/password-reset/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ requestId, code, password: "new paul pass 2027" }),
  });
  assert.equal(resetRes.status, 200);
  // Session revoked
  await paul.call("/me", undefined, 401);
  // Website API key still works!
  assert.equal(
    (
      await fetch(origin + "/api/v1/me", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status,
    200,
  );

  // Re-authenticate as other and verify active key cap (25) + revoke-all preserves already-expired keys
  const other = await client("other");
  const expiredCreated = await other.call(
    "/api-keys",
    {
      name: "Already Expired",
      scope: "read",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );
  await db.query(
    "UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id=$1",
    [expiredCreated.key.id],
  );
  for (let i = 0; i < MAX_ACTIVE_API_KEYS; i++) {
    await other.call(
      "/api-keys",
      {
        name: `Key ${i}`,
        scope: "read",
        allWorkspaces: true,
        currentPassword: password,
      },
      201,
    );
  }
  assert.equal(
    (
      await other.call(
        "/api-keys",
        {
          name: "Key over limit",
          scope: "read",
          allWorkspaces: true,
          currentPassword: password,
        },
        422,
      )
    ).code,
    "api_key_limit",
  );
  const revokedAll = await other.call("/api-keys/revoke-all", {});
  assert.equal(revokedAll.revokedCount, MAX_ACTIVE_API_KEYS);
  const expiredRow = (
    await db.query("SELECT revoked_at FROM api_keys WHERE id=$1", [
      expiredCreated.key.id,
    ])
  ).rows[0];
  assert.equal(expiredRow.revoked_at, null);
  // Cap is freed after revoke-all
  await other.call(
    "/api-keys",
    {
      name: "Fresh key",
      scope: "read",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );

  // Editor downgraded to viewer cannot rotate a workspace write key (returns 409 scope_unavailable without revoking the key), then succeeds once restored to editor!
  const editor = await client("editor");
  await other.call(
    `${other.path}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const editorWriteKey = await editor.call(
    "/api-keys",
    {
      name: "Editor Scoped Write Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [other.w],
      currentPassword: password,
    },
    201,
  );
  await other.call(
    `${other.path}/members/${editor.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );
  const downgradedRotateErr = await editor.call(
    `/api-keys/${editorWriteKey.key.id}/rotate`,
    { currentPassword: password },
    409,
  );
  assert.equal(downgradedRotateErr.code, "scope_unavailable");
  assert.equal(
    (
      await db.query<{ revoked_at: string | null }>(
        "SELECT revoked_at FROM api_keys WHERE id = $1",
        [editorWriteKey.key.id],
      )
    ).rows[0].revoked_at,
    null,
  );
  await other.call(
    `${other.path}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const restoredRotated = await editor.call(
    `/api-keys/${editorWriteKey.key.id}/rotate`,
    { currentPassword: password },
    201,
  );
  assert.equal(restoredRotated.revokedKeyId, editorWriteKey.key.id);

  // Invalid Bearer rate limit triggers 429 with Retry-After after 30 failures
  for (let i = 0; i < 30; i++) {
    const fail = await fetch(origin + "/api/v1/me", {
      headers: { Authorization: "Bearer cms_k1_deadbeef_" + "a".repeat(43) },
    });
    assert.equal(fail.status, 401);
  }
  const throttled = await fetch(origin + "/api/v1/me", {
    headers: { Authorization: "Bearer cms_k1_deadbeef_" + "a".repeat(43) },
  });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) >= 1);
  assert.equal((await throttled.json()).code, "rate_limited");
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int n FROM api_keys WHERE account_id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())",
        [other.actor],
      )
    ).rows[0].n,
    1,
  );
});
