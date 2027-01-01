import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { fixture } from "./fixture.ts";
import { headerAction, openAccountMenu } from "./picker.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Snapshot } from "@cms/core/model";
const HEADER_MENU_ITEMS = new Set([
  "Sync",
  "Backup & restore",
  "API keys",
  "API docs",
  "Account",
  "Sign out",
]);
const click = (p: Page, name: string) =>
  HEADER_MENU_ITEMS.has(name)
    ? headerAction(p, name)
    : p.getByRole("button", { name, exact: true }).first().click();
async function chooseItemOption(p: Page, name: string) {
  await p.locator("main button.item-options").click();
  const menu = p.getByRole("dialog", { name: /^Options for / });
  await menu.waitFor();
  await menu.getByRole("button", { name, exact: true }).click();
}
const input = (p: Page) => p.getByLabel("Text", { exact: true });
async function status(p: Page, text: string) {
  await p
    .getByRole("status")
    .filter({ hasText: text })
    .waitFor({ timeout: 12000 });
}
async function enter(p: Page, origin: string, password: string) {
  p.setDefaultTimeout(6000);
  p.on("pageerror", (e) => console.error(e.message));
  await p.goto(origin + "/login");
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced · Available offline");
}
async function create(p: Page, text: string, action = "+ New item") {
  if (action === "+ Child" || action === "+ Sibling") {
    await chooseItemOption(p, action);
  } else {
    await click(p, action);
  }
  await input(p).fill(text);
}
test("T06,11,16 · offline standalone restart, tabs and lost upload response", async (t) => {
  const { origin, password, client } = await fixture(t);
  const user = await client("paul");
  const dir = await mkdtemp(join(tmpdir(), "cms-browser-"));
  let ctx = await chromium.launchPersistentContext(dir, { headless: true });
  t.after(async () => {
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  });
  let p = ctx.pages()[0];
  await enter(p, origin, password);
  await ctx.setOffline(true);
  await create(p, "Japan trip");
  const a = p.url().split("/").pop()!;
  await create(p, "Renew passport", "+ Child");
  const b = p.url().split("/").pop()!;
  await click(p, "Japan trip");
  await chooseItemOption(p, "Link to…");
  await p
    .getByRole("dialog", { name: "Link to" })
    .getByRole("button", { name: "Japan trip / Renew passport", exact: true })
    .click();
  await input(p).fill("Japan trip 2027");
  await status(p, "Saved on this device");
  const url = p.url();
  await ctx.close();
  ctx = await chromium.launchPersistentContext(dir, {
    headless: true,
    offline: true,
  });
  p = ctx.pages()[0];
  p.setDefaultTimeout(6000);
  await p.goto(url);
  await status(p, "Saved on this device");
  assert.equal(await input(p).inputValue(), "Japan trip 2027");
  await ctx.setOffline(false);
  await click(p, "Sync");
  await status(p, "Synced");
  const s: Snapshot = await user.call(user.path + "/snapshot");
  assert.deepEqual(s.links, [{ sourceId: a, targetId: b }]);
  assert.equal(s.items.find((i) => i.id === a)?.version, "3");
  assert.equal(s.items.find((i) => i.id === b)?.parentId, a);
  const second = await ctx.newPage();
  second.setDefaultTimeout(6000);
  await second.goto(url);
  await status(second, "another tab");
  assert(await input(second).isDisabled());
  await p.close();
  p = second;
  await status(p, "Synced");
  await p.setViewportSize({ width: 375, height: 760 });
  await p.getByLabel("Choose file").setInputFiles({
    name: "receipt.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Receipt"),
  });
  let lost = false;
  await p.route("**/attachments", async (r) => {
    if (r.request().method() === "POST" && !lost) {
      await r.fetch();
      lost = true;
      await input(p).fill("Typed while uploading");
      await r.abort();
    } else await r.continue();
  });
  await click(p, "Upload");
  await p.getByText("receipt.txt", { exact: true }).waitFor({ timeout: 15000 });
  await status(p, "Synced");
  assert(lost);
  const after = await user.call(user.path + "/items/" + a);
  assert.equal(after.attachments.length, 1);
  assert.equal(after.body, "Typed while uploading");
  await chooseItemOption(p, "Archive");
  await status(p, "Synced");
  await p.reload();
  await click(p, "Undo");
  await status(p, "Synced");
  assert.equal(await input(p).inputValue(), after.body);
});
test("T07,08,13,15 · delayed writes, stale text, move followed by text, hidden drafts", async (t) => {
  const { origin, password, client } = await fixture(t);
  const browser = await chromium.launch();
  t.after(async () => browser.close());
  const p = await browser.newPage();
  const user = await client("paul");
  const remote = async (itemId: string, op: string, data: object) => {
    const item = await user.call(user.path + "/items/" + itemId);
    await user.call(user.path + "/commands", {
      itemId,
      op,
      data,
      baseVersion: item.version,
      mutationId: randomUUID(),
    });
  };
  await enter(p, origin, password);
  await create(p, "Parent");
  await status(p, "Synced");
  await create(p, "Child", "+ Child");
  await status(p, "Synced");
  const id = p.url().split("/").pop()!;
  await remote(id, "setText", { body: "Other device" });
  await input(p).fill("My draft");
  await status(p, "Review needed");
  assert.equal(
    await p.getByLabel("Current", { exact: true }).inputValue(),
    "Other device",
  );
  await remote(id, "setText", { body: "Third save" });
  await click(p, "Keep mine");
  await p
    .getByLabel("Current", { exact: true })
    .and(p.locator("textarea"))
    .waitFor();
  await status(p, "Review needed");
  await p.getByLabel("Edit a combined copy").fill("My draft + third save");
  await click(p, "Save combined copy");
  await status(p, "Synced");
  let release!: () => void, hit!: () => void;
  const gate = new Promise<void>((ok) => {
      release = ok;
    }),
    started = new Promise<void>((ok) => {
      hit = ok;
    });
  await p.route(
    "**/commands",
    async (r) => {
      const response = await r.fetch();
      hit();
      await gate;
      await r.fulfill({ response });
    },
    { times: 1 },
  );
  await input(p).fill("Early");
  await started;
  await input(p).fill("Late");
  await status(p, "Saved on this device");
  release();
  await status(p, "Synced");
  assert.equal(await input(p).inputValue(), "Late");
  await p.context().setOffline(true);
  await chooseItemOption(p, "Move under…");
  await p
    .getByRole("dialog", { name: "Move under" })
    .getByRole("button", { name: "Workspace root", exact: true })
    .click();
  await input(p).fill("Moved draft");
  await status(p, "Saved on this device");
  await remote(id, "setText", { body: "Changed elsewhere" });
  await p.context().setOffline(false);
  await click(p, "Sync");
  await status(p, "Review needed");
  await click(p, "Keep mine");
  await p.getByRole("heading", { name: /Review setText/ }).waitFor();
  assert.equal(
    await p.getByLabel("Mine", { exact: true }).inputValue(),
    "Moved draft",
  );
  await click(p, "Use current");
  await status(p, "Synced");
  assert.equal(await input(p).inputValue(), "Changed elsewhere");
  await p.context().setOffline(true);
  await input(p).fill("Hidden draft");
  await status(p, "Saved on this device");
  await remote(id, "setArchived", { archived: true });
  await p.context().setOffline(false);
  await click(p, "Sync");
  await status(p, "Review needed");
  assert.equal(
    await p.getByLabel("Mine", { exact: true }).inputValue(),
    "Hidden draft",
  );
  await click(p, "Cancel operation");
  await status(p, "Synced");
  assert(
    !((await user.call(user.path + "/snapshot")) as Snapshot).items.some(
      (i) => i.id === id,
    ),
  );
});

