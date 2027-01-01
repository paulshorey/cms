import { Plus, User } from "@phosphor-icons/react";
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ViewMode } from "./outline";
import { ViewPicker } from "./picker";
import { MenuPopup } from "./popup";

export type HeaderMenuItem =
  | {
      kind: "button";
      label: string;
      disabled?: boolean;
      onSelect: () => void | Promise<void>;
    }
  | {
      kind: "link";
      label: string;
      href: string;
    };

export type HeaderMenuGroup = HeaderMenuItem[];

function HeaderMenu({
  heading,
  statusText,
  disabled,
  groups,
}: {
  heading: string;
  statusText: string;
  disabled?: boolean;
  groups: HeaderMenuGroup[];
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const open = !!anchor && !disabled;
  useEffect(() => {
    if (disabled) setAnchor(null);
  }, [disabled]);
  const close = () => setAnchor(null);

  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const rows = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, a[href]"),
    );
    if (!rows.length) return;
    const index = rows.indexOf(e.target as HTMLElement);
    rows[
      (index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length
    ]?.focus();
  }

  return (
    <>
      <button
        type="button"
        className="header-menu-trigger"
        aria-label="Account menu"
        title={heading}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={(e) => setAnchor(open ? null : e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setAnchor(e.currentTarget);
          }
        }}
      >
        <User size={18} weight="bold" aria-hidden />
      </button>
      {open && (
        <MenuPopup
          open
          disableTransition
          anchorElement={anchor}
          strategy="fixed"
          placement={["bottom-end", "top-end", "bottom-start", "top-start"]}
          offset={6}
          className="sort-popup"
          initialFocus={0}
          onClose={close}
        >
          <div
            role="dialog"
            aria-label="Account menu"
            className="item-menu-panel header-menu-panel"
            onKeyDown={keyDown}
          >
            <div className="menu-header">
              <strong title={heading}>{heading}</strong>
              <small className="header-menu-status">{statusText}</small>
            </div>
            {groups
              .filter((group) => group.length > 0)
              .map((group, index) => (
                <div className="menu-group" key={index}>
                  {group.map((item) =>
                    item.kind === "link" ? (
                      <a
                        key={item.label}
                        className="menu-item"
                        href={item.href}
                        onClick={close}
                      >
                        {item.label}
                      </a>
                    ) : (
                      <button
                        key={item.label}
                        type="button"
                        className="menu-item"
                        disabled={item.disabled}
                        onClick={() => {
                          close();
                          void item.onSelect();
                        }}
                      >
                        {item.label}
                      </button>
                    ),
                  )}
                </div>
              ))}
          </div>
        </MenuPopup>
      )}
    </>
  );
}

export function AppHeader({
  canAddRoot,
  onAddRoot,
  workspacePicker,
  mode,
  viewDisabled,
  onSelectView,
  statusText,
  menuTitle,
  menuDisabled,
  menuGroups,
}: {
  canAddRoot: boolean;
  onAddRoot: () => void;
  workspacePicker: ReactNode;
  mode: ViewMode;
  viewDisabled: boolean;
  onSelectView: (mode: ViewMode) => void;
  statusText: string;
  menuTitle: string;
  menuDisabled?: boolean;
  menuGroups: HeaderMenuGroup[];
}) {
  return (
    <header className="app-header">
      <button
        type="button"
        className="brand-new"
        disabled={!canAddRoot}
        title="New item in workspace root"
        onClick={onAddRoot}
      >
        <Plus size={20} weight="bold" aria-hidden />
        <span>jot.new</span>
      </button>
      {workspacePicker}
      <ViewPicker mode={mode} disabled={viewDisabled} onSelect={onSelectView} />
      <small className="header-status" role="status" title={statusText}>
        {statusText}
      </small>
      <HeaderMenu
        heading={menuTitle}
        statusText={statusText}
        disabled={menuDisabled}
        groups={menuGroups}
      />
    </header>
  );
}
