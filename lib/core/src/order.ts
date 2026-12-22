import { z } from "zod";
import type { Item, Snapshot } from "./model.ts";

export const sortMode = z.enum([
  "manual",
  "manual-desc",
  "created",
  "created-desc",
  "modified",
  "modified-desc",
  "name",
  "name-desc",
]);
export type SortMode = z.infer<typeof sortMode>;
export const defaultSort: SortMode = "manual";
export const manual = (mode: SortMode): mode is "manual" | "manual-desc" =>
  mode === "manual" || mode === "manual-desc";
export const descending = (mode: SortMode) => mode.endsWith("-desc");
export const sortDateSchema = z
  .string()
  .max(1050)
  .regex(/^-?(0|[1-9]\d{0,18})(\.\d{1,1024})?$/);
type Position = {
  id: string;
  archived?: boolean;
  sortDate?: string;
  sortKey: string;
};
export type Slot = {
  mode: SortMode;
  beforeId?: string | null;
  afterId?: string | null;
};

// Decimal Unix milliseconds, kept exact in PostgreSQL NUMERIC and on the wire.
// Align only the fractional places needed for this pair. A midpoint needs at
// most one extra digit. Number alone loses precision after a few close drops.
function align(a: string, b: string) {
  const digits = Math.max(
    a.split(".")[1]?.length ?? 0,
    b.split(".")[1]?.length ?? 0,
  );
  const scaled = (s: string) => {
    const [i, f = ""] = s.split(".");
    return BigInt(i + f.padEnd(digits, "0"));
  };
  return { a: scaled(a), b: scaled(b), digits };
}
function decimal(value: bigint, digits: number) {
  const sign = value < 0 ? "-" : "";
  const s = (value < 0 ? -value : value).toString().padStart(digits + 1, "0");
  return (
    sign +
    (digits
      ? (s.slice(0, -digits) + "." + s.slice(-digits)).replace(/\.?0+$/, "")
      : s)
  );
}
export function compareDates(a: string, b: string) {
  if (a === b) return 0;
  const fast = Number(a) - Number(b);
  if (fast) return fast;
  const v = align(a, b);
  return v.a < v.b ? -1 : v.a === v.b ? 0 : 1;
}
export function between(lower?: string, upper?: string, now = Date.now()) {
  if (lower === undefined && upper === undefined) return String(now);
  if (lower === undefined || upper === undefined) {
    const { a, b, digits } = align(
      (lower ?? upper)!,
      lower === undefined ? "-1000" : "1000",
    );
    return decimal(a + b, digits);
  }
  const { a, b, digits } = align(lower, upper);
  if (a >= b) throw new RangeError("Invalid gap");
  return decimal((a + b) * 5n, digits + 1);
}
export function position(i: Position) {
  return i.sortDate ?? i.sortKey;
}
export function compareManual(a: Position, b: Position) {
  return (
    compareDates(position(a), position(b)) ||
    Number(BigInt(a.sortKey) - BigInt(b.sortKey)) ||
    (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)
  );
}
export const createdTime = (item: Item) =>
  item.sourceCreatedAt ?? item.createdAt;
export const modifiedTime = (item: Item) =>
  item.version === "1" && item.sourceUpdatedAt
    ? item.sourceUpdatedAt
    : item.updatedAt;
export function compareItems(mode: SortMode, name: (row: Item) => string) {
  const direction = descending(mode) ? -1 : 1;
  const time = mode.startsWith("created") ? createdTime : modifiedTime;
  const timestamp = (item: Item) => {
    const ms = Date.parse(time(item) ?? "");
    return Number.isNaN(ms) ? -Infinity : ms;
  };
  return (a: Item, b: Item) => {
    let cmp = 0;
    if (mode.startsWith("name")) {
      const left = name(a).normalize().toLowerCase(),
        right = name(b).normalize().toLowerCase();
      cmp = left < right ? -1 : left > right ? 1 : 0;
    } else if (!manual(mode)) cmp = timestamp(a) - timestamp(b);
    return direction * (cmp || compareManual(a, b));
  };
}
export function effectiveMode(s: Snapshot, parent: string | null) {
  const byId = new Map(s.items.map((i) => [i.id, i]));
  const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const i = byId.get(parent);
    if (i?.childSort) return i.childSort;
    parent = i?.parentId ?? null;
  }
  return s.rootSort ?? defaultSort;
}

