# Working in CMS

Choose the track that matches your task.

## Track 1: Reading or editing CMS content (API or browser QA)

If you are reading, organizing, or writing CMS notes—or troubleshooting the UI as a user—rather than changing code:

1. Read **[API Quickstart](docs/api-quickstart.md)** for base URLs, Bearer auth (`$CMS_API_URL` and `$CMS_API_KEY`), copy-paste `curl` recipes, and response shapes. Any running server also exposes live interactive docs at `/docs`, raw agent skill Markdown at `GET /docs/skill.md`, and an index at `GET /llms.txt`.
2. For browser UI testing against a shared test account, use `$CMS_TEST_USERNAME` and `$CMS_TEST_PASSWORD` (at `$CMS_TEST_URL`, falling back to `$CMS_API_URL`) rather than hardcoding credentials. On local dev machines that store env vars in `~/.secrets.sh`, load them under `bash --noprofile --norc` and never print API keys or production secrets.
3. Skip dependency installs, builds, migrations, and Playwright tests.
4. Follow the content conventions:
   - **No separate folders or categories:** Every item can hold content and have children, so parent items act as folders, categories, and sections.
   - **First line = label:** There is no separate `title` field; the first non-blank line of `body` (up to 90 characters) becomes the outline label.
   - **Plain text, not Markdown:** The editor and Preview render `body` as plain text (`white-space: pre-wrap`).
   - **String types:** Send `baseVersion` (`"0"` on create), revisions, sort keys/dates, byte sizes, and exact decimals as strings.
   - **Batch & verify:** Prefer `POST W/commands/batch` for atomic hierarchies, inspect existing items before creating parent containers, and read back the live snapshot to verify writes.

## Track 2: Developing this codebase

Start with [README](README.md), [API Reference](docs/api.md), and [Operations](docs/operations.md).

### Repo workflow

- Independent `pnpm` workspace (`Node 24`, `pnpm 10.28.1`). Keep `Notes` credentials, services, code, and databases separate.
- Check `git status` and open PRs first. Use a task worktree from the current `main` tip, keep unrelated work intact, and open a ready PR stating verification and limitations. Promote all of reviewed `main` to `prod` by PR.

### Where changes belong

- **`apps/`** — Deployable entry points. Today this is only `apps/web`, where Express serves the built React shell, same-origin session, `/docs` (plus raw `/docs/skill.md` and `/llms.txt`), and `/api/v1`. The plain `<textarea>` is replaceable; keep durable edits in the sync layer when adding a richer editor.
- **`lib/*`** — Reusable workspace packages with their own manifest, TypeScript config, and workspace dependencies. Browser code imports only pure entry points (`@cms/core/model`, `@cms/core/order`, `@cms/core/layout`, `@cms/core/portable`, `@cms/core/docs`). Server code imports domain logic, SQL, locking, and history from `@cms/core`. Never import a sibling checkout by path.
- **`docs/`** — Documentation. Update API examples (`docs/api.md`, `docs/api-quickstart.md`, `lib/core/src/docs.ts`, and `apps/web/src/api-docs.tsx`), recovery behavior, deployed configuration, and `docs/acceptance.md` alongside code changes. `lib/core/src/docs.test.ts` checks Markdown links/anchors and validates documented JSON commands against live Zod schemas, and `pnpm check` enforces `prettier --check .`.
- Update root `turbo.json` tasks and `.railway/railway.ts` watch paths when adding packages.

### Core invariants

