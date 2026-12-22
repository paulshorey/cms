import { sortedTree } from "./order.ts";
import { modeFor } from "./ordering.ts";
import type { DB } from "./db.ts";
import { access, requireThat } from "./db.ts";
import type { Item, FileInfo, Detail, Link, Snapshot, Space } from "./model.ts";

export const itemColumns = `i.id,i.body,i.parent_id "parentId",i.version,i.archived,i.sort_key "sortKey",i.sort_date "sortDate",i.child_sort "childSort",i.number_value "numberValue",i.date_value "dateValue",i.task_status "taskStatus",i.completed_at "completedAt",i.due_on "dueOn",i.created_by "createdBy",i.updated_by "updatedBy",i.created_at "createdAt",i.updated_at "updatedAt",i.source_created_at "sourceCreatedAt",i.source_updated_at "sourceUpdatedAt"`;
export const fileColumns = `a.id,a.item_id "itemId",a.byte_size "byteSize",a.created_at "createdAt",a.created_by "createdBy",a.media_type "mediaType",a.original_name "originalName"`;
const visibleColumns =
  itemColumns +
  `,ARRAY(SELECT id FROM unresolved_links u WHERE u.source_id=i.id ORDER BY id) unresolved`;
export async function active(db: DB, w: string, id: string) {
  const item = (
    await db.query<Item>(
      `SELECT ${visibleColumns} FROM items i JOIN active_ids($1) v ON v.id=i.id WHERE i.workspace_id=$1 AND i.id=$2`,
      [w, id],
    )
  ).rows[0];
  requireThat(item);
  return item;
}
async function relations(db: DB, w: string, id: string | null) {
  const links = (
    await db.query<Link>(
      `WITH visible AS MATERIALIZED (SELECT id FROM active_ids($1))
 SELECT source_id "sourceId",target_id "targetId" FROM item_links
 JOIN visible s ON s.id=source_id JOIN visible t ON t.id=target_id
 WHERE workspace_id=$1 AND ($2::uuid IS NULL OR source_id=$2 OR target_id=$2)`,
      [w, id],
    )
  ).rows;
  const attachments = (
    await db.query<FileInfo>(
      `SELECT ${fileColumns} FROM attachments a JOIN active_ids($1) v ON v.id=a.item_id
 WHERE workspace_id=$1 AND removed_at IS NULL AND ($2::uuid IS NULL OR item_id=$2) ORDER BY a.import_order NULLS LAST,a.created_at,a.id`,
      [w, id],
    )
  ).rows;
  return { links, attachments };
}
export async function snapshotMeta(
  db: DB,
  actor: string,
  w: string,
  rootId?: string,
) {
  const space = await access(db, actor, w, "viewer");
  const root = rootId ? await active(db, w, rootId) : undefined;
  return { space, root };
}
export async function snapshotFor(
  db: DB,
  space: Space,
  root?: Item,
): Promise<Snapshot> {
  const w = space.id;
  if (root) {
    const items = (
      await db.query<Item>(
        `WITH RECURSIVE branch(id) AS (
  SELECT $2::uuid
  UNION ALL
  SELECT i.id FROM items i JOIN branch b ON b.id=i.parent_id WHERE i.workspace_id=$1 AND NOT i.archived
 )
 SELECT ${visibleColumns} FROM items i JOIN branch b ON b.id=i.id WHERE i.workspace_id=$1 ORDER BY i.sort_date,i.sort_key,i.id`,
        [w, root.id],
      )
    ).rows;
    const ids = items.map((i) => i.id);
    const links = (
      await db.query<Link>(
        `SELECT source_id "sourceId",target_id "targetId" FROM item_links
 WHERE workspace_id=$1 AND source_id=ANY($2::uuid[]) AND target_id=ANY($2::uuid[])`,
        [w, ids],
      )
    ).rows;
    const attachments = (
      await db.query<FileInfo>(
        `SELECT ${fileColumns} FROM attachments a
 WHERE workspace_id=$1 AND removed_at IS NULL AND item_id=ANY($2::uuid[])
 ORDER BY a.import_order NULLS LAST,a.created_at,a.id`,
        [w, ids],
      )
    ).rows;
    const names = new Map<string, string>();
    for (const file of attachments)
      if (!names.has(file.itemId)) names.set(file.itemId, file.originalName);
    const inherited = await modeFor(db, space, root.parentId);
    const tree = sortedTree(
      { rootSort: inherited, items },
      (id) => names.get(id),
      root.parentId,
    );
    return { ...space, items: [...tree.visible.values()], links, attachments };
  }
  const items = (
    await db.query<Item>(
      `SELECT ${visibleColumns} FROM items i JOIN active_ids($1) v ON v.id=i.id WHERE i.workspace_id=$1 ORDER BY i.sort_date,i.sort_key,i.id`,
      [w],
    )
  ).rows;
  const edges = await relations(db, w, null);
  const names = new Map<string, string>();
  for (const file of edges.attachments)
    if (!names.has(file.itemId)) names.set(file.itemId, file.originalName);
  const tree = sortedTree({ ...space, items }, (id) => names.get(id));
  return { ...space, items: [...tree.visible.values()], ...edges };
}
export async function snapshot(
  db: DB,
  actor: string,
  w: string,
  rootId?: string,
): Promise<Snapshot> {
  const { space, root } = await snapshotMeta(db, actor, w, rootId);
  return snapshotFor(db, space, root);
}
export async function detail(db: DB, w: string, id: string): Promise<Detail> {
  const item = await active(db, w, id);
  const { links, attachments } = await relations(db, w, id);
  return {
    ...item,
    attachments,
    outgoing: links.filter((l) => l.sourceId === id).map((l) => l.targetId),
    backlinks: links.filter((l) => l.targetId === id).map((l) => l.sourceId),
  };
}
export async function history(
  db: DB,
  w: string,
  id: string,
  before: string | null,
  version?: string,
) {
  await active(db, w, id);
  const cols =
    'r.version,r.actor_id "actorId",r.api_key_id "apiKeyId",k.name "apiKeyName",r.recorded_at "recordedAt",r.action';
  const from =
    "FROM item_revisions r LEFT JOIN api_keys k ON k.id=r.api_key_id";
  if (version) {
    const row = (
      await db.query(
        `SELECT ${cols}, r.state,r.change ${from} WHERE r.workspace_id=$1 AND r.item_id=$2 AND r.version=$3`,
        [w, id, version],
      )
    ).rows[0];
    requireThat(row);
    return row;
  }
  return (
    await db.query(
      `SELECT ${cols},left(r.state->>'body',200) preview ${from} WHERE r.workspace_id=$1 AND r.item_id=$2 AND ($3::bigint IS NULL OR r.version<$3) ORDER BY r.version DESC LIMIT 25`,
      [w, id, before],
    )
  ).rows;
}
export async function fileForDownload(
  db: DB,
  w: string,
  id: string,
  file: string,
) {
  await active(db, w, id);
  const row = (
    await db.query(
      `SELECT object_key,original_name,media_type,byte_size FROM attachments WHERE workspace_id=$1 AND item_id=$2 AND id=$3 AND removed_at IS NULL`,
      [w, id, file],
    )
  ).rows[0];
  requireThat(row);
  return row;
}
