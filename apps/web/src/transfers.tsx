import { workspaceOptions, Picker } from "./picker";
import { useEffect, useRef, useState } from "react";
import type {
  ExportScope,
  Identity,
  Plan,
  Receipt,
  Selection,
  TransferStatus,
} from "@cms/core/model";
import { HttpError, request, uuid } from "./http";
import { channel, pending, type Sync } from "./sync";
import { indexTree } from "./tree";
import { title } from "./hierarchy";
import type { Intent } from "./transfer-actions";
import { Counts, Restore, Result, size, Tree } from "./restore";

type Recent = { id: string; kind: string; status: string; createdAt: string };
const prefix = "/transfers/";
const key = (actor: string) => "outline-transfer/" + actor;
export function resume(actor: string): Intent | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(key(actor)) ?? "null");
    if (value?.job && /^[a-f0-9-]{36}$/.test(value.job)) return value;
  } catch {}
}
function remember(actor: string, intent?: Intent) {
  try {
    if (intent?.job) sessionStorage.setItem(key(actor), JSON.stringify(intent));
    else sessionStorage.removeItem(key(actor));
  } catch {}
}
function message(code: string) {
  const reasons: Record<string, string> = {
    backup_limit:
      "This backup exceeds a size or item limit. Try a smaller branch.",
    too_large: "The ZIP exceeds the 128 MiB upload limit.",
    transfer_quota:
      "Close an unfinished transfer in Recent activity before starting another.",
    invalid_or_unreadable_archive:
      "Couldn’t read the archive. Choose an intact Outline backup.",
    backup_unavailable:
      "Couldn’t read every file. No partial ZIP was published. Please retry.",
    file_changed: "A file failed verification. Start a new backup.",
    unsupported_manifest:
      "This ZIP uses an unsupported backup version or content type.",
    checksum_mismatch: "A file changed after export. Use an unchanged backup.",
    invalid_entry: "The ZIP contains an unsafe or duplicate file path.",
    invalid_parent: "The item hierarchy is incomplete or circular.",
    destination_changed:
      "The destination changed. Review the current location before restoring.",
    review_again:
      "The preview has changed or expired. Check progress before continuing.",
    confirm_another_copy:
      "This backup was restored in another tab. Check the result before making another copy.",
    review_items_manually:
      "The workspace has changed. Review the imported roots and archive them individually.",
    wrong_account: "Your active account changed. Reopen Outline.",
    unavailable: "The transfer or workspace is no longer available.",
    forbidden: "Your current access doesn’t allow this action.",
    branch_changed: "This branch changed. Prepare a fresh backup.",
    job_closed: "This transfer has ended. Check Recent activity.",
    unauthenticated: "Sign in again to continue.",
  };
  return (
    reasons[code] ??
    "Couldn’t complete this step (" +
      code.replaceAll("_", " ") +
      "). Check your backup or connection and try again."
  );
}

