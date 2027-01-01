# Portable backups, restore and guest capture

> **Status: Archived design proposal (December 2026 — partially superseded).**
>
> Use the live docs below for shipped behavior; this file preserves the broader architecture rationale and unshipped future ideas (account-wide archives, multi-workspace restore selections, history supplements, and signed-in multi-tab handoff).
>
> | Topic                                                      | Shipped documentation                                   |
> | ---------------------------------------------------------- | ------------------------------------------------------- |
> | ZIP backup & restore (one workspace or branch per ZIP)     | [Content Backups](backups.md)                           |
> | Temporary guest editing, signup auto-merge & sign-in merge | [Temporary Editing](temporary.md)                       |
> | Transfer & guest HTTP endpoints                            | [HTTP API v1](api.md#portable-transfers)                |
> | Worker leases, staging & operational recovery              | [Operations](operations.md#portable-transfer-lifecycle) |

## Recommendation

Keep the item model. Build one way to copy a **forest** (one or more roots plus their descendants, links and files) into a chosen destination. Feed it from a downloaded archive, a guest workspace on this device or an authorized workspace on the server. Each source has different access checks. All three use the same validation, ID mapping and commit logic.

A restore creates an independent copy. Live sync continues to edit an existing item by its own ID and version. This distinction lets someone restore the same trip twice, carry a guest notebook into an account once, and keep editing their personal workspace across devices without guessing whether two notes with the same words are the same note.

### Decisions that change the product

| Question                                           | Recommended default                                                                                        | Choose differently if…                                                                                                |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Must guests recover work after losing this device? | Save locally and offer a backup before login.                                                              | Recovery is essential. Offer an optional server copy with a recovery key or verified identity and a retention policy. |
| Does a repeated import update existing items?      | Create independent copies only after an explicit action.                                                   | Users expect changes to propagate. Design pairing and conflict resolution before offering sync between accounts.      |
| What belongs in a new account's history?           | Import current data with new history and retain permitted historical material in the downloadable archive. | Users need browsable old versions in the app. Add a separate read-only historical record, with explicit access rules. |
| Who may export a team workspace?                   | Owner only for bulk exports.                                                                               | Teams want delegation. Add a separate permission and audit trail before enabling it.                                  |

### What the user sees

| Action               | Experience                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start writing        | Open the app with a focused, empty textarea. Start typing, paste an image or add a child. No sign-in, title, category or destination required.                                                                                                                                                                                             |
| Save guest work      | Use a single **Temporary** workspace on the device. A persistent top banner shows item and file counts, sign-in and backup.                                                                                                                                                                                                                |
| Sign in              | Keep temporary work separate. The banner offers to merge into the active workspace, choose a folder or discard. This applies to both login and registration.                                                                                                                                                                               |
| Download             | **Back up this branch** includes the selected item. **Back up workspace** includes all roots. **Download my data** covers all owned workspaces, including archived items. Show scope, counts, size, time and any exclusions before download.                                                                                               |
| Read outside the app | Extract the ZIP and open `index.html` offline. Browse the same hierarchy in an IDE. Each item has its own text, metadata and original files.                                                                                                                                                                                               |
| Restore              | Pick a ZIP, select a workspace or branch inside it, then pick a destination workspace and optionally a parent item. Show the resulting tree, count of new items, files, size, archived items, references outside the selection and possible duplicates. **Restore a copy** adds the previewed content. Cancel makes no change to the tree. |
| Return to the result | Open the imported roots, show a receipt and provide **View imported items**. A lost response or refreshed page resumes the same operation. **Make another copy** starts a new one.                                                                                                                                                         |

For manual ZIP restores, default to the last private workspace the user owns or a new private workspace. Guest merges use the active workspace instead. Never silently deposit personal work into a shared team space. Show its audience before confirmation. An account archive defaults to a separate new private workspace per source workspace. Allow a separate destination per source, including the same existing parent for several sources. Group the sources by destination workspace, keep their displayed order within each group and report each group's result separately.

## Baseline before implementation

The current [schema](../lib/core/migrations/001_baseline.sql), [write path](../lib/core/src/write.ts) and [browser sync](../apps/web/src/sync.ts) support more features. Preserve the following boundaries.

- One globally unique UUID per item, with one optional parent. Workspace-scoped foreign keys protect containment and links. An item can hold every supported content type and still be a parent.
- Workspace locking, item versions, append-only history, mutation receipts and deferred content checks give the copy operation a solid foundation. The API already keeps decimals and large counters as strings.
- The [normal snapshot](../lib/core/src/read.ts) omits archived branches, hidden link targets and removed files. It cannot serve as a complete backup. Create a dedicated authorized export reader.
- The [file service](../apps/web/server/files.ts) verifies uploads and computes a digest. Attachment rows lack a durable digest today. The browser keeps pending upload bytes in memory. Local guest dates, amounts, tasks and files, a consistent database and object snapshot, and retryable bulk imports need explicit work.
- Public signup, guest storage, account linking and a user-facing restore API are absent. Operator recovery in the [operations guide](operations.md) still needs independent database and object backups. A user archive cannot restore lost credentials, grants, sessions or the server's audit log.

**Readiness judgment.** Continue building on this architecture. Establish the portable format and a round-trip test before adding another kind of content. Full workspace snapshots and rendering every row are reasonable for the current personal scale. Set tested size limits before opening large imports or public uploads.

## The copy rules

### Placement and identity

An item's primary key applies across the whole database. Changing the destination parent cannot prevent a key collision. Separate three identifiers.

| Identity                      | Scope and purpose                                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archive reference, e.g. `n02` | Names one node within this package. Never use it as a database ID, credential or permission to look up a live record.                                                                                                                   |
| Destination UUID              | Allocate a fresh server-generated [UUIDv4](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.4) for each copied item and attachment, plus an independent random storage key per file. A newly created workspace also gets a new ID. |
| Operation ID                  | Generated once for a confirmed intent, persisted before sending and reused across retries. A different deliberate copy gets a different operation ID even for identical bytes.                                                          |

For a branch, attach the selected root itself under the chosen parent. For a workspace, append its top-level items directly under that parent. A null destination parent means the workspace root. Preserve sibling order, do not rename or replace existing siblings, and show the resulting breadcrumb. Keep distinct items with identical titles, text, checksums or dates.

**Example.** Copy `Trip → Receipts → Hotel` under `Taxes`. The customer already has a child called `Receipts` there.

| Archive ref    | Destination ID (abbreviated) | Destination parent | Outgoing links |
| -------------- | ---------------------------- | ------------------ | -------------- |
| `n01` Trip     | `A7`                         | Existing Taxes     | `C4`           |
| `n02` Receipts | `B2`                         | `A7`               | —              |
| `n03` Hotel    | `C4`                         | `B2`               | `A7`           |

All three IDs are new. The existing Receipts stays untouched. The Hotel file belongs to `C4`. Both directions of the Trip–Hotel reference survive. Copying the same frozen branch under one of its original descendants is safe because every copied item is new. A **move** into one's own descendants must still fail.

### Links, boundaries and content

1. Determine the selected set by following parent edges only. Use an iterative walk. Reject duplicate refs, missing internal endpoints, self-links, containment cycles, disconnected cycles and duplicate edges. Allow reciprocal and circular references between distinct nodes.
2. Allocate all destination IDs before writing edges. Attach roots as described above. Rewrite every internal parent, outgoing link and file owner using the mapping. Recompute backlinks from outgoing links. Never modify an original item to add a backlink.
3. For an outbound link leaving the selection, keep a visible, inert **Outside this backup** reference. Omit the target's original UUID, text, filename and private URL. Use an opaque package-local token so repeated references remain distinguishable. Exclude incoming edges from outside. If the user selects a smaller branch during restore, apply the boundary again. Literal URLs in user text stay literal. Explain that they can still contain personal information.
4. A link can be an item's only content, including when its target is archived. Add an unresolved-reference record owned by the new item and count it as link content in both model validation and the deferred database checks. Display it explicitly. Let users resolve it to an authorized target within the same workspace or remove it subject to the last-content rule. Preserve it on subsequent exports. Never invent text or silently drop an otherwise empty item.
5. Export the stored archive flag on each item. Distinguish an explicitly archived node from a descendant hidden only by ancestry. Reproduce those flags on restore. Record `hiddenByAncestor` for selection roots in the manifest, including roots of direct branch backups. For a narrower selection also consider archived ancestors inside the package. If an omitted ancestor hid the selected root, preview its changed visibility and offer to keep it archived. The destination parent itself must be active.
6. Keep text verbatim, exact decimals including zero, dates, task state, due date, completion instant, file bytes, filenames and order. Preserve source timestamps in dedicated import provenance retained on re-export. Destination actor, creation time, version, permissions and import history describe the real import. Children and backlinks alone still cannot qualify an empty item.

## A ZIP that people can actually use

Use a UTF-8 ZIP with one directory per item, a static reading view and a small versioned metadata file per node. Here is a shortened layout for a branch.

```text
index.html
manifest.json
checksums.sha256
w01-travel/
  001-trip--n01/
    text.md
    item.json
    001-receipts--n02/
      text.md
      item.json
      001-hotel--n03/
        text.md
        item.json
        files/
          f01-receipt.png
```

- `index.html` is a generated, script-free table of contents and full reading view with escaped text, local images, metadata, links and backlinks. Use only generated relative paths and anchors. Block remote resources and active content. Never render raw user HTML or execute an uploaded index. The importer ignores generated presentation files.
- `manifest.json` specifies format, major/minor version, required capabilities, export ID, UTC timestamp, source scope, workspace names and revisions, root refs and their inherited visibility, counts, exclusions and a directory lookup for each ref. For an account archive, list the optional reading-only supplements explicitly. Use `account/profile.json` and `history/<workspace-ref>/<node-ref>.md`. The importer verifies their paths, lengths and checksums and excludes their contents from the import graph. The manifest contains no note bodies or binary data. IDs in the package are unique across workspaces. Keep the exported attachment order explicit in each item's array.
- `text.md` is the exact UTF-8 body, including line endings. It may be empty for a file-only, scalar-only or link-only item. No YAML headers to strip and no forced Markdown conversion. `item.json` is authoritative for relationships, types, timestamps and file ownership. The physical layout is for browsing.
- Use short generated ASCII path segments with a sibling ordinal, optional safe slug and unique ref. Retain original Unicode names in metadata. Prevent platform-reserved names and case or Unicode aliases. Set a conservative relative path budget, e.g. 160 bytes including the longest file suffix. When a branch would exceed it, place the node at `w01-travel/deep/n123/` with short filenames. Continue the logical tree in metadata and the index. [Windows path limits](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation) and [Notion's export guidance](https://www.notion.com/help/export-your-content) explain the need for a fallback.
- `checksums.sha256` lists every other file exactly once, including the manifest and sidecars. Verify raw bytes and lengths. This borrows the manifest principle from [BagIt section 2.1.3](https://www.rfc-editor.org/rfc/rfc8493.html#section-2.1.3). Checksums detect changes but do not authenticate an archive. Treat even a fully matching package as untrusted. For v1 reject changed or missing files with exact relative paths. A later **Import edited folder** mode can explicitly validate intentional edits.
- Use a private server-side stream from database records and immutable objects into ZIP entries. No full unpacked directory, no base64 and no need to hold all attachments in memory. For a local guest export use the same writer interface with browser streams. Default output is readable plaintext. Warn about sensitive files and recommend encrypted storage.

Example `item.json` for a completed task with an attachment (illustrative sizes).

```json
{
  "ref": "n03",
  "parent": "n02",
  "order": "1",
  "archived": false,
  "numberValue": "124.50",
  "dateValue": "2027-01-05",
  "taskStatus": "done",
  "dueOn": "2027-01-08",
  "completedAt": "2027-01-05T10:30:00Z",
  "createdAt": "2027-01-01T09:00:00Z",
  "updatedAt": "2027-01-05T10:30:00Z",
  "outgoing": ["n01"],
  "unresolved": [],
  "attachments": [
    {
      "ref": "f01",
      "path": "files/f01-receipt.png",
      "originalName": "Receipt.png",
      "mediaType": "image/png",
      "byteSize": "33343",
      "createdAt": "2027-01-05T10:30:00Z"
    }
  ],
  "extensions": {}
}
```

The format combines two useful precedents. [Notion](https://www.notion.com/help/export-your-content) makes exported pages and assets browsable, while [Joplin](https://joplinapp.org/help/apps/import_export/) offers a metadata-preserving re-import format and individual files. CMS needs both properties in the same package.

### Scope and compatibility contract

**Download my data** should include a human-readable account profile, every owned workspace including empty ones, archived descendants, all retained current attachments and an owner-only history supplement. Export permitted historical text, field changes and timestamps as separate readable files. Label missing or previously removed bytes honestly. Never serialize raw revision payloads, authentication material, member identities, grants, receipt internals or bucket keys. Explicitly list excluded shared workspaces. Team policy can later grant export rights. Any workspace member with current read access may export an active branch they can see. Only owners may export whole workspaces or include archived items in branch backups.

Restore current content and archive state. Keep any historical supplement for reading outside the app. Do not impersonate past authors, replay administrative actions, merge security settings or make historical material visible to a destination team. Clearly label that distinction in the download and import previews. A current-state export alone must be labeled **Content backup** until the complete account download exists.

Each new content type must ship a typed codec, version, validation and size limits, a readable representation, reference remapping rules, a statement about what counts as content, and golden round-trip tests. Reject unsupported required features or future major versions before mutation. Preserve understood optional extensions losslessly. Block imports whose opaque extensions could conceal references or data the reader cannot retain. Convert old versions to the current in-memory model using explicit converters and keep old fixture archives in tests.

## How to implement it

### One transfer service, several sources

```text
Owner snapshot ──┬── ZIP writer ── downloaded file ── ZIP reader ──┐
                 └── authorized same-server copy ─────────────────┤
Guest IndexedDB ──── local manifest + original files ─────────────┤
                                                                 ▼
                    validate → plan → confirm → stage → commit → receipt
```

The arrows show data flow. The server must revalidate everything received from a browser. Guest files upload only after sign-in and destination confirmation. ZIP uploads need a private, temporary validation step before showing the final plan. Never build a ZIP just to move guest content during sign-in.

- **`lib/core`** owns the versioned portable model, traversal, remapping, import planning, authorization, database transaction and result. Keep pure codecs browser-safe as with `@cms/core/model`. Add a separate `lib/*` package only if the format becomes useful outside this app.
- **`apps/web/server`** handles same-origin endpoints, file streams and bounded background jobs. Start with a restartable worker in the existing app process backed by PostgreSQL leases. Keep HTTP requests short. A second worker can use the same job table later.
- **`apps/web/src`** owns the destination picker, guest store, progress, conflict and retry UI. Keep draft data distinct from signed-in snapshots. All authenticated endpoints follow the existing [API conventions](api.md), including the expected-account check on writes. Keep the service worker's existing shell-only cache and API bypass for all private transfer requests. The cached shell can reopen guest work after an earlier online visit. Keep guest and signed-in records isolated in IndexedDB and apply the existing authenticated cache and draft rules on sign-out.

Possible endpoints under `/api/v1` are `POST /exports`, `GET /exports/:id` and `GET /exports/:id/download`, then `POST /imports`, `PUT /imports/:id/files/:ref`, `POST /imports/:id/plan`, `POST /imports/:id/commit` and `GET /imports/:id`. Return an opaque job ID, state, counts and safe errors. Require the owning actor on every request. Cancellation is permitted before commit. A completed job returns its existing receipt.

### Export a consistent snapshot

1. Show unsynced changes, file uploads and unresolved conflicts before export. Offer **Sync first**, **Export last server version** or **Cancel**. Include the captured revision and timestamp. Other offline devices may have unpublished changes. Never imply the server has those drafts.
2. Use a dedicated snapshot reader with the branch, workspace and account permissions above. For a member's active branch export, traverse only visible rows. Recheck the required role and access to the captured scope at download. If a member can no longer read any captured item, discard the artifact and offer a fresh selection. Never disclose out-of-scope item counts or labels to a caller without access. Confirm ownership for every workspace in an account export. Capture rows, revisions and object references from one [repeatable-read database snapshot](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-REPEATABLE-READ). Finish the transaction before compressing or fetching bytes.
3. Protect referenced objects with expiring export leases coordinated with garbage collection. Register pins under the same locking protocol used by deletion, or fail and retry if any referenced key disappears. Use a read-write repeatable-read transaction if recording pins in that snapshot. Avoid storage I/O under database locks.
4. Verify stored digest and length while streaming. Persist SHA-256 on new attachments. Backfill legacy hashes from verified reads and mark missing files as failures. Publish a complete archive only when every required entry is verified. Keep jobs and archives private, recheck access before download, expire artifacts after a short window and release pins even after worker crashes.

### Restore atomically and safely

1. **Validate.** Stream ZIP entries through a strict parser. Reject absolute paths, traversal, links, duplicate normalized names, unlisted payloads, encrypted entries and malformed graphs. Treat attachments as opaque bytes and never unpack them recursively. Apply the ordinary upload type and size rules to them. Enforce real decompressed bytes, entry count, text, CPU and per-account storage quotas while reading. Never extract to a user-provided path, execute archive content or fetch a URL from it. Apply [OWASP's file upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html).
2. **Plan.** Resolve only destinations the authenticated user can edit. Validate the entire selected graph and show content counts, exclusions, warnings and available storage. Require explicit confirmation of a shared destination. Bind the plan to actor, source digest, selection, destination, parent identity and version, ancestry, visibility, audience and all options. If any placement or audience check changes, make the user review the location again.
3. **Stage.** Inspect and write each file to a fresh private immutable key before opening the content transaction. Record size and digest, support resuming missing files, and reserve quota. The existing cleanup scans unowned `cms/` keys. Exclude reserved keys from ordinary orphan cleanup. Under the same batch lock finalization uses, durably mark expired or cancelled attempts closed before deleting their staged keys outside the transaction. A committed job transfers key ownership to its attachment rows. A lost response must never trigger deletion.
4. **Commit.** Give each destination batch its own immutable operation ID and receipt under the overall restore job. Commit all sources mapped to the same workspace together. At finalization acquire workspace locks first in stable order, then lock the batch. Return an existing receipt only after rechecking access. For a new commit confirm the staging lease is active and objects are reserved. Recheck permissions and placement under the lock. Reserve sibling order after existing children. For a new workspace create it within the same transaction. Allocate the complete mapping, insert items parent-first, then attachments, internal links and unresolved references. Validate deferred content constraints. File-only items and links to later siblings must work. Write one initial import revision per item, advance the workspace revision once per batch, and record the receipt in the same transaction. No network calls inside the transaction.
5. **Recover.** After commit, reload a confirmed snapshot without silently rebasing pending offline changes. Report imported roots, counts, warnings and a batch ID. Reuse the stored result after interruption. Before commit, an error leaves the existing tree unchanged. If a batch is imported into the wrong location, offer to archive the new roots only after checking for moves, new descendants and edits since import. Otherwise show the affected roots for manual review. For multi-workspace jobs show success per destination. Resume unfinished batches by their original IDs. If a batch needs a new plan, first confirm the old attempt cannot commit, then assign a new operation ID to that batch alone. Each destination batch commits atomically.

Use forward migrations for transfer jobs, private file reservations and export pins, import receipts and node mappings, attachment digests and unresolved references. Keep durable receipt keys separate from expiring upload bytes. Scope job IDs and receipts to the account. Authorize source and destination on direct copies, acquire multiple workspace locks in a stable order and use the frozen selection when both sides are the same workspace. Never accept an arbitrary source account ID as proof of control. Rolling back a deployment must leave existing items readable. Gate writes of new reference types until every reader understands them.

### Duplicate copies, retry and future sync

| Situation                                         | Rule                                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Request timed out after commit                    | Look up the original actor plus operation ID. Return its receipt after rechecking access. No second copy.                                    |
| Same operation ID, different bytes or destination | Reject with a conflict. Re-plan with a new ID.                                                                                               |
| Same ZIP deliberately restored twice              | Warn that it was previously imported. Let the user inspect the result or explicitly create another independent copy.                         |
| Different notes with identical text               | Keep both. Do not merge by title, path, text, timestamps or file hash.                                                                       |
| Returning guest signs in repeatedly               | Resume the device's persisted transfer intent. Ensure one committed claim per guest workspace. Never use a digest alone to infer ownership.  |
| Same live account on multiple devices             | Keep the existing command receipts, base versions and conflict UI. No archive transfer for ordinary sync.                                    |
| Ongoing sync between accounts                     | Share a workspace through grants for collaborative editing today. Continuous replication of independent copies is a separate future feature. |

Follow the [caller-provided request ID pattern](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/). Replaying an import must check the original request before checking whether its parent version has since changed. Never silently replay an expired or ambiguous receipt as a fresh import. Offer status or a deliberate new copy.

If independent replicas become necessary, add an explicitly paired source and destination with durable source-to-target mappings, baseline versions, a change cursor, tombstones, conflict choices and revocation. Archive-local IDs expire with each package. A restored copy must never become a live replica automatically.

## Guest capture and merging accounts

### What to borrow from Notes

The production Notes implementation reviewed at `1de52e6` creates a database-backed anonymous account, upgrades it in place for signup, and uses a short-lived merge token when signing into an existing account. Its backup reader stages imported records and invokes the sign-in merge inside one transaction. The relevant files in the Notes repository are `docs/auth/login-signup.md`, `lib/db-items/sql/user/anonymous.ts` and `lib/db-items/sql/user/backup.ts`.

Keep the immediate capture experience and shared merge logic. Change the guest storage default and copy semantics. CMS has arbitrary-depth parentage, reciprocal links and attachments. Two identical lines under different parents may express different intentions. Avoid silently merging workspaces by name or dropping repeated items by content signature.

| Guest option                                           | Benefit                                                                                                                     | Cost                                                                                                                                                                  |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local guest with text, dates, amounts, tasks and links | Instant start, offline use, no public upload endpoint                                                                       | Clearing site data loses unexported guest work. No recovery on another device.                                                                                        |
| **Local guest with bounded file support**              | Adds camera receipts, pasted images and file-only items without anonymous server storage                                    | Requires durable browser blobs, quotas and clear failure handling. Recommended target.                                                                                |
| Server-backed anonymous account                        | Survives local data eviction when the guest still has a valid session or recovery mechanism. Supports uploads before login. | Requires an anonymous authentication lifecycle, abuse controls, storage budgets, expiry and a safe claim protocol. A lost cookie still requires a recovery mechanism. |

### One temporary workspace

A signed-out visitor has one local workspace, **Temporary**, per browser profile and site. The label matches the banner and reminds visitors that the content is local. A newly registered account still gets **Personal** as its first permanent workspace. Neither label is an identifier.

Show the fixed Temporary label in place of the workspace picker. Guests can add any number of roots, children and deeper descendants. Hide workspace creation, renaming and switching. Enforce the same limits in the guest store and every entry point, including shortcuts and direct routes. A guest backup contains one tree or all its roots. Account archives can still contain multiple workspaces. ZIP restore requires sign-in.

### Persistent temporary edits banner

Place the banner across the top of every workspace view, including Preview, without covering the editor. Keep it visible while scrolling. Do not show a close button, **Later**, a dismiss gesture or an automatic timeout. Reconstruct it from outstanding guest data after navigation, refresh or reopening the site. The user can keep working without making a choice.

**Signed out**

> **Temporary edits: 6 items, 2 files**
>
> Changes to your notes and files are stored in this browser. Sign in to sync them across devices or download a backup.
>
> [ Sign in ]　[ Download backup ]

- Show the saved notice after the first qualifying item commits locally. Count distinct saved items at every depth and attached files separately, including a file-only item in both counts. Count each attachment once, even if two have the same bytes. Exclude blank placeholders, links as separate rows, autosave operations and unfinished uploads. Update counts and singular forms after each local commit across tabs. Hide the banner when the workspace is empty. If the local save fails, show a visible recovery warning in place of the saved notice, including on a first save.
- A backup download, cancelled sign-in or failed sign-in leaves the content and banner in place. Offer **Discard anonymous content** in the Temporary workspace menu for visitors who want to start over. Use the same confirmation as after sign-in.
- Successful login or signup replaces this notice with the signed-in notice. No anonymous content enters an account workspace until the user chooses a destination.

**Signed in, with Personal active**

> **Temporary edits: 6 items, 2 files**
>
> You added some content anonymously before signing in. Merge it to your account to avoid losing it.
>
> [ Merge to **Personal** ]　[ Add to folder ]　[ Discard anonymous content ]

- **Merge to {active workspace}** uses the actual current workspace name and ID. Switching from Personal to Travel changes the button to **Merge to Travel**. Open a confirmation with the workspace, signed-in account, audience and counts. Require explicit consent to the displayed audience for a shared workspace. Append the temporary workspace's top-level items at the root, even if an item is open. Never create a Temporary folder, combine same-named items or replace existing children.
- **Add to folder** uses the same picker as restore. Start in the active workspace and let the user select a visible item in any writable workspace, including a leaf with content. Show the full path, account, audience and counts before confirming. A shared destination requires the same audience confirmation as a direct merge. For a read-only active workspace, disable its direct merge with a reason and keep the picker available for other writable destinations. Never silently fall back to Personal.
- Send all guest roots and their descendants to one chosen destination in one batch. Append the roots after existing children in their original order. For example, if Temporary contains `Trip → Tickets` and `Groceries`, choosing `Travel / April` adds `Trip` and `Groceries` as siblings under April. Tickets stays under Trip.
- Open a preview from the banner's item and file summary. Show the local tree and offer **Download backup** there. Once the server confirms an attempt cannot commit, let the user replace a rejected file or remove it. When the file is an item's only content, save user-entered text in the same change so the item and its descendants keep their place. The account workspace stays active during review and repair.
- **Discard anonymous content** asks for confirmation with the current item and file counts and explains that only this device's temporary copy is removed. Offer a backup before confirmation. Cancel preserves everything. Under the local writer lock, check the revision again. If it changed, show updated counts and require fresh confirmation. Clear only that guest revision and its local files. Never discard while a server commit could still succeed. A failed discard leaves the notice and recovery actions available.
- Keep the notice throughout selection, cancellation, failed uploads and retries. Show progress in place while transferring. Bind an approved operation to the displayed destination ID and audience, and recheck both at commit. Invalidate an unconfirmed choice if its destination, audience or active context changes. Never redirect a running operation when the user switches workspace. Sign-out hides account-bound work from others and restores its notice when that account returns.
- If the account has more than one pending set, show the capture date and how many other sets remain. Resume an unfinished transfer first. Otherwise show the most recently captured set first. Counts, preview, backup, merge and discard apply only to the displayed set. Advance to the next set only after verified import and local retirement, or confirmed discard. Hide the signed-in notice once all sets for the account are resolved.

### Guest lifecycle

1. **Before login.** A first visit opens a private local guest workspace. Start with a blank placeholder. Create it on the first qualifying content, then allow children, reparenting, links, metadata and files. Keep a visible login route. Never turn an expired authenticated session or its pending edits into a guest workspace.
2. **Local durability.** Use a separate IndexedDB namespace per random guest workspace. Discover or create the active local guest under one browser-wide guest lock so two first-visit tabs share the same workspace and writer lock. Keep blobs and item metadata in the same local transaction for file-first saves. [IndexedDB supports files and blobs](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API), but [quotas and eviction vary by browser](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria). Request persistence, check estimates, handle actual write failures and offer guest ZIP download for the saved revision. Start with a configurable 10 MiB per file and 50 MiB total guest file budget, subject to device capacity and the server's type limits. On failure keep the prior saved state and offer to retry or copy any unsaved text directly from the editor. Do not create a blank saved item for a failed file.
3. **Sign in and choose.** On successful authentication, coordinate all open guest tabs under the writer lock and flush pending saves. If a save fails, keep the unsaved edits in the affected tab and wait for the user to retry or explicitly continue after a loss warning. Another tab signing in must preserve that recovery path. Associate a nonempty saved revision locally with the signed-in account and end guest editing for that set. Keep this work outside the account's synced workspaces and make it available through the signed-in banner. On sign-out, isolate it from other accounts and future guest sessions. Retain each capture independently if the account already has pending edits. A new account starts with an empty Personal workspace and the same explicit choice. Public signup needs a registration flow.
4. **Transfer.** After explicit confirmation, take the local writer lock and recheck the reviewed revision, account, destination and audience. If any changed, ask for confirmation again. Otherwise freeze that revision. Persist the account, frozen revision, confirmed plan, operation ID and a high-entropy guest workspace secret. Keep the secret out of URLs, archives and logs. Upload missing files through the same transfer service. In the content transaction write a successful claim unique by secret digest, storing the revision and receipt. This serializes competing commits even across accounts. Cancelled, rejected and expired attempts leave no successful claim. A different actor receives no account or content details. No ZIP encode/decode step, fake server account or full export job for routine sign-in.
5. **Resume.** Resume with the persisted intent and original account. Keep the revision frozen across refresh while a commit could still succeed. Offer progress and cancellation. If the outcome is uncertain, retain the original intent and check its receipt. Once the server confirms the attempt cannot commit, retire its intent. Save any repair atomically under the writer lock, advance the guest revision and update the counts across tabs. Require fresh confirmation for another attempt and assign a new operation ID with the same guest workspace secret.
6. **Finish.** Verify the server receipt and mapped content and file digests. Mark the exact revision imported and retire its workspace in one local transaction before removing bytes. Show the result and a link to the destination without interrupting later navigation. If that transaction fails, keep the workspace frozen for receipt recovery. Once it succeeds, failed byte cleanup leaves the retired workspace hidden and read-only. Start any subsequent guest writing in a fresh namespace with a new secret. Never expose a previous user's pending guest work to a different account through auto-merge.

A person with **two registered accounts** can export from one and restore into the other. Neither account changes ownership or disappears. Later, add a direct copy with proof of control of both sessions, a short-lived single-use source grant, destination consent and revocation checks. Combining credentials, memberships, billing or deleting an account requires its own explicit workflow.

## Duplicate editing tabs

Use this exact notice for a writable member whose editor is waiting for another tab. Keep intentional Preview, permission-based read-only access, conflicts and storage failures distinct.

> This workspace is being edited in another tab. To avoid conflicts, this one is read-only.
>
> [ Switch editing to this tab ]　[ Continue reading ]

**Continue reading** dismisses the banner, retains a compact read-only indicator and leaves the switch action accessible. It never enables writes. **Switch editing to this tab** requests a cooperative handoff. Once it succeeds, the old editor shows the same notice. Preserve the chosen item, view and scroll position in both tabs.

- Reuse [BroadcastChannel](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API) to send a targeted request with account, workspace, tab ID and nonce. Verify the current holder and access. Never send note text, credentials or files over the channel.
- Replace queued [Web Lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) acquisition with nonblocking attempts from visible waiting tabs. On handoff record the designated tab, nonce and expiry in IndexedDB before releasing the lock, then signal it to try acquisition. Other tabs defer while the designation is valid. Recheck on focus, visibility changes and a bounded-rate timer so closing or crashing the writer needs no message to recover.
- Stop accepting new edits and flush pending local saves before releasing. End the old writer generation in IndexedDB under the lock. Every editor queue and snapshot write, including a late sync response, checks that generation in the same local transaction. Keep unsettled commands with their frozen request, mutation ID and base version for the next writer to retry. Block handoff while an upload exists only in memory, a local write failed or text composition is incomplete. Offline handoff works without a server round trip.
- The receiving tab acquires the lock, checks the designation, and reloads the latest queue and access state under a new writer generation before enabling edits. Serialize simultaneous requests. A stale tab must revalidate before accepting input after sleep. If the holder is frozen, show retry guidance and stay read-only. No forced lock stealing. Separate browsers and devices still use server version checks.

## Delivery and release gates

| Order | Milestone                             | Evidence required before shipping                                                                                                                                                                                                                                                                                                         |
| ----- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Portable contract and fixtures        | A synthetic package can be read offline and decoded into the original forest. Cover deep nesting, duplicate names, exact decimals, Unicode, same-name files, link-only items, cycles in references, archive visibility and version upgrades.                                                                                              |
| 2     | Copy engine and branch restore        | In disposable PostgreSQL and private storage, copy a branch under its original descendant, then into a different account. Verify every relationship, byte digest, version, history entry and sibling order. Existing items must compare unchanged.                                                                                        |
| 3     | Workspace and account ZIP round trips | Export, restore and re-export. Compare normalized graphs with IDs and new audit fields removed. Include archived branches, all retained files, empty workspaces and a history disclosure test. Open the extracted archive without network access.                                                                                         |
| 4     | Editing handoff and guest capture     | Handoff can ship independently. Test three competing tabs, a frozen holder or waiting tab, a late sync response, offline edits, quota failure, uploads and revocation. Run the guest banner scenarios below, including recovery across tabs, sign-out, switching accounts, refresh mid-claim and failed cleanup without duplicate import. |
| 5     | Guest files and rollout               | Test file-first creation, limited storage, lost upload acknowledgements, digest mismatch, interrupted cleanup and cross-device conflicts. Verify that an unsigned visitor cannot write to server storage.                                                                                                                                 |

**Guest banner scenarios**

1. Open two first-visit tabs, type in one and verify a single Temporary workspace. Exercise an empty placeholder, one item, a file-only child and six items with two files. Verify live counts, banner persistence and the absence of a second workspace creation path. Force a local write failure and sign in from another tab. Verify the unsaved text is still available to copy.
2. Download, reload, fail login, then register or sign in. Verify that existing account content remains unchanged. Switch between Personal, another writable workspace, a shared workspace and a viewer-only workspace. Cancel a direct merge at the shared audience confirmation. Change the audience after confirmation and verify that a fresh confirmation imports one copy. Exercise direct root merge and nested placement separately. Verify that roots follow existing children in source order with no wrapper.
3. Cancel a folder selection and a discard. Edit in another tab during signed-out discard confirmation. Check that fresh confirmation is required and that confirmed discard affects only temporary work. After sign-in, verify preview and backup through the banner. Repair a rejected file-only item with children after its failed attempt closes. Verify that stale confirmations expire and a newly confirmed attempt imports one copy. While a commit outcome is uncertain, verify discard is unavailable after refresh.
4. Sign out before deciding, then sign in as someone else. Verify no banner, counts or files from the first account appear. Sign out, create new guest content and sign in to the first account. Verify that each set shows its own counts and date, resolves independently and advances the banner until both are resolved. Repeat with an unfinished transfer and verify it resumes first.

For every transfer test, inject failure during staging, before commit, after commit but before acknowledgement, and after membership changes. Race staging expiry and cleanup against commit. Commit one batch, fail and re-plan a second, and confirm no duplicate in the first. Cover two sources targeting the same parent. Include malformed archives, duplicate paths, oversize decompression and unsupported future fields. Exercise two simultaneous imports, retry one request many times and restore the same ZIP intentionally twice. Benchmark at the existing 5,000-item, 100-level, 10,000-link scale with realistic files. Set archive and job limits from measured memory, storage and lock time. For larger accounts support resumable parts or multiple complete workspace archives. Never silently truncate.

Start behind a feature flag in dev. Monitor counts, duration, retry outcomes, bytes and cleanup lag without logging content or filenames. Run the [existing suite](acceptance.md) plus the new fixtures. Verify forward migrations and a full restore rehearsal before production. Keep operator backups independent. The first product decision to revisit is whether unsigned visitors must be recoverable after losing browser data. If that becomes a requirement, move the guest identity and recovery work ahead of public capture.