- **Items & content rule:** One UUID and optional `parentId` per item. There are no separate folder or category entities: parent items act as folders, categories, and sections while holding normal item content. Fields coexist. A blank entry stays a local placeholder; creating a new item requires non-empty text, a scalar/task field (`0` counts), an outgoing/unresolved link, or an active attachment (children, backlinks, and sort policies never qualify on creation). Once an item already exists, clearing its text, fields, links, or attachments is allowed and saves cleanly. First-file saves create and attach atomically.
- **Locking & transactions:** Acquire the workspace lock first. Recheck membership and live credentials, compare any existing receipt, check visibility and `baseVersion`, then commit item changes, source version, workspace revision, history, and receipt together. Membership changes use the same lock. Keep object-storage I/O outside transactions. Never accept an account ID or role from an item payload.
- **Hierarchy & types:** Use `active_ids` for inherited archive visibility—never flag descendants on archive. Validate moves by walking upward under the lock with cycle protection. Link targets and children keep independent versions. Keep bigint versions, revision counters, sort keys/dates, byte sizes, and exact decimals as strings, calendar days as `YYYY-MM-DD`, and timestamps as ISO UTC.
- **Migrations:** `lib/core/migrations/` is checksum-tracked. Append a numbered forward migration and document rollback. Never modify an applied migration, reset a live schema, seed a deployment, or run integration tests against a deployed database.
- **Offline client & privacy:** Keep queued intentions and original `baseVersion` values across restarts and upgrades; avoid destructive IndexedDB resets. An acknowledgement can advance dependent writes; a refresh must never silently rebase them. Never cache private responses in the service worker. Never write user text, passwords, cookies, credentialed URLs, or file bytes into diagnostics.
- **Secrets & infrastructure:** Maintain independent secrets per environment and keep real values out of Git, chat, and CI logs. Use project migrations, `database-query` for deployed DB inspection, and `railway-iac` for Railway changes. Inspect both `dev` and `prod` plans and verify each affected release's commit SHA and `GET /api/health`.

### Tree ordering

Read [Sorting](docs/sorting.md). Resolve inherited child policies iteratively with the shared order module. Keep exact sort dates as strings. Commit the parent and manual slot together under the workspace lock, verifying both anchors. Multi-item moves and wrapping children into a new parent item normalize nested selections to top-level roots and submit via `POST W/commands/batch` (atomic per request up to `MAX_BATCH_COMMANDS` = 250 commands, i.e., up to 250 moves or 249 wrapped children; larger signed-in operations split across sequential requests, while guest mode persists the full operation locally). Keep signed-in, guest, offline projection, and portable order consistent. A sort policy never counts as content.

### Portable backups & temporary editing

Read [Content Backups](docs/backups.md), [Temporary Editing](docs/temporary.md), and [Portable Transfer Lifecycle](docs/operations.md#portable-transfer-lifecycle) before changing backups, authentication, local persistence, or guest merge. One workspace or one branch per ZIP; keep path and `index.html` layout generation in the shared layout module. Both ZIP imports and guest captures feed a validated forest plus server-reserved files into `prepareSource`, planning, and atomic commit. Preserve account isolation, browser-only capture before confirmation, the local revision check, one successful claim per guest secret, and receipt recovery. Keep the signed-in offline queue separate. Never log a guest secret or include it in a backup, and never accept storage keys, actor IDs, grants, or live item IDs from a portable document. For each new field, update the contract, export, offline presentation, selection, validation, import, history, creation content checks, and round-trip tests while keeping v1 fixtures readable.

### Verification before handoff

Use `pnpm env:sync` once for a new or stale local checkout, then `pnpm env:check --dev`. Local `pnpm dev` uses the shared Railway dev database and files bucket. Never migrate shared dev just to run a feature branch. Use `pnpm quick` for database-free checks and `pnpm db:verify` for a disposable upgrade. Read [Schema changes and releases](docs/operations.md#schema-changes-and-releases) before changing migrations. Full verification uses Node 24, pnpm 10.28.1, Chromium and PostgreSQL 16+ tools. With no configured loopback admin or running server, the test wrapper creates a temporary cluster.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm --filter @cms/web exec playwright install chromium
pnpm env:check
pnpm verify
git diff --check
```

Browser tests run against the production build—rebuild after changing the shell. Run the HTTP domain suite alone with `pnpm --filter @cms/web exec node --import tsx --test tests/domain.test.ts`. State exactly which checks ran, and see [Acceptance Evidence](docs/acceptance.md) for gaps.
