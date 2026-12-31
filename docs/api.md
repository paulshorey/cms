# HTTP API v1

> **Using this API as an AI agent or backend script?** Start with the **[API Quickstart](api-quickstart.md)** for base URLs, copy-paste `curl` recipes, and content conventions—or open `/docs` (`/docs/api`) on any running Outline server for interactive snippets, or fetch raw Markdown directly from `GET /docs/skill.md` (indexed at `GET /llms.txt`). Authenticate automated clients with a scoped Bearer token (e.g., `CMS_API_KEY`) against your deployment URL (`CMS_API_URL`).

---

## Conventions & Authentication

All paths begin with `/api/v1`. In the tables below, `W` stands for `/workspaces/{workspaceId}` and `T` stands for `/transfers/{jobId}`.

- **Automated clients (AI agents & scripts):** Authenticate with `Authorization: Bearer <token>` using a scoped API key (`cms_k1_...` for workspace scope, `cms_s1_...` for single-branch subtree scope). Do not send cookies or `X-CMS: 1`. Any request with an `Authorization` header authenticates exclusively via Bearer token with no cookie fallback. (`X-Expected-Account-Id` is optional for Bearer requests, but enforced if supplied.)
- **Browser sessions:** Use same-origin JSON requests with the HTTP-only session cookie, `X-CMS: 1` (matching `Origin` when sent), `X-Expected-Account-Id` on writes and retries, and `X-Editor-Id` (the active tab's UUID) on workspace writes to enforce the per-account, per-workspace editor lease.
- **Actor & types:** The session or API key determines the actor—never pass an account ID or role in a payload. Calendar dates use `YYYY-MM-DD`, timestamps use ISO UTC, and versions, workspace revisions, sort keys/dates, byte sizes, and exact decimals travel as **strings**.
- **Roles:** Viewers can read active items and download active files. Editors can mutate content, inspect archived items, and read item history. Only workspace owners manage membership (`session-only`). A workspace grant applies to future items as well.

---

## Endpoints

### Workspace content (API key or browser session)

| Request                                 | Description                                                                                                                                                                                              |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me`                               | Current `accountId`, `username`, `authMode` (`session` or `api_key`), key `scope`/`rootItemId` (or `captureAttempt`), accessible `workspaces`, and `transfers`/`guestMerge` flags (`false` for API keys) |
| `GET W/snapshot`                        | Active workspace tree in preorder (`items`, `links`, `attachments`, plus `taskStatuses` for full workspaces). Supports `?root={itemId}` and `ETag` / `If-None-Match` (`304`)                             |
| `GET W/archived`                        | Archived and ancestor-hidden items, attachments, and links with `canUnarchive` and `hiddenByAncestor` (editor / `write` key)                                                                             |
| `GET W/items/{id}`                      | Active item with `outgoing` IDs, `backlinks`, and `attachments`. Editors / `write` keys may pass `?includeArchived=true`                                                                                 |
| `POST W/commands`                       | Execute one command and return a compact `Ack` receipt (editor / `write` key)                                                                                                                            |
| `POST W/commands/batch`                 | Execute `batchId` + 1–250 commands atomically in one transaction with at most one workspace revision bump (editor / `write` key)                                                                         |
| `GET W/receipts/{mutationId}`           | Retrieve a previously committed single-command or `batchId` receipt (same authorized actor & workspace; editor / `write` key)                                                                            |
| `GET W/items/{id}/history`              | Revision list in descending pages of 25 (`?beforeVersion=`); includes `apiKeyId` and `apiKeyName` for API-key edits (editor / `write` key)                                                               |
| `GET W/items/{id}/history/{version}`    | Full recorded item state, action details, and optional key attribution (editor / `write` key)                                                                                                            |
| `POST W/items/{id}/attachments`         | Multipart upload (`file`, `mutationId`, `baseVersion`, plus `parentId` = UUID or `"root"` on file-first creation; editor / `write` key)                                                                  |
| `GET W/items/{id}/attachments/{fileId}` | Private authenticated download of that exact active attachment                                                                                                                                           |

### Public auth & browser session management

All authenticated routes below except `GET /me` are **session-only** (API keys receive `403 session_required`).

| Request                                | Description                                                                                                                                   |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth-config`                     | Public registration mode (`open`, `invite`, or `off`)                                                                                         |
| `POST /register`                       | `username`, `password` (8–1,024 chars), optional `captureAttempt` and `inviteCode`; provisions Personal workspace (`201`)                     |
| `POST /login`                          | Case-insensitive `username`, `password`, optional `captureAttempt`; returns `{ accountId }`                                                   |
| `POST /password-reset/request`         | `username`; returns public `requestId` and texts a 30-min code to the operator if valid                                                       |
| `POST /password-reset/complete`        | `requestId`, 32-hex `code`, new `password`, optional `revokeApiKeys`; updates password and revokes browser sessions                           |
| `POST /logout`                         | Empty JSON object `{}`; destroys browser session                                                                                              |
| `POST /account/password`               | `currentPassword`, `newPassword`, optional `revokeApiKeys`; rotates current session and revokes others                                        |
| `GET /sessions`                        | Active browser sessions (opaque 16-hex `id`, `current`, device summary, IP, `createdAt`, `lastSeenAt`, `expiresAt`)                           |
| `POST /sessions/revoke-others`         | Revokes all other sessions, advances `session_version`, and rotates the current session                                                       |
| `DELETE /sessions/{sessionKey}`        | Revokes one other active browser session by opaque 16-hex key                                                                                 |
| `POST /workspaces`                     | Create workspace with `{ id, name }`; exact owner retries are idempotent                                                                      |
| `GET W/members`                        | List workspace owner and member grants (owner only)                                                                                           |
| `PUT` / `DELETE W/members/{accountId}` | Set member `role` (`editor` or `viewer`) or revoke grant (owner only)                                                                         |
| `GET W/editor-lease`                   | Current account's active editor lease status for `W` (optional `?editorId={uuid}` returns `{ workspaceId, active, owner, epoch, claimedAt }`) |
| `POST W/editor-lease`                  | Claim or switch active editor lease for `W` (`{ editorId, previousEditorId?, force? }`; editor/owner only)                                    |
| `POST W/editor-lease/release`          | Release matching active editor lease on clean close/navigation (`{ editorId, epoch }`)                                                        |

### API key administration (session-only)

| Request                                   | Description                                                                                                                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api-keys`                           | List account API keys (metadata, prefix, `rootItemLabel`, `lastUsedIp`, and `inaccessibleWorkspaces` count)                                                                                                                       |
| `POST /api-keys`                          | Mint key: `name`, `scope` (`read` \| `write`), `allWorkspaces`, `workspaceIds`, optional `rootItemId` (requires `allWorkspaces: false` and exactly one workspace ID) / `expiresInDays` / `operationId`, `currentPassword` (`201`) |
| `POST /api-keys/{keyId}/rotate`           | Revoke key and mint replacement atomically: `currentPassword`, optional `expiresInDays`, `operationId`, and `expected*` grant assertions (`201`)                                                                                  |
| `DELETE /api-keys/{keyId}`                | Soft-revoke one owned API key (optional `?operationId=`)                                                                                                                                                                          |
| `POST /api-keys/revoke-all`               | Soft-revoke all active API keys (optional `{ operationId }`)                                                                                                                                                                      |
| `GET /api-keys/operations/{operationId}`  | Read-only status of a tracked key operation (`pending`, `committed`, `cancelled`, or `unknown`; never returns plaintext tokens)                                                                                                   |
| `POST /api-keys/operations/{operationId}` | Reconcile an interrupted operation (`{ kind, targetKeyId }`): returns live status or tombstones an unadmitted/expired attempt as `cancelled`                                                                                      |

---

## Commands

Every command sent to `POST W/commands` (or inside `POST W/commands/batch`) uses this strict JSON envelope:

```json
{
  "op": "create",
  "mutationId": "69eeed25-a401-4bcb-be9d-fc0849b683a7",
  "itemId": "94b0f281-4601-424a-ac31-dff46e6196ec",
  "baseVersion": "0",
  "data": { "body": "Renew passport", "parentId": null }
}
```

- Generate fresh UUIDv4 values locally for `mutationId` and new `itemId`s.
- Retry an ambiguous or timed-out request using the **identical** command (`mutationId`, `baseVersion`, and payload).
- A receipt (`Ack`) returns `mutationId`, `itemId`, `changed`, `version`, `workspaceRevision`, `actorId`, `sortKey`, `recordedAt`, `completedAt`, and optional `sortDate`, `childSort`, `createdAt`, `updatedAt`, and `attachment`. Never treat a receipt as a full snapshot.

| `op`               | Allowed `data` fields                                                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`           | Required nullable `parentId`; optional `body`, `targetId`, `numberValue`, `dateValue`, `taskStatus`, `dueOn`. Must include qualifying content. Use `baseVersion: "0"`. |
| `setText`          | `body` (complete text, up to 250,000 UTF-16 code units, no NUL bytes)                                                                                                  |
| `move`             | `parentId` (UUID or `null` for root), optional `slot` for drag/ordered placement                                                                                       |
| `setSort`          | `mode` (sort mode or `null` to inherit), optional `reset` array (`[{ id, version }]`)                                                                                  |
| `setRootSort`      | `mode` and optional `reset`; set `itemId` to the workspace UUID and `baseVersion` to `sortVersion`                                                                     |
| `setLink`          | `targetId` (active item UUID) and boolean `present`                                                                                                                    |
| `resolveLink`      | `referenceId` (unresolved link UUID) and nullable `targetId` (`null` removes it)                                                                                       |
| `setFields`        | Any non-empty subset of `numberValue`, `dateValue`, `taskStatus` (built-in or custom label), `dueOn`. Omit to keep, `null` to clear                                    |
| `setArchived`      | Boolean `archived` (undo uses the archive acknowledgement version)                                                                                                     |
| `restoreText`      | `fromVersion` from this item's history (copies text only)                                                                                                              |
| `removeAttachment` | `attachmentId` owned by this item                                                                                                                                      |

### Content & attachment rules

- **Qualifying content (creation only):** Creating a new item requires non-empty `body`, `numberValue` (up to 200 digits per side of the decimal point; `"0"` counts), `dateValue`, `taskStatus`, `dueOn`, an outgoing or unresolved link, or an active attachment. Children, backlinks, and sort policies never qualify on creation. The database enforces this rule on commit for newly created items (`422 content_required`). Once an item already exists, clearing its text, scalar/task fields, links, or attachments is allowed.
- **Task statuses:** `create` and `setFields` accept `"open"`, `"done"`, or a custom label such as `"In review"`. The server trims labels and accepts 1–64 UTF-16 code units on a single line. Built-ins are case-insensitive and stored lowercase. `"No task"` is reserved for clearing via `null`. Custom labels preserve case and are case-sensitive. The first assignment registers a new choice before writing the item in the same transaction. Full workspace snapshots list reusable custom labels in `taskStatuses`, including unused ones. Branch snapshots omit this list. Subtree keys can read assigned values but may only set built-ins or clear the field (`403 insufficient_scope` for custom assignments).
- **Task coupling:** Only `"done"` sets `completedAt`. Setting `dueOn` automatically sets `taskStatus: "open"` if unset. Clearing `taskStatus` (`null`) clears `dueOn` and `completedAt`.
- **Attachments:** File-only creation sends `baseVersion: "0"` and multipart `parentId` equal to a UUID or `"root"`; subsequent uploads omit `parentId`. Default limit is 25 MiB. Allowed formats: JPEG, PNG, GIF, WebP, AVIF, PDF, and UTF-8 TXT, Markdown, or CSV. Downloads use `Content-Disposition: attachment`; there is no public object route.

---

## Errors

All errors return JSON `{ "code": "<stable_code>", ...details }`.

| Status | Codes & meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`  | `unauthenticated`, `invalid_login`, `invalid_current_password`, `invalid_token`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `403`  | `forbidden`, `insufficient_scope`, `session_required`, `csrf`, `wrong_account`, `registration_closed`, `invalid_invite_code`, `receipt_unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `404`  | `unavailable` (missing, archived, or out-of-scope resource)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `409`  | `stale_version`, `editor_superseded`, `item_conflict`, `mutation_reused`, `sorting_changed`, `position_changed`, `position_exhausted`, `username_taken`, `key_already_revoked`, `scope_changed`, `scope_unavailable`, `operation_in_progress`, `operation_already_committed`, `operation_expired`, `operation_cancelled`, `operation_reused`, plus transfer/guest state conflicts (`branch_changed`, `file_changed`, `destination_changed`, `job_closed`, `job_reused`, `staging_incomplete`, `review_again`, `review_items_manually`, `confirm_shared`, `confirm_another_copy`, `already_claimed`, `invalid_capture`) |
| `413`  | `too_large` (oversized upload or JSON body > 2 MiB)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `415`  | `unsupported_type`, `invalid_file`, `invalid_text` (unsupported or malformed attachment)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `422`  | `invalid_request`, `content_required`, `duplicate_mutation`, `automatic_order`, `self_link`, `parent_cycle`, `cycle`, `invalid_root_scope`, `destination_changed` (pinned plan mismatch), `cannot_revoke_current_session`, `invalid_username`, `invalid_password`, `invalid_reset_code`, `invalid_name`, `invalid_expiry`, `invalid_task`, `workspaces_required`, `api_key_limit`, `missing_file`, `invalid_parent`, `invalid_version`, `wrong_workspace`                                                                                                                                                              |
| `429`  | `rate_limited` (honor `Retry-After`), `transfer_quota`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `503`  | `recovery_unavailable` (SMS password reset unconfigured), `guest_disabled` (`CMS_GUEST=off`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

On `409 stale_version`, the response includes `current` (the latest committed authorized state) when visible. Reconcile against `current` and issue a fresh command with a new `mutationId` against the updated version.

---

## API keys, subtrees, batch commands and archived recovery

### Access & subtree boundaries

- Effective access is always the intersection of: the account's live workspace role, the key's `scope` (`read` or `write`), its workspace allowlist (`allWorkspaces` or `workspaceIds`), and its optional `rootItemId`.
- **`read` keys:** Allowed on `/me`, `W/snapshot` (full or `?root=`), `W/items/{id}`, and attachment downloads within scope. Writes, batches, `W/archived`, `?includeArchived=true`, history, and receipts return `403 insufficient_scope`.
- **`write` keys:** Additionally allowed on `W/commands`, `W/commands/batch`, attachment uploads, `W/archived`, `W/items/{id}?includeArchived=true`, unarchiving, history, and receipts within scope.
- **Session-only isolation:** API keys never have owner or account-admin access (`/account/*`, `/sessions*`, `/api-keys*`, `POST /workspaces`, `W/members*`, `W/editor-lease*`, `/transfers/*`, `/guest/*`, and `/logout` all return `403 session_required`), and Bearer writes are unaffected by browser editor leases.
- **Subtree keys (`cms_s1_...`):**
  - Setting `rootItemId` requires `allWorkspaces: false` and exactly one distinct workspace in `workspaceIds` (an omitted or empty `workspaceIds` with `allWorkspaces: false` returns `422 workspaces_required`; `allWorkspaces: true` or multiple distinct workspace IDs with `rootItemId` returns `422 invalid_root_scope`).
  - The `cms_s1_...` prefix ensures pre-007 deployments reject subtree tokens (`401 invalid_token`) rather than widening them to full-workspace access.
  - `GET W/snapshot` defaults to `rootItemId`, masks `items[0].parentId` to `null`, and rejects `?root=` outside the subtree (`404`).
  - `W/items/{id}` filters `outgoing` and `backlinks` to endpoints inside the subtree.
  - Writes cannot create root-level siblings (`parentId: null`), move or archive `rootItemId` itself, link outside the subtree, or run `setRootSort` (`403 insufficient_scope` / `404 unavailable`).
  - Moving an item into a scoped subtree grants its `write` keys access to the item's text revision timeline (matching `restoreText`), while `GET W/items/{id}/history/{version}` redacts outside `parentId`, `previousParent`, and `targetId` references to `null`.
  - Archiving `rootItemId` from a full-workspace session immediately hides the subtree (`404`), and `GET /api-keys` returns `rootItemLabel: null` whenever `rootItemId` is archived or hidden by an archived ancestor.
- **Transactional credential revalidation:** Every workspace write (`W/commands`, `W/commands/batch`, uploads, membership changes, and transfer/guest commits) re-checks the authorizing API key or browser session against `clock_timestamp()` both after acquiring the lock and immediately before commit so revoked, rotated, or expired credentials cannot commit in-flight writes.

### Atomic batch writes (`POST W/commands/batch`)

- Accepts `{ batchId, commands }` with 1–250 commands, distinct `mutationId`s (none matching `batchId`), and a 2 MiB JSON request-body ceiling (oversized requests return `413 too_large` before execution).
- Runs all commands sequentially inside one workspace lock and database transaction. Earlier commands (such as creating a parent) are immediately visible to later commands in the same batch.
- A failed batch rolls back completely with no partial changes. Failures attributable to an individual command report `commandIndex` (and `mutationId` when valid)—including per-command schema errors, `duplicate_mutation`, inner `mutation_reused`, and deferred `content_required` (attributed to the last content-modifying command on the first newly created item left empty, ignoring structural `move`, `setSort`, and `setArchived`). Envelope, authentication, request-size (`413`), and batch-level receipt (`batchId` reuse) failures may omit both fields.
  - On `409 stale_version`, `current` reflects the committed post-rollback state (using active detail first, falling back to archived-inclusive detail for unarchive conflicts, or omitted if the item only existed inside the rolled-back batch or is inaccessible).
- A batch with `changed: true` advances `workspaces.revision` once. An all-no-op batch (`changed: false`) records both individual and `batchId` receipts without bumping `workspaces.revision` (preserving `ETag` caches).

### Archived discovery & recovery

- `GET W/archived` and `GET W/items/{id}?includeArchived=true` let editors and `write` keys inspect archived and ancestor-hidden items.
- `canUnarchive: true` marks archived branch roots whose parent is active (or `null`), ready to restore via `setArchived: { archived: false }`.
- Stale single or batch unarchive conflicts (`409 stale_version`) return the committed archived item detail in `current` so callers can review and retry.

### Conditional snapshots (`ETag`) & rate limits

- **`ETag` / `304`:** `GET W/snapshot` returns an `ETag` bound to workspace ID, revision, effective role, key subtree boundary (`rootItemId`), and requested `root`. Sending `If-None-Match` returns `304 Not Modified` without reading the tree when unchanged (archived/inaccessible roots still return `404`).
- **Subtree sorting on `?root=`:** For any subtree snapshot (`?root=` or `cms_s1_...`), `rootSort` carries the effective inherited policy at the subtree boundary. For an explicit `?root=` on a nested item, `items[0].parentId` keeps its workspace parent ID—pass `snapshot.items[0]?.parentId ?? null` as `rootParent` to `sortedTree`.
- **Rate limits:**
  - Per API key (in-memory per server instance): **300 reads/min**, **60 writes/min** (one batch = one write).
  - Invalid Bearer attempts (in-memory per server instance): **30/min per IP**.
  - Password & invite-code attempts (PostgreSQL-backed across instances over 15 minutes): password checks allow **5 per account+IP** and **20 per account**; invite-code failures are keyed by client IP (**5 per IP** blocks further invite attempts from that IP); and a shared **25 per IP** cap applies across both.
  - Key `last_used_at` / `last_used_ip` update at most every 5 minutes, or immediately when the client IP changes.

### Key creation, rotation & interrupted-operation recovery

- Accounts may hold up to **25 active API keys**. Minting or rotating requires `currentPassword`.
- Explicit workspace/subtree grants take `FOR SHARE` locks on `workspace_members` (ascending workspace UUID order) and the `items` ancestor chain—serializing against membership or subtree changes without blocking unrelated workspace writes.
- **Rotation rules:**
  - Omitting `expiresInDays` renews the original `(expiresAt - createdAt)` TTL from rotation time (minimum 1 day), or preserves no expiration. Pass `null` to remove expiration or an integer `1–3650` for a new TTL.
  - Expired unrevoked keys can be rotated into a fresh active replacement.
  - Optional `expectedScope`, `expectedAllWorkspaces`, `expectedWorkspaceIds`, and `expectedRootItemId` bind rotation to the grant the caller reviewed (`409 scope_changed` if altered; `409 scope_unavailable` without revoking the existing key if the pinned subtree was archived or workspace edit access was lost).
- **Lost-response recovery (`operationId`):**
  - Because plaintext tokens are never stored server-side, retrying a committed rotation returns `409 key_already_revoked` (or `409 operation_already_committed` with `operationId`). Rotate the replacement key to obtain a fresh token.
  - Key mutations accept an optional client UUID `operationId` tracked via execution-leased 5-minute `pending` claims and 24-hour `committed`/`cancelled` terminal records.
  - Call `GET /api-keys/operations/{operationId}` to inspect status or `POST /api-keys/operations/{operationId}` to reconcile and tombstone unadmitted/expired attempts as `cancelled` (blocking delayed pre-admission retries with `409 operation_cancelled` and rolling back expired leases with `409 operation_expired`).
  - Replaying a committed `POST /api-keys/revoke-all` `operationId` returns `{ ok: true, revokedCount, replayed: true }` without revoking newer keys.

---

## Sorting commands

Snapshots include `rootSort`, `sortVersion`, and preorder `items` (each with nullable `childSort`, exact `sortDate`, and legacy `sortKey`). Use the shared order module for ties and inheritance.

- **Allowed modes:** `manual`, `created`, `modified`, `name`, and their `-desc` variants.
- **`setSort`:** Targets a parent item's `id` and `version`. Pass `mode: null` to inherit.
- **`setRootSort`:** Targets the workspace UUID as `itemId` and `sortVersion` as `baseVersion` (creates no item).
- **`reset`:** Optional list (`[{ id, version }]`, max 10,000 entries) that must match the **complete** set of active descendants with explicit `childSort` overrides; missing, extra, duplicate, or stale entries fail with `409 sorting_changed`, otherwise all overrides clear atomically in one revision bump.
- **Ordered `move`:** Exclude the moving row from the destination first. In manual modes (`"manual"` or `"manual-desc"`), pass the adjacent display-order siblings as `afterId` (preceding) and `beforeId` (following), using `null` at boundaries:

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

- In automatic sort modes, send only `{ "mode": "<destMode>" }` in `slot`; same-parent automatic reorders are rejected (`422 automatic_order`).
- A `move` without `slot` appends to a manually sorted destination (or leaves the item in place if the parent is unchanged).
- Mismatched anchors or sort modes return `409`; exceeding 1,024 fractional digits returns `409 position_exhausted`; cycles return `422 parent_cycle`.

---

## Portable transfers

Session-only (`GET /me` reports `transfers: true` when enabled). Generate and persist a fresh UUID `jobId` before sending (`T` = `/transfers/{jobId}`).

| Request          | Purpose                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST T/export`  | Queue backup: `{ scope: "workspace", workspace }` (owner only) or `{ scope: "branch", workspace, item, includeArchived }` (owners may include archived) |
| `POST T/import`  | Multipart single-workspace v1 ZIP `file`; optionally pin `workspace` and `parent` (UUID or `"root"`). Retries must reuse identical file and destination |
| `GET /transfers` | List recent activity (unexpired preparations and committed imports)                                                                                     |
| `GET T`          | Job status (`queued`, `working`, `ready`, `failed`, `closed`, `complete`), expiry, preview, `problem.code`, and receipts                                |
| `GET T/download` | Download private ZIP once `ready` (`409 branch_changed` if active branch changed)                                                                       |
| `POST T/plan`    | Preview a one-element `selections` array (`source`, `root`, `workspace`, `parent`, `keepHidden`, optional `name` when creating a new workspace)         |
| `POST T/commit`  | Confirm `{ planId, operation, acceptShared, anotherCopy }`; identical retries return the authorized receipt                                             |
| `POST T/cancel`  | Close an unfinished job (committed jobs remain committed)                                                                                               |
| `POST T/archive` | Provide receipt `operation` to archive imported roots if the workspace revision has not changed                                                         |

Example `POST T/plan` body:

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

- Either supply both `workspace` and `parent` on upload or omit both (for unbound imports; passing `workspace: null, parent: null` in `POST T/plan` creates a new private workspace). Use `parent: "root"` in multipart fields and `parent: null` in JSON plans. Changing a pinned destination returns `422 destination_changed`.
- Outside references appear in `unresolved` as opaque UUIDs; resolve or remove them with `resolveLink`.
- Always fetch a fresh snapshot after a restore—never rebase queued offline commands from a restore receipt.

---

## Temporary editing

Anonymous editing runs locally in the browser. Merge endpoints are **session-only** and require `X-Expected-Account-Id`. Both `/login` and `/register` accept an optional `captureAttempt` UUID for session recovery (surfaced on `GET /me` alongside `guestMerge`).

| Request                          | Purpose                                                                                                                                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /guest/targets/{workspace}` | Consistent read of an editable snapshot, its revision, and shared audience                                                                                                                                                                           |
| `POST /guest/{job}`              | Register confirmed merge as `application/octet-stream` UTF-8 JSON (max 32 MiB): 256-bit hex secret, `target` (`workspace`, `parent`, `revision`, `shared`), portable forest, and file SHA-256 `hashes`. Retries match `job` UUID + exact wire digest |
| `GET /guest/{job}`               | Returns wire digest, status (`ready` with `planId`, `operation`, and missing file refs; `closed`; or `complete` with receipt)                                                                                                                        |
| `POST /guest/{job}/files/{ref}`  | Stage one missing multipart file; verifies media type, metadata, byte length, and SHA-256                                                                                                                                                            |
| `POST /transfers/{job}/commit`   | Commits the approved plan and records a unique guest claim in the same transaction                                                                                                                                                                   |
| `POST /guest/{job}/cancel`       | Submit reviewed wire digest to close the job (or return the committed receipt if commit won)                                                                                                                                                         |

Only server-generated storage keys enter the import. Check [Temporary Editing](temporary.md) for browser limits. Never log request bodies or guest secrets.
