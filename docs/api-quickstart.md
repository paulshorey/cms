# API Quickstart for AI Agents & Scripts

Outline's HTTP API v1 is designed to be used directly by AI agents and automated scripts (such as website backends). Configure `CMS_API_URL` and a scoped Bearer token in `CMS_API_KEY` to get started.

- **Full specification:** [HTTP API v1 Reference](api.md) (all endpoints, exact schemas, error codes, and browser-session routes).
- **Interactive web docs & raw `SKILL.md`:** Open `/docs` (or `/docs/api`) on any running Outline server for cURL / TypeScript / Python snippets, or fetch the pre-filled AI agent skill directly with `curl -sS "$BASE/docs/skill.md"` (indexed at `/llms.txt`).

---

## 1. Base URLs & Authentication

All API routes live under `/api/v1`. Automated clients send a single header:

```text
Authorization: Bearer <token>
```

Do **not** send browser cookies or `X-CMS: 1` with a Bearer token—any request carrying `Authorization` authenticates exclusively as an API key with no cookie fallback.

### Which base URL to call

| Environment            | Base URL                                             | Notes                                                                  |
| ---------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------- |
| Local (`local-dev`)    | `http://127.0.0.1:5300`                              | Default when managed by `~/git/local-dev` (also via Tailscale `:5300`) |
| Local (standalone dev) | `http://localhost:4380`                              | Default when running `pnpm dev` directly                               |
| Railway dev (`main`)   | `https://appsweb-dev-aa22e353.up.railway.app`        | Deployed from `main`                                                   |
| Railway prod (`prod`)  | `https://appsweb-production-e378230a.up.railway.app` | Deployed from `prod`                                                   |

### Loading `CMS_API_KEY` safely in a shell

Export `CMS_API_URL` and `CMS_API_KEY` in a clean Bash session (`bash --noprofile --norc`, since zsh can echo re-declared values when sourcing a secrets file) and keep your `curl` commands in that same session so `CMS_API_KEY`, `BASE`, and `WORKSPACE_ID` stay in scope. Never print the token:

```sh
bash --noprofile --norc
# Source your local env/secrets file here if CMS_API_KEY is not already exported
BASE="${CMS_API_URL:-http://127.0.0.1:5300}"
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/me"
```

(Or wrap your full sequence of commands inside a single `bash --noprofile --norc -c '...'` invocation.)

If `GET /api/v1/me` returns `401 {"code":"invalid_token"}`, you are likely targeting a different environment than the one where the key was minted.

---

## 2. Content Conventions

Following these six rules prevents almost every formatting or API error:

1. **No separate folders or categories:** Every item can hold normal content and have children, so parent items serve as folders, categories, and sections.
2. **First line = label:** Items have no separate `title` field. The outline sidebar uses the **first non-blank line of `body` (up to 90 characters)**. Textless items fall back to a filename, scalar value (including `"0"`), date/due date, `"Task"`, link label, or `"Untitled"`. Keep line 1 short and descriptive.
3. **Plain text, not Markdown:** The built-in editor and `Preview` render `body` as plain text with preserved line breaks (`white-space: pre-wrap`). Use clean plain-text headings and `-` bullets rather than heavy Markdown (`###`, `**bold**`).
4. **New items need qualifying content:** Creating a new item fails with `422 content_required` unless it has at least one of: non-empty `body`, a scalar/task field (`numberValue` including `"0"`, `dateValue`, `taskStatus`, `dueOn`), an outgoing/unresolved link, or an active attachment. Children, backlinks, and sort policies do **not** qualify on creation. Once an item already exists, removing its text, fields, links, or attachments is allowed.
5. **Versions and numbers are strings:** Send `baseVersion` as a string (`"0"` on `create`, the item's current `version` on edits, or the workspace's `sortVersion` on `setRootSort`), and send revisions, sort keys/dates, byte sizes, and exact decimals as strings (`"12.50"`), calendar dates as `"YYYY-MM-DD"`, and timestamps as ISO UTC.
6. **Sort order inherits from ancestors:** Check `rootSort` on the snapshot. If a workspace uses `manual-desc`, newly created children appear newest-first unless you set `childSort: "manual"` on the parent container via `setSort`.

---

## 3. Common Workflows (Copy-Paste Recipes)

In the examples below, set `BASE` to your server URL and `WORKSPACE_ID` to a workspace UUID from Step 1. (In API prose, `W` is shorthand for `/api/v1/workspaces/{workspaceId}`.)

### Step 1: Discover account, scope, and workspace IDs

```sh
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/me"
```

Example response:

```json
{
  "accountId": "00000000-0000-4000-8000-000000000001",
  "authMode": "api_key",
  "scope": "write",
  "rootItemId": null,
  "username": "demo",
  "workspaces": [
    {
      "id": "00000000-0000-4000-8000-000000000010",
      "name": "Personal",
      "revision": "22",
      "rootSort": "manual-desc",
      "sortVersion": "2",
      "role": "editor"
    }
  ],
  "transfers": false,
  "guestMerge": false
}
```

- If `rootItemId` is non-null, your key (`cms_s1_...`) is pinned to that item and its descendants. You cannot create root siblings (`parentId: null`)—pass `rootItemId` (or a descendant) as `parentId` instead.

### Step 2: Read existing content (full workspace or subtree)

A full snapshot includes `taskStatuses`, the workspace’s reusable custom labels. Use `"taskStatus": "In review"` in a `create` or `setFields` command to register and assign a new choice atomically. Only `"done"` completes a task. Subtree keys can set `"open"`, `"done"` or `null` only.

```sh
# Full active workspace (preorder tree, already sorted)
curl -sS -D headers.txt -H "Authorization: Bearer $CMS_API_KEY" \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/snapshot"

# Single branch only (active root + descendants, filtered links)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/snapshot?root=$ITEM_ID"

# Conditional check using the ETag returned above — returns 304 Not Modified when unchanged
curl -sS -i -H "Authorization: Bearer $CMS_API_KEY" \
  -H 'If-None-Match: "<etag-from-headers.txt>"' \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/snapshot"
```

Key fields on each item in `snapshot.items`:

```json
{
  "id": "00000000-0000-4000-8000-000000000101",
  "parentId": null,
  "version": "2",
  "body": "Project Notes",
  "childSort": "manual",
  "archived": false,
  "numberValue": null,
  "dateValue": "2026-12-22",
  "taskStatus": null,
  "dueOn": null,
  "completedAt": null,
  "createdAt": "2026-12-23T05:45:17.990Z",
  "updatedAt": "2026-12-23T05:45:17.990Z",
  "unresolved": []
}
```

Read one item with its outgoing link IDs, backlinks, and attachments:

```sh
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/items/$ITEM_ID"
```

### Step 3: Create one item (`POST W/commands`)

Generate two fresh UUIDv4 values locally (`mutationId` and `itemId`), and pass `baseVersion: "0"`. Use `parentId: null` for a workspace root (or a parent UUID; subtree `cms_s1_...` keys must use `rootItemId` or a descendant):

```sh
curl -sS -X POST "$BASE/api/v1/workspaces/$WORKSPACE_ID/commands" \
  -H "Authorization: Bearer $CMS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "op": "create",
    "mutationId": "11111111-1111-4111-8111-111111111111",
    "itemId": "22222222-2222-4222-8222-222222222222",
    "baseVersion": "0",
    "data": {
      "parentId": null,
      "body": "Project brief\n\nGoals and open questions for Q1.",
      "dateValue": "2026-12-22"
    }
  }'
```

### Step 4: Create a hierarchy atomically (`POST W/commands/batch`)

Use `/commands/batch` (1–250 commands, max 2 MiB JSON) whenever creating a parent and its children. Earlier commands in the array are immediately visible to later commands, and the entire batch commits or rolls back as one transaction (advancing workspace revision at most once).

```json
{
  "batchId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "commands": [
    {
      "op": "create",
      "mutationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "itemId": "10000000-0000-4000-8000-000000000001",
      "baseVersion": "0",
      "data": {
        "parentId": null,
        "body": "Project Notes",
        "dateValue": "2026-12-22"
      }
    },
    {
      "op": "setSort",
      "mutationId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "itemId": "10000000-0000-4000-8000-000000000001",
      "baseVersion": "1",
      "data": { "mode": "manual" }
    },
    {
      "op": "create",
      "mutationId": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      "itemId": "10000000-0000-4000-8000-000000000002",
      "baseVersion": "0",
      "data": {
        "parentId": "10000000-0000-4000-8000-000000000001",
        "body": "Q1 Roadmap\n\nKey milestones and deliverables.",
        "dateValue": "2026-12-22"
      }
    },
    {
      "op": "create",
      "mutationId": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      "itemId": "10000000-0000-4000-8000-000000000003",
      "baseVersion": "0",
      "data": {
        "parentId": "10000000-0000-4000-8000-000000000001",
        "body": "Launch Checklist\n\nPre-release checks linked to the Q1 Roadmap.",
        "dateValue": "2026-12-22",
        "targetId": "10000000-0000-4000-8000-000000000002"
      }
    }
  ]
}
```

Notes:

- Every command needs a unique `mutationId`, and none may equal `batchId`.
- Notice how `setSort` uses `baseVersion: "1"` (the version produced by the preceding `create` in the same batch), and `targetId` on `create` adds an outgoing link inline without a separate `setLink` command.
- On timeout or dropped connection, retry with the **exact same `batchId` and payload**—the server replays the stored receipt without duplicating items.

