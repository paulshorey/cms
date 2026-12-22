# HTTP API v1

All paths start with `/api/v1`. Human browser sessions use same-origin JSON requests, the HTTP-only session cookie, `X-CMS: 1` (with matching Origin when sent), and `X-Expected-Account-Id` on writes and retries. Automated clients (AI agents and website backend scripts) authenticate with `Authorization: Bearer <token>` using a scoped API key (`cms_k1_...`) without cookies, `X-CMS: 1`, or `X-Expected-Account-Id` (though `X-Expected-Account-Id` is still checked if supplied). Never mix both: any request carrying an `Authorization` header is verified exclusively as a Bearer key with no cookie fallback. The session or API key defines the actor. Calendar dates are YYYY-MM-DD. Timestamps are ISO UTC. Versions, revision counters, sort keys, byte sizes and signed decimal values travel as strings.

| Request                               | Result or body                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| POST /register                        | username, password (8–1,024 chars), optional captureAttempt; creates Personal workspace, 201                |
| POST /login                           | username (case-insensitive) and password, optional captureAttempt; returns accountId                        |
| POST /password-reset/request          | username; returns public requestId and texts a 30-min code to the configured operator if valid              |
| POST /password-reset/complete         | requestId, 32-hex code, new password (8–1,024 chars); updates password and revokes browser sessions         |
| GET /me                               | accountId, username, authMode (`session` or `api_key`), captureAttempt/scope, and accessible workspaces     |
| POST /logout                          | empty JSON object, destroys browser session (session-only)                                                  |
| GET /api-keys                         | list API keys for this account (metadata and prefix only; session-only)                                     |
| POST /api-keys                        | name, scope (`read`/`write`), allWorkspaces, workspaceIds, optional expiresInDays; returns key + token once |
| DELETE /api-keys/{keyId}              | soft-revoke one owned API key (session-only)                                                                |
| POST /api-keys/revoke-all             | soft-revoke all active API keys for this account (session-only)                                             |
| POST /workspaces                      | id and name. An exact owner retry is safe (session-only)                                                    |
| GET W/members                         | Owner and grants, owner only (session-only)                                                                 |
| PUT or DELETE W/members/{accountId}   | Owner sets role to editor or viewer, or revokes a grant (session-only)                                      |
| GET W/snapshot                        | Complete active items, links and files (optional `?root={itemId}` subtree; supports `ETag` / `304`)         |
| GET W/items/{id}                      | Active item with outgoing IDs, backlinks and files                                                          |
| POST W/commands                       | One command and a compact version receipt                                                                   |
| GET W/receipts/{mutationId}           | Same authorized editor and workspace only                                                                   |
| GET W/items/{id}/history              | Descending pages of 25, optional beforeVersion; includes `apiKeyId` and `apiKeyName` when edited by a key   |
| GET W/items/{id}/history/{version}    | Recorded state, action details and optional key attribution                                                 |
| POST W/items/{id}/attachments         | One multipart file, mutationId, baseVersion, plus parentId on file-first creation                           |
| GET W/items/{id}/attachments/{fileId} | Private authenticated download of that exact active file                                                    |

W means `/workspaces/{workspaceId}`. Viewers can read active data and download files. Editors can change content and inspect all revisions of active items, including earlier text. Ownership alone controls membership. A workspace grant covers future items too.

```json
{
  "op": "create",
  "mutationId": "69eeed25-a401-4bcb-be9d-fc0849b683a7",
  "itemId": "94b0f281-4601-424a-ac31-dff46e6196ec",
  "baseVersion": "0",
  "data": { "body": "Renew passport", "parentId": null }
}
```

Generate fresh UUIDs locally. Retry a lost response with the identical command, including its ID and original base version. A receipt contains mutationId, itemId, changed, version, workspaceRevision, actorId, sortKey, recordedAt and completedAt. An upload adds safe attachment metadata. Never use a receipt as a complete snapshot.

| Operation        | Allowed data                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| create           | Required nullable parentId, optional body, targetId and field values. At least one content value required |
| setText          | Complete body, up to 250,000 UTF-16 code units                                                            |
| move             | parentId or null for root, optional slot for drag placement                                               |
| setSort          | mode or null to inherit, optional reset list                                                              |
| setRootSort      | mode and optional reset list, using the workspace ID and its sortVersion                                  |
| setLink          | targetId and boolean present                                                                              |
| setFields        | Any subset of numberValue, dateValue, taskStatus and dueOn. Omit to keep, null to clear                   |
| setArchived      | Boolean archived. Undo uses the archive acknowledgement version                                           |
| restoreText      | fromVersion from this item                                                                                |
| removeAttachment | attachmentId owned by this item                                                                           |

