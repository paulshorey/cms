import {
  expandMobileSidebar,
  guestSaved,
  headerAction,
  openAccountMenu,
  pick,
} from "./picker.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { chromium, firefox, webkit, type Page } from "playwright";
import { fixture } from "./fixture.ts";
import { readArchive } from "../server/archive.ts";
import type { Snapshot } from "@cms/core/model";
const HEADER_MENU_ITEMS = new Set([
  "Sync",
  "Backup & restore",
  "API keys",
  "API docs",
  "Account",
  "Sign out",
]);
const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
const click = (p: Page, name: string) =>
  HEADER_MENU_ITEMS.has(name) ? headerAction(p, name) : button(p, name).click();
async function chooseItemOption(p: Page, name: string) {
  await p.locator("main button.item-options").click();
  const menu = p.getByRole("dialog", { name: /^Options for / });
  await menu.waitFor();
  await menu.getByRole("button", { name, exact: true }).click();
}
const text = (p: Page) => p.getByLabel("Text", { exact: true });
const banner = (p: Page) => p.getByRole("region", { name: "Temporary edits" });
const count = (p: Page, s: string) =>
  banner(p)
    .getByText("Temporary edits: " + s, { exact: true })
    .waitFor();
const load = (p: Page) =>
  p.getByRole("status").filter({ hasText: "Synced" }).waitFor();
const shot = async (p: Page, name: string) => {
  if (process.env.CMS_TEST_SCREENSHOTS)
    await p.screenshot({
      path: process.env.CMS_TEST_SCREENSHOTS + "/" + name + ".png",
    });
};
// Drop the response after the browser received it. Playwright request routes
// can be bypassed when a service worker controls the page in WebKit.
async function loseResponse(page: Page, pattern: string) {
  await page.evaluate((pattern) => {
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (new RegExp(pattern).test(String(args[0]))) {
        window.fetch = fetch;
        throw new TypeError("Simulated lost response");
      }
      return response;
    };
  }, pattern);
}
async function setup(t: TestContext) {
  const browser = await (
    { firefox, webkit }[process.env.GUEST_BROWSER ?? ""] ?? chromium
  ).launch();
  const context = await browser.newContext();
  context.setDefaultTimeout(8000);
  const p = await context.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.name));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const f = await fixture(t);
  const c = await f.client("paul");
  async function login(
    page = p,
    username = "paul",
    password: string = f.password,
  ) {
    const passwordField = page.getByLabel("Password");
    const inlineSignIn = button(page, "Sign in");
    const accountMenuBtn = page.getByRole("button", {
      name: "Account menu",
      exact: true,
    });
    await passwordField.or(inlineSignIn).or(accountMenuBtn).first().waitFor();
    if (!(await passwordField.isVisible())) {
      if (await inlineSignIn.isVisible()) await inlineSignIn.click();
      else await headerAction(page, "Sign in");
    }
    await page.getByLabel("Username").fill(username);
    await page.getByLabel("Password").fill(password);
    await page.locator("form").getByRole("button", { name: "Sign in" }).click();
  }
  async function attach(name = "notes.txt", content = "Data") {
    await p.getByLabel("Choose file").setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(content),
    });
    await click(p, "Upload");
  }
  const snapshot = async (w = c.w): Promise<Snapshot> =>
    c.call("/workspaces/" + w + "/snapshot");
  return { ...f, c, p, context, login, attach, snapshot };
}

