import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commandSchema,
  applyFields,
  emptyFields,
  wouldCycle,
} from "./model.ts";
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
