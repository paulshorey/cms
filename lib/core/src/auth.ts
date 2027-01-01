import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { requireThat, transaction } from "./db.ts";
import type { SessionSummary } from "./model.ts";

const hashCode = (code: string) =>
  createHash("sha256").update(code).digest("hex");

export const LOGIN_THROTTLE_WINDOW_SECONDS = 15 * 60;
export const LOGIN_SUBJECT_IP_LIMIT = 5;
export const LOGIN_SUBJECT_GLOBAL_LIMIT = 20;
export const LOGIN_IP_GLOBAL_LIMIT = 25;

export type LoginThrottleScope = "account" | "invite";

export type LoginAttemptReservation = {
  attemptId: string;
  subjectKey: string;
  safeIp: string;
};

export function sessionSummaryKey(sid: string) {
  return createHash("sha256").update(sid).digest("hex").slice(0, 16);
}

export function sessionLeaseHash(sid: string) {
  return createHash("sha256")
    .update("cms-editor-lease:" + sid)
    .digest("hex");
}

export async function findAccountForLogin(pool: pg.Pool, subject: string) {
  const trimmed = subject.trim();
  if (!trimmed) return undefined;
  return (
    await pool.query<{
      id: string;
      auth_subject: string;
      password_hash: string;
      credential_version: number;
      session_version: number;
    }>(
      "SELECT id,auth_subject,password_hash,credential_version,session_version FROM accounts WHERE lower(auth_subject)=lower($1)",
      [trimmed],
    )
  ).rows[0];
}

export async function findAccountByIdForLogin(
  pool: pg.Pool,
  accountId: string,
) {
  return (
    await pool.query<{
      id: string;
      auth_subject: string;
      password_hash: string;
      credential_version: number;
      session_version: number;
    }>(
      "SELECT id,auth_subject,password_hash,credential_version,session_version FROM accounts WHERE id=$1",
      [accountId],
    )
  ).rows[0];
}

export async function reserveLoginAttempt(
  pool: pg.Pool,
  subject: string,
  ip: string,
  scope: LoginThrottleScope = "account",
): Promise<
  | { allowed: true; reservation: LoginAttemptReservation }
  | { allowed: false; retryAfterSeconds: number }
