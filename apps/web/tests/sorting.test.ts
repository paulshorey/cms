import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { chromium, firefox, webkit, type Page } from "playwright";
import { fixture } from "./fixture.ts";
import { expandMobileSidebar, guestSaved, headerAction } from "./picker.ts";
import { compareDates, between, freshDate, sortedTree } from "@cms/core/order";
import type { Snapshot } from "@cms/core/model";
import { apply } from "../src/tree.ts";

async function setup(t: TestContext) {
  const f = await fixture(t);
  const c = await f.client("paul");
  const send = (
    id: string,
    version: string,
    op: string,
    data: unknown,
    status = 200,
    mutationId = randomUUID(),
  ) =>
    c.call(
      c.path + "/commands",
      { op, itemId: id, baseVersion: version, mutationId, data },
      status,
    );
  async function add(body: string, parentId: string | null = null) {
    const id = randomUUID();
    const ack = await send(id, "0", "create", { body, parentId });
    const created = Date.parse(ack.createdAt);
    assert(compareDates(ack.sortDate, String(created)) >= 0);
    assert(compareDates(ack.sortDate, String(created + 1)) < 0);
    return id;
  }
  const snapshot = (): Promise<Snapshot> => c.call(c.path + "/snapshot");
  return { ...f, c, send, add, snapshot };
}
test("T21 · exact positions, anchored moves, stale destinations, history and retry", async (t) => {
  const { send, add, c, snapshot, db } = await setup(t);
  const a = await add("Parent"),
    b = await add("A", a),
    d = await add("B", a),
    x = await add("Branch"),
    y = await add("Leaf", x);
  const before = await snapshot();
  const pos = (s: Snapshot, id: string) =>
    s.items.find((i) => i.id === id)!.sortDate!;
  const move = {
    parentId: a,
    slot: { mode: "manual", afterId: b, beforeId: d },
  };
  const m = randomUUID();
  const ack = await send(x, "1", "move", move, 200, m);
  assert.deepEqual(await send(x, "1", "move", move, 200, m), ack);
  assert.equal(ack.sortDate, between(pos(before, b), pos(before, d)));
  assert.equal(ack.version, "2");
  assert.equal(ack.createdAt, before.items.find((i) => i.id === x)?.createdAt);
  const after = await snapshot();
  assert.equal(BigInt(after.revision), BigInt(before.revision) + 1n);
  assert.deepEqual(
    after.items.filter((i) => i.parentId === a).map((i) => i.id),
    [b, x, d],
  );
  assert.deepEqual(
    after.items.find((i) => i.id === y),
    before.items.find((i) => i.id === y),
  );
  assert.equal(
    (await c.call(c.path + "/items/" + x + "/history/2")).state.sortDate,
    ack.sortDate,
  );
  await send(
    a,
    "1",
    "move",
    { parentId: y, slot: { mode: "manual", beforeId: null, afterId: null } },
    422,
  );
  const extra = await add("Extra");
  assert.equal(
    (await send(extra, "1", "move", move, 409)).code,
    "position_changed",
  );
  assert.equal(
    (await snapshot()).items.find((i) => i.id === extra)?.parentId,
    null,
  );
  const above = await send(x, "2", "move", {
    parentId: a,
    slot: { mode: "manual", afterId: null, beforeId: b },
  });
  assert.equal(above.sortDate, between(undefined, pos(before, b)));
  const below = await send(x, "3", "move", {
    parentId: a,
    slot: { mode: "manual", afterId: d, beforeId: null },
  });
  assert.equal(below.sortDate, between(pos(before, d)));
  await send(a, "1", "setSort", { mode: "modified-desc" });
  assert.equal(
    (await send(extra, "1", "move", move, 409)).code,
    "sorting_changed",
  );
  await send(extra, "1", "move", {
    parentId: a,
    slot: { mode: "modified-desc" },
  });
  await send(
    d,
    "1",
    "move",
    { parentId: a, slot: { mode: "modified-desc" } },
    422,
  );
  await send(a, "2", "setSort", { mode: "manual-desc" });
  const reverse = await send(extra, "2", "move", {
    parentId: a,
    slot: { mode: "manual-desc", afterId: d, beforeId: b },
  });
  assert.equal(reverse.sortDate, ack.sortDate);
  assert.equal(
    (
      await db.query("SELECT count(*) n FROM items WHERE workspace_id=$1", [
        c.w,
      ])
    ).rows[0].n,
    "6",
  );
  let low = "1777777777777",
    high = between(low, "1777777777778");
  for (let n = 0; n < 200; n++) {
    const next = between(low, high);
    assert(compareDates(low, next) < 0 && compareDates(next, high) < 0);
    high = next;
  }
  assert.equal(
    freshDate([{ id: b, sortKey: "1", sortDate: "1000" }], 1000),
    "1000.5",
  );

  // Exercise the boundary without issuing a thousand preparatory moves.
  await db.query("UPDATE items SET sort_date=$1 WHERE id=$2", ["1", b]);
  await db.query("UPDATE items SET sort_date=$1 WHERE id=$2", [
    "1." + "0".repeat(1023) + "1",
    d,
  ]);
  const atLimit = await snapshot();
  const exhausted = {
    parentId: a,
    slot: { mode: "manual-desc", afterId: d, beforeId: b },
  } as const;
  const pending = {
    op: "move",
    itemId: x,
    baseVersion: "4",
    mutationId: randomUUID(),
    data: exhausted,
  } as const;
  assert.equal(apply(atLimit, pending), atLimit);
  assert.equal(
    (await send(x, "4", "move", exhausted, 409)).code,
    "position_exhausted",
  );
  assert.deepEqual(await snapshot(), atLimit);
});

