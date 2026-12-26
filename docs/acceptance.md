# Acceptance Evidence

Local verification uses **Node 24**, **PostgreSQL 18**, and **Playwright Chromium** (tested on Apple M1 Max). HTTP tests run against disposable local databases, real session cookies or Bearer tokens, and temporary object storage. Browser tests run against the production build with isolated browser profiles.

Run `pnpm verify` after installing Chromium (`pnpm --filter @cms/web exec playwright install chromium`).

---

## Core Workspace, Sync & Offline (`T01–T20`)

Suites: [domain.test.ts](../apps/web/tests/domain.test.ts), [browser.test.ts](../apps/web/tests/browser.test.ts), [tree-views.test.ts](../apps/web/tests/tree-views.test.ts), [restore.test.ts](../apps/web/tests/restore.test.ts), [model.test.ts](../lib/core/src/model.test.ts), [docs.test.ts](../lib/core/src/docs.test.ts).

| Scenario  | Verified behavior                                                                                                                                                                                                                                                                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T01`     | Rejects blank creation; verifies nested text, scalar/task fields, `0`, deadlines, completion, attachments, and last-content protection                                                                                                                                                                                                                     |
| `T02–T03` | Root moves and returns, reciprocal links, workspace-scoped FKs, self/ancestor cycle rejection, concurrent opposing moves                                                                                                                                                                                                                                   |
| `T04`     | Archiving a parent hides reads, links, history, and downloads; undo restores the branch without unarchiving separately archived children                                                                                                                                                                                                                   |
| `T05`     | Receipt replay creates only one revision; altered retry payload fails; dropped upload response tested in Chromium                                                                                                                                                                                                                                          |
| `T06`     | Browser closed and reopened offline on a nested URL; queued creates, links, and edits replay cleanly with stable IDs and versions                                                                                                                                                                                                                          |
| `T07–T08` | Delayed saves during typing, stale concurrent edits, third save during review, **Use current** / **Keep mine** / combined choices, recovery after cancelling rejected blank edit _(no mid-flight process crash injection)_                                                                                                                                 |
| `T09`     | Text-only history restore preserves parent, attachments, and revision timeline                                                                                                                                                                                                                                                                             |
| `T10`     | Owner, editor, viewer, outsider, `wrong_account`, revoked replay, and restored access (including access revocation mid-upload before metadata commit, leaving orphan cleanup intact)                                                                                                                                                                       |
| `T11`     | Writer-tab handoff on close, expired session, storage failure, re-authentication, and sign-out _(no forced interruption mid-IndexedDB commit)_                                                                                                                                                                                                             |
| `T12`     | Duplicate bytes across owners, file-first creation, ownership checks, unsupported type/size rejection, exact download scope, removal, and orphan cleanup                                                                                                                                                                                                   |
| `T13`     | Remote archive preserves offline draft; Chromium verifies cyclic replay rejection and draft retention across reload after remote ancestor archive                                                                                                                                                                                                          |
| `T14`     | Scale check: 5,000 items, 100 levels, 10,000 links (2.99 MB snapshot JSON, 121 ms DB read, 5.8 ms Node index, 323 ms Chromium sign-in to ready; with 1 s artificial API latency: 29 ms search, 37 ms edit, 83 ms child create, 269 ms move, 55 ms link)                                                                                                    |
| `T15`     | Approving a move still requires independent review of queued text conflicts                                                                                                                                                                                                                                                                                |
| `T16`     | Typing during upload with dropped post-commit response replays the receipt once and keeps newer text                                                                                                                                                                                                                                                       |
| `T17`     | Chromium checks global sidebar on Preview, 1-click unbounded Preview editing with floating Save, unified `…` options menu (including new-tab read-only lock and in-place Item view switch), indentation through depth 13 in outline and search, archive visibility, reciprocal links, `0`, due dates, file metadata, and offline Preview reload            |
| `T18`     | Sidebar 2-click inline editing (2-line capped textarea), resizable sidebar width persistence and keyboard reset, Shortcuts popover, branch focus (`Focus branch` / `Parent branch` / `All items`), delayed parent save overlapping multi-generation inline edits, `…` menu actions (`+ Sibling`, `Move under…`, `Link to…`, `Archive`), and offline replay |
| `T19`     | Choosing server version retains pending edits to identically named children across inline Preview edits and conflict review                                                                                                                                                                                                                                |
| `T20`     | Viewer downgrade detected in a second read-only Preview tab preserves the writer tab's pending drafts offline; revoked workspaces stay hidden until access returns and edits are explicitly resumed                                                                                                                                                        |

**Additional core drills & cross-browser checks:**

- `pg_dump` / `pg_restore` (excluding `session`) tested into a second disposable DB and fresh file directory with byte verification _(live Railway volume/bucket restore not drilled)_.
- Chromium tested at desktop width, 375 px mobile, and 390 px simulated touch; Playwright Firefox (`162.0.1`) and WebKit (`27.2`) checked offline child creation, offline reload, and reconnect replay.

---

## Portable Backups & Restore

Suites: [archive.test.ts](../apps/web/tests/archive.test.ts), [transfers.test.ts](../apps/web/tests/transfers.test.ts), [transfer-ui.test.ts](../apps/web/tests/transfer-ui.test.ts).

- **Round trips:** Branch restored under its own descendant; workspace restored into another account; duplicate filenames, exact bytes, attachment order, reciprocal links, link-only items, exact decimals/dates, inherited archive state, empty workspaces, and import history.
- **Validation & failure modes:** Rejects multi-workspace/account ZIPs, unsupported versions/fields, oversize archives, unsafe/duplicate paths, symlinks, checksum mismatches, cycles, and broken graph endpoints. Exercises revocation, audience/destination changes, duplicate commits, deliberate second copies, stale previews, expiry, cancellation, staging failures, corruption, stale workers, and non-ZIP device-shaped sources.
- **Browser UI:** Workspace selector, item-fixed context, ZIP download, script-free offline `index.html` with local images, nested restore, dropped commit receipt recovery, 390 px mobile layout, and cancelling another copy.
- **Local scale observation:** 5,000 items, 100 levels, 10,000 links, and one 32 KB file took ~1.4 s export, ~1.5 s validate/plan, and ~0.4 s commit.

---

## Temporary Editing & Guest Merge

Suites: [guest-api.test.ts](../apps/web/tests/guest-api.test.ts), [guest-ui.test.ts](../apps/web/tests/guest-ui.test.ts) (passes in Chromium, Firefox, and WebKit via `GUEST_BROWSER=firefox|webkit`; CI runs Chromium).

- **Browser flow:** First-visit focus, offline ZIPs, pasted/uploaded files, 6 items + 2 files at 390 px, nesting, sibling order, links, `0`, tab switching, shared local counts, stale discard, blocked storage writes, account switching, file-only repair, audience changes, viewer access, in-flight cancel, lost acknowledgements, and recovery after failed retirement.
- **API invariants:** Unauthenticated rejection, actor isolation, frozen plans, duplicate/expired requests, pre-registration cancel, file digest mismatch, concurrent commits, and single-use secret claim across accounts.
- **Edge regressions:** Login with unavailable guest storage, guest tab opening mid-login, stale login ack, late merge registration, upload limit checks, durable expiry, and receipt recovery after viewer downgrade/revocation.

---

## Nested Sorting, Multi-Select & Movement (`T21–T31`)

Suites: [sorting.test.ts](../apps/web/tests/sorting.test.ts), [tree-bulk.test.ts](../apps/web/tests/tree-bulk.test.ts).

- `T21–T22`: Edge drops, midpoints, same-millisecond ties, reverse order, duplicate receipts, stale anchors, exhausted precision, stale policies, cycle checks, viewer rejection, inheritance, branch moves, and atomic override resets (rejecting omitted overrides and preserving archived overrides).
- `T23–T24`: Desktop drag nesting, keyboard moves, offline sorting/replay, competing workspace sort + descendant edits, guest ZIP, and sign-in merge (`GUEST_BROWSER=firefox|webkit` for extra engines).
- `T25–T26`: Migration `004` upgrade on populated pre-004 schema; 390 px touch emulation typing smoothly across name-sorted reordering.
- `T27`: Racing two insertions in one gap and 40 successive narrow placements without rewriting neighbors; verified hidden manual order survives restore into another account.
- `T28–T30`: Pure multi-move and grouping planners across `manual`, `manual-desc`, and automatic sort modes (non-contiguous reorders, parent+descendant normalization, cycle rejection, empty-text validation), plus Chromium desktop and 390 px mobile flows: sidebar **Drag to order** toggle, checkbox and `Shift+click` range selection, dragging multiple branches into a parent/sibling/root, keyboard multi-move, **Group into new item…**, **Move children into new item…** (from sidebar **…** and Item view), atomic `POST W/commands/batch` single-revision sync, offline reload + replay, batch conflict recovery without losing later drafts, and Temporary/guest persistence.
- `T31`: Pure chunking boundary tests verifying 249 wrapped children fit in one 250-command batch while 250 wrapped children (and 251 moves) split into a 250-command batch plus a trailing single-command request (`batchId` omitted).
- **Local scale observation:** On 5,000 items / 100 levels / 10,000 links in Chromium, sign-in to ready took 1.1 s, drag-to-sync 647 ms, and descending name sort 736 ms.

---

## Account Creation & Password Recovery

Suites: [auth.test.ts](../apps/web/tests/auth.test.ts), [auth-ui.test.ts](../apps/web/tests/auth-ui.test.ts) (with fake Twilio SMS sink).

- **Registration & login:** CSRF enforcement, username validation (trimmed 1–64 chars, rejecting control/format chars) and password bounds (8–1,024 chars, rejecting whitespace-only and ill-formed strings), concurrent case-insensitive username uniqueness, atomic `Personal` workspace creation, `captureAttempt` handoff, and case-insensitive sign-in.
- **Auth UI & service worker:** Standalone `/signup` and `/login`, keyboard-accessible tab switcher, 390 px Temporary signup with automatic merge (preserving links, numbers, files, nesting), duplicate-username preservation, failed-signup recovery, `CMS_GUEST=off` / rejected-file fallback, dropped `/register` ack recovery, and service-worker update/reload lifecycle (`Update now`, cache pruning, no first-install reload).
- **SMS password recovery:** `503 recovery_unavailable` when unconfigured, uniform `200 { requestId }` responses, SHA-256 code storage, PostgreSQL rate caps (5 min/account, 5 per 15 min global, 20/day global), 30-min expiry, concurrent single-use redemption, live revocation of other browser sessions, and Chromium reload/paste/manual-reference flows.

---

## API Keys, Interactive Docs, Security Hardening & Agent Parity

Suites: [api-keys.test.ts](../apps/web/tests/api-keys.test.ts), [api-keys-ui.test.ts](../apps/web/tests/api-keys-ui.test.ts), [api-docs-ui.test.ts](../apps/web/tests/api-docs-ui.test.ts), [security-parity.test.ts](../apps/web/tests/security-parity.test.ts), [write-revalidation.test.ts](../apps/web/tests/write-revalidation.test.ts), [auth-ui.test.ts](../apps/web/tests/auth-ui.test.ts), [browser.test.ts](../apps/web/tests/browser.test.ts).

### Auth, sessions & throttling

- `CMS_REGISTRATION` (`open`, constant-time `invite`, `off`), `TRUST_PROXY_HOPS` client IP parsing, and atomic PostgreSQL `login_attempts` caps (`5` account+IP, `20` account, `25` IP / 15 min) under multi-instance concurrency, plus account-throttle retirement on SMS reset while preserving IP spray caps.
- 14-day idle and 30-day absolute session lifetimes, pre-007 legacy session upgrade and strict rejection once `session_version > 0`, opaque `GET /sessions`, single-session revoke without resurrection, `revoke-others` preserving pending SMS reset codes, password change with session rotation, and non-clobbering passive `401` handling.
- 390 px **Account & security** modal: independent `/sessions` loading, **Last known sessions** fallback, unified `401`/`wrong_account` lockdown (clearing typed passwords, forgetting offline identity, stopping Sync, preserving isolated IndexedDB drafts), and coordinated session rotation keeping queued offline writes exact-once.
- Interrupted password-reset recovery in `sessionStorage` without storing passwords/codes, preserving `revokeApiKeys` choices across pre-commit retries and ambiguity notices across post-commit reloads.

### API key lifecycle, interactive docs & browser reconciliation

- `cms_k1_...` and subtree `cms_s1_...` tokens, SHA-256 storage, allowlist and `read`/`write` guards, session-only admin guards, strict non-fallback when `Authorization` is sent with cookies, live role intersection, soft-revocation preserving revision attribution, 25-active-key cap, `revoke-all`, throttled `last_used_at` / `last_used_ip`, and invalid-Bearer throttling.
- Password step-up confirmation, `FOR SHARE` membership/ancestor locking alongside unrelated workspace writes, account-level `FOR NO KEY UPDATE` serialization, execution-leased `operationId` tracking (5-min `pending` lease, 24-hour `committed`/`cancelled` retention, `POST /api-keys/operations/:operationId` tombstoning, replayed `revoke-all` receipts), expired-key rotation/TTL renewal, `inaccessibleWorkspaces` counts, and `409 scope_changed` / `409 scope_unavailable` rollbacks.
- Account & API-key admin transaction guards: `withVerifiedAccount` (`accounts` `FOR NO KEY UPDATE` + `session` `FOR SHARE` + `SET CONSTRAINTS ALL IMMEDIATE` + pre-commit `clock_timestamp()` check), atomic `DELETE ... RETURNING` checks in `changeAccountPassword` and `revokeOtherAccountSessions`, and pre/post-delete session checks in `revokeAccountSession`.
- 390 px **API keys** modal: per-workspace subtree preservation, draft-generation guards against stale `201` responses and live `/me` scope changes, ancestor-path disambiguation, fail-closed subtree discovery, one-time token copy confirmation across all dismiss/switch paths, generation-ordered inventory reconciliation (`Last known keys` / `Locally updated keys` labeling), and `$CMS_API_KEY` curl usage snippet.
- 390 px **Interactive `/docs`, `/docs/skill.md` & `/llms.txt`** (`api-docs-ui.test.ts`, `docs.test.ts`): public access without sign-in, dynamic live origin display with safe `Host` validation, zero horizontal overflow on mobile, lazy-loaded `/docs` route, cURL/TypeScript/Python tab switching, shared `@cms/core/docs` AI Agent Skill served identically via `/docs` and `GET /docs/skill.md` (with `GET /llms.txt` index and service-worker navigation bypass), navigation links from `/login`, workspace header **API docs**, and the **API keys** modal, plus automated Markdown link/anchor and Zod command-payload validation.

### Subtree isolation, atomic batches & transactional revalidation

- `ETag` / `304`, distinct validators across `?root=` vs `cms_s1_...` subtree keys, inherited boundary `rootSort`, `404` on archived roots even with matching `If-None-Match`, `cms_s1_...` rejection on pre-007 validators, archived-subtree `rootItemLabel: null`, internal-only links, and redacted outside history references.
- `POST W/commands/batch` (1–250 commands): sequential intra-batch visibility, `007 <-> pre-007` single-command `reset` receipt compatibility, per-command error attribution (`commandIndex`, `mutationId`), `changed: false` vs `changed: true` revision semantics, post-rollback committed `stale_version.current`, deferred `content_required` attribution, and idempotent `batchId` retry.
- `withLiveWriteCredential` / `finalizeLiveWriteCredential`: locks workspace, re-checks authorizing API key or session (`FOR SHARE`) against `clock_timestamp()` both after locking and immediately before `COMMIT` across single/batch commands, uploads, workspace creation, membership changes, transfer commits, guest merges, and transfer archive undo.
- Archived discovery (`GET W/archived`, `?includeArchived=true`, `canUnarchive`, `hiddenByAncestor`), subtree-bounded SQL filtering, stale unarchive conflict detail, and browser offline sync retiring stale `meta.undo` entries after conflict resolution.

---

## Known Verification Gaps

- **Unverified in CI / locally:** Real Safari, physical iOS/Android touch devices, browser storage eviction under pressure, live Twilio SMS delivery, live Railway volume/bucket restore drills, sustained multi-user concurrency, simultaneous max-size archive transfers, end-to-end browser multi-chunk (>250-command) conflict recovery, and cross-region object-store failures.
- **Intentional product exclusions (not implemented):** Background sync, public invitations, permanent item deletion, rich Markdown editor, UI for managing workspace member grants.
- **Post-deploy operational checks (per release):** Live `TRUST_PROXY_HOPS` and client IP verification across Cloudflare/Railway hostnames, `GET /api/health` SHA check, `agent_readonly` grant refresh, and live 250-command batch latency checks—tracked in [Operations](operations.md#security-hardening-and-agent-parity-rollout).
