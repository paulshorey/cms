import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, normalize, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildAgentSkillMarkdown,
  buildLlmsTxt,
  safeOriginFromHost,
} from "./docs.ts";
import { batchCommandSchema, commandSchema } from "./model.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function slugifyHeading(heading: string): string {
  return heading
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

function collectAnchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.*)$/.exec(line);
    if (!match) continue;
    const base = slugifyHeading(match[1]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function extractCommandJsonPayloads(markdown: string): string[] {
  const payloads: string[] = [];
  const fenceRegex = /```(json|sh)\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fenceRegex)) {
    const lang = match[1];
    const block = match[2];
    if (lang === "json") {
      payloads.push(block.trim());
    } else if (lang === "sh") {
      for (const curlMatch of block.matchAll(/-d '(\{[\s\S]*?\})'/g)) {
        payloads.push(curlMatch[1].trim());
      }
    }
  }
  return payloads;
}

test("safeOriginFromHost validates Host headers and falls back safely", () => {
  assert.equal(safeOriginFromHost("example.com", true), "https://example.com");
  assert.equal(
    safeOriginFromHost("127.0.0.1:5300", false),
    "http://127.0.0.1:5300",
  );
  assert.equal(safeOriginFromHost("[::1]:4380", false), "http://[::1]:4380");
  assert.equal(
    safeOriginFromHost("Example.COM:443", true),
    "https://example.com:443",
  );
  // Reject invalid ports, paths, newlines, quotes, and empty hosts
  for (const bad of [
    undefined,
    "",
    "example.com:99999",
    "example.com:0",
    "evil.com/path",
    "evil.com\r\nX-Injected: 1",
    'evil.com" onclick="alert(1)',
    "bad host",
  ]) {
    assert.equal(
      safeOriginFromHost(bad, true),
      "https://your-outline-host",
      `expected fallback for ${JSON.stringify(bad)}`,
    );
  }
});

test("buildAgentSkillMarkdown and buildLlmsTxt embed origin and valid command examples", () => {
  const origin = "https://cms.example.test";
  const skill = buildAgentSkillMarkdown(origin);
  const llms = buildLlmsTxt(origin);

  assert.ok(skill.includes(`\`${origin}/api/v1\``));
  assert.ok(skill.includes(`${origin}/docs/skill.md`));
  assert.ok(skill.includes("No separate folders or categories"));
  assert.ok(skill.includes("attachment?: FileInfo"));
  assert.ok(skill.includes('"manual-desc"'));
  assert.ok(skill.includes("422 automatic_order"));
  assert.ok(skill.includes("CREATE_UPLOAD_MUTATION_ID"));
  assert.ok(skill.includes("ATTACH_MUTATION_ID"));

  assert.ok(llms.includes(`${origin}/docs/skill.md`));
  assert.ok(llms.includes(`${origin}/docs`));
  assert.ok(llms.includes(`${origin}/api/v1`));

  // Every JSON command or batch example in the skill must satisfy live Zod schemas
  const payloads = extractCommandJsonPayloads(skill);
  assert.ok(
    payloads.length >= 2,
    "expected command and batch payloads in skill",
  );
  let validated = 0;
  for (const raw of payloads) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if ("batchId" in parsed && "commands" in parsed) {
      batchCommandSchema.parse(parsed);
      validated++;
    } else if ("op" in parsed && "mutationId" in parsed) {
      commandSchema.parse(parsed);
      validated++;
    }
  }
  assert.equal(validated, 2);
});

test("repository Markdown docs have valid links, anchors, schemas, and no leaked literals", () => {
  const mdFiles = [
    "AGENTS.md",
    "README.md",
    ...readdirSync(resolve(repoRoot, "docs"))
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => `docs/${f}`),
  ];

  const contents = new Map<string, string>();
  const anchorsByFile = new Map<string, Set<string>>();
  for (const rel of mdFiles) {
    const text = readFileSync(resolve(repoRoot, rel), "utf8");
    contents.set(rel, text);
    anchorsByFile.set(rel, collectAnchors(text));
  }

  let validatedCommandPayloads = 0;
  for (const [rel, text] of contents) {
    assert.equal(
      /^(<<<<<<<|=======|>>>>>>>)/m.test(text),
      false,
      `merge conflict marker in ${rel}`,
    );
    assert.equal(
      /cms_[ks]1_[A-Za-z0-9_-]{10,}/.test(text),
      false,
      `leaked API token literal in ${rel}`,
    );

    let inFence = false;
    for (const [idx, line] of text.split(/\r?\n/).entries()) {
      if (/^```/.test(line.trim())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const match of line.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
        const target = match[2];
        if (/^(https?:|mailto:)/.test(target)) continue;
        const [filePart, anchorPart] = target.split("#");
        const targetRel = filePart
          ? normalize(`${dirname(rel)}/${filePart}`)
          : rel;
        assert.ok(
          existsSync(resolve(repoRoot, targetRel)),
          `broken file link in ${rel}:${idx + 1} -> ${target}`,
        );
        if (anchorPart && anchorsByFile.has(targetRel)) {
          assert.ok(
            anchorsByFile.get(targetRel)!.has(anchorPart),
            `broken anchor in ${rel}:${idx + 1} -> ${target}`,
          );
        }
      }
    }

    if (rel === "docs/api.md" || rel === "docs/api-quickstart.md") {
      for (const raw of extractCommandJsonPayloads(text)) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if ("batchId" in parsed && "commands" in parsed) {
          batchCommandSchema.parse(parsed);
          validatedCommandPayloads++;
        } else if ("op" in parsed && "mutationId" in parsed) {
          commandSchema.parse(parsed);
          validatedCommandPayloads++;
        }
      }
    }
  }

  assert.ok(
    validatedCommandPayloads >= 3,
    `expected >=3 validated doc command/batch payloads, got ${validatedCommandPayloads}`,
  );
});
