import { useEffect, useRef, useState } from "react";
import {
  wouldCycle,
  type Item,
  type Fields,
  type HistoryEntry,
} from "@cms/core/model";
import { Attachment } from "./attachment";
import { GroupDialog, type GroupTarget } from "./group-dialog";
import { itemPath, title } from "./hierarchy";
import { uuid, request, digest } from "./http";
import { ItemMenu, type ItemMenuTarget } from "./item-menu";
import { Preview } from "./preview";
import { Sidebar } from "./sidebar";
import { SortMenu, type MenuTarget } from "./sort-menu";
import { captureFile } from "./guest-store";
import type { Sync } from "./sync";
import { ItemActions } from "./transfer-actions";
import { indexTree, apply } from "./tree";
import { useSidebarWidth } from "./use-sidebar-width";

export type ViewMode = "item" | "preview";

function currentItemFromLocation(mode: ViewMode) {
  if (mode === "preview") {
    return location.hash.startsWith("#item-")
      ? location.hash.slice("#item-".length)
      : undefined;
  }
  return location.pathname.split("/")[4] || undefined;
}

function Recovery({ sync }: { sync: Sync }) {
  const p = sync.meta.problem!,
    c = sync.meta.queue[0].command;
  const isBatch = (p.batch ?? 0) > 1;
  const text = !isBatch && c.op === "setText";
  const mine = isBatch
    ? JSON.stringify(
        sync.meta.queue.slice(0, p.batch).map((e) => ({
          op: e.command.op,
          itemId: e.command.itemId,
          data: e.command.data,
        })),
      )
    : text
      ? p.current
        ? (sync.view?.items.find((i) => i.id === c.itemId)?.body ?? c.data.body)
        : c.data.body
      : JSON.stringify(c.data);
  const [combined, edit] = useState(mine);
  const [copyError, setCopyError] = useState(false);
  return (
    <section className="notice">
      <h2>
        {isBatch
          ? `Review grouped change (${p.batch} items) · ${p.reason.replaceAll("_", " ")}`
          : `Review ${c.op} · ${p.reason.replaceAll("_", " ")}`}
      </h2>
      {isBatch && (
        <p>
          None of the {p.batch} grouped changes were saved. Cancel this
          operation, sync and try again. Later drafts are still queued.
        </p>
      )}
      {!isBatch &&
        ["sorting_changed", "position_changed", "automatic_order"].includes(
          p.reason,
        ) && (
          <p>
            The list or its sorting changed. Cancel this operation, sync and
            review the list again. Later drafts are still queued.
          </p>
        )}
      {p.reason === "position_exhausted" && (
        <p>
          Cancel this operation and choose a wider gap, or move one of the
          neighboring items to open the gap.
        </p>
      )}
      {p.reason === "content_required" && (
        <p>Add another piece of content before clearing the last one.</p>
      )}
      {p.reason === "creation_cancelled" && (
        <p>The item was never saved. Copy this edit before discarding it.</p>
      )}
      <div className="compare">
        <label>
          Mine
          <textarea aria-label="Mine" readOnly value={mine} />
        </label>
        {p.current && (
          <label>
            Current
            <textarea
              aria-label="Current"
              readOnly
              value={
                text
                  ? p.current.body
                  : JSON.stringify(p.current, (key, value) =>
                      key === "sortDate" ? undefined : value,
                    )
              }
            />
          </label>
        )}
      </div>
      {text && p.current && (
        <label>
          Edit a combined copy
          <textarea
            aria-label="Edit a combined copy"
            value={combined}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
      )}
      <div className="line">
        <button
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(mine);
              setCopyError(false);
            } catch {
              setCopyError(true);
            }
          }}
        >
          Copy mine
        </button>
        <button onClick={() => void sync.resolve(false)}>
          {p.current && !isBatch ? "Use current" : "Cancel operation"}
        </button>
        {p.current && !isBatch && (
          <button onClick={() => void sync.resolve(true, mine)}>
            Keep mine
          </button>
        )}
        {p.current && !isBatch && text && (
          <button onClick={() => void sync.resolve(true, combined)}>
            Save combined copy
          </button>
        )}
        {p.reason === "reselect_file" && (
          <label>
            Reselect original file
            <input
              type="file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void sync.reselect(f);
              }}
            />
          </label>
        )}
      </div>
      {copyError && <p role="alert">Select and copy Mine manually.</p>}
    </section>
  );
}

