import {
  MAX_BATCH_COMMANDS,
  body as bodySchema,
  wouldCycle,
  type Item,
} from "@cms/core/model";
import { defaultSort, manual } from "@cms/core/order";
import type { Edit } from "./sync";
import { title, type Row, type Tree } from "./hierarchy";

export type Zone = "before" | "inside" | "after";
export type Target = { id: string; zone: Zone };
export type MoveEdit = Extract<Edit, { op: "move" }>;
export type Guide = {
  target?: Target;
  message: string;
  edits?: MoveEdit[];
};
export const WORKSPACE_ROOT = "workspace";

/**
 * Returns selected item IDs in current display order, omitting any item whose
 * ancestor is also selected so moving a branch preserves its subtree instead of
 * flattening descendants out of it.
 */
export function topLevelSelection(
  visible: Map<string, Item>,
  selected: ReadonlySet<string>,
  rows: readonly Row[],
  draft?: string,
): string[] {
  if (!selected.size) return [];
  const result: string[] = [];
  for (const { item } of rows) {
    if (item.id === draft || !selected.has(item.id)) continue;
    let ancestor = item.parentId;
    let nested = false;
    const seen = new Set<string>([item.id]);
    while (ancestor && !seen.has(ancestor)) {
      if (selected.has(ancestor)) {
        nested = true;
        break;
      }
      seen.add(ancestor);
      ancestor = visible.get(ancestor)?.parentId ?? null;
    }
    if (!nested) result.push(item.id);
  }
  return result;
}

/**
 * Returns the set of all items that will move when moving `roots` (the roots
 * themselves plus all of their visible descendants).
 */
export function movingSubtreeIds(
  tree: Pick<Tree, "children">,
  roots: readonly string[],
): Set<string> {
  const all = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const id = stack.pop()!;
    if (all.has(id)) continue;
    all.add(id);
    for (const child of tree.children.get(id) ?? []) stack.push(child.id);
  }
  return all;
}

export function proposeMove(
  tree: Tree,
  sources: readonly string[],
  target?: Target,
  draft?: string,
): Guide {
  const moving = sources
    .map((id) => tree.visible.get(id))
    .filter((i): i is Item => !!i && i.id !== draft);
  if (!target || !moving.length)
    return { message: "Choose a row or the workspace root." };
  const multi = moving.length > 1;
  const movingIds = moving.map((i) => i.id);
  const movingSet = new Set(movingIds);
  const { id, zone } = target;
  const row = id === WORKSPACE_ROOT ? undefined : tree.visible.get(id);
  if (id !== WORKSPACE_ROOT && (!row || id === draft || movingSet.has(id)))
    return {
      message: multi
        ? "Choose a saved item outside the selection."
        : "Choose another saved item.",
    };
  const parentId = row ? (zone === "inside" ? id : row.parentId) : null;
  if (movingIds.some((src) => wouldCycle(tree.visible, src, parentId)))
    return {
      message: multi
        ? "Selected items can’t be moved into themselves or their descendants."
        : "An item can’t contain itself or its own parent.",
    };
  const mode = tree.modes.get(parentId) ?? defaultSort;
  const targetName = row ? title(tree, row) : "workspace root";
  const destName = parentId
    ? title(tree, tree.visible.get(parentId)!)
    : "workspace root";

  if (!manual(mode)) {
    const edits: MoveEdit[] = moving
      .filter((m) => m.parentId !== parentId)
      .map((m) => ({
        itemId: m.id,
        op: "move",
        data: { parentId, slot: { mode } },
      }));
    if (!edits.length)
      return {
        message:
          "This list is sorted automatically. Choose Manual to rearrange siblings.",
      };
    return {
      target: { id: parentId ?? WORKSPACE_ROOT, zone: "inside" },
      message:
        (multi
          ? `Move ${edits.length} ${edits.length === 1 ? "item" : "items"} into `
          : "Move into ") +
        destName +
        " · automatic order",
      edits,
    };
  }

  const live = (tree.children.get(parentId) ?? [])
    .filter((i) => i.id !== draft)
    .map((i) => i.id);
  const remaining = live.filter((x) => !movingSet.has(x));
  const insertAt =
    zone === "inside" || !row
      ? remaining.length
      : remaining.indexOf(id) + (zone === "after" ? 1 : 0);
  if (insertAt < 0) return { message: "Choose another saved item." };
  const desired = [
    ...remaining.slice(0, insertAt),
    ...movingIds,
    ...remaining.slice(insertAt),
  ];
  if (
    moving.every((m) => m.parentId === parentId) &&
    desired.length === live.length &&
    desired.every((x, i) => x === live[i])
  )
    return { message: "Already here." };

  const sim = [...live];
  const edits: MoveEdit[] = [];

  if (row && zone === "before") {
    let anchor = id;
    for (let j = movingIds.length - 1; j >= 0; j--) {
      const src = movingIds[j];
      const srcIdx = sim.indexOf(src);
      const anchorIdx = sim.indexOf(anchor);
      if (srcIdx !== -1 && srcIdx === anchorIdx - 1) {
        anchor = src;
        continue;
      }
      if (srcIdx !== -1) sim.splice(srcIdx, 1);
      const pos = sim.indexOf(anchor);
      edits.push({
        itemId: src,
        op: "move",
        data: {
          parentId,
          slot: { mode, afterId: sim[pos - 1] ?? null, beforeId: anchor },
        },
      });
      sim.splice(pos, 0, src);
      anchor = src;
    }
  } else {
    // Both "after row" and "inside parent / workspace root" append sequentially
    // after a fixed anchor (or from position 0 when no non-moving sibling exists).
    let anchor: string | null =
      row && zone === "after" ? id : (remaining.at(-1) ?? null);
    for (let j = 0; j < movingIds.length; j++) {
      const src = movingIds[j];
      const srcIdx = sim.indexOf(src);
      if (anchor === null) {
        if (srcIdx === 0) {
          anchor = src;
          continue;
        }
        if (srcIdx !== -1) sim.splice(srcIdx, 1);
        edits.push({
          itemId: src,
          op: "move",
          data: {
            parentId,
            slot: { mode, afterId: null, beforeId: sim[0] ?? null },
          },
        });
        sim.unshift(src);
        anchor = src;
      } else {
        const anchorIdx = sim.indexOf(anchor);
        if (srcIdx !== -1 && srcIdx === anchorIdx + 1) {
          anchor = src;
          continue;
        }
        if (srcIdx !== -1) sim.splice(srcIdx, 1);
        const pos = sim.indexOf(anchor);
        edits.push({
          itemId: src,
          op: "move",
          data: {
            parentId,
            slot: { mode, afterId: anchor, beforeId: sim[pos + 1] ?? null },
          },
        });
        sim.splice(pos + 1, 0, src);
        anchor = src;
      }
    }
  }

  return {
    target,
    message: multi
      ? {
          before: `Move ${moving.length} items before `,
          inside: `Move ${moving.length} items into `,
          after: `Move ${moving.length} items after `,
        }[zone] + targetName
      : { before: "Before ", inside: "Move into ", after: "After " }[zone] +
        targetName,
    edits,
  };
}