// A slot names both adjacent siblings in display order. The server recomputes
// the gap while holding the workspace lock. A stale anchor cannot redirect a drop.
export function insertionDate(rows: Position[], slot: Slot, now = Date.now()) {
  const sorted = rows.filter((i) => !i.archived).sort(compareManual);
  const [left, right] = descending(slot.mode)
    ? [slot.beforeId, slot.afterId]
    : [slot.afterId, slot.beforeId];
  const index = left === null ? -1 : sorted.findIndex((i) => i.id === left);
  if (
    (sorted[index]?.id ?? null) !== left ||
    (sorted[index + 1]?.id ?? null) !== right
  )
    return;
  const lower = sorted[index],
    upper = sorted[index + 1];
  if (lower && upper && compareDates(position(lower), position(upper)) >= 0)
    return;
  let value = between(lower && position(lower), upper && position(upper), now);
  // Archived rows still need distinct dates when they are restored.
  if (rows.some((r) => r.archived && compareDates(position(r), value) === 0)) {
    const next = rows
      .slice()
      .sort(compareManual)
      .find((r) => compareDates(position(r), value) > 0);
    value = between(value, next && position(next));
  }
  return value;
}
export function movedDate(
  rows: Position[],
  mode: SortMode,
  slot: Slot | undefined,
  prior: string,
  now = Date.now(),
) {
  if (slot && manual(mode)) return insertionDate(rows, slot, now);
  if (
    !manual(mode) &&
    !rows.some((r) => compareDates(position(r), prior) === 0)
  )
    return prior;
  const first = mode === "manual-desc",
    edge = rows
      .slice()
      .sort(compareManual)
      .at(first ? 0 : -1);
  return between(
    !first && edge ? position(edge) : undefined,
    first && edge ? position(edge) : undefined,
    now,
  );
}
export function freshDate(rows: Position[], now: number) {
  const date = String(now);
  if (!rows.some((r) => compareDates(position(r), date) === 0)) return date;
  const sorted = rows.slice().sort(compareManual);
  const end = String(now + 1);
  const last = sorted.findLast((r) => compareDates(position(r), end) < 0);
  return between(last ? position(last) : date, end);
}

// Iterative, so a deep branch inherits the nearest explicit policy in one
// pass. Consumers that need archived branches pass all rows as active.
export function sortedTree(
  snapshot: Pick<Snapshot, "items" | "rootSort">,
  fileName: (id: string) => string | undefined,
  rootParent: string | null = null,
) {
  const children = new Map<string | null, Item[]>();
  for (const row of snapshot.items) {
    if (row.archived) continue;
    const list = children.get(row.parentId);
    if (list) list.push(row);
    else children.set(row.parentId, [row]);
  }
  const visible = new Map<string, Item>();
  const modes = new Map<string | null, SortMode>([
    [rootParent, snapshot.rootSort ?? defaultSort],
  ]);
  const name = (i: Item) =>
    i.body.trim().split(/\r?\n/, 1)[0] ||
    fileName(i.id) ||
    i.numberValue ||
    i.dateValue ||
    i.dueOn ||
    (i.taskStatus ? "Task" : "Untitled");
  function sorted(parent: string | null) {
    const list = children.get(parent) ?? [];
    if (list.length > 1) list.sort(compareItems(modes.get(parent)!, name));
    return list;
  }
  const stack = sorted(rootParent).slice().reverse();
  while (stack.length) {
    const i = stack.pop()!;
    if (visible.has(i.id)) continue;
    visible.set(i.id, i);
    modes.set(i.id, i.childSort ?? modes.get(i.parentId)!);
    const siblings = sorted(i.id);
    for (let n = siblings.length - 1; n >= 0; --n) stack.push(siblings[n]);
  }
  return { visible, children, modes };
}
