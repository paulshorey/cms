# Content backups

Each download contains one workspace or one item and its descendants. You can restore into another account by signing in there and choosing the ZIP. A restore adds independent copies. Existing content, permissions, membership and edit history stay in place.

## Download

1. Finish syncing on devices where you have edits. The backup captures the server version. The dialog warns about pending edits in this browser. Sync them in their original editor or choose **Export last server version**.
2. To back up a workspace, open **Backup & restore** in the header, choose **Backup** and select a workspace you own. This includes archived branches and all current files. Empty workspaces are valid.
3. To back up one item, click **Backup** on that item. The outline also has a compact down arrow. Any member can export a visible branch. Owners can include archived descendants. The selected item itself is included.
4. Click **Prepare backup**. Check the revision, capture time, counts, tree and exclusions. Click **Download ZIP**. Keep the file somewhere private, preferably in encrypted storage. The ZIP itself is readable by anyone who has a copy. Links and personal details typed directly into text remain there.

Extract the ZIP into a new directory and open `index.html` offline. The index includes the hierarchy, links, backlinks, fields and file links. Each folder contains the exact text in `text.md`, metadata in `item.json` and original files under `files/`. Deep paths use a short `deep/` directory. The manifest and index retain the logical hierarchy. Only open offline HTML from a trusted source.

Keep an unchanged copy for restoration. The importer checks every entry against `checksums.sha256`, including the offline index. Checksums detect accidental edits and missing files. They cannot prove who created a ZIP.

## Restore

1. To append to a workspace root, open **Backup & restore → Restore** and choose a writable workspace. Use **+ Workspace** first if you want an empty destination. To append beneath a particular item, click **Restore** on that item or the up arrow on its outline row. Even a leaf with content can receive children.
2. Select an Outline ZIP. This uploads a private temporary copy for validation. A workspace restore can select a smaller source branch. The item action always takes the roots from the ZIP and uses the item you clicked. There is no location picker in the item flow.
3. Click **Preview restore**. Check the full destination path, tree, archive visibility, attachment sizes, duplicate names and outside references. An omitted archived ancestor keeps the selection hidden by default. Explicitly archived nodes retain their own flags. A shared workspace requires confirmation that other members may see this content.
4. Click **Restore a copy**. Manual destinations append items in source order without an extra folder. Automatic destinations sort incoming roots using the destination policy. Copies receive new IDs, private files and version 1. You can restore under an original descendant safely. Repeating an identical ZIP requires **Make another copy**. Similar titles and identical bytes never cause a merge.
5. Open **View imported items** or expand **Imported roots** on the receipt. Hidden roots are excluded from the active outline. The workspace backup and offline index retain them. **Archive imported roots** is available while the workspace revision remains unchanged. After further edits review each root manually. Archive retains the data.

**Outside this backup** marks an outgoing link whose target was excluded. The original target is private. In the item editor choose **Resolve** to link to a visible item or **Remove reference** if other content remains. An unresolved link can be a node's only content.

## Recovery and limits

- Close the dialog to work elsewhere. Reopen **Recent activity** to inspect progress, reopen a prepared download, cancel a transfer or find a receipt. Reloading after a lost response reopens the saved job. Check its result before uploading the ZIP again.
- A changed destination, membership or pending operation requires another preview. A rejected ZIP makes no changes to the tree. Retry failed preparation with the intact original. Keep your local ZIP until you have verified the result.
- Prepared data expires after two hours. The worker releases unclaimed objects after cancellation, failure or expiry. Receipts remain available to authorized users. Downloaded ZIPs remain yours.
- One workspace per ZIP, 128 MiB compressed, 192 MiB expanded, 16 MiB total UTF-8 body text, 10,000 items, 50,000 outgoing and outside references, 1,000 files, 32,000 entries. The ordinary upload limit and allowed file formats apply. The server rejects oversize packages in full. For a large workspace, back up smaller branches. References between separate exports remain outside references.
- These are current-content backups. They exclude unsent drafts, removed files, previous revisions, account information and grants. There is no account-wide ZIP or continuous cross-account sync. [Temporary workspaces](temporary.md) make local backups before sign-in. Operators still need coordinated [database and bucket backups](operations.md).

## Sorting

A backup writes the visible sibling order into the numbered directories and reading view. The manifest section includes the root sort mode. Each item's metadata can include its hidden manual date and an explicit child sort mode in `extensions`. The reader accepts earlier v1 packages without these fields and uses their sibling order. Unknown extensions are rejected.

Existing destinations keep their settings, including an empty workspace created with **+ Workspace** before the restore. When a copied root used to inherit a different sort mode, its copy gets an explicit override to preserve the way its own children appear. Manual positions of imported roots can change to append them to an existing list. Inside a branch and in an empty automatically sorted destination, hidden manual positions survive a switch to another sort and back. A restore that creates its destination through the API uses the backup's workspace default. The creation and last modification dates used for sorting are carried over separately from database audit times. After a local change the modification sort uses the time of that change.