test("T22 · inherited settings follow moves, future items and deliberate reset of overrides", async (t) => {
  const { send, add, c, snapshot, client } = await setup(t);
  const a = await add("Zulu"),
    b = await add("alpha"),
    d = await add("Delta", a),
    x = await add("x", d);
  await send(c.w, "1", "setRootSort", { mode: "name" });
  await send(c.w, "1", "setRootSort", { mode: "manual" }, 409);
  assert.deepEqual(
    (await snapshot()).items.filter((i) => !i.parentId).map((i) => i.id),
    [b, a],
  );
  const modes = async () => sortedTree(await snapshot(), () => undefined).modes;
  assert.equal((await modes()).get(x), "name");
  await send(a, "1", "setSort", { mode: "created-desc" });
  await send(d, "1", "setSort", { mode: "manual" });
  const later = await add("later", x);
  assert.equal((await modes()).get(later), "manual");
  await send(a, "2", "setSort", { mode: "modified" });
  assert.equal((await modes()).get(later), "manual");
  await send(
    a,
    "3",
    "setSort",
    { mode: "modified", reset: [{ id: d, version: "1" }] },
    409,
  );
  const m = randomUUID(),
    payload = { mode: "modified", reset: [{ id: d, version: "2" }] };
  const receipt = await send(a, "3", "setSort", payload, 200, m);
  assert.deepEqual(await send(a, "3", "setSort", payload, 200, m), receipt);
  assert.equal((await modes()).get(later), "modified");
  const child = (await snapshot()).items.find((i) => i.id === d)!;
  assert.equal(child.childSort, null);
  assert.equal(child.version, "3");
  assert.equal(
    (await c.call(c.path + "/items/" + d + "/history/3")).state.childSort,
    null,
  );
  await send(d, "3", "move", { parentId: b, slot: { mode: "name" } });
  assert.equal((await modes()).get(later), "name");
  await send(d, "4", "setSort", { mode: "manual" });
  await send(x, "1", "setSort", { mode: "name-desc" });
  await send(x, "2", "setArchived", { archived: true });
  const beforeReset = await snapshot();
  const reviewed = beforeReset.items
    .filter((i) => i.childSort)
    .map(({ id, version }) => ({ id, version }));
  assert.deepEqual(reviewed.map(({ id }) => id).sort(), [a, d].sort());
  const pendingRootReset = {
    itemId: c.w,
    op: "setRootSort",
    mutationId: randomUUID(),
    baseVersion: beforeReset.sortVersion!,
    data: { mode: "created", reset: reviewed },
  } as const;
  await send(
    c.w,
    pendingRootReset.baseVersion,
    pendingRootReset.op,
    { ...pendingRootReset.data, reset: reviewed.slice(0, 1) },
    409,
  );
  assert.deepEqual(await snapshot(), beforeReset);
  await send(
    c.w,
    pendingRootReset.baseVersion,
    pendingRootReset.op,
    pendingRootReset.data,
  );
  const afterReset = await snapshot();
  assert.equal(afterReset.rootSort, "created");
  assert.deepEqual(
    afterReset.items.filter((i) => !i.parentId).map((i) => i.id),
    [a, b],
  );
  assert.deepEqual(apply(afterReset, pendingRootReset).items, afterReset.items);
  await send(x, "3", "setArchived", { archived: false });
  assert.equal((await modes()).get(x), "name-desc");
  await send(x, "4", "setSort", { mode: null });
  assert.equal((await modes()).get(x), "created");
  const v = await client("viewer");
  await c.call(c.path + "/members/" + v.actor, { role: "viewer" }, 200, "PUT");
  for (const [op, id] of [
    ["setSort", b],
    ["setRootSort", c.w],
  ]) {
    await v.call(
      c.path + "/commands",
      {
        op,
        itemId: id,
        mutationId: randomUUID(),
        baseVersion: "1",
        data: { mode: "manual" },
      },
      403,
    );
  }
});

