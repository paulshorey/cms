import { useEffect, useRef, useState } from "react";
import {
  wouldCycle,
  type Item,
  type Fields,
  type HistoryEntry,
} from "@cms/core/model";
import { Attachment } from "./attachment";
import { ItemActions } from "./transfer-actions";
import { GroupDialog } from "./group-dialog";
import { TextTree } from "./text-tree";
import { itemPath, title, treeRows } from "./hierarchy";
import { indexTree, apply } from "./tree";
import { uuid, request, digest } from "./http";
import { captureFile } from "./guest-store";
import type { Sync } from "./sync";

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
export function Outline({ sync, textMode }: { sync: Sync; textMode: boolean }) {
  const [id, select] = useState<string | undefined>(
    location.pathname.split("/")[4],
  );
  const [draft, setDraft] = useState<{
    id: string;
    parentId: string | null;
    body: string;
  }>();
  const [collapsed, collapse] = useState(new Set<string>());
  const nav = useRef<HTMLElement>(null);
  const [scroll, setScroll] = useState(0);
  const [search, filter] = useState(""),
    [picker, pick] = useState<"move" | "link">(),
    [term, query] = useState("");
  const [resolveRef, resolve] = useState<string>();
  const [wrapParent, setWrapParent] = useState<string>();
  const [showHistory, history] = useState(false),
    [error, report] = useState("");
  const [number, setNumber] = useState<string>(),
    [selected, file] = useState<File>();
  const [uploading, upload] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const focus = useRef(false);
  const snapshot = sync.view!;
  const tree = indexTree(
    draft
      ? apply(snapshot, { op: "draft", itemId: draft.id, data: draft })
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
  const editing = sync.editable && !uploading;
  const started = useRef(false);
  useEffect(() => {
    if (sync.guest && editing && !started.current) {
      started.current = true;
      if (!textMode && (!id || !visible.has(id))) add(null);
    }
  }, [editing]);
  const connected = sync.connected && !uploading;
  const fresh = !!draft && id === draft.id;
  function reveal(i?: Pick<Item, "parentId">) {
    const ancestors: string[] = [];
    while (i?.parentId) {
      ancestors.push(i.parentId);
      i = visible.get(i.parentId);
    }
    if (ancestors.length)
      collapse((prev) => {
        if (!ancestors.some((k) => prev.has(k))) return prev;
        const next = new Set(prev);
        for (const k of ancestors) next.delete(k);
        return next;
      });
  }
  useEffect(() => {
    reveal(item);
  }, [item?.id]);
  useEffect(() => {
    if (focus.current && item) {
      editor.current?.focus();
      focus.current = false;
    }
  }, [id, item?.id]);
  function go(target?: string, blank?: typeof draft) {
    if (sync.failed) return;
    setDraft(blank);
    select(target);
    pick(undefined);
    setWrapParent(undefined);
    history(false);
    setNumber(undefined);
    file(undefined);
    report("");
    if (target && !blank) reveal(visible.get(target));
    window.history.replaceState(
      null,
      "",
      itemPath(sync.space.id, target) + (textMode ? "/text" : ""),
    );
  }
  function add(parentId: string | null) {
    if (!editing) return;
    const blank = { id: uuid(), parentId, body: "" };
    filter("");
    reveal(blank);
    if (textMode) {
      // Keep existing editors mounted so the parent, siblings and draft share a stable tree.
      if (id && (!parentId || !wouldCycle(visible, id, parentId)))
        go(parentId ?? undefined, blank);
      else setDraft(blank);
    } else {
      focus.current = true;
      go(blank.id, blank);
    }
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
  async function attach(selected: File) {
    if (!item || !sync.connected) return;
    if (sync.guest && selected.size > 10 * 1024 ** 2) {
      report("Choose a file up to 10 MiB.");
      return;
    }
    if (selected.size > 25 * 1024 * 1024) {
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
          space.quota - space.usage < selected.size
        ) {
          report(
            "There may be too little space for this file. Free browser storage and retry.",
          );
          return;
        }
      }
      const captured = sync.guest ? await captureFile(selected) : selected;
      const checksum = await digest(captured);
      const ok = sync.enqueue(
        {
          op: "upload",
          itemId: item.id,
          data: {
            ...(fresh ? { parentId: item.parentId } : {}),
            originalName: selected.name,
            byteSize: String(selected.size),
            mediaType: selected.type,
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
  function link(targetId: string, present = true) {
    if (!item) return;
    if (fresh) {
      if (
        sync.enqueue({
          op: "create",
          itemId: item.id,
          data: { parentId: item.parentId, targetId },
        })
      )
        setDraft(undefined);
    } else
      sync.enqueue({
        op: "setLink",
        itemId: item.id,
        data: { targetId, present },
      });
    pick(undefined);
  }
  function move(parentId: string | null) {
    if (!item) return;
    if (sync.enqueue({ op: "move", itemId: item.id, data: { parentId } })) {
      reveal({ parentId });
      pick(undefined);
    }
  }
  const rows = treeRows(tree, undefined, collapsed, search);
  const selectedIndex = rows.findIndex(
    (row) => row.item.id === (draft?.id ?? id),
  );
  useEffect(() => {
    const list = nav.current;
    if (!list || selectedIndex < 0 || search.trim()) return;
    const y = selectedIndex * 40;
    if (y < list.scrollTop || y + 40 > list.scrollTop + list.clientHeight)
      list.scrollTop = y;
    const x = rows[selectedIndex].depth * 20;
    if (x < list.scrollLeft || x + 120 > list.scrollLeft + list.clientWidth)
      list.scrollLeft = Math.max(0, x - 36);
  }, [id, draft?.id, selectedIndex, search]);
  const first = Math.min(
    Math.max(0, rows.length - 50),
    Math.max(0, Math.floor(scroll / 40) - 10),
  );
  const pendingArchive = sync.meta.queue.find(
    (e) => e.command.op === "setArchived" && e.command.data.archived,
  );
  const undo = pendingArchive
    ? { id: pendingArchive.command.itemId, version: "0" }
    : sync.meta.undo;
  const restoring = sync.meta.queue.some(
    (e) => e.command.itemId === id && e.command.op === "restoreText",
  );
  return (
    <>
      {sync.meta.held && (
        <div className="notice">
          Edits paused after an access change.{" "}
          {sync.space.role !== "viewer" && (
            <button
              disabled={!sync.online || !sync.leader}
              onClick={() => void sync.resume()}
            >
              Resume pending edits
            </button>
          )}
        </div>
      )}
      {sync.meta.problem && sync.leader && (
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
      <div className="layout">
        <aside>
          <div className="line">
            <h2>Items</h2>
            <button
              className="primary"
              disabled={!editing}
              onClick={() => add(null)}
            >
              + New item
            </button>
          </div>
          <input
            type="search"
            placeholder="Search items"
            aria-label="Search items"
            value={search}
            onChange={(e) => filter(e.target.value)}
          />
          <div className="tree-tools">
            <button
              disabled={!collapsed.size}
              onClick={() => {
                filter("");
                collapse(new Set());
              }}
            >
              Expand all
            </button>
            <button
              onClick={() => {
                filter("");
                collapse(
                  new Set([...children.keys()].filter((k): k is string => !!k)),
                );
              }}
            >
              Collapse all
            </button>
          </div>
          <nav
            ref={nav}
            aria-label="Outline"
            onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
          >
            <div style={{ height: first * 40 }} />
            {rows
              .slice(
                first,
                first + Math.max(50, Math.ceil(window.innerHeight / 40) + 20),
              )
              .map(({ item: i, depth }) => (
                <div
                  className={"row " + (i.id === id ? "active" : "")}
                  key={i.id}
                  data-depth={depth}
                  data-item-id={i.id}
                  style={{
                    paddingLeft: depth * 20,
                    minWidth: depth * 20 + 180,
                  }}
                >
                  <button
                    className="toggle"
                    aria-label={"Toggle " + name(i)}
                    aria-expanded={
                      children.get(i.id)?.length
                        ? !!search.trim() || !collapsed.has(i.id)
                        : undefined
                    }
                    disabled={!children.get(i.id)?.length || !!search.trim()}
                    onClick={() =>
                      collapse((prev) => {
                        const next = new Set(prev);
                        if (!next.delete(i.id)) next.add(i.id);
                        return next;
                      })
                    }
                  >
                    {children.get(i.id)?.length
                      ? search.trim() || !collapsed.has(i.id)
                        ? "▾"
                        : "▸"
                      : "·"}
                  </button>
                  <button
                    className="title"
                    disabled={sync.failed || i.id === draft?.id}
                    title={name(i)}
                    aria-current={i.id === id ? "page" : undefined}
                    onClick={() => {
                      go(i.id);
                      filter("");
                    }}
                  >
                    {i.taskStatus === "done" ? "✓ " : ""}
                    {name(i)}
                  </button>
                  {draft?.id !== i.id && <ItemActions id={i.id} compact />}
                  <button
                    aria-label={"Add child to " + name(i)}
                    disabled={!editing || draft?.id === i.id}
                    onClick={() => {
                      reveal(i);
                      add(i.id);
                    }}
                  >
                    +
                  </button>
                </div>
              ))}
            <div
              style={{
                height:
                  Math.max(
                    0,
                    rows.length -
                      first -
                      Math.max(50, Math.ceil(window.innerHeight / 40) + 20),
                  ) * 40,
              }}
            />
          </nav>
          {!rows.length && (
            <p>{search ? "No matching items" : "Your outline is empty."}</p>
          )}
        </aside>
        {textMode ? (
          <TextTree
            sync={sync}
            tree={tree}
            root={id}
            select={go}
            draftId={draft?.id}
            add={add}
            change={editText}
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
                      onClick={() => {
                        sync.enqueue({
                          op: "setArchived",
                          itemId: item.id,
                          data: { archived: true },
                        });
                        go();
                      }}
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
                      <button onClick={() => move(null)}>Workspace root</button>
                    ) : (
                      term.trim() && (
                        <button
                          onClick={() => {
                            const target = uuid();
                            sync.enqueue({
                              op: "create",
                              itemId: target,
                              data: {
                                body: term.trim(),
                                parentId: item.parentId,
                              },
                            });
                            link(target);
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
                            picker === "move" ? move(i.id) : link(i.id)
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
                    onClick={() => setWrapParent(item.id)}
                  >
                    Move children into new item…
                  </button>
                </div>
                {wrapParent && (
                  <GroupDialog
                    target={{ kind: "children", parentId: wrapParent }}
                    tree={tree}
                    sync={sync}
                    draftId={draft?.id}
                    close={() => setWrapParent(undefined)}
                    onSuccess={() => reveal({ parentId: wrapParent })}
                  />
                )}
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
                    <button disabled={!editing} onClick={() => link(k, false)}>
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
    </>
  );
}
