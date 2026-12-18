import { memo, useLayoutEffect, useRef, useState } from "react";
import { ItemActions } from "./transfer-actions";
import type { Sync } from "./sync";
import { title, treeRows, type Tree } from "./hierarchy";
import type { Item } from "@cms/core/model";

type Actions = {
  add: (parentId: string | null) => void;
  change: (item: Item, body: string) => void;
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
    actions,
  }: {
    item: Item;
    depth: number;
    name: string;
    fresh: boolean;
    disabled: boolean;
    pending: boolean;
    root: boolean;
    actions: Actions;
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
        data-item-id={item.id}
        style={{ marginInlineStart: depth * 24 }}
      >
        <span className="stem" aria-hidden="true">
          {depth ? "└" : "●"}
        </span>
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
          {!fresh && <ItemActions id={item.id} />}
        </div>
      </div>
    );
  },
  (a, b) =>
    a.item.id === b.item.id &&
    a.item.body === b.item.body &&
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
  const actions = useRef<Actions>({ add, change });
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
          <button aria-expanded={help} onClick={() => setHelp(!help)}>
            Shortcuts
          </button>
        </div>
      </div>
      {help && (
        <p>
          Use Alt + ↑ or ↓ to move between text boxes. Cmd/Ctrl + Enter adds a
          sibling, or a child at the top of a focused branch. Add Shift for a
          child anywhere. Enter inserts a newline.
        </p>
      )}
      {root && !first ? (
        <p>Item unavailable. Select another branch.</p>
      ) : (
        <div className="tree-canvas">
          {rows.map(({ item, depth }) => (
            <Entry
              key={item.id}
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
