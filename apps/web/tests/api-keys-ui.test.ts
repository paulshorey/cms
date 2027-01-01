import { expandMobileSidebar, headerAction, pick } from "./picker.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import type { ApiKeySummary } from "@cms/core/model";
import { fixture } from "./fixture.ts";
import type { SmsConfig } from "../server/sms.ts";

const sampleSmsConfig: SmsConfig = {
  accountSid: "AC" + "1".repeat(32),
  username: "AC" + "1".repeat(32),
  password: "secret-auth-token",
  from: "+15551234567",
  to: "+15557654321",
};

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
const load = (p: Page) =>
  p
    .getByRole("status")
    .filter({ hasText: /Synced|Read only · another device/ })
    .waitFor();

test("API keys & Account security UI: password confirmation, subtree scoping, key rotation, active session revocation, and password change", async (t) => {
  const { origin, db, password, client } = await fixture(t, {
    registration: "invite",
    signupCode: "invite-only-2027",
  });
  const paul = await client("paul");
  const websiteId = randomUUID(),
    blogBranchId = randomUUID(),
    privateBranchId = randomUUID();
  await paul.call("/workspaces", { id: websiteId, name: "Website" });
  await paul.call(`/workspaces/${websiteId}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: blogBranchId,
        baseVersion: "0",
        data: { parentId: null, body: "Blog" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: privateBranchId,
        baseVersion: "0",
        data: { parentId: null, body: "Internal Drafts" },
      },
    ],
  });

  const browser = await chromium.launch();
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const p = await context.newPage();
  const secondCtx = await browser.newContext();
  secondCtx.setDefaultTimeout(10000);
  const p2 = await secondCtx.newPage();
  const inviteCtx = await browser.newContext();
  inviteCtx.setDefaultTimeout(10000);
  const pInvite = await inviteCtx.newPage();
  const errors: string[] = [];
  for (const page of [p, p2, pInvite])
    page.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  // 1. Invite-only registration UI on /signup
  await pInvite.setViewportSize({ width: 390, height: 840 });
  await pInvite.goto(origin + "/signup");
  await pInvite.getByLabel("Invite code").waitFor();
  await pInvite.getByLabel("Username").fill("inviteduser");
  await pInvite.getByLabel("Password").fill("pass 1234");
  await pInvite.getByLabel("Invite code").fill("wrong-invite");
  await click(pInvite, "Create account");
  await pInvite.getByText(/valid invite code/i).waitFor();
  await pInvite.getByLabel("Invite code").fill("invite-only-2027");
  await click(pInvite, "Create account");
  await load(pInvite);

  // 2. Sign in paul on two separate browsers (p and p2)
  await p.setViewportSize({ width: 390, height: 840 });
  await p.goto(origin + "/login");
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  await p2.goto(origin + "/login");
  await p2.getByLabel("Username").fill("paul");
  await p2.getByLabel("Password").fill(password);
  await click(p2, "Sign in");
  await load(p2);

  // Switch p to Website workspace and open API keys modal at 390px width.
  // First simulate a transient 503 on GET /workspaces/:w/snapshot to verify fail-closed subtree discovery.
  let failSubtreeSnapOnce = true;
  await p.route(`**/api/v1/workspaces/${websiteId}/snapshot`, async (route) => {
    if (failSubtreeSnapOnce) {
      failSubtreeSnapOnce = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  await pick(p, "Workspace", websiteId);
  await load(p);
  failSubtreeSnapOnce = true;
  await click(p, "API keys");

  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByRole("heading", { name: "Create API key" }).waitFor();
  await dialog
    .getByText(/Couldn’t load workspace items for subtree scoping/)
    .waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );

  // Attempting to create without retrying or checking explicit full-workspace confirmation is blocked.
  await dialog.getByLabel("Key name").fill("Blog Agent");
  await pick(dialog, "Permission", "write");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByText(/Retry loading items or confirm entire-workspace access\./)
    .waitFor();

  // Retry loading items recovers the subtree options and clears the error box.
  await p.unroute(`**/api/v1/workspaces/${websiteId}/snapshot`);
  await dialog
    .getByRole("button", { name: "Retry loading items", exact: true })
    .click();
  await pick(dialog, "Subtree scope", blogBranchId);

  // Wrong current password rejected before minting a key
  await pick(dialog, "Expiration", "30");
  await dialog.getByLabel("Current password").fill("wrong-password");
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByText("Enter your current password correctly.").waitFor();

  // Correct current password mints subtree-scoped key
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();

  await dialog.getByText(/Copy this API key now/).waitFor();
  const firstToken = await dialog
    .getByLabel("API key for Blog Agent")
    .inputValue();
  assert.match(firstToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  await dialog.getByText(/Subtree: Blog/).waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );

  // Use the Bearer token to create a child under Blog (while root sibling creation is blocked)
  const itemId = randomUUID();
  const writeRes = await fetch(
    `${origin}/api/v1/workspaces/${websiteId}/commands`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${firstToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        op: "create",
        mutationId: randomUUID(),
        itemId,
        baseVersion: "0",
        data: { parentId: blogBranchId, body: "Published by Blog Agent" },
      }),
    },
  );
  assert.equal(writeRes.status, 200);

  // Keep the plaintext banner open! First verify an incorrect-password rotation attempt preserves the still-valid token banner.
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Blog Agent")
    .fill("wrong-rotate-pass");
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByText("Enter your current password correctly.").waitFor();
  assert.equal(
    await dialog.getByLabel("API key for Blog Agent").inputValue(),
    firstToken,
    "incorrect password must preserve a still-valid plaintext token banner",
  );

  // Now rotate that key from another session/tab while failing the immediate GET /api-keys refresh in this tab:
  // 409 key_already_revoked MUST immediately clear the revoked plaintext banner and disable stale rotation!
  const listedBefore409 = (await paul.call("/api-keys")) as { id: string }[];
  const firstKeyId = listedBefore409[0].id;
  const tab2Rotated = (await paul.call(
    `/api-keys/${firstKeyId}/rotate`,
    { currentPassword: password },
    201,
  )) as { token: string };

  let fail409Refresh = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (fail409Refresh && route.request().method() === "GET") {
      fail409Refresh = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await dialog
    .getByLabel("Confirm password to rotate Blog Agent")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /already rotated or revoked, and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  assert.equal(
    await dialog.getByText(/Copy this API key now/).count(),
    0,
    "confirmed 409 key_already_revoked must clear the revoked plaintext banner even when refresh fails",
  );
  assert.equal(
    await dialog.getByRole("button", { name: "Copy key", exact: true }).count(),
    0,
  );
  assert.equal(
    await dialog.getByRole("button", { name: "Rotate", exact: true }).count(),
    0,
    "confirmed-revoked stale row must not remain rotatable while offline",
  );

  // Restore connectivity, click Reload keys to load Tab 2's active replacement, and rotate it into rotatedToken!
  await p.unroute("**/api/v1/api-keys");
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Revoked or expired keys (1)").waitFor();

  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Blog Agent")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  const rotatedToken = await dialog
    .getByLabel("API key for Blog Agent")
    .inputValue();
  assert.match(rotatedToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(rotatedToken, firstToken);
  assert.notEqual(rotatedToken, tab2Rotated.token);
  for (const old of [firstToken, tab2Rotated.token]) {
    assert.equal(
      (
        await fetch(`${origin}/api/v1/me`, {
          headers: { Authorization: `Bearer ${old}` },
        })
      ).status,
      401,
    );
  }
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${rotatedToken}` },
      })
    ).status,
    200,
  );

  // Interrupted rotation recovery (synthetic 502 gateway error after server commits rotation,
  // revoking rotatedToken and issuing an unseen replacement, plus failed immediate GET /api-keys refresh).
  let lostReplacementToken = "";
  let failNextKeyList = true;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 201);
    lostReplacementToken = ((await committed.json()) as { token: string })
      .token;
    await route.fulfill({
      status: 502,
      contentType: "text/plain",
      body: "Bad Gateway",
    });
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failNextKeyList && route.request().method() === "GET") {
      failNextKeyList = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Blog Agent")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();

  await dialog
    .getByText(
      /rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(
    await dialog.getByLabel("Confirm password to rotate Blog Agent").count(),
    0,
    "interrupted rotation + failed refresh must suppress unverified active list and stale rotation form",
  );
  assert.equal(
    await dialog.getByRole("button", { name: "Rotate", exact: true }).count(),
    0,
  );
  assert.equal(
    await dialog.getByText(/Copy this API key now/).count(),
    0,
    "revoked token banner must be cleared when rotation outcome is ambiguous",
  );
  assert.ok(lostReplacementToken);

  // Restore connectivity, click Reload keys, identify the active replacement, and rotate it into finalToken.
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Revoked or expired keys (3)").waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );

  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  assert.equal(
    await dialog
      .getByLabel("Confirm password to rotate Blog Agent")
      .inputValue(),
    "",
    "opening Rotate on the reloaded replacement starts with an empty password field",
  );
  await dialog
    .getByLabel("Confirm password to rotate Blog Agent")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  const finalToken = await dialog
    .getByLabel("API key for Blog Agent")
    .inputValue();
  assert.match(finalToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  for (const oldTok of [firstToken, rotatedToken, lostReplacementToken]) {
    assert.equal(
      (
        await fetch(`${origin}/api/v1/me`, {
          headers: { Authorization: `Bearer ${oldTok}` },
        })
      ).status,
      401,
    );
  }
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${finalToken}` },
      })
    ).status,
    200,
  );

  // Expire the active key and verify it can be rotated directly from "Revoked or expired keys"
  // while genuinely revoked entries expose no Rotate button!
  p.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await db.query(
    "UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE account_id = $1 AND revoked_at IS NULL",
    [paul.actor],
  );
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Revoked or expired keys (5)").waitFor();
  await dialog.getByText("Revoked or expired keys (5)").click();
  assert.equal(
    await dialog.getByRole("button", { name: "Rotate", exact: true }).count(),
    1,
    "only the single expired unrevoked key should expose Rotate inside Revoked or expired keys",
  );
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Blog Agent")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  const renewedToken = await dialog
    .getByLabel("API key for Blog Agent")
    .inputValue();
  assert.match(renewedToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(renewedToken, finalToken);
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${renewedToken}` },
      })
    ).status,
    200,
  );

  // Acknowledge the one-time token banner, close modal, sync Website, inspect item History, and confirm attribution.
  p.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await click(p, "Sync");
  await expandMobileSidebar(p);
  await click(p, "Published by Blog Agent");
  await p.locator("main button.item-options").click();
  await p
    .getByRole("dialog", { name: /^Options for / })
    .getByRole("button", { name: "History", exact: true })
    .click();
  const historyDialog = p.getByRole("dialog", { name: "History" });
  await historyDialog.getByText(/via Blog Agent/).waitFor();
  await historyDialog
    .getByRole("button", { name: "Close", exact: true })
    .click();

  // 3. Open Account & security modal at 390px width, inspect 3 active sessions (fixture client + p + p2),
  // revoke one session directly, then change password + revoke API keys!
  await click(p, "Account");
  const accDialog = p.getByRole("dialog", { name: "Account & security" });
  await accDialog.getByText("Active sessions (3)").waitFor();
  await accDialog.getByText("This browser").waitFor();
  assert.equal(
    await accDialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );
  await accDialog
    .getByRole("button", { name: "Sign out session", exact: true })
    .first()
    .click();
  await accDialog.getByText("Active sessions (2)").waitFor();

  const nextPassword = "brand new pass 2027!";
  await accDialog.getByLabel("Current password").fill(password);
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill(nextPassword);
  await accDialog.getByLabel("Confirm new password").fill(nextPassword);
  await accDialog.getByLabel(/Also revoke all active API keys/).check();
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await accDialog.getByText(/Password updated\./).waitFor();
  await accDialog.getByText(/Revoked 1 active API key\./).waitFor();
  await accDialog.getByText("Active sessions (1)").waitFor();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();

  // Browser 2's session is revoked on next Sync, and the rotated API key is also revoked!
  await click(p2, "Sync");
  await p2.getByLabel("Password").waitFor();
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${renewedToken}` },
      })
    ).status,
    401,
  );
  // Current browser p remains signed in and operational!
  await click(p, "Sync");
  await load(p);
});

test("API keys & Account UI preserve freshly minted plaintext tokens against out-of-order reloads and consume confirmation passwords on every submission", async (t) => {
  const { origin, password, client } = await fixture(t);
  const other = await client("other");
  const w = other.w;
  const subBranchId = randomUUID();
  await other.call(`${other.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: subBranchId,
    baseVersion: "0",
    data: { parentId: null, body: "Scoped Branch" },
  });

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
  await p.getByLabel("Username").fill("other");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  // --- 1. Hold initial GET /api-keys after fetching pre-creation [], complete creation + post-creation refresh, then release initial GET ---
  let releaseInitialGet!: () => void;
  let markInitialGetFetched!: () => void;
  const initialGetFetched = new Promise<void>((r) => {
    markInitialGetFetched = r;
  });
  const initialGetGate = new Promise<void>((r) => {
    releaseInitialGet = r;
  });
  let getCount = 0;

  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    getCount += 1;
    if (getCount === 1) {
      const preCreationRes = await route.fetch();
      assert.deepEqual(await preCreationRes.json(), []);
      markInitialGetFetched();
      await initialGetGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: "[]",
      });
      return;
    }
    await route.continue();
  });

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await initialGetFetched;

  await dialog.getByLabel("Key name").fill("First OutOfOrder Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  const token1 = await dialog
    .getByLabel("API key for First OutOfOrder Key")
    .inputValue();
  assert.match(token1, /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);

  // Release delayed initial GET ([]) AFTER creation and post-creation GET have completed!
  releaseInitialGet();
  // Give the fulfilled initial response a full browser round-trip via an independent fetch + tick.
  await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
  assert.equal(
    await dialog.getByLabel("API key for First OutOfOrder Key").inputValue(),
    token1,
    "delayed initial GET /api-keys must not discard a freshly minted plaintext token",
  );
  await dialog.getByText("First OutOfOrder Key", { exact: true }).waitFor();

  // --- 2. Hold manual Reload keys GET after fetching [key1], create Second Key + post-creation refresh, then release manual reload ---
  await p.unroute("**/api/v1/api-keys");
  let releaseManualReload!: () => void;
  let markManualReloadFetched!: () => void;
  const manualReloadFetched = new Promise<void>((r) => {
    markManualReloadFetched = r;
  });
  const manualReloadGate = new Promise<void>((r) => {
    releaseManualReload = r;
  });
  let interceptNextGet = true;

  await p.route("**/api/v1/api-keys", async (route) => {
    if (interceptNextGet && route.request().method() === "GET") {
      interceptNextGet = false;
      const staleRes = await route.fetch();
      const staleBody = await staleRes.text();
      markManualReloadFetched();
      await manualReloadGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: staleBody,
      });
      return;
    }
    await route.continue();
  });

  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await manualReloadFetched;

  await dialog.getByLabel("Key name").fill("Second OutOfOrder Key");
  await dialog.getByLabel("Current password").fill(password);
  // Creating a second key while First OutOfOrder Key's token is uncopied prompts first; cancelling preserves token1 without POSTing!
  p.once("dialog", (d) => void d.dismiss());
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  assert.equal(
    await dialog.getByLabel("API key for First OutOfOrder Key").inputValue(),
    token1,
    "cancelling uncopied-token replacement prompt must preserve the first key's plaintext token",
  );
  p.once("dialog", (d) => void d.accept());
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Second OutOfOrder Key").waitFor();
  const token2 = await dialog
    .getByLabel("API key for Second OutOfOrder Key")
    .inputValue();
  assert.match(token2, /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);

  releaseManualReload();
  await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
  assert.equal(
    await dialog.getByLabel("API key for Second OutOfOrder Key").inputValue(),
    token2,
    "stale manual Reload keys response must not overwrite newer key list or plaintext token",
  );
  await dialog.getByText("Second OutOfOrder Key", { exact: true }).waitFor();
  await dialog.getByLabel("API key for Second OutOfOrder Key").focus();
  await dialog
    .getByLabel("API key for Second OutOfOrder Key")
    .dispatchEvent("copy");
  await p.unroute("**/api/v1/api-keys");

  // --- 3. Confirmation password consumption on unavailable subtree (404) & api_key_limit (422) & already-revoked rotation (409) ---
  await pick(dialog, "Subtree scope", subBranchId);
  // Archive subBranchId on the server so creation fails 404 unavailable AFTER valid password submission!
  await other.call(`${other.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: subBranchId,
    baseVersion: "1",
    data: { archived: true },
  });
  await dialog.getByLabel("Key name").fill("Archived Subtree Attempt");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByText(/no longer available/i).waitFor();
  assert.equal(
    await dialog.getByLabel("Current password").inputValue(),
    "",
    "unavailable subtree failure must consume currentPassword",
  );
  // Submitting again without re-entering password is blocked by the empty required password input (no POST sent)!
  await pick(dialog, "Subtree scope", "");
  assert.equal(
    await dialog
      .getByLabel("Current password")
      .evaluate((el: HTMLInputElement) => el.validity.valueMissing),
    true,
  );
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  assert.equal((await other.call("/api-keys")).length, 2);

  // Fill remaining 23 active keys via API to hit MAX_ACTIVE_API_KEYS (25), then verify 422 api_key_limit consumes currentPassword!
  for (let i = 0; i < 23; i++) {
    await other.call(
      "/api-keys",
      {
        name: `Cap Filler ${i}`,
        scope: "read",
        allWorkspaces: true,
        currentPassword: password,
      },
      201,
    );
  }
  await dialog.getByLabel("Key name").fill("Over Limit Attempt");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByText(/at most 25 active API keys/i).waitFor();
  assert.equal(
    await dialog.getByLabel("Current password").inputValue(),
    "",
    "api_key_limit rejection must consume currentPassword so an unattended tab cannot revoke a key and replay the password",
  );

  // Revoke cap fillers except Second OutOfOrder Key, trigger 409 key_already_revoked on Second OutOfOrder Key,
  // and verify rotating the active replacement requires entering the password fresh!
  const allOtherKeys = (await other.call("/api-keys")) as {
    id: string;
    name: string;
    revokedAt: string | null;
  }[];
  for (const k of allOtherKeys) {
    if (!k.revokedAt && k.name !== "Second OutOfOrder Key") {
      await other.call(`/api-keys/${k.id}`, undefined, 200, "DELETE");
    }
  }
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Revoked or expired keys (24)").waitFor();

  const secondKeyId = allOtherKeys.find(
    (k) => k.name === "Second OutOfOrder Key" && !k.revokedAt,
  )!.id;
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  // Rotate secondKeyId on server behind this tab's back so Confirm rotate receives 409 key_already_revoked + reloads replacement!
  await other.call(
    `/api-keys/${secondKeyId}/rotate`,
    { currentPassword: password },
    201,
  );
  await dialog
    .getByLabel("Confirm password to rotate Second OutOfOrder Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByText(/already rotated or revoked/i).waitFor();

  // Replacement row is now loaded; opening Rotate on it starts with an empty password field and succeeds once re-entered!
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  assert.equal(
    await dialog
      .getByLabel("Confirm password to rotate Second OutOfOrder Key")
      .inputValue(),
    "",
  );
  await dialog
    .getByLabel("Confirm password to rotate Second OutOfOrder Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  p.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  // --- 3b. Delayed initial GET /api-keys + definite creation rejection (401 invalid_current_password) ->
  // automatically recovers missing inventory (or transitions to error if replacement refresh fails) while preserving creation error! ---
  let releaseDelayedInit1!: () => void;
  let markDelayedInit1Started!: () => void;
  const delayedInit1Started = new Promise<void>((r) => {
    markDelayedInit1Started = r;
  });
  const delayedInit1Gate = new Promise<void>((r) => {
    releaseDelayedInit1 = r;
  });
  let initKeyGets1 = 0;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET") {
      initKeyGets1 += 1;
      if (initKeyGets1 === 1) {
        markDelayedInit1Started();
        await delayedInit1Gate;
      }
    }
    await route.continue();
  });

  await click(p, "API keys");
  await delayedInit1Started;
  await dialog.getByText("Loading API keys…").waitFor();
  await dialog.getByLabel("Key name").fill("Wrong Password While Loading");
  await dialog.getByLabel("Current password").fill("wrong-pass-during-load");
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  releaseDelayedInit1();

  await dialog.getByText("Enter your current password correctly.").waitFor();
  await dialog.getByText("Active keys (1)").waitFor();
  await dialog.getByRole("button", { name: "Rotate", exact: true }).waitFor();
  assert.equal(await dialog.getByText("Loading API keys…").count(), 0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await p.unroute("**/api/v1/api-keys");

  // Also cover when the replacement refresh after a rejected creation fails -> transitions to error state, then Reload keys recovers!
  let releaseDelayedInit2!: () => void;
  let markDelayedInit2Started!: () => void;
  const delayedInit2Started = new Promise<void>((r) => {
    markDelayedInit2Started = r;
  });
  const delayedInit2Gate = new Promise<void>((r) => {
    releaseDelayedInit2 = r;
  });
  let initKeyGets2 = 0;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET") {
      initKeyGets2 += 1;
      if (initKeyGets2 === 1) {
        markDelayedInit2Started();
        await delayedInit2Gate;
        await route.abort("failed");
        return;
      }
      if (initKeyGets2 === 2) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
    }
    await route.continue();
  });

  await click(p, "API keys");
  await delayedInit2Started;
  await dialog.getByText("Loading API keys…").waitFor();
  await dialog.getByLabel("Key name").fill("Wrong Password Replacement Fails");
  await dialog.getByLabel("Current password").fill("wrong-pass-again");
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  releaseDelayedInit2();

  await dialog.getByText("Enter your current password correctly.").waitFor();
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(await dialog.getByText("Loading API keys…").count(), 0);

  await p.unroute("**/api/v1/api-keys");
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Active keys (1)").waitFor();
  await dialog.getByRole("button", { name: "Rotate", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  // --- 4. Account password form also consumes passwords immediately on failed submission ---
  await click(p, "Account");
  const accDialog = p.getByRole("dialog", { name: "Account & security" });
  await accDialog.getByLabel("Current password").fill("wrong-current-pass");
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill("valid new pass 2027");
  await accDialog
    .getByLabel("Confirm new password")
    .fill("valid new pass 2027");
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await accDialog.getByText("Enter your current password correctly.").waitFor();
  assert.equal(await accDialog.getByLabel("Current password").inputValue(), "");
  assert.equal(
    await accDialog.getByLabel("New password", { exact: true }).inputValue(),
    "",
  );
  assert.equal(
    await accDialog.getByLabel("Confirm new password").inputValue(),
    "",
  );
});

test("Account & security modal keeps session management usable across delayed loads, supplementary key-load failures, initial session errors, post-revocation reload failures, manual reload failures, and expired-session invalidations", async (t) => {
  const { origin, password, client } = await fixture(t);

  const browser = await chromium.launch();
  const ctx1 = await browser.newContext();
  ctx1.setDefaultTimeout(10000);
  const p1 = await ctx1.newPage();
  const ctx2 = await browser.newContext();
  ctx2.setDefaultTimeout(10000);
  const p2 = await ctx2.newPage();
  const ctx3 = await browser.newContext();
  ctx3.setDefaultTimeout(10000);
  const p3 = await ctx3.newPage();
  const errors: string[] = [];
  for (const page of [p1, p2, p3]) {
    page.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
    page.on("dialog", (d) => void d.accept());
  }
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  // Sign in viewer on three separate browser contexts (3 active sessions).
  for (const page of [p1, p2, p3]) {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("viewer");
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  }

  // --- 1. Delay initial GET /sessions, submit an invalid password before it finishes, and verify sessions still load cleanly! ---
  let releaseFirstSessions!: () => void;
  let markFirstSessionsStarted!: () => void;
  const firstSessionsStarted = new Promise<void>((r) => {
    markFirstSessionsStarted = r;
  });
  const firstSessionsGate = new Promise<void>((r) => {
    releaseFirstSessions = r;
  });
  let sessionGets = 0;

  await p1.route("**/api/v1/sessions", async (route) => {
    if (route.request().method() === "GET") {
      sessionGets += 1;
      if (sessionGets === 1) {
        markFirstSessionsStarted();
        await firstSessionsGate;
      }
    }
    await route.continue();
  });

  await click(p1, "Account");
  const accDialog = p1.getByRole("dialog", { name: "Account & security" });
  await firstSessionsStarted;
  await accDialog.getByText("Loading active sessions…").waitFor();

  // Submit wrong password while initial GET /sessions is still pending!
  await accDialog.getByLabel("Current password").fill("wrong-while-loading");
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill("valid new pass 2027");
  await accDialog
    .getByLabel("Confirm new password")
    .fill("valid new pass 2027");
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  releaseFirstSessions();

  await accDialog.getByText("Enter your current password correctly.").waitFor();
  await accDialog.getByText("Active sessions (3)").waitFor();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p1.unroute("**/api/v1/sessions");

  // --- 2. Hold supplementary GET /api-keys while allowing GET /sessions to succeed ->
  // session list renders IMMEDIATELY without waiting for slow /api-keys, and stays usable when /api-keys fails 503! ---
  let releaseSupplementaryKeys!: () => void;
  let markSupplementaryKeysStarted!: () => void;
  const supplementaryKeysStarted = new Promise<void>((r) => {
    markSupplementaryKeysStarted = r;
  });
  const supplementaryKeysGate = new Promise<void>((r) => {
    releaseSupplementaryKeys = r;
  });
  await p1.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET") {
      markSupplementaryKeysStarted();
      await supplementaryKeysGate;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  await click(p1, "Account");
  await supplementaryKeysStarted;
  // Sessions render immediately even while GET /api-keys is still hanging!
  await accDialog.getByText("Active sessions (3)").waitFor();
  assert.equal(
    await accDialog
      .getByRole("button", { name: "Sign out session", exact: true })
      .count(),
    2,
  );
  releaseSupplementaryKeys();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p1.unroute("**/api/v1/api-keys");

  // --- 3. Fail initial GET /sessions, verify non-loading error state + Reload sessions recovery, then revoke one session ---
  let failSessionsOnce = true;
  await p1.route("**/api/v1/sessions", async (route) => {
    if (failSessionsOnce && route.request().method() === "GET") {
      failSessionsOnce = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  await click(p1, "Account");
  await accDialog
    .getByText(/Active sessions couldn’t be loaded\. Use Reload sessions/i)
    .waitFor();
  assert.equal(
    await accDialog.getByText("Loading active sessions…").count(),
    0,
  );

  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accDialog.getByText("Active sessions (3)").waitFor();
  await p1.unroute("**/api/v1/sessions");

  // Revoke one session normally -> shrinks from 3 to 2!
  await accDialog
    .getByRole("button", { name: "Sign out session", exact: true })
    .first()
    .click();
  await accDialog.getByText("Active sessions (2)").waitFor();

  // --- 4. Revoke the remaining other session while failing the follow-up GET /sessions refresh ->
  // must NOT display the unverified pre-revocation list as current; Reload sessions restores Active sessions (1)! ---
  let failPostRevokeRefresh = true;
  await p1.route("**/api/v1/sessions", async (route) => {
    if (failPostRevokeRefresh && route.request().method() === "GET") {
      failPostRevokeRefresh = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await accDialog
    .getByRole("button", { name: "Sign out session", exact: true })
    .first()
    .click();
  await accDialog.getByText("Signed out that browser session.").waitFor();
  await accDialog
    .getByText(
      /Couldn’t reload active sessions—click Reload sessions to verify the updated list\./,
    )
    .waitFor();
  assert.equal(
    await accDialog.getByText("Active sessions (2)").count(),
    0,
    "failed post-revocation refresh must not leave the unverified pre-revocation session list displayed as current",
  );
  assert.equal(
    await accDialog
      .getByRole("button", { name: "Sign out session", exact: true })
      .count(),
    0,
  );

  await p1.unroute("**/api/v1/sessions");
  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accDialog.getByText("Active sessions (1)").waitFor();
  await accDialog.getByText("This browser").waitFor();
  assert.equal(
    await accDialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );

  // --- 5. Two failed manual reloads of an already populated inventory label it as last-known until a third reload succeeds! ---
  let manualReloadFails = 2;
  await p1.route("**/api/v1/sessions", async (route) => {
    if (manualReloadFails > 0 && route.request().method() === "GET") {
      manualReloadFails -= 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accDialog
    .getByText(/Couldn’t load active sessions\. Check your connection/i)
    .waitFor();
  await accDialog.getByText("Last known sessions (1)").waitFor();
  assert.equal(await accDialog.getByText("Active sessions (1)").count(), 0);
  await accDialog
    .getByText(/showing last known sessions until Reload sessions succeeds/i)
    .waitFor();

  // Second manual Reload sessions also fails -> wait for the 503 response and verify Last known warning persists!
  const secondFailResp = p1.waitForResponse(
    (res) =>
      res.url().endsWith("/api/v1/sessions") &&
      res.request().method() === "GET" &&
      res.status() === 503,
  );
  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await secondFailResp;
  await accDialog.getByText("Last known sessions (1)").waitFor();
  assert.equal(await accDialog.getByText("Active sessions (1)").count(), 0);
  await accDialog
    .getByText(/showing last known sessions until Reload sessions succeeds/i)
    .waitFor();

  // Third manual Reload sessions succeeds -> warning clears and Active sessions (1) returns!
  await p1.unroute("**/api/v1/sessions");
  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accDialog.getByText("Active sessions (1)").waitFor();
  assert.equal(await accDialog.getByText("Last known sessions (1)").count(), 0);
  assert.equal(await accDialog.locator('[role="alert"]').count(), 0);
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();

  // --- 6. Start with a loaded session inventory + active key count across p1/p2/p3, invalidate browser sessions externally,
  // attempt each security action (Sign out session, Sign out other sessions, Update password), verify stale counts/badges/controls disappear,
  // and confirm reauthentication preserves unsaved local edits and loads the authoritative server inventory! ---
  const viewerApi = await client("viewer");
  const draftItemId = randomUUID();
  await viewerApi.call(`${viewerApi.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: draftItemId,
    baseVersion: "0",
    data: { parentId: null, body: "Synced before session expiry" },
  });
  await viewerApi.call(
    "/api-keys",
    {
      name: "Viewer Supplementary Key",
      scope: "read",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );

  for (const page of [p2, p3]) {
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("viewer");
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  }
  await click(p1, "Sync");
  await expandMobileSidebar(p1);
  await click(p1, "Synced before session expiry");

  let blockCommandsOnP1 = true;
  await p1.route("**/api/v1/workspaces/*/commands", async (route) => {
    if (blockCommandsOnP1) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await p1
    .getByLabel("Text")
    .fill("Unsaved edit preserved across expired-session Account action");
  await p1
    .getByRole("status")
    .filter({ hasText: /Saved on this device/ })
    .waitFor();

  // Open Account & security on p1, p2, and p3 while all 4 sessions (p1, p2, p3, viewerApi) are active!
  const acc2 = p2.getByRole("dialog", { name: "Account & security" });
  const acc3 = p3.getByRole("dialog", { name: "Account & security" });
  for (const [page, dlg] of [
    [p1, accDialog],
    [p2, acc2],
    [p3, acc3],
  ] as const) {
    await click(page, "Account");
    await dlg.getByText("Active sessions (4)").waitFor();
    await dlg.getByText(/\(1 active\)/).waitFor();
  }

  // Invalidate p1, p2, and p3 from viewerApi while all three dialogs display Active sessions (4)!
  await viewerApi.call("/sessions/revoke-others", {});

  // 6a. Attempt individual session revocation on p1 -> clears stale Active sessions (4), This browser badge, key count, and buttons!
  await accDialog
    .getByRole("button", { name: "Sign out session", exact: true })
    .first()
    .click();
  await accDialog
    .getByText(/Your session expired\. Sign in again to manage your account/i)
    .waitFor();
  for (const stale of [
    "Active sessions (4)",
    "Last known sessions",
    "This browser",
    "(1 active)",
  ]) {
    assert.equal(await accDialog.getByText(stale).count(), 0);
  }
  assert.equal(
    await accDialog
      .getByRole("button", { name: "Sign out session", exact: true })
      .count(),
    0,
  );
  assert.equal(
    await accDialog
      .getByRole("button", { name: "Sign out other sessions", exact: true })
      .count(),
    0,
  );
  await accDialog
    .getByText("Active sessions aren’t available until you sign in again.")
    .waitFor();

  // 6b. Attempt Sign out other sessions on p2 -> clears stale inventory and controls identically!
  await acc2
    .getByRole("button", { name: "Sign out other sessions", exact: true })
    .click();
  await acc2
    .getByText(/Your session expired\. Sign in again to manage your account/i)
    .waitFor();
  assert.equal(await acc2.getByText("Active sessions (4)").count(), 0);
  assert.equal(await acc2.getByText("This browser").count(), 0);
  assert.equal(await acc2.getByText("(1 active)").count(), 0);
  assert.equal(
    await acc2
      .getByRole("button", { name: "Sign out session", exact: true })
      .count(),
    0,
  );

  // 6c. Attempt Update password on p3 -> clears stale inventory and controls identically!
  await acc3.getByLabel("Current password").fill(password);
  await acc3
    .getByLabel("New password", { exact: true })
    .fill("another-valid-pass-2027!");
  await acc3
    .getByLabel("Confirm new password")
    .fill("another-valid-pass-2027!");
  await acc3
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await acc3
    .getByText(/Your session expired\. Sign in again to manage your account/i)
    .waitFor();
  assert.equal(await acc3.getByText("Active sessions (4)").count(), 0);
  assert.equal(await acc3.getByText("This browser").count(), 0);
  assert.equal(await acc3.getByText("(1 active)").count(), 0);
  assert.equal(
    await acc3
      .getByRole("button", { name: "Sign out session", exact: true })
      .count(),
    0,
  );

  // Even if background Sync retries or receives focus/online events while Account & security is open,
  // the modal stays mounted so its recovery guidance and Sign in again action are never torn down mid-review!
  await p1.evaluate(() => window.dispatchEvent(new Event("online")));
  await new Promise((r) => setTimeout(r, 150));

  // Reauthenticate on p1, verify unsaved local edit syncs, and verify next Account load shows authoritative Active sessions (2)!
  blockCommandsOnP1 = false;
  await p1.unroute("**/api/v1/workspaces/*/commands");
  await accDialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .click();
  await p1.getByLabel("Username").fill("viewer");
  await p1.getByLabel("Password").fill(password);
  await click(p1, "Sign in");
  await load(p1);
  assert.equal(
    (await viewerApi.call(`${viewerApi.path}/items/${draftItemId}`)).body,
    "Unsaved edit preserved across expired-session Account action",
  );
  await click(p1, "Account");
  await accDialog.getByText("Active sessions (2)").waitFor();
  await accDialog.getByText(/\(1 active\)/).waitFor();
});

test("API keys UI preserves per-workspace subtree selection across form changes and reconciles individual and bulk key revocation across failed or interrupted reloads", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const personalId = paul.w;
  const secondSpaceId = randomUUID(),
    blogId = randomUUID(),
    docsId = randomUUID();

  await paul.call("/workspaces", { id: secondSpaceId, name: "Second Space" });
  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: blogId,
        baseVersion: "0",
        data: { parentId: null, body: "Blog Branch" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: docsId,
        baseVersion: "0",
        data: { parentId: null, body: "Docs Branch" },
      },
    ],
  });

  const browser = await chromium.launch();
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const p = await context.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  p.on("dialog", (d) => void d.accept());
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

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await pick(dialog, "Subtree scope", blogId);
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByTestId("grant-summary")
    .filter({ hasText: /Personal → subtree “Blog Branch”/ })
    .waitFor();

  // 1. Temporarily select Second Space (clearing password), then deselect it -> Blog Branch restriction survives!
  const secondCheckbox = dialog.getByLabel(/Second Space/);
  await secondCheckbox.check();
  assert.equal(
    await dialog.getByLabel("Current password").inputValue(),
    "",
    "changing workspace grant must clear entered password confirmation",
  );
  await dialog
    .getByTestId("grant-summary")
    .filter({ hasText: /2 workspaces/ })
    .waitFor();
  await secondCheckbox.uncheck();
  assert.equal(
    await dialog.getByLabel("Subtree scope").getAttribute("value"),
    blogId,
  );

  // Toggle All workspaces on/off and Permission Read -> Read & write -> Blog Branch restriction still survives!
  await dialog.getByLabel("All workspaces in this account").check();
  await dialog.getByLabel("All workspaces in this account").uncheck();
  await pick(dialog, "Permission", "write");
  assert.equal(
    await dialog.getByLabel("Subtree scope").getAttribute("value"),
    blogId,
  );
  await dialog
    .getByTestId("grant-summary")
    .filter({
      hasText: /Read & write access to Personal → subtree “Blog Branch”/,
    })
    .waitFor();

  // 2. Simulate failed rediscovery when toggling All workspaces off, verify creation stays blocked, then Retry loading items restores blogId!
  await dialog.getByLabel("All workspaces in this account").check();
  let failRediscover = true;
  await p.route(
    `**/api/v1/workspaces/${personalId}/snapshot`,
    async (route) => {
      if (failRediscover) {
        failRediscover = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.continue();
    },
  );
  await dialog.getByLabel("All workspaces in this account").uncheck();
  await dialog
    .getByText(/Couldn’t load workspace items for subtree scoping/)
    .waitFor();
  await dialog.getByLabel("Key name").fill("Preserved Subtree Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByText(/Retry loading items or confirm entire-workspace access\./)
    .waitFor();

  await p.unroute(`**/api/v1/workspaces/${personalId}/snapshot`);
  await dialog
    .getByRole("button", { name: "Retry loading items", exact: true })
    .click();
  assert.equal(
    await dialog.getByLabel("Subtree scope").getAttribute("value"),
    blogId,
  );

  // 3. If blogId was archived before rediscovery, creation is blocked until an explicit new scope (docsId) is chosen!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: blogId,
    baseVersion: "1",
    data: { archived: true },
  });
  await dialog.getByLabel("All workspaces in this account").check();
  await dialog.getByLabel("All workspaces in this account").uncheck();
  await dialog
    .getByText(/previously selected subtree is no longer available/i)
    .waitFor();
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByText(
      /The previously selected subtree is no longer available\. Choose another subtree or select Entire workspace\./,
    )
    .waitFor();

  // Select docsId explicitly, fail the post-creation GET /api-keys refresh on this first-ever key creation,
  // and verify the issued credential is acknowledged, copyable, and never reported as zero active keys!
  await pick(dialog, "Subtree scope", docsId);
  let capturedCreatePayload: Record<string, unknown> | undefined;
  let failGetAfterFirstCreate = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "POST") {
      capturedCreatePayload = JSON.parse(route.request().postData() ?? "{}");
    } else if (failGetAfterFirstCreate && route.request().method() === "GET") {
      failGetAfterFirstCreate = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  assert.equal(capturedCreatePayload?.rootItemId, docsId);
  const firstCreatedToken = await dialog
    .getByLabel("API key for Preserved Subtree Key")
    .inputValue();
  assert.match(firstCreatedToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  const firstPrefix = firstCreatedToken.slice(0, 15);
  await dialog
    .getByText(
      /API key created—copy it above now\. The full key list couldn’t be reloaded/i,
    )
    .waitFor();
  await dialog
    .getByText(/Showing locally updated credentials—click Reload keys/i)
    .waitFor();
  await dialog.getByText("Locally updated keys (1)").waitFor();
  assert.equal(await dialog.getByText("No active API keys.").count(), 0);
  await dialog.getByText(`${firstPrefix}…`).waitFor();
  await p.unroute("**/api/v1/api-keys");

  // Successful rotation (201) while follow-up GET /api-keys fails ->
  // previous key disappears from Active keys immediately and replacement token remains copyable!
  let failGetAfterRotate = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failGetAfterRotate && route.request().method() === "GET") {
      failGetAfterRotate = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Preserved Subtree Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /API key rotated—copy the replacement key above now\. The full key list couldn’t be reloaded/i,
    )
    .waitFor();
  const rotatedSuccessToken = await dialog
    .getByLabel("API key for Preserved Subtree Key")
    .inputValue();
  assert.notEqual(rotatedSuccessToken, firstCreatedToken);
  const replacementPrefix = rotatedSuccessToken.slice(0, 15);
  await dialog.getByText("Locally updated keys (1)").waitFor();
  await dialog.getByText("Revoked or expired keys (1)").waitFor();
  assert.equal(
    await dialog
      .locator(".key-row")
      .filter({ hasText: `${replacementPrefix}…` })
      .count(),
    1,
  );
  assert.equal(
    await dialog
      .locator(".key-row")
      .filter({ hasText: `${firstPrefix}…` })
      .getByRole("button", { name: "Rotate", exact: true })
      .count(),
    0,
    "previous rotated key must not remain in verified Active keys when post-rotation refresh fails",
  );
  await p.unroute("**/api/v1/api-keys");

  // Interrupted rotation (committed 201 aborted) + failed refresh -> inventory marked unverified;
  // first manual Reload keys fails (warning persists); second manual Reload keys succeeds (clears warning & shows replacement)!
  let failRotateReloads = 2;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 201);
    await route.abort("connectionreset");
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failRotateReloads > 0 && route.request().method() === "GET") {
      failRotateReloads -= 1;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Preserved Subtree Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /The rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
  assert.equal(
    await dialog.getByRole("button", { name: "Rotate", exact: true }).count(),
    0,
  );
  // First manual Reload keys fails -> warning & unverified inventory persist!
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog
    .getByText(/Couldn’t load API keys\. Check your connection/i)
    .waitFor();
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  // Second manual Reload keys succeeds -> warning clears and authoritative replacement is displayed!
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Active keys (1)").waitFor();
  await dialog.getByText("Revoked or expired keys (2)").waitFor();
  assert.equal(await dialog.locator('[role="alert"]').count(), 0);

  // Mint two more keys so we can test individual revocation + failed refresh, bulk revocation + failed refresh, and interrupted bulk revocation!
  for (const extraName of ["Extra Key One", "Extra Key Two"]) {
    await dialog.getByLabel("Key name").fill(extraName);
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialog.getByLabel(`API key for ${extraName}`).waitFor();
  }
  await dialog.getByText("Active keys (3)").waitFor();

  // 4. Individual key revocation succeeds (200) while follow-up GET /api-keys fails ->
  // revoked key ("Extra Key Two") immediately disappears from Active keys and its plaintext banner clears!
  let failGetAfterDelete = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failGetAfterDelete && route.request().method() === "GET") {
      failGetAfterDelete = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  // Active keys are sorted newest-first, so first() is Extra Key Two (currently displayed in the plaintext banner).
  await dialog
    .getByRole("button", { name: "Revoke", exact: true })
    .first()
    .click();
  await dialog
    .getByText(/API key revoked, but the full key list couldn’t be reloaded/i)
    .waitFor();
  await dialog.getByText("Locally updated keys (2)").waitFor();
  assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
  await p.unroute("**/api/v1/api-keys");

  // 5. Bulk key revocation succeeds (200) while follow-up GET /api-keys fails -> Active keys (0) immediately!
  let failGetAfterRevokeAll = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failGetAfterRevokeAll && route.request().method() === "GET") {
      failGetAfterRevokeAll = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await dialog
    .getByRole("button", { name: "Revoke all API keys", exact: true })
    .click();
  await dialog
    .getByText(
      /All active API keys were revoked, but the key list couldn’t be reloaded/i,
    )
    .waitFor();
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(await dialog.getByText("No active API keys.").count(), 0);
  await p.unroute("**/api/v1/api-keys");
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Revoked or expired keys (5)").waitFor();

  // 6. Create one more key, then interrupt POST /api-keys/revoke-all AFTER server commits AND fail two GET /api-keys reloads before succeeding!
  await dialog.getByLabel("Key name").fill("Uncertain Revoke Target");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Uncertain Revoke Target").waitFor();

  let failReloadAttempts = 2;
  await p.route("**/api/v1/api-keys/revoke-all", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    await route.abort("connectionreset");
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failReloadAttempts > 0 && route.request().method() === "GET") {
      failReloadAttempts -= 1;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await dialog
    .getByRole("button", { name: "Revoke all API keys", exact: true })
    .click();
  await dialog
    .getByText(
      /The revoke-all response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  assert.equal(
    await dialog.getByText(/Copy this API key now/).count(),
    0,
    "plaintext banner must be cleared when revoke-all outcome is uncertain",
  );
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();

  // First manual Reload keys also fails -> unverified warning stays in place!
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog
    .getByText(/Couldn’t load API keys\. Check your connection/i)
    .waitFor();
  await dialog
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();

  // Second manual Reload keys succeeds -> warning clears and authoritative Active keys (0) / Revoked (6) displays!
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Active keys (0)").waitFor();
  await dialog.getByText("Revoked or expired keys (6)").waitFor();
  assert.equal(await dialog.locator('[role="alert"]').count(), 0);
});

test("Account password change recovers cleanly from a post-commit session save or response failure while preserving unsaved local edits, and password reset handles interrupted code retries", async (t) => {
  const smsMessages: string[] = [];
  const { origin, db, password, client, drainPasswordResets } = await fixture(
    t,
    {
      passwordReset: {
        readConfig: () => sampleSmsConfig,
        send: async (msg) => {
          smsMessages.push(msg);
        },
      },
    },
  );
  const editor = await client("editor");
  const itemId = randomUUID();
  await editor.call(`${editor.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId,
    baseVersion: "0",
    data: { parentId: null, body: "Initial synced note" },
  });
  const preKey = await editor.call(
    "/api-keys",
    {
      name: "Editor Active Key",
      scope: "read",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );

  const browser = await chromium.launch();
  const ctx1 = await browser.newContext();
  ctx1.setDefaultTimeout(10000);
  const p1 = await ctx1.newPage();
  const ctx2 = await browser.newContext();
  ctx2.setDefaultTimeout(10000);
  const p2 = await ctx2.newPage();
  const ctxReset = await browser.newContext();
  ctxReset.setDefaultTimeout(10000);
  const pReset = await ctxReset.newPage();
  const errors: string[] = [];
  for (const page of [p1, p2, pReset])
    page.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  // Sign in editor on p1 and p2
  for (const page of [p1, p2]) {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("editor");
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  }

  // 1. Create an unsaved local edit in IndexedDB on p1 and hold /commands so it stays queued locally during password change!
  await expandMobileSidebar(p1);
  await click(p1, "Initial synced note");
  let holdCommands = true;
  await p1.route("**/api/v1/workspaces/*/commands", async (route) => {
    if (holdCommands) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await p1
    .getByLabel("Text")
    .fill("Unsaved local draft survives post-commit session failure");
  await p1
    .getByRole("status")
    .filter({ hasText: /Saved on this device/ })
    .waitFor();

  // 2. Simulate PostgreSQL committing changeAccountPassword (updating password, deleting old sessions, revoking API keys),
  // followed by replacement session persistence failing (deleting the replacement session row and returning 500 without Set-Cookie)!
  const newEditorPass = "editor-post-commit-pass-2027!";
  await p1.route("**/api/v1/account/password", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    // Simulate SessionStore.set failure after changeAccountPassword committed: remove the replacement session row
    // and return HTTP 500 without delivering the new Set-Cookie header!
    await db.query("DELETE FROM session WHERE sess->>'accountId' = $1", [
      editor.actor,
    ]);
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ code: "server_error" }),
    });
  });

  await click(p1, "Account");
  const accDialog = p1.getByRole("dialog", { name: "Account & security" });
  await accDialog.getByText(/Active sessions/).waitFor();
  await accDialog.getByLabel("Current password").fill(password);
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill(newEditorPass);
  await accDialog.getByLabel("Confirm new password").fill(newEditorPass);
  await accDialog.getByLabel(/Also revoke all active API keys/).check();
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();

  // AccountModal probes /me (401), explains that the password change likely took effect and local edits are preserved, and offers Sign in again!
  await accDialog
    .getByText(/sign in with your new password first.*unsaved local edits/i)
    .waitFor();

  // Verify old session on p2 AND API key are immediately invalidated (401)!
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${preKey.token}` },
      })
    ).status,
    401,
  );
  await click(p2, "Sync");
  await p2.getByLabel("Password").waitFor();

  // Unblock /commands on p1, click Sign in again, authenticate with newEditorPass, and confirm the queued IndexedDB edit syncs!
  holdCommands = false;
  await p1.unroute("**/api/v1/workspaces/*/commands");
  await p1.unroute("**/api/v1/account/password");
  await accDialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .click();
  await p1.getByLabel("Username").fill("editor");
  await p1.getByLabel("Password").fill(newEditorPass);
  await click(p1, "Sign in");
  await load(p1);

  assert.equal(
    (
      await (
        await fetch(`${origin}/api/v1/workspaces/${editor.w}/items/${itemId}`, {
          headers: {
            cookie: (await ctx1.cookies())
              .map((c) => `${c.name}=${c.value}`)
              .join("; "),
          },
        })
      ).json()
    ).body,
    "Unsaved local draft survives post-commit session failure",
  );

  // 3. Password reset recovery preserves requestId-bound API-key revocation across pre-commit reload & retry,
  // clears revocation when manually changing requestId or clicking Start over, and handles post-commit interrupted code retries!
  const viewerClient = await client("viewer");
  const viewerKeyToRevoke = await viewerClient.call(
    "/api-keys",
    {
      name: "Viewer Compromised Key",
      scope: "read",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${viewerKeyToRevoke.token}` },
      })
    ).status,
    200,
  );

  await pReset.setViewportSize({ width: 390, height: 840 });
  await pReset.goto(origin + "/login");
  await click(pReset, "Forgot password?");
  await pReset.getByLabel("Username").fill("viewer");
  await click(pReset, "Request reset code");
  await pReset.getByLabel("Reset code").waitFor();
  await drainPasswordResets();
  const viewerCode = /^Code: ([0-9a-f]{32})$/m.exec(smsMessages[0])![1];

  const viewerResetPass = "viewer-reset-committed-2027!";
  let resetAttemptPhase: "pre-commit-drop" | "post-commit-drop" | "live" =
    "pre-commit-drop";
  await pReset.route("**/api/v1/password-reset/complete", async (route) => {
    if (resetAttemptPhase === "pre-commit-drop") {
      resetAttemptPhase = "post-commit-drop";
      // Drop BEFORE forwarding to the server so the transaction never commits!
      await route.abort("connectionreset");
      return;
    }
    if (resetAttemptPhase === "post-commit-drop") {
      resetAttemptPhase = "live";
      const committed = await route.fetch();
      assert.equal(committed.status(), 200);
      await route.abort("connectionreset");
      return;
    }
    await route.continue();
  });

  await pReset.getByLabel("Reset code").fill(viewerCode);
  await pReset
    .getByLabel("New password", { exact: true })
    .fill(viewerResetPass);
  await pReset.getByLabel("Confirm new password").fill(viewerResetPass);
  await pReset.getByLabel("Also revoke all active API keys").check();
  const viewerRequestId = await pReset
    .getByLabel("Request reference")
    .inputValue();
  assert.ok(viewerRequestId);
  await click(pReset, "Reset password");

  await pReset
    .getByText(
      /password-reset response was interrupted—your new password may already be saved/i,
    )
    .waitFor();
  // Because the first interruption occurred BEFORE commit, viewerKeyToRevoke is still active right now.
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${viewerKeyToRevoke.token}` },
      })
    ).status,
    200,
  );

  // Reload the page completely after the pre-commit interruption and return to Forgot password? ->
  // verify BOTH requestId AND the "Also revoke all active API keys" choice survive reload without storing secrets!
  await pReset.reload();
  await click(pReset, "Forgot password?");
  assert.equal(
    await pReset.getByLabel("Request reference").inputValue(),
    viewerRequestId,
  );
  assert.equal(
    await pReset.getByLabel("Also revoke all active API keys").isChecked(),
    true,
    "pre-commit reload must preserve the user's requestId-bound API key revocation choice",
  );

  // Verify only non-secret public requestId markers are persisted in sessionStorage (never passwords or reset codes).
  const storedSessionEntries = await pReset.evaluate(() =>
    Object.entries(sessionStorage),
  );
  const storedDump = JSON.stringify(storedSessionEntries);
  assert.equal(storedDump.includes(viewerCode), false);
  assert.equal(storedDump.includes(viewerResetPass), false);

  // Manually replacing Request reference clears the previous request's revocation checkbox & ambiguity!
  await pReset
    .getByLabel("Request reference")
    .fill("00000000-0000-4000-8000-000000000099");
  assert.equal(
    await pReset.getByLabel("Also revoke all active API keys").isChecked(),
    false,
    "manually editing Request reference to another request must clear the previous revocation choice",
  );
  // Restore viewerRequestId and re-enable revocation, then submit retry (which commits on server + drops response)!
  await pReset.getByLabel("Request reference").fill(viewerRequestId);
  await pReset.getByLabel("Also revoke all active API keys").check();
  await pReset.getByLabel("Reset code").fill(viewerCode);
  await pReset
    .getByLabel("New password", { exact: true })
    .fill(viewerResetPass);
  await pReset.getByLabel("Confirm new password").fill(viewerResetPass);
  await click(pReset, "Reset password");

  await pReset
    .getByText(
      /password-reset response was interrupted—your new password may already be saved/i,
    )
    .waitFor();
  // The retry committed with revokeApiKeys: true -> viewerKeyToRevoke is immediately revoked (401)!
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${viewerKeyToRevoke.token}` },
      })
    ).status,
    401,
  );

  // Follow the recommended sign-in flow, encounter an unsuccessful sign-in (mistyped password), and return to recovery!
  await click(pReset, "Back to sign in");
  await pReset.getByLabel("Username").fill("viewer");
  await pReset.getByLabel("Password").fill("mistyped-new-password");
  await click(pReset, "Sign in");
  await pReset
    .getByText("Couldn’t sign in. Check your username and password.")
    .waitFor();

  await click(pReset, "Forgot password?");
  assert.equal(
    await pReset.getByLabel("Request reference").inputValue(),
    viewerRequestId,
  );
  await pReset.getByLabel("Reset code").fill(viewerCode);
  await pReset
    .getByLabel("New password", { exact: true })
    .fill(viewerResetPass);
  await pReset.getByLabel("Confirm new password").fill(viewerResetPass);
  await click(pReset, "Reset password");
  await pReset
    .getByText(
      /Because the previous response was interrupted, your new password may already be active—try signing in with your new password/i,
    )
    .waitFor();

  // Reload the page completely and confirm interrupted-reset ambiguity still survives for viewerRequestId!
  await pReset.reload();
  await click(pReset, "Forgot password?");
  assert.equal(
    await pReset.getByLabel("Request reference").inputValue(),
    viewerRequestId,
  );
  await pReset.getByLabel("Reset code").fill(viewerCode);
  await pReset
    .getByLabel("New password", { exact: true })
    .fill(viewerResetPass);
  await pReset.getByLabel("Confirm new password").fill(viewerResetPass);
  await click(pReset, "Reset password");
  await pReset
    .getByText(
      /Because the previous response was interrupted, your new password may already be active—try signing in with your new password/i,
    )
    .waitFor();

  // Re-check revocation toggle, click Start over, and start a different recovery request ->
  // verify both the optional revocation choice and the previous request's ambiguity are cleared!
  await pReset.getByLabel("Also revoke all active API keys").check();
  await click(pReset, "Start over");
  await pReset.getByLabel("Username").fill("editor");
  await click(pReset, "Request reset code");
  await pReset.getByLabel("Reset code").waitFor();
  assert.equal(
    await pReset.getByLabel("Also revoke all active API keys").isChecked(),
    false,
    "starting over into a different recovery request must reset revokeKeysOnReset",
  );
  await pReset.getByLabel("Reset code").fill("0".repeat(32));
  await pReset
    .getByLabel("New password", { exact: true })
    .fill("another-valid-pass-2027!");
  await pReset
    .getByLabel("Confirm new password")
    .fill("another-valid-pass-2027!");
  await click(pReset, "Reset password");
  await pReset
    .getByText("That reset code is invalid or has expired.")
    .waitFor();
  assert.equal(
    await pReset
      .getByText(/Because the previous response was interrupted/i)
      .count(),
    0,
  );

  // Switch to Sign in and sign in with viewerResetPass (clearing sessionStorage recovery state)!
  await click(pReset, "Back to sign in");
  await pReset.getByLabel("Username").fill("viewer");
  await pReset.getByLabel("Password").fill(viewerResetPass);
  await click(pReset, "Sign in");
  await load(pReset);
  assert.equal(
    await pReset.evaluate(() =>
      sessionStorage.getItem("cms-password-reset-ambiguous"),
    ),
    null,
  );
  assert.equal(
    await pReset.evaluate(() =>
      sessionStorage.getItem("cms-password-reset-revoke-keys"),
    ),
    null,
  );
});

test("expired API key rows and rotation confirmation clearly distinguish workspace, all-workspaces, subtree ID, and renewed TTL grants across identically named credentials", async (t) => {
  const { origin, db, password, client } = await fixture(t);
  const paul = await client("paul");
  const publishingId = randomUUID(),
    deployA = randomUUID(),
    deployB = randomUUID(),
    laterOpsId = randomUUID();

  await paul.call("/workspaces", { id: publishingId, name: "Publishing" });
  await paul.call(`/workspaces/${publishingId}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: deployA,
        baseVersion: "0",
        data: { parentId: null, body: "Deploy Branch" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: deployB,
        baseVersion: "0",
        data: { parentId: null, body: "Deploy Branch" },
      },
    ],
  });

  // Mint two identically named "Website backend" write keys with different scopes:
  // 1) Restricted to Publishing -> deployA subtree (30 days)
  // 2) Unrestricted allWorkspaces: true (30 days)
  const scopedCreated = await paul.call(
    "/api-keys",
    {
      name: "Website backend",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [publishingId],
      rootItemId: deployA,
      expiresInDays: 30,
      currentPassword: password,
    },
    201,
  );
  const broadCreated = await paul.call(
    "/api-keys",
    {
      name: "Website backend",
      scope: "write",
      allWorkspaces: true,
      expiresInDays: 30,
      currentPassword: password,
    },
    201,
  );
  // Create a sensitive workspace AFTER broadCreated was minted, then expire both keys!
  await paul.call("/workspaces", { id: laterOpsId, name: "Confidential Ops" });
  await db.query(
    "UPDATE api_keys SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE account_id = $1",
    [paul.actor],
  );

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

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByText("Revoked or expired keys (2)").waitFor();
  await dialog.getByText("Revoked or expired keys (2)").click();

  const broadRow = dialog
    .locator(".key-row")
    .filter({ hasText: `${broadCreated.key.keyPrefix}…` });
  const scopedRow = dialog
    .locator(".key-row")
    .filter({ hasText: `${scopedCreated.key.keyPrefix}…` });

  // Both expired rows disclose their exact workspace / subtree scope before even opening Rotate!
  await broadRow.getByText(/Read & write · All workspaces/).waitFor();
  await scopedRow
    .getByText(
      new RegExp(
        `Read & write · Publishing · Subtree: Deploy Branch \\(${deployA.slice(0, 8)}\\)`,
      ),
    )
    .waitFor();

  // Opening Rotate on the broad key explicitly warns about all-workspaces access (including newly added workspaces) and ~30-day renewal!
  await broadRow.getByRole("button", { name: "Rotate", exact: true }).click();
  await broadRow
    .getByTestId("rotation-grant-summary")
    .filter({
      hasText:
        /Reactivating with: Read & write access to all workspaces in this account \(including any workspaces added since this key was issued\) · renewed for ~30 days/,
    })
    .waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );
  await broadRow.getByRole("button", { name: "Cancel", exact: true }).click();

  // Open Rotate on the Publishing subtree key, verify its exact workspace + subtree ID + ~30-day renewal summary, and reactivate ONLY that key!
  await scopedRow.getByRole("button", { name: "Rotate", exact: true }).click();
  await scopedRow
    .getByTestId("rotation-grant-summary")
    .filter({
      hasText: new RegExp(
        `Reactivating with: Read & write access to Publishing → subtree Deploy Branch \\(${deployA.slice(0, 8)}\\) · renewed for ~30 days`,
      ),
    })
    .waitFor();
  await scopedRow
    .getByLabel("Confirm password to rotate Website backend")
    .fill(password);
  await scopedRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();

  await dialog.getByText(/Copy this API key now/).waitFor();
  const reactivatedToken = await dialog
    .getByLabel("API key for Website backend")
    .inputValue();
  assert.match(reactivatedToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);

  // Reactivated credential accesses Publishing -> deployA, and has NO access to Confidential Ops!
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${publishingId}/snapshot`, {
        headers: { Authorization: `Bearer ${reactivatedToken}` },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${laterOpsId}/snapshot`, {
        headers: { Authorization: `Bearer ${reactivatedToken}` },
      })
    ).status,
    404,
  );
});

