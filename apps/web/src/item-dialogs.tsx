import { useEffect, useRef, useState } from "react";
import { wouldCycle, type HistoryEntry } from "@cms/core/model";
import { Modal } from "./guest-panel";
import { itemBreadcrumb, title, type Tree } from "./hierarchy";
import { request, uuid } from "./http";
import type { Sync } from "./sync";

export type ItemDialogTarget = {
  kind: "move" | "link" | "history";
  itemId: string;
};

export function ItemPickerModal({
  mode,
  itemId,
  tree,
  sync,
  editing,
  draftId,
  onMove,
  onLink,
  close,
}: {
  mode: "move" | "link";
  itemId: string;
  tree: Tree;
  sync: Sync;
  editing: boolean;
  draftId?: string;
  onMove: (itemId: string, parentId: string | null) => void;
  onLink: (itemId: string, targetId: string) => void;
  close: () => void;
}) {
  const [term, setTerm] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const item = tree.visible.get(itemId);

  useEffect(() => {
    if (!item) close();
  }, [item, close]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  if (!item) return null;

  const isDraft = item.id === draftId;
  const itemName = isDraft ? "New item" : title(tree, item);
  const trimmed = term.trim();
  const query = trimmed.toLowerCase();
  const canAct = editing && (mode === "link" || !isDraft);
  const showRoot =
    mode === "move" && (!query || "workspace root".includes(query));

  const candidates = Array.from(tree.visible.values())
    .filter(
      (candidate) =>
        candidate.id !== item.id &&
        candidate.id !== draftId &&
        (mode === "link"
          ? !tree.outgoing.get(item.id)?.includes(candidate.id)
          : !wouldCycle(tree.visible, item.id, candidate.id)),
    )
    .map((candidate) => ({
      candidate,
      label: itemBreadcrumb(tree, candidate),
    }))
    .filter(({ label }) => !query || label.toLowerCase().includes(query));

  const empty =
    candidates.length === 0 && (mode === "move" ? !showRoot : !trimmed);

  return (
    <Modal name={mode === "move" ? "Move under" : "Link to"} close={close}>
      <p className="item-modal-context">
        {mode === "move" ? (
          <>
            Choose a new parent for <strong>{itemName}</strong>.
          </>
        ) : (
          <>
            Add a link from <strong>{itemName}</strong> to another item.
          </>
        )}
      </p>
      {!editing && (
        <p className="note" role="status">
          Editing is currently unavailable.
        </p>
      )}
      <input
        ref={searchRef}
        className="modal-search"
        type="search"
        placeholder="Find an item…"
        aria-label="Find an item"
        value={term}
        onChange={(e) => setTerm(e.target.value)}
      />
      <div className="modal-picker-list">
        {showRoot && (
          <button
            type="button"
            disabled={!canAct}
            onClick={() => {
              onMove(item.id, null);
              close();
            }}
          >
            Workspace root
          </button>
        )}
        {mode === "link" && trimmed && (
          <button
            type="button"
            className="modal-picker-create"
            disabled={!canAct}
            onClick={() => {
              const targetId = uuid();
              if (
                sync.enqueue({
                  op: "create",
                  itemId: targetId,
                  data: {
                    body: trimmed,
                    parentId: item.parentId,
                  },
                })
              ) {
                onLink(item.id, targetId);
                close();
              }
            }}
          >
            Create and link “{trimmed}”
          </button>
        )}
        {candidates.map(({ candidate, label }) => (
          <button
            key={candidate.id}
            type="button"
            disabled={!canAct}
            onClick={() => {
              if (mode === "move") onMove(item.id, candidate.id);
              else onLink(item.id, candidate.id);
              close();
            }}
          >
            {label}
          </button>
        ))}
        {empty && <small className="modal-empty">No matching items</small>}
      </div>
    </Modal>
  );
}

export function HistoryModal({
  sync,
  tree,
  itemId,
  connected,
  close,
}: {
  sync: Sync;
  tree: Tree;
  itemId: string;
  connected: boolean;
  close: () => void;
}) {
  const [rows, setRows] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const item = tree.visible.get(itemId);

  useEffect(() => {
    if (!item) close();
  }, [item, close]);

  async function load(before = "") {
    setLoading(true);
    if (!before) setError("");
    try {
      const page = await request<HistoryEntry[]>(
        sync.path +
          "/items/" +
          itemId +
          "/history" +
          (before ? "?beforeVersion=" + before : ""),
        sync.account,
      );
      if (!mounted.current) return;
      setRows((prev) => (before ? [...prev, ...page] : page));
      setHasMore(page.length === 25);
    } catch {
      if (!mounted.current) return;
      setError("History unavailable");
    } finally {
      if (mounted.current) setLoading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [itemId, sync.path, sync.account]);

  if (!item) return null;

  const itemName = title(tree, item);

  return (
    <Modal name="History" close={close}>
      <p className="item-modal-context">
        Version history for <strong>{itemName}</strong>. Restoring copies only
        the text from that version.
      </p>
      {!connected && (
        <p className="note" role="status">
          Connect with edit access to restore an earlier version.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {loading && !rows.length && <p role="status">Loading history…</p>}
      {!loading && !error && !rows.length && <p>No version history yet.</p>}
      {rows.length > 0 && (
        <div className="history-list">
          {rows.map((r) => (
            <article key={r.version} className="history-entry">
              <small>
                v{r.version} · {r.action} ·{" "}
                {new Date(r.recordedAt).toLocaleString()} · {r.actorId}
                {r.apiKeyName ? ` · via ${r.apiKeyName}` : ""}
              </small>
              <p>{r.preview}</p>
              <button
                type="button"
                disabled={r.version === item.version || !connected}
                onClick={() => {
                  if (
                    sync.enqueue({
                      op: "restoreText",
                      itemId: item.id,
                      data: { fromVersion: r.version },
                    })
                  ) {
                    close();
                  } else {
                    setError(
                      "Couldn’t restore this version right now. Wait for sync and try again.",
                    );
                  }
                }}
              >
                Restore text v{r.version}
              </button>
            </article>
          ))}
        </div>
      )}
      {hasMore && (
        <div className="actions">
          <button
            type="button"
            disabled={loading}
            onClick={() => void load(rows.at(-1)?.version)}
          >
            {loading ? "Loading…" : "Older"}
          </button>
        </div>
      )}
    </Modal>
  );
}
