import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { unzipSync, strFromU8 } from "fflate";
import { fixture } from "./fixture.ts";
import type {
  ExportScope,
  TransferStatus,
  Plan,
  Snapshot,
  Selection,
} from "@cms/core/model";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readArchive } from "../server/archive.ts";
import { transferWorker } from "../server/transfers.ts";

type Client = Awaited<
  ReturnType<Awaited<ReturnType<typeof fixture>>["client"]>
>;
function job() {
  return "/transfers/" + randomUUID();
}
async function poll(
  c: Client,
  path: string,
  expected = "ready",
): Promise<TransferStatus> {
  for (let i = 0; i < 1200; i++) {
    const s = await c.call(path);
    if (!["queued", "working"].includes(s.status)) {
      assert.equal(s.status, expected, s.problem?.code);
      return s;
    }
    await wait(60);
  }
  throw Error("job timeout");
}
async function download(c: Client, scope: ExportScope) {
  const path = job();
  await c.call(path + "/export", scope);
  const status = await poll(c, path);
  const bytes = await c.binary(path + "/download");
  assert.equal(bytes.length, status.size);
  return { path, status, bytes };
}
function zip(bytes: Buffer) {
  const f = new FormData();
  f.set("file", new Blob([new Uint8Array(bytes)]), "test.zip");
  return f;
}
async function upload(c: Client, bytes: Buffer) {
  const path = job();
  await c.call(path + "/import", zip(bytes));
  const status = await poll(c, path);
  return { status, path };
}
function send(
  c: Client,
  itemId: string,
  baseVersion: string,
  op: string,
  data: unknown,
  status = 200,
) {
  return c.call(
    c.path + "/commands",
    { mutationId: randomUUID(), itemId, baseVersion, op, data },
    status,
  );
}
function pick(
  workspace: string | null,
  source = "w01",
  parent: string | null = null,
  root: string | null = null,
): Selection {
  return { workspace, source, parent, root, keepHidden: true };
}
function confirmation(plan: Plan) {
  return {
    planId: plan.id,
    operation: plan.operation,
    acceptShared: false,
    anotherCopy: false,
  };
}
test("branch into its own descendant, reciprocal links, file-first, outside links and replay", async (t) => {
  const { db, dir, files, client } = await fixture(t),
    c = await client("paul"),
    other = await client("other");
  const a = randomUUID(),
    b = randomUUID(),
    d = randomUUID(),
    e = randomUUID(),
    f = randomUUID();
  await send(c, a, "0", "create", {
    body: "📝 <script>alert(1)</script>\r\n",
    parentId: null,
  });
  await send(c, b, "0", "create", {
    parentId: a,
    numberValue: "-99999999999999999999.0500",
    dateValue: "2028-02-29",
    dueOn: "2027-01-01",
    taskStatus: "done",
    targetId: a,
  });
  await send(c, a, "1", "setLink", { targetId: b, present: true });
  await send(c, d, "0", "create", { body: "SECRET OTHER", parentId: null });
  await send(c, e, "0", "create", { parentId: a, targetId: d });
  for (let i = 0; i < 2; i++) {
    const form = new FormData();
    form.set("mutationId", randomUUID());
    form.set("baseVersion", String(i));
    if (!i) form.set("parentId", a);
    form.set("file", new Blob(["bytes" + i]), "café.txt");
    await c.call(c.path + "/items/" + f + "/attachments", form);
  }
  await db.query("UPDATE attachments SET sha256=NULL");
  const before: Snapshot = await c.call(c.path + "/snapshot");
  const out = await download(c, {
    scope: "branch",
    workspace: c.w,
    item: a,
    includeArchived: false,
  });
  assert.equal(
    (await db.query("SELECT 1 FROM attachments WHERE sha256 IS NULL")).rowCount,
    0,
  );
  assert.equal(out.status.description!.summary.outside, 1);
  await other.call(out.path + "/download", undefined, 404);
  const archive = join(dir, "branch.zip");
  await writeFile(archive, out.bytes);
  const source = await readArchive(archive, dir, 32768, async () => {});
  assert(!JSON.stringify(source).includes("SECRET OTHER"));
  assert(!JSON.stringify(source).includes(d));
  const { path } = await upload(c, out.bytes);
  await other.call(path, undefined, 404);
  const plan: Plan = await c.call(path + "/plan", {
    selections: [pick(c.w, "w01", b)],
  });
  assert.equal(plan.summary.items, 4);
  await files.cleanup(db, Date.now() + 86400000);
  const requests = await Promise.all(
    Array.from({ length: 5 }, () =>
      c.call(path + "/commit", confirmation(plan)),
    ),
  );
  assert.equal(new Set(requests.map((r) => r.roots[0])).size, 1);
  const root = requests[0].roots[0],
    after: Snapshot = await c.call(c.path + "/snapshot");
  assert.equal(after.items.length, 9);
  assert.equal(BigInt(after.revision), BigInt(before.revision) + 1n);
  for (const item of before.items)
    assert.deepEqual(
      after.items.find((i) => i.id === item.id),
      item,
    );
  const item = after.items.find((i) => i.id === root)!;
  assert.equal(item.parentId, b);
  assert.equal(item.body, before.items.find((i) => i.id === a)!.body);
  const copied = after.items.filter((i) => i.parentId === root);
  assert.equal(copied[0].numberValue, "-99999999999999999999.0500");
  assert.equal(copied[0].dateValue, "2028-02-29");
  assert.equal(copied[0].dueOn, "2027-01-01");
  assert.equal(copied[0].taskStatus, "done");
  assert.equal(
    copied[0].completedAt,
    before.items.find((i) => i.id === b)!.completedAt,
  );
  assert.deepEqual(
    new Set(
      after.links
        .filter((l) => l.sourceId === root || l.targetId === root)
        .map((l) => l.targetId),
    ),
    new Set([root, copied[0].id]),
  );
  assert.equal(copied[1].unresolved?.length, 1);
  const docs = after.attachments.filter((n) => n.itemId === copied[2].id);
  assert.equal(docs.length, 2);
  for (const [i, file] of docs.entries()) {
    assert.equal(file.originalName, "café.txt");
    assert.equal(
      await c.call(
        c.path + "/items/" + file.itemId + "/attachments/" + file.id,
      ),
      "bytes" + i,
    );
  }
  assert.equal(
    (await c.call(c.path + "/items/" + root + "/history"))[0].action,
    "import",
  );
  const replay = await upload(c, out.bytes);
  assert(replay.status.repeat);
  const second = await c.call(replay.path + "/plan", {
    selections: [pick(c.w)],
  });
  await c.call(replay.path + "/commit", confirmation(second), 409);
  const again = await c.call(replay.path + "/commit", {
    ...confirmation(second),
    anotherCopy: true,
  });
  assert.notEqual(again.roots[0], root);
  await c.call(replay.path + "/archive", { operation: again.operation });
  assert.equal(
    (await db.query("SELECT archived FROM items WHERE id=$1", [again.roots[0]]))
      .rows[0].archived,
    true,
  );
  await c.call(path + "/archive", { operation: requests[0].operation }, 409);
  const referenceId = copied[1].unresolved![0];
  await send(c, copied[1].id, "1", "resolveLink", {
    referenceId,
    targetId: root,
  });
  const resolved = await c.call(c.path + "/items/" + copied[1].id);
  assert.deepEqual(resolved.unresolved, []);
  assert.deepEqual(resolved.outgoing, [root]);

  // Removing the last outgoing link on an existing item leaves it empty, and backups/restores handle emptied existing items cleanly.
  await send(c, copied[1].id, "2", "setLink", {
    targetId: root,
    present: false,
  });
  const emptied = await c.call(c.path + "/items/" + copied[1].id);
  assert.equal(emptied.body, "");
  assert.deepEqual(emptied.outgoing, []);

  // Also verify removing the last unresolved link (targetId: null) succeeds on an imported existing item,
  // and that an emptied existing item round-trips through backup export + restore.
  const emptyBackup = await download(c, {
    scope: "branch",
    workspace: c.w,
    item: copied[1].id,
    includeArchived: false,
  });
  assert.equal(
    emptyBackup.status.description!.sources[0].rows[0].label,
    "Untitled",
  );
  const emptyUpload = await upload(other, emptyBackup.bytes);
  const emptyPlan: Plan = await other.call(emptyUpload.path + "/plan", {
    selections: [pick(other.w)],
  });
  const emptyReceipt = await other.call(
    emptyUpload.path + "/commit",
    confirmation(emptyPlan),
  );
  const restoredEmpty = await other.call(
    other.path + "/items/" + emptyReceipt.roots[0],
  );
  assert.equal(restoredEmpty.body, "");
  assert.equal(restoredEmpty.numberValue, null);
  assert.deepEqual(restoredEmpty.outgoing, []);
  assert.deepEqual(restoredEmpty.attachments, []);

  // Restore a fresh copy of the unresolved link branch and remove its only unresolved reference cleanly.
  const third = await upload(c, out.bytes);
  const thirdPlan = await c.call(third.path + "/plan", {
    selections: [pick(c.w)],
  });
  const thirdCopy = await c.call(third.path + "/commit", {
    ...confirmation(thirdPlan),
    anotherCopy: true,
  });
  const afterThird: Snapshot = await c.call(c.path + "/snapshot");
  const unresolvedOnly = afterThird.items.find(
    (i) => i.parentId === thirdCopy.roots[0] && i.unresolved?.length === 1,
  )!;
  await send(c, unresolvedOnly.id, "1", "resolveLink", {
    referenceId: unresolvedOnly.unresolved![0],
    targetId: null,
  });
  assert.deepEqual(
    (await c.call(c.path + "/items/" + unresolvedOnly.id)).unresolved,
    [],
  );
});
test("single workspace, cross-account restore, empty space and archive flags", async (t) => {
  const { db, client, dir } = await fixture(t),
    c = await client("paul"),
    other = await client("other"),
    viewer = await client("viewer");
  const a = randomUUID(),
    b = randomUUID(),
    empty = randomUUID();
  await send(c, a, "0", "create", {
    body: "Historical secret",
    parentId: null,
  });
  await send(c, a, "1", "setText", { body: "Current" });
  await send(c, b, "0", "create", { numberValue: "0", parentId: a });
  await send(c, a, "2", "setArchived", { archived: true });
  await c.call("/workspaces", { id: empty, name: "Empty" });
  await c.call(
    c.path + "/members/" + viewer.actor,
    { role: "viewer" },
    200,
    "PUT",
  );
  const denied = job();
  await viewer.call(denied + "/export", { scope: "workspace", workspace: c.w });
  assert.equal(
    (await poll(viewer, denied, "failed")).problem?.code,
    "forbidden",
  );
  await c.call(job() + "/export", { scope: "account" }, 422);
  const blank = await download(c, { scope: "workspace", workspace: empty });
  assert.equal(blank.status.description!.summary.items, 0);
  const out = await download(c, { scope: "workspace", workspace: c.w });
  assert.equal(out.status.description!.summary.archived, 2);
  assert.equal(out.status.description!.sources.length, 1);
  const archive = join(dir, "workspace.zip");
  await writeFile(archive, out.bytes);
  const src = await readArchive(archive, dir, 32768, async () => {});
  assert(!JSON.stringify(src).includes("Historical secret"));
  const { path } = await upload(other, out.bytes);
  await other.call(
    path + "/plan",
    { selections: [pick(null), pick(other.w, "w02")] },
    422,
  );
  const plan = await other.call(path + "/plan", { selections: [pick(null)] });
  const first = await other.call(path + "/commit", confirmation(plan));
  assert.equal((await other.call(path)).receipts.length, 1);
  assert.equal(
    (await other.call(path + "/commit", confirmation(plan))).workspace,
    first.workspace,
  );
  const saved = await db.query(
    "SELECT body,archived,number_value,parent_id,id FROM items WHERE workspace_id=$1 ORDER BY parent_id NULLS FIRST",
    [first.workspace],
  );
  assert.equal(saved.rowCount, 2);
  assert.equal(saved.rows[0].archived, true);
  assert.equal(saved.rows[1].archived, false);
  assert.equal(saved.rows[1].parent_id, saved.rows[0].id);
  assert.equal(saved.rows[1].number_value, "0");
  const hidden = await download(other, {
    scope: "branch",
    workspace: first.workspace,
    item: saved.rows[1].id,
    includeArchived: true,
  });
  const prepared = await upload(c, hidden.bytes);
  const hiddenPlan = await c.call(prepared.path + "/plan", {
    selections: [pick(c.w)],
  });
  const hiddenCopy = await c.call(prepared.path + "/commit", {
    ...confirmation(hiddenPlan),
    acceptShared: true,
  });
  assert.equal(
    (
      await db.query("SELECT archived FROM items WHERE id=$1", [
        hiddenCopy.roots[0],
      ])
    ).rows[0].archived,
    true,
  );
  const again = await download(other, {
    scope: "workspace",
    workspace: first.workspace,
  });
  const check = await upload(c, again.bytes);
  const branch = check.status.description!.sources[0].rows[1];
  assert(branch.inherited);
  const next = await c.call(check.path + "/plan", {
    selections: [{ ...pick(c.w, "w01", null, branch.ref), keepHidden: false }],
  });
  assert.equal(next.summary.archived, 0);
  await c.call(check.path + "/commit", confirmation(next), 409);
  await c.call(check.path + "/commit", {
    ...confirmation(next),
    acceptShared: true,
  });
  assert.equal((await c.call(c.path + "/snapshot")).items.length, 1);
});

