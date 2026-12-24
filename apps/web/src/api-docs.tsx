import { useEffect, useMemo, useState } from "react";
import type { Identity } from "@cms/core/model";

type LangTab = "curl" | "ts" | "python";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
}

export function buildAgentSkillMarkdown(origin: string): string {
  const apiBase = `${origin}/api/v1`;
  return `---
name: outline-cms-api
description: Read, search, organize, and write structured hierarchical content in Outline CMS using HTTP API v1 and scoped Bearer API keys.
---

# Outline CMS — AI Agent & Automation Skill

Use this guide whenever reading from or writing to Outline CMS via HTTP API v1.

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
3. **Never** print, commit, log, or embed the raw token in notes, files, or shell history. In shells that source a secrets file, load it under \`bash --noprofile --norc\` so variable declarations are never echoed.
4. **Key token prefixes & scopes:**
   - \`cms_k1_...\` — workspace-level key (all workspaces or an explicit workspace allowlist).
   - \`cms_s1_...\` — subtree-scoped key pinned to one \`rootItemId\`; reads default to that subtree and writes are restricted strictly inside it.
   - \`scope: "read"\` — read-only (\`/me\`, \`W/snapshot\`, \`W/items/{id}\`, attachment downloads). Writes, archived routes, history, and receipts return \`403 insufficient_scope\`.
   - \`scope: "write"\` — full content read/write inside allowed workspaces/subtree, including \`commands\`, \`commands/batch\`, attachments, \`archived\`, \`history\`, and \`receipts\`.
   - Administrative routes (\`/api-keys*\`, \`/sessions*\`, \`/account*\`, \`POST /workspaces\`, \`W/members*\`, \`/transfers*\`, \`/guest*\`, \`/logout\`) are **browser session-only** and return \`403 session_required\`.

---

## 2. Data Model & Content Conventions

Follow these rules so content renders cleanly in the Outline web UI and passes strict server validation:

1. **One UUID and optional parent per item:** Every item has a client-generated UUIDv4 \`id\` and a nullable \`parentId\` (\`null\` for workspace root; never \`null\` for \`cms_s1_...\` subtree keys).
2. **No separate title field — line 1 is the label:** The outline sidebar and link labels use the **first non-blank line of \`body\` (up to 90 characters)**, falling back to the first filename or \`"Untitled"\`. Always put a concise, descriptive title on line 1.
3. **Plain text rendering (not Markdown):** Outline's editor and Preview render \`body\` as plain text with preserved newlines (\`white-space: pre-wrap\`). Use crisp plain-text labels and \`-\` bullets rather than heavy Markdown syntax (\`###\`, \`**bold**\`).
4. **Qualifying content rule (\`422 content_required\`):** Every item must contain at least one qualifying value at commit time:
   - non-empty \`body\` (up to 250,000 UTF-16 code units, no NUL bytes), OR
   - a scalar/task field (\`numberValue\` including \`"0"\`, \`dateValue\`, \`taskStatus\`, \`dueOn\`), OR
   - an outgoing link (including unresolved links or links to archived targets), OR
   - an active attachment.
   - Children, backlinks, and \`childSort\` settings **never** count as content.
5. **String types & date formats:**
   - \`version\`, \`baseVersion\`, \`revision\`, \`sortVersion\`, \`sortKey\`, \`sortDate\`, \`byteSize\`, and \`numberValue\` (up to 200 digits per side of decimal point) MUST be sent and handled as **strings** (e.g. \`"0"\`, \`"1"\`, \`"12.50"\`), never JSON numbers.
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
  | "manual" | "manual-desc"
  | "created" | "created-desc"
  | "modified" | "modified-desc"
  | "name" | "name-desc";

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
  dateValue: string | null;       // "YYYY-MM-DD"
  taskStatus: "open" | "done" | null;
  dueOn: string | null;           // "YYYY-MM-DD"
  completedAt: string | null;     // ISO UTC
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
  items: Item[];                  // Preorder tree, siblings already sorted
  links: Array<{ sourceId: string; targetId: string }>;
  attachments: Array<{
    id: string;
    itemId: string;
    originalName: string;
    mediaType: string;
    byteSize: string;
    createdAt: string;
    createdBy: string;
  }>;
}

interface Detail extends Item {
  outgoing: string[];
  backlinks: string[];
  attachments: Snapshot["attachments"];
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
  completedAt: string | null;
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
  "op": "<operation>",
  "mutationId": "<fresh-uuid-v4>",
  "itemId": "<target-item-uuid-v4>",
  "baseVersion": "<\"0\" for create, or current item.version string>",
  "data": { }
}
\`\`\`

| \`op\` | Exact allowed \`data\` fields | Notes |
| --- | --- | --- |
| \`create\` | \`parentId\` (UUID or \`null\`), optional \`body\`, \`targetId\`, \`numberValue\`, \`dateValue\`, \`taskStatus\`, \`dueOn\` | Requires \`baseVersion: "0"\` and qualifying content. \`targetId\` adds an outgoing link inline. |
| \`setText\` | \`body\` | Replaces the complete body text (max 250,000 UTF-16 code units). |
| \`setFields\` | Non-empty subset of \`numberValue\`, \`dateValue\`, \`taskStatus\` (\`"open"\`\\|\`"done"\`), \`dueOn\` | Omit a key to keep it; pass \`null\` to clear. Setting \`dueOn\` auto-opens \`taskStatus\`; clearing \`taskStatus\` clears \`dueOn\` and \`completedAt\`. |
| \`move\` | \`parentId\` (UUID or \`null\`), optional \`slot\` | Without \`slot\`: appends in manual mode. With manual \`slot\`: \`{ "mode": "manual", "afterId": "<prev-uuid|null>", "beforeId": "<next-uuid|null>" }\`. With auto \`slot\`: \`{ "mode": "<destMode>" }\`. |
| \`setSort\` | \`mode\` (\`SortMode\` or \`null\` to inherit), optional \`reset: [{ id, version }]\` | Controls ordering of \`itemId\`'s children. |
| \`setRootSort\` | \`mode\` (\`SortMode\`), optional \`reset\` | Workspace root sort: set \`itemId\` = workspace UUID, \`baseVersion\` = \`sortVersion\`. Forbidden on \`cms_s1_...\` keys. |
| \`setLink\` | \`targetId\` (active UUID), \`present\` (boolean) | Adds (\`true\`) or removes (\`false\`) an outgoing link. |
| \`resolveLink\` | \`referenceId\` (UUID), \`targetId\` (UUID or \`null\`) | Resolves or removes an \`unresolved\` imported reference. |
| \`setArchived\` | \`archived\` (boolean) | Archiving hides the entire subtree via \`active_ids\`. Pass \`false\` against current version to unarchive. |
| \`restoreText\` | \`fromVersion\` (version string) | Copies text only from an earlier revision of this item. |
| \`removeAttachment\` | \`attachmentId\` (UUID) | Removes an attachment owned by this item (subject to last-content rule). |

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
  -H 'If-None-Match: "<etag-from-previous-response>"' \\
  "${apiBase}/workspaces/$WORKSPACE_ID/snapshot"
\`\`\`

### B. Create a hierarchy atomically (\`POST W/commands/batch\`)

Always prefer \`/commands/batch\` when creating parent/child structures:
- Up to **250 commands** per batch (2 MiB JSON max).
- Earlier commands are immediately visible to later commands in the same batch.
- \`create\` produces version \`"1"\`, so a follow-up \`setSort\` on that same item in the same batch uses \`baseVersion: "1"\`.
- Every \`mutationId\` must be unique and distinct from \`batchId\`.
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
   - Compare your intended change against \`current\`.
   - Reconcile (never blindly overwrite concurrent human edits unless explicitly instructed).
   - Submit a **new** \`mutationId\` with \`baseVersion: current.version\`.

### D. Upload an attachment (multipart)

Supported formats: JPEG, PNG, GIF, WebP, AVIF, PDF, UTF-8 TXT, Markdown, CSV (default limit 25 MiB).

\`\`\`sh
# File-first creation (baseVersion="0" requires parentId="root" or a parent UUID)
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/items/$NEW_ITEM_ID/attachments" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -F "file=@./diagram.png" \\
  -F "mutationId=$MUTATION_UUID" \\
  -F "baseVersion=0" \\
  -F "parentId=root"

# Attach to an existing item (omit parentId; use current item.version)
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/items/$ITEM_ID/attachments" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -F "file=@./report.pdf" \\
  -F "mutationId=$MUTATION_UUID" \\
  -F "baseVersion=1"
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
  - \`409 stale_version\` / \`mutation_reused\` / \`item_conflict\` — version conflict or reused \`mutationId\` with a different payload.
  - \`413 too_large\` — JSON body > 2 MiB or file > upload limit.
  - \`422 invalid_request\` / \`content_required\` / \`duplicate_mutation\` / \`self_link\` — schema error (check strict fields & string versions) or empty item.

---

## 8. Agent Operating Checklist

1. Call \`GET /api/v1/me\` first to confirm \`username\`, \`scope\`, \`rootItemId\`, and \`workspaceId\`.
2. Call \`GET W/snapshot\` (or \`?root=...\`) before creating container nodes so you never create duplicate folders.
3. Put a clean <=90-character title on line 1 of \`body\` and use readable plain text.
4. Batch multi-item writes with \`POST W/commands/batch\` and preserve \`batchId\`/\`mutationId\` for safe retries.
5. After writing, read back \`GET W/snapshot?root=<rootId>\` (or \`GET W/items/{id}\`) to confirm the exact committed hierarchy, order, and links.
`;
}