test("cancelling rejected operations preserves later text and orphaned drafts", async (t) => {
  const { origin, password, client } = await fixture(t);
  const user = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  await enter(p, origin, password);
  await create(p, "Original text");
  await status(p, "Synced");
  const id = p.url().split("/").pop()!;
  let release!: () => void, hit!: () => void;
  const gate = new Promise<void>((ok) => {
      release = ok;
    }),
    started = new Promise<void>((ok) => {
      hit = ok;
    });
  await p.route(
    "**/commands",
    async (r) => {
      const response = await r.fetch();
      hit();
      await gate;
      await r.fulfill({ response });
    },
    { times: 1 },
  );
  await input(p).fill("");
  await started;
  await input(p).fill("Later valid edit");
  await status(p, "Saved on this device");
  release();
  await status(p, "Synced");
  assert.equal(
    await p.getByRole("heading", { name: /content required/ }).count(),
    0,
  );
  assert.equal(
    (await user.call(user.path + "/items/" + id)).body,
    "Later valid edit",
  );

  await p.context().setOffline(true);
  await create(p, "Initial child", "+ Child");
  await create(p, "Independent root");
  await click(p, "Initial child");
  await input(p).fill("Recoverable child draft");
  await status(p, "Saved on this device");
  const parent = await user.call(user.path + "/items/" + id);
  await user.call(user.path + "/commands", {
    itemId: id,
    op: "setArchived",
    data: { archived: true },
    baseVersion: parent.version,
    mutationId: randomUUID(),
  });
  await p.context().setOffline(false);
  await p
    .getByRole("heading", { name: /Review create.*unavailable/ })
    .waitFor();
  await click(p, "Cancel operation");
  await p.getByRole("heading", { name: /creation cancelled/ }).waitFor();
  await p.reload();
  assert.equal(
    await p.getByLabel("Mine", { exact: true }).inputValue(),
    "Recoverable child draft",
  );
  assert(
    ((await user.call(user.path + "/snapshot")) as Snapshot).items.some(
      (i) => i.body === "Independent root",
    ),
  );
});

