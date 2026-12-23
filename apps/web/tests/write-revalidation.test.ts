import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type pg from "pg";
import { fixture } from "./fixture.ts";
import type { SmsConfig } from "../server/sms.ts";
import type { Plan, TransferStatus } from "@cms/core/model";

const sampleSmsConfig: SmsConfig = {
  accountSid: "AC" + "1".repeat(32),
  username: "AC" + "1".repeat(32),
  password: "secret-auth-token",
  from: "+15551234567",
  to: "+15557654321",
};

async function holdWorkspaceWriteLock(pool: pg.Pool, workspaceId: string) {
  const locker = await pool.connect();
  await locker.query("BEGIN");
  await locker.query(
    "SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE",
    [workspaceId],
  );
  const pidRow = await locker.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  const holderPid = pidRow.rows[0].pid;

  async function waitForBlockedWriter() {
    for (let i = 0; i < 150; i++) {
      const waiting = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND $1 = ANY(pg_blocking_pids(pid))",
        [holderPid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for writer to block on workspace lock");
  }

  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await locker.query("COMMIT").catch(() => {});
    locker.release();
  }

  return { waitForBlockedWriter, release };
}

async function holdAdvisoryWriteLock(pool: pg.Pool, key: string) {
  const locker = await pool.connect();
  await locker.query("BEGIN");
  await locker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    key,
  ]);
  const pidRow = await locker.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  const holderPid = pidRow.rows[0].pid;

  async function waitForBlockedWriter() {
    for (let i = 0; i < 150; i++) {
      const waiting = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND $1 = ANY(pg_blocking_pids(pid))",
        [holderPid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for writer to block on advisory lock");
  }

  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await locker.query("COMMIT").catch(() => {});
    locker.release();
  }

  return { waitForBlockedWriter, release };
}

test("queued content writes and delayed attachment uploads revalidate API keys and browser sessions under the workspace lock against revocation, rotation, bulk revoke, password reset, and DB clock expiry", async (t) => {
  const smsMessages: string[] = [];
  const { origin, db, client, password, drainPasswordResets } = await fixture(
    t,
    {
      passwordReset: {
        readConfig: () => sampleSmsConfig,
        send: async (msg) => {
          smsMessages.push(msg);
        },
      },
    },
  );
  const paul = await client("paul");
  const w = paul.w;

  const seedId = randomUUID();
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: seedId,
    baseVersion: "0",
    data: { parentId: null, body: "Initial note" },
  });

  const snapshotState = async () => {
    const snap = (await paul.call(`${paul.path}/snapshot`)) as {
      revision: string;
      items: { id: string; version: string; body: string }[];
      attachments: { id: string }[];
    };
    const receipts = (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n;
    const revisions = (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM item_revisions WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n;
    return { snap, receipts, revisions };
  };

  // --- 1. Single-key revocation while a Bearer single-command write waits on the workspace lock ---
  const key1 = await paul.call(
    "/api-keys",
    {
      name: "Queued Single Write Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );
  const before1 = await snapshotState();
  const mut1 = randomUUID();
  const lock1 = await holdWorkspaceWriteLock(db, w);
  t.after(() => lock1.release());

  const pendingWrite1 = fetch(`${origin}/api/v1/workspaces/${w}/commands`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key1.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      op: "setText",
      mutationId: mut1,
      itemId: seedId,
      baseVersion: "1",
      data: { body: "Should not commit after revoke" },
    }),
  });
  await lock1.waitForBlockedWriter();
  await paul.call(`/api-keys/${key1.key.id}`, undefined, 200, "DELETE");
  await lock1.release();

  const res1 = await pendingWrite1;
  assert.equal(res1.status, 401);
  assert.equal(((await res1.json()) as { code: string }).code, "invalid_token");
  assert.deepEqual(await snapshotState(), before1);

  // --- 2. Key rotation while a Bearer batch write waits on the workspace lock (plus replacement key succeeds!) ---
  const key2 = await paul.call(
    "/api-keys",
    {
      name: "Queued Batch Rotate Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );
  const before2 = await snapshotState();
  const batchId2 = randomUUID();
  const mut2 = randomUUID();
  const lock2 = await holdWorkspaceWriteLock(db, w);
  t.after(() => lock2.release());

  const pendingBatch2 = fetch(
    `${origin}/api/v1/workspaces/${w}/commands/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key2.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId: batchId2,
        commands: [
          {
            op: "setText",
            mutationId: mut2,
            itemId: seedId,
            baseVersion: "1",
            data: { body: "Should not commit after rotation" },
          },
        ],
      }),
    },
  );
  await lock2.waitForBlockedWriter();

  // Rotation commits immediately without deadlocking against workspaces FOR NO KEY UPDATE!
  const rotated2 = await paul.call(
    `/api-keys/${key2.key.id}/rotate`,
    { currentPassword: password },
    201,
  );
  await lock2.release();

  const res2 = await pendingBatch2;
  assert.equal(res2.status, 401);
  assert.equal(((await res2.json()) as { code: string }).code, "invalid_token");
  assert.deepEqual(await snapshotState(), before2);

  // Fresh batch request using the replacement key succeeds with the same uncommitted batchId & mutationId!
  const replacementRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/commands/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rotated2.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId: batchId2,
        commands: [
          {
            op: "setText",
            mutationId: mut2,
            itemId: seedId,
            baseVersion: "1",
            data: { body: "Committed by replacement key" },
          },
        ],
      }),
    },
  );
  assert.equal(replacementRes.status, 200);
  assert.equal(
    (await paul.call(`${paul.path}/items/${seedId}`)).body,
    "Committed by replacement key",
  );

  // --- 3. Bulk revocation (POST /api-keys/revoke-all) during a delayed Bearer attachment upload ---
  const before3 = await snapshotState();
  const uploadMut3 = randomUUID();
  const lock3 = await holdWorkspaceWriteLock(db, w);
  t.after(() => lock3.release());

  const form3 = new FormData();
  form3.set("mutationId", uploadMut3);
  form3.set("baseVersion", "2");
  form3.set(
    "file",
    new Blob(["delayed bearer upload"], { type: "text/plain" }),
    "agent.txt",
  );
  const pendingUpload3 = fetch(
    `${origin}/api/v1/workspaces/${w}/items/${seedId}/attachments`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${rotated2.token}` },
      body: form3,
    },
  );
  await lock3.waitForBlockedWriter();
  await paul.call("/api-keys/revoke-all", {});
  await lock3.release();

  const res3 = await pendingUpload3;
  assert.equal(res3.status, 401);
  assert.equal(((await res3.json()) as { code: string }).code, "invalid_token");
  assert.deepEqual(await snapshotState(), before3);

  // --- 4. Database clock (clock_timestamp()) key expiry while waiting on the workspace lock ---
  const expiringKey = await paul.call(
    "/api-keys",
    {
      name: "Expiring Under Lock Key",
      scope: "write",
      allWorkspaces: true,
      expiresInDays: 1,
      currentPassword: password,
    },
    201,
  );
  const before4 = await snapshotState();
  const lock4 = await holdWorkspaceWriteLock(db, w);
  t.after(() => lock4.release());

  const pendingExpiring = fetch(`${origin}/api/v1/workspaces/${w}/commands`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${expiringKey.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      op: "setText",
      mutationId: randomUUID(),
      itemId: seedId,
      baseVersion: "2",
      data: { body: "Expired while waiting" },
    }),
  });
  await lock4.waitForBlockedWriter();
  await db.query(
    "UPDATE api_keys SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    [expiringKey.key.id],
  );
  await lock4.release();

  const res4 = await pendingExpiring;
  assert.equal(res4.status, 401);
  assert.equal(((await res4.json()) as { code: string }).code, "invalid_token");
  assert.deepEqual(await snapshotState(), before4);

  // --- 5. Password reset with revokeApiKeys: true while BOTH a Bearer batch write AND a browser-session attachment upload wait on the workspace lock ---
  const editor = await client("editor");
  const ew = editor.w;
  const editorItemId = randomUUID();
  await editor.call(`${editor.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: editorItemId,
    baseVersion: "0",
    data: { parentId: null, body: "Editor note" },
  });
  const editorKey = await editor.call(
    "/api-keys",
    {
      name: "Editor Reset Revoked Key",
      scope: "write",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );
  // Capture a separate live browser session cookie for editor to submit a delayed upload!
  const loginRes = await fetch(`${origin}/api/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "editor", password }),
  });
  assert.equal(loginRes.status, 200);
  const editorBrowserCookie = loginRes.headers.get("set-cookie")!.split(";")[0];

  const reqReset = await fetch(`${origin}/api/v1/password-reset/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "editor" }),
  });
  const { requestId } = (await reqReset.json()) as { requestId: string };
  await drainPasswordResets();
  const resetCode = /^Code: ([0-9a-f]{32})$/m.exec(smsMessages[0])![1];

  const editorReceiptsBefore = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
      [ew],
    )
  ).rows[0].n;
  const editorRevBefore = (
    await db.query<{ revision: string }>(
      "SELECT revision FROM workspaces WHERE id = $1",
      [ew],
    )
  ).rows[0].revision;

  const lock5 = await holdWorkspaceWriteLock(db, ew);
  t.after(() => lock5.release());

  const pendingEditorBatch = fetch(
    `${origin}/api/v1/workspaces/${ew}/commands/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${editorKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId: randomUUID(),
        commands: [
          {
            op: "setText",
            mutationId: randomUUID(),
            itemId: editorItemId,
            baseVersion: "1",
            data: { body: "Blocked by password reset key revocation" },
          },
        ],
      }),
    },
  );
  const form5 = new FormData();
  form5.set("mutationId", randomUUID());
  form5.set("baseVersion", "1");
  form5.set(
    "file",
    new Blob(["delayed session upload"], { type: "text/plain" }),
    "session.txt",
  );
  const pendingEditorSessionUpload = fetch(
    `${origin}/api/v1/workspaces/${ew}/items/${editorItemId}/attachments`,
    {
      method: "POST",
      headers: {
        cookie: editorBrowserCookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: form5,
    },
  );
  await lock5.waitForBlockedWriter();

  const completeResetRes = await fetch(
    `${origin}/api/v1/password-reset/complete`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({
        requestId,
        code: resetCode,
        password: "editor-recovered-2027!",
        revokeApiKeys: true,
      }),
    },
  );
  assert.equal(completeResetRes.status, 200);
  await lock5.release();

  const [batchOut, uploadOut] = await Promise.all([
    pendingEditorBatch,
    pendingEditorSessionUpload,
  ]);
  assert.equal(batchOut.status, 401);
  assert.equal(
    ((await batchOut.json()) as { code: string }).code,
    "invalid_token",
  );
  assert.equal(uploadOut.status, 401);
  assert.equal(
    ((await uploadOut.json()) as { code: string }).code,
    "unauthenticated",
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
        [ew],
      )
    ).rows[0].n,
    editorReceiptsBefore,
  );
  assert.equal(
    (
      await db.query<{ revision: string }>(
        "SELECT revision FROM workspaces WHERE id = $1",
        [ew],
      )
    ).rows[0].revision,
    editorRevBefore,
  );
});

