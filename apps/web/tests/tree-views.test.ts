import { expandMobileSidebar, headerAction, pick } from "./picker.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import type { Snapshot } from "@cms/core/model";
import {
  joinFirstLine,
  normalizeSingleLine,
  splitFirstLine,
} from "../src/first-line.ts";
import { fixture } from "./fixture.ts";

function status(page: Page, text: string) {
  return page
    .getByRole("status")
    .filter({ hasText: text })
    .waitFor({ timeout: 12000 });
}
function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}
const sidebarRow = (page: Page, id: string) =>
  page.locator('aside nav .row[data-item-id="' + id + '"]');

async function setup(t: TestContext) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { origin, client, password } = await fixture(t);
  const { w, path, call } = await client("paul");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.context().setDefaultTimeout(7000);
  const url = origin + "/w/" + w;
  const send = (
    itemId: string,
    baseVersion: string,
    op: string,
    data: unknown,
  ) =>
    call(path + "/commands", {
      itemId,
      baseVersion,
      op,
      data,
      mutationId: randomUUID(),
    });
  async function create(
    body: string,
    parentId: string | null = null,
    extra = {},
  ) {
    const id = randomUUID();
    await send(id, "0", "create", { body, parentId, ...extra });
    return id;
  }
  async function login(route: string) {
    await page.goto(url + route);
    await page.getByLabel("Username").fill("paul");
    await page.getByLabel("Password").fill(password);
    await button(page, "Sign in").click();
    await status(page, "Available offline");
  }
  return {
    page,
    url,
    login,
    create,
    send,
    call,
    path,
    snapshot: (): Promise<Snapshot> => call(path + "/snapshot"),
  };
}

test("T17 · global sidebar on Preview, 1-click unbounded Preview edit, item menu, links, offline reading and deep search", async (t) => {
  const { page, url, login, create, send, call, path, snapshot } =
    await setup(t);
  const root = await create("Trip\nRail pass", null, {
    numberValue: "0",
    taskStatus: "open",
    dueOn: "2027-01-20",
  });
  const ids = [root];
  for (let n = 1; n <= 13; n++)
    ids.push(await create("Level " + n, ids[n - 1]));
  const leaf = ids.at(-1)!;
  await create("Another root");
  const archived = await create("Archived");
  await create("Hidden", archived);
  await send(archived, "1", "setArchived", { archived: true });
  await send(root, "1", "setLink", { targetId: leaf, present: true });
  await send(leaf, "1", "setLink", { targetId: root, present: true });
  const form = new FormData();
  form.set("mutationId", randomUUID());
  form.set("baseVersion", "2");
  form.set("file", new Blob(["Receipt"]), "rail-receipt.txt");
  await call(path + "/items/" + root + "/attachments", form);

  await login("/preview");
  // Header view switch only shows Item and Preview (Text tree removed).
  assert.equal(await button(page, "Text tree").count(), 0);
  await button(page, "View").click();
  const views = page.getByRole("listbox", { name: "View" });
  await views.waitFor();
  assert.deepEqual(await views.getByRole("option").allTextContents(), [
    "Item",
    "Preview",
  ]);
  assert.equal(
    await page
      .getByRole("dialog", { name: "View options" })
      .getByRole("textbox")
      .count(),
    0,
  );
  await page.keyboard.press("Escape");
  // Global sidebar is visible on Preview with compact controls and drag toggle off by default.
  assert.equal(await page.locator("aside").count(), 1);
  assert.equal(await button(page, "Drag to order").count(), 1);
  assert.equal(await page.locator("aside .move-grip").count(), 0);
  assert.equal(await page.locator("aside input.select-item").count(), 0);

  const rows = page.locator(".preview-item");
  assert.equal(await rows.count(), 15);
  assert.equal(await page.locator("textarea").count(), 0);
  // Individual Edit ↗ / Backup / Restore buttons replaced by single … options menu per item.
  assert.equal(await rows.locator(".edit-link").count(), 0);
  assert.equal(await rows.locator("button.item-options").count(), 15);
  assert.equal(
    await rows.first().locator(".preview-body").textContent(),
    "Trip\nRail pass",
  );
  assert.match(await rows.first().innerText(), /Number 0/);
  assert.match(await rows.first().innerText(), /Due 2027-01-20/);
  assert.equal(
    await rows.first().locator(".preview-file a").textContent(),
    "rail-receipt.txt",
  );
  assert.equal(await rows.first().locator(".references a").count(), 2);
  await rows.first().locator(".references a").first().click();
  assert.equal(page.url(), url + "/preview#item-" + leaf);
  assert.equal(await rows.nth(13).getAttribute("data-depth"), "13");

  // 1st click in sidebar while on Preview highlights depth-0 item visibly and stays on Preview.
  const unselectedDepth0Bg = await rows
    .last()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  await sidebarRow(page, root).locator("button.title").click();
  assert.equal(page.url(), url + "/preview#item-" + root);
  const selectedDepth0Bg = await rows
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(
    selectedDepth0Bg,
    unselectedDepth0Bg,
    "Depth-0 selected Preview item must override base depth-0 background",
  );

  // Clicking a Preview reference link clears stale sidebar arming so the next 1st click selects without inline-editing.
  await rows.first().locator(".references a").first().click();
  assert.equal(page.url(), url + "/preview#item-" + leaf);
  await sidebarRow(page, root).locator("button.title").click();
  assert.equal(page.url(), url + "/preview#item-" + root);
  assert.equal(await page.locator("aside textarea.sidebar-edit").count(), 0);

  // Creating and discarding a blank draft in Preview restores the previous item & URL.
  await button(page, "+ New item").click();
  const blankPreview = page.locator(".preview-item textarea.preview-textarea");
  await blankPreview.waitFor();
  await page.locator(".preview-item .preview-save").click();
  assert.equal(await blankPreview.count(), 0);
  assert.equal(page.url(), url + "/preview#item-" + root);

  // 1-click-to-edit in Preview with unbounded height and floating Save button.
  const tallText = Array.from({ length: 55 }, (_, i) => `Line ${i + 1}`).join(
    "\n",
  );
  await rows.nth(13).locator(".preview-body").click();
  const previewEditor = rows.nth(13).locator("textarea.preview-textarea");
  await previewEditor.waitFor();
  await previewEditor.fill(tallText);
  const editorHeight = await previewEditor.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  // No height cap: 55 lines grows taller than the 900px viewport.
  assert(
    editorHeight > 900,
    `Expected unbounded preview textarea height > 900px, got ${editorHeight}`,
  );
  await rows.nth(13).getByRole("button", { name: "Save", exact: true }).click();
  assert.equal(await previewEditor.count(), 0);
  await status(page, "Synced");
  assert.equal(
    (await snapshot()).items.find((i) => i.id === leaf)?.body,
    tallText,
  );

  // Reset leaf text via Preview click-to-edit so deep search stays crisp.
  await rows.nth(13).locator(".preview-body").click();
  await rows.nth(13).locator("textarea.preview-textarea").fill("Level 13");
  await rows.nth(13).getByRole("button", { name: "Save", exact: true }).click();
  await status(page, "Synced");

  // Offline reload on Preview still renders all items.
  await page.context().setOffline(true);
  await page.reload();
  await status(page, "Offline · Available offline");
  assert.equal(await rows.count(), 15);
  await page.context().setOffline(false);
  await headerAction(page, "Sync");
  await status(page, "Synced");

  // Preview … menu opens item in a new tab (which is read-only while first tab holds lock)
  // and Open item details switches to Item view in-place.
  await rows.nth(13).locator("button.item-options").click();
  const leafMenu = page.getByRole("dialog", { name: "Options for Level 13" });
  await leafMenu.waitFor();
  const [secondTab] = await Promise.all([
    page.context().waitForEvent("page"),
    leafMenu.getByRole("link", { name: "Open in new tab" }).click(),
  ]);
  await status(secondTab, "Read only · another tab");
  assert.equal(secondTab.url(), url + "/i/" + leaf);
  await secondTab.close();

  // Switch to Item view via Preview … -> Open item details.
  await rows.nth(13).locator("button.item-options").click();
  await leafMenu.waitFor();
  await leafMenu
    .getByRole("button", { name: "Open item details", exact: true })
    .click();
  assert.equal(page.url(), url + "/i/" + leaf);
  const input = page.getByLabel("Text", { exact: true });
  assert(await input.isEditable());

  // Deep sidebar indentation, collapse, search, and expand.
  const nav = page.locator("nav .row");
  const padding = (n: number) =>
    nav.nth(n).evaluate((row) => parseInt(getComputedStyle(row).paddingLeft));
  assert((await padding(13)) > (await padding(12)));
  await button(page, "Collapse all").click();
  assert.equal(await nav.count(), 2);
  await page.getByLabel("Search items").fill("Level 13");
  assert.equal(await nav.count(), 14);
  assert.equal(await nav.first().getAttribute("data-item-id"), root);
  assert.equal(await nav.last().getAttribute("data-depth"), "13");
  assert((await padding(13)) > (await padding(12)));
  await button(page, "Expand all").click();
  assert.equal(await nav.count(), 15);
});

