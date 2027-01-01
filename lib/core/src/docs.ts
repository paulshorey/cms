const DNS_OR_IPV4_HOST =
  /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::([1-9]\d{0,4}))?$/;
const IPV6_HOST = /^(\[[0-9a-fA-F:]+\])(?::([1-9]\d{0,4}))?$/;

/**
 * Builds a validated `http(s)://host[:port]` origin from an HTTP `Host` header,
 * rejecting malformed headers or invalid ports so rendered docs never echo
 * untrusted header content.
 */
export function safeOriginFromHost(
  rawHost: string | undefined,
  https: boolean,
): string {
  const trimmed = rawHost?.trim();
  if (!trimmed || trimmed.length > 260) return "https://your-outline-host";
  const match = DNS_OR_IPV4_HOST.exec(trimmed) ?? IPV6_HOST.exec(trimmed);
  if (!match) return "https://your-outline-host";
  if (match[2] !== undefined && Number(match[2]) > 65535)
    return "https://your-outline-host";
  const host = match[1].toLowerCase() + (match[2] ? `:${match[2]}` : "");
  return `${https ? "https" : "http"}://${host}`;
}

export function buildLlmsTxt(origin: string): string {
  return `# Outline CMS

> Personal and team outliner CMS with hierarchical items (parent items act as folders, categories, and sections), cross-links, tasks, attachments, offline sync, and HTTP API v1 with scoped Bearer tokens and atomic batch writes.

## Documentation

- [AI Agent Skill (Markdown)](${origin}/docs/skill.md): Self-contained specification covering authentication, wire types, strict command schemas, atomic batch writes, multipart uploads, subtree isolation, and error handling.
- [Interactive API & AI Agent Docs](${origin}/docs): Browser guide with live base URL, cURL / TypeScript / Python examples, and one-click SKILL.md download.

## Quick facts

- API prefix: \`${origin}/api/v1\`
- Auth header: \`Authorization: Bearer <token>\` (\`cms_k1_...\` workspace keys or \`cms_s1_...\` subtree keys)
- Start with \`GET ${origin}/api/v1/me\`, read trees via \`GET ${origin}/api/v1/workspaces/{workspaceId}/snapshot\`, and batch writes via \`POST ${origin}/api/v1/workspaces/{workspaceId}/commands/batch\`.
`;
}

