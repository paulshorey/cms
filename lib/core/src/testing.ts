// Server-side test utilities. Keep Git out of the deployed application's import graph.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Migration } from "./db.ts";

// Compare the target commit's exact files before executing any candidate SQL.
// A plain local run can also rehearse the latest upgrade in a source archive.
export function migrationBase(files: Migration[], sha?: string) {
  if (!sha) return files.slice(0, -1);
  assert.match(
    sha,
    /^[a-f0-9]{40}$/,
    "CMS_MIGRATION_BASE must be a full Git commit SHA",
  );
  const tree = sha + ":lib/core/migrations";
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
    });
  const names = git("ls-tree", "-z", "--name-only", "--full-tree", tree)
    .split("\0")
    .filter((n) => n.endsWith(".sql"));
  assert(names.length, "No migrations at the target commit");
  for (const [i, name] of names.entries()) {
    assert.equal(
      files[i]?.name,
      name,
      "Append migrations after the target's existing files. Check " + name,
    );
    assert(
      files[i].sql === git("cat-file", "blob", tree + "/" + name),
      "Modified migration " +
        name +
        ". Restore the file and append a new migration.",
    );
  }
  return files.slice(0, names.length);
}

// Selected invariants are independent of the clean-vs-upgrade comparison.
// Check the public schema dump from the local test database only.
export function assertSchemaContract(schema: string) {
  for (const invariant of [
    "workspace_task_statuses_pkey PRIMARY KEY (workspace_id, label)",
    "CREATE TRIGGER register_task_status BEFORE INSERT OR UPDATE OF task_status ON public.items",
    "CREATE TABLE public.workspace_editor_leases (",
    "workspace_editor_leases_pkey PRIMARY KEY (workspace_id, account_id)",
    "CREATE UNIQUE INDEX accounts_auth_subject_lower_idx",
    "FOREIGN KEY (workspace_id, parent_id) REFERENCES public.items(workspace_id, id) ON DELETE RESTRICT",
    "CREATE FUNCTION public.active_ids(space uuid)",
    "CREATE FUNCTION public.item_lacks_content(subject uuid)",
    "CREATE CONSTRAINT TRIGGER item_content AFTER INSERT ON public.items",
    "CREATE TRIGGER immutable_revision",
    "attachments_object_key_key UNIQUE (object_key)",
    "sort_date numeric",
  ])
    assert(schema.includes(invariant), "Missing schema contract: " + invariant);
}
