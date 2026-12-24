import { Check, ArrowDown, ArrowUp } from "@phosphor-icons/react";
import { useState } from "react";
import { defaultSort, descending, type SortMode } from "@cms/core/order";
import type { Sync } from "./sync";
import { title, treeRows, type Tree } from "./hierarchy";
import type { PopupProps } from "@gravity-ui/uikit";
import { lazy, Suspense } from "react";

// The worker caches every built asset for offline use. Load the popup code
// on demand so opening the editor still has a small initial bundle.
const MenuPopup = lazy(async () => {
  const { Popup, ThemeProvider } = await import("@gravity-ui/uikit");
  return {
    default: (props: PopupProps) => (
      <ThemeProvider theme="light">
        <Popup {...props} />
      </ThemeProvider>
    ),
  };
});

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
  const item = id ? tree.visible.get(id) : undefined;
  const original = item
    ? (item.childSort ?? null)
    : (tree.modes.get(null) ?? defaultSort);
  const [selected, set] = useState(original);
  const [reset, replace] = useState(false);
  const [error, warn] = useState("");
  if ((id && !item) || !anchor.isConnected) return null;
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
    <Suspense fallback={null}>
      <MenuPopup
        open
        disableTransition
        anchorElement={anchor}
        placement={["bottom-end", "top-end", "bottom-start", "top-start"]}
        offset={6}
        onClose={close}
        initialFocus={0}
        className="sort-popup"
      >
        <div
          className="sort-panel"
          role="dialog"
          aria-label={item ? "Sort children" : "Sort workspace"}
        >
          <div className="sort-heading">
            <strong>{item ? "Sort children" : "Sort workspace"}</strong>
            <small>{item ? title(tree, item) : sync.space.name}</small>
          </div>
          {item && (
            <button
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
                key={label}
                aria-pressed={descending(value) === !!n}
                onClick={() => choose(current, !!n)}
              >
                {n ? <ArrowDown aria-hidden /> : <ArrowUp aria-hidden />}
                {label}
              </button>
            ))}
          </div>
          <p>
            New and existing descendants inherit this setting until customized.
          </p>
          {custom > 0 && (
            <label className="sort-reset">
              <input
                type="checkbox"
                checked={reset}
                onChange={(e) => replace(e.target.checked)}
              />
              Replace {custom} custom {custom === 1 ? "setting" : "settings"}{" "}
              below
            </label>
          )}
          {busy && (
            <p>Sync pending changes before replacing custom settings.</p>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="sort-buttons">
            <button onClick={close}>Cancel</button>
            <button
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
      </MenuPopup>
    </Suspense>
  );
}