test("T18a · first-line lens preserves multi-line body, leading blank lines, CRLF, and length cap", () => {
  const multi = splitFirstLine("Trip\n\nRail pass\nHotel");
  assert.deepEqual(multi, {
    prefix: "",
    firstLine: "Trip",
    rest: "\n\nRail pass\nHotel",
  });
  assert.equal(
    joinFirstLine(multi, "Japan 2027"),
    "Japan 2027\n\nRail pass\nHotel",
  );

  const crlf = splitFirstLine("Heading\r\nParagraph 1\r\nParagraph 2");
  assert.deepEqual(crlf, {
    prefix: "",
    firstLine: "Heading",
    rest: "\r\nParagraph 1\r\nParagraph 2",
  });
  assert.equal(
    joinFirstLine(crlf, "Updated"),
    "Updated\r\nParagraph 1\r\nParagraph 2",
  );

  const leadingBlank = splitFirstLine("\n  \nFirst real line\nSecond line");
  assert.deepEqual(leadingBlank, {
    prefix: "\n  \n",
    firstLine: "First real line",
    rest: "\nSecond line",
  });
  assert.equal(
    joinFirstLine(leadingBlank, "Renamed"),
    "\n  \nRenamed\nSecond line",
  );

  assert.equal(
    normalizeSingleLine("Line A\n\nLine B\r\nLine C"),
    "Line A Line B Line C",
  );
  assert.equal(
    joinFirstLine({ prefix: "", rest: "\nBody" }, "Hello\nWorld", 12),
    "Hello W\nBody",
  );
  assert.deepEqual(splitFirstLine(""), { prefix: "", firstLine: "", rest: "" });
});

