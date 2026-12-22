import type pg from "pg";
import { randomUUID } from "node:crypto";
import { access, requireThat, transaction, type DB } from "./db.ts";
import {
  assertLiveWriteCredential,
  type WriteCredentialGuard,
} from "./api-keys.ts";
import { active, itemColumns } from "./read.ts";
import {
  between,
  compareDates,
  defaultSort,
  manual,
  sortDateSchema,
} from "./order.ts";
import { modeFor } from "./ordering.ts";
import { state } from "./write.ts";
import type { Item } from "./model.ts";
import {
  selectBranch,
  walk,
  rows,
  labelOf,
  summarize,
  check,
  type Selection,
  type Plan,
  type Receipt,
} from "./portable.ts";
import {
  getJob,
  prepareSource,
  repeated,
  type JobKey,
  type SourceDocument,
} from "./transfers.ts";

function select(doc: SourceDocument, selection: Selection) {
  const section = doc.forest.find((s) => s.ref === selection.source);
  check(section, "unknown_source");
  return selectBranch(section, selection.root, selection.keepHidden);
}
export async function planTransfer(
  db: DB,
  key: JobKey,
  selections: Selection[],
  device = false,
) {
  check(selections.length === 1, "single_workspace_required");
  const [selection] = selections;
  const space = selection.workspace
    ? await access(db, key.actor, selection.workspace, "editor", true)
    : null;
  const job = await getJob(db, key, true);
  requireThat(
    job.kind === "import" && job.live && job.status === "ready",
    409,
    "job_closed",
  );
  requireThat(
    job.guest === device && (!device || !job.plan),
    409,
    "review_again",
  );
  const target = job.request.target;
  if (target)
    check(
      target.workspace === selection.workspace &&
        target.parent === selection.parent,
      "destination_changed",
    );
  const section = select(job.document, selection);
  const { workspace, parent } = selection;
  const w = workspace ?? randomUUID();
  check(workspace || !parent, "invalid_destination");

  const shared =
    !!space &&
    (space.role !== "owner" ||
      !!(
        await db.query(
          "SELECT 1 FROM workspace_members WHERE workspace_id=$1 LIMIT 1",
          [w],
        )
      ).rowCount);
  const destination = {
    workspace: w,
    create: !workspace,
    name: space?.name ?? selection.name ?? section.name,
    shared,
    revision: space?.revision ?? "0",
  };
  const records = space
    ? (
        await db.query<Pick<Item, "id" | "body" | "parentId">>(
          `SELECT i.id,left(i.body,100) body,i.parent_id "parentId" FROM items i JOIN active_ids($1) v ON i.id=v.id WHERE i.workspace_id=$1`,
          [w],
        )
      ).rows
    : [];
  const items = new Map(records.map((i) => [i.id, i]));
  const path: string[] = [];
  let id = parent;
  while (id) {
    const item = items.get(id);
    requireThat(item, 409, "destination_changed");
    path.push(
      item.body.trim().slice(0, 80).toWellFormed() ||
        "Untitled · " + item.id.slice(0, 8),
    );
    id = item.parentId;
  }
  path.push(destination.name);
  path.reverse();
  const siblings = new Set(
    [...items.values()]
      .filter((i) => i.parentId === parent)
      .map((i) => i.body.trim().split(/\r?\n/, 1)[0].slice(0, 90)),
  );
  let duplicates = 0;
  for (const node of section.nodes)
    if (!node.parent) {
      const name = labelOf(node);
      if (siblings.has(name)) duplicates++;
      siblings.add(name);
    }
  const plan: Plan = {
    id: randomUUID(),
    operation: randomUUID(),
    repeat: await repeated(db, job),
    destination,
    selection,
    path,
    rows: rows(section),
    summary: summarize([section]),
    duplicates,
  };
  // The workspace revision covers all changes to items, ancestry and membership.
  await db.query("UPDATE transfer_jobs SET plan=$3 WHERE actor=$1 AND id=$2", [
    key.actor,
    key.id,
    plan,
  ]);
  return plan;
}