test("temporary tree, offline ZIP, rejected login and confirmed nested merge with lost acknowledgement", async (t) => {
  const { origin, dir, c, p, login, attach, snapshot, context } =
    await setup(t);
  const parent = randomUUID(),
    w = randomUUID();
  await c.call("/workspaces", { id: w, name: "Travel" });
  await c.call("/workspaces/" + w + "/commands", {
    mutationId: randomUUID(),
    op: "create",
    itemId: parent,
    baseVersion: "0",
    data: { body: "April", parentId: null },
  });
  const writes: string[] = [];
  p.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.method());
  });
  await p.goto(origin);
  await text(p).waitFor();
  await p
    .getByRole("status")
    .filter({ hasText: "Available offline" })
    .waitFor();
  assert.equal(await p.locator("textarea:focus").count(), 1);
  assert.equal(await button(p, "+ Workspace").count(), 0);
  assert.equal(await banner(p).count(), 0);
  await shot(p, "landing");
  await context.setOffline(true);
  await text(p).fill("Trip");
  await click(p, "Task");
  const task = p.getByLabel("Find or create task");
  await task.fill("Planning");
  await task.press("Enter");
  await guestSaved(p, 1, 0);
  await p.getByLabel("Number", { exact: true }).fill("0.00");
  await text(p).focus();
  await chooseItemOption(p, "+ Child");
  await attach();
  await guestSaved(p, 2, 1);
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Flight");
  await chooseItemOption(p, "Link to…");
  await p
    .getByRole("dialog", { name: "Link to" })
    .getByRole("button", { name: "Trip", exact: true })
    .click();
  await click(p, "+ New item");
  await text(p).fill("Groceries");
  await guestSaved(p, 4, 1);
  await p.reload();
  await guestSaved(p, 4, 1);
  await pick(p, "View", "preview");
  await p.locator(".preview-item").nth(3).waitFor();
  await p
    .locator(".facts")
    .getByText(/Planning/)
    .waitFor();
  await shot(p, "guest");
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    click(p, "Download .zip"),
  ]);
  const archive = await readArchive(
    await download.path(),
    dir,
    1024 ** 2,
    async () => {},
  );
  assert.deepEqual(archive.manifest.counts, {
    items: 4,
    files: 1,
    internalLinks: 1,
    externalReferences: 0,
    workspaces: 1,
  });
  assert.equal(archive.forest[0].nodes[0].numberValue, "0.00");
  assert.equal(archive.forest[0].nodes[0].taskStatus, "Planning");
  assert.deepEqual(writes, []);
  await context.setOffline(false);
  await login(p, "paul", "bad");
  await p.getByText(/Couldn’t sign in/).waitFor();
  await click(p, "Close");
  await guestSaved(p, 4, 1);
  await login();
  await load(p);
  await count(p, "4 items, 1 file");
  assert.equal((await snapshot()).items.length, 0);
  assert.equal((await snapshot(w)).items.length, 1);
  await pick(p, "Workspace", w);
  await button(p, "Merge to Travel").waitFor();
  await click(p, "Add to folder");
  await button(p, "Parent item").click();
  await p.getByLabel("Find parent item").press("Escape");
  await p
    .getByRole("listbox", { name: "Parent item" })
    .waitFor({ state: "hidden" });
  await pick(p, "Parent item", parent);
  await p.getByText("Travel / April").waitFor();
  await shot(p, "choose");
  await loseResponse(p, "/commit$");
  await click(p, "Confirm merge");
  await p.getByText(/Merged 4 items/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  const result = await snapshot(w);
  assert.equal(result.items.length, 5);
  assert.deepEqual(result.taskStatuses, ["Planning"]);
  const item = (body: string) => result.items.find((i) => i.body === body)!;
  assert.deepEqual(
    result.items.filter((i) => i.parentId === parent).map((i) => i.body),
    ["Trip", "Groceries"],
  );
  assert.equal(item("").parentId, item("Trip").id);
  assert.equal(item("Flight").parentId, item("").id);
  assert.equal(item("Trip").numberValue, "0.00");
  assert.deepEqual(result.links, [
    { sourceId: item("Flight").id, targetId: item("Trip").id },
  ]);
  assert.equal(result.attachments.length, 1);
  assert.equal(
    (
      await c.binary(
        "/workspaces/" +
          w +
          "/items/" +
          item("").id +
          "/attachments/" +
          result.attachments[0].id,
      )
    ).toString(),
    "Data",
  );
  await p.reload();
  await load(p);
  assert.equal((await snapshot(w)).items.length, 5);
  assert.equal(await banner(p).count(), 0);
});

test("first visits share a writer, stale discard checks, failed saves block cross-tab sign-in", async (t) => {
  const { p, context, origin, login, snapshot } = await setup(t);
  const q = await context.newPage();
  await Promise.all([p.goto(origin), q.goto(origin)]);
  await Promise.race([text(p).waitFor(), text(q).waitFor()]);
  const writer = (await text(p).isVisible()) ? p : q,
    reader = writer === p ? q : p;
  await text(writer).fill("Local draft");
  await guestSaved(reader, 1, 0);
  await button(reader, "Workspace").click();
  await click(reader, "Discard anonymous content");
  await reader
    .getByRole("dialog", { name: "Discard anonymous content?" })
    .waitFor();
  // Pressing Escape dismisses the confirmation modal while leaving the Temporary banner intact.
  await reader.keyboard.press("Escape");
  await reader
    .getByRole("dialog", { name: "Discard anonymous content?" })
    .waitFor({ state: "detached" });
  await guestSaved(reader, 1, 0);
  await button(reader, "Workspace").click();
  await click(reader, "Discard anonymous content");
  await chooseItemOption(writer, "+ Child");
  await text(writer).fill("Second");
  await button(reader, "Review updated counts").waitFor();
  await click(reader, "Cancel");
  await guestSaved(reader, 2, 0);
  await writer.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "sets") {
        IDBObjectStore.prototype.put = original;
        throw new DOMException("Quota", "QuotaExceededError");
      }
      return original.apply(this, args);
    };
  });
  await text(writer).fill("Keep failed text");
  await button(writer, "Retry save").waitFor();
  await login(reader);
  await reader.getByText(/Finish saving temporary edits/).waitFor();
  assert.equal(await text(writer).inputValue(), "Keep failed text");
  await click(writer, "Retry save");
  await guestSaved(writer, 2, 0);
  await login(reader);
  await load(reader);
  await count(reader, "2 items, 0 files");
  await count(writer, "2 items, 0 files");
  await click(reader, "Merge to Personal");
  await reader.getByText(/Keep failed text/).waitFor();
  await click(reader, "Confirm merge");
  await reader.getByText(/Merged 2 items/).waitFor();
  await banner(writer).waitFor({ state: "detached" });
  assert((await snapshot()).items.find((i) => i.body === "Keep failed text"));
});

