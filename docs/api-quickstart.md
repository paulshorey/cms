# API Quickstart for AI Agents & Scripts

This API is meant to be used directly by AI agents and automated scripts (such as a website backend). You can authenticate with `CMS_API_KEY` from `~/.secrets.sh`, which grants read and write access to the account with username `qwer`.

For the full endpoint matrix, error codes, and browser-session routes, see the [HTTP API v1 Reference](api.md).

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

Load `~/.secrets.sh` under `bash --noprofile --norc` (zsh can echo re-declared values) and never print the token:

```sh
bash --noprofile --norc -c '
  source ~/.secrets.sh
  BASE="${CMS_API_URL:-http://127.0.0.1:5300}"
  curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/me"
'
```

If `GET /api/v1/me` returns `401 {"code":"invalid_token"}`, you are likely targeting a different environment than the one where the key was minted.

---

## 2. Content Conventions

Understanding these five rules prevents almost every formatting or API mistake:

1. **First line = title (label):** Items do not have a separate `title` field. The UI derives an item's sidebar label from the **first non-blank line of `body` (up to 90 characters)**, falling back to the first filename or `"Untitled"`. Keep line 1 short and descriptive.
2. **Plain text, not Markdown:** The built-in `Preview` and editor display `body` as plain text with preserved line breaks (`white-space: pre-wrap`). Use clean plain-text headings and dashes (`-`) rather than heavy raw Markdown (`###`, `**bold**`).
3. **Every item needs qualifying content:** A `create` or edit fails with `422 content_required` unless the item keeps at least one of: non-empty `body`, a scalar/task field (`numberValue` including `"0"`, `dateValue`, `taskStatus`, `dueOn`), an outgoing/unresolved link, or an active attachment. Children, backlinks, and sort policies do **not** count.
4. **Numbers, versions, and dates are strings:** Send `baseVersion` as `"0"` (not `0`), revisions and decimals as strings (`"12.50"`), calendar dates as `"YYYY-MM-DD"`, and timestamps as ISO UTC.
5. **Sort order inherits from ancestors:** Check `rootSort` on the snapshot. If a workspace uses `manual-desc`, newly created children display newest-first unless you set `childSort: "manual"` on the parent container via `setSort`.

---

## 3. Common Workflows (Copy-Paste Recipes)

In the examples below, `W` means `/api/v1/workspaces/$WORKSPACE_ID` and every request includes `-H "Authorization: Bearer $CMS_API_KEY"`.

### Step 1: Discover account, scope, and workspace IDs

```sh
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/me"
```

Example response:

```json
{
  "accountId": "021d43fd-7d2b-4272-ba22-7101cf244a1e",
  "authMode": "api_key",
  "scope": "write",
  "rootItemId": null,
  "username": "qwer",
  "workspaces": [
    {
      "id": "0eec366c-4591-464d-82f0-f4512e04f4d1",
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

- If `rootItemId` is non-null, your key (`cms_s1_...`) is restricted to that item and its descendants.

### Step 2: Read existing content (full workspace or subtree)

```sh
# Full active workspace (preorder tree, already sorted)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/workspaces/$W/snapshot"

# Single branch only (active root + descendants, filtered links)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/workspaces/$W/snapshot?root=$ITEM_ID"

# Conditional check — returns 304 Not Modified when unchanged
curl -sS -i -H "Authorization: Bearer $CMS_API_KEY" \
  -H 'If-None-Match: "w:...:r:22:editor"' \
  "$BASE/api/v1/workspaces/$W/snapshot"
```

Key fields on each item in `snapshot.items`:

```json
{
  "id": "68c690c5-0dfd-4944-bed8-8ddf2a710140",
  "parentId": null,
  "version": "2",
  "body": "engineering research",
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
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/workspaces/$W/items/$ITEM_ID"
```

### Step 3: Create one item (`POST W/commands`)

Generate two fresh UUIDv4 values locally (`mutationId` and `itemId`), and pass `baseVersion: "0"`:

```sh
curl -sS -X POST "$BASE/api/v1/workspaces/$W/commands" \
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

Use `/commands/batch` (1–250 commands, max 2 MiB JSON) whenever creating a parent and its children. Earlier commands in the array are immediately visible to later commands, and the entire batch commits or rolls back as one transaction (incrementing workspace revision at most once).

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
        "body": "engineering research",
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
        "body": "Obsidian — Local-first Markdown vault\n\nPlain Markdown files on disk with backlinks and plugins.",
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
        "body": "Logseq — Open-source local-first outliner\n\nDaily journals and block-level links.",
        "dateValue": "2026-12-22",
        "targetId": "10000000-0000-4000-8000-000000000002"
      }
    }
  ]
}
```

Notes:

- Every command needs a unique `mutationId`, and none may equal `batchId`.
- Notice how `setSort` references `baseVersion: "1"` (the version produced by the preceding `create` in the same batch), and `targetId` on `create` adds an outgoing link inline without a separate `setLink` command.
- On timeout or dropped connection, retry with the **exact same `batchId` and payload**—the server replays the stored receipt without duplicating items.

### Step 5: Update, move, link, or archive existing items

Fetch the item's current `version` first, then send it as `baseVersion`:

| Goal                    | `op`            | `data`                                                                                                       |
| ----------------------- | --------------- | ------------------------------------------------------------------------------------------------------------ |
| Replace full text       | `"setText"`     | `{ "body": "New complete body" }`                                                                            |
| Set or clear fields     | `"setFields"`   | `{ "dateValue": "2026-12-22", "taskStatus": "open", "dueOn": "2027-01-10" }` (omit to keep, `null` to clear) |
| Move under another item | `"move"`        | `{ "parentId": "<uuid-or-null>" }` (plus optional `slot` for manual placement)                               |
| Add or remove link      | `"setLink"`     | `{ "targetId": "<uuid>", "present": true }`                                                                  |
| Archive or restore      | `"setArchived"` | `{ "archived": true }` (or `false` to unarchive)                                                             |

### Step 6: Inspect archived items, history, and receipts

```sh
# Discover archived branches (write keys only; check canUnarchive: true)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/workspaces/$W/archived"

# View revision history (shows apiKeyName when edited by a key)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/workspaces/$W/items/$ITEM_ID/history"

# Re-fetch a single command or batch receipt
curl -sS -H "Authorization: Bearer $CMS_API_KEY" "$BASE/api/v1/workspaces/$W/receipts/$MUTATION_OR_BATCH_ID"
```

---

## 4. Common Pitfalls

| Symptom                  | Cause                                                                                                                  | Fix                                                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `401 invalid_token`      | Key was minted in a different environment, expired, or revoked                                                         | Verify the target base URL (e.g., `:5300` vs `:4380` vs Railway)                                                           |
| `422 invalid_request`    | Extra unknown key (`z.strictObject`), non-string `baseVersion` (`0` instead of `"0"`), or malformed UUID               | Match the exact schema fields in [API Reference](api.md#commands) and quote all version/number strings                     |
| `409 stale_version`      | Another edit bumped the item's `version`                                                                               | Read `current` from the `409` body (or refetch the item), reconcile, and send a new `mutationId` against the new `version` |
| `403 session_required`   | Route is browser-only (`/api-keys`, `/sessions`, `/account`, `/workspaces` create, `/members`, `/transfers`, `/guest`) | API keys only access `/me` and workspace content routes                                                                    |
| Children appear reversed | Workspace `rootSort` is `manual-desc`                                                                                  | Send `setSort` with `{ "mode": "manual" }` on container items                                                              |
