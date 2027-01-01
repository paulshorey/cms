import { expandMobileSidebar, headerAction, pick } from "./picker.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import type { EditorLeaseStatus, Snapshot } from "@cms/core/model";
import { fixture } from "./fixture.ts";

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
const status = (p: Page, text: string) =>
  p.getByRole("status").filter({ hasText: text }).waitFor();
const input = (p: Page) => p.getByLabel("Text", { exact: true });

async function signIn(
  p: Page,
  origin: string,
  password: string,
  username = "paul",
) {
  await p.goto(origin + "/login");
  await p.getByLabel("Username").fill(username);
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
}

async function createItem(p: Page, body: string, action = "+ New item") {
  if (action === "+ Child" || action === "+ Sibling") {
    await p.locator("main button.item-options").click();
    const menu = p.getByRole("dialog", { name: /^Options for / });
    await menu.waitFor();
    await menu.getByRole("button", { name: action, exact: true }).click();
  } else {
    if (action === "+ New item") await expandMobileSidebar(p);
    await click(p, action);
  }
  await input(p).fill(body);
}

test("editor-lease HTTP API: session-only, claim/block/force/release, X-Editor-Id enforcement, per-workspace & account isolation, and session/membership release", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paulA = await client("paul");
  const paulB = await client("paul");
  const editor = await client("editor");
  const outsider = await client("other");
  const w = paulA.w;

  // Add editor to paul's workspace.
  await paulA.call(
    `/workspaces/${w}/members/${editor.actor}`,
    {
      role: "editor",
    },
    200,
    "PUT",
  );

  // Mint a write API key for paul to verify API keys stay session-gated on editor-lease
  // and unaffected on content writes.
  const keyResp = await paulA.call(
    "/api-keys",
    {
      name: "Automation",
      scope: "write",
      allWorkspaces: true,
      currentPassword: password,
    },
    201,
  );
  const bearerToken: string = keyResp.token;
  const bearerCall = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(origin + "/api/v1" + path, {
      method,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  // API keys get 403 session_required on editor-lease endpoints.
  const editorA = randomUUID();
  const editorB = randomUUID();
  const editorB2 = randomUUID();
  const editorC = randomUUID();
  assert.equal((await bearerCall(`/workspaces/${w}/editor-lease`)).status, 403);
  assert.equal(
    (
      await bearerCall(`/workspaces/${w}/editor-lease`, "POST", {
        editorId: editorA,
      })
    ).body.code,
    "session_required",
  );
  assert.equal(
    (
      await bearerCall(`/workspaces/${w}/editor-lease/release`, "POST", {
        editorId: editorA,
        epoch: "1",
      })
    ).body.code,
    "session_required",
  );

  // Outsider gets 404 on GET/POST editor-lease.
  await outsider.call(`/workspaces/${w}/editor-lease`, undefined, 404);
  await outsider.call(
    `/workspaces/${w}/editor-lease`,
    { editorId: editorA },
    404,
  );

  // Initial status before any claim.
  const initial: EditorLeaseStatus = await paulA.call(
    `/workspaces/${w}/editor-lease`,
  );
  assert.deepEqual(initial, {
    workspaceId: w,
    active: false,
    owner: false,
    epoch: "0",
    claimedAt: null,
  });

  // Device A claims lease -> epoch "1".
  const claimedA: EditorLeaseStatus = await paulA.call(
    `/workspaces/${w}/editor-lease`,
    { editorId: editorA },
  );
  assert.equal(claimedA.active, true);
  assert.equal(claimedA.owner, true);
  assert.equal(claimedA.epoch, "1");

  // Idempotent retry by Device A keeps epoch "1".
  const retryA: EditorLeaseStatus = await paulA.call(
    `/workspaces/${w}/editor-lease`,
    { editorId: editorA },
  );
  assert.equal(retryA.owner, true);
  assert.equal(retryA.epoch, "1");

  // Device B non-forced claim sees Device A holds active lease.
  const blockedB: EditorLeaseStatus = await paulB.call(
    `/workspaces/${w}/editor-lease`,
    { editorId: editorB, force: false },
  );
  assert.equal(blockedB.active, true);
  assert.equal(blockedB.owner, false);
  assert.equal(blockedB.epoch, "1");

  // Raw session fetch helper with X-Editor-Id header.
  const callWithEditor = async (
    cookieJar: string,
    actorId: string,
    path: string,
    body: unknown,
    editorHeader?: string,
  ) => {
    const res = await fetch(origin + "/api/v1" + path, {
      method: "POST",
      headers: {
        Cookie: cookieJar,
        "X-CMS": "1",
        "X-Expected-Account-Id": actorId,
        "Content-Type": "application/json",
        ...(editorHeader ? { "X-Editor-Id": editorHeader } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  // Sign in dedicated sessions so we can read raw Set-Cookie headers cleanly.
  const loginRaw = async (username: string) => {
    const res = await fetch(origin + "/api/v1/login", {
      method: "POST",
      headers: { "X-CMS": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.getSetCookie()[0].split(";")[0];
    const data = (await res.json()) as { accountId: string };
    return { cookie, accountId: data.accountId };
  };
  const rawA = await loginRaw("paul");
  const rawB = await loginRaw("paul");

  // Invalid X-Editor-Id header returns 422.
  const badHeader = await callWithEditor(
    rawA.cookie,
    rawA.accountId,
    `/workspaces/${w}/commands`,
    {
      op: "create",
      mutationId: randomUUID(),
      itemId: randomUUID(),
      baseVersion: "0",
      data: { parentId: null, body: "Invalid header" },
    },
    "not-a-uuid",
  );
  assert.equal(badHeader.status, 422);

  // Device A writes with matching X-Editor-Id -> succeeds!
  const itemA = randomUUID();
  const mutA = randomUUID();
  const okA = await callWithEditor(
    rawA.cookie,
    rawA.accountId,
    `/workspaces/${w}/commands`,
    {
      op: "create",
      mutationId: mutA,
      itemId: itemA,
      baseVersion: "0",
      data: { parentId: null, body: "From Device A" },
    },
    editorA,
  );
  assert.equal(okA.status, 200);

  // Device B writes with non-owner X-Editor-Id -> 409 editor_superseded on single, batch, and attachment!
  const rejSingle = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/commands`,
    {
      op: "create",
      mutationId: randomUUID(),
      itemId: randomUUID(),
      baseVersion: "0",
      data: { parentId: null, body: "Should fail" },
    },
    editorB,
  );
  assert.equal(rejSingle.status, 409);
  assert.equal(rejSingle.body.code, "editor_superseded");

  const rejBatch = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/commands/batch`,
    {
      batchId: randomUUID(),
      commands: [
        {
          op: "create",
          mutationId: randomUUID(),
          itemId: randomUUID(),
          baseVersion: "0",
          data: { parentId: null, body: "Batch should fail" },
        },
      ],
    },
    editorB,
  );
  assert.equal(rejBatch.status, 409);
  assert.equal(rejBatch.body.code, "editor_superseded");

  const uploadForm = new FormData();
  uploadForm.append("mutationId", randomUUID());
  uploadForm.append("baseVersion", "1");
  uploadForm.append(
    "file",
    new Blob(["hello"], { type: "text/plain" }),
    "note.txt",
  );
  const rejUploadRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/items/${itemA}/attachments`,
    {
      method: "POST",
      headers: {
        Cookie: rawB.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": rawB.accountId,
        "X-Editor-Id": editorB,
      },
      body: uploadForm,
    },
  );
  assert.equal(rejUploadRes.status, 409);
  assert.equal((await rejUploadRes.json()).code, "editor_superseded");

  // API key writes still succeed regardless of active human editor lease!
  const apiItem = randomUUID();
  const apiWrite = await bearerCall(`/workspaces/${w}/commands`, "POST", {
    op: "create",
    mutationId: randomUUID(),
    itemId: apiItem,
    baseVersion: "0",
    data: { parentId: null, body: "From API key" },
  });
  assert.equal(apiWrite.status, 200);

  // Another user (editor) in the same shared workspace claims their own independent lease!
  const editorUserLeaseId = randomUUID();
  const editorClaim: EditorLeaseStatus = await editor.call(
    `/workspaces/${w}/editor-lease`,
    { editorId: editorUserLeaseId },
  );
  assert.equal(editorClaim.owner, true);
  assert.equal(editorClaim.epoch, "1");
  // Paul's lease is completely unaffected!
  const paulStillOwner: EditorLeaseStatus = await paulA.call(
    `/workspaces/${w}/editor-lease?editorId=${editorA}`,
  );
  assert.equal(paulStillOwner.owner, true);

  // Device B force-claims -> epoch "2"; Device A is now superseded.
  const forcedB = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/editor-lease`,
    { editorId: editorB, force: true },
  );
  assert.equal(forcedB.status, 200);
  assert.equal(forcedB.body.owner, true);
  assert.equal(forcedB.body.epoch, "2");

  const statusAfterForce: EditorLeaseStatus = await paulA.call(
    `/workspaces/${w}/editor-lease?editorId=${editorA}`,
  );
  assert.equal(statusAfterForce.active, true);
  assert.equal(statusAfterForce.owner, false);
  assert.equal(statusAfterForce.epoch, "2");

  // Device A's NEW write is rejected, while replaying its ALREADY-COMMITTED mutationId returns 200 receipt!
  const replayA = await callWithEditor(
    rawA.cookie,
    rawA.accountId,
    `/workspaces/${w}/commands`,
    {
      op: "create",
      mutationId: mutA,
      itemId: itemA,
      baseVersion: "0",
      data: { parentId: null, body: "From Device A" },
    },
    editorA,
  );
  assert.equal(replayA.status, 200);
  assert.equal(replayA.body.mutationId, mutA);

  const newWriteA = await callWithEditor(
    rawA.cookie,
    rawA.accountId,
    `/workspaces/${w}/commands`,
    {
      op: "setText",
      mutationId: randomUUID(),
      itemId: itemA,
      baseVersion: "1",
      data: { body: "Should be superseded" },
    },
    editorA,
  );
  assert.equal(newWriteA.status, 409);
  assert.equal(newWriteA.body.code, "editor_superseded");

  // Same-browser reload/close continuity via previousEditorId succeeds without force.
  const continuity = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/editor-lease`,
    { editorId: editorB2, previousEditorId: editorB, force: false },
  );
  assert.equal(continuity.status, 200);
  assert.equal(continuity.body.owner, true);
  assert.equal(continuity.body.epoch, "3");

  // Stale release for old epoch "2" does NOT release epoch "3".
  const staleRelease = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/editor-lease/release`,
    { editorId: editorB, epoch: "2" },
  );
  assert.equal(staleRelease.status, 200);
  assert.equal(staleRelease.body.released, false);

  // Matching release for epoch "3" succeeds, allowing Device C to claim without force.
  const goodRelease = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/editor-lease/release`,
    { editorId: editorB2, epoch: "3" },
  );
  assert.equal(goodRelease.status, 200);
  assert.equal(goodRelease.body.released, true);

  const claimedC = await callWithEditor(
    rawA.cookie,
    rawA.accountId,
    `/workspaces/${w}/editor-lease`,
    { editorId: editorC, force: false },
  );
  assert.equal(claimedC.status, 200);
  assert.equal(claimedC.body.owner, true);
  assert.equal(claimedC.body.epoch, "4");

  // Signing out rawA automatically releases its active lease so rawB can claim without force.
  const logoutRes = await callWithEditor(
    rawA.cookie,
    rawA.accountId,
    "/logout",
    {},
  );
  assert.equal(logoutRes.status, 200);

  const afterLogout = await callWithEditor(
    rawB.cookie,
    rawB.accountId,
    `/workspaces/${w}/editor-lease`,
    { editorId: randomUUID(), force: false },
  );
  assert.equal(afterLogout.status, 200);
  assert.equal(afterLogout.body.owner, true);
  assert.equal(afterLogout.body.epoch, "5");

  // Downgrading editor to viewer releases editor's lease and blocks editor from claiming.
  await paulA.call(
    `/workspaces/${w}/members/${editor.actor}`,
    { role: "viewer" },
    200,
    "PUT",
  );
  const viewerStatus: EditorLeaseStatus = await editor.call(
    `/workspaces/${w}/editor-lease?editorId=${editorUserLeaseId}`,
  );
  assert.equal(viewerStatus.active, false);
  assert.equal(viewerStatus.owner, false);
  await editor.call(
    `/workspaces/${w}/editor-lease`,
    { editorId: randomUUID(), force: true },
    403,
  );

  // Re-claiming the same active editorId under a new session (e.g. after natural
  // session expiry + re-sign-in) preserves epoch while rebinding session_hash so
  // revoke-others keeps this lease alive and logout releases it cleanly.
  const editorRebind = randomUUID();
  const rawRebind1 = await loginRaw("paul");
  const claimedRebind1 = await callWithEditor(
    rawRebind1.cookie,
    rawRebind1.accountId,
    `/workspaces/${w}/editor-lease`,
    { editorId: editorRebind, force: true },
  );
  assert.equal(claimedRebind1.status, 200);
  assert.equal(claimedRebind1.body.owner, true);
  assert.equal(claimedRebind1.body.epoch, "6");

  const rawRebind2 = await loginRaw("paul");
  const reclaimedSameEditor = await callWithEditor(
    rawRebind2.cookie,
    rawRebind2.accountId,
    `/workspaces/${w}/editor-lease`,
    { editorId: editorRebind, force: false },
  );
  assert.equal(reclaimedSameEditor.status, 200);
  assert.equal(reclaimedSameEditor.body.owner, true);
  assert.equal(reclaimedSameEditor.body.epoch, "6");

  // Revoking other sessions from rawRebind2 must NOT release the rebound lease
  // (and rotates rawRebind2's session cookie + rebinds its lease session_hash).
  const revokeOthersRaw = await fetch(
    origin + "/api/v1/sessions/revoke-others",
    {
      method: "POST",
      headers: {
        Cookie: rawRebind2.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": rawRebind2.accountId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    },
  );
  assert.equal(revokeOthersRaw.status, 200);
  const rotatedCookie =
    revokeOthersRaw.headers.getSetCookie()[0]?.split(";")[0] ??
    rawRebind2.cookie;
  const stillHeldRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/editor-lease?editorId=${editorRebind}`,
    {
      headers: {
        Cookie: rotatedCookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": rawRebind2.accountId,
      },
    },
  );
  assert.equal(stillHeldRes.status, 200);
  const stillHeldAfterRevokeOthers =
    (await stillHeldRes.json()) as EditorLeaseStatus;
  assert.equal(stillHeldAfterRevokeOthers.active, true);
  assert.equal(stillHeldAfterRevokeOthers.owner, true);

  // Logging out the rotated session MUST release the rebound lease.
  const logoutRebind2 = await callWithEditor(
    rotatedCookie,
    rawRebind2.accountId,
    "/logout",
    {},
  );
  assert.equal(logoutRebind2.status, 200);
  const freshCheck = await loginRaw("paul");
  const releasedRes = await fetch(
    `${origin}/api/v1/workspaces/${w}/editor-lease?editorId=${editorRebind}`,
    {
      headers: {
        Cookie: freshCheck.cookie,
        "X-CMS": "1",
        "X-Expected-Account-Id": freshCheck.accountId,
      },
    },
  );
  assert.equal(releasedRes.status, 200);
  const releasedAfterRebindLogout =
    (await releasedRes.json()) as EditorLeaseStatus;
  assert.equal(releasedAfterRebindLogout.active, false);
  assert.equal(releasedAfterRebindLogout.owner, false);
});

test("same-browser multi-tab switching (2 tabs, 3 tabs, offline draft transfer, and reload continuity)", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(8000);

  const tab1 = await ctx.newPage();
  await signIn(tab1, origin, password);
  await status(tab1, "Synced · Available offline");
  await createItem(tab1, "Original note");
  await status(tab1, "Synced");
  const itemUrl = tab1.url();

  // Open Tab 2 in the same browser -> read-only with Switch button.
  const tab2 = await ctx.newPage();
  await tab2.goto(itemUrl);
  await status(tab2, "Read only · another tab");
  assert(await input(tab2).isDisabled());
  await button(tab2, "Switch editing to this tab").waitFor();

  // Switch editing to Tab 2 -> Tab 2 becomes editable, Tab 1 immediately locks read-only!
  await click(tab2, "Switch editing to this tab");
  await status(tab2, "Synced");
  assert(await input(tab2).isEditable());
  await status(tab1, "Read only · another tab");
  assert(await input(tab1).isDisabled());
  await button(tab1, "Switch editing to this tab").waitFor();

  // Edit in Tab 2 and verify server sync.
  await input(tab2).fill("Edited in tab 2");
  await status(tab2, "Synced");

  // Open Tab 3 -> click Switch in Tab 3 -> Tab 3 gets lock (NOT Tab 1), both Tab 1 & Tab 2 are read-only!
  const tab3 = await ctx.newPage();
  await tab3.goto(itemUrl);
  await status(tab3, "Read only · another tab");
  await click(tab3, "Switch editing to this tab");
  await status(tab3, "Synced");
  assert.equal(await input(tab3).inputValue(), "Edited in tab 2");
  assert(await input(tab3).isEditable());
  await status(tab2, "Read only · another tab");
  await status(tab1, "Read only · another tab");

  // Offline same-browser handoff preserves queued edits in IndexedDB without losing keystrokes!
  await ctx.setOffline(true);
  await input(tab3).fill("Offline draft from tab 3");
  await status(tab3, "Saved on this device");

  await click(tab1, "Switch editing to this tab");
  await status(tab1, "Saved on this device");
  assert.equal(await input(tab1).inputValue(), "Offline draft from tab 3");
  assert(await input(tab1).isEditable());
  await status(tab3, "Read only · another tab");

  await input(tab1).fill("Offline draft from tab 3 + tab 1");
  await status(tab1, "Saved on this device");

  // Reconnect and sync -> Tab 1 claims server lease and saves the full offline edit!
  await ctx.setOffline(false);
  await click(tab1, "Sync");
  await status(tab1, "Synced");
  const snap: Snapshot = await paul.call(paul.path + "/snapshot");
  assert.equal(snap.items[0].body, "Offline draft from tab 3 + tab 1");

  // Close Tabs 2 & 3 and reload Tab 1 -> reload seamlessly retains edit control!
  await tab2.close();
  await tab3.close();
  await tab1.reload();
  await status(tab1, "Synced");
  assert(await input(tab1).isEditable());
});

test("cross-device switching, returning-to-page detection, live write rejection, offline draft preservation, clean close, and per-workspace independence", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const secondWorkspaceId = randomUUID();
  await paul.call("/workspaces", { id: secondWorkspaceId, name: "Work" });

  const browser = await chromium.launch();
  t.after(() => browser.close());

  const laptopCtx = await browser.newContext({
    viewport: { width: 1280, height: 840 },
  });
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 840 },
  });
  laptopCtx.setDefaultTimeout(9000);
  phoneCtx.setDefaultTimeout(9000);

  const laptop = await laptopCtx.newPage();
  const phone = await phoneCtx.newPage();

  // Laptop signs in and creates an item.
  await signIn(laptop, origin, password);
  await status(laptop, "Synced");
  await createItem(laptop, "Written on laptop");
  await status(laptop, "Synced");
  const itemUrl = laptop.url();

  // Phone (separate browser/device) signs in while Laptop is still open -> starts read-only!
  await signIn(phone, origin, password);
  await status(phone, "Read only · another device");
  await phone.goto(itemUrl);
  await status(phone, "Read only · another device");
  assert(await input(phone).isDisabled());
  await button(phone, "Switch editing to this tab").waitFor();
  assert.equal(
    await phone.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
    "390px mobile banner should not cause horizontal overflow",
  );

  // User clicks Switch on Phone -> Phone claims lease, becomes editable immediately.
  await click(phone, "Switch editing to this tab");
  await status(phone, "Synced");
  assert(await input(phone).isEditable());
  await input(phone).fill("Updated on phone");
  await status(phone, "Synced");
  await createItem(phone, "Child added on phone", "+ Child");
  await status(phone, "Synced");

  // User returns to Laptop (window focus / visibilitychange) -> Laptop checks server,
  // sees newer session, disables editing, and shows warning + Switch button!
  await laptop.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await status(laptop, "Read only · another device");
  await laptop.getByText(/Editing moved to another tab or device/).waitFor();
  assert(await input(laptop).isDisabled());
  await button(laptop, "Switch editing to this tab").waitFor();

  // Clicking Switch on Laptop refreshes data from server and disables Phone!
  await click(laptop, "Switch editing to this tab");
  await status(laptop, "Synced");
  assert.equal(await input(laptop).inputValue(), "Updated on phone");
  await laptop
    .locator("nav")
    .getByRole("button", { name: "Child added on phone", exact: true })
    .waitFor();
  assert(await input(laptop).isEditable());

  // Returning to Phone notices Laptop is now newer and disables Phone.
  await phone.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await status(phone, "Read only · another device");
  await phone.getByText(/Editing moved to another tab or device/).waitFor();

  // Switch back to Phone and save "Phone edit 2" while Laptop stays open without focusing.
  await click(phone, "Switch editing to this tab");
  await status(phone, "Synced");
  await phone.goto(itemUrl);
  await status(phone, "Synced");
  await input(phone).fill("Phone edit 2");
  await status(phone, "Synced");

  // Laptop types WITHOUT focusing first -> server rejects write with 409 editor_superseded,
  // Laptop locks read-only while preserving the unsent draft!
  await input(laptop).fill("Laptop unsent edit");
  await status(laptop, "Read only · another device");
  await laptop
    .getByText(/1 unsent change on this device will sync when you switch back/)
    .waitFor();
  assert(await input(laptop).isDisabled());
  const snapBeforeSwitch: Snapshot = await paul.call(paul.path + "/snapshot");
  assert.equal(
    snapBeforeSwitch.items.find((i) => i.body === "Phone edit 2")?.body,
    "Phone edit 2",
  );

  // Clicking Switch on Laptop reclaims lease and surfaces the conflict cleanly without losing data!
  await click(laptop, "Switch editing to this tab");
  await status(laptop, "Review needed");
  assert.equal(
    await laptop.getByLabel("Mine", { exact: true }).inputValue(),
    "Laptop unsent edit",
  );
  assert.equal(
    await laptop.getByLabel("Current", { exact: true }).inputValue(),
    "Phone edit 2",
  );
  // Also verify mid-flight 409 editor_superseded race: Phone takes over AFTER Laptop's
  // verify() check passes, right before Laptop's POST /commands hits the server!
  await click(laptop, "Use current");
  await status(laptop, "Synced");
  assert.equal(await input(laptop).inputValue(), "Phone edit 2");

  const phoneEditorId = randomUUID();
  let hijackedMidFlight = false;
  await laptop.route("**/api/v1/workspaces/*/commands", async (route) => {
    if (!hijackedMidFlight) {
      hijackedMidFlight = true;
      await paul.call(paul.path + "/editor-lease", {
        editorId: phoneEditorId,
        force: true,
      });
    }
    await route.continue();
  });
  await input(laptop).fill("Mid-flight raced edit");
  await status(laptop, "Read only · another device");
  await laptop
    .getByText(/1 unsent change on this device will sync when you switch back/)
    .waitFor();
  assert.equal(hijackedMidFlight, true);
  await laptop.unroute("**/api/v1/workspaces/*/commands");

  // Switching back on Laptop reclaims the lease and commits the preserved mid-flight edit!
  await click(laptop, "Switch editing to this tab");
  await status(laptop, "Synced");
  assert.equal(await input(laptop).inputValue(), "Mid-flight raced edit");
  const snapAfterMidFlight: Snapshot = await paul.call(paul.path + "/snapshot");
  assert.equal(
    snapAfterMidFlight.items.find((i) => i.body === "Mid-flight raced edit")
      ?.body,
    "Mid-flight raced edit",
  );

  // Per-workspace independence: Phone switches to "Work" workspace while Laptop edits "Personal".
  await pick(phone, "Workspace", secondWorkspaceId);
  await status(phone, "Synced");
  await createItem(phone, "Work item on phone");
  await status(phone, "Synced");
  // Laptop is STILL active editor on "Personal"!
  await laptop.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await status(laptop, "Synced");
  assert(await input(laptop).isEditable());

  // Closing Laptop cleanly releases "Personal" lease via keepalive pagehide so a fresh
  // Device C opens immediately editable without needing to click Switch!
  await laptop.close();
  for (let i = 0; i < 40; i++) {
    const lease: EditorLeaseStatus = await paul.call(
      paul.path + "/editor-lease",
    );
    if (!lease.active) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const releasedLease: EditorLeaseStatus = await paul.call(
    paul.path + "/editor-lease",
  );
  assert.equal(releasedLease.active, false);

  const tabletCtx = await browser.newContext();
  tabletCtx.setDefaultTimeout(9000);
  const tablet = await tabletCtx.newPage();
  await signIn(tablet, origin, password);
  await status(tablet, "Synced");
  await tablet
    .locator("nav")
    .getByRole("button", { name: "Mid-flight raced edit", exact: true })
    .click();
  assert(await input(tablet).isEditable());

  await tabletCtx.close();
  await phoneCtx.close();
  await laptopCtx.close();
});

test("offline inline editing stays open during slow /me probes, transient 500/429 lease errors show read-only feedback, bfcache self-release reclaims, and offline tab switch cannot bypass another-device lock", async (t) => {
  const { origin, password, client } = await fixture(t);
  const paul = await client("paul");
  const browser = await chromium.launch();
  t.after(() => browser.close());

  // 1. Offline inline Preview editing stays open & editable while a /me probe is in flight.
  const offlineCtx = await browser.newContext();
  offlineCtx.setDefaultTimeout(9000);
  const page = await offlineCtx.newPage();
  await signIn(page, origin, password);
  await status(page, "Synced · Available offline");
  await createItem(page, "Offline preview note");
  await status(page, "Synced");

  // Reload while offline so the tab starts unverified and transitions to explicit offline edit mode.
  await offlineCtx.setOffline(true);
  await page.reload();
  await page
    .getByRole("status")
    .filter({ hasText: /^Offline/ })
    .waitFor();

  // Intercept /me with a slow hanging probe that aborts after 1s to prove sync.busy never closes inline editors.
  let probeStarted = 0;
  let releaseProbe: (() => void) | undefined;
  let probeInFlight = new Promise<void>((r) => {
    releaseProbe = r;
  });
  await page.route("**/api/v1/me", async (route) => {
    probeStarted++;
    await probeInFlight;
    await route.abort("internetdisconnected");
  });

  await pick(page, "View", "preview");
  await page.locator(".preview-item .preview-body").first().click();
  const previewEditor = page
    .locator(".preview-item textarea.preview-textarea")
    .first();
  await previewEditor.waitFor();
  assert(await previewEditor.isEditable());

  // Trigger a focus sync + typing while /me is hanging in flight.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  for (let i = 0; i < 40 && probeStarted === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert(probeStarted >= 1, "Expected offline /me probe to be in flight");
  assert.equal(
    await previewEditor.count(),
    1,
    "Preview inline editor must stay open while offline /me probe is in flight",
  );
  assert(
    await previewEditor.isEditable(),
    "Preview inline editor must stay editable while offline /me probe is in flight",
  );
  await previewEditor.fill("Edited offline while probe in flight");
  assert.equal(
    await previewEditor.inputValue(),
    "Edited offline while probe in flight",
  );
  releaseProbe?.();
  await page.locator(".preview-item .preview-save").first().click();
  await status(page, "Saved on this device");

  // Reconnect and sync the offline edit.
  await page.unroute("**/api/v1/me");
  await offlineCtx.setOffline(false);
  await click(page, "Sync");
  await status(page, "Synced");
  const snapOffline: Snapshot = await paul.call(paul.path + "/snapshot");
  assert.equal(
    snapOffline.items[0].body,
    "Edited offline while probe in flight",
  );

  // 2. bfcache / self-released active lease (active: false, owner: false) seamlessly reclaims on pageshow.
  await pick(page, "View", "item");
  await status(page, "Synced");
  const leaseBeforeBfcache: EditorLeaseStatus = await paul.call(
    paul.path + "/editor-lease",
  );
  assert.equal(leaseBeforeBfcache.active, true);
  // Simulate a pagehide keepalive release sent before bfcache restore without another device claiming.
  const storedEditor = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("outline", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("user", "readonly");
    const store = tx.objectStore("user");
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const req = store.getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const key = keys.find((k) => String(k).startsWith("editor/"));
    if (!key) return null;
    return await new Promise<{ editorId: string; epoch: string }>(
      (resolve, reject) => {
        const req = store.get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      },
    );
  });
  assert(storedEditor, "Expected stored editor metadata in IndexedDB");
  await paul.call(paul.path + "/editor-lease/release", storedEditor);
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await status(page, "Synced");
  assert(await input(page).isEditable());
  assert.equal(
    await page.getByText(/Editing moved to another tab or device/).count(),
    0,
  );

  // 3. Transient 500 on POST /editor-lease on reload never shows "Synced", displays read-only Retry feedback,
  // and clears the stale verification notice when transitioning to offline OR recovering as other_device / active.
  let failLease500 = true;
  await page.route("**/api/v1/workspaces/*/editor-lease", async (route) => {
    if (failLease500 && route.request().method() === "POST") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "server_error" }),
      });
      return;
    }
    await route.continue();
  });
  await page.reload();
  await status(page, "Read only · couldn’t verify editor");
  await page
    .getByText(/Couldn’t verify editing control right now\. Retrying…/)
    .waitFor();
  assert(await input(page).isDisabled());
  await button(page, "Retry").waitFor();
  assert.equal(
    await page.getByRole("status").filter({ hasText: "Synced" }).count(),
    0,
  );

  // Going offline from a failed 500 verification clears the stale notice and enters editable offline mode.
  await offlineCtx.setOffline(true);
  await click(page, "Retry");
  await page
    .getByRole("status")
    .filter({ hasText: /^Offline/ })
    .waitFor();
  assert(await input(page).isEditable());
  assert.equal(
    await page.getByText(/Couldn’t verify editing control/).count(),
    0,
  );

  // Reloading online under 500 again, then recovering while another device holds the lease clears the notice.
  await offlineCtx.setOffline(false);
  await page.reload();
  await status(page, "Read only · couldn’t verify editor");
  await page
    .getByText(/Couldn’t verify editing control right now\. Retrying…/)
    .waitFor();
  const remoteOwnerId = randomUUID();
  await paul.call(paul.path + "/editor-lease", {
    editorId: remoteOwnerId,
    force: true,
  });
  failLease500 = false;
  await click(page, "Retry");
  await status(page, "Read only · another device");
  assert.equal(
    await page.getByText(/Couldn’t verify editing control/).count(),
    0,
  );
  await click(page, "Switch editing to this tab");
  await status(page, "Synced");
  assert(await input(page).isEditable());
  await page.unroute("**/api/v1/workspaces/*/editor-lease");

  // 4. Non-leader second tab experiencing transient 500 on /me never shows misleading editor-verification notices.
  const secondLocalTab = await offlineCtx.newPage();
  await secondLocalTab.goto(page.url());
  await status(secondLocalTab, "Read only · another tab");
  let failSecondTabMe = true;
  await secondLocalTab.route("**/api/v1/me", async (route) => {
    if (failSecondTabMe) {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "server_error" }),
      });
      return;
    }
    await route.continue();
  });
  await click(secondLocalTab, "Sync");
  await status(secondLocalTab, "Read only · another tab");
  assert.equal(
    await secondLocalTab.getByText(/Couldn’t verify editing control/).count(),
    0,
  );
  failSecondTabMe = false;
  await secondLocalTab.unroute("**/api/v1/me");
  await secondLocalTab.close();

  // 5. Separate device: 429 on Switch surfaces rate-limit feedback, and offline tab switch cannot bypass other_device.
  const otherCtx = await browser.newContext();
  otherCtx.setDefaultTimeout(9000);
  const otherTab1 = await otherCtx.newPage();
  await signIn(otherTab1, origin, password);
  await status(otherTab1, "Read only · another device");
  await otherTab1.goto(page.url());
  await status(otherTab1, "Read only · another device");

  let failSwitch429 = true;
  await otherTab1.route(
    "**/api/v1/workspaces/*/editor-lease",
    async (route) => {
      if (failSwitch429 && route.request().method() === "POST") {
        await route.fulfill({
          status: 429,
          headers: { "Retry-After": "2" },
          contentType: "application/json",
          body: JSON.stringify({ code: "rate_limited" }),
        });
        return;
      }
      await route.continue();
    },
  );
  await click(otherTab1, "Switch editing to this tab");
  await otherTab1
    .getByText(/Too many editor switch requests\. Wait 2s and try again\./)
    .waitFor();
  await status(otherTab1, "Read only · another device");
  assert(await input(otherTab1).isDisabled());
  await button(otherTab1, "Switch editing to this tab").waitFor();
  failSwitch429 = false;
  await otherTab1.unroute("**/api/v1/workspaces/*/editor-lease");

  // Open a second tab in otherCtx while otherTab1 is blocked by another device, go offline,
  // and click Switch on otherTab2 -> must remain read-only instead of bypassing the cross-device lock.
  const otherTab2 = await otherCtx.newPage();
  await otherTab2.goto(page.url());
  await status(otherTab2, "Read only · another tab");
  await otherCtx.setOffline(true);
  await click(otherTab2, "Switch editing to this tab");
  await status(otherTab2, "Read only · another device");
  await otherTab2
    .getByText(
      /Connect to switch editing to this tab and load the latest changes\./,
    )
    .waitFor();
  assert(await input(otherTab2).isDisabled());

  // Reconnect and verify Switch succeeds cleanly online.
  await otherCtx.setOffline(false);
  await click(otherTab2, "Switch editing to this tab");
  await status(otherTab2, "Synced");
  assert(await input(otherTab2).isEditable());

  // 6. Queued IndexedDB saves in Tab 1 must flush completely before yielding on immediate Switch
  // (never drop pending keystrokes), and a storage failure during yield must block handoff.
  const tabA = page;
  await tabA.evaluate(() => window.dispatchEvent(new Event("focus")));
  await status(tabA, "Read only · another device");
  await click(tabA, "Switch editing to this tab");
  await status(tabA, "Synced");
  const tabB = await offlineCtx.newPage();
  await tabB.goto(tabA.url());
  await status(tabB, "Read only · another tab");
  await offlineCtx.setOffline(true);

  // Queue 20 sequential IndexedDB saves on tabA and click Switch on tabB immediately without waiting.
  await input(tabA).evaluate((textarea: HTMLTextAreaElement) => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    for (let i = 1; i <= 20; i++) {
      setter.call(textarea, `Burst keystroke ${i}`);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await click(tabB, "Switch editing to this tab");
  await status(tabB, "Saved on this device");
  assert.equal(await input(tabB).inputValue(), "Burst keystroke 20");
  await status(tabA, "Read only · another tab");

  // Trigger a storage failure mid-burst while yielding from tabB back to tabA -> handoff must block cleanly.
  await input(tabB).evaluate((textarea: HTMLTextAreaElement) => {
    const origPut = IDBObjectStore.prototype.put;
    let metaPuts = 0;
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (this.name === "meta" && ++metaPuts >= 10) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return origPut.apply(this, args);
    };
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    for (let i = 1; i <= 20; i++) {
      setter.call(textarea, `Failing burst ${i}`);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await click(tabA, "Switch editing to this tab");
  await status(tabB, "Not saved — copy your text");
  await tabA
    .getByText(
      /Couldn’t switch yet\. Another tab has unsaved changes that couldn’t be written to local storage\./,
    )
    .waitFor();
  assert(await input(tabA).isDisabled());
  await tabB.close();

  await otherCtx.close();
  await offlineCtx.close();
});
