import { createHash, randomUUID } from "node:crypto";
import { place, clearOverrides } from "./ordering.ts";
import { manual } from "./order.ts";
import type pg from "pg";
import { access, Fault, requireThat, transaction, type DB } from "./db.ts";
import {
  assertLiveWriteCredential,
  finalizeLiveWriteCredential,
  type WriteCredentialGuard,
} from "./api-keys.ts";
import { assertActiveEditorLease } from "./editor-lease.ts";
import {
  active,
  assertInSubtree,
  assertReceiptInSubtree,
  detail,
  fileColumns,
  filterSubtreeIds,
  itemColumns,
} from "./read.ts";
import {
  applyFields,
  isCustomTaskStatus,
  emptyFields,
  type Item,
  type RequestCommand,
  type BatchCommand,
  type BatchAck,
  type Ack,
  type FileInfo,
  type Space,
} from "./model.ts";

function serializeCanonical(value: unknown, preserveArrays: boolean): string {
  if (preserveArrays && Array.isArray(value))
    return (
      "[" + value.map((item) => serializeCanonical(item, true)).join(",") + "]"
    );
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([key, v]) =>
            JSON.stringify(key) + ":" + serializeCanonical(v, preserveArrays),
        )
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}

// Individual command receipts (both single-command POST W/commands and per-item
// receipts written by POST W/commands/batch) retain the pre-007 Object.entries
// canonical hash so retries work in BOTH directions across 007 <-> pre-007
// rolling deployments or rollbacks (including setSort/setRootSort data.reset).
const canonical = (value: unknown) => serializeCanonical(value, false);

// Array-aware canonical serializer for the new batch envelope receipt (which has
// no pre-007 reader) and accepted as a read fallback on single-command retries.
const batchCanonical = (value: unknown) => serializeCanonical(value, true);

// Structural operations (move, setSort, setRootSort, setArchived) cannot add or
// remove qualifying item content, so they must never overwrite attribution for
// an earlier command that emptied an item in the same batch.
const contentAffectingOps = new Set<RequestCommand["op"]>([
  "create",
  "setText",
  "restoreText",
  "setFields",
  "setLink",
  "resolveLink",
  "removeAttachment",
  "upload",
]);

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

async function enforceSubtreeCommand(
  db: DB,
  w: string,
  c: RequestCommand,
  rootItemId: string,
  rootVerified = false,
) {
  if (!rootVerified) await active(db, w, rootItemId);
  // A subtree key cannot register a workspace label or probe its existence.
  if (
    c.op === "setRootSort" ||
    ((c.op === "create" || c.op === "setFields") &&
      isCustomTaskStatus(c.data.taskStatus))
  )
    throw new Fault(403, "insufficient_scope");
  const creating =
    c.op === "create" || (c.op === "upload" && c.baseVersion === "0");
  if (creating) {
    const parentId = c.data.parentId ?? null;
    requireThat(parentId !== null, 403, "insufficient_scope");
    await assertInSubtree(db, w, parentId, rootItemId, false, true);
    if (c.op === "create" && c.data.targetId)
      await assertInSubtree(db, w, c.data.targetId, rootItemId, false, true);
    return;
  }

  const allowArchived = c.op === "setArchived" && !c.data.archived;
  await assertInSubtree(db, w, c.itemId, rootItemId, allowArchived, true);

  if (c.itemId === rootItemId) {
    requireThat(
      c.op !== "setArchived" && c.op !== "move",
      403,
      "insufficient_scope",
    );
  }
  if (c.op === "move") {
    requireThat(c.data.parentId !== null, 403, "insufficient_scope");
    await assertInSubtree(db, w, c.data.parentId, rootItemId, false, true);
  }
  if ((c.op === "setLink" || c.op === "resolveLink") && c.data.targetId) {
    await assertInSubtree(db, w, c.data.targetId, rootItemId, false, true);
  }
  if (c.op === "setSort" && c.data.reset?.length) {
    const resetIds = [...new Set(c.data.reset.map((e) => e.id))];
    const allowed = await filterSubtreeIds(
      db,
      w,
      rootItemId,
      resetIds,
      false,
      true,
    );
    requireThat(allowed.size === resetIds.length, 404, "unavailable");
  }
}

