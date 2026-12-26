import { useContext, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowSquareOut,
  CaretRight,
  SortAscending,
} from "@phosphor-icons/react";
import { wouldCycle, type Item } from "@cms/core/model";
import { defaultSort } from "@cms/core/order";
import { itemPath, title, type Tree } from "./hierarchy";
import { uuid } from "./http";
import { MenuPopup } from "./popup";
import { SortPanel, sortLabel } from "./sort-menu";
import type { Sync } from "./sync";
import { TransferContext } from "./transfer-actions";

export type ItemMenuTarget = {
  id: string;
  anchor: HTMLButtonElement;
  source: "sidebar" | "preview";
};

type SubPanel = "actions" | "move" | "link" | "sort";

export function ItemMenu({
  target: { id, anchor, source },
  tree,
  sync,
  editing,
  connected,
  restoring,
  draftId,
  branchRoot,
  onClose,
  onAddChild,
  onAddSibling,
  onMove,
  onLink,
  onWrapChildren,
  onFocusBranch,
  onOpenItem,
  onArchive,
}: {
  target: ItemMenuTarget;
  tree: Tree;
  sync: Sync;
  editing: boolean;
  connected: boolean;
  restoring: boolean;
  draftId?: string;
  branchRoot?: string;
  onClose: () => void;
  onAddChild: (itemId: string) => void;
  onAddSibling: (item: Item) => void;
  onMove: (itemId: string, parentId: string | null) => void;
  onLink: (itemId: string, targetId: string) => void;
  onWrapChildren: (itemId: string) => void;
  onFocusBranch: (itemId?: string) => void;
  onOpenItem: (itemId: string) => void;
  onArchive: (itemId: string) => void;
}) {
  const [panel, setPanel] = useState<SubPanel>("actions");
  const [term, setTerm] = useState("");
  const actionsRef = useRef<HTMLDivElement>(null);
  const previousPanelRef = useRef<SubPanel>("actions");
  const transfers = useContext(TransferContext);
  useEffect(() => {
    const prev = previousPanelRef.current;
    previousPanelRef.current = panel;
    if (panel === "actions" && prev !== "actions") {
      actionsRef.current
        ?.querySelector<HTMLElement>("button:not(:disabled), a[href]")
        ?.focus();
    }
  }, [panel]);
  const item = tree.visible.get(id);
  if (!item || !anchor.isConnected) return null;

  const itemName = title(tree, item);
  const mode = tree.modes.get(item.id) ?? defaultSort;
  const childCount = (tree.children.get(item.id) ?? []).filter(
    (i) => i.id !== draftId,
  ).length;
  const isFocusedBranch = branchRoot === item.id;

  function itemBreadcrumb(targetItem: Item) {
    const parts = [title(tree, targetItem)];
    let p = targetItem.parentId;
    while (p) {
      const parent = tree.visible.get(p);
      if (!parent) break;
      parts.unshift(title(tree, parent));
      p = parent.parentId;
    }
    return parts.join(" / ");
  }

  return (
    <MenuPopup
      open
      disableTransition
      anchorElement={anchor}
      placement={["bottom-end", "top-end", "bottom-start", "top-start"]}
      offset={4}
      onClose={onClose}
      initialFocus={0}
      className="sort-popup"
    >
      {panel === "sort" ? (
        <SortPanel
          id={item.id}
          tree={tree}
          sync={sync}
          close={onClose}
          onBack={() => setPanel("actions")}
          draftId={draftId}
        />
      ) : panel === "move" || panel === "link" ? (
        <div
          className="item-menu-panel"
          role="dialog"
          aria-label={panel === "move" ? "Move under" : "Link to"}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setPanel("actions");
            }
          }}
        >
          <div className="sort-heading">
            <button
              type="button"
              className="menu-back"
              onClick={() => setPanel("actions")}
              aria-label="Back to item options"
            >
              <ArrowLeft size={14} aria-hidden />
              Back
            </button>
            <strong>{panel === "move" ? "Move under" : "Link to"}</strong>
            <small>{itemName}</small>
          </div>
          <input
            className="menu-search"
            autoFocus
            type="search"
            placeholder="Find an item…"
            aria-label="Find an item"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
          />
          <div className="menu-picker-list">
            {panel === "move" ? (
              <button
                type="button"
                className="menu-item"
                disabled={!editing}
                onClick={() => {
                  onMove(item.id, null);
                  onClose();
                }}
              >
                Workspace root
              </button>
            ) : (
              term.trim() && (
                <button
                  type="button"
                  className="menu-item"
                  disabled={!editing}
                  onClick={() => {
                    const targetId = uuid();
                    if (
                      sync.enqueue({
                        op: "create",
                        itemId: targetId,
                        data: {
                          body: term.trim(),
                          parentId: item.parentId,
                        },
                      })
                    ) {
                      onLink(item.id, targetId);
                    }
                    onClose();
                  }}
                >
                  Create and link “{term.trim()}”
                </button>
              )
            )}
            {Array.from(tree.visible.values())
              .filter(
                (candidate) =>
                  candidate.id !== item.id &&
                  candidate.id !== draftId &&
                  (panel === "link"
                    ? !tree.outgoing.get(item.id)?.includes(candidate.id)
                    : !wouldCycle(tree.visible, item.id, candidate.id)) &&
                  itemBreadcrumb(candidate)
                    .toLowerCase()
                    .includes(term.trim().toLowerCase()),
              )
              .map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  className="menu-item"
                  disabled={!editing}
                  onClick={() => {
                    if (panel === "move") onMove(item.id, candidate.id);
                    else onLink(item.id, candidate.id);
                    onClose();
                  }}
                >
                  {itemBreadcrumb(candidate)}
                </button>
              ))}
          </div>
        </div>
      ) : (
        <div
          ref={actionsRef}
          className="item-menu-panel"
          role="dialog"
          aria-label={"Options for " + itemName}
        >
          <div className="menu-header">
            <strong title={itemName}>{itemName}</strong>
          </div>
          <div className="menu-group">
            <button
              type="button"
              className="menu-item"
              disabled={!editing}
              onClick={() => {
                onClose();
                onAddChild(item.id);
              }}
            >
              <span>+ Child</span>
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!editing}
              onClick={() => {
                onClose();
                onAddSibling(item);
              }}
            >
              <span>+ Sibling</span>
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!editing}
              onClick={() => {
                setTerm("");
                setPanel("move");
              }}
            >
              <span>Move under…</span>
              <CaretRight size={13} aria-hidden />
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!editing}
              onClick={() => {
                setTerm("");
                setPanel("link");
              }}
            >
              <span>Link to…</span>
              <CaretRight size={13} aria-hidden />
            </button>
          </div>
          <div className="menu-group">
            <button
              type="button"
              className="menu-item"
              disabled={!editing}
              onClick={() => setPanel("sort")}
            >
              <span className="menu-item-label">
                <SortAscending size={14} aria-hidden />
                Sort children
              </span>
              <span className="menu-meta">
                {sortLabel(mode)}
                <CaretRight size={13} aria-hidden />
              </span>
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!editing || childCount === 0}
              title={
                childCount === 0
                  ? "Add children to this item first"
                  : "Create a new child item and move all children inside it"
              }
              onClick={() => {
                onClose();
                onWrapChildren(item.id);
              }}
            >
              <span>
                {childCount > 0
                  ? `Move ${childCount} ${childCount === 1 ? "child" : "children"} into new item…`
                  : "Move children into new item…"}
              </span>
              {childCount === 0 && <small className="menu-meta">None</small>}
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                onClose();
                onFocusBranch(isFocusedBranch ? undefined : item.id);
              }}
            >
              <span>{isFocusedBranch ? "Show all items" : "Focus branch"}</span>
            </button>
          </div>
          {source === "preview" && (
            <div className="menu-group">
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  onClose();
                  onOpenItem(item.id);
                }}
              >
                <span>Open item details</span>
              </button>
              <a
                className="menu-item menu-link"
                href={itemPath(sync.space.id, item.id)}
                target="_blank"
                rel="noopener"
                onClick={onClose}
              >
                <span>Open in new tab</span>
                <ArrowSquareOut size={13} aria-hidden />
              </a>
            </div>
          )}
          <div className="menu-group">
            {transfers && (
              <>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onClose();
                    transfers.open({
                      mode: "backup",
                      item: item.id,
                      workspace: transfers.workspace,
                    });
                  }}
                >
                  <span>Backup branch</span>
                </button>
                {!transfers.backupOnly && (
                  <button
                    type="button"
                    className="menu-item"
                    disabled={!transfers.canRestore}
                    title={
                      transfers.canRestore
                        ? "Restore under this item"
                        : "Requires edit access"
                    }
                    onClick={() => {
                      onClose();
                      transfers.open({
                        mode: "restore",
                        item: item.id,
                        workspace: transfers.workspace,
                      });
                    }}
                  >
                    <span>Restore under item</span>
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              className="menu-item menu-danger"
              disabled={!connected || restoring}
              onClick={() => {
                onClose();
                onArchive(item.id);
              }}
            >
              <span>Archive</span>
            </button>
          </div>
        </div>
      )}
    </MenuPopup>
  );
}
