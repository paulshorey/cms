import { useEffect, useLayoutEffect, useRef } from "react";
import { DotsThree } from "@phosphor-icons/react";
import type { Item } from "@cms/core/model";
import { defaultSort, type SortMode } from "@cms/core/order";
import { Attachment } from "./attachment";
import { title, treeRows, type Tree } from "./hierarchy";
import type { ItemMenuTarget } from "./item-menu";
import { sortLabel } from "./sort-menu";
import type { Sync } from "./sync";

function References({
  ids,
  tree,
  heading,
  onJump,
}: {
  ids?: string[];
  tree: Tree;
  heading: string;
  onJump: (id: string) => void;
}) {
  if (!ids?.length) return null;
  return (
    <div className="references">
      <small>{heading}</small>
      {ids.map((id) => (
        <a key={id} href={"#item-" + id} onClick={() => onJump(id)}>
          {title(tree, tree.visible.get(id)!)}
        </a>
      ))}
    </div>
  );
}

function Facts({ item }: { item: Item }) {
  return (
    <div className="facts">
      {item.numberValue !== null && (
        <span>
          Number <b>{item.numberValue}</b>
        </span>
      )}
      {item.dateValue && (
        <span>
          Date <time>{item.dateValue}</time>
        </span>
      )}
      {item.taskStatus && (
        <span>
          {item.taskStatus === "done"
            ? "✓ Done"
            : "○ " + (item.taskStatus === "open" ? "Open" : item.taskStatus)}
        </span>
      )}
      {item.dueOn && (
        <span>
          Due <time>{item.dueOn}</time>
        </span>
      )}
      {item.completedAt && (
        <span>
          Completed{" "}
          <time dateTime={item.completedAt}>
            {new Date(item.completedAt).toLocaleString()}
          </time>
        </span>
      )}
    </div>
  );
}

function PreviewEntry({
  sync,
  tree,
  item,
  depth,
  name,
  active,
  fresh,
  isEditing,
  canEdit,
  disabled,
  pending,
  isBranchRoot,
  mode,
  onStartEdit,
  onEditText,
  onSaveEdit,
  onAddFromPreview,
  onOpenMenu,
  onJump,
}: {
  sync: Sync;
  tree: Tree;
  item: Item;
  depth: number;
  name: string;
  active: boolean;
  fresh: boolean;
  isEditing: boolean;
  canEdit: boolean;
  disabled: boolean;
  pending: boolean;
  isBranchRoot: boolean;
  mode: SortMode;
  onStartEdit: (id: string) => void;
  onEditText: (item: Item, body: string) => void;
  onSaveEdit: (id: string) => void;
  onAddFromPreview: (parentId: string | null) => void;
  onOpenMenu: (target: ItemMenuTarget) => void;
  onJump: (id: string) => void;
}) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const attachments = tree.files.get(item.id) ?? [];

  useLayoutEffect(() => {
    if (!isEditing) return;
    const field = textRef.current;
    if (!field) return;
    field.focus();
    const end = field.value.length;
    try {
      field.setSelectionRange(end, end);
    } catch {
      // Ignore if selection isn't supported.
    }
  }, [isEditing]);

  useLayoutEffect(() => {
    if (!isEditing) return;
    const field = textRef.current;
    if (!field || CSS.supports("field-sizing", "content")) return;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + 2 + "px";
  }, [isEditing, item.body]);

  return (
    <section
      id={"item-" + item.id}
      className={"preview-item" + (active ? " selected" : "")}
      data-item-id={item.id}
      data-depth={depth}
      style={{ marginInlineStart: depth * 16 }}
    >
      <div className="preview-title">
        <span className="stem" aria-hidden="true">
          {depth ? "└" : "●"}
        </span>
        {isEditing ? (
          <div className="preview-editor">
            <textarea
              ref={textRef}
              className="preview-textarea"
              rows={1}
              maxLength={250000}
              placeholder={fresh ? "Type to save…" : name}
              aria-label={"Edit text for " + name}
              readOnly={disabled}
              value={item.body}
              onChange={(e) => onEditText(item, e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  onSaveEdit(item.id);
                  return;
                }
                if (
                  !disabled &&
                  !fresh &&
                  e.key === "Enter" &&
                  (e.ctrlKey || e.metaKey)
                ) {
                  e.preventDefault();
                  onAddFromPreview(
                    e.shiftKey || isBranchRoot ? item.id : item.parentId,
                  );
                }
              }}
            />
            <button
              type="button"
              className="preview-save primary"
              title={"Save " + name}
              onClick={() => onSaveEdit(item.id)}
            >
              Save
            </button>
          </div>
        ) : canEdit ? (
          <div
            role="button"
            tabIndex={0}
            className="preview-body editable"
            title="Click to edit"
            onClick={() => onStartEdit(item.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onStartEdit(item.id);
              }
            }}
          >
            {item.body.trim() ? item.body : <em>{name}</em>}
          </div>
        ) : (
          <div className="preview-body">
            {item.body.trim() ? item.body : <em>{name}</em>}
          </div>
        )}
        <div className="preview-row-actions">
          {pending && (
            <small className="pending" aria-label="Pending save">
              ●
            </small>
          )}
          {!fresh && (
            <button
              type="button"
              className="item-options"
              aria-label={"Options for " + name}
              aria-haspopup="dialog"
              title={"Options · Sort: " + sortLabel(mode)}
              onClick={(e) =>
                onOpenMenu({
                  id: item.id,
                  anchor: e.currentTarget,
                  source: "preview",
                })
              }
            >
              <DotsThree size={18} weight="bold" aria-hidden />
            </button>
          )}
        </div>
      </div>
      <Facts item={item} />
      {item.unresolved?.map((ref) => (
        <p key={ref}>Outside this backup</p>
      ))}
      {attachments.map((file) => (
        <div key={file.id} className="preview-file">
          <Attachment sync={sync} file={file} preview />
        </div>
      ))}
      <References
        ids={tree.outgoing.get(item.id)}
        tree={tree}
        heading="Links to"
        onJump={onJump}
      />
      <References
        ids={tree.incoming.get(item.id)}
        tree={tree}
        heading="Linked from"
        onJump={onJump}
      />
    </section>
  );
}

