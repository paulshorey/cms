import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  CaretDown,
  DotsSixVertical,
  DotsThree,
  Keyboard,
  SortAscending,
} from "@phosphor-icons/react";
import type { Item } from "@cms/core/model";
import { defaultSort, type SortMode } from "@cms/core/order";
import {
  MAX_ITEM_BODY_LENGTH,
  joinFirstLine,
  normalizeSingleLine,
  splitFirstLine,
} from "./first-line";
import { title, treeRows, type Tree } from "./hierarchy";
import type { ItemMenuTarget } from "./item-menu";
import { MenuPopup } from "./popup";
import { sortLabel, type MenuTarget } from "./sort-menu";
import type { Sync } from "./sync";
import { useTreeMove } from "./tree-move";
import { topLevelSelection } from "./tree-ops";

type SidebarRowActions = {
  toggleCollapse: (id: string) => void;
  toggleSelect: (id: string, shift: boolean) => void;
  clickTitle: (id: string) => void;
  editText: (item: Item, body: string) => void;
  finishInlineEdit: (id: string, focusTitle?: boolean) => void;
  stepInlineEdit: (id: string, delta: -1 | 1) => void;
  addFromInline: (parentId: string | null) => void;
  openMenu: (target: ItemMenuTarget) => void;
};

function SidebarFirstLineEditor({
  item,
  name,
  fresh,
  disabled,
  isBranchRoot,
  actions,
}: {
  item: Item;
  name: string;
  fresh: boolean;
  disabled: boolean;
  isBranchRoot: boolean;
  actions: SidebarRowActions;
}) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const [session, setSession] = useState(() => {
    const parts = splitFirstLine(item.body);
    return {
      prefix: parts.prefix,
      rest: parts.rest,
      line: parts.firstLine,
    };
  });
  const lastWrittenBody = useRef(item.body);

  // If an external change (e.g. conflict resolution or history restore)
  // updates item.body while editing, re-sync the pinned first-line lens.
  useEffect(() => {
    if (item.body === lastWrittenBody.current) return;
    const parts = splitFirstLine(item.body);
    lastWrittenBody.current = item.body;
    setSession({
      prefix: parts.prefix,
      rest: parts.rest,
      line: parts.firstLine,
    });
  }, [item.body]);

  useLayoutEffect(() => {
    const field = textRef.current;
    if (!field) return;
    field.focus();
    const end = field.value.length;
    try {
      field.setSelectionRange(end, end);
    } catch {
      // Ignore if selection isn't supported.
    }
  }, []);

  useLayoutEffect(() => {
    const field = textRef.current;
    if (!field || CSS.supports("field-sizing", "content")) return;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + 2 + "px";
  }, [session.line]);

  const hasMoreLines = session.rest.trim().length > 0;
  const maxFirstLine = Math.max(
    0,
    MAX_ITEM_BODY_LENGTH - session.prefix.length - session.rest.length,
  );

  return (
    <div className="sidebar-edit-wrap">
      <textarea
        ref={textRef}
        className="sidebar-edit"
        rows={1}
        maxLength={maxFirstLine}
        placeholder={fresh ? "Type to save…" : name}
        aria-label={"Sidebar text for " + name}
        aria-describedby={hasMoreLines ? hintId : undefined}
        title={
          hasMoreLines
            ? "Editing first line only (body below is preserved) · Enter to finish"
            : "Press Enter to finish"
        }
        readOnly={disabled}
        value={session.line}
        onChange={(e) => {
          const nextLine = normalizeSingleLine(e.target.value).slice(
            0,
            maxFirstLine,
          );
          setSession((prev) => ({ ...prev, line: nextLine }));
          if (!nextLine.trim()) {
            // Hold empty input locally during Cmd/Ctrl+A -> Backspace -> retype
            // so lines below never jump into the title.
            if (fresh) {
              lastWrittenBody.current = nextLine;
              actions.editText(item, nextLine);
            }
            return;
          }
          const nextBody = joinFirstLine(session, nextLine);
          lastWrittenBody.current = nextBody;
          actions.editText(item, nextBody);
        }}
        onBlur={() => actions.finishInlineEdit(item.id)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            actions.finishInlineEdit(item.id, true);
            return;
          }
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.ctrlKey || e.metaKey) {
              if (!disabled && !fresh) {
                actions.addFromInline(
                  e.shiftKey || isBranchRoot ? item.id : item.parentId,
                );
              }
              return;
            }
            actions.finishInlineEdit(item.id, true);
            return;
          }
          if (disabled) return;
          if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            actions.stepInlineEdit(item.id, e.key === "ArrowDown" ? 1 : -1);
          }
        }}
      />
      {hasMoreLines && (
        <small id={hintId} className="sidebar-edit-hint">
          1st line · Enter to finish
        </small>
      )}
    </div>
  );
}

