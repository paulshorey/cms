import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { Sync } from "./sync";
import type { Row, Tree } from "./hierarchy";
import {
  WORKSPACE_ROOT,
  movingSubtreeIds,
  proposeMove,
  type Guide,
  type Target,
  type Zone,
} from "./tree-ops";

type Session = {
  anchorId: string;
  ids: string[];
  fromSelection: boolean;
  pointer?: number;
  x: number;
  y: number;
  started: boolean;
  target?: Target;
};
const zones: Zone[] = ["before", "inside", "after"];
function rowAtHeight(node: HTMLElement, y: number) {
  const items = Array.from(node.children).filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement && Boolean(el.dataset.itemId),
  );
  let start = 0;
  let end = items.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (items[middle].getBoundingClientRect().bottom <= y) start = middle + 1;
    else end = middle;
  }
  return items[start];
}

export function useTreeMove(
  sync: Sync,
  tree: Tree,
  rows: Row[],
  draft?: string,
  selected: ReadonlySet<string> = new Set(),
  topSelected: readonly string[] = [],
  onMoved?: (usedSelection: boolean, targetParentId: string | null) => void,
  enabled = true,
) {
  const canvas = useRef<HTMLElement>(null);
  const current = useRef<Session | undefined>(undefined);
  const [guide, show] = useState<Guide>();
  const [notice, report] = useState("");
  const [sources, mark] = useState<Set<string>>(() => new Set());
  const [activeCount, setActiveCount] = useState(0);
  const frame = useRef(0);
  function movingFor(id: string) {
    if (selected.has(id) && topSelected.length) return [...topSelected];
    return [id];
  }
  function clear() {
    cancelAnimationFrame(frame.current);
    current.current = undefined;
    show(undefined);
    mark(new Set());
    setActiveCount(0);
  }
  function cancel() {
    if (current.current) report("Move cancelled.");
    clear();
  }
  function cancelKeyboard() {
    const session = current.current;
    if (session && session.pointer === undefined) cancel();
  }
  function aim(s: Session, t?: Target) {
    s.target = t;
    const g = proposeMove(tree, s.ids, t, draft);
    if (g.target?.zone === "after") {
      const index = rows.findIndex((r) => r.item.id === g.target?.id);
      let end = index;
      while (
        end >= 0 &&
        rows[end + 1] &&
        rows[end + 1].depth > rows[index].depth
      )
        end++;
      if (end > index) g.target = { id: rows[end].item.id, zone: "after" };
    }
    show(g);
  }
  function finish(s: Session) {
    const g = proposeMove(tree, s.ids, s.target, draft);
    const usedSelection = s.fromSelection;
    const multi = s.ids.length > 1;
    clear();
    if (!g.edits?.length) {
      report(g.message);
      return;
    }
    if (sync.enqueueMany(g.edits)) {
      report(g.message);
      onMoved?.(usedSelection, g.edits[0].data.parentId);
    } else {
      report(
        multi
          ? "Couldn’t move these items. Check your changes."
          : "Couldn’t move this item. Check your changes.",
      );
    }
  }
  function point(s: Session) {
    const el = document.elementFromPoint(s.x, s.y);
    if (el?.closest(".root-target"))
      return aim(s, { id: WORKSPACE_ROOT, zone: "inside" });
    const node = canvas.current;
    const row =
      node && el === node
        ? rowAtHeight(node, s.y)
        : el?.closest<HTMLElement>("[data-item-id]");
    if (!row || !node?.contains(row)) return aim(s);
    const rect = row.getBoundingClientRect();
    const y = (s.y - rect.top) / rect.height;
    aim(s, {
      id: row.dataset.itemId!,
      zone: y < 0.28 ? "before" : y > 0.72 ? "after" : "inside",
    });
  }
  const latest = useRef(point);
  latest.current = point;
  function scroll(s: Session) {
    if (current.current !== s) return;
    const node = canvas.current;
    if (!node) return;
    const box = node.getBoundingClientRect();
    const header = Math.max(
      0,
      document.querySelector(".guest-banner")?.getBoundingClientRect().bottom ??
        0,
    );
    const left = node.scrollLeft;
    const nodeTop = node.scrollTop;
    const winTop = window.scrollY;
    const canScrollNodeY = node.scrollHeight > node.clientHeight + 2;
    const dx =
      s.x < box.left + 12 && left > 0
        ? -12
        : s.x > box.right - 22 && left < node.scrollWidth - node.clientWidth
          ? 12
          : 0;
    const dy = canScrollNodeY
      ? s.y < box.top + 28 && nodeTop > 0
        ? -14
        : s.y > box.bottom - 28 &&
            nodeTop < node.scrollHeight - node.clientHeight
          ? 14
          : 0
      : s.y < header + 32
        ? -14
        : s.y > innerHeight - 40
          ? 14
          : 0;
    if (dx) node.scrollBy(dx, 0);
    if (dy) {
      if (canScrollNodeY) node.scrollBy(0, dy);
      else window.scrollBy(0, dy);
    }
    if (
      left !== node.scrollLeft ||
      nodeTop !== node.scrollTop ||
      winTop !== window.scrollY
    )
      latest.current(s);
    frame.current = requestAnimationFrame(() => scroll(s));
  }
  useEffect(() => {
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && current.current) cancel();
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", cancelKeyboard, true);
    return () => {
      cancelAnimationFrame(frame.current);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", cancelKeyboard, true);
    };
  }, []);
  useEffect(() => {
    if (
      current.current &&
      (!enabled ||
        !sync.editable ||
        !current.current.ids.every((id) => tree.visible.has(id)))
    )
      cancel();
  }, [enabled, sync.editable, tree]);
  function handle(el: EventTarget) {
    if (!enabled) return;
    const grip = (el as HTMLElement).closest<HTMLButtonElement>(
      "button.move-grip",
    );
    if (!grip || grip.disabled || !sync.editable) return;
    return grip.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
  }
  function down(e: PointerEvent) {
    const id = handle(e.target);
    if (!id || e.button !== 0 || !e.isPrimary) return;
    clear();
    report("");
    current.current = {
      anchorId: id,
      ids: movingFor(id),
      fromSelection: selected.has(id),
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      started: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    const s = current.current;
    if (!s || s.pointer !== e.pointerId) return;
    if (!s.started) {
      if (Math.hypot(e.clientX - s.x, e.clientY - s.y) < 4) return;
      s.started = true;
      mark(movingSubtreeIds(tree, s.ids));
      setActiveCount(s.ids.length);
      frame.current = requestAnimationFrame(() => scroll(s));
    }
    s.x = e.clientX;
    s.y = e.clientY;
    point(s);
  }
  function up(e: PointerEvent) {
    const s = current.current;
    if (!s || s.pointer !== e.pointerId) return;
    if (!s.started) {
      const count = s.ids.length;
      clear();
      report(
        count > 1
          ? `Drag the handle or press Space to move ${count} selected items.`
          : "Drag the handle or press Space to move this branch.",
      );
      return;
    }
    s.x = e.clientX;
    s.y = e.clientY;
    point(s);
    finish(s);
  }
  function keys(e: KeyboardEvent) {
    const id = handle(e.target);
    if (!id) return;
    const s = current.current;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (s?.anchorId === id && s.pointer === undefined) finish(s);
      else {
        clear();
        report("");
        const ids = movingFor(id);
        mark(movingSubtreeIds(tree, ids));
        setActiveCount(ids.length);
        current.current = {
          anchorId: id,
          ids,
          fromSelection: selected.has(id),
          x: 0,
          y: 0,
          started: true,
          target: { id, zone: "inside" },
        };
        show({
          message:
            (ids.length > 1 ? `Moving ${ids.length} items · ` : "") +
            "↑ ↓ choose row · ← → before, inside or after · Home for root · Enter to drop · Esc to cancel",
        });
      }
      return;
    }
    if (!s || s.pointer !== undefined) return;
    if (e.key === "Tab") {
      cancel();
      return;
    }
    if (
      !["ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft", "Home"].includes(
        e.key,
      )
    )
      return;
    e.preventDefault();
    if (e.key === "Home") return aim(s, { id: WORKSPACE_ROOT, zone: "inside" });
    let index = rows.findIndex((r) => r.item.id === s.target?.id);
    let zone = s.target?.zone ?? "inside";
    if (e.key === "ArrowUp" || e.key === "ArrowDown")
      index = Math.min(
        rows.length - 1,
        Math.max(0, index + (e.key === "ArrowUp" ? -1 : 1)),
      );
    else
      zone = zones[(zones.indexOf(zone) + (e.key === "ArrowLeft" ? 2 : 1)) % 3];
    if (index < 0) return;
    const to = rows[index].item.id;
    canvas.current
      ?.querySelector('[data-item-id="' + to + '"]')
      ?.scrollIntoView({ block: "nearest" });
    aim(s, { id: to, zone });
  }
  return {
    canvas,
    report,
    handlers: {
      onPointerDown: down,
      onPointerMove: move,
      onPointerUp: up,
      onPointerCancel: () => {
        if (current.current) cancel();
      },
      onLostPointerCapture: (e: PointerEvent) => {
        if (current.current?.pointer === e.pointerId) cancel();
      },
      onBlur: cancelKeyboard,
      onKeyDown: keys,
    },
    indicator: (id: string) =>
      guide?.target?.id === id
        ? guide.target.zone
        : sources.has(id)
          ? "source"
          : undefined,
    feedback: (
      <>
        <div
          className="root-target"
          data-drop={
            guide?.target?.id === WORKSPACE_ROOT ? "inside" : undefined
          }
        >
          {activeCount > 1
            ? `Drop here to move ${activeCount} items to workspace root`
            : "Drop here to move to workspace root"}
        </div>
        <div
          className={guide ? "drag-guide" : "move-notice"}
          aria-live="polite"
        >
          {guide?.message ?? notice}
        </div>
      </>
    ),
  };
}