> {
  const safeIp = (ip || "unknown").trim().slice(0, 120) || "unknown";
  const trimmedSubject = scope === "invite" ? "" : subject.trim();
  return transaction(pool, async (db) => {
    // Namespace subject keys and fold case with PostgreSQL lower() so Unicode
    // case folding matches findAccountForLogin (lower(auth_subject) = lower($1)).
    const subjectKey =
      scope === "invite"
        ? ("invite:" + safeIp).slice(0, 128)
        : trimmedSubject
          ? (
              await db.query<{ k: string }>(
                "SELECT left('acct:' || lower($1), 128) AS k",
                [trimmedSubject],
              )
            ).rows[0].k
          : "";
    // Acquire deterministic ascending advisory locks so concurrent admission
    // checks across connections and service instances serialize without holding
    // database locks during scrypt verification.
    await db.query(
      `SELECT pg_advisory_xact_lock(18421, k)
       FROM (
         SELECT DISTINCT k
         FROM unnest(
           CASE WHEN $1 = ''
             THEN ARRAY[hashtext('ip:' || $2)]
             ELSE ARRAY[hashtext('subj:' || $1), hashtext('ip:' || $2)]
           END
         ) AS t(k)
         ORDER BY k
       ) locks`,
      [subjectKey, safeIp],
    );
    await db.query(
      `DELETE FROM login_attempts
       WHERE (($1 <> '' AND subject_lower = $1) OR ip = $2)
         AND attempted_at <= now() - interval '15 minutes'`,
      [subjectKey, safeIp],
    );
    const row = (
      await db.query<{
        pair_count: number;
        pair_oldest: string | null;
        subject_count: number;
        subject_oldest: string | null;
        ip_count: number;
        ip_oldest: string | null;
        db_now: string;
      }>(
        `SELECT
           count(*) FILTER (WHERE $1 <> '' AND subject_lower = $1 AND ip = $2)::int AS pair_count,
           min(attempted_at) FILTER (WHERE $1 <> '' AND subject_lower = $1 AND ip = $2) AS pair_oldest,
           count(*) FILTER (WHERE $1 <> '' AND subject_lower = $1)::int AS subject_count,
           min(attempted_at) FILTER (WHERE $1 <> '' AND subject_lower = $1) AS subject_oldest,
           count(*) FILTER (WHERE ip = $2)::int AS ip_count,
           min(attempted_at) FILTER (WHERE ip = $2) AS ip_oldest,
           now() AS db_now
         FROM login_attempts
         WHERE (($1 <> '' AND subject_lower = $1) OR ip = $2)
           AND attempted_at > now() - interval '15 minutes'`,
        [subjectKey, safeIp],
      )
    ).rows[0];

    const nowMs = Date.parse(row.db_now);
    const windowMs = LOGIN_THROTTLE_WINDOW_SECONDS * 1000;
    let retrySeconds = 0;
    const consider = (count: number, limit: number, oldest: string | null) => {
      if (count >= limit && oldest) {
        const remaining = Math.ceil(
          (Date.parse(oldest) + windowMs - nowMs) / 1000,
        );
        retrySeconds = Math.max(retrySeconds, Math.max(1, remaining));
      }
    };
    consider(row.pair_count, LOGIN_SUBJECT_IP_LIMIT, row.pair_oldest);
    consider(row.subject_count, LOGIN_SUBJECT_GLOBAL_LIMIT, row.subject_oldest);
    consider(row.ip_count, LOGIN_IP_GLOBAL_LIMIT, row.ip_oldest);

    if (retrySeconds > 0) {
      return { allowed: false, retryAfterSeconds: retrySeconds };
    }
    // Opportunistically prune a small non-blocking batch of expired rows from
    // abandoned IPs only when admitting an attempt, avoiding global table work
    // on throttled 429 requests.
    await db.query(
      `DELETE FROM login_attempts
       WHERE id IN (
         SELECT id FROM login_attempts
         WHERE attempted_at <= now() - interval '15 minutes'
         LIMIT 64
         FOR UPDATE SKIP LOCKED
       )`,
    );
    const inserted = (
      await db.query<{ id: string }>(
        "INSERT INTO login_attempts(subject_lower, ip) VALUES($1, $2) RETURNING id::text",
        [subjectKey, safeIp],
      )
    ).rows[0];
    return {
      allowed: true,
      reservation: { attemptId: inserted.id, subjectKey, safeIp },
    };
  });
}

export async function completeLoginAttempt(
  pool: pg.Pool,
  reservation: LoginAttemptReservation,
  outcome: "success" | "failed" | "aborted",
) {
  if (outcome === "failed") return;
  if (outcome === "aborted") {
    await pool
      .query("DELETE FROM login_attempts WHERE id = $1::bigint", [
        reservation.attemptId,
      ])
      .catch(() => {});
    return;
  }
  await pool
    .query(
      `DELETE FROM login_attempts
       WHERE id = $1::bigint
          OR ($2 <> '' AND subject_lower = $2 AND ip = $3 AND id < $1::bigint)`,
      [reservation.attemptId, reservation.subjectKey, reservation.safeIp],
    )
    .catch(() => {});
}

export async function accountExists(pool: pg.Pool, subject: string) {
  const trimmed = subject.trim();
  if (!trimmed) return false;
  return !!(
    await pool.query(
      "SELECT 1 FROM accounts WHERE lower(auth_subject)=lower($1)",
      [trimmed],
    )
  ).rowCount;
}

export async function isCurrentCredentialVersion(
  pool: pg.Pool,
  accountId: string,
  version: number,
  sessionVersion?: number,
) {
  return (
    (
      await pool.query(
        sessionVersion === undefined
          ? "SELECT 1 FROM accounts WHERE id=$1 AND credential_version=$2"
          : "SELECT 1 FROM accounts WHERE id=$1 AND credential_version=$2 AND session_version=$3",
        sessionVersion === undefined
          ? [accountId, version]
          : [accountId, version, sessionVersion],
      )
    ).rowCount === 1
  );
}

