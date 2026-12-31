# Content Backups

Each ZIP export contains **one workspace** or **one item and its descendants**. Restoring a ZIP always creates **independent copies** (with fresh UUIDs, private files, and version 1)—existing items, permissions, memberships, and edit history are never overwritten or merged. You can also restore a ZIP into a different account by signing in there first.

## Download a backup

1. **Sync pending device edits first.** Backups capture the server's latest committed state. If this browser has unsent edits, the dialog warns you to sync them first or choose **Export last server version**.
2. **Choose scope:**
   - **Whole workspace (owner only):** Open **Backup & restore → Backup** in the header and pick a workspace. Includes archived branches and all active files (empty workspaces are valid).
   - **Single branch (any member):** Open **… → Backup branch** on an item (in the outline sidebar, **Preview**, or **Item** view). Owners may include archived descendants. The selected item itself is included.
3. **Prepare and save:** Click **Prepare backup**, review the revision, timestamp, counts, tree, and exclusions, then click **Download ZIP**.

> **Security note:** Downloaded ZIPs are unencrypted plaintext and readable by anyone who holds a copy (including personal details or URLs inside note text). Store them privately—ideally in encrypted storage.

### Reading a backup offline

Unzip into a fresh folder and open `index.html` (only open offline HTML from a trusted source). It shows the full hierarchy, fields, links, backlinks, and local file links without a server or network connection:

- `text.md` — exact UTF-8 body text of the item
- `item.json` — authoritative metadata, fields, timestamps, links, and attachment list
- `files/` — original attachments (very deep branches use a short `deep/` directory while preserving logical structure in the manifest and index)
- `checksums.sha256` — SHA-256 manifest verified in full on restore (keep an unmodified copy of the ZIP for restoring; checksums detect corruption or missing files, not tampering)

## Restore a backup

1. **Choose a destination:**
   - **Workspace root:** Open **Backup & restore → Restore** and pick a writable workspace (create one from the workspace picker in the header first if you want a clean target).
   - **Under an existing item:** Open **… → Restore under item** on that item (in the outline sidebar, **Preview**, or **Item** view). Even a leaf item with content can accept children.
2. **Upload & select:** Pick an Outline ZIP (uploaded privately for validation). Workspace restores let you select a smaller source branch; item restores always import the ZIP's roots under the clicked item.
3. **Preview:** Click **Preview restore** and review the destination path, tree, archive visibility, attachment sizes, duplicate names, and outside references.
   - An omitted archived ancestor keeps the imported root hidden by default. Explicitly archived items preserve their flags.
   - Shared workspaces require explicit confirmation that other members will see the imported content.
4. **Commit:** Click **Restore a copy**.
   - Manual destinations append roots in source order (no wrapper folder); automatic destinations sort incoming roots using the destination's policy.
   - Restoring a branch under one of its own original descendants is safe because every copy gets a new UUID.
   - Re-importing an identical ZIP requires explicitly choosing **Make another copy**.
5. **Inspect or undo:** Use **View imported items** or expand **Imported roots** on the receipt. **Archive imported roots** is available until the workspace revision changes again.

### Outside references

Outgoing links whose target was excluded from the ZIP appear as **Outside this backup** (private targets are never leaked). Open the item editor and click **Resolve** to link it to a visible item, or **Remove reference** if the item still has other qualifying content.

Custom task statuses assigned to exported items are registered in the destination workspace on restore. Unused choices stay in the source workspace. Older versions that accept only Open and Done cannot restore a ZIP containing custom statuses.

## Sorting preservation

- Numbered directories and `index.html` reflect visible sibling order. The manifest records `rootSort`, and item `extensions` store hidden manual `sortDate` values and explicit `childSort` overrides. Earlier v1 ZIPs without sort extensions still import using sibling order; unknown extensions are rejected.
- Existing destinations keep their current sort settings (a restore that creates its destination through the API uses the backup's workspace default). If an imported root previously inherited a different mode, its copy receives an explicit override to preserve its child order. Manual positions of imported roots can adjust to append them to an existing list; hidden manual positions inside a branch survive switching sort modes and back.
- Original creation and modification times used for sorting carry over separately from database audit timestamps until the copy is edited locally.

## Recovery & limits

- **Interrupted sessions:** Close the dialog freely and return via **Backup & restore → Recent activity** to monitor progress, download a ready ZIP, cancel a job, or view receipts. Reloading after a dropped response reopens the saved job—check its status before re-uploading. A changed destination, membership, or pending operation requires another preview.
- **Expiry & rejection:** Prepared data expires after **2 hours** (unclaimed files are cleaned up automatically). A rejected ZIP makes no workspace changes. Keep your local ZIP until the restore is verified.
- **What is excluded:** Unsent browser drafts, removed attachments, prior revision history, account profiles, and workspace grants. Operators still need coordinated [database and bucket backups](operations.md#storage-backup-and-restore).

| Limit                         | Maximum per ZIP                                   |
| ----------------------------- | ------------------------------------------------- |
| Workspaces                    | 1                                                 |
| Compressed size               | 128 MiB                                           |
| Expanded size                 | 192 MiB                                           |
| Total UTF-8 body text         | 16 MiB                                            |
| Items                         | 10,000                                            |
| Outgoing + outside references | 50,000                                            |
| Files                         | 1,000 (standard 25 MiB/file & format rules apply) |
| ZIP entries                   | 32,000                                            |

For larger workspaces, export and restore smaller branches separately (cross-branch links become outside references).