test("failed rotation on an archived subtree root preserves the displayed plaintext token and unrevoked credential across successful and failed refreshes until the root is restored", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const branchId = randomUUID();
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: branchId,
    baseVersion: "0",
    data: { parentId: null, body: "Rotatable Subtree" },
  });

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

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByLabel("Key name").fill("Live Subtree Key");
  await pick(dialog, "Permission", "write");
  await pick(dialog, "Subtree scope", branchId);
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByText(/Copy this API key now/).waitFor();
  const liveToken = await dialog
    .getByLabel("API key for Live Subtree Key")
    .inputValue();
  assert.match(liveToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);

  // Collaborator / another session archives branchId while the one-time plaintext banner is still displayed!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: branchId,
    baseVersion: "1",
    data: { archived: true },
  });

  // 1. Attempt rotation while follow-up GET /api-keys succeeds ->
  // returns 409 scope_unavailable, rolls back without revoking liveToken, and preserves the plaintext banner!
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Live Subtree Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /Can’t rotate this API key while its workspace or subtree is archived/i,
    )
    .waitFor();
  assert.equal(
    await dialog.getByLabel("API key for Live Subtree Key").inputValue(),
    liveToken,
    "rolled-back rotation on archived subtree must preserve the displayed plaintext token",
  );
  await dialog
    .getByText(new RegExp(`Subtree: unavailable \\(${branchId.slice(0, 8)}\\)`))
    .waitFor();
  const afterFirstFail = (await paul.call("/api-keys")) as {
    id: string;
    revokedAt: string | null;
  }[];
  assert.equal(afterFirstFail.length, 1);
  assert.equal(afterFirstFail[0].revokedAt, null);

  // 2. Attempt rotation again while follow-up GET /api-keys fails, then click Reload keys ->
  // plaintext banner and active unrevoked credential remain intact throughout!
  let failRefreshOnce = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failRefreshOnce && route.request().method() === "GET") {
      failRefreshOnce = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Live Subtree Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /Can’t rotate this API key while its workspace or subtree is archived/i,
    )
    .waitFor();
  assert.equal(
    await dialog.getByLabel("API key for Live Subtree Key").inputValue(),
    liveToken,
    "plaintext banner must remain preserved when post-rejection refresh fails",
  );
  await dialog.getByText("Last known keys (1)").waitFor();

  await p.unroute("**/api/v1/api-keys");
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Active keys (1)").waitFor();
  assert.equal(
    await dialog.getByLabel("API key for Live Subtree Key").inputValue(),
    liveToken,
    "Reload keys must retain the still-active unrevoked plaintext token banner",
  );
  assert.equal(
    ((await paul.call("/api-keys")) as { revokedAt: string | null }[])[0]
      .revokedAt,
    null,
  );

  // 3. Unarchive branchId -> verify liveToken immediately regains subtree access, then rotate cleanly into replacementToken!
  await paul.call(`${paul.path}/commands`, {
    op: "setArchived",
    mutationId: randomUUID(),
    itemId: branchId,
    baseVersion: "2",
    data: { archived: false },
  });
  assert.equal(
    (
      await fetch(`${origin}/api/v1${paul.path}/snapshot`, {
        headers: { Authorization: `Bearer ${liveToken}` },
      })
    ).status,
    200,
  );

  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Live Subtree Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      new RegExp(`Subtree: Rotatable Subtree \\(${branchId.slice(0, 8)}\\)`),
    )
    .first()
    .waitFor();
  const replacementToken = await dialog
    .getByLabel("API key for Live Subtree Key")
    .inputValue();
  assert.notEqual(replacementToken, liveToken);
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${liveToken}` },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1${paul.path}/snapshot`, {
        headers: { Authorization: `Bearer ${replacementToken}` },
      })
    ).status,
    200,
  );
});