test("permissions, audience recheck, cancellation and import retry boundary", async (t) => {
  const { client, db } = await fixture(t);
  const c = await client("paul"),
    editor = await client("editor"),
    viewer = await client("viewer"),
    other = await client("other"),
    a = randomUUID(),
    b = randomUUID();
  await send(c, a, "0", "create", { parentId: null, body: "A" });
  await send(c, b, "0", "create", { parentId: a, body: "B" });
  await c.call(
    c.path + "/members/" + viewer.actor,
    { role: "viewer" },
    200,
    "PUT",
  );
  await c.call(
    c.path + "/members/" + editor.actor,
    { role: "editor" },
    200,
    "PUT",
  );
  const scope = {
    scope: "branch",
    workspace: c.w,
    item: a,
    includeArchived: false,
  } as const;
  const branch = await download(viewer, scope);
  await send(c, b, "1", "setArchived", { archived: true });
  await viewer.call(branch.path + "/download", undefined, 409);
  const active = await download(editor, scope);
  assert.equal(active.status.description?.summary.items, 1);
  assert(active.status.description?.exclusions.includes("Archived items"));
  const archived = { ...scope, includeArchived: true };
  const full = await download(c, archived);
  assert.equal(full.status.description?.summary.items, 2);
  assert.equal(full.status.description?.summary.archived, 1);
  const denied = job();
  await editor.call(denied + "/export", archived);
  assert.equal(
    (await poll(editor, denied, "failed")).problem?.code,
    "forbidden",
  );
  const pinned = zip(branch.bytes);
  pinned.set("workspace", c.w);
  pinned.set("parent", "root");
  assert.equal(
    (await viewer.call(job() + "/import", pinned, 403)).code,
    "forbidden",
  );
  const result = await upload(other, branch.bytes);
  await other.call(result.path + "/plan", { selections: [pick(c.w)] }, 404);
  const plan = await other.call(result.path + "/plan", {
    selections: [pick(other.w)],
  });
  await other.call(
    other.path + "/members/" + c.actor,
    { role: "viewer" },
    200,
    "PUT",
  );
  await other.call(result.path + "/commit", confirmation(plan), 409);
  await other.call(result.path + "/cancel", {});
  await other.call(result.path + "/commit", confirmation(plan), 409);
  assert.equal((await other.call(other.path + "/snapshot")).items.length, 0);
  const second = await upload(other, branch.bytes);
  const next = await other.call(second.path + "/plan", {
    selections: [pick(other.w)],
  });
  await db.query(
    "UPDATE transfer_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",
    [second.status.id],
  );
  await other.call(
    second.path + "/commit",
    { ...confirmation(next), acceptShared: true },
    409,
  );
  assert.equal((await other.call(second.path)).status, "closed");
  await other.call(
    second.path + "/import",
    zip(Buffer.from("something else")),
    409,
  );
  await c.call(c.path + "/members/" + viewer.actor, undefined, 200, "DELETE");
  await viewer.call(branch.path, undefined, 404);
});
test("a pinned import rejects changed retries and appends all roots in order", async (t) => {
  const { client, db } = await fixture(t);
  const c = await client("paul"),
    other = await client("other"),
    p = randomUUID();
  for (let i = 0; i < 2; i++)
    await send(c, randomUUID(), "0", "create", {
      parentId: null,
      body: "Same",
    });
  await send(other, p, "0", "create", { parentId: null, body: "Parent" });
  await send(other, randomUUID(), "0", "create", { parentId: p, body: "Same" });
  const archive = await download(c, { scope: "workspace", workspace: c.w });
  const path = job();
  function bound(parent: string) {
    const form = zip(archive.bytes);
    form.set("workspace", other.w);
    form.set("parent", parent);
    return form;
  }
  const imported = await other.call(path + "/import", bound(p));
  assert.deepEqual(await other.call(path + "/import", bound(p)), imported);
  assert.equal(
    (await other.call(path + "/import", bound("root"), 409)).code,
    "job_reused",
  );
  await poll(other, path);
  assert.equal(
    (await other.call(path + "/plan", { selections: [pick(other.w)] }, 422))
      .code,
    "destination_changed",
  );
  const plan = await other.call(path + "/plan", {
    selections: [pick(other.w, "w01", p)],
  });
  assert.equal(plan.duplicates, 2);
  const receipt = await other.call(path + "/commit", confirmation(plan));
  assert.deepEqual(await other.call(path + "/import", bound(p)), imported);
  assert.equal(
    (await other.call(path + "/import", bound("root"), 409)).code,
    "job_reused",
  );
  assert.equal(receipt.revision, "3");
  const children = await db.query(
    "SELECT * FROM items WHERE parent_id=$1 ORDER BY sort_key",
    [p],
  );
  assert.equal(children.rows.length, 3);
  assert.deepEqual(
    children.rows.slice(1).map((r) => r.id),
    receipt.roots,
  );
});
test("portable round trip at 5,000 items, 100 levels, 10,000 links and a private file", async (t) => {
  const { client, db } = await fixture(t),
    c = await client("paul"),
    other = await client("other");
  const id = (n: string) =>
    `('00000000-0000-4000-8000-'||lpad((${n})::text,12,'0'))::uuid`;
  await db.query(
    `INSERT INTO items(id,workspace_id,parent_id,sort_key,body,created_by,updated_by)
 SELECT ${id("n")},$1,CASE WHEN n BETWEEN 2 AND 100 THEN ${id("n-1")} END,n,'Note '||n,$2,$2 FROM generate_series(1,5000) n`,
    [c.w, c.actor],
  );
  await db.query(
    `INSERT INTO item_links(workspace_id,source_id,target_id,created_by)
 SELECT $1,${id("n")},${id("(n+k)%5000+1")},$2 FROM generate_series(1,5000) n CROSS JOIN generate_series(0,1) k`,
    [c.w, c.actor],
  );
  const form = new FormData();
  form.set("baseVersion", "1");
  form.set("mutationId", randomUUID());
  form.set("file", new Blob(["x".repeat(32000)]), "proof.txt");
  await c.call(
    c.path + "/items/00000000-0000-4000-8000-000000000100/attachments",
    form,
  );
  const start = performance.now();
  const { bytes } = await download(c, { scope: "workspace", workspace: c.w });
  const prepared = performance.now();
  const result = await upload(other, bytes);
  const plan = await other.call(result.path + "/plan", {
    selections: [pick(other.w)],
  });
  const ready = performance.now();
  const receipt = await other.call(result.path + "/commit", confirmation(plan));
  console.log({
    archiveBytes: bytes.length,
    exportMs: prepared - start,
    validateAndPlanMs: ready - prepared,
    commitMs: performance.now() - ready,
  });
  assert.equal(receipt.summary.items, 5000);
  assert.equal(receipt.summary.links, 10000);
  const snapshot = await other.call(other.path + "/snapshot");
  assert.equal(snapshot.items.length, 5000);
  assert.equal(snapshot.links.length, 10000);
  assert.equal(snapshot.attachments.length, 1);
});

