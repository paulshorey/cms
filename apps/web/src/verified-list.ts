import { useEffect, useRef, useState, type SetStateAction } from "react";
import { isSessionAuthFailure } from "./http";

export type VerifiedListState = "loading" | "ready" | "error";

export type RefreshResult<T> =
  { ok: true; items: T[] } | { ok: false; stale: boolean; error?: unknown };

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

  function setItems(next: SetStateAction<T[] | undefined>) {
    setItemsState((prev) => {
      const resolved =
        typeof next === "function"
          ? (next as (p: T[] | undefined) => T[] | undefined)(prev)
          : next;
      itemsRef.current = resolved;
      return resolved;
    });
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
  ): Promise<"session_invalid" | "recovered" | "kept"> {
    if (isSessionAuthFailure(error)) {
      markUnverified();
      return "session_invalid";
    }
    if (itemsRef.current === undefined) {
      await refreshSilent();
      return "recovered";
    }
    return "kept";
  }

  return {
    items,
    state,
    setItems,
    invalidateRefreshes,
    markUnverified,
    beginRefresh,
    runRefresh,
    recoverAfterDefiniteReject,
  };
}
