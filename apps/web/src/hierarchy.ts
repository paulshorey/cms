import { label, type Item } from "@cms/core/model";
import type { indexTree } from "./tree";

export type Tree = ReturnType<typeof indexTree>;
export type Row = { item: Item; depth: number };
export function title(tree: Tree, item: Item) {
  const fallback = label(item, tree.files.get(item.id));
  if (item.body.trim() || tree.files.get(item.id)?.length) return fallback;
  return (
    item.numberValue ??
    item.dateValue ??
    item.dueOn ??
    (item.taskStatus
      ? "Task"
      : item.unresolved?.length
        ? "Outside this backup"
        : tree.outgoing.has(item.id)
          ? "Linked item"
          : fallback)
  );
}

// Descendants appear once, in sibling order. References never advance the walk.
export function treeRows(
  tree: Tree,
  root?: string,
  collapsed?: Set<string>,
  query = "",
) {
  const filter = query.trim().toLowerCase();
  const matches = new Set<string>();
  if (filter) {
    for (const item of tree.visible.values()) {
      if (
        ![
          item.body,
          title(tree, item),
          ...(tree.files.get(item.id) ?? []).map((f) => f.originalName),
        ].some((s) => s.toLowerCase().includes(filter))
      )
        continue;
      let current: Item | undefined = item;
      while (current && !matches.has(current.id)) {
        matches.add(current.id);
        current = current.parentId
          ? tree.visible.get(current.parentId)
          : undefined;
      }
    }
  }
  const result: Row[] = [];
  const stack: Row[] = [];
  function push(items: Item[] | undefined, depth: number) {
    if (!items) return;
    for (let i = items.length - 1; i >= 0; i--)
      stack.push({ item: items[i], depth });
  }
  if (root) {
    const item = tree.visible.get(root);
    if (item) stack.push({ item, depth: 0 });
  } else push(tree.children.get(null), 0);
  while (stack.length) {
    const row = stack.pop()!;
    if (filter && !matches.has(row.item.id)) continue;
    result.push(row);
    if (filter || !collapsed?.has(row.item.id))
      push(tree.children.get(row.item.id), row.depth + 1);
  }
  return result;
}
export function itemBreadcrumb(tree: Tree, item: Item) {
  const parts = [title(tree, item)];
  let p = item.parentId;
  const seen = new Set<string>([item.id]);
  while (p && !seen.has(p)) {
    seen.add(p);
    const parent = tree.visible.get(p);
    if (!parent) break;
    parts.unshift(title(tree, parent));
    p = parent.parentId;
  }
  return parts.join(" / ");
}

export function itemPath(space: string, id?: string) {
  return "/w/" + space + (id ? "/i/" + id : "");
}