test("malformed version strings in batch baseVersion, restoreText.fromVersion, and setSort.reset[].version return indexed 422 invalid_request without persisting changes", async (t) => {
  const { db, client } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const parentId = randomUUID();
  const childId = randomUUID();
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: parentId,
        baseVersion: "0",
        data: { parentId: null, body: "Parent v1" },
      },
      {
        op: "setText",
        mutationId: randomUUID(),
        itemId: parentId,
        baseVersion: "1",
        data: { body: "Parent v2" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: childId,
        baseVersion: "0",
        data: { parentId, body: "Child v1" },
      },
      {
        op: "setSort",
        mutationId: randomUUID(),
        itemId: childId,
        baseVersion: "1",
        data: { mode: "name" },
      },
    ],
  });

  const beforeSnap = await paul.call(`${paul.path}/snapshot`);
  const beforeReceipts = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
      [w],
    )
  ).rows[0].n;

  const batchId = randomUUID();
  const mut0 = randomUUID();
  const mut1 = randomUUID();
  const mut2 = randomUUID();

  // 1. Malformed non-numeric and overflow baseVersion on commandIndex 1 -> 422 invalid_request (never 500)
  for (const badVer of ["unknown", "", "-2", "9223372036854775808"]) {
    const err = await paul.call(
      `${paul.path}/commands/batch`,
      {
        batchId,
        commands: [
          {
            op: "setText",
            mutationId: mut0,
            itemId: parentId,
            baseVersion: "2",
            data: { body: "Valid first cmd" },
          },
          {
            op: "setText",
            mutationId: mut1,
            itemId: childId,
            baseVersion: badVer,
            data: { body: "Malformed baseVersion" },
          },
        ],
      },
      422,
    );
    assert.equal(err.code, "invalid_request");
    assert.equal(err.commandIndex, 1);
    assert.equal(err.mutationId, mut1);
  }

  // 2. Malformed restoreText.data.fromVersion on commandIndex 1 -> 422 invalid_request
  const badFromErr = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId,
      commands: [
        {
          op: "setText",
          mutationId: mut0,
          itemId: childId,
          baseVersion: "2",
          data: { body: "Valid first cmd" },
        },
        {
          op: "restoreText",
          mutationId: mut1,
          itemId: parentId,
          baseVersion: "2",
          data: { fromVersion: "not-a-bigint" },
        },
      ],
    },
    422,
  );
  assert.equal(badFromErr.code, "invalid_request");
  assert.equal(badFromErr.commandIndex, 1);
  assert.equal(badFromErr.mutationId, mut1);

  // 3. Malformed setSort.data.reset[].version on commandIndex 2 -> 422 invalid_request
  const badResetErr = await paul.call(
    `${paul.path}/commands/batch`,
    {
      batchId,
      commands: [
        {
          op: "setText",
          mutationId: mut0,
          itemId: childId,
          baseVersion: "2",
          data: { body: "Child v3" },
        },
        {
          op: "restoreText",
          mutationId: mut1,
          itemId: parentId,
          baseVersion: "2",
          data: { fromVersion: "1" },
        },
        {
          op: "setSort",
          mutationId: mut2,
          itemId: parentId,
          baseVersion: "3",
          data: {
            mode: "name",
            reset: [{ id: childId, version: "malformed-reset-ver" }],
          },
        },
      ],
    },
    422,
  );
  assert.equal(badResetErr.code, "invalid_request");
  assert.equal(badResetErr.commandIndex, 2);
  assert.equal(badResetErr.mutationId, mut2);

  // Verify zero persisted changes or receipts from any of the rejected batches!
  assert.deepEqual(await paul.call(`${paul.path}/snapshot`), beforeSnap);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n,
    beforeReceipts,
  );

  // 4. Corrected batch reusing the exact same batchId and mutationIds succeeds!
  const okBatch = await paul.call(`${paul.path}/commands/batch`, {
    batchId,
    commands: [
      {
        op: "setText",
        mutationId: mut0,
        itemId: childId,
        baseVersion: "2",
        data: { body: "Child v3" },
      },
      {
        op: "restoreText",
        mutationId: mut1,
        itemId: parentId,
        baseVersion: "2",
        data: { fromVersion: "1" },
      },
      {
        op: "setSort",
        mutationId: mut2,
        itemId: parentId,
        baseVersion: "3",
        data: {
          mode: "name",
          reset: [{ id: childId, version: "3" }],
        },
      },
    ],
  });
  assert.equal(okBatch.changed, true);
  assert.equal(
    (await paul.call(`${paul.path}/items/${parentId}`)).body,
    "Parent v1",
  );
  assert.equal(
    (await paul.call(`${paul.path}/items/${childId}`)).childSort,
    null,
  );
});