export async function reservePasswordReset(
  pool: pg.Pool,
  username: string,
  requestId: string,
): Promise<{ username: string; code: string } | null> {
  const trimmed = username.trim();
  if (!trimmed) return null;
  const code = randomBytes(16).toString("hex");
  return transaction(pool, async (db) => {
    // Serialize reservations across replicas before counting texts to the shared phone.
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('cms-password-reset-sms'))",
    );
    const account = (
      await db.query<{
        id: string;
        auth_subject: string;
        credential_version: number;
      }>(
        "SELECT id,auth_subject,credential_version FROM accounts WHERE lower(auth_subject)=lower($1)",
        [trimmed],
      )
    ).rows[0];
    if (!account) return null;

    await db.query(
      "DELETE FROM password_resets WHERE requested_at <= now() - interval '1 day'",
    );
    const inserted = await db.query(
      `INSERT INTO password_resets(request_id,account_id,credential_version,code_hash)
       SELECT $1,$2,$3,$4
       FROM password_resets
       HAVING count(*) < 20
         AND count(*) FILTER (WHERE requested_at > now() - interval '15 minutes') < 5
         AND count(*) FILTER (WHERE account_id = $2 AND requested_at > now() - interval '5 minutes') = 0`,
      [requestId, account.id, account.credential_version, hashCode(code)],
    );
    return inserted.rowCount === 1
      ? { username: account.auth_subject, code }
      : null;
  });
}

export async function revokeActiveKeysInTx(
  db: Pick<pg.PoolClient, "query">,
  accountId: string,
) {
  const res = await db.query(
    `UPDATE api_keys SET revoked_at = now()
     WHERE account_id = $1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())`,
    [accountId],
  );
  return res.rowCount ?? 0;
}

export async function resetPasswordWithCode(
  pool: pg.Pool,
  requestId: string,
  code: string,
  hashPassword: () => Promise<string>,
  options: { revokeApiKeys?: boolean } = {},
): Promise<boolean> {
  const digest = hashCode(code);
  const activeRequest = `
    r.request_id = $1 AND r.code_hash = $2
      AND r.requested_at > statement_timestamp() - interval '30 minutes'
      AND a.id = r.account_id AND a.credential_version = r.credential_version
  `;
  const candidate = await pool.query(
    `SELECT 1 FROM accounts a, password_resets r WHERE ${activeRequest}`,
    [requestId, digest],
  );
  if (candidate.rowCount !== 1) return false;

  const newHash = await hashPassword();
  return transaction(pool, async (db) => {
    // The credential_version check makes concurrent redemption and older requests single-use.
    const { rows } = await db.query<{ id: string; auth_subject: string }>(
      `UPDATE accounts a
       SET password_hash = $3,
           credential_version = a.credential_version + 1,
           session_version = a.session_version + 1
       FROM password_resets r
       WHERE ${activeRequest}
       RETURNING a.id, a.auth_subject`,
      [requestId, digest, newHash],
    );
    const account = rows[0];
    if (account) {
      await db.query(
        "UPDATE password_resets SET code_hash = NULL WHERE account_id = $1",
        [account.id],
      );
      await db.query("DELETE FROM session WHERE sess->>'accountId' = $1", [
        account.id,
      ]);
      await db.query(
        `UPDATE workspace_editor_leases
         SET released_at = clock_timestamp()
         WHERE account_id = $1 AND released_at IS NULL`,
        [account.id],
      );
      // Detach pre-reset account failures so the recovered owner can sign in
      // immediately with the new password while preserving per-IP attempt rows
      // for independent IP-wide spray protection.
      await db.query(
        `UPDATE login_attempts
         SET subject_lower = ''
         WHERE subject_lower = left('acct:' || lower($1), 128)`,
        [account.auth_subject],
      );
      if (options.revokeApiKeys) await revokeActiveKeysInTx(db, account.id);
    }
    return Boolean(account);
  });
}

type StoredSessionData = {
  credentialVersion?: number;
  sessionVersion?: number;
  createdAt?: string;
  lastSeenAt?: string;
  userAgent?: string;
  ip?: string;
  cookie?: { expires?: string | Date | null };
};

type StoredSessionRow = {
  sid: string;
  sess: StoredSessionData;
  expire: Date | string;
};

export type SessionLifetimePolicy = {
  idleTimeoutMs?: number;
  maxAgeMs?: number;
};

export type SessionTimingSource = {
  createdAt?: string;
  lastSeenAt?: string;
  cookie?: { expires?: string | Date | null };
};

