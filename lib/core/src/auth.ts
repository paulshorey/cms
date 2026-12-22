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

export async function findAccountForLogin(pool: pg.Pool, subject: string) {
  const trimmed = subject.trim();
  if (!trimmed) return undefined;
  return (
    await pool.query<{
      id: string;
      auth_subject: string;
      password_hash: string;
      credential_version: number;
    }>(
      "SELECT id,auth_subject,password_hash,credential_version FROM accounts WHERE lower(auth_subject)=lower($1)",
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
    }>(
      "SELECT id,auth_subject,password_hash,credential_version FROM accounts WHERE id=$1",
      [accountId],
    )
  ).rows[0];
}

// Namespace subject keys so blank usernames, invite checks, and real usernames
// (such as "_" or "__invite__") never collide or create a global invite DoS.
function normalizeThrottleInputs(
  subject: string,
  ip: string,
  scope: LoginThrottleScope = "account",
) {
  const safeIp = (ip || "unknown").trim().slice(0, 120) || "unknown";
  if (scope === "invite") {
    return { subjectKey: ("invite:" + safeIp).slice(0, 128), safeIp };
  }
  const trimmed = subject.trim().toLowerCase();
  return {
    subjectKey: trimmed ? ("acct:" + trimmed).slice(0, 128) : "",
    safeIp,
  };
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
  const { subjectKey, safeIp } = normalizeThrottleInputs(subject, ip, scope);
  return transaction(pool, async (db) => {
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
      "DELETE FROM login_attempts WHERE attempted_at <= now() - interval '15 minutes'",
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
) {
  return (
    (
      await pool.query(
        "SELECT 1 FROM accounts WHERE id=$1 AND credential_version=$2",
        [accountId, version],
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

async function revokeActiveKeysInTx(db: pg.PoolClient, accountId: string) {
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
    const { rows } = await db.query<{ id: string }>(
      `UPDATE accounts a
       SET password_hash = $3, credential_version = a.credential_version + 1
       FROM password_resets r
       WHERE ${activeRequest}
       RETURNING a.id`,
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
      if (options.revokeApiKeys) await revokeActiveKeysInTx(db, account.id);
    }
    return Boolean(account);
  });
}

type StoredSessionData = {
  credentialVersion?: number;
  createdAt?: string;
  lastSeenAt?: string;
  userAgent?: string;
  ip?: string;
};

type StoredSessionRow = {
  sid: string;
  sess: StoredSessionData;
  expire: Date | string;
};

function isLiveAccountSessionRow(
  row: StoredSessionRow,
  expectedCredentialVersion: number,
  nowMs: number,
  idleTimeoutMs?: number,
) {
  const expireMs =
    row.expire instanceof Date
      ? row.expire.getTime()
      : Date.parse(String(row.expire));
  if (Number.isNaN(expireMs) || expireMs <= nowMs) return false;
  const sessVersion =
    typeof row.sess?.credentialVersion === "number"
      ? row.sess.credentialVersion
      : 0;
  if (sessVersion !== expectedCredentialVersion) return false;
  if (idleTimeoutMs !== undefined && typeof row.sess?.lastSeenAt === "string") {
    const seenMs = Date.parse(row.sess.lastSeenAt);
    if (!Number.isNaN(seenMs) && nowMs - seenMs > idleTimeoutMs) return false;
  }
  return true;
}

export async function assertLiveAccountSession(
  db: Pick<pg.PoolClient, "query">,
  accountId: string,
  sessionId: string,
  expectedCredentialVersion: number,
  idleTimeoutMs?: number,
) {
  const row = (
    await db.query<StoredSessionRow>(
      "SELECT sid, sess, expire FROM session WHERE sid = $1 AND sess->>'accountId' = $2",
      [sessionId, accountId],
    )
  ).rows[0];
  requireThat(
    row &&
      isLiveAccountSessionRow(
        row,
        expectedCredentialVersion,
        Date.now(),
        idleTimeoutMs,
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
    currentSessionId?: string;
    revokeApiKeys?: boolean;
    idleTimeoutMs?: number;
  } = {},
) {
  const newHash = await hashPassword();
  return transaction(pool, async (db) => {
    const updated = (
      await db.query<{ credential_version: number }>(
        `UPDATE accounts
         SET password_hash = $3, credential_version = credential_version + 1
         WHERE id = $1 AND credential_version = $2
         RETURNING credential_version`,
        [accountId, expectedCredentialVersion, newHash],
      )
    ).rows[0];
    requireThat(updated, 401, "unauthenticated");

    await db.query(
      "UPDATE password_resets SET code_hash = NULL WHERE account_id = $1",
      [accountId],
    );

    const nowMs = Date.now();
    const deleted = (
      await db.query<StoredSessionRow>(
        "DELETE FROM session WHERE sess->>'accountId' = $1 RETURNING sid, sess, expire",
        [accountId],
      )
    ).rows;
    if (options.currentSessionId !== undefined) {
      requireThat(
        deleted.some(
          (r) =>
            r.sid === options.currentSessionId &&
            isLiveAccountSessionRow(
              r,
              expectedCredentialVersion,
              nowMs,
              options.idleTimeoutMs,
            ),
        ),
        401,
        "unauthenticated",
      );
    }
    const revokedSessions = deleted.filter(
      (r) =>
        r.sid !== options.currentSessionId &&
        isLiveAccountSessionRow(
          r,
          expectedCredentialVersion,
          nowMs,
          options.idleTimeoutMs,
        ),
    ).length;
    const revokedApiKeys = options.revokeApiKeys
      ? await revokeActiveKeysInTx(db, accountId)
      : 0;

    return {
      credentialVersion: updated.credential_version,
      revokedSessions,
      revokedApiKeys,
    };
  });
}

export async function listAccountSessions(
  pool: pg.Pool,
  accountId: string,
  currentSessionId?: string,
  idleTimeoutMs?: number,
): Promise<SessionSummary[]> {
  const account = (
    await pool.query<{ credential_version: number }>(
      "SELECT credential_version FROM accounts WHERE id = $1",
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
  return rows
    .filter((row) =>
      isLiveAccountSessionRow(
        row,
        account.credential_version,
        nowMs,
        idleTimeoutMs,
      ),
    )
    .map((row) => {
      const expiresAt = (
        row.expire instanceof Date ? row.expire : new Date(row.expire)
      ).toISOString();
      return {
        id: sessionSummaryKey(row.sid),
        current: Boolean(currentSessionId && row.sid === currentSessionId),
        createdAt:
          typeof row.sess.createdAt === "string" ? row.sess.createdAt : null,
        lastSeenAt:
          typeof row.sess.lastSeenAt === "string" ? row.sess.lastSeenAt : null,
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
) {
  requireThat(
    !currentSessionId ||
      sessionSummaryKey(currentSessionId) !== targetSessionKey,
    422,
    "cannot_revoke_current_session",
  );
  return transaction(pool, async (db) => {
    const account = (
      await db.query<{ credential_version: number }>(
        "SELECT credential_version FROM accounts WHERE id = $1 FOR SHARE",
        [accountId],
      )
    ).rows[0];
    requireThat(
      account &&
        (expectedCredentialVersion === undefined ||
          account.credential_version === expectedCredentialVersion),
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
      );
    }
    const rows = (
      await db.query<StoredSessionRow>(
        "SELECT sid, sess, expire FROM session WHERE sess->>'accountId' = $1 AND expire > now()",
        [accountId],
      )
    ).rows;
    const nowMs = Date.now();
    const match = rows.find(
      (r) =>
        sessionSummaryKey(r.sid) === targetSessionKey &&
        isLiveAccountSessionRow(
          r,
          account.credential_version,
          nowMs,
          idleTimeoutMs,
        ),
    );
    requireThat(match, 404, "unavailable");
    const deleted = await db.query(
      "DELETE FROM session WHERE sid = $1 AND sess->>'accountId' = $2",
      [match.sid, accountId],
    );
    return { revoked: (deleted.rowCount ?? 0) > 0 };
  });
}

export async function revokeOtherAccountSessions(
  pool: pg.Pool,
  accountId: string,
  currentSessionId: string,
  expectedCredentialVersion: number,
  idleTimeoutMs?: number,
) {
  return transaction(pool, async (db) => {
    const updated = (
      await db.query<{ credential_version: number }>(
        `UPDATE accounts
         SET credential_version = credential_version + 1
         WHERE id = $1 AND credential_version = $2
         RETURNING credential_version`,
        [accountId, expectedCredentialVersion],
      )
    ).rows[0];
    requireThat(updated, 401, "unauthenticated");

    const nowMs = Date.now();
    const deleted = (
      await db.query<StoredSessionRow>(
        "DELETE FROM session WHERE sess->>'accountId' = $1 RETURNING sid, sess, expire",
        [accountId],
      )
    ).rows;
    requireThat(
      deleted.some(
        (r) =>
          r.sid === currentSessionId &&
          isLiveAccountSessionRow(
            r,
            expectedCredentialVersion,
            nowMs,
            idleTimeoutMs,
          ),
      ),
      401,
      "unauthenticated",
    );
    const revokedCount = deleted.filter(
      (r) =>
        r.sid !== currentSessionId &&
        isLiveAccountSessionRow(
          r,
          expectedCredentialVersion,
          nowMs,
          idleTimeoutMs,
        ),
    ).length;
    return {
      credentialVersion: updated.credential_version,
      revokedCount,
    };
  });
}
