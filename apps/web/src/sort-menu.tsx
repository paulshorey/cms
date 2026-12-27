import { ArrowDown, ArrowLeft, ArrowUp, Check } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { defaultSort, descending, type SortMode } from "@cms/core/order";
import type { Sync } from "./sync";
import { title, treeRows, type Tree } from "./hierarchy";
import { MenuPopup } from "./popup";

const options = [
  ["manual", "Manual", "Drag to arrange"],
  ["created", "Date created", "When the item was added"],
  ["modified", "Date modified", "When the item last changed"],
  ["name", "Name", "First line or filename"],
] as const;
type Method = (typeof options)[number][0];
function method(mode: SortMode) {
  return mode.split("-")[0] as Method;
}
export function sortLabel(mode: SortMode) {
  return (
    options.find(([key]) => method(mode) === key)![1] +
    (descending(mode) ? " ↓" : " ↑")
  );
}
export type MenuTarget = { id: string | null; anchor: HTMLButtonElement };

export function SortPanel({
  id,
  tree,
  sync,
  close,
  onBack,
  draftId,
  onWrapChildren,
}: {
  id: string | null;
  tree: Tree;
  sync: Sync;
  close: () => void;
  onBack?: () => void;
  draftId?: string;
  onWrapChildren?: (itemId: string) => void;
}) {
  const item = id ? tree.visible.get(id) : undefined;
  const original = item
    ? (item.childSort ?? null)
    : (tree.modes.get(null) ?? defaultSort);
  const [selected, set] = useState(original);
  const [reset, replace] = useState(false);
  const [error, warn] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const hasBack = Boolean(onBack);
  useEffect(() => {
    if (!hasBack) return;
    panelRef.current
      ?.querySelector<HTMLElement>("button:not(:disabled)")
      ?.focus();
  }, [hasBack]);
  if (id && !item) return null;
  const inherited = tree.modes.get(item?.parentId ?? null) ?? defaultSort;
  const value = selected ?? inherited;
  const current = method(value);
  const below = treeRows(tree, id ?? undefined)
    .filter(({ item: i }) => i.id !== id && i.childSort)
    .map(({ item: i }) => ({ id: i.id, version: i.version }));
  const custom = below.length;
  const childCount = item
    ? (tree.children.get(item.id) ?? []).filter((i) => i.id !== draftId).length
    : 0;
  const busy = reset && !!sync.meta.queue.length;
  const direction =
    current === "name"
      ? ["A to Z", "Z to A"]
      : ["Oldest first", "Newest first"];
  const choose = (key: Method, reverse: boolean) =>
    set(reverse ? `${key}-desc` : key);
  function submit() {
    const all = reset && custom ? below : undefined;
    const ok = id
      ? sync.enqueue({
          itemId: id,
          op: "setSort",
          data: { mode: selected, reset: all },
        })
      : sync.enqueue({
          itemId: sync.space.id,
          op: "setRootSort",
          data: { mode: selected ?? defaultSort, reset: all },
        });
    if (ok) close();
    else warn("Couldn’t save the sort setting. Wait for sync and try again.");
  }
  return (
    <div
      ref={panelRef}
      className="sort-panel"
      role="dialog"
      aria-label={item ? "Sort children" : "Sort workspace"}
      onKeyDown={(e) => {
        if (onBack && e.key === "Escape") {
          e.stopPropagation();
          onBack();
        }
      }}
    >
      <div className="sort-heading">
        {onBack && (
          <button
            type="button"
            className="menu-back"
            onClick={onBack}
            aria-label="Back to item options"
          >
            <ArrowLeft size={14} aria-hidden />
            Back
          </button>
        )}
        <strong>{item ? "Sort children" : "Sort workspace"}</strong>
        <small>{item ? title(tree, item) : sync.space.name}</small>
      </div>
      {item && (
        <button
          type="button"
          className="sort-choice"
          aria-pressed={selected === null}
          onClick={() => set(null)}
        >
          <span>
            Inherit <small>{sortLabel(inherited)}</small>
          </span>
          {selected === null && <Check aria-hidden />}
        </button>
      )}
      {options.map(([key, label, help]) => (
        <button
          type="button"
          key={key}
          className="sort-choice"
          aria-label={label}
          title={help}
          aria-pressed={selected !== null && current === key}
          onClick={() => choose(key, descending(value))}
        >
          <span>
            {label}
            {key === "manual" && <small>Drag to arrange</small>}
          </span>
          {selected !== null && current === key && <Check aria-hidden />}
        </button>
      ))}
      <div className="sort-direction">
        {direction.map((label, n) => (
          <button
            type="button"
            key={label}
            aria-pressed={descending(value) === !!n}
            onClick={() => choose(current, !!n)}
          >
            {n ? <ArrowDown aria-hidden /> : <ArrowUp aria-hidden />}
            {label}
          </button>
        ))}
      </div>
      <p>New and existing descendants inherit this setting until customized.</p>
      {custom > 0 && (
        <label className="sort-reset">
          <input
            type="checkbox"
            checked={reset}
            onChange={(e) => replace(e.target.checked)}
          />
          Replace {custom} custom {custom === 1 ? "setting" : "settings"} below
        </label>
      )}
      {busy && <p>Sync pending changes before replacing custom settings.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="sort-buttons">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={
            !sync.editable ||
            busy ||
            (selected === original && !(reset && custom))
          }
          onClick={submit}
        >
          Apply
        </button>
      </div>
      {item && onWrapChildren && (
        <div className="sort-extra">
          <button
            type="button"
            className="sort-action"
            disabled={!sync.editable || childCount === 0}
            title={
              childCount === 0
                ? "Add children to this item first"
                : "Create a new child item and move all children inside it"
            }
            onClick={() => {
              close();
              onWrapChildren(item.id);
            }}
          >
            <span>
              {childCount > 0
                ? `Move ${childCount} ${childCount === 1 ? "child" : "children"} into new item…`
                : "Move children into new item…"}
            </span>
            {childCount === 0 && <small>No children</small>}
          </button>
        </div>
      )}
    </div>
  );
}

export function SortMenu({
  target: { id, anchor },
  tree,
  close,
  sync,
  draftId,
  onWrapChildren,
}: {
  target: MenuTarget;
  tree: Tree;
  close: () => void;
  sync: Sync;
  draftId?: string;
  onWrapChildren?: (itemId: string) => void;
}) {
  if ((id && !tree.visible.has(id)) || !anchor.isConnected) return null;
  return (
    <MenuPopup
      open
      disableTransition
      anchorElement={anchor}
      placement={["bottom-start", "bottom-end", "top-start", "top-end"]}
      offset={6}
      onClose={close}
      initialFocus={0}
      className="sort-popup"
    >
      <SortPanel
        id={id}
        tree={tree}
        sync={sync}
        close={close}
        draftId={draftId}
        onWrapChildren={onWrapChildren}
      />
    </MenuPopup>
  );
}