test("API keys and Account & security modals block Close and Escape dismissal while security mutations are in flight, guard uncopied tokens, and disambiguate duplicate subtree labels", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const clientA = randomUUID(),
    clientB = randomUUID(),
    projA = randomUUID(),
    projB = randomUUID();

  await paul.call(`${paul.path}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: clientA,
        baseVersion: "0",
        data: { parentId: null, body: "Client A" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: projA,
        baseVersion: "0",
        data: { parentId: clientA, body: "Projects" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: clientB,
        baseVersion: "0",
        data: { parentId: null, body: "Client B" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: projB,
        baseVersion: "0",
        data: { parentId: clientB, body: "Projects" },
      },
    ],
  });

  const browser = await chromium.launch();
  const ctx1 = await browser.newContext();
  ctx1.setDefaultTimeout(10000);
  const p = await ctx1.newPage();
  const ctx2 = await browser.newContext();
  ctx2.setDefaultTimeout(10000);
  const p2 = await ctx2.newPage();
  const errors: string[] = [];
  for (const page of [p, p2])
    page.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  for (const page of [p, p2]) {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("paul");
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  }

  // --- 1. Duplicate subtree labels show short IDs in picker and full ancestor path + short ID in Effective grant ---
  await click(p, "API keys");
  const keyDialog = p.getByRole("dialog", { name: "API keys" });
  await pick(keyDialog, "Subtree scope", projB);
  const selectedOptText = await keyDialog
    .getByLabel("Subtree scope")
    .textContent();
  assert.match(
    selectedOptText ?? "",
    new RegExp(`Projects \\(${projB.slice(0, 8)}\\)`),
  );
  await keyDialog
    .getByTestId("grant-summary")
    .filter({
      hasText: new RegExp(
        `Personal → subtree “Client B / Projects” \\(${projB.slice(0, 8)}\\)`,
      ),
    })
    .waitFor();

  // --- 2. Delayed key creation blocks Close button and repeated Escape presses; uncopied token prompts before closing ---
  let releaseCreate!: () => void;
  let markCreateStarted!: () => void;
  const createStarted = new Promise<void>((r) => {
    markCreateStarted = r;
  });
  const createGate = new Promise<void>((r) => {
    releaseCreate = r;
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "POST") {
      markCreateStarted();
      await createGate;
    }
    await route.continue();
  });

  await keyDialog.getByLabel("Key name").fill("InFlight Guarded Key");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await createStarted;

  const closeKeyBtn = keyDialog.getByRole("button", {
    name: "Close",
    exact: true,
  });
  assert.equal(await closeKeyBtn.isDisabled(), true);
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  await keyDialog.waitFor({ state: "visible" });

  releaseCreate();
  await keyDialog.getByText(/Copy this API key now/).waitFor();
  const createdToken = await keyDialog
    .getByLabel("API key for InFlight Guarded Key")
    .inputValue();
  await p.unroute("**/api/v1/api-keys");

  // Dismissing confirm when uncopied keeps the dialog open with the token intact!
  p.once("dialog", (d) => void d.dismiss());
  await closeKeyBtn.click();
  await keyDialog.waitFor({ state: "visible" });
  assert.equal(
    await keyDialog.getByLabel("API key for InFlight Guarded Key").inputValue(),
    createdToken,
  );

  // --- 3. Delayed key rotation + failed post-rotation verification refresh blocks Close/Escape, retains token & recovery instructions, and Reload keys recovers ---
  let releaseRotate!: () => void;
  let markRotateStarted!: () => void;
  const rotateStarted = new Promise<void>((r) => {
    markRotateStarted = r;
  });
  const rotateGate = new Promise<void>((r) => {
    releaseRotate = r;
  });
  let failRotateRefresh = true;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 201);
    markRotateStarted();
    await rotateGate;
    await route.fulfill({ response: committed });
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failRotateRefresh && route.request().method() === "GET") {
      failRotateRefresh = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await keyDialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await keyDialog
    .getByLabel("Confirm password to rotate InFlight Guarded Key")
    .fill(password);
  await keyDialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await rotateStarted;

  assert.equal(await closeKeyBtn.isDisabled(), true);
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  await keyDialog.waitFor({ state: "visible" });

  releaseRotate();
  await keyDialog
    .getByText(
      /API key rotated—copy the replacement key above now\. The full key list couldn’t be reloaded/i,
    )
    .waitFor();
  const rotatedToken = await keyDialog
    .getByLabel("API key for InFlight Guarded Key")
    .inputValue();
  assert.notEqual(rotatedToken, createdToken);

  await p.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialog.locator('[role="alert"]').waitFor({ state: "hidden" });
  await keyDialog.getByText("Active keys (1)").waitFor();
  await keyDialog.getByText("Revoked or expired keys (1)").waitFor();

  // Dismissing Done confirm keeps the uncopied token banner intact; accepting Done clears it so Close needs no further prompt!
  p.once("dialog", (d) => void d.dismiss());
  await keyDialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal(
    await keyDialog.getByLabel("API key for InFlight Guarded Key").inputValue(),
    rotatedToken,
  );
  p.once("dialog", (d) => void d.accept());
  await keyDialog.getByRole("button", { name: "Done", exact: true }).click();
  await closeKeyBtn.click();
  await keyDialog.waitFor({ state: "hidden" });

  // --- 4. Delayed Sign out other sessions + failed verification refresh blocks Close/Escape, shows recovery guidance, and Reload sessions recovers ---
  p.on("dialog", (d) => void d.accept());
  await click(p, "Account");
  const accDialog = p.getByRole("dialog", { name: "Account & security" });
  await accDialog.getByText("Active sessions (3)").waitFor();

  let releaseRevokeOthers!: () => void;
  let markRevokeOthersStarted!: () => void;
  const revokeOthersStarted = new Promise<void>((r) => {
    markRevokeOthersStarted = r;
  });
  const revokeOthersGate = new Promise<void>((r) => {
    releaseRevokeOthers = r;
  });
  let failSessionsAfterRevokeOthers = true;
  await p.route("**/api/v1/sessions/revoke-others", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    markRevokeOthersStarted();
    await revokeOthersGate;
    await route.fulfill({ response: committed });
  });
  await p.route("**/api/v1/sessions", async (route) => {
    if (failSessionsAfterRevokeOthers && route.request().method() === "GET") {
      failSessionsAfterRevokeOthers = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await accDialog
    .getByRole("button", { name: "Sign out other sessions", exact: true })
    .click();
  await revokeOthersStarted;

  const closeAccBtn = accDialog.getByRole("button", {
    name: "Close",
    exact: true,
  });
  assert.equal(await closeAccBtn.isDisabled(), true);
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  await accDialog.waitFor({ state: "visible" });

  releaseRevokeOthers();
  await accDialog.getByText(/Signed out 2 other browser sessions\./).waitFor();
  await accDialog
    .getByText(
      /Couldn’t reload active sessions—click Reload sessions to verify the updated list\./,
    )
    .waitFor();

  await p.unrouteAll({ behavior: "ignoreErrors" });
  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accDialog.locator('[role="alert"]').waitFor({ state: "hidden" });
  await accDialog.getByText("Active sessions (1)").waitFor();

  // --- 5. Delayed password change + failed verification refresh blocks Close/Escape, shows recovery guidance, and Reload sessions recovers ---
  let releasePwChange!: () => void;
  let markPwChangeStarted!: () => void;
  const pwChangeStarted = new Promise<void>((r) => {
    markPwChangeStarted = r;
  });
  const pwChangeGate = new Promise<void>((r) => {
    releasePwChange = r;
  });
  let failSessionsAfterPw = true;
  await p.route("**/api/v1/account/password", async (route) => {
    const committed = await route.fetch();
    assert.equal(committed.status(), 200);
    markPwChangeStarted();
    await pwChangeGate;
    await route.fulfill({ response: committed });
  });
  await p.route("**/api/v1/sessions", async (route) => {
    if (failSessionsAfterPw && route.request().method() === "GET") {
      failSessionsAfterPw = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  const nextPass = "guarded-modal-pass-2027!";
  await accDialog.getByLabel("Current password").fill(password);
  await accDialog.getByLabel("New password", { exact: true }).fill(nextPass);
  await accDialog.getByLabel("Confirm new password").fill(nextPass);
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await pwChangeStarted;

  assert.equal(await closeAccBtn.isDisabled(), true);
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  await accDialog.waitFor({ state: "visible" });

  releasePwChange();
  await accDialog.getByText(/Password updated\./).waitFor();
  await accDialog
    .getByText(
      /Couldn’t reload active sessions—click Reload sessions to verify the updated list\./,
    )
    .waitFor();

  await p.unrouteAll({ behavior: "ignoreErrors" });
  await accDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accDialog.locator('[role="alert"]').waitFor({ state: "hidden" });
  await accDialog.getByText("Active sessions (1)").waitFor();
  await closeAccBtn.click();
  await accDialog.waitFor({ state: "hidden" });
});

test("uncopied plaintext tokens require confirmation before replacement by unrelated rotation or second creation, and post-issuance 401 refresh clears plaintext with accurate Sign in again recovery", async (t) => {
  const { origin, client, password } = await fixture(t);
  await client("paul");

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

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByText("No active API keys.").waitFor();

  // --- 1. Create Key A & copy it, then create Key B (uncopied) and attempt to rotate unrelated Key A ---
  await dialog.getByLabel("Key name").fill("Key Alpha");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Key Alpha").waitFor();
  // Mark Key Alpha copied via full-selection onCopy so creating Key Beta does not need a discard prompt.
  await dialog.getByLabel("API key for Key Alpha").focus();
  await dialog.getByLabel("API key for Key Alpha").dispatchEvent("copy");

  await dialog.getByLabel("Key name").fill("Key Beta");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Key Beta").waitFor();
  const betaToken = await dialog
    .getByLabel("API key for Key Beta")
    .inputValue();

  // Open Rotate on unrelated Key Alpha (the second active key row, since newest Key Beta is first) while Key Beta is uncopied!
  await dialog
    .getByRole("button", { name: "Rotate", exact: true })
    .nth(1)
    .click();
  await dialog
    .getByLabel("Confirm password to rotate Key Alpha")
    .fill(password);
  // Cancelling the discard prompt keeps Key Beta's uncopied token banner without rotating Key Alpha!
  p.once("dialog", (d) => void d.dismiss());
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  assert.equal(
    await dialog.getByLabel("API key for Key Beta").inputValue(),
    betaToken,
  );
  await dialog.getByText("Active keys (2)").waitFor();
  assert.equal(
    await dialog.getByText(/Revoked or expired keys/).count(),
    0,
    "cancelling unrelated key rotation must not send POST /rotate",
  );

  // Accepting the discard prompt when rotating unrelated Key Alpha encounters an interrupted 502 + failed 503 refresh
  // marks inventory unverified while preserving Key Beta's uncopied token until Reload keys verifies state!
  let failUnrelatedRotateOnce = true;
  let failUnrelatedRefreshOnce = true;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    if (failUnrelatedRotateOnce) {
      failUnrelatedRotateOnce = false;
      await route.fulfill({
        status: 502,
        contentType: "text/plain",
        body: "Bad Gateway",
      });
      return;
    }
    await route.continue();
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failUnrelatedRefreshOnce && route.request().method() === "GET") {
      failUnrelatedRefreshOnce = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  p.once("dialog", (d) => void d.accept());
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /The rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  assert.equal(
    await dialog.getByLabel("API key for Key Beta").inputValue(),
    betaToken,
    "interrupted rotation of unrelated Key Alpha must not erase Key Beta's still-active token",
  );
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog.getByText("Active keys (2)").waitFor();

  // Confirming unrelated Key Alpha rotation when healthy replaces Key Beta's token with Key Alpha's replacement!
  await dialog
    .getByRole("button", { name: "Rotate", exact: true })
    .nth(1)
    .click();
  await dialog
    .getByLabel("Confirm password to rotate Key Alpha")
    .fill(password);
  p.once("dialog", (d) => void d.accept());
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog.getByLabel("API key for Key Alpha").waitFor();
  await dialog.getByLabel("API key for Key Alpha").focus();
  await dialog.getByLabel("API key for Key Alpha").dispatchEvent("copy");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();

  // --- 2. Successful key creation followed by 401 on post-creation GET /api-keys ->
  // clears plaintext banner, avoids "copy it above now", directs Sign in again + rotate/revoke, and recovers after re-login! ---
  let failPostCreateAuth = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failPostCreateAuth && route.request().method() === "GET") {
      failPostCreateAuth = false;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });

  await dialog.getByLabel("Key name").fill("Session Lost Create Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();

  const createAlert = dialog.locator('[role="alert"]');
  await createAlert
    .filter({
      hasText:
        /API key "Session Lost Create Key" .* was created and remains active, but your session ended/i,
    })
    .waitFor();
  assert.doesNotMatch(
    await createAlert.innerText(),
    /copy it above now/i,
    "must never instruct user to copy a token banner that was cleared on 401",
  );
  assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
  await dialog
    .getByText("Active API keys aren’t available until you sign in again.")
    .waitFor();
  await p.unroute("**/api/v1/api-keys");

  await dialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .click();
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  // Reopen API keys -> verify "Session Lost Create Key" is active in recovered inventory, then test post-rotation 401 recovery too!
  await click(p, "API keys");
  await dialog.getByText("Active keys (3)").waitFor();
  await dialog.getByText("Session Lost Create Key", { exact: true }).waitFor();

  let failPostRotateAuth = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failPostRotateAuth && route.request().method() === "GET") {
      failPostRotateAuth = false;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });

  await dialog
    .getByRole("button", { name: "Rotate", exact: true })
    .first()
    .click();
  await dialog
    .getByLabel("Confirm password to rotate Session Lost Create Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();

  await dialog
    .locator('[role="alert"]')
    .filter({
      hasText:
        /API key "Session Lost Create Key" .* was rotated and the replacement remains active, but your session ended/i,
    })
    .waitFor();
  assert.doesNotMatch(
    await dialog.locator('[role="alert"]').innerText(),
    /copy the replacement key above now/i,
  );
  assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
  await p.unroute("**/api/v1/api-keys");

  await dialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .click();
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  await click(p, "API keys");
  await dialog.getByText("Active keys (3)").waitFor();
  await dialog.getByText("Revoked or expired keys (2)").waitFor();
});

test("subtree snapshot 401 and wrong_account clear active tokens, inventory, and scope controls even across delayed GET /api-keys responses, and partial or stale token copies keep discard confirmation armed", async (t) => {
  const { origin, client, password } = await fixture(t);
  const paul = await client("paul");
  const secondSpaceId = randomUUID();
  await paul.call("/workspaces", { id: secondSpaceId, name: "Operations" });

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

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByText("No active API keys.").waitFor();

  // --- 1. Partial manual copy, rejected Clipboard API write -> full manual copy, and delayed stale Clipboard API completion ---
  await dialog.getByLabel("Key name").fill("Copy Guard Key 1");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  const key1Input = dialog.getByLabel("API key for Copy Guard Key 1");
  await key1Input.waitFor();
  const token1 = await key1Input.inputValue();

  // Select only the 15-char prefix and dispatch `copy` -> must NOT disarm discard confirmation on Done, Close, or Escape!
  await key1Input.evaluate((el: HTMLInputElement) => {
    el.focus();
    el.setSelectionRange(0, 15);
    el.dispatchEvent(new Event("copy", { bubbles: true }));
  });
  let promptsFired = 0;
  p.once("dialog", (d) => {
    promptsFired += 1;
    void d.dismiss();
  });
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal(promptsFired, 1, "substring copy must still prompt on Done");

  p.once("dialog", (d) => {
    promptsFired += 1;
    void d.dismiss();
  });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(promptsFired, 2, "substring copy must still prompt on Close");

  p.once("dialog", (d) => {
    promptsFired += 1;
    void d.dismiss();
  });
  await p.keyboard.press("Escape");
  assert.equal(promptsFired, 3, "substring copy must still prompt on Escape");
  assert.equal(await key1Input.inputValue(), token1);

  // Simulate Clipboard API permission rejection, followed by complete manual selection + copy!
  await p.evaluate(
    `Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("Clipboard blocked")) } })`,
  );
  await dialog.getByRole("button", { name: "Copy key", exact: true }).click();
  await dialog.getByText("Select and copy the key manually.").waitFor();
  await key1Input.evaluate((el: HTMLInputElement) => {
    el.focus();
    el.setSelectionRange(0, el.value.length);
    el.dispatchEvent(new Event("copy", { bubbles: true }));
  });
  assert.equal(
    await dialog.getByText("Select and copy the key manually.").count(),
    0,
  );
  await dialog.getByRole("button", { name: "Copied", exact: true }).waitFor();

  // Now arm a delayed Clipboard API promise on Key 2, replace Key 2 with Key 3 BEFORE Key 2's clipboard write resolves,
  // and verify resolving Key 2's clipboard promise does NOT mark Key 3 as copied!
  await p.evaluate(
    `window.__resolveDelayedCopy = undefined; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => new Promise((resolve) => { window.__resolveDelayedCopy = resolve; }) } })`,
  );

  await dialog.getByLabel("Key name").fill("Copy Guard Key 2");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Copy Guard Key 2").waitFor();
  // Start async Copy key on Key 2 (remains pending until __resolveDelayedCopy is called).
  await dialog.getByRole("button", { name: "Copy key", exact: true }).click();

  await dialog.getByLabel("Key name").fill("Copy Guard Key 3");
  await dialog.getByLabel("Current password").fill(password);
  p.once("dialog", (d) => void d.accept());
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Copy Guard Key 3").waitFor();

  // Now resolve Key 2's delayed clipboard write AFTER Key 3 is displayed!
  await p.evaluate(
    `window.__resolveDelayedCopy && window.__resolveDelayedCopy()`,
  );
  await p.evaluate(() => new Promise((r) => setTimeout(r, 40)));
  // Key 3 must still show "Copy key" (NOT "Copied") and still prompt on Done!
  await dialog.getByRole("button", { name: "Copy key", exact: true }).waitFor();
  let key3DonePrompts = 0;
  p.once("dialog", (d) => {
    key3DonePrompts += 1;
    void d.dismiss();
  });
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  assert.equal(
    key3DonePrompts,
    1,
    "delayed clipboard completion for Key 2 must not disarm discard confirmation on Key 3",
  );

  // --- 2. Subtree GET /workspaces/:w/snapshot returning 401 while Key 3's token is visible AND a delayed 200 GET /api-keys arrives afterward ---
  let releaseDelayedInventory!: () => void;
  let markDelayedInventoryFetched!: () => void;
  const delayedInventoryFetched = new Promise<void>((r) => {
    markDelayedInventoryFetched = r;
  });
  const delayedInventoryGate = new Promise<void>((r) => {
    releaseDelayedInventory = r;
  });
  let holdNextInventoryGet = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (holdNextInventoryGet && route.request().method() === "GET") {
      holdNextInventoryGet = false;
      const liveRes = await route.fetch();
      const liveBody = await liveRes.text();
      markDelayedInventoryFetched();
      await delayedInventoryGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: liveBody,
      });
      return;
    }
    await route.continue();
  });

  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await delayedInventoryFetched;

  await p.route(
    `**/api/v1/workspaces/${secondSpaceId}/snapshot`,
    async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
    },
  );

  // Switch workspace selection from Personal to Operations to trigger subtree snapshot -> returns 401!
  await dialog.getByLabel(/Personal/).uncheck();
  await dialog.getByLabel(/Operations/).check();

  await dialog
    .getByText("Your session expired. Sign in again to manage API keys.")
    .waitFor();
  assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
  assert.equal(
    await dialog
      .getByText(/Grant access to the entire workspace without subtree/)
      .count(),
    0,
    "401 on subtree discovery must never offer the entire-workspace fallback",
  );
  assert.equal(
    await dialog.getByRole("heading", { name: "Create API key" }).count(),
    0,
    "401 must suppress key creation and scope controls",
  );
  assert.equal(await dialog.getByText("Active keys (3)").count(), 0);

  // Release the delayed 200 GET /api-keys response AFTER 401 -> must NOT repopulate inventory or hide Sign in again!
  releaseDelayedInventory();
  await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
  assert.equal(await dialog.getByText("Active keys (3)").count(), 0);
  await dialog
    .getByText("Active API keys aren’t available until you sign in again.")
    .waitFor();

  await p.unrouteAll({ behavior: "ignoreErrors" });
  await dialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .click();
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  // --- 3. Subtree GET /workspaces/:w/snapshot returning 403 wrong_account while a created token is visible ---
  await click(p, "API keys");
  await dialog.getByText("Active keys (3)").waitFor();
  await dialog.getByLabel("Key name").fill("Wrong Account Subtree Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Wrong Account Subtree Key").waitFor();

  await p.route(
    `**/api/v1/workspaces/${secondSpaceId}/snapshot`,
    async (route) => {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ code: "wrong_account" }),
      });
    },
  );
  await dialog.getByLabel(/Personal/).uncheck();
  await dialog.getByLabel(/Operations/).check();

  await dialog
    .getByText("This tab’s account changed. Reload and try again.")
    .waitFor();
  assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
  assert.equal(
    await dialog
      .getByText(/Grant access to the entire workspace without subtree/)
      .count(),
    0,
  );
  assert.equal(
    await dialog.getByRole("heading", { name: "Create API key" }).count(),
    0,
  );
  assert.equal(await dialog.getByText("Active keys (4)").count(), 0);
  await dialog
    .getByText(
      "This tab’s account changed. Reload or sign back in to the issuing account to view API keys.",
    )
    .waitFor();
  await dialog
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();
});

test("pre-commit interrupted same-key rotation restores the uncopied plaintext banner once active status is re-verified, and Account modal locks down completely on wrong_account across all loads, mutations, and delayed responses", async (t) => {
  const { origin, client, password } = await fixture(t);
  await client("paul");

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

  // --- 1. Pre-commit interrupted same-key rotation preserves/restores still-active uncopied token ---
  await click(p, "API keys");
  const keyDialog = p.getByRole("dialog", { name: "API keys" });
  await keyDialog.getByText("No active API keys.").waitFor();

  await keyDialog.getByLabel("Key name").fill("Recoverable Uncopied Key");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  const tokenInput = keyDialog.getByLabel(
    "API key for Recoverable Uncopied Key",
  );
  await tokenInput.waitFor();
  const originalToken = await tokenInput.inputValue();

  // 1a. Pre-commit network drop on POST /rotate followed by successful GET /api-keys -> restores originalToken!
  let abortRotatePreCommit1 = true;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    if (abortRotatePreCommit1) {
      abortRotatePreCommit1 = false;
      await route.abort("connectionreset");
      return;
    }
    await route.continue();
  });

  await keyDialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await keyDialog
    .getByLabel("Confirm password to rotate Recoverable Uncopied Key")
    .fill(password);
  await keyDialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await keyDialog
    .getByText(
      /The rotation response was interrupted, so Active keys were reloaded/i,
    )
    .waitFor();
  assert.equal(
    await tokenInput.inputValue(),
    originalToken,
    "pre-commit rotation drop + successful inventory reload must keep the still-active uncopied token available",
  );

  // 1b. Pre-commit network drop on POST /rotate + failed follow-up GET /api-keys ->
  // hides unverified token banner temporarily, then manual Reload keys restores originalToken!
  let abortRotatePreCommit2 = true;
  let failRefreshPreCommit2 = true;
  await p.unroute("**/api/v1/api-keys/*/rotate");
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    if (abortRotatePreCommit2) {
      abortRotatePreCommit2 = false;
      await route.abort("connectionreset");
      return;
    }
    await route.continue();
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (failRefreshPreCommit2 && route.request().method() === "GET") {
      failRefreshPreCommit2 = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  await keyDialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await keyDialog
    .getByLabel("Confirm password to rotate Recoverable Uncopied Key")
    .fill(password);
  await keyDialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await keyDialog
    .getByText(
      /The rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  assert.equal(
    await keyDialog.getByText(/Copy this API key now/).count(),
    0,
    "token banner must stay hidden while key status is unverified",
  );

  await p.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await tokenInput.waitFor();
  assert.equal(
    await tokenInput.inputValue(),
    originalToken,
    "manual Reload keys confirming original key is still active must restore its uncopied plaintext banner",
  );

  // 1c. Committed rotation replaces originalToken permanently; subsequent 401 clears all plaintext!
  await keyDialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await keyDialog
    .getByLabel("Confirm password to rotate Recoverable Uncopied Key")
    .fill(password);
  await keyDialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await keyDialog.getByText("Revoked or expired keys (1)").waitFor();
  const replacementToken = await tokenInput.inputValue();
  assert.notEqual(replacementToken, originalToken);

  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialog
    .getByText("Your session expired. Sign in again to manage API keys.")
    .waitFor();
  assert.equal(await keyDialog.getByText(/Copy this API key now/).count(), 0);
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await p.goto(origin);
  await load(p);

  // --- 2. AccountModal wrong_account across initial load, supplementary key load + delayed 200 /sessions, mutation, and post-mutation refresh ---
  const accDialog = p.getByRole("dialog", { name: "Account & security" });

  // 2a. Initial GET /sessions returns 403 wrong_account -> hides Change password form & stale "Signed in as paul", shows Reload page!
  await p.route("**/api/v1/sessions", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ code: "wrong_account" }),
    });
  });
  await click(p, "Account");
  await accDialog
    .getByText("This tab’s account changed. Reload and try again.")
    .waitFor();
  assert.equal(await accDialog.getByText(/Signed in as/).count(), 0);
  assert.equal(
    await accDialog.getByRole("heading", { name: "Change password" }).count(),
    0,
  );
  assert.equal(
    await accDialog
      .getByRole("button", { name: "Reload sessions", exact: true })
      .count(),
    0,
  );
  await accDialog
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await p.goto(origin);
  await load(p);

  // 2b. Supplementary GET /api-keys returns 403 wrong_account while initial GET /sessions is delayed ->
  // clears password inputs, hides controls, and delayed 200 GET /sessions arriving afterward cannot restore stale controls!
  let releaseDelayedAccSessions!: () => void;
  let markDelayedAccSessionsFetched!: () => void;
  const delayedAccSessionsFetched = new Promise<void>((r) => {
    markDelayedAccSessionsFetched = r;
  });
  const delayedAccSessionsGate = new Promise<void>((r) => {
    releaseDelayedAccSessions = r;
  });
  let delayAccSessionsOnce = true;
  await p.route("**/api/v1/sessions", async (route) => {
    if (delayAccSessionsOnce && route.request().method() === "GET") {
      delayAccSessionsOnce = false;
      const live = await route.fetch();
      const body = await live.text();
      markDelayedAccSessionsFetched();
      await delayedAccSessionsGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body,
      });
      return;
    }
    await route.continue();
  });
  let holdSuppKeysGate!: () => void;
  let markSuppKeysStarted!: () => void;
  const suppKeysStarted = new Promise<void>((r) => {
    markSuppKeysStarted = r;
  });
  const suppKeysGate = new Promise<void>((r) => {
    holdSuppKeysGate = r;
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    markSuppKeysStarted();
    await suppKeysGate;
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ code: "wrong_account" }),
    });
  });

  await click(p, "Account");
  await Promise.all([delayedAccSessionsFetched, suppKeysStarted]);
  await accDialog
    .getByLabel("Current password")
    .fill("typed-secret-before-mismatch");
  holdSuppKeysGate();

  await accDialog
    .getByText("This tab’s account changed. Reload and try again.")
    .waitFor();
  assert.equal(
    await accDialog.getByRole("heading", { name: "Change password" }).count(),
    0,
  );
  // Release delayed 200 GET /sessions AFTER wrong_account -> must NOT restore sessions or Change password form!
  releaseDelayedAccSessions();
  await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
  assert.equal(
    await accDialog.getByRole("heading", { name: "Change password" }).count(),
    0,
  );
  assert.equal(await accDialog.getByText("This browser").count(), 0);
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await p.goto(origin);
  await load(p);

  // 2c. Password mutation returning 403 wrong_account clears form, hides actions, and shows Reload page!
  await click(p, "Account");
  await accDialog.getByText(/Active sessions/).waitFor();
  await p.route("**/api/v1/account/password", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ code: "wrong_account" }),
    });
  });
  await accDialog.getByLabel("Current password").fill(password);
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill("valid-new-pass-2027!");
  await accDialog
    .getByLabel("Confirm new password")
    .fill("valid-new-pass-2027!");
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await accDialog
    .getByText("This tab’s account changed. Reload and try again.")
    .waitFor();
  assert.equal(await accDialog.getByText(/Signed in as/).count(), 0);
  assert.equal(
    await accDialog.getByRole("heading", { name: "Change password" }).count(),
    0,
  );
  await accDialog
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await p.goto(origin);
  await load(p);

  // 2d. Successful session mutation (Sign out other sessions) followed by 403 wrong_account on post-mutation GET /sessions refresh!
  const ctxOther = await browser.newContext();
  const pOther = await ctxOther.newPage();
  t.after(() => ctxOther.close());
  await pOther.goto(origin + "/login");
  await pOther.getByLabel("Username").fill("paul");
  await pOther.getByLabel("Password").fill(password);
  await click(pOther, "Sign in");
  await load(pOther);

  await click(p, "Account");
  await accDialog.getByText("Active sessions (3)").waitFor();
  let failPostRevokeWrongAcct = true;
  await p.route("**/api/v1/sessions", async (route) => {
    if (failPostRevokeWrongAcct && route.request().method() === "GET") {
      failPostRevokeWrongAcct = false;
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ code: "wrong_account" }),
      });
      return;
    }
    await route.continue();
  });
  p.once("dialog", (d) => void d.accept());
  await accDialog
    .getByRole("button", { name: "Sign out other sessions", exact: true })
    .click();
  await accDialog
    .getByText(
      /Signed out other browser sessions, but your session ended or this tab’s account changed/i,
    )
    .waitFor();
  assert.doesNotMatch(
    await accDialog.locator('[role="alert"]').innerText(),
    /click Reload sessions/i,
  );
  assert.equal(
    await accDialog.getByRole("heading", { name: "Change password" }).count(),
    0,
  );
  await accDialog
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();
});

test("delayed 201 key creation and rotation responses arriving after subtree 401 or wrong_account never republish plaintext tokens, curl snippets, or stale inventory actions across failed or successful refreshes", async (t) => {
  const { origin, client, password } = await fixture(t);
  const paul = await client("paul");
  const secondSpaceId = randomUUID();
  await paul.call("/workspaces", { id: secondSpaceId, name: "Operations" });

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

  const dialog = p.getByRole("dialog", { name: "API keys" });

  async function assertNoSensitiveStateOrControls(
    mode: "401" | "wrong_account",
  ) {
    if (mode === "401") {
      await dialog
        .getByRole("button", { name: "Sign in again", exact: true })
        .waitFor();
    } else {
      await dialog
        .getByRole("button", { name: "Reload page", exact: true })
        .waitFor();
    }
    assert.equal(await dialog.locator("input.key-secret").count(), 0);
    assert.equal(await dialog.locator("pre.key-snippet").count(), 0);
    assert.equal(await dialog.getByText(/Copy this API key now/).count(), 0);
    assert.equal(
      await dialog.getByRole("heading", { name: "Create API key" }).count(),
      0,
    );
    assert.equal(
      await dialog
        .getByRole("button", { name: "Reload keys", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await dialog
        .getByRole("button", { name: "Revoke all API keys", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await dialog.getByRole("button", { name: "Rotate", exact: true }).count(),
      0,
    );
    assert.equal(
      await dialog.getByRole("button", { name: "Revoke", exact: true }).count(),
      0,
    );
  }

  // --- 1. Delayed 201 key creation racing concurrent subtree 401 (with 503 GET /api-keys) AND wrong_account (with 200 GET /api-keys) ---
  for (const [idx, permutation] of [
    { authStatus: 401, authCode: "unauthenticated", refreshFails: true },
    { authStatus: 403, authCode: "wrong_account", refreshFails: false },
  ].entries()) {
    await click(p, "API keys");
    await dialog.getByRole("heading", { name: "Create API key" }).waitFor();
    await dialog.getByLabel("All workspaces in this account").check();

    let releaseCreate!: () => void;
    let markCreateCommitted!: () => void;
    const createCommitted = new Promise<void>((r) => {
      markCreateCommitted = r;
    });
    const createGate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    await p.route("**/api/v1/api-keys", async (route) => {
      if (route.request().method() === "POST") {
        const committed = await route.fetch();
        assert.equal(committed.status(), 201);
        markCreateCommitted();
        await createGate;
        await route.fulfill({ response: committed });
        return;
      }
      if (permutation.refreshFails && route.request().method() === "GET") {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.continue();
    });

    await p.route(`**/api/v1${paul.path}/snapshot`, async (route) => {
      await route.fulfill({
        status: permutation.authStatus,
        contentType: "application/json",
        body: JSON.stringify({ code: permutation.authCode }),
      });
    });

    await dialog.getByLabel("Key name").fill(`Delayed Create ${idx + 1}`);
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await createCommitted;

    // Unchecking All workspaces selects single workspace Personal and triggers subtree GET W/snapshot -> auth loss!
    await dialog.getByLabel("All workspaces in this account").uncheck();
    await assertNoSensitiveStateOrControls(
      permutation.authStatus === 401 ? "401" : "wrong_account",
    );

    // Release delayed 201 POST /api-keys response AFTER auth loss!
    releaseCreate();
    await dialog
      .getByText(
        new RegExp(
          `API key "Delayed Create ${idx + 1}".*was created and remains active, but your session ended or changed accounts`,
        ),
      )
      .waitFor();
    await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
    await assertNoSensitiveStateOrControls(
      permutation.authStatus === 401 ? "401" : "wrong_account",
    );

    await p.unrouteAll({ behavior: "ignoreErrors" });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    await p.goto(origin);
    await load(p);
  }

  // --- 2. Delayed 201 key rotation racing concurrent subtree 401 (with 503 GET /api-keys) AND wrong_account (with 200 GET /api-keys) ---
  for (const [idx, permutation] of [
    { authStatus: 401, authCode: "unauthenticated", refreshFails: true },
    { authStatus: 403, authCode: "wrong_account", refreshFails: false },
  ].entries()) {
    const targetName = `Delayed Create ${idx + 1}`;
    let releaseSubtree!: () => void;
    let markSubtreeStarted!: () => void;
    const subtreeStarted = new Promise<void>((r) => {
      markSubtreeStarted = r;
    });
    const subtreeGate = new Promise<void>((r) => {
      releaseSubtree = r;
    });
    await p.route(`**/api/v1${paul.path}/snapshot`, async (route) => {
      markSubtreeStarted();
      await subtreeGate;
      await route.fulfill({
        status: permutation.authStatus,
        contentType: "application/json",
        body: JSON.stringify({ code: permutation.authCode }),
      });
    });

    await click(p, "API keys");
    await subtreeStarted;
    const targetRow = dialog
      .locator(".key-row")
      .filter({ hasText: targetName });
    await targetRow.waitFor();

    let releaseRotate!: () => void;
    let markRotateCommitted!: () => void;
    const rotateCommitted = new Promise<void>((r) => {
      markRotateCommitted = r;
    });
    const rotateGate = new Promise<void>((r) => {
      releaseRotate = r;
    });
    await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
      const committed = await route.fetch();
      assert.equal(committed.status(), 201);
      markRotateCommitted();
      await rotateGate;
      await route.fulfill({ response: committed });
    });
    if (permutation.refreshFails) {
      await p.route("**/api/v1/api-keys", async (route) => {
        if (route.request().method() === "GET") {
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ code: "unavailable" }),
          });
          return;
        }
        await route.continue();
      });
    }

    await targetRow
      .getByRole("button", { name: "Rotate", exact: true })
      .click();
    await targetRow
      .getByLabel(`Confirm password to rotate ${targetName}`)
      .fill(password);
    await targetRow
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .click();
    await rotateCommitted;

    // Concurrent subtree request fails with 401 or wrong_account while rotation response is still in flight!
    releaseSubtree();
    await assertNoSensitiveStateOrControls(
      permutation.authStatus === 401 ? "401" : "wrong_account",
    );

    // Release delayed 201 rotation response -> must NEVER republish replacement token, curl snippet, or key controls!
    releaseRotate();
    await dialog
      .getByText(
        new RegExp(
          `API key "${targetName}".*was rotated and the replacement remains active, but your session ended or changed accounts`,
        ),
      )
      .waitFor();
    await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
    await assertNoSensitiveStateOrControls(
      permutation.authStatus === 401 ? "401" : "wrong_account",
    );

    await p.unrouteAll({ behavior: "ignoreErrors" });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    await p.goto(origin);
    await load(p);
  }

  // --- 3. Suspended uncopied token (after failed pre-commit rotation + failed 503 refresh) stays permanently cleared once a retry encounters 401 ---
  await click(p, "API keys");
  await dialog.getByLabel("Subtree scope").waitFor();
  await dialog.getByLabel("Key name").fill("Suspended Auth-Loss Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog.getByLabel("API key for Suspended Auth-Loss Key").waitFor();

  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    await route.abort("connectionreset");
  });
  let nextRefreshMode: "503" | "401" | "200" = "503";
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET") {
      if (nextRefreshMode === "503") {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      if (nextRefreshMode === "401") {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ code: "unauthenticated" }),
        });
        return;
      }
    }
    await route.continue();
  });

  const suspRow = dialog
    .locator(".key-row")
    .filter({ hasText: "Suspended Auth-Loss Key" });
  await suspRow.getByRole("button", { name: "Rotate", exact: true }).click();
  await suspRow
    .getByLabel("Confirm password to rotate Suspended Auth-Loss Key")
    .fill(password);
  await suspRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /The rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  assert.equal(await dialog.locator("input.key-secret").count(), 0);

  // Retry via Reload keys encounters 401 -> permanently wipes suspended token; closing requires NO discard confirmation!
  nextRefreshMode = "401";
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await assertNoSensitiveStateOrControls("401");
  nextRefreshMode = "200";
  await p.evaluate(() => new Promise((r) => setTimeout(r, 60)));
  await assertNoSensitiveStateOrControls("401");

  let discardPrompts = 0;
  p.on("dialog", (d) => {
    discardPrompts += 1;
    void d.accept();
  });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(discardPrompts, 0);
});

test("background workspace membership promotions never silently widen a subtree creation grant, and multi-workspace rotation discloses inaccessible mappings and binds confirmation to the reviewed workspace allowlist", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");

  const spaceA = randomUUID(),
    spaceB = randomUUID(),
    allowedSubtreeId = randomUUID(),
    privateSiblingId = randomUUID();
  await paul.call("/workspaces", { id: spaceA, name: "Publishing Alpha" });
  await paul.call("/workspaces", { id: spaceB, name: "Confidential Beta" });
  await paul.call(`/workspaces/${spaceA}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: allowedSubtreeId,
        baseVersion: "0",
        data: { parentId: null, body: "Allowed Docs Subtree" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: privateSiblingId,
        baseVersion: "0",
        data: { parentId: null, body: "Restricted Sibling Branch" },
      },
    ],
  });

  // editor starts as editor in Publishing Alpha and viewer-only in Confidential Beta!
  await paul.call(
    `/workspaces/${spaceA}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );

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
  await p.getByLabel("Username").fill("editor");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  // --- PART 1: Live membership promotion during open key-creation form preserves subtree restriction & requires explicit scope review ---
  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByText("No active API keys.").waitFor();

  // 1. Under Read only, select Publishing Alpha AND Confidential Beta (unchecking editor's Personal workspace).
  const workspacesGroup = dialog.getByRole("group", { name: "Workspaces" });
  await workspacesGroup.getByLabel(/Personal/).uncheck();
  await workspacesGroup.getByLabel(/Publishing Alpha/).check();
  await workspacesGroup.getByLabel(/Confidential Beta/).check();

  // 2. Switch to Read & write -> Confidential Beta is viewer-only, so Publishing Alpha is the single writable workspace!
  await pick(dialog, "Permission", "write");
  await pick(dialog, "Subtree scope", allowedSubtreeId);
  await dialog.getByLabel("Key name").fill("Scoped Alpha Writer");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByTestId("grant-summary")
    .filter({
      hasText: new RegExp(
        `Read & write access to Publishing Alpha → subtree “Allowed Docs Subtree” \\(${allowedSubtreeId.slice(0, 8)}\\)`,
      ),
    })
    .waitFor();

  // 3. Owner promotes editor to editor in Confidential Beta while modal stays open; trigger focus sync (/me)!
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const meRefreshed = p.waitForResponse(
    (res) =>
      res.url().endsWith("/api/v1/me") &&
      res.request().method() === "GET" &&
      res.status() === 200,
  );
  await p.evaluate(() => window.dispatchEvent(new Event("focus")));
  await meRefreshed;

  // Scope review notice appears, password is cleared, Confidential Beta appears UNCHECKED, and Publishing Alpha's subtree stays intact!
  await dialog.getByTestId("scope-review-notice").waitFor();
  assert.equal(
    await dialog.getByLabel("Current password").inputValue(),
    "",
    "background membership change must clear populated confirmation password",
  );
  assert.equal(
    await workspacesGroup
      .getByLabel(/Confidential Beta \(editor\)/)
      .isChecked(),
    false,
    "newly writable workspace must NOT auto-select and widen the reviewed grant",
  );
  assert.equal(
    await workspacesGroup.getByLabel(/Publishing Alpha \(editor\)/).isChecked(),
    true,
  );
  assert.equal(
    await dialog.getByLabel("Subtree scope").getAttribute("value"),
    allowedSubtreeId,
  );
  await dialog
    .getByTestId("grant-summary")
    .filter({
      hasText: new RegExp(
        `Read & write access to Publishing Alpha → subtree “Allowed Docs Subtree” \\(${allowedSubtreeId.slice(0, 8)}\\)`,
      ),
    })
    .waitFor();

  // Attempting to submit before completing scope review is blocked!
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByText(/Review and confirm the workspace and subtree scope above/i)
    .waitFor();

  // Confirm reviewed scope, re-enter password, and verify actual POST /api/v1/api-keys payload + issued key boundaries!
  let capturedCreateBody: Record<string, unknown> | undefined;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "POST") {
      capturedCreateBody = JSON.parse(route.request().postData() ?? "{}");
    }
    await route.continue();
  });
  await dialog
    .getByRole("button", { name: "Confirm reviewed scope", exact: true })
    .click();
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  const createdSubtreeToken = await dialog
    .getByLabel("API key for Scoped Alpha Writer")
    .inputValue();
  await p.unroute("**/api/v1/api-keys");

  assert.deepEqual(capturedCreateBody?.workspaceIds, [spaceA]);
  assert.equal(capturedCreateBody?.rootItemId, allowedSubtreeId);
  assert.match(createdSubtreeToken, /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);

  // Issued credential can access ONLY allowedSubtreeId in spaceA, and returns 404 on spaceB!
  const alphaSnapRes = await fetch(
    `${origin}/api/v1/workspaces/${spaceA}/snapshot`,
    {
      headers: { Authorization: `Bearer ${createdSubtreeToken}` },
    },
  );
  assert.equal(alphaSnapRes.status, 200);
  const alphaSnap = (await alphaSnapRes.json()) as {
    items: { id: string }[];
  };
  assert.deepEqual(
    alphaSnap.items.map((i) => i.id),
    [allowedSubtreeId],
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${spaceB}/snapshot`, {
        headers: { Authorization: `Bearer ${createdSubtreeToken}` },
      })
    ).status,
    404,
  );

  p.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  // --- PART 2: Multi-workspace rotation across inaccessible workspace, background access restoration, and complete refreshed confirmation ---
  const activeMulti = (await editor.call(
    "/api-keys",
    {
      name: "Active Multi Pipeline",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [spaceA, spaceB],
      expiresInDays: 30,
      currentPassword: password,
    },
    201,
  )) as { key: { id: string }; token: string };
  const expiredMulti = (await editor.call(
    "/api-keys",
    {
      name: "Expired Multi Pipeline",
      scope: "write",
      allWorkspaces: false,
      workspaceIds: [spaceA, spaceB],
      expiresInDays: 30,
      currentPassword: password,
    },
    201,
  )) as { key: { id: string }; token: string };
  await db.query(
    `UPDATE api_keys
     SET created_at = now() - interval '31 days',
         expires_at = now() - interval '1 day'
     WHERE id = $1`,
    [expiredMulti.key.id],
  );

  // Open API keys while BOTH workspaces are accessible, then remove editor from Confidential Beta!
  await click(p, "API keys");
  const activeMultiRow = dialog
    .locator(".key-row")
    .filter({ hasText: "Active Multi Pipeline" });
  await activeMultiRow
    .getByText(/Publishing Alpha, Confidential Beta/)
    .waitFor();

  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    undefined,
    200,
    "DELETE",
  );

  // Scenario 1: One original workspace remains inaccessible -> rotation fails with 409 scope_unavailable WITHOUT revoking original key!
  await activeMultiRow
    .getByRole("button", { name: "Rotate", exact: true })
    .click();
  await activeMultiRow
    .getByLabel("Confirm password to rotate Active Multi Pipeline")
    .fill(password);
  await activeMultiRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /Can’t rotate this API key while its workspace or subtree is archived or inaccessible/i,
    )
    .waitFor();
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${spaceA}/snapshot`, {
        headers: { Authorization: `Bearer ${activeMulti.token}` },
      })
    ).status,
    200,
    "failed rotation while one workspace is inaccessible must preserve the original active key",
  );

  // GET /api-keys omits Confidential Beta's name and ID while disclosing `inaccessibleWorkspaces: 1`!
  const listedWithHidden = (await editor.call("/api-keys")) as {
    id: string;
    workspaces: { id: string; name: string }[];
    inaccessibleWorkspaces: number;
    revokedAt: string | null;
  }[];
  for (const targetId of [activeMulti.key.id, expiredMulti.key.id]) {
    const entry = listedWithHidden.find((k) => k.id === targetId)!;
    assert.equal(entry.revokedAt, null);
    assert.equal(entry.inaccessibleWorkspaces, 1);
    assert.deepEqual(entry.workspaces, [
      { id: spaceA, name: "Publishing Alpha" },
    ]);
  }
  assert.doesNotMatch(JSON.stringify(listedWithHidden), /Confidential Beta/);
  assert.doesNotMatch(JSON.stringify(listedWithHidden), new RegExp(spaceB));

  // Open Revoked or expired keys -> Expired Multi Pipeline explicitly discloses `+ 1 inaccessible workspace` and blocks Confirm rotate!
  await dialog.locator("summary").click();
  const expiredMultiRow = dialog
    .locator(".key-row")
    .filter({ hasText: "Expired Multi Pipeline" });
  await expiredMultiRow
    .getByText(/Publishing Alpha \+ 1 inaccessible workspace/)
    .waitFor();
  await expiredMultiRow
    .getByRole("button", { name: "Rotate", exact: true })
    .click();
  await expiredMultiRow
    .getByTestId("incomplete-rotation-grant")
    .filter({
      hasText: /also includes 1 workspace you couldn’t access/,
    })
    .waitFor();
  assert.equal(
    await expiredMultiRow
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .count(),
    0,
  );

  // Scenario 2: Access is restored AFTER the incomplete confirmation was rendered ->
  // stale confirmation cannot issue a replacement with undisclosed access (blocked in UI AND rejected 409 scope_changed on server)!
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  assert.equal(
    await expiredMultiRow
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .count(),
    0,
    "restoring membership in background must still require reloading and reviewing the complete grant",
  );
  const staleRotateAttempt = await editor.call(
    `/api-keys/${expiredMulti.key.id}/rotate`,
    {
      currentPassword: password,
      expectedScope: "write",
      expectedAllWorkspaces: false,
      expectedWorkspaceIds: [spaceA],
      expectedRootItemId: null,
    },
    409,
  );
  assert.equal(staleRotateAttempt.code, "scope_changed");
  assert.equal(
    (
      (await editor.call("/api-keys")) as {
        id: string;
        revokedAt: string | null;
      }[]
    ).find((k) => k.id === expiredMulti.key.id)?.revokedAt,
    null,
    "409 scope_changed must not revoke the existing key",
  );

  // Scenario 3: Refresh complete grant and explicitly confirm -> rotation succeeds ONCE with exact [spaceA, spaceB] scope!
  let capturedRotateBody: Record<string, unknown> | undefined;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    capturedRotateBody = JSON.parse(route.request().postData() ?? "{}");
    await route.continue();
  });
  await expiredMultiRow
    .getByRole("button", {
      name: "Reload keys to review grant",
      exact: true,
    })
    .click();
  await expiredMultiRow
    .getByTestId("rotation-grant-summary")
    .filter({
      hasText:
        /Reactivating with: Read & write access to Publishing Alpha, Confidential Beta · renewed for ~30 days/,
    })
    .waitFor();
  await expiredMultiRow
    .getByLabel("Confirm password to rotate Expired Multi Pipeline")
    .fill(password);
  await expiredMultiRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();

  const renewedToken = await dialog
    .getByLabel("API key for Expired Multi Pipeline")
    .inputValue();
  await p.unroute("**/api/v1/api-keys/*/rotate");

  assert.deepEqual(
    ((capturedRotateBody?.expectedWorkspaceIds as string[]) ?? []).sort(),
    [spaceA, spaceB].sort(),
  );
  assert.match(renewedToken, /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);

  // Retrying rotation on the already-rotated key returns 409 key_already_revoked, and renewedToken accesses spaceA & spaceB ONLY!
  const secondRotate = await editor.call(
    `/api-keys/${expiredMulti.key.id}/rotate`,
    { currentPassword: password },
    409,
  );
  assert.equal(secondRotate.code, "key_already_revoked");
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${spaceA}/snapshot`, {
        headers: { Authorization: `Bearer ${renewedToken}` },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${spaceB}/snapshot`, {
        headers: { Authorization: `Bearer ${renewedToken}` },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/workspaces/${editor.w}/snapshot`, {
        headers: { Authorization: `Bearer ${renewedToken}` },
      })
    ).status,
    404,
  );
});

