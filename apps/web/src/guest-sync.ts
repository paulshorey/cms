import {
  commandSchema,
  wouldCycle,
  type RequestCommand,
  type Identity,
} from "@cms/core/model";
import { Sync, channel, type Edit, type SyncNotification } from "./sync";
import { apply, indexTree, createsItem } from "./tree";
import { uuid } from "./http";
import {
  activeSet,
  pendingSets,
  changeSet,
  bindGuest,
  prepareLogin,
  temporary,
  hasContent,
  fileInfo,
  readBlob,
  validateSize,
  type Capture,
} from "./guest-store";

const lockName = "outline-temporary-writer";
let local: GuestSync | undefined;
// Queue authentication ahead of any waiting writer. A failed save deliberately
// holds the lock so another tab cannot silently strand this user's last edit.
export async function withGuestLock<T>(run: () => Promise<T>) {
  if (!navigator.locks) return run();
  const result = navigator.locks.request(
    lockName,
    { signal: AbortSignal.timeout(4500) },
    run,
  );
  channel.postMessage({ pauseGuest: true });
  void local?.yieldWriter();
  return result;
}
export async function signIn(
  authenticate: (attempt?: string) => Promise<Identity>,
  options: { autoMerge?: boolean } = {},
) {
  return withGuestLock(async () => {
    const attempt = await prepareLogin(options.autoMerge);
    const me = await authenticate(attempt);
    if (attempt !== me.captureAttempt) throw Error("Session changed");
    await bindGuest(me.accountId, attempt);
    channel.postMessage({ changed: me.accountId });
    return me;
  });
}

export async function recoverGuest({ accountId, captureAttempt }: Identity) {
  if (!captureAttempt) return;
  const [set] = await pendingSets("");
  if (
    set?.login === captureAttempt &&
    (await withGuestLock(() => bindGuest(accountId, captureAttempt)))
  )
    channel.postMessage({ changed: accountId });
}