const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
const row = (p: Page, id: string) =>
  p.locator('aside nav .row[data-item-id="' + id + '"]');
async function drag(
  p: Page,
  id: string,
  target: string,
  percent: number,
  straightDown = false,
) {
  const handle = row(p, id).locator(".move-grip");
  await handle.scrollIntoViewIfNeeded();
  const from = (await handle.boundingBox())!;
  const targetRow = row(p, target);
  await targetRow.scrollIntoViewIfNeeded();
  const to = (await targetRow.boundingBox())!;
  await p.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await p.mouse.down();
  await p.mouse.move(
    straightDown ? from.x + from.width / 2 : to.x + 80,
    to.y + to.height * percent,
    { steps: 7 },
  );
  await p.mouse.up();
}
const browserForTest = () =>
  (({ firefox, webkit })[process.env.GUEST_BROWSER ?? ""] ?? chromium).launch();
async function page(t: TestContext) {
  const browser = await browserForTest();
  const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  p.setDefaultTimeout(7000);
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.name));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  return p;
}
async function shot(p: Page, name: string) {
  if (process.env.CMS_TEST_SCREENSHOTS)
    await p.screenshot({
      path: process.env.CMS_TEST_SCREENSHOTS + "/" + name + ".png",
    });
}
async function choose(
  p: Page,
  trigger: string,
  method: string,
  reset = false,
  direction?: string,
) {
  await button(p, trigger).click();
  const isWorkspace = trigger === "Sort workspace";
  if (!isWorkspace) {
    const menu = p.getByRole("dialog", { name: trigger });
    await menu.waitFor();
    await menu.getByRole("button", { name: /^Sort children/ }).click();
  }
  const popup = p.getByRole("dialog", {
    name: isWorkspace ? "Sort workspace" : "Sort children",
  });
  await popup.waitFor();
  await shot(p, isWorkspace ? "sorting-workspace" : "sorting-menu");
  await popup.getByRole("button", { name: method, exact: true }).click();
  if (direction) await popup.getByRole("button", { name: direction }).click();
  if (reset) await popup.getByRole("checkbox").check();
  await button(p, "Apply").click();
  await popup.waitFor({ state: "hidden" });
}
test("T23 · Sidebar drag toggle, pointer and keyboard moves, offline replay and shared sorting", async (t) => {
  const p = await page(t);
  const { origin, password, c, add, send, snapshot } = await setup(t);
  const a = await add("Weekend"),
    b = await add("Zoo", a),
    d = await add("Beach", a),
    x = await add("Camping"),
    y = await add("Tent", x);
  await p.goto(origin + "/w/" + c.w);
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await button(p, "Sign in").click();
  const synced = () =>
    p
      .getByRole("status")
      .filter({ hasText: "Synced · Available offline" })
      .waitFor();
  await synced();
  // Drag handles & checkboxes are hidden by default until Drag to order is toggled on.
  assert.equal(await p.locator("aside .move-grip").count(), 0);
  assert.equal(await p.locator("aside input.select-item").count(), 0);
  await button(p, "Drag to order").click();
  await button(p, "Done dragging").waitFor();
  assert.equal(await p.locator("aside .move-grip").count(), 5);
  assert.equal(await p.locator("aside input.select-item").count(), 5);

  const order = () =>
    p
      .locator("aside nav .row")
      .evaluateAll((list) => list.map((n) => n.getAttribute("data-item-id")));
  await shot(p, "sorting-tree");
  await p.context().setOffline(true);
  await drag(p, x, d, 0.1, true);
  assert.deepEqual(await order(), [a, b, x, y, d]);
  assert.equal(await row(p, y).getAttribute("data-depth"), "2");
  await drag(p, a, y, 0.5);
  assert.deepEqual(await order(), [a, b, x, y, d]);
  await drag(p, b, y, 0.5);
  assert.equal(await row(p, b).getAttribute("data-depth"), "3");
  await drag(p, b, a, 0.9);
  assert.equal(await row(p, b).getAttribute("data-depth"), "0");
  await drag(p, d, x, 0.1);
  assert.deepEqual(await order(), [a, d, x, y, b]);
  await choose(p, "Options for Weekend", "Name", false, "Z to A");
  assert.deepEqual(await order(), [a, x, y, d, b]);
  await p
    .getByRole("status")
    .filter({ hasText: "Saved on this device" })
    .waitFor();
  await p.reload();
  await row(p, y).waitFor();
  assert.deepEqual(await order(), [a, x, y, d, b]);
  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  await synced();
  const state = await snapshot();
  assert.equal(state.items.find((i) => i.id === a)?.childSort, "name-desc");
  assert.equal(state.items.find((i) => i.id === b)?.parentId, null);
  assert.equal(state.items.find((i) => i.id === x)?.parentId, a);
  assert.equal(state.items.find((i) => i.id === y)?.parentId, x);
  await choose(p, "Options for Camping", "Date created");
  await synced();
  await choose(p, "Options for Weekend", "Date modified", true);
  await synced();
  assert.equal(
    (await snapshot()).items.find((i) => i.id === x)?.childSort,
    null,
  );
  await button(p, "Drag to order").click();
  const handle = row(p, y).locator(".move-grip");
  await handle.press("Space");
  await p.locator(".drag-guide").waitFor();
  await row(p, a).locator("button.title").click();
  await p.locator(".drag-guide").waitFor({ state: "hidden" });
  assert.equal(await p.locator("aside nav .row[data-drop]").count(), 0);
  await handle.press("Space");
  await p.locator(".drag-guide").waitFor();
  await row(p, a).locator("button.title").focus();
  await p.locator(".drag-guide").waitFor({ state: "hidden" });
  await handle.press("Space");
  await handle.press("Home");
  await handle.press("Enter");
  await synced();
  assert.equal(
    (await snapshot()).items.find((i) => i.id === y)?.parentId,
    null,
  );
  await button(p, "Done dragging").click();
  assert.equal(await p.locator("aside .move-grip").count(), 0);
  await choose(p, "Sort workspace", "Name");
  await synced();
  assert.equal((await snapshot()).rootSort, "name");
  await p.setViewportSize({ width: 390, height: 844 });
  await expandMobileSidebar(p);
  await shot(p, "sorting-mobile");

  const version = (await snapshot()).sortVersion!;
  await p.context().setOffline(true);
  await choose(p, "Sort workspace", "Manual");
  await choose(p, "Sort workspace", "Date created");
  await send(c.w, version, "setRootSort", { mode: "modified" });
  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  const conflict = p.getByRole("heading", {
    name: "Review setRootSort · sorting changed",
  });
  await conflict.waitFor();
  let lookedUpItem = false;
  p.on("request", (request) => {
    if (request.url().endsWith(`/items/${c.w}`)) lookedUpItem = true;
  });
  await button(p, "Cancel operation").click();
  await p.waitForFunction(() =>
    document
      .querySelector<HTMLTextAreaElement>('textarea[aria-label="Mine"]')
      ?.value.includes('"created"'),
  );
  await conflict.waitFor();
  assert.equal(lookedUpItem, false);
  await button(p, "Cancel operation").click();
  await synced();
  assert.equal((await snapshot()).rootSort, "modified");

  await choose(p, "Options for Camping", "Name", false, "A to Z");
  await synced();
  const beforeReset = (await snapshot()).items.find((i) => i.id === x)!;
  await p.context().setOffline(true);
  await choose(p, "Options for Weekend", "Date created", true);
  // Edit Camping via 2-click inline sidebar editing.
  await row(p, x).locator("button.title").click();
  await row(p, x).locator("button.title").click();
  await row(p, x).locator("textarea.sidebar-edit").fill("Camping draft");
  await row(p, x).locator("textarea.sidebar-edit").press("Escape");
  await send(x, beforeReset.version, "setText", { body: "Camping remotely" });
  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  await p
    .getByRole("heading", { name: "Review setSort · sorting changed" })
    .waitFor();
  await button(p, "Cancel operation").click();
  await p
    .getByRole("heading", { name: "Review setText · stale version" })
    .waitFor();
  assert.equal(await p.getByLabel("Mine").inputValue(), "Camping draft");
  assert.equal(await p.getByLabel("Current").inputValue(), "Camping remotely");
  await button(p, "Use current").click();
  await synced();
  const afterReset = (await snapshot()).items.find((i) => i.id === x)!;
  assert.equal(afterReset.body, "Camping remotely");
  assert.equal(afterReset.childSort, "name");
});

