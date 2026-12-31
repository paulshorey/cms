import { openDB } from "idb";
import {
  MAX_BATCH_COMMANDS,
  isCustomTaskStatus,
  wouldCycle,
  type Ack,
  type BatchAck,
  type Detail,
  type EditorLeaseStatus,
  type Identity,
  type Item,
  type RequestCommand,
  type Snapshot,
  type Space,
} from "@cms/core/model";
import { apply, affected, createsItem, indexTree } from "./tree";
import { chunkBatchCommands } from "./tree-ops";
import {
  request,
  sendKeepalive,
  HttpError,
  rateLimitMessage,
  uuid,
  digest,
} from "./http";
import type { ToastVariant } from "./toast";

export const AUTOSAVE_DEBOUNCE_MS = 2_000;

export type SyncNotification =
  | {
      type: "show";
      id: string;
      variant: ToastVariant;
      message: string;
    }
  | {
      type: "dismiss";
      id: string;
    };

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
function addsQualifyingContent(edit: RequestCommand | Edit): boolean {
  return (
    (edit.op === "setFields" &&
      Object.values(edit.data).some(
        (v) => typeof v === "string" && v.length > 0,
      )) ||
    (edit.op === "setLink" && edit.data.present) ||
    (edit.op === "resolveLink" && edit.data.targetId !== null) ||
    edit.op === "upload"
  );
}

const empty = (): Meta => ({ generation: 0, next: 1, high: "0", queue: [] });
const accessKey = (key: string) => "access/" + key;
const editorKey = (key: string) => "editor/" + key;
type StoredEditor = { editorId: string; epoch: string };
export type LeaseState =
  "unverified" | "offline" | "active" | "other_device" | "superseded";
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
  for (const k of await users.getAllKeys()) {
    const name = String(k);
    if (
      name.startsWith(accessKey(account + "/")) ||
      name.startsWith(editorKey(account + "/"))
    )
      await users.delete(k);
  }
  if ((await users.get("last"))?.accountId === account)
    await users.delete("last");
  await tx.done;
}
type Intent<T> = T extends RequestCommand
  ? Omit<T, "mutationId" | "baseVersion">
  : never;
