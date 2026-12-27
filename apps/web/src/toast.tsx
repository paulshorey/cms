import { useEffect, useRef, useSyncExternalStore } from "react";
import { CheckCircle, Warning, WarningCircle, X } from "@phosphor-icons/react";

export type ToastVariant = "success" | "warning" | "error";

export const TOAST_DURATION_MS: Record<ToastVariant, number> = {
  success: 5_000,
  warning: 10_000,
  error: 20_000,
};

export type ToastAction = {
  label: string;
  disabled?: boolean;
  onClick: () => void;
};

export type ToastOptions = {
  id?: string;
  variant?: ToastVariant;
  duration?: number;
  action?: ToastAction;
  onDismiss?: (reason: "manual" | "auto") => void;
};

export type ToastUpdate = {
  message?: string;
  variant?: ToastVariant;
  action?: ToastAction;
  onDismiss?: (reason: "manual" | "auto") => void;
};

type ToastItem = {
  id: string;
  version: number;
  message: string;
  variant: ToastVariant;
  duration: number;
  action?: ToastAction;
  onDismiss?: (reason: "manual" | "auto") => void;
};

let nextId = 1;
let toasts: ToastItem[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return toasts;
}

function show(message: string, options: ToastOptions = {}): string {
  const variant = options.variant ?? "warning";
  const duration = options.duration ?? TOAST_DURATION_MS[variant];
  const id = options.id ?? `toast-${nextId++}`;
  const existing = toasts.find((t) => t.id === id);
  const item: ToastItem = {
    id,
    version: (existing?.version ?? 0) + 1,
    message,
    variant,
    duration,
    action: options.action,
    onDismiss: options.onDismiss,
  };
  toasts = existing
    ? toasts.map((t) => (t.id === id ? item : t))
    : [...toasts, item];
  emit();
  return id;
}

function update(id: string, patch: ToastUpdate) {
  const existing = toasts.find((t) => t.id === id);
  if (!existing) return;
  const next: ToastItem = {
    ...existing,
    ...(patch.message !== undefined ? { message: patch.message } : {}),
    ...(patch.variant !== undefined ? { variant: patch.variant } : {}),
    ...("action" in patch ? { action: patch.action } : {}),
    ...("onDismiss" in patch ? { onDismiss: patch.onDismiss } : {}),
  };
  toasts = toasts.map((t) => (t.id === id ? next : t));
  emit();
}

function remove(id: string, reason?: "manual" | "auto") {
  const existing = toasts.find((t) => t.id === id);
  if (!existing) return;
  toasts = toasts.filter((t) => t.id !== id);
  emit();
  if (reason) existing.onDismiss?.(reason);
}

function clear() {
  if (!toasts.length) return;
  toasts = [];
  emit();
}

export const toast = {
  show,
  success(message: string, options: Omit<ToastOptions, "variant"> = {}) {
    return show(message, { ...options, variant: "success" });
  },
  warning(message: string, options: Omit<ToastOptions, "variant"> = {}) {
    return show(message, { ...options, variant: "warning" });
  },
  error(message: string, options: Omit<ToastOptions, "variant"> = {}) {
    return show(message, { ...options, variant: "error" });
  },
  update,
  dismiss(id: string) {
    remove(id);
  },
  clear,
};

function ToastIcon({ variant }: { variant: ToastVariant }) {
  if (variant === "success")
    return (
      <CheckCircle size={18} weight="fill" className="toast-icon" aria-hidden />
    );
  if (variant === "error")
    return (
      <WarningCircle
        size={18}
        weight="fill"
        className="toast-icon"
        aria-hidden
      />
    );
  return <Warning size={18} weight="fill" className="toast-icon" aria-hidden />;
}

function ToastCard({ item }: { item: ToastItem }) {
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef<number | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const metaRef = useRef({ id: item.id, duration: item.duration });
  metaRef.current = { id: item.id, duration: item.duration };

  const pause = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (startedAtRef.current !== null) {
      remainingRef.current = Math.max(
        0,
        remainingRef.current - (Date.now() - startedAtRef.current),
      );
      startedAtRef.current = null;
    }
  };

  const resume = () => {
    const { id, duration } = metaRef.current;
    if (
      hoveredRef.current ||
      focusedRef.current ||
      document.hidden ||
      duration <= 0 ||
      !Number.isFinite(duration) ||
      timerRef.current !== undefined
    ) {
      return;
    }
    if (remainingRef.current <= 0) {
      remove(id, "auto");
      return;
    }
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      startedAtRef.current = null;
      remainingRef.current = 0;
      remove(id, "auto");
    }, remainingRef.current);
  };

  useEffect(() => {
    remainingRef.current = item.duration;
    startedAtRef.current = null;
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;

    const onVisibilityChange = () => {
      if (document.hidden) pause();
      else resume();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    resume();

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      startedAtRef.current = null;
    };
  }, [item.id, item.version, item.duration]);

  return (
    <div
      className={`toast toast-${item.variant}`}
      role={item.variant === "error" ? "alert" : "status"}
      data-toast-id={item.id}
      data-toast-variant={item.variant}
      onPointerMove={() => {
        if (!hoveredRef.current) {
          hoveredRef.current = true;
          pause();
        }
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        resume();
      }}
      onFocus={() => {
        focusedRef.current = true;
        pause();
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        focusedRef.current = false;
        resume();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          remove(item.id, "manual");
        }
      }}
    >
      <ToastIcon variant={item.variant} />
      <span className="toast-message">{item.message}</span>
      {item.action && (
        <button
          type="button"
          className="toast-action"
          disabled={item.action.disabled}
          onClick={() => {
            const action = item.action;
            if (!action || action.disabled) return;
            remove(item.id);
            action.onClick();
          }}
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        className="toast-close"
        aria-label="Close notification"
        onClick={() => remove(item.id, "manual")}
      >
        <X size={15} weight="bold" aria-hidden />
      </button>
    </div>
  );
}

export function ToastViewport() {
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const polite = items.filter((t) => t.variant !== "error");
  const assertive = items.filter((t) => t.variant === "error");

  return (
    <div className="toast-viewport" role="region" aria-label="Notifications">
      <div className="toast-group" aria-live="polite" aria-atomic="false">
        {polite.map((item) => (
          <ToastCard key={item.id} item={item} />
        ))}
      </div>
      <div className="toast-group" aria-live="assertive" aria-atomic="false">
        {assertive.map((item) => (
          <ToastCard key={item.id} item={item} />
        ))}
      </div>
    </div>
  );
}
