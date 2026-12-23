import { openDB } from "idb";
import {
  MAX_BATCH_COMMANDS,
  wouldCycle,
  type Ack,
  type BatchAck,
  type Detail,
  type Identity,
  type Item,
  type RequestCommand,
  type Snapshot,
  type Space,
} from "@cms/core/model";
import { apply, affected, createsItem, indexTree } from "./tree";
import { request, HttpError, uuid, digest } from "./http";

type Entry = {
  seq: number;
  command: RequestCommand;
  predecessor?: string;
  original: unknown;
  sent: boolean;
  time: number;
  check?: boolean;
  batchId?: string;
};
type Meta = {
  generation: number;
  next: number;
  high: string;
  queue: Entry[];
  undo?: { id: string; version: string };
  problem?: { reason: string; current?: Detail; batch?: number };
  held?: boolean;
  accessChecked?: string;
  lastSync?: number;
};
function nextBatch(queue: Entry[]): Entry[] {
  const first = queue[0];
  if (!first) return [];
  if (!first.batchId || first.command.op === "upload") return [first];
  const entries = [first];
  for (
    let i = 1;
    i < queue.length && entries.length < MAX_BATCH_COMMANDS;
    i++
  ) {
    const e = queue[i];
    if (e.batchId !== first.batchId || e.command.op === "upload") break;
    entries.push(e);
  }
  return entries;
}
const empty = (): Meta => ({ generation: 0, next: 1, high: "0", queue: [] });
const accessKey = (key: string) => "access/" + key;
export const channel = new BroadcastChannel("cms-events");
// Drop offline access to missing workspaces even when the user opens a different one.
export async function quarantine(me: Identity) {
  const db = await database;
  const tx = db.transaction(["data", "meta", "user"], "readwrite");
  const meta = tx.objectStore("meta");
  const data = tx.objectStore("data");
  const notices: string[] = [];
  for (const key of await meta.getAllKeys()) {
    if (typeof key !== "string" || !key.startsWith(me.accountId + "/"))
      continue;
    const workspaceId = key.split("/")[1];
    const role = me.workspaces.find((w) => w.id === workspaceId)?.role;
    if (role && role !== "viewer") continue;
    const record: Meta = await meta.get(key);
    const snapshot: Snapshot | undefined = await data.get(key);
    if (
      !snapshot ||
      (role === "viewer" && snapshot.role === "viewer" && !record.problem)
    )
      continue;
    // The active writer owns the queue and its generation. The access marker
    // survives a missed notification without invalidating its pending saves.
    await data.delete(key);
    await tx.objectStore("user").put(uuid(), accessKey(key));
    notices.push(workspaceId);
  }
  await tx.done;
  for (const workspaceId of notices)
    channel.postMessage({ checkAccess: me.accountId, workspaceId });
}
export const database = openDB("outline", 1, {
  upgrade(db) {
    for (const key of ["user", "meta", "data"]) db.createObjectStore(key);
  },
});
export async function savedUser() {
  return (await database).get("user", "last") as Promise<Identity | undefined>;
}
export async function remember(i?: Identity, previousAccount?: string) {
  const db = await database;
  const tx = db.transaction("user", "readwrite");
  const last: Identity | undefined = await tx.store.get("last");
  // Stale tabs may only update or forget their own offline identity.
  if (!previousAccount || last?.accountId === previousAccount) {
    if (i) await tx.store.put(i, "last");
    else await tx.store.delete("last");
  }
  await tx.done;
}
export async function pending(account: string) {
  const db = await database;
  const tx = db.transaction(["meta", "user"]);
  const records: { key: string; meta: Meta }[] = [];
  for (const key of await tx.objectStore("meta").getAllKeys()) {
    if (typeof key !== "string" || !key.startsWith(account + "/")) continue;
    const meta: Meta = await tx.objectStore("meta").get(key);
    const access = await tx.objectStore("user").get(accessKey(key));
    if (access && access !== meta.accessChecked)
      meta.held = !!meta.queue.length;
    records.push({ key, meta });
  }
  await tx.done;
  return records;
}
export async function clearAccount(account: string) {
  const db = await database;
  const tx = db.transaction(["meta", "data", "user"], "readwrite");
  for (const k of await tx.objectStore("meta").getAllKeys())
    if (String(k).startsWith(account + "/")) {
      await tx.objectStore("meta").delete(k);
      await tx.objectStore("data").delete(k);
    }
  const users = tx.objectStore("user");
  for (const k of await users.getAllKeys())
    if (String(k).startsWith(accessKey(account + "/"))) await users.delete(k);
  if ((await users.get("last"))?.accountId === account)
    await users.delete("last");
  await tx.done;
}
type Intent<T> = T extends RequestCommand
  ? Omit<T, "mutationId" | "baseVersion">
  : never;