An open or done task counts as content. Setting a deadline creates an open task if necessary. Removing task status clears both task dates. A decimal has up to 200 digits on each side of the point. Outgoing links count even while an archived target is hidden. A child, inbound link or empty body alone never qualifies. The database verifies this rule on commit. A new file-only item uses baseVersion 0 and multipart parentId equal to a UUID or `root`. Later uploads omit parentId. Default limit 25 MiB. Supported formats are JPEG, PNG, GIF, WebP, AVIF, PDF and UTF-8 TXT, Markdown or CSV. Downloads are attachments. There is no public object route.

Errors include a stable code. Authentication failure is 401 (`unauthenticated`, `invalid_login`, `invalid_token`), insufficient role, scope, session requirement or wrong account 403 (`forbidden`, `insufficient_scope`, `session_required`, `wrong_account`), unavailable resources 404, stale version, mutation reuse or `username_taken` 409, oversized upload 413, unsupported file 415, invalid input, cycles, `invalid_username`, `invalid_password`, `invalid_reset_code`, `invalid_name`, `workspaces_required`, `api_key_limit` or missing content 422, and `recovery_unavailable` 503 when SMS recovery is unconfigured. Honor 429 Retry-After. A stale edit includes current authorized state when visible. Compare it against the latest draft. Issue a fresh command against the displayed version only after an explicit choice.

## API keys and conditional snapshots

Create API keys from a human browser session (`POST /api/v1/api-keys`, up to 25 active keys per account). Each key has a `scope` (`read` or `write`), optional expiry, and either `allWorkspaces: true` or an explicit list of `workspaceIds` the account can currently access (at least `editor` for `write` keys). Effective workspace access is always the intersection of the account's live workspace membership role, the key's scope, and its workspace allowlist.

- `read` keys can read `/me`, `W/snapshot` (full or `?root={itemId}`), `W/items/{id}`, and `W/items/{id}/attachments/{fileId}` inside their allowed workspaces. They receive `403 insufficient_scope` on writes, history, and receipts.
- `write` keys can additionally submit `W/commands`, upload attachments, and read item history and receipts inside allowed writable workspaces.
- API keys never have owner or account-administration capabilities: `/api-keys*`, `/workspaces` creation, `W/members*`, `/transfers/*`, `/guest/*`, and `/logout` all return `403 session_required`.
- Per-key rate limits allow 300 reads/min and 60 writes/min; invalid Bearer attempts are throttled at 30/min per IP.
- `GET W/snapshot` emits an `ETag` bound to workspace ID, revision, effective role, and optional `root` item ID. Sending `If-None-Match` returns `304 Not Modified` without reading the tree when unchanged (archived or inaccessible roots still return `404`). Pass `?root={itemId}` to fetch only an active item and its descendants in exact inherited sort order, with links filtered to endpoints inside that subtree.

## Sorting commands

A snapshot exposes `rootSort` and `sortVersion`. Its active items are in preorder with siblings sorted. Each item includes its nullable `childSort` override, exact `sortDate` and legacy `sortKey`. Creation and modification timestamps remain ISO UTC. Source dates preserve imported chronology. Use the shared order module for ties and inheritance. The server owns positions.

Allowed modes are `manual`, `created`, `modified`, `name` and their `-desc` variants. Send `setSort` against the parent item’s version. Send `setRootSort` with the workspace UUID as itemId and its independent sortVersion as baseVersion. The root receipt's version acknowledges the setting. It creates no item. An optional `reset` array lists the reviewed active descendants with explicit settings as objects containing `id` and `version`. The server validates the complete set under the lock before clearing it and writing item revisions. The whole operation advances the workspace revision once.

A drag sends one `move` command. Exclude the moving row from the destination first. In manual mode, `afterId` is the preceding sibling and `beforeId` is the following sibling in display order. Use null at either boundary. For example, a drop at the start of the workspace uses the following data.

```json
{
  "parentId": null,
  "slot": {
    "mode": "manual",
    "afterId": null,
    "beforeId": "94b0f281-4601-424a-ac31-dff46e6196ec"
  }
}
```

For automatic order, send only the destination mode in slot. A same-parent automatic reorder is rejected. A move without a slot still supports the existing parent picker. It appends to a manually sorted destination and leaves the item in place if its parent stays the same. Mismatched anchors or settings give 409. A manual gap that requires more than 1,024 fractional digits returns 409 `position_exhausted`. Choose a wider gap or move a neighboring item. A cycle gives 422. Retries reuse the original command and mutation ID. An item receipt includes its confirmed position and timestamps. Old receipts and cached snapshots can omit these fields.

## Portable transfers

Use an authenticated session and the same write headers as for commands. `GET /me` includes the `transfers` capability. T below means `/transfers/{jobId}`. Generate a fresh UUID for a new job and persist it before sending. Every route looks up the job under the session account.