test("T18 · sidebar 2-click first-line edit, shortcuts, branch focus, resize and offline replay", async (t) => {
  const { page: p, url, login, create, snapshot } = await setup(t);
  const root = await create("Project");
  const child = await create(
    "Checklist\n\nParagraph 1: keep me safe\nParagraph 2: untouched",
    root,
    { numberValue: "0" },
  );
  const other = await create("Checklist");

  // Legacy /text URL normalizes to Item view automatically.
  await login("/i/" + root + "/text");
  assert.equal(p.url(), url + "/i/" + root);

  // Default sidebar width increased (>= 400px) and resizable via drag & keyboard.
  const aside = p.locator("aside");
  const initialWidth = (await aside.boundingBox())!.width;
  assert(
    initialWidth >= 400,
    `Expected default sidebar width >= 400px, got ${initialWidth}`,
  );
  const handle = p.getByRole("button", { name: "Resize sidebar", exact: true });
  const hb = (await handle.boundingBox())!;
  await p.mouse.move(hb.x + hb.width / 2, hb.y + 40);
  await p.mouse.down();
  await p.mouse.move(hb.x + 80, hb.y + 40, { steps: 5 });
  await p.mouse.up();
  const resizedWidth = (await aside.boundingBox())!.width;
  assert(
    resizedWidth > initialWidth + 40,
    `Expected resized width > ${initialWidth + 40}, got ${resizedWidth}`,
  );

  // Verify resized sidebar width persists across reload and keyboard Home resets to default.
  await p.reload();
  await status(p, "Synced · Available offline");
  const persistedWidth = (await aside.boundingBox())!.width;
  assert(
    Math.abs(persistedWidth - resizedWidth) <= 2,
    `Expected sidebar width ${resizedWidth} to persist after reload, got ${persistedWidth}`,
  );
  // Keyboard resize steps immediately from clamped width on narrower viewports and doesn't drift past the cap.
  await p.evaluate(() => localStorage.setItem("cms.sidebarWidth", "760"));
  await p.reload();
  await status(p, "Synced · Available offline");
  await p.setViewportSize({ width: 900, height: 900 });
  await p.waitForFunction(
    () => document.querySelector("aside")!.getBoundingClientRect().width < 600,
  );
  const clampedWidth = (await aside.boundingBox())!.width;
  assert(
    clampedWidth < 600,
    `Expected clamped sidebar width < 600px at 900px viewport, got ${clampedWidth}`,
  );
  await handle.focus();
  await handle.press("ArrowRight");
  assert(
    Number(await p.evaluate(() => localStorage.getItem("cms.sidebarWidth"))) <=
      clampedWidth + 2,
    "ArrowRight at viewport cap must not inflate stored sidebarWidth",
  );
  await handle.press("ArrowLeft");
  const steppedWidth = (await aside.boundingBox())!.width;
  assert(
    steppedWidth < clampedWidth - 8,
    `Expected single ArrowLeft from clamped width ${clampedWidth} to shrink immediately, got ${steppedWidth}`,
  );
  await p.setViewportSize({ width: 1280, height: 900 });
  await handle.focus();
  await handle.press("Home");
  const resetWidth = (await aside.boundingBox())!.width;
  assert(
    Math.abs(resetWidth - initialWidth) <= 2,
    `Expected Home key to reset sidebar width to ${initialWidth}, got ${resetWidth}`,
  );

  // Shortcuts popover opens cleanly without accordion layout shift.
  await button(p, "Shortcuts").click();
  const shortcutsDialog = p.getByRole("dialog", { name: "Shortcuts" });
  await shortcutsDialog.waitFor();
  await p.keyboard.press("Escape");
  await shortcutsDialog.waitFor({ state: "hidden" });

  // Focus branch via … menu on root.
  await sidebarRow(p, root).locator("button.item-options").click();
  await p
    .getByRole("dialog", { name: "Options for Project" })
    .getByRole("button", { name: "Focus branch", exact: true })
    .click();
  assert.equal(await p.locator("aside nav .row").count(), 2);

  // 2-click inline editing in sidebar: 1st click arms (or already armed from focusBranch),
  // ensure 2-click flow from unselected item -> 1st click selects, 2nd click edits inline.
  await sidebarRow(p, child).locator("button.title").click();
  assert.equal(await p.locator("aside textarea.sidebar-edit").count(), 0);

  // Gate first command to verify rapid multi-generation inline edits survive delayed save.
  const gate = Promise.withResolvers<void>();
  const waiting = p.waitForRequest("**/commands");
  await p.route(
    "**/commands",
    async (route) => {
      await gate.promise;
      await route.continue();
    },
    { times: 1 },
  );

  // 2nd click on child opens first-line-only inline editor (preserving lines 2+ on Select All / replace / paste).
  await sidebarRow(p, child).locator("button.title").click();
  const childEdit = sidebarRow(p, child).locator("textarea.sidebar-edit");
  await childEdit.waitFor();
  assert.equal(await childEdit.inputValue(), "Checklist");
  const hintId = await childEdit.getAttribute("aria-describedby");
  assert(hintId, "Expected multi-line sidebar editor to wire aria-describedby");
  assert.equal(
    await sidebarRow(p, child).locator(".sidebar-edit-hint").getAttribute("id"),
    hintId,
  );
  assert.equal(
    await sidebarRow(p, child).locator(".sidebar-edit-hint").textContent(),
    "1st line · Enter to finish",
  );

  // Select all + Backspace holds empty state locally without promoting paragraph 1 or saving blank.
  await childEdit.press("ControlOrMeta+a");
  await childEdit.press("Backspace");
  assert.equal(await childEdit.inputValue(), "");
  // Pressing Escape while empty reverts cleanly without touching the body.
  await childEdit.press("Escape");
  assert.equal(await p.locator("aside textarea.sidebar-edit").count(), 0);
  assert.equal(
    await p.getByLabel("Text", { exact: true }).inputValue(),
    "Checklist\n\nParagraph 1: keep me safe\nParagraph 2: untouched",
  );

  // Re-open child inline edit: Select All + Backspace + retype replaces only line 1 and keeps lines 2+ intact.
  await sidebarRow(p, child).locator("button.title").click();
  await childEdit.waitFor();
  await childEdit.press("ControlOrMeta+a");
  await childEdit.press("Backspace");
  await p.keyboard.type("Temp title");
  await waiting;
  assert.equal(
    await p.getByLabel("Text", { exact: true }).inputValue(),
    "Temp title\n\nParagraph 1: keep me safe\nParagraph 2: untouched",
  );
  // Multi-line paste flattens into line 1 while preserving lines 2+.
  await childEdit.fill("Packing\nLine 2\nLine 3");
  assert.equal(await childEdit.inputValue(), "Packing Line 2 Line 3");
  assert.equal(
    await p.getByLabel("Text", { exact: true }).inputValue(),
    "Packing Line 2 Line 3\n\nParagraph 1: keep me safe\nParagraph 2: untouched",
  );
  // A long single first line auto-grows cleanly without hiding text behind a clip.
  const longSingleLine =
    "A very long single-line heading that wraps across multiple rows inside the sidebar without clipping any text";
  await childEdit.fill(longSingleLine);
  const fitsWithoutClip = await childEdit.evaluate(
    (el) => el.scrollHeight <= el.clientHeight + 4,
  );
  assert(
    fitsWithoutClip,
    "Expected long first line to expand without clipping",
  );
  await childEdit.fill("Packing");

  // Plain Enter finishes editing cleanly and returns focus to the row title (no newline inserted).
  await childEdit.press("Enter");
  assert.equal(await p.locator("aside textarea.sidebar-edit").count(), 0);
  await p.waitForFunction(
    (expected) =>
      document.activeElement?.closest<HTMLElement>("[data-item-id]")?.dataset
        .itemId === expected,
    child,
  );
  assert.equal(
    await p.getByLabel("Text", { exact: true }).inputValue(),
    "Packing\n\nParagraph 1: keep me safe\nParagraph 2: untouched",
  );

  // Re-open child inline edit to verify Cmd/Ctrl+Shift+Enter adds a child inline.
  await sidebarRow(p, child).locator("button.title").click();
  await childEdit.waitFor();
  await childEdit.press("Control+Shift+Enter");
  const firstGrandchild = p.locator("aside textarea.sidebar-edit");
  await firstGrandchild.waitFor();
  await firstGrandchild.fill("Charger");
  // Cmd/Ctrl+Enter adds sibling inline in sidebar.
  await firstGrandchild.press("Control+Enter");
  const secondGrandchild = p.locator("aside textarea.sidebar-edit");
  await secondGrandchild.fill("Cable");
  // Alt+ArrowUp moves inline edit to previous row ("Charger").
  await secondGrandchild.press("Alt+ArrowUp");
  assert.equal(
    await p.locator("aside textarea.sidebar-edit").inputValue(),
    "Charger",
  );
  await p.locator("aside textarea.sidebar-edit").fill("Charger, USB-C");
  // Escape exits inline editing.
  await p.locator("aside textarea.sidebar-edit").press("Escape");
  assert.equal(await p.locator("aside textarea.sidebar-edit").count(), 0);

  // Creating a blank sibling draft via Cmd/Ctrl+Enter and pressing Escape restores the previous item, URL, and focus.
  const chargerRow = p
    .locator("aside nav .row")
    .filter({ hasText: "Charger, USB-C" });
  const chargerItemId = (await chargerRow.getAttribute("data-item-id"))!;
  await chargerRow.locator("button.title").click();
  await chargerRow.locator("textarea.sidebar-edit").press("Control+Enter");
  const blankSidebar = p.locator("aside textarea.sidebar-edit");
  await blankSidebar.waitFor();
  assert.notEqual(p.url(), url + "/i/" + chargerItemId);
  await blankSidebar.press("Escape");
  assert.equal(await p.locator("aside textarea.sidebar-edit").count(), 0);
  assert.equal(p.url(), url + "/i/" + chargerItemId);
  await p.waitForFunction(
    (expected) =>
      document.activeElement?.closest<HTMLElement>("[data-item-id]")?.dataset
        .itemId === expected,
    chargerItemId,
  );

  // External Item view navigation clears stale sidebar arming (1st click selects without inline-editing).
  await sidebarRow(p, child).locator("button.title").click();
  assert.equal(p.url(), url + "/i/" + child);
  // Navigate to Charger, USB-C via Item view's Children button (clears armedSidebarId on child).
  await p
    .locator("main")
    .getByRole("button", { name: "Charger, USB-C", exact: true })
    .click();
  assert.equal(p.url(), url + "/i/" + chargerItemId);
  // 1st click back on child in sidebar must select it without entering inline edit.
  await sidebarRow(p, child).locator("button.title").click();
  assert.equal(p.url(), url + "/i/" + child);
  assert.equal(await p.locator("aside textarea.sidebar-edit").count(), 0);

  // Edit root via 2 clicks in sidebar (single-line item should not show multi-line hint).
  await sidebarRow(p, root).locator("button.title").click();
  await sidebarRow(p, root).locator("button.title").click();
  const rootEdit = sidebarRow(p, root).locator("textarea.sidebar-edit");
  await rootEdit.waitFor();
  assert.equal(await rootEdit.getAttribute("aria-describedby"), null);
  assert.equal(
    await sidebarRow(p, root).locator(".sidebar-edit-hint").count(),
    0,
  );
  await rootEdit.fill("Project B");
  gate.resolve();
  await status(p, "Synced");
  const original = await snapshot();
  assert.equal(original.items.length, 5);
  assert.equal(
    original.items.find((i) => i.id === child)?.body,
    "Packing\n\nParagraph 1: keep me safe\nParagraph 2: untouched",
  );
  assert.equal(original.items.find((i) => i.id === child)?.numberValue, "0");
  assert.equal(original.items.find((i) => i.id === other)?.body, "Checklist");
  assert.deepEqual(
    original.items.filter((i) => i.parentId === child).map((i) => i.body),
    ["Charger, USB-C", "Cable"],
  );

  // Offline edits + switching to Preview & back + Parent branch / All items.
  await p.context().setOffline(true);
  const chargerId = original.items.find((i) => i.body === "Charger, USB-C")!.id;
  await sidebarRow(p, chargerId).locator("button.title").click();
  await sidebarRow(p, chargerId).locator("button.title").click();
  await sidebarRow(p, chargerId)
    .locator("textarea.sidebar-edit")
    .press("Control+Shift+Enter");
  await p.locator("aside textarea.sidebar-edit").fill("Adapter");
  await p.locator("aside textarea.sidebar-edit").press("Escape");
  await status(p, "Saved on this device");

  await pick(p, "View", "preview");
  // Branch focus persists into Preview (5 items in root branch).
  assert.equal(await p.locator(".preview-item").count(), 5);
  await button(p, "All items").click();
  assert.equal(await p.locator(".preview-item").count(), 6);

  // Focus child branch via … menu, then step up with Parent branch.
  await sidebarRow(p, child).locator("button.item-options").click();
  await p
    .getByRole("dialog", { name: "Options for Packing" })
    .getByRole("button", { name: "Focus branch", exact: true })
    .click();
  assert.equal(await p.locator("aside nav .row").count(), 4);
  await button(p, "Parent branch").click();
  assert.equal(await p.locator("aside nav .row").count(), 5);

  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  await status(p, "Synced");
  const saved = await snapshot();
  assert.equal(saved.items.length, 6);
  // Verify … dropdown actions (+ Sibling, Move under…, Link to…, Archive) work from sidebar.
  await sidebarRow(p, root).locator("button.item-options").click();
  await p
    .getByRole("dialog", { name: "Options for Project B" })
    .getByRole("button", { name: "+ Sibling", exact: true })
    .click();
  await pick(p, "View", "item");
  await p.getByLabel("Text", { exact: true }).fill("Sibling note");
  await status(p, "Synced");
  const siblingId = (await snapshot()).items.find(
    (i) => i.body === "Sibling note",
  )!.id;
  await sidebarRow(p, siblingId).locator("button.item-options").click();
  const siblingMenu = p.getByRole("dialog", {
    name: "Options for Sibling note",
  });
  await siblingMenu.waitFor();
  // Escape from the Sort children sub-panel returns to the main item options panel with focus kept inside the dialog.
  await siblingMenu.getByRole("button", { name: /^Sort children/ }).click();
  await p.getByRole("dialog", { name: "Sort children" }).waitFor();
  await p.keyboard.press("Escape");
  await siblingMenu.waitFor();
  assert(
    await siblingMenu.evaluate((el) => el.contains(document.activeElement)),
    "Expected focus to return inside item options dialog after backing out of sub-panel",
  );
  // Move under… opens a popup modal; Escape dismisses it cleanly.
  await siblingMenu.getByRole("button", { name: "Move under…" }).click();
  const moveDialog = p.locator("dialog.transfer[open]", {
    has: p.getByRole("heading", { name: "Move under", exact: true }),
  });
  await moveDialog.waitFor();
  await p.keyboard.press("Escape");
  await moveDialog.waitFor({ state: "detached" });
  await sidebarRow(p, siblingId).locator("button.item-options").click();
  await siblingMenu.waitFor();
  await siblingMenu.getByRole("button", { name: "Move under…" }).click();
  await moveDialog.waitFor();
  await moveDialog
    .getByRole("button", { name: "Project B", exact: true })
    .click();
  await moveDialog.waitFor({ state: "detached" });
  await status(p, "Synced");
  assert.equal(
    (await snapshot()).items.find((i) => i.id === siblingId)?.parentId,
    root,
  );
  await sidebarRow(p, siblingId).locator("button.item-options").click();
  await p
    .getByRole("dialog", { name: "Options for Sibling note" })
    .getByRole("button", { name: "Link to…" })
    .click();
  const linkDialog = p.locator("dialog.transfer[open]", {
    has: p.getByRole("heading", { name: "Link to", exact: true }),
  });
  await linkDialog.waitFor();
  await linkDialog
    .getByRole("button", { name: "Project B / Packing", exact: true })
    .click();
  await linkDialog.waitFor({ state: "detached" });
  await status(p, "Synced");
  assert(
    (await snapshot()).links.some(
      (l) => l.sourceId === siblingId && l.targetId === child,
    ),
  );
  await sidebarRow(p, siblingId).locator("button.item-options").click();
  await p
    .getByRole("dialog", { name: "Options for Sibling note" })
    .getByRole("button", { name: "Archive", exact: true })
    .click();
  await status(p, "Synced");
  assert(!(await snapshot()).items.some((i) => i.id === siblingId));
});