export function resolveSessionCreatedAt(
  sess: SessionTimingSource | undefined,
  nowMs: number,
  maxAgeMs?: number,
): string | undefined {
  if (typeof sess?.createdAt === "string") return sess.createdAt;
  if (maxAgeMs === undefined) return undefined;
  const rawExpires = sess?.cookie?.expires;
  const expiresMs = rawExpires ? new Date(rawExpires).getTime() : Number.NaN;
  if (!Number.isNaN(expiresMs)) {
    return new Date(Math.min(nowMs, expiresMs - maxAgeMs)).toISOString();
  }
  return undefined;
}

export function computeCappedSessionExpireMs(
  sess: SessionTimingSource | undefined,
  nowMs: number,
  maxAgeMs: number,
): number {
  const rawExpires = sess?.cookie?.expires;
  const parsedExpires = rawExpires
    ? new Date(rawExpires).getTime()
    : Number.NaN;
  const rawExpireMs = Number.isNaN(parsedExpires)
    ? nowMs + maxAgeMs
    : parsedExpires;
  const effectiveCreatedAt = resolveSessionCreatedAt(sess, nowMs, maxAgeMs);
  const createdMs = effectiveCreatedAt
    ? Date.parse(effectiveCreatedAt)
    : Number.NaN;
  return Number.isNaN(createdMs)
    ? rawExpireMs
    : Math.min(rawExpireMs, createdMs + maxAgeMs);
}

export function isSessionLifetimeExpired(
  sess: SessionTimingSource | undefined,
  nowMs: number,
  policy: SessionLifetimePolicy = {},
) {
  if (
    policy.idleTimeoutMs !== undefined &&
    typeof sess?.lastSeenAt === "string"
  ) {
    const seenMs = Date.parse(sess.lastSeenAt);
    if (!Number.isNaN(seenMs) && nowMs - seenMs > policy.idleTimeoutMs)
      return true;
  }
  if (policy.maxAgeMs !== undefined) {
    const effectiveCreatedAt = resolveSessionCreatedAt(
      sess,
      nowMs,
      policy.maxAgeMs,
    );
    if (effectiveCreatedAt !== undefined) {
      const createdMs = Date.parse(effectiveCreatedAt);
      if (!Number.isNaN(createdMs) && nowMs - createdMs > policy.maxAgeMs)
        return true;
    }
  }
  return false;
}

function isLiveAccountSessionRow(
  row: StoredSessionRow,
  expectedCredentialVersion: number,
  expectedSessionVersion: number,
  nowMs: number,
  policy: SessionLifetimePolicy = {},
) {
  const expireMs =
    row.expire instanceof Date
      ? row.expire.getTime()
      : Date.parse(String(row.expire));
  if (Number.isNaN(expireMs) || expireMs <= nowMs) return false;
  const sessCredVersion =
    typeof row.sess?.credentialVersion === "number"
      ? row.sess.credentialVersion
      : 0;
  if (sessCredVersion !== expectedCredentialVersion) return false;
  const sessRevokeVersion =
    typeof row.sess?.sessionVersion === "number" ? row.sess.sessionVersion : 0;
  if (sessRevokeVersion !== expectedSessionVersion) return false;
  if (isSessionLifetimeExpired(row.sess, nowMs, policy)) return false;
  return true;
}

export async function assertLiveAccountSession(
  db: Pick<pg.PoolClient, "query">,
  accountId: string,
  sessionId: string,
  expectedCredentialVersion: number,
  idleTimeoutMs?: number,
  expectedSessionVersion = 0,
  maxAgeMs?: number,
  lockRow = false,
) {
  const row = (
    await db.query<StoredSessionRow & { dbNowMs: number }>(
      `SELECT sid, sess, expire,
         (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision AS "dbNowMs"
       FROM session
       WHERE sid = $1
         AND sess->>'accountId' = $2
         AND expire > clock_timestamp()` + (lockRow ? " FOR SHARE" : ""),
      [sessionId, accountId],
    )
  ).rows[0];
  requireThat(
    row &&
      isLiveAccountSessionRow(
        row,
        expectedCredentialVersion,
        expectedSessionVersion,
        Number(row.dbNowMs),
        { idleTimeoutMs, maxAgeMs },
      ),
    401,
    "unauthenticated",
  );
}

