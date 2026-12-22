import { memo, useLayoutEffect, useRef, useState } from "react";
import {
  DotsSixVertical,
  DotsThree,
  SortAscending,
} from "@phosphor-icons/react";
import { SortMenu, sortLabel, type MenuTarget } from "./sort-menu";
import { useTreeMove } from "./tree-move";
import type { SortMode } from "@cms/core/order";
import { ItemActions } from "./transfer-actions";
import type { Sync } from "./sync";
import { title, treeRows, type Tree } from "./hierarchy";
import type { Item } from "@cms/core/model";

type Actions = {
  add: (parentId: string | null) => void;
  change: (item: Item, body: string) => void;
};
type RowActions = Actions & { open: (target: MenuTarget) => void };
const Entry = memo(
  function Entry({
    item,
    depth,
    name,
    fresh,
    disabled,
    pending,
    root,
    actions,
    drop,
    mode,
  }: {
    item: Item;
    depth: number;
    name: string;
    fresh: boolean;
    disabled: boolean;
    pending: boolean;
    root: boolean;
    actions: RowActions;
    drop?: string;
    mode: SortMode;
  }) {
    const ref = useRef<HTMLTextAreaElement>(null);
    useLayoutEffect(() => {
      const field = ref.current;
      if (!field || CSS.supports("field-sizing", "content")) return;
      field.style.height = "auto";
      field.style.height = Math.min(360, field.scrollHeight + 2) + "px";
    }, [item.body]);
    useLayoutEffect(() => {
      if (fresh) ref.current?.focus();
    }, [fresh]);
    return (
      <div
        className="text-entry"
        data-depth={depth}
        data-drop={drop}
        data-item-id={item.id}
        style={{ marginInlineStart: depth * 24 }}
      >
        <button
          className="move-grip"
          type="button"
          aria-label={"Move branch " + name}
          title="Drag to move · Space for keyboard controls"
          disabled={disabled || fresh}
        >
          <DotsSixVertical size={19} weight="bold" aria-hidden />
        </button>
        <textarea
          ref={ref}
          rows={1}
          placeholder={fresh ? "Type to save…" : name}
          aria-label={"Text for " + name}
          readOnly={disabled}
          value={item.body}
          onChange={(e) => actions.change(item, e.target.value)}
          onKeyDown={(e) => {
            if (disabled || e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !fresh) {
              e.preventDefault();
              actions.add(e.shiftKey || root ? item.id : item.parentId);
            }
            if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              const row = e.currentTarget.parentElement!;
              const next =
                e.key === "ArrowDown"
                  ? row.nextElementSibling
                  : row.previousElementSibling;
              next?.querySelector("textarea")?.focus();
            }
          }}
        />
        <div className="entry-actions">
          {pending && (
            <small className="pending" aria-label="Pending save">
              ●
            </small>
          )}
          <button
            type="button"
            aria-label={"Add child under " + name}
            disabled={disabled || fresh}
            onClick={() => actions.add(item.id)}
          >
            + Child
          </button>
          {!fresh && (
            <>
              <button
                className="item-options"
                type="button"
                aria-label={"Options for " + name}
                aria-haspopup="dialog"
                disabled={disabled}
                title={"Sort children · " + sortLabel(mode)}
                onClick={(e) =>
                  actions.open({ id: item.id, anchor: e.currentTarget })
                }
              >
                <DotsThree size={20} weight="bold" aria-hidden />
              </button>
              <ItemActions id={item.id} />
            </>
          )}
        </div>
      </div>
    );
  },
  (a, b) =>
    a.item.id === b.item.id &&
    a.item.body === b.item.body &&
    a.drop === b.drop &&
    a.mode === b.mode &&
    a.item.parentId === b.item.parentId &&
    a.name === b.name &&
    a.depth === b.depth &&
    a.disabled === b.disabled &&
    a.pending === b.pending &&
    a.root === b.root &&
    a.fresh === b.fresh &&
    a.actions === b.actions,
);