test("T18b · Item view unified … options menu, popup modals for Move under / Link to / History, draft Link to, and enlarged editor", async (t) => {
  const { page: p, login, create, snapshot } = await setup(t);
  const folder = await create("Notes");
  const note = await create("Original body", folder);
  const target = await create("Reference");

  await login("/i/" + note);

  const main = p.locator("main");
  // Single … item-options button in <main>; legacy inline action buttons are removed.
  assert.equal(await main.locator("button.item-options").count(), 1);
  for (const removed of [
    "+ Child",
    "+ Sibling",
    "Move under",
    "Link to",
    "History",
    "Backup",
    "Restore",
    "Archive",
    "+ Add child",
    "Move children into new item…",
  ]) {
    assert.equal(
      await main.getByRole("button", { name: removed, exact: true }).count(),
      0,
      `Legacy inline button "${removed}" should not appear in <main>`,
    );
  }

  // Enlarged text editor gives a much taller writing canvas on desktop.
  const editor = p.getByLabel("Text", { exact: true });
  const desktopHeight = (await editor.boundingBox())!.height;
  assert(
    desktopHeight >= 380,
    `Expected enlarged desktop textarea.body height >= 380px, got ${desktopHeight}`,
  );

  // Edit body so version history has v1 and v2.
  await editor.fill("Updated body");
  await status(p, "Synced");

  const openMainMenu = async () => {
    await main.locator("button.item-options").click();
    const menu = p.getByRole("dialog", { name: /^Options for / });
    await menu.waitFor();
    return menu;
  };

  // History opens as a modal dialog from <main> … menu and restores v1 text.
  let menu = await openMainMenu();
  await menu.getByRole("button", { name: "History", exact: true }).click();
  const historyDialog = p.locator("dialog.transfer[open]", {
    has: p.getByRole("heading", { name: "History", exact: true }),
  });
  await historyDialog.waitFor();
  await historyDialog.getByText("Original body").waitFor();
  await historyDialog
    .getByRole("button", { name: "Restore text v1", exact: true })
    .click();
  await historyDialog.waitFor({ state: "detached" });
  await status(p, "Synced");
  assert.equal(await editor.inputValue(), "Original body");

  // History is also accessible from the sidebar … menu for another item.
  await sidebarRow(p, target).locator("button.item-options").click();
  await p
    .getByRole("dialog", { name: "Options for Reference" })
    .getByRole("button", { name: "History", exact: true })
    .click();
  await historyDialog.waitFor();
  await historyDialog.getByText("Reference").waitFor();
  await historyDialog
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await historyDialog.waitFor({ state: "detached" });

  // Move under opens as a modal with focused search input and moves item under Reference.
  menu = await openMainMenu();
  await menu.getByRole("button", { name: "Move under…", exact: true }).click();
  const moveDialog = p.locator("dialog.transfer[open]", {
    has: p.getByRole("heading", { name: "Move under", exact: true }),
  });
  await moveDialog.waitFor();
  const moveSearch = moveDialog.getByLabel("Find an item");
  assert(
    await moveSearch.evaluate((el) => document.activeElement === el),
    "Expected Move under search input to be focused",
  );
  await moveSearch.fill("Ref");
  await moveDialog
    .getByRole("button", { name: "Reference", exact: true })
    .click();
  await moveDialog.waitFor({ state: "detached" });
  await status(p, "Synced");
  assert.equal(
    (await snapshot()).items.find((i) => i.id === note)?.parentId,
    target,
  );

  // Link to opens as a modal and supports Create and link.
  menu = await openMainMenu();
  await menu.getByRole("button", { name: "Link to…", exact: true }).click();
  const linkDialog = p.locator("dialog.transfer[open]", {
    has: p.getByRole("heading", { name: "Link to", exact: true }),
  });
  await linkDialog.waitFor();
  await linkDialog.getByLabel("Find an item").fill("Brand new target");
  await linkDialog
    .getByRole("button", { name: "Create and link “Brand new target”" })
    .click();
  await linkDialog.waitFor({ state: "detached" });
  await status(p, "Synced");
  const afterCreateLink = await snapshot();
  const createdTarget = afterCreateLink.items.find(
    (i) => i.body === "Brand new target",
  );
  assert(createdTarget, "Expected Create and link to create target item");
  assert(
    afterCreateLink.links.some(
      (l) => l.sourceId === note && l.targetId === createdTarget.id,
    ),
  );

  // Fresh blank draft in <main>: saved-only actions disabled, Link to… creates a link-only item.
  await button(p, "+ New item").click();
  menu = await openMainMenu();
  assert.equal(await menu.getAttribute("aria-label"), "Options for New item");
  for (const disabledAction of [
    "+ Child",
    "Move under…",
    "Focus branch",
    "History",
    "Backup branch",
    "Restore under item",
    "Archive",
  ]) {
    assert(
      await menu
        .getByRole("button", { name: disabledAction, exact: true })
        .isDisabled(),
      `Expected "${disabledAction}" to be disabled on a blank draft`,
    );
  }
  assert(
    await menu
      .getByRole("button", { name: "+ Sibling", exact: true })
      .isEnabled(),
  );
  await menu.getByRole("button", { name: "Link to…", exact: true }).click();
  await linkDialog.waitFor();
  await linkDialog.getByRole("button", { name: "Notes", exact: true }).click();
  await linkDialog.waitFor({ state: "detached" });
  await status(p, "Synced");
  const afterDraftLink = await snapshot();
  const linkedDraft = afterDraftLink.items.find((i) => i.body === "");
  assert(linkedDraft, "Expected Link to on blank draft to save link-only item");
  assert(
    afterDraftLink.links.some(
      (l) => l.sourceId === linkedDraft.id && l.targetId === folder,
    ),
  );

  // 390px mobile layout: outline collapses to an accordion showing parent/workspace, enlarged editor and modals fit cleanly.
  await p.setViewportSize({ width: 390, height: 844 });
  const mobileToggle = p.locator("aside > button.sidebar-mobile-toggle");
  await mobileToggle.waitFor();
  assert.equal(await mobileToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await p.locator("aside .sidebar-body").isVisible(), false);
  await expandMobileSidebar(p);
  assert.equal(await mobileToggle.getAttribute("aria-expanded"), "true");
  await sidebarRow(p, note).locator("button.title").click();
  // Active item `note` is a child of `Reference`, so the mobile accordion shows `Reference`.
  assert.equal(
    await mobileToggle.locator(".sidebar-mobile-label").textContent(),
    "Reference",
  );
  // Collapsing hides the sidebar body again like an accordion.
  await mobileToggle.click();
  assert.equal(await mobileToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await p.locator("aside .sidebar-body").isVisible(), false);
  const mobileHeight = (await editor.boundingBox())!.height;
  assert(
    mobileHeight >= 260,
    `Expected mobile textarea.body height >= 260px, got ${mobileHeight}`,
  );
  for (const [actionLabel, heading] of [
    ["Move under…", "Move under"],
    ["Link to…", "Link to"],
    ["History", "History"],
  ] as const) {
    menu = await openMainMenu();
    await menu.getByRole("button", { name: actionLabel, exact: true }).click();
    const modal = p.locator("dialog.transfer[open]", {
      has: p.getByRole("heading", { name: heading, exact: true }),
    });
    await modal.waitFor();
    assert(
      await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      `Expected ${heading} modal not to overflow horizontally at 390px`,
    );
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    await modal.waitFor({ state: "detached" });
  }
});