// Deletes ALL existing session rows for the account (caller regenerates the
// current browser session so even a previously copied cookie for this browser
// is invalidated) while counting only live other sessions in revokedSessions.
export async function changeAccountPassword(
  pool: pg.Pool,
  accountId: string,
  expectedCredentialVersion: number,
  hashPassword: () => Promise<string>,
  options: {
    expectedSessionVersion?: number;
    currentSessionId?: string;
    revokeApiKeys?: boolean;
    idleTimeoutMs?: number;
    maxAgeMs?: number;
  } = {},
) {
  const expectedSessionVersion = options.expectedSessionVersion ?? 0;
  const newHash = await hashPassword();
  return transaction(pool, async (db) => {
    const updated = (
      await db.query<{ credential_version: number; session_version: number }>(
        `UPDATE accounts
         SET password_hash = $4,
             credential_version = credential_version + 1,
             session_version = session_version + 1
         WHERE id = $1 AND credential_version = $2 AND session_version = $3
         RETURNING credential_version, session_version`,
        [accountId, expectedCredentialVersion, expectedSessionVersion, newHash],
      )
    ).rows[0];
    requireThat(updated, 401, "unauthenticated");

    await db.query(
      "UPDATE password_resets SET code_hash = NULL WHERE account_id = $1",
      [accountId],
    );

    const policy: SessionLifetimePolicy = {
      idleTimeoutMs: options.idleTimeoutMs,
      maxAgeMs: options.maxAgeMs,
    };
    const deleted = (
      await db.query<StoredSessionRow & { unexpired: boolean }>(
        `DELETE FROM session
         WHERE sess->>'accountId' = $1
         RETURNING sid, sess, expire, expire > clock_timestamp() AS unexpired`,
        [accountId],
      )
    ).rows;
    const revokedApiKeys = options.revokeApiKeys
      ? await revokeActiveKeysInTx(db, accountId)
      : 0;
    if (options.currentSessionId !== undefined) {
      await db.query(
        `UPDATE workspace_editor_leases
         SET released_at = clock_timestamp()
         WHERE account_id = $1
           AND released_at IS NULL
           AND session_hash IS DISTINCT FROM $2`,
        [accountId, sessionLeaseHash(options.currentSessionId)],
      );
    } else {
      await db.query(
        `UPDATE workspace_editor_leases
         SET released_at = clock_timestamp()
         WHERE account_id = $1 AND released_at IS NULL`,
        [accountId],
      );
    }
    const dbNowMs = Number(
      (
        await db.query<{ dbNowMs: number }>(
          'SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision AS "dbNowMs"',
        )
      ).rows[0].dbNowMs,
    );
    if (options.currentSessionId !== undefined) {
      requireThat(
        deleted.some(
          (r) =>
            r.sid === options.currentSessionId &&
            r.unexpired &&
            isLiveAccountSessionRow(
              r,
              expectedCredentialVersion,
              expectedSessionVersion,
              dbNowMs,
              policy,
            ),
        ),
        401,
        "unauthenticated",
      );
    }
    const revokedSessions = deleted.filter(
      (r) =>
        r.sid !== options.currentSessionId &&
        r.unexpired &&
        isLiveAccountSessionRow(
          r,
          expectedCredentialVersion,
          expectedSessionVersion,
          dbNowMs,
          policy,
        ),
    ).length;

    return {
      credentialVersion: updated.credential_version,
      sessionVersion: updated.session_version,
      revokedSessions,
      revokedApiKeys,
    };
  });
}

export async function touchAccountSession(
  pool: pg.Pool,
  input: {
    sid: string;
    accountId: string;
    createdAt: string;
    lastSeenAt: string;
    ip: string;
    userAgent?: string;
    expireMs: number;
  },
) {
  await pool
    .query(
      `UPDATE session
       SET sess = (
             sess::jsonb ||
             jsonb_build_object(
               'createdAt', $3::text,
               'lastSeenAt', $4::text,
               'ip', $5::text
             ) ||
             CASE WHEN $6::text IS NOT NULL
               THEN jsonb_build_object('userAgent', $6::text)
               ELSE '{}'::jsonb
             END
           )::json,
           expire = to_timestamp($7)
       WHERE sid = (
         SELECT sid FROM session
         WHERE sid = $1 AND sess->>'accountId' = $2
         FOR NO KEY UPDATE SKIP LOCKED
       )`,
      [
        input.sid,
        input.accountId,
        input.createdAt,
        input.lastSeenAt,
        input.ip,
        input.userAgent ?? null,
        Math.ceil(input.expireMs / 1000),
      ],
    )
    .catch(() => {});
}

