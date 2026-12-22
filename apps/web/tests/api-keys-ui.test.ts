import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import { fixture } from "./fixture.ts";

const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
const click = (p: Page, name: string) => button(p, name).click();
const load = (p: Page) =>
  p.getByRole("status").filter({ hasText: "Synced" }).waitFor();

test("API keys UI creates a scoped key, attributes agent edits in History, and revokes keys cleanly", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const websiteId = randomUUID();
  await paul.call("/workspaces", { id: websiteId, name: "Website" });

  const browser = await chromium.launch();
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const p = await context.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  await p.setViewportSize({ width: 390, height: 840 });
  await p.goto(origin + "/login");
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  // Switch to Website workspace and open API keys modal.
  await p.getByLabel("Workspace", { exact: true }).selectOption(websiteId);
  await load(p);
  await click(p, "API keys");

  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByRole("heading", { name: "Create API key" }).waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );

  // Create a Read & write key scoped to Website.
  await dialog.getByLabel("Key name").fill("Blog Agent");
  await dialog.getByLabel("Permission").selectOption("write");
  await dialog.getByLabel("Expiration").selectOption("30");
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();

  await dialog.getByText(/Copy this API key now/).waitFor();
  const token = await dialog.getByLabel("API key for Blog Agent").inputValue();
  assert.match(token, /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  await dialog.getByText(/Authorization: Bearer/).waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );

  // Use the real Bearer token from outside the browser (like an AI agent) to add content.
  const itemId = randomUUID();
  const writeRes = await fetch(
    `${origin}/api/v1/workspaces/${websiteId}/commands`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        op: "create",
        mutationId: randomUUID(),
        itemId,
        baseVersion: "0",
        data: { parentId: null, body: "Published by Blog Agent" },
      }),
    },
  );
  assert.equal(writeRes.status, 200);

  // Close modal, sync Website, inspect item History, and confirm attribution.
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await click(p, "Sync");
  await click(p, "Published by Blog Agent");
  await click(p, "History");
  await p.getByText(/via Blog Agent/).waitFor();
  await click(p, "Close history");

  // Reopen API keys modal, verify key appears with Last used, then revoke it.
  await click(p, "API keys");
  await dialog.getByText("Blog Agent", { exact: true }).waitFor();
  await dialog.getByText(/Last used/).waitFor();

  p.once("dialog", (d) => d.accept());
  await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
  await dialog.getByText("No active API keys.").waitFor();
  await dialog.getByText(/Revoked or expired keys \(1\)/).waitFor();

  // Revoked token is immediately rejected.
  const afterRevoke = await fetch(`${origin}/api/v1/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(afterRevoke.status, 401);

  // Create two more keys and verify Revoke all API keys.
  for (const keyName of ["Site A", "Site B"]) {
    await dialog.getByLabel("Key name").fill(keyName);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
  }
  await dialog.getByText("Active keys (2)").waitFor();
  p.once("dialog", (d) => d.accept());
  await dialog
    .getByRole("button", { name: "Revoke all API keys", exact: true })
    .click();
  await dialog.getByText("No active API keys.").waitFor();
});