test("T19 · resolving a stale parent preserves interleaved edits on children and siblings", async (t) => {
  const { page: p, login, create, send, snapshot } = await setup(t);
  const root = await create("Parent");
  const a = await create("Same label", root);
  const b = await create("Same label", root);
  await login("/preview");

  async function editPreview(itemId: string, body: string) {
    const row = p.locator('.preview-item[data-item-id="' + itemId + '"]');
    await row.locator(".preview-body").click();
    await row.locator("textarea.preview-textarea").fill(body);
    await row.getByRole("button", { name: "Save", exact: true }).click();
  }

  await p.context().setOffline(true);
  await editPreview(root, "Local parent");
  await editPreview(a, "First child");
  await editPreview(root, "Newer local parent");
  await editPreview(b, "Second child");
  await status(p, "Saved on this device");
  await send(root, "1", "setText", { body: "Other session" });
  await p.context().setOffline(false);
  await headerAction(p, "Sync");
  await status(p, "Review needed");
  assert.equal(
    await p.getByLabel("Mine", { exact: true }).inputValue(),
    "Newer local parent",
  );
  assert.equal(
    await p.getByLabel("Current", { exact: true }).inputValue(),
    "Other session",
  );
  await button(p, "Use current").click();
  await status(p, "Synced");
  const s = await snapshot();
  assert.equal(s.items.find((i) => i.id === root)?.body, "Other session");
  for (const [id, body] of [
    [a, "First child"],
    [b, "Second child"],
  ]) {
    const saved = s.items.find((i) => i.id === id)!;
    assert.equal(saved.body, body);
    assert.equal(saved.parentId, root);
    assert.equal(
      await p
        .locator('.preview-item[data-item-id="' + id + '"] .preview-body')
        .textContent(),
      body,
    );
  }
});

