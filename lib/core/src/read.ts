import { sortedTree } from "./order.ts";
import { modeFor } from "./ordering.ts";
import type { DB } from "./db.ts";
import { access, requireThat } from "./db.ts";
import type {
  ArchivedDetail,
  ArchivedItem,
  ArchivedSnapshot,
  Item,
  FileInfo,
  Detail,
  Link,
  Snapshot,
  Space,
} from "./model.ts";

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

export async function subtreeIds(
  db: DB,
  w: string,
  rootItemId: string,
  includeArchived = false,
  rootVerified = false,
): Promise<Set<string>> {
  if (!rootVerified) await active(db, w, rootItemId);
  const rows = (
    await db.query<{ id: string }>(
      includeArchived
        ? `WITH RECURSIVE branch(id) AS (
            SELECT $2::uuid
            UNION
            SELECT i.id FROM items i JOIN branch b ON b.id = i.parent_id WHERE i.workspace_id = $1
           )
           SELECT id FROM branch`
        : `WITH RECURSIVE branch(id) AS (
            SELECT $2::uuid
            UNION
            SELECT i.id FROM items i JOIN branch b ON b.id = i.parent_id WHERE i.workspace_id = $1 AND NOT i.archived
           )
           SELECT id FROM branch`,
      [w, rootItemId],
    )
  ).rows;
  return new Set(rows.map((r) => r.id));
}

export async function isInSubtree(
  db: DB,
  w: string,
  itemId: string,
  rootItemId: string,
  allowArchivedDescendant = false,
  rootVerified = false,
): Promise<boolean> {
  if (!rootVerified) await active(db, w, rootItemId);
  if (itemId === rootItemId) return true;
  const hit = await db.query(
    allowArchivedDescendant
      ? `WITH RECURSIVE ancestors(id, parent_id) AS (
          SELECT id, parent_id FROM items WHERE workspace_id = $1 AND id = $2
          UNION
          SELECT p.id, p.parent_id FROM items p JOIN ancestors a ON p.id = a.parent_id WHERE p.workspace_id = $1
         )
         SELECT 1 FROM ancestors WHERE id = $3`
      : `WITH RECURSIVE ancestors(id, parent_id) AS (
          SELECT id, parent_id FROM items WHERE workspace_id = $1 AND id = $2 AND NOT archived
          UNION
          SELECT p.id, p.parent_id FROM items p JOIN ancestors a ON p.id = a.parent_id WHERE p.workspace_id = $1 AND NOT p.archived
         )
         SELECT 1 FROM ancestors WHERE id = $3`,
    [w, itemId, rootItemId],
  );
  return (hit.rowCount ?? 0) > 0;
}

export async function assertInSubtree(
  db: DB,
  w: string,
  itemId: string,
  rootItemId?: string | null,
  allowArchivedDescendant = false,
  rootVerified = false,
) {
  if (!rootItemId) return;
  requireThat(
    await isInSubtree(
      db,
      w,
      itemId,
      rootItemId,
      allowArchivedDescendant,
      rootVerified,
    ),
    404,
    "unavailable",
  );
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
  keyRootItemId?: string | null,
) {
  const space = await access(db, actor, w, "viewer");
  const effectiveRootId = rootId ?? keyRootItemId ?? undefined;
  if (keyRootItemId && effectiveRootId) {
    await assertInSubtree(db, w, effectiveRootId, keyRootItemId, false);
  }
  const root = effectiveRootId
    ? await active(db, w, effectiveRootId)
    : undefined;
  return { space, root };
}