test("file corruption aborts export, failures release staged bytes and missing reservations abort commit", async (t) => {
  const { client, db, dir, files } = await fixture(t),
    c = await client("paul");
  const form = new FormData();
  form.set("file", new Blob(["ticket"]), "ticket.txt");
  form.set("parentId", "root");
  form.set("baseVersion", "0");
  form.set("mutationId", randomUUID());
  await c.call(c.path + "/items/" + randomUUID() + "/attachments", form);
  const scope = { scope: "workspace", workspace: c.w } as const;
  const out = await download(c, scope);
  const key = (await db.query("SELECT object_key FROM attachments")).rows[0]
    .object_key;
  await writeFile(join(dir, key), "broken");
  const failed = job();
  await c.call(failed + "/export", scope);
  assert.equal((await poll(c, failed, "failed")).problem?.code, "file_changed");
  await c.call(failed + "/download", undefined, 409);
  const originalPut = files.put;
  const failedObjects: string[] = [];
  files.put = async (path, size, key) => {
    const object = await originalPut(path, size, key);
    failedObjects.push(object.slice("cms/".length));
    if (key) throw new Error("staging failure");
    return object;
  };
  const broken = job();
  await c.call(broken + "/import", zip(out.bytes));
  const failure = await poll(c, broken, "failed");
  files.put = originalPut;
  assert.equal(failedObjects.length, 2);
  async function remaining() {
    return (await readdir(join(dir, "cms"))).filter((object) =>
      failedObjects.includes(object),
    );
  }
  for (let i = 0; i < 100 && (await remaining()).length; i++) await wait(10);
  assert.deepEqual(await remaining(), []);
  assert.equal(
    (
      await db.query("SELECT 1 FROM transfer_objects WHERE job=$1", [
        failure.id,
      ])
    ).rowCount,
    0,
  );
  assert.equal((await db.query("SELECT 1 FROM items")).rowCount, 1);
  const result = await upload(c, out.bytes);
  const plan = await c.call(result.path + "/plan", { selections: [pick(c.w)] });
  const wrong = await c.call(result.path + "/plan", {
    selections: [pick(c.w)],
  });
  await c.call(result.path + "/commit", confirmation(plan), 409);
  const reserved = (
    await db.query(
      "SELECT object_key FROM transfer_objects WHERE job=$1 AND worker IS NOT NULL",
      [result.status.id],
    )
  ).rows[0].object_key;
  await db.query("DELETE FROM transfer_objects WHERE object_key=$1", [
    reserved,
  ]);
  await c.call(result.path + "/commit", confirmation(wrong), 409);
  assert.equal((await db.query("SELECT 1 FROM items")).rowCount, 1);
  await c.call(result.path + "/cancel", {});
});
test(
  "a stopping worker finishes its active job and leaves the next job queued",
  { timeout: 10000 },
  async (t) => {
    const { client, db, files } = await fixture(t),
      c = await client("paul");
    const { transaction, register } = await import("@cms/core");
    const scope = { scope: "workspace", workspace: c.w } as const;
    for (let i = 0; i < 2; i++)
      await transaction(db, (conn) =>
        register(
          conn,
          { actor: c.actor, id: randomUUID() },
          {
            kind: "export",
            scope,
            digest: "test",
          },
        ),
      );
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    const put = files.put;
    files.put = async (...args) => {
      started.resolve();
      await finish.promise;
      return put(...args);
    };
    const worker = transferWorker(db, files, 32768);
    worker();
    await started.promise;
    worker.stop();
    worker();
    finish.resolve();
    await worker.idle();
    assert.deepEqual(
      (await db.query("SELECT status FROM transfer_jobs ORDER BY status")).rows,
      [{ status: "queued" }, { status: "ready" }],
    );
  },
);
test("a device tree can use planning, validation, reservations and the same commit without a ZIP", async (t) => {
  const { client, db } = await fixture(t),
    c = await client("paul");
  const key = { actor: c.actor, id: randomUUID() };
  const {
    transaction,
    register,
    claim,
    prepareSource,
    finish,
    planTransfer,
    commitBatch,
  } = await import("@cms/core");
  const job = await transaction(db, async (conn) => {
    await register(conn, key, {
      kind: "import",
      key: "cms/" + randomUUID(),
      digest: "test",
    });
    return (await claim(conn))!;
  });
  const now = new Date().toISOString();
  const info = { scope: "workspace" as const, exportedAt: now, exclusions: [] };
  const source = prepareSource(
    [
      {
        name: "Temporary",
        ref: "w01",
        revision: "1",
        roots: [{ ref: "n01", hiddenByAncestor: false }],
        nodes: [
          {
            body: "Guest note",
            ref: "n01",
            parent: null,
            order: "1",
            createdAt: now,
            updatedAt: now,
            archived: false,
            taskStatus: null,
            dueOn: null,
            completedAt: null,
            dateValue: null,
            numberValue: "0",
            outgoing: [],
            unresolved: [],
            attachments: [],
            extensions: {},
          },
        ],
      },
    ],
    {},
    info,
  );
  assert.throws(
    () =>
      prepareSource(
        source.forest,
        {},
        { ...info, exclusions: ["before\0after"] },
      ),
    { reason: "invalid_description" },
  );
  await db.query(
    "UPDATE transfer_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",
    [key.id],
  );
  const successor = await transaction(db, claim);
  assert(successor);
  await transaction(db, (conn) => finish(conn, job, source));
  assert.equal(
    (await db.query("SELECT status FROM transfer_jobs WHERE id=$1", [key.id]))
      .rows[0].status,
    "working",
  );
  await transaction(db, (conn) => finish(conn, successor, source));
  const plan = await transaction(db, (conn) =>
    planTransfer(conn, key, [pick(c.w)]),
  );
  const receipt = await commitBatch(db, key, confirmation(plan));
  assert.equal(
    (await c.call(c.path + "/items/" + receipt.roots[0])).body,
    "Guest note",
  );
});

