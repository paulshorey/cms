# HTTP API v1

All paths start with `/api/v1`. Human browser sessions use same-origin JSON requests, the HTTP-only session cookie, `X-CMS: 1` (with matching Origin when sent), and `X-Expected-Account-Id` on writes and retries. Automated clients (AI agents and website backend scripts) authenticate with `Authorization: Bearer <token>` using a scoped API key (`cms_k1_...` for workspace-level keys or `cms_s1_...` for subtree-scoped keys) without cookies, `X-CMS: 1`, or `X-Expected-Account-Id` (though `X-Expected-Account-Id` is still checked if supplied). Never mix both: any request carrying an `Authorization` header is verified exclusively as a Bearer key with no cookie fallback. The session or API key defines the actor. Calendar dates are YYYY-MM-DD. Timestamps are ISO UTC. Versions, revision counters, sort keys, byte sizes and signed decimal values travel as strings.

| Request                               | Result or body                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| GET /auth-config                      | public registration mode (`open`, `invite` or `off`)                                                         |
| POST /register                        | username, password (8–1,024 chars), optional captureAttempt and inviteCode; creates Personal workspace, 201  |
| POST /login                           | username (case-insensitive) and password, optional captureAttempt; returns accountId                         |
| POST /password-reset/request          | username; returns public requestId and texts a 30-min code to the configured operator if valid               |
| POST /password-reset/complete         | requestId, 32-hex code, new password, optional revokeApiKeys; updates password and revokes browser sessions  |
| GET /me                               | accountId, username, authMode (`session` or `api_key`), captureAttempt/scope/rootItemId, and workspaces      |
| POST /logout                          | empty JSON object, destroys browser session (session-only)                                                   |
| POST /account/password                | currentPassword, newPassword, optional revokeApiKeys; rotates current session, revokes others (session-only) |
| GET /sessions                         | active browser sessions with opaque ID, device summary, IP, lastSeenAt and expiresAt (session-only)          |
| POST /sessions/revoke-others          | revokes all other sessions, increments session_version, and rotates current session ID (session-only)        |
| DELETE /sessions/{sessionKey}         | revokes one other active browser session by opaque 16-hex key (session-only)                                 |
| GET /api-keys                         | list API keys for this account (metadata, prefix, subtree label and lastUsedIp; session-only)                |
| POST /api-keys                        | name, scope, allWorkspaces, workspaceIds, optional rootItemId/expiresInDays, currentPassword (session-only)  |
| POST /api-keys/{keyId}/rotate         | currentPassword, optional expiresInDays; revokes key and mints replacement token atomically (session-only)   |
| DELETE /api-keys/{keyId}              | soft-revoke one owned API key (session-only)                                                                 |
| POST /api-keys/revoke-all             | soft-revoke all active API keys for this account (session-only)                                              |
| POST /workspaces                      | id and name. An exact owner retry is safe (session-only)                                                     |
| GET W/members                         | Owner and grants, owner only (session-only)                                                                  |
| PUT or DELETE W/members/{accountId}   | Owner sets role to editor or viewer, or revokes a grant (session-only)                                       |
| GET W/snapshot                        | Complete active items, links and files (optional `?root={itemId}` subtree; supports `ETag` / `304`)          |
| GET W/archived                        | Non-active items, attachments and links with `canUnarchive` and `hiddenByAncestor` (editor / `write` key)    |
| GET W/items/{id}                      | Active item with outgoing IDs, backlinks and files (optional `?includeArchived=true` for editors)            |
| POST W/commands                       | One command and a compact version receipt                                                                    |
| POST W/commands/batch                 | `batchId` and 1–250 commands executed atomically in one workspace transaction (at most one revision bump)    |
| GET W/receipts/{mutationId}           | Same authorized editor and workspace only (supports single command and `batchId` receipts)                   |
| GET W/items/{id}/history              | Descending pages of 25, optional beforeVersion; includes `apiKeyId` and `apiKeyName` when edited by a key    |
| GET W/items/{id}/history/{version}    | Recorded state, action details and optional key attribution                                                  |
| POST W/items/{id}/attachments         | One multipart file, mutationId, baseVersion, plus parentId on file-first creation                            |
| GET W/items/{id}/attachments/{fileId} | Private authenticated download of that exact active file                                                     |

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