type Copy = { item: Item; ref: string; createdAt: string; updatedAt: string };
type CopiedFile = {
  id: string;
  item: string;
  key: string;
  name: string;
  type: string;
  size: string;
  hash: string;
  createdAt: string;
  ordinal: number;
};
// The complete source and file handles have been validated and reserved by the caller.
// Resolve the entire graph first, including reciprocal links and file-only parents.
async function copyForest(
  db: DB,
  key: JobKey,
  doc: SourceDocument,
  plan: Plan,
  digest: string,
) {
  const w = plan.destination.workspace,
    actor = key.actor;
  const items: Copy[] = [],
    links: { source: string; target: string }[] = [],
    missing: { source: string; target: string }[] = [],
    files: CopiedFile[] = [],
    roots: string[] = [];
  const order = new Map<string | null, bigint>();
  const { selection } = plan;
  const section = select(doc, selection);
  const ids = new Map(section.nodes.map((n) => [n.ref, randomUUID()]));
  const unresolved = new Map<string, string>();
  const parent = selection.parent;

  if (parent) await active(db, w, parent);
  const destinationMode = await modeFor(
    db,
    await access(db, actor, w, "editor"),
    parent,
  );
  const positionResult = await db.query(
    "SELECT coalesce(max(sort_key),0) last,min(sort_date) low,max(sort_date) high FROM items WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2",
    [w, parent],
  );
  order.set(parent, BigInt(positionResult.rows[0].last));
  const { low, high } = positionResult.rows[0];
  const dates = new Map<string | null, string>();
  const modes = new Map<string | null, typeof destinationMode>([
    [parent, destinationMode],
  ]);
  const used = new Map<string | null, Set<string>>();
  const available = new Map<string | null, number>();
  for (const { node: n } of walk(section)) {
    const id = ids.get(n.ref)!,
      parentId = n.parent ? ids.get(n.parent)! : parent;
    const position = (order.get(parentId) ?? 0n) + 1n;
    order.set(parentId, position);
    if (!n.parent) roots.push(id);
    // Roots append to a populated destination in source display order.
    // An empty automatic list keeps its hidden order for a switch to Manual.
    const inherited = modes.get(parentId)!;
    const childSort =
      n.extensions.childSort ??
      (!n.parent && section.rootSort && section.rootSort !== inherited
        ? section.rootSort
        : null);
    modes.set(id, childSort ?? inherited);
    const reverse = inherited === "manual-desc";
    const previous =
      dates.get(parentId) ?? (n.parent ? undefined : reverse ? low : high);
    let date = n.extensions.sortDate ?? String(Date.parse(n.createdAt));
    const seen = used.get(parentId) ?? new Set<string>();
    if (previous != null && (manual(inherited) || (!n.parent && low != null))) {
      if (compareDates(date, previous) * (reverse ? -1 : 1) <= 0)
        date = between(
          reverse ? undefined : previous,
          reverse ? previous : undefined,
        );
    } else if (seen.has(date)) {
      let next = available.get(parentId) ?? Date.parse(n.createdAt);
      while (seen.has(String(next))) next++;
      date = String(next);
      available.set(parentId, next + 1);
    }
    check(sortDateSchema.safeParse(date).success, "invalid_fields");
    seen.add(date);
    used.set(parentId, seen);
    dates.set(parentId, date);
    items.push({
      ref: n.ref,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      item: {
        id,
        parentId,
        sortKey: String(position),
        sortDate: date,
        childSort,
        version: "1",
        body: n.body,
        archived: n.archived,
        numberValue: n.numberValue,
        dateValue: n.dateValue,
        taskStatus: n.taskStatus,
        dueOn: n.dueOn,
        completedAt: n.completedAt,
      },
    });
    for (const target of n.outgoing)
      links.push({ source: id, target: ids.get(target)! });
    for (const ref of n.unresolved) {
      if (!unresolved.has(ref)) unresolved.set(ref, randomUUID());
      missing.push({ source: id, target: unresolved.get(ref)! });
    }
    for (const [ordinal, f] of n.attachments.entries()) {
      const staged = doc.files[f.ref];
      requireThat(staged, 409, "staging_incomplete");
      files.push({
        id: randomUUID(),
        item: id,
        key: staged.key,
        name: f.originalName,
        type: f.mediaType,
        size: f.byteSize,
        hash: staged.digest,
        createdAt: f.createdAt,
        ordinal,
      });
    }
  }
  // A reservation can only be transferred once. Rollback restores it along with the job.
  const claimed = await db.query(
    "DELETE FROM transfer_objects WHERE actor=$1 AND job=$2 AND object_key=ANY($3)",
    [actor, key.id, files.map((f) => f.key)],
  );
  requireThat(claimed.rowCount === files.length, 409, "staging_incomplete");
  const records = items.map((c) => ({
    id: c.item.id,
    ...state(c.item),
    ref: c.ref,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }));
  const payload = JSON.stringify(records);
  await db.query(
    `INSERT INTO items(workspace_id,id,parent_id,sort_key,body,number_value,date_value,task_status,due_on,completed_at,archived,created_by,updated_by,source_created_at,source_updated_at,sort_date,child_sort)
 SELECT $1,id,"parentId","sortKey",body,"numberValue","dateValue","taskStatus","dueOn","completedAt",archived,$2,$2,"createdAt","updatedAt","sortDate","childSort"
 FROM jsonb_to_recordset($3::jsonb) AS x(id uuid,"parentId" uuid,"sortKey" bigint,body text,"numberValue" numeric,"dateValue" date,
 "taskStatus" text,"dueOn" date,"completedAt" timestamptz,archived boolean,"createdAt" timestamptz,"updatedAt" timestamptz,"sortDate" numeric,"childSort" text)`,
    [w, actor, payload],
  );
  await db.query(
    `INSERT INTO attachments(workspace_id,id,item_id,object_key,original_name,media_type,byte_size,created_by,sha256,source_created_at,import_order)
 SELECT $1,id,item,key,name,type,size,$2,hash,"createdAt",ordinal FROM jsonb_to_recordset($3::jsonb)
 AS x(id uuid,item uuid,key text,name text,type text,size bigint,hash text,"createdAt" timestamptz,ordinal int)`,
    [w, actor, JSON.stringify(files)],
  );
  await db.query(
    `INSERT INTO item_links(workspace_id,source_id,target_id,created_by)
 SELECT $1,source,target,$2 FROM jsonb_to_recordset($3::jsonb) AS x(source uuid,target uuid)`,
    [w, actor, JSON.stringify(links)],
  );
  await db.query(
    `INSERT INTO unresolved_links(workspace_id,source_id,id)
 SELECT $1,source,target FROM jsonb_to_recordset($2::jsonb) AS x(source uuid,target uuid)`,
    [w, JSON.stringify(missing)],
  );
  await db.query(
    `INSERT INTO item_revisions(workspace_id,item_id,version,actor_id,mutation_id,action,state,change)
 SELECT $1,(value->>'id')::uuid,1,$2,$3,'import',value-ARRAY['ref','id','createdAt','updatedAt'],'{}'
 FROM jsonb_array_elements($4::jsonb)`,
    [w, actor, plan.operation, payload],
  );
  const revision = (
    await db.query(
      "UPDATE workspaces SET revision=revision+1 WHERE id=$1 RETURNING revision",
      [w],
    )
  ).rows[0].revision;
  const result: Receipt = {
    workspace: w,
    operation: plan.operation,
    roots,
    revision,
    sources: [section.ref],
    summary: summarize([section]),
  };
  await db.query(
    `INSERT INTO transfer_receipts(actor,job,operation,workspace_id,plan_id,digest,sources,result)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [actor, key.id, plan.operation, w, plan.id, digest, result.sources, result],
  );
  await db.query(
    `INSERT INTO transfer_items(actor,operation,ref,item_id)
 SELECT $1,$2,ref,id FROM jsonb_to_recordset($3::jsonb) AS x(ref text,id uuid)`,
    [actor, plan.operation, payload],
  );
  return result;
}
type Confirmation = {
  planId: string;
  operation: string;
  acceptShared: boolean;
  anotherCopy: boolean;
};
export function commitBatch(
  pool: pg.Pool,
  key: JobKey,
  confirm: Confirmation,
  credentialGuard?: WriteCredentialGuard,
) {
  return transaction(pool, async (db) => {
    const { actor, id } = key,
      { planId, operation } = confirm;
    const old = async () =>
      (
        await db.query(
          `SELECT workspace_id,result,undone_at FROM transfer_receipts
     WHERE actor=$1 AND job=$2 AND operation=$3 AND plan_id=$4`,
          [actor, id, operation, planId],
        )
      ).rows[0];
    const before = await getJob(db, key);
    const prior = await old();
    const initial = before.plan;
    const w = prior?.workspace_id ?? initial?.destination.workspace;
    requireThat(w, 409, "review_again");
    // Existing workspace first, job second. New workspaces only become visible upon commit.
    const lockedWorkspace = await db.query(
      "SELECT id FROM workspaces WHERE id=$1 FOR NO KEY UPDATE",
      [w],
    );
    if (!lockedWorkspace.rowCount) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        actor + before.digest,
      ]);
    }
    await assertLiveWriteCredential(db, actor, undefined, credentialGuard);
    const job = await getJob(db, key, true);
    const receipt = await old();
    if (receipt) {
      await access(db, actor, w, "editor");
      return { ...receipt.result, undone: !!receipt.undone_at };
    }
    requireThat(
      job.kind === "import" &&
        job.status === "ready" &&
        job.live &&
        job.plan?.id === planId,
      409,
      "review_again",
    );
    const dest = job.plan.destination;
    requireThat(
      job.plan.operation === operation && dest.workspace === w,
      409,
      "review_again",
    );
    requireThat(!dest.shared || confirm.acceptShared, 409, "confirm_shared");
    // Serialize same-archive confirmations from another tab without locking unrelated workspaces.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      actor + job.digest,
    ]);
    requireThat(
      confirm.anotherCopy || !(await repeated(db, job)),
      409,
      "confirm_another_copy",
    );
    if (dest.create) {
      await db.query(
        "INSERT INTO workspaces(id,owner_id,name,root_sort) VALUES($1,$2,$3,$4)",
        [
          w,
          actor,
          dest.name,
          select(job.document, job.plan.selection).rootSort ?? defaultSort,
        ],
      );
    } else {
      const space = await access(db, actor, w, "editor");
      requireThat(
        space.revision === dest.revision && space.name === dest.name,
        409,
        "destination_changed",
      );
    }
    const device = job.request.device;
    if (job.guest) {
      requireThat(
        device && job.document.forest.length === 1,
        409,
        "invalid_capture",
      );
      const doc = job.document;
      prepareSource(doc.forest, doc.files, {
        scope: "workspace",
        exportedAt: doc.description.exportedAt,
        exclusions: [],
      });
      for (const [ref, sha] of Object.entries(device.hashes))
        requireThat(doc.files[ref]?.digest === sha, 409, "staging_incomplete");
    }
    const result = await copyForest(
      db,
      key,
      job.document,
      job.plan,
      job.digest,
    );
    if (device) {
      const claim = await db.query(
        "INSERT INTO guest_claims(secret_digest,actor,operation,source_revision) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [device.claim, actor, operation, job.document.forest[0].revision],
      );
      requireThat(claim.rowCount, 409, "already_claimed");
    }
    await db.query(
      "UPDATE transfer_jobs SET status='complete',document=NULL,plan=NULL,request='{}' WHERE actor=$1 AND id=$2",
      [actor, id],
    );
    await assertLiveWriteCredential(
      db,
      actor,
      undefined,
      credentialGuard,
      false,
    );
    return result;
  });
}
// Conservative undo. Even unrelated subsequent workspace writes require manual review.
export async function archiveCopy(
  db: DB,
  key: JobKey,
  operation: string,
  credentialGuard?: WriteCredentialGuard,
) {
  const { actor, id } = key;
  const row = (
    await db.query(
      "SELECT workspace_id FROM transfer_receipts WHERE actor=$1 AND job=$2 AND operation=$3",
      [actor, id, operation],
    )
  ).rows[0];
  requireThat(row);
  const w = row.workspace_id,
    space = await access(db, actor, w, "editor", true);
  await assertLiveWriteCredential(db, actor, w, credentialGuard);
  const r = (
    await db.query(
      "SELECT result,undone_at FROM transfer_receipts WHERE actor=$1 AND operation=$2 FOR UPDATE",
      [actor, operation],
    )
  ).rows[0];
  if (r.undone_at) return;
  requireThat(
    space.revision === r.result.revision,
    409,
    "review_items_manually",
  );
  const changes = await db.query<Item>(
    `UPDATE items i SET archived=true,version=version+1,updated_at=clock_timestamp(),updated_by=$2
 WHERE workspace_id=$1 AND id=ANY($3) AND NOT archived RETURNING ${itemColumns}`,
    [w, actor, r.result.roots],
  );
  await db.query(
    `INSERT INTO item_revisions(workspace_id,item_id,version,actor_id,mutation_id,action,state,change)
 SELECT $1,id,version,$2,$3,'setArchived',state,'{"archived":true}' FROM jsonb_to_recordset($4::jsonb) x(id uuid,version bigint,state jsonb)`,
    [
      w,
      actor,
      randomUUID(),
      JSON.stringify(
        changes.rows.map((i) => ({
          id: i.id,
          version: i.version,
          state: state(i),
        })),
      ),
    ],
  );
  if (changes.rowCount)
    await db.query("UPDATE workspaces SET revision=revision+1 WHERE id=$1", [
      w,
    ]);
  await db.query(
    "UPDATE transfer_receipts SET undone_at=now() WHERE actor=$1 AND operation=$2",
    [actor, operation],
  );
  await assertLiveWriteCredential(db, actor, w, credentialGuard, false);
}
