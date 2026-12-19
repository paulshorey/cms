import { sortedTree } from "./order.ts";
import type { DB } from "./db.ts";
import { access, requireThat } from "./db.ts";
import type { Item, FileInfo, Detail, Link, Snapshot } from "./model.ts";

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
export async function snapshot(
  db: DB,
  actor: string,
  w: string,
): Promise<Snapshot> {
  const space = await access(db, actor, w, "viewer");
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
  const cols = 'version,actor_id "actorId",recorded_at "recordedAt",action';
  if (version) {
    const row = (
      await db.query(
        `SELECT ${cols}, state,change FROM item_revisions WHERE workspace_id=$1 AND item_id=$2 AND version=$3`,
        [w, id, version],
      )
    ).rows[0];
    requireThat(row);
    return row;
  }
  return (
    await db.query(
      `SELECT ${cols},left(state->>'body',200) preview FROM item_revisions WHERE workspace_id=$1 AND item_id=$2 AND ($3::bigint IS NULL OR version<$3) ORDER BY version DESC LIMIT 25`,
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