test("T20 · second Preview tab learning of a role change preserves the writer's durable edits", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { origin, password, client } = await fixture(t);
  const owner = await client("paul");
  const editor = await client("editor");
  const member = owner.path + "/members/" + editor.actor;
  await owner.call(member, { role: "editor" }, 200, "PUT");
  const id = randomUUID();
  await owner.call(owner.path + "/commands", {
    itemId: id,
    mutationId: randomUUID(),
    baseVersion: "0",
    op: "create",
    data: { body: "Shared original", parentId: null },
  });
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const writer = await context.newPage();
  const url = origin + "/w/" + owner.w;
  await writer.goto(url + "/i/" + id);
  await writer.getByLabel("Username").fill("editor");
  await writer.getByLabel("Password").fill(password);
  await button(writer, "Sign in").click();
  await status(writer, "Synced · Available offline");

  // Second tab opens Preview while writer tab holds the lock.
  const second = await context.newPage();
  await second.goto(url + "/preview");
  const body = second.locator(".preview-body");
  await body.waitFor();
  await status(second, "Read only · another tab · Available offline");

  const gate = Promise.withResolvers<void>();
  await writer.route(
    "**/api/v1/me",
    async (route) => {
      await gate.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await writer.getByLabel("Text", { exact: true }).fill("Local draft");
    await status(writer, "Saved on this device");
    await owner.call(member, { role: "viewer" }, 200, "PUT");
    const [refreshed] = await Promise.all([
      second.waitForResponse("**/snapshot"),
      headerAction(second, "Sync"),
    ]);
    assert.equal((await refreshed.json()).role, "viewer");
    await second
      .locator(".preview-body")
      .filter({ hasText: "Shared original" })
      .waitFor();
    assert.equal(
      await second.getByText("Local draft", { exact: true }).count(),
      0,
    );
  } finally {
    gate.resolve();
  }

  await headerAction(writer, "Sync");
  await writer.getByText(/Edits paused after an access change/).waitFor();
  const input = writer.getByLabel("Text", { exact: true });
  await input.waitFor();
  assert.equal(await input.inputValue(), "Shared original");
  assert.equal(await writer.getByText(/Not saved/).count(), 0);

  await owner.call(member, { role: "editor" }, 200, "PUT");
  await headerAction(writer, "Sync");
  await button(writer, "Resume pending edits").click();
  await status(writer, "Synced");
  assert.equal(await input.inputValue(), "Local draft");

  await writer.route("**/api/v1/me", (route) =>
    route.abort("internetdisconnected"),
  );
  await input.fill("Retained after revocation");
  await status(writer, "Saved on this device");
  await owner.call(member, undefined, 200, "DELETE");
  await headerAction(second, "Sync");
  await second.getByText("No active items in this workspace.").waitFor();
  await writer.close();
  await context.setOffline(true);
  await second.reload();
  await status(second, "Offline");
  assert.equal(
    await second.getByLabel("Workspace", { exact: true }).getAttribute("value"),
    editor.w,
  );
  assert.equal(await body.count(), 0);
  await owner.call(member, { role: "editor" }, 200, "PUT");
  await context.setOffline(false);
  await second.goto(url + "/i/" + id);
  await second.getByText(/Edits paused after an access change/).waitFor();
  assert.equal(
    await second.getByLabel("Text", { exact: true }).inputValue(),
    "Local draft",
  );
  await button(second, "Resume pending edits").click();
  await status(second, "Synced");
  assert.equal(
    (await owner.call(owner.path + "/items/" + id)).body,
    "Retained after revocation",
  );
});

