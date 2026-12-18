import {
  applyFields,
  emptyFields,
  type Item,
  type Snapshot,
  type FileInfo,
  type RequestCommand,
  type Ack,
} from "@cms/core/model";
export type LocalCommand =
  | RequestCommand
  | {
      op: "draft";
      itemId: string;
      data: { parentId: string | null; body: string };
    };
export function createsItem(c: LocalCommand) {
  return (
    c.op === "draft" ||
    c.op === "create" ||
    (c.op === "upload" &&
      c.baseVersion === "0" &&
      c.data.parentId !== undefined)
  );
}
export function apply(
  snapshot: Snapshot,
  c: LocalCommand,
  ack?: Ack,
): Snapshot {
  const id = c.itemId;
  const creating = createsItem(c);
  let item: Item | undefined = creating
    ? {
        id,
        body: "",
        parentId: "parentId" in c.data ? (c.data.parentId ?? null) : null,
        archived: false,
        version: "0",
        sortKey: "0",
        ...emptyFields,
      }
    : snapshot.items.find((i) => i.id === id);
  if (!item) return snapshot;
  let { items, links, attachments } = snapshot;
  switch (c.op) {
    case "draft":
      item = { ...item, body: c.data.body };
      break;
    case "create":
      item = { ...applyFields(item, c.data), body: c.data.body ?? "" };
      if (c.data.targetId)
        links = [...links, { sourceId: id, targetId: c.data.targetId }];
      break;
    case "setText":
      item = { ...item, body: c.data.body };
      break;
    case "move":
      item = { ...item, parentId: c.data.parentId };
      break;
    case "setLink":
      links = links.filter(
        (l) => l.sourceId !== id || l.targetId !== c.data.targetId,
      );
      if (c.data.present)
        links = [...links, { sourceId: id, targetId: c.data.targetId }];
      break;
    case "resolveLink": {
      item = {
        ...item,
        unresolved: item.unresolved?.filter(
          (ref) => ref !== c.data.referenceId,
        ),
      };
      const targetId = c.data.targetId;
      if (
        targetId &&
        !links.some((l) => l.sourceId === id && l.targetId === targetId)
      )
        links = [...links, { sourceId: id, targetId }];
      break;
    }
    case "setArchived":
      item = { ...item, archived: c.data.archived };
      break;
    case "setFields":
      item = applyFields(item, c.data);
      break;
    case "upload":
      if (ack?.attachment) attachments = [...attachments, ack.attachment];
      break;
    case "removeAttachment":
      attachments = attachments.filter((f) => f.id !== c.data.attachmentId);
      break;
  }
  if (ack)
    item = {
      ...item,
      version: ack.version,
      sortKey: ack.sortKey,
      completedAt: ack.completedAt,
    };
  const next = item;
  items =
    creating || c.op === "move"
      ? [...items.filter((x) => x.id !== id), next]
      : items.map((x) => (x.id === id ? next : x));
  return { ...snapshot, items, links, attachments };
}
export function indexTree(snapshot: Snapshot) {
  const all = new Map(snapshot.items.map((i) => [i.id, i]));
  const children = new Map<string | null, Item[]>();
  const files = new Map<string, FileInfo[]>();
  const outgoing = new Map<string, string[]>(),
    incoming = new Map<string, string[]>();
  function add<K, V>(map: Map<K, V[]>, key: K, value: V) {
    const a = map.get(key);
    if (a) a.push(value);
    else map.set(key, [value]);
  }
  for (const i of all.values()) if (!i.archived) add(children, i.parentId, i);
  const visible = new Map<string, Item>();
  const stack = [...(children.get(null) ?? [])].reverse();
  while (stack.length) {
    const i = stack.pop()!;
    if (visible.has(i.id)) continue;
    visible.set(i.id, i);
    for (const child of [...(children.get(i.id) ?? [])].reverse())
      stack.push(child);
  }
  for (const f of snapshot.attachments)
    if (visible.has(f.itemId)) add(files, f.itemId, f);
  for (const l of snapshot.links)
    if (visible.has(l.sourceId) && visible.has(l.targetId)) {
      add(outgoing, l.sourceId, l.targetId);
      add(incoming, l.targetId, l.sourceId);
    }
  return { visible, children, files, outgoing, incoming };
}
export function affected(s: Snapshot, c: RequestCommand) {
  const i = s.items.find((x) => x.id === c.itemId);
  switch (c.op) {
    case "setText":
    case "restoreText":
      return i?.body;
    case "move":
      return i?.parentId;
    case "setLink":
      return s.links.some(
        (l) => l.sourceId === c.itemId && l.targetId === c.data.targetId,
      );
    case "setFields":
      return Object.fromEntries(
        Object.keys(c.data).map((k) => [k, i?.[k as keyof Item]]),
      );
    case "resolveLink":
      return i?.unresolved?.includes(c.data.referenceId);
    case "removeAttachment":
      return s.attachments.some((f) => f.id === c.data.attachmentId);
    case "setArchived":
      return i?.archived;
    default:
      return null;
  }
}