test("delayed key-creation responses preserve newer subtree drafts and background scope-review requirements, and browser session rotation keeps Sync signed in across obsolete 401 sync responses with exact-once queued edit recovery", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");

  const spaceA = randomUUID(),
    spaceB = randomUUID(),
    subtreeA = randomUUID(),
    subtreeB = randomUUID(),
    noteId = randomUUID();
  await paul.call("/workspaces", { id: spaceA, name: "Draft Guard Alpha" });
  await paul.call("/workspaces", { id: spaceB, name: "Draft Guard Beta" });
  await paul.call(`/workspaces/${spaceA}/commands/batch`, {
    batchId: randomUUID(),
    commands: [
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subtreeA,
        baseVersion: "0",
        data: { parentId: null, body: "Subtree Alpha" },
      },
      {
        op: "create",
        mutationId: randomUUID(),
        itemId: subtreeB,
        baseVersion: "0",
        data: { parentId: null, body: "Subtree Bravo" },
      },
    ],
  });
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: noteId,
    baseVersion: "0",
    data: { parentId: null, body: "Initial rotation sync note" },
  });

  await paul.call(
    `/workspaces/${spaceA}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );

  const browser = await chromium.launch();
  const ctxEditor = await browser.newContext();
  ctxEditor.setDefaultTimeout(10000);
  const pEditor = await ctxEditor.newPage();
  const ctxPaul1 = await browser.newContext();
  ctxPaul1.setDefaultTimeout(10000);
  const pPaul1 = await ctxPaul1.newPage();
  const ctxPaul2 = await browser.newContext();
  ctxPaul2.setDefaultTimeout(10000);
  const pPaul2 = await ctxPaul2.newPage();
  const errors: string[] = [];
  for (const page of [pEditor, pPaul1, pPaul2])
    page.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  await pEditor.setViewportSize({ width: 390, height: 840 });
  await pEditor.goto(origin + "/login");
  await pEditor.getByLabel("Username").fill("editor");
  await pEditor.getByLabel("Password").fill(password);
  await click(pEditor, "Sign in");
  await load(pEditor);

  // --- PART 1 (R1): Delayed 201 creation response preserves newer subtree draft AND background scope-review requirement ---
  await click(pEditor, "API keys");
  const keyDialog = pEditor.getByRole("dialog", { name: "API keys" });
  await keyDialog.getByText("No active API keys.").waitFor();
  const wsGroup = keyDialog.getByRole("group", { name: "Workspaces" });
  await wsGroup.getByLabel(/Personal/).uncheck();
  await wsGroup.getByLabel(/Draft Guard Alpha/).check();
  await wsGroup.getByLabel(/Draft Guard Beta/).check();
  await pick(keyDialog, "Permission", "write");

  // 1a. Submit creation for Subtree Alpha; while delayed, switch Subtree scope to Subtree Bravo and prepare next draft!
  let releaseCreate1!: () => void;
  let markCreate1Committed!: () => void;
  const create1Committed = new Promise<void>((r) => {
    markCreate1Committed = r;
  });
  const create1Gate = new Promise<void>((r) => {
    releaseCreate1 = r;
  });
  let interceptCreate1 = true;
  const submittedCreatePayloads: Record<string, unknown>[] = [];
  await pEditor.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "POST") {
      submittedCreatePayloads.push(
        JSON.parse(route.request().postData() ?? "{}"),
      );
      if (interceptCreate1) {
        interceptCreate1 = false;
        const committed = await route.fetch();
        assert.equal(committed.status(), 201);
        markCreate1Committed();
        await create1Gate;
        await route.fulfill({ response: committed });
        return;
      }
    }
    await route.continue();
  });

  await pick(keyDialog, "Subtree scope", subtreeA);
  await keyDialog.getByLabel("Key name").fill("First Alpha Subtree Key");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await create1Committed;

  // Before first response arrives, user selects Subtree Bravo and starts configuring Second Bravo Subtree Key!
  await pick(keyDialog, "Subtree scope", subtreeB);
  await keyDialog.getByLabel("Key name").fill("Second Bravo Subtree Key");
  await keyDialog.getByLabel("Current password").fill(password);

  releaseCreate1();
  await keyDialog.getByLabel("API key for First Alpha Subtree Key").waitFor();
  // Verify curl snippet uses $CMS_API_KEY env var rather than embedding plaintext in shell commands!
  assert.match(
    await keyDialog.locator("pre.key-snippet").innerText(),
    /\$CMS_API_KEY/,
  );

  // Newer Subtree Bravo selection and new key name MUST survive (never reset to Entire workspace)!
  assert.equal(
    await keyDialog.getByLabel("Subtree scope").getAttribute("value"),
    subtreeB,
  );
  assert.equal(
    await keyDialog.getByLabel("Key name").inputValue(),
    "Second Bravo Subtree Key",
  );
  await keyDialog
    .getByTestId("grant-summary")
    .filter({
      hasText: new RegExp(
        `Draft Guard Alpha → subtree “Subtree Bravo” \\(${subtreeB.slice(0, 8)}\\)`,
      ),
    })
    .waitFor();

  // 1b. Submit Second Bravo Subtree Key while delayed; during the delay, promote editor on Draft Guard Beta and trigger focus /me sync!
  let releaseCreate2!: () => void;
  let markCreate2Committed!: () => void;
  const create2Committed = new Promise<void>((r) => {
    markCreate2Committed = r;
  });
  const create2Gate = new Promise<void>((r) => {
    releaseCreate2 = r;
  });
  let interceptCreate2 = true;
  await pEditor.unroute("**/api/v1/api-keys");
  await pEditor.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "POST") {
      submittedCreatePayloads.push(
        JSON.parse(route.request().postData() ?? "{}"),
      );
      if (interceptCreate2) {
        interceptCreate2 = false;
        const committed = await route.fetch();
        assert.equal(committed.status(), 201);
        markCreate2Committed();
        await create2Gate;
        await route.fulfill({ response: committed });
        return;
      }
    }
    await route.continue();
  });

  pEditor.once("dialog", (d) => void d.accept());
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await create2Committed;
  assert.equal(submittedCreatePayloads[0]?.rootItemId, subtreeA);
  assert.equal(submittedCreatePayloads[1]?.rootItemId, subtreeB);

  // Background membership promotion + focus sync occurs BEFORE Create 2's delayed response arrives!
  await paul.call(
    `/workspaces/${spaceB}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  const focusMeDone = pEditor.waitForResponse(
    (res) =>
      res.url().endsWith("/api/v1/me") &&
      res.request().method() === "GET" &&
      res.status() === 200,
  );
  await pEditor.evaluate(() => window.dispatchEvent(new Event("focus")));
  await focusMeDone;
  await keyDialog.getByTestId("scope-review-notice").waitFor();

  // Release Create 2's older response -> MUST NOT clear pendingScopeReview or drop Subtree Bravo!
  releaseCreate2();
  await keyDialog.getByLabel("API key for Second Bravo Subtree Key").waitFor();
  await keyDialog.getByTestId("scope-review-notice").waitFor();
  assert.equal(
    await keyDialog.getByLabel("Subtree scope").getAttribute("value"),
    subtreeB,
  );
  assert.equal(await keyDialog.getByLabel("Current password").inputValue(), "");
  await pEditor.unrouteAll({ behavior: "ignoreErrors" });

  // --- PART 2 (R3): Session rotation (revoke-others AND password change) reconciles obsolete 401 Sync responses and recovers pending edits exact-once ---
  for (const page of [pPaul1, pPaul2]) {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("paul");
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  }

  // 2a. Pending unacknowledged edit started with old session returns 401 after Sign out other sessions rotates cookie ->
  // Sync probes /me under replacement cookie, stays in workspace, and commits original mutationId exact-once!
  await expandMobileSidebar(pPaul1);
  await click(pPaul1, "Initial rotation sync note");
  let releaseOldRevokeOthersCmd!: () => void;
  let markOldRevokeOthersCmdStarted!: () => void;
  const oldRevokeOthersCmdStarted = new Promise<void>((r) => {
    markOldRevokeOthersCmdStarted = r;
  });
  const oldRevokeOthersCmdGate = new Promise<void>((r) => {
    releaseOldRevokeOthersCmd = r;
  });
  const seenRevokeOthersMutations: {
    mutationId: string;
    baseVersion: string;
  }[] = [];
  let failFirstCmd401 = true;
  await pPaul1.route("**/api/v1/workspaces/*/commands", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      mutationId: string;
      baseVersion: string;
    };
    seenRevokeOthersMutations.push({
      mutationId: body.mutationId,
      baseVersion: body.baseVersion,
    });
    if (failFirstCmd401) {
      failFirstCmd401 = false;
      markOldRevokeOthersCmdStarted();
      await oldRevokeOthersCmdGate;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });

  await pPaul1
    .getByLabel("Text")
    .fill("Edited across revoke-others session rotation");
  await oldRevokeOthersCmdStarted;

  await click(pPaul1, "Account");
  const accDialog = pPaul1.getByRole("dialog", { name: "Account & security" });
  await accDialog.getByText("Active sessions (3)").waitFor();
  pPaul1.once("dialog", (d) => void d.accept());
  await accDialog
    .getByRole("button", { name: "Sign out other sessions", exact: true })
    .click();
  await accDialog.getByText(/Signed out 2 other browser sessions\./).waitFor();

  // Release the older in-flight command's 401 AFTER the replacement cookie is established!
  releaseOldRevokeOthersCmd();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await accDialog.waitFor({ state: "hidden" });

  // User stays signed in inside the workspace and Sync replays the exact original mutationId + baseVersion to reach Synced!
  await load(pPaul1);
  assert.equal(await pPaul1.getByLabel("Username").count(), 0);
  assert.equal(seenRevokeOthersMutations.length, 2);
  assert.deepEqual(seenRevokeOthersMutations[1], seenRevokeOthersMutations[0]);
  await pPaul1.unroute("**/api/v1/workspaces/*/commands");

  const afterRevokeOthersItem = (
    await db.query<{ body: string; version: string }>(
      "SELECT body, version::text AS version FROM items WHERE workspace_id = $1 AND id = $2",
      [paul.w, noteId],
    )
  ).rows[0];
  assert.equal(
    afterRevokeOthersItem.body,
    "Edited across revoke-others session rotation",
  );
  assert.equal(afterRevokeOthersItem.version, "2");

  // 2b. Committed edit whose HTTP response is replaced by an obsolete 401 after Change password rotates cookie ->
  // Sync stays signed in, replays original mutationId, and recovers existing committed receipt exact-once (version stays "3")!
  let releaseOldPwCmd!: () => void;
  let markOldPwCmdCommitted!: () => void;
  const oldPwCmdCommitted = new Promise<void>((r) => {
    markOldPwCmdCommitted = r;
  });
  const oldPwCmdGate = new Promise<void>((r) => {
    releaseOldPwCmd = r;
  });
  const seenPwMutations: { mutationId: string; baseVersion: string }[] = [];
  let interceptFirstPwCmd = true;
  await pPaul1.route("**/api/v1/workspaces/*/commands", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      mutationId: string;
      baseVersion: string;
    };
    seenPwMutations.push({
      mutationId: body.mutationId,
      baseVersion: body.baseVersion,
    });
    if (interceptFirstPwCmd) {
      interceptFirstPwCmd = false;
      const liveCommitted = await route.fetch();
      assert.equal(liveCommitted.status(), 200);
      markOldPwCmdCommitted();
      await oldPwCmdGate;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });

  await pPaul1
    .getByLabel("Text")
    .fill("Committed edit across password-change rotation");
  await oldPwCmdCommitted;

  const rotatedPass = "paul-rotated-sync-2027!";
  await click(pPaul1, "Account");
  await accDialog.getByText("Active sessions (1)").waitFor();
  await accDialog.getByLabel("Current password").fill(password);
  await accDialog.getByLabel("New password", { exact: true }).fill(rotatedPass);
  await accDialog.getByLabel("Confirm new password").fill(rotatedPass);
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await accDialog.getByText(/Password updated\./).waitFor();

  // Release obsolete 401 AFTER password change rotated the session cookie!
  releaseOldPwCmd();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await accDialog.waitFor({ state: "hidden" });

  await load(pPaul1);
  assert.equal(await pPaul1.getByLabel("Username").count(), 0);
  assert.equal(seenPwMutations.length, 2);
  assert.deepEqual(seenPwMutations[1], seenPwMutations[0]);

  // Verify exact-once receipt recovery: item version incremented once ("2" -> "3"), with 1 receipt for that mutationId!
  const finalItemRow = (
    await db.query<{ body: string; version: string; receipts: number }>(
      `SELECT i.body, i.version::text AS version,
         (SELECT count(*)::int FROM mutation_receipts WHERE workspace_id = $1 AND mutation_id = $3) AS receipts
       FROM items i
       WHERE i.workspace_id = $1 AND i.id = $2`,
      [paul.w, noteId, seenPwMutations[0].mutationId],
    )
  ).rows[0];
  assert.equal(
    finalItemRow.body,
    "Committed edit across password-change rotation",
  );
  assert.equal(finalItemRow.version, "3");
  assert.equal(finalItemRow.receipts, 1);
});

