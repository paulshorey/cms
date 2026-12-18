import { randomUUID } from "node:crypto";
import { type DB, access, requireThat } from "./db.ts";
import { itemColumns } from "./read.ts";
import type { Item } from "./model.ts";
import {
  type ExportScope,
  type Forest,
  type Section,
  type NodeData,
  validateForest,
  limits,
  check,
} from "./portable.ts";

type SourceItem = Item & {
  createdAt: string;
  updatedAt: string;
  originalCreated: string | null;
  originalUpdated: string | null;
};
export type ObjectInfo = { key: string; digest: string | null; id: string };
export type ExportData = {
  forest: Forest;
  scope: ExportScope["scope"];
  exportedAt: string;
  exportId: string;
  files: Map<string, ObjectInfo>;
  exclusions: string[];
  guard: Guard[];
};
export type Guard = {
  workspace: string;
  role: "owner" | "viewer";
  revision: string;
};
export function ref(prefix: string, index: number) {
  return prefix + String(index).padStart(2, "0");
}
export function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 22)
      .replace(/^-|-$/g, "") || "item"
  );
}
export function json(v: unknown) {
  return JSON.stringify(v, null, 2) + "\n";
}
// Called in one repeatable-read snapshot. Nothing below reads or writes object storage.
export async function capture(
  db: DB,
  actor: string,
  scope: ExportScope,
): Promise<ExportData> {
  const data: ExportData = {
    scope: scope.scope,
    exportId: randomUUID(),
    exportedAt: new Date().toISOString(),
    forest: [],
    guard: [],
    files: new Map(),
    exclusions: [
      "Removed file bytes",
      "External link targets",
      "Unsynced edits",
      "Membership, sessions and credentials",
    ],
  };
  const whole = scope.scope !== "branch";
  const archive = whole || scope.includeArchived;
  const space = await access(
    db,
    actor,
    scope.workspace,
    archive ? "owner" : "viewer",
  );
  data.exclusions.push("Account profile and history");
  if (!archive) data.exclusions.push("Archived items");
  let count = 0,
    edges = 0,
    totalFiles = 0;
  const tokens = new Map<string, string>();
  function token(key: string) {
    if (!tokens.has(key)) tokens.set(key, ref("x", tokens.size + 1));
    return tokens.get(key)!;
  }
  const w = space.id;

  data.guard.push({
    workspace: w,
    revision: space.revision,
    role: archive ? "owner" : "viewer",
  });
  const section: Section = {
    ref: ref("w", data.forest.length + 1),
    name: space.name,
    revision: space.revision,
    nodes: [],
    roots: [],
  };
  data.forest.push(section);
  const root = whole ? null : scope.item;
  // Omit inaccessible descendants before counting any data toward the caller's limit.
  const rows = (
    await db.query<SourceItem>(
      `
    WITH RECURSIVE visible AS MATERIALIZED (SELECT id FROM active_ids($1)),
      subtree(id) AS (SELECT $2::uuid WHERE $2::uuid IS NOT NULL UNION ALL
      SELECT i.id FROM items i JOIN subtree t ON t.id=i.parent_id WHERE workspace_id=$1)
    , chosen AS MATERIALIZED (
    SELECT i.id,octet_length(i.body) bytes FROM items i LEFT JOIN visible v ON v.id=i.id
    WHERE i.workspace_id=$1 AND ($2::uuid IS NULL OR i.id IN (SELECT id FROM subtree))
    AND ($3 OR v.id IS NOT NULL) LIMIT $4)
    SELECT ${itemColumns},i.source_created_at "originalCreated",i.source_updated_at "originalUpdated"
    FROM items i JOIN chosen c ON i.id=c.id WHERE (SELECT sum(bytes) FROM chosen)<=$5
    ORDER BY i.sort_key,i.id`,
      [w, root, archive, limits.nodes - count + 1, limits.text],
    )
  ).rows;
  if (!rows.length) {
    if (root) {
      const exists = await db.query(
        "SELECT 1 FROM items i WHERE workspace_id=$1 AND id=$2 AND ($3 OR id IN (SELECT id FROM active_ids($1)))",
        [w, root, archive],
      );
      requireThat(exists.rowCount);
      check(false, "backup_limit");
    }
    check(
      !(
        await db.query("SELECT 1 FROM items WHERE workspace_id=$1 LIMIT 1", [w])
      ).rowCount,
      "backup_limit",
    );
  }
  check(rows.length <= limits.nodes, "backup_limit");
  const index = new Map<string, NodeData>();
  for (const i of rows) {
    index.set(i.id, {
      ref: ref("n", ++count),
      body: i.body,
      parent: null,
      order: "1",
      archived: i.archived,
      numberValue: i.numberValue,
      dateValue: i.dateValue,
      taskStatus: i.taskStatus,
      dueOn: i.dueOn,
      completedAt: i.completedAt,
      createdAt: i.originalCreated ?? i.createdAt,
      updatedAt: i.originalUpdated ?? i.updatedAt,
      outgoing: [],
      unresolved: [],
      attachments: [],
      extensions: {},
    });
  }
  let inherited = false;
  if (root) {
    inherited = (
      await db.query(
        `SELECT parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM active_ids($1)) hidden FROM items WHERE workspace_id=$1 AND id=$2`,
        [w, root],
      )
    ).rows[0].hidden;
  }
  const order = new Map<string | null, number>();
  for (const i of rows) {
    const n = index.get(i.id)!;
    if (i.parentId && i.id !== root) n.parent = index.get(i.parentId)!.ref;
    if (!n.parent)
      section.roots.push({ ref: n.ref, hiddenByAncestor: inherited });
    const rank = (order.get(n.parent) ?? 0) + 1;
    order.set(n.parent, rank);
    n.order = String(rank);
    section.nodes.push(n);
  }
  const ids = [...index.keys()];
  for (const l of (
    await db.query(
      `
    SELECT source_id,target_id id,false missing FROM item_links WHERE workspace_id=$1 AND source_id=ANY($2)
    UNION ALL SELECT source_id,id,true FROM unresolved_links WHERE workspace_id=$1 AND source_id=ANY($2)
    ORDER BY source_id,id LIMIT $3`,
      [w, ids, limits.edges - edges + 1],
    )
  ).rows) {
    check(++edges <= limits.edges, "backup_limit");
    const n = index.get(l.source_id)!,
      target = !l.missing && index.get(l.id);
    if (target) n.outgoing.push(target.ref);
    else n.unresolved.push(token((l.missing ? "missing/" : "target/") + l.id));
  }
  for (const a of (
    await db.query(
      `SELECT * FROM attachments WHERE workspace_id=$1 AND item_id=ANY($2) AND removed_at IS NULL
     ORDER BY import_order NULLS LAST,created_at,id LIMIT $3`,
      [w, ids, limits.files - data.files.size + 1],
    )
  ).rows) {
    totalFiles += Number(a.byte_size);
    check(
      totalFiles <= limits.expanded && data.files.size < limits.files,
      "backup_limit",
    );
    const fid = ref("f", data.files.size + 1),
      ext = a.original_name.split(".").pop().toLowerCase();
    index.get(a.item_id)!.attachments.push({
      ref: fid,
      path:
        "files/" +
        fid +
        "-" +
        slug(a.original_name.slice(0, -ext.length - 1)) +
        "." +
        ext,
      originalName: a.original_name,
      byteSize: a.byte_size,
      createdAt: a.source_created_at ?? a.created_at,
      mediaType: a.media_type,
    });
    data.files.set(fid, { id: a.id, key: a.object_key, digest: a.sha256 });
  }
  data.forest = validateForest(data.forest);
  return data;
}
export async function allowDownload(db: DB, actor: string, guard: Guard[]) {
  for (const g of guard) {
    const space = await access(db, actor, g.workspace, g.role);
    if (g.role === "viewer")
      requireThat(space.revision === g.revision, 409, "branch_changed");
  }
}
export async function backfillHash(db: DB, id: string, digest: string) {
  const result = await db.query(
    "UPDATE attachments SET sha256=$2 WHERE id=$1 AND (sha256 IS NULL OR sha256=$2)",
    [id, digest],
  );
  requireThat(result.rowCount, 409, "file_changed");
}