test("bound sets stay separate after sign-out, review before discard and merge most recent first", async (t) => {
  const { p, origin, login, snapshot } = await setup(t);
  await p.goto(origin);
  await text(p).fill("First");
  await guestSaved(p, 1, 0);
  await login();
  await load(p);
  await count(p, "1 item, 0 files");
  await click(p, "Sign out");
  await p.getByLabel("Password").waitFor();
  await login(p, "other");
  await load(p);
  assert.equal(await banner(p).count(), 0);
  await click(p, "Sign out");
  await p.getByLabel("Password").waitFor();
  await p.getByText("Write without signing in").click();
  await text(p).fill("Second");
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Child");
  await guestSaved(p, 2, 0);
  await login();
  await load(p);
  await count(p, "2 items, 0 files");
  await p.getByText(/1 more/).waitFor();
  await click(p, "Discard anonymous content");
  await click(p, "Cancel");
  await count(p, "2 items, 0 files");
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.getByText(/Merged 2 items/).waitFor();
  await count(p, "1 item, 0 files");
  await click(p, "Discard anonymous content");
  await click(p, "Discard permanently");
  await banner(p).waitFor({ state: "detached" });
  await p.reload();
  await load(p);
  const { items } = await snapshot();
  assert.equal(items.length, 2);
  assert.equal(
    items.find((i) => i.body === "Child")!.parentId,
    items.find((i) => i.body === "Second")!.id,
  );
  assert.equal(await banner(p).count(), 0);
});

test("a tab opening its guest writer lock yields to a queued sign-in", async (t) => {
  const { p, context, origin, login } = await setup(t);
  await p.addInitScript(() => {
    const locks = navigator.locks;
    const request = locks.request.bind(locks);
    Object.defineProperty(locks, "request", {
      value(
        name: string,
        options: LockOptions | LockGrantedCallback<unknown>,
        run: LockGrantedCallback<unknown>,
      ) {
        if (typeof options === "function") return request(name, options);
        if (name !== "outline-temporary-writer" || !options.ifAvailable)
          return request(name, options, run);
        return request(name, options, async (lock) => {
          if (lock && !document.body.dataset.writerWaiting) {
            const events = new BroadcastChannel("cms-events");
            events.addEventListener("message", (e) => {
              if (e.data.pauseGuest) document.body.dataset.writerPause = "yes";
            });
            document.body.dataset.writerWaiting = "yes";
            await new Promise<void>((resolve) =>
              window.addEventListener("releaseWriter", () => resolve(), {
                once: true,
              }),
            );
            events.close();
          }
          return run(lock);
        });
      },
    });
  });
  await p.goto(origin);
  await p.waitForFunction(() => document.body.dataset.writerWaiting === "yes");
  const loginTab = await context.newPage();
  await loginTab.goto(origin + "/login");
  await login(loginTab);
  await p.waitForFunction(() => document.body.dataset.writerPause === "yes");
  await p.evaluate(() => window.dispatchEvent(new Event("releaseWriter")));
  await load(loginTab);
});

test("invalid file-only parent can be repaired without text, emptied guest items merge cleanly, changed audience needs new consent", async (t) => {
  const { p, c, client, login, origin, snapshot, attach } = await setup(t);
  const editor = await client("editor");
  await p.goto(origin);
  await text(p).waitFor();
  await attach("broken.png", "not an image");
  await guestSaved(p, 1, 1);
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Line item");
  // Also verify clearing text on an existing Temporary item saves cleanly without blocking merge.
  await click(p, "+ New item");
  await text(p).fill("Temporary text");
  await guestSaved(p, 3, 1);
  await text(p).fill("");
  await p
    .getByRole("status")
    .filter({ hasText: "Saved in this browser" })
    .waitFor();
  assert.equal(await p.getByText("Temporary edits are not saved").count(), 0);
  await login();
  await load(p);
  await count(p, "3 items, 1 file");
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.getByText(/Some content couldn’t/).waitFor();
  assert.equal((await snapshot()).items.length, 0);
  await click(p, "Temporary edits: 3 items, 1 file");
  await p.locator("summary").click();
  await click(p, "Save file change");
  await count(p, "3 items, 0 files");
  await click(p, "Merge to Personal");
  await button(p, "Confirm merge").waitFor();
  await p.getByText(/Private workspace/).waitFor();
  await c.call(
    c.path + "/members/" + editor.actor,
    { role: "editor" },
    200,
    "PUT",
  );
  await click(p, "Confirm merge");
  await p.getByText(/destination or access changed/).waitFor();
  assert.equal((await snapshot()).items.length, 0);
  await click(p, "Merge to Personal");
  await p.getByText(/Shared workspace/).waitFor();
  assert(await button(p, "Confirm merge").isDisabled());
  await p.getByRole("checkbox", { name: /I understand/ }).check();
  await click(p, "Confirm merge");
  await p.getByText(/Merged 3 items/).waitFor();
  const s = await snapshot();
  assert.equal(s.items.length, 3);
  const lineItem = s.items.find((i) => i.body === "Line item")!;
  const repairedParent = s.items.find((i) => i.id === lineItem.parentId)!;
  assert.equal(repairedParent.body, "");
  assert.equal(s.items.filter((i) => i.body === "").length, 2);
  assert.equal(s.attachments.length, 0);
});

