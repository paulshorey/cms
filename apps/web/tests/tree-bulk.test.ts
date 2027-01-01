import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import {
  MAX_BATCH_COMMANDS,
  emptyFields,
  type Item,
  type RequestCommand,
  type Snapshot,
} from "@cms/core/model";
import type { SortMode } from "@cms/core/order";
import { fixture } from "./fixture.ts";
import { expandMobileSidebar, guestSaved, headerAction } from "./picker.ts";
import { apply, indexTree } from "../src/tree.ts";
import { treeRows } from "../src/hierarchy.ts";
import {
  WORKSPACE_ROOT,
  chunkBatchCommands,
  planGroupIntoNewItem,
  proposeMove,
  topLevelSelection,
} from "../src/tree-ops.ts";
import type { Edit } from "../src/sync.ts";

function makeSnapshot(
  defs: {
    id: string;
    body: string;
    parentId?: string | null;
    sortDate: string;
    childSort?: SortMode | null;
  }[],
  rootSort: SortMode = "manual",
): Snapshot {
  const items: Item[] = defs.map((d, i) => ({
    ...emptyFields,
    id: d.id,
    body: d.body,
    parentId: d.parentId ?? null,
    version: "1",
    sortKey: String(i + 1),
    sortDate: d.sortDate,
    childSort: d.childSort ?? null,
    createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    archived: false,
  }));
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Personal",
    role: "owner",
    revision: "1",
    rootSort,
    sortVersion: "1",
    items,
    links: [],
    attachments: [],
  };
}