Errors include a stable code. Authentication failure is 401 (`unauthenticated`, `invalid_login`, `invalid_current_password`, `invalid_token`), insufficient role, scope, session requirement, registration gate or wrong account 403 (`forbidden`, `insufficient_scope`, `session_required`, `registration_closed`, `invalid_invite_code`, `wrong_account`), unavailable resources 404, stale version, mutation reuse, already-revoked, stale-scope, in-progress/already-committed operation or currently unrotatable key (`key_already_revoked`, `scope_changed`, `scope_unavailable`, `operation_in_progress`, `operation_already_committed`, `operation_expired`, `operation_cancelled`, `operation_reused`) or `username_taken` 409, oversized upload or JSON request body 413 (`too_large`), unsupported file 415, invalid input, cycles, duplicate batch mutation IDs (`duplicate_mutation`), invalid subtree scope (`invalid_root_scope`), revoking the current session (`cannot_revoke_current_session`), `invalid_username`, `invalid_password`, `invalid_reset_code`, `invalid_name`, `workspaces_required`, `api_key_limit` or missing content 422, and `recovery_unavailable` 503 when SMS recovery is unconfigured. Honor 429 Retry-After (including PostgreSQL-backed per-account/per-IP failed password cooldowns over a 15-minute window: 5 per account+IP, 20 per account across all IPs, and 25 per IP across all accounts). A stale edit includes current authorized state when visible. Compare it against the latest draft. Issue a fresh command against the displayed version only after an explicit choice.

## API keys, subtrees, batch commands and archived recovery

Create and rotate API keys from a human browser session (`POST /api/v1/api-keys`, `POST /api/v1/api-keys/{keyId}/rotate`, up to 25 active keys per account). Minting or rotating a key requires confirming `currentPassword` so an unattended tab or hijacked session cookie cannot silently create a persistent backdoor token, and explicit workspace/subtree grants lock their governing `workspace_members` rows (`FOR SHARE` in ascending workspace UUID order) and `items` ancestor chain (`FOR SHARE`) without locking `workspaces` rows—allowing key creation and rotation to proceed alongside unrelated workspace writes while still serializing against transactions on the account, the target key, its governing memberships, or its pinned subtree ancestor chain. Key mutations also accept an optional client-generated `operationId` (`uuid`, on `POST /api/v1/api-keys`, `POST /api/v1/api-keys/{keyId}/rotate`, `POST /api/v1/api-keys/revoke-all`, and `DELETE /api/v1/api-keys/{keyId}?operationId=`) paired with read-only `GET /api/v1/api-keys/operations/{operationId}` (`status`: `"pending" | "committed" | "cancelled" | "unknown"`, recording affected key IDs without ever storing plaintext tokens) and reconciling `POST /api/v1/api-keys/operations/{operationId}` (`{ kind, targetKeyId }`): each admission claims an execution-scoped 5-minute pending lease (`execution_id` + `expires_at`), terminal `committed` and `cancelled` records are retained for 24 hours, `POST /api/v1/api-keys/operations/{operationId}` atomically returns `"pending"` / `"committed"` or tombstones an unadmitted or expired operation as `"cancelled"` (rejecting any delayed pre-admission copy with `409 operation_cancelled`), replaying an already-committed `POST /api/v1/api-keys/revoke-all` `operationId` returns `{ ok: true, revokedCount, replayed: true }` without revoking keys created after the original operation, and the mutation transaction must atomically finalize its matching unexpired `"pending"` claim (rolling back all key changes with `409 operation_expired` if the pending lease expired, was cancelled, or was superseded) so a timed-out browser never republishes superseded tokens or mints duplicate keys. On rotation, omitting `expiresInDays` renews the key's original `(expiresAt - createdAt)` lifetime from the rotation timestamp (minimum 1 day) or preserves no-expiration if the key had none; `expiresInDays: null` removes expiration, an integer sets a new TTL, an expired unrevoked key can also be rotated into a fresh active replacement, and optional `expectedScope`, `expectedAllWorkspaces`, `expectedWorkspaceIds`, and `expectedRootItemId` bind rotation to the grant the caller reviewed (`GET /api/v1/api-keys` reports `inaccessibleWorkspaces` for any mapped workspaces the account cannot currently view without disclosing their names or IDs). Because plaintext tokens are never stored server-side, retrying a rotation after a lost response returns `409 key_already_revoked` (or `409 operation_already_committed` with the same `operationId`)—check `GET /api-keys/operations/{operationId}` / `GET /api-keys` and rotate the newly created replacement key to obtain a fresh token (whereas attempting to rotate an unrevoked key whose pinned subtree is currently archived, whose workspace membership was removed, or whose `write` role was downgraded to `viewer` rolls back without revoking the existing key and returns `409 scope_unavailable`, a stale reviewed grant returns `409 scope_changed`, and `404 unavailable` means no owned key exists with that `keyId`). Each key has a `scope` (`read` or `write`), optional expiry, either `allWorkspaces: true` or an explicit `workspaceIds` allowlist, and an optional `rootItemId` (when scoped to a single workspace) restricting every read and write to that item and its descendants. Effective access is always the intersection of the account's live workspace role, the key's scope, its workspace allowlist, and its optional `rootItemId` subtree, and every workspace write (`W/commands`, `W/commands/batch`, `W/items/{id}/attachments`, `W/members/{member}`, and portable transfer/guest-merge `commit` and `archive`) verifies the authorizing API key or browser session inside the database transaction against `clock_timestamp()` both after acquiring the workspace/advisory lock and again immediately before commit so queued writes, long-running batches, imports, guest merges, or delayed uploads cannot commit after credential revocation, rotation, or expiration.

