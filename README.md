# Outline (CMS)

A personal and team CMS for notes, tasks, dates, amounts, cross-links, and files. There are no separate folder or category types: any item can hold content and have children, so parent items serve as folders, categories, and sections. Moving an item preserves its subtree, UUID, and links—so the same editor works for a receipt, a checklist, a knowledge base, or a project.

## Local setup

**Requirements:** Node 24 (`.nvmrc`), pnpm 10.28.1, a modern browser, and—for running `pnpm verify` integration tests locally—PostgreSQL 16+ (with matching `pg_dump`/`pg_restore` utilities; matching GitHub Actions' ephemeral Postgres container).

First-time setup on a new computer (or a fresh clone):

```sh
nvm use
pnpm install --frozen-lockfile
pnpm env:sync
pnpm env:check --dev
pnpm dev
```

- **Automatic Railway `dev` sync (`pnpm env:sync`):** Uses `RAILWAY_API_TOKEN` from your environment or `~/.secrets.sh` to populate `apps/web/.env` (mode `0600`) with Railway `dev`'s public TLS PostgreSQL URL (`DATABASE_PUBLIC_URL`, normalized automatically for `pg` TLS compatibility on `*.proxy.rlwy.net`) and all five Railway `dev` `files` S3 bucket variables (`BUCKET`, `ENDPOINT`, `REGION`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`), while preserving local settings (`PORT`, `HOST`, `TAILSCALE_DEV_HOST`, `TWILIO_*`) and generating a 32-byte local `SESSION_SECRET` if absent. `.worktreeinclude` also copies `/apps/web/.env` automatically into new git worktrees.
- **Manual `.env` setup (without `RAILWAY_API_TOKEN`):** Run `umask 077 && cp apps/web/.env.example apps/web/.env` and fill in Railway `dev`'s `DATABASE_PUBLIC_URL` (`$DB_CMS_DEV`), Railway `dev`'s five `files` S3 bucket variables, and a random 32+ character `SESSION_SECRET`. Local development fails closed if `DATABASE_URL` points to a local database (such as `cms_local`), a private `*.railway.internal` host, or lacks S3 bucket credentials—there is no local dev app database or `.storage` fallback.
- **Preflight check (`pnpm env:check`):** Verifies Node 24, `apps/web/.env` permissions and config, Railway `dev` PostgreSQL connectivity and `schema_migrations`, Railway `dev` S3 bucket access, plus (unless `--dev` is passed) local test PostgreSQL, matching `pg_dump`/`pg_restore` versions, and Playwright Chromium.
- **Standalone dev server (`pnpm dev`):** Listens on `0.0.0.0:4380` by default (`http://localhost:4380`). Set `HOST=127.0.0.1` to bind loopback only, or `TAILSCALE_DEV_HOST=<machine>.<tailnet>.ts.net` to allow same-origin HTTPS writes from that exact private Tailscale hostname (read at startup; restart if Tailscale connects later).
- **Managed local dev (`local-dev`):** When running through `~/git/local-dev`, CMS runs on port **`5300`** (`http://127.0.0.1:5300` and its Tailscale HTTPS route). Run HTTP dev servers only on trusted machines.
- **Schema safety:** `pnpm dev` builds the client shell and starts the server (`pnpm start`), checking config and `schema_migrations` before listening and exiting non-zero if required migrations are missing. It does **not** run `pnpm db:migrate` automatically so restarts and feature-branch previews cannot mutate the shared Railway `dev` schema unexpectedly—run `pnpm db:migrate` explicitly when applying pending migrations.
- Open [http://localhost:4380](http://localhost:4380) (or `:5300` under `local-dev`) to type immediately in **Temporary**, or sign in with an account in the shared Railway `dev` database (initial migration provisions `OWNER_USERNAME`, default `paul`, once when `OWNER_PASSWORD` is set; changing it later leaves the existing account unchanged).
- Development serves the same offline service worker as production. Rebuild after frontend edits and click **Update now** (or close and reopen all tabs) to activate the waiting shell.

## Start without an account

[Temporary editing](docs/temporary.md) stores guest notes, files, and links locally in your browser:

- Download a local ZIP backup anytime.
- Click **Create account** (`/signup`) to provision a new **Personal** workspace and automatically merge your temporary edits into it.
- Click **Sign in** (`/login`) to choose a destination workspace or item and confirm the merge.
- Use **Forgot password?** on the sign-in screen for operator-verified SMS recovery.

## Views & editing

The global outline sidebar (`<aside>`) stays visible on both **Item** and **Preview** views. It is resizable by dragging the divider between the sidebar and main content (or using `←`/`→`/`Home` with the divider focused), opens expanded with compact indentation per level, and keeps ancestors visible during search.

- **Global outline sidebar:**
  - Top bar includes search, **+ New item**, **Drag to order** / **Done dragging**, **Sort workspace** / **Sort this branch**, **Parent branch**, **All items**, **Expand all**, **Collapse all**, and a compact **Shortcuts** popover.
  - Click an item once to select it (opening it in **Item** view, or scrolling to it in **Preview**); click a second time to edit its **first line** inline (auto-sizing to fit the full first line while leaving any remaining lines of the body untouched and saving automatically).
  - Every saved row has a **…** menu with **+ Child**, **+ Sibling**, **Move under…**, **Link to…**, **Sort children**, **Move … children into new item…**, **Focus branch**, **History**, **Backup branch**, **Restore under item**, and **Archive** (plus **Open item details** and **Open in new tab** on Preview). Actions that require a target selection or review (**Move under…**, **Link to…**, **Move children into new item…**, **History**, **Backup branch**, and **Restore under item**) open in a popup modal.
  - Keyboard shortcuts inside sidebar inline editors: `Enter` or `Esc` finishes editing (pasted line breaks flatten to spaces so only line 1 is edited); `Cmd/Ctrl+Enter` adds a sibling (or a child on a focused branch root); `Cmd/Ctrl+Shift+Enter` adds a child; `Alt+↑`/`Alt+↓` moves between rows. In Item and Preview editors, `Enter` inserts a newline.
- **Item (`/w/:workspace/i/:item`):** Minimal, spacious full editor for one item with a single **…** item-options button in the top-right header (using the same dropdown menu as the sidebar) and structured fields below (number, date, task/due date, attachments, children, links, backlinks). Legacy `/text` URLs normalize automatically to Item view.
- **Autosave, toasts & unsaved-changes protection:** Text and field edits autosave on a 2-second debounce after you pause typing (so rapid edits don't save mid-typing and unchanged failed saves don't retry in a loop). Closing or reloading the tab while edits are still unsaved prompts for browser confirmation. Archiving a branch, clearing the last piece of content on an item, and sync/workspace errors surface as floating top toasts with a dismiss (`×`) button and automatic dismissal (5 s success, 10 s warning, 20 s error; pausing on hover/focus) without displacing the layout or locking the editor.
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

Run the full verification suite locally (requires Chromium installed once and a local PostgreSQL admin connection via `CMS_TEST_ADMIN_URL`, default `postgresql://127.0.0.1/postgres`, matching GitHub Actions' ephemeral `postgres:18` service container):

```sh
pnpm --filter @cms/web exec playwright install chromium
pnpm env:check
pnpm verify
```

Integration tests never touch the Railway `dev` database—they create and drop disposable local `cms_test_*` databases and temporary storage directories automatically.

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