test("portable transfer commits, new-workspace imports, guest merges, and transfer archive undo revalidate browser sessions under the workspace or advisory lock while preserving authorized retry and receipt recovery", async (t) => {
  const smsMessages: string[] = [];
  const { origin, db, client, password, drainPasswordResets } = await fixture(
    t,
    {
      passwordReset: {
        readConfig: () => sampleSmsConfig,
        send: async (msg) => {
          smsMessages.push(msg);
        },
      },
    },
  );
  const paul = await client("paul");
  const w = paul.w;

  const loginSession = async (username: string, pwd: string) => {
    const loginRes = await fetch(`${origin}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username, password: pwd }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
    const sessRes = await fetch(`${origin}/api/v1/sessions`, {
      headers: { cookie, "X-CMS": "1" },
    });
    assert.equal(sessRes.status, 200);
    const sessions = (await sessRes.json()) as {
      id: string;
      current: boolean;
    }[];
    const currentKey = sessions.find((s) => s.current)!.id;
    return { cookie, sessionKey: currentKey };
  };

  const pollTransfer = async (
    c: Awaited<ReturnType<typeof client>>,
    path: string,
    expected = "ready",
  ): Promise<TransferStatus> => {
    for (let i = 0; i < 400; i++) {
      const s = (await c.call(path)) as TransferStatus;
      if (!["queued", "working"].includes(s.status)) {
        assert.equal(s.status, expected);
        return s;
      }
      await wait(30);
    }
    throw new Error("Timed out waiting for transfer job");
  };

  // Seed one item and export a ZIP archive from paul's workspace.
  const sourceItemId = randomUUID();
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: sourceItemId,
    baseVersion: "0",
    data: { parentId: null, body: "Portable security note" },
  });

  const exportPath = `/transfers/${randomUUID()}`;
  await paul.call(`${exportPath}/export`, {
    scope: "workspace",
    workspace: w,
  });
  await pollTransfer(paul, exportPath);
  const zipBytes = await paul.binary(`${exportPath}/download`);

  // --- 1. Prepared ZIP import into existing workspace revoked while waiting on workspaces FOR NO KEY UPDATE ---
  const impExistingId = randomUUID();
  const impExistingPath = `/transfers/${impExistingId}`;
  const impForm1 = new FormData();
  impForm1.set("file", new Blob([new Uint8Array(zipBytes)]), "backup.zip");
  await paul.call(`${impExistingPath}/import`, impForm1);
  await pollTransfer(paul, impExistingPath);
  const impExistingPlan = (await paul.call(`${impExistingPath}/plan`, {
    selections: [
      {
        workspace: w,
        source: "w01",
        parent: null,
        root: null,
        keepHidden: true,
      },
    ],
  })) as Plan;

  const paulBeforeSnap = (await paul.call(`${paul.path}/snapshot`)) as {
    revision: string;
    items: { id: string; body: string }[];
  };
  const paulImportSession = await loginSession("paul", password);

  const lockExisting = await holdWorkspaceWriteLock(db, w);
  t.after(() => lockExisting.release());

  const pendingImportCommit = fetch(
    `${origin}/api/v1${impExistingPath}/commit`,
    {
      method: "POST",
      headers: {
        cookie: paulImportSession.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
      },
      body: JSON.stringify({
        planId: impExistingPlan.id,
        operation: impExistingPlan.operation,
        acceptShared: false,
        anotherCopy: false,
      }),
    },
  );
  await lockExisting.waitForBlockedWriter();
  await paul.call(
    `/sessions/${paulImportSession.sessionKey}`,
    undefined,
    200,
    "DELETE",
  );
  await lockExisting.release();

  const impRevokedRes = await pendingImportCommit;
  assert.equal(impRevokedRes.status, 401);
  assert.equal(
    ((await impRevokedRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  assert.deepEqual(await paul.call(`${paul.path}/snapshot`), paulBeforeSnap);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM transfer_receipts WHERE actor = $1 AND job = $2",
        [paul.actor, impExistingId],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    ((await paul.call(impExistingPath)) as TransferStatus).status,
    "ready",
  );

  // --- 2. Prepared ZIP import creating a new workspace (workspace: null) revoked while waiting on advisory lock ---
  const impNewWsId = randomUUID();
  const impNewWsPath = `/transfers/${impNewWsId}`;
  const impForm2 = new FormData();
  impForm2.set("file", new Blob([new Uint8Array(zipBytes)]), "backup-new.zip");
  await paul.call(`${impNewWsPath}/import`, impForm2);
  await pollTransfer(paul, impNewWsPath);
  const impNewWsPlan = (await paul.call(`${impNewWsPath}/plan`, {
    selections: [
      {
        workspace: null,
        source: "w01",
        parent: null,
        root: null,
        keepHidden: true,
      },
    ],
  })) as Plan;
  const newWsDigest = (
    await db.query<{ digest: string }>(
      "SELECT digest FROM transfer_jobs WHERE actor = $1 AND id = $2",
      [paul.actor, impNewWsId],
    )
  ).rows[0].digest;
  const workspacesBeforeNew = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM workspaces WHERE owner_id = $1",
      [paul.actor],
    )
  ).rows[0].n;

  const paulNewWsSession = await loginSession("paul", password);
  const lockNewWs = await holdAdvisoryWriteLock(db, paul.actor + newWsDigest);
  t.after(() => lockNewWs.release());

  const pendingNewWsCommit = fetch(`${origin}/api/v1${impNewWsPath}/commit`, {
    method: "POST",
    headers: {
      cookie: paulNewWsSession.cookie,
      "Content-Type": "application/json",
      "X-CMS": "1",
      "X-Expected-Account-Id": paul.actor,
    },
    body: JSON.stringify({
      planId: impNewWsPlan.id,
      operation: impNewWsPlan.operation,
      acceptShared: false,
      anotherCopy: false,
    }),
  });
  await lockNewWs.waitForBlockedWriter();
  await paul.call(
    `/sessions/${paulNewWsSession.sessionKey}`,
    undefined,
    200,
    "DELETE",
  );
  await lockNewWs.release();

  const newWsRevokedRes = await pendingNewWsCommit;
  assert.equal(newWsRevokedRes.status, 401);
  assert.equal(
    ((await newWsRevokedRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM workspaces WHERE owner_id = $1",
        [paul.actor],
      )
    ).rows[0].n,
    workspacesBeforeNew,
  );
  // Authorized retry from paul's primary session creates the new workspace cleanly.
  const newWsCommitted = (await paul.call(`${impNewWsPath}/commit`, {
    planId: impNewWsPlan.id,
    operation: impNewWsPlan.operation,
    acceptShared: false,
    anotherCopy: true,
  })) as { workspace: string; roots: string[] };
  assert.equal(newWsCommitted.roots.length, 1);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM workspaces WHERE owner_id = $1",
        [paul.actor],
      )
    ).rows[0].n,
    workspacesBeforeNew + 1,
  );

  // --- 3. Confirmed guest merge invalidated by SMS password reset while waiting on workspaces FOR NO KEY UPDATE ---
  const editor = await client("editor");
  const ew = editor.w;
  const editorPreReset = await loginSession("editor", password);
  const editorSnapBefore = (await editor.call(`${editor.path}/snapshot`)) as {
    revision: string;
    items: { id: string; body: string }[];
  };

  const guestSecret = randomBytes(32).toString("hex");
  const guestJobId = randomUUID();
  const guestNow = "2027-01-01T00:00:00.000Z";
  const guestWire = new Blob(
    [
      JSON.stringify({
        secret: guestSecret,
        target: {
          workspace: ew,
          revision: editorSnapBefore.revision,
          parent: null,
          shared: false,
        },
        hashes: {},
        forest: [
          {
            ref: "w01",
            name: "Temporary",
            revision: "1",
            roots: [{ ref: "n01", hiddenByAncestor: false }],
            nodes: [
              {
                ref: "n01",
                body: "Guest note preserved across revoked session",
                parent: null,
                order: "1",
                archived: false,
                numberValue: null,
                dateValue: null,
                taskStatus: null,
                dueOn: null,
                completedAt: null,
                createdAt: guestNow,
                updatedAt: guestNow,
                outgoing: [],
                unresolved: [],
                extensions: {},
                attachments: [],
              },
            ],
          },
        ],
      }),
    ],
    { type: "application/octet-stream" },
  );
  const regGuestRes = await fetch(`${origin}/api/v1/guest/${guestJobId}`, {
    method: "POST",
    headers: {
      cookie: editorPreReset.cookie,
      "X-CMS": "1",
      "X-Expected-Account-Id": editor.actor,
    },
    body: guestWire,
  });
  assert.equal(regGuestRes.status, 200);
  const guestPlan = (await regGuestRes.json()) as {
    planId: string;
    operation: string;
    status: string;
  };
  assert.equal(guestPlan.status, "ready");

  const reqReset = await fetch(`${origin}/api/v1/password-reset/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "editor" }),
  });
  const { requestId } = (await reqReset.json()) as { requestId: string };
  await drainPasswordResets();
  const resetCode = /^Code: ([0-9a-f]{32})$/m.exec(
    smsMessages[smsMessages.length - 1],
  )![1];

  const lockGuest = await holdWorkspaceWriteLock(db, ew);
  t.after(() => lockGuest.release());

  const pendingGuestCommit = fetch(
    `${origin}/api/v1/transfers/${guestJobId}/commit`,
    {
      method: "POST",
      headers: {
        cookie: editorPreReset.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: JSON.stringify({
        planId: guestPlan.planId,
        operation: guestPlan.operation,
        acceptShared: false,
        anotherCopy: false,
      }),
    },
  );
  await lockGuest.waitForBlockedWriter();

  const newEditorPassword = "editor-reset-guest-2027!";
  const resetRes = await fetch(`${origin}/api/v1/password-reset/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({
      requestId,
      code: resetCode,
      password: newEditorPassword,
    }),
  });
  assert.equal(resetRes.status, 200);
  await lockGuest.release();

  const revokedGuestRes = await pendingGuestCommit;
  assert.equal(revokedGuestRes.status, 401);
  assert.equal(
    ((await revokedGuestRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  // Single-use guest secret was NOT consumed and job remains ready for authorized retry!
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM guest_claims WHERE secret_digest = $1",
        [createHash("sha256").update(guestSecret).digest("hex")],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await db.query<{ status: string }>(
        "SELECT status FROM transfer_jobs WHERE actor = $1 AND id = $2",
        [editor.actor, guestJobId],
      )
    ).rows[0].status,
    "ready",
  );

  // --- 4. Fresh authorized session retries guest merge (commits once) and replays receipt without duplicating ---
  const editorPostReset = await loginSession("editor", newEditorPassword);
  const retryGuestRes = await fetch(
    `${origin}/api/v1/transfers/${guestJobId}/commit`,
    {
      method: "POST",
      headers: {
        cookie: editorPostReset.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: JSON.stringify({
        planId: guestPlan.planId,
        operation: guestPlan.operation,
        acceptShared: false,
        anotherCopy: false,
      }),
    },
  );
  assert.equal(retryGuestRes.status, 200);
  const guestReceipt = (await retryGuestRes.json()) as {
    workspace: string;
    operation: string;
    roots: string[];
    revision: string;
  };
  assert.equal(guestReceipt.roots.length, 1);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM guest_claims WHERE secret_digest = $1",
        [createHash("sha256").update(guestSecret).digest("hex")],
      )
    ).rows[0].n,
    1,
  );

  // Lost-response replay from the authorized session returns the prior receipt without duplicating items.
  const replayGuestRes = await fetch(
    `${origin}/api/v1/transfers/${guestJobId}/commit`,
    {
      method: "POST",
      headers: {
        cookie: editorPostReset.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: JSON.stringify({
        planId: guestPlan.planId,
        operation: guestPlan.operation,
        acceptShared: false,
        anotherCopy: false,
      }),
    },
  );
  assert.equal(replayGuestRes.status, 200);
  assert.deepEqual(await replayGuestRes.json(), {
    ...guestReceipt,
    undone: false,
  });
  const editorSnapAfterRes = await fetch(
    `${origin}/api/v1/workspaces/${ew}/snapshot`,
    {
      headers: { cookie: editorPostReset.cookie, "X-CMS": "1" },
    },
  );
  assert.equal(
    (
      (await editorSnapAfterRes.json()) as {
        items: { id: string }[];
      }
    ).items.length,
    editorSnapBefore.items.length + 1,
  );

  // A live session that passes middleware and gets revoked while waiting on the workspace lock cannot read or replay the prior receipt either!
  const editorReplayRevoke = await loginSession("editor", newEditorPassword);
  const lockReplay = await holdWorkspaceWriteLock(db, ew);
  t.after(() => lockReplay.release());
  const pendingRevokedReplay = fetch(
    `${origin}/api/v1/transfers/${guestJobId}/commit`,
    {
      method: "POST",
      headers: {
        cookie: editorReplayRevoke.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: JSON.stringify({
        planId: guestPlan.planId,
        operation: guestPlan.operation,
        acceptShared: false,
        anotherCopy: false,
      }),
    },
  );
  await lockReplay.waitForBlockedWriter();
  const delReplaySessRes = await fetch(
    `${origin}/api/v1/sessions/${editorReplayRevoke.sessionKey}`,
    {
      method: "DELETE",
      headers: {
        cookie: editorPostReset.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
    },
  );
  assert.equal(delReplaySessRes.status, 200);
  await lockReplay.release();
  const revokedReplayRes = await pendingRevokedReplay;
  assert.equal(revokedReplayRes.status, 401);

  // --- 5. Authorized existing-workspace import retry + transfer undo (/archive) revoked under lock + authorized undo retry ---
  const impCommitted = (await paul.call(`${impExistingPath}/commit`, {
    planId: impExistingPlan.id,
    operation: impExistingPlan.operation,
    acceptShared: false,
    anotherCopy: true,
  })) as { roots: string[]; revision: string };
  assert.equal(impCommitted.roots.length, 1);
  const importedRootId = impCommitted.roots[0];

  const paulUndoSession = await loginSession("paul", password);
  const lockUndo = await holdWorkspaceWriteLock(db, w);
  t.after(() => lockUndo.release());

  const pendingUndo = fetch(`${origin}/api/v1${impExistingPath}/archive`, {
    method: "POST",
    headers: {
      cookie: paulUndoSession.cookie,
      "Content-Type": "application/json",
      "X-CMS": "1",
      "X-Expected-Account-Id": paul.actor,
    },
    body: JSON.stringify({ operation: impExistingPlan.operation }),
  });
  await lockUndo.waitForBlockedWriter();
  await paul.call(
    `/sessions/${paulUndoSession.sessionKey}`,
    undefined,
    200,
    "DELETE",
  );
  await lockUndo.release();

  const revokedUndoRes = await pendingUndo;
  assert.equal(revokedUndoRes.status, 401);
  assert.equal(
    ((await revokedUndoRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  // Imported root remains active and transfer_receipts.undone_at remains NULL (still eligible for undo)!
  const snapBeforeAuthorizedUndo = (await paul.call(
    `${paul.path}/snapshot`,
  )) as { items: { id: string }[] };
  assert.ok(
    snapBeforeAuthorizedUndo.items.some((i) => i.id === importedRootId),
  );
  assert.equal(
    (
      await db.query<{ undone_at: string | null }>(
        "SELECT undone_at FROM transfer_receipts WHERE actor = $1 AND job = $2",
        [paul.actor, impExistingId],
      )
    ).rows[0].undone_at,
    null,
  );

  // Authorized session retries /archive and succeeds once!
  await paul.call(`${impExistingPath}/archive`, {
    operation: impExistingPlan.operation,
  });
  const snapAfterAuthorizedUndo = (await paul.call(
    `${paul.path}/snapshot`,
  )) as { items: { id: string }[] };
  assert.ok(
    !snapAfterAuthorizedUndo.items.some((i) => i.id === importedRootId),
  );
  assert.notEqual(
    (
      await db.query<{ undone_at: string | null }>(
        "SELECT undone_at FROM transfer_receipts WHERE actor = $1 AND job = $2",
        [paul.actor, impExistingId],
      )
    ).rows[0].undone_at,
    null,
  );
});

async function holdItemWriteLock(pool: pg.Pool, itemId: string) {
  const locker = await pool.connect();
  await locker.query("BEGIN");
  await locker.query("SELECT id FROM items WHERE id = $1 FOR NO KEY UPDATE", [
    itemId,
  ]);
  const pidRow = await locker.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  const holderPid = pidRow.rows[0].pid;

  async function waitForBlockedWriter() {
    for (let i = 0; i < 150; i++) {
      const waiting = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND $1 = ANY(pg_blocking_pids(pid))",
        [holderPid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for writer to block on item row lock");
  }

  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await locker.query("COMMIT").catch(() => {});
    locker.release();
  }

  return { waitForBlockedWriter, release };
}

test("credentials that pass initial workspace-lock authorization but expire against clock_timestamp() during batch or guest-transfer execution roll back completely and succeed once on replacement retry", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const itemA = randomUUID();
  const itemB = randomUUID();
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: itemA,
        baseVersion: "0",
        data: { parentId: null, body: "Item A initial" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: itemB,
        baseVersion: "0",
        data: { parentId: null, body: "Item B initial" },
      },
    ],
  });

  // --- 1. API key passes initial assertLiveWriteCredential and executes command 0, then expires while command 1 is in progress ---
  const shortKey = await paul.call(
    "/api-keys",
    {
      name: "Mid-Batch Expiring Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      expiresInDays: 1,
      currentPassword: password,
    },
    201,
  );
  const beforeSnap = await paul.call(`${paul.path}/snapshot`);
  const beforeReceipts = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
      [w],
    )
  ).rows[0].n;

  // Hold itemB's row lock (NOT workspaces!) so the batch acquires workspaces FOR NO KEY UPDATE,
  // PASSES initial assertLiveWriteCredential(), executes command 0 on itemA, and then blocks on itemB!
  const itemBLock = await holdItemWriteLock(db, itemB);
  await db.query(
    "UPDATE api_keys SET expires_at = clock_timestamp() + interval '600 milliseconds' WHERE id = $1",
    [shortKey.key.id],
  );

  const batchId = randomUUID();
  const mutA = randomUUID();
  const mutB = randomUUID();
  let pendingMidBatch!: Promise<Response>;
  try {
    pendingMidBatch = fetch(`${origin}/api/v1/workspaces/${w}/commands/batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${shortKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId,
        commands: [
          {
            op: "setText",
            mutationId: mutA,
            itemId: itemA,
            baseVersion: "1",
            data: { body: "Item A updated before mid-batch expiry" },
          },
          {
            op: "setText",
            mutationId: mutB,
            itemId: itemB,
            baseVersion: "1",
            data: { body: "Item B updated after mid-batch expiry" },
          },
        ],
      }),
    });
    // Reaching itemB's row lock proves initial assertLiveWriteCredential() succeeded AND command 0 already ran!
    await itemBLock.waitForBlockedWriter();
    await wait(700);
  } finally {
    await itemBLock.release();
  }

  const expiredMidBatchRes = await pendingMidBatch;
  assert.equal(expiredMidBatchRes.status, 401);
  assert.equal(
    ((await expiredMidBatchRes.json()) as { code: string }).code,
    "invalid_token",
  );
  // Complete rollback: neither itemA (command 0) nor itemB (command 1), workspace revision, nor receipts persisted!
  assert.deepEqual(await paul.call(`${paul.path}/snapshot`), beforeSnap);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
        [w],
      )
    ).rows[0].n,
    beforeReceipts,
  );

  // Rotate the expired key into a valid replacement and retry the exact same batch -> commits once!
  const replacementKey = await paul.call(
    `/api-keys/${shortKey.key.id}/rotate`,
    { currentPassword: password },
    201,
  );
  const retryBatchRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/commands/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${replacementKey.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        batchId,
        commands: [
          {
            op: "setText",
            mutationId: mutA,
            itemId: itemA,
            baseVersion: "1",
            data: { body: "Item A updated by replacement key" },
          },
          {
            op: "setText",
            mutationId: mutB,
            itemId: itemB,
            baseVersion: "1",
            data: { body: "Item B updated by replacement key" },
          },
        ],
      }),
    },
  );
  assert.equal(retryBatchRes.status, 200);
  assert.equal(
    (await paul.call(`${paul.path}/items/${itemA}`)).body,
    "Item A updated by replacement key",
  );
  assert.equal(
    (await paul.call(`${paul.path}/items/${itemB}`)).body,
    "Item B updated by replacement key",
  );

  // --- 2. Browser session passes initial workspace-lock authorization in commitBatch, then expires before guest-transfer commit completes ---
  const editor = await client("editor");
  const ew = editor.w;
  const loginRes = await fetch(`${origin}/api/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CMS": "1" },
    body: JSON.stringify({ username: "editor", password }),
  });
  assert.equal(loginRes.status, 200);
  const expiringSessionCookie = loginRes.headers
    .get("set-cookie")!
    .split(";")[0];

  const editorSnapBefore = (await editor.call(`${editor.path}/snapshot`)) as {
    revision: string;
    items: { id: string }[];
  };
  const guestSecret = randomBytes(32).toString("hex");
  const guestJobId = randomUUID();
  const guestNow = "2027-01-01T00:00:00.000Z";
  const guestWire = new Blob(
    [
      JSON.stringify({
        secret: guestSecret,
        target: {
          workspace: ew,
          revision: editorSnapBefore.revision,
          parent: null,
          shared: false,
        },
        hashes: {},
        forest: [
          {
            ref: "w01",
            name: "Temporary",
            revision: "1",
            roots: [{ ref: "n01", hiddenByAncestor: false }],
            nodes: [
              {
                ref: "n01",
                body: "Guest note rolled back on mid-commit session expiry",
                parent: null,
                order: "1",
                archived: false,
                numberValue: null,
                dateValue: null,
                taskStatus: null,
                dueOn: null,
                completedAt: null,
                createdAt: guestNow,
                updatedAt: guestNow,
                outgoing: [],
                unresolved: [],
                extensions: {},
                attachments: [],
              },
            ],
          },
        ],
      }),
    ],
    { type: "application/octet-stream" },
  );
  const regRes = await fetch(`${origin}/api/v1/guest/${guestJobId}`, {
    method: "POST",
    headers: {
      cookie: expiringSessionCookie,
      "X-CMS": "1",
      "X-Expected-Account-Id": editor.actor,
    },
    body: guestWire,
  });
  assert.equal(regRes.status, 200);
  const guestPlan = (await regRes.json()) as {
    digest: string;
    planId: string;
    operation: string;
  };

  // Hold commitBatch's inner same-archive advisory lock (acquired AFTER workspaces FOR NO KEY UPDATE and AFTER initial assertLiveWriteCredential)!
  const innerAdvLock = await holdAdvisoryWriteLock(
    db,
    editor.actor + guestPlan.digest,
  );
  // Set only this secondary editor session's 30-day createdAt deadline to +600ms (leaving whole-second store `expire` untouched)
  // so middleware and initial assertLiveWriteCredential() pass with millisecond precision, then expire while blocked on innerAdvLock!
  const expiringSid = (
    await db.query<{ sid: string }>(
      "SELECT sid FROM session WHERE sess->>'accountId' = $1 ORDER BY (sess->>'createdAt') DESC LIMIT 1",
      [editor.actor],
    )
  ).rows[0].sid;
  const nearDeadlineCreatedAt = new Date(
    Date.now() - 30 * 86_400_000 + 600,
  ).toISOString();
  await db.query(
    `UPDATE session
     SET sess = jsonb_set(sess::jsonb, '{createdAt}', to_jsonb($2::text))::json
     WHERE sid = $1`,
    [expiringSid, nearDeadlineCreatedAt],
  );

  let pendingMidImport!: Promise<Response>;
  try {
    pendingMidImport = fetch(
      `${origin}/api/v1/transfers/${guestJobId}/commit`,
      {
        method: "POST",
        headers: {
          cookie: expiringSessionCookie,
          "Content-Type": "application/json",
          "X-CMS": "1",
          "X-Expected-Account-Id": editor.actor,
        },
        body: JSON.stringify({
          planId: guestPlan.planId,
          operation: guestPlan.operation,
          acceptShared: false,
          anotherCopy: false,
        }),
      },
    );
    // Blocking on innerAdvLock proves workspaces FOR NO KEY UPDATE and initial assertLiveWriteCredential() ALREADY succeeded!
    await innerAdvLock.waitForBlockedWriter();
    await wait(700);
  } finally {
    await innerAdvLock.release();
  }

  const expiredImportRes = await pendingMidImport;
  assert.equal(expiredImportRes.status, 401);
  assert.equal(
    ((await expiredImportRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  assert.deepEqual(
    await editor.call(`${editor.path}/snapshot`),
    editorSnapBefore,
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM guest_claims WHERE secret_digest = $1",
        [createHash("sha256").update(guestSecret).digest("hex")],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await db.query<{ status: string }>(
        "SELECT status FROM transfer_jobs WHERE actor = $1 AND id = $2",
        [editor.actor, guestJobId],
      )
    ).rows[0].status,
    "ready",
  );

  // Retry with editor's valid active primary session -> commits cleanly once!
  const committedGuest = (await editor.call(`/transfers/${guestJobId}/commit`, {
    planId: guestPlan.planId,
    operation: guestPlan.operation,
    acceptShared: false,
    anotherCopy: false,
  })) as { roots: string[] };
  assert.equal(committedGuest.roots.length, 1);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM guest_claims WHERE secret_digest = $1",
        [createHash("sha256").update(guestSecret).digest("hex")],
      )
    ).rows[0].n,
    1,
  );
});

test("administrative writes (key rotation, key creation, membership change, and workspace creation) recheck browser session deadlines before commit after passing initial lock authorization", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const other = await client("other");
  const w = paul.w;

  const loginExpiringSession = async () => {
    const loginRes = await fetch(`${origin}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "paul", password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
    const sid = (
      await db.query<{ sid: string }>(
        "SELECT sid FROM session WHERE sess->>'accountId' = $1 ORDER BY (sess->>'createdAt') DESC LIMIT 1",
        [paul.actor],
      )
    ).rows[0].sid;
    return {
      cookie,
      sid,
      armDeadlineMs: async (ms: number) => {
        const nearCreatedAt = new Date(
          Date.now() - 30 * 86_400_000 + ms,
        ).toISOString();
        await db.query(
          `UPDATE session
           SET sess = jsonb_set(sess::jsonb, '{createdAt}', to_jsonb($2::text))::json
           WHERE sid = $1`,
          [sid, nearCreatedAt],
        );
      },
    };
  };

  // --- 1. API key rotation passes lockVerifiedAccount, blocks on api_keys FOR SHARE held by an active content reader/writer, and rolls back when session expires before commit ---
  const origKey = await paul.call(
    "/api-keys",
    {
      name: "Admin Rotation Guard Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  );
  const keyCountBefore = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1",
      [paul.actor],
    )
  ).rows[0].n;

  const keyShareLocker = await db.connect();
  await keyShareLocker.query("BEGIN");
  await keyShareLocker.query(
    "SELECT id FROM api_keys WHERE id = $1 FOR SHARE",
    [origKey.key.id],
  );
  const keySharePid = (
    await keyShareLocker.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    )
  ).rows[0].pid;

  const sessRotate = await loginExpiringSession();
  await sessRotate.armDeadlineMs(650);

  let pendingRotate!: Promise<Response>;
  try {
    pendingRotate = fetch(
      `${origin}/api/v1/api-keys/${origKey.key.id}/rotate`,
      {
        method: "POST",
        headers: {
          cookie: sessRotate.cookie,
          "Content-Type": "application/json",
          "X-CMS": "1",
          "X-Expected-Account-Id": paul.actor,
        },
        body: JSON.stringify({ currentPassword: password }),
      },
    );
    for (let i = 0; i < 150; i++) {
      const waiting = await db.query(
        "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
        [keySharePid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) break;
      if (i === 149)
        throw new Error(
          "Timed out waiting for rotateApiKey to block on api_keys FOR SHARE",
        );
      await wait(15);
    }
    await wait(750);
  } finally {
    await keyShareLocker.query("COMMIT").catch(() => {});
    keyShareLocker.release();
  }

  const rotateRes = await pendingRotate;
  assert.equal(rotateRes.status, 401);
  assert.equal(
    ((await rotateRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  // Original key remains unrevoked and usable, and no replacement row was committed!
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${origKey.token}` },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1",
        [paul.actor],
      )
    ).rows[0].n,
    keyCountBefore,
  );

  // Authorized retry from paul's active session succeeds once, and a second retry against origKey returns 409 key_already_revoked!
  const rotatedOk = await paul.call(
    `/api-keys/${origKey.key.id}/rotate`,
    { currentPassword: password },
    201,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${origKey.token}` },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${rotatedOk.token}` },
      })
    ).status,
    200,
  );
  const secondRotateErr = await paul.call(
    `/api-keys/${origKey.key.id}/rotate`,
    { currentPassword: password },
    409,
  );
  assert.equal(secondRotateErr.code, "key_already_revoked");

  // --- 2. API key creation passes lockVerifiedAccount, blocks on workspaces FOR UPDATE (FK check on api_key_workspaces), and rolls back on session expiry ---
  const keyCountBeforeCreate = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1",
      [paul.actor],
    )
  ).rows[0].n;
  const wsFullLocker = await db.connect();
  await wsFullLocker.query("BEGIN");
  await wsFullLocker.query(
    "SELECT id FROM workspaces WHERE id = $1 FOR UPDATE",
    [w],
  );
  const wsFullPid = (
    await wsFullLocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  ).rows[0].pid;

  const sessCreate = await loginExpiringSession();
  await sessCreate.armDeadlineMs(650);

  let pendingCreateKey!: Promise<Response>;
  try {
    pendingCreateKey = fetch(`${origin}/api/v1/api-keys`, {
      method: "POST",
      headers: {
        cookie: sessCreate.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
      },
      body: JSON.stringify({
        name: "Rolled Back Expired Session Key",
        scope: "read",
        allWorkspaces: false,
        workspaceIds: [w],
        currentPassword: password,
      }),
    });
    for (let i = 0; i < 150; i++) {
      const waiting = await db.query(
        "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
        [wsFullPid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) break;
      if (i === 149)
        throw new Error(
          "Timed out waiting for createApiKey to block on workspaces FOR UPDATE FK check",
        );
      await wait(15);
    }
    await wait(750);
  } finally {
    await wsFullLocker.query("COMMIT").catch(() => {});
    wsFullLocker.release();
  }

  const createKeyRes = await pendingCreateKey;
  assert.equal(createKeyRes.status, 401);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1",
        [paul.actor],
      )
    ).rows[0].n,
    keyCountBeforeCreate,
  );

  // --- 3. Membership change passes workspaces lock + initial credential check, blocks on workspace_members row lock, and rolls back grant + workspace revision on session expiry ---
  await paul.call(
    `${paul.path}/members/${other.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );
  const revBeforeMember = (
    await db.query<{ revision: string }>(
      "SELECT revision FROM workspaces WHERE id = $1",
      [w],
    )
  ).rows[0].revision;

  const memberRowLocker = await db.connect();
  await memberRowLocker.query("BEGIN");
  await memberRowLocker.query(
    "SELECT role FROM workspace_members WHERE workspace_id = $1 AND account_id = $2 FOR NO KEY UPDATE",
    [w, other.actor],
  );
  const memberRowPid = (
    await memberRowLocker.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    )
  ).rows[0].pid;

  const sessMember = await loginExpiringSession();
  await sessMember.armDeadlineMs(650);

  let pendingMember!: Promise<Response>;
  try {
    pendingMember = fetch(
      `${origin}/api/v1/workspaces/${w}/members/${other.actor}`,
      {
        method: "PUT",
        headers: {
          cookie: sessMember.cookie,
          "Content-Type": "application/json",
          "X-CMS": "1",
          "X-Expected-Account-Id": paul.actor,
        },
        body: JSON.stringify({ role: "editor" }),
      },
    );
    for (let i = 0; i < 150; i++) {
      const waiting = await db.query(
        "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
        [memberRowPid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) break;
      if (i === 149)
        throw new Error(
          "Timed out waiting for membership() to block on workspace_members row lock",
        );
      await wait(15);
    }
    await wait(750);
  } finally {
    await memberRowLocker.query("COMMIT").catch(() => {});
    memberRowLocker.release();
  }

  const memberRes = await pendingMember;
  assert.equal(memberRes.status, 401);
  assert.equal(
    (
      await db.query<{ role: string }>(
        "SELECT role FROM workspace_members WHERE workspace_id = $1 AND account_id = $2",
        [w, other.actor],
      )
    ).rows[0].role,
    "viewer",
  );
  assert.equal(
    (
      await db.query<{ revision: string }>(
        "SELECT revision FROM workspaces WHERE id = $1",
        [w],
      )
    ).rows[0].revision,
    revBeforeMember,
  );

  // Authorized retry upgrades other to editor and advances revision once.
  await paul.call(
    `${paul.path}/members/${other.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  assert.equal(
    (
      await db.query<{ role: string }>(
        "SELECT role FROM workspace_members WHERE workspace_id = $1 AND account_id = $2",
        [w, other.actor],
      )
    ).rows[0].role,
    "editor",
  );

  // --- 4. Workspace creation passes initial credential check, blocks on uncommitted PK conflict, and rolls back when session expires before commit ---
  const newSpaceId = randomUUID();
  const spacePkLocker = await db.connect();
  await spacePkLocker.query("BEGIN");
  await spacePkLocker.query(
    "INSERT INTO workspaces(id, owner_id, name) VALUES ($1, $2, 'Uncommitted Blocker')",
    [newSpaceId, paul.actor],
  );
  const spacePkPid = (
    await spacePkLocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  ).rows[0].pid;

  const sessSpace = await loginExpiringSession();
  await sessSpace.armDeadlineMs(650);

  let pendingSpace!: Promise<Response>;
  try {
    pendingSpace = fetch(`${origin}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        cookie: sessSpace.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
      },
      body: JSON.stringify({ id: newSpaceId, name: "Guarded Workspace" }),
    });
    for (let i = 0; i < 150; i++) {
      const waiting = await db.query(
        "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
        [spacePkPid],
      );
      if (waiting.rowCount && waiting.rowCount > 0) break;
      if (i === 149)
        throw new Error(
          "Timed out waiting for createSpace to block on uncommitted PK insert",
        );
      await wait(15);
    }
    await wait(750);
  } finally {
    await spacePkLocker.query("ROLLBACK").catch(() => {});
    spacePkLocker.release();
  }

  const spaceRes = await pendingSpace;
  assert.equal(spaceRes.status, 401);
  assert.equal(
    (await db.query("SELECT 1 FROM workspaces WHERE id = $1", [newSpaceId]))
      .rowCount,
    0,
  );
  const createdSpace = (await paul.call("/workspaces", {
    id: newSpaceId,
    name: "Guarded Workspace",
  })) as { id: string; name: string };
  assert.equal(createdSpace.id, newSpaceId);
});

