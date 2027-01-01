# Outline (CMS)

A personal and team CMS for notes, tasks, dates, amounts, cross-links, and files. There are no separate folder or category types: any item can hold content and have children, so parent items serve as folders, categories, and sections. Moving an item preserves its subtree, UUID, and links—so the same editor works for a receipt, a checklist, a knowledge base, or a project.

## Local setup

Use Node 24 and pnpm 10.28.1. Run these commands from the repository root on a new machine or once when upgrading an older checkout.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm env:sync
pnpm dev
```

**Everyday use** — Run `pnpm dev` and open [localhost:4380](http://localhost:4380). Sign in to the same account and workspace as [Railway dev](https://appsweb-dev-aa22e353.up.railway.app). Both hosts read and write **the same development database and attachments**. Sync saved changes and refresh when switching hosts. Guest data and offline drafts stay in their browser. Production has separate storage and credentials.

- `pnpm env:sync` uses `RAILWAY_API_TOKEN` from your shell or `~/.secrets.sh` to obtain the dev PostgreSQL proxy and S3 settings. It pins their nonsecret routing details in `CMS_DEV_TARGET`, generates a local session secret if needed and preserves other settings in `apps/web/.env` (mode 0600). Re-run after credential rotation or a change of targets. The worktree setup helper honors `.worktreeinclude`. Plain Git worktrees need their own sync.
- `pnpm env:check --dev` checks local configuration, schema and bucket connectivity. Use `pnpm env:check` for test prerequisites too. No local PostgreSQL server is needed for manual development.
- `pnpm dev` builds the shell and checks the schema without migrating. If a branch needs a new column, use `pnpm db:verify` in isolation or merge a compatible migration first. See [the release workflow](docs/operations.md#schema-changes-and-releases).
- The standalone server defaults to `0.0.0.0:4380`. Set `HOST=127.0.0.1` for loopback only. Managed local development uses port 5300 and its private Tailscale HTTPS route. Set `TAILSCALE_DEV_HOST` to the exact private hostname for same-origin writes. Restart after Tailscale connects.
- The offline service worker also runs in development. Rebuild after frontend changes and choose **Update now** or reopen all tabs.

## Start without an account

[Temporary editing](docs/temporary.md) stores guest notes, files, and links locally in your browser:

- Download a local ZIP backup anytime.
- Click **Sign up** in the banner (or **Create account** from the account menu or `/signup`) to provision a new **Personal** workspace and automatically merge your temporary edits into it.
- Click **Sign in** (`/login`) to choose a destination workspace or item and confirm the merge.
- Use **Forgot password?** on the sign-in screen for operator-verified SMS recovery.

## Views & editing

Use the workspace name in the header to switch workspaces. While online, type a new name and press **Enter** or click **Create** to open it. Use the adjacent view picker to switch between **Item** and **Preview**. In either picker, use the arrow keys to move, **Enter** to choose, and **Escape** to cancel.

Under **Details → Task**, choose **Open**, **Done**, or type a custom status such as **Waiting for feedback**. Saved choices stay available throughout the workspace even after the last item using them changes. Only **Done** completes a task. **No task** removes its status and due date.

The global outline sidebar (`<aside>`) stays visible on both **Item** and **Preview** views. On desktop, it is resizable by dragging the divider between the sidebar and main content (or using `←`/`→`/`Home` with the divider focused), opens expanded with compact indentation per level, and keeps ancestors visible during search. On mobile (`<= 730px`), it collapses by default into an expandable accordion header showing the active item's parent (or the workspace name when editing a root item).

- **Global outline sidebar:**
  - Top bar includes search, **+ New item**, **Drag to order** / **Done dragging**, **Sort workspace** / **Sort this branch**, **Parent branch**, **All items**, **Expand all**, **Collapse all**, and a compact **Shortcuts** popover.
  - Click an item once to select it (opening it in **Item** view, or scrolling to it in **Preview**); click a second time to edit its **first line** inline (auto-sizing to fit the full first line while leaving any remaining lines of the body untouched and saving automatically).
  - Every saved row has a **…** menu with **+ Child**, **+ Sibling**, **Move under…**, **Link to…**, **Sort children**, **Move … children into new item…**, **Focus branch**, **History**, **Backup branch**, **Restore under item**, and **Archive** (plus **Open item details** and **Open in new tab** on Preview). Actions that require a target selection or review (**Move under…**, **Link to…**, **Move children into new item…**, **History**, **Backup branch**, and **Restore under item**) open in a popup modal.
  - Keyboard shortcuts inside sidebar inline editors: `Enter` or `Esc` finishes editing (pasted line breaks flatten to spaces so only line 1 is edited); `Cmd/Ctrl+Enter` adds a sibling (or a child on a focused branch root); `Cmd/Ctrl+Shift+Enter` adds a child; `Alt+↑`/`Alt+↓` moves between rows. In Item and Preview editors, `Enter` inserts a newline.
- **Item (`/w/:workspace/i/:item`):** Minimal, spacious full editor for one item with a single **…** item-options button in the top-right header (using the same dropdown menu as the sidebar) and structured fields below (number, date, task/due date, attachments, children, links, backlinks). Legacy `/text` URLs normalize automatically to Item view.
- **Autosave, toasts & unsaved-changes protection:** Text and field edits autosave on a 2-second debounce after you pause typing (so rapid edits don't save mid-typing and brand-new blank drafts aren't saved until they have content; once an item exists, clearing its text or fields saves cleanly). Closing or reloading the tab while edits are still unsaved prompts for browser confirmation. Archiving a branch and sync/workspace errors surface as floating top toasts with a dismiss (`×`) button and automatic dismissal (5 s success, 10 s warning, 20 s error; pausing on hover/focus) without displacing the layout or locking the editor.
- **Preview (`/w/:workspace/preview`):** Compact view of the active workspace (or focused branch) with clickable links, backlinks, files, and a single **…** options menu per item. Click any item's text once to edit it in an unbounded auto-growing textarea (no height limit) with a floating **Save** button in the top-right corner to close editing. Both Item and Preview share the per-workspace active editor lease across tabs and devices: another tab or device opens read-only with a **Switch editing to this tab** button that refreshes the latest changes, enables editing immediately, and disables older tabs and devices when you return to them or try to save.

### Sorting & moving branches

In the outline sidebar, use the top sort button for the workspace default (or focused branch) and **… → Sort children** on any saved row (or in **Item** view) to override sort order for its children (`manual`, `created`, `modified`, or `name`, ascending or descending). Toggle **Drag to order** (which changes to **Done dragging** when active) to show checkboxes and six-dot drag handles—drag a handle to reorder or nest a branch (drop on the middle of a row to nest under it, or near the top/bottom edge to place before/after). Check multiple rows (`Shift+click` for a range) to drag several branches together or choose **Group into new item…** to wrap them under a new parent item. Use **… → Move … children into new item…** on any saved item (in the sidebar, **Preview**, or **Item** view) to create a new child item and move all active children inside it (submitted in one atomic batch for up to 249 children). See [Sorting and Moving Branches](docs/sorting.md).

### Offline editing

Wait for **Available offline** on a trusted browser before going offline. Text edits, new text items, moves (including multi-select moves and groupings), and links work offline (`Saved on this device` means queued locally). Keep the app open to sync when reconnecting, click **Sync**, and resolve conflicts before leaving. Attachments, scalar/task fields, history, and archive actions require connectivity. See [Operations](docs/operations.md#devices-and-offline-recovery).

### Backups & restore

Use **Backup & restore** in the header for a whole workspace, or **… → Backup branch** / **Restore under item** on any item for a single branch. Downloaded ZIPs include a self-contained offline `index.html` reading view. Restores always preview first and add independent copies without overwriting existing notes. See [Content Backups](docs/backups.md).

## API keys, interactive docs & account security

- **Interactive API & AI Agent docs (`/docs`, `/docs/api`, `/docs/skill.md`, `/llms.txt`):** Public web guide linked from the workspace header (**API docs**), `/login`, and the **API keys** modal. Shows the live server base URL, cURL / TypeScript / Python examples, and a one-click copyable/downloadable AI agent `SKILL.md`—also fetchable directly as raw Markdown at `GET /docs/skill.md` and indexed at `GET /llms.txt`.
- **API keys (workspace header → API keys):** Confirm your password to mint or rotate scoped Bearer tokens for AI agents and website backends:
  - `cms_k1_...` — workspace-level keys (`allWorkspaces` or explicit workspace allowlist)
  - `cms_s1_...` — subtree-scoped keys pinned to one `rootItemId`
  - Supports `read` or `write` scope, optional expiration, and client IP tracking.
- **Account (workspace header → Account):** Change your password (optionally revoking active API keys) and inspect or revoke active browser sessions on other devices.
- **Repository API docs:** Start with [API Quickstart](docs/api-quickstart.md) for runnable `curl` recipes, or [HTTP API v1 Reference](docs/api.md) for the complete specification.

## Architecture & verification

- `apps/web` serves the React shell, `/docs`, and HTTP API from one Node/Express process.
- `lib/core` owns schema validation, transactions, tree queries, ordering, portable codecs, history, and SQL migrations.

| Command          | What it checks                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `pnpm quick`     | Types, formatting, core tests and build. No database or browser required.                       |
| `pnpm db:verify` | Disposable clean installation, populated upgrade, rollback on failure and structural contracts. |
| `pnpm verify`    | Full checks including HTTP, database, backup/restore and Chromium tests.                        |

For full verification, install Chromium once with `pnpm --filter @cms/web exec playwright install chromium`. Put PostgreSQL 16+ tools on PATH (18 recommended, including matching `pg_dump` and `pg_restore`). Use a local test admin with database creation privileges. The default is `postgresql://127.0.0.1/postgres`. Override with a loopback-only `CMS_TEST_ADMIN_URL` without query parameters.

