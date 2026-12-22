import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { wouldCycle } from "@cms/core/model";
import { manual } from "@cms/core/order";
import type { Edit, Sync } from "./sync";
import { title, type Row, type Tree } from "./hierarchy";

type Zone = "before" | "inside" | "after";
type Target = { id: string; zone: Zone };
type Guide = {
  target?: Target;
  message: string;
  edit?: Extract<Edit, { op: "move" }>;
};
type Session = {
  id: string;
  pointer?: number;
  x: number;
  y: number;
  started: boolean;
  target?: Target;
};
const root = "workspace";
const zones: Zone[] = ["before", "inside", "after"];
function rowAtHeight(node: HTMLDivElement, y: number) {
  const children = node.children;
  let start = 0;
  let end = children.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (children[middle].getBoundingClientRect().bottom <= y)
      start = middle + 1;
    else end = middle;
  }
  return children[start] as HTMLElement | undefined;
}
function propose(
  tree: Tree,
  source: string,
  target?: Target,
  draft?: string,
): Guide {
  const moving = tree.visible.get(source);
  if (!target || !moving)
    return { message: "Choose a row or the workspace root." };
  const { id, zone } = target;
  const row = tree.visible.get(id);
  if (id !== root && (!row || id === draft || id === source))
    return { message: "Choose another saved item." };
  const parentId = row ? (zone === "inside" ? id : row.parentId) : null;
  if (wouldCycle(tree.visible, source, parentId))
    return { message: "An item can’t contain itself or its own parent." };
  const mode = tree.modes.get(parentId)!;
  const same = moving.parentId === parentId;
  const name = row ? title(tree, row) : "workspace root";
  if (!manual(mode)) {
    if (same)
      return {
        message:
          "This list is sorted automatically. Choose Manual to rearrange siblings.",
      };
    return {
      target: { id: parentId ?? root, zone: "inside" },
      message:
        "Move into " +
        (parentId
          ? title(tree, tree.visible.get(parentId)!)
          : "workspace root") +
        " · automatic order",
      edit: { itemId: source, op: "move", data: { parentId, slot: { mode } } },
    };
  }
  const all = (tree.children.get(parentId) ?? []).filter((i) => i.id !== draft);
  const siblings = all.filter((i) => i.id !== source);
  const index =
    zone === "inside" || !row
      ? siblings.length
      : siblings.findIndex((i) => i.id === id) + (zone === "after" ? 1 : 0);
  if (same && index === all.findIndex((i) => i.id === source))
    return { message: "Already here." };
  const slot = {
    mode,
    afterId: siblings[index - 1]?.id ?? null,
    beforeId: siblings[index]?.id ?? null,
  };
  return {
    target,
    message:
      { before: "Before ", inside: "Move into ", after: "After " }[zone] + name,
    edit: { itemId: source, op: "move", data: { parentId, slot } },
  };
}

export function useTreeMove(
  sync: Sync,
  tree: Tree,
  rows: Row[],
  draft?: string,
) {
  const canvas = useRef<HTMLDivElement>(null);
  const current = useRef<Session | undefined>(undefined);
  const [guide, show] = useState<Guide>();
  const [notice, report] = useState("");
  const [source, mark] = useState("");
  const frame = useRef(0);
  function clear() {
    cancelAnimationFrame(frame.current);
    current.current = undefined;
    show(undefined);
    mark("");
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
    const g = propose(tree, s.id, t, draft);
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
    const g = propose(tree, s.id, s.target, draft);
    clear();
    if (!g.edit) {
      report(g.message);
      return;
    }
    report(
      sync.enqueue(g.edit)
        ? g.message
        : "Couldn’t move this item. Check your changes.",
    );
  }
  function point(s: Session) {
    const el = document.elementFromPoint(s.x, s.y);
    if (el?.closest(".root-target"))
      return aim(s, { id: root, zone: "inside" });
    const node = canvas.current;
    const row =
      node && el === node
        ? rowAtHeight(node, s.y)
        : el?.closest<HTMLElement>(".text-entry");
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
    const top = window.scrollY;
    const dx =
      s.x < box.left + 12 && left > 0
        ? -12
        : s.x > box.right - 22 && left < node.scrollWidth - node.clientWidth
          ? 12
          : 0;
    const dy = s.y < header + 32 ? -14 : s.y > innerHeight - 40 ? 14 : 0;
    if (dx) node.scrollBy(dx, 0);
    if (dy) window.scrollBy(0, dy);
    if (left !== node.scrollLeft || top !== window.scrollY) latest.current(s);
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
      (!sync.editable || !tree.visible.has(current.current.id))
    )
      cancel();
  }, [sync.editable, tree]);
  function handle(el: EventTarget) {
    const grip = (el as HTMLElement).closest<HTMLButtonElement>(
      "button.move-grip",
    );
    if (!grip || grip.disabled || !sync.editable) return;
    return grip.closest<HTMLElement>(".text-entry")?.dataset.itemId;
  }
  function down(e: PointerEvent) {
    const id = handle(e.target);
    if (!id || e.button !== 0 || !e.isPrimary) return;
    clear();
    report("");
    current.current = {
      id,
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
      mark(s.id);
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
      clear();
      report("Drag the handle or press Space to move this branch.");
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
      if (s?.id === id && s.pointer === undefined) finish(s);
      else {
        clear();
        report("");
        mark(id);
        current.current = {
          id,
          x: 0,
          y: 0,
          started: true,
          target: { id, zone: "inside" },
        };
        show({
          message:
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
    if (e.key === "Home") return aim(s, { id: root, zone: "inside" });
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
        : source === id
          ? "source"
          : undefined,
    feedback: (
      <>
        <div
          className="root-target"
          data-drop={guide?.target?.id === root ? "inside" : undefined}
        >
          Drop here to move to workspace root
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