test("upload queued before creation is acknowledged preserves nested text", async (t) => {
  const { origin, password, client } = await fixture(t);
  const user = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  await enter(p, origin, password);
  await create(p, "Root branch");
  await status(p, "Synced");
  await create(p, "Nested parent", "+ Child");
  await status(p, "Synced");
  const parentId = p.url().split("/").pop()!;
  await click(p, "Toggle Root branch");
  await p.getByLabel("Search items").fill("Nested parent");
  let release!: () => void, hit!: () => void;
  const gate = new Promise<void>((ok) => {
      release = ok;
    }),
    started = new Promise<void>((ok) => {
      hit = ok;
    });
  await p.route(
    "**/commands",
    async (route) => {
      const response = await route.fetch();
      hit();
      await gate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await click(p, "Options for Nested parent");
  await p
    .getByRole("dialog", { name: "Options for Nested parent" })
    .getByRole("button", { name: "+ Child", exact: true })
    .click();
  await input(p).fill("Original nested note");
  await started;
  const id = p.url().split("/").pop()!;
  await p.getByLabel("Choose file").setInputFiles({
    name: "details.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Details"),
  });
  await click(p, "Upload");
  await status(p, "Saved on this device");
  assert.equal(await input(p).inputValue(), "Original nested note");
  await p
    .getByRole("button", { name: "Original nested note", exact: true })
    .waitFor();
  await input(p).press("End");
  await input(p).press("!");
  release();
  await status(p, "Synced");
  const saved = await user.call(user.path + "/items/" + id);
  assert.equal(saved.parentId, parentId);
  assert.equal(saved.body, "Original nested note!");
  assert.equal(saved.attachments[0].originalName, "details.txt");
});

test("restore settles when another device archives it before read-back", async (t) => {
  const { origin, password, client } = await fixture(t);
  const user = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  await enter(p, origin, password);
  await create(p, "Historical text");
  await status(p, "Synced");
  const id = p.url().split("/").pop()!;
  await input(p).fill("Current text");
  await status(p, "Synced");
  await chooseItemOption(p, "History");
  const historyDialog = p.getByRole("dialog", { name: "History" });
  await historyDialog.waitFor();
  await p.route(
    "**/commands",
    async (route) => {
      const response = await route.fetch();
      const ack = await response.json();
      await user.call(user.path + "/commands", {
        itemId: id,
        op: "setArchived",
        data: { archived: true },
        baseVersion: ack.version,
        mutationId: randomUUID(),
      });
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await historyDialog
    .getByRole("button", { name: "Restore text v1", exact: true })
    .click();
  await p.getByRole("heading", { name: "Item unavailable" }).waitFor();
  await status(p, "Synced");
  assert.equal((await user.call(user.path + "/snapshot")).items.length, 0);
});

test("another tab switching accounts preserves the new offline identity", async (t) => {
  const { origin, password } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await enter(p, origin, password);
  await create(p, "First account note");
  await status(p, "Synced");
  await ctx.clearCookies();
  const other = await ctx.newPage();
  await other.goto(origin + "/login");
  await other.getByLabel("Username").fill("editor");
  await other.getByLabel("Password").fill(password);
  await click(other, "Sign in");
  await status(other, "Synced · Available offline");
  await p.getByLabel("Password").waitFor();
  await ctx.setOffline(true);
  await other.reload();
  await other.getByText("Your outline is empty.", { exact: true }).waitFor();
  await create(other, "Second account note");
  await status(other, "Saved on this device");
  await other.reload();
  await input(other).waitFor();
  assert.equal(await input(other).inputValue(), "Second account note");
});

test("an old receipt preserves a newer snapshot when the next edit conflicts", async (t) => {
  const { origin, password, client } = await fixture(t);
  const owner = await client("paul");
  const editor = await client("editor");
  const member = owner.path + "/members/" + editor.actor;
  await owner.call(member, { role: "editor" }, 200, "PUT");
  const itemId = randomUUID();
  await owner.call(owner.path + "/commands", {
    itemId,
    mutationId: randomUUID(),
    baseVersion: "0",
    op: "create",
    data: { body: "Original", parentId: null },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  p.setDefaultTimeout(6000);
  await p.goto(origin + "/w/" + owner.w + "/i/" + itemId);
  await p.getByLabel("Username").fill("editor");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced");
  let release!: () => void, hit!: () => void;
  const gate = new Promise<void>((ok) => {
      release = ok;
    }),
    started = new Promise<void>((ok) => {
      hit = ok;
    });
  await p.route(
    "**/commands",
    async (route) => {
      await route.fetch();
      hit();
      await gate;
      await route.abort();
    },
    { times: 1 },
  );
  await input(p).fill("Committed before receipt was lost");
  await started;
  try {
    const number = p.getByPlaceholder("0.00");
    await number.fill("5");
    await number.press("Tab");
    await status(p, "Saved on this device");
    await owner.call(owner.path + "/commands", {
      itemId,
      mutationId: randomUUID(),
      baseVersion: "2",
      op: "setText",
      data: { body: "Newer server text" },
    });
    await owner.call(member, { role: "viewer" }, 200, "PUT");
  } finally {
    release();
  }
  await p.getByText(/Edits paused/).waitFor();
  await owner.call(member, { role: "editor" }, 200, "PUT");
  await p.reload();
  await click(p, "Resume pending edits");
  await p
    .getByRole("heading", { name: /Review setFields.*stale version/ })
    .waitFor();
  assert.equal(await input(p).inputValue(), "Newer server text");
});

test("T10,11 · denied replay, expired session, quota failure and sign-out", async (t) => {
  const { origin, password, client, db } = await fixture(t);
  const owner = await client("paul"),
    editor = await client("editor");
  const member = owner.path + "/members/" + editor.actor;
  await owner.call(member, { role: "editor" }, 200, "PUT");
  const id = randomUUID();
  await owner.call(owner.path + "/commands", {
    op: "create",
    itemId: id,
    mutationId: randomUUID(),
    baseVersion: "0",
    data: { body: "Shared", parentId: null },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  p.setDefaultTimeout(7000);
  const url = origin + "/w/" + owner.w + "/i/" + id;
  await p.goto(url);
  await p.getByLabel("Username").fill("editor");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced");
  await p.context().setOffline(true);
  await input(p).fill("Unsent edit");
  await status(p, "Saved on this device");
  await p.route(
    "**/commands",
    async (route) => {
      await owner.call(member, { role: "viewer" }, 200, "PUT");
      await route.continue();
    },
    { times: 1 },
  );
  await p.context().setOffline(false);
  await p.getByText(/Edits paused/).waitFor();
  assert.equal(await input(p).inputValue(), "Shared");
  assert(await input(p).isDisabled());
  await owner.call(member, undefined, 200, "DELETE");
  await click(p, "Sync");
  await p.waitForFunction(
    () =>
      !document.querySelector("textarea") &&
      document.body.innerText.includes("Your outline is empty"),
  );
  assert.equal((await owner.call(owner.path + "/items/" + id)).body, "Shared");
  await owner.call(member, { role: "editor" }, 200, "PUT");
  await p.goto(url);
  await p.getByText(/Edits paused/).waitFor();
  await click(p, "Resume pending edits");
  await status(p, "Synced");
  assert.equal(
    (await owner.call(owner.path + "/items/" + id)).body,
    "Unsent edit",
  );
  await p.context().setOffline(true);
  await input(p).fill("Private revoked draft");
  await status(p, "Saved on this device");
  await owner.call(member, undefined, 200, "DELETE");
  await p.context().setOffline(false);
  await p.getByText("Your outline is empty").waitFor();
  const discard = p.waitForEvent("dialog", { timeout: 7000 });
  const signOut = click(p, "Sign out");
  const dialog = await discard;
  const message = dialog.message();
  await dialog.accept();
  await signOut;
  assert.match(message, /Discard the locked edits/);
  await p.getByLabel("Password").waitFor();
  await p.getByLabel("Username").fill("editor");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced");
  await owner.call(member, { role: "editor" }, 200, "PUT");
  await p.goto(url);
  await status(p, "Synced");
  assert.equal(await input(p).inputValue(), "Unsent edit");
  assert.equal(await p.getByText(/Edits paused/).count(), 0);
  await p.context().clearCookies();
  await click(p, "Sync");
  await p.getByLabel("Password").waitFor();
  await p.getByLabel("Username").fill("editor");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced");
  await click(p, "Sign out");
  await p.getByLabel("Password").waitFor();
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced");
  await p.evaluate(() => {
    IDBObjectStore.prototype.put = function () {
      throw new DOMException("Quota", "QuotaExceededError");
    };
  });
  await input(p).fill("Copy this draft");
  await status(p, "Not saved");
  assert.equal(await input(p).inputValue(), "Copy this draft");
  const accountMenu = await openAccountMenu(p);
  assert(
    await accountMenu
      .getByRole("button", { name: "Sign out", exact: true })
      .isDisabled(),
  );
});

test("stale archive undo retires cleanly on Use current, Keep mine, and remote unarchive across snapshot refreshes and workspace reopen", async (t) => {
  const { origin, password, client } = await fixture(t);
  const user = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  await enter(p, origin, password);

  // 1. Archive item A in Browser, mutate + re-archive item A remotely (v2 -> v5), click Undo -> Use current!
  await create(p, "Item A original");
  await status(p, "Synced");
  const idA = p.url().split("/").pop()!;
  const wsUrl = new URL(`/workspaces/${user.w}`, origin).href;

  await chooseItemOption(p, "Archive");
  await status(p, "Synced");
  await p.getByText("Branch archived").waitFor();

  // Another client restores item A (v3), edits it (v4), and archives it again (v5).
  await user.call(`${user.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: idA,
    baseVersion: "2",
    data: { archived: false },
  });
  await user.call(`${user.path}/commands`, {
    op: "setText",
    mutationId: randomUUID(),
    itemId: idA,
    baseVersion: "3",
    data: { body: "Item A updated while restored" },
  });
  await user.call(`${user.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: idA,
    baseVersion: "4",
    data: { archived: true },
  });

  await click(p, "Undo");
  await status(p, "Review needed");
  await p.getByRole("heading", { name: /Review setArchived/ }).waitFor();
  assert.match(
    await p.getByLabel("Current", { exact: true }).inputValue(),
    /Item A updated while restored/,
  );

  // Explicitly accept the committed archived state (Use current) -> stale undo banner must disappear permanently!
  await click(p, "Use current");
  await status(p, "Synced");
  assert.equal(await p.getByText("Branch archived").count(), 0);
  assert.equal(
    await p.getByRole("button", { name: "Undo", exact: true }).count(),
    0,
  );

  // Subsequent snapshot refresh AND reopening the workspace must NOT resurrect the stale v2 Undo banner!
  await click(p, "Sync");
  await status(p, "Synced");
  assert.equal(await p.getByText("Branch archived").count(), 0);
  await p.goto(wsUrl);
  await status(p, "Synced");
  assert.equal(await p.getByText("Branch archived").count(), 0);

  // 2. Archive item B in Browser, mutate + re-archive item B remotely (v2 -> v5), click Undo -> Keep mine!
  await create(p, "Item B original");
  await status(p, "Synced");
  const idB = p.url().split("/").pop()!;

  await chooseItemOption(p, "Archive");
  await status(p, "Synced");
  await p.getByText("Branch archived").waitFor();

  await user.call(`${user.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: idB,
    baseVersion: "2",
    data: { archived: false },
  });
  await user.call(`${user.path}/commands`, {
    op: "setText",
    mutationId: randomUUID(),
    itemId: idB,
    baseVersion: "3",
    data: { body: "Item B restored via Keep mine" },
  });
  await user.call(`${user.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: idB,
    baseVersion: "4",
    data: { archived: true },
  });

  await click(p, "Undo");
  await status(p, "Review needed");
  await p.getByRole("heading", { name: /Review setArchived/ }).waitFor();
  await click(p, "Keep mine");
  await status(p, "Synced");

  // Item B is restored at v6 with the remote text, and Undo banner is retired across Sync and workspace reopen!
  await p
    .getByRole("button", { name: "Item B restored via Keep mine", exact: true })
    .waitFor();
  assert.equal(await p.getByText("Branch archived").count(), 0);
  await click(p, "Sync");
  await status(p, "Synced");
  assert.equal(await p.getByText("Branch archived").count(), 0);
  await p.goto(wsUrl);
  await status(p, "Synced");
  await p
    .getByRole("button", { name: "Item B restored via Keep mine", exact: true })
    .waitFor();
  assert.equal(await p.getByText("Branch archived").count(), 0);

  // 3. Archive item B again, restore it from another client before clicking Undo, and verify Sync retires the stale Undo banner!
  await click(p, "Item B restored via Keep mine");
  await chooseItemOption(p, "Archive");
  await status(p, "Synced");
  await p.getByText("Branch archived").waitFor();
  await user.call(`${user.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: idB,
    baseVersion: "7",
    data: { archived: false },
  });
  await click(p, "Sync");
  await status(p, "Synced");
  await p
    .getByRole("button", { name: "Item B restored via Keep mine", exact: true })
    .waitFor();
  assert.equal(await p.getByText("Branch archived").count(), 0);
});

test("floating toasts, debounced autosave, empty existing items, and beforeunload guard", async (t) => {
  const { origin, password, client } = await fixture(t);
  const user = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  await enter(p, origin, password);

  // 1. Debounced autosave: rapid edits on a new item coalesce into a single create POST.
  let commandPosts = 0;
  p.on("request", (req) => {
    if (
      req.method() === "POST" &&
      req.url().includes("/api/v1/workspaces/") &&
      req.url().endsWith("/commands")
    ) {
      commandPosts++;
    }
  });
  await click(p, "+ New item");
  await input(p).fill("Draft 1");
  await new Promise((r) => setTimeout(r, 400));
  await input(p).fill("Draft 12");
  await new Promise((r) => setTimeout(r, 400));
  await input(p).fill("Draft 123");
  await new Promise((r) => setTimeout(r, 400));
  await input(p).fill("Final debounced text");
  assert.equal(
    commandPosts,
    0,
    "Autosave must not fire while user is still typing within debounce window",
  );
  await status(p, "Synced");
  assert.equal(
    commandPosts,
    1,
    "Rapid typing on a new item should coalesce into one create command",
  );
  const idA = p.url().split("/").pop()!;

  // 1b. Typing into a NEW item and deleting all text BEFORE it saves reverts to an unsaved blank draft
  // and does NOT create an empty item on the server.
  const postsBeforeCancelledNew = commandPosts;
  await click(p, "+ New item");
  await input(p).fill("Oops typo");
  await input(p).fill("");
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(
    commandPosts,
    postsBeforeCancelledNew,
    "Deleting text on a brand-new unsaved item must not save an empty item",
  );
  assert.equal((await user.call(user.path + "/snapshot")).items.length, 1);

  // Create a second item to verify editing multiple items cleanly.
  await create(p, "Second item");
  await status(p, "Synced");
  const idB = p.url().split("/").pop()!;

  // 2. Deleting all text on an ALREADY-SAVED existing item autosaves cleanly (no content_required error/toast).
  await click(p, "Final debounced text");
  await input(p).fill("");
  await status(p, "Synced");
  assert.equal(
    await p.locator('[data-toast-id="content-required"]').count(),
    0,
  );
  assert.equal(await p.getByRole("heading", { name: /Review / }).count(), 0);
  assert.equal(await input(p).inputValue(), "");
  assert(await input(p).isEditable());
  assert.equal((await user.call(user.path + "/items/" + idA)).body, "");

  // Reloading after clearing text shows NO beforeunload prompt and preserves the empty saved item as "Untitled".
  let beforeUnloadCount = 0;
  const onDialog = async (d: {
    type: () => string;
    dismiss: () => Promise<void>;
  }) => {
    if (d.type() === "beforeunload") {
      beforeUnloadCount++;
      await d.dismiss();
    }
  };
  p.on("dialog", onDialog);
  await p.reload();
  await status(p, "Synced");
  assert.equal(
    beforeUnloadCount,
    0,
    "Expected no beforeunload prompt once cleared existing item is synced",
  );
  await p.getByRole("button", { name: "Untitled", exact: true }).waitFor();
  assert.equal(await input(p).inputValue(), "");

  // Typing new text into the emptied item triggers beforeunload during debounce and syncs cleanly!
  await input(p).fill("Recovered text");
  await p.reload({ timeout: 2000 }).catch(() => {});
  assert(
    beforeUnloadCount >= 1,
    "Expected beforeunload prompt while debounced text edit is unsaved",
  );
  await status(p, "Synced");
  assert.equal(
    (await user.call(user.path + "/items/" + idA)).body,
    "Recovered text",
  );

  // Once synced, reloading triggers NO beforeunload prompt!
  const beforeUnloadWhenClean = beforeUnloadCount;
  await p.reload();
  await status(p, "Synced");
  assert.equal(
    beforeUnloadCount,
    beforeUnloadWhenClean,
    "Expected no beforeunload prompt when all changes are synced",
  );

  // Uncommitted Number field triggers beforeunload before blur; clearing text AND clearing Number both save cleanly!
  await p.getByPlaceholder("0.00").click();
  await p.getByPlaceholder("0.00").fill("99");
  const beforeUnloadWhileNumberDirty = beforeUnloadCount;
  await p.reload({ timeout: 2000 }).catch(() => {});
  assert(
    beforeUnloadCount > beforeUnloadWhileNumberDirty,
    "Expected beforeunload prompt while Number input has uncommitted change",
  );
  await p.getByPlaceholder("0.00").blur();
  await status(p, "Synced");
  await input(p).fill("");
  await status(p, "Synced");
  assert.equal((await user.call(user.path + "/items/" + idA)).body, "");
  assert.equal(
    (await user.call(user.path + "/items/" + idA)).numberValue,
    "99",
  );

  // Clearing the last scalar field on an existing item also saves cleanly!
  await click(p, "Second item");
  await p.getByPlaceholder("0.00").fill("7");
  await p.getByPlaceholder("0.00").blur();
  await status(p, "Synced");
  await input(p).fill("");
  await status(p, "Synced");
  await p.getByPlaceholder("0.00").fill("");
  await p.getByPlaceholder("0.00").blur();
  await status(p, "Synced");
  assert.equal(
    await p.locator('[data-toast-id="content-required"]').count(),
    0,
  );
  const itemBAfter = await user.call(user.path + "/items/" + idB);
  assert.equal(itemBAfter.body, "");
  assert.equal(itemBAfter.numberValue, null);

  // Clearing text while a new item's create is already in-flight saves the cleared text right behind create.
  let releaseCreate!: () => void;
  let createStarted!: () => void;
  const createGate = new Promise<void>((ok) => {
    releaseCreate = ok;
  });
  const createHit = new Promise<void>((ok) => {
    createStarted = ok;
  });
  await p.route(
    "**/commands",
    async (route) => {
      const response = await route.fetch();
      createStarted();
      await createGate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await click(p, "+ New item");
  await input(p).fill("Inflight create");
  const idC = p.url().split("/").pop()!;
  await createHit;
  try {
    await input(p).fill("");
    await status(p, "Saved on this device");
  } finally {
    releaseCreate();
  }
  await status(p, "Synced");
  assert.equal(await input(p).inputValue(), "");
  assert.equal((await user.call(user.path + "/items/" + idC)).body, "");
  const beforeUnloadAfterInflight = beforeUnloadCount;
  await p.reload();
  await status(p, "Synced");
  assert.equal(beforeUnloadCount, beforeUnloadAfterInflight);
  assert.equal(await input(p).inputValue(), "");
  p.off("dialog", onDialog);

  // 4. Branch archived toast floats fixed, closes via X (and does not resurrect on reload), and Undo shows success toast!
  await click(p, "99");
  const topBeforeArchive = await p
    .locator(".layout")
    .evaluate((el) => el.getBoundingClientRect().top);
  await chooseItemOption(p, "Archive");
  await status(p, "Synced");
  const archiveToast = p.locator('[data-toast-id="branch-archived"]');
  await archiveToast.waitFor();
  assert.equal(
    await archiveToast.getAttribute("data-toast-variant"),
    "warning",
  );
  const topWithArchiveToast = await p
    .locator(".layout")
    .evaluate((el) => el.getBoundingClientRect().top);
  assert(Math.abs(topWithArchiveToast - topBeforeArchive) < 1);

  // Dismiss via X -> closes immediately and stays gone across reload!
  await archiveToast
    .getByRole("button", { name: "Close notification" })
    .click();
  await archiveToast.waitFor({ state: "detached" });
  await status(p, "Synced");
  await p.reload();
  await status(p, "Synced");
  assert.equal(await p.getByText("Branch archived").count(), 0);

  // Archive an empty item and click Undo -> restores branch and shows success toast!
  await p
    .locator('aside nav .row[data-item-id="' + idB + '"] button.title')
    .click();
  await chooseItemOption(p, "Archive");
  await status(p, "Synced");
  await archiveToast.waitFor();
  await archiveToast.getByRole("button", { name: "Undo", exact: true }).click();
  await archiveToast.waitFor({ state: "detached" });
  await status(p, "Synced");
  const restoredToast = p.locator('[data-toast-id="branch-restored"]');
  await restoredToast.waitFor();
  assert.equal(
    await restoredToast.getAttribute("data-toast-variant"),
    "success",
  );
});

test("toast auto-dismiss durations: 5s success, 10s warning with pause on hover, and 20s error", async (t) => {
  const { origin, password } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage();
  await enter(p, origin, password);
  await create(p, "Toast timing note");
  await status(p, "Synced");

  // Install fake clock after initial sign-in/sync so setTimeout/Date.now are deterministic.
  await p.clock.install();

  // 1. Warning toast ("Branch archived"): stays visible at 9.5s, pauses while hovered, auto-dismisses at 10s!
  await chooseItemOption(p, "Archive");
  const archiveToast = p.locator('[data-toast-id="branch-archived"]');
  await archiveToast.waitFor();
  await p.clock.runFor(6000);
  assert.equal(await archiveToast.count(), 1);
  // Hover pauses auto-dismiss even across 10s of elapsed time.
  await archiveToast.hover();
  await p.clock.runFor(12000);
  assert.equal(await archiveToast.count(), 1);
  // Move pointer away -> resumes remaining ~4s.
  await p.mouse.move(5, 5);
  await p.clock.runFor(3500);
  assert.equal(await archiveToast.count(), 1);
  await p.clock.runFor(600);
  await archiveToast.waitFor({ state: "detached" });

  // Wait for sync/IndexedDB persist of dismissed undo, then verify reload does NOT resurrect it.
  await p.clock.runFor(500);

  // 2. Success toast ("Branch restored."): stays visible at 4.5s, auto-dismisses at 5s!
  await create(p, "Restore timing note");
  await p.clock.runFor(2500);
  await status(p, "Synced");
  await chooseItemOption(p, "Archive");
  await archiveToast.waitFor();
  await archiveToast.getByRole("button", { name: "Undo", exact: true }).click();
  const restoredToast = p.locator('[data-toast-id="branch-restored"]');
  await restoredToast.waitFor();
  await p.clock.runFor(4500);
  assert.equal(await restoredToast.count(), 1);
  await p.clock.runFor(600);
  await restoredToast.waitFor({ state: "detached" });

  // 3. Error toast (workspace creation failure): stays visible at 19.5s, auto-dismisses at 20s!
  await p.route("**/api/v1/workspaces", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "server_error" }),
      });
      return;
    }
    await route.continue();
  });
  await click(p, "Workspace");
  const name = p.getByLabel("Find or create workspace");
  await name.fill("Failing Space");
  await name.press("Enter");
  const errorToast = p.locator('[data-toast-id="workspace-create-error"]');
  await errorToast.waitFor();
  assert.equal(await errorToast.getAttribute("data-toast-variant"), "error");
  await p.clock.runFor(19500);
  assert.equal(await errorToast.count(), 1);
  await p.clock.runFor(600);
  await errorToast.waitFor({ state: "detached" });
});
