import { useEffect, useRef, useState, type FormEvent } from "react";
import { Modal } from "./guest-panel";
import { uuid } from "./http";
import type { Sync } from "./sync";
import { title, type Tree } from "./hierarchy";
import { planGroupIntoNewItem } from "./tree-ops";

export type GroupTarget =
  | { kind: "children"; parentId: string }
  | { kind: "selected"; itemIds: string[] };

export function GroupDialog({
  target,
  tree,
  sync,
  draftId,
  close,
  onSuccess,
}: {
  target: GroupTarget;
  tree: Tree;
  sync: Sync;
  draftId?: string;
  close: () => void;
  onSuccess?: (info: {
    newItemId: string;
    name: string;
    count: number;
  }) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const itemIds =
    target.kind === "children"
      ? (tree.children.get(target.parentId) ?? [])
          .filter((i) => i.id !== draftId)
          .map((i) => i.id)
      : target.itemIds.filter((id) => id !== draftId && tree.visible.has(id));
  const parentId =
    target.kind === "children"
      ? target.parentId
      : itemIds[0]
        ? (tree.visible.get(itemIds[0])?.parentId ?? null)
        : null;
  const parentItem = parentId ? tree.visible.get(parentId) : undefined;

  const count = itemIds.length;
  const heading =
    target.kind === "children"
      ? "Move children into new item"
      : "Group selected into new item";
  const location = parentItem
    ? `“${title(tree, parentItem)}”`
    : "workspace root";
  const noun =
    target.kind === "children"
      ? count === 1
        ? "child"
        : "children"
      : count === 1
        ? "selected item"
        : "selected items";

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!sync.editable) {
      setError("Editing is currently unavailable.");
      return;
    }
    const newId = uuid();
    const planned = planGroupIntoNewItem(
      tree,
      parentId,
      itemIds,
      newId,
      text,
      draftId,
    );
    if ("error" in planned) {
      setError(planned.error);
      inputRef.current?.focus();
      return;
    }
    if (!sync.enqueueMany(planned.edits)) {
      setError(
        sync.message ||
          "Couldn’t move these items right now. Wait for sync and try again.",
      );
      return;
    }
    const name = text.trim().split(/\r?\n/, 1)[0].slice(0, 90);
    onSuccess?.({ newItemId: newId, name, count });
    close();
  }

  return (
    <Modal name={heading} close={close}>
      <form className="group-form" onSubmit={submit}>
        <p>
          {count > 0
            ? `Creates a new item under ${location} and moves ${target.kind === "children" ? "all " : ""}${count} ${noun} inside it. Existing order and subtrees are preserved.`
            : "There are no saved items to move."}
        </p>
        <label>
          New parent item text
          <input
            ref={inputRef}
            type="text"
            value={text}
            placeholder="e.g. popular new tools"
            maxLength={250000}
            disabled={!sync.editable || count === 0}
            onChange={(e) => {
              setText(e.target.value);
              if (error) setError("");
            }}
          />
          <small>Required — blank items aren’t saved.</small>
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={!sync.editable || count === 0 || !text.trim()}
          >
            Create &amp; move
          </button>
        </div>
      </form>
    </Modal>
  );
}
