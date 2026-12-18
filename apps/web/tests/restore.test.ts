import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cp, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fixture } from "./fixture.ts";
import { snapshot, transaction } from "@cms/core";
import assert from "node:assert/strict";
const exec = promisify(execFile);

test("restore logical dump and private object copy into independent targets", async (t) => {
  const source = await fixture(t),
    dest = await fixture(t);
  const { call, actor, w, path } = await source.client("paul");
  const id = randomUUID(),
    file = new FormData();
  file.set("mutationId", randomUUID());
  file.set("baseVersion", "0");
  file.set("parentId", "root");
  file.set("file", new Blob(["local drill"]), "drill.txt");
  await call(path + "/items/" + id + "/attachments", file);
  const dump = join(source.dir, "db.dump");
  const pgEnv = (url: URL) => ({
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGDATABASE: url.pathname.slice(1),
    ...(url.username ? { PGUSER: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { PGPASSWORD: decodeURIComponent(url.password) } : {}),
  });
  await exec(
    "pg_dump",
    ["--format=custom", "--exclude-table-data=public.session", "--file", dump],
    { env: pgEnv(source.url) },
  );
  await cp(join(source.dir, "cms"), join(dest.dir, "cms"), { recursive: true });
  assert.match(dest.url.pathname, /^\/cms_test_[a-f0-9]{32}$/);
  await exec(
    "pg_restore",
    [
      "--clean",
      "--if-exists",
      "--no-owner",
      "--exit-on-error",
      "-d",
      dest.url.pathname.slice(1),
      dump,
    ],
    { env: pgEnv(dest.url) },
  );
  const restored = await transaction(
    dest.db,
    (db) => snapshot(db, actor, w),
    true,
  );
  assert.equal(restored.items[0].id, id);
  assert.equal(restored.attachments.length, 1);
  assert.equal((await dest.db.query("SELECT * FROM session")).rowCount, 0);
  const key = (await dest.db.query("SELECT object_key FROM attachments"))
    .rows[0].object_key;
  assert.equal(await readFile(join(dest.dir, key), "utf8"), "local drill");
});