test("guest switch hands off the saved revision and offline file downloads survive reload", async (t) => {
  const { p, context, origin, attach } = await setup(t);
  await p.goto(origin);
  await text(p).fill("Receipts");
  await attach("ticket.txt");
  await guestSaved(p, 1, 1);
  const q = await context.newPage();
  await q.goto(p.url());
  await click(q, "Continue reading");
  await click(q, "Switch editing to this tab");
  await button(p, "Switch editing to this tab").waitFor();
  await text(q).fill("Receipts and tickets");
  await p.waitForFunction(
    () => document.querySelector("textarea")?.value === "Receipts and tickets",
  );
  assert((await text(p).getAttribute("readonly")) !== null);
  await context.setOffline(true);
  await pick(q, "View", "preview");
  const [download] = await Promise.all([
    q.waitForEvent("download"),
    q.getByRole("link", { name: "ticket.txt" }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "ticket.txt");
  await p.reload();
  await guestSaved(p, 1, 1);
  await button(p, "Workspace").click();
  await click(p, "Discard anonymous content");
  await click(p, "Discard permanently");
  await banner(p).waitFor({ state: "detached" });
  await banner(q).waitFor({ state: "detached" });
  // Both Item (p) and editable Preview (q) can acquire the guest writer lock
  // after discard; switch editing back to p if q won the reload race.
  await Promise.race([
    text(p).waitFor(),
    button(p, "Switch editing to this tab").waitFor(),
  ]);
  if (await button(p, "Switch editing to this tab").isVisible()) {
    await click(p, "Switch editing to this tab");
  }
  await text(p).waitFor();
  assert.equal(await text(p).inputValue(), "");
});

test("dropped login, staged upload and cleanup acknowledgements recover one merge across reloads", async (t) => {
  const { p, origin, login, attach, snapshot } = await setup(t);
  await p.goto(origin);
  await text(p).waitFor();
  await attach();
  await guestSaved(p, 1, 1);
  await loseResponse(p, "/login$");
  await login();
  await p.getByText(/Couldn’t sign in/).waitFor();
  await p.reload();
  await load(p);
  await count(p, "1 item, 1 file");
  await loseResponse(p, "/guest/.+/files/");
  const uploads = await p.evaluate(() => {
    const key = "attempts";
    sessionStorage.setItem(key, "0");
    return key;
  });
  await p.context().addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (...args) => {
      if (String(args[0]).includes("/files/"))
        sessionStorage.setItem("attempts", "unexpected");
      return fetch(...args);
    };
  });
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await button(p, "Resume merge").waitFor();
  await p.reload();
  await button(p, "Resume merge").waitFor();
  assert.equal((await snapshot()).items.length, 0);
  assert.equal(await button(p, "Discard anonymous content").count(), 0);
  await p.evaluate(() => {
    const original = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      if (this.name === "sets")
        throw new DOMException("Quota", "QuotaExceededError");
      return original.call(this, key);
    };
  });
  await click(p, "Resume merge");
  await button(p, "Resume merge").waitFor();
  assert.equal((await snapshot()).items.length, 1);
  await p.reload();
  await p.getByText(/Merged 1 item/).waitFor();
  assert.equal(
    await p.evaluate((key) => sessionStorage.getItem(key), uploads),
    "0",
  );
  assert.equal((await snapshot()).items.length, 1);
  assert.equal(await banner(p).count(), 0);
});

test("account sign-in works when the temporary database cannot be opened", async (t) => {
  const { p, origin, login } = await setup(t);
  await p.addInitScript(() => {
    const original = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, version) {
      if (name === "outline-temporary")
        throw new DOMException("Storage denied", "SecurityError");
      return original.call(this, name, version);
    };
  });
  await p.goto(origin);
  await p.getByText("Storage unavailable", { exact: true }).waitFor();
  await login();
  await load(p);
  await p.getByText(/Temporary storage unavailable/).waitFor();
  assert.equal(await banner(p).count(), 0);
});

test("a dropped sign-in acknowledgement cannot bind a later guest revision", async (t) => {
  const { p, origin, login, snapshot } = await setup(t);
  await p.goto(origin);
  await text(p).fill("Before sign-in");
  await guestSaved(p, 1, 0);
  await loseResponse(p, "/login$");
  await login();
  await p.getByText(/Couldn’t sign in/).waitFor();
  await click(p, "Close");
  await text(p).fill("After sign-in was interrupted");
  await p
    .getByRole("status")
    .filter({ hasText: "Saved in this browser" })
    .waitFor();
  await p.reload();
  await load(p);
  assert.equal(await banner(p).count(), 0);
  assert.equal((await snapshot()).items.length, 0);
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();
  await guestSaved(p, 1, 0);
  await click(p, "After sign-in was interrupted");
  assert.equal(await text(p).inputValue(), "After sign-in was interrupted");
});

