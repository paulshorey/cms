# Operations

## Environments

The [CMS Railway project](https://railway.com/project/4aca05eb-4793-4607-b6d1-fbfa4b0087b4) has one shared service definition, two PostgreSQL 18 instances with independent volumes, and two private buckets. Only the web process needs a public HTTP domain.

| Branch | Environment and URL                                              | Environment ID                       | Bucket           |
| ------ | ---------------------------------------------------------------- | ------------------------------------ | ---------------- |
| main   | [dev](https://appsweb-dev-aa22e353.up.railway.app)               | e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab | files            |
| prod   | [production](https://appsweb-production-e378230a.up.railway.app) | 416d1151-7baa-4709-80a1-83409cba630e | production-files |

Railway builds the repo root using Railpack and the web filter. Pre-deploy runs `pnpm db:migrate` before `pnpm start`. A migration takes an advisory transaction lock, checks applied hashes and runs new SQL in order. Review schema compatibility with both old and new releases. If startup fails, inspect build, migration and runtime logs for that deployment ID. Roll back to a known-good application commit only when the schema remains compatible. For destructive migrations, stop writes and use a tested restore or forward repair.

The TypeScript graph in `.railway/railway.ts` owns the project. Use Railway CLI 5.77.2 and the pinned SDK. Export RAILWAY_PROJECT_ID and the exact RAILWAY_ENVIRONMENT_ID with a verified workspace profile. Run `pnpm railway:plan`, review the complete graph, then `railway config apply --file .railway/railway.ts` for approved infrastructure changes. Re-run the plan. Keep the dashboard-generated domains and verify daily backup schedules directly on each volume. The CLI may report a missing backup schedule when the live API has one. Source pushes use the already applied service configuration. GitHub Actions runs tests. It has no infrastructure credentials. Check deployment source SHA, status, `/api/health`, authenticated snapshot and file handling after a release.

## Credentials and accounts

Use different session and bootstrap secrets in every environment. Railway provides private database and S3 references; `apps/web` uses the private `DATABASE_URL` reference and never depends on the public TCP proxy. Keep credentials out of browser bundles, SQL logs, Git and issue threads. Only server-side variables belong in `apps/web/.env`.

Both PostgreSQL services declare a port `5432` TLS TCP proxy and `DATABASE_PUBLIC_URL` (`sslmode=require`) in `.railway/railway.ts` for read-only operator inspection through the `database-query` skill (`agents-sql` targets `cms-dev` and `cms-prod`, registered via local `DB_CMS_DEV` / `DB_CMS_PROD` and `DB_CMS_*_READONLY` exports). The dedicated `agent_readonly` role withholds `session`, `accounts.password_hash`, and (where `003_guest.sql` is applied) `guest_claims.secret_digest`. After migrations add tables or change credential columns—including promoting `002_portable.sql` through `004_sorting.sql` to `prod`—review the local secrets list and rerun `agents-sql secrets` and `agents-sql setup` for that target so grants stay current.

The first migration with OWNER_PASSWORD provisions `paul` and a Personal workspace. Accounts store salted scrypt hashes. Provision an additional account by injecting NEW_PASSWORD privately in the selected runtime, running `pnpm --filter @cms/web admin account <username>` and clearing NEW_PASSWORD. Use the returned ID in the membership API. There is no self-service password reset. Rotating SESSION_SECRET invalidates session cookies. Before real use, choose a recovery and rotation process for operator passwords.

## Devices and recovery

The service worker stores the versioned app shell only. Local edits and snapshots live in IndexedDB. Use one writer tab per account and workspace. Focus a second tab to read the latest saved data. Closing the writer releases its lock. Device storage may be evicted even when persistence has been requested. File bytes and old history require the server. After updating, close all tabs and reopen to activate a waiting shell.

Foreground retries reuse frozen request IDs. Sync runs on open, focus, reconnect and manual refresh. If an upload was interrupted, the browser checks the receipt, then asks for the original file when needed. During a conflict compare Mine with Current, adopt the current value, keep your edit or edit a combined copy. Rejected operations stay pending until cancelled or resolved. Copy useful text first. A quota error leaves the draft in memory for copying. Do not clear site data to troubleshoot unsynced work.

Sign out online from a trusted device. If authorized unsent commands remain, export them or cancel sign-out. The export is sensitive and has no automatic import. Session expiry pauses replay until the same account signs back in. After revocation or a change to viewer access, drafts are quarantined and require restored editor access before review or export. Sign-out offers explicit local removal of quarantined drafts. A disconnected browser can still read its last copy until it learns of the revocation. Anyone with access to the browser profile can inspect local storage.

## Storage, backup and restore

Run `pnpm files:cleanup` in the intended service environment as periodic maintenance. It lists the CMS prefix, skips objects younger than 24 hours, rechecks ownership in PostgreSQL and deletes old orphaned or removed files. Check the failure count and retry on errors. Archive retains owned objects. No scheduled purge or cleanup job is installed.

1. Pause writes and cleanup for a coordinated backup. Confirm the environment, active release, volume and bucket. Use a private directory with mode 0700. Keep daily Railway volume backups and take a separate encrypted off-site copy. With PostgreSQL credentials supplied via the environment in an authorized private-network job, run `pg_dump --format=custom --exclude-table-data=public.session --file=db.dump`. Use matching or newer PostgreSQL client tools.
2. With the matching S3 credentials mapped to AWS environment variables, run `aws --endpoint-url "$ENDPOINT" s3 sync "s3://$BUCKET/cms/" objects/cms/ --only-show-errors`. Record object counts and a SHA-256 manifest. Encrypt the dump, object copy and manifest together. Verify the archive before releasing the write pause. Server backups exclude pending browser edits.
3. Rehearse in an isolated, empty database and a separate private bucket with fresh session credentials. Verify the manifest, then run `pg_restore --exit-on-error --no-owner --dbname "$PGDATABASE" db.dump` and sync the object copy to the new bucket prefix. Never point a drill at live storage. If restoring a full volume, invalidate restored sessions.
4. Confirm account, visible item, revision and attachment counts. Compare object keys and sizes for every active attachment, including archived branches. Sign in, read a nested item, inspect history and verify a download. Keep the previous deployment and backups until cutover is verified. Reconcile any later device commands with version checks. See [acceptance](acceptance.md) for what was drilled.

## Portable transfer lifecycle

Migration `002_portable.sql` is additive. The app reads private jobs, staged keys, receipts and mappings from PostgreSQL. A worker in each web process claims one job at a time with a two-minute renewable lease, a unique worker token and up to three claims after crashes. Only the current worker can publish. A source read uses a repeatable-read snapshot and ends before file I/O. The existing 24-hour object grace exceeds the two-hour job lifetime. If a source disappears or fails length or SHA-256 checks, export fails before publishing. New uploads persist digests. Verified exports lazily populate missing legacy digests on first read.

Import checks the central directory, paths, local headers, totals, actual lengths, CRCs, checksums and graph. Only generated temporary names are used for attachment inspection. The [OWASP upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) informs format checks, storage isolation and bounds. Maximum six active jobs per account and twelve starts per minute per server. No background external worker, new bucket or new secrets are needed.

Every workspace write and membership change increments its revision. A preview pins that revision and the server-generated operation. Finalization locks the workspace then the job and consumes the file reservations in the same transaction as all inserts, history and receipt. The worker closes expired jobs and removes only unclaimed keys. A failed storage deletion becomes an ordinary orphan eligible for `pnpm files:cleanup`. Never manually delete staging keys while a transfer could still commit. The operator recovery procedure above must include the new tables. Keep the app and cleanup paused until both stores are restored. Retire any in-flight jobs from the snapshot before allowing new requests if the matching temporary objects could not be restored.

For a release, check the migration, worker, health endpoint and authenticated ZIP round trip on dev first. Set `CMS_TRANSFERS=off` to hide the feature and stop new jobs and the worker on restart if needed. Preserve the migration and all imported data. Do not roll readers back past unresolved-link support once those items exist. Use a compatible release or a forward repair. Schema rollback by dropping the new tables would lose references and receipts.

## Temporary workspace rollout

Apply the additive `003_guest.sql` migration through the same pre-deploy command. It distinguishes device jobs and adds a unique claim tied to an existing transfer receipt. Preserve both through recovery and rollback. Old releases cannot distinguish uncommitted device jobs from ZIP restores. Close pending guest transfers before rolling back or use a forward repair.

Set `CMS_GUEST=off` to stop new guest merge registration. Existing receipts, cancellation and already registered transfers remain available while transfers are enabled. Guests can continue editing and backing up locally. The broader `CMS_TRANSFERS=off` setting pauses all transfer routes and cleanup. Consult [temporary editing](temporary.md) before handling lost responses. Do not manually remove browser data, claim rows, staged keys or transfer receipts to retry. The existing worker and cleanup schedules apply. No new credentials or public upload endpoint are required.

## Sorting rollout

Run the tracked `004_sorting.sql` migration with the standard pre-deploy command. It adds root and item policies, the workspace sort version and an exact numeric position. Backfill follows the previous sibling keys including archived rows and keeps the creation timestamp where it preserves order. It does not rewrite history or increment item versions. Deferred content checks complete before the column is made mandatory. The migration takes a table lock and rewrites item rows. For larger installations budget for the write pause and check free disk space first.

Before release, capture workspace revisions and a digest of each ordered sibling list. After migration, compare a fresh authenticated snapshot against those values, then verify a move, a sort change and a separate read. Keep earlier migrations and the legacy sort key. Old clients can submit a plain move but cannot display the new modes. Have users finish queued writes and reopen after a shell upgrade. Prefer a forward fix once sorting has been used. Downgrading writers can reorder lists, and older readers may reject ZIPs carrying sort metadata. New receipts must remain available for offline retries.