export type Edit = Intent<RequestCommand>;
export class Sync {
  key: string;
  path: string;
  data?: Snapshot;
  meta = empty();
  leader = false;
  prepared = false;
  online = false;
  private cycle?: Promise<void>;
  get busy() {
    return !!this.cycle;
  }
  failed = false;
  stopped = false;
  denied = false;
  unsupported = false;
  saving = 0;
  message = "";
  attempt = 0;
  private release?: () => void;
  private writing = Promise.resolve();
  private timer?: number;
  private firstKey = 0;
  private uploads = new Map<string, File>();
  private again = false;
  private retryAt = 0;
  private rotatingCount = 0;
  private rotationEpoch = 0;
  private authPendingAfterRotation = false;
  constructor(
    public account: string,
    public space: Space,
    public draw: () => void,
    public identity: (
      i?: Identity,
      authReason?: "session_lost" | "wrong_account",
    ) => void,
    public preview = false,
  ) {
    this.key = account + "/" + space.id;
    this.path = "/workspaces/" + space.id;
  }
  beginSessionRotation() {
    this.rotatingCount++;
    this.rotationEpoch++;
  }
  endSessionRotation(rotated: boolean) {
    if (rotated) this.rotationEpoch++;
    this.rotatingCount = Math.max(0, this.rotatingCount - 1);
    if (this.rotatingCount > 0) return;
    if (rotated || this.authPendingAfterRotation) {
      this.authPendingAfterRotation = false;
      void this.sync(true);
    }
  }
  get guest(): boolean {
    return false;
  }
  async localFile(_id: string): Promise<Blob> {
    throw Error("No local file");
  }
  protectedChange = false;
  get editable() {
    return (
      this.leader &&
      !this.denied &&
      !this.meta.held &&
      this.data?.role !== "viewer" &&
      !this.meta.problem &&
      !this.failed &&
      !this.stopped
    );
  }
  get connected() {
    return this.online && this.editable;
  }
  get view() {
    if (!this.data || this.denied) return;
    return this.meta.held
      ? this.data
      : this.meta.queue.reduce(
          (s, e) =>
            e === this.meta.queue[0] &&
            this.meta.problem &&
            e.command.op === "setArchived"
              ? s
              : apply(s, e.command, undefined, e.time),
          this.data,
        );
  }
  async start() {
    try {
      if (this.preview) {
        await this.sync();
        return;
      }
      await this.load();
      if (this.stopped) return;
      if (!navigator.locks) throw Error();
      await navigator.locks.request(
        "cms-signout/" + this.account,
        { mode: "shared" },
        async () =>
          navigator.locks.request("cms/" + this.key, async () => {
            if (this.stopped) return;
            await this.load();
            if (this.stopped) return;
            this.leader = true;
            this.draw();
            void this.sync();
            await new Promise<void>((resolve) => {
              this.release = resolve;
            });
          }),
      );
    } catch {
      this.unsupported = true;
      this.draw();
      void this.sync();
    }
  }
  async load() {
    const db = await database;
    const tx = db.transaction(["meta", "data", "user"]);
    const data = await tx.objectStore("data").get(this.key);
    const meta = await tx.objectStore("meta").get(this.key);
    const access = await tx.objectStore("user").get(accessKey(this.key));
    await tx.done;
    if (!this.stopped) {
      this.data =
        this.space.role === "viewer" && data?.role !== "viewer"
          ? undefined
          : data;
      this.meta = meta ?? empty();
      this.observeAccess(access);
      this.prepared = !!this.data;
      if (this.space.role === "viewer" && this.meta.queue.length)
        this.meta.held = true;
      this.draw();
    }
  }
  stop() {
    this.stopped = true;
    window.clearTimeout(this.timer);
    void this.writing.finally(() => this.release?.());
  }
  async flush() {
    await this.writing;
  }
  waitForSync() {
    return this.cycle;
  }
  private observeAccess(access?: string) {
    if (!access || access === this.meta.accessChecked) return false;
    this.meta.accessChecked = access;
    this.meta.problem = undefined;
    this.meta.undo = undefined;
    this.meta.held = !!this.meta.queue.length;
    this.data = undefined;
    this.prepared = false;
    return true;
  }
  private save(full = false) {
    if (this.stopped || !this.leader || this.failed) return this.writing;
    const previous = this.meta.generation++;
    const meta = structuredClone(this.meta),
      data = this.data;
    this.saving++;
    this.draw();
    this.writing = this.writing
      .then(async () => {
        if (this.failed) return;
        const db = await database;
        const tx = db.transaction(["meta", "data", "user"], "readwrite");
        const prior = await tx.objectStore("meta").get(this.key);
        if ((prior?.generation ?? 0) !== previous) {
          tx.abort();
          await tx.done;
          return;
        }
        await tx.objectStore("meta").put(meta, this.key);
        if (
          full &&
          meta.accessChecked ===
            (await tx.objectStore("user").get(accessKey(this.key)))
        ) {
          if (data) await tx.objectStore("data").put(data, this.key);
          else await tx.objectStore("data").delete(this.key);
        }
        await tx.done;
      })
      .catch(() => {
        this.failed = true;
      })
      .finally(() => {
        this.saving--;
        this.draw();
      });
    return this.writing;
  }
  private schedule(delay = 0) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(
      () => {
        this.firstKey = 0;
        void this.sync();
      },
      Math.max(delay, this.retryAt - Date.now()),
    );
  }
  enqueue(edit: Edit, file?: File, undoVersion?: string) {
    const s = this.view;
    if (!this.editable || !s) return false;
    const queue = this.meta.queue,
      last = queue.at(-1);
    const id = edit.itemId,
      item = s.items.find((i) => i.id === id);
    if (
      !this.online &&
      ![
        "create",
        "move",
        "setText",
        "setLink",
        "setSort",
        "setRootSort",
      ].includes(edit.op)
    )
      return false;
    if (
      edit.op === "move" &&
      wouldCycle(indexTree(s).visible, id, edit.data.parentId)
    )
      return false;
    // A bulk reset pins the actual versions of every explicit override.
    // Keep new edits available while the job is queued, but take the initial
    // review only from a settled snapshot.
    if (
      (edit.op === "setSort" || edit.op === "setRootSort") &&
      edit.data.reset &&
      queue.length
    )
      return false;
    if (edit.op === "setLink" && id === edit.data.targetId) return false;
    if (
      edit.op === "setText" &&
      last &&
      !last.sent &&
      !last.batchId &&
      last.command.itemId === id &&
      last.command.op === "setText"
    ) {
      last.command.data.body = edit.data.body;
      last.time = Date.now();
    } else {
      const predecessor = queue.findLast(
        (e) =>
          e.command.itemId === id &&
          (e.command.op === "setRootSort") === (edit.op === "setRootSort"),
      )?.command.mutationId;
      const command = {
        ...edit,
        mutationId: uuid(),
        baseVersion:
          edit.op === "setRootSort"
            ? (s.sortVersion ?? "1")
            : (undoVersion ?? item?.version ?? "0"),
      } as RequestCommand;
      if (file) this.uploads.set(command.mutationId, file);
      queue.push({
        seq: this.meta.next++,
        command,
        predecessor,
        original: affected(s, command),
        time: Date.now(),
        sent: false,
      });
    }
    this.message = "";
    void this.save();
    if (edit.op === "setText" || edit.op === "create") {
      this.firstKey ||= Date.now();
      this.schedule(
        Math.min(750, Math.max(0, this.firstKey + 5000 - Date.now())),
      );
    } else this.schedule();
    return true;
  }
  enqueueMany(edits: Edit[]) {
    if (!edits.length) return false;
    if (edits.length === 1) return this.enqueue(edits[0]);
    const s = this.view;
    if (!this.editable || !s) return false;
    const queue = this.meta.queue;
    const time = Date.now();
    let sim = s;
    let visible = indexTree(sim).visible;
    const touched = new Set<string>();
    const prepared: Omit<Entry, "seq" | "sent" | "batchId">[] = [];
    for (const edit of edits) {
      if (edit.op === "upload") return false;
      if (
        !this.online &&
        ![
          "create",
          "move",
          "setText",
          "setLink",
          "setSort",
          "setRootSort",
        ].includes(edit.op)
      )
        return false;
      if (
        (edit.op === "setSort" || edit.op === "setRootSort") &&
        edit.data.reset &&
        (queue.length || prepared.length)
      )
        return false;
      const key = (edit.op === "setRootSort" ? "root:" : "item:") + edit.itemId;
      if (touched.has(key)) return false;
      touched.add(key);
      if (edit.op === "setLink" && edit.itemId === edit.data.targetId)
        return false;
      if (
        edit.op === "move" &&
        wouldCycle(visible, edit.itemId, edit.data.parentId)
      )
        return false;
      const item = sim.items.find((i) => i.id === edit.itemId);
      const command = {
        ...edit,
        mutationId: uuid(),
        baseVersion:
          edit.op === "setRootSort"
            ? (sim.sortVersion ?? "1")
            : (item?.version ?? "0"),
      } as RequestCommand;
      const next = apply(sim, command, undefined, time);
      if (next === sim) return false;
      const predecessor = queue.findLast(
        (e) =>
          e.command.itemId === edit.itemId &&
          (e.command.op === "setRootSort") === (edit.op === "setRootSort"),
      )?.command.mutationId;
      prepared.push({
        command,
        predecessor,
        original: affected(sim, command),
        time,
      });
      if (command.op === "setArchived") {
        visible = indexTree(next).visible;
      } else if (createsItem(command) || command.op === "move") {
        const updated = next.items.find((i) => i.id === command.itemId);
        if (
          !updated ||
          updated.archived ||
          (updated.parentId && !visible.has(updated.parentId)) ||
          (command.op === "move" && !visible.has(updated.id))
        )
          visible = indexTree(next).visible;
        else visible.set(updated.id, updated);
      }
      sim = next;
    }
    for (let i = 0; i < prepared.length; i += MAX_BATCH_COMMANDS) {
      const chunk = prepared.slice(i, i + MAX_BATCH_COMMANDS);
      const batchId = chunk.length > 1 ? uuid() : undefined;
      for (const item of chunk) {
        queue.push({
          ...item,
          seq: this.meta.next++,
          sent: false,
          ...(batchId ? { batchId } : {}),
        });
      }
    }
    this.message = "";
    void this.save();
    this.schedule();
    return true;
  }
  private async verify() {
    const me = await request<Identity>("/me", this.account);
    if (this.stopped) return false;
    const space = me.workspaces.find((w) => w.id === this.space.id);
    if (
      !this.leader &&
      !this.unsupported &&
      (!space || space.role === "viewer")
    )
      await quarantine(me);
    const access = this.unsupported
      ? undefined
      : await (await database).get("user", accessKey(this.key));
    if (this.stopped) return false;
    const accessChanged = this.observeAccess(access);
    if (space) this.denied = false;
    if (!space || space.role === "viewer") {
      this.denied = !space;
      this.meta.problem = undefined;
      this.meta.undo = undefined;
      this.meta.held = !!this.meta.queue.length;
      if (!space || this.data?.role !== "viewer") {
        this.data = undefined;
        this.prepared = false;
      }
    }
    if (accessChanged || !space || space.role === "viewer") {
      if (this.leader) await this.save(true);
      this.draw();
    }
    if (this.stopped) return false;
    this.identity(me);
    if (space) this.space = space;
    this.online = true;
    return !!space;
  }
  private async send(entry: Entry) {
    const c = entry.command;
    if (c.op !== "upload")
      return request<Ack>(this.path + "/commands", this.account, c);
    try {
      return await request<Ack>(
        this.path + "/receipts/" + c.mutationId,
        this.account,
      );
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
    const file = this.uploads.get(c.mutationId);
    if (!file) throw new HttpError(422, "reselect_file");
    const form = new FormData();
    form.append("mutationId", c.mutationId);
    form.append("baseVersion", c.baseVersion);
    if (c.baseVersion === "0")
      form.append("parentId", c.data.parentId ?? "root");
    form.append("file", file);
    return request<Ack>(
      this.path + "/items/" + c.itemId + "/attachments",
      this.account,
      form,
    );
  }
  private async acknowledge(entry: Entry, ack: Ack) {
    const c = entry.command;
    if (
      ack.itemId !== c.itemId ||
      ack.mutationId !== c.mutationId ||
      ack.actorId !== this.account
    )
      throw new HttpError(409, "invalid_receipt");
    const snapshot = this.data!;
    // A snapshot fetched during access recovery may already include this receipt and later edits.
    const needsProjection =
      BigInt(snapshot.revision) < BigInt(ack.workspaceRevision);
    let restoredBody: string | undefined;
    let hidden = false;
    if (needsProjection && c.op === "restoreText") {
      try {
        const revision = await request<{ state: { body: string } }>(
          this.path + "/items/" + c.itemId + "/history/" + ack.version,
          this.account,
        );
        restoredBody = revision.state.body;
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
        // The receipt is final even when a later archive hides the revision.
        hidden = true;
      }
      if (this.stopped || this.failed) return;
    }
    this.uploads.delete(c.mutationId);
    if (needsProjection) {
      this.data = apply(snapshot, c, ack);
      if (restoredBody !== undefined)
        this.data = apply(this.data, {
          ...c,
          op: "setText",
          data: { body: restoredBody },
        });
      if (hidden)
        this.data = {
          ...this.data,
          items: this.data.items.filter((i) => i.id !== c.itemId),
        };
    }
    if (BigInt(ack.workspaceRevision) > BigInt(this.meta.high))
      this.meta.high = ack.workspaceRevision;
    if (c.op === "setArchived")
      this.meta.undo =
        c.data.archived &&
        (needsProjection || !snapshot.items.some((i) => i.id === c.itemId))
          ? { id: c.itemId, version: ack.version }
          : undefined;
    this.meta.queue.shift();
    this.advance(c.mutationId, ack.version, c.op === "restoreText");
    await this.save(true);
  }
  private async acknowledgeBatch(entries: Entry[], ack: BatchAck) {
    const batchId = entries[0].batchId;
    if (
      !batchId ||
      ack.batchId !== batchId ||
      ack.results.length !== entries.length ||
      ack.results.some(
        (r, i) =>
          r.itemId !== entries[i].command.itemId ||
          r.mutationId !== entries[i].command.mutationId ||
          r.actorId !== this.account,
      )
    )
      throw new HttpError(409, "invalid_receipt");
    const snapshot = this.data!;
    const needsProjection =
      BigInt(snapshot.revision) < BigInt(ack.workspaceRevision);
    if (needsProjection) {
      let projected = snapshot;
      for (let i = 0; i < entries.length; i++)
        projected = apply(projected, entries[i].command, ack.results[i]);
      this.data = projected;
    }
    if (BigInt(ack.workspaceRevision) > BigInt(this.meta.high))
      this.meta.high = ack.workspaceRevision;
    this.meta.queue.splice(0, entries.length);
    for (let i = 0; i < entries.length; i++)
      this.advance(
        entries[i].command.mutationId,
        ack.results[i].version,
        entries[i].command.op === "restoreText",
      );
    await this.save(true);
  }
  private advance(mutationId: string, version: string, check: boolean) {
    for (const entry of this.meta.queue)
      if (entry.predecessor === mutationId) {
        entry.predecessor = undefined;
        entry.command.baseVersion = version;
        entry.check = entry.check || check;
      }
  }
  // Preview never joins the queue of writer tabs. Only cache a clean snapshot
  // if no editor has the lock and the previous generation still matches.
  private async cachePreview(generation: number, data: Snapshot) {
    if (!navigator.locks || this.meta.queue.length) return;
    await navigator.locks.request(
      "cms/" + this.key,
      { ifAvailable: true },
      async (lock) => {
        if (!lock || this.stopped) return;
        const db = await database;
        const tx = db.transaction(["meta", "data", "user"], "readwrite");
        const previous: Meta | undefined = await tx
          .objectStore("meta")
          .get(this.key);
        const user: Identity | undefined = await tx
          .objectStore("user")
          .get("last");
        const access = await tx.objectStore("user").get(accessKey(this.key));
        if (
          this.stopped ||
          access !== this.meta.accessChecked ||
          user?.accountId !== this.account ||
          !user.workspaces.some(
            (space) => space.id === data.id && space.role === data.role,
          ) ||
          (previous?.generation ?? 0) !== generation ||
          previous?.queue.length
        )
          return;
        await tx.objectStore("data").put(data, this.key);
        await tx
          .objectStore("meta")
          .put({ ...this.meta, generation: generation + 1 }, this.key);
        await tx.done;
        this.prepared = true;
      },
    );
  }
  private async refresh() {
    const generation = this.meta.generation;
    const data = await request<Snapshot>(this.path + "/snapshot", this.account);
    if (
      this.stopped ||
      this.failed ||
      generation !== this.meta.generation ||
      BigInt(data.revision) < BigInt(this.meta.high)
    )
      return;
    if (
      data.id !== this.space.id ||
      !Array.isArray(data.items) ||
      !Array.isArray(data.links) ||
      !Array.isArray(data.attachments) ||
      indexTree(data).visible.size !== data.items.length
    )
      throw Error("Incomplete snapshot");
    if (data.role === "viewer" && this.meta.queue.length) this.meta.held = true;
    if (this.data && this.meta.queue.length && !this.meta.held) return;
    this.data = data;
    if (this.meta.undo && data.items.some((i) => i.id === this.meta.undo!.id)) {
      this.meta.undo = undefined;
    }
    this.meta.high = data.revision;
    this.meta.lastSync = Date.now();
    if (this.leader) await this.save(true);
    else if (this.preview && !this.unsupported)
      await this.cachePreview(generation, data).catch(() => {
        this.unsupported = true;
      });
  }
  async sync(manual = false) {
    if (this.stopped || this.failed) return;
    if (manual) {
      this.attempt = 0;
      this.retryAt = 0;
    }
    if (this.cycle) {
      this.again = true;
      return this.cycle;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.cycle = promise;
    this.draw();
    const cycleEpoch = this.rotationEpoch;
    const cycleSawRotation = this.rotatingCount > 0;
    let current: Entry | undefined;
    let currentBatch: Entry[] | undefined;
    try {
      if (!this.leader && !this.unsupported) {
        if (this.preview)
          await this.load().catch(() => {
            this.unsupported = true;
          });
        else await this.load();
      }
      if (!(await this.verify()) || this.stopped) return;
      if (!this.preview && !this.leader && !this.unsupported && this.data)
        return;
      if (
        !this.data &&
        this.leader &&
        !this.meta.held &&
        this.meta.queue.length
      ) {
        await this.refresh();
        if (!this.data || this.failed || this.stopped) return;
      }
      if (this.leader && !this.meta.held && !this.meta.problem) {
        while (this.meta.queue.length) {
          const batch = nextBatch(this.meta.queue);
          if (batch.length > 1) {
            currentBatch = batch;
            for (const entry of batch) {
              const c = entry.command;
              if (entry.predecessor)
                throw new HttpError(409, "unresolved_dependency");
              if (c.baseVersion === "0" && !createsItem(c))
                throw new HttpError(422, "creation_cancelled");
              if (
                entry.check &&
                JSON.stringify(entry.original) !==
                  JSON.stringify(affected(this.data!, c))
              ) {
                if (c.op === "setRootSort")
                  throw new HttpError(409, "sorting_changed");
                const detail = await request<Detail>(
                  this.path + "/items/" + c.itemId,
                  this.account,
                );
                throw new HttpError(409, "stale_version", detail);
              }
            }
            for (const entry of batch) entry.sent = true;
            await this.save();
            if (this.failed || this.stopped) return;
            const ack = await request<BatchAck>(
              this.path + "/commands/batch",
              this.account,
              {
                batchId: batch[0].batchId!,
                commands: batch.map((e) => e.command),
              },
            );
            if (this.stopped || this.failed) return;
            await this.acknowledgeBatch(batch, ack);
            if (this.failed || this.stopped) return;
            currentBatch = undefined;
            continue;
          }
          current = batch[0];
          const c = current.command;
          if (current.predecessor)
            throw new HttpError(409, "unresolved_dependency");
          if (c.baseVersion === "0" && !createsItem(c))
            throw new HttpError(422, "creation_cancelled");
          if (
            current.check &&
            JSON.stringify(current.original) !==
              JSON.stringify(affected(this.data!, c))
          ) {
            if (c.op === "setRootSort")
              throw new HttpError(409, "sorting_changed");
            const detail = await request<Detail>(
              this.path + "/items/" + c.itemId,
              this.account,
            );
            throw new HttpError(409, "stale_version", detail);
          }
          current.sent = true;
          await this.save();
          if (this.failed || this.stopped) return;
          const ack = await this.send(current);
          if (this.stopped || this.failed) return;
          await this.acknowledge(current, ack);
          if (this.failed || this.stopped) return;
          current = undefined;
        }
      }
      if (!this.meta.queue.length || this.meta.held) await this.refresh();
      this.attempt = 0;
      this.message = "";
      console.debug("sync", {
        pending: this.meta.queue.length,
        oldestMs: this.meta.queue.length
          ? Date.now() - this.meta.queue[0].time
          : 0,
        lastSync: this.meta.lastSync,
      });
    } catch (e) {
      if (this.stopped) return;
      if (e instanceof HttpError && e.code === "wrong_account") {
        this.stop();
        this.identity(undefined, "wrong_account");
        return;
      }
      if (e instanceof HttpError && e.status === 401) {
        // An in-flight sync request started before or during a same-account
        // password change or other-session sign-out can observe 401 both before
        // and immediately after the replacement cookie arrives. Always probe
        // /me bound to this.account; if /me also returns 401 while a session
        // rotation is in flight (or just settled), suspend sign-out without
        // stopping Sync or touching queued mutation IDs/versions so rotation
        // completion can re-verify under the resulting cookie.
        const probeEpoch = this.rotationEpoch;
        const probeRotating = this.rotatingCount > 0;
        try {
          if (await this.verify()) {
            this.authPendingAfterRotation = false;
            this.again = true;
          }
          return;
        } catch (verifyErr) {
          if (this.stopped) return;
          if (
            verifyErr instanceof HttpError &&
            verifyErr.code === "wrong_account"
          ) {
            this.stop();
            this.identity(undefined, "wrong_account");
            return;
          }
          if (verifyErr instanceof HttpError && verifyErr.status === 401) {
            if (
              this.rotatingCount > 0 ||
              cycleSawRotation ||
              probeRotating ||
              cycleEpoch !== this.rotationEpoch ||
              probeEpoch !== this.rotationEpoch
            ) {
              if (this.rotatingCount > 0) this.authPendingAfterRotation = true;
              else this.again = true;
              return;
            }
            this.stop();
            this.identity(undefined, "session_lost");
            return;
          }
          this.retry(verifyErr instanceof HttpError ? verifyErr.delay : 0);
          return;
        }
      }
      if (e instanceof HttpError && e.status < 500 && e.status !== 429) {
        if (e.status === 403 || e.status === 404) {
          try {
            if (!(await this.verify())) return;
            if (!this.data) this.again = true;
            if (this.meta.held || !this.data) return;
          } catch {
            this.retry();
            return;
          }
        }
        if (currentBatch) {
          if (e.code === "mutation_reused")
            console.error("Mutation reused", currentBatch[0].batchId);
          this.meta.problem = {
            reason: e.code,
            current: e.current,
            batch: currentBatch.length,
          };
          await this.save();
        } else if (current) {
          if (e.code === "mutation_reused")
            console.error("Mutation reused", current.command.mutationId);
          this.meta.problem = { reason: e.code, current: e.current };
          await this.save();
        } else this.message = e.code;
      } else this.retry(e instanceof HttpError ? e.delay : 0);
    } finally {
      this.cycle = undefined;
      resolve();
      this.draw();
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    }
  }
  private retry(minimum = 0) {
    this.online = false;
    this.retryAt =
      Date.now() +
      Math.max(
        minimum,
        Math.random() * 400 + 1000 * 2 ** Math.min(this.attempt, 5),
      );
    if (++this.attempt <= 6) this.schedule();
    else this.message = "Automatic retries paused. Choose Sync to retry.";
  }
  async reselect(file: File) {
    const c = this.meta.queue[0]?.command;
    if (
      c?.op !== "upload" ||
      file.name !== c.data.originalName ||
      (await digest(file)) !== c.data.digest
    ) {
      this.message = "Choose the original file.";
      this.draw();
      return;
    }
    this.uploads.set(c.mutationId, file);
    this.meta.problem = undefined;
    await this.save();
    this.schedule();
  }
  async resume() {
    if (
      !this.leader ||
      !this.online ||
      !this.data ||
      this.space.role === "viewer"
    )
      return;
    this.meta.held = false;
    await this.save();
    this.schedule();
  }
  async resolve(keep: boolean, body?: string) {
    const p = this.meta.problem;
    if (!p || !this.data || !this.leader || this.failed) return;
    const batch = nextBatch(this.meta.queue);
    const isBatch = batch.length > 1;
    if (keep && isBatch) return;
    const entry = batch[0],
      rest = this.meta.queue.slice(batch.length),
      c = entry.command,
      d = p.current;
    if (keep && !d) return;
    const currentVersion = d?.version ?? c.baseVersion;
    if (d) {
      const {
        outgoing,
        backlinks,
        attachments,
        canUnarchive: _canUnarchive,
        hiddenByAncestor: _hiddenByAncestor,
        ...item
      } = d as Detail & {
        canUnarchive?: boolean;
        hiddenByAncestor?: boolean;
      };
      const links = this.data.links.filter(
        (l) => l.sourceId !== d.id && l.targetId !== d.id,
      );
      this.data = d.archived
        ? {
            ...this.data,
            items: this.data.items.filter((i) => i.id !== d.id),
            links,
            attachments: this.data.attachments.filter((f) => f.itemId !== d.id),
          }
        : {
            ...this.data,
            items: this.data.items.some((i) => i.id === d.id)
              ? this.data.items.map((i) => (i.id === d.id ? item : i))
              : !d.parentId || this.data.items.some((i) => i.id === d.parentId)
                ? [...this.data.items, item]
                : this.data.items,
            links: [
              ...links,
              ...outgoing.map((targetId) => ({ sourceId: d.id, targetId })),
              ...backlinks.map((sourceId) => ({ sourceId, targetId: d.id })),
            ],
            attachments: [
              ...this.data.attachments.filter((f) => f.itemId !== d.id),
              ...attachments,
            ],
          };
    }
    if (isBatch) {
      if (this.meta.undo && d && !d.archived && this.meta.undo.id === d.id) {
        this.meta.undo = undefined;
      }
      this.meta.queue = rest;
      for (const cancelled of batch) {
        const cc = cancelled.command;
        const ver = d?.id === cc.itemId ? d.version : cc.baseVersion;
        let nextPred: string | undefined;
        for (const e of this.meta.queue) {
          if (
            e.command.itemId !== cc.itemId ||
            (e.command.op === "setRootSort") !== (cc.op === "setRootSort")
          )
            continue;
          e.predecessor = nextPred;
          e.command.baseVersion = ver;
          e.check = true;
          nextPred = e.command.mutationId;
        }
      }
      this.meta.problem = undefined;
      await this.save(true);
      this.schedule();
      return;
    }
    if (
      this.meta.undo?.id === c.itemId &&
      ((!keep && c.op === "setArchived") || (d && !d.archived))
    ) {
      this.meta.undo = undefined;
    }
    // Cancelling a cascade removes the projected version bumps. Never let a
    // following text save use a guessed version belonging to another device.
    if (
      !keep &&
      (c.op === "setRootSort" || c.op === "setSort") &&
      c.data.reset
    ) {
      for (const child of c.data.reset) {
        const first = rest.find(
          (e) =>
            e.command.itemId === child.id && e.command.op !== "setRootSort",
        );
        if (first) {
          first.command.baseVersion = child.version;
          first.check = true;
        }
      }
    }
    const replaceText = c.op === "setText" && !!d;

    this.meta.queue = rest.filter((e) => {
      if (
        replaceText &&
        e.command.itemId === c.itemId &&
        e.command.op === "setText" &&
        !e.sent
      ) {
        return false;
      }
      return true;
    });
    const file = this.uploads.get(c.mutationId);
    this.uploads.delete(c.mutationId);
    let predecessor: string | undefined;
    if (keep) {
      const command = { ...c, baseVersion: currentVersion, mutationId: uuid() };
      if (command.op === "setText")
        command.data = { body: body ?? command.data.body };
      if (file) this.uploads.set(command.mutationId, file);
      this.meta.queue.unshift({
        ...entry,
        command,
        sent: false,
        check: false,
        original: affected(this.data, command),
      });
      predecessor = command.mutationId;
    }
    // Recheck every subsequent same-item intent, even across intervening moves.
    for (const e of this.meta.queue) {
      if (
        e.command.mutationId === predecessor ||
        e.command.itemId !== c.itemId ||
        (e.command.op === "setRootSort") !== (c.op === "setRootSort")
      )
        continue;
      e.predecessor = predecessor;
      e.command.baseVersion = currentVersion;
      e.check = true;
      predecessor = e.command.mutationId;
    }
    this.meta.problem = undefined;
    await this.save(true);
    this.schedule();
  }
}