export async function snapshotFor(
  db: DB,
  space: Space,
  root?: Item,
  keyRootItemId?: string | null,
): Promise<Snapshot> {
  const w = space.id;
  if (root) {
    const items = (
      await db.query<Item>(
        `WITH RECURSIVE branch(id) AS (
  SELECT $2::uuid
  UNION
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
    const visibleItems = keyRootItemId
      ? [...tree.visible.values()].map((i) =>
          i.id === keyRootItemId ? { ...i, parentId: null } : i,
        )
      : [...tree.visible.values()];
    return { ...space, items: visibleItems, links, attachments };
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
  keyRootItemId?: string | null,
): Promise<Snapshot> {
  const { space, root } = await snapshotMeta(
    db,
    actor,
    w,
    rootId,
    keyRootItemId,
  );
  return snapshotFor(db, space, root, keyRootItemId);
}

export async function detail(
  db: DB,
  w: string,
  id: string,
  options?: { rootItemId?: string | null; includeArchived?: false },
): Promise<Detail>;
export async function detail(
  db: DB,
  w: string,
  id: string,
  options: { rootItemId?: string | null; includeArchived: true },
): Promise<ArchivedDetail>;
export async function detail(
  db: DB,
  w: string,
  id: string,
  options: { rootItemId?: string | null; includeArchived?: boolean } = {},
): Promise<Detail | ArchivedDetail> {
  const rootItemId = options.rootItemId ?? null;
  const allowedIds = rootItemId
    ? await subtreeIds(db, w, rootItemId, Boolean(options.includeArchived))
    : null;
  if (allowedIds) {
    requireThat(allowedIds.has(id), 404, "unavailable");
  }
  if (options.includeArchived) {
    const item = (
      await db.query<Item>(
        `SELECT ${visibleColumns} FROM items i WHERE i.workspace_id=$1 AND i.id=$2`,
        [w, id],
      )
    ).rows[0];
    requireThat(item);
    const links = (
      await db.query<Link>(
        `SELECT source_id "sourceId",target_id "targetId"
         FROM item_links
         WHERE workspace_id=$1 AND (source_id=$2 OR target_id=$2)`,
        [w, id],
      )
    ).rows.filter(
      (l) =>
        !allowedIds ||
        (allowedIds.has(l.sourceId) && allowedIds.has(l.targetId)),
    );
    const attachments = (
      await db.query<FileInfo>(
        `SELECT ${fileColumns} FROM attachments a
         WHERE workspace_id=$1 AND item_id=$2 AND removed_at IS NULL
         ORDER BY a.import_order NULLS LAST,a.created_at,a.id`,
        [w, id],
      )
    ).rows;
    const hiddenByAncestor =
      item.parentId !== null &&
      !(
        await db.query("SELECT 1 FROM active_ids($1) WHERE id = $2", [
          w,
          item.parentId,
        ])
      ).rowCount;
    const canUnarchive =
      item.archived && !hiddenByAncestor && item.id !== rootItemId;
    const scopedParentId =
      allowedIds && item.parentId && !allowedIds.has(item.parentId)
        ? null
        : item.parentId;
    return {
      ...item,
      parentId: scopedParentId,
      attachments,
      outgoing: links.filter((l) => l.sourceId === id).map((l) => l.targetId),
      backlinks: links.filter((l) => l.targetId === id).map((l) => l.sourceId),
      canUnarchive,
      hiddenByAncestor,
    };
  }

  const item = await active(db, w, id);
  const { links, attachments } = await relations(db, w, id);
  const filteredLinks = allowedIds
    ? links.filter(
        (l) => allowedIds.has(l.sourceId) && allowedIds.has(l.targetId),
      )
    : links;
  const scopedParentId =
    allowedIds && item.parentId && !allowedIds.has(item.parentId)
      ? null
      : item.parentId;
  return {
    ...item,
    parentId: scopedParentId,
    attachments,
    outgoing: filteredLinks
      .filter((l) => l.sourceId === id)
      .map((l) => l.targetId),
    backlinks: filteredLinks
      .filter((l) => l.targetId === id)
      .map((l) => l.sourceId),
  };
}

export async function archivedSnapshot(
  db: DB,
  actor: string,
  w: string,
  rootItemId?: string | null,
): Promise<ArchivedSnapshot> {
  const space = await access(db, actor, w, "editor");
  const allowedIds = rootItemId
    ? await subtreeIds(db, w, rootItemId, true)
    : null;
  const allowedList = allowedIds ? [...allowedIds] : null;

  const rawItems = (
    await db.query<Item>(
      `WITH vis AS MATERIALIZED (SELECT id FROM active_ids($1))
       SELECT ${visibleColumns}
       FROM items i
       WHERE i.workspace_id = $1
         AND ($2::uuid[] IS NULL OR i.id = ANY($2::uuid[]))
         AND NOT EXISTS (SELECT 1 FROM vis v WHERE v.id = i.id)
       ORDER BY i.sort_date, i.sort_key, i.id`,
      [w, allowedList],
    )
  ).rows;

  const nonActiveIds = new Set(rawItems.map((i) => i.id));
  const byId = new Map<string, ArchivedItem>();
  const children = new Map<string | null, ArchivedItem[]>();
  for (const item of rawItems) {
    const hiddenByAncestor =
      item.parentId !== null && nonActiveIds.has(item.parentId);
    const enriched: ArchivedItem = {
      ...item,
      hiddenByAncestor,
      canUnarchive:
        item.archived && !hiddenByAncestor && item.id !== rootItemId,
    };
    byId.set(item.id, enriched);
  }
  const roots: ArchivedItem[] = [];
  for (const item of byId.values()) {
    if (item.parentId && byId.has(item.parentId)) {
      const list = children.get(item.parentId) ?? [];
      list.push(item);
      children.set(item.parentId, list);
    } else {
      roots.push(item);
    }
  }
  const ordered: ArchivedItem[] = [];
  const stack = [...roots].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    ordered.push(node);
    const kids = children.get(node.id);
    if (kids) {
      for (let idx = kids.length - 1; idx >= 0; idx--) stack.push(kids[idx]);
    }
  }

  const archivedIds = ordered.map((i) => i.id);
  if (!archivedIds.length) {
    return {
      workspaceId: w,
      revision: space.revision,
      items: [],
      links: [],
      attachments: [],
    };
  }

  const attachments = (
    await db.query<FileInfo>(
      `SELECT ${fileColumns}
       FROM attachments a
       WHERE workspace_id = $1 AND removed_at IS NULL AND item_id = ANY($2::uuid[])
       ORDER BY a.import_order NULLS LAST, a.created_at, a.id`,
      [w, archivedIds],
    )
  ).rows;
  const links = (
    await db.query<Link>(
      `SELECT source_id "sourceId", target_id "targetId"
       FROM item_links
       WHERE workspace_id = $1
         AND (source_id = ANY($2::uuid[]) OR target_id = ANY($2::uuid[]))`,
      [w, archivedIds],
    )
  ).rows.filter(
    (l) =>
      !allowedIds || (allowedIds.has(l.sourceId) && allowedIds.has(l.targetId)),
  );

  return {
    workspaceId: w,
    revision: space.revision,
    items: ordered,
    links,
    attachments,
  };
}

export async function history(
  db: DB,
  w: string,
  id: string,
  before: string | null,
  version?: string,
  rootItemId?: string | null,
) {
  const allowedIds = rootItemId
    ? await subtreeIds(db, w, rootItemId, true)
    : null;
  if (allowedIds) requireThat(allowedIds.has(id), 404, "unavailable");
  await active(db, w, id);
  const cols =
    'r.version,r.actor_id "actorId",r.api_key_id "apiKeyId",k.name "apiKeyName",r.recorded_at "recordedAt",r.action';
  const from =
    "FROM item_revisions r LEFT JOIN api_keys k ON k.id=r.api_key_id";
  if (version) {
    const row = (
      await db.query<{
        version: string;
        actorId: string;
        apiKeyId: string | null;
        apiKeyName: string | null;
        recordedAt: string;
        action: string;
        state: Record<string, unknown>;
        change: Record<string, unknown>;
      }>(
        `SELECT ${cols}, r.state,r.change ${from} WHERE r.workspace_id=$1 AND r.item_id=$2 AND r.version=$3`,
        [w, id, version],
      )
    ).rows[0];
    requireThat(row);
    if (!allowedIds) return row;

    const rawState = row.state ?? {};
    const scopedParentId =
      id !== rootItemId &&
      typeof rawState.parentId === "string" &&
      allowedIds.has(rawState.parentId)
        ? rawState.parentId
        : null;
    const scopedChange: Record<string, unknown> = { ...(row.change ?? {}) };
    if ("previousParent" in scopedChange) {
      scopedChange.previousParent =
        typeof scopedChange.previousParent === "string" &&
        allowedIds.has(scopedChange.previousParent)
          ? scopedChange.previousParent
          : null;
    }
    if ("targetId" in scopedChange) {
      scopedChange.targetId =
        typeof scopedChange.targetId === "string" &&
        allowedIds.has(scopedChange.targetId)
          ? scopedChange.targetId
          : null;
    }
    return {
      ...row,
      state: { ...rawState, parentId: scopedParentId },
      change: scopedChange,
    };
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
  rootItemId?: string | null,
) {
  await assertInSubtree(db, w, id, rootItemId, false);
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