test("interrupted key rotation and creation blocked on PostgreSQL locks preserve uncertainty when GET /api-keys returns pre-operation state, keep original tokens suspended across failed reloads, and resolve exact-once without duplicates after commit", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");

  async function holdDbLock(sql: string, params: unknown[]) {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query(sql, params);
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;

    async function waitForBlocked() {
      for (let i = 0; i < 150; i++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [holderPid],
        );
        if ((waiting.rows[0]?.n ?? 0) >= 1) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for key mutation to block on DB lock");
    }

    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try {
        await locker.query("COMMIT");
      } finally {
        locker.release();
      }
    }
    return { waitForBlocked, release };
  }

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

  const browserCookieHeader = async () =>
    (await context.cookies(origin))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByText("No active API keys.").waitFor();

  // --- PART 1: Uncopied key rotation blocked on PostgreSQL `api_keys FOR SHARE` lock ---
  await dialog.getByLabel("Key name").fill("Lock-Blocked Uncopied Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  const tokenInput = dialog.getByLabel("API key for Lock-Blocked Uncopied Key");
  await tokenInput.waitFor();
  const originalToken = await tokenInput.inputValue();
  const createdKeyId = ((await paul.call("/api-keys")) as { id: string }[])[0]
    .id;

  // Stage 1: Hold `api_keys FOR SHARE` on createdKeyId; admit rotation on server (blocking on FOR NO KEY UPDATE), then drop browser response!
  const keyShareLock = await holdDbLock(
    "SELECT id FROM api_keys WHERE id = $1 FOR SHARE",
    [createdKeyId],
  );
  let serverRotatePromise!: Promise<Response>;
  try {
    let dropFirstRotate = true;
    await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
      if (dropFirstRotate) {
        dropFirstRotate = false;
        const cookie = await browserCookieHeader();
        serverRotatePromise = fetch(route.request().url(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CMS": "1",
            "X-Expected-Account-Id": paul.actor,
            cookie,
          },
          body: route.request().postData() ?? "{}",
        });
        await keyShareLock.waitForBlocked();
        await route.abort("timedout");
        return;
      }
      await route.continue();
    });

    await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
    await dialog
      .getByLabel("Confirm password to rotate Lock-Blocked Uncopied Key")
      .fill(password);
    await dialog
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .click();

    // Stages 2 & 3: Browser lost response; first automatic GET /api-keys succeeded with old active state,
    // while GET /api-keys/operations/:id reported `pending` -> uncertainty preserved & originalToken stays suspended!
    await dialog
      .getByText(
        /The previous key-rotation request is still finishing on the server/i,
      )
      .waitFor();
    assert.equal(
      await dialog.locator("input.key-secret").count(),
      0,
      "original uncopied token must NOT be republished while rotation is still pending on the server",
    );

    // Retrying Rotate while original request is still pending reuses operationId -> 409 operation_in_progress, zero second rotation!
    await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
    await dialog
      .getByLabel("Confirm password to rotate Lock-Blocked Uncopied Key")
      .fill(password);
    await dialog
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .click();
    await dialog
      .getByText(
        /The previous key-rotation request is still finishing on the server/i,
      )
      .waitFor();
    assert.equal(await dialog.locator("input.key-secret").count(), 0);

    // Stage 4: Manual verification (`Reload keys`) fails with 503 -> warning remains and original token stays suspended!
    let failManualReload = true;
    await p.route("**/api/v1/api-keys", async (route) => {
      if (failManualReload && route.request().method() === "GET") {
        failManualReload = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.continue();
    });
    await dialog
      .getByRole("button", { name: "Reload keys", exact: true })
      .click();
    await dialog
      .getByText(/Couldn’t load API keys\. Check your connection/i)
      .waitFor();
    assert.equal(await dialog.locator("input.key-secret").count(), 0);

    // Stage 5: Release PostgreSQL lock -> original server rotation commits (revoking originalToken); no stale plaintext is republished!
    await keyShareLock.release();
    const serverRotRes = await serverRotatePromise;
    assert.equal(serverRotRes.status, 201);
    assert.equal(
      (
        await fetch(`${origin}/api/v1/me`, {
          headers: { Authorization: `Bearer ${originalToken}` },
        })
      ).status,
      401,
    );
    assert.equal(await dialog.locator("input.key-secret").count(), 0);
  } finally {
    await keyShareLock.release();
  }

  // Stage 6: Subsequent manual verification (`Reload keys`) succeeds -> identifies committed replacement & recovery action!
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await dialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialog
    .getByTestId("operation-recovery-notice")
    .filter({
      hasText:
        /Replacement API key "Lock-Blocked Uncopied Key" \(cms_k1_[0-9a-f]{8}…\) is now active and the previous key was revoked/,
    })
    .waitFor();
  assert.equal(await dialog.locator("input.key-secret").count(), 0);
  await dialog.getByText("Active keys (1)").waitFor();
  await dialog.getByText("Revoked or expired keys (1)").waitFor();

  // Stage 7: User rotates the active replacement once to obtain a fresh usable token (no unintended extra active keys)!
  await dialog.getByRole("button", { name: "Rotate", exact: true }).click();
  await dialog
    .getByLabel("Confirm password to rotate Lock-Blocked Uncopied Key")
    .fill(password);
  await dialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  const recoveredToken = await tokenInput.inputValue();
  assert.notEqual(recoveredToken, originalToken);
  p.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Done", exact: true }).click();

  // --- PART 2: Key creation blocked on PostgreSQL `accounts FOR SHARE` lock (e.g. an in-flight session write) prevents duplicate creation across retries ---
  const acctShareLock = await holdDbLock(
    "SELECT id FROM accounts WHERE id = $1 FOR SHARE",
    [paul.actor],
  );
  let serverCreatePromise!: Promise<Response>;
  try {
    let dropFirstCreate = true;
    await p.route("**/api/v1/api-keys", async (route) => {
      if (dropFirstCreate && route.request().method() === "POST") {
        dropFirstCreate = false;
        const cookie = await browserCookieHeader();
        serverCreatePromise = fetch(route.request().url(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CMS": "1",
            "X-Expected-Account-Id": paul.actor,
            cookie,
          },
          body: route.request().postData() ?? "{}",
        });
        await acctShareLock.waitForBlocked();
        await route.abort("timedout");
        return;
      }
      await route.continue();
    });

    await dialog.getByLabel("Key name").fill("Lock-Blocked Created Key");
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();

    // First inventory GET succeeds with old count (1) while operation is still pending -> warns against duplicate creation!
    await dialog
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    // Closing and reopening the API keys modal while the timed-out creation is still pending preserves retry protection!
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await click(p, "API keys");
    await dialog
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();
    assert.equal(
      await dialog.getByLabel("Key name").inputValue(),
      "Lock-Blocked Created Key",
    );

    // Attempting to submit a DIFFERENT key name while the unresolved creation is still pending is blocked locally!
    await dialog.getByLabel("Key name").fill("Different Key While Pending");
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialog
      .getByText(/A previous API key request hasn’t been verified yet/i)
      .waitFor();

    // Reopen to restore the persisted pending draft, exercise a failed status lookup (503) followed by a successful lookup and retry!
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    let failOpLookupOnce = true;
    await p.route("**/api/v1/api-keys/operations/*", async (route) => {
      if (failOpLookupOnce) {
        failOpLookupOnce = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.continue();
    });
    await click(p, "API keys");
    await dialog
      .getByText(/Couldn’t load API keys\. Check your connection/i)
      .waitFor();
    await dialog
      .getByRole("button", { name: "Reload keys", exact: true })
      .click();
    await dialog
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    // Retrying Create API key while still pending reuses operationId -> 409 operation_in_progress, zero duplicate!
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialog
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    // Release account share lock so original create commits!
    await acctShareLock.release();
    const serverCreateRes = await serverCreatePromise;
    assert.equal(serverCreateRes.status, 201);
  } finally {
    await acctShareLock.release();
  }
  await p.unrouteAll({ behavior: "ignoreErrors" });

  // User retries Create API key BEFORE clicking Reload keys -> reuses operationId, hits 409 operation_already_committed,
  // refreshes inventory, clears Key name, identifies the single committed key, and creates ZERO duplicates!
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByTestId("operation-recovery-notice")
    .filter({
      hasText:
        /API key "Lock-Blocked Created Key" \(cms_k1_[0-9a-f]{8}…\) finished creating on the server/,
    })
    .waitFor();
  assert.equal(await dialog.getByLabel("Key name").inputValue(), "");
  await dialog.getByText("Active keys (2)").waitFor();
  const createdMatches = (
    (await paul.call("/api-keys")) as {
      name: string;
      revokedAt: string | null;
    }[]
  ).filter((k) => k.name === "Lock-Blocked Created Key");
  assert.equal(
    createdMatches.length,
    1,
    "retrying an interrupted creation must never mint a duplicate API key",
  );

  // --- PART 3: Aging a lock-blocked pending creation record past its lease deadline rolls back the original execution (409 operation_expired) when the lock releases, so a UI retry creates exact-once ---
  const acctShareLock2 = await holdDbLock(
    "SELECT id FROM accounts WHERE id = $1 FOR SHARE",
    [paul.actor],
  );
  let agedServerCreatePromise!: Promise<Response>;
  let expiredOpId = "";
  try {
    let interceptAgedCreate = true;
    await p.route("**/api/v1/api-keys", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const postBody = JSON.parse(route.request().postData() ?? "{}") as {
        operationId?: string;
      };
      if (interceptAgedCreate) {
        interceptAgedCreate = false;
        expiredOpId = postBody.operationId ?? "";
        const cookie = await browserCookieHeader();
        agedServerCreatePromise = fetch(route.request().url(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CMS": "1",
            "X-Expected-Account-Id": paul.actor,
            cookie,
          },
          body: route.request().postData() ?? "{}",
        });
        await acctShareLock2.waitForBlocked();
        await route.abort("timedout");
        return;
      }
      // On the post-expiry retry, release the original DB lock so BOTH the expired execution and the retry race to finalize!
      await acctShareLock2.release();
      await route.continue();
    });

    await dialog.getByLabel("Key name").fill("Aged Lease UI Key");
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialog
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();
    assert.ok(expiredOpId);

    // Age the pending record past its 5-minute lease while the original server transaction is still waiting on acctShareLock2!
    await db.query(
      `UPDATE api_key_operations
       SET expires_at = clock_timestamp() - interval '1 second'
       WHERE account_id = $1 AND operation_id = $2`,
      [paul.actor, expiredOpId],
    );

    // Reload keys -> status lookup now reports `unknown` because the lease expired (and the old execution has lost commit authority)!
    await dialog
      .getByRole("button", { name: "Reload keys", exact: true })
      .click();
    await dialog
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor({ state: "hidden" });
    await dialog.getByText("Active keys (2)").waitFor();

    // Retry Create API key -> releases acctShareLock2, original execution rolls back with 409 operation_expired, retry commits 201!
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    const agedTokenInput = dialog.getByLabel("API key for Aged Lease UI Key");
    await agedTokenInput.waitFor();
    const agedServerRes = await agedServerCreatePromise;
    assert.equal(agedServerRes.status, 409);
    assert.equal(
      ((await agedServerRes.json()) as { code: string }).code,
      "operation_expired",
    );
  } finally {
    await acctShareLock2.release();
  }
  await p.unrouteAll({ behavior: "ignoreErrors" });

  await dialog.getByText("Active keys (3)").waitFor();
  const agedMatches = (
    (await paul.call("/api-keys")) as {
      id: string;
      name: string;
      revokedAt: string | null;
    }[]
  ).filter((k) => k.name === "Aged Lease UI Key");
  assert.equal(agedMatches.length, 1);
  assert.deepEqual(await paul.call(`/api-keys/operations/${expiredOpId}`), {
    status: "cancelled",
  });
});

