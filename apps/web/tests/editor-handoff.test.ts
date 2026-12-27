import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import type { EditorLeaseStatus, Snapshot } from "@cms/core/model";
import { fixture } from "./fixture.ts";

const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
const click = (p: Page, name: string) => button(p, name).click();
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
  await click(p, action);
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
  await phone
    .getByLabel("Workspace", { exact: true })
    .selectOption(secondWorkspaceId);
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
