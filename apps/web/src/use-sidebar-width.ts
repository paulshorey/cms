import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";

export const SIDEBAR_MIN_WIDTH = 260;
export const SIDEBAR_DEFAULT_WIDTH = 420;
export const SIDEBAR_MAX_WIDTH = 760;
export const MAIN_MIN_WIDTH = 340;
export const RESIZE_HANDLE_WIDTH = 8;
export const RESIZE_DRAG_THRESHOLD = 4;
const MOBILE_MEDIA_QUERY = "(max-width: 730px)";
const STORAGE_KEY = "cms.sidebarWidth";

export function clampStoredSidebarWidth(width: number) {
  return Math.round(
    Math.min(Math.max(width, SIDEBAR_MIN_WIDTH), SIDEBAR_MAX_WIDTH),
  );
}

function readStoredWidth(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return SIDEBAR_DEFAULT_WIDTH;
    return clampStoredSidebarWidth(parsed);
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function writeStoredWidth(width: number) {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(width));
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

function isStackedLayout() {
  return (
    typeof window !== "undefined" &&
    window.matchMedia(MOBILE_MEDIA_QUERY).matches
  );
}

export function useSidebarWidth(layoutRef: RefObject<HTMLDivElement | null>) {
  const [preferredWidth, setPreferredWidth] = useState<number>(() =>
    typeof window === "undefined" ? SIDEBAR_DEFAULT_WIDTH : readStoredWidth(),
  );
  const clampWidth = useCallback(
    (width: number) => {
      const containerWidth =
        layoutRef.current?.getBoundingClientRect().width ??
        (typeof window === "undefined"
          ? SIDEBAR_DEFAULT_WIDTH + MAIN_MIN_WIDTH + RESIZE_HANDLE_WIDTH
          : window.innerWidth);
      const available = containerWidth - MAIN_MIN_WIDTH - RESIZE_HANDLE_WIDTH;
      const maxWidth = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(SIDEBAR_MAX_WIDTH, available),
      );
      return Math.round(Math.min(Math.max(width, SIDEBAR_MIN_WIDTH), maxWidth));
    },
    [layoutRef],
  );
  const [width, setWidth] = useState<number>(() =>
    clampStoredSidebarWidth(preferredWidth),
  );
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth?: number;
    dragged: boolean;
  } | null>(null);

  const applyWidth = useCallback(
    (next: number, persist: boolean) => {
      const clamped = clampWidth(next);
      setPreferredWidth(clamped);
      setWidth(clamped);
      if (persist) writeStoredWidth(clamped);
      return clamped;
    },
    [clampWidth],
  );

  useEffect(() => {
    const syncWidth = () => setWidth(clampWidth(preferredWidth));
    syncWidth();
    window.addEventListener("resize", syncWidth);
    return () => window.removeEventListener("resize", syncWidth);
  }, [clampWidth, preferredWidth]);

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (isStackedLayout() || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      dragged: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (isStackedLayout()) return;
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const delta = event.clientX - state.startX;
    if (!state.dragged && Math.abs(delta) < RESIZE_DRAG_THRESHOLD) return;
    if (!state.dragged) {
      state.dragged = true;
      setResizing(true);
    }
    state.latestWidth = applyWidth(state.startWidth + delta, false);
  };

  const finishDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setResizing(false);
    if (state.dragged && state.latestWidth !== undefined) {
      writeStoredWidth(state.latestWidth);
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (isStackedLayout()) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      applyWidth(width + (event.key === "ArrowRight" ? 16 : -16), true);
    } else if (event.key === "Home") {
      event.preventDefault();
      const stored = clampStoredSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
      setPreferredWidth(stored);
      setWidth(clampWidth(stored));
      writeStoredWidth(stored);
    }
  };

  return {
    width,
    resizing,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finishDrag,
      onPointerCancel: finishDrag,
      onKeyDown,
    },
  };
}