export function buildAgentSkillMarkdown(origin: string): string {
  const apiBase = `${origin}/api/v1`;
  return `---
name: outline-cms-api
description: Read, search, organize, and write structured hierarchical content in Outline CMS using HTTP API v1 and scoped Bearer API keys.
---

# Outline CMS — AI Agent & Automation Skill

Use this guide whenever reading from or writing to Outline CMS via HTTP API v1.
Fetch the latest copy directly from \`${origin}/docs/skill.md\` or open \`${origin}/docs\`.

## 1. Connection & Authentication

- **Base URL:** \`${origin}\`
- **API Prefix:** \`${apiBase}\`
- **Authentication header:** \`Authorization: Bearer <token>\`
- **Environment variables (recommended):**
  - \`CMS_API_URL="${origin}"\`
  - \`CMS_API_KEY="<your cms_k1_... or cms_s1_... token>"\`

### Authentication rules

1. Send **only** \`Authorization: Bearer $CMS_API_KEY\` (plus \`Content-Type: application/json\` on JSON POST requests).
2. **Never** mix cookies, \`X-CMS: 1\`, or browser session headers with an \`Authorization\` header. Any request carrying \`Authorization\` authenticates strictly as a Bearer token with no cookie fallback.
3. **Never** print, commit, log, or embed the raw token in notes, files, or shell history. When sourcing a local secrets file, run under \`bash --noprofile --norc\` so variable declarations are never echoed.
4. **Key token prefixes & scopes:**
   - \`cms_k1_...\` — workspace-level key (all workspaces or an explicit workspace allowlist).
   - \`cms_s1_...\` — subtree-scoped key pinned to one \`rootItemId\`; reads default to that subtree and writes are restricted strictly inside it.
   - \`scope: "read"\` — read-only (\`/me\`, \`W/snapshot\`, \`W/items/{id}\`, attachment downloads). Writes, archived routes, history, and receipts return \`403 insufficient_scope\`.
   - \`scope: "write"\` — full content read/write inside allowed workspaces/subtree, including \`commands\`, \`commands/batch\`, attachments, \`archived\`, \`history\`, and \`receipts\`.
   - Administrative routes (\`/api-keys*\`, \`/sessions*\`, \`/account*\`, \`POST /workspaces\`, \`W/members*\`, \`W/editor-lease*\`, \`/transfers*\`, \`/guest*\`, \`/logout\`) are **browser session-only** and return \`403 session_required\`.

---

## 2. Data Model & Content Conventions

Follow these rules so content renders cleanly in the Outline web UI and passes strict server validation:

1. **No separate folders or categories:** Every item has one client-generated UUIDv4 \`id\` and a nullable \`parentId\` (\`null\` for workspace root; never \`null\` for \`cms_s1_...\` subtree keys). Parent items hold normal content and act as folders, categories, and sections.
2. **No separate title field — line 1 is the label:** The outline sidebar uses the **first non-blank line of \`body\` (up to 90 characters)**. Textless items fall back to the first filename, scalar value (including \`"0"\`), date/due date, \`"Task"\`, \`"Outside this backup"\`, \`"Linked item"\`, or \`"Untitled"\`. Always put a concise, descriptive title on line 1.
3. **Plain text rendering (not Markdown):** Outline's editor and Preview render \`body\` as plain text with preserved newlines (\`white-space: pre-wrap\`). Use crisp plain-text labels and \`-\` bullets rather than heavy Markdown syntax (\`###\`, \`**bold**\`).
4. **Qualifying content on creation (\`422 content_required\`):** Every **newly created** item must contain at least one qualifying value at commit time (existing items may later have their content cleared):
   - non-empty \`body\` (up to 250,000 UTF-16 code units, no NUL bytes), OR
   - a scalar/task field (\`numberValue\` including \`"0"\`, \`dateValue\`, \`taskStatus\`, \`dueOn\`), OR
   - an outgoing link (including unresolved links or links to archived targets), OR
   - an active attachment.
   - Children, backlinks, and \`childSort\` settings **never** qualify on creation.
5. **String types & date formats:**
   - \`version\`, \`baseVersion\` (\`"0"\` on \`create\`, current item \`version\` on updates, workspace \`sortVersion\` on \`setRootSort\`), \`revision\`, \`sortVersion\`, \`sortKey\`, \`sortDate\`, \`byteSize\`, and \`numberValue\` (up to 200 digits per side of decimal point) MUST be sent and handled as **strings** (e.g. \`"0"\`, \`"1"\`, \`"12.50"\`), never JSON numbers.
   - \`dateValue\` and \`dueOn\` use calendar ISO dates: \`"YYYY-MM-DD"\`.
   - Timestamps (\`createdAt\`, \`updatedAt\`, \`completedAt\`) are ISO 8601 UTC strings.
6. **Sorting & inheritance:**
   - Workspaces expose \`rootSort\` and items expose nullable \`childSort\` (\`manual\`, \`created\`, \`modified\`, \`name\`, plus \`-desc\` variants).
   - Children inherit the nearest ancestor's sort mode. If a workspace uses \`manual-desc\`, newly created children appear newest-first unless you set \`childSort: "manual"\` on parent containers via \`setSort\`.
7. **Strict JSON schemas:** All request bodies use \`z.strictObject\`. Extra unknown properties return \`422 invalid_request\`.

---

## 3. Core Wire Types (TypeScript)

\`\`\`ts
type SortMode =
  | "manual"
  | "manual-desc"
  | "created"
  | "created-desc"
  | "modified"
  | "modified-desc"
  | "name"
  | "name-desc";

interface Identity {
  accountId: string;
  username: string;
  authMode: "api_key" | "session";
  scope?: "read" | "write";
  rootItemId?: string | null;
  workspaces: Array<{
    id: string;
    name: string;
    role: "owner" | "editor" | "viewer";
    revision: string;
    rootSort?: SortMode;
    sortVersion?: string;
  }>;
  transfers: boolean;
  guestMerge: boolean;
}

interface FileInfo {
  id: string;
  itemId: string;
  originalName: string;
  mediaType: string;
  byteSize: string;
  createdAt: string;
  createdBy: string;
}

interface Item {
  id: string;
  parentId: string | null;
  version: string;
  body: string;
  archived: boolean;
  sortKey: string;
  sortDate?: string;
  childSort?: SortMode | null;
  numberValue: string | null;
  dateValue: string | null; // "YYYY-MM-DD"
  taskStatus: string | null; // open, done or a custom workspace label
  dueOn: string | null; // "YYYY-MM-DD"
  completedAt: string | null; // ISO UTC
  createdAt?: string;
  updatedAt?: string;
  unresolved?: string[];
}

interface Snapshot {
  id: string;
  name: string;
  role: "owner" | "editor" | "viewer";
  revision: string;
  rootSort?: SortMode;
  sortVersion?: string;
  taskStatuses?: string[]; // Custom labels, full workspace snapshots only
  items: Item[]; // Preorder tree, siblings already sorted
  links: Array<{ sourceId: string; targetId: string }>;
  attachments: FileInfo[];
}

interface Detail extends Item {
  outgoing: string[];
  backlinks: string[];
  attachments: FileInfo[];
}

interface Ack {
  mutationId: string;
  itemId: string;
  version: string;
  workspaceRevision: string;
  changed: boolean;
  actorId: string;
  recordedAt: string;
  sortKey: string;
  sortDate?: string;
  childSort?: SortMode | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt: string | null;
  attachment?: FileInfo;
}

interface BatchAck {
  batchId: string;
  workspaceRevision: string;
  changed: boolean;
  results: Ack[];
}
\`\`\`

---

## 4. API-Key Endpoint Matrix

\`W\` = \`/api/v1/workspaces/{workspaceId}\`

| Method | Path | Min Scope | Purpose |
| --- | --- | --- | --- |
| \`GET\` | \`/api/v1/me\` | \`read\` | Discover account, key scope, \`rootItemId\`, and accessible workspaces |
| \`GET\` | \`W/snapshot\` | \`read\` | Active tree in sorted preorder. Optional \`?root={itemId}\`; supports \`ETag\` / \`If-None-Match\` (\`304\`) |
| \`GET\` | \`W/items/{id}\` | \`read\` | Item detail with \`outgoing\`, \`backlinks\`, and \`attachments\`. Pass \`?includeArchived=true\` with a \`write\` key |
| \`GET\` | \`W/items/{id}/attachments/{fileId}\` | \`read\` | Authenticated binary download of an active attachment |
| \`POST\` | \`W/commands\` | \`write\` | Execute one command atomically; returns \`Ack\` |
| \`POST\` | \`W/commands/batch\` | \`write\` | Execute \`batchId\` + 1–250 commands atomically in one transaction (max 2 MiB JSON); returns \`BatchAck\` |
| \`GET\` | \`W/archived\` | \`write\` | List archived & ancestor-hidden items with \`canUnarchive\` and \`hiddenByAncestor\` |
| \`GET\` | \`W/receipts/{mutationId}\` | \`write\` | Retrieve previously committed single-command or \`batchId\` receipt |
| \`GET\` | \`W/items/{id}/history\` | \`write\` | Descending revision pages of 25 (\`?beforeVersion=\`); includes \`apiKeyId\` and \`apiKeyName\` |
| \`GET\` | \`W/items/{id}/history/{version}\` | \`write\` | Full recorded item state and action diff for one version |
| \`POST\` | \`W/items/{id}/attachments\` | \`write\` | Multipart upload (\`file\`, \`mutationId\`, \`baseVersion\`, plus \`parentId\` on file-first creation) |

---

## 5. Command Operations Reference

Every command in \`POST W/commands\` or \`POST W/commands/batch\` uses:

\`\`\`json
{
  "op": "create",
  "mutationId": "11111111-1111-4111-8111-111111111111",
  "itemId": "22222222-2222-4222-8222-222222222222",
  "baseVersion": "0",
  "data": { "parentId": null, "body": "Example note" }
}
\`\`\`

| \`op\` | Exact allowed \`data\` fields | Notes |
| --- | --- | --- |
| \`create\` | \`parentId\` (UUID or \`null\`), optional \`body\`, \`targetId\`, \`numberValue\`, \`dateValue\`, \`taskStatus\`, \`dueOn\` | Requires \`baseVersion: "0"\` and qualifying content. \`targetId\` adds an outgoing link inline. |
| \`setText\` | \`body\` | Replaces the complete body text (max 250,000 UTF-16 code units). |
| \`setFields\` | Non-empty subset of \`numberValue\`, \`dateValue\`, \`taskStatus\` (open, done or a custom label), \`dueOn\` | Omit a key to keep it; pass \`null\` to clear. Custom labels (1–64 UTF-16 units, single line) register on assignment by workspace writers. Subtree keys can only set built-ins or clear. Only done completes. Setting \`dueOn\` opens an unset task; clearing \`taskStatus\` clears \`dueOn\` and \`completedAt\`. |
| \`move\` | \`parentId\` (UUID or \`null\`), optional \`slot\` | Without \`slot\`: appends in manual mode. With manual \`slot\` (\`"manual"\` or \`"manual-desc"\`): \`{ "mode": "manual", "afterId": "<prev-uuid|null>", "beforeId": "<next-uuid|null>" }\` in display order. With automatic \`slot\`: \`{ "mode": "<destMode>" }\` (same-parent auto reorder returns \`422 automatic_order\`). |
| \`setSort\` | \`mode\` (\`SortMode\` or \`null\` to inherit), optional \`reset: [{ id, version }]\` | Controls ordering of \`itemId\`'s children. \`reset\` (max 10,000) must match the **complete** set of active descendants with explicit overrides (\`409 sorting_changed\` on mismatch). |
| \`setRootSort\` | \`mode\` (\`SortMode\`), optional \`reset\` | Workspace root sort: set \`itemId\` = workspace UUID, \`baseVersion\` = \`sortVersion\`. Forbidden on \`cms_s1_...\` keys. |
| \`setLink\` | \`targetId\` (active UUID), \`present\` (boolean) | Adds (\`true\`) or removes (\`false\`) an outgoing link. |
| \`resolveLink\` | \`referenceId\` (UUID), \`targetId\` (UUID or \`null\`) | Resolves or removes an \`unresolved\` imported reference. |
| \`setArchived\` | \`archived\` (boolean) | Archiving hides the entire subtree via \`active_ids\`. Pass \`false\` against current version to unarchive. |
| \`restoreText\` | \`fromVersion\` (version string) | Copies text only from an earlier revision of this item. |
| \`removeAttachment\` | \`attachmentId\` (UUID) | Removes an attachment owned by this item. |

---

## 6. Standard Agent Workflows

### A. Bootstrap & inspect existing tree

\`\`\`sh
# 1. Discover workspace ID and scope
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \\
  "${apiBase}/me"

# 2. Fetch active snapshot (or narrow with ?root=<ITEM_ID>)
curl -sS -D headers.txt -H "Authorization: Bearer $CMS_API_KEY" \\
  "${apiBase}/workspaces/$WORKSPACE_ID/snapshot"

# 3. Poll efficiently with If-None-Match (returns HTTP 304 when unchanged)
curl -sS -i -H "Authorization: Bearer $CMS_API_KEY" \\
  -H 'If-None-Match: "<etag-from-headers.txt>"' \\
  "${apiBase}/workspaces/$WORKSPACE_ID/snapshot"
\`\`\`

### B. Create a hierarchy atomically (\`POST W/commands/batch\`)

Always prefer \`/commands/batch\` when creating parent/child structures:
- Up to **250 commands** per batch (2 MiB JSON max).
- Earlier commands are immediately visible to later commands in the same batch.
- \`create\` produces version \`"1"\`, so a follow-up \`setSort\` on that same item in the same batch uses \`baseVersion: "1"\`.
- Every \`mutationId\` must be unique and distinct from \`batchId\`.
- A failed batch commits no partial changes. Per-command failures include \`commandIndex\` (and \`mutationId\` when valid); envelope, auth, \`413\`, and batch-receipt errors may omit both.
- If a network timeout occurs, **retry with the identical \`batchId\` and payload**—the server replays the stored receipt without duplicating data.

\`\`\`sh
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/commands/batch" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "batchId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "commands": [
      {
        "op": "create",
        "mutationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "itemId": "10000000-0000-4000-8000-000000000001",
        "baseVersion": "0",
        "data": { "parentId": null, "body": "Research", "dateValue": "2026-12-23" }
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
          "body": "Summary note\\n\\nConcise plain-text summary under the Research branch.",
          "dateValue": "2026-12-23"
        }
      }
    ]
  }'
\`\`\`

### C. Update an existing item safely

1. Read the item's current \`version\` from \`snapshot\` or \`GET W/items/{id}\`.
2. Send \`setText\`, \`setFields\`, \`move\`, \`setLink\`, or \`setArchived\` with \`baseVersion: item.version\` and a fresh \`mutationId\`.
3. If the server returns \`409 {"code":"stale_version","current":{...}}\`:
   - Compare your intended change against \`current\` (omitted if the item only existed in a rolled-back batch or is no longer visible).
   - Reconcile (never blindly overwrite concurrent human edits unless explicitly instructed).
   - Submit a **new** \`mutationId\` with \`baseVersion: current.version\`.

### D. Upload an attachment (multipart)

Supported formats: JPEG, PNG, GIF, WebP, AVIF, PDF, UTF-8 TXT, Markdown, CSV (default limit 25 MiB). Use a **fresh \`mutationId\` per distinct upload**—reuse the same \`mutationId\` and original \`baseVersion\` only when retrying that exact upload after an ambiguous response.

\`\`\`sh
# File-first creation (baseVersion="0" requires parentId="root" or a parent UUID; subtree keys require a parent UUID)
CREATE_UPLOAD_MUTATION_ID="$(uuidgen)"
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/items/$NEW_ITEM_ID/attachments" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -F "file=@./diagram.png" \\
  -F "mutationId=$CREATE_UPLOAD_MUTATION_ID" \\
  -F "baseVersion=0" \\
  -F "parentId=root"

# Attach to an existing item (omit parentId; pass the item's current version and a fresh mutationId)
ATTACH_MUTATION_ID="$(uuidgen)"
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/items/$ITEM_ID/attachments" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -F "file=@./report.pdf" \\
  -F "mutationId=$ATTACH_MUTATION_ID" \\
  -F "baseVersion=$CURRENT_VERSION"
\`\`\`

---

## 7. Subtree Keys (\`cms_s1_...\`), Errors & Rate Limits

- **Subtree key constraints:** If \`GET /api/v1/me\` returns a non-null \`rootItemId\`, you cannot create root siblings (\`parentId: null\`), move or archive \`rootItemId\` itself, link outside the subtree, or run \`setRootSort\`. Create children under \`rootItemId\` (or its descendants).
- **Rate limits (per API key, per instance):** 300 reads/min, 60 write requests/min (one batch counts as 1 write). Honor \`429 Retry-After\`.
- **Key error codes:**
  - \`401 invalid_token\` — wrong environment URL, revoked, or expired key.
  - \`403 insufficient_scope\` — \`read\` key attempted a write/history/archive route, or \`cms_s1_...\` key crossed its subtree boundary.
  - \`403 session_required\` — route is browser-only (admin/member/transfer).
  - \`404 unavailable\` — missing, archived, or out-of-scope workspace/item.
  - \`409 stale_version\` / \`mutation_reused\` / \`item_conflict\` / \`sorting_changed\` / \`position_changed\` / \`position_exhausted\` — version, receipt, or ordering conflict.
  - \`413 too_large\` — JSON body > 2 MiB or file > upload limit.
  - \`415 unsupported_type\` / \`invalid_file\` / \`invalid_text\` — unsupported or malformed attachment.
  - \`422 invalid_request\` / \`content_required\` / \`duplicate_mutation\` / \`automatic_order\` / \`self_link\` / \`parent_cycle\` — schema error (check strict fields & string versions), empty newly created item, invalid auto-sort reorder, or cycle.

---

## 8. Agent Operating Checklist

1. Call \`GET /api/v1/me\` first to confirm \`username\`, \`scope\`, \`rootItemId\`, and \`workspaceId\`.
2. Call \`GET W/snapshot\` (or \`?root=...\`) before creating container nodes so you never create duplicate folders.
3. Put a clean <=90-character title on line 1 of \`body\` and use readable plain text.
4. Batch multi-item writes with \`POST W/commands/batch\` and preserve \`batchId\`/\`mutationId\` for safe retries.
5. After writing, read back \`GET W/snapshot?root=<rootId>\` (or \`GET W/items/{id}\`) to confirm the exact committed hierarchy, order, and links.
`;
}
