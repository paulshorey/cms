import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import { fixture } from "./fixture.ts";
import { headerAction } from "./picker.ts";
import type { SmsConfig } from "../server/sms.ts";
import type { Snapshot } from "@cms/core/model";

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
  const messages: string[] = [];
  const f = await fixture(t, {
    passwordReset: {
      readConfig: () => sampleSmsConfig,
      send: async (message) => {
        messages.push(message);
      },
    },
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
  async function attach(page: Page, name = "notes.txt", content = "Data") {
    await page.getByLabel("Choose file").setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(content),
    });
    await click(page, "Upload");
  }
  async function apiSnapshot(username: string, password: string) {
    const res = await fetch(f.origin + "/api/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CMS": "1" },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const { accountId } = await res.json();
    const me = await (
      await fetch(f.origin + "/api/v1/me", {
        headers: { cookie, "X-Expected-Account-Id": accountId },
      })
    ).json();
    const space = me.workspaces[0];
    const snap: Snapshot = await (
      await fetch(f.origin + "/api/v1/workspaces/" + space.id + "/snapshot", {
        headers: { cookie, "X-Expected-Account-Id": accountId },
      })
    ).json();
    async function fileBytes(itemId: string, fileId: string) {
      const dl = await fetch(
        f.origin +
          "/api/v1/workspaces/" +
          space.id +
          "/items/" +
          itemId +
          "/attachments/" +
          fileId,
        { headers: { cookie, "X-Expected-Account-Id": accountId } },
      );
      assert.equal(dl.status, 200);
      return Buffer.from(await dl.arrayBuffer()).toString();
    }
    return { me, space, snap, fileBytes };
  }
  return { ...f, browser, context, p, messages, attach, apiSnapshot };
}

test("create account without temporary edits provisions Personal workspace and supports sign-out/sign-in", async (t) => {
  const { origin, p } = await setup(t);
  await p.goto(origin + "/signup");
  await p.getByLabel("Username").fill("freshuser");
  await p.getByLabel("Password").fill("my pass!");
  await click(p, "Create account");
  await load(p);
  assert.equal(await banner(p).count(), 0);
  await p.getByLabel("Workspace", { exact: true }).waitFor();
  assert.equal(
    await p.getByLabel("Workspace", { exact: true }).textContent(),
    "Personal",
  );
  await click(p, "+ New item");
  await text(p).fill("Hello Personal");
  await load(p);
  await click(p, "Sign out");
  await p.getByLabel("Password").waitFor();
  await p.getByLabel("Username").fill("FRESHUSER");
  await p.getByLabel("Password").fill("my pass!");
  await click(p, "Sign in");
  await load(p);
  await click(p, "Hello Personal");
  assert.equal(await text(p).inputValue(), "Hello Personal");
});

