import type { Receipt } from "@cms/core/model";
import { summarize, type GuestProgress } from "@cms/core/portable";
import { request, digest, HttpError, uuid } from "./http";
import {
  Changed,
  changeSet,
  portable,
  readBlob,
  same,
  pendingSets,
  hasContent,
  captureFile,
  fileInfo,
  validateSize,
  type Capture,
  type Target,
} from "./guest-store";

function packet(set: Capture, target: Target) {
  const { forest, files, hashes } = portable(set);
  const bytes = new Blob(
    [JSON.stringify({ secret: set.secret, target, forest, hashes })],
    { type: "application/octet-stream" },
  );
  return { bytes, files, summary: summarize(forest) };
}

export async function freeze(set: Capture, target: Target, path: string) {
  if (set.intent || !set.owner) throw new Changed();
  const { bytes } = packet(set, target);
  const intent = { id: uuid(), target, path, digest: await digest(bytes) };
  const frozen = { ...set, intent, autoMerge: undefined };
  await changeSet(set, frozen);
  return frozen;
}
export async function merge(
  set: Capture,
  action: "resume" | "cancel" | "check",
  progress: (s: string) => void,
  signal?: AbortSignal,
): Promise<Receipt | undefined> {
  const { intent, owner } = set;
  if (!intent || !owner) throw new Changed();
  const { id, target } = intent,
    root = "/guest/" + id,
    job = "/transfers/" + id;
  const { bytes, files, summary } = packet(set, target);
  const verify = async () => {
    if (!(await pendingSets(owner)).some((c) => same(c, set)))
      throw new Changed();
  };
  const close = () =>
    request<GuestProgress>(root + "/cancel", owner, { digest: intent.digest });
  const settle = (next?: Capture) =>
    changeSet(set, next).catch((error: unknown) => {
      // A parallel resume or cancel may have settled this exact intent first.
      if (!(error instanceof Changed)) throw error;
    });
  const finish = async (state: GuestProgress) => {
    if (state.digest !== intent.digest) throw new Changed();
    if (state.status === "closed") {
      await settle({ ...set, intent: undefined });
      return;
    }
    if (state.status === "complete") {
      const result = state.receipt;
      if (
        result.workspace !== target.workspace ||
        result.roots.length !==
          set.data.items.filter((i) => !i.parentId).length ||
        (Object.keys(summary) as (keyof typeof summary)[]).some(
          (k) => summary[k] !== result.summary[k],
        )
      )
        throw new Changed();
      // Only a receipt for these exact bytes and destination retires the frozen set.
      await settle();
      return result;
    }
  };
  await verify();
  if ((await digest(bytes)) !== intent.digest) throw new Changed();
  progress("Checking merge…");
  try {
    let state: GuestProgress;
    if (action === "cancel") return await finish(await close());
    try {
      state = await request<GuestProgress>(root, owner, undefined, signal);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
      if (action === "check") return;
      state = await request<GuestProgress>(root, owner, bytes, signal);
    }
    if (state.digest !== intent.digest) throw new Changed();
    if (state.status !== "ready" || action === "check") {
      const receipt = await finish(state);
      if (state.status === "closed" && action === "resume")
        throw new HttpError(409, "job_closed");
      return receipt;
    }

    const { missing, operation, planId } = state;
    for (const [i, ref] of missing.entries()) {
      progress("Uploading file " + (i + 1) + " of " + missing.length + "…");
      const fileId = files.get(ref);
      if (!fileId) throw new Changed();
      const form = new FormData();
      form.set("file", await readBlob(set, fileId), "file");
      await request(root + "/files/" + ref, owner, form, signal);
    }
    await verify();
    progress("Merging into " + intent.path + "…");
    const receipt = await request<Receipt>(
      job + "/commit",
      owner,
      { planId, operation, acceptShared: target.shared, anotherCopy: false },
      signal,
    );
    return await finish({ digest: intent.digest, status: "complete", receipt });
  } catch (error) {
    if (signal?.aborted) return;
    if (action !== "resume" || error instanceof Changed) throw error;
    if (error instanceof HttpError && error.code === "receipt_unavailable")
      throw error;
    // An interrupted response is ambiguous. Consult the original job before
    // offering a retry. Release the intent only after a terminal state.
    const rejected =
      error instanceof HttpError &&
      [403, 404, 409, 413, 415, 422].includes(error.status) &&
      error.code !== "wrong_account";
    let latest: GuestProgress | undefined;
    try {
      latest = await request<GuestProgress>(root, owner, undefined, signal);
    } catch (e) {
      if (signal?.aborted) return;
      if (e instanceof HttpError && e.code === "receipt_unavailable") throw e;
      if (!rejected || !(e instanceof HttpError) || e.status !== 404)
        throw error;
      // A GET can miss a registering transaction. Close by id and wait for
      // the result before unlocking this capture for repair or another plan.
      latest = await close();
    }
    if (latest.digest !== intent.digest) throw new Changed();
    const alreadyClosed = latest.status === "closed";
    if (latest.status === "ready" && rejected) latest = await close();
    const receipt = await finish(latest);
    if (receipt) return receipt;
    if (
      alreadyClosed &&
      error instanceof HttpError &&
      error.code === "review_again"
    )
      throw new HttpError(409, "job_closed");
    throw error;
  }
}

export async function repair(
  set: Capture,
  id: string,
  file?: File,
  text?: string,
) {
  if (!set.owner || set.intent) throw new Changed();
  const data = structuredClone(set.data);
  const index = data.attachments.findIndex((f) => f.id === id);
  const old = data.attachments[index];
  if (!old) throw new Changed();
  const hashes = { ...set.hashes };
  delete hashes[id];
  const added = new Map<string, Blob>();
  if (file) {
    const captured = await captureFile(file);
    const info = fileInfo(captured, old.itemId);
    data.attachments[index] = info;
    hashes[info.id] = await digest(captured);
    added.set(info.id, captured);
  } else data.attachments.splice(index, 1);
  const row = data.items.find((i) => i.id === old.itemId)!;
  if (!hasContent(data, row.id)) {
    if (!text?.trim())
      throw Error("Enter text to keep this item and its children.");
    row.body = text;
  }
  row.updatedAt = new Date().toISOString();
  data.revision = String(BigInt(data.revision) + 1n);
  const changed = {
    ...set,
    data,
    hashes,
    timestamps: {
      ...set.timestamps,
      [row.id]: {
        ...set.timestamps[row.id],
        updatedAt: row.updatedAt,
      },
    },
  };
  validateSize(data);
  portable(changed);
  await changeSet(set, changed, added);
}