test("Workspace and Task pickers create, filter, reuse and retain custom choices", async (t) => {
  const { page, login, snapshot, create, url } = await setup(t);
  const id = await create("Check train times");
  await login("/i/" + id);
  const task = button(page, "Task");
  const workspace = button(page, "Workspace");
  const input = page.getByLabel("Find or create task");
  const shot = async (name: string) => {
    if (process.env.CMS_TEST_SCREENSHOTS)
      await page.screenshot({
        path: process.env.CMS_TEST_SCREENSHOTS + "/" + name + ".png",
      });
  };
  await task.click();
  await input.fill("x".repeat(65));
  await page
    .getByRole("alert")
    .filter({ hasText: /64 characters/ })
    .waitFor();
  await input.fill("  In review ");
  await shot("task");
  await input.press("Enter");
  assert.equal(await task.textContent(), "In review");
  await pick(page, "Task", "done");
  await headerAction(page, "Sync");
  await status(page, "Synced");
  const saved = await snapshot();
  assert.deepEqual(saved.taskStatuses, ["In review"]);
  assert(saved.items[0].completedAt);
  await page.reload();
  await status(page, "Synced");
  await task.click();
  await input.fill("REVIEW");
  assert.equal(await page.getByRole("option").count(), 1);
  await input.fill("in REVIEW");
  assert.equal(await page.locator(".picker-create").count(), 0);
  await input.press("Enter");
  assert.equal(await task.textContent(), "In review");
  await headerAction(page, "Sync");
  await status(page, "Synced");
  assert.equal((await snapshot()).items[0].completedAt, null);
  await button(page, "View").click();
  await page.locator('[role="option"][value="item"]:focus').waitFor();
  await page.keyboard.press("ArrowDown");
  await page.locator('[role="option"][value="preview"]:focus').waitFor();
  await page.keyboard.press("Enter");
  await page
    .locator(".facts")
    .getByText(/In review/)
    .waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await workspace.click();
  const name = page.getByLabel("Find or create workspace");
  assert.equal(
    await name.getAttribute("placeholder"),
    "Find or create workspace…",
  );
  await name.fill("Field work");
  await shot("workspace");
  await button(page, "Create “Field work”").click();
  await page.waitForURL(
    (u) => u.pathname.endsWith("/preview") && !u.href.startsWith(url),
  );
  await status(page, "Synced");
  assert.equal(await workspace.textContent(), "Field work");
  await pick(page, "View", "item");
  await button(page, "Create an item").click();
  await task.click();
  await input.waitFor();
  assert.equal(
    await page.getByRole("option", { name: "In review" }).count(),
    0,
  );
  await input.press("Escape");
  await workspace.click();
  await name.fill("personal");
  await name.press("Enter");
  await page.waitForURL(url);
  await status(page, "Synced");
  assert.equal(await workspace.textContent(), "Personal");
});

