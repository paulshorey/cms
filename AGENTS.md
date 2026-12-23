# Working in CMS

Start with [README](README.md), [API](docs/api.md) and [operations](docs/operations.md). This is an independent pnpm workspace. Keep Notes credentials, services, code and databases separate. Check status and open PRs. Use a task worktree from the current main tip, keep unrelated work intact and open a ready PR with verification and limitations. Promote all of reviewed main to prod by PR.

## Where changes belong

- Keep deployable entry points in `apps/`. The only app today is `apps/web`. Express serves the built React shell, same-origin session and versioned API. The plain textarea is replaceable. Keep durable edits in the sync layer when integrating a richer editor.
- Place reusable packages in `lib/*` with a manifest, TypeScript config and workspace dependencies. Browser code imports the pure `@cms/core/model` and `@cms/core/portable` entry points. Server code imports the domain from `@cms/core`. SQL, locking and history belong in that package. Never import a sibling checkout by path.
- Put documentation in `docs/`. Update API examples, recovery behavior, deployed configuration and acceptance evidence with the code. Maintain root Turbo tasks and Railway watch paths when adding packages.

## Invariants

- One UUID and optional parent per item. There are no separate folder or category entities: parent items act as folders, categories and sections while holding normal item content. Fields coexist. A blank entry is a local placeholder. Save only when text, a scalar or task, an outgoing link or an active attachment exists. Zero counts. Neither children nor backlinks count. First-file saves create and attach atomically.
- Lock the workspace first. Recheck membership, compare the existing receipt, check visibility and base version, then commit changes, source version, workspace revision, history and receipt together. Membership changes use the same lock. Keep storage I/O outside transactions. Never accept account or role from an item payload.
- Use `active_ids` for inherited archive visibility. Never flag descendants on archive. For moves walk upward with cycle protection under the lock. Link targets and children keep independent versions. Keep bigint versions and decimals as strings, days as ISO dates.
- Migrations in `lib/core/migrations` are checksum tracked. Append a numbered forward migration and document rollback. Never modify an applied migration, reset a live schema, seed a deployment or run integration tests against a deployed database.
- Keep queued intentions and original versions across restarts and upgrades. Avoid destructive IndexedDB resets. An acknowledgement can advance dependent writes. A refresh must never rebase them silently. Do not cache private responses in the service worker. Never write user text, passwords, cookies, URLs with credentials or file bytes into diagnostics.
- Maintain independent secrets per environment. Keep all real values out of Git, chat and CI logs. Use project migrations, the database-query skill for deployed database operations, and railway-iac for project changes. Inspect both environment plans and verify each affected release, its commit and public health endpoint.

## Tree ordering

Read [sorting](docs/sorting.md). Resolve inherited child policies iteratively with the shared order module. Keep exact sort dates as strings. Commit the parent and manual slot together under the workspace lock, verifying both anchors. Multi-item moves and wrapping children into a new parent item normalize nested selections to top-level roots and commit atomically through `POST W/commands/batch` (and atomically in guest mode). Keep signed-in, guest, offline projection and portable order consistent. A sort policy never counts as content.

## Portable content

Read [content backups](docs/backups.md) and [transfer recovery](docs/operations.md#portable-transfer-lifecycle). The app supports one workspace or one branch per ZIP. Keep path and reading-view generation in the shared layout module. Both ZIP and device capture feed the validated forest and server-reserved files into `prepareSource`, planning and atomic commit. Read [temporary editing](docs/temporary.md) before changing authentication, local persistence or merge. Preserve account isolation, browser-only capture before confirmation, the local revision check, one successful claim per secret and receipt recovery. Never log a guest secret or include it in a backup. Keep the signed-in offline queue separate. Never accept storage keys, actor IDs, grants or live item IDs from a portable document. For each new field update the contract, export, offline presentation, selection, validation, import, history, last-content checks and round-trip tests. Maintain readable v1 fixtures.

## Before handoff

Use Node 24, pnpm 10.28.1 and a local PostgreSQL admin that can create temporary databases. Run `pnpm install --frozen-lockfile`, `pnpm --filter @cms/web exec playwright install chromium`, `pnpm verify` and `git diff --check`. The browser tests exercise the production build. Run a fresh build after changing the shell. Use `pnpm --filter @cms/web exec node --import tsx --test tests/domain.test.ts` for the HTTP suite alone. State exactly which checks ran. See [acceptance](docs/acceptance.md) for gaps.