- `read` keys can read `/me`, `W/snapshot` (full or `?root={itemId}`), `W/items/{id}`, and `W/items/{id}/attachments/{fileId}` inside their allowed workspaces/subtree. They receive `403 insufficient_scope` on writes, batch writes, `W/archived`, `?includeArchived=true`, history, and receipts.
- `write` keys can additionally submit `W/commands` and `W/commands/batch`, upload attachments, read `W/archived` and `W/items/{id}?includeArchived=true`, unarchive branches, and read item history and receipts inside allowed writable workspaces/subtrees.
- When `rootItemId` is set on a key, the issued token uses the `cms_s1_...` prefix (rejected automatically as `401 invalid_token` by pre-007 application releases rather than widening to full-workspace access), `GET W/snapshot` automatically defaults to that subtree (reporting `parentId: null` on `rootItemId` itself and rejecting `?root=` outside it with `404`), `W/items/{id}` filters `outgoing` and `backlinks` to endpoints inside the subtree, `GET /api-keys` omits `rootItemLabel` whenever `rootItemId` is archived or hidden by an archived ancestor, and writes cannot create root-level siblings (`parentId: null`), move or archive `rootItemId` itself, link outside the subtree, or run `setRootSort` (`403 insufficient_scope` / `404 unavailable`). Moving an item into a scoped subtree deliberately makes its full text revision timeline available to `write` keys on that subtree (matching `restoreText`), while `GET W/items/{id}/history/{version}` redacts any `state.parentId`, `change.previousParent`, or `change.targetId` outside the subtree to `null`. Archiving `rootItemId` from a full-workspace session immediately hides the subtree (`404`) from the subtree key.
- API keys never have owner or account-administration capabilities: `/account/*`, `/sessions*`, `/api-keys*`, `/workspaces` creation, `W/members*`, `/transfers/*`, `/guest/*`, and `/logout` all return `403 session_required`.
- `POST W/commands/batch` accepts `{ batchId, commands }` (1–250 commands with distinct `mutationId`s, subject to the 2 MiB JSON request-body ceiling enforced before schema or workspace-lock execution—an oversized envelope returns `413 too_large` without partial writes, and splitting commands across multiple requests executes each request in its own independent transaction) and executes them sequentially inside one workspace lock and database transaction. Earlier commands in a batch (such as creating a parent item) are immediately visible to later commands in the same batch; any per-command failure (including a per-command schema or `duplicate_mutation` check, an inner `mutation_reused` collision, or a final deferred `content_required` check, which attributes the last content-modifying command on the first item left without content and ignores structural `move`, `setSort`, and `setArchived` commands) rolls back the entire batch and reports `commandIndex` (and `mutationId` when valid) on the error response (with `stale_version.current` populated from committed authorized state after rollback—falling back to archived-inclusive detail when the item is archived or hidden in committed state—or omitted if the item only existed inside the rolled-back batch or is inaccessible, while batch-envelope schema errors or `batchId` reuse apply to the envelope as a whole). A committed batch that changes workspace state (`changed: true`) increments `workspaces.revision` once, whereas an entirely unchanged no-op batch (`changed: false`) records both individual command receipts and the `batchId` receipt without advancing `workspaces.revision` (matching single-command no-op semantics and preserving snapshot `ETag` caches).
- `GET W/archived` (and `GET W/items/{id}?includeArchived=true`) lets editors and `write` agents discover and inspect archived or ancestor-hidden items (`canUnarchive: true` marks archived branch roots whose parent is active or null and which can be restored immediately via `setArchived: { archived: false }`; if a single or batch `setArchived: { archived: false }` encounters a `409 stale_version` conflict on an existing authorized item, `current` includes that committed archived detail so the caller can review and retry).
- Per-key rate limits allow 300 reads/min and 60 write requests/min per server instance (one batch counts as one write request); invalid Bearer attempts are throttled at 30/min per IP per server instance (unlike password and invite-code `login_attempts` throttling, which is shared across replicas in PostgreSQL), and `last_used_at` / `last_used_ip` update at most every 5 minutes or immediately when the client IP changes.
- `GET W/snapshot` emits an `ETag` bound to workspace ID, revision, effective role, credential subtree boundary (`rootItemId` when pinned), and effective `root` item ID. Sending `If-None-Match` returns `304 Not Modified` without reading the tree when unchanged (archived or inaccessible roots still return `404`). Pass `?root={itemId}` to fetch only an active item and its descendants in exact inherited sort order, with links filtered to endpoints inside that subtree; for any subtree snapshot (`?root=` or a `rootItemId`-pinned key), `rootSort` carries the effective sort policy inherited at the subtree boundary so `sortedTree` reproduces the exact order and child modes (for an explicit `?root=` request on a nested item, `items[0].parentId` retains the item's workspace parent ID, so pass `snapshot.items[0]?.parentId ?? null` as the `rootParent` argument to `sortedTree`, whereas a `rootItemId`-pinned credential masks `items[0].parentId` to `null`).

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