test("T24 · guest sorting, editing, offline ZIP and sign-in merge", async (t) => {
  const p = await page(t);
  const { origin, password, snapshot, dir } = await setup(t);
  await p.goto(origin + "/w/guest");
  const ready = () =>
    p.getByRole("status").filter({ hasText: "Available offline" }).waitFor();
  await ready();
  async function addRoot(value: string) {
    await button(p, "+ New item").click();
    await p.getByLabel("Text", { exact: true }).fill(value);
    await button(p, "Options for " + value).waitFor();
    return (await p
      .locator("aside nav .row")
      .filter({ has: button(p, "Options for " + value) })
      .getAttribute("data-item-id"))!;
  }
  async function addChild(parentName: string, value: string) {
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
  const a = await addRoot("Picnic");
  const b = await addChild("Picnic", "Water");
  const d = await addChild("Picnic", "Apples");
  const x = await addRoot("Snacks");
  await button(p, "Drag to order").click();
  await drag(p, x, b, 0.1);
  await choose(p, "Options for Picnic", "Name");
  await choose(p, "Sort workspace", "Date created");
  await p.locator(".sort-trigger", { hasText: "Date created" }).waitFor();
  await p
    .getByRole("status")
    .filter({ hasText: "Saved in this browser" })
    .waitFor();
  await guestSaved(p, 4, 0);
  const order = () =>
    p
      .locator("aside nav .row")
      .evaluateAll((list) => list.map((n) => n.getAttribute("data-item-id")));
  assert.deepEqual(await order(), [a, d, x, b]);
  await p.context().setOffline(true);
  await p.reload();
  await row(p, b).waitFor();
  assert.deepEqual(await order(), [a, d, x, b]);
  await choose(p, "Options for Picnic", "Manual");
  assert.deepEqual(await order(), [a, x, b, d]);
  const [zip] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Download .zip").click(),
  ]);
  const { readArchive } = await import("../server/archive.ts");
  const data = await readArchive(await zip.path(), dir, 32768, async () => {});
  assert.equal(data.forest[0].rootSort, "created");
  assert.equal(
    data.forest[0].nodes.find((n) => n.body === "Picnic")?.extensions.childSort,
    "manual",
  );
  await p.context().setOffline(false);
  await button(p, "Sign in").click();
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await p.locator("form").getByRole("button", { name: "Sign in" }).click();
  await button(p, "Merge to Personal").click();
  await button(p, "Confirm merge").click();
  await p.getByText(/Merged 4 items/).waitFor();
  const saved = await snapshot();
  assert.equal(
    saved.items.find((i) => i.body === "Picnic")?.childSort,
    "manual",
  );
  assert.deepEqual(
    saved.items.filter((i) => i.parentId).map((i) => i.body),
    ["Snacks", "Water", "Apples"],
  );
});