test("mobile outline accordion collapses by default, shows active parent or workspace, and toggles expand/collapse", async (t) => {
  const { page: p, login, create } = await setup(t);
  const project = await create("Project");
  const checklist = await create("Checklist", project);
  const task = await create("Pack passport", checklist);

  await login("/i/" + project);
  const toggle = p.locator("aside > button.sidebar-mobile-toggle");
  const body = p.locator("aside .sidebar-body");

  // Desktop (> 730px): accordion toggle is hidden and sidebar body is visible.
  assert.equal(await toggle.isVisible(), false);
  assert.equal(await body.isVisible(), true);

  // Mobile (<= 730px): collapsed by default; editing a root item shows the workspace name and right-end caret.
  await p.setViewportSize({ width: 390, height: 844 });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await body.isVisible(), false);
  assert.equal(
    await toggle.locator(".sidebar-mobile-label").textContent(),
    "Personal",
  );

  const toggleGeometry = await p.evaluate(() => {
    const btn = document.querySelector("aside > button.sidebar-mobile-toggle")!;
    const caret = btn.querySelector(".sidebar-mobile-caret")!;
    const label = btn.querySelector(".sidebar-mobile-label")!;
    const btnRect = btn.getBoundingClientRect();
    const caretRect = caret.getBoundingClientRect();
    const labelRect = label.getBoundingClientRect();
    return {
      caretAtRight:
        caretRect.left > labelRect.left &&
        btnRect.right - caretRect.right <= 20,
      docOverflow:
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    };
  });
  assert.equal(toggleGeometry.caretAtRight, true);
  assert.equal(toggleGeometry.docOverflow, false);

  // Expanding toggles accordion open and reveals the outline tree.
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await body.isVisible(), true);

  // Selecting depth-1 child shows its parent ("Project").
  await sidebarRow(p, checklist).locator("button.title").click();
  assert.equal(
    await toggle.locator(".sidebar-mobile-label").textContent(),
    "Project",
  );

  // Selecting depth-2 grandchild shows its immediate parent ("Checklist").
  await sidebarRow(p, task).locator("button.title").click();
  assert.equal(
    await toggle.locator(".sidebar-mobile-label").textContent(),
    "Checklist",
  );

  // Selecting root item again switches back to workspace name ("Personal").
  await sidebarRow(p, project).locator("button.title").click();
  assert.equal(
    await toggle.locator(".sidebar-mobile-label").textContent(),
    "Personal",
  );

  // Clicking toggle again collapses the accordion.
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await body.isVisible(), false);

  // Resizing back to desktop restores the always-visible sidebar.
  await p.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await toggle.isVisible(), false);
  assert.equal(await body.isVisible(), true);
});
