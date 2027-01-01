import { CaretDown, Check, Plus } from "@phosphor-icons/react";
import { useId, useEffect, useState, type KeyboardEvent } from "react";
import type { Space } from "@cms/core/model";
import { MenuPopup } from "./popup";
import type { ViewMode } from "./outline";

type Choice<T extends string> = {
  id: T;
  label: string;
  detail?: string;
  disabled?: boolean;
};

export function workspaceOptions(spaces: Space[], writableOnly = false) {
  return spaces.map(({ id, name, role }) => ({
    id,
    label: name,
    detail: role + " · " + id.slice(0, 6),
    disabled: writableOnly && role === "viewer",
  }));
}

type PickerAction = {
  label: string;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
};

type PickerProps<T extends string> = {
  label: string;
  value: T;
  options: Choice<T>[];
  disabled?: boolean;
  searchable?: boolean;
  onSelect: (value: T) => void | Promise<void>;
  onCreate?: (label: string) => void | Promise<void>;
  validate?: (label: string) => string | undefined;
  actions?: PickerAction[];
};

// Adapted from Notes' FilterablePicker. Keep popup state local so changing
// items or losing edit access also discards an unfinished search.
export function Picker<T extends string>(props: PickerProps<T>) {
  const { label, value, options, disabled } = props;
  const current = options.find((option) => option.id === value);
  const description = current?.detail
    ? current.label + " · " + current.detail
    : current?.label;
  const ambiguous =
    current?.detail &&
    options.some((o) => o.id !== value && o.label === current.label);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [pending, setPending] = useState(false);
  const open = !!anchor && !disabled;
  useEffect(() => {
    if (disabled) setAnchor(null);
  }, [disabled]);
  return (
    <>
      <button
        type="button"
        className="picker-trigger"
        aria-label={label}
        aria-description={description}
        title={description}
        aria-haspopup="dialog"
        aria-expanded={open}
        value={value}
        disabled={disabled || pending}
        onClick={(e) => setAnchor(open ? null : e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setAnchor(e.currentTarget);
          }
        }}
      >
        <span>{(ambiguous ? description : current?.label) ?? value}</span>
        <CaretDown size={14} weight="bold" aria-hidden />
      </button>
      {open && (
        <PickerPopup
          {...props}
          anchor={anchor}
          close={() => setAnchor(null)}
          run={async (action) => {
            setAnchor(null);
            const result = action();
            if (result) {
              setPending(true);
              try {
                await result;
              } finally {
                setPending(false);
              }
            }
          }}
        />
      )}
    </>
  );
}

function PickerPopup<T extends string>({
  anchor,
  close,
  run,
  options,
  value,
  label,
  searchable,
  onSelect,
  onCreate,
  validate,
  actions,
}: PickerProps<T> & {
  anchor: HTMLButtonElement;
  close: () => void;
  run: (action: () => void | Promise<void>) => Promise<void>;
}) {
  const id = useId();
  const [input, setInput] = useState("");
  const name = input.trim();
  const query = name.toLowerCase();
  const filter = searchable || !!onCreate;
  const matches = options.filter(
    (option) =>
      option.label.toLowerCase().includes(query) ||
      option.detail?.toLowerCase().includes(query),
  );
  const exact = matches.filter(
    (option) => option.label.trim().toLowerCase() === query,
  );
  const create = name && !exact.length && onCreate;
  const error = create ? validate?.(name) : undefined;
  const choose = (option: Choice<T>) => {
    if (option.disabled) return;
    if (option.id === value) close();
    else void run(() => onSelect(option.id));
  };
  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      if (exact.length === 1) choose(exact[0]);
      else if (create && !error) void run(() => create(name));
      else if (!onCreate && matches.length === 1) choose(matches[0]);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const rows = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>("input, button:enabled"),
    );
    const index = rows.indexOf(e.target as HTMLElement);
    rows[
      (index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length
    ]?.focus();
  }

  return (
    <MenuPopup
      open
      disableTransition
      anchorElement={anchor}
      container={anchor.closest("dialog") ?? undefined}
      strategy="fixed"
      placement={["bottom-start", "bottom-end", "top-start", "top-end"]}
      offset={6}
      className="sort-popup"
      initialFocus={
        filter
          ? 0
          : Math.max(
              0,
              matches
                .filter((o) => !o.disabled)
                .findIndex((o) => o.id === value),
            )
      }
      onClose={close}
    >
      <div
        role="dialog"
        aria-label={label + " options"}
        className="picker-panel"
        onKeyDown={keyDown}
      >
        {filter && (
          <input
            type="text"
            autoComplete="off"
            aria-label={
              onCreate
                ? "Find or create " + label.toLowerCase()
                : "Find " + label.toLowerCase()
            }
            aria-controls={id}
            placeholder={
              onCreate
                ? "Find or create " + label.toLowerCase() + "…"
                : "Filter…"
            }
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
        )}
        {name && exact.length > 1 && <small>Choose a match below.</small>}
        {error && <small role="alert">{error}</small>}
        {create && !error && (
          <button
            type="button"
            className="menu-item picker-create"
            onClick={() => void run(() => create(name))}
          >
            <Plus size={15} weight="bold" aria-hidden />
            <span>Create “{name}”</span>
          </button>
        )}
        <div id={id} role="listbox" aria-label={label}>
          {matches.map((option) => (
            <button
              type="button"
              key={option.id}
              value={option.id}
              className="menu-item"
              role="option"
              aria-selected={option.id === value}
              disabled={option.disabled}
              onClick={() => choose(option)}
            >
              <span>
                {option.label}
                {option.detail && <small>{option.detail}</small>}
              </span>
              {option.id === value && (
                <Check weight="bold" size={16} aria-hidden />
              )}
            </button>
          ))}
        </div>
        {!matches.length && !create && <small>No matches</small>}
        {!name && !!actions?.length && (
          <div className="picker-actions">
            {actions.map((action) => (
              <button
                type="button"
                key={action.label}
                className="menu-item"
                disabled={action.disabled}
                onClick={() => void run(action.onSelect)}
              >
                {action.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </MenuPopup>
  );
}

export function ViewPicker({
  mode,
  disabled,
  onSelect,
}: {
  mode: ViewMode;
  disabled: boolean;
  onSelect: (mode: ViewMode) => void;
}) {
  return (
    <Picker<ViewMode>
      label="View"
      options={[
        { id: "item", label: "Item" },
        { id: "preview", label: "Preview" },
      ]}
      value={mode}
      disabled={disabled}
      onSelect={onSelect}
    />
  );
}
