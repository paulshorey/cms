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
  await p.goto(origin);
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced · Available offline");
}
async function create(p: Page, text: string, action = "+ New item") {
  await click(p, action);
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
  await click(p, "Link to");
  await click(p, "Japan trip / Renew passport");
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
  await p
    .getByLabel("Choose file")
    .setInputFiles({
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
  await click(p, "Archive");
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
  const p = await browser.newPage(),
    other = await browser.newPage();
  const user = await client("paul");
  await enter(p, origin, password);
  await create(p, "Parent");
  await status(p, "Synced");
  await create(p, "Child", "+ Child");
  await status(p, "Synced");
  const id = p.url().split("/").pop()!;
  await enter(other, origin, password);
  await other.goto(p.url());
  await status(other, "Synced");
  await input(other).fill("Other device");
  await status(other, "Synced");
  await input(p).fill("My draft");
  await status(p, "Review needed");
  assert.equal(
    await p.getByLabel("Current", { exact: true }).inputValue(),
    "Other device",
  );
  await input(other).fill("Third save");
  await status(other, "Synced");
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
  await click(p, "Move under");
  await click(p, "Workspace root");
  await input(p).fill("Moved draft");
  await status(p, "Saved on this device");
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

test("cancelling a rejected blank edit preserves later text", async (t) => {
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
  await owner.call(member, undefined, 200, "DELETE");
  await p.context().setOffline(false);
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
  await p.context().clearCookies();
  await click(p, "Sync");
  await p.getByLabel("Password").waitFor();
  await p.getByLabel("Username").fill("editor");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await status(p, "Synced");
  await click(p, "Sign out");
  await p.getByLabel("Password").waitFor();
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
