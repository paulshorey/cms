import { requireThat, type DB } from "./db.ts";
import { active } from "./read.ts";
import {
  defaultSort,
  freshDate,
  movedDate,
  sortDateSchema,
  type Slot,
  type SortMode,
} from "./order.ts";
import type { Space, RequestCommand } from "./model.ts";

export async function modeFor(
  db: DB,
  space: Space,
  parent: string | null,
): Promise<SortMode> {
  if (!parent) return space.rootSort ?? defaultSort;
  const r = await db.query<{ mode: SortMode | null }>(
    `WITH RECURSIVE chain AS (
 SELECT parent_id,child_sort mode FROM items WHERE workspace_id=$1 AND id=$2
 UNION ALL SELECT i.parent_id,i.child_sort FROM chain c JOIN items i ON i.id=c.parent_id
 WHERE i.workspace_id=$1 AND c.mode IS NULL)
 SELECT mode FROM chain WHERE mode IS NOT NULL LIMIT 1`,
    [space.id, parent],
  );
  return r.rows[0]?.mode ?? space.rootSort ?? defaultSort;
}

export async function place(
  db: DB,
  space: Space,
  id: string,
  parent: string | null,
  intent: { created: number } | { previous: string; slot?: Slot },
) {
  const { created, previous, slot } =
    "created" in intent
      ? { ...intent, previous: undefined, slot: undefined }
      : { ...intent, created: undefined };
  if (parent) await active(db, space.id, parent);
  const w = space.id;
  const mode =
    created === undefined ? await modeFor(db, space, parent) : defaultSort;
  if (slot) requireThat(slot.mode === mode, 409, "sorting_changed");
  const key = (
    await db.query(
      `SELECT coalesce(max(sort_key),0)+1 AS key FROM items
 WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2`,
      [w, parent],
    )
  ).rows[0].key as string;
  const rows = (
    await db.query<{
      id: string;
      sortKey: string;
      sortDate: string;
      archived: boolean;
    }>(
      `
 SELECT id,sort_key "sortKey",sort_date "sortDate",archived FROM items
 WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND id<>$3
 AND ($4::bigint IS NULL OR (sort_date>=$4 AND sort_date<$4+1))
 ORDER BY sort_date,sort_key,id`,
      [w, parent, id, created ?? null],
    )
  ).rows;
  const date =
    created !== undefined
      ? freshDate(rows, created)
      : movedDate(rows, mode, slot, previous);
  requireThat(date !== undefined, 409, "position_changed");
  requireThat(
    sortDateSchema.safeParse(date).success,
    409,
    "position_exhausted",
  );
  return { sortKey: key, sortDate: date };
}

type PolicyEdit = Extract<RequestCommand, { op: "setSort" | "setRootSort" }>;
// Explicitly replacing descendant overrides is one reviewed, atomic command.
// Inherited settings need no writes. An archived branch is never edited here.
export async function clearOverrides(
  db: DB,
  w: string,
  actor: string,
  c: PolicyEdit,
  apiKeyId?: string,
) {
  const reviewed = c.data.reset;
  if (!reviewed) return false;
  const parent = c.op === "setRootSort" ? null : c.itemId;
  const overrides = (
    await db.query<{ id: string; version: string }>(
      `WITH RECURSIVE branch AS (
 SELECT id,child_sort,version FROM items WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND NOT archived
 UNION ALL SELECT i.id,i.child_sort,i.version FROM branch b JOIN items i ON i.parent_id=b.id
 WHERE i.workspace_id=$1 AND NOT i.archived)
 SELECT id,version FROM branch WHERE child_sort IS NOT NULL`,
      [w, parent],
    )
  ).rows;
  const expected = new Map(reviewed.map((x) => [x.id, x.version]));
  requireThat(
    expected.size === reviewed.length &&
      overrides.length === expected.size &&
      overrides.every((i) => expected.get(i.id) === i.version),
    409,
    "sorting_changed",
  );
  if (!overrides.length) return false;
  await db.query(
    `WITH cleared AS (
 UPDATE items SET child_sort=NULL,version=version+1,updated_by=$2,updated_at=clock_timestamp()
 WHERE workspace_id=$1 AND id=ANY($4::uuid[]) RETURNING *)
 INSERT INTO item_revisions(workspace_id,item_id,version,actor_id,api_key_id,mutation_id,action,state,change)
 SELECT $1,id,version,$2,$5,$3,'setSort',jsonb_build_object('body',body,'parentId',parent_id,
 'sortKey',sort_key::text,'sortDate',sort_date::text,'childSort',NULL,'archived',archived,
 'numberValue',number_value::text,'dateValue',date_value,'taskStatus',task_status,'dueOn',due_on,'completedAt',completed_at),
 '{"inherited":true}' FROM cleared`,
    [w, actor, c.mutationId, overrides.map((x) => x.id), apiKeyId ?? null],
  );
  return true;
}
