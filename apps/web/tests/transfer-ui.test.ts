import { headerAction, pick } from "./picker.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium } from "playwright";
import { fixture } from "./fixture.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Snapshot } from "@cms/core/model";

test("workspace selection, contextual branch ZIP, offline reading, lost acknowledgement and receipt recovery", async (t) => {
  const { origin, client, password, dir } = await fixture(t);
  const c = await client("paul"),
    a = randomUUID(),
    b = randomUUID(),
    w = randomUUID();
  await c.call("/workspaces", { id: w, name: "Travel" });
  for (const [itemId, parentId, body] of [
    [a, null, "Trip"],
    [b, a, "Tickets <script>window.bad=true</script>"],
  ]) {
    await c.call(c.path + "/commands", {
      op: "create",
      itemId,
      baseVersion: "0",
      mutationId: randomUUID(),
      data: { parentId, body },
    });
  }
  const picture = new FormData();
  picture.set(
    "file",
    new Blob([
      Uint8Array.from(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
          "base64",
        ),
      ),
    ]),
    "sample.png",
  );
  picture.set("mutationId", randomUUID());
  picture.set("baseVersion", "1");
  await c.call(c.path + "/items/" + b + "/attachments", picture);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1200, height: 850 },
  });
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin + "/w/" + c.w + "/i/" + a);
  await page.getByLabel("Username").fill("paul");
  await page.getByLabel("Password").fill(password);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const action = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  const close = () => action("Close backup dialog").click();
  const shot = async (name: string) => {
    if (process.env.CMS_TEST_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.CMS_TEST_SCREENSHOTS, name + ".png"),
      });
  };
  await button("Sign in").click();
  await page.getByRole("status").filter({ hasText: "Synced" }).waitFor();
  await headerAction(page, "Backup & restore");
  const workspacePicker = dialog.getByLabel("Workspace to back up");
  await workspacePicker.focus();
  await pick(dialog, "Workspace to back up", w);
  assert(await workspacePicker.evaluate((el) => document.activeElement === el));
  await page.route("**/transfers/*/export", (route) => route.abort(), {
    times: 1,
  });
  await action("Prepare backup").click();
  await dialog
    .getByRole("alert")
    .getByText(/Couldn’t find this transfer/)
    .waitFor();
  await action("Recent activity").waitFor();
  assert.equal(await action("Cancel transfer").count(), 0);
  await page.reload();
  await page.getByRole("status").filter({ hasText: "Synced" }).waitFor();
  assert.equal(await dialog.count(), 0);
  await headerAction(page, "Backup & restore");
  await pick(dialog, "Workspace to back up", w);
  await shot("header");
  await action("Prepare backup").click();
  await dialog.getByText(/Travel · revision 0/).waitFor();
  await close();
  await page.locator("main button.item-options").click();
  await page
    .getByRole("dialog", { name: /^Options for / })
    .getByRole("button", { name: "Backup branch", exact: true })
    .click();
  assert.equal(await dialog.locator(".picker-trigger").count(), 0);
  await action("Prepare backup").click();
  const downloadZip = dialog.getByRole("button", { name: /Download ZIP/ });
  await page.route(
    "**/transfers/*/download",
    (route) => route.fulfill({ status: 503, json: {} }),
    { times: 1 },
  );
  await downloadZip.click();
  await dialog
    .getByRole("alert")
    .getByText(/Connection interrupted/)
    .waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    downloadZip.click(),
  ]);
  const archive = await download.path();
  assert(archive);
  await close();
  const dest = join(dir, "reading");
  await promisify(execFile)("unzip", ["-q", archive, "-d", dest]);
  const view = await browser.newPage({ offline: true });
  view.on("request", (r) => {
    if (!r.url().startsWith("file:")) errors.push("external request");
  });
  await view.goto(pathToFileURL(join(dest, "index.html")).href);
  assert.equal(await view.locator("article").count(), 2);
  assert.equal(await view.locator("script").count(), 0);
  await view.locator("img").scrollIntoViewIfNeeded();
  await view
    .locator("img")
    .evaluate((img) => (img as HTMLImageElement).decode());
  assert.equal(
    await view
      .locator("img")
      .evaluate((img) => (img as HTMLImageElement).naturalWidth),
    1,
  );
  assert.match(await view.locator("body").innerText(), /Tickets <script>/);
  const viewer = await client("viewer"),
    other = await client("other");
  await c.call(
    c.path + "/members/" + viewer.actor,
    { role: "viewer" },
    200,
    "PUT",
  );
  await page.locator("nav .row").nth(1).locator("button.item-options").click();
  await page
    .getByRole("dialog", { name: /^Options for / })
    .getByRole("button", { name: "Restore under item", exact: true })
    .click();
  await dialog.getByLabel("Select backup ZIP").setInputFiles(archive);
  await action("Preview restore").click();
  const consent = dialog.getByRole("checkbox", {
    name: /I understand that everyone in this shared workspace/,
  });
  const restoreCopy = action("Restore a copy");
  await consent.check();
  await c.call(
    c.path + "/members/" + other.actor,
    { role: "viewer" },
    200,
    "PUT",
  );
  await restoreCopy.click();
  await dialog
    .getByRole("alert")
    .getByText(/destination changed/i)
    .waitFor();
  await action("Preview restore").click();
  await consent.waitFor();
  assert.equal(await consent.isChecked(), false);
  assert.equal(await restoreCopy.isDisabled(), true);
  assert.equal(await dialog.locator(".picker-trigger").count(), 0);
  assert.match(await dialog.innerText(), /Personal \/ Trip \/ Tickets/);
  await shot("restore");
  await page.setViewportSize({ width: 375, height: 780 });
  await shot("mobile");
  assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  let interrupted = false;
  await page.route("**/transfers/*/commit", async (route) => {
    await route.fetch();
    interrupted = true;
    await route.abort();
  });
  await consent.check();
  await restoreCopy.click();
  await dialog.getByText("Restore complete").waitFor();
  assert(interrupted);
  await page.reload();
  await dialog.getByText("Restore complete").waitFor();
  await shot("receipt");
  const snapshot: Snapshot = await c.call(c.path + "/snapshot");
  assert.equal(snapshot.items.length, 4);
  assert(snapshot.items.some((i) => i.body === "Trip" && i.parentId === b));
  await close();
  await headerAction(page, "Backup & restore");
  await action("Restore").click();
  await pick(dialog, "Restore into workspace", w);
  await dialog.getByLabel("Select backup ZIP").setInputFiles(archive);
  await action("Preview restore").click();
  await action("Make another copy").waitFor();
  await action("Cancel transfer").click();
  assert.equal(
    (await c.call("/workspaces/" + w + "/snapshot")).items.length,
    0,
  );
  assert.deepEqual(errors, []);
});