function applyEdits(snapshot: Snapshot, edits: Edit[]) {
  let next = snapshot;
  let time = 1_700_001_000_000;
  for (const edit of edits) {
    const cmd = {
      ...edit,
      mutationId: randomUUID(),
      baseVersion: edit.op === "create" ? "0" : "1",
    } as RequestCommand;
    const applied = apply(next, cmd, undefined, time++);
    assert.notEqual(
      applied,
      next,
      `Expected edit ${edit.op} on ${edit.itemId} to apply cleanly`,
    );
    next = applied;
  }
  return next;
}

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("T28 · multi-move and wrap-children planners handle order modes, non-contiguous drops, subtrees and guards", () => {
  const [p, a, b, c, d, a1, other, m] = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
  const base = makeSnapshot([
    { id: p, body: "Parent", sortDate: "1000" },
    { id: a, body: "A", parentId: p, sortDate: "1000" },
    { id: a1, body: "A1", parentId: a, sortDate: "1000" },
    { id: b, body: "B", parentId: p, sortDate: "2000" },
    { id: c, body: "C", parentId: p, sortDate: "3000" },
    { id: d, body: "D", parentId: p, sortDate: "4000" },
    { id: other, body: "Other", sortDate: "2000" },
    { id: m, body: "M", parentId: other, sortDate: "1000" },
  ]);
  const tree = indexTree(base);
  const rows = treeRows(tree);

  // Ancestor + descendant selected -> normalized to top-level roots in display order.
  assert.deepEqual(topLevelSelection(tree.visible, new Set([c, a1, a]), rows), [
    a,
    c,
  ]);

  // Non-contiguous [A, C] dropped before D: skips C (already before D) and moves A cleanly.
  const beforeD = proposeMove(tree, [a, c], { id: d, zone: "before" });
  assert(beforeD.edits && beforeD.edits.length === 1);
  const afterBeforeD = indexTree(applyEdits(base, beforeD.edits));
  assert.deepEqual(
    afterBeforeD.children.get(p)?.map((i) => i.id),
    [b, a, c, d],
  );
  // Subtree A1 remains under A.
  assert.equal(afterBeforeD.visible.get(a1)?.parentId, a);

  // Non-contiguous [A, C] dropped after B -> [B, A, C, D].
  const afterB = proposeMove(tree, [a, c], { id: b, zone: "after" });
  assert(afterB.edits?.length);
  assert.deepEqual(
    indexTree(applyEdits(base, afterB.edits))
      .children.get(p)
      ?.map((i) => i.id),
    [b, a, c, d],
  );

  // Cross-parent [B, M] dropped before A -> [B, M, A, C, D].
  const crossBeforeA = proposeMove(tree, [b, m], { id: a, zone: "before" });
  assert(crossBeforeA.edits?.length);
  assert.deepEqual(
    indexTree(applyEdits(base, crossBeforeA.edits))
      .children.get(p)
      ?.map((i) => i.id),
    [b, m, a, c, d],
  );

  // Contiguous no-op detection: [A, B] dropped before C -> Already here.
  const noop = proposeMove(tree, [a, b], { id: c, zone: "before" });
  assert.equal(noop.edits, undefined);
  assert.equal(noop.message, "Already here.");

  // Cycle protection: cannot drop [A, C] inside or before A's own descendant A1.
  assert.equal(
    proposeMove(tree, [a, c], { id: a1, zone: "inside" }).edits,
    undefined,
  );
  assert.equal(
    proposeMove(tree, [a, c], { id: a1, zone: "before" }).edits,
    undefined,
  );
  assert.equal(
    proposeMove(tree, [a, c], { id: a, zone: "after" }).edits,
    undefined,
  );

  // Move [A, C] to workspace root appends them in display order.
  const toRoot = proposeMove(tree, [a, c], {
    id: WORKSPACE_ROOT,
    zone: "inside",
  });
  assert(toRoot.edits?.length === 2);
  assert.deepEqual(
    indexTree(applyEdits(base, toRoot.edits))
      .children.get(null)
      ?.map((i) => i.id),
    [p, other, a, c],
  );

  // Descending manual mode preserves display order on multi-move and wrap-children.
  const descSnap = makeSnapshot(
    [
      { id: p, body: "Parent", sortDate: "1000", childSort: "manual-desc" },
      { id: a, body: "First", parentId: p, sortDate: "4000" },
      { id: b, body: "Second", parentId: p, sortDate: "3000" },
      { id: c, body: "Third", parentId: p, sortDate: "2000" },
      { id: d, body: "Fourth", parentId: p, sortDate: "1000" },
    ],
    "manual-desc",
  );
  const descTree = indexTree(descSnap);
  assert.deepEqual(
    descTree.children.get(p)?.map((i) => i.id),
    [a, b, c, d],
  );
  const descMove = proposeMove(descTree, [a, c], { id: d, zone: "after" });
  assert(descMove.edits?.length);
  assert.deepEqual(
    indexTree(applyEdits(descSnap, descMove.edits))
      .children.get(p)
      ?.map((i) => i.id),
    [b, d, a, c],
  );

  const folderId = id(99);
  const wrappedDesc = planGroupIntoNewItem(
    descTree,
    p,
    [a, b, c, d],
    folderId,
    "  popular new tools  ",
  );
  assert("edits" in wrappedDesc);
  const afterWrapDesc = indexTree(applyEdits(descSnap, wrappedDesc.edits));
  assert.equal(afterWrapDesc.visible.get(folderId)?.body, "popular new tools");
  assert.deepEqual(
    afterWrapDesc.children.get(p)?.map((i) => i.id),
    [folderId],
  );
  assert.deepEqual(
    afterWrapDesc.children.get(folderId)?.map((i) => i.id),
    [a, b, c, d],
  );

  // Automatic sort mode: rejects same-parent move, moves external items with mode slot.
  const autoSnap = makeSnapshot(
    [
      { id: p, body: "Parent", sortDate: "1000", childSort: "name" },
      { id: a, body: "Beta", parentId: p, sortDate: "1000" },
      { id: other, body: "Other", sortDate: "2000" },
      { id: b, body: "Alpha", parentId: other, sortDate: "1000" },
    ],
    "manual",
  );
  const autoTree = indexTree(autoSnap);
  assert.equal(
    proposeMove(autoTree, [a], { id: p, zone: "inside" }).edits,
    undefined,
  );
  const mixedAuto = proposeMove(autoTree, [a, b], { id: p, zone: "inside" });
  assert.equal(mixedAuto.edits?.length, 1);
  assert.equal(mixedAuto.edits?.[0].itemId, b);
  assert.equal(mixedAuto.message, "Move 1 item into Parent · automatic order");
  assert.deepEqual(
    indexTree(applyEdits(autoSnap, mixedAuto.edits!))
      .children.get(p)
      ?.map((i) => i.id),
    [b, a],
  );

  // Validation guards on planGroupIntoNewItem.
  assert("error" in planGroupIntoNewItem(tree, p, [a, b], id(100), "   "));
  assert("error" in planGroupIntoNewItem(tree, p, [], id(101), "Valid"));
  assert("error" in planGroupIntoNewItem(tree, a1, [a], id(102), "Cycle"));
});