test("a rejected registration closes its job before a late registration can arrive", async (t) => {
  const { p, origin, login, snapshot } = await setup(t);
  await p.goto(origin);
  await text(p).fill("Keep this draft");
  await guestSaved(p, 1, 0);
  await login();
  await load(p);
  await p.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      if (
        /\/guest\/[0-9a-f-]+$/.test(String(args[0])) &&
        args[1]?.method === "POST"
      ) {
        window.fetch = fetch;
        window.addEventListener(
          "releaseRegistration",
          async () => {
            const response = await fetch(...args);
            const state = await response.json();
            document.body.dataset.lateRegistration = state.status;
          },
          { once: true },
        );
        return Response.json({ code: "invalid_capture" }, { status: 422 });
      }
      return fetch(...args);
    };
  });
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.getByText(/Some content couldn’t be accepted/).waitFor();
  await button(p, "Merge to Personal").waitFor();
  await p.evaluate(() =>
    window.dispatchEvent(new Event("releaseRegistration")),
  );
  await p.waitForFunction(
    () => document.body.dataset.lateRegistration === "closed",
  );
  assert.equal((await snapshot()).items.length, 0);
  await count(p, "1 item, 0 files");
});

test("read-only destinations stay disabled and a delayed upload can be cancelled or expire", async (t) => {
  const { origin, client, c, p, attach, login, snapshot, db } = await setup(t);
  const shared = await client("other");
  await shared.call(
    shared.path + "/members/" + c.actor,
    { role: "viewer" },
    200,
    "PUT",
  );
  await p.goto(origin);
  await text(p).waitFor();
  await attach();
  await guestSaved(p, 1, 1);
  await login();
  await load(p);
  // Both accounts call their workspace Personal. Require an explicit choice.
  await button(p, "Workspace").click();
  const search = p.getByLabel("Find or create workspace");
  await search.fill("personal");
  await search.press("Enter");
  await p.getByText("Choose a match below.").waitFor();
  assert.equal(await p.getByRole("option").count(), 2);
  await search.press("Escape");
  await pick(p, "Workspace", shared.w);
  await button(p, "Workspace")
    .filter({ hasText: shared.w.slice(0, 6) })
    .waitFor();
  await p.getByText(/This workspace is read-only/).waitFor();
  assert(await button(p, "Merge to Personal").isDisabled());
  await click(p, "Add to folder");
  await pick(p.getByRole("dialog"), "Workspace", c.w);
  await p.getByText(/No items here yet/).waitFor();
  await click(p, "Cancel");
  await pick(p, "Workspace", c.w);
  await p.waitForURL(origin + "/w/" + c.w);
  await load(p);
  await p.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).includes("/files/")) {
        document.body.dataset.waiting = "yes";
        await new Promise<void>((resolve) =>
          window.addEventListener("releaseUpload", () => resolve(), {
            once: true,
          }),
        );
      }
      return fetch(...args);
    };
  });
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.waitForFunction(() => document.body.dataset.waiting === "yes");
  try {
    const closed = p.waitForResponse(
      (r) => r.url().endsWith("/cancel") && r.ok(),
    );
    await click(p, "Cancel merge");
    await closed;
  } finally {
    await p.evaluate(() => window.dispatchEvent(new Event("releaseUpload")));
  }
  await button(p, "Merge to Personal").waitFor();
  assert.equal((await snapshot()).items.length, 0);
  await count(p, "1 item, 1 file");

  await p.evaluate(() => delete document.body.dataset.waiting);
  await click(p, "Merge to Personal");
  const registered = p.waitForResponse(
    (r) =>
      /\/guest\/[a-f0-9-]+$/.test(r.url()) &&
      r.request().method() === "POST" &&
      r.ok(),
  );
  await click(p, "Confirm merge");
  const job = new URL((await registered).url()).pathname.split("/").at(-1);
  await p.waitForFunction(() => document.body.dataset.waiting === "yes");
  try {
    await db.query(
      "UPDATE transfer_jobs SET expires_at=clock_timestamp() WHERE id=$1",
      [job],
    );
  } finally {
    await p.evaluate(() => window.dispatchEvent(new Event("releaseUpload")));
  }
  await p.getByText(/This merge attempt closed/).waitFor();
  await count(p, "1 item, 1 file");
  assert.equal((await snapshot()).items.length, 0);
});