test("T25 · migration preserves existing sibling order, duplicates, moves and archives", async (t) => {
  const { db } = await fixture(t);
  const client = await db.connect();
  const { readFile } = await import("node:fs/promises");
  const migration = (name: string) =>
    readFile(
      new URL("../../../lib/core/migrations/" + name + ".sql", import.meta.url),
      "utf8",
    );
  try {
    await client.query("BEGIN");
    await client.query("CREATE SCHEMA legacy; SET LOCAL search_path=legacy");
    for (const name of ["001_baseline", "002_portable", "003_guest"])
      await client.query(await migration(name));
    const actor = randomUUID(),
      w = randomUUID(),
      root = randomUUID();
    await client.query(
      "INSERT INTO accounts(id,auth_subject,password_hash) VALUES($1,'legacy','fixture')",
      [actor],
    );
    await client.query(
      "INSERT INTO workspaces(id,name,owner_id) VALUES($1,'Legacy',$2)",
      [w, actor],
    );
    await client.query(
      `INSERT INTO items(id,workspace_id,body,parent_id,sort_key,created_at,created_by,updated_by,archived) VALUES
   ($3,$1,'Parent',null,1,'2025-04-03T00:00:00Z',$2,$2,false),
   (gen_random_uuid(),$1,'Moved root',null,2,'2025-04-01T00:00:00Z',$2,$2,false),
   (gen_random_uuid(),$1,'First',$3,1,'2025-04-03T00:00:00Z',$2,$2,false),
   (gen_random_uuid(),$1,'Archived',$3,2,'2025-04-03T00:00:00Z',$2,$2,true),
   (gen_random_uuid(),$1,'Moved',$3,3,'2025-04-01T00:00:00Z',$2,$2,false)`,
      [w, actor, root],
    );
    await client.query(
      `INSERT INTO item_revisions(workspace_id,item_id,version,actor_id,mutation_id,action,state,change)
       VALUES($1,$2,1,$3,gen_random_uuid(),'create','{"body":"Parent"}','{}')`,
      [w, root, actor],
    );
    const history = () => client.query("SELECT * FROM item_revisions");
    const prior = (await history()).rows;
    await client.query(
      "SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED",
    );
    await client.query(await migration("004_sorting"));
    const rows = (
      await client.query(
        "SELECT body,sort_date,version,child_sort FROM items ORDER BY parent_id NULLS FIRST,sort_date",
      )
    ).rows;
    assert.deepEqual(
      rows.map((i) => i.body),
      ["Parent", "Moved root", "First", "Archived", "Moved"],
    );
    const initial = Date.parse("2025-04-03T00:00:00Z");
    assert.deepEqual(
      rows.map((i) => i.sort_date),
      [initial, initial + 1, initial, initial + 1, initial + 2].map(String),
    );
    assert(rows.every((r) => r.version === "1" && r.child_sort === null));
    assert.deepEqual((await history()).rows, prior);
    assert.deepEqual(
      (await client.query("SELECT root_sort,sort_version FROM workspaces"))
        .rows,
      [{ root_sort: "manual", sort_version: "1" }],
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("T26 · touch nesting and typing in a self-sorting list keep the same editor", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { origin } = await setup(t);
  const p = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  p.setDefaultTimeout(7000);
  await p.goto(origin + "/w/guest");
  await expandMobileSidebar(p);
  for (const name of ["Apricot", "Melon", "Peach"]) {
    await button(p, "+ New item").click();
    await p.getByLabel("Text", { exact: true }).fill(name);
    await button(p, "Options for " + name).waitFor();
  }
  await choose(p, "Sort workspace", "Name");
  const apricotRow = p
    .locator("aside nav .row")
    .filter({ has: button(p, "Options for Apricot") });
  await apricotRow.locator("button.title").click();
  await apricotRow.locator("button.title").click();
  const input = p.getByLabel("Sidebar text for Apricot");
  await input.fill("Z");
  await p.keyboard.type("ucchini");
  await p.getByLabel("Sidebar text for Zucchini").waitFor();
  await p.getByLabel("Sidebar text for Zucchini").press("Escape");
  const labels = () =>
    p
      .locator("aside nav .row button.title")
      .evaluateAll((list) => list.map((n) => n.textContent));
  assert.deepEqual(await labels(), ["Melon", "Peach", "Zucchini"]);
  await button(p, "Drag to order").click();
  await p
    .locator("aside nav")
    .evaluate((el) => el.scrollIntoView({ block: "center" }));
  const from = (await button(p, "Move branch Zucchini").boundingBox())!;
  const to = (await p
    .locator("aside nav .row")
    .filter({ has: button(p, "Options for Melon") })
    .boundingBox())!;
  const client = await p.context().newCDPSession(p);
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 },
    end = { x: to.x + 60, y: to.y + to.height / 2 };
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [start],
  });
  await client.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [end],
  });
  await client.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await p
    .locator('aside nav .row[data-depth="1"] button.title', {
      hasText: "Zucchini",
    })
    .waitFor();
  assert.deepEqual(await labels(), ["Melon", "Zucchini", "Peach"]);
  await shot(p, "phone-drag");
});