| Request        | Purpose                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST T/export  | Queue an owner workspace backup with `{scope:"workspace",workspace}` or a branch with `{scope:"branch",workspace,item,includeArchived}`. Only owners may request archived items.         |
| POST T/import  | Multipart `file` containing a single-workspace v1 ZIP. The UI pins its destination with `workspace` and `parent` (UUID or `root`). A retry must include the same file and destination.   |
| GET /transfers | Recent activity including unexpired preparations and committed imports.                                                                                                                  |
| GET T          | Status, expiry, authorized description, problem, preview and receipts where applicable. Poll queued and working jobs.                                                                    |
| GET T/download | Complete private ZIP after the export is ready. A changed active-branch revision requires preparing again.                                                                               |
| POST T/plan    | A one-element `selections` array. Use the source workspace ref, optional source root ref, chosen destination and inherited visibility. This supersedes the previous uncommitted preview. |
| POST T/commit  | Confirm the returned `planId` (the plan's `id`) and `operation`, with explicit boolean `acceptShared` and `anotherCopy`. An identical retry returns the authorized receipt.              |
| POST T/cancel  | Close an unfinished job. A committed operation remains committed. Consult status on an ambiguous outcome.                                                                                |
| POST T/archive | Provide the receipt's `operation` to archive the imported roots if the workspace has not changed.                                                                                        |

Example preview request for all the roots in a backup.

```json
{
  "selections": [
    {
      "source": "w01",
      "root": null,
      "workspace": "bcc892f2-5100-49fb-9eea-071b6c087087",
      "parent": null,
      "keepHidden": true
    }
  ]
}
```

An unbound API import may also request a new private workspace with null workspace and parent, optionally providing a name. The app uses the workspace or item chosen before upload. Restore preserves stored archive flags. `keepHidden` controls a selected root hidden by an omitted ancestor. An outside reference appears on its source item as an opaque UUID in `unresolved`. Submit `resolveLink` with `{referenceId,targetId}` through the command endpoint. A null target removes it. All normal checks including the last-content constraint apply.

Supply both destination fields on upload or omit both. Use `parent: "root"` in multipart requests and `parent: null` in a plan for the workspace root. A plan that changes a pinned workspace or parent returns 422 `destination_changed`. For an unbound import that creates a workspace, include the optional `name` field in its selection.

Registration errors such as a wrong account or destination role are returned directly. Accepted jobs move through `queued` and `working` to `ready` or `failed`. Export access checks and ZIP or file validation run in the worker. A failure there appears on `GET T` as `failed` with `problem.code`, such as `forbidden`, `file_changed` or `checksum_mismatch`. A changed active-branch revision returns 409 `branch_changed` on download. Unfinished jobs that are cancelled or expire become `closed`. A committed import is `complete`.

The next command after a restore must use a fresh snapshot. Never derive updated base versions for queued offline work from a restore receipt.

## Temporary editing

Anonymous editing and backup run locally. All merge requests need an authenticated session and the usual expected-account header. Both `/login` and `/register` accept an optional random `captureAttempt` UUID for session recovery. It carries no content or claim secret. `GET /me` includes it when present, plus the current username and `guestMerge` feature state.

| Request                        | Purpose                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET /guest/targets/{workspace} | Read an editable snapshot with its revision and shared audience in one consistent read.                                                                                                                                                                                                                  |
| POST /guest/{job}              | Register after confirmation. Send UTF-8 JSON bytes as application/octet-stream, with a random 256-bit hex secret, target (workspace, parent, revision, shared), one portable forest and a hashes object mapping each file reference to its SHA-256. The job UUID and exact wire digest identify retries. |
| GET /guest/{job}               | Return that digest and ready status with planId, operation and missing file refs, closed status, or complete status with the authorized receipt.                                                                                                                                                         |
| POST /guest/{job}/files/{ref}  | Stage one missing multipart file. Verify content type, original metadata, byte length and digest. Retry using the original job and reference.                                                                                                                                                            |
| POST /transfers/{job}/commit   | Use the existing commit API with the approved plan, operation and shared audience decision. A unique successful guest claim is part of the same transaction.                                                                                                                                             |
| POST /guest/{job}/cancel       | Submit the reviewed wire digest. Close the job even if registration has yet to arrive, or return the authorized receipt if commit finished first.                                                                                                                                                        |

Only server-generated storage keys can enter the import. The authenticated guest metadata request is bounded to 32 MiB including JSON encoding. Registration checks each declared file against the deployment upload limit and the [temporary limits](temporary.md). Failed or expired attempts can retry with a new job after verified closure. Never log request bodies.
