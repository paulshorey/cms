import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { fixture } from "./fixture.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Snapshot } from "@cms/core/model";
const click = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true }).first().click();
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
  await p.getByRole("heading", { name: /content required/ }).waitFor();
  await p.reload();
  await click(p, "Cancel operation");
  await p.getByRole("heading", { name: /stale version/ }).waitFor();
  assert.equal(
    await p.getByLabel("Mine", { exact: true }).inputValue(),
    "Later valid edit",
  );
  await click(p, "Keep mine");
  await status(p, "Synced");
  assert.equal(
    (await user.call(user.path + "/items/" + id)).body,
    "Later valid edit",
  );

  await p.context().setOffline(true);
  await create(p, "Initial child", "+ Child");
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
  assert(await p.getByText("Sign out").isDisabled());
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