test("T27 · narrow gaps and a contested drop never rewrite adjacent items", async (t) => {
  const { send, add, snapshot, c, db } = await setup(t);
  const p = await add("Parent"),
    a = await add("Left", p),
    b = await add("Right", p),
    x = await add("X"),
    y = await add("Y");
  const base = await snapshot();
  const left = base.items.find((i) => i.id === a)!;
  const slot = (end: string) => ({
    parentId: p,
    slot: { mode: "manual", afterId: a, beforeId: end },
  });
  const requests = await Promise.allSettled(
    [x, y].map((id) => send(id, "1", "move", slot(b))),
  );
  const accepted = requests.find((r) => r.status === "fulfilled");
  const rejected = requests.find((r) => r.status === "rejected");
  assert(accepted && rejected);
  assert.match(String(rejected.reason), /position_changed/);
  let end = accepted.value.itemId;
  let date = accepted.value.sortDate;
  for (let i = 0; i < 40; i++) {
    const id = await add("Pending " + i);
    const result = await send(id, "1", "move", slot(end));
    assert(
      compareDates(left.sortDate!, result.sortDate) < 0 &&
        compareDates(result.sortDate, date) < 0,
    );
    date = result.sortDate;
    end = id;
  }
  const data = await snapshot();
  const list = data.items.filter((i) => i.parentId === p);
  assert.equal(list[1].id, end);
  assert.deepEqual(list[0], left);
  assert.deepEqual(
    list.at(-1),
    base.items.find((i) => i.id === b),
  );
  assert.equal(
    (
      await db.query(
        "SELECT count(DISTINCT sort_date) n FROM items WHERE workspace_id=$1 AND parent_id=$2",
        [c.w, p],
      )
    ).rows[0].n,
    String(list.length),
  );
});
