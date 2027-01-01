import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { migrate, readMigrations, verifySchema, SchemaError } from "@cms/core";
import { assertSchemaContract, migrationBase } from "@cms/core/testing";
import { poolFor } from "../server/config.ts";
import { pgEnv, testAdminUrl } from "../server/test-database.ts";

async function emptyDatabase(t: TestContext) {
  const url = testAdminUrl();
  const admin = poolFor(url.href);
  const name = "cms_test_" + randomUUID().replaceAll("-", "");
  try {
    await admin.query("CREATE DATABASE " + name);
  } catch (err) {
    await admin.end();
    throw err;
  }
  url.pathname = "/" + name;
  const db = poolFor(url.href);
  t.after(async () => {
    await db.end();
    try {
      await admin.query("DROP DATABASE " + name);
    } finally {
      await admin.end();
    }
  });
  async function schema() {
    const { stdout } = await promisify(execFile)(
      "pg_dump",
      ["--schema-only", "--no-owner", "--no-privileges"],
      { env: pgEnv(url) },
    );
    // pg_dump generates a random key to protect psql metacommands.
    return stdout.replace(/^\\(?:un)?restrict \S+$/gm, "");
  }
  return { db, schema };
}

test("populated target upgrades to the same schema as a clean install", async (t) => {
  const files = await readMigrations();
  const base = migrationBase(files, process.env.CMS_MIGRATION_BASE);
  const clean = await emptyDatabase(t);
  await migrate(clean.db);
  const schema = await clean.schema();
  assertSchemaContract(schema);
  const upgrade = await emptyDatabase(t);
  const { db } = upgrade;
  await migrate(db, base);
  const ids = Array.from({ length: 5 }, () => randomUUID());
  const [actor, w, parent, child, mutation] = ids;
  await db.query(
    "INSERT INTO accounts(id,auth_subject,password_hash) VALUES($1,'fixture','fixture')",
    [actor],
  );
  await db.query(
    "INSERT INTO workspaces(id,owner_id,name) VALUES($1,$2,'Fixture')",
    [w, actor],
  );
  await db.query(
    `INSERT INTO items(id,workspace_id,created_by,updated_by,body,sort_key,parent_id,archived,task_status,completed_at) VALUES
    ($3,$2,$1,$1,'parent',1,NULL,true,'open',NULL),($4,$2,$1,$1,'child',2,$3,false,'done',now())`,
    [actor, w, parent, child],
  );
  await db.query(
    "INSERT INTO item_links(workspace_id,source_id,target_id,created_by) VALUES($2,$3,$4,$1)",
    [actor, w, parent, child],
  );
  await db.query(
    `INSERT INTO attachments(id,workspace_id,item_id,object_key,original_name,media_type,byte_size,created_by)
    VALUES(gen_random_uuid(),$2,$3,'object','test','text/plain',1,$1)`,
    [actor, w, child],
  );
  await db.query(
    `INSERT INTO item_revisions(workspace_id,item_id,version,actor_id,mutation_id,action,state,change)
    VALUES($2,$3,1,$1,$4,'create','{}','{}')`,
    [actor, w, child, mutation],
  );
  await db.query(
    `INSERT INTO mutation_receipts(workspace_id,actor_id,mutation_id,request_hash,result)
    VALUES($2,$1,$3,'fixture','{"ok":true}')`,
    [actor, w, mutation],
  );

  // Repeat a query against the previous schema after upgrading, including hidden content.
  const read = async () =>
    (
      await db.query(
        `SELECT p.body, p.archived, p.task_status AS parent_status, c.body AS child, c.version, c.task_status, c.completed_at, f.object_key, r.state, m.result
    FROM items p JOIN items c ON c.parent_id=p.id
    JOIN item_links l ON l.source_id=p.id AND l.target_id=c.id
    JOIN attachments f ON f.item_id=c.id
    JOIN item_revisions r ON r.item_id=c.id
    JOIN mutation_receipts m ON m.mutation_id=r.mutation_id
    WHERE p.created_by=$1 AND p.workspace_id=$2 AND p.id=$3 AND c.id=$4 AND r.mutation_id=$5`,
        ids,
      )
    ).rows;
  const before = await read();
  assert.equal(before.length, 1);
  await migrate(db);
  await migrate(db);
  assert.equal(await verifySchema(db), 0);
  assert.equal(await verifySchema(db, base), files.length - base.length);
  assert.deepEqual(await read(), before);
  assert.equal(await upgrade.schema(), schema);
});

test("reject bad numbering and roll back the whole batch, including its ledger", async (t) => {
  const { db } = await emptyDatabase(t);
  const first = {
    name: "001_probe.sql",
    sql: "CREATE TABLE test_probe(id integer)",
  };
  const fail = { name: "002_fail.sql", sql: "SELECT 1/0" };
  for (const invalid of [[first, first], [fail], []]) {
    await assert.rejects(
      migrate(db, invalid),
      (e) => e instanceof SchemaError && e.reason === "invalid",
    );
  }
  await assert.rejects(migrate(db, [first, fail]), { code: "22012" });
  const { rows } = await db.query(
    "SELECT to_regclass('test_probe') AS probe, to_regclass('schema_migrations') AS ledger",
  );
  assert.deepEqual(rows, [{ probe: null, ledger: null }]);
});

test("migration runner rejects divergent, incomplete and changed history", async (t) => {
  const { db } = await emptyDatabase(t);
  const first = { name: "001_probe.sql", sql: "SELECT 1" };
  const second = { name: "002_followup.sql", sql: "SELECT 2" };
  await migrate(db, [first, second]);
  await assert.rejects(
    migrate(db, [{ ...first, sql: "SELECT 0" }, second]),
    (e) => e instanceof SchemaError && e.reason === "modified",
  );
  await assert.rejects(
    migrate(db, [first, { ...second, name: "002_renamed.sql" }]),
    /history diverged/,
  );
  await db.query("DELETE FROM schema_migrations WHERE name=$1", [first.name]);
  await assert.rejects(migrate(db, [first, second]), /history has gaps/);
});
