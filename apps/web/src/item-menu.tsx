import { useContext, useEffect, useRef, useState } from "react";
import {
  ArrowSquareOut,
  CaretRight,
  SortAscending,
} from "@phosphor-icons/react";
import type { Item } from "@cms/core/model";
import { defaultSort } from "@cms/core/order";
import { itemPath, title, type Tree } from "./hierarchy";
import { MenuPopup } from "./popup";
import { SortPanel, sortLabel } from "./sort-menu";
import type { Sync } from "./sync";
import { TransferContext } from "./transfer-actions";

export type ItemMenuTarget = {
  id: string;
  anchor: HTMLButtonElement;
  source: "sidebar" | "preview" | "main";
};

type SubPanel = "actions" | "sort";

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
  onOpenMove,
  onOpenLink,
  onOpenHistory,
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
  onOpenMove: (itemId: string) => void;
  onOpenLink: (itemId: string) => void;
  onOpenHistory: (itemId: string) => void;
  onWrapChildren: (itemId: string) => void;
  onFocusBranch: (itemId?: string) => void;
  onOpenItem: (itemId: string) => void;
  onArchive: (itemId: string) => void;
}) {
  const [panel, setPanel] = useState<SubPanel>("actions");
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

  const isDraft = item.id === draftId;
  const itemName = isDraft ? "New item" : title(tree, item);
  const mode = tree.modes.get(item.id) ?? defaultSort;
  const childCount = (tree.children.get(item.id) ?? []).filter(
    (i) => i.id !== draftId,
  ).length;
  const isFocusedBranch = branchRoot === item.id;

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
              disabled={!editing || isDraft}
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
              disabled={!editing || isDraft}
              onClick={() => {
                onClose();
                onOpenMove(item.id);
              }}
            >
              <span>Move under…</span>
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!editing}
              onClick={() => {
                onClose();
                onOpenLink(item.id);
              }}
            >
              <span>Link to…</span>
            </button>
          </div>
          <div className="menu-group">
            <button
              type="button"
              className="menu-item"
              disabled={!editing || isDraft}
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
              disabled={!editing || isDraft || childCount === 0}
              title={
                isDraft
                  ? "Save this item first"
                  : childCount === 0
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
              disabled={isDraft}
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
            {!sync.guest && (
              <button
                type="button"
                className="menu-item"
                disabled={!connected || isDraft || item.version === "0"}
                title={
                  isDraft || item.version === "0"
                    ? "Save this item before viewing history"
                    : !connected
                      ? "Connect to view history"
                      : undefined
                }
                onClick={() => {
                  onClose();
                  onOpenHistory(item.id);
                }}
              >
                <span>History</span>
              </button>
            )}
            {transfers && (
              <>
                <button
                  type="button"
                  className="menu-item"
                  disabled={isDraft}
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
                    disabled={!transfers.canRestore || isDraft}
                    title={
                      isDraft
                        ? "Save this item first"
                        : transfers.canRestore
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
              disabled={!connected || restoring || isDraft}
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