export function Transfers({
  me,
  sync,
  intent,
  set,
}: {
  me: Identity;
  sync: Sync;
  intent: Intent;
  set: (v?: Intent) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const actor = me.accountId,
    { mode } = intent;
  const [recent, list] = useState<Recent[]>([]),
    [job, show] = useState<TransferStatus>(),
    [plan, preview] = useState<Plan>();
  const [busy, working] = useState(""),
    [error, report] = useState(""),
    [archived, include] = useState(false);
  const [pendingChanges, warn] = useState<Partial<Record<string, number>>>({}),
    [retry, refresh] = useState(0);
  const workspace = job?.target?.workspace ?? intent.workspace;
  const item = job?.target ? (job.target.parent ?? undefined) : intent.item;
  const unsaved = pendingChanges[workspace];
  const selected = me.workspaces.find((w) => w.id === workspace);
  const tree = sync.view && indexTree(sync.view);
  const current = item && tree?.visible.get(item);
  const target =
    current && tree
      ? title(tree, current)
      : item
        ? "Item unavailable"
        : selected?.name;
  const active = useRef(true);
  const root = prefix + intent.job;
  function navigate(next?: Intent) {
    remember(actor, next);
    set(next);
  }
  useEffect(() => {
    const el = dialog.current!;
    active.current = true;
    el.showModal();
    return () => {
      active.current = false;
      el.close();
    };
  }, []);
  function fail(e: unknown) {
    report(
      e instanceof HttpError && typeof e.code === "string"
        ? message(e.code)
        : "Connection interrupted. Check this transfer before retrying.",
    );
  }
  async function run(label: string, fn: () => Promise<void>) {
    if (busy) return;
    working(label);
    report("");
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      working("");
    }
  }
  async function localChanges() {
    await sync.flush();
    const saved = await pending(actor).catch(() => undefined);
    const scope = workspace;
    const n = saved
      ?.filter((r) => !scope || r.key === actor + "/" + scope)
      .reduce((a, r) => a + r.meta.queue.length, 0);
    const here = !scope || scope === sync.space.id;
    const count =
      n === undefined ? -1 : Math.max(n, here ? sync.meta.queue.length : 0);
    warn((counts) => ({ ...counts, [workspace]: count }));
    return count;
  }
  useEffect(() => {
    let stopped = false,
      timer: number;
    async function load() {
      if (!intent.job) {
        if (mode === "recent")
          list(await request<Recent[]>("/transfers", actor));
        if (mode === "backup") await localChanges();
        return;
      }
      const result = await request<TransferStatus>(root, actor).catch(
        (error) => {
          if (!(error instanceof HttpError) || error.status !== 404)
            throw error;
          if (stopped) return;
          show(undefined);
          preview(undefined);
          remember(actor);
          report(
            "Couldn’t find this transfer. Check Recent activity or try again.",
          );
        },
      );
      if (stopped || !result) return;
      show(result);
      preview(result.plan);
      if (["queued", "working"].includes(result.status))
        timer = window.setTimeout(() => void load().catch(fail), 750);
      if (result.status === "complete") void sync.sync(true);
    }
    void load().catch(fail);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [intent.job, intent.workspace, retry]);
  async function start(body: ExportScope | FormData) {
    const id = uuid(),
      next = { ...intent, job: id };
    remember(actor, next);
    try {
      await request(
        prefix + id + (body instanceof FormData ? "/import" : "/export"),
        actor,
        body,
      );
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) {
        remember(actor);
        throw error;
      }
      // If registration reached the server, reopen the same job after a lost acknowledgement.
      if (active.current) navigate(next);
      return;
    }
    if (active.current) navigate(next);
  }
  function build() {
    void run("Preparing backup…", async () => {
      if ((await localChanges()) !== 0 && !unsaved) return;
      await start(
        item
          ? { scope: "branch", workspace, item, includeArchived: archived }
          : { scope: "workspace", workspace },
      );
    });
  }
  function review(selections: Selection[]) {
    void run("Checking the destination…", async () => {
      const plan = await request<Plan>(root + "/plan", actor, { selections });
      preview(plan);
      dialog.current?.scrollTo(0, 0);
    });
  }
  async function syncAfter(id: string) {
    channel.postMessage({ checkAccess: actor, workspaceId: id });
    await sync.sync(true);
  }
  function confirmPlan(
    plan: Plan,
    acceptShared: boolean,
    anotherCopy: boolean,
  ) {
    void run("Restoring your copy…", async () => {
      preview(undefined);
      let receipt: Receipt;
      try {
        receipt = await request<Receipt>(root + "/commit", actor, {
          planId: plan.id,
          operation: plan.operation,
          acceptShared,
          anotherCopy,
        });
      } catch (error) {
        const latest = await request<TransferStatus>(root, actor).catch(
          () => undefined,
        );
        if (latest) show(latest);
        if (latest?.status !== "complete") throw error;
        await syncAfter(plan.destination.workspace);
        return;
      }
      show({
        ...job!,
        status: "complete",
        plan: undefined,
        receipts: [receipt],
      });
      await syncAfter(receipt.workspace);
    });
  }
  function cancel() {
    void run("Closing transfer…", async () => {
      await request(root + "/cancel", actor, {});
      if (active.current) navigate();
    });
  }
  const description = job?.description;
  const finished = job?.status === "complete" || job?.status === "closed";
  const available =
    mode === "backup"
      ? selected?.role === "owner"
      : !!selected && selected.role !== "viewer";
  const workingJob = job?.status === "queued" || job?.status === "working";
  return (
    <dialog
      ref={dialog}
      className="transfer"
      aria-labelledby="transfer-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) navigate();
      }}
    >
      <div className="line">
        <h1 id="transfer-title">
          {item
            ? mode === "restore"
              ? "Restore under item"
              : "Back up this branch"
            : "Backup & restore"}
        </h1>
        <button
          onClick={() => navigate()}
          disabled={!!busy}
          aria-label="Close backup dialog"
        >
          Close
        </button>
      </div>
      {error && (
        <p role="alert" className="note">
          {error}{" "}
          {intent.job && (
            <button
              onClick={() => {
                report("");
                refresh(retry + 1);
              }}
            >
              Check progress
            </button>
          )}
        </p>
      )}
      {busy && <p role="status">{busy}</p>}
      <fieldset className="transfer-fields" disabled={!!busy}>
        {!intent.job && !item && (
          <div role="group" aria-label="Transfer type" className="view-switch">
            {(["backup", "restore", "recent"] as const).map((m) => (
              <button
                key={m}
                aria-pressed={mode === m}
                onClick={() => navigate({ mode: m, workspace })}
              >
                {
                  {
                    backup: "Backup",
                    restore: "Restore",
                    recent: "Recent activity",
                  }[m]
                }
              </button>
            ))}
          </div>
        )}
        {!intent.job && mode === "recent" && (
          <>
            <p>
              Reopen a transfer to check progress or view a restore receipt.
              Prepared files expire after two hours.
            </p>
            {!recent.length && <small>No recent transfers</small>}
            {recent.map((r) => (
              <button
                className="recent"
                key={r.id}
                onClick={() =>
                  navigate({
                    mode: r.kind === "import" ? "restore" : "backup",
                    workspace,
                    job: r.id,
                  })
                }
              >
                <strong>
                  {r.kind === "import" ? "Restore" : "Backup"} · {r.status}
                </strong>
                <small>
                  {new Date(r.createdAt).toLocaleString()} · {r.id.slice(0, 8)}
                </small>
              </button>
            ))}
          </>
        )}
        {!intent.job && mode !== "recent" && (
          <>
            {item ? (
              <p>
                {mode === "backup"
                  ? "Include this item and its children"
                  : "Add the backup’s top-level items as children of"}{" "}
                <strong>{target}</strong> in {selected?.name}.
              </p>
            ) : (
              <label>
                {mode === "backup"
                  ? "Workspace to back up"
                  : "Restore into workspace"}
                <Picker
                  label={
                    mode === "backup"
                      ? "Workspace to back up"
                      : "Restore into workspace"
                  }
                  searchable
                  value={workspace}
                  onSelect={(id) => navigate({ ...intent, workspace: id })}
                  options={workspaceOptions(me.workspaces)}
                />
              </label>
            )}
            {mode === "backup" ? (
              <>
                {item && selected?.role === "owner" && (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={archived}
                      onChange={(e) => include(e.target.checked)}
                    />
                    Include archived descendants
                  </label>
                )}
                {!item && (
                  <p>
                    Includes all items in this workspace, archived branches and
                    current files. Only owners can back up a whole workspace.
                  </p>
                )}
                <p>
                  Open <strong>index.html</strong> in the extracted ZIP to read
                  it offline. The ZIP is unencrypted. Store it privately.
                </p>
                <small>
                  Only saved server data is included. Check other devices for
                  unsynced edits.
                </small>
                {!!unsaved && (
                  <div className="note" role="status">
                    {unsaved < 0
                      ? "Couldn’t check local edits."
                      : unsaved +
                        " pending changes on this device. Review uploads and conflicts before exporting."}{" "}
                    <button
                      disabled={
                        workspace !== sync.space.id || !sync.hasEditControl
                      }
                      onClick={() =>
                        void run("Syncing…", async () => {
                          await sync.sync(true);
                          await sync.waitForSync();
                          await localChanges();
                        })
                      }
                    >
                      Sync first
                    </button>{" "}
                    <small>
                      Sync changes in the editor tab for this workspace.
                    </small>
                  </div>
                )}
                <div className="actions">
                  <button
                    className="primary"
                    disabled={
                      unsaved === undefined || (item ? !current : !available)
                    }
                    onClick={build}
                  >
                    {unsaved ? "Export last server version" : "Prepare backup"}
                  </button>
                  <button onClick={() => navigate()}>Cancel</button>
                </div>
              </>
            ) : (
              <>
                <p>
                  Choose an unchanged Outline ZIP. You’ll review the contents
                  before anything is added. Existing items stay in place.
                </p>
                {!available && (
                  <p className="note">Choose a workspace you can edit.</p>
                )}
                <label className="upload-zone">
                  Select backup ZIP
                  <input
                    type="file"
                    accept=".zip,application/zip"
                    disabled={!available || (!!item && !current)}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (!file) return;
                      if (file.size > 128 * 1024 * 1024) {
                        report(message("too_large"));
                        return;
                      }
                      const form = new FormData();
                      form.set("file", file);
                      form.set("workspace", workspace);
                      form.set("parent", item ?? "root");
                      void run("Uploading backup…", () => start(form));
                    }}
                  />
                  <small>
                    Up to 128 MiB. Uploaded content is private and expires in
                    two hours.
                  </small>
                </label>
              </>
            )}
          </>
        )}
        {intent.job && (
          <>
            {((!job && !error) || workingJob) && (
              <p role="status">
                {job?.kind === "import"
                  ? "Checking the ZIP, files and relationships…"
                  : "Preparing your transfer…"}{" "}
                You can return through Recent activity.
              </p>
            )}
            {job?.problem && (
              <p role="alert" className="note">
                {message(job.problem.code)} {job.problem.path}
              </p>
            )}
            {job?.status === "closed" && <p>This transfer has ended.</p>}
            {job?.status === "complete" && <h2>Restore complete</h2>}
            {job?.receipts.map((r) => (
              <Result
                key={r.operation}
                receipt={r}
                me={me}
                archive={() => {
                  if (
                    window.confirm(
                      "Archive just the imported roots and their descendants?",
                    )
                  )
                    void run("Checking for later changes…", async () => {
                      await request(root + "/archive", actor, {
                        operation: r.operation,
                      });
                      await syncAfter(r.workspace);
                      refresh(retry + 1);
                    });
                }}
              />
            ))}
            {description && job?.status === "ready" && (
              <>
                <div className="transfer-block">
                  <small>
                    {description.scope === "branch"
                      ? "Branch backup"
                      : "Workspace backup"}{" "}
                    · {new Date(description.exportedAt).toLocaleString()}
                  </small>
                  <Counts value={description.summary} />
                  {!!description.exclusions.length && (
                    <details>
                      <summary>What’s excluded</summary>
                      <ul>
                        {description.exclusions.map((x, i) => (
                          <li key={i}>{x}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                {job.kind === "export" ? (
                  <>
                    {description.sources.map((s) => (
                      <details key={s.ref}>
                        <summary>
                          {s.name} · revision {s.revision} · {s.rows.length}{" "}
                          items
                        </summary>
                        <Tree rows={s.rows} />
                      </details>
                    ))}
                    <p>Save this unencrypted file somewhere private.</p>
                    <button
                      className="primary"
                      onClick={() =>
                        void run("Downloading ZIP…", async () => {
                          const res = await fetch(
                            "/api/v1" + root + "/download",
                            {
                              headers: { "X-Expected-Account-Id": actor },
                              cache: "no-store",
                            },
                          );
                          if (!res.ok)
                            throw new HttpError(
                              res.status,
                              (await res.json().catch(() => null))?.code,
                            );
                          const blob = await res.blob();
                          if (blob.size !== job.size) throw Error();
                          const a = document.createElement("a");
                          a.href = URL.createObjectURL(blob);
                          a.download =
                            "Outline-" +
                            description.scope +
                            "-" +
                            description.exportedAt.slice(0, 10) +
                            ".zip";
                          a.click();
                          setTimeout(() => URL.revokeObjectURL(a.href), 60000);
                        })
                      }
                    >
                      Download ZIP · {size(job.size!)}
                    </button>
                  </>
                ) : (
                  <>
                    {job.repeat && (
                      <p className="note">
                        This ZIP was restored before. Proceeding will create
                        independent copies. Review earlier receipts in Recent
                        activity.
                      </p>
                    )}
                    <Restore
                      me={me}
                      job={job}
                      plan={plan}
                      intent={{ ...intent, workspace, item }}
                      review={review}
                      confirm={confirmPlan}
                      edit={() => preview(undefined)}
                    />
                  </>
                )}
              </>
            )}
            <div className="actions">
              {job && !finished && (
                <button onClick={cancel}>
                  {job?.status === "failed"
                    ? "Dismiss"
                    : job?.kind === "export" && job.status === "ready"
                      ? "Remove prepared ZIP"
                      : "Cancel transfer"}
                </button>
              )}
              {(finished || job?.status === "failed" || (!job && error)) && (
                <button onClick={() => navigate({ mode: "recent", workspace })}>
                  Recent activity
                </button>
              )}
            </div>
          </>
        )}
      </fieldset>
    </dialog>
  );
}
