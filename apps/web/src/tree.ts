import {
  defaultSort,
  effectiveMode,
  freshDate,
  movedDate,
  position,
  sortDateSchema,
  sortedTree,
} from "@cms/core/order";
import {
  applyFields,
  isCustomTaskStatus,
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
  time = Date.now(),
): Snapshot {
  const now = new Date(time).toISOString();
  if (c.op === "setSort" || c.op === "setRootSort") {
    const cleared = new Map(c.data.reset?.map((o) => [o.id, o.version]));
    if (cleared.size)
      snapshot = {
        ...snapshot,
        items: snapshot.items.map((i) =>
          cleared.get(i.id) === i.version
            ? {
                ...i,
                childSort: null,
                updatedAt: ack?.recordedAt ?? now,
                version: String(BigInt(i.version) + 1n),
              }
            : i,
        ),
      };
    if (c.op === "setRootSort")
      return {
        ...snapshot,
        rootSort: c.data.mode,
        sortVersion: ack?.version ?? snapshot.sortVersion,
      };
  }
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
        childSort: null,
        createdAt: now,
        ...emptyFields,
      }
    : snapshot.items.find((i) => i.id === id);
  if (!item) return snapshot;
  let { items, links, attachments } = snapshot;
  if (creating) {
    const parentId = item.parentId;
    const date =
      ack?.sortDate ??
      freshDate(
        items.filter((i) => i.parentId === parentId),
        time,
      );
    if (!sortDateSchema.safeParse(date).success) return snapshot;
    item.sortDate = date;
  }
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
    case "setSort":
      item = { ...item, childSort: c.data.mode };
      break;
    case "move": {
      const { parentId, slot } = c.data;
      const siblings = items.filter(
        (i) => i.parentId === parentId && i.id !== id,
      );
      const mode = slot?.mode ?? effectiveMode(snapshot, parentId);
      const date =
        ack?.sortDate ?? movedDate(siblings, mode, slot, position(item), time);
      if (date === undefined || !sortDateSchema.safeParse(date).success)
        return snapshot;
      item = { ...item, parentId, sortDate: date };
      break;
    }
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
  item = {
    ...item,
    updatedAt: ack?.updatedAt ?? now,
    sourceUpdatedAt: ack && !ack.changed ? item.sourceUpdatedAt : null,
  };
  if (ack)
    item = {
      ...item,
      createdAt: ack.createdAt ?? item.createdAt,
      sortDate: ack.sortDate ?? item.sortDate,
      version: ack.version,
      sortKey: ack.sortKey,
      completedAt: ack.completedAt,
    };
  const status = item.taskStatus;
  if (
    status &&
    isCustomTaskStatus(status) &&
    !snapshot.taskStatuses?.includes(status)
  ) {
    snapshot = {
      ...snapshot,
      taskStatuses: [...(snapshot.taskStatuses ?? []), status].sort(),
    };
  }
  const next = item;
  items =
    creating || c.op === "move"
      ? [...items.filter((x) => x.id !== id), next]
      : items.map((x) => (x.id === id ? next : x));
  return { ...snapshot, items, links, attachments };
}
export function indexTree(snapshot: Snapshot) {
  const files = new Map<string, FileInfo[]>();
  const outgoing = new Map<string, string[]>(),
    incoming = new Map<string, string[]>();
  function add<K, V>(map: Map<K, V[]>, key: K, value: V) {
    const a = map.get(key);
    if (a) a.push(value);
    else map.set(key, [value]);
  }
  for (const f of snapshot.attachments) add(files, f.itemId, f);
  const { visible, children, modes } = sortedTree(
    snapshot,
    (id) => files.get(id)?.[0].originalName,
  );
  for (const id of files.keys()) if (!visible.has(id)) files.delete(id);
  for (const l of snapshot.links)
    if (visible.has(l.sourceId) && visible.has(l.targetId)) {
      add(outgoing, l.sourceId, l.targetId);
      add(incoming, l.targetId, l.sourceId);
    }
  return { visible, children, modes, files, outgoing, incoming };
}
export function affected(s: Snapshot, c: RequestCommand) {
  const i = s.items.find((x) => x.id === c.itemId);
  switch (c.op) {
    case "setText":
    case "restoreText":
      return i?.body;
    case "move":
      return c.data.slot ? [i?.parentId, i?.sortDate] : i?.parentId;
    case "setSort":
      return i?.childSort ?? null;
    case "setRootSort":
      return s.rootSort ?? defaultSort;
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
