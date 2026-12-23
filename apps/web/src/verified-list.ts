import { useEffect, useRef, useState } from "react";
import { isSessionAuthFailure } from "./http";

export type VerifiedListState = "loading" | "ready" | "error";

export type RefreshResult<T> =
  { ok: true; items: T[] } | { ok: false; stale: boolean; error?: unknown };

export type RejectRecoveryResult =
  "session_invalid" | "refreshed" | "refresh_failed" | "kept";

export function useVerifiedList<T>() {
  const [items, setItemsState] = useState<T[]>();
  const itemsRef = useRef<T[] | undefined>(undefined);
  const [state, setState] = useState<VerifiedListState>("loading");
  const genRef = useRef(0);

  useEffect(
    () => () => {
      genRef.current += 1;
    },
    [],
  );

  function setItems(
    next: T[] | undefined | ((prev: T[] | undefined) => T[] | undefined),
  ) {
    const resolved = typeof next === "function" ? next(itemsRef.current) : next;
    itemsRef.current = resolved;
    setItemsState(resolved);
  }

  function invalidateRefreshes() {
    genRef.current += 1;
  }

  function markUnverified() {
    itemsRef.current = undefined;
    setItemsState(undefined);
    setState("error");
  }

  function beginRefresh() {
    const gen = ++genRef.current;
    setState((prev) => (itemsRef.current !== undefined ? prev : "loading"));
    return {
      isCurrent: () => gen === genRef.current,
      succeed(loaded: T[]) {
        if (gen !== genRef.current) return false;
        itemsRef.current = loaded;
        setItemsState(loaded);
        setState("ready");
        return true;
      },
      fail() {
        if (gen !== genRef.current) return false;
        setState("error");
        return true;
      },
    };
  }

  async function runRefresh(
    loader: () => Promise<T[]>,
  ): Promise<RefreshResult<T>> {
    const ticket = beginRefresh();
    try {
      const loaded = await loader();
      if (!ticket.succeed(loaded)) return { ok: false, stale: true };
      return { ok: true, items: loaded };
    } catch (error) {
      if (!ticket.fail()) return { ok: false, stale: true };
      return { ok: false, stale: false, error };
    }
  }

  async function recoverAfterDefiniteReject(
    error: unknown,
    refreshSilent: () => Promise<boolean>,
  ): Promise<RejectRecoveryResult> {
    if (isSessionAuthFailure(error)) {
      markUnverified();
      return "session_invalid";
    }
    if (itemsRef.current === undefined) {
      const ok = await refreshSilent();
      return ok ? "refreshed" : "refresh_failed";
    }
    return "kept";
  }

  return {
    items,
    state,
    getItems: () => itemsRef.current,
    setItems,
    invalidateRefreshes,
    markUnverified,
    beginRefresh,
    runRefresh,
    recoverAfterDefiniteReject,
  };
}
