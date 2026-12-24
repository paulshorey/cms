import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { buildAgentSkillMarkdown, buildLlmsTxt } from "@cms/core/docs";
import { fixture } from "./fixture.ts";

test("GET /docs/skill.md and GET /llms.txt serve live-origin Markdown and plain text", async (t) => {
  const f = await fixture(t);

  const skillRes = await fetch(f.origin + "/docs/skill.md");
  assert.equal(skillRes.status, 200);
  assert.match(
    skillRes.headers.get("content-type") ?? "",
    /^text\/markdown\b/i,
  );
  assert.equal(skillRes.headers.get("cache-control"), "no-cache");
  assert.equal(skillRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(skillRes.headers.get("vary") ?? "", /\bHost\b/i);
  const skillBody = await skillRes.text();
  assert.equal(skillBody, buildAgentSkillMarkdown(f.origin));
  assert.ok(skillBody.includes("No separate folders or categories"));
  assert.ok(skillBody.includes("attachment?: FileInfo"));
  assert.ok(skillBody.includes('"manual-desc"'));

  const llmsRes = await fetch(f.origin + "/llms.txt");
  assert.equal(llmsRes.status, 200);
  assert.match(llmsRes.headers.get("content-type") ?? "", /^text\/plain\b/i);
  assert.equal(llmsRes.headers.get("cache-control"), "no-cache");
  assert.equal(llmsRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(llmsRes.headers.get("vary") ?? "", /\bHost\b/i);
  assert.equal(await llmsRes.text(), buildLlmsTxt(f.origin));
});

test("API docs page renders publicly, toggles collapsible AI agent skill, copies context, and works on mobile and signed-in", async (t) => {
  const f = await fixture(t);
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.name + ": " + e.message));
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  // 1. Accessible directly without signing in at /docs
  await page.goto(f.origin + "/docs");
  await page
    .getByRole("heading", { name: "Integrate Outline CMS", exact: true })
    .waitFor();
  assert.equal(await page.title(), "API & AI Agent Docs · Outline");

  // Shows live origin dynamically
  await page.getByText(`${f.origin}/api/v1`, { exact: true }).waitFor();

  // No horizontal page overflow at 390px mobile viewport
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  assert.equal(overflow, false, "docs page should not overflow 390px viewport");

  // 2. Quickstart language tabs switch snippets
  await page.getByRole("tab", { name: "TypeScript / Node" }).click();
  await page.getByText("Minimal typed Outline CMS client").waitFor();
  await page.getByRole("tab", { name: "Python" }).click();
  await page.getByText("Read & batch-write with zero dependencies").waitFor();

  // 3. AI Agent Context section is collapsed by default
  const expandBtn = page.getByRole("button", { name: "Expand markdown" });
  assert.equal(await expandBtn.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#agent-skill-panel").count(), 0);

  // Copy works even while collapsed
  await page.getByRole("button", { name: "Copy for AI agent" }).click();
  await page
    .getByText("Copied full AI agent Markdown context to your clipboard.")
    .waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(copied.includes("name: outline-cms-api"));
  assert.ok(copied.includes(`${f.origin}/api/v1`));
  assert.ok(copied.includes(`${f.origin}/docs/skill.md`));
  assert.ok(copied.includes("POST` | `W/commands/batch`"));
  assert.ok(copied.includes("cms_s1_..."));
  assert.ok(copied.includes("attachment?: FileInfo"));
  assert.equal(copied, buildAgentSkillMarkdown(f.origin));
  assert.equal(
    await page.locator('a[href="/docs/skill.md"]').first().getAttribute("href"),
    "/docs/skill.md",
  );

  // Expand on click reveals the full Markdown code block, then collapses cleanly
  await expandBtn.click();
  const panel = page.locator("#agent-skill-panel");
  await panel.waitFor();
  assert.ok((await panel.innerText()).includes("name: outline-cms-api"));
  await page.getByRole("button", { name: "Collapse markdown" }).first().click();
  assert.equal(await page.locator("#agent-skill-panel").count(), 0);

  // 4. /docs/api alias works too
  await page.goto(f.origin + "/docs/api");
  await page
    .getByRole("heading", { name: "Integrate Outline CMS", exact: true })
    .waitFor();

  // 5. Link from /login works
  await page.goto(f.origin + "/login");
  await page
    .getByRole("link", { name: "API & AI Agent documentation" })
    .click();
  await page
    .getByRole("heading", { name: "Integrate Outline CMS", exact: true })
    .waitFor();

  // 6. Signed-in workspace header & API keys modal link to /docs and show Back to workspace
  await page.goto(f.origin + "/login");
  await page.getByLabel("Username").fill("paul");
  await page.getByLabel("Password").fill(f.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Synced" }).waitFor();

  // Check API keys modal link
  await page.getByRole("button", { name: "API keys", exact: true }).click();
  const modalLink = page.getByRole("link", { name: /API & AI Agent docs/ });
  await modalLink.waitFor();
  assert.equal(await modalLink.getAttribute("href"), "/docs");
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // Check workspace header link to /docs
  await page.getByRole("link", { name: "API docs", exact: true }).click();
  await page
    .getByRole("heading", { name: "Integrate Outline CMS", exact: true })
    .waitFor();
  await page
    .getByRole("link", { name: "Back to workspace", exact: true })
    .waitFor();

  // 7. After the service worker is active, direct browser navigation to /docs/skill.md
  //    and /llms.txt must bypass the SPA /index.html fallback and serve raw text.
  await page.evaluate(async () => {
    await navigator.serviceWorker?.ready;
  });
  const skillNav = await page.goto(f.origin + "/docs/skill.md");
  assert.equal(skillNav?.status(), 200);
  assert.match(skillNav?.headers()["content-type"] ?? "", /^text\/markdown\b/i);
  assert.ok(
    (await page.locator("body").innerText()).includes("name: outline-cms-api"),
  );

  const llmsNav = await page.goto(f.origin + "/llms.txt");
  assert.equal(llmsNav?.status(), 200);
  assert.match(llmsNav?.headers()["content-type"] ?? "", /^text\/plain\b/i);
  assert.ok(
    (await page.locator("body").innerText()).includes(
      `${f.origin}/docs/skill.md`,
    ),
  );
});