const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
const row = (p: Page, itemId: string) =>
  p.locator('aside nav .row[data-item-id="' + itemId + '"]');
const checkbox = (p: Page, itemId: string) =>
  row(p, itemId).locator("input.select-item");

async function drag(p: Page, fromId: string, toId: string, percent: number) {
  const handle = row(p, fromId).locator(".move-grip");
  await handle.scrollIntoViewIfNeeded();
  const from = (await handle.boundingBox())!;
  const target = row(p, toId);
  await target.scrollIntoViewIfNeeded();
  const to = (await target.boundingBox())!;
  await p.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await p.mouse.down();
  await p.mouse.move(to.x + 80, to.y + to.height * percent, { steps: 8 });
  await p.mouse.up();
}

test("T29 · multi-select drag, keyboard multi-move, wrap-children, batch sync and conflict recovery", async (t: TestContext) => {
  const f = await fixture(t);
  const c = await f.client("paul");
  const send = (
    itemId: string,
    baseVersion: string,
    op: string,
    data: unknown,
  ) =>
    c.call(c.path + "/commands", {
      op,
      itemId,
      baseVersion,
      mutationId: randomUUID(),
      data,
    });
  async function add(body: string, parentId: string | null = null) {
    const itemId = randomUUID();
    await send(itemId, "0", "create", { body, parentId });
    return itemId;
  }
  const snapshot = (): Promise<Snapshot> => c.call(c.path + "/snapshot");

  const research = await add("engineering research");
  const kb = await add("knowledge base", research);
  const kbTools = await add("popular new tools", kb);
  const a1 = await add("Obsidian", kb);
  const a1Note = await add("Obsidian plugin note", a1);
  const a2 = await add("Notion", kb);
  const a3 = await add("Anytype", kb);
  const pm = await add("project management", research);
  const p1 = await add("Linear", pm);
  const p2 = await add("Plane", pm);
  const p3 = await add("Fibery", pm);
  const loose = await add("Loose note");

  const browser = await chromium.launch();
  const errors: string[] = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  p.setDefaultTimeout(7000);
  p.on("pageerror", (e) => errors.push(e.name + ": " + e.message));

  let batchCount = 0;
  p.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/commands/batch"))
      batchCount++;
  });

  await p.goto(f.origin + "/w/" + c.w);
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(f.password);
  await button(p, "Sign in").click();
  const synced = () =>
    p
      .getByRole("status")
      .filter({ hasText: "Synced · Available offline" })
      .waitFor();
  await synced();

  // Enable drag mode in sidebar to show checkboxes and drag handles.
  await button(p, "Drag to order").click();
  await button(p, "Done dragging").waitFor();

  const revBeforeMultiDrag = BigInt((await snapshot()).revision);

  // 1. Shift+click range select across a1..a3 (including nested a1Note!) and drag into kbTools.
  await checkbox(p, a1).click();
  await checkbox(p, a3).click({ modifiers: ["Shift"] });
  await p
    .getByRole("region", { name: "Selected items" })
    .filter({ hasText: "4 selected (3 branches)" })
    .waitFor();

  await drag(p, a2, kbTools, 0.5);
  await synced();

  // Selection clears after successful move, committed in ONE batch and ONE revision bump.
  assert.equal(
    await p.getByRole("region", { name: "Selected items" }).count(),
    0,
  );
  assert.equal(batchCount, 1);
  const afterDrag = await snapshot();
  assert.equal(BigInt(afterDrag.revision), revBeforeMultiDrag + 1n);
  assert.deepEqual(
    afterDrag.items.filter((i) => i.parentId === kbTools).map((i) => i.id),
    [a1, a2, a3],
  );
  // Nested note stayed inside a1 (NOT flattened into kbTools!).
  assert.equal(afterDrag.items.find((i) => i.id === a1Note)?.parentId, a1);

  // 2. Non-contiguous multi-select reorder: select a1 and a3, drag after a2 -> [a2, a1, a3].
  await checkbox(p, a1).click();
  await checkbox(p, a3).click();
  await drag(p, a1, a2, 0.9);
  await synced();
  assert.deepEqual(
    (await snapshot()).items
      .filter((i) => i.parentId === kbTools)
      .map((i) => i.id),
    [a2, a1, a3],
  );

  // 3. Keyboard multi-move: select a2 and a3, move to workspace root via Space + Home + Enter.
  await checkbox(p, a2).click();
  await checkbox(p, a3).click();
  const grip = row(p, a2).locator(".move-grip");
  await grip.focus();
  await grip.press("Space");
  await p
    .locator(".drag-guide")
    .filter({ hasText: "Moving 2 items" })
    .waitFor();
  await grip.press("Home");
  await grip.press("Enter");
  await synced();
  assert.deepEqual(
    (await snapshot()).items
      .filter((i) => i.parentId === null)
      .map((i) => i.id),
    [research, loose, a2, a3],
  );

  // 4. Move all children into new item from sidebar … options menu (project management).
  const revBeforeWrap = BigInt((await snapshot()).revision);
  await button(p, "Options for project management").click();
  const pmMenu = p.getByRole("dialog", {
    name: "Options for project management",
  });
  await pmMenu.waitFor();
  await pmMenu
    .getByRole("button", { name: "Move 3 children into new item…" })
    .click();

  const wrapDialog = p.getByRole("dialog", {
    name: "Move children into new item",
  });
  await wrapDialog.waitFor();
  const nameInput = wrapDialog.getByLabel("New parent item text");
  const confirmBtn = wrapDialog.getByRole("button", { name: "Create & move" });
  // Empty / whitespace name must not allow submission.
  assert(await confirmBtn.isDisabled());
  await nameInput.fill("   ");
  assert(await confirmBtn.isDisabled());
  await nameInput.fill("popular new tools");
  assert(!(await confirmBtn.isDisabled()));
  await confirmBtn.click();
  await wrapDialog.waitFor({ state: "hidden" });
  await synced();

  const afterWrap = await snapshot();
  assert.equal(BigInt(afterWrap.revision), revBeforeWrap + 1n);
  const pmChildren = afterWrap.items.filter((i) => i.parentId === pm);
  assert.equal(pmChildren.length, 1);
  const newPmFolder = pmChildren[0];
  assert.equal(newPmFolder.body, "popular new tools");
  assert.deepEqual(
    afterWrap.items
      .filter((i) => i.parentId === newPmFolder.id)
      .map((i) => i.id),
    [p1, p2, p3],
  );

  // Leaf item with no children shows disabled Move children option in … menu.
  await button(p, "Options for Loose note").click();
  const looseMenu = p.getByRole("dialog", { name: "Options for Loose note" });
  await looseMenu.waitFor();
  assert(
    await looseMenu
      .getByRole("button", { name: /Move children into new item/ })
      .isDisabled(),
  );
  await p.keyboard.press("Escape");
  await looseMenu.waitFor({ state: "hidden" });

  // 5. Group selected into new item from selection bar (select a2 and a3 at root).
  await checkbox(p, a2).click();
  await checkbox(p, a3).click();
  await button(p, "Group into new item…").click();
  const groupDialog = p.getByRole("dialog", {
    name: "Group selected into new item",
  });
  await groupDialog.waitFor();
  await groupDialog.getByLabel("New parent item text").fill("Archived tools");
  await groupDialog.getByRole("button", { name: "Create & move" }).click();
  await groupDialog.waitFor({ state: "hidden" });
  await synced();
  const afterGroup = await snapshot();
  const archivedFolder = afterGroup.items.find(
    (i) => i.body === "Archived tools",
  )!;
  assert.equal(archivedFolder.parentId, null);
  assert.deepEqual(
    afterGroup.items
      .filter((i) => i.parentId === archivedFolder.id)
      .map((i) => i.id),
    [a2, a3],
  );

  // 6. Offline wrap-children + reload + reconnect replay.
  await p.context().setOffline(true);
  await button(p, "Options for Archived tools").click();
  const archivedMenu = p.getByRole("dialog", {
    name: "Options for Archived tools",
  });
  await archivedMenu.waitFor();
  await archivedMenu
    .getByRole("button", { name: "Move 2 children into new item…" })
    .click();
  await wrapDialog.waitFor();
  await wrapDialog.getByLabel("New parent item text").fill("Offline subfolder");
  await wrapDialog.getByRole("button", { name: "Create & move" }).click();
  await wrapDialog.waitFor({ state: "hidden" });
  await p
    .getByRole("status")
    .filter({ hasText: "Saved on this device" })
    .waitFor();
  await p.reload();
  await button(p, "Options for Offline subfolder").waitFor();
  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  await synced();
  const afterOffline = await snapshot();
  const offlineSub = afterOffline.items.find(
    (i) => i.body === "Offline subfolder",
  )!;
  assert.equal(offlineSub.parentId, archivedFolder.id);
  assert.deepEqual(
    afterOffline.items
      .filter((i) => i.parentId === offlineSub.id)
      .map((i) => i.id),
    [a2, a3],
  );

  // 7. Batch conflict recovery: offline multi-move conflicts on one item -> whole batch rolls back,
  //    cancelling recovers cleanly and preserves a later unrelated text edit.
  const p1Version = afterOffline.items.find((i) => i.id === p1)!.version;
  await p.context().setOffline(true);
  await button(p, "Drag to order").click();
  await checkbox(p, p1).click();
  await checkbox(p, p2).click();
  await drag(p, p1, loose, 0.5);
  await row(p, loose).locator("button.title").click();
  await row(p, loose).locator("button.title").click();
  await row(p, loose).locator("textarea.sidebar-edit").fill("Loose edited");
  await row(p, loose).locator("textarea.sidebar-edit").press("Escape");
  await p
    .getByRole("status")
    .filter({ hasText: "Saved on this device" })
    .waitFor();
  // Remote edit bumps p1's version before reconnect.
  await send(p1, p1Version, "setText", { body: "Linear remote" });
  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  await p
    .getByRole("heading", {
      name: "Review grouped change (2 items) · stale version",
    })
    .waitFor();
  // Keep mine is intentionally hidden for batch conflicts.
  assert.equal(await button(p, "Keep mine").count(), 0);
  await button(p, "Cancel operation").click();
  await synced();
  const afterConflict = await snapshot();
  // Neither p1 nor p2 moved to loose; remote edit on p1 and local follow-up edit on loose both survived!
  assert.equal(
    afterConflict.items.find((i) => i.id === p1)?.parentId,
    newPmFolder.id,
  );
  assert.equal(
    afterConflict.items.find((i) => i.id === p2)?.parentId,
    newPmFolder.id,
  );
  assert.equal(
    afterConflict.items.find((i) => i.id === p1)?.body,
    "Linear remote",
  );
  assert.equal(
    afterConflict.items.find((i) => i.id === loose)?.body,
    "Loose edited",
  );

  // 8. Item view: Move children into new item via main … item-options menu (at 390px mobile width too).
  await p.setViewportSize({ width: 390, height: 844 });
  await expandMobileSidebar(p);
  await p.locator('nav [data-item-id="' + newPmFolder.id + '"] .title').click();
  await p.locator("main button.item-options").click();
  const mainMenu = p.getByRole("dialog", { name: /^Options for / });
  await mainMenu.waitFor();
  await mainMenu
    .getByRole("button", { name: "Move 3 children into new item…" })
    .click();
  await wrapDialog.waitFor();
  await wrapDialog.getByLabel("New parent item text").fill("Mobile subgroup");
  await wrapDialog.getByRole("button", { name: "Create & move" }).click();
  await wrapDialog.waitFor({ state: "hidden" });
  await synced();
  const afterItemView = await snapshot();
  const mobileSub = afterItemView.items.find(
    (i) => i.body === "Mobile subgroup",
  )!;
  assert.equal(mobileSub.parentId, newPmFolder.id);
  assert.deepEqual(
    afterItemView.items
      .filter((i) => i.parentId === mobileSub.id)
      .map((i) => i.id),
    [p1, p2, p3],
  );
});