If no server is listening, the test commands start a private PostgreSQL cluster using `initdb` and `pg_ctl` and remove it on exit. To force this mode, unset `CMS_TEST_ADMIN_URL` and set `CMS_TEST_ISOLATED=1`. Tests create and drop disposable databases and use temporary file storage.

## Documentation

| Document                                             | Purpose                                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| [AGENTS.md](AGENTS.md)                               | Instructions for AI agents (content/API workflow and engineering invariants)     |
| [docs/api-quickstart.md](docs/api-quickstart.md)     | Practical API guide with `curl` examples for AI agents and scripts               |
| [docs/api.md](docs/api.md)                           | Complete HTTP API v1 reference (endpoints, commands, errors, auth, batch writes) |
| [docs/operations.md](docs/operations.md)             | Environments, Railway IaC, proxy/security config, backups, and migration notes   |
| [docs/sorting.md](docs/sorting.md)                   | Tree ordering modes, inheritance, single/multi-branch moves, and offline rules   |
| [docs/backups.md](docs/backups.md)                   | User-facing ZIP backup, restore, limits, and recovery guide                      |
| [docs/temporary.md](docs/temporary.md)               | Signed-out Temporary editing, signup auto-merge, and sign-in merge flows         |
| [docs/acceptance.md](docs/acceptance.md)             | Automated test coverage summary, local benchmarks, and known verification gaps   |
| [docs/portable-content.md](docs/portable-content.md) | Archived December 2026 design proposal (historical context and future ideas)     |