export type Edit = Intent<RequestCommand>;
export class Sync {
  readonly editorId = uuid();
  key: string;
  path: string;
  data?: Snapshot;
  meta = empty();
  leader = false;
  leaseState: LeaseState = "unverified";
  leaseEpoch = "0";
  switching = false;
  handoffMessage = "";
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
  private pollTimer?: number;
  private uploads = new Map<string, File>();
  private again = false;
  private retryAt = 0;
  private dismissedUndoId?: string;
  emptyDrafts: Record<string, string> = {};
  private rotatingCount = 0;
  private rotationEpoch = 0;
  private authPendingAfterRotation = false;
  private yielding = false;
  private localAcquiring = false;
  private localYieldPending = false;
  private localAcquireAttempt = 0;
  private handoffEpoch = 0;
  private deferAutoAcquireUntil = 0;
  private pendingForceClaim = false;
  private leaseCheckError?: HttpError;
  private releaseSentFor?: string;
  private pendingHandoff?: {
    nonce: string;
    controller: AbortController;
    blockedReason?: string;
    previousLeaseState?: LeaseState;
    previousLeaseEpoch?: string;
  };
  constructor(
    public account: string,
    public space: Space,
    public draw: () => void,
    public identity: (
      i?: Identity,
      authReason?: "session_lost" | "wrong_account",
    ) => void,
    public onNotify?: (notification: SyncNotification) => void,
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
  get blockedByOtherTab() {
    return !this.leader && !this.unsupported;
  }
  get blockedByOtherDevice() {
    return (
      !this.guest &&
      this.leader &&
      (this.leaseState === "other_device" || this.leaseState === "superseded")
    );
  }
  get leaseCheckFailed() {
    return Boolean(this.leaseCheckError);
  }
  private currentLeaseCheckError(): HttpError | undefined {
    return this.leaseCheckError;
  }
  get hasEditControl() {
    return (
      this.leader &&
      (this.guest ||
        this.leaseState === "active" ||
        this.leaseState === "offline")
    );
  }
  get editable() {
    return (
      this.hasEditControl &&
      !this.yielding &&
      !this.denied &&
      !this.meta.held &&
      this.data?.role !== "viewer" &&
      this.space.role !== "viewer" &&
      !this.meta.problem &&
      !this.failed &&
      !this.stopped
    );
  }
  get connected() {
    return this.online && this.editable;
  }
  get hasEmptyDrafts() {
    return Object.keys(this.emptyDrafts).length > 0;
  }
  get activeUndo() {
    const pendingArchive = this.meta.queue.find(
      (e) => e.command.op === "setArchived" && e.command.data.archived,
    );
    if (pendingArchive) {
      if (this.dismissedUndoId === pendingArchive.command.itemId)
        return undefined;
      return { id: pendingArchive.command.itemId, version: "0" };
    }
    return this.meta.undo;
  }
  dismissUndo(id?: string) {
    const pendingArchive = this.meta.queue.find(
      (e) => e.command.op === "setArchived" && e.command.data.archived,
    );
    if (id && pendingArchive?.command.itemId === id) {
      this.dismissedUndoId = id;
    }
    if (this.meta.undo && (!id || this.meta.undo.id === id)) {
      this.meta.undo = undefined;
      void this.save();
    }
    this.draw();
  }
  pendingItemIds() {
    const ids = new Set(this.meta.queue.map((e) => e.command.itemId));
    for (const id of Object.keys(this.emptyDrafts)) ids.add(id);
    return ids;
  }
  get view() {
    if (!this.data || this.denied) return;
    const base = this.meta.held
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
    if (this.meta.held || !this.hasEmptyDrafts) return base;
    return {
      ...base,
      items: base.items.map((i) =>
        Object.prototype.hasOwnProperty.call(this.emptyDrafts, i.id)
          ? { ...i, body: this.emptyDrafts[i.id] }
          : i,
      ),
    };
  }
  private onPageHide = () => {
    if (this.stopped) return;
    this.releaseServerLeaseBeacon();
    if (this.leader) channel.postMessage({ editorReleased: this.key });
  };
  private onChannelMessage = (e: MessageEvent) => {
    const data = e.data;
    if (!data || typeof data !== "object") return;
    if (
      data.handoffRequest &&
      data.handoffRequest.key === this.key &&
      data.handoffRequest.targetEditorId !== this.editorId
    ) {
      this.deferAutoAcquireUntil = Date.now() + 6000;
      if (this.leader) {
        void this.yieldToHandoff(
          data.handoffRequest.targetEditorId,
          data.handoffRequest.nonce,
        );
      } else if (this.localAcquiring && !this.switching) {
        this.localYieldPending = true;
      }
    }
    const handoff = this.pendingHandoff;
    if (
      data.handoffBlocked &&
      data.handoffBlocked.key === this.key &&
      data.handoffBlocked.targetEditorId === this.editorId &&
      handoff &&
      handoff.nonce === data.handoffBlocked.nonce
    ) {
      handoff.blockedReason = data.handoffBlocked.reason;
      handoff.controller.abort();
    }
    if (
      data.handoffYielded &&
      data.handoffYielded.key === this.key &&
      data.handoffYielded.targetEditorId === this.editorId &&
      handoff &&
      handoff.nonce === data.handoffYielded.nonce
    ) {
      handoff.previousLeaseState = data.handoffYielded.leaseState;
      handoff.previousLeaseEpoch = data.handoffYielded.leaseEpoch;
    }
    if (
      data.editorReleased === this.key &&
      !this.leader &&
      !this.stopped &&
      !document.hidden &&
      Date.now() >= this.deferAutoAcquireUntil
    ) {
      void this.acquireLocalLock(false);
    }
    if (
      data.editorClaimed &&
      data.editorClaimed.key === this.key &&
      data.editorClaimed.editorId !== this.editorId &&
      !this.leader &&
      !this.stopped
    ) {
      this.handoffMessage = "";
      void this.load();
    }
  };
  async start() {
    try {
      await this.load();
      if (this.stopped) return;
      if (!navigator.locks) throw Error();
      channel.addEventListener("message", this.onChannelMessage);
      window.addEventListener("pagehide", this.onPageHide);
      this.pollTimer = window.setInterval(() => {
        if (
          !this.leader &&
          !this.stopped &&
          !document.hidden &&
          Date.now() >= this.deferAutoAcquireUntil
        )
          void this.acquireLocalLock(false);
      }, 1200);
      const acquired = await this.acquireLocalLock(false);
      if (!acquired && !this.stopped && !this.unsupported && !this.online) {
        void this.sync();
      }
    } catch {
      this.unsupported = true;
      this.draw();
      void this.sync();
    }
  }
  private acquireLocalLock(switchHere: boolean): Promise<boolean> {
    if (this.stopped || this.unsupported) return Promise.resolve(false);
    if (this.leader) return Promise.resolve(true);
    if (this.localAcquiring && !switchHere) return Promise.resolve(false);

    return new Promise<boolean>((resolveAcquire) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolveAcquire(ok);
      };

      const run = async () => {
        while (this.localAcquiring && !this.stopped) {
          await new Promise((r) => setTimeout(r, 20));
          if (this.leader) {
            finish(true);
            return;
          }
        }
        if (this.stopped || this.leader) {
          finish(this.leader);
          return;
        }
        const attempt = ++this.localAcquireAttempt;
        let becameLeader = false;
        this.localAcquiring = true;
        this.localYieldPending = false;
        const controller = switchHere ? new AbortController() : undefined;
        const nonce = switchHere ? uuid() : "";
        let timeoutId: number | undefined;
        let retryBroadcastId: number | undefined;
        if (switchHere && controller) {
          this.pendingHandoff = { nonce, controller };
          timeoutId = window.setTimeout(() => controller.abort(), 5000);
        }
        try {
          await navigator.locks.request(
            "cms-signout/" + this.account,
            switchHere
              ? { mode: "shared", signal: controller!.signal }
              : { mode: "shared", ifAvailable: true },
            async (signoutLock) => {
              if (!signoutLock || this.stopped || this.localYieldPending) {
                finish(false);
                return;
              }
              const inner = navigator.locks.request(
                "cms/" + this.key,
                switchHere
                  ? { signal: controller!.signal }
                  : { ifAvailable: true },
                async (lock) => {
                  if (!lock || this.stopped || this.localYieldPending) {
                    finish(false);
                    return;
                  }
                  window.clearTimeout(timeoutId);
                  window.clearTimeout(retryBroadcastId);
                  const handoff =
                    this.pendingHandoff?.nonce === nonce
                      ? this.pendingHandoff
                      : undefined;
                  await this.load();
                  if (this.pendingHandoff?.nonce === nonce) {
                    this.pendingHandoff = undefined;
                  }
                  if (this.stopped || this.localYieldPending) {
                    finish(false);
                    return;
                  }
                  becameLeader = true;
                  this.handoffEpoch++;
                  this.leader = true;
                  this.yielding = false;
                  this.localAcquiring = false;
                  this.localYieldPending = false;
                  this.handoffMessage = "";
                  this.leaseCheckError = undefined;
                  const inheritedBlocked =
                    handoff?.previousLeaseState === "other_device" ||
                    handoff?.previousLeaseState === "superseded";
                  this.leaseState = inheritedBlocked
                    ? handoff.previousLeaseState!
                    : "unverified";
                  this.leaseEpoch = inheritedBlocked
                    ? (handoff.previousLeaseEpoch ?? "0")
                    : "0";
                  this.releaseSentFor = undefined;
                  if (switchHere) {
                    this.pendingForceClaim = true;
                    channel.postMessage({
                      editorClaimed: {
                        key: this.key,
                        editorId: this.editorId,
                      },
                    });
                  }
                  if (!switchHere) {
                    void this.sync();
                  } else {
                    this.draw();
                  }
                  finish(true);
                  let releaseSelf: (() => void) | undefined;
                  await new Promise<void>((resolve) => {
                    releaseSelf = resolve;
                    this.release = resolve;
                  });
                  if (this.release === releaseSelf) this.release = undefined;
                  if (attempt === this.localAcquireAttempt) this.leader = false;
                },
              );
              if (switchHere) {
                const postRequest = () =>
                  channel.postMessage({
                    handoffRequest: {
                      key: this.key,
                      targetEditorId: this.editorId,
                      nonce,
                    },
                  });
                postRequest();
                retryBroadcastId = window.setTimeout(() => {
                  if (!settled && !this.stopped) postRequest();
                }, 1500);
              }
              await inner;
            },
          );
          finish(false);
        } catch (err) {
          if (switchHere) {
            const reason = this.pendingHandoff?.blockedReason;
            this.handoffMessage =
              reason === "storage_failed"
                ? "Couldn’t switch yet. Another tab has unsaved changes that couldn’t be written to local storage."
                : reason === "upload_in_progress"
                  ? "Couldn’t switch yet. Wait for the active upload in the other tab to finish and try again."
                  : "Couldn’t switch yet. Close the other tab or try again.";
            this.draw();
          } else if (err instanceof Error && err.name !== "AbortError") {
            this.unsupported = true;
            this.draw();
            void this.sync();
          }
          finish(false);
        } finally {
          window.clearTimeout(timeoutId);
          window.clearTimeout(retryBroadcastId);
          if (this.pendingHandoff?.nonce === nonce) {
            this.pendingHandoff = undefined;
          }
          if (attempt === this.localAcquireAttempt && !becameLeader) {
            this.localAcquiring = false;
            this.localYieldPending = false;
          }
        }
      };
      void run();
    });
  }
  private async yieldToHandoff(targetEditorId: string, nonce: string) {
    if (!this.leader || this.stopped) return;
    if (this.failed) {
      channel.postMessage({
        handoffBlocked: {
          key: this.key,
          targetEditorId,
          nonce,
          reason: "storage_failed",
        },
      });
      return;
    }
    if (this.yielding) return;
    this.yielding = true;
    this.draw();
    const deadline = Date.now() + 2000;
    while (this.protectedChange && !this.stopped && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (this.stopped) return;
    if (this.protectedChange) {
      this.yielding = false;
      this.draw();
      channel.postMessage({
        handoffBlocked: {
          key: this.key,
          targetEditorId,
          nonce,
          reason: "upload_in_progress",
        },
      });
      return;
    }
    window.clearTimeout(this.timer);
    this.handoffEpoch++;
    await this.writing;
    if (this.stopped) return;
    if (this.failed) {
      this.yielding = false;
      this.draw();
      channel.postMessage({
        handoffBlocked: {
          key: this.key,
          targetEditorId,
          nonce,
          reason: "storage_failed",
        },
      });
      return;
    }
    const previousLeaseState = this.leaseState;
    const previousLeaseEpoch = this.leaseEpoch;
    this.leader = false;
    this.leaseState = "unverified";
    this.leaseEpoch = "0";
    this.leaseCheckError = undefined;
    this.pendingForceClaim = false;
    this.yielding = false;
    this.clearEmptyDrafts();
    channel.postMessage({
      handoffYielded: {
        key: this.key,
        targetEditorId,
        nonce,
        leaseState: previousLeaseState,
        leaseEpoch: previousLeaseEpoch,
      },
    });
    this.release?.();
    this.draw();
  }
  async switchToThisTab(): Promise<boolean> {
    if (this.stopped || this.unsupported || this.failed || this.switching) {
      return false;
    }
    this.switching = true;
    this.handoffMessage = "";
    this.leaseCheckError = undefined;
    this.draw();
    try {
      const wasBlockedByDevice = this.blockedByOtherDevice;
      if (!this.leader) {
        const acquired = await this.acquireLocalLock(true);
        if (!acquired || this.stopped) return false;
      }
      while (this.cycle && !this.stopped) await this.cycle;
      if (this.stopped) return false;
      if (this.leaseState !== "active") this.pendingForceClaim = true;
      await this.sync(true);
      if (this.stopped) return false;
      if (
        this.leader &&
        !this.guest &&
        !this.denied &&
        this.space.role !== "viewer" &&
        this.leaseState !== "active"
      ) {
        this.pendingForceClaim = false;
        const leaseError = this.currentLeaseCheckError();
        if (leaseError) {
          this.handoffMessage =
            leaseError.status === 429
              ? rateLimitMessage(leaseError, "editor switch requests")
              : "Couldn’t switch editing to this tab right now. Try again.";
          this.draw();
          return false;
        }
        if (!this.online) {
          if (wasBlockedByDevice || this.blockedByOtherDevice) {
            this.handoffMessage =
              "Connect to switch editing to this tab and load the latest changes.";
            this.draw();
            return false;
          }
          if (this.leaseState === "unverified") {
            this.leaseState = "offline";
            this.draw();
          }
          return true;
        }
        this.handoffMessage =
          "Couldn’t switch editing to this tab right now. Try again.";
        this.draw();
        return false;
      }
      return this.leader;
    } finally {
      this.switching = false;
      this.draw();
    }
  }
  releaseServerLeaseBeacon() {
    if (
      this.guest ||
      !this.leader ||
      this.leaseState !== "active" ||
      this.leaseEpoch === "0"
    )
      return;
    const token = `${this.editorId}:${this.leaseEpoch}`;
    if (this.releaseSentFor === token) return;
    this.releaseSentFor = token;
    sendKeepalive(this.path + "/editor-lease/release", this.account, {
      editorId: this.editorId,
      epoch: this.leaseEpoch,
    });
  }
  async releaseServerLease() {
    if (
      this.guest ||
      !this.leader ||
      this.leaseState !== "active" ||
      this.leaseEpoch === "0"
    )
      return;
    const token = `${this.editorId}:${this.leaseEpoch}`;
    if (this.releaseSentFor === token) return;
    this.releaseSentFor = token;
    try {
      await request<{ released: boolean }>(
        this.path + "/editor-lease/release",
        this.account,
        { editorId: this.editorId, epoch: this.leaseEpoch },
      );
    } catch {
      // Best-effort release on sign-out or workspace navigation.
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
    const wasLeader = this.leader;
    this.releaseServerLeaseBeacon();
    this.stopped = true;
    this.handoffEpoch++;
    window.clearTimeout(this.timer);
    window.clearInterval(this.pollTimer);
    channel.removeEventListener("message", this.onChannelMessage);
    window.removeEventListener("pagehide", this.onPageHide);
    this.pendingHandoff?.controller.abort();
    void this.writing.finally(() => {
      this.release?.();
      if (wasLeader) channel.postMessage({ editorReleased: this.key });
    });
  }
  async flush() {
    await this.writing;
  }
  waitForSync() {
    return this.cycle;
  }
  private clearEmptyDrafts() {
    if (!this.hasEmptyDrafts) return;
    this.emptyDrafts = {};
    this.onNotify?.({ type: "dismiss", id: "content-required" });
  }
  private deleteEmptyDraft(itemId: string) {
    if (!Object.prototype.hasOwnProperty.call(this.emptyDrafts, itemId))
      return false;
    delete this.emptyDrafts[itemId];
    if (!this.hasEmptyDrafts) {
      this.onNotify?.({ type: "dismiss", id: "content-required" });
    }
    return true;
  }
  private observeAccess(access?: string) {
    if (!access || access === this.meta.accessChecked) return false;
    this.meta.accessChecked = access;
    this.meta.problem = undefined;
    this.meta.undo = undefined;
    this.meta.held = !!this.meta.queue.length;
    this.data = undefined;
    this.prepared = false;
    this.clearEmptyDrafts();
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
        if (this.leader) this.failed = true;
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
        this.timer = undefined;
        void this.sync();
      },
      Math.max(delay, this.retryAt - Date.now()),
    );
  }
  enqueue(edit: Edit, file?: File, undoVersion?: string) {
    let s = this.view;
    if (!this.editable || !s) return false;
    const queue = this.meta.queue;
    let last = queue.at(-1);
    const id = edit.itemId;
    let item = s.items.find((i) => i.id === id);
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

    if (edit.op === "setArchived" && edit.data.archived) {
      if (this.dismissedUndoId === id) this.dismissedUndoId = undefined;
      this.deleteEmptyDraft(id);
    }
    if (edit.op === "restoreText") {
      this.deleteEmptyDraft(id);
    }

    const hadEmptyDraft = Object.prototype.hasOwnProperty.call(
      this.emptyDrafts,
      id,
    );
    let savedEmptyBody = hadEmptyDraft ? this.emptyDrafts[id] : undefined;
    const qualifying = addsQualifyingContent(edit);
    let hadUnsentBlankText = false;
    if (
      !hadEmptyDraft &&
      qualifying &&
      last &&
      !last.sent &&
      !last.batchId &&
      last.command.itemId === id &&
      last.command.op === "setText" &&
      !last.command.data.body.trim()
    ) {
      hadUnsentBlankText = true;
      savedEmptyBody = last.command.data.body;
      queue.pop();
      s = this.view!;
      last = queue.at(-1);
      item = s.items.find((i) => i.id === id);
    }

    if (edit.op === "setText") {
      if (hadEmptyDraft) this.deleteEmptyDraft(id);
      const committedBody = this.data?.items.find((i) => i.id === id)?.body;
      if (
        last &&
        !last.sent &&
        !last.batchId &&
        last.command.itemId === id &&
        last.command.op === "setText"
      ) {
        if (
          !last.predecessor &&
          committedBody !== undefined &&
          edit.data.body === committedBody
        ) {
          queue.pop();
          this.message = "";
          if (!queue.length) {
            clearTimeout(this.timer);
            this.timer = undefined;
          }
          void this.save();
          return true;
        }
        last.command.data.body = edit.data.body;
        last.time = Date.now();
      } else if (
        hadEmptyDraft &&
        committedBody !== undefined &&
        edit.data.body === committedBody &&
        !queue.some((e) => e.command.itemId === id)
      ) {
        this.message = "";
        this.draw();
        return true;
      } else {
        const predecessor = queue.findLast(
          (e) =>
            e.command.itemId === id &&
            (e.command.op === "setRootSort") === false,
        )?.command.mutationId;
        const command = {
          ...edit,
          mutationId: uuid(),
          baseVersion: undoVersion ?? item?.version ?? "0",
        } as RequestCommand;
        queue.push({
          seq: this.meta.next++,
          command,
          predecessor,
          original: affected(s, command),
          time: Date.now(),
          sent: false,
        });
      }
    } else if (
      edit.op === "setFields" &&
      last &&
      !last.sent &&
      !last.batchId &&
      last.command.itemId === id &&
      last.command.op === "setFields" &&
      // A status assignment can also register a new workspace option.
      !isCustomTaskStatus(last.command.data.taskStatus) &&
      Object.keys(last.command.data).sort().join(",") ===
        Object.keys(edit.data).sort().join(",")
    ) {
      last.command.data = { ...last.command.data, ...edit.data };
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

    // If the item had an unsaved empty-text draft (or an unsent blank setText
    // still waiting in the debounce queue) and the user just added another
    // piece of qualifying content (number, date, task, link, or file),
    // follow that content command with the deferred empty setText so both save.
    if (
      (hadEmptyDraft || hadUnsentBlankText) &&
      qualifying &&
      savedEmptyBody !== undefined
    ) {
      if (hadEmptyDraft) this.deleteEmptyDraft(id);
      const afterAdd = this.view!;
      const latest = queue.at(-1)!;
      const clearText: RequestCommand = {
        op: "setText",
        itemId: id,
        data: { body: savedEmptyBody },
        mutationId: uuid(),
        baseVersion: item?.version ?? "0",
      };
      queue.push({
        seq: this.meta.next++,
        command: clearText,
        predecessor: latest.command.mutationId,
        original: affected(afterAdd, clearText),
        time: Date.now(),
        sent: false,
      });
    }

    this.message = "";
    void this.save();
    if (
      edit.op === "setText" ||
      edit.op === "create" ||
      edit.op === "setFields"
    ) {
      this.schedule(AUTOSAVE_DEBOUNCE_MS);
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
    for (const { batchId, items } of chunkBatchCommands(prepared, uuid)) {
      for (const item of items) {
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
  private async readStoredEditor(): Promise<StoredEditor | undefined> {
    if (this.unsupported) return undefined;
    try {
      return (await (await database).get("user", editorKey(this.key))) as
        StoredEditor | undefined;
    } catch {
      return undefined;
    }
  }
  private async writeStoredEditor(editorId: string, epoch: string) {
    if (this.unsupported || this.stopped || !this.leader) return;
    try {
      await (
        await database
      ).put(
        "user",
        { editorId, epoch } satisfies StoredEditor,
        editorKey(this.key),
      );
    } catch {
      // Non-fatal: server remains authoritative for the lease.
    }
  }
  private async reconcileServerLease(startHandoffEpoch: number) {
    const applyClaimResult = async (
      status: EditorLeaseStatus,
      fallbackBlocked: "other_device" | "superseded",
    ) => {
      if (status.owner) {
        this.leaseState = "active";
        this.leaseEpoch = status.epoch;
        this.leaseCheckError = undefined;
        this.releaseSentFor = undefined;
        this.handoffMessage = "";
        await this.writeStoredEditor(this.editorId, status.epoch);
      } else {
        this.leaseState = this.meta.queue.length
          ? "superseded"
          : fallbackBlocked;
        this.leaseEpoch = status.epoch;
        this.leaseCheckError = undefined;
        this.handoffMessage = "";
      }
      this.draw();
    };

    const claimWithoutForce = async (
      fallbackBlocked: "other_device" | "superseded",
    ) => {
      const prior = await this.readStoredEditor();
      if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
      const status = await request<EditorLeaseStatus>(
        this.path + "/editor-lease",
        this.account,
        {
          editorId: this.editorId,
          ...(prior?.editorId ? { previousEditorId: prior.editorId } : {}),
          force: false,
        },
      );
      if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
      await applyClaimResult(status, fallbackBlocked);
    };

    try {
      if (this.pendingForceClaim) {
        const status = await request<EditorLeaseStatus>(
          this.path + "/editor-lease",
          this.account,
          { editorId: this.editorId, force: true },
        );
        if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
        this.pendingForceClaim = false;
        await applyClaimResult(status, "other_device");
        return;
      }

      if (this.leaseState === "unverified" || this.leaseState === "offline") {
        await claimWithoutForce("other_device");
        return;
      }

      if (this.leaseState === "active") {
        const status = await request<EditorLeaseStatus>(
          this.path +
            "/editor-lease?editorId=" +
            encodeURIComponent(this.editorId),
          this.account,
        );
        if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
        this.leaseCheckError = undefined;
        if (!status.owner) {
          if (!status.active) {
            await claimWithoutForce("superseded");
            return;
          }
          this.leaseState = "superseded";
          this.leaseEpoch = status.epoch;
          this.draw();
        } else {
          this.releaseSentFor = undefined;
          if (status.epoch !== this.leaseEpoch) {
            this.leaseEpoch = status.epoch;
            await this.writeStoredEditor(this.editorId, status.epoch);
          }
        }
        return;
      }

      this.leaseCheckError = undefined;
    } catch (err) {
      if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
      if (
        err instanceof HttpError &&
        err.status !== 401 &&
        err.code !== "wrong_account" &&
        err.status !== 403 &&
        err.status !== 404
      ) {
        this.leaseCheckError = err;
      }
      throw err;
    }
  }
  private async verify(startHandoffEpoch = this.handoffEpoch) {
    const me = await request<Identity>("/me", this.account);
    if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return false;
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
    if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return false;
    const accessChanged = this.observeAccess(access);
    if (space) this.denied = false;
    if (!space || space.role === "viewer") {
      this.denied = !space;
      this.meta.problem = undefined;
      this.meta.undo = undefined;
      this.meta.held = !!this.meta.queue.length;
      this.clearEmptyDrafts();
      if (this.leaseState !== "unverified") {
        this.leaseState = "unverified";
        this.leaseEpoch = "0";
      }
      if (this.leaseCheckError) {
        this.leaseCheckError = undefined;
        this.handoffMessage = "";
      }
      if (!space || this.data?.role !== "viewer") {
        this.data = undefined;
        this.prepared = false;
      }
    }
    if (accessChanged || !space || space.role === "viewer") {
      if (this.leader) await this.save(true);
      this.draw();
    }
    if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return false;
    this.identity(me);
    if (space) this.space = space;
    if (!space) {
      if (this.leaseCheckError) {
        this.leaseCheckError = undefined;
        this.handoffMessage = "";
      }
      this.online = true;
      return false;
    }
    if (this.leader && !this.guest && space.role !== "viewer") {
      await this.reconcileServerLease(startHandoffEpoch);
      if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return false;
    } else if (this.leaseCheckError) {
      this.leaseCheckError = undefined;
      this.handoffMessage = "";
    }
    this.online = true;
    return true;
  }
  private async send(entry: Entry) {
    const c = entry.command;
    const editorHeader = { "X-Editor-Id": this.editorId };
    if (c.op !== "upload")
      return request<Ack>(
        this.path + "/commands",
        this.account,
        c,
        undefined,
        undefined,
        editorHeader,
      );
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
      undefined,
      undefined,
      editorHeader,
    );
  }
  private async acknowledge(
    entry: Entry,
    ack: Ack,
    startHandoffEpoch = this.handoffEpoch,
  ) {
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
      if (
        this.stopped ||
        this.failed ||
        startHandoffEpoch !== this.handoffEpoch
      )
        return;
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
    if (c.op === "setArchived") {
      if (c.data.archived) {
        if (this.dismissedUndoId === c.itemId) {
          this.dismissedUndoId = undefined;
          this.meta.undo = undefined;
        } else {
          this.meta.undo =
            needsProjection || !snapshot.items.some((i) => i.id === c.itemId)
              ? { id: c.itemId, version: ack.version }
              : undefined;
        }
      } else {
        this.meta.undo = undefined;
        this.onNotify?.({
          type: "show",
          id: "branch-restored",
          variant: "success",
          message: "Branch restored.",
        });
      }
    }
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
  private async refresh(startHandoffEpoch = this.handoffEpoch) {
    const generation = this.meta.generation;
    const data = await request<Snapshot>(this.path + "/snapshot", this.account);
    if (
      this.stopped ||
      this.failed ||
      startHandoffEpoch !== this.handoffEpoch ||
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
    if (this.hasEmptyDrafts) {
      for (const draftId of Object.keys(this.emptyDrafts)) {
        if (!data.items.some((i) => i.id === draftId)) {
          this.deleteEmptyDraft(draftId);
        }
      }
    }
    if (this.meta.undo && data.items.some((i) => i.id === this.meta.undo!.id)) {
      this.meta.undo = undefined;
    }
    this.meta.high = data.revision;
    this.meta.lastSync = Date.now();
    if (this.leader && startHandoffEpoch === this.handoffEpoch)
      await this.save(true);
  }
  private handleContentRequired(rejected: Entry) {
    const c = rejected.command;
    const idx = this.meta.queue.indexOf(rejected);
    if (idx !== -1) this.meta.queue.splice(idx, 1);
    let nextPred: string | undefined;
    for (const e of this.meta.queue) {
      if (
        e.command.itemId !== c.itemId ||
        (e.command.op === "setRootSort") !== (c.op === "setRootSort")
      )
        continue;
      e.predecessor = nextPred;
      e.command.baseVersion = c.baseVersion;
      nextPred = e.command.mutationId;
    }
    if (c.op === "setText") {
      const superseded = this.meta.queue.some(
        (e) =>
          e.command.itemId === c.itemId &&
          (e.command.op === "setText" ||
            e.command.op === "restoreText" ||
            e.command.op === "setArchived"),
      );
      if (!superseded) {
        const hasPendingContent = this.meta.queue.some(
          (e) =>
            e.command.itemId === c.itemId && addsQualifyingContent(e.command),
        );
        if (hasPendingContent) {
          const latest = this.meta.queue.findLast(
            (e) =>
              e.command.itemId === c.itemId && e.command.op !== "setRootSort",
          );
          const clearText: RequestCommand = {
            op: "setText",
            itemId: c.itemId,
            data: { body: c.data.body },
            mutationId: uuid(),
            baseVersion: c.baseVersion,
          };
          this.meta.queue.push({
            seq: this.meta.next++,
            command: clearText,
            predecessor: latest?.command.mutationId,
            original: this.view
              ? affected(this.view, clearText)
              : rejected.original,
            time: Date.now(),
            sent: false,
          });
          return;
        }
        this.emptyDrafts[c.itemId] = c.data.body;
        this.onNotify?.({
          type: "show",
          id: "content-required",
          variant: "warning",
          message: "Text or another field is required to save this item.",
        });
      }
      return;
    }
    this.onNotify?.({
      type: "show",
      id: "content-required",
      variant: "warning",
      message:
        "Add text or another field before removing the last piece of content.",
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
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.cycle = promise;
    this.draw();
    const startHandoffEpoch = this.handoffEpoch;
    const cycleEpoch = this.rotationEpoch;
    const cycleSawRotation = this.rotatingCount > 0;
    let current: Entry | undefined;
    let currentBatch: Entry[] | undefined;
    try {
      if (!this.leader && !this.unsupported) {
        await this.load();
      }
      if (
        !(await this.verify(startHandoffEpoch)) ||
        this.stopped ||
        startHandoffEpoch !== this.handoffEpoch
      )
        return;
      if (!this.leader && !this.unsupported && this.data) return;
      const canSend =
        this.leader &&
        (this.guest || this.leaseState === "active") &&
        !this.meta.held &&
        !this.meta.problem;
      if (!this.data && canSend && this.meta.queue.length) {
        await this.refresh(startHandoffEpoch);
        if (
          !this.data ||
          this.failed ||
          this.stopped ||
          startHandoffEpoch !== this.handoffEpoch
        )
          return;
      }
      if (canSend) {
        while (this.meta.queue.length) {
          window.clearTimeout(this.timer);
          this.timer = undefined;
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
            if (
              this.failed ||
              this.stopped ||
              startHandoffEpoch !== this.handoffEpoch
            )
              return;
            const ack = await request<BatchAck>(
              this.path + "/commands/batch",
              this.account,
              {
                batchId: batch[0].batchId!,
                commands: batch.map((e) => e.command),
              },
              undefined,
              undefined,
              { "X-Editor-Id": this.editorId },
            );
            if (
              this.stopped ||
              this.failed ||
              startHandoffEpoch !== this.handoffEpoch
            )
              return;
            await this.acknowledgeBatch(batch, ack);
            if (
              this.failed ||
              this.stopped ||
              startHandoffEpoch !== this.handoffEpoch
            )
              return;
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
          if (
            this.failed ||
            this.stopped ||
            startHandoffEpoch !== this.handoffEpoch
          )
            return;
          const ack = await this.send(current);
          if (
            this.stopped ||
            this.failed ||
            startHandoffEpoch !== this.handoffEpoch
          )
            return;
          await this.acknowledge(current, ack, startHandoffEpoch);
          if (
            this.failed ||
            this.stopped ||
            startHandoffEpoch !== this.handoffEpoch
          )
            return;
          current = undefined;
        }
      }
      if (!this.meta.queue.length || this.meta.held)
        await this.refresh(startHandoffEpoch);
      if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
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
      if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
      if (e instanceof HttpError && e.code === "wrong_account") {
        this.stop();
        this.identity(undefined, "wrong_account");
        return;
      }
      if (e instanceof HttpError && e.code === "editor_superseded") {
        this.leaseState = "superseded";
        this.draw();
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
          if (await this.verify(startHandoffEpoch)) {
            this.authPendingAfterRotation = false;
            this.again = true;
          }
          return;
        } catch (verifyErr) {
          if (this.stopped || startHandoffEpoch !== this.handoffEpoch) return;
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
            if (!(await this.verify(startHandoffEpoch))) return;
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
          if (e.status === 422 && e.code === "content_required") {
            this.handleContentRequired(current);
            await this.save();
            if (this.meta.queue.length) this.again = true;
            return;
          }
          if (e.code === "mutation_reused")
            console.error("Mutation reused", current.command.mutationId);
          this.meta.problem = { reason: e.code, current: e.current };
          await this.save();
        } else this.message = e.code;
      } else {
        const tracksLease =
          this.leader && !this.guest && this.space.role !== "viewer";
        if (
          e instanceof HttpError &&
          tracksLease &&
          (this.pendingForceClaim || this.leaseState === "unverified")
        ) {
          this.leaseCheckError = e;
        }
        if (
          !(e instanceof HttpError) &&
          tracksLease &&
          this.leaseState === "unverified" &&
          !this.pendingForceClaim
        ) {
          this.leaseState = "offline";
          this.leaseCheckError = undefined;
          this.handoffMessage = "";
        }
        this.retry(e instanceof HttpError ? e.delay : 0);
        if (
          tracksLease &&
          this.leaseCheckError &&
          this.leaseState === "unverified" &&
          !this.switching
        ) {
          this.handoffMessage =
            this.leaseCheckError.status === 429
              ? rateLimitMessage(this.leaseCheckError, "editor checks")
              : this.attempt > 6
                ? "Couldn’t verify editing control. Choose Sync to retry."
                : "Couldn’t verify editing control right now. Retrying…";
        }
      }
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
    if (!this.hasEditControl || this.failed || this.stopped) return;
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
      !this.hasEditControl ||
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
    if (!p || !this.data || !this.hasEditControl || this.failed) return;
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
