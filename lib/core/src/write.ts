import { createHash, randomUUID } from "node:crypto";
import { place, clearOverrides } from "./ordering.ts";
import { manual } from "./order.ts";
import type pg from "pg";
import { access, Fault, requireThat, transaction, type DB } from "./db.ts";
import { active, detail, fileColumns, itemColumns } from "./read.ts";
import {
  applyFields,
  emptyFields,
  type Item,
  type RequestCommand,
  type Ack,
  type FileInfo,
} from "./model.ts";

function canonical(value: unknown): string {
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => JSON.stringify(key) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
async function link(
  db: DB,
  w: string,
  actor: string,
  id: string,
  target: string,
  present: boolean,
) {
  requireThat(target !== id, 422, "self_link");
  await active(db, w, target);
  const result = present
    ? await db.query(
        "INSERT INTO item_links(workspace_id,source_id,target_id,created_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [w, id, target, actor],
      )
    : await db.query(
        "DELETE FROM item_links WHERE workspace_id=$1 AND source_id=$2 AND target_id=$3",
        [w, id, target],
      );
  return !!result.rowCount;
}
export function state(i: Item) {
  const {
    body,
    parentId,
    sortKey,
    sortDate,
    childSort,
    archived,
    numberValue,
    dateValue,
    taskStatus,
    dueOn,
    completedAt,
  } = i;
  return {
    body,
    parentId,
    sortKey,
    sortDate,
    childSort,
    archived,
    numberValue,
    dateValue,
    taskStatus,
    dueOn,
    completedAt,
  };
}
async function save(
  db: DB,
  w: string,
  actor: string,
  prev: Item | undefined,
  next: Item,
) {
  const values = [
    w,
    next.id,
    next.parentId,
    next.sortKey,
    next.body,
    next.numberValue,
    next.dateValue,
    next.taskStatus,
    next.dueOn,
    next.completedAt,
    next.archived,
    actor,
    next.sortDate,
    next.childSort,
  ];
  const sql = prev
    ? `UPDATE items i SET parent_id=$3,sort_key=$4,sort_date=$13,child_sort=$14,body=$5,number_value=$6,date_value=$7,task_status=$8,due_on=$9,completed_at=$10,archived=$11,updated_by=$12,updated_at=clock_timestamp(),version=version+1
 WHERE workspace_id=$1 AND id=$2 AND version=$15`
    : `INSERT INTO items AS i(workspace_id,id,parent_id,sort_key,body,number_value,date_value,task_status,due_on,completed_at,archived,created_by,updated_by,sort_date,child_sort,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$15) ON CONFLICT DO NOTHING`;
  values.push(prev ? prev.version : next.createdAt);
  const item = (await db.query<Item>(sql + " RETURNING " + itemColumns, values))
    .rows[0];
  requireThat(item, 409, prev ? "stale_version" : "item_conflict");
  return item;
}

export function mutate(
  pool: pg.Pool,
  actor: string,
  w: string,
  c: RequestCommand,
  objectKey?: string,
  apiKeyId?: string,
): Promise<Ack> {
  const { itemId: id, mutationId, baseVersion } = c;
  const hash = createHash("sha256")
    .update(canonical({ w, ...c }))
    .digest("hex");
  return transaction(pool, async (db) => {
    const space = await access(db, actor, w, "editor", true);
    const receipt = (
      await db.query(
        "SELECT request_hash,result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
        [w, actor, mutationId],
      )
    ).rows[0];
    if (receipt) {
      requireThat(receipt.request_hash === hash, 409, "mutation_reused");
      return receipt.result;
    }
    const remember = async (result: Ack) => {
      await db.query(
        "INSERT INTO mutation_receipts(workspace_id,actor_id,mutation_id,request_hash,result) VALUES($1,$2,$3,$4,$5)",
        [w, actor, mutationId, hash, result],
      );
      return result;
    };
    if (c.op === "setRootSort") {
      requireThat(id === w, 422, "wrong_workspace");
      requireThat(baseVersion === space.sortVersion, 409, "sorting_changed");
      const reset = await clearOverrides(db, w, actor, c, apiKeyId);
      const changed = reset || space.rootSort !== c.data.mode;
      if (changed) {
        const r = await db.query(
          `UPDATE workspaces SET root_sort=$2,sort_version=sort_version+1,revision=revision+1
          WHERE id=$1 RETURNING revision,sort_version`,
          [w, c.data.mode],
        );
        space.sortVersion = r.rows[0].sort_version;
        space.revision = r.rows[0].revision;
      }
      return remember({
        mutationId,
        itemId: w,
        version: space.sortVersion!,
        workspaceRevision: space.revision,
        changed,
        actorId: actor,
        recordedAt: new Date().toISOString(),
        sortKey: "0",
        completedAt: null,
      });
    }
    const creating =
      c.op === "create" || (c.op === "upload" && baseVersion === "0");
    requireThat(creating === (baseVersion === "0"), 422, "invalid_version");
    let prev: Item | undefined;
    let next: Item;
    let relationChanged = false;
    let change: Record<string, unknown> = {};
    let attachment: FileInfo | undefined;
    if (creating) {
      const parentId = c.data.parentId ?? null;
      const now = Date.now();
      next = {
        ...emptyFields,
        id,
        parentId,
        body: "",
        ...(await place(db, space, id, parentId, { created: now })),
        childSort: null,
        createdAt: new Date(now).toISOString(),
        archived: false,
        version: "0",
      };
    } else {
      if (c.op === "setArchived" && !c.data.archived) {
        prev = (
          await db.query<Item>(
            `SELECT ${itemColumns} FROM items i WHERE i.workspace_id=$1 AND i.id=$2 AND i.archived AND (i.parent_id IS NULL OR i.parent_id IN (SELECT id FROM active_ids($1)))`,
            [w, id],
          )
        ).rows[0];
        requireThat(prev);
      } else prev = await active(db, w, id);
      if (prev.version !== baseVersion) {
        if (prev.archived)
          throw new Fault(409, "stale_version", { itemId: id });
        throw new Fault(409, "stale_version", {
          itemId: id,
          current: await detail(db, w, id),
        });
      }
      next = { ...prev };
    }
    switch (c.op) {
      case "create":
      case "setFields": {
        requireThat(
          !(c.data.taskStatus === null && c.data.dueOn),
          422,
          "invalid_task",
        );
        next = applyFields(next, c.data);
        if (c.op === "create") {
          next.body = c.data.body ?? "";
          if (c.data.targetId)
            change = { targetId: c.data.targetId, present: true };
        }
        if (next.taskStatus === "done" && !next.completedAt)
          next.completedAt = new Date().toISOString();
        break;
      }
      case "setText":
        next.body = c.data.body;
        break;
      case "setSort":
        relationChanged = await clearOverrides(db, w, actor, c, apiKeyId);
        next.childSort = c.data.mode;
        change = { resetCount: c.data.reset?.length ?? 0 };
        break;
      case "move": {
        const target = c.data.parentId;
        if (next.parentId === target) {
          if (!c.data.slot) break;
          requireThat(manual(c.data.slot.mode), 422, "automatic_order");
        }
        if (target) {
          const cycle = await db.query(
            `WITH RECURSIVE chain(id) AS (
 SELECT $2::uuid UNION SELECT i.parent_id FROM items i JOIN chain ON chain.id=i.id WHERE i.workspace_id=$1 AND i.parent_id IS NOT NULL)
 SELECT 1 FROM chain WHERE id=$3`,
            [w, target, id],
          );
          requireThat(!cycle.rowCount, 422, "parent_cycle");
        }
        const placement = await place(db, space, id, target, {
          slot: c.data.slot,
          previous: next.sortDate!,
        });
        next.sortKey = placement.sortKey;
        next.sortDate = placement.sortDate;
        change = { previousParent: next.parentId };
        next.parentId = target;
        break;
      }
      case "setLink":
        relationChanged = await link(
          db,
          w,
          actor,
          id,
          c.data.targetId,
          c.data.present,
        );
        change = c.data;
        break;
      case "resolveLink": {
        const removed = await db.query(
          "DELETE FROM unresolved_links WHERE workspace_id=$1 AND source_id=$2 AND id=$3",
          [w, id, c.data.referenceId],
        );
        requireThat(removed.rowCount);
        if (c.data.targetId)
          await link(db, w, actor, id, c.data.targetId, true);
        relationChanged = true;
        change = c.data;
        break;
      }
      case "setArchived":
        next.archived = c.data.archived;
        change = c.data;
        break;
      case "restoreText": {
        const source = (
          await db.query(
            "SELECT state->>'body' body FROM item_revisions WHERE workspace_id=$1 AND item_id=$2 AND version=$3",
            [w, id, c.data.fromVersion],
          )
        ).rows[0];
        requireThat(source);
        next.body = source.body;
        change = c.data;
        break;
      }
      case "removeAttachment": {
        const result = await db.query(
          "UPDATE attachments SET removed_at=now() WHERE workspace_id=$1 AND item_id=$2 AND id=$3 AND removed_at IS NULL",
          [w, id, c.data.attachmentId],
        );
        requireThat(result.rowCount);
        relationChanged = true;
        change = c.data;
        break;
      }
      case "upload":
        requireThat(objectKey, 422, "missing_file");
        relationChanged = true;
        break;
    }
    const changed =
      !prev ||
      relationChanged ||
      canonical(state(next)) !== canonical(state(prev));
    let revision = space.revision;
    if (changed) {
      next = await save(db, w, actor, prev, next);
      if (c.op === "create" && c.data.targetId)
        await link(db, w, actor, id, c.data.targetId, true);
      if (c.op === "upload") {
        const { originalName, mediaType, byteSize } = c.data;
        attachment = (
          await db.query<FileInfo>(
            `INSERT INTO attachments AS a(id,workspace_id,item_id,object_key,original_name,media_type,byte_size,created_by,sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${fileColumns}`,
            [
              randomUUID(),
              w,
              id,
              objectKey,
              originalName,
              mediaType,
              byteSize,
              actor,
              c.data.digest,
            ],
          )
        ).rows[0];
        change = { attachmentId: attachment.id };
      }
      revision = (
        await db.query(
          "UPDATE workspaces SET revision=revision+1 WHERE id=$1 RETURNING revision",
          [w],
        )
      ).rows[0].revision;
      await db.query(
        "INSERT INTO item_revisions(workspace_id,item_id,version,actor_id,api_key_id,mutation_id,action,state,change) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          w,
          id,
          next.version,
          actor,
          apiKeyId ?? null,
          mutationId,
          c.op,
          state(next),
          change,
        ],
      );
    }
    const result: Ack = {
      mutationId,
      itemId: id,
      changed,
      version: next.version,
      workspaceRevision: revision,
      actorId: actor,
      recordedAt: new Date().toISOString(),
      sortKey: next.sortKey,
      sortDate: next.sortDate,
      childSort: next.childSort,
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
      completedAt: next.completedAt,
      attachment,
    };
    return remember(result);
  });
}