function Versions({
  sync,
  item,
  close,
}: {
  sync: Sync;
  item: Item;
  close: () => void;
}) {
  const [rows, set] = useState<HistoryEntry[]>([]),
    [error, fail] = useState(false);
  async function load(before = "") {
    try {
      const page = await request<HistoryEntry[]>(
        sync.path +
          "/items/" +
          item.id +
          "/history" +
          (before ? "?beforeVersion=" + before : ""),
        sync.account,
      );
      set((prev) => [...prev, ...page]);
    } catch {
      fail(true);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  return (
    <section>
      <button onClick={close}>Close history</button>
      {error && <p>History unavailable</p>}
      {rows.map((r) => (
        <article key={r.version}>
          <small>
            v{r.version} · {r.action} ·{" "}
            {new Date(r.recordedAt).toLocaleString()} · {r.actorId}
            {r.apiKeyName ? ` · via ${r.apiKeyName}` : ""}
          </small>
          <p>{r.preview}</p>
          <button
            disabled={r.version === item.version || !sync.connected}
            onClick={() => {
              sync.enqueue({
                op: "restoreText",
                itemId: item.id,
                data: { fromVersion: r.version },
              });
              close();
            }}
          >
            Restore text v{r.version}
          </button>
        </article>
      ))}
      {!!rows.length && rows.length % 25 === 0 && (
        <button onClick={() => void load(rows.at(-1)?.version)}>Older</button>
      )}
    </section>
  );
}

export function Outline({
  sync,
  mode,
  onChangeMode,
}: {
  sync: Sync;
  mode: ViewMode;
  onChangeMode: (next: ViewMode, selectedId?: string) => void;
}) {
  const [id, select] = useState<string | undefined>(() =>
    currentItemFromLocation(mode),
  );
  const [draft, setDraft] = useState<{
    id: string;
    parentId: string | null;
    body: string;
    previousId?: string;
  }>();
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [branchRoot, setBranchRoot] = useState<string>();
  const [search, filter] = useState("");
  const [picker, pick] = useState<"move" | "link">();
  const [term, query] = useState("");
  const [resolveRef, resolve] = useState<string>();
  const [groupTarget, setGroupTarget] = useState<{
    target: GroupTarget;
    clear?: () => void;
  }>();
  const [itemMenu, setItemMenu] = useState<ItemMenuTarget>();
  const [sortMenu, setSortMenu] = useState<MenuTarget>();
  const [editingSidebarId, setEditingSidebarId] = useState<string>();
  const [armedSidebarId, setArmedSidebarId] = useState<string>();
  const [editingPreviewIds, setEditingPreviewIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [moveNotice, setMoveNotice] = useState("");
  const [showHistory, history] = useState(false);
  const [error, report] = useState("");
  const [number, setNumber] = useState<string>();
  const [selected, file] = useState<File>();
  const [uploading, upload] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const focus = useRef(false);
  const layoutRef = useRef<HTMLDivElement>(null);
  const {
    width: sidebarWidth,
    resizing,
    handleProps,
  } = useSidebarWidth(layoutRef);

  const snapshot = sync.view!;
  const tree = indexTree(
    draft
      ? apply(snapshot, {
          op: "draft",
          itemId: draft.id,
          data: { parentId: draft.parentId, body: draft.body },
        })
      : snapshot,
  );
  const { visible, children, files, outgoing, incoming } = tree;
  const item = id ? visible.get(id) : undefined;
  const name = (i: Item) => title(tree, i);

  function path(i: Item) {
    const parts = [name(i)];
    let p = i.parentId;
    while (p) {
      const parent = visible.get(p);
      if (!parent) break;
      parts.unshift(name(parent));
      p = parent.parentId;
    }
    return parts.join(" / ");
  }

  function isWithinBranch(itemId: string, rootId: string) {
    let cursor: string | null = itemId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      if (cursor === rootId) return true;
      seen.add(cursor);
      cursor = visible.get(cursor)?.parentId ?? null;
    }
    return false;
  }

  const editing = sync.editable && !uploading;
  const started = useRef(false);
  useEffect(() => {
    if (sync.guest && editing && !started.current) {
      started.current = true;
      if (mode === "item" && (!id || !visible.has(id))) add(null);
    }
  }, [editing, mode]);
  useEffect(() => {
    if (sync.editable) return;
    setEditingSidebarId(undefined);
    setArmedSidebarId(undefined);
    setEditingPreviewIds((prev) => (prev.size ? new Set() : prev));
    if (draft && !draft.body.trim()) discardBlankDraft(draft.id);
  }, [sync.editable]);

  useEffect(() => {
    const onPopState = () => {
      const nextMode: ViewMode = location.pathname.endsWith("/preview")
        ? "preview"
        : "item";
      setEditingSidebarId(undefined);
      setArmedSidebarId(undefined);
      select(currentItemFromLocation(nextMode));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const connected = sync.connected && !uploading;
  const fresh = !!draft && id === draft.id;

  function reveal(i?: Pick<Item, "parentId">) {
    const ancestors: string[] = [];
    while (i?.parentId) {
      ancestors.push(i.parentId);
      i = visible.get(i.parentId);
    }
    if (ancestors.length)
      setCollapsed((prev) => {
        if (!ancestors.some((k) => prev.has(k))) return prev;
        const next = new Set(prev);
        for (const k of ancestors) next.delete(k);
        return next;
      });
  }

  function expandParent(parentId: string | null) {
    if (!parentId) return;
    const parent = visible.get(parentId);
    reveal(parent);
    setCollapsed((prev) => {
      if (!prev.has(parentId)) return prev;
      const next = new Set(prev);
      next.delete(parentId);
      return next;
    });
  }

  useEffect(() => {
    reveal(item);
  }, [item?.id]);

  useEffect(() => {
    if (focus.current && mode === "item" && item) {
      editor.current?.focus();
      focus.current = false;
    }
  }, [id, item?.id, mode]);

  useEffect(() => {
    if (mode !== "preview" || !id) return;
    requestAnimationFrame(() => {
      document
        .getElementById("item-" + id)
        ?.scrollIntoView({ block: "nearest" });
    });
  }, [mode]);

  function replaceUrl(target?: string, view: ViewMode = mode) {
    window.history.replaceState(
      null,
      "",
      view === "preview"
        ? itemPath(sync.space.id) +
            "/preview" +
            (target ? "#item-" + target : "")
        : itemPath(sync.space.id, target),
    );
  }

  function go(target?: string, blank?: typeof draft, view: ViewMode = mode) {
    if (sync.failed) return;
    setDraft(blank);
    select(target);
    setEditingSidebarId(undefined);
    setArmedSidebarId(undefined);
    pick(undefined);
    history(false);
    setNumber(undefined);
    file(undefined);
    report("");
    if (target && !blank) reveal(visible.get(target));
    replaceUrl(target, view);
  }

  function selectFromSidebar(targetId: string) {
    if (sync.failed) return;
    if (draft && draft.id !== targetId) setDraft(undefined);
    select(targetId);
    pick(undefined);
    history(false);
    setNumber(undefined);
    file(undefined);
    report("");
    reveal(visible.get(targetId));
    filter("");
    if (mode === "preview") {
      if (branchRoot && !isWithinBranch(targetId, branchRoot)) {
        setBranchRoot(undefined);
      }
      replaceUrl(targetId, "preview");
      requestAnimationFrame(() => {
        document
          .getElementById("item-" + targetId)
          ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    } else {
      replaceUrl(targetId, "item");
    }
  }

  function add(parentId: string | null, inlineSidebar = false) {
    if (!editing) return;
    const previousId =
      id && id !== draft?.id && visible.has(id)
        ? id
        : parentId && visible.has(parentId)
          ? parentId
          : undefined;
    const blank = { id: uuid(), parentId, body: "", previousId };
    filter("");
    if (parentId) expandParent(parentId);
    if (branchRoot && (!parentId || !isWithinBranch(parentId, branchRoot))) {
      setBranchRoot(undefined);
    }
    if (inlineSidebar) {
      focus.current = false;
      go(blank.id, blank);
      setArmedSidebarId(blank.id);
      setEditingSidebarId(blank.id);
      return;
    }
    if (mode === "preview") {
      focus.current = false;
      go(blank.id, blank, "preview");
      setArmedSidebarId(blank.id);
      setEditingPreviewIds((prev) => new Set(prev).add(blank.id));
      requestAnimationFrame(() => {
        document
          .getElementById("item-" + blank.id)
          ?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    focus.current = true;
    go(blank.id, blank, "item");
  }

  function discardBlankDraft(draftItemId: string): string | undefined {
    if (!draft || draft.id !== draftItemId || draft.body.trim()) return;
    const fallback =
      draft.previousId && visible.has(draft.previousId)
        ? draft.previousId
        : draft.parentId && visible.has(draft.parentId)
          ? draft.parentId
          : undefined;
    setDraft(undefined);
    setEditingPreviewIds((prev) => {
      if (!prev.has(draftItemId)) return prev;
      const next = new Set(prev);
      next.delete(draftItemId);
      return next;
    });
    if (id === draftItemId) {
      select(fallback);
      setArmedSidebarId(undefined);
      replaceUrl(fallback, mode);
    }
    return fallback;
  }

  function editText(row: Item, body: string) {
    if (draft?.id === row.id) {
      if (!body.trim()) {
        setDraft({ ...draft, body });
        return;
      }
      if (
        sync.enqueue({
          op: "create",
          itemId: row.id,
          data: { body, parentId: row.parentId },
        })
      )
        setDraft(undefined);
    } else sync.enqueue({ op: "setText", itemId: row.id, data: { body } });
  }

  function startPreviewEdit(itemId: string) {
    if (!editing) return;
    setEditingSidebarId(undefined);
    setArmedSidebarId(itemId);
    select(itemId);
    replaceUrl(itemId, "preview");
    setEditingPreviewIds((prev) => {
      if (prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.add(itemId);
      return next;
    });
  }

  function savePreviewEdit(itemId: string) {
    setEditingPreviewIds((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });
    if (draft?.id === itemId && !draft.body.trim()) {
      discardBlankDraft(itemId);
      return;
    }
    if (sync.meta.queue.length && sync.online) void sync.sync();
  }

  async function attach(selectedFile: File) {
    if (!item || !sync.connected) return;
    if (sync.guest && selectedFile.size > 10 * 1024 ** 2) {
      report("Choose a file up to 10 MiB.");
      return;
    }
    if (selectedFile.size > 25 * 1024 * 1024) {
      report("Choose a file up to 25 MiB.");
      return;
    }
    sync.protectedChange = true;
    if (sync.guest) sync.draw();
    upload(true);
    try {
      if (sync.guest && navigator.storage?.estimate) {
        const space = await navigator.storage.estimate().catch(() => undefined);
        if (
          space?.quota &&
          space.usage !== undefined &&
          space.quota - space.usage < selectedFile.size
        ) {
          report(
            "There may be too little space for this file. Free browser storage and retry.",
          );
          return;
        }
      }
      const captured = sync.guest
        ? await captureFile(selectedFile)
        : selectedFile;
      const checksum = await digest(captured);
      const ok = sync.enqueue(
        {
          op: "upload",
          itemId: item.id,
          data: {
            ...(fresh ? { parentId: item.parentId } : {}),
            originalName: selectedFile.name,
            byteSize: String(selectedFile.size),
            mediaType: selectedFile.type,
            digest: checksum,
          },
        },
        captured,
      );
      if (ok) {
        setDraft((prev) => (prev?.id === item.id ? undefined : prev));
        file(undefined);
        report("");
      } else
        report(
          sync.guest ? sync.message : "Reconnect and choose Upload again.",
        );
    } catch {
      report("File could not be read.");
    } finally {
      sync.protectedChange = false;
      if (sync.guest) sync.draw();
      upload(false);
    }
  }

  function fields(data: Fields) {
    if (!item) return;
    if (fresh) {
      if (!Object.values(data).some((v) => v != null)) return;
      if (
        sync.enqueue({
          op: "create",
          itemId: item.id,
          data: { parentId: item.parentId, ...data },
        })
      )
        setDraft(undefined);
    } else sync.enqueue({ op: "setFields", itemId: item.id, data });
  }

  function linkItem(sourceId: string, targetId: string, present = true) {
    const source = visible.get(sourceId);
    if (!source) return;
    if (draft?.id === sourceId) {
      if (
        sync.enqueue({
          op: "create",
          itemId: sourceId,
          data: { parentId: source.parentId, targetId },
        })
      )
        setDraft(undefined);
    } else {
      sync.enqueue({
        op: "setLink",
        itemId: sourceId,
        data: { targetId, present },
      });
    }
    pick(undefined);
  }

  function moveItem(sourceId: string, parentId: string | null) {
    if (sync.enqueue({ op: "move", itemId: sourceId, data: { parentId } })) {
      expandParent(parentId);
      pick(undefined);
    }
  }

  function archiveItem(targetId: string) {
    if (!connected) return;
    sync.enqueue({
      op: "setArchived",
      itemId: targetId,
      data: { archived: true },
    });
    setEditingSidebarId((prev) => (prev === targetId ? undefined : prev));
    setArmedSidebarId((prev) => (prev === targetId ? undefined : prev));
    setEditingPreviewIds((prev) => {
      if (!prev.has(targetId)) return prev;
      const next = new Set(prev);
      next.delete(targetId);
      return next;
    });
    if (branchRoot === targetId) setBranchRoot(undefined);
    if (id === targetId) go(undefined);
  }

  function focusBranch(targetId?: string) {
    setBranchRoot(targetId);
    setEditingSidebarId(undefined);
    if (targetId) {
      expandParent(targetId);
      select(targetId);
      setArmedSidebarId(targetId);
      replaceUrl(targetId, mode);
    }
  }

  const pendingArchive = sync.meta.queue.find(
    (e) => e.command.op === "setArchived" && e.command.data.archived,
  );
  const undo = pendingArchive
    ? { id: pendingArchive.command.itemId, version: "0" }
    : sync.meta.undo;
  const restoring = sync.meta.queue.some(
    (e) => e.command.itemId === id && e.command.op === "restoreText",
  );
  const menuRestoring = itemMenu
    ? sync.meta.queue.some(
        (e) =>
          e.command.itemId === itemMenu.id && e.command.op === "restoreText",
      )
    : false;

  return (
    <>
      {sync.meta.held && (
        <div className="notice">
          Edits paused after an access change.{" "}
          {sync.space.role !== "viewer" && (
            <button
              disabled={!sync.online || !sync.hasEditControl}
              onClick={() => void sync.resume()}
            >
              Resume pending edits
            </button>
          )}
        </div>
      )}
      {sync.meta.problem && sync.hasEditControl && (
        <Recovery key={sync.meta.queue[0].command.mutationId} sync={sync} />
      )}
      {undo && (
        <div className="notice">
          Branch archived{" "}
          <button
            disabled={
              !connected ||
              sync.meta.queue.some(
                (e) =>
                  e.command.op === "setArchived" && !e.command.data.archived,
              )
            }
            onClick={() => {
              sync.enqueue(
                {
                  op: "setArchived",
                  itemId: undo.id,
                  data: { archived: false },
                },
                undefined,
                undo.version,
              );
              go(undo.id);
            }}
          >
            Undo
          </button>
        </div>
      )}
      <div
        ref={layoutRef}
        className="layout"
        style={{
          ["--sidebar-width" as string]: `${sidebarWidth}px`,
        }}
      >
        <Sidebar
          sync={sync}
          tree={tree}
          activeId={id}
          draftId={draft?.id}
          branchRoot={branchRoot}
          collapsed={collapsed}
          setCollapsed={setCollapsed}
          search={search}
          setSearch={filter}
          editing={editing}
          editingSidebarId={editingSidebarId}
          setEditingSidebarId={setEditingSidebarId}
          armedSidebarId={armedSidebarId}
          setArmedSidebarId={setArmedSidebarId}
          onSelectItem={selectFromSidebar}
          onAdd={add}
          onEditText={editText}
          onDiscardBlankDraft={discardBlankDraft}
          onOpenItemMenu={(target) => {
            setSortMenu(undefined);
            setItemMenu(target);
          }}
          onOpenSortMenu={(target) => {
            setItemMenu(undefined);
            setSortMenu(target);
          }}
          onGroupSelected={(itemIds, clear) =>
            setGroupTarget({
              target: { kind: "selected", itemIds },
              clear,
            })
          }
          onFocusBranch={focusBranch}
          onExpandParent={expandParent}
          moveNotice={moveNotice}
          onReportMove={setMoveNotice}
        />
        <button
          type="button"
          className="resize-handle"
          data-resizing={resizing ? "true" : undefined}
          aria-label="Resize sidebar"
          title="Drag or use arrow keys to resize sidebar (Home to reset)"
          {...handleProps}
        />
        {mode === "preview" ? (
          <Preview
            sync={sync}
            tree={tree}
            activeId={id}
            draftId={draft?.id}
            branchRoot={branchRoot}
            editing={editing}
            editingPreviewIds={editingPreviewIds}
            onStartEdit={startPreviewEdit}
            onEditText={editText}
            onSaveEdit={savePreviewEdit}
            onAdd={(parentId) => add(parentId, false)}
            onOpenMenu={(target) => {
              setSortMenu(undefined);
              setItemMenu(target);
            }}
            onSelectItem={(targetId) => {
              setEditingSidebarId(undefined);
              setArmedSidebarId(undefined);
              selectFromSidebar(targetId);
            }}
          />
        ) : (
          <main>
            {!item ? (
              <div className="empty">
                <h1>{id ? "Item unavailable" : "What’s on your mind?"}</h1>
                <p>
                  {id
                    ? "Choose a visible item or sync again."
                    : "Start with a note, a date, a task, or a file."}
                </p>
                <button
                  className="primary"
                  disabled={!editing}
                  onClick={() => add(null)}
                >
                  Create an item
                </button>
              </div>
            ) : (
              <section key={item.id}>
                <div className="line">
                  <small>
                    {item.parentId && visible.has(item.parentId)
                      ? path(visible.get(item.parentId)!)
                      : sync.space.name}{" "}
                    / {fresh ? "New item" : name(item)}
                  </small>
                  {!fresh && (
                    <button
                      disabled={!connected || restoring}
                      onClick={() => archiveItem(item.id)}
                    >
                      Archive
                    </button>
                  )}
                </div>
                <textarea
                  ref={editor}
                  className="body"
                  placeholder="Write something…"
                  aria-label="Text"
                  value={item.body}
                  onPaste={(e) => {
                    const image = e.clipboardData.files[0];
                    if (
                      sync.guest &&
                      connected &&
                      image?.type.startsWith("image/")
                    ) {
                      e.preventDefault();
                      void attach(image);
                    }
                  }}
                  maxLength={250000}
                  readOnly={!sync.editable || restoring || (fresh && uploading)}
                  disabled={
                    !sync.guest &&
                    (!sync.editable || restoring || (fresh && uploading))
                  }
                  onChange={(e) => editText(item, e.target.value)}
                  onBlur={() => {
                    if (sync.meta.queue.length && sync.online) void sync.sync();
                  }}
                  onKeyDown={(e) => {
                    if (
                      !fresh &&
                      e.key === "Enter" &&
                      (e.metaKey || e.ctrlKey)
                    ) {
                      e.preventDefault();
                      add(e.shiftKey ? item.id : item.parentId);
                    }
                  }}
                />
                {sync.failed && (
                  <button
                    onClick={() =>
                      void navigator.clipboard.writeText(item.body)
                    }
                  >
                    Copy text
                  </button>
                )}
                <div className="actions">
                  <button
                    disabled={!editing || fresh}
                    onClick={() => add(item.id)}
                  >
                    + Child
                  </button>
                  <button
                    disabled={!editing}
                    onClick={() => add(item.parentId)}
                  >
                    + Sibling
                  </button>
                  <button
                    disabled={!editing || fresh}
                    onClick={() => {
                      pick("move");
                      query("");
                    }}
                  >
                    Move under
                  </button>
                  <button
                    disabled={!editing}
                    onClick={() => {
                      pick("link");
                      query("");
                    }}
                  >
                    Link to
                  </button>
                  {!sync.guest && (
                    <button
                      disabled={!connected || fresh || item.version === "0"}
                      onClick={() => history(!showHistory)}
                    >
                      History
                    </button>
                  )}
                  {!fresh && <ItemActions id={item.id} />}
                </div>
                {picker && (
                  <div
                    className="picker"
                    onKeyDown={(e) => {
                      if (e.key === "Escape") pick(undefined);
                    }}
                  >
                    <div className="line">
                      <input
                        autoFocus
                        placeholder="Find an item"
                        value={term}
                        onChange={(e) => query(e.target.value)}
                      />
                      <button onClick={() => pick(undefined)}>Close</button>
                    </div>
                    {picker === "move" ? (
                      <button onClick={() => moveItem(item.id, null)}>
                        Workspace root
                      </button>
                    ) : (
                      term.trim() && (
                        <button
                          onClick={() => {
                            const target = uuid();
                            if (
                              sync.enqueue({
                                op: "create",
                                itemId: target,
                                data: {
                                  body: term.trim(),
                                  parentId: item.parentId,
                                },
                              })
                            ) {
                              linkItem(item.id, target);
                            }
                          }}
                        >
                          Create and link “{term}”
                        </button>
                      )
                    )}
                    {Array.from(visible.values())
                      .filter(
                        (i) =>
                          i.id !== id &&
                          (picker === "link"
                            ? !outgoing.get(item.id)?.includes(i.id)
                            : !wouldCycle(visible, item.id, i.id)) &&
                          path(i).toLowerCase().includes(term.toLowerCase()),
                      )
                      .map((i) => (
                        <button
                          key={i.id}
                          onClick={() =>
                            picker === "move"
                              ? moveItem(item.id, i.id)
                              : linkItem(item.id, i.id)
                          }
                        >
                          {path(i)}
                        </button>
                      ))}
                  </div>
                )}
                {showHistory && connected && (
                  <Versions
                    sync={sync}
                    item={item}
                    close={() => history(false)}
                  />
                )}
                <h3>Details</h3>
                {!connected && (
                  <small>
                    Connect with edit access to change details or files.
                  </small>
                )}
                <fieldset disabled={!connected}>
                  <label>
                    Number
                    <input
                      inputMode="decimal"
                      placeholder="0.00"
                      value={number ?? item.numberValue ?? ""}
                      onChange={(e) => setNumber(e.target.value)}
                      onBlur={() => {
                        if (number === undefined) return;
                        if (
                          number &&
                          !/^-?\d{1,200}(\.\d{1,200})?$/.test(number)
                        ) {
                          report("Enter a decimal such as 0.50");
                          return;
                        }
                        fields({ numberValue: number || null });
                        setNumber(undefined);
                        report("");
                      }}
                    />
                  </label>
                  <label>
                    Date
                    <input
                      type="date"
                      value={item.dateValue ?? ""}
                      onChange={(e) =>
                        fields({ dateValue: e.target.value || null })
                      }
                    />
                  </label>
                  <label>
                    Task
                    <select
                      value={item.taskStatus ?? ""}
                      onChange={(e) =>
                        fields({
                          taskStatus: (e.target.value ||
                            null) as Fields["taskStatus"],
                        })
                      }
                    >
                      <option value="">No task</option>
                      <option value="open">Open</option>
                      <option value="done">Done</option>
                    </select>
                  </label>
                  <label>
                    Due
                    <input
                      type="date"
                      value={item.dueOn ?? ""}
                      onChange={(e) =>
                        fields({ dueOn: e.target.value || null })
                      }
                    />
                  </label>
                </fieldset>
                <label className="check">
                  <input
                    type="checkbox"
                    disabled={!connected}
                    checked={item.taskStatus === "done"}
                    onChange={(e) =>
                      fields({ taskStatus: e.target.checked ? "done" : "open" })
                    }
                  />{" "}
                  Completed{" "}
                  {item.completedAt &&
                    new Date(item.completedAt).toLocaleString()}
                </label>
                <h3>Files</h3>
                {sync.guest && (
                  <small>
                    Saved in this browser · 10 MiB per file · 50 MiB total
                  </small>
                )}
                <div className="line">
                  <input
                    aria-label="Choose file"
                    disabled={!connected}
                    type="file"
                    onChange={(e) => file(e.target.files?.[0])}
                  />
                  <button
                    disabled={!connected || !selected}
                    onClick={() => {
                      if (selected) void attach(selected);
                    }}
                  >
                    Upload
                  </button>
                </div>
                {error && <p role="alert">{error}</p>}
                {files.get(item.id)?.map((f) => (
                  <div className="line" key={f.id}>
                    <Attachment sync={sync} file={f} />
                    <button
                      disabled={!connected}
                      onClick={() =>
                        sync.enqueue({
                          op: "removeAttachment",
                          itemId: item.id,
                          data: { attachmentId: f.id },
                        })
                      }
                    >
                      Remove
                    </button>
                  </div>
                ))}
                <h3>Children</h3>
                <div className="actions">
                  {children.get(item.id)?.map((i) => (
                    <button key={i.id} onClick={() => go(i.id)}>
                      {name(i)}
                    </button>
                  ))}
                  <button
                    disabled={!editing || fresh}
                    onClick={() => add(item.id)}
                  >
                    + Add child
                  </button>
                  <button
                    type="button"
                    disabled={
                      !editing ||
                      fresh ||
                      !(children.get(item.id) ?? []).some(
                        (i) => i.id !== draft?.id,
                      )
                    }
                    onClick={() =>
                      setGroupTarget({
                        target: { kind: "children", parentId: item.id },
                      })
                    }
                  >
                    Move children into new item…
                  </button>
                </div>
                <h3>Links</h3>
                {item.unresolved?.map((ref) => (
                  <div key={ref} className="line">
                    <span>Outside this backup</span>
                    {resolveRef === ref ? (
                      <select
                        aria-label="Resolve outside link"
                        value=""
                        disabled={!connected}
                        onChange={(e) => {
                          if (e.target.value)
                            sync.enqueue({
                              op: "resolveLink",
                              itemId: item.id,
                              data: {
                                referenceId: ref,
                                targetId: e.target.value,
                              },
                            });
                        }}
                      >
                        <option value="">Link to an item…</option>
                        {[...visible.values()]
                          .filter((n) => n.id !== item.id)
                          .map((n) => (
                            <option key={n.id} value={n.id}>
                              {path(n)}
                            </option>
                          ))}
                      </select>
                    ) : (
                      <button
                        disabled={!connected}
                        onClick={() => resolve(ref)}
                      >
                        Resolve
                      </button>
                    )}
                    <button
                      disabled={!connected}
                      onClick={() =>
                        sync.enqueue({
                          op: "resolveLink",
                          itemId: item.id,
                          data: { referenceId: ref, targetId: null },
                        })
                      }
                    >
                      Remove reference
                    </button>
                  </div>
                ))}

                {outgoing.get(item.id)?.map((k) => (
                  <div className="line" key={k}>
                    <button onClick={() => go(k)}>
                      {name(visible.get(k)!)}
                    </button>
                    <button
                      disabled={!editing}
                      onClick={() => linkItem(item.id, k, false)}
                    >
                      Unlink
                    </button>
                  </div>
                )) ??
                  (!item.unresolved?.length && (
                    <small>No outgoing links</small>
                  ))}
                <h3>Linked from</h3>
                {incoming.get(item.id)?.map((k) => (
                  <button key={k} onClick={() => go(k)}>
                    {name(visible.get(k)!)}
                  </button>
                )) ?? <small>No backlinks</small>}
              </section>
            )}
          </main>
        )}
      </div>
      {itemMenu && (
        <ItemMenu
          key={itemMenu.id + ":" + itemMenu.source}
          target={itemMenu}
          tree={tree}
          sync={sync}
          editing={editing}
          connected={connected}
          restoring={menuRestoring}
          draftId={draft?.id}
          branchRoot={branchRoot}
          onClose={() => setItemMenu(undefined)}
          onAddChild={(parentId) => add(parentId, false)}
          onAddSibling={(targetItem) => add(targetItem.parentId, false)}
          onMove={moveItem}
          onLink={(sourceId, targetId) => linkItem(sourceId, targetId, true)}
          onWrapChildren={(parentId) =>
            setGroupTarget({ target: { kind: "children", parentId } })
          }
          onFocusBranch={focusBranch}
          onOpenItem={(targetId) => {
            onChangeMode("item", targetId);
            go(targetId, undefined, "item");
          }}
          onArchive={archiveItem}
        />
      )}
      {sortMenu && (
        <SortMenu
          key={sortMenu.id ?? "root"}
          target={sortMenu}
          tree={tree}
          sync={sync}
          draftId={draft?.id}
          close={() => setSortMenu(undefined)}
          onWrapChildren={(parentId) =>
            setGroupTarget({ target: { kind: "children", parentId } })
          }
        />
      )}
      {groupTarget && (
        <GroupDialog
          target={groupTarget.target}
          tree={tree}
          sync={sync}
          draftId={draft?.id}
          close={() => setGroupTarget(undefined)}
          onSuccess={({ name: groupName, count }) => {
            groupTarget.clear?.();
            if (groupTarget.target.kind === "children") {
              expandParent(groupTarget.target.parentId);
            }
            setMoveNotice(
              `Moved ${count} ${count === 1 ? "item" : "items"} into “${groupName}”.`,
            );
          }}
        />
      )}
    </>
  );
}