/**
 * Plans creating a new parent item under `parentId` with non-empty `body` and
 * moving `itemIds` (preserving their display order) inside the new parent item.
 */
export function planGroupIntoNewItem(
  tree: Tree,
  parentId: string | null,
  itemIds: readonly string[],
  newItemId: string,
  rawBody: string,
  draft?: string,
): { edits: Edit[] } | { error: string } {
  const trimmed = rawBody.trim();
  if (!trimmed) return { error: "Enter text for the new parent item." };
  if (!bodySchema.safeParse(trimmed).success)
    return { error: "Check the text length or invalid characters." };
  if (parentId !== null && (!tree.visible.has(parentId) || parentId === draft))
    return { error: "The target parent item is unavailable." };
  const items = itemIds
    .map((id) => tree.visible.get(id))
    .filter((i): i is Item => !!i && i.id !== draft);
  if (!items.length) return { error: "There are no items to move." };
  // Guard against creating the new parent under one of the moving items' subtrees.
  if (
    parentId !== null &&
    items.some((i) => wouldCycle(tree.visible, i.id, parentId))
  )
    return {
      error: "Items can’t be grouped under one of their own descendants.",
    };

  const mode = tree.modes.get(parentId) ?? defaultSort;
  const edits: Edit[] = [
    {
      op: "create",
      itemId: newItemId,
      data: { parentId, body: trimmed },
    },
  ];
  if (manual(mode)) {
    let prevId: string | null = null;
    for (const item of items) {
      edits.push({
        op: "move",
        itemId: item.id,
        data: {
          parentId: newItemId,
          slot: { mode, afterId: prevId, beforeId: null },
        },
      });
      prevId = item.id;
    }
  } else {
    for (const item of items) {
      edits.push({
        op: "move",
        itemId: item.id,
        data: {
          parentId: newItemId,
          slot: { mode },
        },
      });
    }
  }
  return { edits };
}

/**
 * Splits a list of prepared queue items into request chunks of at most
 * `maxBatch` commands (default `MAX_BATCH_COMMANDS` = 250). Chunks with more
 * than one command receive a shared `batchId` (submitted to
 * `POST W/commands/batch`); a single-command chunk omits `batchId` (submitted
 * to `POST W/commands`).
 */
export function chunkBatchCommands<T>(
  prepared: readonly T[],
  makeBatchId: () => string,
  maxBatch = MAX_BATCH_COMMANDS,
): Array<{ batchId?: string; items: T[] }> {
  const chunks: Array<{ batchId?: string; items: T[] }> = [];
  for (let i = 0; i < prepared.length; i += maxBatch) {
    const items = prepared.slice(i, i + maxBatch);
    chunks.push(
      items.length > 1 ? { batchId: makeBatchId(), items } : { items },
    );
  }
  return chunks;
}
