import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DotsSixVertical,
  DotsThree,
  SortAscending,
} from "@phosphor-icons/react";
import { SortMenu, sortLabel, type MenuTarget } from "./sort-menu";
import { GroupDialog, type GroupTarget } from "./group-dialog";
import { useTreeMove } from "./tree-move";
import { topLevelSelection } from "./tree-ops";
import type { SortMode } from "@cms/core/order";
import { ItemActions } from "./transfer-actions";
import type { Sync } from "./sync";
import { title, treeRows, type Tree } from "./hierarchy";
import type { Item } from "@cms/core/model";

type Actions = {
  add: (parentId: string | null) => void;
  change: (item: Item, body: string) => void;
};
type RowActions = Actions & {
  open: (target: MenuTarget) => void;
  toggle: (id: string, shift: boolean) => void;
};
const Entry = memo(
  function Entry({
    item,
    depth,
    name,
    fresh,
    disabled,
    pending,
    root,
    selected,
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
    selected: boolean;
    actions: RowActions;
    drop?: string;
    mode: SortMode;
  }) {
    const ref = useRef<HTMLTextAreaElement>(null);
    const shift = useRef(false);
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
        data-selected={selected ? "true" : undefined}
        data-item-id={item.id}
        style={{ marginInlineStart: depth * 24 }}
      >
        <input
          className="select-item"
          type="checkbox"
          checked={selected}
          disabled={disabled || fresh}
          aria-label={"Select " + name}
          title="Select item · Shift+click for a range"
          onClick={(e) => {
            shift.current = e.shiftKey;
          }}
          onChange={() => {
            const withShift = shift.current;
            shift.current = false;
            actions.toggle(item.id, withShift);
          }}
        />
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
                title={"Options · Sort: " + sortLabel(mode)}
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
    a.selected === b.selected &&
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
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | undefined>(undefined);
  const [groupTarget, setGroupTarget] = useState<GroupTarget>();
  const pending = new Set(sync.meta.queue.map((e) => e.command.itemId));
  const restoring = new Set(
    sync.meta.queue
      .filter((e) => e.command.op === "restoreText")
      .map((e) => e.command.itemId),
  );
  const [menu, open] = useState<MenuTarget>();

  useEffect(() => {
    setSelected(new Set());
    anchor.current = undefined;
  }, [root, sync.space.id]);

  const savedRowIds = rows
    .filter((r) => r.item.id !== draftId)
    .map((r) => r.item.id);
  const savedSet = new Set(savedRowIds);
  const visibleSelected = new Set<string>();
  for (const id of selected) if (savedSet.has(id)) visibleSelected.add(id);
  const topSelected = topLevelSelection(
    tree.visible,
    visibleSelected,
    rows,
    draftId,
  );

  function clearSelection() {
    setSelected(new Set());
    anchor.current = undefined;
  }

  const toggleRef = useRef((_id: string, _shift: boolean) => {});
  toggleRef.current = (id: string, shift: boolean) => {
    setSelected((prev) => {
      const next = new Set<string>();
      for (const x of prev) if (savedSet.has(x)) next.add(x);
      const checked = !next.has(id);
      if (shift && anchor.current && anchor.current !== id) {
        const from = savedRowIds.indexOf(anchor.current);
        const to = savedRowIds.indexOf(id);
        if (from >= 0 && to >= 0) {
          const [start, end] = from < to ? [from, to] : [to, from];
          for (let i = start; i <= end; i++) {
            if (checked) next.add(savedRowIds[i]);
            else next.delete(savedRowIds[i]);
          }
          anchor.current = id;
          return next;
        }
      }
      if (checked) next.add(id);
      else next.delete(id);
      anchor.current = id;
      return next;
    });
  };

  const actions = useRef<RowActions>({
    add,
    change,
    open,
    toggle: (id, shift) => toggleRef.current(id, shift),
  });
  const { canvas, handlers, indicator, feedback, report } = useTreeMove(
    sync,
    tree,
    rows,
    draftId,
    visibleSelected,
    topSelected,
    (usedSelection) => {
      if (usedSelection) clearSelection();
    },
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
          draftId={draftId}
          close={() => open(undefined)}
          onWrapChildren={(itemId) =>
            setGroupTarget({ kind: "children", parentId: itemId })
          }
        />
      )}
      {groupTarget && (
        <GroupDialog
          target={groupTarget}
          tree={tree}
          sync={sync}
          draftId={draftId}
          close={() => setGroupTarget(undefined)}
          onSuccess={({ name, count }) => {
            if (groupTarget.kind === "selected") clearSelection();
            report(
              `Moved ${count} ${count === 1 ? "item" : "items"} into “${name}”.`,
            );
          }}
        />
      )}
      <p className="drag-hint">
        Drag the six dots to move a branch, or check multiple items (Shift+click
        for a range) to drag them together. Drop on the middle of a row to nest
        under it, or near an edge to place above or below.
      </p>
      {help && (
        <p>
          Use Alt + ↑ or ↓ to move between text boxes. Cmd/Ctrl + Enter adds a
          sibling, or a child at the top of a focused branch. Add Shift for a
          child anywhere. Enter inserts a newline. Check multiple rows (or
          Shift+click checkboxes for a range), then drag any selected handle or
          use Space on a handle (↑ or ↓ to choose a row, ← or → for placement,
          Home for workspace root, Enter to drop, Escape to cancel).
        </p>
      )}
      {visibleSelected.size > 0 && (
        <div
          className="selection-bar"
          role="region"
          aria-label="Selected items"
        >
          <span>
            <strong>{visibleSelected.size} selected</strong>
            {topSelected.length !== visibleSelected.size && (
              <small>
                {" "}
                ({topSelected.length}{" "}
                {topSelected.length === 1 ? "branch" : "branches"})
              </small>
            )}
            <small> · Drag any selected handle to move</small>
          </span>
          <div className="selection-actions">
            <button
              type="button"
              className="primary"
              disabled={!sync.editable || !topSelected.length}
              onClick={() =>
                setGroupTarget({ kind: "selected", itemIds: topSelected })
              }
            >
              Group into new item…
            </button>
            <button type="button" onClick={clearSelection}>
              Clear
            </button>
          </div>
        </div>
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
              selected={visibleSelected.has(item.id)}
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
