# Outline (CMS)

A personal and team CMS for notes, tasks, dates, numbers, cross-links, and files. Every item can hold any combination of fields and have unlimited nested children. Moving an item preserves its entire subtree, UUID, and links—so the same outline works for a receipt, a checklist, a knowledge base, or a project.

## Local setup

**Requirements:** Node 24, pnpm 10.28.1, PostgreSQL 16+ (with matching `pg_dump`/`pg_restore` client tools), and a modern browser.

Skip database and `.env` creation if already configured:

```sh
pnpm install --frozen-lockfile
createdb -h localhost cms_local
umask 077
cp apps/web/.env.example apps/web/.env
```

Configure `apps/web/.env` with your local `DATABASE_URL` and separate random secrets for `SESSION_SECRET` (32+ chars) and `OWNER_PASSWORD` (16+ chars):

- **Standalone dev server (`pnpm dev`):** Listens on `0.0.0.0:4380` by default. Set `HOST=127.0.0.1` to bind loopback only, or `TAILSCALE_DEV_HOST=<machine>.<tailnet>.ts.net` to allow same-origin HTTPS writes from a private Tailscale hostname (read at startup; restart if Tailscale connects later).
- **Managed local dev (`local-dev`):** When running through `~/git/local-dev`, CMS runs on port **`5300`** (`http://127.0.0.1:5300` and its Tailscale HTTPS route).
- Local uploads are stored in the git-ignored `apps/web/.storage` directory. Run HTTP dev servers only on trusted machines.

Start the app:

```sh
pnpm dev
```

- `pnpm dev` applies pending migrations (`pnpm db:migrate`), builds the client shell, and starts the server.
- `pnpm start` checks `schema_migrations` at boot and exits non-zero if required migrations are missing.
- Open [http://localhost:4380](http://localhost:4380) (or `:5300` under `local-dev`) to start typing immediately in **Temporary**, or sign in as `paul` with the initial `OWNER_PASSWORD` (provisioned once during the first migration).
- Optional: run `pnpm db:seed` to add a three-level example branch to `paul`'s Personal workspace.
- Because development serves the same offline service worker as production, rebuild after frontend changes and click **Update now** (or close and reopen all tabs) to activate the new shell.

## Start without an account

[Temporary editing](docs/temporary.md) stores guest notes, files, and links locally in your browser:

- Download a local ZIP backup anytime.
- Click **Create account** (`/signup`) to create a new **Personal** workspace and automatically merge your temporary edits into it.
- Click **Sign in** (`/login`) to choose a destination workspace or folder and confirm the merge.
- Use **Forgot password?** on the sign-in screen for operator-verified SMS recovery.

## Views & editing

The outline opens expanded with one indent per nesting level (search results keep matching items' ancestors visible).

- **Item (`/w/:workspace/i/:item`):** Full editor for one item (text, number, date, task/due date, links, attachments, history).
- **Preview (`/w/:workspace/preview`):** Read-only view of the entire active workspace with clickable links, backlinks, and **Edit ↗** buttons. Safe to keep open alongside an editor; only one tab per workspace can edit at a time.
- **Text tree (`/w/:workspace/text` or `/w/:workspace/i/:item/text`):** Fast outline editor with a textarea and **+ Child** at every level.
  - `Enter` inserts a newline; `Cmd/Ctrl+Enter` adds a sibling (or a child on a focused branch root); `Cmd/Ctrl+Shift+Enter` always adds a child.
  - `Alt+↑` / `Alt+↓` moves between rows.
  - A blank placeholder stays local until you add text, a scalar/task, an outgoing link, or a file. A dot indicates a pending save.

### Sorting & moving branches

In **Text tree**, use the top sort button for the workspace default and **…** on any saved row to override sort order for its children (`manual`, `created`, `modified`, or `name`, ascending or descending). Drag the six-dot handle to reorder or nest branches—drop on the middle of a row to nest under it, or near the top/bottom edge to place before/after. See [Sorting and Moving Branches](docs/sorting.md).

### Offline editing

Wait for **Available offline** on a trusted browser before going offline. Text edits, new text items, moves, and links work offline (`Saved on this device` means queued locally). Keep the app open to sync when reconnecting, click **Sync**, and resolve any conflicts before leaving. Attachments, scalar/task fields, history, and archive actions require a connection. See [Operations](docs/operations.md#devices-and-offline-recovery).

### Backups & restore

Use **Backup & restore** in the header for a whole workspace, or **Backup** / **Restore** on any item for a single branch. Downloaded ZIPs include a self-contained offline `index.html` reading view. Restores always preview first and add independent copies without overwriting existing notes. See [Content Backups](docs/backups.md).

## API keys & account security

- **API keys (workspace header → API keys):** Confirm your password to mint or rotate scoped Bearer tokens for AI agents and backend scripts:
  - `cms_k1_...` — workspace-level keys (`allWorkspaces` or explicit workspace allowlist)
  - `cms_s1_...` — subtree-scoped keys pinned to one `rootItemId`
  - Supports `read` or `write` scope, optional expiration, and client IP tracking.
- **Account (workspace header → Account):** Change your password (optionally revoking active API keys) and inspect or revoke active browser sessions on other devices.
- **Automated usage:** Start with [API Quickstart](docs/api-quickstart.md) for runnable `curl` recipes, or [HTTP API v1 Reference](docs/api.md) for the complete specification.

## Architecture & verification

- `apps/web` serves the React shell and HTTP API from one Node/Express process.
- `lib/core` owns schema validation, transactions, tree queries, ordering, portable codecs, history, and SQL migrations.

Run the full verification suite locally (requires Chromium installed once and a local PostgreSQL admin connection via `CMS_TEST_ADMIN_URL`, default `postgresql://localhost/postgres`):

```sh
pnpm --filter @cms/web exec playwright install chromium
pnpm verify
```

Integration tests create and drop disposable local databases and temporary storage directories automatically.

## Documentation

| Document                                             | Purpose                                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| [AGENTS.md](AGENTS.md)                               | Instructions for AI agents (content/API workflow and engineering invariants)     |
| [docs/api-quickstart.md](docs/api-quickstart.md)     | Practical API guide with `curl` examples for AI agents and scripts               |
| [docs/api.md](docs/api.md)                           | Complete HTTP API v1 reference (endpoints, commands, errors, auth, batch writes) |
| [docs/operations.md](docs/operations.md)             | Environments, Railway IaC, proxy/security config, backups, and migration notes   |
| [docs/sorting.md](docs/sorting.md)                   | Tree ordering modes, inheritance, drag/keyboard movement, and offline rules      |
| [docs/backups.md](docs/backups.md)                   | User-facing ZIP backup, restore, limits, and recovery guide                      |
| [docs/temporary.md](docs/temporary.md)               | Signed-out Temporary editing, signup auto-merge, and sign-in merge flows         |
| [docs/acceptance.md](docs/acceptance.md)             | Automated test coverage summary, local benchmarks, and known verification gaps   |
| [docs/portable-content.md](docs/portable-content.md) | Archived December 2026 design proposal (historical context and future ideas)     |
