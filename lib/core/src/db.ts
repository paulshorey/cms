import pg from "pg";
import { readFile, readdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Role, Space } from "./model.ts";
pg.types.setTypeParser(1082, (s) => s);
pg.types.setTypeParser(1114, (s) => new Date(s.replace(" ", "T") + "Z"));
pg.types.setTypeParser(1184, (s) => new Date(s).toISOString());
export type DB = pg.PoolClient;
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}
export class Fault extends Error {
  constructor(
    public status: number,
    public code: string,
    public details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}
export function requireThat(
  ok: unknown,
  status = 404,
  code = "unavailable",
): asserts ok {
  if (!ok) throw new Fault(status, code);
}
export async function transaction<T>(
  pool: pg.Pool,
  fn: (db: DB) => Promise<T>,
  read = false,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const db = await pool.connect();
    try {
      await db.query(
        read
          ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
          : "BEGIN ISOLATION LEVEL READ COMMITTED",
      );
      await db.query("SET LOCAL TIME ZONE 'UTC'");
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      const e = err as pg.DatabaseError;
      if (e.code === "23514" && e.message === "content_required")
        throw new Fault(422, "content_required");
      if (!["40001", "40P01"].includes(e.code ?? "") || attempt >= 2) throw err;
    } finally {
      db.release();
    }
    await wait(20 * (attempt + 1) + Math.random() * 40);
  }
}
async function migrationEntries() {
  const path = new URL("../migrations/", import.meta.url);
  const names = (await readdir(path)).filter((n) => n.endsWith(".sql")).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(new URL(name, path), "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      return { name, sql, hash };
    }),
  );
}
export async function verifySchema(pool: pg.Pool) {
  const entries = await migrationEntries();
  let rows: { name: string; sha: string }[];
  try {
    rows = (
      await pool.query<{ name: string; sha: string }>(
        "SELECT name, sha FROM schema_migrations",
      )
    ).rows;
  } catch (err) {
    if ((err as pg.DatabaseError).code === "42P01") {
      throw new SchemaError(
        "Database is missing required migrations: " +
          entries.map((e) => e.name).join(", ") +
          ". Run pnpm db:migrate.",
      );
    }
    throw err;
  }
  const applied = new Map(rows.map((r) => [r.name, r.sha]));
  const missing: string[] = [];
  for (const { name, hash } of entries) {
    const sha = applied.get(name);
    if (sha === undefined) missing.push(name);
    else if (sha !== hash) throw new SchemaError("Modified migration " + name);
  }
  if (missing.length) {
    throw new SchemaError(
      "Database is missing required migrations: " +
        missing.join(", ") +
        ". Run pnpm db:migrate.",
    );
  }
}
export async function migrate(pool: pg.Pool) {
  const entries = await migrationEntries();
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(1891401521)");
    await db.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations(name text primary key, sha text not null, applied_at timestamptz default now())",
    );
    for (const { name, sql, hash } of entries) {
      const existing = (
        await db.query("SELECT sha FROM schema_migrations WHERE name=$1", [
          name,
        ])
      ).rows[0];
      if (existing) {
        if (existing.sha !== hash)
          throw new SchemaError("Modified migration " + name);
        continue;
      }
      await db.query(sql);
      await db.query("INSERT INTO schema_migrations(name,sha) VALUES($1,$2)", [
        name,
        hash,
      ]);
    }
  });
}
export async function provision(pool: pg.Pool, subject: string, hash: string) {
  return transaction(pool, async (db) => {
    const row = (
      await db.query(
        "INSERT INTO accounts(auth_subject,password_hash) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id",
        [subject, hash],
      )
    ).rows[0];
    if (row)
      await db.query(
        "INSERT INTO workspaces(id,owner_id,name) VALUES($1,$2,'Personal')",
        [randomUUID(), row.id],
      );
    return row?.id as string | undefined;
  });
}
const accessible = `SELECT w.id,w.name,w.revision,w.root_sort "rootSort",w.sort_version "sortVersion",CASE WHEN owner_id=$1 THEN 'owner' ELSE m.role END role FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.account_id=$1 WHERE (owner_id=$1 OR m.role IS NOT NULL)`;
export async function spaces(db: DB, actor: string) {
  return (
    await db.query<Space>(accessible + " ORDER BY w.created_at,w.id", [actor])
  ).rows;
}
export async function createSpace(
  db: DB,
  actor: string,
  id: string,
  name: string,
) {
  await db.query(
    "INSERT INTO workspaces(id,owner_id,name) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [id, actor, name],
  );
  const row = (
    await db.query(
      "SELECT id,name,revision,'owner' role FROM workspaces WHERE id=$1 AND owner_id=$2 AND name=$3",
      [id, actor, name],
    )
  ).rows[0];
  requireThat(row, 409, "workspace_conflict");
  return row;
}
export async function access(
  db: DB,
  actor: string,
  w: string,
  need: Role,
  lock = false,
) {
  if (lock)
    await db.query("SELECT id FROM workspaces WHERE id=$1 FOR NO KEY UPDATE", [
      w,
    ]);
  const space = (await db.query<Space>(accessible + " AND w.id=$2", [actor, w]))
    .rows[0];
  requireThat(space);
  requireThat(
    space.role === "owner" || need === "viewer" || space.role === need,
    403,
    "forbidden",
  );
  return space;
}
export async function membership(
  db: DB,
  actor: string,
  w: string,
  account: string,
  role: "viewer" | "editor" | null,
  aroundWrite?: <T>(db: DB, run: () => Promise<T>) => Promise<T>,
) {
  await access(db, actor, w, "owner", true);
  const apply = async () => {
    requireThat(actor !== account, 422, "owner_role");
    const result = role
      ? await db.query(
          `INSERT INTO workspace_members(workspace_id,account_id,role,granted_by)
   SELECT $1,id,$3,$4 FROM accounts WHERE id=$2 ON CONFLICT(workspace_id,account_id) DO UPDATE
   SET role=excluded.role,granted_by=$4,granted_at=now() WHERE workspace_members.role<>excluded.role`,
          [w, account, role, actor],
        )
      : await db.query(
          "DELETE FROM workspace_members WHERE workspace_id=$1 AND account_id=$2",
          [w, account],
        );
    if (role && !result.rowCount)
      requireThat(
        (
          await db.query(
            "SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND account_id=$2",
            [w, account],
          )
        ).rowCount,
      );
    if (result.rowCount) {
      if (role !== "editor") {
        await db.query(
          `UPDATE workspace_editor_leases
           SET released_at = clock_timestamp()
           WHERE workspace_id = $1 AND account_id = $2 AND released_at IS NULL`,
          [w, account],
        );
      }
      await db.query("UPDATE workspaces SET revision=revision+1 WHERE id=$1", [
        w,
      ]);
    }
    return { changed: !!result.rowCount };
  };
  return aroundWrite ? aroundWrite(db, apply) : apply();
}
