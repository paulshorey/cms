# Working in CMS

Created for both **content/API agents** and **codebase contributors**. Pick the track that matches your task.

---

## Track 1: Reading or editing CMS content via API

If your task is researching, reading, organizing, or posting notes in the CMS (not changing code):

1. Read **[API Quickstart](docs/api-quickstart.md)** — it has the base URLs, auth setup (`CMS_API_KEY` from `~/.secrets.sh`), copy-pasteable `curl` recipes, and response shapes.
2. You do **not** need to install dependencies, build the app, run migrations, or run Playwright.
3. Follow the CMS content rules in [API Quickstart](docs/api-quickstart.md#2-content-conventions):
   - There is no separate `title` field: the **first line of `body` (up to 90 characters)** becomes the item's outline label.
   - The UI renders `body` as **plain text**, not Markdown.
   - Prefer **`POST W/commands/batch`** to create hierarchies atomically in one transaction.
   - Always check existing items before creating parent nodes, and verify writes by reading back the live snapshot.

---

## Track 2: Developing this codebase

Start with [README](README.md), [API Reference](docs/api.md), and [Operations](docs/operations.md).

### Repo workflow

- Independent `pnpm` workspace (`Node 24`, `pnpm 10.28.1`). Keep `Notes` credentials, services, code, and databases completely separate.
- Check `git status` and open PRs first. Use a task worktree from the current `main` tip, keep unrelated work intact, and open a ready PR stating what was verified and any known limitations.
- Promote all of reviewed `main` to `prod` by PR.

### Where changes belong

- **`apps/`** — Deployable entry points. Today this is only `apps/web`, where Express serves both the built React shell and the versioned HTTP API (`/api/v1`). The plain `<textarea>` editor is replaceable; keep durable edits in the sync layer when adding a richer editor.
- **`lib/*`** — Reusable workspace packages with their own manifest, TypeScript config, and workspace dependencies. Never import a sibling checkout by path.
  - Browser code imports only pure entry points: `@cms/core/model` and `@cms/core/portable`.
  - Server code imports domain logic, SQL, locking, and history from `@cms/core`.
- **`docs/`** — Documentation. Update API docs, recovery behavior, deployment config, and acceptance evidence alongside code changes.
- Update root `turbo.json` tasks and `.railway/railway.ts` watch paths whenever adding a package.

### Core invariants

- **Items & content rule:** Every item has one UUID and an optional `parentId`. All fields (text, number, date, task, links, attachments) coexist on the same item. A blank entry stays a local placeholder; save only when at least one qualifying value exists (non-empty text, scalar/task field including `0`, outgoing/unresolved link, or active attachment). Children and backlinks never count as content. First-file saves create and attach atomically.
- **Locking & transactions:** Acquire the workspace lock first. Inside the transaction, recheck membership and live credentials, compare any existing receipt, check visibility and `baseVersion`, then commit item changes, item version, workspace revision, history, and receipt together. Membership changes use the same lock. Keep object-storage I/O outside database transactions. Never trust an account ID or role sent in an item payload.
- **Hierarchy & types:** Use `active_ids` for inherited archive visibility—never flag descendants on archive. Validate moves by walking upward under the lock with cycle protection. Link targets and children keep independent versions. Keep bigint versions, revision counters, sort keys, byte sizes, and exact decimals as **strings**, calendar days as `YYYY-MM-DD`, and timestamps as ISO UTC.
- **Migrations:** `lib/core/migrations/` files are checksum-tracked. Append numbered forward migrations and document rollback behavior. Never edit an applied migration, reset a live schema, seed a deployed environment, or run integration tests against a deployed database.
- **Offline client & privacy:** Preserve queued intentions and original `baseVersion` values across reloads and upgrades; avoid destructive IndexedDB resets. A server acknowledgement may advance dependent writes, but a refresh must never silently rebase them. Never cache private API responses in the service worker. Never log user text, passwords, cookies, credentialed URLs, or file bytes.
- **Secrets & infrastructure:** Keep independent secrets per environment and keep real values out of Git, chat, and CI logs. Use project migrations, the `database-query` skill for deployed DB inspection, and `railway-iac` for Railway changes. Inspect both `dev` and `prod` plans and verify each affected release's commit SHA and `GET /api/health`.

### Tree ordering

Read [Sorting](docs/sorting.md) before changing order or drag/move logic.

- Resolve inherited child sort policies iteratively with the shared `@cms/core` order module.
- Keep exact `sortDate` values as strings.
- Commit parent changes and manual slots together under the workspace lock, verifying both anchors.
- Keep signed-in, guest, offline projection, and portable backup order identical.
- A sort policy never counts as qualifying item content.

### Portable backups & temporary editing

Read [Content Backups](docs/backups.md), [Temporary Editing](docs/temporary.md), and [Portable Transfer Lifecycle](docs/operations.md#portable-transfer-lifecycle) before changing backups, authentication, local persistence, or guest merge.

- One workspace or one branch per ZIP. Keep path and offline reading-view (`index.html`) generation in the shared layout module.
- Both ZIP imports and guest device captures feed a validated forest plus server-reserved files into `prepareSource`, planning, and atomic commit.
- Preserve account isolation, browser-only capture before confirmation, the local revision check, one successful claim per guest secret, and receipt recovery. Keep the signed-in offline queue separate from guest storage.
- Never log a guest secret or include it in a backup. Never accept storage keys, actor IDs, grants, or live item IDs from a portable document.
- Whenever adding a new item field, update the portable contract, export, offline view, selection, validation, import, history, last-content checks, and round-trip tests—and keep v1 test fixtures readable.

### Verification before handoff

Requirements: Node 24, pnpm 10.28.1, and a local PostgreSQL admin connection that can create temporary databases (`CMS_TEST_ADMIN_URL`, default `postgresql://localhost/postgres`).

```sh
pnpm install --frozen-lockfile
pnpm --filter @cms/web exec playwright install chromium
pnpm verify
git diff --check
```

- Browser tests run against the production build—rebuild after editing the frontend shell.
- To run the HTTP domain suite alone: `pnpm --filter @cms/web exec node --import tsx --test tests/domain.test.ts`.
- Report exactly which checks you ran, and see [Acceptance Evidence](docs/acceptance.md) for known testing gaps.