test("T30 · guest/temporary multi-select drag and move children into new item persist offline", async (t: TestContext) => {
  const f = await fixture(t);
  const browser = await chromium.launch();
  const errors: string[] = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  p.setDefaultTimeout(7000);
  p.on("pageerror", (e) => errors.push(e.name + ": " + e.message));

  await p.goto(f.origin + "/w/guest");
  await p
    .getByRole("status")
    .filter({ hasText: "Available offline" })
    .waitFor();

  async function addGuestRoot(value: string) {
    await button(p, "+ New item").click();
    await p.getByLabel("Text", { exact: true }).fill(value);
    await button(p, "Options for " + value).waitFor();
    return (await p
      .locator("aside nav .row")
      .filter({ has: button(p, "Options for " + value) })
      .getAttribute("data-item-id"))!;
  }
  async function addGuestChild(parentName: string, value: string) {
    await button(p, "Options for " + parentName).click();
    await p
      .getByRole("dialog", { name: "Options for " + parentName })
      .getByRole("button", { name: "+ Child", exact: true })
      .click();
    await p.getByLabel("Text", { exact: true }).fill(value);
    await button(p, "Options for " + value).waitFor();
    return (await p
      .locator("aside nav .row")
      .filter({ has: button(p, "Options for " + value) })
      .getAttribute("data-item-id"))!;
  }

  const cat = await addGuestRoot("Category");
  const c1 = await addGuestChild("Category", "Item 1");
  const c2 = await addGuestChild("Category", "Item 2");
  const c3 = await addGuestChild("Category", "Item 3");

  // Multi-select c2 and c3 and drag before c1 -> [c2, c3, c1].
  await button(p, "Drag to order").click();
  await checkbox(p, c2).click();
  await checkbox(p, c3).click();
  await drag(p, c2, c1, 0.1);
  const order = () =>
    p
      .locator("aside nav .row")
      .evaluateAll((list) => list.map((n) => n.getAttribute("data-item-id")));
  assert.deepEqual(await order(), [cat, c2, c3, c1]);

  // Wrap all children of Category into "Subfolder".
  await button(p, "Options for Category").click();
  const catMenu = p.getByRole("dialog", { name: "Options for Category" });
  await catMenu.waitFor();
  await catMenu
    .getByRole("button", { name: "Move 3 children into new item…" })
    .click();
  const wrapDialog = p.getByRole("dialog", {
    name: "Move children into new item",
  });
  await wrapDialog.waitFor();
  await wrapDialog.getByLabel("New parent item text").fill("Subfolder");
  await wrapDialog.getByRole("button", { name: "Create & move" }).click();
  await wrapDialog.waitFor({ state: "hidden" });

  await p
    .getByRole("status")
    .filter({ hasText: "Saved in this browser" })
    .waitFor();
  await guestSaved(p, 5, 0);

  // Reload offline and confirm hierarchy and order persisted.
  await p.context().setOffline(true);
  await p.reload();
  await button(p, "Options for Subfolder").waitFor();
  const subId = (await p
    .locator("aside nav .row")
    .filter({ has: button(p, "Options for Subfolder") })
    .getAttribute("data-item-id"))!;
  assert.deepEqual(await order(), [cat, subId, c2, c3, c1]);
  assert.equal(await row(p, subId).getAttribute("data-depth"), "1");
  assert.equal(await row(p, c2).getAttribute("data-depth"), "2");
});

