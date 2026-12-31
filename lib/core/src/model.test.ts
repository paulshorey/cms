import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commandSchema,
  applyFields,
  emptyFields,
  wouldCycle,
} from "./model.ts";
import { labelOf, validateForest, type NodeData } from "./portable.ts";
import { randomUUID } from "node:crypto";
test("exact fields, strict requests and unbounded parent walks", () => {
  const request = {
    mutationId: randomUUID(),
    itemId: randomUUID(),
    baseVersion: "1",
    op: "setFields",
    data: { numberValue: "-9999999999999999.00" },
  };
  assert.deepEqual(commandSchema.parse(request), request);
  for (const data of [
    { numberValue: 0 },
    { dateValue: "2025-02-29" },
    { actor: "me" },
    {},
  ])
    assert.equal(commandSchema.safeParse({ ...request, data }).success, false);
  const item = {
    ...emptyFields,
    id: "0",
    parentId: null,
    body: "0",
    version: "1",
    sortKey: "1",
    archived: false,
  };
  assert.equal(applyFields(item, { dueOn: "2026-12-18" }).taskStatus, "open");
  const tree = new Map(
    Array.from({ length: 5000 }, (_, n) => [
      String(n),
      { ...item, id: String(n), parentId: n ? String(n - 1) : null },
    ]),
  );
  assert(wouldCycle(tree, "0", "4999"));
  assert(!wouldCycle(tree, "4999", "0"));
});

test("portable forests accept previously emptied existing items and label them Untitled", () => {
  const now = "2027-01-01T00:00:00.000Z";
  const baseNode: NodeData = {
    ref: "n01",
    parent: null,
    order: "1",
    archived: false,
    body: "",
    numberValue: null,
    dateValue: null,
    taskStatus: null,
    dueOn: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    outgoing: [],
    unresolved: [],
    attachments: [],
    extensions: {},
  };
  const targetNode: NodeData = {
    ...baseNode,
    ref: "n02",
    order: "2",
    body: "Target",
  };
  const forest = validateForest([
    {
      ref: "w01",
      name: "Personal",
      revision: "2",
      roots: [
        { ref: "n01", hiddenByAncestor: false },
        { ref: "n02", hiddenByAncestor: false },
      ],
      nodes: [baseNode, targetNode],
    },
  ]);
  assert.equal(labelOf(forest[0].nodes[0]), "Untitled");
  assert.equal(labelOf({ ...baseNode, outgoing: ["n02"] }), "Linked item");
  assert.equal(
    labelOf({ ...baseNode, unresolved: ["x01"] }),
    "Outside this backup",
  );
});