const SidebarRow = memo(
  function SidebarRow({
    item,
    depth,
    name,
    active,
    armed,
    inlineEditing,
    fresh,
    disabled,
    syncFailed,
    pending,
    dragMode,
    selected,
    hasChildren,
    expanded,
    searchActive,
    isBranchRoot,
    drop,
    mode,
    actions,
  }: {
    item: Item;
    depth: number;
    name: string;
    active: boolean;
    armed: boolean;
    inlineEditing: boolean;
    fresh: boolean;
    disabled: boolean;
    syncFailed: boolean;
    pending: boolean;
    dragMode: boolean;
    selected: boolean;
    hasChildren: boolean;
    expanded: boolean;
    searchActive: boolean;
    isBranchRoot: boolean;
    drop?: string;
    mode: SortMode;
    actions: SidebarRowActions;
  }) {
    const shift = useRef(false);

    return (
      <div
        className={
          "row" + (active ? " active" : "") + (inlineEditing ? " editing" : "")
        }
        data-depth={depth}
        data-drop={drop}
        data-selected={selected ? "true" : undefined}
        data-item-id={item.id}
        style={{
          paddingLeft: depth * 12,
          minWidth: depth * 12 + 160,
        }}
      >
        {dragMode && (
          <>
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
                actions.toggleSelect(item.id, withShift);
              }}
            />
            <button
              className="move-grip"
              type="button"
              aria-label={"Move branch " + name}
              title="Drag to move · Space for keyboard controls"
              disabled={disabled || fresh}
            >
              <DotsSixVertical size={15} weight="bold" aria-hidden />
            </button>
          </>
        )}
        <button
          type="button"
          className="toggle"
          aria-label={"Toggle " + name}
          aria-expanded={hasChildren ? expanded : undefined}
          disabled={!hasChildren || searchActive}
          onClick={() => actions.toggleCollapse(item.id)}
        >
          {hasChildren ? (expanded ? "▾" : "▸") : "·"}
        </button>
        {inlineEditing ? (
          <SidebarFirstLineEditor
            item={item}
            name={name}
            fresh={fresh}
            disabled={disabled}
            isBranchRoot={isBranchRoot}
            actions={actions}
          />
        ) : (
          <button
            type="button"
            className="title"
            disabled={syncFailed}
            title={armed && !disabled ? `${name} · Click again to edit` : name}
            aria-current={active ? "page" : undefined}
            onClick={() => actions.clickTitle(item.id)}
          >
            {item.taskStatus === "done" ? "✓ " : ""}
            {name}
          </button>
        )}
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
              actions.openMenu({
                id: item.id,
                anchor: e.currentTarget,
                source: "sidebar",
              })
            }
          >
            <DotsThree size={16} weight="bold" aria-hidden />
          </button>
        )}
      </div>
    );
  },
  (a, b) =>
    a.item.id === b.item.id &&
    a.item.body === b.item.body &&
    a.item.parentId === b.item.parentId &&
    a.item.taskStatus === b.item.taskStatus &&
    a.depth === b.depth &&
    a.name === b.name &&
    a.active === b.active &&
    a.armed === b.armed &&
    a.inlineEditing === b.inlineEditing &&
    a.fresh === b.fresh &&
    a.disabled === b.disabled &&
    a.syncFailed === b.syncFailed &&
    a.pending === b.pending &&
    a.dragMode === b.dragMode &&
    a.selected === b.selected &&
    a.hasChildren === b.hasChildren &&
    a.expanded === b.expanded &&
    a.searchActive === b.searchActive &&
    a.isBranchRoot === b.isBranchRoot &&
    a.drop === b.drop &&
    a.mode === b.mode &&
    a.actions === b.actions,
);