test("deferred constraint execution flushes before the final clock_timestamp() credential check so session expiry during deferred triggers rolls back guest merges and single commands cleanly", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const editor = await client("editor");
  const ew = editor.w;

  // Install a DEFERRABLE INITIALLY DEFERRED constraint trigger in this disposable test DB
  // that fires ONLY during `SET CONSTRAINTS ALL IMMEDIATE` (or `COMMIT`), after normal write
  // statements (`copyForest`, `guest_claims`, `transfer_jobs`) have already completed!
  await db.query(`
    CREATE FUNCTION test_deferred_lock_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(99887766);
      RETURN NULL;
    END $$;
    CREATE CONSTRAINT TRIGGER test_deferred_lock_trg
      AFTER INSERT OR UPDATE ON items
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION test_deferred_lock_fn();
  `);

  const holdDeferredLock = async () => {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query("SELECT pg_advisory_xact_lock(99887766)");
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;
    return {
      waitForDeferredTrigger: async () => {
        for (let i = 0; i < 150; i++) {
          const waiting = await db.query(
            "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [holderPid],
          );
          if (waiting.rowCount && waiting.rowCount > 0) return;
          await wait(15);
        }
        throw new Error(
          "Timed out waiting for writer to enter deferred constraint trigger",
        );
      },
      release: async () => {
        await locker.query("COMMIT").catch(() => {});
        locker.release();
      },
    };
  };

  const loginExpiringEditorSession = async () => {
    const loginRes = await fetch(`${origin}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "editor", password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
    const sid = (
      await db.query<{ sid: string }>(
        "SELECT sid FROM session WHERE sess->>'accountId' = $1 ORDER BY (sess->>'createdAt') DESC LIMIT 1",
        [editor.actor],
      )
    ).rows[0].sid;
    return {
      cookie,
      armDeadlineMs: async (ms: number) => {
        const nearCreatedAt = new Date(
          Date.now() - 30 * 86_400_000 + ms,
        ).toISOString();
        await db.query(
          `UPDATE session
           SET sess = jsonb_set(sess::jsonb, '{createdAt}', to_jsonb($2::text))::json
           WHERE sid = $1`,
          [sid, nearCreatedAt],
        );
      },
    };
  };

  const snapBefore = (await editor.call(`${editor.path}/snapshot`)) as {
    revision: string;
    items: { id: string }[];
  };
  const revisionsBefore = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM item_revisions WHERE workspace_id = $1",
      [ew],
    )
  ).rows[0].n;

  // --- 1. Single-command write expiring specifically during deferred constraint execution ---
  const singleSess = await loginExpiringEditorSession();
  const deferredGate1 = await holdDeferredLock();
  await singleSess.armDeadlineMs(650);

  const singleItemId = randomUUID();
  const singleMutId = randomUUID();
  let pendingSingle!: Promise<Response>;
  try {
    pendingSingle = fetch(`${origin}/api/v1/workspaces/${ew}/commands`, {
      method: "POST",
      headers: {
        cookie: singleSess.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: JSON.stringify({
        op: "create",
        mutationId: singleMutId,
        itemId: singleItemId,
        baseVersion: "0",
        data: { parentId: null, body: "Deferred single write" },
      }),
    });
    await deferredGate1.waitForDeferredTrigger();
    await wait(750);
  } finally {
    await deferredGate1.release();
  }

  const singleRes = await pendingSingle;
  assert.equal(singleRes.status, 401);
  assert.deepEqual(await editor.call(`${editor.path}/snapshot`), snapBefore);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mutation_receipts WHERE workspace_id = $1",
        [ew],
      )
    ).rows[0].n,
    0,
  );

  // --- 2. Guest merge commit expiring specifically during deferred constraint execution (after copyForest & guest_claims INSERT ran) ---
  const guestSess = await loginExpiringEditorSession();
  const guestSecret = randomBytes(32).toString("hex");
  const guestSecretHash = createHash("sha256")
    .update(guestSecret)
    .digest("hex");
  const guestJobId = randomUUID();
  const guestNow = "2027-01-01T00:00:00.000Z";
  const guestWire = new Blob(
    [
      JSON.stringify({
        secret: guestSecret,
        target: {
          workspace: ew,
          revision: snapBefore.revision,
          parent: null,
          shared: false,
        },
        hashes: {},
        forest: [
          {
            ref: "w01",
            name: "Temporary",
            revision: "1",
            roots: [{ ref: "n01", hiddenByAncestor: false }],
            nodes: [
              {
                ref: "n01",
                body: "Deferred constraint guest note",
                parent: null,
                order: "1",
                archived: false,
                numberValue: null,
                dateValue: null,
                taskStatus: null,
                dueOn: null,
                completedAt: null,
                createdAt: guestNow,
                updatedAt: guestNow,
                outgoing: [],
                unresolved: [],
                extensions: {},
                attachments: [],
              },
            ],
          },
        ],
      }),
    ],
    { type: "application/octet-stream" },
  );
  const regRes = await fetch(`${origin}/api/v1/guest/${guestJobId}`, {
    method: "POST",
    headers: {
      cookie: guestSess.cookie,
      "X-CMS": "1",
      "X-Expected-Account-Id": editor.actor,
    },
    body: guestWire,
  });
  assert.equal(regRes.status, 200);
  const guestPlan = (await regRes.json()) as {
    planId: string;
    operation: string;
  };

  const deferredGate2 = await holdDeferredLock();
  await guestSess.armDeadlineMs(650);

  let pendingGuest!: Promise<Response>;
  try {
    pendingGuest = fetch(`${origin}/api/v1/transfers/${guestJobId}/commit`, {
      method: "POST",
      headers: {
        cookie: guestSess.cookie,
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": editor.actor,
      },
      body: JSON.stringify({
        planId: guestPlan.planId,
        operation: guestPlan.operation,
        acceptShared: false,
        anotherCopy: false,
      }),
    });
    // Blocking here proves copyForest, transfer_receipts, guest_claims, and transfer_jobs UPDATE already ran!
    await deferredGate2.waitForDeferredTrigger();
    await wait(750);
  } finally {
    await deferredGate2.release();
  }

  const expiredGuestRes = await pendingGuest;
  assert.equal(expiredGuestRes.status, 401);
  assert.equal(
    ((await expiredGuestRes.json()) as { code: string }).code,
    "unauthenticated",
  );
  // Complete rollback: no item, revision, history, receipt, or guest_claims row survived!
  assert.deepEqual(await editor.call(`${editor.path}/snapshot`), snapBefore);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM item_revisions WHERE workspace_id = $1",
        [ew],
      )
    ).rows[0].n,
    revisionsBefore,
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM transfer_receipts WHERE actor = $1 AND job = $2",
        [editor.actor, guestJobId],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM guest_claims WHERE secret_digest = $1",
        [guestSecretHash],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await db.query<{ status: string }>(
        "SELECT status FROM transfer_jobs WHERE actor = $1 AND id = $2",
        [editor.actor, guestJobId],
      )
    ).rows[0].status,
    "ready",
  );

  // Replacement live session retries successfully once, and retrying the committed operation returns the existing receipt!
  const committedReceipt = (await editor.call(
    `/transfers/${guestJobId}/commit`,
    {
      planId: guestPlan.planId,
      operation: guestPlan.operation,
      acceptShared: false,
      anotherCopy: false,
    },
  )) as {
    workspace: string;
    operation: string;
    roots: string[];
    revision: string;
  };
  assert.equal(committedReceipt.roots.length, 1);
  assert.equal(
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM guest_claims WHERE secret_digest = $1",
        [guestSecretHash],
      )
    ).rows[0].n,
    1,
  );
  const replayedReceipt = await editor.call(`/transfers/${guestJobId}/commit`, {
    planId: guestPlan.planId,
    operation: guestPlan.operation,
    acceptShared: false,
    anotherCopy: false,
  });
  assert.deepEqual(replayedReceipt, { ...committedReceipt, undone: false });
  assert.equal(
    (
      (await editor.call(`${editor.path}/snapshot`)) as {
        items: { id: string }[];
      }
    ).items.length,
    snapBefore.items.length + 1,
  );
});

test("authenticateApiKey re-verifies credential liveness after blocking on last_used metadata row locks while tolerating harmless concurrent metadata touches", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const w = paul.w;

  const secretItemId = randomUUID(),
    archivedItemId = randomUUID();
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: secretItemId,
        baseVersion: "0",
        data: {
          parentId: null,
          body: "CONFIDENTIAL-SNAPSHOT-PAYLOAD-DO-NOT-LEAK",
        },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: archivedItemId,
        baseVersion: "0",
        data: {
          parentId: null,
          body: "CONFIDENTIAL-ARCHIVED-PAYLOAD-DO-NOT-LEAK",
        },
      },
      {
        op: "setArchived",
        mutationId: randomUUID(),
        itemId: archivedItemId,
        baseVersion: "1",
        data: { archived: true },
      },
    ],
  });

  async function holdApiKeyRowLock(keyId: string) {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query(
      "SELECT id FROM api_keys WHERE id = $1 FOR NO KEY UPDATE",
      [keyId],
    );
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;

    async function waitForBlockedMetadataTouch(expectedCount = 1) {
      for (let i = 0; i < 150; i++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [holderPid],
        );
        if ((waiting.rows[0]?.n ?? 0) >= expectedCount) return;
        await wait(15);
      }
      throw new Error(
        "Timed out waiting for authenticateApiKey metadata UPDATE to block on api_keys row lock",
      );
    }

    let released = false;
    async function release(beforeCommit?: (c: pg.PoolClient) => Promise<void>) {
      if (released) return;
      released = true;
      try {
        if (beforeCommit) await beforeCommit(locker);
        await locker.query("COMMIT");
      } finally {
        locker.release();
      }
    }

    return { waitForBlockedMetadataTouch, release };
  }

  // 1. Harmless concurrent metadata refresh while blocked on api_keys row lock -> succeeds with 200!
  const key1 = (await paul.call(
    "/api-keys",
    {
      name: "Metadata Lock Race Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [w],
      currentPassword: password,
    },
    201,
  )) as { key: { id: string }; token: string };

  const lock1 = await holdApiKeyRowLock(key1.key.id);
  let harmlessRes!: Response;
  try {
    const pendingRead = fetch(`${origin}/api/v1/workspaces/${w}/snapshot`, {
      headers: { Authorization: `Bearer ${key1.token}` },
    });
    await lock1.waitForBlockedMetadataTouch(1);
    await lock1.release(async (locker) => {
      await locker.query(
        "UPDATE api_keys SET last_used_at = clock_timestamp(), last_used_ip = '127.0.0.1' WHERE id = $1",
        [key1.key.id],
      );
    });
    harmlessRes = await pendingRead;
  } finally {
    await lock1.release();
  }
  assert.equal(harmlessRes.status, 200);
  const harmlessSnap = (await harmlessRes.json()) as {
    items: { id: string }[];
  };
  assert.ok(harmlessSnap.items.some((item) => item.id === secretItemId));

  // 2. Concurrent revocation committing while snapshot, archived-list, and history reads wait on metadata UPDATE ->
  // all return 401 invalid_token, disclose zero content, and do not touch last_used_at on the revoked row!
  const preRevokeStamp = "2026-01-01T00:00:00.000Z";
  await db.query(
    "UPDATE api_keys SET last_used_at = $2::timestamptz, last_used_ip = '198.51.100.1' WHERE id = $1",
    [key1.key.id, preRevokeStamp],
  );
  const lock2 = await holdApiKeyRowLock(key1.key.id);
  let revokedResponses!: Response[];
  try {
    const pendingReads = [
      fetch(`${origin}/api/v1/workspaces/${w}/snapshot`, {
        headers: { Authorization: `Bearer ${key1.token}` },
      }),
      fetch(`${origin}/api/v1/workspaces/${w}/archived`, {
        headers: { Authorization: `Bearer ${key1.token}` },
      }),
      fetch(
        `${origin}/api/v1/workspaces/${w}/items/${secretItemId}/history/1`,
        {
          headers: { Authorization: `Bearer ${key1.token}` },
        },
      ),
    ];
    await lock2.waitForBlockedMetadataTouch(3);
    await lock2.release(async (locker) => {
      await locker.query(
        "UPDATE api_keys SET revoked_at = clock_timestamp() WHERE id = $1",
        [key1.key.id],
      );
    });
    revokedResponses = await Promise.all(pendingReads);
  } finally {
    await lock2.release();
  }

  for (const res of revokedResponses) {
    assert.equal(res.status, 401);
    const text = await res.text();
    assert.doesNotMatch(text, /CONFIDENTIAL-/);
    assert.deepEqual(JSON.parse(text), { code: "invalid_token" });
  }
  const afterRevokeRow = (
    await db.query<{
      lastUsedAt: string;
      lastUsedIp: string;
      revoked: boolean;
    }>(
      `SELECT last_used_at AS "lastUsedAt", last_used_ip AS "lastUsedIp", revoked_at IS NOT NULL AS revoked
       FROM api_keys WHERE id = $1`,
      [key1.key.id],
    )
  ).rows[0];
  assert.equal(afterRevokeRow.revoked, true);
  assert.equal(afterRevokeRow.lastUsedAt, preRevokeStamp);
  assert.equal(afterRevokeRow.lastUsedIp, "198.51.100.1");

  // 3. Key deadline expiring against clock_timestamp() while waiting on metadata UPDATE -> 401 invalid_token!
  const key2 = (await paul.call(
    "/api-keys",
    {
      name: "Expiring Metadata Wait Key",
      scope: "read",
      allWorkspaces: false,
      workspaceIds: [w],
      expiresInDays: 7,
      currentPassword: password,
    },
    201,
  )) as { key: { id: string }; token: string };
  await db.query(
    "UPDATE api_keys SET expires_at = clock_timestamp() + interval '550 milliseconds' WHERE id = $1",
    [key2.key.id],
  );

  const lock3 = await holdApiKeyRowLock(key2.key.id);
  let expiredReadRes!: Response;
  try {
    const pendingExpiredRead = fetch(
      `${origin}/api/v1/workspaces/${w}/snapshot`,
      {
        headers: { Authorization: `Bearer ${key2.token}` },
      },
    );
    await lock3.waitForBlockedMetadataTouch(1);
    await wait(650);
    await lock3.release();
    expiredReadRes = await pendingExpiredRead;
  } finally {
    await lock3.release();
  }
  assert.equal(expiredReadRes.status, 401);
  const expiredBody = await expiredReadRes.text();
  assert.doesNotMatch(expiredBody, /CONFIDENTIAL-/);
  assert.deepEqual(JSON.parse(expiredBody), { code: "invalid_token" });
});

test("createApiKey and rotateApiKey lock governing workspace_members and subtree ancestor items FOR SHARE without blocking on workspaces locks, serializing cleanly with membership downgrades, removals, and ancestor archiving in both orderings", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");

  const spaceA = randomUUID(),
    spaceB = randomUUID(),
    branchId = randomUUID(),
    childBranchId = randomUUID();
  await paul.call("/workspaces", { id: spaceA, name: "Grant Lock Alpha" });
  await paul.call("/workspaces", { id: spaceB, name: "Grant Lock Beta" });
  await paul.call(`/workspaces/${spaceA}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: branchId,
    baseVersion: "0",
    data: { parentId: null, body: "Serialized Subtree Ancestor" },
  });
  await paul.call(`/workspaces/${spaceA}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: childBranchId,
    baseVersion: "0",
    data: { parentId: branchId, body: "Serialized Subtree Root" },
  });
  await paul.call(
    `/workspaces/${spaceA}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );

  const multiKey = (await editor.call(
    "/api-keys",
    {
      name: "Serialized Multi Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [spaceA, spaceB],
      currentPassword: password,
    },
    201,
  )) as { key: { id: string }; token: string };
  const subtreeKey = (await editor.call(
    "/api-keys",
    {
      name: "Serialized Subtree Key",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [spaceA],
      rootItemId: childBranchId,
      currentPassword: password,
    },
    201,
  )) as { key: { id: string }; token: string };

  async function countAccountKeys() {
    return (
      await db.query<{ total: number; active: number }>(
        `SELECT count(*)::int AS total,
           count(*) FILTER (WHERE revoked_at IS NULL)::int AS active
         FROM api_keys WHERE account_id = $1`,
        [editor.actor],
      )
    ).rows[0];
  }

  async function holdRowLock(sql: string, params: unknown[]) {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query(sql, params);
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;

    async function waitForBlocked(expected = 1) {
      for (let i = 0; i < 150; i++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [holderPid],
        );
        if ((waiting.rows[0]?.n ?? 0) >= expected) return;
        await wait(15);
      }
      throw new Error("Timed out waiting for blocked PostgreSQL lock waiter");
    }

    let released = false;
    async function release(beforeCommit?: (c: pg.PoolClient) => Promise<void>) {
      if (released) return;
      released = true;
      try {
        if (beforeCommit) await beforeCommit(locker);
        await locker.query("COMMIT");
      } finally {
        locker.release();
      }
    }
    return { waitForBlocked, release };
  }

  const initialCounts = await countAccountKeys();
  assert.deepEqual(initialCounts, { total: 2, active: 2 });

  // --- 1a. Scope change wins serialization: uncommitted editor-to-viewer downgrade on spaceB while multi-workspace rotation & creation wait on workspace_members FOR SHARE ---
  const memberLock1 = await holdRowLock(
    "UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND account_id = $2",
    [spaceB, editor.actor],
  );
  let rotDowngrade!: { status: number; code?: string };
  let createDowngrade!: { status: number; code?: string };
  try {
    const pRot = editor
      .call(
        `/api-keys/${multiKey.key.id}/rotate`,
        { currentPassword: password },
        409,
      )
      .then((b) => ({ status: 409, code: b.code }));
    const pCreate = editor
      .call(
        "/api-keys",
        {
          name: "Blocked Multi Create 1",
          scope: "write",
          allWorkspaces: false,
          workspaceIds: [spaceB, spaceA],
          currentPassword: password,
        },
        403,
      )
      .then((b) => ({ status: 403, code: b.code }));
    await memberLock1.waitForBlocked(2);
    await memberLock1.release();
    [rotDowngrade, createDowngrade] = await Promise.all([pRot, pCreate]);
  } finally {
    await memberLock1.release();
  }
  assert.equal(rotDowngrade.code, "scope_unavailable");
  assert.equal(createDowngrade.code, "forbidden");
  assert.deepEqual(await countAccountKeys(), initialCounts);
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${spaceA}/snapshot`, {
        headers: { Authorization: `Bearer ${multiKey.token}` },
      })
    ).status,
    200,
  );

  // --- 1b. Restore editor on spaceB, then test uncommitted membership removal winning serialization! ---
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const memberLock2 = await holdRowLock(
    "DELETE FROM workspace_members WHERE workspace_id = $1 AND account_id = $2",
    [spaceB, editor.actor],
  );
  try {
    const pRot = editor.call(
      `/api-keys/${multiKey.key.id}/rotate`,
      { currentPassword: password },
      409,
    );
    const pCreate = editor.call(
      "/api-keys",
      {
        name: "Blocked Multi Create 2",
        scope: "write",
        allWorkspaces: false,
        workspaceIds: [spaceA, spaceB],
        currentPassword: password,
      },
      404,
    );
    await memberLock2.waitForBlocked(2);
    await memberLock2.release();
    const [rotRem, createRem] = await Promise.all([pRot, pCreate]);
    assert.equal(rotRem.code, "scope_unavailable");
    assert.equal(createRem.code, "unavailable");
  } finally {
    await memberLock2.release();
  }
  assert.deepEqual(await countAccountKeys(), initialCounts);

  // --- 1c. Restore editor on spaceB, then test uncommitted ANCESTOR archival winning serialization on spaceA! ---
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const itemLock3 = await holdRowLock(
    "UPDATE items SET archived = true, version = version + 1 WHERE workspace_id = $1 AND id = $2",
    [spaceA, branchId],
  );
  try {
    const pRot = editor.call(
      `/api-keys/${subtreeKey.key.id}/rotate`,
      { currentPassword: password },
      409,
    );
    const pCreate = editor.call(
      "/api-keys",
      {
        name: "Blocked Subtree Create",
        scope: "write",
        allWorkspaces: false,
        workspaceIds: [spaceA],
        rootItemId: childBranchId,
        currentPassword: password,
      },
      404,
    );
    await itemLock3.waitForBlocked(2);
    await itemLock3.release();
    const [rotArch, createArch] = await Promise.all([pRot, pCreate]);
    assert.equal(rotArch.code, "scope_unavailable");
    assert.equal(createArch.code, "unavailable");
  } finally {
    await itemLock3.release();
  }
  assert.deepEqual(await countAccountKeys(), initialCounts);

  // Unarchive ancestor branchId -> retry subtree rotation succeeds ONCE with exact 1 active replacement!
  await paul.call(`/workspaces/${spaceA}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: branchId,
    baseVersion: "2",
    data: { archived: false },
  });
  const rotatedSubtree = (await editor.call(
    `/api-keys/${subtreeKey.key.id}/rotate`,
    { currentPassword: password },
    201,
  )) as { key: { id: string }; token: string };
  assert.deepEqual(await countAccountKeys(), { total: 3, active: 2 });
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${spaceA}/snapshot`, {
        headers: { Authorization: `Bearer ${rotatedSubtree.token}` },
      })
    ).status,
    200,
  );

  // --- 2. Key rotation wins serialization (both multi-workspace membership AND subtree ancestor items):
  // Pause rotateApiKey at SET CONSTRAINTS ALL IMMEDIATE after insertVerifiedApiKey has locked
  // workspace_members FOR SHARE and items ancestor chain FOR SHARE; concurrent owner membership downgrade
  // and concurrent ancestor setArchived (even while holding workspaces FOR NO KEY UPDATE!) wait cleanly
  // behind rotateApiKey's FOR SHARE locks without deadlocking, rotation commits against the live grant,
  // and the queued downgrade / archival commit immediately afterward! ---
  const gateLockId = 88442211;
  await db.query(`
    CREATE OR REPLACE FUNCTION test_pause_api_key_commit() RETURNS trigger AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(${gateLockId});
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE CONSTRAINT TRIGGER test_api_key_commit_gate
      AFTER INSERT ON api_keys
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION test_pause_api_key_commit();
  `);
  try {
    // 2a. Multi-workspace rotation holds workspace_members(spaceB, editor) FOR SHARE while owner downgrades editor -> viewer
    const gate1 = await holdRowLock("SELECT pg_advisory_xact_lock($1)", [
      gateLockId,
    ]);
    let rotatedMulti!: { key: { id: string }; token: string };
    try {
      const pRotateWins = editor.call(
        `/api-keys/${multiKey.key.id}/rotate`,
        { currentPassword: password },
        201,
      ) as Promise<{ key: { id: string }; token: string }>;
      await gate1.waitForBlocked(1);

      let downgradeFinished = false;
      const pDowngradeAfter = paul
        .call(
          `/workspaces/${spaceB}/members/${editor.actor}`,
          { role: "viewer" },
          200,
          "PUT",
        )
        .then((res) => {
          downgradeFinished = true;
          return res;
        });
      await gate1.waitForBlocked(2);
      assert.equal(downgradeFinished, false);

      await gate1.release();
      [rotatedMulti] = await Promise.all([pRotateWins, pDowngradeAfter]);
    } finally {
      await gate1.release();
    }
    assert.deepEqual(await countAccountKeys(), { total: 4, active: 2 });
    assert.equal(
      (
        await fetch(`${origin}/api/v1/workspaces/${spaceB}/archived`, {
          headers: { Authorization: `Bearer ${rotatedMulti.token}` },
        })
      ).status,
      403,
    );

    // 2b. Subtree rotation holds items(spaceA, branchId) ancestor FOR SHARE while owner archives ancestor branchId
    const gate2 = await holdRowLock("SELECT pg_advisory_xact_lock($1)", [
      gateLockId,
    ]);
    let rotatedSubtree2!: { key: { id: string }; token: string };
    try {
      const pSubtreeRotateWins = editor.call(
        `/api-keys/${rotatedSubtree.key.id}/rotate`,
        { currentPassword: password },
        201,
      ) as Promise<{ key: { id: string }; token: string }>;
      await gate2.waitForBlocked(1);

      let archiveFinished = false;
      const pArchiveAfter = paul
        .call(`/workspaces/${spaceA}/commands`, {
          op: "setArchived",
          mutationId: randomUUID(),
          itemId: branchId,
          baseVersion: "3",
          data: { archived: true },
        })
        .then((res) => {
          archiveFinished = true;
          return res;
        });
      await gate2.waitForBlocked(2);
      assert.equal(archiveFinished, false);

      await gate2.release();
      [rotatedSubtree2] = await Promise.all([
        pSubtreeRotateWins,
        pArchiveAfter,
      ]);
    } finally {
      await gate2.release();
    }
    assert.deepEqual(await countAccountKeys(), { total: 5, active: 2 });
    assert.equal(
      (
        await fetch(`${origin}/api/v1/workspaces/${spaceA}/snapshot`, {
          headers: { Authorization: `Bearer ${rotatedSubtree2.token}` },
        })
      ).status,
      404,
    );
  } finally {
    await db.query(`
      DROP TRIGGER IF EXISTS test_api_key_commit_gate ON api_keys;
      DROP FUNCTION IF EXISTS test_pause_api_key_commit();
    `);
  }
});

test("API key operations admit concurrent initial operationIds without 500 errors, roll back delayed executions whose pending lease expired or was superseded, and preserve replacement operation receipts", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");

  const sessionHeaders = async () => {
    const loginRes = await fetch(`${origin}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username: "paul", password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
    return {
      cookie,
      "Content-Type": "application/json",
      "X-CMS": "1",
      "X-Expected-Account-Id": paul.actor,
    };
  };
  const headers = await sessionHeaders();

  async function holdRowLock(sql: string, params: unknown[]) {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query(sql, params);
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;

    async function waitForBlocked(expected = 1) {
      for (let i = 0; i < 150; i++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [holderPid],
        );
        if ((waiting.rows[0]?.n ?? 0) >= expected) return;
        await wait(15);
      }
      throw new Error("Timed out waiting for blocked lock waiter");
    }

    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try {
        await locker.query("COMMIT");
      } finally {
        locker.release();
      }
    }
    return { waitForBlocked, release };
  }

  // --- 1. Concurrent initial submissions of the same unseen operationId never surface 500 (23505) ---
  const raceOpId = randomUUID();
  const raceResponses = await Promise.all(
    Array.from({ length: 4 }, () =>
      fetch(`${origin}/api/v1/api-keys`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Concurrent Admission Race Key",
          scope: "read",
          allWorkspaces: true,
          currentPassword: password,
          operationId: raceOpId,
        }),
      }),
    ),
  );
  const raceResults = await Promise.all(
    raceResponses.map(async (r) => ({
      status: r.status,
      body: (await r.json()) as { code?: string; key?: { id: string } },
    })),
  );
  assert.equal(
    raceResults.some((r) => r.status >= 500),
    false,
    `concurrent operation admission must never return 5xx: ${JSON.stringify(raceResults)}`,
  );
  const winners = raceResults.filter((r) => r.status === 201);
  const losers = raceResults.filter((r) => r.status === 409);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 3);
  for (const loser of losers) {
    assert.ok(
      loser.body.code === "operation_in_progress" ||
        loser.body.code === "operation_already_committed",
    );
  }

  // --- 2. Obsolete execution whose pending lease expired and was replaced under the SAME operationId rolls back with 409 operation_expired and cannot delete or overwrite the replacement receipt ---
  const sameOpId = randomUUID();
  const acctLock = await holdRowLock(
    "SELECT id FROM accounts WHERE id = $1 FOR SHARE",
    [paul.actor],
  );
  let m1Res!: Response;
  let m2Res!: Response;
  try {
    const pM1 = fetch(`${origin}/api/v1/api-keys`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Lease Replaced Same OpId",
        scope: "read",
        allWorkspaces: true,
        currentPassword: password,
        operationId: sameOpId,
      }),
    });
    await acctLock.waitForBlocked(1);

    const exec1 = (
      await db.query<{ execution_id: string }>(
        "SELECT execution_id FROM api_key_operations WHERE account_id = $1 AND operation_id = $2",
        [paul.actor, sameOpId],
      )
    ).rows[0]?.execution_id;
    assert.ok(exec1);

    // Age M1's pending lease past its deadline while M1 is still blocked on accounts FOR NO KEY UPDATE!
    await db.query(
      `UPDATE api_key_operations
       SET expires_at = clock_timestamp() - interval '1 second'
       WHERE account_id = $1 AND operation_id = $2`,
      [paul.actor, sameOpId],
    );
    const expiredStatus = await paul.call(`/api-keys/operations/${sameOpId}`);
    assert.deepEqual(expiredStatus, { status: "unknown" });

    // Admit replacement M2 carrying the EXACT SAME operationId while M1 is still alive!
    const pM2 = fetch(`${origin}/api/v1/api-keys`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Lease Replaced Same OpId",
        scope: "read",
        allWorkspaces: true,
        currentPassword: password,
        operationId: sameOpId,
      }),
    });
    await acctLock.waitForBlocked(2);

    const exec2 = (
      await db.query<{ execution_id: string; status: string }>(
        "SELECT execution_id, status FROM api_key_operations WHERE account_id = $1 AND operation_id = $2",
        [paul.actor, sameOpId],
      )
    ).rows[0];
    assert.equal(exec2.status, "pending");
    assert.notEqual(exec2.execution_id, exec1);

    await acctLock.release();
    [m1Res, m2Res] = await Promise.all([pM1, pM2]);
  } finally {
    await acctLock.release();
  }

  assert.equal(m1Res.status, 409);
  assert.equal(
    ((await m1Res.json()) as { code: string }).code,
    "operation_expired",
  );
  assert.equal(m2Res.status, 201);
  const m2Body = (await m2Res.json()) as { key: { id: string } };

  // M1's abort handler must NOT have deleted M2's row, and M1's transaction rolled back so only M2's key exists!
  const finalSameStatus = await paul.call(`/api-keys/operations/${sameOpId}`);
  assert.deepEqual(finalSameStatus, {
    status: "committed",
    kind: "create",
    targetKeyId: null,
    createdKeyId: m2Body.key.id,
    revokedCount: 0,
  });
  const sameOpKeys = (
    await db.query<{ id: string }>(
      "SELECT id FROM api_keys WHERE account_id = $1 AND name = 'Lease Replaced Same OpId'",
      [paul.actor],
    )
  ).rows;
  assert.deepEqual(
    sameOpKeys.map((r) => r.id),
    [m2Body.key.id],
  );

  // --- 3. Obsolete rotation execution whose pending lease expired rolls back cleanly while a fresh-operationId retry succeeds exact-once ---
  const rotOp1 = randomUUID();
  const rotOp2 = randomUUID();
  const keyLock = await holdRowLock(
    "SELECT id FROM api_keys WHERE id = $1 FOR SHARE",
    [m2Body.key.id],
  );
  let r1Res!: Response;
  let r2Res!: Response;
  try {
    const pR1 = fetch(`${origin}/api/v1/api-keys/${m2Body.key.id}/rotate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        currentPassword: password,
        operationId: rotOp1,
      }),
    });
    await keyLock.waitForBlocked(1);

    await db.query(
      `UPDATE api_key_operations
       SET expires_at = clock_timestamp() - interval '1 second'
       WHERE account_id = $1 AND operation_id = $2`,
      [paul.actor, rotOp1],
    );
    assert.deepEqual(await paul.call(`/api-keys/operations/${rotOp1}`), {
      status: "unknown",
    });

    const pR2 = fetch(`${origin}/api/v1/api-keys/${m2Body.key.id}/rotate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        currentPassword: password,
        operationId: rotOp2,
      }),
    });
    await keyLock.waitForBlocked(2);

    await keyLock.release();
    [r1Res, r2Res] = await Promise.all([pR1, pR2]);
  } finally {
    await keyLock.release();
  }

  assert.equal(r1Res.status, 409);
  const r1Code = ((await r1Res.json()) as { code: string }).code;
  assert.ok(
    r1Code === "operation_expired" || r1Code === "key_already_revoked",
    `expected obsolete rotation to fail with operation_expired or key_already_revoked, got ${r1Code}`,
  );
  assert.equal(r2Res.status, 201);
  const r2Body = (await r2Res.json()) as { key: { id: string } };
  assert.deepEqual(await paul.call(`/api-keys/operations/${rotOp1}`), {
    status: "unknown",
  });
  assert.deepEqual(await paul.call(`/api-keys/operations/${rotOp2}`), {
    status: "committed",
    kind: "rotate",
    targetKeyId: m2Body.key.id,
    createdKeyId: r2Body.key.id,
    revokedCount: 1,
  });
  const activeReplacements = (
    await db.query<{ id: string }>(
      "SELECT id FROM api_keys WHERE account_id = $1 AND name = 'Lease Replaced Same OpId' AND revoked_at IS NULL",
      [paul.actor],
    )
  ).rows;
  assert.deepEqual(
    activeReplacements.map((r) => r.id),
    [r2Body.key.id],
  );

  // --- 4. Envelope-level 2 MiB JSON request limit on POST W/commands/batch returns 413 too_large without partial writes ---
  const beforeSnap = await paul.call(`${paul.path}/snapshot`);
  const largeChunk = "x".repeat(240_000);
  const oversizedBatchRes = await fetch(
    `${origin}/api/v1/workspaces/${paul.w}/commands/batch`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        batchId: randomUUID(),
        commands: Array.from({ length: 10 }, () => ({
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: largeChunk },
        })),
      }),
    },
  );
  assert.equal(oversizedBatchRes.status, 413);
  assert.deepEqual(await oversizedBatchRes.json(), { code: "too_large" });
  assert.deepEqual(await paul.call(`${paul.path}/snapshot`), beforeSnap);
});