export async function listAccountSessions(
  pool: pg.Pool,
  accountId: string,
  currentSessionId?: string,
  idleTimeoutMs?: number,
  maxAgeMs?: number,
): Promise<SessionSummary[]> {
  const account = (
    await pool.query<{ credential_version: number; session_version: number }>(
      "SELECT credential_version, session_version FROM accounts WHERE id = $1",
      [accountId],
    )
  ).rows[0];
  if (!account) return [];
  const rows = (
    await pool.query<StoredSessionRow>(
      `SELECT sid, sess, expire
       FROM session
       WHERE sess->>'accountId' = $1
         AND expire > now()`,
      [accountId],
    )
  ).rows;

  const nowMs = Date.now();
  const policy: SessionLifetimePolicy = { idleTimeoutMs, maxAgeMs };
  return rows
    .filter((row) =>
      isLiveAccountSessionRow(
        row,
        account.credential_version,
        account.session_version,
        nowMs,
        policy,
      ),
    )
    .map((row) => {
      const storeExpireMs = (
        row.expire instanceof Date ? row.expire : new Date(row.expire)
      ).getTime();
      const createdAt =
        resolveSessionCreatedAt(row.sess, nowMs, maxAgeMs) ?? null;
      const lastSeenAt =
        typeof row.sess.lastSeenAt === "string" ? row.sess.lastSeenAt : null;
      const createdMs = createdAt ? Date.parse(createdAt) : Number.NaN;
      const lastSeenMs = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
      let effectiveExpireMs = storeExpireMs;
      if (maxAgeMs !== undefined && !Number.isNaN(createdMs)) {
        effectiveExpireMs = Math.min(effectiveExpireMs, createdMs + maxAgeMs);
      }
      if (idleTimeoutMs !== undefined && !Number.isNaN(lastSeenMs)) {
        effectiveExpireMs = Math.min(
          effectiveExpireMs,
          lastSeenMs + idleTimeoutMs,
        );
      }
      const expiresAt = new Date(effectiveExpireMs).toISOString();
      return {
        id: sessionSummaryKey(row.sid),
        current: Boolean(currentSessionId && row.sid === currentSessionId),
        createdAt,
        lastSeenAt,
        expiresAt,
        userAgent:
          typeof row.sess.userAgent === "string" ? row.sess.userAgent : null,
        ip: typeof row.sess.ip === "string" ? row.sess.ip : null,
      };
    })
    .sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      const aTime = Date.parse(a.lastSeenAt ?? a.createdAt ?? a.expiresAt);
      const bTime = Date.parse(b.lastSeenAt ?? b.createdAt ?? b.expiresAt);
      return bTime - aTime || a.id.localeCompare(b.id);
    });
}