test("background Sync authentication loss immediately invalidates open API-key plaintext and delayed 201 responses, and withheld session-rotation responses survive obsolete 401 command + /me probes before Set-Cookie delivery", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const noteId = randomUUID();
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: noteId,
    baseVersion: "0",
    data: { parentId: null, body: "Withheld rotation sync seed" },
  });

  const browser = await chromium.launch();
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const p = await context.newPage();
  const pOther = await (await browser.newContext()).newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  pOther.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  const signInPage = async (page: typeof p, pwd = password) => {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("paul");
    await page.getByLabel("Password").fill(pwd);
    await click(page, "Sign in");
    await load(page);
  };

  // --- PART 1 (R1 & O2): Stacked Modal Escape routing + Background Sync authentication loss immediately clears visible plaintext tokens and blocks delayed 201 create/rotate responses ---
  await signInPage(p);
  await click(p, "API keys");
  const keyDialog = p.getByRole("dialog", { name: "API keys" });
  await keyDialog.getByText("No active API keys.").waitFor();

  // O2: When a second Modal is stacked over an open Modal, Escape dismisses ONLY the topmost active dialog!
  await p.evaluate(() => {
    document
      .querySelector<HTMLButtonElement>("header button.header-menu-trigger")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await p.locator(".header-menu-panel").waitFor();
  await p.evaluate(() => {
    const btns = Array.from(
      document.querySelectorAll(".header-menu-panel button"),
    );
    btns
      .find((b) => b.textContent?.trim() === "Account")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  const stackedAccount = p.getByRole("dialog", { name: "Account & security" });
  await stackedAccount.getByText(/Active sessions \(\d+\)/).waitFor();
  await p.keyboard.press("Escape");
  await stackedAccount.waitFor({ state: "detached" });
  await keyDialog.getByText("No active API keys.").waitFor();

  // 1a. Visible plaintext token + Copy key button disappear immediately when background Sync detects 401 (zero modal requests!)
  await keyDialog.getByLabel("Key name").fill("Visible Before Bg 401");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialog.getByLabel("API key for Visible Before Bg 401").waitFor();
  assert.equal(await keyDialog.locator("input.key-secret").count(), 1);
  assert.equal(
    await keyDialog
      .getByRole("button", { name: "Copy key", exact: true })
      .count(),
    1,
  );

  let modalRequestsDuringBgAuthLoss = 0;
  await p.route("**/api/v1/api-keys**", async (route) => {
    modalRequestsDuringBgAuthLoss++;
    await route.continue();
  });
  let forceBgMe401 = true;
  await p.route("**/api/v1/me", async (route) => {
    if (forceBgMe401) {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  await keyDialog
    .getByText(/Your session expired\. Sign in again to manage API keys/i)
    .waitFor();
  assert.equal(modalRequestsDuringBgAuthLoss, 0);
  assert.equal(await keyDialog.locator("input.key-secret").count(), 0);
  assert.equal(
    await keyDialog
      .getByRole("button", { name: "Copy key", exact: true })
      .count(),
    0,
  );
  assert.equal(
    await keyDialog
      .getByRole("button", { name: "Create API key", exact: true })
      .count(),
    0,
  );
  forceBgMe401 = false;
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .click();
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);

  // 1b. Visible plaintext token disappears immediately when background Sync detects 403 wrong_account
  await click(p, "API keys");
  await keyDialog.getByText("Active keys (1)").waitFor();
  await keyDialog.getByLabel("Key name").fill("Visible Before Bg Wrong Acct");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialog
    .getByLabel("API key for Visible Before Bg Wrong Acct")
    .waitFor();
  assert.equal(await keyDialog.locator("input.key-secret").count(), 1);

  await p.route("**/api/v1/me", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ code: "wrong_account" }),
    });
  });
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  await keyDialog
    .getByText(/This tab’s account changed\. Reload and try again/i)
    .waitFor();
  assert.equal(await keyDialog.locator("input.key-secret").count(), 0);
  await keyDialog
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();
  await p.unrouteAll({ behavior: "ignoreErrors" });

  // 1c. Delayed 201 create response AND delayed 201 rotate response arriving AFTER background Sync authentication loss cannot publish plaintext tokens!
  await p.reload();
  await load(p);
  await click(p, "API keys");
  await keyDialog.getByText("Active keys (2)").waitFor();

  let releaseDelayedCreate!: () => void;
  let markDelayedCreateReady!: () => void;
  const delayedCreateReady = new Promise<void>((r) => {
    markDelayedCreateReady = r;
  });
  const delayedCreateGate = new Promise<void>((r) => {
    releaseDelayedCreate = r;
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "POST") {
      const resp = await route.fetch();
      assert.equal(resp.status(), 201);
      markDelayedCreateReady();
      await delayedCreateGate;
      await route.fulfill({ response: resp });
      return;
    }
    await route.continue();
  });
  await keyDialog.getByLabel("Key name").fill("Delayed Create Bg Loss");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await delayedCreateReady;

  await p.route("**/api/v1/me", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ code: "unauthenticated" }),
    });
  });
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  await keyDialog
    .getByText(/Your session expired\. Sign in again to manage API keys/i)
    .waitFor();

  releaseDelayedCreate();
  await keyDialog
    .getByText(
      /API key "Delayed Create Bg Loss" \(cms_k1_[0-9a-f]{8}…\) was created and remains active, but your session ended/,
    )
    .waitFor();
  assert.equal(await keyDialog.locator("input.key-secret").count(), 0);
  await p.unrouteAll({ behavior: "ignoreErrors" });

  await p.reload();
  await load(p);
  await click(p, "API keys");
  await keyDialog.getByText("Active keys (3)").waitFor();

  let releaseDelayedRotate!: () => void;
  let markDelayedRotateReady!: () => void;
  const delayedRotateReady = new Promise<void>((r) => {
    markDelayedRotateReady = r;
  });
  const delayedRotateGate = new Promise<void>((r) => {
    releaseDelayedRotate = r;
  });
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    const resp = await route.fetch();
    assert.equal(resp.status(), 201);
    markDelayedRotateReady();
    await delayedRotateGate;
    await route.fulfill({ response: resp });
  });
  await keyDialog
    .getByRole("button", { name: "Rotate", exact: true })
    .first()
    .click();
  await keyDialog.getByLabel(/Confirm password to rotate/).fill(password);
  await keyDialog
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await delayedRotateReady;

  await p.route("**/api/v1/me", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ code: "unauthenticated" }),
    });
  });
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  await keyDialog
    .getByText(/Your session expired\. Sign in again to manage API keys/i)
    .waitFor();

  releaseDelayedRotate();
  await keyDialog
    .getByText(
      /was rotated and the replacement remains active, but your session ended/,
    )
    .waitFor();
  assert.equal(await keyDialog.locator("input.key-secret").count(), 0);
  await p.unrouteAll({ behavior: "ignoreErrors" });

  const browserCookieHeader = async () =>
    (await context.cookies(origin))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

  const installSetCookieInContext = async (setCookie: string | null) => {
    if (!setCookie) return;
    const firstPair = setCookie.split(";")[0] ?? "";
    const eq = firstPair.indexOf("=");
    if (eq <= 0) return;
    await context.addCookies([
      {
        name: firstPair.slice(0, eq).trim(),
        value: firstPair.slice(eq + 1).trim(),
        url: origin,
      },
    ]);
  };

  // --- PART 2 (R2): Withhold account-rotation responses until obsolete command AND /me probe both return 401, then deliver replacement cookie ---
  await p.reload();
  await load(p);
  await signInPage(pOther);
  await expandMobileSidebar(p);
  await click(p, "Withheld rotation sync seed");
  const accDialog = p.getByRole("dialog", { name: "Account & security" });

  // 2a. Withheld POST /sessions/revoke-others response after PostgreSQL committed rotation:
  // obsolete command returns 401 AND Sync's /me verification returns 401 BEFORE replacement Set-Cookie arrives!
  let releaseCmdRevoke!: () => void;
  let markCmdRevokeHeld!: () => void;
  const cmdRevokeHeld = new Promise<void>((r) => {
    markCmdRevokeHeld = r;
  });
  const cmdRevokeGate = new Promise<void>((r) => {
    releaseCmdRevoke = r;
  });
  const revokeCmdMutations: { mutationId: string; baseVersion: string }[] = [];
  let holdFirstRevokeCmd = true;
  await p.route("**/api/v1/workspaces/*/commands", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      mutationId: string;
      baseVersion: string;
    };
    revokeCmdMutations.push({
      mutationId: body.mutationId,
      baseVersion: body.baseVersion,
    });
    if (holdFirstRevokeCmd) {
      holdFirstRevokeCmd = false;
      markCmdRevokeHeld();
      await cmdRevokeGate;
    }
    await route.continue();
  });

  await p
    .getByLabel("Text")
    .fill("Saved after withheld revoke-others 401 ordering");
  await cmdRevokeHeld;

  let markMe401DuringRevoke!: () => void;
  const me401DuringRevoke = new Promise<void>((r) => {
    markMe401DuringRevoke = r;
  });
  let watchingMe401Revoke = false;
  await p.route("**/api/v1/me", async (route) => {
    const resp = await route.fetch();
    if (watchingMe401Revoke && resp.status() === 401) {
      markMe401DuringRevoke();
    }
    await route.fulfill({ response: resp });
  });

  await p.route("**/api/v1/sessions/revoke-others", async (route) => {
    // Use Node fetch so Playwright does NOT install Set-Cookie into `context`
    // until after the obsolete command AND Sync's /me probe both receive 401!
    const oldCookie = await browserCookieHeader();
    const serverResp = await fetch(route.request().url(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
        cookie: oldCookie,
      },
      body: route.request().postData() ?? "{}",
    });
    assert.equal(serverResp.status, 200);
    const respText = await serverResp.text();
    const setCookie = serverResp.headers.get("set-cookie");
    assert.ok(setCookie);

    watchingMe401Revoke = true;
    releaseCmdRevoke();
    await me401DuringRevoke;
    watchingMe401Revoke = false;

    await installSetCookieInContext(setCookie);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: respText,
    });
  });

  await click(p, "Account");
  await accDialog.getByText(/Active sessions \([23]\)/).waitFor();
  p.once("dialog", (d) => void d.accept());
  await accDialog
    .getByRole("button", { name: "Sign out other sessions", exact: true })
    .click();
  await accDialog.getByText(/Signed out \d+ other browser session/).waitFor();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await accDialog.waitFor({ state: "hidden" });

  await load(p);
  assert.equal(await p.getByLabel("Username").count(), 0);
  assert.equal(revokeCmdMutations.length, 2);
  assert.deepEqual(revokeCmdMutations[1], revokeCmdMutations[0]);
  await p.unrouteAll({ behavior: "ignoreErrors" });

  // 2b. Withheld POST /account/password response after committed edit + server password rotation:
  // obsolete command returns 401 AND Sync's /me verification returns 401 BEFORE replacement Set-Cookie arrives!
  let releaseCmdPw!: () => void;
  let markCmdPwCommitted!: () => void;
  const cmdPwCommitted = new Promise<void>((r) => {
    markCmdPwCommitted = r;
  });
  const cmdPwGate = new Promise<void>((r) => {
    releaseCmdPw = r;
  });
  const pwCmdMutations: { mutationId: string; baseVersion: string }[] = [];
  let interceptPwCmdOnce = true;
  await p.route("**/api/v1/workspaces/*/commands", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      mutationId: string;
      baseVersion: string;
    };
    pwCmdMutations.push({
      mutationId: body.mutationId,
      baseVersion: body.baseVersion,
    });
    if (interceptPwCmdOnce) {
      interceptPwCmdOnce = false;
      const committed = await route.fetch();
      assert.equal(committed.status(), 200);
      markCmdPwCommitted();
      await cmdPwGate;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    await route.continue();
  });

  await p
    .getByLabel("Text")
    .fill("Committed edit recovered across withheld password rotation");
  await cmdPwCommitted;

  let markMe401DuringPw!: () => void;
  const me401DuringPw = new Promise<void>((r) => {
    markMe401DuringPw = r;
  });
  let watchingMe401Pw = false;
  await p.route("**/api/v1/me", async (route) => {
    const resp = await route.fetch();
    if (watchingMe401Pw && resp.status() === 401) {
      markMe401DuringPw();
    }
    await route.fulfill({ response: resp });
  });

  const nextPassword = "withheld-rotated-pass-2027!";
  await p.route("**/api/v1/account/password", async (route) => {
    const oldCookie = await browserCookieHeader();
    const serverResp = await fetch(route.request().url(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
        cookie: oldCookie,
      },
      body: route.request().postData() ?? "{}",
    });
    assert.equal(serverResp.status, 200);
    const respText = await serverResp.text();
    const setCookie = serverResp.headers.get("set-cookie");
    assert.ok(setCookie);

    watchingMe401Pw = true;
    releaseCmdPw();
    await me401DuringPw;
    watchingMe401Pw = false;

    await installSetCookieInContext(setCookie);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: respText,
    });
  });

  await click(p, "Account");
  await accDialog.getByText("Active sessions (1)").waitFor();
  await accDialog.getByLabel("Current password").fill(password);
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill(nextPassword);
  await accDialog.getByLabel("Confirm new password").fill(nextPassword);
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await accDialog.getByText(/Password updated\./).waitFor();
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await accDialog.waitFor({ state: "hidden" });

  await load(p);
  assert.equal(await p.getByLabel("Username").count(), 0);
  assert.equal(pwCmdMutations.length, 2);
  assert.deepEqual(pwCmdMutations[1], pwCmdMutations[0]);
  await p.unrouteAll({ behavior: "ignoreErrors" });

  const itemAfterWithheldPw = (
    await db.query<{ body: string; version: string; receipts: number }>(
      `SELECT i.body, i.version::text AS version,
         (SELECT count(*)::int FROM mutation_receipts WHERE workspace_id = $1 AND mutation_id = $3) AS receipts
       FROM items i
       WHERE i.workspace_id = $1 AND i.id = $2`,
      [paul.w, noteId, pwCmdMutations[0].mutationId],
    )
  ).rows[0];
  assert.equal(
    itemAfterWithheldPw.body,
    "Committed edit recovered across withheld password rotation",
  );
  assert.equal(itemAfterWithheldPw.version, "3");
  assert.equal(itemAfterWithheldPw.receipts, 1);

  // 2c. Failed rotation path (session genuinely expired before rotation completes):
  // Sync suspends during in-flight rotation, rotation fails 401, closing modal signs out cleanly, and re-signing in preserves unsaved edit!
  let abortFailedRotCmd = true;
  await p.route("**/api/v1/workspaces/*/commands", async (route) => {
    if (abortFailedRotCmd) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await p
    .getByLabel("Text")
    .fill("Unsaved edit preserved across failed rotation sign-out");
  await p
    .getByRole("status")
    .filter({ hasText: /Saved on this device/ })
    .waitFor();

  await click(p, "Account");
  await accDialog.getByText("Active sessions (1)").waitFor();

  // Invalidate all sessions for paul in PostgreSQL so rotation genuinely fails 401!
  await db.query("DELETE FROM session WHERE sess->>'accountId' = $1", [
    paul.actor,
  ]);
  await p.route("**/api/v1/account/password", async (route) => {
    const resp = await route.fetch();
    assert.equal(resp.status(), 401);
    await p.evaluate(() => window.dispatchEvent(new Event("online")));
    await new Promise((r) => setTimeout(r, 80));
    await route.fulfill({ response: resp });
  });

  await accDialog.getByLabel("Current password").fill(nextPassword);
  await accDialog
    .getByLabel("New password", { exact: true })
    .fill("unused-failed-rot-2027!");
  await accDialog
    .getByLabel("Confirm new password")
    .fill("unused-failed-rot-2027!");
  await accDialog
    .getByRole("button", { name: "Update password", exact: true })
    .click();
  await accDialog
    .getByText(/Your session expired\. Sign in again to manage your account/i)
    .waitFor();

  abortFailedRotCmd = false;
  await p.unrouteAll({ behavior: "ignoreErrors" });
  await accDialog.getByRole("button", { name: "Close", exact: true }).click();
  await p.getByLabel("Username").waitFor();

  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(nextPassword);
  await click(p, "Sign in");
  await load(p);
  const afterFailedRotReauth = (
    await db.query<{ body: string; version: string }>(
      "SELECT body, version::text AS version FROM items WHERE workspace_id = $1 AND id = $2",
      [paul.w, noteId],
    )
  ).rows[0];
  assert.equal(
    afterFailedRotReauth.body,
    "Unsaved edit preserved across failed rotation sign-out",
  );
  assert.equal(afterFailedRotReauth.version, "4");
});

test("pre-admission interrupted key creations and rotations tombstone unadmitted operationIds across reloads and modal close/reopen so delayed originals reject with 409 operation_cancelled, and secondary operation-status lookups immediately lock down on 401 and wrong_account", async (t) => {
  const { origin, client, password } = await fixture(t);
  const paul = await client("paul");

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

  const signIn = async () => {
    await p.setViewportSize({ width: 390, height: 840 });
    await p.goto(origin + "/login");
    await p.getByLabel("Username").fill("paul");
    await p.getByLabel("Password").fill(password);
    await click(p, "Sign in");
    await load(p);
  };
  const browserCookieHeader = async () =>
    (await context.cookies(origin))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

  await signIn();
  await click(p, "API keys");
  const dialog = p.getByRole("dialog", { name: "API keys" });
  await dialog.getByText("No active API keys.").waitFor();

  // --- PART 1A: Pre-admission interrupted key creation -> GET status is `unknown` prior to reconciliation,
  // reconciliation tombstones operationId A as `cancelled`, modal closes and reopens, user retries (B) while original A finally reaches server -> exact 1 key! ---
  let delayedCreateUrl = "";
  let delayedCreateBody = "";
  let delayedCreateCookie = "";
  let preAdmissionOpA = "";
  let holdPreAdmissionCreate1 = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (holdPreAdmissionCreate1 && route.request().method() === "POST") {
      holdPreAdmissionCreate1 = false;
      delayedCreateUrl = route.request().url();
      delayedCreateBody = route.request().postData() ?? "{}";
      delayedCreateCookie = await browserCookieHeader();
      preAdmissionOpA =
        (JSON.parse(delayedCreateBody) as { operationId?: string })
          .operationId ?? "";
      // Confirm the server has NOT admitted preAdmissionOpA yet (`status: "unknown"`)!
      assert.deepEqual(
        await paul.call(`/api-keys/operations/${preAdmissionOpA}`),
        { status: "unknown" },
      );
      await route.abort("timedout");
      return;
    }
    await route.continue();
  });

  await dialog.getByLabel("Key name").fill("Pre-Admission Delayed Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByText(
      /The key-creation response was interrupted, so Active keys were reloaded/i,
    )
    .waitFor();
  assert.ok(preAdmissionOpA);
  // Server-side reconciliation tombstoned preAdmissionOpA as `cancelled`!
  assert.deepEqual(await paul.call(`/api-keys/operations/${preAdmissionOpA}`), {
    status: "cancelled",
  });

  // Close and reopen modal, then retry while delayed original pre-admission Request A simultaneously arrives at the server!
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await p.unrouteAll({ behavior: "ignoreErrors" });

  await click(p, "API keys");
  await dialog.getByText("No active API keys.").waitFor();
  await dialog.getByLabel("Key name").fill("Pre-Admission Delayed Key");
  await dialog.getByLabel("Current password").fill(password);

  const [delayedOriginalRes] = await Promise.all([
    fetch(delayedCreateUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
        cookie: delayedCreateCookie,
      },
      body: delayedCreateBody,
    }),
    dialog.getByRole("button", { name: "Create API key", exact: true }).click(),
  ]);
  assert.equal(delayedOriginalRes.status, 409);
  assert.equal(
    ((await delayedOriginalRes.json()) as { code: string }).code,
    "operation_cancelled",
  );
  const keyATokenInput = dialog.getByLabel(
    "API key for Pre-Admission Delayed Key",
  );
  await keyATokenInput.waitFor();
  const keyAToken = await keyATokenInput.inputValue();
  await dialog.getByText("Active keys (1)").waitFor();
  assert.equal(
    ((await paul.call("/api-keys")) as { name: string }[]).filter(
      (k) => k.name === "Pre-Admission Delayed Key",
    ).length,
    1,
  );

  // --- PART 1B: Pre-admission interrupted creation when initial reconciliation ALSO fails (503), followed by modal close & reopen ->
  // persisted operationId survives close/reopen, tombstones on reopen, and prevents delayed pre-admission duplicate! ---
  let delayedCreate2Url = "";
  let delayedCreate2Body = "";
  let delayedCreate2Cookie = "";
  let preAdmissionOpA2 = "";
  let holdPreAdmissionCreate2 = true;
  let failFirstReconcile2 = true;
  await p.route("**/api/v1/api-keys", async (route) => {
    if (holdPreAdmissionCreate2 && route.request().method() === "POST") {
      holdPreAdmissionCreate2 = false;
      delayedCreate2Url = route.request().url();
      delayedCreate2Body = route.request().postData() ?? "{}";
      delayedCreate2Cookie = await browserCookieHeader();
      preAdmissionOpA2 =
        (JSON.parse(delayedCreate2Body) as { operationId?: string })
          .operationId ?? "";
      await route.abort("timedout");
      return;
    }
    await route.continue();
  });
  await p.route("**/api/v1/api-keys/operations/*", async (route) => {
    if (failFirstReconcile2) {
      failFirstReconcile2 = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  await dialog.getByLabel("Key name").fill("Reopen Protected Key");
  await dialog.getByLabel("Current password").fill(password);
  p.once("dialog", (d) => void d.accept());
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByText(
      /The key-creation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  // Before modal reopen, server still knows nothing about preAdmissionOpA2 (`unknown`)!
  assert.deepEqual(
    await paul.call(`/api-keys/operations/${preAdmissionOpA2}`),
    { status: "unknown" },
  );

  // Close modal (accepting uncopied keyAToken discard prompt) and reopen -> reopen reconciles & tombstones preAdmissionOpA2!
  p.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await p.unrouteAll({ behavior: "ignoreErrors" });

  await click(p, "API keys");
  await dialog.getByText("Active keys (1)").waitFor();
  assert.deepEqual(
    await paul.call(`/api-keys/operations/${preAdmissionOpA2}`),
    { status: "cancelled" },
  );

  // Retry in reopened modal while delayed original Request A2 arrives at server -> exact 1 "Reopen Protected Key"!
  await dialog.getByLabel("Key name").fill("Reopen Protected Key");
  await dialog.getByLabel("Current password").fill(password);
  const [delayedOriginal2Res] = await Promise.all([
    fetch(delayedCreate2Url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CMS": "1",
        "X-Expected-Account-Id": paul.actor,
        cookie: delayedCreate2Cookie,
      },
      body: delayedCreate2Body,
    }),
    dialog.getByRole("button", { name: "Create API key", exact: true }).click(),
  ]);
  assert.equal(delayedOriginal2Res.status, 409);
  assert.equal(
    ((await delayedOriginal2Res.json()) as { code: string }).code,
    "operation_cancelled",
  );
  const reopenTokenInput = dialog.getByLabel(
    "API key for Reopen Protected Key",
  );
  await reopenTokenInput.waitFor();
  const reopenToken = await reopenTokenInput.inputValue();
  await dialog.getByText("Active keys (2)").waitFor();
  assert.equal(
    ((await paul.call("/api-keys")) as { name: string }[]).filter(
      (k) => k.name === "Reopen Protected Key",
    ).length,
    1,
  );

  // --- PART 1C: Pre-admission interrupted rotation tombstones operationId BEFORE restoring uncopied token so delayed rotation cannot revoke it ---
  let delayedRotUrl = "";
  let delayedRotBody = "";
  let delayedRotCookie = "";
  let holdPreAdmissionRotate = true;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    if (holdPreAdmissionRotate) {
      holdPreAdmissionRotate = false;
      delayedRotUrl = route.request().url();
      delayedRotBody = route.request().postData() ?? "{}";
      delayedRotCookie = await browserCookieHeader();
      await route.abort("timedout");
      return;
    }
    await route.continue();
  });

  const reopenRow = dialog
    .locator(".key-row")
    .filter({ hasText: "Reopen Protected Key" });
  await reopenRow.getByRole("button", { name: "Rotate", exact: true }).click();
  await reopenRow
    .getByLabel("Confirm password to rotate Reopen Protected Key")
    .fill(password);
  await reopenRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByText(
      /The rotation response was interrupted, so Active keys were reloaded/i,
    )
    .waitFor();
  // Restored uncopied token is visible AND protected because delayed rotation was tombstoned!
  assert.equal(await reopenTokenInput.inputValue(), reopenToken);

  const delayedRotRes = await fetch(delayedRotUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CMS": "1",
      "X-Expected-Account-Id": paul.actor,
      cookie: delayedRotCookie,
    },
    body: delayedRotBody,
  });
  assert.equal(delayedRotRes.status, 409);
  assert.equal(
    ((await delayedRotRes.json()) as { code: string }).code,
    "operation_cancelled",
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${reopenToken}` },
      })
    ).status,
    200,
    "restored uncopied token must remain active after delayed pre-admission rotation is rejected",
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${keyAToken}` },
      })
    ).status,
    200,
  );
  await p.unrouteAll({ behavior: "ignoreErrors" });

  // --- PART 2 (R2): Secondary operation-status lookup (`targetAlreadyChanged`) immediately locks down on 401 and wrong_account ---
  for (const authMode of ["401", "wrong_account"] as const) {
    await p.reload();
    await load(p);
    await click(p, "API keys");
    await dialog.getByText(/Active keys \(\d+\)/).waitFor();

    // Mint a visible uncopied token on Key A (`Visible Unrelated Token ${authMode}`)
    const visibleName = `Visible Unrelated ${authMode}`;
    await dialog.getByLabel("Key name").fill(visibleName);
    await dialog.getByLabel("Current password").fill(password);
    await dialog
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialog.getByLabel(`API key for ${visibleName}`).waitFor();
    assert.equal(await dialog.locator("input.key-secret").count(), 1);

    // Revoke Key B ("Pre-Admission Delayed Key" on 401 pass, or create & target another key on wrong_account pass) with an interrupted response,
    // where 1st status lookup returns `pending`, GET /api-keys returns target already revoked (triggering 2nd status lookup!),
    // an earlier delayed GET /api-keys response is held in flight, and the 2nd status lookup returns 401 / wrong_account!
    const targetName =
      authMode === "401" ? "Pre-Admission Delayed Key" : "Reopen Protected Key";
    const allBefore = (await paul.call("/api-keys")) as ApiKeySummary[];
    const targetKey = allBefore.find((k) => k.name === targetName)!;
    assert.ok(targetKey);

    // Start an earlier delayed GET /api-keys reload before triggering the revoke interruption!
    let releaseStaleList!: () => void;
    let markStaleListHeld!: () => void;
    const staleListHeld = new Promise<void>((r) => {
      markStaleListHeld = r;
    });
    const staleListGate = new Promise<void>((r) => {
      releaseStaleList = r;
    });
    let holdFirstGetList = true;
    await p.route("**/api/v1/api-keys", async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      if (holdFirstGetList) {
        holdFirstGetList = false;
        const resp = await route.fetch();
        markStaleListHeld();
        await staleListGate;
        await route.fulfill({ response: resp });
        return;
      }
      // Return targetKey as already revoked so `targetAlreadyChanged` triggers the 2nd operation-status lookup!
      const resp = await route.fetch();
      const items = (await resp.json()) as ApiKeySummary[];
      const patched = items.map((item) =>
        item.id === targetKey.id
          ? { ...item, revokedAt: new Date().toISOString() }
          : item,
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(patched),
      });
    });

    await dialog
      .getByRole("button", { name: "Reload keys", exact: true })
      .click();
    await staleListHeld;

    let opLookupCount = 0;
    await p.route("**/api/v1/api-keys/operations/*", async (route) => {
      opLookupCount++;
      if (opLookupCount === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "pending",
            kind: "revoke",
            targetKeyId: targetKey.id,
          }),
        });
        return;
      }
      await route.fulfill({
        status: authMode === "401" ? 401 : 403,
        contentType: "application/json",
        body: JSON.stringify({
          code: authMode === "401" ? "unauthenticated" : "wrong_account",
        }),
      });
    });
    await p.route("**/api/v1/api-keys/*\\?operationId=*", async (route) => {
      if (route.request().method() === "DELETE") {
        await route.abort("timedout");
        return;
      }
      await route.continue();
    });

    const targetRow = dialog
      .locator(".key-row")
      .filter({ hasText: targetName });
    p.once("dialog", (d) => void d.accept());
    await targetRow
      .getByRole("button", { name: "Revoke", exact: true })
      .click();

    if (authMode === "401") {
      await dialog
        .getByText(/Sign in again/i)
        .first()
        .waitFor();
      await dialog
        .getByRole("button", { name: "Sign in again", exact: true })
        .waitFor();
    } else {
      await dialog
        .getByRole("button", { name: "Reload page", exact: true })
        .waitFor();
    }
    assert.equal(opLookupCount, 2);
    assert.equal(await dialog.locator("input.key-secret").count(), 0);
    assert.equal(
      await dialog
        .getByRole("button", { name: "Copy key", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await dialog
        .getByRole("button", { name: "Create API key", exact: true })
        .count(),
      0,
    );

    // Release the delayed earlier GET /api-keys response -> neither token nor controls may reappear!
    releaseStaleList();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await dialog.locator("input.key-secret").count(), 0);
    assert.equal(
      await dialog
        .getByRole("button", { name: "Create API key", exact: true })
        .count(),
      0,
    );
    await p.unrouteAll({ behavior: "ignoreErrors" });
  }

  // Also exercise secondary lookup auth failure with a SUSPENDED same-key token (`createdPendingVerify === true`) -> zero discard prompt on close!
  await p.reload();
  await load(p);
  await click(p, "API keys");
  await dialog.getByText(/Active keys \(\d+\)/).waitFor();

  await dialog.getByLabel("Key name").fill("Suspended Secondary Lookup Key");
  await dialog.getByLabel("Current password").fill(password);
  await dialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialog
    .getByLabel("API key for Suspended Secondary Lookup Key")
    .waitFor();
  const suspKey = ((await paul.call("/api-keys")) as ApiKeySummary[]).find(
    (k) => k.name === "Suspended Secondary Lookup Key",
  )!;

  let secondSameKeyLookups = 0;
  await p.route("**/api/v1/api-keys/*/rotate", async (route) => {
    await route.abort("timedout");
  });
  await p.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const resp = await route.fetch();
    const items = (await resp.json()) as ApiKeySummary[];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        items.map((item) =>
          item.id === suspKey.id
            ? { ...item, revokedAt: new Date().toISOString() }
            : item,
        ),
      ),
    });
  });
  await p.route("**/api/v1/api-keys/operations/*", async (route) => {
    secondSameKeyLookups++;
    if (secondSameKeyLookups === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "pending",
          kind: "rotate",
          targetKeyId: suspKey.id,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ code: "unauthenticated" }),
    });
  });

  const suspRow = dialog
    .locator(".key-row")
    .filter({ hasText: "Suspended Secondary Lookup Key" });
  await suspRow.getByRole("button", { name: "Rotate", exact: true }).click();
  await suspRow
    .getByLabel("Confirm password to rotate Suspended Secondary Lookup Key")
    .fill(password);
  await suspRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .waitFor();
  assert.equal(secondSameKeyLookups, 2);
  assert.equal(await dialog.locator("input.key-secret").count(), 0);

  let discardPrompts = 0;
  p.on("dialog", (d) => {
    discardPrompts++;
    void d.accept();
  });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(discardPrompts, 0);
});

