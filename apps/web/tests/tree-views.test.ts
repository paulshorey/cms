import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import type { Snapshot } from "@cms/core/model";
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
async function setup(t: TestContext) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { origin, client, password } = await fixture(t);
  const { w, path, call } = await client("paul");
  const page = await browser.newPage();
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

test("T17 · preview, links, offline reading, new-tab editing and deep outline search", async (t) => {
  const { page, url, login, create, send, call, path } = await setup(t);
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
  const rows = page.locator(".preview-item");
  assert.equal(await rows.count(), 15);
  assert.equal(await page.locator("textarea").count(), 0);
  assert.equal(await rows.locator(".edit-link").count(), 15);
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
  await page.context().setOffline(true);
  await page.reload();
  await status(page, "Read only · Offline");
  assert.equal(await rows.count(), 15);
  await page.context().setOffline(false);
  await button(page, "Sync").click();
  const [edit] = await Promise.all([
    page.context().waitForEvent("page"),
    button(page, "Edit Level 13 in a new tab").click(),
  ]);
  await status(edit, "Synced");
  assert.equal(edit.url(), url + "/i/" + leaf);
  const input = edit.getByLabel("Text", { exact: true });
  assert(await input.isEditable());
  const nav = edit.locator("nav .row");
  const padding = (n: number) =>
    nav.nth(n).evaluate((row) => parseInt(getComputedStyle(row).paddingLeft));
  assert((await padding(13)) > (await padding(12)));
  await button(edit, "Collapse all").click();
  assert.equal(await nav.count(), 2);
  await edit.getByLabel("Search items").fill("Level 13");
  assert.equal(await nav.count(), 14);
  assert.equal(await nav.first().getAttribute("data-item-id"), root);
  assert.equal(await nav.last().getAttribute("data-depth"), "13");
  assert((await padding(13)) > (await padding(12)));
  await button(edit, "Expand all").click();
  assert.equal(await nav.count(), 15);
  await input.fill("Revised leaf");
  await status(edit, "Synced");
  await button(page, "Sync").click();
  await button(page, "Edit Revised leaf in a new tab").waitFor();
  assert(await input.isEditable());
});

test("T18 · rapid parent, child and grandchild edits survive a delayed save and offline restart", async (t) => {
  const { page: p, url, login, create, snapshot } = await setup(t);
  const root = await create("Project");
  const child = await create("Checklist", root, { numberValue: "0" });
  const other = await create("Checklist");
  await login("/i/" + root + "/text");
  const fields = p.locator(".text-entry textarea");
  assert.equal(await fields.count(), 2);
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
  await fields.nth(0).fill("Project A");
  await waiting;
  await fields.nth(1).fill("Packing");
  await button(p, "Add child under Packing").click();
  assert(await fields.nth(2).evaluate((el) => el === document.activeElement));
  await fields.nth(2).fill("  ");
  assert(await button(p, "Add child under new item").isDisabled());
  await fields.nth(2).fill("Charger");
  await fields.nth(2).press("Control+Enter");
  await fields.nth(3).fill("Cable");
  await fields.nth(3).press("Alt+ArrowUp");
  assert(await fields.nth(2).evaluate((el) => el === document.activeElement));
  await fields.nth(2).fill("Charger, USB-C");
  await fields.nth(0).fill("Project B");
  gate.resolve();
  await status(p, "Synced");
  assert.equal(await fields.nth(0).inputValue(), "Project B");
  assert(await fields.nth(0).evaluate((el) => el === document.activeElement));
  const original = await snapshot();
  assert.equal(original.items.length, 5);
  assert.equal(original.items.find((i) => i.id === child)?.numberValue, "0");
  assert.equal(original.items.find((i) => i.id === other)?.body, "Checklist");
  assert.deepEqual(
    original.items.filter((i) => i.parentId === child).map((i) => i.body),
    ["Charger, USB-C", "Cable"],
  );

  await p.context().setOffline(true);
  await fields.nth(2).press("Control+Shift+Enter");
  await fields.nth(3).fill("Adapter");
  await fields.nth(1).fill("Packed");
  await fields.nth(0).fill("Ready");
  await status(p, "Saved on this device");
  await button(p, "Preview").click();
  await status(p, "Read only · Offline");
  assert.equal(await p.locator(".preview-item").count(), 6);
  await p.context().setOffline(false);
  await button(p, "Sync").click();
  await p.getByText(/Includes pending changes/).waitFor();
  assert.equal((await snapshot()).items.length, 5);
  await button(p, "Text tree").click();
  await status(p, "Synced");
  assert.equal(p.url(), url + "/i/" + root + "/text");
  assert.equal(await fields.count(), 5);
  await button(p, "All items").click();
  assert.equal(await fields.count(), 6);
  assert.equal(p.url(), url + "/text");
  await p.locator('nav [data-item-id="' + child + '"] .title').click();
  assert.equal(await fields.count(), 4);
  await button(p, "Parent branch").click();
  assert.equal(await fields.count(), 5);
  const saved = await snapshot();
  assert.equal(saved.items.length, 6);
  assert.equal(saved.items.find((i) => i.id === root)?.body, "Ready");
  assert.equal(saved.items.find((i) => i.id === child)?.body, "Packed");
  assert.equal(
    saved.items.find((i) => i.body === "Adapter")?.parentId,
    original.items.find((i) => i.body === "Charger, USB-C")!.id,
  );
});