export function TextTree({
  sync,
  tree,
  root,
  draftId,
  select,
  add,
  change,
}: {
  sync: Sync;
  tree: Tree;
  root?: string;
  draftId?: string;
  select: (id?: string) => void;
} & Actions) {
  const rows = treeRows(tree, root);
  const [help, setHelp] = useState(false);
  const pending = new Set(sync.meta.queue.map((e) => e.command.itemId));
  const restoring = new Set(
    sync.meta.queue
      .filter((e) => e.command.op === "restoreText")
      .map((e) => e.command.itemId),
  );
  const [menu, open] = useState<MenuTarget>();
  const actions = useRef<RowActions>({ add, change, open });
  const { canvas, handlers, indicator, feedback } = useTreeMove(
    sync,
    tree,
    rows,
    draftId,
  );
  useLayoutEffect(() => {
    actions.current.add = add;
    actions.current.change = change;
  }, [add, change]);
  const first = root ? tree.visible.get(root) : undefined;
  return (
    <main className="text-tree">
      <div className="view-heading">
        <div>
          <small>
            Text editor · {rows.length} {rows.length === 1 ? "item" : "items"}
          </small>
          <h1>{root ? "Edit branch" : "Edit all text"}</h1>
        </div>
        <div className="actions">
          {first?.parentId && (
            <button
              disabled={sync.failed}
              onClick={() => select(first.parentId!)}
            >
              Parent branch
            </button>
          )}
          {root && (
            <button disabled={sync.failed} onClick={() => select()}>
              All items
            </button>
          )}
          <button
            className="sort-trigger"
            disabled={!sync.editable || !!(root && !first)}
            aria-haspopup="dialog"
            aria-label={first ? "Sort this branch" : "Sort workspace"}
            onClick={(e) =>
              open({ id: first?.id ?? null, anchor: e.currentTarget })
            }
          >
            <SortAscending size={17} aria-hidden />
            {sortLabel(tree.modes.get(first?.id ?? null)!)}
          </button>
          <button aria-expanded={help} onClick={() => setHelp(!help)}>
            Shortcuts
          </button>
        </div>
      </div>
      {menu && (
        <SortMenu
          key={menu.id ?? "root"}
          target={menu}
          tree={tree}
          sync={sync}
          close={() => open(undefined)}
        />
      )}
      <p className="drag-hint">
        Drag the six dots to move a branch. Drop on the middle of a row to nest
        it, or near an edge to place it above or below.
      </p>
      {help && (
        <p>
          Use Alt + ↑ or ↓ to move between text boxes. Cmd/Ctrl + Enter adds a
          sibling, or a child at the top of a focused branch. Add Shift for a
          child anywhere. Enter inserts a newline. On a drag handle, press Space
          to start, ↑ or ↓ to choose a row, ← or → to change placement, Home for
          workspace root, Enter to drop, or Escape to cancel.
        </p>
      )}
      {root && !first ? (
        <p>Item unavailable. Select another branch.</p>
      ) : (
        <div
          className={
            rows.length > 300 ? "tree-canvas long-tree" : "tree-canvas"
          }
          ref={canvas}
          {...handlers}
        >
          {rows.map(({ item, depth }) => (
            <Entry
              key={item.id}
              drop={indicator(item.id)}
              mode={tree.modes.get(item.id)!}
              item={item}
              depth={depth}
              name={item.id === draftId ? "new item" : title(tree, item)}
              fresh={item.id === draftId}
              pending={pending.has(item.id)}
              disabled={!sync.editable || restoring.has(item.id)}
              root={root === item.id}
              actions={actions.current}
            />
          ))}
        </div>
      )}
      {sync.editable && feedback}
      {!root && (
        <button
          className="primary"
          disabled={!sync.editable}
          onClick={() => add(null)}
        >
          + Root item
        </button>
      )}
      {sync.failed && (
        <p role="alert">
          Copy your unsaved text from the fields before leaving.
        </p>
      )}
    </main>
  );
}