export function Preview({
  sync,
  tree,
  activeId,
  draftId,
  branchRoot,
  editing,
  editingPreviewIds,
  onStartEdit,
  onEditText,
  onSaveEdit,
  onAdd,
  onOpenMenu,
  onSelectItem,
}: {
  sync: Sync;
  tree: Tree;
  activeId?: string;
  draftId?: string;
  branchRoot?: string;
  editing: boolean;
  editingPreviewIds: Set<string>;
  onStartEdit: (id: string) => void;
  onEditText: (item: Item, body: string) => void;
  onSaveEdit: (id: string) => void;
  onAdd: (parentId: string | null) => void;
  onOpenMenu: (target: ItemMenuTarget) => void;
  onSelectItem: (id: string) => void;
}) {
  const rows = treeRows(tree, branchRoot);
  const branchItem = branchRoot ? tree.visible.get(branchRoot) : undefined;
  const pending = sync.pendingItemIds();
  const restoring = new Set(
    sync.meta.queue
      .filter((e) => e.command.op === "restoreText")
      .map((e) => e.command.itemId),
  );
  const initialHash = useRef(location.hash);

  useEffect(() => {
    // Fragment navigation can run before the asynchronously loaded tree exists.
    if (!initialHash.current || initialHash.current !== location.hash) return;
    const target = document.getElementById(initialHash.current.slice(1));
    if (target) {
      target.scrollIntoView();
      initialHash.current = "";
    }
  }, [sync.data]);

  return (
    <main className="preview">
      <div className="view-heading">
        <div>
          <small>
            {editing ? "Preview · click any item to edit" : "Read-only preview"}
          </small>
          <h1>{branchItem ? title(tree, branchItem) : sync.space.name}</h1>
        </div>
        <div className="preview-heading-meta">
          <span>
            {rows.length} {rows.length === 1 ? "item" : "items"}
          </span>
        </div>
      </div>
      {branchRoot && !branchItem ? (
        <p>Item unavailable. Choose All items to view the workspace.</p>
      ) : !rows.length ? (
        <div className="empty">
          <p>No active items in this workspace.</p>
          {editing && (
            <button
              type="button"
              className="primary"
              onClick={() => onAdd(null)}
            >
              Create an item
            </button>
          )}
        </div>
      ) : (
        <div className="tree-canvas">
          {rows.map(({ item, depth }) => {
            const fresh = item.id === draftId;
            const disabled = !editing || restoring.has(item.id);
            const itemName = fresh ? "new item" : title(tree, item);
            return (
              <PreviewEntry
                key={item.id}
                sync={sync}
                tree={tree}
                item={item}
                depth={depth}
                name={itemName}
                active={item.id === activeId}
                fresh={fresh}
                isEditing={editingPreviewIds.has(item.id) && !disabled}
                canEdit={!disabled}
                disabled={disabled}
                pending={pending.has(item.id)}
                isBranchRoot={branchRoot === item.id}
                mode={tree.modes.get(item.id) ?? defaultSort}
                onStartEdit={onStartEdit}
                onEditText={onEditText}
                onSaveEdit={onSaveEdit}
                onAddFromPreview={onAdd}
                onOpenMenu={onOpenMenu}
                onJump={onSelectItem}
              />
            );
          })}
        </div>
      )}
    </main>
  );
}