export function Sidebar({
  sync,
  tree,
  activeId,
  draftId,
  branchRoot,
  collapsed,
  setCollapsed,
  search,
  setSearch,
  editing,
  editingSidebarId,
  setEditingSidebarId,
  armedSidebarId,
  setArmedSidebarId,
  onSelectItem,
  onAdd,
  onEditText,
  onDiscardBlankDraft,
  onOpenItemMenu,
  onOpenSortMenu,
  onGroupSelected,
  onFocusBranch,
  onExpandParent,
  moveNotice,
  onReportMove,
}: {
  sync: Sync;
  tree: Tree;
  activeId?: string;
  draftId?: string;
  branchRoot?: string;
  collapsed: Set<string>;
  setCollapsed: Dispatch<SetStateAction<Set<string>>>;
  search: string;
  setSearch: (q: string) => void;
  editing: boolean;
  editingSidebarId?: string;
  setEditingSidebarId: Dispatch<SetStateAction<string | undefined>>;
  armedSidebarId?: string;
  setArmedSidebarId: Dispatch<SetStateAction<string | undefined>>;
  onSelectItem: (id: string) => void;
  onAdd: (parentId: string | null, inlineSidebar?: boolean) => void;
  onEditText: (item: Item, body: string) => void;
  onDiscardBlankDraft: (id: string) => string | undefined;
  onOpenItemMenu: (target: ItemMenuTarget) => void;
  onOpenSortMenu: (target: MenuTarget) => void;
  onGroupSelected: (itemIds: string[], clear: () => void) => void;
  onFocusBranch: (id?: string) => void;
  onExpandParent: (parentId: string | null) => void;
  moveNotice?: string;
  onReportMove?: (msg: string) => void;
}) {
  const [dragMode, setDragMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | undefined>(undefined);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const sidebarBodyId = useId();
  const shortcutsBtnRef = useRef<HTMLButtonElement>(null);

  const rows = treeRows(tree, branchRoot, collapsed, search);
  const branchItem = branchRoot ? tree.visible.get(branchRoot) : undefined;
  const activeItem = activeId ? tree.visible.get(activeId) : undefined;
  const searchActive = !!search.trim();

  const pending = sync.pendingItemIds();
  const restoring = new Set(
    sync.meta.queue
      .filter((e) => e.command.op === "restoreText")
      .map((e) => e.command.itemId),
  );

  function clearSelection() {
    setSelected(new Set());
    anchor.current = undefined;
  }

  useEffect(() => {
    clearSelection();
  }, [branchRoot, sync.space.id]);

  useEffect(() => {
    if (!dragMode || !editing) clearSelection();
  }, [dragMode, editing]);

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

  const { canvas, handlers, indicator, feedback, report } = useTreeMove(
    sync,
    tree,
    rows,
    draftId,
    visibleSelected,
    topSelected,
    (usedSelection, targetParentId) => {
      if (usedSelection) clearSelection();
      if (targetParentId) onExpandParent(targetParentId);
    },
    dragMode && editing,
  );

  useEffect(() => {
    if (moveNotice) {
      report(moveNotice);
      onReportMove?.("");
    }
  }, [moveNotice, report, onReportMove]);

  useEffect(() => {
    const list = canvas.current;
    const focusTarget = draftId ?? activeId;
    if (!list || !focusTarget || searchActive) return;
    const el = list.querySelector<HTMLElement>(
      '[data-item-id="' + focusTarget + '"]',
    );
    if (!el) return;
    const box = list.getBoundingClientRect();
    const rowBox = el.getBoundingClientRect();
    if (rowBox.top < box.top) {
      list.scrollTop -= box.top - rowBox.top;
    } else if (rowBox.bottom > box.bottom) {
      list.scrollTop += rowBox.bottom - box.bottom;
    }
  }, [activeId, draftId, searchActive, mobileExpanded]);

  const latestRef = useRef({
    rows,
    savedRowIds,
    savedSet,
    editing,
    restoring,
    activeId,
    armedSidebarId,
    draftId,
    sync,
    onSelectItem,
    onAdd,
    onEditText,
    onDiscardBlankDraft,
    onOpenItemMenu,
    setCollapsed,
    setEditingSidebarId,
    setArmedSidebarId,
  });
  latestRef.current = {
    rows,
    savedRowIds,
    savedSet,
    editing,
    restoring,
    activeId,
    armedSidebarId,
    draftId,
    sync,
    onSelectItem,
    onAdd,
    onEditText,
    onDiscardBlankDraft,
    onOpenItemMenu,
    setCollapsed,
    setEditingSidebarId,
    setArmedSidebarId,
  };

  const rowActions = useRef<SidebarRowActions>({
    toggleCollapse: (id) => {
      latestRef.current.setCollapsed((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    },
    toggleSelect: (id, shift) => {
      const { savedRowIds: ids, savedSet: allowed } = latestRef.current;
      const prevAnchor = anchor.current;
      anchor.current = id;
      setSelected((prev) => {
        const next = new Set<string>();
        for (const x of prev) if (allowed.has(x)) next.add(x);
        const checked = !next.has(id);
        if (shift && prevAnchor && prevAnchor !== id) {
          const from = ids.indexOf(prevAnchor);
          const to = ids.indexOf(id);
          if (from >= 0 && to >= 0) {
            const [start, end] = from < to ? [from, to] : [to, from];
            for (let i = start; i <= end; i++) {
              if (checked) next.add(ids[i]);
              else next.delete(ids[i]);
            }
            return next;
          }
        }
        if (checked) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    clickTitle: (id) => {
      const cur = latestRef.current;
      if (
        cur.armedSidebarId === id &&
        cur.activeId === id &&
        cur.editing &&
        !cur.restoring.has(id)
      ) {
        cur.setEditingSidebarId(id);
        return;
      }
      cur.setEditingSidebarId(undefined);
      cur.setArmedSidebarId(id);
      cur.onSelectItem(id);
    },
    editText: (item, body) => {
      latestRef.current.onEditText(item, body);
    },
    finishInlineEdit: (id, focusTitle) => {
      const cur = latestRef.current;
      cur.setEditingSidebarId((prev) => (prev === id ? undefined : prev));
      let focusId: string | undefined = id;
      if (cur.draftId === id) {
        focusId = cur.onDiscardBlankDraft(id);
      } else if (cur.sync.meta.queue.length && cur.sync.online) {
        void cur.sync.sync();
      }
      if (focusTitle && focusId) {
        requestAnimationFrame(() => {
          canvas.current
            ?.querySelector<HTMLButtonElement>(
              '[data-item-id="' + focusId + '"] button.title',
            )
            ?.focus();
        });
      }
    },
    stepInlineEdit: (id, delta) => {
      const cur = latestRef.current;
      const idx = cur.rows.findIndex((r) => r.item.id === id);
      const next = cur.rows[idx + delta];
      if (!next || cur.restoring.has(next.item.id)) return;
      cur.setArmedSidebarId(next.item.id);
      cur.setEditingSidebarId(next.item.id);
      cur.onSelectItem(next.item.id);
    },
    addFromInline: (parentId) => {
      latestRef.current.onAdd(parentId, true);
    },
    openMenu: (target) => {
      latestRef.current.onOpenItemMenu(target);
    },
  });

  const parentBranchTarget = branchRoot
    ? (branchItem?.parentId ?? null)
    : (activeItem?.parentId ?? null);
  const canGoParentBranch = !sync.failed && parentBranchTarget !== null;
  const canShowAllItems = !sync.failed && (!!branchRoot || searchActive);
  const currentSortMode = tree.modes.get(branchItem?.id ?? null) ?? defaultSort;
  const activeParentItem = activeItem?.parentId
    ? tree.visible.get(activeItem.parentId)
    : undefined;
  const mobileHeading = activeItem
    ? activeParentItem
      ? title(tree, activeParentItem)
      : sync.space.name
    : branchItem
      ? title(tree, branchItem)
      : sync.space.name;
  const asideClass = [
    dragMode ? "drag-mode" : "",
    mobileExpanded ? "mobile-expanded" : "mobile-collapsed",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <aside className={asideClass}>
      <button
        type="button"
        className="sidebar-mobile-toggle"
        aria-label={"Outline: " + mobileHeading}
        aria-expanded={mobileExpanded}
        aria-controls={sidebarBodyId}
        onClick={() =>
          setMobileExpanded((open) => {
            if (open) setShowShortcuts(false);
            return !open;
          })
        }
      >
        <span className="sidebar-mobile-label" title={mobileHeading}>
          {mobileHeading}
        </span>
        <CaretDown
          size={16}
          weight="bold"
          className="sidebar-mobile-caret"
          aria-hidden
        />
      </button>
      <div id={sidebarBodyId} className="sidebar-body">
        <div className="sidebar-top">
          <div className="sidebar-search-row">
            <input
              type="search"
              placeholder="Search items"
              aria-label="Search items"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button
              type="button"
              className="primary sidebar-new"
              disabled={!editing}
              onClick={() => onAdd(branchRoot ?? null, false)}
            >
              + New item
            </button>
          </div>
          <div
            className="sidebar-toolbar"
            role="toolbar"
            aria-label="Outline controls"
          >
            <button
              type="button"
              className={"sidebar-btn" + (dragMode ? " active-toggle" : "")}
              aria-pressed={dragMode}
              disabled={!editing}
              title={
                dragMode
                  ? "Hide drag handles and checkboxes"
                  : "Show drag handles and checkboxes to reorder or move items"
              }
              onClick={() => setDragMode((v) => !v)}
            >
              <DotsSixVertical size={13} weight="bold" aria-hidden />
              {dragMode ? "Done dragging" : "Drag to order"}
            </button>
            <button
              type="button"
              className="sidebar-btn sort-trigger"
              disabled={!editing || !!(branchRoot && !branchItem)}
              aria-haspopup="dialog"
              aria-label={branchItem ? "Sort this branch" : "Sort workspace"}
              title={
                (branchItem ? "Sort this branch" : "Sort workspace") +
                " · " +
                sortLabel(currentSortMode)
              }
              onClick={(e) =>
                onOpenSortMenu({
                  id: branchItem?.id ?? null,
                  anchor: e.currentTarget,
                })
              }
            >
              <SortAscending size={13} aria-hidden />
              {sortLabel(currentSortMode)}
            </button>
            <button
              type="button"
              className="sidebar-btn"
              disabled={!canGoParentBranch}
              title="Move up to the parent branch"
              onClick={() => {
                if (parentBranchTarget) onFocusBranch(parentBranchTarget);
              }}
            >
              Parent branch
            </button>
            <button
              type="button"
              className="sidebar-btn"
              disabled={!canShowAllItems}
              title="Show all items in this workspace"
              onClick={() => {
                setSearch("");
                onFocusBranch(undefined);
              }}
            >
              All items
            </button>
            <button
              type="button"
              className="sidebar-btn"
              disabled={!collapsed.size}
              onClick={() => {
                setSearch("");
                setCollapsed(new Set());
              }}
            >
              Expand all
            </button>
            <button
              type="button"
              className="sidebar-btn"
              onClick={() => {
                setSearch("");
                setCollapsed(
                  new Set(
                    [...tree.children.keys()].filter((k): k is string => !!k),
                  ),
                );
              }}
            >
              Collapse all
            </button>
            <button
              ref={shortcutsBtnRef}
              type="button"
              className="sidebar-btn"
              aria-haspopup="dialog"
              aria-expanded={showShortcuts}
              title="Keyboard shortcuts and editing tips"
              onClick={() => setShowShortcuts((v) => !v)}
            >
              <Keyboard size={13} aria-hidden />
              Shortcuts
            </button>
          </div>
          {showShortcuts && shortcutsBtnRef.current && (
            <MenuPopup
              open
              disableTransition
              anchorElement={shortcutsBtnRef.current}
              placement={["bottom-start", "bottom-end", "top-start", "top-end"]}
              offset={6}
              onClose={() => setShowShortcuts(false)}
              className="sort-popup"
            >
              <div
                className="shortcuts-panel"
                role="dialog"
                aria-label="Shortcuts"
              >
                <strong>Shortcuts &amp; tips</strong>
                <ul>
                  <li>
                    <strong>Sidebar edit:</strong> Click an item once to select,
                    click a second time to edit its first line inline (body
                    below stays safe; auto-saves). Press <kbd>Enter</kbd> or{" "}
                    <kbd>Esc</kbd> to finish.
                  </li>
                  <li>
                    <strong>Preview edit:</strong> Click any item text once to
                    edit; click <strong>Save</strong> to close.
                  </li>
                  <li>
                    <strong>Navigate rows:</strong> <kbd>Alt</kbd> +{" "}
                    <kbd>↑</kbd>/<kbd>↓</kbd> moves between inline editors.
                  </li>
                  <li>
                    <strong>Quick add:</strong> <kbd>Cmd/Ctrl</kbd> +{" "}
                    <kbd>Enter</kbd> adds a sibling (<kbd>+ Shift</kbd> for a
                    child). In Preview and Item view, <kbd>Enter</kbd> inserts a
                    newline.
                  </li>
                  <li>
                    <strong>Reorder &amp; multi-move:</strong> Toggle{" "}
                    <strong>Drag to order</strong> to reveal handles and
                    checkboxes (<kbd>Shift</kbd>+click for a range). Drop on a
                    row’s center to nest or edges to place before/after.
                  </li>
                  <li>
                    <strong>Keyboard move:</strong> Press <kbd>Space</kbd> on a
                    drag handle (<kbd>↑</kbd>/<kbd>↓</kbd> row, <kbd>←</kbd>/
                    <kbd>→</kbd> placement, <kbd>Home</kbd> root,{" "}
                    <kbd>Enter</kbd> drop, <kbd>Esc</kbd> cancel).
                  </li>
                </ul>
              </div>
            </MenuPopup>
          )}
          {branchRoot && (
            <div className="branch-bar">
              <small title={branchItem ? title(tree, branchItem) : undefined}>
                Branch:{" "}
                <strong>
                  {branchItem ? title(tree, branchItem) : "Unavailable"}
                </strong>
              </small>
              <button
                type="button"
                className="sidebar-btn"
                onClick={() => onFocusBranch(undefined)}
              >
                Show all
              </button>
            </div>
          )}
          {dragMode && visibleSelected.size > 0 && (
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
              </span>
              <div className="selection-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={!editing || !topSelected.length}
                  onClick={() => onGroupSelected(topSelected, clearSelection)}
                >
                  Group into new item…
                </button>
                <button type="button" onClick={clearSelection}>
                  Clear
                </button>
              </div>
            </div>
          )}
        </div>

        {branchRoot && !branchItem ? (
          <p className="sidebar-empty">
            Item unavailable. Choose All items to view the workspace.
          </p>
        ) : (
          <nav
            ref={canvas}
            aria-label="Outline"
            className={
              rows.length > 300 ? "sidebar-tree long-tree" : "sidebar-tree"
            }
            {...handlers}
          >
            {rows.map(({ item: i, depth }) => {
              const hasKids = !!tree.children.get(i.id)?.length;
              const expanded = searchActive || !collapsed.has(i.id);
              const itemName = i.id === draftId ? "new item" : title(tree, i);
              return (
                <SidebarRow
                  key={i.id}
                  item={i}
                  depth={depth}
                  name={itemName}
                  active={i.id === activeId}
                  armed={i.id === armedSidebarId && i.id === activeId}
                  inlineEditing={editingSidebarId === i.id}
                  fresh={i.id === draftId}
                  disabled={!editing || restoring.has(i.id)}
                  syncFailed={sync.failed}
                  pending={pending.has(i.id)}
                  dragMode={dragMode}
                  selected={visibleSelected.has(i.id)}
                  hasChildren={hasKids}
                  expanded={expanded}
                  searchActive={searchActive}
                  isBranchRoot={branchRoot === i.id}
                  drop={indicator(i.id)}
                  mode={tree.modes.get(i.id) ?? defaultSort}
                  actions={rowActions.current}
                />
              );
            })}
            {!rows.length && (
              <p className="sidebar-empty">
                {searchActive ? "No matching items" : "Your outline is empty."}
              </p>
            )}
          </nav>
        )}
        {dragMode && editing && (
          <div className="sidebar-drag-footer">{feedback}</div>
        )}
      </div>
    </aside>
  );
}
