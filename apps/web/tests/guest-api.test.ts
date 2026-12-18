import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fixture } from "./fixture.ts";

const checksum = (s: string) => createHash("sha256").update(s).digest("hex");
const now = "2027-01-01T00:00:00.000Z";
function body(
  secret: string,
  workspace: string,
  revision = "0",
  attachment = false,
) {
  const file = {
    ref: "f01",
    createdAt: now,
    originalName: "notes.txt",
    mediaType: "text/plain",
    byteSize: "3",
    path: "files/f01-notes.txt",
  };
  const wire = JSON.stringify({
    secret,
    target: { workspace, revision, parent: null, shared: false },
    hashes: attachment ? { f01: checksum("abc") } : {},
    forest: [
      {
        ref: "w01",
        name: "Temporary",
        revision: "1",
        roots: [{ ref: "n01", hiddenByAncestor: false }],
        nodes: [
          {
            ref: "n01",
            body: attachment ? "" : "Trip",
            parent: null,
            order: "1",
            archived: false,
            numberValue: null,
            dateValue: null,
            taskStatus: null,
            dueOn: null,
            completedAt: null,
            createdAt: now,
            updatedAt: now,
            outgoing: [],
            unresolved: [],
            extensions: {},
            attachments: attachment ? [file] : [],
          },
        ],
      },
    ],
  });
  return new Blob([wire], { type: "application/octet-stream" });
}
const confirm = (plan: { planId: string; operation: string }) => ({
  planId: plan.planId,
  operation: plan.operation,
  anotherCopy: false,
  acceptShared: false,
});
test("guest API rejects public writes, binds the plan and atomically claims a single copy across accounts", async (t) => {
  const { client, origin, db } = await fixture(t);
  const a = await client("paul"),
    b = await client("other");
  const secret = randomBytes(32).toString("hex"),
    id = randomUUID(),
    path = "/guest/" + id;
  const first = body(secret, a.w);
  const response = await fetch(origin + "/api/v1" + path, {
    method: "POST",
    headers: { "X-CMS": "1" },
    body: first,
  });
  assert.equal(response.status, 401);
  const plan = await a.call(path, first);
  assert.equal(plan.digest, checksum(await first.text()));
  assert.deepEqual(await a.call(path, first), plan);
  await a.call(path, body(secret, a.w, "2"), 409);
  await a.call(path, first, 403, "POST", b.actor);
  await b.call(path, undefined, 404);
  await a.call(
    "/transfers/" + id + "/plan",
    {
      selections: [
        {
          source: "w01",
          workspace: a.w,
          parent: null,
          keepHidden: true,
          root: null,
        },
      ],
    },
    409,
  );
  const planB = await b.call(path, body(secret, b.w));
  const commit = "/transfers/" + id + "/commit";
  const result = await a.call(commit, confirm(plan));
  assert.deepEqual((await a.call(commit, confirm(plan))).roots, result.roots);
  assert.equal(
    (await b.call(commit, confirm(planB), 409)).code,
    "already_claimed",
  );
  assert.equal((await b.call(b.path + "/snapshot")).items.length, 0);
  assert.equal((await a.call(a.path + "/snapshot")).items.length, 1);
  const claims = await db.query("SELECT secret_digest FROM guest_claims");
  assert.equal(claims.rowCount, 1);
  assert(claims.rows[0].secret_digest === checksum(secret));
  assert.equal((await a.call(path)).status, "complete");
});
test("staged files are checked, retries are idempotent and cancellation and expiry cannot commit", async (t) => {
  const { client, db } = await fixture(t),
    a = await client("paul");
  const secret = randomBytes(32).toString("hex");
  for (const action of ["cancel", "expire", "finish"]) {
    const id = randomUUID(),
      path = "/guest/" + id,
      root = "/transfers/" + id;
    const plan = await a.call(path, body(secret, a.w, "0", true));
    assert.deepEqual(plan.missing, ["f01"]);
    await a.call(root + "/commit", confirm(plan), 422);
    function form(contents: string) {
      const data = new FormData();
      data.set("file", new Blob([contents]), "original.txt");
      return data;
    }
    await a.call(path + "/files/f01", form("xyz"), 422);
    assert.deepEqual((await a.call(path)).missing, ["f01"]);
    for (let retry = 0; retry < 2; retry++)
      await a.call(path + "/files/f01", form("abc"));
    assert.deepEqual((await a.call(path)).missing, []);
    assert.equal(
      (
        await db.query("SELECT object_key FROM transfer_objects WHERE job=$1", [
          id,
        ])
      ).rowCount,
      1,
    );
    if (action === "finish") {
      const results = await Promise.all([
        a.call(root + "/commit", confirm(plan)),
        a.call(root + "/commit", confirm(plan)),
      ]);
      assert.deepEqual(results[0].roots, results[1].roots);
      const data = await a.call(a.path + "/snapshot");
      assert.equal(data.attachments.length, 1);
      assert.equal(data.items.length, 1);
      assert.equal(data.items[0].body, "");
    } else {
      if (action === "cancel") await a.call(root + "/cancel", {});
      else
        await db.query(
          "UPDATE transfer_jobs SET expires_at=now() WHERE id=$1",
          [id],
        );
      assert.equal((await a.call(path)).status, "closed");
      await a.call(root + "/commit", confirm(plan), 409);
      assert.equal((await a.call(a.path + "/snapshot")).items.length, 0);
    }
  }
});

test("a cancellation that beats registration closes the original intent permanently", async (t) => {
  const { client } = await fixture(t);
  const c = await client("paul"),
    id = randomUUID(),
    path = "/guest/" + id;
  const wire = body(randomBytes(32).toString("hex"), c.w);
  const digest = checksum(await wire.text());
  assert.equal((await c.call(path + "/cancel", { digest })).status, "closed");
  assert.equal((await c.call(path, wire)).status, "closed");
  assert.equal((await c.call(c.path + "/snapshot")).items.length, 0);
});
