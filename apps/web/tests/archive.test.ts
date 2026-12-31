import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import { readArchive } from "../server/archive.ts";
import {
  InvalidTransfer,
  selectBranch,
  validateForest,
  type Manifest,
  type NodeData,
} from "@cms/core";

const node: NodeData = {
  ref: "n01",
  body: "\ufeffunchanged\r\n日本",
  parent: null,
  order: "1",
  archived: false,
  numberValue: null,
  dateValue: null,
  taskStatus: null,
  dueOn: null,
  completedAt: null,
  createdAt: "2027-01-01T00:00:00Z",
  updatedAt: "2027-01-01T00:00:00Z",
  outgoing: [],
  unresolved: [],
  attachments: [],
  extensions: {},
};
const workspace = {
  ref: "w01",
  name: "Temporary",
  revision: "1",
  roots: [{ ref: node.ref, hiddenByAncestor: false }],
};
const manifest: Manifest = {
  format: "outline-portable",
  version: { major: 1, minor: 0 },
  scope: "workspace",
  exportId: randomUUID(),
  exportedAt: "2027-01-01T00:00:00Z",
  requiredFeatures: ["tree"],
  counts: {
    workspaces: 1,
    items: 1,
    files: 0,
    internalLinks: 0,
    externalReferences: 0,
  },
  exclusions: [],
  workspaces: [{ ...workspace, directories: { n01: "w01-space/001-a--n01" } }],
};
test("portable v1 decoder accepts a fixed independent fixture and rejects damaged or ambiguous packages", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "portable-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const { body, ...metadata } = node;
  const md = "w01-space/001-a--n01/text.md",
    meta = "w01-space/001-a--n01/item.json";
  async function open(overrides: Record<string, string> = {}, mode = "valid") {
    const zip = new ZipFile(),
      path = join(dir, randomUUID());
    const writing = pipeline(zip.outputStream, createWriteStream(path));
    const files = {
      "index.html": "<script>never rendered</script>",
      "manifest.json": JSON.stringify(manifest),
      [md]: body,
      [meta]: JSON.stringify(metadata),
      ...overrides,
    };
    let sums = "";
    for (const [key, value] of Object.entries(files)) {
      if (mode !== "missing" || key !== md)
        zip.addBuffer(Buffer.from(value), key, {
          mode: mode === "symlink" && key === md ? 0o120777 : 0o100600,
        });
      if (key !== "unlisted")
        sums +=
          createHash("sha256")
            .update(mode === "mismatch" && key === md ? "changed" : value)
            .digest("hex") +
          "  " +
          key +
          "\n";
    }
    if (mode === "duplicate") zip.addBuffer(Buffer.from("duplicate"), md);
    zip.addBuffer(Buffer.from(sums), "checksums.sha256");
    zip.end();
    await writing;
    return readArchive(path, dir, 32768, async () =>
      assert.fail("no files in fixture"),
    );
  }
  const decoded = await open();
  assert.equal(decoded.forest[0].nodes[0].body, body);
  for (const mode of ["duplicate", "symlink", "mismatch", "missing"])
    await assert.rejects(open({}, mode), InvalidTransfer);
  for (const overrides of Array.of<Record<string, string>>(
    { unlisted: "payload" },
    { "A.md": "unexpected path" },
    {
      "manifest.json": JSON.stringify({
        ...manifest,
        workspaces: [
          { ...workspace, directories: { n01: "w01-space/../item" } },
        ],
      }),
    },
    {
      [meta]: JSON.stringify({
        ...metadata,
        extensions: { unknown: { id: "n02" } },
      }),
    },
    { [meta]: "x".repeat(1024 * 1024 + 1) },
  ))
    await assert.rejects(open(overrides), InvalidTransfer);
  for (const changes of [
    { scope: "account" },
    { workspaces: [...manifest.workspaces, ...manifest.workspaces] },
    { requiredFeatures: ["unknown"] },
    { version: { major: 2, minor: 0 } },
  ])
    await assert.rejects(
      open({ "manifest.json": JSON.stringify({ ...manifest, ...changes }) }),
      InvalidTransfer,
    );
});
test("selection cuts links without dropping the only content, rejects disconnected cycles and invalid nodes", () => {
  const child = {
    ...node,
    ref: "n02",
    parent: "n01",
    body: "",
    outgoing: ["n01"],
  };
  const file = {
    ref: "f01",
    path: "files/f01-example.pdf",
    originalName: "example.pdf",
    mediaType: "application/pdf",
    byteSize: "1",
    createdAt: node.createdAt,
  };
  const tree = validateForest([
    {
      ...workspace,
      nodes: [{ ...node, archived: true, outgoing: ["n02"] }, child],
    },
  ])[0];
  const branch = selectBranch(tree, "n02", true);
  assert(branch.nodes[0].archived);
  assert.equal(branch.nodes[0].outgoing.length, 0);
  assert.equal(branch.nodes[0].unresolved.length, 1);
  assert.deepEqual(validateForest([branch]), [branch]);
  assert(!selectBranch(tree, "n02", false).nodes[0].archived);
  assert(selectBranch(tree, "n01", false).nodes[0].archived);
  assert.doesNotThrow(() =>
    validateForest([
      {
        ...workspace,
        nodes: [
          { ...node, attachments: [{ ...file, originalName: "Example.PDF" }] },
        ],
      },
    ]),
  );
  assert.doesNotThrow(() =>
    validateForest([
      {
        ...workspace,
        nodes: [{ ...node, body: "   " }, child],
      },
    ]),
  );
  for (const nodes of [
    [
      node,
      { ...child, parent: "n03" },
      { ...child, ref: "n03", parent: "n02" },
    ],
    [node, { ...child, parent: "n99" }],
    [node, child, child],
    [{ ...node, outgoing: ["n01"] }],
    [{ ...node, outgoing: ["n99"] }],
    [node, { ...child, outgoing: ["n01", "n01"] }],
    [{ ...node, taskStatus: "done" }],
    [{ ...node, attachments: [{ ...file, mediaType: "text/html" }] }],
    [{ ...node, attachments: [{ ...file, mediaType: "application/pdf\r\n" }] }],
    [{ ...node, attachments: [{ ...file, originalName: "Meeting notes" }] }],
    [{ ...node, attachments: [{ ...file, path: "files/f01-example.txt" }] }],
  ])
    assert.throws(
      () => validateForest([{ ...workspace, nodes }]),
      InvalidTransfer,
    );
});