### Step 5: Update, move, link, or archive existing items

Fetch the item's current `version` first, then send it as `baseVersion` (see [Commands](api.md#commands) for all 11 operations, including `setSort`, `setRootSort`, `resolveLink`, `restoreText`, and `removeAttachment`):

| Goal                    | `op`            | `data`                                                                                                       |
| ----------------------- | --------------- | ------------------------------------------------------------------------------------------------------------ |
| Replace full text       | `"setText"`     | `{ "body": "New complete body" }`                                                                            |
| Set or clear fields     | `"setFields"`   | `{ "dateValue": "2026-12-22", "taskStatus": "open", "dueOn": "2027-01-10" }` (omit to keep, `null` to clear) |
| Move under another item | `"move"`        | `{ "parentId": "<uuid-or-null>" }` (plus optional `slot` for manual placement)                               |
| Add or remove link      | `"setLink"`     | `{ "targetId": "<uuid>", "present": true }`                                                                  |
| Archive or restore      | `"setArchived"` | `{ "archived": true }` (or `false` to unarchive)                                                             |

### Step 6: Upload attachments (`POST W/items/{id}/attachments`)

Supported formats: JPEG, PNG, GIF, WebP, AVIF, PDF, and UTF-8 TXT, Markdown, or CSV (default 25 MiB limit). Use a **fresh `mutationId` per distinct upload**—keep the same `mutationId` and original `baseVersion` only when retrying that exact upload after an ambiguous response:

```sh
# File-first item creation (baseVersion=0 requires parentId=root or a parent UUID; subtree keys require a parent UUID)
CREATE_UPLOAD_MUTATION_ID="$(uuidgen)"
curl -sS -X POST "$BASE/api/v1/workspaces/$WORKSPACE_ID/items/$NEW_ITEM_ID/attachments" \
  -H "Authorization: Bearer $CMS_API_KEY" \
  -F "file=@./diagram.png" \
  -F "mutationId=$CREATE_UPLOAD_MUTATION_ID" \
  -F "baseVersion=0" \
  -F "parentId=root"

# Attach to an existing item (omit parentId; pass the item's current version and a fresh mutationId)
ATTACH_MUTATION_ID="$(uuidgen)"
curl -sS -X POST "$BASE/api/v1/workspaces/$WORKSPACE_ID/items/$ITEM_ID/attachments" \
  -H "Authorization: Bearer $CMS_API_KEY" \
  -F "file=@./report.pdf" \
  -F "mutationId=$ATTACH_MUTATION_ID" \
  -F "baseVersion=$CURRENT_VERSION"
```

### Step 7: Inspect archived items, history, and receipts

```sh
# Discover archived branches (write keys only; check canUnarchive: true)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/archived"

# View revision history (shows apiKeyName when edited by a key)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/items/$ITEM_ID/history"

# Re-fetch a single command or batch receipt
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \
  "$BASE/api/v1/workspaces/$WORKSPACE_ID/receipts/$MUTATION_OR_BATCH_ID"
```

---

## 4. Common Pitfalls

| Symptom                  | Cause                                                                                                                  | Fix                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 invalid_token`      | Key was minted in a different environment, expired, or revoked                                                         | Verify the target base URL (e.g., `:5300` vs `:4380` vs Railway)                                                                                                     |
| `403 insufficient_scope` | `read` key tried a write/history/archive route, or a `cms_s1_...` subtree key crossed its boundary (`parentId: null`)  | Use a `write` key and keep `parentId` inside `rootItemId`                                                                                                            |
| `403 session_required`   | Route is browser-only (`/api-keys`, `/sessions`, `/account`, `/workspaces` create, `/members`, `/transfers`, `/guest`) | API keys only access `/me` and workspace content routes                                                                                                              |
| `409 stale_version`      | Another edit bumped the item's `version`                                                                               | Reconcile against `current` in the `409` body (when present; omitted for rolled-back batch creates or hidden items) and send a new `mutationId` with the new version |
| `422 invalid_request`    | Extra unknown key (`z.strictObject`), non-string `baseVersion` (`0` instead of `"0"`), or malformed UUID               | Match the exact schema fields in [API Reference](api.md#commands) and quote all version/number strings                                                               |
| `422 content_required`   | Newly created item has no text, scalar/task field, outgoing link, or active attachment                                 | Include at least one qualifying value when creating an item (children, backlinks, and sort modes do not qualify)                                                     |
| `429 rate_limited`       | Exceeded 300 reads/min or 60 writes/min per key (1 batch = 1 write)                                                    | Honor the `Retry-After` header and batch related writes                                                                                                              |
| Children appear reversed | Workspace `rootSort` is `manual-desc`                                                                                  | Send `setSort` with `{ "mode": "manual" }` on container items                                                                                                        |