async function applyCommand(
  db: DB,
  space: Space,
  actor: string,
  c: RequestCommand,
  options: {
    objectKey?: string;
    apiKeyId?: string;
    rootItemId?: string | null;
    rootVerified?: boolean;
    deferRevisionAndReceipt?: boolean;
  } = {},
): Promise<Ack> {
  const w = space.id;
  const { itemId: id, mutationId, baseVersion } = c;
  const {
    objectKey,
    apiKeyId,
    rootItemId,
    rootVerified,
    deferRevisionAndReceipt,
  } = options;

  if (rootItemId) {
    await enforceSubtreeCommand(db, w, c, rootItemId, rootVerified);
  }

  if (c.op === "setRootSort") {
    requireThat(id === w, 422, "wrong_workspace");
    requireThat(baseVersion === space.sortVersion, 409, "sorting_changed");
    const reset = await clearOverrides(db, w, actor, c, apiKeyId);
    const changed = reset || space.rootSort !== c.data.mode;
    if (changed) {
      const r = await db.query(
        deferRevisionAndReceipt
          ? `UPDATE workspaces SET root_sort=$2,sort_version=sort_version+1
             WHERE id=$1 RETURNING revision,sort_version`
          : `UPDATE workspaces SET root_sort=$2,sort_version=sort_version+1,revision=revision+1
             WHERE id=$1 RETURNING revision,sort_version`,
        [w, c.data.mode],
      );
      space.rootSort = c.data.mode;
      space.sortVersion = r.rows[0].sort_version;
      space.revision = r.rows[0].revision;
    }
    return {
      mutationId,
      itemId: w,
      version: space.sortVersion!,
      workspaceRevision: space.revision,
      changed,
      actorId: actor,
      recordedAt: new Date().toISOString(),
      sortKey: "0",
      completedAt: null,
    };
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
    const unarchiving = c.op === "setArchived" && !c.data.archived;
    if (unarchiving) {
      prev = (
        await db.query<Item>(
          `SELECT ${itemColumns} FROM items i WHERE i.workspace_id=$1 AND i.id=$2 AND i.archived AND (i.parent_id IS NULL OR i.parent_id IN (SELECT id FROM active_ids($1)))`,
          [w, id],
        )
      ).rows[0];
      requireThat(prev);
    } else prev = await active(db, w, id);
    if (prev.version !== baseVersion) {
      if (deferRevisionAndReceipt)
        throw new Fault(409, "stale_version", { itemId: id });
      throw new Fault(409, "stale_version", {
        itemId: id,
        current: unarchiving
          ? await detail(db, w, id, { rootItemId, includeArchived: true })
          : await detail(db, w, id, { rootItemId }),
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
      if (c.data.targetId) await link(db, w, actor, id, c.data.targetId, true);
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
    if (!deferRevisionAndReceipt) {
      revision = (
        await db.query(
          "UPDATE workspaces SET revision=revision+1 WHERE id=$1 RETURNING revision",
          [w],
        )
      ).rows[0].revision;
      space.revision = revision;
    }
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
  return {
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
}

export function mutate(
  pool: pg.Pool,
  actor: string,
  w: string,
  c: RequestCommand,
  objectKey?: string,
  apiKeyId?: string,
  rootItemId?: string | null,
  credentialGuard?: WriteCredentialGuard,
  editorId?: string,
): Promise<Ack> {
  const { mutationId } = c;
  const payload = { w, ...c };
  const hash = createHash("sha256").update(canonical(payload)).digest("hex");
  return transaction(pool, async (db) => {
    const space = await access(db, actor, w, "editor", true);
    await assertLiveWriteCredential(db, actor, w, credentialGuard);
    const receipt = (
      await db.query(
        "SELECT request_hash,result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
        [w, actor, mutationId],
      )
    ).rows[0];
    if (receipt) {
      const matches =
        receipt.request_hash === hash ||
        receipt.request_hash ===
          createHash("sha256").update(batchCanonical(payload)).digest("hex");
      requireThat(matches, 409, "mutation_reused");
      await assertReceiptInSubtree(
        db,
        w,
        receipt.result as Ack,
        rootItemId,
        "forbid",
      );
      return receipt.result;
    }
    await assertActiveEditorLease(db, actor, w, editorId);
    const result = await applyCommand(db, space, actor, c, {
      objectKey,
      apiKeyId,
      rootItemId,
    });
    await db.query(
      "INSERT INTO mutation_receipts(workspace_id,actor_id,mutation_id,request_hash,result) VALUES($1,$2,$3,$4,$5)",
      [w, actor, mutationId, hash, result],
    );
    await finalizeLiveWriteCredential(db, actor, w, credentialGuard);
    return result;
  });
}

export async function mutateBatch(
  pool: pg.Pool,
  actor: string,
  w: string,
  batch: BatchCommand,
  options: {
    apiKeyId?: string;
    rootItemId?: string | null;
    credentialGuard?: WriteCredentialGuard;
    editorId?: string;
  } = {},
): Promise<BatchAck> {
  const batchHash = createHash("sha256")
    .update(
      batchCanonical({
        w,
        batchId: batch.batchId,
        commands: batch.commands,
      }),
    )
    .digest("hex");

  let staleFailure:
    | {
        commandIndex: number;
        mutationId: string;
        itemId: string;
      }
    | undefined;

  try {
    return await transaction(pool, async (db) => {
      staleFailure = undefined;
      const space = await access(db, actor, w, "editor", true);
      await assertLiveWriteCredential(db, actor, w, options.credentialGuard);
      const existingBatch = (
        await db.query(
          "SELECT request_hash,result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
          [w, actor, batch.batchId],
        )
      ).rows[0];
      if (existingBatch) {
        requireThat(
          existingBatch.request_hash === batchHash,
          409,
          "mutation_reused",
        );
        await assertReceiptInSubtree(
          db,
          w,
          existingBatch.result as BatchAck,
          options.rootItemId,
          "forbid",
        );
        return existingBatch.result as BatchAck;
      }

      await assertActiveEditorLease(db, actor, w, options.editorId);

      const innerIds = batch.commands.map((c) => c.mutationId);
      const collidingRows = (
        await db.query<{ mutation_id: string }>(
          "SELECT mutation_id FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=ANY($3::uuid[])",
          [w, actor, innerIds],
        )
      ).rows;
      if (collidingRows.length) {
        const reusedSet = new Set(collidingRows.map((r) => r.mutation_id));
        const hitIndex = batch.commands.findIndex((c) =>
          reusedSet.has(c.mutationId),
        );
        throw new Fault(409, "mutation_reused", {
          commandIndex: hitIndex,
          mutationId: batch.commands[hitIndex].mutationId,
        });
      }

      if (options.rootItemId) await active(db, w, options.rootItemId);

      const results: Ack[] = [];
      const createdItemIds = new Set<string>();
      const lastContentChangeByItem = new Map<
        string,
        { commandIndex: number; mutationId: string }
      >();
      let anyChanged = false;
      for (const [index, cmd] of batch.commands.entries()) {
        try {
          const ack = await applyCommand(db, space, actor, cmd, {
            apiKeyId: options.apiKeyId,
            rootItemId: options.rootItemId,
            rootVerified: Boolean(options.rootItemId),
            deferRevisionAndReceipt: true,
          });
          if (ack.changed) {
            anyChanged = true;
            if (cmd.op === "create") createdItemIds.add(cmd.itemId);
            if (
              cmd.op !== "setRootSort" &&
              createdItemIds.has(cmd.itemId) &&
              contentAffectingOps.has(cmd.op)
            ) {
              lastContentChangeByItem.set(cmd.itemId, {
                commandIndex: index,
                mutationId: cmd.mutationId,
              });
            }
          }
          results.push(ack);
        } catch (err) {
          if (err instanceof Fault) {
            if (err.code === "stale_version" && cmd.op !== "setRootSort") {
              staleFailure = {
                commandIndex: index,
                mutationId: cmd.mutationId,
                itemId: cmd.itemId,
              };
            }
            throw new Fault(err.status, err.code, {
              ...err.details,
              commandIndex: index,
              mutationId: cmd.mutationId,
            });
          }
          throw err;
        }
      }

      if (createdItemIds.size) {
        const emptyRows = (
          await db.query<{ id: string }>(
            `SELECT i.id
             FROM items i
             WHERE i.workspace_id = $1
               AND i.id = ANY($2::uuid[])
               AND item_lacks_content(i.id)`,
            [w, [...createdItemIds]],
          )
        ).rows;
        if (emptyRows.length) {
          const emptySet = new Set(emptyRows.map((r) => r.id));
          let chosen:
            | { itemId: string; commandIndex: number; mutationId: string }
            | undefined;
          for (const [itemId, info] of lastContentChangeByItem) {
            if (!emptySet.has(itemId)) continue;
            if (!chosen || info.commandIndex < chosen.commandIndex) {
              chosen = { itemId, ...info };
            }
          }
          if (chosen) throw new Fault(422, "content_required", chosen);
        }
      }

      await db.query("SET CONSTRAINTS ALL IMMEDIATE");

      let finalRevision = space.revision;
      if (anyChanged) {
        finalRevision = (
          await db.query(
            "UPDATE workspaces SET revision=revision+1 WHERE id=$1 RETURNING revision",
            [w],
          )
        ).rows[0].revision;
        space.revision = finalRevision;
      }

      const finalizedResults = results.map((r) => ({
        ...r,
        workspaceRevision: finalRevision,
      }));

      const batchAck: BatchAck = {
        batchId: batch.batchId,
        workspaceRevision: finalRevision,
        changed: anyChanged,
        results: finalizedResults,
      };

      const receiptIds = [
        ...batch.commands.map((cmd) => cmd.mutationId),
        batch.batchId,
      ];
      const receiptHashes = [
        ...batch.commands.map((cmd) =>
          createHash("sha256")
            .update(canonical({ w, ...cmd }))
            .digest("hex"),
        ),
        batchHash,
      ];
      const receiptPayloads = [
        ...finalizedResults.map((r) => JSON.stringify(r)),
        JSON.stringify(batchAck),
      ];
      await db.query(
        `INSERT INTO mutation_receipts(workspace_id, actor_id, mutation_id, request_hash, result)
         SELECT $1, $2, u.mutation_id, u.request_hash, u.result
         FROM unnest($3::uuid[], $4::text[], $5::jsonb[]) AS u(mutation_id, request_hash, result)`,
        [w, actor, receiptIds, receiptHashes, receiptPayloads],
      );
      await finalizeLiveWriteCredential(db, actor, w, options.credentialGuard);
      return batchAck;
    });
  } catch (err) {
    if (err instanceof Fault && err.code === "stale_version" && staleFailure) {
      const failure = staleFailure;
      const committedCurrent = await transaction(
        pool,
        async (db) => {
          await access(db, actor, w, "editor");
          await assertLiveWriteCredential(
            db,
            actor,
            w,
            options.credentialGuard,
            false,
          );
          try {
            return await detail(db, w, failure.itemId, {
              rootItemId: options.rootItemId,
            });
          } catch (activeErr) {
            if (!(
              activeErr instanceof Fault &&
              activeErr.status === 404 &&
              activeErr.code === "unavailable"
            )) {
              throw activeErr;
            }
          }
          return detail(db, w, failure.itemId, {
            rootItemId: options.rootItemId,
            includeArchived: true,
          });
        },
        true,
      ).catch((readErr) => {
        if (readErr instanceof Fault) return undefined;
        throw readErr;
      });
      throw new Fault(409, "stale_version", {
        itemId: failure.itemId,
        commandIndex: failure.commandIndex,
        mutationId: failure.mutationId,
        ...(committedCurrent ? { current: committedCurrent } : {}),
      });
    }
    throw err;
  }
}