test("create account from Temporary automatically creates Personal workspace and merges nested content and files", async (t) => {
  const { origin, p, attach, apiSnapshot } = await setup(t);
  await p.setViewportSize({ width: 390, height: 840 });
  await p.goto(origin);
  await text(p).waitFor();
  await text(p).fill("Trip");
  await count(p, "1 item, 0 files");
  await p.getByLabel("Number", { exact: true }).fill("0.00");
  await text(p).focus();
  await chooseItemOption(p, "+ Child");
  await attach(p, "notes.txt", "Itinerary");
  await count(p, "2 items, 1 file");
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Flight");
  await chooseItemOption(p, "Link to…");
  await p
    .getByRole("dialog", { name: "Link to" })
    .getByRole("button", { name: "Trip", exact: true })
    .click();
  await click(p, "+ New item");
  await text(p).fill("Groceries");
  await count(p, "4 items, 1 file");

  // Attempt with taken username first — temporary edits remain intact.
  await click(p, "Create account");
  const dialog = p.getByRole("dialog");
  await dialog.getByText(/4 items, 1 file/).waitFor();
  await dialog.getByLabel("Username").fill("paul");
  await dialog.getByLabel("Password").fill("tree 🌲 99");
  await dialog
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await dialog.getByText(/already taken/i).waitFor();

  // Pick an available username — creates account + Personal workspace and auto-merges without manual merge click.
  await dialog.getByLabel("Username").fill("traveler");
  await dialog
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await p.getByText(/Merged 4 items/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  await load(p);

  const { space, snap, fileBytes } = await apiSnapshot(
    "traveler",
    "tree 🌲 99",
  );
  assert.equal(space.name, "Personal");
  assert.equal(snap.items.length, 4);
  const byBody = (b: string) => snap.items.find((i) => i.body === b)!;
  assert.deepEqual(
    snap.items.filter((i) => !i.parentId).map((i) => i.body),
    ["Trip", "Groceries"],
  );
  assert.equal(byBody("Trip").numberValue, "0.00");
  assert.equal(byBody("").parentId, byBody("Trip").id);
  assert.equal(byBody("Flight").parentId, byBody("").id);
  assert.deepEqual(snap.links, [
    { sourceId: byBody("Flight").id, targetId: byBody("Trip").id },
  ]);
  assert.equal(snap.attachments.length, 1);
  assert.equal(
    await fileBytes(byBody("").id, snap.attachments[0].id),
    "Itinerary",
  );

  // Reload confirms persistence and no leftover temporary banner.
  await p.reload();
  await load(p);
  assert.equal(await banner(p).count(), 0);
  await click(p, "Trip");
  assert.equal(await text(p).inputValue(), "Trip");
});

test("create account auto-merge falls back to banner for invalid file repair and lost upload recovery", async (t) => {
  const { origin, p, password, attach, apiSnapshot } = await setup(t);

  // Part 1: invalid file causes auto-merge to fall back to banner where user can repair and merge.
  await p.goto(origin);
  await text(p).waitFor();
  await attach(p, "broken.png", "not-a-png");
  await count(p, "1 item, 1 file");
  await chooseItemOption(p, "+ Child");
  await text(p).fill("Line item");
  await count(p, "2 items, 1 file");

  await click(p, "Create account");
  const dialog = p.getByRole("dialog");
  await dialog.getByLabel("Username").fill("repairuser");
  await dialog.getByLabel("Password").fill("pass 1234");
  await dialog
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await p.getByText(/Some content couldn’t be accepted/).waitFor();
  await count(p, "2 items, 1 file");

  await click(p, "Temporary edits: 2 items, 1 file");
  await p.locator("summary").click();
  await p.getByLabel("Text for an otherwise empty item").fill("Receipt");
  await click(p, "Save file change");
  await count(p, "2 items, 0 files");
  await click(p, "Merge to Personal");
  await click(p, "Confirm merge");
  await p.getByText(/Merged 2 items/).waitFor();
  await banner(p).waitFor({ state: "detached" });

  const repaired = await apiSnapshot("repairuser", "pass 1234");
  assert.equal(repaired.snap.items.length, 2);
  assert.equal(
    repaired.snap.items.find((i) => i.body === "Line item")?.parentId,
    repaired.snap.items.find((i) => i.body === "Receipt")?.id,
  );

  // Part 2: dropped /register response recovers and auto-merges on reload, and lost upload response resumes cleanly.
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();
  await text(p).waitFor();
  await text(p).fill("Recovered note");
  await attach(p, "doc.txt", "Saved bytes");
  await count(p, "1 item, 1 file");

  await loseResponse(p, "/register$");
  await click(p, "Create account");
  const dialog2 = p.getByRole("dialog");
  await dialog2.getByLabel("Username").fill("recoveruser");
  await dialog2.getByLabel("Password").fill("pass 5678");
  await dialog2
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await dialog2.getByText(/Couldn’t create account/).waitFor();

  // Reloading picks up the committed session + captureAttempt and auto-merges into Personal.
  await p.reload();
  await p.getByText(/Merged 1 item/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  const recovered = await apiSnapshot("recoveruser", "pass 5678");
  assert.equal(recovered.snap.items.length, 1);
  assert.equal(recovered.snap.items[0].body, "Recovered note");
  assert.equal(recovered.snap.attachments.length, 1);

  // Part 3: lost upload response during auto-merge falls back to Resume merge in the banner.
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();
  await text(p).waitFor();
  await attach(p, "resume.txt", "Resume bytes");
  await count(p, "1 item, 1 file");

  await loseResponse(p, "/guest/.+/files/");
  await click(p, "Create account");
  const dialog3 = p.getByRole("dialog");
  await dialog3.getByLabel("Username").fill("resumeuser");
  await dialog3.getByLabel("Password").fill("pass 9012");
  await dialog3
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await button(p, "Resume merge").waitFor();
  await p.reload();
  await button(p, "Resume merge").waitFor();
  await click(p, "Resume merge");
  await p.getByText(/Merged 1 item/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  const resumed = await apiSnapshot("resumeuser", "pass 9012");
  assert.equal(resumed.snap.items.length, 1);
  assert.equal(resumed.snap.attachments.length, 1);

  // Part 4: standalone /signup displays temporary edits summary and auto-merges.
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();
  await text(p).waitFor();
  await text(p).fill("Standalone note");
  await count(p, "1 item, 0 files");
  await p.goto(origin + "/signup");
  await p.getByText(/1 item, 0 files.*moved into it automatically/i).waitFor();
  await p.getByLabel("Username").fill("standaloneuser");
  await p.getByLabel("Password").fill("pass 1111");
  await click(p, "Create account");
  await p.getByText(/Merged 1 item/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  const standalone = await apiSnapshot("standaloneuser", "pass 1111");
  assert.equal(standalone.snap.items.length, 1);
  assert.equal(standalone.snap.items[0].body, "Standalone note");

  // Part 5: failed signup followed by existing-account sign-in must NOT auto-merge.
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();
  await text(p).waitFor();
  await text(p).fill("Manual choice note");
  await count(p, "1 item, 0 files");
  await click(p, "Create account");
  const dialog4 = p.getByRole("dialog");
  await dialog4.getByLabel("Username").fill("paul");
  await dialog4.getByLabel("Password").fill("pass 2222");
  await dialog4
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await dialog4.getByText(/already taken/i).waitFor();
  await dialog4.getByRole("tab", { name: "Sign in", exact: true }).click();
  await dialog4.getByLabel("Username").fill("other");
  await dialog4.getByLabel("Password").fill(password);
  await dialog4.getByRole("button", { name: "Sign in", exact: true }).click();
  await load(p);
  await count(p, "1 item, 0 files");
  await button(p, "Merge to Personal").waitFor();

  // Part 6: CMS_GUEST=off clears autoMerge and leaves edits in banner with unavailable notice.
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();
  await text(p).waitFor();
  await text(p).fill("Guest off note");
  await count(p, "1 item, 0 files");
  const priorGuestEnv = process.env.CMS_GUEST;
  process.env.CMS_GUEST = "off";
  t.after(() => {
    if (priorGuestEnv === undefined) delete process.env.CMS_GUEST;
    else process.env.CMS_GUEST = priorGuestEnv;
  });
  await click(p, "Create account");
  const dialog5 = p.getByRole("dialog");
  await dialog5.getByLabel("Username").fill("guestoffuser");
  await dialog5.getByLabel("Password").fill("pass 3333");
  await dialog5
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await load(p);
  await count(p, "1 item, 0 files");
  await p.getByText(/Merging is temporarily unavailable/i).waitFor();
  if (priorGuestEnv === undefined) delete process.env.CMS_GUEST;
  else process.env.CMS_GUEST = priorGuestEnv;
});

test("forgot password flow sends operator SMS, resets password, revokes existing browser sessions and allows new sign-in", async (t) => {
  const { origin, browser, p, password, messages, drainPasswordResets } =
    await setup(t);

  // Browser A: paul is signed in with an item.
  await p.goto(origin + "/login");
  await p.getByLabel("Username").fill("paul");
  await p.getByLabel("Password").fill(password);
  await click(p, "Sign in");
  await load(p);
  await click(p, "+ New item");
  await text(p).fill("Keep safe");
  await load(p);

  // Browser B: separate context requests a password reset.
  const recoveryCtx = await browser.newContext();
  recoveryCtx.setDefaultTimeout(10000);
  const q = await recoveryCtx.newPage();
  t.after(async () => recoveryCtx.close());

  await q.goto(origin + "/login");
  await q.getByLabel("Username").fill("paul");
  await click(q, "Forgot password?");
  assert.equal(await q.getByLabel("Username").inputValue(), "paul");
  await click(q, "Request reset code");
  await q.getByRole("link", { name: "Contact Paul" }).waitFor();
  const reference = await q.getByLabel("Request reference").inputValue();
  assert.match(reference, /^[0-9a-f-]{36}$/);

  await drainPasswordResets();
  assert.equal(messages.length, 1);
  assert(messages[0].includes("Account: paul"));
  assert(messages[0].includes("Request: " + reference));
  const code = /^Code: ([0-9a-f]{32})$/m.exec(messages[0])?.[1];
  assert.ok(code);

  // Reloading while waiting for Paul preserves the request reference in sessionStorage.
  await q.reload();
  await click(q, "Forgot password?");
  assert.equal(await q.getByLabel("Request reference").inputValue(), reference);

  // Mismatched confirmation is caught before submitting.
  await q.getByLabel("Reset code").fill("  " + code + "  ");
  await q.getByLabel("New password", { exact: true }).fill("new secret 2027");
  await q.getByLabel("Confirm new password").fill("different 2027");
  await click(q, "Reset password");
  await q.getByText("The passwords must match.").waitFor();

  // Completing from a fresh browser context via "I already have a code" with padded whitespace works.
  const freshCtx = await browser.newContext();
  freshCtx.setDefaultTimeout(10000);
  const r = await freshCtx.newPage();
  t.after(async () => freshCtx.close());
  await r.goto(origin + "/login");
  await click(r, "Forgot password?");
  await click(r, "I already have a code");
  await r.getByLabel("Request reference").fill(" " + reference + " ");
  await r.getByLabel("Reset code").fill(" " + code + " ");
  await r.getByLabel("New password", { exact: true }).fill("new secret 2027");
  await r.getByLabel("Confirm new password").fill("new secret 2027");
  await click(r, "Reset password");
  await r.getByText(/Password updated/).waitFor();

  // Browser A's session is revoked immediately on next sync.
  await click(p, "Sync");
  await p.getByLabel("Password").waitFor();

  // Fresh context signs in with the new password.
  await click(r, "Sign in");
  await r.getByLabel("Username").fill("paul");
  await r.getByLabel("Password").fill("new secret 2027");
  await click(r, "Sign in");
  await load(r);
  await click(r, "Keep safe");
  assert.equal(await text(r).inputValue(), "Keep safe");
});

test("Sign in / Create account tab switcher works on /login, workspace gate and Temporary modal", async (t) => {
  const { origin, p, client, apiSnapshot } = await setup(t);
  const paul = await client("paul");

  // 1. Standalone /login switches via click and keyboard (syncing URL, ARIA state, and username) and hides tabs in reset mode.
  await p.goto(origin + "/login");
  const signinTab = p.getByRole("tab", { name: "Sign in", exact: true });
  const signupTab = p.getByRole("tab", { name: "Create account", exact: true });
  assert.equal(await signinTab.getAttribute("aria-selected"), "true");
  assert.equal(await signinTab.getAttribute("tabindex"), "0");
  assert.equal(await signupTab.getAttribute("aria-selected"), "false");
  assert.equal(await signupTab.getAttribute("tabindex"), "-1");
  assert.equal(
    await p.getByRole("tabpanel", { name: "Sign in", exact: true }).count(),
    1,
  );

  // Clicking the already-selected tab preserves an active error message.
  await p.getByLabel("Username").fill("switchuser");
  await p.getByLabel("Password").fill("wrong pass!");
  await click(p, "Sign in");
  await p
    .getByRole("alert")
    .filter({ hasText: /Couldn’t sign in/ })
    .waitFor();
  await signinTab.click();
  assert.match(
    (await p.getByRole("alert").textContent()) ?? "",
    /Couldn’t sign in/,
  );

  // Keyboard navigation moves focus and switches tabs + URL + tabpanel.
  await signinTab.focus();
  await p.keyboard.press("ArrowRight");
  assert.equal(new URL(p.url()).pathname, "/signup");
  assert.equal(await signupTab.getAttribute("aria-selected"), "true");
  assert.equal(await signupTab.getAttribute("tabindex"), "0");
  assert.equal(await signinTab.getAttribute("aria-selected"), "false");
  assert.equal(await signinTab.getAttribute("tabindex"), "-1");
  assert.equal(
    await p.evaluate(() => document.activeElement?.textContent),
    "Create account",
  );
  assert.equal(
    await p
      .getByRole("tabpanel", { name: "Create account", exact: true })
      .count(),
    1,
  );
  assert.equal(await p.getByLabel("Username").inputValue(), "switchuser");
  await p.keyboard.press("Home");
  assert.equal(new URL(p.url()).pathname, "/login");
  assert.equal(await signinTab.getAttribute("aria-selected"), "true");
  assert.equal(
    await p.evaluate(() => document.activeElement?.textContent),
    "Sign in",
  );
  await p.keyboard.press("End");
  assert.equal(new URL(p.url()).pathname, "/signup");
  assert.equal(await signupTab.getAttribute("aria-selected"), "true");
  await p.keyboard.press("ArrowLeft");
  assert.equal(new URL(p.url()).pathname, "/login");
  assert.equal(await p.getByLabel("Username").inputValue(), "switchuser");

  // Password reset hides the tablist and restores it when returning to sign in.
  await click(p, "Forgot password?");
  assert.equal(await p.getByRole("tablist").count(), 0);
  await click(p, "Back to sign in");
  assert.equal(await p.getByRole("tablist").count(), 1);
  assert.equal(await signinTab.getAttribute("aria-selected"), "true");

  // 2. Signed-out direct workspace link (/w/:id) preserves /w/:id until signup succeeds, then lands on /.
  const workspacePath = "/w/" + paul.w;
  await p.goto(origin + workspacePath);
  await signupTab.click();
  assert.equal(new URL(p.url()).pathname, workspacePath);
  await signinTab.click();
  assert.equal(new URL(p.url()).pathname, workspacePath);
  await signupTab.click();
  await p.getByLabel("Username").fill("gateuser");
  await p.getByLabel("Password").fill("gate pass!");
  await click(p, "Create account");
  await load(p);
  assert.equal(new URL(p.url()).pathname, "/");
  assert.equal(
    await p.getByLabel("Workspace", { exact: true }).textContent(),
    "Personal",
  );
  await click(p, "Sign out");
  await p.getByRole("link", { name: "Write without signing in" }).click();

  // 3. Mobile Temporary modal opened via Sign in switches in one tap to Create account without overflow and auto-merges.
  await p.setViewportSize({ width: 390, height: 840 });
  await text(p).waitFor();
  await text(p).fill("Quick switch note");
  await count(p, "1 item, 0 files");
  await click(p, "Sign in");
  const dialog = p.getByRole("dialog");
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
  await dialog.getByLabel("Username").fill("modalswitch");
  await dialog
    .getByRole("tab", { name: "Create account", exact: true })
    .click();
  await dialog
    .getByRole("heading", { name: "Create account", exact: true })
    .waitFor();
  assert.equal(await dialog.getByLabel("Username").inputValue(), "modalswitch");
  await dialog.getByText(/1 item, 0 files/).waitFor();
  await dialog.getByLabel("Password").fill("modal pass!");
  await dialog
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await p.getByText(/Merged 1 item/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  const created = await apiSnapshot("modalswitch", "modal pass!");
  assert.equal(created.snap.items.length, 1);
  assert.equal(created.snap.items[0].body, "Quick switch note");
});

test("service worker update banner handles first install, visibilitychange, multi-tab reload, and rollback fallback", async (t) => {
  const { origin, browser } = await setup(t);
  let swMode: "initial" | "updated" | "rollback" | "recovered" = "initial";
  const proxy = http.createServer(async (req, res) => {
    try {
      const upstream = await fetch(origin + (req.url ?? "/"), {
        method: req.method,
        headers: {
          ...(req.headers["x-cms"]
            ? { "x-cms": String(req.headers["x-cms"]) }
            : {}),
          ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
        },
      });
      const headers: Record<string, string> = {};
      upstream.headers.forEach((value, key) => {
        if (key !== "content-length" && key !== "etag") headers[key] = value;
      });
      if (swMode !== "initial" && req.url === "/sw.js") {
        let source = (await upstream.text()).replace(
          /const shell='[^']+'/,
          `const shell='cms-${swMode}'`,
        );
        if (swMode === "rollback") {
          source = source.replace(
            /self\.addEventListener\("message",[\s\S]*?\}\);/,
            "",
          );
          assert.equal(source.includes("skipWaiting"), false);
        }
        res.writeHead(upstream.status, headers);
        res.end(source);
        return;
      }
      res.writeHead(upstream.status, headers);
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(502);
      if (!res.writableEnded) res.end();
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const addr = proxy.address();
  assert(addr && typeof addr === "object");
  const proxyOrigin = "http://127.0.0.1:" + addr.port;

  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(10000);
  try {
    const page1 = await ctx.newPage();
    let docLoads = 0;
    page1.on("domcontentloaded", () => {
      docLoads++;
    });

    // First-install clients.claim() must not trigger a reload.
    await page1.goto(proxyOrigin, { waitUntil: "domcontentloaded" });
    await page1.evaluate(() => {
      (window as unknown as { __bootToken?: string }).__bootToken =
        "first-install";
    });
    await page1
      .getByRole("status")
      .filter({ hasText: "Available offline" })
      .waitFor();
    await page1.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    assert.equal(docLoads, 1);
    assert.equal(
      await page1.evaluate(
        () => (window as unknown as { __bootToken?: string }).__bootToken,
      ),
      "first-install",
    );
    assert.equal(await button(page1, "Update now").count(), 0);

    // Flip the proxy to serve a newer sw.js and trigger an update check via visibilitychange.
    swMode = "updated";
    await page1.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await page1
      .getByText(
        "A newer version of Outline is available. Updating reloads open tabs.",
      )
      .waitFor();

    // A second tab opened while the update is already waiting immediately sees Update now via reg.waiting.
    const page2 = await ctx.newPage();
    await page2.goto(proxyOrigin);
    await page2
      .getByRole("status")
      .filter({ hasText: "Available offline" })
      .waitFor();
    await button(page2, "Update now").waitFor();

    // Clicking Update now in Tab 1 activates the waiting worker and reloads both open tabs.
    await Promise.all([
      page1.waitForNavigation({ waitUntil: "load" }),
      page2.waitForNavigation({ waitUntil: "load" }),
      click(page1, "Update now"),
    ]);
    await page1
      .getByRole("status")
      .filter({ hasText: "Available offline" })
      .waitFor();
    await page2
      .getByRole("status")
      .filter({ hasText: "Available offline" })
      .waitFor();
    assert.equal(await button(page1, "Update now").count(), 0);
    assert.equal(await button(page2, "Update now").count(), 0);
    assert.deepEqual(await page1.evaluate(() => caches.keys()), [
      "cms-updated",
    ]);

    // If a waiting worker ignores skipWaiting (e.g., rollback), the banner recovers instead of wedging on Updating….
    swMode = "rollback";
    await page1.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page1, "Update now").waitFor();
    await click(page1, "Update now");
    await page1
      .getByRole("button", { name: "Updating…", exact: true })
      .waitFor();
    await page1
      .getByText(
        "Couldn’t activate the update automatically. Close all Outline tabs and reopen to update.",
      )
      .waitFor();
    assert.equal(await button(page1, "Update now").isDisabled(), false);

    // A superseding valid worker replaces the stale waiting worker, clears fallback, and activates cleanly.
    swMode = "recovered";
    await page1.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page1
      .getByText(
        "A newer version of Outline is available. Updating reloads open tabs.",
      )
      .waitFor();
    await Promise.all([
      page1.waitForNavigation({ waitUntil: "load" }),
      page2.waitForNavigation({ waitUntil: "load" }),
      click(page1, "Update now"),
    ]);
    assert.deepEqual(await page1.evaluate(() => caches.keys()), [
      "cms-recovered",
    ]);
  } finally {
    await ctx.close();
    proxy.close();
    proxy.closeAllConnections();
  }
});

test("auth form distinguishes server errors and post-registration sign-in failures from network errors", async (t) => {
  const { origin, p, apiSnapshot } = await setup(t);

  // Non-JSON 502 error from /register reports HTTP 502 instead of generic connection error.
  await p.goto(origin + "/signup");
  await p.route(
    "**/api/v1/register",
    (route) =>
      route.fulfill({
        status: 502,
        contentType: "text/html",
        body: "<html><body>Bad Gateway</body></html>",
      }),
    { times: 1 },
  );
  await p.getByLabel("Username").fill("proxyfail");
  await p.getByLabel("Password").fill("pass 1234");
  await click(p, "Create account");
  await p
    .getByRole("alert")
    .filter({
      hasText:
        /Couldn’t create account — the server returned an error \(HTTP 502\)/,
    })
    .waitFor();

  // Non-JSON 403 error from /register labels the error request_error instead of server_error.
  await p.route(
    "**/api/v1/register",
    (route) =>
      route.fulfill({
        status: 403,
        contentType: "text/html",
        body: "<html><body>Forbidden</body></html>",
      }),
    { times: 1 },
  );
  await click(p, "Create account");
  await p
    .getByRole("alert")
    .filter({
      hasText: /Couldn’t create account \(HTTP 403, request_error\)/,
    })
    .waitFor();

  // If /register succeeds (201) and follow-up /me fails with 500, UI explains account was created
  // and reloading recovers the committed session and auto-merges temporary edits.
  await p.goto(origin);
  await text(p).waitFor();
  await text(p).fill("Keep me");
  await count(p, "1 item, 0 files");
  await click(p, "Create account");
  const dialog = p.getByRole("dialog");
  let intercepted500 = false;
  await p.route("**/api/v1/me", (route) => {
    if (!intercepted500 && route.request().headers()["x-expected-account-id"]) {
      intercepted500 = true;
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "server_error" }),
      });
    }
    return route.continue();
  });
  await dialog.getByLabel("Username").fill("posterr");
  await dialog.getByLabel("Password").fill("pass 1234");
  await dialog
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await dialog
    .getByRole("alert")
    .filter({
      hasText:
        /Account created, but finishing sign-in failed because the server returned an error \(HTTP 500\)/,
    })
    .waitFor();
  await p.unroute("**/api/v1/me");

  await p.reload();
  await p.getByText(/Merged 1 item/).waitFor();
  await banner(p).waitFor({ state: "detached" });
  const recovered = await apiSnapshot("posterr", "pass 1234");
  assert.equal(recovered.snap.items.length, 1);
  assert.equal(recovered.snap.items[0].body, "Keep me");

  // If /register succeeds (201) and /me rejects the session (401), UI mentions session/cookies.
  await click(p, "Sign out");
  await p.getByLabel("Password").waitFor();
  await p.goto(origin + "/signup");
  await p.getByLabel("Username").waitFor();
  let intercepted401 = false;
  await p.route("**/api/v1/me", (route) => {
    if (!intercepted401 && route.request().headers()["x-expected-account-id"]) {
      intercepted401 = true;
      return route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "unauthenticated" }),
      });
    }
    return route.continue();
  });
  await p.getByLabel("Username").fill("cookieerr");
  await p.getByLabel("Password").fill("pass 1234");
  await click(p, "Create account");
  await p
    .getByRole("alert")
    .filter({
      hasText:
        /Account created, but your browser session wasn’t accepted \(HTTP 401\)/,
    })
    .waitFor();
  await p.unroute("**/api/v1/me");

  // Sign-in distinguishes HTTP 500 server errors from 401 invalid credentials.
  await p.getByRole("tab", { name: "Sign in", exact: true }).click();
  await p.route(
    "**/api/v1/login",
    (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "server_error" }),
      }),
    { times: 1 },
  );
  await p.getByLabel("Username").fill("posterr");
  await p.getByLabel("Password").fill("wrong pass!");
  await click(p, "Sign in");
  await p
    .getByRole("alert")
    .filter({
      hasText: /Couldn’t sign in — the server returned an error \(HTTP 500\)/,
    })
    .waitFor();

  await click(p, "Sign in");
  await p
    .getByRole("alert")
    .filter({
      hasText: /Couldn’t sign in\. Check your username and password\./,
    })
    .waitFor();
});