test("T19 · resolving a stale parent preserves interleaved edits on children and siblings", async (t) => {
  const { page: p, url, login, create, send, snapshot } = await setup(t);
  const root = await create("Parent");
  const a = await create("Same label", root);
  const b = await create("Same label", root);
  await login("/text");
  const field = (id: string) =>
    p.locator('.text-entry[data-item-id="' + id + '"] textarea');
  await p.context().setOffline(true);
  await field(root).fill("Local parent");
  await field(a).fill("First child");
  await field(root).fill("Newer local parent");
  await field(b).fill("Second child");
  await status(p, "Saved on this device");
  await send(root, "1", "setText", { body: "Other session" });
  await p.context().setOffline(false);
  await button(p, "Sync").click();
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
    assert.equal(await field(id).inputValue(), body);
  }
  await field(b).fill("Saved before preview");
  await button(p, "Preview").click();
  await p.locator(".preview-item").first().waitFor();
  assert.equal(
    (await snapshot()).items.find((i) => i.id === b)?.body,
    "Saved before preview",
  );

  await button(p, "Text tree").click();
  await status(p, "Synced");
  await send(root, "2", "setText", { body: "Remote change before preview" });
  await field(root).fill("Local change before preview");
  await button(p, "Preview").click();
  await status(p, "Review needed");
  assert.equal(p.url(), url + "/text");
  assert.equal(
    await p.getByLabel("Mine", { exact: true }).inputValue(),
    "Local change before preview",
  );
  await button(p, "Preview").click();
  await status(p, "Read only · Review needed");
  await p
    .getByText("A pending change needs review.", { exact: false })
    .waitFor();
});

test("T20 · Preview learning of a role change preserves the writer's durable edits", async (t) => {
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

  const preview = await context.newPage();
  // The cached body can render before Preview's initial request finishes.
  // Consume that response before changing access and requesting another one.
  const [opening] = await Promise.all([
    preview.waitForResponse("**/snapshot"),
    preview.goto(url + "/preview"),
  ]);
  assert.equal((await opening.json()).role, "editor");
  const body = preview.locator(".preview-body");
  await body.waitFor();
  await status(preview, "Available offline");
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
      preview.waitForResponse("**/snapshot"),
      button(preview, "Sync").click(),
    ]);
    assert.equal((await refreshed.json()).role, "viewer");
    // The label also disappears during loading, before the body is restored.
    await preview
      .locator("body")
      .filter({
        has: preview.getByText("Shared original", { exact: true }),
        hasNot: preview
          .getByRole("status")
          .filter({ hasText: "Available offline" }),
      })
      .waitFor();
    assert.equal(
      await preview.getByText("Local draft", { exact: true }).count(),
      0,
    );
  } finally {
    gate.resolve();
  }

  await button(writer, "Sync").click();
  await writer.getByText(/Edits paused after an access change/).waitFor();
  const input = writer.getByLabel("Text", { exact: true });
  await input.waitFor();
  assert.equal(await input.inputValue(), "Shared original");
  assert.equal(await writer.getByText(/Not saved/).count(), 0);

  await button(preview, "Sync").click();
  await status(preview, "Available offline");
  await context.setOffline(true);
  await preview.reload();
  await status(preview, "Read only · Offline · Available offline");
  assert.equal(await body.textContent(), "Shared original");
  await context.setOffline(false);
  await owner.call(member, { role: "editor" }, 200, "PUT");
  await button(writer, "Sync").click();
  await button(writer, "Resume pending edits").click();
  await status(writer, "Synced");
  assert.equal(await input.inputValue(), "Local draft");

  await writer.route("**/api/v1/me", (route) =>
    route.abort("internetdisconnected"),
  );
  await input.fill("Retained after revocation");
  await status(writer, "Saved on this device");
  await owner.call(member, undefined, 200, "DELETE");
  await button(preview, "Sync").click();
  await preview.getByText("No active items in this workspace.").waitFor();
  await writer.close();
  await context.setOffline(true);
  await preview.reload();
  await status(preview, "Read only · Offline");
  assert.equal(await preview.getByLabel("Workspace").inputValue(), editor.w);
  assert.equal(await body.count(), 0);
  await owner.call(member, { role: "editor" }, 200, "PUT");
  await context.setOffline(false);
  await preview.goto(url + "/i/" + id);
  await preview.getByText(/Edits paused after an access change/).waitFor();
  assert.equal(
    await preview.getByLabel("Text", { exact: true }).inputValue(),
    "Local draft",
  );
  await button(preview, "Resume pending edits").click();
  await status(preview, "Synced");
  assert.equal(
    (await owner.call(owner.path + "/items/" + id)).body,
    "Retained after revocation",
  );
});
