# Operations

## Environments

The [CMS Railway project](https://railway.com/project/4aca05eb-4793-4607-b6d1-fbfa4b0087b4) runs one shared `apps/web` service definition across two environments, each with its own PostgreSQL 18 instance, volume, and private S3-compatible bucket. Only the web process exposes a public HTTP domain.

| Branch | Environment & URL                                                | Environment ID                         | Bucket             |
| ------ | ---------------------------------------------------------------- | -------------------------------------- | ------------------ |
| `main` | [dev](https://appsweb-dev-aa22e353.up.railway.app)               | `e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab` | `files`            |
| `prod` | [production](https://appsweb-production-e378230a.up.railway.app) | `416d1151-7baa-4709-80a1-83409cba630e` | `production-files` |

### Database & storage topology across environments

| Environment                                    | PostgreSQL target                                                                              | Object storage                         | Migrations & safety                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Local dev** (`pnpm dev` / `local-dev`)       | Shared Railway `dev` TLS proxy (`DATABASE_PUBLIC_URL`, synced via `pnpm env:sync`)             | Shared Railway `dev` `files` S3 bucket | Verify the synced pairing and read the migration ledger on boot. No automatic migration.         |
| **Local verification** (`pnpm verify`)         | Disposable local `cms_test_*` DBs via `CMS_TEST_ADMIN_URL` (`postgresql://127.0.0.1/postgres`) | Temporary OS directory per test        | Uses a local test admin or starts a private cluster on demand. Drops test databases at teardown. |
| **PR checks** (`.github/workflows/checks.yml`) | Ephemeral `postgres:18` service container (`postgresql://postgres@127.0.0.1:5432/postgres`)    | Temporary OS directory per test        | Same `pnpm verify` suite with zero Railway credentials.                                          |
| **Railway `dev`** (`main`)                     | Private `Postgres` service (`postgres.railway.internal`)                                       | Railway `files` S3 bucket              | `preDeployCommand: ["pnpm db:migrate"]`, then `verifySchema` at boot (`pnpm start`).             |
| **Railway `prod`** (`prod`)                    | Private `Postgres` service (`postgres.railway.internal`)                                       | Railway `production-files` S3 bucket   | `preDeployCommand: ["pnpm db:migrate"]`, then `verifySchema` at boot (`pnpm start`).             |

### Schema changes and releases

1. Run `pnpm db:migration:new add_location` to create the next empty SQL file under `lib/core/migrations`. Fill it with forward SQL. Keep existing files byte-for-byte unchanged, use no transaction wrappers and document recovery. Update the affected domain contracts, critical schema assertions in `lib/core/src/testing.ts` and tests together.
2. Run `pnpm db:verify` for a clean install and an upgrade from the previous migration. To rehearse a release on a disposable local database, fetch the target and use `CMS_MIGRATION_BASE=$(git rev-parse origin/prod) pnpm db:verify`. This uses the target's committed SQL and synthetic records. No production data or credentials are required.
3. Open a PR. GitHub requires `verify` for `main` and `prod`. CI compares the candidate's migration files with the exact PR base commit or pre-push commit, then checks clean and upgraded schemas and existing data. Both checks run against the runner's PostgreSQL 18 service.
4. Merge to `main` for Railway dev. If a feature needs shared data before the code is ready, merge a compatible additive migration first. Otherwise test it in isolation until the dev release. Avoid applying branch SQL to shared dev from a laptop. A checksum mismatch needs the original file restored and a new forward migration.
5. After dev QA, open a promotion PR for all reviewed `main` into `prod`. Each environment runs the same release hook against its own database. Check the active SHA and health before manual testing. No database copies or manual SQL are part of a routine release.

Keep old code compatible while deploying. Add nullable columns or new tables first, deploy compatible readers and writers, then backfill in resumable batches when needed. Delay destructive SQL until a later **production** release after old instances and the rollback window are gone. Several dev merges can reach production together.

A small, feature-owned reference data change can use stable IDs and idempotent SQL. Preserve user edits. For selected CMS content, use **Backup branch** on dev and **Restore under item** on production, review the preview and verify links and attachments. [Portable restore](backups.md) creates independent copies with new IDs. Repeating the import does not update an earlier copy. Never replace the production database or bucket with a dev dump during promotion.

### Build, migrations & Railway IaC

- **Deploy lifecycle:** Railway builds from the repo root using Railpack (`@cms/web`). Pre-deploy runs `pnpm db:migrate` (one transaction with an advisory lock, a 5-second lock timeout and a 60-second statement timeout, checksums and ordered SQL). At boot, `pnpm start` verifies every shipped migration exists in `schema_migrations` with a matching checksum (ignoring newer migrations left by a rollback) and exits non-zero if required migrations are missing. The service definition sets a 300-second pre-deploy timeout. A failed migration rolls back the batch and stops the release. A later startup failure cannot undo committed migrations. If startup fails, inspect build, migration, and runtime logs for that deployment ID.
- **Infrastructure as code:** `.railway/railway.ts` owns the project graph. Use Railway CLI `5.77.2` and the pinned SDK:
  1. Export `RAILWAY_PROJECT_ID` and the target `RAILWAY_ENVIRONMENT_ID` with a verified workspace profile.
  2. Run `pnpm railway:plan` and inspect the full diff.
  3. Apply approved changes with `railway config apply --file .railway/railway.ts`, then re-run `pnpm railway:plan`.
  4. Verify daily backup schedules directly on each volume (the CLI can report a schedule missing when the live API has one).
- **CI vs. deploys:** GitHub Actions runs `pnpm verify` without infrastructure credentials. Source pushes reuse the applied Railway configuration. Verify Wait for CI on both deployment triggers separately. Keep `type: "github"` in the source definition. SDK 3.26.0 drops `checkSuites` from shorthand sources and would clear the gate during a future apply. The pre-deploy hook remains mandatory even when a push workflow is skipped.
- **Post-release checks:** Confirm the deployed source SHA, deployment status, `GET /api/health` (HTTP `200`, `"ok": true`, and `"commit"` matching the expected SHA—never use `/health`, which serves the SPA HTML shell), authenticated snapshot reads, and attachment upload/download.
- **Rollbacks:** Roll back to a known-good app commit only when the schema stays compatible. For destructive changes, stop writes and use a tested restore or forward fix.

---

## Credentials, Accounts, and Proxy Security

### Secrets & read-only DB inspection

- Keep separate `SESSION_SECRET`, `OWNER_PASSWORD`, and Twilio secrets in every environment. Never put real secrets in browser bundles, SQL logs, Git, or issue threads; keep server-only variables in `apps/web/.env`.
- `apps/web` deployments on Railway connect over Railway's private `DATABASE_URL` and private S3 references—never the public TCP proxy.
- Both PostgreSQL services expose a port `5432` TLS TCP proxy (`DATABASE_PUBLIC_URL`, `sslmode=require`) for operator inspection via the `database-query` skill (`agents-sql` targets `cms-dev` and `cms-prod` via `DB_CMS_DEV` / `DB_CMS_PROD` and `DB_CMS_*_READONLY`). For Railway proxy URLs the compatibility setting for `sslmode=require` encrypts transport without authenticating the certificate. Prefer `verify-full` with a matching hostname and trusted CA where supported.
- Run `pnpm env:sync` once to bind local configuration to the public dev endpoint and the dev bucket. The generated `CMS_DEV_TARGET` detects accidental overrides. It is not an access control credential. Unset stale shell overrides before retrying. `pnpm env:check --dev` checks schema and bucket without changing them. Admin commands use the same target validation, including `pnpm files:cleanup`, which can delete objects absent from the selected database. Only isolated tests may combine loopback PostgreSQL with temporary disk storage.
- The `agent_readonly` role withholds `session`, `accounts.password_hash`, `guest_claims.secret_digest` (`003`), `password_resets.code_hash` (`005`), `api_keys.token_hash` (`006`), and `workspace_editor_leases.session_hash` (`008`). After any migration adding tables or sensitive columns, rerun `agents-sql secrets` and `agents-sql setup` for that target.

### Account provisioning & registration

- The initial migration with `OWNER_PASSWORD` provisions `OWNER_USERNAME` (default `paul`) and a `Personal` workspace once. Passwords use salted `scrypt` hashes; usernames are case-insensitively unique.
- **Public signup (`POST /api/v1/register`):** Controlled by `CMS_REGISTRATION`:
  - `open` (default): anyone can register with an 8–1,024 char password.
  - `invite`: requires `CMS_SIGNUP_CODE` (8+ chars, constant-time checked).
  - `off`: returns `403 registration_closed`.
- **CLI provisioning:** Set `NEW_PASSWORD` privately in the target runtime, run `pnpm --filter @cms/web admin account <username>`, then unset `NEW_PASSWORD`. Grant workspace access via the membership API using the returned account ID.

### Reverse-proxy hop configuration (`TRUST_PROXY_HOPS`)

Express uses `TRUST_PROXY_HOPS` to resolve real client IPs for rate limiting, login throttling, session IP metadata, and API key `last_used_ip`. Every publicly reachable ingress path must traverse the **same** proxy hop count:

| Public ingress topology                                                  | `TRUST_PROXY_HOPS` | Requirement                                                                                                        |
| ------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Direct Railway ingress (`*.up.railway.app` or non-proxied custom domain) | `1` (default)      | All public hostnames terminate directly at Railway's single proxy hop                                              |
| Cloudflare-proxied hostname(s) → Railway                                 | `2`                | Disable direct unproxied `*.up.railway.app` ingress or enforce Cloudflare origin authentication first              |
| Both unrestricted Cloudflare and direct `*.up.railway.app` reachable     | Unsupported        | Standardize ingress first; setting `2` with an exposed 1-hop origin lets callers spoof one `X-Forwarded-For` entry |

### Sessions, throttling & password recovery

- **Browser session lifetime:** 14-day idle timeout and non-renewable 30-day absolute lifetime (`createdAt`, refreshed only on password-confirmed rotation). Pre-007 sessions reconstruct `createdAt` from `cookie.expires` on first post-upgrade request, immediately rejecting sessions past their original 30-day deadline.
- **Session revocation:** `POST /api/v1/sessions/revoke-others` advances `accounts.session_version` (not `credential_version`), so signing out other browsers does not invalidate a pending SMS password-reset code. Rotating `SESSION_SECRET` invalidates all browser cookies.
- **Rate limits:**
  - Shared in PostgreSQL (`login_attempts`, 15-min window): password checks (`/login` and step-up checks) allow **5** failures per account+IP and **20** per account; invite-code failures are keyed by client IP (**5** per IP blocks further invite attempts from that IP); and a shared **25** per IP cap applies across both.
  - In-memory per server instance: `/login` 60/min burst cap, API keys **300 reads/min** & **60 writes/min**, invalid Bearer tokens **30/min per IP**.
- **SMS password recovery ("Forgot password?"):** Requires CMS-dedicated Twilio env vars (`TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, `TWILIO_TO_NUMBER`, plus `TWILIO_AUTH_TOKEN` or `TWILIO_API_KEY_SID` + `TWILIO_API_KEY_SECRET`; keep separate from Notes). Without them, `/password-reset/request` returns `503 recovery_unavailable`.
  - Sends a single-use 32-hex code (30-min expiry) to the operator phone with a public `requestId`. Verify account ownership out-of-band before relaying the code.
  - PostgreSQL SMS throttles: 1/account per 5 min, 5/15 min globally, 20/day globally.
  - Completing a reset bumps `credential_version` and `session_version`, clears pending reset hashes, deletes all sessions for that account, and detaches account-specific `login_attempts` rows (`subject_lower = ''`) so the recovered owner can log in immediately without clearing IP-wide spray protection.
  - Active API keys remain valid across password changes/resets by default so website backends stay online; both flows offer an optional **Also revoke all active API keys** checkbox.

---

## Devices and Offline Recovery

- **Client storage & active editor handoff:** The service worker caches only the versioned app shell (never private API responses). Snapshots and queued edits live in IndexedDB. Only one active editor per account and workspace edits at a time across tabs and devices (coordinated locally via Web Locks + `BroadcastChannel` and across devices via `workspace_editor_leases`). Closing a tab, switching workspaces, signing out, revoking a session, or losing edit membership releases its server lease so the next device opens editable automatically; if another tab or device still holds the active lease, the new instance opens read-only with a **Switch editing to this tab** button that claims the lease, refreshes the latest data (or replays preserved local drafts), and disables other instances. Returning to an older tab or device (`focus`, `visibilitychange`, `pageshow`) or attempting a write (`409 editor_superseded`) immediately disables editing there, preserves any unsent local drafts in IndexedDB, and offers **Switch editing to this tab**. Browser storage can be evicted even with persistence requested; file bytes and old history require the server. Anyone with access to the browser profile can inspect local storage.
- **Shell updates:** Click **Update now** in the top banner (or close and reopen all tabs) to activate a waiting service worker.
- **Sync & conflicts:** Retries reuse frozen `mutationId` and `baseVersion`. Sync runs on open, focus, reconnect, and manual refresh. Interrupted uploads check receipts first, then prompt for the original file if needed. On conflict, compare **Mine** vs **Current** and pick one or edit a combined copy. A quota error leaves the draft in memory for copying. Never clear site data to troubleshoot unsynced edits—copy text first.
- **Sign-out & revocation:** Sign out online from a trusted device (export or cancel any unsent commands first; exports are sensitive and manual-only). Session expiry pauses replay until the same account signs back in. Revocation or viewer downgrade quarantines local drafts until editor access returns (sign-out allows explicit removal of quarantined drafts); a disconnected browser can still read its last cached copy until it learns of the revocation.

---

## Storage, Backup, and Restore

### Periodic file cleanup

Run `pnpm files:cleanup` in the target environment periodically (no automated cron is installed). It lists the `cms/` prefix, skips objects newer than 24 hours, verifies ownership in PostgreSQL, and deletes orphaned or removed objects. Archived items keep their objects. Check the failure count and retry on errors.

### Coordinated operator backup & restore

Keep daily Railway volume backups alongside a separate encrypted off-site copy:

1. **Backup database:** Pause writes and cleanup, confirm environment/volume/bucket, and use a `0700` private directory. Run inside an authorized private-network job with matching PostgreSQL tools:
   ```sh
   pg_dump --format=custom --exclude-table-data=public.session --file=db.dump
   ```
2. **Backup objects & verify before resuming writes:** With matching S3 env vars, sync `cms/` objects, record counts and a SHA-256 manifest, encrypt dump + objects + manifest together, and **verify the encrypted archive before releasing the write pause** (server backups exclude unsynced browser drafts):
   ```sh
   aws --endpoint-url "$ENDPOINT" s3 sync "s3://$BUCKET/cms/" objects/cms/ --only-show-errors
   ```
3. **Rehearse restore (isolated target only):** Verify the manifest, restore into an empty disposable database and a separate private bucket with fresh `SESSION_SECRET` (never point a drill at live storage; invalidate restored sessions if restoring a full volume):
   ```sh
   pg_restore --exit-on-error --no-owner --dbname "$PGDATABASE" db.dump
   aws --endpoint-url "$ENDPOINT" s3 sync objects/cms/ "s3://$NEW_BUCKET/cms/" --only-show-errors
   ```
4. **Verify:** Check account, visible item, revision, and attachment counts; compare object keys and sizes for every active attachment (including archived branches); sign in, open a nested item, view history, and download a file. Keep prior backups and deployment until verified. See [Acceptance Evidence](acceptance.md) for drilled scenarios.

---

## Portable Transfer Lifecycle

- **Worker model:** Each web process runs an in-process worker claiming one PostgreSQL-backed transfer job at a time with a 2-minute renewable lease, unique worker token, and up to 3 crash retries. No separate worker service, bucket, or secret is required. Limits: 6 active jobs/account and 12 starts/min per server.
- **Export consistency:** Reads use a `REPEATABLE READ` snapshot and end before file I/O. The 24-hour object cleanup grace window exceeds the 2-hour job lifetime. Exports verify lengths and SHA-256 digests (lazily backfilling missing legacy digests) and fail before publishing if any file is missing or corrupt.
- **Import safety:** Validates central directory, paths, headers, byte totals, CRCs, checksums, and graph integrity per [OWASP file upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html), inspecting attachments under generated temporary names only.
- **Commit & cleanup:** Previews pin workspace revision and operation ID. Finalization locks the workspace, then the job, and consumes staged file reservations atomically with all inserts, history, and receipt. Never manually delete staging keys while a job could still commit; expired/cancelled jobs release unclaimed keys automatically (with `pnpm files:cleanup` catching failed deletes).
- **Emergency kill switches:**
  - `CMS_TRANSFERS=off` — disables transfer routes, guest merge registration, and transfer worker on restart.
  - `CMS_GUEST=off` — stops new guest merge registration while keeping existing receipts, cancellations, and regular ZIP transfers active.
- **Restore caveat:** Operator backups must include transfer tables; keep app and cleanup paused until both DB and bucket restore finish, and retire in-flight jobs if their temporary staging objects could not be restored.

---

## Migration & Rollout Reference

All migrations live in `lib/core/migrations/` and run automatically during Railway pre-deploy. Prefer forward fixes over schema rollbacks once new features are in use—never drop applied migration tables or columns as a rollback (doing so discards unresolved references, receipts, revocation counters, throttle windows, or subtree pins).

| Migration                            | Summary                                                                                                                                                                                  | Key rollout / rollback notes                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `002_portable.sql`                   | Additive transfer jobs, staging keys, receipts, and unresolved links                                                                                                                     | Verify ZIP round-trip on `dev` first. Do not roll readers back past unresolved-link support once unresolved links exist.                                                                                                                                                                                                                                                                                       |
| `003_guest.sql`                      | Additive guest device jobs and unique claim digests                                                                                                                                      | Close pending guest transfers before rolling back (older releases cannot distinguish guest jobs from ZIP imports). Never manually delete browser data, claim rows, staged keys, or receipts to retry.                                                                                                                                                                                                          |
| `004_sorting.sql`                    | Adds `root_sort`, `child_sort`, `sort_version`, and exact `sort_date`                                                                                                                    | Takes a table lock and rewrites `items`—budget write pause & disk space on large DBs. Capture workspace revisions and ordered sibling digests before/after migrating. Downgrading writers can reorder lists, and older readers may reject ZIPs carrying sort metadata.                                                                                                                                         |
| `005_account_recovery.sql`           | Adds `credential_version`, case-insensitive unique username index, and `password_resets`                                                                                                 | Verify zero case-insensitive username collisions before applying (`SELECT lower(auth_subject), count(*) FROM accounts GROUP BY 1 HAVING count(*) > 1`). An app-only rollback still boots, but pre-005 code reverts to case-sensitive sign-in and **ignores `credential_version` checks** (revoked sessions from password changes/resets would not be checked); prefer a forward fix.                           |
| `006_api_keys.sql`                   | Adds `api_keys`, `api_key_workspaces`, and `item_revisions.api_key_id` (`ON DELETE RESTRICT`)                                                                                            | Tokens are 256-bit random (`cms_k1_...`), stored SHA-256 hashed. Refresh `agent_readonly` grants so `token_hash` is withheld. Older releases reject Bearer tokens while sessions keep working.                                                                                                                                                                                                                 |
| `007_security_and_parity.sql`        | Adds `session_version`, `session` account index, `login_attempts`, `api_key_operations`, `api_keys.root_item_id` (`cms_s1_...`), `api_keys.last_used_ip`, and `item_lacks_content(uuid)` | Deploy as a single-release cutover per environment. Refresh `agent_readonly` grants. Pre-007 instances safely reject `cms_s1_...` tokens (`401 invalid_token`) while keeping `cms_k1_...` and single-command retries compatible. Once an account advances `session_version > 0`, any session created by a pre-007 instance is rejected (`401`) on `007+` and requires one re-login (IndexedDB drafts survive). |
| `008_editor_leases.sql`              | Adds `workspace_editor_leases` (`workspace_id`, `account_id`, `editor_id`, hashed `session_hash`, `epoch`, `claimed_at`, `released_at`)                                                  | Purely additive and backwards-compatible: pre-008 releases ignore the table and clients omitting `X-Editor-Id` remain accepted. Stores only SHA-256 `session_hash` (never raw session IDs). Refresh `agent_readonly` grants after applying; prefer a forward fix over dropping the table.                                                                                                                      |
| `009_task_statuses.sql`              | Replaces the two-value check with a trigger registering custom labels in `workspace_task_statuses` before item writes. Existing rows, due dates and completion rules are unchanged.      | Refresh `agent_readonly` grants. Older releases can write built-ins but misdisplay custom statuses and reject backups with them. Once a custom label is in use, deploy a forward fix. Keep the catalog, trigger, and item values intact.                                                                                                                                                                       |
| `010_allow_empty_existing_items.sql` | Drops `attachment_content`, `link_content`, and `unresolved_content` triggers and scopes `item_content` (`AFTER INSERT ON items`) to newly created items (`source_created_at IS NULL`)   | Keeps `item_lacks_content(uuid)` and `item_content` intact for zero-downtime cutovers while allowing updates, attachment/link removals, and restored backups to retain empty existing items. Once existing items are cleared to empty, pre-010 releases would reject backups/restores or further updates on those empty items; prefer a forward fix over rolling back.                                         |

### Security hardening and agent parity rollout

Before promoting `007+` to `prod`, verify and record these checks for every environment (`dev` and `prod`) and publicly reachable hostname:

| Check                                                        | Expected result                                                                                                                                                                  |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Effective `TRUST_PROXY_HOPS` & ingress routes                | Matches the real proxy chain (`1` direct Railway; `2` Cloudflare + Railway with direct unproxied origin disabled/authenticated)                                                  |
| Session IP (`GET /api/v1/sessions`) & API-key `last_used_ip` | Matches the real client IP through every reachable hostname                                                                                                                      |
| Shared failed-login throttling (`login_attempts`)            | Enforced consistently across instances for `/login` and API-key password confirmation                                                                                            |
| Migration `007`, `agent_readonly` grants & `GET /api/health` | Migration applied; `session` and credential hash columns withheld from `agent_readonly`; `GET /api/health` returns `200`, `"ok": true`, and `"commit"` matching the deployed SHA |
| 250-command `POST W/commands/batch` latency                  | Concurrent interactive saves, unrelated workspace writes, and idempotent `batchId` retries stay responsive with no duplicate mutations                                           |