export class GuestSync extends Sync {
  saved?: Capture;
  current?: Capture;
  invalid = "";
  private savingSet = Promise.resolve();
  private unsaved = new Map<string, Blob>();
  private unlock?: () => void;
  private polling?: number;
  private acquiring = false;
  private yieldPending = false;
  private paused = false;
  private generation = 0;
  constructor(
    draw: () => void,
    onNotify?: (notification: SyncNotification) => void,
  ) {
    super("guest", temporary, draw, () => {}, onNotify);
    this.online = true; // All editor operations including files work locally.
  }
  override dismissUndo(id?: string) {
    if (!this.meta.undo || (id && this.meta.undo.id !== id)) return;
    this.meta.undo = undefined;
    if (this.leader && !this.failed && !this.invalid && this.current) {
      this.current = { ...this.current, undo: undefined };
      this.persist();
    }
    this.draw();
  }
  override get guest() {
    return true;
  }
  override get editable() {
    return super.editable && !this.paused;
  }
  override async start() {
    local = this;
    try {
      const saved = await activeSet();
      if (this.stopped) return;
      this.install(saved);
      if (!navigator.locks) throw Error();
      channel.addEventListener("message", this.broadcast);
      this.polling = window.setInterval(() => {
        if (!document.hidden) void this.acquire();
      }, 1200);
      void this.acquire();
    } catch {
      this.unsupported = true;
      this.message =
        "Temporary editing needs browser storage and Web Locks. Try a trusted browser or sign in.";
      this.draw();
    }
  }
  private install(set: Capture) {
    // Legacy captures have a timestamp map and their array is in manual order.
    // Upgrade only the active view, leaving frozen merge packets byte-identical.
    if (set.data.items.some((i) => !i.sortDate)) {
      const last = new Map<string | null, number>();
      set = {
        ...set,
        data: {
          ...set.data,
          items: set.data.items.map((i) => {
            const times = set.timestamps[i.id];
            const ms = Math.max(
              Date.parse(times.createdAt),
              (last.get(i.parentId) ?? -Infinity) + 1,
            );
            last.set(i.parentId, ms);
            return { ...i, ...times, sortDate: i.sortDate ?? String(ms) };
          }),
        },
      };
    }
    this.saved = this.current = set;
    this.data = set.data;
    this.meta.undo = set.undo;
    this.prepared = true;
    this.draw();
  }
  private broadcast = (event: MessageEvent) => {
    if (event.data.pauseGuest) void this.yieldWriter();
    if (event.data.guestChanged && !this.leader) void this.sync();
    if (event.data.changed && !this.failed && !this.invalid)
      location.replace("/");
  };
  async acquire(switchHere = false) {
    if (this.acquiring || this.stopped || this.leader || this.unsupported)
      return;
    this.acquiring = true;
    try {
      // A queued switch owns the next turn. Automatic attempts never jump the queue.
      const waiting = navigator.locks.request(
        lockName,
        switchHere
          ? { signal: AbortSignal.timeout(4500) }
          : { ifAvailable: true },
        async (lock) => {
          if (!lock || this.stopped || this.yieldPending) return;
          const [set] = await pendingSets("");
          if (this.stopped || this.yieldPending) return;
          if (!set || set.id !== this.saved?.id) {
            location.reload();
            return;
          }
          this.install(set);
          this.message = "";
          this.leader = true;
          this.paused = false;
          this.draw();
          await new Promise<void>((resolve) => {
            this.unlock = resolve;
          });
          this.unlock = undefined;
        },
      );
      if (switchHere) channel.postMessage({ pauseGuest: true });
      await waiting;
    } catch (e) {
      if (switchHere)
        this.message =
          "Couldn’t switch yet. Finish saving in the other tab and retry.";
      else this.unsupported = true;
      this.draw();
    } finally {
      this.acquiring = false;
      this.yieldPending = false;
    }
  }
  override async sync() {
    if (!this.prepared || this.stopped || this.failed || this.unsupported)
      return;
    if (!this.leader) {
      const generation = ++this.generation;
      try {
        const [set] = await pendingSets("");
        if (generation !== this.generation || this.stopped || this.leader)
          return;
        if (!set || set.id !== this.saved?.id) {
          location.reload();
          return;
        }
        this.install(set);
      } catch {
        this.unsupported = true;
        this.draw();
      }
      if (!document.hidden) void this.acquire();
    }
  }
  async yieldWriter() {
    if (!this.leader) {
      // A waiter may ask us to yield before loading the saved capture.
      if (this.acquiring) this.yieldPending = true;
      return;
    }
    if (this.paused) return;
    if (!this.failed && !this.invalid && !this.protectedChange) {
      this.paused = true;
      this.draw();
      await this.flush();
      if (!this.failed && !this.invalid && !this.protectedChange) {
        this.leader = false;
        this.unlock?.();
        this.draw();
        return;
      }
      this.paused = false;
    }
    this.message = "Finish saving temporary edits here before continuing.";
    this.draw();
  }
  override stop() {
    this.stopped = true;
    clearInterval(this.polling);
    channel.removeEventListener("message", this.broadcast);
    if (local === this) local = undefined;
    void this.flush().then(() => this.unlock?.());
  }
  override async flush() {
    await this.savingSet;
  }
  override async localFile(id: string) {
    if (!this.current) throw Error();
    return this.unsaved.get(id) ?? readBlob(this.current, id);
  }
  retryLocal() {
    this.failed = false;
    this.message = "";
    if (this.invalid) this.draw();
    else this.persist();
  }
  abandonUnsaved() {
    if (!this.saved) return;
    this.unsaved.clear();
    this.invalid = "";
    this.failed = false;
    this.message = "";
    this.install(this.saved);
  }
  private persist() {
    if (this.saving || this.invalid) return;
    this.saving = 1;
    this.draw();
    this.savingSet = this.savingSet
      .then(async () => {
        while (
          this.saved &&
          this.current &&
          this.saved !== this.current &&
          !this.invalid
        ) {
          const next = this.current;
          const additions = new Map(this.unsaved);
          await changeSet(this.saved, next, additions);
          for (const id of additions.keys()) this.unsaved.delete(id);
          this.saved = next;
        }
      })
      .catch(() => {
        this.failed = true;
      })
      .finally(() => {
        this.saving = 0;
        this.draw();
        if (!this.failed && !this.invalid && this.saved !== this.current)
          this.persist();
      });
  }
  override enqueue(edit: Edit, file?: File) {
    return this.commitEdits([edit], file);
  }
  override enqueueMany(edits: Edit[]) {
    return this.commitEdits(edits);
  }
  private commitEdits(edits: Edit[], file?: File) {
    if (!edits.length || !this.editable || !this.current || !this.data)
      return false;
    const fail = (msg: string) => {
      this.message = msg;
      this.draw();
      return false;
    };
    let next = this.data;
    let visible = indexTree(next).visible;
    const timestamps = { ...this.current.timestamps };
    let hashes = this.current.hashes;
    let undo = this.meta.undo;
    let upload: { id: string; file: File } | undefined;
    const time = Date.now();
    const now = new Date(time).toISOString();
    let changedItems = false;
    for (const edit of edits) {
      if (edit.op === "upload" && edits.length > 1) return false;
      const id = edit.itemId;
      const prior = next.items.find((i) => i.id === id);
      const command = {
        ...edit,
        itemId: edit.op === "setRootSort" ? this.current.id : id,
        baseVersion:
          edit.op === "setRootSort"
            ? (next.sortVersion ?? "1")
            : (prior?.version ?? "0"),
        mutationId: uuid(),
      } as RequestCommand;
      if (command.op !== "upload" && !commandSchema.safeParse(command).success)
        return fail("Check the field value or text length.");
      if (
        command.op !== "setRootSort" &&
        (createsItem(command) ? !!prior : !prior)
      )
        return false;
      if (
        "parentId" in command.data &&
        command.data.parentId &&
        (!visible.has(command.data.parentId) ||
          wouldCycle(visible, id, command.data.parentId))
      )
        return false;
      if (
        "targetId" in command.data &&
        command.data.targetId &&
        (id === command.data.targetId || !visible.has(command.data.targetId))
      )
        return false;
      const applied = apply(next, command, undefined, time);
      if (applied === next)
        return fail(
          "This position is unavailable. Choose another gap or move a nearby item.",
        );
      if (command.op === "setSort" || command.op === "setRootSort")
        for (const x of command.data.reset ?? [])
          timestamps[x.id] = { ...timestamps[x.id], updatedAt: now };
      if (command.op === "setRootSort") {
        applied.sortVersion = String(BigInt(next.sortVersion ?? "1") + 1n);
        next = applied;
        continue;
      }
      changedItems = true;
      const row = applied.items.find((i) => i.id === id)!;
      // Upload and removals reuse the old item. Never mutate a saved snapshot.
      const updated = {
        ...row,
        version: String(BigInt(row.version) + 1n),
        completedAt:
          row.taskStatus === "done" ? (row.completedAt ?? now) : null,
      };
      applied.items = applied.items.map((i) => (i.id === id ? updated : i));
      try {
        if (command.op === "upload") {
          if (!file) return false;
          const info = fileInfo(file, id);
          upload = { id: info.id, file };
          applied.attachments = [...applied.attachments, info];
          hashes = { ...hashes, [info.id]: command.data.digest };
        } else if (command.op === "removeAttachment") {
          hashes = { ...hashes };
          delete hashes[command.data.attachmentId];
        }
        validateSize(applied);
      } catch (error) {
        return fail((error as Error).message);
      }
      if (!hasContent(applied, id) && command.op !== "setText")
        return fail(
          "Add other content before removing the last field or file.",
        );
      if (command.op === "setArchived") {
        undo = command.data.archived
          ? { id, version: updated.version }
          : undefined;
        if (!command.data.archived) {
          this.onNotify?.({
            type: "show",
            id: "branch-restored",
            variant: "success",
            message: "Branch restored.",
          });
        }
      }
      timestamps[id] = {
        createdAt: timestamps[id]?.createdAt ?? now,
        updatedAt: now,
      };
      if (command.op === "setArchived") {
        visible = indexTree(applied).visible;
      } else if (createsItem(command) || command.op === "move") {
        if (updated.archived || (command.op === "move" && !visible.has(id)))
          visible = indexTree(applied).visible;
        else visible.set(id, updated);
      }
      next = applied;
    }
    next = { ...next, revision: String(BigInt(this.data.revision) + 1n) };
    if (upload) this.unsaved.set(upload.id, upload.file);
    this.current = {
      ...this.current,
      data: next,
      // A delayed sign-in acknowledgement applies to the revision it reviewed.
      login: undefined,
      autoMerge: undefined,
      undo,
      hashes,
      timestamps,
    };
    this.meta.undo = undo;
    this.data = next;
    if (changedItems) {
      const linked = new Set([
        ...next.links.map((l) => l.sourceId),
        ...next.attachments.map((f) => f.itemId),
      ]);
      this.invalid = next.items.some(
        (i) =>
          !linked.has(i.id) &&
          !i.body.trim() &&
          i.numberValue === null &&
          !i.taskStatus &&
          !i.dateValue,
      )
        ? "An item needs content. Add text, a field, a link or a file to save."
        : "";
    }
    this.message = "";
    this.persist();
    this.draw();
    return true;
  }
}
