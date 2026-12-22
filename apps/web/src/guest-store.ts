import { openDB, type DBSchema } from "idb";
import type { Snapshot, FileInfo } from "@cms/core/model";
import {
  attachmentTypes,
  guestLimits,
  validateForest,
  orderSection,
  selectBranch,
  type Section,
  type NodeData,
} from "@cms/core/portable";
import { archiveEntries, ref, slug } from "@cms/core/layout";
import { uuid, digest } from "./http";
import { channel } from "./sync";

export type Target = {
  workspace: string;
  parent: string | null;
  revision: string;
  shared: boolean;
};
export type MergeIntent = {
  id: string;
  target: Target;
  path: string;
  digest: string;
};
export type Capture = {
  id: string;
  secret: string;
  owner: string;
  captured: number;
  data: Snapshot;
  timestamps: Record<string, { createdAt: string; updatedAt: string }>;
  hashes: Record<string, string>;
  intent?: MergeIntent;
  login?: string;
  autoMerge?: boolean;
  undo?: { id: string; version: string };
};
export const temporary = {
  id: "guest",
  name: "Temporary",
  role: "owner" as const,
  revision: "0",
};
type GuestDB = DBSchema & {
  sets: { key: string; value: Capture; indexes: { owner: string } };
  files: { key: [string, string]; value: ArrayBuffer };
};
function open() {
  return openDB<GuestDB>("outline-temporary", 1, {
    upgrade(db) {
      db.createObjectStore("sets", { keyPath: "id" }).createIndex(
        "owner",
        "owner",
      );
      db.createObjectStore("files");
    },
  });
}
let database: ReturnType<typeof open> | undefined;
const connection = () => (database ??= open());
function announce() {
  channel.postMessage({ guestChanged: true });
  window.dispatchEvent(new Event("guestChanged"));
}
export async function pendingSets(owner: string) {
  return (
    await (await connection()).getAllFromIndex("sets", "owner", owner)
  ).sort(
    (a, b) =>
      Number(!!b.intent) - Number(!!a.intent) || b.captured - a.captured,
  );
}
// Read and create under one IndexedDB writer transaction, including simultaneous first visits.
export async function activeSet() {
  const tx = (await connection()).transaction("sets", "readwrite");
  let current = await tx.store.index("owner").get("");
  if (!current) {
    current = {
      id: uuid(),
      owner: "",
      secret: Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
      captured: 0,
      data: { ...temporary, items: [], attachments: [], links: [] },
      timestamps: {},
      hashes: {},
    };
    await tx.store.add(current);
  }
  await tx.done;
  return current;
}
export class Changed extends Error {}
export function same(a: Capture | undefined, b: Capture) {
  return (
    a?.id === b.id &&
    a.owner === b.owner &&
    a.data.revision === b.data.revision &&
    a.login === b.login &&
    !!a.autoMerge === !!b.autoMerge &&
    a.intent?.id === b.intent?.id
  );
}
// Compare and swap the reviewed revision and merge intent. A stale tab cannot
// overwrite, discard or retire a different capture. Bytes and metadata commit together.
export async function changeSet(
  before: Capture,
  after?: Capture,
  added?: Map<string, Blob>,
) {
  // Copy immutable bytes before opening the transaction. Some WebKit contexts
  // reject File and Blob records, and a File may still alias an external file.
  const buffers = await Promise.all(
    Array.from(
      added ?? [],
      async ([id, blob]) => [id, await blob.arrayBuffer()] as const,
    ),
  );
  const tx = (await connection()).transaction(["sets", "files"], "readwrite");
  const sets = tx.objectStore("sets"),
    files = tx.objectStore("files");
  try {
    const stored = await sets.get(before.id);
    if (!same(stored, before)) throw new Changed();
    const retain = new Set(after?.data.attachments.map((f) => f.id));
    for (const file of before.data.attachments)
      if (!retain.has(file.id)) await files.delete([before.id, file.id]);
    for (const [id, blob] of buffers)
      if (retain.has(id)) await files.put(blob, [before.id, id]);
    if (after) await sets.put(after);
    else await sets.delete(before.id);
    await tx.done;
  } catch (error) {
    try {
      tx.abort();
    } catch {}
    await tx.done.catch(() => {});
    throw error;
  }
  announce();
}
// Only a random sign-in attempt id is included with credentials. A reload
// after losing the login response can finish binding the matching local set.
export async function prepareLogin(autoMerge = false) {
  // An unreadable temporary database must not disable account sign-in.
  // If we can read a saved capture, preserve it unless we can record the link.
  const [set] = await pendingSets("").catch(() => []);
  if (!set?.data.items.length) return;
  const login = uuid();
  await changeSet(set, {
    ...set,
    login,
    autoMerge: autoMerge || undefined,
  });
  return login;
}
export async function bindGuest(owner: string, attempt?: string) {
  if (!attempt) return false;
  const [set] = await pendingSets("");
  if (!set || set.login !== attempt) return false;
  await changeSet(
    set,
    set.data.items.length
      ? { ...set, login: undefined, owner, captured: Date.now() }
      : undefined,
  );
  return true;
}
export async function readBlob(set: Capture, id: string) {
  const tx = (await connection()).transaction(["sets", "files"]);
  const stored = await tx.objectStore("sets").get(set.id);
  if (
    !stored ||
    stored.owner !== set.owner ||
    stored.hashes[id] !== set.hashes[id]
  )
    throw new Changed();
  const bytes = await tx.objectStore("files").get([set.id, id]);
  if (!bytes) throw Error("File unavailable");
  return new Blob([bytes]);
}
export async function captureFile(file: File) {
  if (file.size > guestLimits.file) throw Error("Choose a file up to 10 MiB.");
  // Digest and persist a single copy of the selected bytes.
  return new File([await file.arrayBuffer()], file.name, { type: file.type });
}
export function fileInfo(file: File, itemId: string): FileInfo {
  const originalName = file.name.normalize("NFC"),
    ext = originalName.slice(originalName.lastIndexOf(".")).toLowerCase();
  const mediaType = Object.entries(attachmentTypes).find(([, types]) =>
    types.includes(ext),
  )?.[0];
  if (
    !mediaType ||
    originalName.length > 240 ||
    originalName.lastIndexOf(".") <= 0 ||
    /[\\/\p{Cc}]/u.test(originalName)
  )
    throw Error("Choose a supported image, PDF, TXT, Markdown or CSV file.");
  if (!file.size || file.size > guestLimits.file)
    throw Error("Choose a nonempty file up to 10 MiB.");
  return {
    id: uuid(),
    itemId,
    originalName,
    mediaType,
    byteSize: String(file.size),
    createdAt: new Date().toISOString(),
    createdBy: "guest",
  };
}
export function validateSize(data: Snapshot) {
  if (
    data.attachments.length > guestLimits.files ||
    data.attachments.reduce((a, f) => a + Number(f.byteSize), 0) >
      guestLimits.total
  )
    throw Error("Temporary storage allows 100 files and 50 MiB total.");
  if (
    data.items.length > guestLimits.items ||
    data.links.length > guestLimits.edges ||
    data.items.reduce(
      (a, i) => a + new TextEncoder().encode(i.body).length,
      0,
    ) > guestLimits.text
  )
    throw Error(
      "Temporary storage allows 1,000 items, 5,000 links and 4 MiB of text.",
    );
}
export function hasContent(data: Snapshot, id: string) {
  const row = data.items.find((i) => i.id === id);
  return (
    !!row &&
    !!(
      row.body.trim() ||
      row.numberValue !== null ||
      row.taskStatus ||
      row.dateValue ||
      data.attachments.some((f) => f.itemId === id) ||
      data.links.some((l) => l.sourceId === id)
    )
  );
}
export function portable(set: Capture, branch?: string) {
  const { data } = set;
  const section: Section = {
    ref: "w01",
    name: data.name,
    revision: data.revision,
    roots: [],
    nodes: [],
  };
  const sorted =
    data.rootSort !== undefined ||
    data.items.some((i) => i.sortDate !== undefined);
  if (sorted) section.rootSort = data.rootSort ?? "manual";
  const ids = new Map(data.items.map((i, n) => [i.id, ref("n", n + 1)])),
    nodes = new Map<string, NodeData>();
  for (const [index, i] of data.items.entries()) {
    const node: NodeData = {
      ref: ids.get(i.id)!,
      parent: i.parentId ? ids.get(i.parentId)! : null,
      order: String(index + 1),
      archived: i.archived,
      body: i.body,
      numberValue: i.numberValue,
      dateValue: i.dateValue,
      taskStatus: i.taskStatus,
      dueOn: i.dueOn,
      completedAt: i.completedAt,
      ...set.timestamps[i.id],
      attachments: [],
      outgoing: [],
      unresolved: [],
      extensions: sorted
        ? { sortDate: i.sortDate, childSort: i.childSort ?? undefined }
        : {},
    };
    nodes.set(i.id, node);
    section.nodes.push(node);
    if (!node.parent)
      section.roots.push({ ref: node.ref, hiddenByAncestor: false });
  }
  for (const link of data.links)
    nodes.get(link.sourceId)!.outgoing.push(ids.get(link.targetId)!);
  const files = new Map<string, string>();
  const hashes: Record<string, string> = {};
  for (const [index, f] of data.attachments.entries()) {
    const key = ref("f", index + 1),
      dot = f.originalName.lastIndexOf(".");
    nodes.get(f.itemId)!.attachments.push({
      ref: key,
      originalName: f.originalName,
      byteSize: f.byteSize,
      createdAt: f.createdAt,
      mediaType: f.mediaType as keyof typeof attachmentTypes,
      path:
        "files/" +
        key +
        "-" +
        slug(f.originalName.slice(0, dot)) +
        f.originalName.slice(dot).toLowerCase(),
    });
    files.set(key, f.id);
    hashes[key] = set.hashes[f.id];
  }
  if (sorted) orderSection(section);
  const forest = validateForest([section]);
  if (branch) {
    const root = ids.get(branch);
    if (!root) throw new Changed();
    forest[0] = selectBranch(forest[0], root, true);
  }
  return { forest, files, hashes };
}
export async function downloadGuest(set: Capture, branch?: string) {
  const { zipSync } = await import("fflate");
  const { forest, files, hashes } = portable(set, branch);
  const entries = archiveEntries({
    forest,
    scope: branch ? "branch" : "workspace",
    exportId: uuid(),
    exportedAt: new Date().toISOString(),
    exclusions: ["Unsaved edits", "Outside link targets"],
  });
  const payload: Record<string, Uint8Array> = {};
  const sums: string[] = [];
  for (const [path, entry] of entries) {
    const bytes =
      entry instanceof Uint8Array
        ? entry
        : new Uint8Array(
            await (await readBlob(set, files.get(entry.ref)!)).arrayBuffer(),
          );
    const sha = await digest(new Blob([bytes as Uint8Array<ArrayBuffer>]));
    if (!(entry instanceof Uint8Array) && sha !== hashes[entry.ref])
      throw Error("The stored file has changed.");
    payload[path] = bytes;
    sums.push(sha + "  " + path + "\n");
  }
  payload["checksums.sha256"] = new TextEncoder().encode(sums.join(""));
  const bytes = zipSync(payload, { level: 0 });
  const a = document.createElement("a");
  a.download =
    "Outline-Temporary-" + new Date().toISOString().slice(0, 10) + ".zip";
  a.href = URL.createObjectURL(
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/zip" }),
  );
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