test("six items and two files, image preview, branch ZIP and root order", async (t) => {
  const { p, c, origin, login, attach, dir, snapshot } = await setup(t);
  const prior = randomUUID();
  await c.call(c.path + "/commands", {
    mutationId: randomUUID(),
    itemId: prior,
    op: "create",
    baseVersion: "0",
    data: { parentId: null, body: "Existing" },
  });
  await p.setViewportSize({ width: 390, height: 840 });
  await p.goto(origin);
  await text(p).waitFor();
  await p.getByLabel("Choose file").setInputFiles({
    name: "image.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  await click(p, "Upload");
  await guestSaved(p, 1, 1);
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Invoice");
  await attach();
  await guestSaved(p, 2, 2);
  const [zip] = await Promise.all([
    p.waitForEvent("download"),
    chooseItemOption(p, "Backup branch"),
  ]);
  const archive = await readArchive(
    await zip.path(),
    dir,
    1024 ** 2,
    async () => {},
  );
  assert.equal(archive.manifest.scope, "branch");
  assert.equal(archive.manifest.counts.files, 1);
  assert.equal(archive.manifest.counts.items, 1);
  await expandMobileSidebar(p);
  for (const title of ["A", "B", "C", "D"]) {
    await click(p, "+ New item");
    await text(p).fill(title);
  }
  await guestSaved(p, 6, 2);
  await shot(p, "mobile");
  await pick(p, "View", "preview");
  await p.waitForFunction(
    () => document.querySelector("img")?.naturalWidth === 1,
  );
  await login();
  await load(p);
  await count(p, "6 items, 2 files");
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.getByText(/Merged 6 items/).waitFor();
  const result = await snapshot();
  assert.deepEqual(
    result.items.filter((i) => !i.parentId).map((i) => i.body),
    ["Existing", "", "A", "B", "C", "D"],
  );
  assert.equal(result.attachments.length, 2);
});

test("anonymous workspace picker stays visible and prompts account creation for new workspaces", async (t) => {
  const { p, origin } = await setup(t);
  await p.setViewportSize({ width: 390, height: 840 });
  await p.goto(origin);
  await text(p).waitFor();

  const workspace = button(p, "Workspace");
  await workspace.waitFor();
  assert.equal(await workspace.textContent(), "Temporary");

  // Fresh guest sees the Workspace picker with Temporary selected and no Discard action yet.
  await workspace.click();
  const input = p.getByLabel("Find or create workspace");
  await input.waitFor();
  assert.equal(
    await input.getAttribute("placeholder"),
    "Find or create workspace…",
  );
  assert.equal(
    await p.getByRole("option", { name: "Temporary", exact: true }).count(),
    1,
  );
  assert.equal(await button(p, "Discard anonymous content").count(), 0);

  // Submitting the existing "Temporary" workspace closes the picker without opening the account modal.
  await input.fill("temporary");
  await input.press("Enter");
  await p
    .getByRole("listbox", { name: "Workspace" })
    .waitFor({ state: "hidden" });
  assert.equal(
    await p.getByRole("dialog", { name: "Create account" }).count(),
    0,
  );

  // Typing a new workspace name and pressing Enter opens the Create account modal with a prompt.
  await workspace.click();
  await input.fill("Work");
  await input.press("Enter");
  const dialog = p.getByRole("dialog", { name: "Create account" });
  await dialog.waitFor();
  await dialog
    .getByText(/Creating or switching workspaces requires an account/)
    .waitFor();
  await dialog.getByText(/“Work”/).waitFor();
  assert.equal(
    await dialog
      .getByRole("tab", { name: "Create account", exact: true })
      .getAttribute("aria-selected"),
    "true",
  );
  const overflow = await p.evaluate(() => {
    const dlg = document.querySelector("dialog");
    return {
      doc:
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
      dialog: dlg ? dlg.scrollWidth > dlg.clientWidth : true,
    };
  });
  assert.deepEqual(overflow, { doc: false, dialog: false });

  // Dismissing the modal clears the prompt so regular Sign in from the user menu opens cleanly.
  await p.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  const guestMenu = await openAccountMenu(p);
  await guestMenu
    .getByRole("button", { name: "Create account", exact: true })
    .waitFor();
  await guestMenu
    .getByRole("link", { name: "API docs", exact: true })
    .waitFor();
  await guestMenu.getByRole("button", { name: "Sign in", exact: true }).click();
  const signInDialog = p.getByRole("dialog", { name: "Sign in" });
  await signInDialog.waitFor();
  assert.equal(
    await signInDialog
      .getByText(/Creating or switching workspaces requires an account/)
      .count(),
    0,
  );
  await click(p, "Close");
  await signInDialog.waitFor({ state: "detached" });

  // Once edits exist, the picker includes Discard anonymous content when idle, hides it while typing,
  // and clicking Create “Travel” opens Create account so the guest can sign up and auto-merge.
  await text(p).fill("Draft note");
  await guestSaved(p, 1, 0);
  await workspace.click();
  await button(p, "Discard anonymous content").waitFor();
  await input.fill("Travel");
  assert.equal(await button(p, "Discard anonymous content").count(), 0);
  await button(p, "Create “Travel”").click();
  await dialog.waitFor();
  await dialog.getByText(/“Travel”/).waitFor();
  await dialog.getByText(/1 item, 0 files/).waitFor();
  await dialog.getByLabel("Username").fill("pickeruser");
  await dialog.getByLabel("Password").fill("picker pass!");
  await dialog
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await p.getByText(/Merged 1 item/).waitFor();
  await load(p);
  assert.equal(await workspace.textContent(), "Personal");
});

test("single-line header stays unwrapped across viewports, + jot.new adds root items, and user dropdown houses nav actions", async (t) => {
  const { p, origin, login, snapshot } = await setup(t);
  await p.goto(origin);
  await text(p).waitFor();

  const assertSingleLineHeader = async (width: number) => {
    await p.setViewportSize({ width, height: 840 });
    const metrics = await p.evaluate(() => {
      const header = document.querySelector("header.app-header")!;
      const hRect = header.getBoundingClientRect();
      const visibleControls = Array.from(header.children).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      });
      const mids = visibleControls.map((el) => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      });
      const spread = mids.length ? Math.max(...mids) - Math.min(...mids) : 0;
      const status = header.querySelector(".header-status")!;
      const sRect = status.getBoundingClientRect();
      const menuBtn = header.querySelector(".header-menu-trigger")!;
      const mRect = menuBtn.getBoundingClientRect();
      return {
        docOverflow:
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
        headerOverflow: header.scrollWidth > header.clientWidth,
        headerHeight: hRect.height,
        spread,
        statusWidth: sRect.width,
        menuRightGap: Math.abs(hRect.right - mRect.right),
      };
    });
    assert.equal(metrics.docOverflow, false, `doc overflow at ${width}px`);
    assert.equal(
      metrics.headerOverflow,
      false,
      `header overflow at ${width}px`,
    );
    assert(
      metrics.headerHeight < 64,
      `header should stay single-line at ${width}px (got ${metrics.headerHeight}px)`,
    );
    assert(
      metrics.spread <= 3,
      `header controls wrapped at ${width}px (midline spread ${metrics.spread}px)`,
    );
    assert(
      metrics.menuRightGap <= 24,
      `account menu trigger should sit at right edge at ${width}px`,
    );
    if (width <= 600) {
      assert(
        metrics.statusWidth <= 2,
        `header status should hide visually at ${width}px (got ${metrics.statusWidth}px)`,
      );
    } else {
      assert(
        metrics.statusWidth > 20,
        `header status should display at ${width}px (got ${metrics.statusWidth}px)`,
      );
    }
  };

  // Verify + jot.new button replaces "✳ Outline" and includes a bold SVG add icon.
  const jotBtn = button(p, "jot.new");
  await jotBtn.waitFor();
  assert.equal((await p.locator("header svg").count()) >= 4, true);
  assert.equal(await p.locator("header").getByText("Outline").count(), 0);

  for (const width of [1280, 680, 390, 320]) {
    await assertSingleLineHeader(width);
  }

  // Guest clicking + jot.new from a nested child in a focused branch adds a new item at workspace root.
  await p.setViewportSize({ width: 1280, height: 840 });
  await text(p).fill("Parent folder");
  await guestSaved(p, 1, 0);
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Nested child");
  await guestSaved(p, 2, 0);
  await chooseItemOption(p, "Focus branch");
  await jotBtn.click();
  await text(p).fill("Guest root item");
  await guestSaved(p, 3, 0);

  // Guest user menu contains Create account, Sign in, and API docs (and closes on Escape).
  const guestMenu = await openAccountMenu(p);
  await guestMenu
    .getByRole("button", { name: "Create account", exact: true })
    .waitFor();
  await guestMenu
    .getByRole("button", { name: "Sign in", exact: true })
    .waitFor();
  await guestMenu
    .getByRole("link", { name: "API docs", exact: true })
    .waitFor();
  await p.keyboard.press("Escape");
  await guestMenu.waitFor({ state: "detached" });

  // Sign in, merge, and verify signed-in single-line header + jot.new root creation + user menu.
  await login();
  await load(p);
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.getByText(/Merged 3 items/).waitFor();
  for (const width of [1280, 680, 390, 320]) {
    await assertSingleLineHeader(width);
  }

  // Verify Guest root item was merged at workspace root, then add another root item via + jot.new while signed in.
  await p.setViewportSize({ width: 1280, height: 840 });
  await click(p, "Nested child");
  await jotBtn.click();
  await text(p).fill("Signed-in root item");
  await headerAction(p, "Sync");
  await load(p);
  const s = await snapshot();
  const guestRoot = s.items.find((i) => i.body === "Guest root item");
  const signedInRoot = s.items.find((i) => i.body === "Signed-in root item");
  assert.equal(guestRoot?.parentId, null);
  assert.equal(signedInRoot?.parentId, null);

  // Verify signed-in user menu houses all nav actions cleanly.
  const userMenu = await openAccountMenu(p);
  for (const label of [
    "Sync",
    "Backup & restore",
    "API keys",
    "Account",
    "Sign out",
  ]) {
    await userMenu.getByRole("button", { name: label, exact: true }).waitFor();
  }
  await userMenu.getByRole("link", { name: "API docs", exact: true }).waitFor();
  await p.keyboard.press("Escape");
  await userMenu.waitFor({ state: "detached" });
});

