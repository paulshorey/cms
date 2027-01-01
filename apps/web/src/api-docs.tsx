import { useEffect, useMemo, useState } from "react";
import { buildAgentSkillMarkdown } from "@cms/core/docs";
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

# Upload an attachment (file-first creation uses baseVersion=0 + parentId=root or UUID; use a fresh mutationId per distinct upload)
CREATE_UPLOAD_MUTATION_ID="$(uuidgen)"
curl -sS -X POST "${apiBase}/workspaces/$WORKSPACE_ID/items/$NEW_ITEM_ID/attachments" \\
  -H "Authorization: Bearer $CMS_API_KEY" \\
  -F "file=@./cover.png" \\
  -F "mutationId=$CREATE_UPLOAD_MUTATION_ID" \\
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
            <code>parentId</code>. There are no separate folder or category
            entities—parent items hold content and act as folders, categories,
            and sections. Knowing these four conventions upfront avoids
            formatting surprises and <code>422</code> validation errors:
          </p>
          <div className="docs-grid-2">
            <div className="docs-card">
              <h3>First Line = Label (Plain Text)</h3>
              <p>
                Items do not have a separate <code>title</code> field. The
                outline sidebar uses the{" "}
                <strong>first non-blank line of body (up to 90 chars)</strong>{" "}
                (textless items fall back to filename, scalar value, task, or
                link label). Preview renders <code>body</code> as plain text
                (not Markdown), so clean plain-text headings and <code>-</code>{" "}
                bullets look best.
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
                    <code>&quot;done&quot;</code> | custom label),{" "}
                    <code>dueOn</code>. Omit to keep, <code>null</code> to
                    clear. Workspace writers can register and assign a custom
                    status like <code>In review</code> in one write. Full
                    snapshots list custom choices in <code>taskStatuses</code>.
                    Subtree keys can only set built-ins or clear the status.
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
                      &#123; mode: &quot;manual&quot; | &quot;manual-desc&quot;,
                      afterId, beforeId &#125;
                    </code>{" "}
                    or <code>&#123; mode: &quot;name&quot; &#125;</code>;
                    same-parent auto reorder returns{" "}
                    <code>422 automatic_order</code>)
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
                  quoted string versions, and non-empty content on new items.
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
                verification rules—pre-filled with <code>{origin}</code>. Also
                served directly at{" "}
                <a href="/docs/skill.md">
                  <code>/docs/skill.md</code>
                </a>{" "}
                (and indexed at{" "}
                <a href="/llms.txt">
                  <code>/llms.txt</code>
                </a>
                ).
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