test("T31 · batch chunking boundaries for 249 vs 250 wrapped children and 250 vs 251 moves", () => {
  const parentId = randomUUID();
  const childIds = Array.from({ length: MAX_BATCH_COMMANDS + 1 }, () =>
    randomUUID(),
  );
  const snap = makeSnapshot([
    { id: parentId, body: "Folder", sortDate: "100" },
    ...childIds.map((id, i) => ({
      id,
      parentId,
      body: `Item ${i + 1}`,
      sortDate: String(1000 + i),
    })),
  ]);
  const tree = indexTree(snap);

  let nextId = 1;
  const makeId = () => `batch-${nextId++}`;

  // Wrapping 249 children -> 1 create + 249 moves = 250 commands -> 1 atomic batch
  const wrap249 = planGroupIntoNewItem(
    tree,
    parentId,
    childIds.slice(0, MAX_BATCH_COMMANDS - 1),
    randomUUID(),
    "Group 249",
  );
  assert.ok("edits" in wrap249);
  assert.equal(wrap249.edits.length, MAX_BATCH_COMMANDS);
  const chunks249 = chunkBatchCommands(wrap249.edits, makeId);
  assert.equal(chunks249.length, 1);
  assert.equal(chunks249[0].items.length, MAX_BATCH_COMMANDS);
  assert.ok(chunks249[0].batchId);

  // Wrapping 250 children -> 1 create + 250 moves = 251 commands -> 250-cmd batch + 1 single move
  const wrap250 = planGroupIntoNewItem(
    tree,
    parentId,
    childIds.slice(0, MAX_BATCH_COMMANDS),
    randomUUID(),
    "Group 250",
  );
  assert.ok("edits" in wrap250);
  assert.equal(wrap250.edits.length, MAX_BATCH_COMMANDS + 1);
  const chunks250 = chunkBatchCommands(wrap250.edits, makeId);
  assert.equal(chunks250.length, 2);
  assert.equal(chunks250[0].items.length, MAX_BATCH_COMMANDS);
  assert.ok(chunks250[0].batchId);
  assert.equal(chunks250[1].items.length, 1);
  assert.equal(chunks250[1].batchId, undefined);
  assert.equal(chunks250[1].items[0].op, "move");

  // Moving 250 items -> 1 batch; moving 251 items -> 250-cmd batch + 1 single command
  const move250 = chunkBatchCommands(
    childIds.slice(0, MAX_BATCH_COMMANDS),
    makeId,
  );
  assert.equal(move250.length, 1);
  assert.ok(move250[0].batchId);

  const move251 = chunkBatchCommands(childIds, makeId);
  assert.equal(move251.length, 2);
  assert.equal(move251[0].items.length, MAX_BATCH_COMMANDS);
  assert.ok(move251[0].batchId);
  assert.equal(move251[1].items.length, 1);
  assert.equal(move251[1].batchId, undefined);
});