test("custom task labels survive a ZIP into another workspace as plain text", async (t) => {
  const { client } = await fixture(t);
  const c = await client("paul"),
    to = await client("other");
  const taskStatus = "Check <draft> & send";
  await send(c, randomUUID(), "0", "create", { parentId: null, taskStatus });
  const backup = await download(c, { scope: "workspace", workspace: c.w });
  const html = strFromU8(unzipSync(backup.bytes)["index.html"]);
  assert.match(html, /Check &lt;draft&gt; &amp; send/);
  assert(!html.includes(taskStatus));
  const { path } = await upload(to, backup.bytes);
  const plan: Plan = await to.call(path + "/plan", {
    selections: [pick(to.w)],
  });
  await to.call(path + "/commit", confirmation(plan));
  const restored: Snapshot = await to.call(to.path + "/snapshot");
  assert.deepEqual(restored.taskStatuses, [taskStatus]);
  assert.equal(restored.items[0].taskStatus, taskStatus);
  assert.equal(restored.items[0].completedAt, null);
});

test("manual ranks and automatic and inherited lists survive a ZIP into another account", async (t) => {
  const { client } = await fixture(t);
  const c = await client("paul"),
    to = await client("other");
  const a = randomUUID(),
    b = randomUUID(),
    x = randomUUID(),
    y = randomUUID(),
    z = randomUUID();
  for (const [id, body, parentId] of [
    [a, "Zoo", null],
    [b, "Art", null],
    [x, "A", a],
    [y, "B", a],
    [z, "C", a],
  ] as const)
    await send(c, id, "0", "create", { body, parentId });
  await send(c, z, "1", "move", {
    parentId: a,
    slot: { mode: "manual", afterId: x, beforeId: y },
  });
  await send(c, a, "1", "setSort", { mode: "manual" });
  await send(c, c.w, "1", "setRootSort", { mode: "name" });
  const backup = await download(c, { scope: "workspace", workspace: c.w });
  const { path } = await upload(to, backup.bytes);
  const plan: Plan = await to.call(path + "/plan", {
    selections: [pick(null)],
  });
  const result = await to.call(path + "/commit", confirmation(plan));
  const restored: Snapshot = await to.call(
    "/workspaces/" + result.workspace + "/snapshot",
  );
  assert.equal(restored.rootSort, "name");
  assert.deepEqual(
    restored.items.map((i) => i.body),
    ["Art", "Zoo", "A", "C", "B"],
  );
  const copy = restored.items.find((i) => i.body === "Zoo")!;
  assert.equal(copy.childSort, "manual");
  const source: Snapshot = await c.call(c.path + "/snapshot");
  for (const i of restored.items) {
    assert.equal(
      i.sortDate,
      source.items.find((o) => o.body === i.body)?.sortDate,
    );
  }
  await to.call("/workspaces/" + result.workspace + "/commands", {
    op: "setRootSort",
    itemId: result.workspace,
    baseVersion: restored.sortVersion,
    mutationId: randomUUID(),
    data: { mode: "manual" },
  });
  const manualRestore: Snapshot = await to.call(
    "/workspaces/" + result.workspace + "/snapshot",
  );
  assert.deepEqual(
    manualRestore.items.filter((i) => i.parentId === null).map((i) => i.body),
    ["Zoo", "Art"],
  );
});