export async function revokeAccountSession(
  pool: pg.Pool,
  accountId: string,
  currentSessionId: string | undefined,
  targetSessionKey: string,
  idleTimeoutMs?: number,
  expectedCredentialVersion?: number,
  expectedSessionVersion?: number,
  maxAgeMs?: number,
) {
  requireThat(
    !currentSessionId ||
      sessionSummaryKey(currentSessionId) !== targetSessionKey,
    422,
    "cannot_revoke_current_session",
  );
  return transaction(pool, async (db) => {
    const account = (
      await db.query<{ credential_version: number; session_version: number }>(
        "SELECT credential_version, session_version FROM accounts WHERE id = $1 FOR SHARE",
        [accountId],
      )
    ).rows[0];
    requireThat(
      account &&
        (expectedCredentialVersion === undefined ||
          account.credential_version === expectedCredentialVersion) &&
        (expectedSessionVersion === undefined ||
          account.session_version === expectedSessionVersion),
      401,
      "unauthenticated",
    );
    if (currentSessionId) {
      await assertLiveAccountSession(
        db,
        accountId,
        currentSessionId,
        account.credential_version,
        idleTimeoutMs,
        account.session_version,
        maxAgeMs,
        true,
      );
    }
    const rows = (
      await db.query<StoredSessionRow>(
        "SELECT sid, sess, expire FROM session WHERE sess->>'accountId' = $1 AND expire > clock_timestamp()",
        [accountId],
      )
    ).rows;
    const nowMs = Number(
      (
        await db.query<{ dbNowMs: number }>(
          'SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision AS "dbNowMs"',
        )
      ).rows[0].dbNowMs,
    );
    const policy: SessionLifetimePolicy = { idleTimeoutMs, maxAgeMs };
    const match = rows.find(
      (r) =>
        sessionSummaryKey(r.sid) === targetSessionKey &&
        isLiveAccountSessionRow(
          r,
          account.credential_version,
          account.session_version,
          nowMs,
          policy,
        ),
    );
    requireThat(match, 404, "unavailable");
    const deleted = await db.query(
      "DELETE FROM session WHERE sid = $1 AND sess->>'accountId' = $2",
      [match.sid, accountId],
    );
    await db.query(
      `UPDATE workspace_editor_leases
       SET released_at = clock_timestamp()
       WHERE account_id = $1
         AND session_hash = $2
         AND released_at IS NULL`,
      [accountId, sessionLeaseHash(match.sid)],
    );
    if (currentSessionId) {
      await assertLiveAccountSession(
        db,
        accountId,
        currentSessionId,
        account.credential_version,
        idleTimeoutMs,
        account.session_version,
        maxAgeMs,
        false,
      );
    }
    return { revoked: (deleted.rowCount ?? 0) > 0 };
  });
}

// Increments session_version (NOT credential_version) so signing out other
// browsers without password confirmation never invalidates a legitimate
// owner's pending SMS password-reset request.
export async function revokeOtherAccountSessions(
  pool: pg.Pool,
  accountId: string,
  currentSessionId: string,
  expectedCredentialVersion: number,
  idleTimeoutMs?: number,
  options: { expectedSessionVersion?: number; maxAgeMs?: number } = {},
) {
  const expectedSessionVersion = options.expectedSessionVersion ?? 0;
  return transaction(pool, async (db) => {
    const updated = (
      await db.query<{ credential_version: number; session_version: number }>(
        `UPDATE accounts
         SET session_version = session_version + 1
         WHERE id = $1 AND credential_version = $2 AND session_version = $3
         RETURNING credential_version, session_version`,
        [accountId, expectedCredentialVersion, expectedSessionVersion],
      )
    ).rows[0];
    requireThat(updated, 401, "unauthenticated");

    const policy: SessionLifetimePolicy = {
      idleTimeoutMs,
      maxAgeMs: options.maxAgeMs,
    };
    const deleted = (
      await db.query<StoredSessionRow & { unexpired: boolean }>(
        `DELETE FROM session
         WHERE sess->>'accountId' = $1
         RETURNING sid, sess, expire, expire > clock_timestamp() AS unexpired`,
        [accountId],
      )
    ).rows;
    const dbNowMs = Number(
      (
        await db.query<{ dbNowMs: number }>(
          'SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision AS "dbNowMs"',
        )
      ).rows[0].dbNowMs,
    );
    requireThat(
      deleted.some(
        (r) =>
          r.sid === currentSessionId &&
          r.unexpired &&
          isLiveAccountSessionRow(
            r,
            expectedCredentialVersion,
            expectedSessionVersion,
            dbNowMs,
            policy,
          ),
      ),
      401,
      "unauthenticated",
    );
    await db.query(
      `UPDATE workspace_editor_leases
       SET released_at = clock_timestamp()
       WHERE account_id = $1
         AND released_at IS NULL
         AND session_hash IS DISTINCT FROM $2`,
      [accountId, sessionLeaseHash(currentSessionId)],
    );
    const revokedCount = deleted.filter(
      (r) =>
        r.sid !== currentSessionId &&
        r.unexpired &&
        isLiveAccountSessionRow(
          r,
          expectedCredentialVersion,
          expectedSessionVersion,
          dbNowMs,
          policy,
        ),
    ).length;
    return {
      credentialVersion: updated.credential_version,
      sessionVersion: updated.session_version,
      revokedCount,
    };
  });
}