test("delayed and unmounted operation-status reconciliations cannot erase a newer operation's recovery record, and cross-browser post-commit revocations or expirations display truthful lifecycle recovery guidance", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");

  async function holdAccountShareLock() {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM accounts WHERE id = $1 FOR SHARE", [
      paul.actor,
    ]);
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;

    async function waitForBlocked() {
      for (let i = 0; i < 150; i++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [holderPid],
        );
        if ((waiting.rows[0]?.n ?? 0) >= 1) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for blocked key mutation");
    }

    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try {
        await locker.query("COMMIT");
      } finally {
        locker.release();
      }
    }
    return { waitForBlocked, release };
  }

  const browser = await chromium.launch();
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  ctxA.setDefaultTimeout(10000);
  ctxB.setDefaultTimeout(10000);
  const pA = await ctxA.newPage();
  const pB = await ctxB.newPage();
  const errors: string[] = [];
  pA.on("pageerror", (e) => errors.push("A:" + e.name + ": " + e.message));
  pB.on("pageerror", (e) => errors.push("B:" + e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  for (const page of [pA, pB]) {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill("paul");
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  }
  const cookieHeaderA = async () =>
    (await ctxA.cookies(origin)).map((c) => `${c.name}=${c.value}`).join("; ");

  const dialogA = pA.getByRole("dialog", { name: "API keys" });
  const dialogB = pB.getByRole("dialog", { name: "API keys" });
  await click(pA, "API keys");
  await dialogA.getByText("No active API keys.").waitFor();

  // --- PART 1A (R1 mounted): Delayed reconciliation response for operation A arrives AFTER operation A was cleared via retry and newer operation B started ---
  let opAId = "";
  let opBId = "";
  let releaseDelayedReconcileA!: () => void;
  let markDelayedReconcileAReady!: () => void;
  const delayedReconcileAReady = new Promise<void>((r) => {
    markDelayedReconcileAReady = r;
  });
  const delayedReconcileAGate = new Promise<void>((r) => {
    releaseDelayedReconcileA = r;
  });

  let createStep1 = 0;
  let serverPromiseB!: Promise<Response>;
  let lockB: Awaited<ReturnType<typeof holdAccountShareLock>> | undefined;
  try {
    await pA.route("**/api/v1/api-keys", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      createStep1++;
      const parsed = JSON.parse(route.request().postData() ?? "{}") as {
        operationId?: string;
      };
      if (createStep1 === 1) {
        // 1. Creation A times out pre-admission!
        opAId = parsed.operationId ?? "";
        await route.abort("timedout");
        return;
      }
      if (createStep1 === 2) {
        // 3. Retry of A hits 409 operation_cancelled (because server already processed Reload keys's reconcile)!
        assert.equal(parsed.operationId, opAId);
        await route.continue();
        return;
      }
      if (createStep1 === 3) {
        // 4. New creation B starts (admitted on server, blocked on lockB, browser times out)!
        opBId = parsed.operationId ?? "";
        assert.notEqual(opBId, opAId);
        lockB = await holdAccountShareLock();
        const cookie = await cookieHeaderA();
        serverPromiseB = fetch(route.request().url(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CMS": "1",
            "X-Expected-Account-Id": paul.actor,
            cookie,
          },
          body: route.request().postData() ?? "{}",
        });
        await lockB.waitForBlocked();
        await route.abort("timedout");
        return;
      }
      await route.continue();
    });

    let reconcileStep1 = 0;
    await pA.route("**/api/v1/api-keys/operations/*", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      reconcileStep1++;
      if (reconcileStep1 === 1) {
        // Initial reconciliation after A's timeout fails (503), leaving A unresolved!
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      if (reconcileStep1 === 2) {
        // 2. Manual Reload keys reconciles A as `cancelled` on the server, but response is delayed in transit!
        const resp = await route.fetch();
        assert.equal(resp.status(), 200);
        markDelayedReconcileAReady();
        await delayedReconcileAGate;
        await route.fulfill({ response: resp });
        return;
      }
      await route.continue();
    });

    await dialogA.getByLabel("Key name").fill("Stale Race Key A");
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The key-creation response was interrupted and active keys couldn’t be reloaded/i,
      )
      .waitFor();

    // User clicks Reload keys -> server cancels A, HTTP response held!
    await dialogA
      .getByRole("button", { name: "Reload keys", exact: true })
      .click();
    await delayedReconcileAReady;

    // User retries A -> receives 409 operation_cancelled, clearing A!
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(/That interrupted API key request was cancelled/i)
      .waitFor();

    // User submits new creation B ("Protected Key B"), which blocks on lockB and times out in browser!
    await dialogA.getByLabel("Key name").fill("Protected Key B");
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    // 5. Release delayed reconciliation response for A -> MUST NOT clear B or B's persisted sessionStorage record!
    releaseDelayedReconcileA();
    await new Promise((r) => setTimeout(r, 120));

    // Close and reopen modal -> B's pending protection survives!
    await pA.unrouteAll({ behavior: "ignoreErrors" });
    await dialogA.getByRole("button", { name: "Close", exact: true }).click();
    await dialogA.waitFor({ state: "hidden" });
    await click(pA, "API keys");
    await dialogA
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();
    assert.equal(
      await dialogA.getByLabel("Key name").inputValue(),
      "Protected Key B",
    );

    // Retrying B while lockB is still held reuses B's operationId -> 409 operation_in_progress (zero duplicate)!
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    await lockB!.release();
    assert.equal((await serverPromiseB).status, 201);
  } finally {
    await lockB?.release();
  }

  await dialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialogA
    .getByTestId("operation-recovery-notice")
    .filter({
      hasText:
        /API key "Protected Key B" \(cms_k1_[0-9a-f]{8}…\) finished creating/,
    })
    .waitFor();
  assert.equal(
    ((await paul.call("/api-keys")) as ApiKeySummary[]).filter(
      (k) => k.name === "Protected Key B",
    ).length,
    1,
  );

  // --- PART 1B (R1 unmounted): Old modal instance unmounts while its status request for A2 is still outstanding;
  // releasing A2's response after reopening and starting B2 cannot touch B2's persisted record! ---
  let opA2Id = "";
  let opB2Id = "";
  let releaseUnmountedA2!: () => void;
  let markUnmountedA2Held!: () => void;
  const unmountedA2Held = new Promise<void>((r) => {
    markUnmountedA2Held = r;
  });
  const unmountedA2Gate = new Promise<void>((r) => {
    releaseUnmountedA2 = r;
  });
  let serverPromiseB2!: Promise<Response>;
  let lockB2: Awaited<ReturnType<typeof holdAccountShareLock>> | undefined;
  try {
    let createStep2 = 0;
    await pA.route("**/api/v1/api-keys", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      createStep2++;
      const parsed = JSON.parse(route.request().postData() ?? "{}") as {
        operationId?: string;
      };
      if (createStep2 === 1) {
        opA2Id = parsed.operationId ?? "";
        await route.abort("timedout");
        return;
      }
      if (createStep2 === 2) {
        opB2Id = parsed.operationId ?? "";
        assert.notEqual(opB2Id, opA2Id);
        lockB2 = await holdAccountShareLock();
        const cookie = await cookieHeaderA();
        serverPromiseB2 = fetch(route.request().url(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CMS": "1",
            "X-Expected-Account-Id": paul.actor,
            cookie,
          },
          body: route.request().postData() ?? "{}",
        });
        await lockB2.waitForBlocked();
        await route.abort("timedout");
        return;
      }
      await route.continue();
    });

    let reconcileStep2 = 0;
    await pA.route("**/api/v1/api-keys/operations/*", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      reconcileStep2++;
      if (reconcileStep2 === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      if (reconcileStep2 === 2) {
        // Hold this status response while the user closes (unmounts!) this modal instance!
        const resp = await route.fetch();
        markUnmountedA2Held();
        await unmountedA2Gate;
        await route.fulfill({ response: resp });
        return;
      }
      await route.continue();
    });

    await dialogA.getByLabel("Key name").fill("Unmounted Stale A2");
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The key-creation response was interrupted and active keys couldn’t be reloaded/i,
      )
      .waitFor();

    // Start Reload keys (reconcileStep2 === 2) and immediately close (unmount) the modal while it is in flight!
    await dialogA
      .getByRole("button", { name: "Reload keys", exact: true })
      .click();
    await unmountedA2Held;
    await dialogA.getByRole("button", { name: "Close", exact: true }).click();
    await dialogA.waitFor({ state: "hidden" });

    // Reopen a fresh modal instance: A2 was already cancelled on server, retry clears A2, then start B2!
    await click(pA, "API keys");
    await dialogA.getByText("Active keys (1)").waitFor();
    await dialogA.getByLabel("Key name").fill("Unmounted Protected B2");
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    // Release the unmounted old modal's delayed A2 response -> MUST NOT clear B2!
    releaseUnmountedA2();
    await new Promise((r) => setTimeout(r, 120));

    await pA.unrouteAll({ behavior: "ignoreErrors" });
    await dialogA.getByRole("button", { name: "Close", exact: true }).click();
    await dialogA.waitFor({ state: "hidden" });
    await click(pA, "API keys");
    await dialogA
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();
    assert.equal(
      await dialogA.getByLabel("Key name").inputValue(),
      "Unmounted Protected B2",
    );

    // Retrying B2 reuses B2's operationId -> 409 operation_in_progress, then releasing lockB2 commits exact 1 key!
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The previous key-creation request is still finishing on the server/i,
      )
      .waitFor();

    await lockB2!.release();
    assert.equal((await serverPromiseB2).status, 201);
  } finally {
    await lockB2?.release();
  }

  await dialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await dialogA
    .getByTestId("operation-recovery-notice")
    .filter({
      hasText:
        /API key "Unmounted Protected B2" \(cms_k1_[0-9a-f]{8}…\) finished creating/,
    })
    .waitFor();
  assert.equal(
    ((await paul.call("/api-keys")) as ApiKeySummary[]).filter(
      (k) => k.name === "Unmounted Protected B2",
    ).length,
    1,
  );

  // --- PART 2 (R2): Cross-browser revocation (and expiration) of committed interrupted creation & rotation credentials ---
  // 2a. Interrupted creation committed on server, revoked from Browser B, then recovered on Browser A (immediate + modal reopen)
  for (const mode of ["immediate", "reopen"] as const) {
    const keyName = `Peer Revoked Create ${mode}`;
    let failInitialLookup = true;
    await pA.route("**/api/v1/api-keys", async (route) => {
      if (route.request().method() === "POST") {
        const resp = await route.fetch();
        assert.equal(resp.status(), 201);
        await route.abort("timedout");
        return;
      }
      await route.continue();
    });
    await pA.route("**/api/v1/api-keys/operations/*", async (route) => {
      if (failInitialLookup) {
        failInitialLookup = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.continue();
    });

    await dialogA.getByLabel("Key name").fill(keyName);
    await dialogA.getByLabel("Current password").fill(password);
    await dialogA
      .getByRole("button", { name: "Create API key", exact: true })
      .click();
    await dialogA
      .getByText(
        /The key-creation response was interrupted and active keys couldn’t be reloaded/i,
      )
      .waitFor();
    await pA.unrouteAll({ behavior: "ignoreErrors" });

    // Browser B sees the newly created key and revokes it!
    await click(pB, "API keys");
    const rowOnB = dialogB.locator(".key-row").filter({ hasText: keyName });
    await rowOnB.waitFor();
    pB.once("dialog", (d) => void d.accept());
    await rowOnB.getByRole("button", { name: "Revoke", exact: true }).click();
    await rowOnB.waitFor({ state: "hidden" });
    await dialogB.getByRole("button", { name: "Close", exact: true }).click();
    await dialogB.waitFor({ state: "hidden" });

    if (mode === "immediate") {
      await dialogA
        .getByRole("button", { name: "Reload keys", exact: true })
        .click();
    } else {
      await dialogA.getByRole("button", { name: "Close", exact: true }).click();
      await dialogA.waitFor({ state: "hidden" });
      await click(pA, "API keys");
    }

    const noticeText = await dialogA
      .getByTestId("operation-recovery-notice")
      .textContent();
    assert.match(
      noticeText ?? "",
      new RegExp(
        `API key "${keyName}" \\(cms_k1_[0-9a-f]{8}…\\) finished creating on the server and has since been revoked`,
      ),
    );
    assert.doesNotMatch(noticeText ?? "", /click Rotate/i);
  }

  // 2b. Interrupted rotation committed on server, replacement revoked from Browser B, then recovered on Browser A (immediate + modal reopen)
  for (const mode of ["immediate", "reopen"] as const) {
    const targetName =
      mode === "immediate" ? "Protected Key B" : "Unmounted Protected B2";
    let failInitialLookup = true;
    await pA.route("**/api/v1/api-keys/*/rotate", async (route) => {
      const resp = await route.fetch();
      assert.equal(resp.status(), 201);
      await route.abort("timedout");
    });
    await pA.route("**/api/v1/api-keys/operations/*", async (route) => {
      if (failInitialLookup) {
        failInitialLookup = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.continue();
    });

    const rowOnA = dialogA.locator(".key-row").filter({ hasText: targetName });
    await rowOnA.getByRole("button", { name: "Rotate", exact: true }).click();
    await rowOnA
      .getByLabel(`Confirm password to rotate ${targetName}`)
      .fill(password);
    await rowOnA
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .click();
    await dialogA
      .getByText(
        /The rotation response was interrupted and active keys couldn’t be reloaded/i,
      )
      .waitFor();
    await pA.unrouteAll({ behavior: "ignoreErrors" });

    // Browser B revokes the newly issued replacement key!
    await click(pB, "API keys");
    const replOnB = dialogB
      .locator(".key-row")
      .filter({ hasText: targetName })
      .first();
    await replOnB.getByRole("button", { name: "Revoke", exact: true }).click({
      trial: true,
    });
    pB.once("dialog", (d) => void d.accept());
    await replOnB.getByRole("button", { name: "Revoke", exact: true }).click();
    if (mode === "immediate") {
      await dialogB.getByText("Active keys (1)").waitFor();
    } else {
      await dialogB.getByText("No active API keys.").waitFor();
    }
    await dialogB.getByRole("button", { name: "Close", exact: true }).click();
    await dialogB.waitFor({ state: "hidden" });

    if (mode === "immediate") {
      await dialogA
        .getByRole("button", { name: "Reload keys", exact: true })
        .click();
    } else {
      await dialogA.getByRole("button", { name: "Close", exact: true }).click();
      await dialogA.waitFor({ state: "hidden" });
      await click(pA, "API keys");
    }

    const rotNotice = await dialogA
      .getByTestId("operation-recovery-notice")
      .textContent();
    assert.match(
      rotNotice ?? "",
      new RegExp(
        `The interrupted key rotation committed on the server \\(revoking the previous key\\), and replacement API key "${targetName}" \\(cms_k1_[0-9a-f]{8}…\\) has since been revoked`,
      ),
    );
    assert.doesNotMatch(rotNotice ?? "", /is now active/i);
    assert.doesNotMatch(rotNotice ?? "", /click Rotate/i);
  }

  // Verify zero Rotate buttons appear on revoked rows under Revoked or expired keys!
  await dialogA.getByText(/Revoked or expired keys \(\d+\)/).click();
  assert.equal(
    await dialogA.getByRole("button", { name: "Rotate", exact: true }).count(),
    0,
  );

  // 2c. Interrupted rotation whose replacement expired without being revoked directs user to Revoked or expired keys -> Rotate!
  await dialogA.getByLabel("Key name").fill("Expired Replacement Key");
  await dialogA.getByLabel("Current password").fill(password);
  await dialogA
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await dialogA.getByLabel("API key for Expired Replacement Key").waitFor();
  pA.once("dialog", (d) => void d.accept());
  await dialogA.getByRole("button", { name: "Done", exact: true }).click();

  let createdReplId = "";
  let failExpLookup = true;
  await pA.route("**/api/v1/api-keys/*/rotate", async (route) => {
    const resp = await route.fetch();
    assert.equal(resp.status(), 201);
    const body = (await resp.json()) as { key: { id: string } };
    createdReplId = body.key.id;
    await route.abort("timedout");
  });
  await pA.route("**/api/v1/api-keys/operations/*", async (route) => {
    if (failExpLookup) {
      failExpLookup = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  const expRow = dialogA
    .locator(".key-row")
    .filter({ hasText: "Expired Replacement Key" });
  await expRow.getByRole("button", { name: "Rotate", exact: true }).click();
  await expRow
    .getByLabel("Confirm password to rotate Expired Replacement Key")
    .fill(password);
  await expRow
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await dialogA
    .getByText(
      /The rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();
  await pA.unrouteAll({ behavior: "ignoreErrors" });

  await db.query(
    "UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE id = $1",
    [createdReplId],
  );
  await dialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  const expNotice = await dialogA
    .getByTestId("operation-recovery-notice")
    .textContent();
  assert.match(
    expNotice ?? "",
    /replacement API key "Expired Replacement Key" \(cms_k1_[0-9a-f]{8}…\) has since expired\. Expand Revoked or expired keys below and click Rotate/,
  );
  await dialogA.getByText(/Revoked or expired keys \(\d+\)/).click();
  assert.equal(
    await dialogA.getByRole("button", { name: "Rotate", exact: true }).count(),
    1,
    "the single expired-unrevoked replacement row exposes Rotate for reactivation",
  );
});

test("modal-detected authentication loss immediately stops Sync and unmounts the previous account's workspace on Close or Escape while preserving isolated queued drafts, and pending unrelated key operations immediately clear independently revoked or expired displayed tokens on inventory reload", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");
  const noteId = randomUUID();
  await paul.call(
    `${paul.path}/members/${editor.actor}`,
    { role: "editor" },
    200,
    "PUT",
  );
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: noteId,
    baseVersion: "0",
    data: { parentId: null, body: "Modal auth loss seed note" },
  });

  async function holdAccountShareLock(accountId: string) {
    const locker = await db.connect();
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM accounts WHERE id = $1 FOR SHARE", [
      accountId,
    ]);
    const holderPid = (
      await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;

    async function waitForBlocked() {
      for (let i = 0; i < 150; i++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'`,
          [holderPid],
        );
        if ((waiting.rows[0]?.n ?? 0) >= 1) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for blocked key mutation");
    }

    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try {
        await locker.query("COMMIT");
      } finally {
        locker.release();
      }
    }
    return { waitForBlocked, release };
  }

  const browser = await chromium.launch();
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  ctxA.setDefaultTimeout(10000);
  ctxB.setDefaultTimeout(10000);
  const pA = await ctxA.newPage();
  const pB = await ctxB.newPage();
  const errors: string[] = [];
  pA.on("pageerror", (e) => errors.push("A:" + e.name + ": " + e.message));
  pB.on("pageerror", (e) => errors.push("B:" + e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  const signInAs = async (page: typeof pA, user: string) => {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(origin + "/login");
    await page.getByLabel("Username").fill(user);
    await page.getByLabel("Password").fill(password);
    await click(page, "Sign in");
    await load(page);
  };
  await signInAs(pA, "paul");
  await signInAs(pB, "paul");

  const accountDialog = pA.getByRole("dialog", { name: "Account & security" });
  const keyDialog = pA.getByRole("dialog", { name: "API keys" });
  const keyDialogB = pB.getByRole("dialog", { name: "API keys" });

  // --- PART 1 (Finding 1): Modal is the FIRST component to detect authentication loss (401 & wrong_account) ---
  // 1a. Account & security fails reload once (503), retries and detects 401 first, then user clicks ordinary Close ->
  // workspace disappears IMMEDIATELY without any additional network or focus event!
  await click(pA, "Account");
  await accountDialog.getByText(/Active sessions \(\d+\)/).waitFor();

  let sessionsStep1 = 0;
  let accountKeysStep1 = 0;
  let postDismissWorkspaceRequests = 0;
  await pA.route("**/api/v1/**", async (route) => {
    const url = route.request().url();
    if (
      url.endsWith("/api/v1/sessions") &&
      route.request().method() === "GET"
    ) {
      sessionsStep1++;
      if (sessionsStep1 === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    if (
      url.endsWith("/api/v1/api-keys") &&
      route.request().method() === "GET"
    ) {
      accountKeysStep1++;
      if (accountKeysStep1 === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    if (url.includes("/workspaces/") || url.endsWith("/api/v1/me")) {
      postDismissWorkspaceRequests++;
    }
    await route.continue();
  });

  await accountDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accountDialog.getByText(/Couldn’t load active sessions/i).waitFor();
  await accountDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accountDialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .waitFor();

  postDismissWorkspaceRequests = 0;
  await accountDialog
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await pA.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  assert.equal(
    await pA.getByText("Modal auth loss seed note").count(),
    0,
    "previous account's workspace disappears immediately on Close without focus or Sync requests",
  );
  assert.equal(postDismissWorkspaceRequests, 0);
  await pA.unrouteAll({ behavior: "ignoreErrors" });

  // 1b. API keys fails reload once (503), retries and detects 401 first while an unsaved queued edit is held in IndexedDB,
  // then user presses Escape -> workspace disappears IMMEDIATELY and queued draft recovers on re-sign-in!
  await pA.getByLabel("Username").fill("paul");
  await pA.getByLabel("Password").fill(password);
  await click(pA, "Sign in");
  await load(pA);

  let held401Mutation: { mutationId: string; baseVersion: string } | undefined;
  let release401HeldCmd!: () => void;
  let mark401HeldCmdStarted!: () => void;
  const held401CmdStarted = new Promise<void>((r) => {
    mark401HeldCmdStarted = r;
  });
  const held401CmdGate = new Promise<void>((r) => {
    release401HeldCmd = r;
  });
  let holdFirst401Cmd = true;
  const recovered401Commits: { mutationId: string; baseVersion: string }[] = [];
  await pA.route("**/api/v1/workspaces/*/commands", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      mutationId: string;
      baseVersion: string;
    };
    if (holdFirst401Cmd) {
      holdFirst401Cmd = false;
      held401Mutation = {
        mutationId: body.mutationId,
        baseVersion: body.baseVersion,
      };
      mark401HeldCmdStarted();
      await held401CmdGate;
      await route.abort("failed");
      return;
    }
    recovered401Commits.push({
      mutationId: body.mutationId,
      baseVersion: body.baseVersion,
    });
    await route.continue();
  });

  await expandMobileSidebar(pA);
  await click(pA, "Modal auth loss seed note");
  await pA
    .locator("textarea")
    .fill("Paul private queued draft before modal 401");
  await held401CmdStarted;
  assert.ok(held401Mutation?.mutationId);

  await click(pA, "API keys");
  await keyDialog.getByText("No active API keys.").waitFor();
  let keysStep1b = 0;
  let postEscapeWorkspaceRequests = 0;
  await pA.route("**/api/v1/**", async (route) => {
    const url = route.request().url();
    if (
      url.endsWith("/api/v1/api-keys") &&
      route.request().method() === "GET"
    ) {
      keysStep1b++;
      if (keysStep1b === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable" }),
        });
        return;
      }
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
      return;
    }
    if (url.includes("/workspaces/") || url.endsWith("/api/v1/me")) {
      postEscapeWorkspaceRequests++;
    }
    await route.fallback();
  });
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialog.getByText(/Couldn’t load API keys/i).waitFor();
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialog
    .getByRole("button", { name: "Sign in again", exact: true })
    .waitFor();

  postEscapeWorkspaceRequests = 0;
  await pA.keyboard.press("Escape");
  await pA.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  assert.equal(
    await pA.getByText("Paul private queued draft before modal 401").count(),
    0,
  );
  assert.equal(postEscapeWorkspaceRequests, 0);
  release401HeldCmd();
  await pA.unroute("**/api/v1/**");

  // Sign back in as Paul -> queued edit from 1b commits exact-once with original mutationId and baseVersion!
  await pA.getByLabel("Username").fill("paul");
  await pA.getByLabel("Password").fill(password);
  await click(pA, "Sign in");
  await load(pA);
  await expandMobileSidebar(pA);
  await pA
    .getByText("Paul private queued draft before modal 401")
    .first()
    .waitFor();
  await pA.getByText("Synced").waitFor();
  assert.deepEqual(recovered401Commits, [held401Mutation]);
  await pA.unrouteAll({ behavior: "ignoreErrors" });

  // 1c. wrong_account detected first inside modal while an unsaved queued edit is held in IndexedDB ->
  // dismissal (Escape / Close) immediately removes Paul's workspace, signing in as Editor CANNOT display Paul's draft,
  // and signing back in as Paul recovers Paul's draft with its exact original mutationId and baseVersion!
  let heldDraftMutation:
    { mutationId: string; baseVersion: string } | undefined;
  let releaseHeldCommand!: () => void;
  let markHeldCommandStarted!: () => void;
  const heldCommandStarted = new Promise<void>((r) => {
    markHeldCommandStarted = r;
  });
  const heldCommandGate = new Promise<void>((r) => {
    releaseHeldCommand = r;
  });
  let holdFirstDraftCommand = true;
  const recoveredDraftCommits: { mutationId: string; baseVersion: string }[] =
    [];
  await pA.route("**/api/v1/workspaces/*/commands", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      mutationId: string;
      baseVersion: string;
    };
    if (holdFirstDraftCommand) {
      holdFirstDraftCommand = false;
      heldDraftMutation = {
        mutationId: body.mutationId,
        baseVersion: body.baseVersion,
      };
      markHeldCommandStarted();
      await heldCommandGate;
      await route.abort("failed");
      return;
    }
    recoveredDraftCommits.push({
      mutationId: body.mutationId,
      baseVersion: body.baseVersion,
    });
    await route.continue();
  });

  await click(pA, "Paul private queued draft before modal 401");
  await pA.locator("textarea").fill("Paul secret unsaved queued draft");
  await heldCommandStarted;
  assert.ok(heldDraftMutation?.mutationId);

  // Open Account & security while the draft command is still unsaved in Paul's IndexedDB queue!
  await click(pA, "Account");
  await accountDialog.getByText(/Active sessions \(\d+\)/).waitFor();

  // Simulate cookie switching to another account -> Reload sessions receives 403 wrong_account first!
  await pA.route("**/api/v1/sessions", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ code: "wrong_account" }),
    });
  });
  await pA.route("**/api/v1/api-keys", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ code: "wrong_account" }),
    });
  });
  await accountDialog
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await accountDialog
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();

  // Dismiss via Escape -> Paul's workspace disappears IMMEDIATELY (zero network/focus required)!
  await pA.keyboard.press("Escape");
  await pA.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  assert.equal(
    await pA.getByText("Paul secret unsaved queued draft").count(),
    0,
  );
  releaseHeldCommand();
  await pA.unroute("**/api/v1/sessions");
  await pA.unroute("**/api/v1/api-keys");

  // Sign in as a DIFFERENT account (`editor`, who is a member of the same workspace!) -> NEVER sees Paul's queued draft!
  await pA.getByLabel("Username").fill("editor");
  await pA.getByLabel("Password").fill(password);
  await click(pA, "Sign in");
  await load(pA);
  await expandMobileSidebar(pA);
  await pA
    .getByText("Paul private queued draft before modal 401")
    .first()
    .waitFor();
  assert.equal(
    await pA.getByText("Paul secret unsaved queued draft").count(),
    0,
    "different account signing into the shared workspace must never see Paul's queued IndexedDB draft",
  );
  assert.equal(recoveredDraftCommits.length, 0);

  // Sign out of `editor` and sign back into `paul` -> Paul's queued draft recovers with its exact original mutationId and baseVersion!
  await click(pA, "Sign out");
  await pA.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await pA.getByLabel("Username").fill("paul");
  await pA.getByLabel("Password").fill(password);
  await click(pA, "Sign in");
  await load(pA);
  await expandMobileSidebar(pA);
  await pA.getByText("Paul secret unsaved queued draft").first().waitFor();
  await pA.getByText("Synced").waitFor();
  assert.deepEqual(recoveredDraftCommits, [heldDraftMutation]);
  await pA.unrouteAll({ behavior: "ignoreErrors" });

  // --- PART 2 (Finding 2): Pending unrelated key operation immediately clears an independently peer-revoked or expired displayed token on inventory reload ---
  const cookieHeaderA = async () =>
    (await ctxA.cookies(origin)).map((c) => `${c.name}=${c.value}`).join("; ");

  await click(pA, "API keys");
  await keyDialog.getByText("No active API keys.").waitFor();

  // Create Key A (target of pending rotation) and dismiss its banner
  await keyDialog.getByLabel("Key name").fill("Pending Rotation Key A");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialog.getByLabel("API key for Pending Rotation Key A").waitFor();
  pA.once("dialog", (d) => void d.accept());
  await keyDialog.getByRole("button", { name: "Done", exact: true }).click();

  // Create Key B, leaving Key B's plaintext token and Copy key button visible!
  await keyDialog.getByLabel("Key name").fill("Displayed Revoked Key B");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialog.getByLabel("API key for Displayed Revoked Key B").waitFor();
  assert.equal(await keyDialog.locator("input.key-secret").count(), 1);
  assert.equal(
    await keyDialog
      .getByRole("button", { name: "Copy key", exact: true })
      .count(),
    1,
  );

  // Start rotating Key A: admit rotation A as `pending` in PostgreSQL api_key_operations (while pre-lock scrypt is in flight)
  // as Browser A times out AND initial GET /api-keys fails (503)!
  let pendingRotAOpId = "";
  pA.once("dialog", (d) => void d.accept());
  const rowKeyA = keyDialog
    .locator(".key-row")
    .filter({ hasText: "Pending Rotation Key A" });
  await rowKeyA.getByRole("button", { name: "Rotate", exact: true }).click();
  await rowKeyA
    .getByLabel("Confirm password to rotate Pending Rotation Key A")
    .fill(password);

  let failFirstInventory = true;
  await pA.route("**/api/v1/api-keys/*/rotate", async (route) => {
    const parsed = JSON.parse(route.request().postData() ?? "{}") as {
      operationId: string;
    };
    pendingRotAOpId = parsed.operationId;
    const targetId = route
      .request()
      .url()
      .split("/api-keys/")[1]!
      .split("/")[0]!;
    await db.query(
      `INSERT INTO api_key_operations(
         account_id, operation_id, execution_id, kind, status, target_key_id, recorded_at, expires_at
       ) VALUES ($1, $2, $3, 'rotate', 'pending', $4, clock_timestamp(), clock_timestamp() + interval '5 minutes')`,
      [paul.actor, pendingRotAOpId, randomUUID(), targetId],
    );
    await route.abort("timedout");
  });
  await pA.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET" && failFirstInventory) {
      failFirstInventory = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  await rowKeyA
    .getByRole("button", { name: "Confirm rotate", exact: true })
    .click();
  await keyDialog
    .getByText(
      /The rotation response was interrupted and active keys couldn’t be reloaded/i,
    )
    .waitFor();

  // While inventory refresh failed and unrelated rotation A is pending, Key B's uncopied token is still preserved
  assert.equal(await keyDialog.locator("input.key-secret").count(), 1);

  // Browser B revokes Key B while rotation A is STILL `pending` in PostgreSQL!
  await click(pB, "API keys");
  const rowBOnPeer = keyDialogB
    .locator(".key-row")
    .filter({ hasText: "Displayed Revoked Key B" });
  await rowBOnPeer.waitFor();
  pB.once("dialog", (d) => void d.accept());
  await rowBOnPeer.getByRole("button", { name: "Revoke", exact: true }).click();
  await rowBOnPeer.waitFor({ state: "hidden" });
  await keyDialogB.getByRole("button", { name: "Close", exact: true }).click();
  await keyDialogB.waitFor({ state: "hidden" });

  // Browser A clicks Reload keys while rotation A is STILL pending -> inventory reports Key B revoked,
  // so Key B's plaintext token and Copy key button MUST disappear IMMEDIATELY!
  await pA.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialog
    .getByText(
      /The previous key-rotation request is still finishing on the server/i,
    )
    .waitFor();
  assert.equal(
    await keyDialog.locator("input.key-secret").count(),
    0,
    "revoked key B's plaintext token disappears immediately even while unrelated rotation A remains pending",
  );
  assert.equal(
    await keyDialog
      .getByRole("button", { name: "Copy key", exact: true })
      .count(),
    0,
  );

  // Expire rotation A's lease so Reload keys tombstones it as `cancelled` and unblocks the next step
  await db.query(
    "UPDATE api_key_operations SET expires_at = clock_timestamp() - interval '1 second' WHERE account_id = $1 AND operation_id = $2",
    [paul.actor, pendingRotAOpId],
  );
  await keyDialog
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialog.getByText("Active keys (1)").waitFor();

  // Also verify an independently EXPIRED displayed key C disappears immediately on Reload keys while an unrelated operation is pending!
  await keyDialog.getByLabel("Key name").fill("Displayed Expired Key C");
  await keyDialog.getByLabel("Current password").fill(password);
  await keyDialog
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialog.getByLabel("API key for Displayed Expired Key C").waitFor();
  const keyCId = ((await paul.call("/api-keys")) as ApiKeySummary[]).find(
    (k) => k.name === "Displayed Expired Key C",
  )!.id;

  let lockRotA2: Awaited<ReturnType<typeof holdAccountShareLock>> | undefined;
  let serverRotA2Promise!: Promise<Response>;
  try {
    pA.once("dialog", (d) => void d.accept());
    const replRowA = keyDialog
      .locator(".key-row")
      .filter({ hasText: "Pending Rotation Key A" })
      .first();
    await replRowA.getByRole("button", { name: "Rotate", exact: true }).click();
    await replRowA
      .getByLabel("Confirm password to rotate Pending Rotation Key A")
      .fill(password);

    await pA.route("**/api/v1/api-keys/*/rotate", async (route) => {
      lockRotA2 = await holdAccountShareLock(paul.actor);
      const cookie = await cookieHeaderA();
      serverRotA2Promise = fetch(route.request().url(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CMS": "1",
          "X-Expected-Account-Id": paul.actor,
          cookie,
        },
        body: route.request().postData() ?? "{}",
      });
      await lockRotA2.waitForBlocked();
      // Expire Key C BEFORE the interrupted rotation's automatic Reload keys inventory check runs!
      await db.query(
        "UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE id = $1",
        [keyCId],
      );
      await route.abort("timedout");
    });

    await replRowA
      .getByRole("button", { name: "Confirm rotate", exact: true })
      .click();
    await keyDialog
      .getByText(
        /The previous key-rotation request is still finishing on the server/i,
      )
      .waitFor();
    assert.equal(
      await keyDialog.locator("input.key-secret").count(),
      0,
      "expired key C's plaintext token disappears immediately when inventory reload runs alongside an unrelated pending operation",
    );
    assert.equal(
      await keyDialog
        .getByRole("button", { name: "Copy key", exact: true })
        .count(),
      0,
    );

    await lockRotA2!.release();
    assert.equal((await serverRotA2Promise).status, 201);
  } finally {
    await lockRotA2?.release();
  }
  await pA.unrouteAll({ behavior: "ignoreErrors" });

  let discardPrompts = 0;
  pA.on("dialog", (d) => {
    discardPrompts++;
    void d.accept();
  });
  await keyDialog.getByRole("button", { name: "Close", exact: true }).click();
  await keyDialog.waitFor({ state: "hidden" });
  assert.equal(discardPrompts, 0);
});

