import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

export type VerifiedListState = "loading" | "ready" | "error";

export type RefreshResult<T> =
  { ok: true; items: T[] } | { ok: false; stale: boolean; error?: unknown };

export function useVerifiedList<T>() {
  const [items, setItems] = useState<T[]>();
  const [state, setState] = useState<VerifiedListState>("loading");
  const genRef = useRef(0);

  useEffect(
    () => () => {
      genRef.current += 1;
    },
    [],
  );

  function invalidateRefreshes() {
    genRef.current += 1;
  }

  function markUnverified() {
    setItems(undefined);
    setState("error");
  }

  function beginRefresh() {
    const gen = ++genRef.current;
    setState((prev) => (prev === "ready" ? prev : "loading"));
    return {
      isCurrent: () => gen === genRef.current,
      succeed(loaded: T[]) {
        if (gen !== genRef.current) return false;
        setItems(loaded);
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

  return {
    items,
    state,
    setItems: setItems as Dispatch<SetStateAction<T[] | undefined>>,
    invalidateRefreshes,
    markUnverified,
    beginRefresh,
    runRefresh,
  };
}