function CodeBlock({
  title,
  code,
  id,
}: {
  title: string;
  code: string;
  id?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  async function onCopy() {
    const ok = await copyText(code);
    if (ok) {
      setCopied(true);
      setFailed(false);
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      setFailed(true);
    }
  }

  return (
    <div className="docs-code-card" id={id}>
      <div className="docs-code-head">
        <span className="docs-code-title">{title}</span>
        <button
          type="button"
          className="docs-copy-btn"
          onClick={() => void onCopy()}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {failed && (
        <small className="docs-copy-error" role="alert">
          Select and copy the snippet manually.
        </small>
      )}
      <pre className="docs-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function ApiDocs({ me }: { me?: Identity }) {
  const origin =
    typeof window !== "undefined" && window.location.origin
      ? window.location.origin
      : "https://your-outline-host";
  const apiBase = `${origin}/api/v1`;

  const [lang, setLang] = useState<LangTab>("curl");
  const [urlCopied, setUrlCopied] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentCopied, setAgentCopied] = useState(false);
  const [agentCopyFailed, setAgentCopyFailed] = useState(false);

  const agentSkill = useMemo(() => buildAgentSkillMarkdown(origin), [origin]);
  const agentLines = useMemo(() => agentSkill.split("\n").length, [agentSkill]);
  const agentWords = useMemo(
    () => agentSkill.trim().split(/\s+/).length,
    [agentSkill],
  );

  useEffect(() => {
    const prev = document.title;
    document.title = "API & AI Agent Docs · Outline";
    return () => {
      document.title = prev;
    };
  }, []);

  async function copyBaseUrl() {
    if (await copyText(apiBase)) {
      setUrlCopied(true);
      window.setTimeout(() => setUrlCopied(false), 2000);
    }
  }

  async function copyAgentContext() {
    const ok = await copyText(agentSkill);
    if (ok) {
      setAgentCopied(true);
      setAgentCopyFailed(false);
      window.setTimeout(() => setAgentCopied(false), 2500);
    } else {
      setAgentCopyFailed(true);
    }
  }

  function downloadAgentSkill() {
    const blob = new Blob([agentSkill], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "outline-cms-api-SKILL.md";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const workspaceHref = me?.workspaces[0] ? `/w/${me.workspaces[0].id}` : "/";

  const quickstartSnippets: Record<LangTab, { title: string; code: string }> = {
    curl: {
      title: "cURL — Discover workspace, read snapshot & create a hierarchy",
      code: `# 1. Discover accessible workspaces and key scope
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \\
  "${apiBase}/me"

# 2. Read active tree (or narrow to one branch with ?root=<ITEM_ID>)
curl -sS -H "Authorization: Bearer $CMS_API_KEY" \\
  "${apiBase}/workspaces/$WORKSPACE_ID/snapshot"

# 3. Create a parent + child atomically in one transaction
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
        "data": { "parentId": null, "body": "Blog Posts", "dateValue": "2026-12-23" }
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
          "body": "Hello from the API\\n\\nPublished directly from our automation pipeline."
        }
      }
    ]
  }'`,
    },
    ts: {
      title: "TypeScript / Node 24 — Minimal typed Outline CMS client",
      code: `const API_BASE = "${apiBase}";
const API_KEY = process.env.CMS_API_KEY!;

async function cms<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(\`\${API_BASE}\${path}\`, {
    ...init,
    headers: {
      Authorization: \`Bearer \${API_KEY}\`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!res.ok) throw new Error(\`CMS \${res.status}: \${await res.text()}\`);
  return res.json() as Promise<T>;
}

// 1. Discover workspace and read snapshot (supports ETag / If-None-Match)
const me = await cms<{ workspaces: { id: string; name: string }[] }>("/me");
const workspaceId = me.workspaces[0].id;
const snapshot = await cms<{ revision: string; items: { id: string; parentId: string | null; body: string; version: string }[] }>(
  \`/workspaces/\${workspaceId}/snapshot\`,
);

// 2. Create a new note under the workspace root (or under a parentId)
const itemId = crypto.randomUUID();
const ack = await cms(\`/workspaces/\${workspaceId}/commands\`, {
  method: "POST",
  body: JSON.stringify({
    op: "create",
    mutationId: crypto.randomUUID(),
    itemId,
    baseVersion: "0",
    data: {
      parentId: null,
      body: "Weekly release notes\\n\\nShipped API documentation and batch helpers.",
      dateValue: "2026-12-23",
    },
  }),
});`,
    },
    python: {
      title:
        "Python 3 (standard library) — Read & batch-write with zero dependencies",
      code: `import json, os, urllib.request, uuid

API_BASE = "${apiBase}"
API_KEY = os.environ["CMS_API_KEY"]

def cms(method: str, path: str, payload=None):
    headers = {"Authorization": f"Bearer {API_KEY}"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{API_BASE}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8"))

me = cms("GET", "/me")
w = me["workspaces"][0]["id"]
snap = cms("GET", f"/workspaces/{w}/snapshot")

parent_id = str(uuid.uuid4())
child_id = str(uuid.uuid4())
ack = cms("POST", f"/workspaces/{w}/commands/batch", {
    "batchId": str(uuid.uuid4()),
    "commands": [
        {
            "op": "create",
            "mutationId": str(uuid.uuid4()),
            "itemId": parent_id,
            "baseVersion": "0",
            "data": {"parentId": None, "body": "Research notes", "dateValue": "2026-12-23"},
        },
        {
            "op": "create",
            "mutationId": str(uuid.uuid4()),
            "itemId": child_id,
            "baseVersion": "0",
            "data": {"parentId": parent_id, "body": "First finding\\n\\nVerified via API."},
        },
    ],
})`,
    },
  };

  const updateAndCacheSnippet = `# Conditional GET with ETag (great for website builds & polling)
curl -sS -i -H "Authorization: Bearer $CMS_API_KEY" \\
  -H 'If-None-Match: "w:<workspaceId>:r:22:editor"' \\
  "${apiBase}/workspaces/$WORKSPACE_ID/snapshot"
# -> HTTP 304 Not Modified when unchanged

# Replace text on an existing item (pass its current version as baseVersion)
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/commands" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "op": "setText",
    "mutationId": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    "itemId": "10000000-0000-4000-8000-000000000002",
    "baseVersion": "1",
    "data": { "body": "Updated title\\n\\nUpdated body content." }
  }'

# Upload an attachment (file-first creation uses baseVersion=0 + parentId=root or UUID)
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/items/$NEW_ITEM_ID/attachments" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -F "file=@./cover.png" \\
  -F "mutationId=$(uuidgen)" \\
  -F "baseVersion=0" \\
  -F "parentId=root"`;

  return (
    <div className="docs-shell">
      <header className="docs-header">
        <a className="brand docs-brand-link" href={workspaceHref}>
          ✳ Outline
        </a>
        <span className="key-badge">API v1 Docs</span>
        <nav className="docs-nav" aria-label="Documentation sections">
          <a href="#quickstart">Quickstart</a>
          <a href="#data-model">Data model</a>
          <a href="#endpoints">Endpoints</a>
          <a href="#commands">Commands</a>
          <a href="#ai-agent-context">AI Agent Skill</a>
        </nav>
        <span className="spacer" />
        <div className="docs-header-actions">
          {me ? (
            <a className="docs-nav-btn primary" href={workspaceHref}>
              Back to workspace
            </a>
          ) : (
            <>
              <a className="docs-nav-btn" href="/">
                Open Outline
              </a>
              <a className="docs-nav-btn primary" href="/login">
                Sign in
              </a>
            </>
          )}
        </div>
      </header>

      <main className="docs-main">
        <section className="docs-hero" aria-labelledby="docs-title">
          <small className="docs-eyebrow">
            HTTP API v1 · Bearer Authentication · Atomic Batch Writes
          </small>
          <h1 id="docs-title">Integrate Outline CMS</h1>
          <p className="docs-lead">
            Connect websites, automation scripts, and AI agents directly to your
            Outline workspaces. Authenticate with scoped Bearer keys, poll
            efficiently with <code>ETag</code> caching, scope agents to a single
            branch, and write whole hierarchies in one atomic request.
          </p>

          <div className="docs-origin-bar">
            <div>
              <small>Live API Base URL</small>
              <code className="docs-origin-value">{apiBase}</code>
            </div>
            <button
              type="button"
              className="docs-copy-btn"
              onClick={() => void copyBaseUrl()}
            >
              {urlCopied ? "Copied URL" : "Copy base URL"}
            </button>
          </div>

          <div className="docs-hero-callout">
            <div>
              <strong>Integrating an AI agent?</strong>
              <p>
                Copy the self-contained Markdown skill below ({agentLines}{" "}
                lines) straight into Claude, Codex, Gemini, or Cursor—pre-filled
                with this server’s URL, wire schemas, and exact command rules.
              </p>
            </div>
            <div className="docs-hero-callout-actions">
              <button
                type="button"
                className="primary"
                onClick={() => void copyAgentContext()}
              >
                {agentCopied ? "Copied AI context!" : "Copy AI agent context"}
              </button>
              <a
                className="docs-nav-btn"
                href="#ai-agent-context"
                onClick={() => setAgentOpen(true)}
              >
                View skill ↓
              </a>
            </div>
          </div>
        </section>

        <section className="docs-section" id="setup">
          <h2>1. Create a Scoped API Key</h2>
          <p>
            API keys authenticate with a single{" "}
            <code>Authorization: Bearer &lt;token&gt;</code> header—no cookies,
            no CSRF tokens, and no browser session required.
          </p>
          <div className="docs-grid-3">
            <div className="docs-card">
              <span className="docs-step">Step 1</span>
              <h3>Mint from Workspace</h3>
              <p>
                Sign in, open <strong>API keys</strong> in the workspace header,
                choose a name, and confirm your password to mint a key. Copy the
                one-time token immediately.
              </p>
            </div>
            <div className="docs-card">
              <span className="docs-step">Step 2</span>
              <h3>Scope &amp; Least Privilege</h3>
              <p>
                Pick <code>read</code> for website feeds or <code>write</code>{" "}
                for automations and agents. Limit keys to specific workspaces,
                or pin one branch (<code>cms_s1_...</code>) so an agent cannot
                see or touch anything outside that subtree.
              </p>
            </div>
            <div className="docs-card">
              <span className="docs-step">Step 3</span>
              <h3>Keep Keys Private</h3>
              <p>
                Store the token in an environment variable such as{" "}
                <code>CMS_API_KEY</code>. Never pass cookies or{" "}
                <code>X-CMS: 1</code> alongside an <code>Authorization</code>{" "}
                header—Bearer requests never fall back to cookies.
              </p>
            </div>
          </div>
        </section>

        <section className="docs-section" id="data-model">
          <h2>2. Data Model &amp; Content Conventions</h2>
          <p>
            Every node in Outline is a single flexible <code>Item</code>{" "}
            identified by a client-generated UUIDv4 and an optional{" "}
            <code>parentId</code>. Knowing these four conventions upfront avoids
            formatting surprises and <code>422</code> validation errors:
          </p>
          <div className="docs-grid-2">
            <div className="docs-card">
              <h3>First Line = Label (Plain Text)</h3>
              <p>
                Items do not have a separate <code>title</code> field. The
                outline sidebar uses the{" "}
                <strong>first non-blank line of body (up to 90 chars)</strong>.
                Preview renders <code>body</code> as plain text (not Markdown),
                so clean plain-text headings and <code>-</code> bullets look
                best.
              </p>
            </div>
            <div className="docs-card">
              <h3>Qualifying Content Rule</h3>
              <p>
                An item must hold at least one qualifying value on commit:
                non-empty <code>body</code>, a scalar/task field (
                <code>numberValue</code> including <code>&quot;0&quot;</code>,{" "}
                <code>dateValue</code>, <code>taskStatus</code>,{" "}
                <code>dueOn</code>), an outgoing link, or an active attachment.
                Children, backlinks, and sort modes do not count.
              </p>
            </div>
            <div className="docs-card">
              <h3>Strings for Versions &amp; Numbers</h3>
              <p>
                Send <code>baseVersion</code> (<code>&quot;0&quot;</code> on
                create), revisions, sort dates, byte sizes, and exact decimals (
                <code>&quot;19.95&quot;</code>) as <strong>JSON strings</strong>
                . Calendar dates use <code>YYYY-MM-DD</code> and timestamps use
                ISO UTC. Request bodies use strict schemas—extra keys return{" "}
                <code>422</code>.
              </p>
            </div>
            <div className="docs-card">
              <h3>Tree Ordering &amp; Idempotency</h3>
              <p>
                Snapshots return items in exact display preorder. Children
                inherit their nearest ancestor’s sort mode (note: a{" "}
                <code>manual-desc</code> workspace displays newest children
                first unless a container sets{" "}
                <code>childSort: &quot;manual&quot;</code>
                ). Retrying any command or batch with its original{" "}
                <code>mutationId</code>/<code>batchId</code> safely replays the
                stored receipt.
              </p>
            </div>
          </div>
        </section>

        <section className="docs-section" id="quickstart">
          <h2>3. Quickstart Examples</h2>
          <p>
            Start with <code>GET /api/v1/me</code> to discover your workspace ID
            and scope, read the active tree via <code>GET W/snapshot</code>, and
            submit single or atomic batch writes via{" "}
            <code>POST W/commands/batch</code>.
          </p>

          <div
            className="view-switch docs-lang-switch"
            role="tablist"
            aria-label="Code language"
          >
            {(
              [
                ["curl", "cURL"],
                ["ts", "TypeScript / Node"],
                ["python", "Python"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={lang === key}
                onClick={() => setLang(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <CodeBlock
            title={quickstartSnippets[lang].title}
            code={quickstartSnippets[lang].code}
          />

          <CodeBlock
            title="ETag caching (304), updates & multipart attachments"
            code={updateAndCacheSnippet}
          />
        </section>

        <section className="docs-section" id="endpoints">
          <h2>4. API-Key Endpoint Reference</h2>
          <p>
            In the table below, <code>W</code> stands for{" "}
            <code>/api/v1/workspaces/&#123;workspaceId&#125;</code>. Account and
            administration routes (<code>/api-keys*</code>,{" "}
            <code>/sessions*</code>, <code>/account*</code>,{" "}
            <code>POST /workspaces</code>, <code>W/members*</code>,{" "}
            <code>/transfers*</code>, <code>/guest*</code>) are browser
            session-only and return <code>403 session_required</code> for API
            keys.
          </p>
          <div className="docs-table-wrap">
            <table className="docs-table">
              <thead>
                <tr>
                  <th>Method</th>
                  <th>Endpoint</th>
                  <th>Scope</th>
                  <th>Purpose</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>/api/v1/me</code>
                  </td>
                  <td>
                    <code>read</code>
                  </td>
                  <td>
                    Current account, key <code>scope</code>, optional{" "}
                    <code>rootItemId</code>, and accessible workspaces
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>W/snapshot</code>
                  </td>
                  <td>
                    <code>read</code>
                  </td>
                  <td>
                    Complete active tree in sorted preorder. Optional{" "}
                    <code>?root=&#123;itemId&#125;</code> subtree; supports{" "}
                    <code>ETag</code> / <code>304</code>
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>W/items/&#123;id&#125;</code>
                  </td>
                  <td>
                    <code>read</code>
                  </td>
                  <td>
                    Single item with <code>outgoing</code> IDs,{" "}
                    <code>backlinks</code>, and <code>attachments</code> (pass{" "}
                    <code>?includeArchived=true</code> with a <code>write</code>{" "}
                    key)
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>
                      W/items/&#123;id&#125;/attachments/&#123;fileId&#125;
                    </code>
                  </td>
                  <td>
                    <code>read</code>
                  </td>
                  <td>
                    Private authenticated download of an active attachment
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method post">POST</span>
                  </td>
                  <td>
                    <code>W/commands</code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>
                    Execute one command atomically and return an{" "}
                    <code>Ack</code> receipt
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method post">POST</span>
                  </td>
                  <td>
                    <code>W/commands/batch</code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>
                    Execute <code>batchId</code> + 1–250 commands atomically in
                    one workspace transaction (max 2 MiB JSON, at most one
                    revision bump)
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>W/archived</code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>
                    Discover archived and ancestor-hidden items with{" "}
                    <code>canUnarchive</code> and <code>hiddenByAncestor</code>
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>W/receipts/&#123;mutationId&#125;</code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>
                    Re-fetch a committed single-command or <code>batchId</code>{" "}
                    receipt (same actor &amp; workspace)
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>W/items/&#123;id&#125;/history</code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>
                    Descending revision pages of 25 (
                    <code>?beforeVersion=</code>) with <code>apiKeyId</code> /{" "}
                    <code>apiKeyName</code> attribution
                  </td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method get">GET</span>
                  </td>
                  <td>
                    <code>
                      W/items/&#123;id&#125;/history/&#123;version&#125;
                    </code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>Full recorded item state and action details</td>
                </tr>
                <tr>
                  <td>
                    <span className="docs-method post">POST</span>
                  </td>
                  <td>
                    <code>W/items/&#123;id&#125;/attachments</code>
                  </td>
                  <td>
                    <code>write</code>
                  </td>
                  <td>
                    Multipart upload (JPEG, PNG, GIF, WebP, AVIF, PDF, UTF-8
                    TXT/MD/CSV; default 25 MiB max)
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="docs-section" id="commands">
          <h2>5. Commands, Errors &amp; Rate Limits</h2>
          <p>
            Every write to <code>POST W/commands</code> (or entry in{" "}
            <code>commands[]</code>) takes{" "}
            <code>&#123; op, mutationId, itemId, baseVersion, data &#125;</code>
            . Earlier commands in a batch are visible immediately to later
            commands in the same batch.
          </p>
          <div className="docs-table-wrap">
            <table className="docs-table">
              <thead>
                <tr>
                  <th>Operation</th>
                  <th>
                    Allowed <code>data</code> fields
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <code>create</code>
                  </td>
                  <td>
                    Required nullable <code>parentId</code>; optional{" "}
                    <code>body</code>, <code>targetId</code> (inline outgoing
                    link), <code>numberValue</code>, <code>dateValue</code>,{" "}
                    <code>taskStatus</code>, <code>dueOn</code>. Use{" "}
                    <code>baseVersion: &quot;0&quot;</code>.
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>setText</code>
                  </td>
                  <td>
                    <code>body</code> (complete replacement, up to 250,000
                    UTF-16 code units)
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>setFields</code>
                  </td>
                  <td>
                    Non-empty subset of <code>numberValue</code>,{" "}
                    <code>dateValue</code>, <code>taskStatus</code> (
                    <code>&quot;open&quot;</code> |{" "}
                    <code>&quot;done&quot;</code>
                    ), <code>dueOn</code>. Omit to keep, <code>null</code> to
                    clear.
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>move</code>
                  </td>
                  <td>
                    <code>parentId</code> (UUID or <code>null</code>), optional{" "}
                    <code>slot</code> (
                    <code>
                      &#123; mode: &quot;manual&quot;, afterId, beforeId &#125;
                    </code>{" "}
                    or <code>&#123; mode: &quot;name&quot; &#125;</code>)
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>setSort</code>
                  </td>
                  <td>
                    <code>mode</code> (<code>manual</code>, <code>created</code>
                    , <code>modified</code>, <code>name</code>,{" "}
                    <code>-desc</code> variants, or <code>null</code> to
                    inherit), optional <code>reset</code>
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>setRootSort</code>
                  </td>
                  <td>
                    <code>mode</code> and optional <code>reset</code> (use
                    workspace UUID as <code>itemId</code> and{" "}
                    <code>sortVersion</code> as <code>baseVersion</code>;
                    disallowed on subtree keys)
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>setLink</code>
                  </td>
                  <td>
                    <code>targetId</code> (active item UUID) and boolean{" "}
                    <code>present</code>
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>resolveLink</code>
                  </td>
                  <td>
                    <code>referenceId</code> and nullable <code>targetId</code>{" "}
                    (<code>null</code> removes an unresolved reference)
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>setArchived</code>
                  </td>
                  <td>
                    Boolean <code>archived</code> (pass <code>false</code>{" "}
                    against current version to restore)
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>restoreText</code>
                  </td>
                  <td>
                    <code>fromVersion</code> string from this item’s history
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>removeAttachment</code>
                  </td>
                  <td>
                    <code>attachmentId</code> owned by this item
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="docs-grid-2 docs-spaced">
            <div className="docs-card">
              <h3>Conflict &amp; Error Handling</h3>
              <ul className="docs-list">
                <li>
                  <code>401 invalid_token</code> — key revoked, expired, or
                  minted on another host.
                </li>
                <li>
                  <code>403 insufficient_scope</code> — read key writing, or
                  subtree key (<code>cms_s1_...</code>) crossing its boundary.
                </li>
                <li>
                  <code>409 stale_version</code> — response includes{" "}
                  <code>current</code> committed state; reconcile and retry with
                  a new <code>mutationId</code> and <code>current.version</code>
                  .
                </li>
                <li>
                  <code>422 invalid_request</code> /{" "}
                  <code>content_required</code> — check strict field names,
                  quoted string versions, and non-empty content.
                </li>
              </ul>
            </div>
            <div className="docs-card">
              <h3>Rate Limits &amp; Subtree Isolation</h3>
              <ul className="docs-list">
                <li>
                  <strong>Reads:</strong> 300 requests / minute per API key. Use{" "}
                  <code>If-None-Match</code> to check snapshots cleanly.
                </li>
                <li>
                  <strong>Writes:</strong> 60 requests / minute per API key (one{" "}
                  <code>/commands/batch</code> counts as a single write).
                </li>
                <li>
                  <strong>
                    Subtree keys (<code>cms_s1_...</code>):
                  </strong>{" "}
                  <code>GET W/snapshot</code> automatically scopes to{" "}
                  <code>rootItemId</code>, links outside the subtree are
                  filtered, and root-level sibling creation is blocked.
                </li>
              </ul>
            </div>
          </div>
        </section>

        <section
          className="docs-section docs-agent-card"
          id="ai-agent-context"
          aria-labelledby="ai-agent-heading"
        >
          <div className="docs-agent-head">
            <div>
              <span className="key-badge">Ready for AI Agents</span>
              <h2 id="ai-agent-heading">
                AI Agent Context &amp; Copyable Skill (Markdown)
              </h2>
              <p>
                A complete, self-contained Markdown specification and{" "}
                <code>SKILL.md</code> covering authentication, strict schemas,
                TypeScript wire types, batch workflows, conflict handling, and
                verification rules—pre-filled with <code>{origin}</code>.
              </p>
              <small className="docs-agent-meta">
                {agentLines} lines · ~{agentWords} words · Collapsed by default
              </small>
            </div>
            <div className="docs-agent-actions">
              <button
                type="button"
                className="primary"
                onClick={() => void copyAgentContext()}
              >
                {agentCopied ? "Copied!" : "Copy for AI agent"}
              </button>
              <button type="button" onClick={downloadAgentSkill}>
                Download SKILL.md
              </button>
              <button
                type="button"
                aria-expanded={agentOpen}
                aria-controls="agent-skill-panel"
                onClick={() => setAgentOpen((open) => !open)}
              >
                {agentOpen ? "Collapse markdown" : "Expand markdown"}
              </button>
            </div>
          </div>

          <div className="docs-agent-status" role="status" aria-live="polite">
            {agentCopied &&
              "Copied full AI agent Markdown context to your clipboard."}
            {agentCopyFailed &&
              "Clipboard access was blocked—expand the Markdown below and copy manually."}
          </div>

          {agentOpen && (
            <div className="docs-agent-panel" id="agent-skill-panel">
              <pre className="docs-pre docs-agent-pre">
                <code>{agentSkill}</code>
              </pre>
              <div className="docs-agent-footer">
                <button
                  type="button"
                  className="primary"
                  onClick={() => void copyAgentContext()}
                >
                  {agentCopied ? "Copied!" : "Copy for AI agent"}
                </button>
                <button type="button" onClick={() => setAgentOpen(false)}>
                  Collapse markdown
                </button>
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