test("confirmed authentication loss forgets offline user/last identity immediately even if the tab closes without modal dismissal while preserving newer tab identities and queued edits, and replayed revoke-all receipts never mark newer peer-issued keys revoked on failed reload", async (t) => {
  const { origin, db, client, password } = await fixture(t);
  const paul = await client("paul");
  const editor = await client("editor");
  const privateNoteId = randomUUID();
  const editorNoteId = randomUUID();
  await paul.call(`${paul.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: privateNoteId,
    baseVersion: "0",
    data: { parentId: null, body: "Paul private offline-cached note" },
  });
  await editor.call(`${editor.path}/commands`, {
    op: "create",
    mutationId: randomUUID(),
    itemId: editorNoteId,
    baseVersion: "0",
    data: { parentId: null, body: "Editor newer remembered workspace note" },
  });

  const browser = await chromium.launch();
  const ctxA = await browser.newContext();
  const ctxPeer = await browser.newContext();
  ctxA.setDefaultTimeout(10000);
  ctxPeer.setDefaultTimeout(10000);
  const errors: string[] = [];
  ctxA.on("page", (pg) => {
    pg.on("pageerror", (e) => errors.push("A:" + e.name + ": " + e.message));
  });
  ctxPeer.on("page", (pg) => {
    pg.on("pageerror", (e) => errors.push("Peer:" + e.name + ": " + e.message));
  });
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  const signInTab = async (ctx: typeof ctxA, user: string) => {
    await ctx.clearCookies();
    const pg = await ctx.newPage();
    await pg.setViewportSize({ width: 390, height: 840 });
    await pg.goto(origin + "/login");
    await pg.getByLabel("Username").fill(user);
    await pg.getByLabel("Password").fill(password);
    await click(pg, "Sign in");
    await load(pg);
    return pg;
  };

  // --- PART 1 (Finding 1): Confirmed auth loss across Account modal, API keys modal, AND background Sync
  // immediately forgets `user/last` even when the tab closes WITHOUT dismissing the modal! ---
  for (const detector of [
    "account_modal",
    "api_keys_modal",
    "background_sync",
  ] as const) {
    const tab = await signInTab(ctxA, "paul");
    await expandMobileSidebar(tab);
    await tab.getByText("Paul private offline-cached note").first().waitFor();

    // If testing draft recovery on the final detector pass, enqueue an unsaved edit before auth loss!
    let heldQueuedDraft:
      { mutationId: string; baseVersion: string } | undefined;
    let releaseHeldDraft401: (() => void) | undefined;
    if (detector === "background_sync") {
      const draft401Gate = new Promise<void>((r) => {
        releaseHeldDraft401 = r;
      });
      let holdDraft = true;
      await tab.route("**/api/v1/workspaces/*/commands", async (route) => {
        if (holdDraft) {
          holdDraft = false;
          const body = JSON.parse(route.request().postData() ?? "{}") as {
            mutationId: string;
            baseVersion: string;
          };
          heldQueuedDraft = {
            mutationId: body.mutationId,
            baseVersion: body.baseVersion,
          };
          await draft401Gate;
          await route.fulfill({
            status: 401,
            contentType: "application/json",
            body: JSON.stringify({ code: "unauthenticated" }),
          });
          return;
        }
        await route.continue();
      });
      await click(tab, "Paul private offline-cached note");
      await tab
        .locator("textarea")
        .fill("Paul draft preserved across undismissed tab close");
      for (let i = 0; i < 300 && !heldQueuedDraft; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(heldQueuedDraft?.mutationId);
    }

    if (detector === "account_modal") {
      await click(tab, "Account");
      const acc = tab.getByRole("dialog", { name: "Account & security" });
      await acc.getByText(/Active sessions \(\d+\)/).waitFor();
      await tab.route("**/api/v1/sessions", async (route) => {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ code: "unauthenticated" }),
        });
      });
      await acc
        .getByRole("button", { name: "Reload sessions", exact: true })
        .click();
      await acc
        .getByRole("button", { name: "Sign in again", exact: true })
        .waitFor();
    } else if (detector === "api_keys_modal") {
      await click(tab, "API keys");
      const kd = tab.getByRole("dialog", { name: "API keys" });
      await kd.getByText("No active API keys.").waitFor();
      await tab.route("**/api/v1/api-keys", async (route) => {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ code: "unauthenticated" }),
        });
      });
      await kd
        .getByRole("button", { name: "Reload keys", exact: true })
        .click();
      await kd
        .getByRole("button", { name: "Sign in again", exact: true })
        .waitFor();
    } else {
      await click(tab, "API keys");
      const kd = tab.getByRole("dialog", { name: "API keys" });
      await kd.getByText("No active API keys.").waitFor();
      await tab.route("**/api/v1/me", async (route) => {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ code: "unauthenticated" }),
        });
      });
      releaseHeldDraft401?.();
      await kd
        .getByRole("button", { name: "Sign in again", exact: true })
        .waitFor();
    }

    // Give IndexedDB `remember(undefined, paul.actor)` microtask a moment to commit, then close the tab WITHOUT dismissing the modal!
    await tab.evaluate(() => new Promise((r) => setTimeout(r, 30)));
    await tab.close();

    // 1. Reopen a tab and simulate offline startup (`navigator.onLine === false` + aborted `/me`) ->
    // MUST NOT restore Paul's private workspace!
    const offlineTab = await ctxA.newPage();
    await offlineTab.setViewportSize({ width: 390, height: 840 });
    await offlineTab.addInitScript(
      `Object.defineProperty(Navigator.prototype, "onLine", { configurable: true, get() { return false; } });`,
    );
    await offlineTab.route("**/api/v1/me", async (route) => {
      await route.abort("internetdisconnected");
    });
    await offlineTab.goto(origin);
    await offlineTab
      .getByRole("button", { name: "Workspace", exact: true })
      .filter({ hasText: "Temporary" })
      .waitFor();
    assert.equal(
      await offlineTab.getByText("Paul private offline-cached note").count(),
      0,
      `offline reopen after ${detector} auth loss must not restore forgotten offline identity`,
    );
    await offlineTab.close();

    // 2. Separately reopen online while `/me` is unavailable (HTTP 503) -> MUST NOT restore Paul's private workspace!
    const unavailableTab = await ctxA.newPage();
    await unavailableTab.setViewportSize({ width: 390, height: 840 });
    await unavailableTab.route("**/api/v1/me", async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
    });
    await unavailableTab.goto(origin);
    await unavailableTab
      .getByRole("button", { name: "Workspace", exact: true })
      .filter({ hasText: "Temporary" })
      .waitFor();
    assert.equal(
      await unavailableTab
        .getByText("Paul private offline-cached note")
        .count(),
      0,
      `503 /me reopen after ${detector} auth loss must not restore forgotten offline identity`,
    );
    await unavailableTab.close();

    // On the final pass, sign back into Paul and verify Paul's queued draft recovers with original mutationId and baseVersion!
    if (detector === "background_sync") {
      const recoveryTab = await ctxA.newPage();
      await recoveryTab.setViewportSize({ width: 390, height: 840 });
      const recoveredMutations: { mutationId: string; baseVersion: string }[] =
        [];
      await recoveryTab.route(
        "**/api/v1/workspaces/*/commands",
        async (route) => {
          const body = JSON.parse(route.request().postData() ?? "{}") as {
            mutationId: string;
            baseVersion: string;
          };
          recoveredMutations.push({
            mutationId: body.mutationId,
            baseVersion: body.baseVersion,
          });
          await route.continue();
        },
      );
      await ctxA.clearCookies();
      await recoveryTab.goto(origin + "/login");
      await recoveryTab.getByLabel("Username").fill("paul");
      await recoveryTab.getByLabel("Password").fill(password);
      await click(recoveryTab, "Sign in");
      await load(recoveryTab);
      await expandMobileSidebar(recoveryTab);
      await recoveryTab
        .getByText("Paul draft preserved across undismissed tab close")
        .first()
        .waitFor();
      await recoveryTab.getByText("Synced").waitFor();
      assert.deepEqual(recoveredMutations, [heldQueuedDraft]);
      await recoveryTab.close();
    }
  }

  // 1b. Newer identity remembered by another tab (`editor`) survives stale tab (`paul`) authentication-loss handling!
  const stalePaulTab = await signInTab(ctxA, "paul");
  await click(stalePaulTab, "Account");
  const staleAcc = stalePaulTab.getByRole("dialog", {
    name: "Account & security",
  });
  await staleAcc.getByText(/Active sessions \(\d+\)/).waitFor();

  // Another tab in the same browser context signs in as `editor` (with BroadcastChannel muted so stalePaulTab discovers the switch via HTTP 403 wrong_account), updating IndexedDB `user/last` to `editor`!
  await ctxA.clearCookies();
  const newerEditorTab = await ctxA.newPage();
  await newerEditorTab.setViewportSize({ width: 390, height: 840 });
  await newerEditorTab.addInitScript(
    `BroadcastChannel.prototype.postMessage = function () {};`,
  );
  await newerEditorTab.goto(origin + "/login");
  await newerEditorTab.getByLabel("Username").fill("editor");
  await newerEditorTab.getByLabel("Password").fill(password);
  await click(newerEditorTab, "Sign in");
  await load(newerEditorTab);
  await expandMobileSidebar(newerEditorTab);
  await newerEditorTab
    .getByText("Editor newer remembered workspace note")
    .first()
    .waitFor();
  await newerEditorTab.close();

  // Stale Paul tab now hits wrong_account (because cookie belongs to `editor`) -> calls remember(undefined, paul.actor),
  // which MUST NOT erase `editor`'s newer `user/last` identity!
  await staleAcc
    .getByRole("button", { name: "Reload sessions", exact: true })
    .click();
  await staleAcc
    .getByRole("button", { name: "Reload page", exact: true })
    .waitFor();
  await stalePaulTab.evaluate(() => new Promise((r) => setTimeout(r, 30)));
  await stalePaulTab.close();

  // Reopen with `/me` unavailable (503) -> `editor`'s newer offline identity IS preserved and restored (never Paul's)!
  const editorOfflineCheck = await ctxA.newPage();
  await editorOfflineCheck.setViewportSize({ width: 390, height: 840 });
  await editorOfflineCheck.route("**/api/v1/me", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ code: "unavailable" }),
    });
  });
  await editorOfflineCheck.goto(origin);
  await expandMobileSidebar(editorOfflineCheck);
  await editorOfflineCheck
    .getByText("Editor newer remembered workspace note")
    .first()
    .waitFor();
  assert.equal(
    await editorOfflineCheck
      .getByText("Paul draft preserved across undismissed tab close")
      .count(),
    0,
  );
  await editorOfflineCheck.close();

  // --- PART 2 (Finding 2): Replayed revoke-all receipt after a second session issues a newer key + failed post-retry reload ---
  const pPaul = await signInTab(ctxA, "paul");
  const pPeer = await signInTab(ctxPeer, "paul");
  const keyDialogA = pPaul.getByRole("dialog", { name: "API keys" });
  const keyDialogPeer = pPeer.getByRole("dialog", { name: "API keys" });

  await click(pPaul, "API keys");
  await keyDialogA.getByText("No active API keys.").waitFor();
  await keyDialogA.getByLabel("Key name").fill("Pre-Revoke-All Key 1");
  await keyDialogA.getByLabel("Current password").fill(password);
  await keyDialogA
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialogA.getByLabel("API key for Pre-Revoke-All Key 1").waitFor();
  pPaul.once("dialog", (d) => void d.accept());
  await keyDialogA.getByRole("button", { name: "Done", exact: true }).click();

  // Step 1 & 2: First revoke-all is interrupted while pending on the server; initial reconciliation sees `pending`
  let revokeAllOpId = "";
  let revokeAllExecId = "";
  let revokeAllAttempt = 0;
  let postRetryInventoryFail = false;
  await pPaul.route("**/api/v1/api-keys/revoke-all", async (route) => {
    revokeAllAttempt++;
    const parsed = JSON.parse(route.request().postData() ?? "{}") as {
      operationId: string;
    };
    if (revokeAllAttempt === 1) {
      revokeAllOpId = parsed.operationId;
      revokeAllExecId = randomUUID();
      await db.query(
        `INSERT INTO api_key_operations(
           account_id, operation_id, execution_id, kind, status, recorded_at, expires_at
         ) VALUES ($1, $2, $3, 'revoke_all', 'pending', clock_timestamp(), clock_timestamp() + interval '5 minutes')`,
        [paul.actor, revokeAllOpId, revokeAllExecId],
      );
      await route.abort("timedout");
      return;
    }
    // Attempt 2 replays the SAME operationId against the real server!
    assert.equal(parsed.operationId, revokeAllOpId);
    postRetryInventoryFail = true;
    const resp = await route.fetch();
    assert.equal(resp.status(), 200);
    await route.fulfill({ response: resp });
  });

  let interleaveCommitAndNewKey = false;
  let newerPeerToken = "";
  await pPaul.route("**/api/v1/api-keys/operations/*", async (route) => {
    if (interleaveCommitAndNewKey) {
      interleaveCommitAndNewKey = false;
      // 1. Initial status lookup runs BEFORE the pending revoke-all commits!
      const pendingResp = await route.fetch();
      assert.equal(pendingResp.status(), 200);
      // 2. Now the original revoke-all commits in PostgreSQL (revoking Key 1), AND Peer session creates Key 2 afterward!
      await db.query(
        `UPDATE api_keys SET revoked_at = clock_timestamp() WHERE account_id = $1 AND revoked_at IS NULL`,
        [paul.actor],
      );
      await db.query(
        `UPDATE api_key_operations
         SET status = 'committed', revoked_count = 1, recorded_at = clock_timestamp(), expires_at = clock_timestamp() + interval '24 hours'
         WHERE account_id = $1 AND operation_id = $2 AND execution_id = $3`,
        [paul.actor, revokeAllOpId, revokeAllExecId],
      );
      await click(pPeer, "API keys");
      await keyDialogPeer.getByText("No active API keys.").waitFor();
      await keyDialogPeer
        .getByLabel("Key name")
        .fill("Post-Revoke-All Newer Key 2");
      await keyDialogPeer.getByLabel("Current password").fill(password);
      await keyDialogPeer
        .getByRole("button", { name: "Create API key", exact: true })
        .click();
      newerPeerToken = await keyDialogPeer
        .getByLabel("API key for Post-Revoke-All Newer Key 2")
        .inputValue();
      assert.match(newerPeerToken, /^cms_k1_/);

      // Fulfill status lookup with the pre-commit `pending` response so GET /api-keys loads Key 2 while op stays unresolved!
      await route.fulfill({ response: pendingResp });
      return;
    }
    await route.continue();
  });
  await pPaul.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET" && postRetryInventoryFail) {
      postRetryInventoryFail = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  pPaul.once("dialog", (d) => void d.accept());
  await keyDialogA
    .getByRole("button", { name: "Revoke all API keys", exact: true })
    .click();
  await keyDialogA
    .getByText(
      /The previous revoke-all request is still finishing on the server/i,
    )
    .waitFor();

  // Step 3 & 4: Reload keys interleaves initial status `pending` -> server commit + Peer Key 2 creation -> GET /api-keys loads Key 2!
  interleaveCommitAndNewKey = true;
  await keyDialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialogA
    .locator(".key-row")
    .filter({ hasText: "Post-Revoke-All Newer Key 2" })
    .waitFor();

  // Step 5: User retries Revoke all API keys (replaying original operationId!) AND post-retry GET /api-keys fails (503)!
  let retryDialogPrompt = "";
  pPaul.once("dialog", (d) => {
    retryDialogPrompt = d.message();
    void d.accept();
  });
  await keyDialogA
    .getByRole("button", { name: "Revoke all API keys", exact: true })
    .click();
  assert.match(
    retryDialogPrompt,
    /Retry the previous revoke-all request.*may still be active/i,
  );
  const replayAlertText = await keyDialogA
    .locator('[role="alert"]')
    .textContent();
  assert.match(
    replayAlertText ?? "",
    /The previous revoke-all request completed\. Newer API keys may still be active\. Reload keys to verify the current list\./,
  );
  assert.doesNotMatch(
    replayAlertText ?? "",
    /All active API keys were revoked/i,
  );

  // Step 6a: Newer Key 2 is STILL live and usable on the server!
  const meWithNewerKey = await fetch(`${origin}/api/v1/me`, {
    headers: { Authorization: `Bearer ${newerPeerToken}` },
  });
  assert.equal(meWithNewerKey.status, 200);

  // Step 6b: Browser A MUST show unverified state — NEVER "No active API keys." or "Active keys (0)", and NEVER list Key 2 under Revoked!
  await keyDialogA
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(await keyDialogA.getByText("No active API keys.").count(), 0);
  assert.equal(await keyDialogA.getByText("Active keys (0)").count(), 0);
  assert.equal(
    await keyDialogA.getByText(/Revoked or expired keys/).count(),
    0,
  );

  // Step 7: Subsequent Reload keys recovers the authoritative inventory showing Key 2 active and Key 1 revoked,
  // and a fresh Revoke all API keys operation revokes Key 2 and rejects its token!
  await pPaul.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialogA.getByText("Active keys (1)").waitFor();
  await keyDialogA
    .locator(".key-row")
    .filter({ hasText: "Post-Revoke-All Newer Key 2" })
    .getByRole("button", { name: "Revoke", exact: true })
    .waitFor();
  await keyDialogA.getByText("Revoked or expired keys (1)").click();
  const revokedRowsText = await keyDialogA.locator("details").textContent();
  assert.match(revokedRowsText ?? "", /Pre-Revoke-All Key 1/);
  assert.doesNotMatch(revokedRowsText ?? "", /Post-Revoke-All Newer Key 2/);

  let freshRevokeAllPrompt = "";
  pPaul.once("dialog", (d) => {
    freshRevokeAllPrompt = d.message();
    void d.accept();
  });
  await keyDialogA
    .getByRole("button", { name: "Revoke all API keys", exact: true })
    .click();
  assert.match(
    freshRevokeAllPrompt,
    /Revoke all active API keys for this account/i,
  );
  await keyDialogA.getByText("Active keys (0)").waitFor();
  await keyDialogA.getByText("No active API keys.").waitFor();
  await keyDialogA.getByText("Revoked or expired keys (2)").waitFor();
  const rejectedAfterFreshRevokeAll = await fetch(`${origin}/api/v1/me`, {
    headers: { Authorization: `Bearer ${newerPeerToken}` },
  });
  assert.equal(rejectedAfterFreshRevokeAll.status, 401);

  // --- PART 3 (Round 29 Finding 2): Retained inventory across failed manual reload or failed post-revocation reload
  // NEVER claims "Active keys (0)" or "No active API keys.", labels Last known keys vs Locally updated keys accurately,
  // and recovers + revokes surviving peer credentials! ---
  // 3a. Empty verified inventory -> Peer creates Key 3 -> Browser A manual Reload keys fails (503) ->
  // shows "Last known keys" + unverified body, NEVER "Active keys (0)" or "No active API keys."!
  pPeer.once("dialog", (d) => void d.accept());
  await keyDialogPeer
    .getByRole("button", { name: "Done", exact: true })
    .click();
  await keyDialogPeer
    .getByLabel("Key name")
    .fill("Peer Key During Empty Reload Failure");
  await keyDialogPeer.getByLabel("Current password").fill(password);
  await keyDialogPeer
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  const peerKey3Token = await keyDialogPeer
    .getByLabel("API key for Peer Key During Empty Reload Failure")
    .inputValue();

  let failManualEmptyReload = true;
  await pPaul.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET" && failManualEmptyReload) {
      failManualEmptyReload = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  await keyDialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialogA
    .getByText(/Couldn’t load API keys\. Check your connection/i)
    .waitFor();
  await keyDialogA
    .getByRole("heading", { name: "Last known keys", exact: true })
    .waitFor();
  await keyDialogA
    .getByText(
      /Couldn’t verify current API keys with the server—showing last known credentials/i,
    )
    .waitFor();
  await keyDialogA
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(await keyDialogA.getByText("No active API keys.").count(), 0);
  assert.equal(await keyDialogA.getByText("Active keys (0)").count(), 0);
  assert.equal(
    await keyDialogA.getByText(/Showing locally updated credentials/i).count(),
    0,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${peerKey3Token}` },
      })
    ).status,
    200,
  );

  // Follow with successful Reload keys -> Peer Key 3 appears under Active keys (1), then revoke it!
  await pPaul.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialogA.getByText("Active keys (1)").waitFor();
  const rowKey3 = keyDialogA
    .locator(".key-row")
    .filter({ hasText: "Peer Key During Empty Reload Failure" });
  pPaul.once("dialog", (d) => void d.accept());
  await rowKey3.getByRole("button", { name: "Revoke", exact: true }).click();
  await keyDialogA.getByText("Active keys (0)").waitFor();
  await keyDialogA.getByText("No active API keys.").waitFor();
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${peerKey3Token}` },
      })
    ).status,
    401,
  );

  // 3b. Browser A has 1 locally known key -> Peer creates Key 4 -> Browser A revokes its last locally known key and post-revocation reload fails (503) ->
  // shows "Locally updated keys" + unverified body, NEVER "Active keys (0)" or "No active API keys."!
  await keyDialogA.getByLabel("Key name").fill("Last Local Known Key");
  await keyDialogA.getByLabel("Current password").fill(password);
  await keyDialogA
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  await keyDialogA.getByLabel("API key for Last Local Known Key").waitFor();
  pPaul.once("dialog", (d) => void d.accept());
  await keyDialogA.getByRole("button", { name: "Done", exact: true }).click();
  await keyDialogA.getByText("Active keys (1)").waitFor();

  pPeer.once("dialog", (d) => void d.accept());
  await keyDialogPeer
    .getByRole("button", { name: "Done", exact: true })
    .click();
  await keyDialogPeer
    .getByLabel("Key name")
    .fill("Surviving Peer Key After Single Revoke");
  await keyDialogPeer.getByLabel("Current password").fill(password);
  await keyDialogPeer
    .getByRole("button", { name: "Create API key", exact: true })
    .click();
  const peerKey4Token = await keyDialogPeer
    .getByLabel("API key for Surviving Peer Key After Single Revoke")
    .inputValue();

  let failPostSingleRevokeReload = true;
  await pPaul.route("**/api/v1/api-keys", async (route) => {
    if (route.request().method() === "GET" && failPostSingleRevokeReload) {
      failPostSingleRevokeReload = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  pPaul.once("dialog", (d) => void d.accept());
  await keyDialogA
    .locator(".key-row")
    .filter({ hasText: "Last Local Known Key" })
    .getByRole("button", { name: "Revoke", exact: true })
    .click();
  await keyDialogA
    .getByText(/API key revoked, but the full key list couldn’t be reloaded/i)
    .waitFor();
  await keyDialogA
    .getByRole("heading", { name: "Locally updated keys", exact: true })
    .waitFor();
  await keyDialogA
    .getByText(/Showing locally updated credentials—click Reload keys/i)
    .waitFor();
  await keyDialogA
    .getByText(/Active API keys couldn’t be verified\. Use Reload keys/i)
    .waitFor();
  assert.equal(await keyDialogA.getByText("No active API keys.").count(), 0);
  assert.equal(await keyDialogA.getByText("Active keys (0)").count(), 0);
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${peerKey4Token}` },
      })
    ).status,
    200,
  );

  // Follow with successful Reload keys -> Surviving Peer Key 4 appears under Active keys (1), then revoke it!
  await pPaul.unrouteAll({ behavior: "ignoreErrors" });
  await keyDialogA
    .getByRole("button", { name: "Reload keys", exact: true })
    .click();
  await keyDialogA.getByText("Active keys (1)").waitFor();
  pPaul.once("dialog", (d) => void d.accept());
  await keyDialogA
    .locator(".key-row")
    .filter({ hasText: "Surviving Peer Key After Single Revoke" })
    .getByRole("button", { name: "Revoke", exact: true })
    .click();
  await keyDialogA.getByText("Active keys (0)").waitFor();
  await keyDialogA.getByText("No active API keys.").waitFor();
  assert.equal(
    (
      await fetch(`${origin}/api/v1/me`, {
        headers: { Authorization: `Bearer ${peerKey4Token}` },
      })
    ).status,
    401,
  );
});
