# Outline

A personal CMS for notes, tasks, dates, amounts, references and files. There are no separate folder or category types: any item can hold content and have children, so parent items serve as folders, categories and sections. Moving an item keeps its subtree, ID and links. The same editor works for a receipt, a checklist, a knowledge base and a project.

## Local setup

Use Node 24, pnpm 10.28.1, PostgreSQL 16+ with matching client utilities and a current browser. Run these commands in a fresh clone. Skip the database and environment creation steps when already configured.

```sh
pnpm install --frozen-lockfile
createdb -h localhost cms_local
umask 077
cp apps/web/.env.example apps/web/.env
```

In `apps/web/.env`, set the local database URL and generate separate random values for `SESSION_SECRET` (at least 32 characters) and `OWNER_PASSWORD` (at least 16). Use a password manager. The default development server listens on `0.0.0.0` port 4380; in local development, set `HOST=127.0.0.1` to bind loopback only, and `TAILSCALE_DEV_HOST=<machine>.<tailnet>.ts.net` (set automatically by `local-dev`) to allow same-origin HTTPS writes from that exact private Tailscale hostname (read at startup, so restart the server if Tailscale connects after launch). Local files go in the ignored `apps/web/.storage` directory. Only run the HTTP development server on a trusted machine.

```sh
pnpm dev
```

`pnpm dev` applies any pending local migrations (`pnpm db:migrate`), builds the client shell, and starts the server. `pnpm start` checks `schema_migrations` before listening and refuses to boot if required migrations have not been applied.

Open [localhost](http://localhost:4380) to type immediately in **Temporary**, or sign in as `paul` with the configured initial password. The migration provisions this account once. Changing its bootstrap value later leaves the existing account unchanged. Optional `pnpm db:seed` adds a three-level example to its local Personal workspace. Each invocation adds a new branch. Development builds and serves the same offline shell as production. Rebuild after source edits and choose **Update now** to activate a waiting service worker and reload open tabs (or close all old tabs and reopen).

## Start without an account

[Temporary editing](docs/temporary.md) keeps guest notes, files and relationships in this browser. Download a local backup, **Create account** to provision a new **Personal** workspace and automatically merge your temporary edits into it, or **Sign in** to choose a destination and confirm the merge. Open [sign in](http://localhost:4380/login) or [create account](http://localhost:4380/signup) to go directly to the authentication screen, including operator-verified **Forgot password?** recovery.

## Views

The outline opens expanded. Children indent one step per level, including in search results, which keep the ancestors of each match. Expand or collapse a single branch with its arrow, or use the controls above the tree. Scroll sideways for very deep branches.

- **Item** opens all fields for one item at `/w/:workspace/i/:item`.
- **Preview** shows the entire active workspace at `/w/:workspace/preview`. Each item appears once under its parent. Links and backlinks jump to other items in the preview. **Edit ↗** opens the item in another tab. Preview can stay open alongside an editor. Only one tab per workspace in this browser can edit at a time. Close that editor to let another take over.
- **Text tree** shows a textarea and **+ Child** at each level. Open `/w/:workspace/text` for everything, or select a branch in the outline to focus on it at `/w/:workspace/i/:item/text`. **Parent branch** moves up one level and **All items** returns to the full tree. Alt+↑ and Alt+↓ move between rows. Cmd/Ctrl+Enter adds a sibling, or a child for the root of a focused branch. Cmd/Ctrl+Shift+Enter always adds a child. Start typing before adding children to a new row. A dot marks a pending save.

Preview includes pending edits stored on this device. Revisit an editor to send them. Returning to Preview or choosing **Sync** refreshes the view. Files need a connection.

## Sorting and moving branches

In **Text tree**, use the sort button for the workspace and **…** on a row for its children. Choose manual, creation time, modification time or name. Drag the six dots to move a whole branch. The middle of a row nests it, and the edges place it before or after. Check multiple rows (Shift+click for a range) to drag several branches together or choose **Group into new item…** to wrap them under a new parent item. Use **… → Move children into new item…** on any saved row (or in the **Children** section of **Item** view) to create a new child item and move all of its existing children inside it. See [sorting and keyboard controls](docs/sorting.md).

## Editing

Choose **New item**, type, or supply another piece of content. A blank placeholder stays local. Enter inserts a newline. Use Cmd/Ctrl+Enter for a sibling, add Shift for a child. **Move under** changes containment. **Link to** adds an independent reference. Archive hides the entire branch and retains the most recent Undo across reloads. Restore copies only an earlier text value.

Wait for **Available offline** on a trusted browser before disconnecting. Text, moves, links and new text items work offline. **Saved on this device** means pending. Keep the app open to sync, use **Sync** after reconnecting and review conflicts before leaving. Files, scalar fields, task state, history and archive require connectivity. See [operations](docs/operations.md) for recovery and device limits.

## Backup & restore

Use **Backup & restore** in the header to select one workspace. Use **Backup** or **Restore** on an item for a branch backup or to add children there directly. Downloads include a readable offline index. Preview the incoming tree before adding independent copies. Check [content backups](docs/backups.md) for limits, archive handling and recovery.

## API keys and account security

- Use **API keys** in the workspace header (with password confirmation) to mint or rotate scoped Bearer tokens (`cms_k1_...` for workspace scope, `cms_s1_...` for single-branch `rootItemId` subtree scope) with `read` or `write` permission, client IP usage tracking, and optional expiration for AI agents and website backends.
- Use **Account** in the workspace header to change your password (with an option to revoke active API keys) and view or sign out active browser sessions on other devices.
- See [API](docs/api.md#api-keys-subtrees-batch-commands-and-archived-recovery) for `Authorization: Bearer` usage, `ETag` / `304` caching, `?root={itemId}` subtree snapshots, atomic multi-item writes (`POST W/commands/batch`), and archived-item discovery/recovery (`GET W/archived`).

## Design plans

[Portable backups, restore and guest capture](docs/portable-content.md) records the design history and future plans for signed-in editor handoff.

## Development

- `apps/web` serves the React outline and API from one Node process.
- `lib/core` owns command validation, domain transactions, tree queries, revision storage and migrations.
- [API](docs/api.md) describes requests and access rules. [Operations](docs/operations.md) covers deployment and restore. [Acceptance](docs/acceptance.md) records tests and limits. [AGENTS.md](AGENTS.md) covers engineering conventions.

Install Chromium once with `pnpm --filter @cms/web exec playwright install chromium`. Run `pnpm verify` for type checks, a production build and the regression suite. Integration tests create and drop unique local databases using `CMS_TEST_ADMIN_URL` (default `postgresql://localhost/postgres`). They use temporary storage and never need app credentials. PostgreSQL must allow local connections and database creation.
