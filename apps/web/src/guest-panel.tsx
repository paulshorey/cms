import { workspaceOptions, Picker } from "./picker";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { type Identity, type Receipt, type Snapshot } from "@cms/core/model";
import { rows, summarize } from "@cms/core/portable";
import { channel, type Sync } from "./sync";
import { request, HttpError } from "./http";
import { Tree, Counts } from "./restore";
import { title, treeRows, itemPath } from "./hierarchy";
import { indexTree } from "./tree";
import {
  changeSet,
  Changed,
  pendingSets,
  same,
  portable,
  downloadGuest,
  type Capture,
  type Target,
} from "./guest-store";
import { freeze, merge, repair } from "./guest-merge";

type Action = { set: Capture; close: () => void };
const openModals: HTMLDialogElement[] = [];

export function Modal({
  name,
  close,
  busy = false,
  children,
}: {
  name: string;
  close: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const stateRef = useRef({ busy, close });
  stateRef.current = { busy, close };
  const dismiss = () => {
    if (!stateRef.current.busy) stateRef.current.close();
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    openModals.push(dialog);
    dialog.showModal();
    // Chromium drops focus to document.body when a submit button becomes
    // disabled={busy}, and its CloseWatcher force-closes <dialog> on repeated
    // Escape presses without firing a cancelable `cancel` event. Route Escape
    // strictly to the topmost open modal dialog.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && openModals.at(-1) === dialog) {
        if (dialog.querySelector('.picker-trigger[aria-expanded="true"]'))
          return;
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      const idx = openModals.lastIndexOf(dialog);
      if (idx >= 0) openModals.splice(idx, 1);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  return (
    <dialog
      className="transfer"
      aria-label={name}
      aria-busy={busy || undefined}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (openModals.at(-1) === ref.current) dismiss();
      }}
      onClose={() => {
        const dialog = ref.current;
        if (
          dialog &&
          openModals.includes(dialog) &&
          dialog.isConnected &&
          !dialog.open
        ) {
          dialog.showModal();
        }
      }}
    >
      <div className="line">
        <h1>{name}</h1>
        <button type="button" disabled={busy} onClick={dismiss}>
          Close
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function counts(set: Capture) {
  const n = set.data.items.length,
    f = set.data.attachments.length;
  return (
    n +
    (n === 1 ? " item" : " items") +
    ", " +
    f +
    (f === 1 ? " file" : " files")
  );
}
export function Discard({
  set,
  close,
  confirm,
}: Action & { confirm: (set: Capture) => Promise<void> }) {
  const [reviewed, review] = useState(set);
  const [error, report] = useState("");
  const [busy, wait] = useState(false);
  const stale = !same(reviewed, set);
  return (
    <Modal name="Discard anonymous content?" close={close}>
      <p>
        Remove only this browser’s temporary copy of{" "}
        <strong>{counts(set)}</strong>. Your account will stay unchanged. This
        cannot be undone.
      </p>
      {stale && (
        <p role="alert">
          The temporary edits changed. Check the updated counts.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          disabled={busy}
          onClick={() =>
            void downloadGuest(set).catch(() =>
              report("Couldn’t download the backup."),
            )
          }
        >
          Download backup
        </button>
        <button disabled={busy} onClick={close}>
          Cancel
        </button>
        <button
          disabled={busy || !!set.intent}
          onClick={async () => {
            if (stale) {
              review(set);
              return;
            }
            wait(true);
            try {
              await confirm(reviewed);
              close();
            } catch {
              report(
                "Couldn’t discard this revision. Reopen to review your temporary edits.",
              );
            } finally {
              wait(false);
            }
          }}
        >
          {stale ? "Review updated counts" : "Discard permanently"}
        </button>
      </div>
    </Modal>
  );
}

type Choice = { snapshot: Snapshot; shared: boolean };
function Destination({
  me,
  sync,
  set,
  folder,
  close,
  confirm,
}: Action & {
  me: Identity;
  sync: Sync;
  folder: boolean;
  confirm: (target: Target, path: string) => void;
}) {
  const [workspace, choose] = useState(sync.space.id),
    [parent, select] = useState("");
  const [choice, load] = useState<Choice>();
  const [failed, fail] = useState(false),
    [consent, accept] = useState(false);
  const viewer =
    me.workspaces.find((w) => w.id === workspace)?.role === "viewer";
  useEffect(() => {
    let active = true;
    load(undefined);
    select("");
    accept(false);
    fail(false);
    if (!viewer)
      void request<Choice>("/guest/targets/" + workspace, me.accountId)
        .then((r) => {
          if (active) load(r);
        })
        .catch(() => {
          if (active) fail(true);
        });
    return () => {
      active = false;
    };
  }, [workspace, viewer, me.accountId]);
  const snapshot = choice?.snapshot;
  const tree = snapshot && indexTree(snapshot);
  const parents = [snapshot?.name ?? ""];
  let node = tree?.visible.get(parent);
  while (node && tree) {
    parents.splice(1, 0, title(tree, node));
    node = node.parentId ? tree.visible.get(node.parentId) : undefined;
  }
  const path = parents.join(" / ");
  const { forest } = portable(set);
  const ready =
    choice &&
    snapshot &&
    snapshot.id === workspace &&
    !viewer &&
    (!folder || tree?.visible.has(parent));
  return (
    <Modal
      name={folder ? "Add to folder" : "Merge temporary edits"}
      close={close}
    >
      <p>
        Signed in as <strong>{me.username ?? me.accountId}</strong>
      </p>
      {folder && (
        <label>
          Workspace
          <Picker
            label="Workspace"
            value={workspace}
            searchable
            onSelect={choose}
            options={workspaceOptions(me.workspaces, true)}
          />
        </label>
      )}
      {viewer ? (
        <p>Choose a workspace you can edit.</p>
      ) : failed ? (
        <p role="alert">
          Couldn’t verify this workspace. Check your connection or access and
          try again.
        </p>
      ) : !tree ? (
        <p>Checking destination…</p>
      ) : (
        folder && (
          <label>
            Parent item
            <Picker
              label="Parent item"
              searchable
              value={parent}
              onSelect={(id) => {
                select(id);
                accept(false);
              }}
              options={[
                { id: "", label: "Choose a folder or item" },
                ...treeRows(tree).map(({ item, depth }) => ({
                  id: item.id,
                  label:
                    "　".repeat(Math.min(depth, 10)) +
                    (depth ? "└ " : "") +
                    title(tree, item) +
                    " · " +
                    item.id.slice(0, 6),
                })),
              ]}
            />
            {!tree.visible.size && (
              <small>
                No items here yet. Choose another workspace or merge at the
                root.
              </small>
            )}
          </label>
        )
      )}
      {ready && (
        <section className="transfer-block">
          <small>
            {choice.shared ? "Shared workspace" : "Private workspace"} ·{" "}
            {workspace.slice(0, 6)}
          </small>
          <h2>{path}</h2>
          <p>
            These items will follow existing{" "}
            {parent ? "children" : "root items"}. Existing items will stay
            unchanged.
          </p>
          <Counts value={summarize(forest)} />
          <Tree rows={rows(forest[0])} />
          {choice.shared && (
            <label className="check">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => accept(e.target.checked)}
              />
              I understand other workspace members can see these notes and
              files.
            </label>
          )}
        </section>
      )}
      <div className="actions">
        <button onClick={close}>Cancel</button>
        <button
          className="primary"
          disabled={!ready || !!(choice.shared && !consent)}
          onClick={() => {
            if (ready)
              confirm(
                {
                  workspace,
                  parent: parent || null,
                  revision: snapshot.revision,
                  shared: choice.shared,
                },
                path,
              );
          }}
        >
          Confirm merge
        </button>
      </div>
    </Modal>
  );
}

function Review({ set, close }: Action) {
  const [error, report] = useState(""),
    [busy, wait] = useState(false);
  const { forest } = portable(set);
  const nodes = new Map(forest[0].nodes.map((n) => [n.ref, n]));
  return (
    <Modal name="Temporary edits" close={close}>
      <Counts value={summarize(forest)} />
      <div className="transfer-tree">
        {rows(forest[0]).map((r) => {
          const n = nodes.get(r.ref)!;
          return (
            <div key={r.ref} style={{ marginLeft: 16 * r.depth }}>
              <strong>
                {r.depth ? "└ " : ""}
                {r.label}
              </strong>
              {r.hidden && " · Archived"}
              {n.body !== r.label && <p className="preview-body">{n.body}</p>}
              <small>
                {[
                  n.numberValue,
                  n.dateValue,
                  n.taskStatus,
                  n.dueOn,
                  ...n.attachments.map((a) => a.originalName),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </div>
          );
        })}
      </div>
      {error && <p role="alert">{error}</p>}
      <button
        onClick={() =>
          void downloadGuest(set).catch(() =>
            report("Couldn’t download the backup."),
          )
        }
      >
        Download backup
      </button>
      {!set.intent &&
        set.data.attachments.map((f) => (
          <details key={f.id}>
            <summary>{f.originalName} · Replace or remove</summary>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                const file = form.get("file") as File;
                wait(true);
                try {
                  await repair(
                    set,
                    f.id,
                    file.name ? file : undefined,
                    String(form.get("text")),
                  );
                  report("");
                } catch (e) {
                  report(
                    e instanceof Error && e.constructor === Error
                      ? e.message
                      : "Couldn’t save this change. Try again.",
                  );
                } finally {
                  wait(false);
                }
              }}
            >
              <label>
                Replacement file
                <input type="file" name="file" />
              </label>
              <p>
                Leave the replacement empty to remove this file. Optionally add
                text if the item would otherwise be empty.
              </p>
              <label>
                Text for an otherwise empty item
                <input name="text" maxLength={250000} />
              </label>
              <button disabled={busy}>Save file change</button>
            </form>
          </details>
        ))}
    </Modal>
  );
}
type Mode = "root" | "folder" | "discard" | "review";
function issue(e: unknown) {
  if (e instanceof Changed)
    return "Temporary edits changed in another tab. Review the latest copy.";
  if (e instanceof HttpError && e.code === "receipt_unavailable")
    return "Access to the destination was removed. Download a backup and ask the workspace owner to restore access so you can check the receipt.";
  if (e instanceof HttpError && e.code === "job_closed")
    return "This merge attempt closed. Your temporary edits are still here. Choose a destination to start a new merge.";
  if (e instanceof HttpError && [403, 409].includes(e.status))
    return e.code === "already_claimed"
      ? "This temporary workspace has already been merged. Check recent activity."
      : "The destination or access changed. Review the destination again.";
  if (e instanceof HttpError && [413, 415, 422].includes(e.status))
    return "Some content couldn’t be accepted. Open Temporary edits to check or replace files, then try again.";
  return "Couldn’t finish the merge. Check your connection and retry. Your temporary copy is still here.";
}
export function Pending({ me, sync }: { me: Identity; sync: Sync }) {
  const [sets, show] = useState<Capture[]>([]),
    [mode, open] = useState<Mode>();
  const [message, tell] = useState(""),
    [result, done] = useState<Receipt>();
  const [progress, report] = useState("");
  const [runningIntent, trackIntent] = useState<string>();
  const [cancelling, cancel] = useState(false);
  const [set] = sets;
  const running = useRef<AbortController>(undefined);
  const cancellingIntent = useRef<string>(undefined);
  const mounted = useRef(true);
  const actor = me.accountId;
  useEffect(() => {
    mounted.current = true;
    let stamp = 0;
    const refresh = () => {
      const n = ++stamp;
      void pendingSets(actor)
        .then((data) => {
          if (mounted.current && n === stamp) show(data);
        })
        .catch(() =>
          tell(
            "Temporary storage unavailable. Check this browser’s storage settings.",
          ),
        );
    };
    const changed = (e: MessageEvent) => {
      if (e.data.guestChanged) refresh();
    };
    refresh();
    channel.addEventListener("message", changed);
    window.addEventListener("guestChanged", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      mounted.current = false;
      channel.removeEventListener("message", changed);
      window.removeEventListener("guestChanged", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [actor]);
  const revision =
    set &&
    [
      set.id,
      set.data.revision,
      set.intent?.id,
      set.autoMerge ? "auto" : "",
    ].join("/");
  useEffect(() => {
    open(undefined);
    if (set?.intent && !running.current) void run("check");
    else if (set?.autoMerge && !set.intent && !running.current)
      void autoMerge(set);
  }, [revision]);
  async function showReceipt(receipt?: Receipt) {
    if (!receipt) return;
    done(receipt);
    channel.postMessage({
      checkAccess: actor,
      workspaceId: receipt.workspace,
    });
    if (mounted.current && sync.space.id === receipt.workspace)
      await sync.sync(true);
  }
  async function autoMerge(targetSet: Capture) {
    if (running.current) return;
    const clearFlag = () =>
      changeSet(targetSet, { ...targetSet, autoMerge: undefined }).catch(
        () => {},
      );
    if (
      me.transfers === false ||
      me.guestMerge === false ||
      sync.space.role !== "owner"
    ) {
      await clearFlag();
      return;
    }
    const controller = new AbortController();
    running.current = controller;
    report("Merging into " + sync.space.name + "…");
    tell("");
    open(undefined);
    let id: string | undefined;
    try {
      const choice = await request<Choice>(
        "/guest/targets/" + sync.space.id,
        actor,
        undefined,
        controller.signal,
      );
      if (choice.shared || choice.snapshot.id !== sync.space.id) {
        await clearFlag();
        return;
      }
      const source = await freeze(
        targetSet,
        {
          workspace: sync.space.id,
          parent: null,
          revision: choice.snapshot.revision,
          shared: false,
        },
        choice.snapshot.name,
      );
      id = source.intent?.id;
      trackIntent(id);
      await showReceipt(
        await merge(source, "resume", report, controller.signal),
      );
    } catch (e) {
      if (!id) await clearFlag();
      if (
        !(e instanceof Changed) &&
        !controller.signal.aborted &&
        (!id || cancellingIntent.current !== id)
      )
        tell(issue(e));
    } finally {
      running.current = undefined;
      trackIntent(undefined);
      report("");
    }
  }
  async function run(
    action: "resume" | "check" | "cancel",
    target?: Target,
    path?: string,
  ) {
    if (!set || running.current) return;
    const controller = new AbortController();
    running.current = controller;
    report("Checking merge…");
    tell("");
    open(undefined);
    let id = set.intent?.id;
    try {
      const source = target ? await freeze(set, target, path!) : set;
      id = source.intent?.id;
      if (action === "resume") trackIntent(id);
      await showReceipt(await merge(source, action, report, controller.signal));
    } catch (e) {
      if (
        action !== "check" &&
        !controller.signal.aborted &&
        (!id || cancellingIntent.current !== id)
      )
        tell(issue(e));
    } finally {
      running.current = undefined;
      trackIntent(undefined);
      report("");
    }
  }
  const viewer = sync.space.role === "viewer";
  return (
    <>
      {result && (
        <div className="notice">
          Merged {result.summary.items}{" "}
          {result.summary.items === 1 ? "item" : "items"}.{" "}
          <a
            href={
              itemPath(result.workspace) + "/preview#item-" + result.roots[0]
            }
          >
            View imported items
          </a>{" "}
          <button onClick={() => done(undefined)}>Dismiss</button>
        </div>
      )}
      {message && (
        <p role="alert" className="notice">
          {message}
        </p>
      )}
      {set && (
        <>
          <section className="guest-banner" aria-label="Temporary edits">
            <div>
              <button className="count" onClick={() => open("review")}>
                Temporary edits: {counts(set)}
              </button>
              {sets.length > 1 && (
                <small>
                  {" "}
                  · {new Date(set.captured).toLocaleString()} ·{" "}
                  {sets.length - 1} more
                </small>
              )}
              <p>
                {progress
                  ? "Moving your temporary edits into your account."
                  : "You added some content anonymously before signing in. Merge it to your account to avoid losing it."}
              </p>
              {viewer && !set.intent && (
                <small>
                  This workspace is read-only. Choose a folder in a writable
                  workspace.
                </small>
              )}
              {(me.transfers === false || me.guestMerge === false) && (
                <small>
                  Merging is temporarily unavailable. You can still download a
                  backup.
                </small>
              )}
            </div>
            <div className="actions">
              {progress ? (
                <>
                  <strong>{progress}</strong>
                  {runningIntent && set.intent?.id === runningIntent && (
                    <button
                      disabled={cancelling}
                      onClick={async () => {
                        const controller = running.current;
                        cancellingIntent.current = runningIntent;
                        cancel(true);
                        try {
                          const receipt = await merge(set, "cancel", () => {});
                          controller?.abort();
                          await showReceipt(receipt);
                        } catch (e) {
                          if (!(e instanceof Changed)) tell(issue(e));
                        } finally {
                          cancellingIntent.current = undefined;
                          cancel(false);
                        }
                      }}
                    >
                      Cancel merge
                    </button>
                  )}
                </>
              ) : set.intent ? (
                <>
                  <small>Pending merge to {set.intent.path}</small>
                  <button
                    className="primary"
                    onClick={() => void run("resume")}
                  >
                    Resume merge
                  </button>
                  <button onClick={() => void run("cancel")}>
                    Cancel merge
                  </button>
                </>
              ) : (
                <>
                  <button
                    className="primary"
                    disabled={
                      viewer ||
                      me.transfers === false ||
                      me.guestMerge === false
                    }
                    onClick={() => open("root")}
                  >
                    Merge to <strong>{sync.space.name}</strong>
                  </button>
                  <button
                    disabled={me.transfers === false || me.guestMerge === false}
                    onClick={() => open("folder")}
                  >
                    Add to folder
                  </button>
                  <button onClick={() => open("discard")}>
                    Discard anonymous content
                  </button>
                </>
              )}
            </div>
          </section>
          {mode === "review" && (
            <Review set={set} close={() => open(undefined)} />
          )}
          {mode === "discard" && !set.intent && (
            <Discard
              set={set}
              close={() => open(undefined)}
              confirm={async (current) => {
                await changeSet(current);
                tell("");
              }}
            />
          )}
          {(mode === "root" || mode === "folder") && !set.intent && (
            <Destination
              key={revision}
              me={me}
              sync={sync}
              set={set}
              folder={mode === "folder"}
              close={() => open(undefined)}
              confirm={(target, path) => void run("resume", target, path)}
            />
          )}
        </>
      )}
    </>
  );
}