test("guest banner copy, buttons, header-matched padding, and 4-hour dismissal via Dismiss and X", async (t) => {
  const { p, origin } = await setup(t);
  await p.setViewportSize({ width: 1280, height: 840 });
  await p.goto(origin);
  await text(p).waitFor();
  await text(p).fill("Local note");
  await guestSaved(p, 1, 0);

  const guestBanner = banner(p);
  assert.equal(
    await guestBanner.getByText(/Temporary edits:/).count(),
    0,
    "Guest banner must not display Temporary edits count heading",
  );
  await guestBanner
    .getByText(
      "☁️ Your changes are stored in your browser. If you clear your cache and cookies, they will be lost. Sign in to save your changes.",
      { exact: true },
    )
    .waitFor();
  await guestBanner
    .getByRole("button", { name: "Sign up", exact: true })
    .waitFor();
  await guestBanner
    .getByRole("button", { name: "Sign in", exact: true })
    .waitFor();
  await guestBanner
    .getByRole("button", { name: "Download .zip", exact: true })
    .waitFor();
  await guestBanner
    .getByRole("button", { name: "Dismiss", exact: true })
    .waitFor();
  await guestBanner
    .getByRole("button", { name: "Dismiss banner", exact: true })
    .waitFor();
  assert.equal(
    await guestBanner
      .getByRole("button", { name: "Create account", exact: true })
      .count(),
    0,
  );
  assert.equal(
    await guestBanner
      .getByRole("button", { name: "Download backup", exact: true })
      .count(),
    0,
  );

  // Verify padding matches .app-header and floating X never overlaps text or buttons across viewports.
  for (const width of [1440, 1280, 900, 390, 320]) {
    await p.setViewportSize({ width, height: 840 });
    const layout = await p.evaluate(() => {
      const header = document.querySelector("header.app-header")!;
      const b = document.querySelector("section.guest-banner")!;
      const close = b.querySelector(".guest-banner-close")!;
      const body = b.querySelector(".guest-banner-body p")!;
      const actions = b.querySelector(".actions")!;
      const dismissBtn = b.querySelector(".guest-banner-dismiss")!;
      const hStyle = getComputedStyle(header);
      const bStyle = getComputedStyle(b);
      const cRect = close.getBoundingClientRect();
      const bRect = b.getBoundingClientRect();
      const bodyRect = body.getBoundingClientRect();
      const actRect = actions.getBoundingClientRect();
      return {
        headerPadding: hStyle.padding,
        bannerPadding: bStyle.padding,
        closeTopRight:
          cRect.top >= bRect.top &&
          cRect.right <= bRect.right &&
          cRect.top - bRect.top <= 16 &&
          bRect.right - cRect.right <= 16,
        overlapsBody:
          bodyRect.left < cRect.right &&
          bodyRect.right > cRect.left &&
          bodyRect.top < cRect.bottom &&
          bodyRect.bottom > cRect.top,
        overlapsActions:
          actRect.left < cRect.right &&
          actRect.right > cRect.left &&
          actRect.top < cRect.bottom &&
          actRect.bottom > cRect.top,
        dismissBg: getComputedStyle(dismissBtn).backgroundColor,
        docOverflow:
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      };
    });
    assert.equal(
      layout.bannerPadding,
      layout.headerPadding,
      `guest-banner padding should match app-header at ${width}px`,
    );
    assert.equal(
      layout.closeTopRight,
      true,
      `floating X should sit in top-right corner at ${width}px`,
    );
    assert.equal(
      layout.overlapsBody,
      false,
      `floating X must not overlap banner text at ${width}px`,
    );
    assert.equal(
      layout.overlapsActions,
      false,
      `floating X must not overlap banner actions at ${width}px`,
    );
    assert.notEqual(layout.dismissBg, "rgb(255, 255, 255)");
    assert.equal(layout.docOverflow, false, `no overflow at ${width}px`);
  }

  // Sign up button opens Create account dialog.
  await p.setViewportSize({ width: 1280, height: 840 });
  await guestBanner
    .getByRole("button", { name: "Sign up", exact: true })
    .click();
  const signupDialog = p.getByRole("dialog", { name: "Create account" });
  await signupDialog.waitFor();
  await p.keyboard.press("Escape");
  await signupDialog.waitFor({ state: "detached" });

  // Clicking Dismiss hides the banner and stores a ~4-hour expiration that survives reload.
  const beforeDismiss = Date.now();
  await guestBanner
    .getByRole("button", { name: "Dismiss", exact: true })
    .click();
  await guestBanner.waitFor({ state: "detached" });
  const storedUntil = Number(
    await p.evaluate(() =>
      localStorage.getItem("cms.guestBannerDismissedUntil"),
    ),
  );
  const fourHoursMs = 4 * 60 * 60 * 1000;
  assert(
    storedUntil >= beforeDismiss + fourHoursMs - 5000 &&
      storedUntil <= beforeDismiss + fourHoursMs + 10000,
    `Expected ~4 hour dismissal timestamp, got delta ${storedUntil - beforeDismiss}ms`,
  );
  await p.reload();
  await text(p).waitFor();
  assert.equal(await guestBanner.count(), 0);

  // When the 4-hour expiration elapses, the banner shows up again.
  await p.evaluate(() =>
    localStorage.setItem(
      "cms.guestBannerDismissedUntil",
      String(Date.now() - 1000),
    ),
  );
  await p.reload();
  await guestBanner.waitFor();

  // Clicking the floating X icon also dismisses the banner for 4 hours and survives reload.
  const beforeClose = Date.now();
  await guestBanner
    .getByRole("button", { name: "Dismiss banner", exact: true })
    .click();
  await guestBanner.waitFor({ state: "detached" });
  const storedAfterX = Number(
    await p.evaluate(() =>
      localStorage.getItem("cms.guestBannerDismissedUntil"),
    ),
  );
  assert(
    storedAfterX >= beforeClose + fourHoursMs - 5000 &&
      storedAfterX <= beforeClose + fourHoursMs + 10000,
    `Expected ~4 hour dismissal timestamp after X click, got delta ${storedAfterX - beforeClose}ms`,
  );
  await p.reload();
  await text(p).waitFor();
  assert.equal(await guestBanner.count(), 0);

  // A short expiration re-shows the banner automatically while the tab stays open.
  await p.evaluate(() =>
    localStorage.setItem(
      "cms.guestBannerDismissedUntil",
      String(Date.now() + 250),
    ),
  );
  await p.reload();
  await text(p).waitFor();
  await guestBanner.waitFor({ timeout: 3000 });
});
