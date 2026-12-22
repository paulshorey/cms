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

function normalizeThrottleInputs(subject: string, ip: string) {
  return {
    subjectLower: subject.trim().toLowerCase().slice(0, 128),
    safeIp: (ip || "unknown").trim().slice(0, 128) || "unknown",
  };
}

export async function checkLoginThrottle(
  pool: pg.Pool,
  subject: string,
  ip: string,
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const { subjectLower, safeIp } = normalizeThrottleInputs(subject, ip);
  await pool
    .query(
      "DELETE FROM login_attempts WHERE attempted_at <= now() - interval '15 minutes'",
    )
    .catch(() => {});
  const row = (
    await pool.query<{
      pair_count: number;
      pair_oldest: string | null;
      subject_count: number;
      subject_oldest: string | null;
      ip_count: number;
      ip_oldest: string | null;
    }>(
      `SELECT
         count(*) FILTER (WHERE $1 <> '' AND subject_lower = $1 AND ip = $2)::int AS pair_count,
         min(attempted_at) FILTER (WHERE $1 <> '' AND subject_lower = $1 AND ip = $2) AS pair_oldest,
         count(*) FILTER (WHERE $1 <> '' AND subject_lower = $1)::int AS subject_count,
         min(attempted_at) FILTER (WHERE $1 <> '' AND subject_lower = $1) AS subject_oldest,
         count(*) FILTER (WHERE ip = $2)::int AS ip_count,
         min(attempted_at) FILTER (WHERE ip = $2) AS ip_oldest
       FROM login_attempts
       WHERE (($1 <> '' AND subject_lower = $1) OR ip = $2)
         AND attempted_at > now() - interval '15 minutes'`,
      [subjectLower, safeIp],
    )
  ).rows[0];

  const nowMs = Date.now();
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
  return { allowed: true };
}

export async function recordFailedLoginAttempt(
  pool: pg.Pool,
  subject: string,
  ip: string,
) {
  const { subjectLower, safeIp } = normalizeThrottleInputs(subject, ip);
  await pool.query(
    "INSERT INTO login_attempts(subject_lower, ip) VALUES($1, $2)",
    [subjectLower || "_", safeIp],
  );
}

export async function clearLoginAttemptsForPair(
  pool: pg.Pool,
  subject: string,
  ip: string,
) {
  const { subjectLower, safeIp } = normalizeThrottleInputs(subject, ip);
  if (!subjectLower) return;
  await pool
    .query("DELETE FROM login_attempts WHERE subject_lower = $1 AND ip = $2", [
      subjectLower,
      safeIp,
    ])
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
      if (options.revokeApiKeys) {
        await db.query(
          `UPDATE api_keys SET revoked_at = now()
           WHERE account_id = $1 AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > now())`,
          [account.id],
        );
      }
    }
    return Boolean(account);
  });
}

export async function changeAccountPassword(
  pool: pg.Pool,
  accountId: string,
  hashPassword: () => Promise<string>,
  options: { keepSessionId?: string; revokeApiKeys?: boolean } = {},
) {
  const newHash = await hashPassword();
  return transaction(pool, async (db) => {
    const updated = (
      await db.query<{ credential_version: number }>(
        `UPDATE accounts
         SET password_hash = $2, credential_version = credential_version + 1
         WHERE id = $1
         RETURNING credential_version`,
        [accountId, newHash],
      )
    ).rows[0];
    requireThat(updated, 401, "unauthenticated");

    await db.query(
      "UPDATE password_resets SET code_hash = NULL WHERE account_id = $1",
      [accountId],
    );

    const sessionsResult = options.keepSessionId
      ? await db.query(
          "DELETE FROM session WHERE sess->>'accountId' = $1 AND sid <> $2",
          [accountId, options.keepSessionId],
        )
      : await db.query("DELETE FROM session WHERE sess->>'accountId' = $1", [
          accountId,
        ]);

    let revokedApiKeys = 0;
    if (options.revokeApiKeys) {
      const keysResult = await db.query(
        `UPDATE api_keys SET revoked_at = now()
         WHERE account_id = $1 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [accountId],
      );
      revokedApiKeys = keysResult.rowCount ?? 0;
    }

    return {
      credentialVersion: updated.credential_version,
      revokedSessions: sessionsResult.rowCount ?? 0,
      revokedApiKeys,
    };
  });
}

export async function listAccountSessions(
  pool: pg.Pool,
  accountId: string,
  currentSessionId?: string,
): Promise<SessionSummary[]> {
  const rows = (
    await pool.query<{
      sid: string;
      sess: {
        createdAt?: string;
        lastSeenAt?: string;
        userAgent?: string;
        ip?: string;
      };
      expire: Date | string;
    }>(
      `SELECT sid, sess, expire
       FROM session
       WHERE sess->>'accountId' = $1 AND expire > now()`,
      [accountId],
    )
  ).rows;

  return rows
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
) {
  const rows = (
    await pool.query<{ sid: string }>(
      "SELECT sid FROM session WHERE sess->>'accountId' = $1 AND expire > now()",
      [accountId],
    )
  ).rows;
  const match = rows.find((r) => sessionSummaryKey(r.sid) === targetSessionKey);
  requireThat(match, 404, "unavailable");
  requireThat(
    match.sid !== currentSessionId,
    422,
    "cannot_revoke_current_session",
  );
  const deleted = await pool.query(
    "DELETE FROM session WHERE sid = $1 AND sess->>'accountId' = $2",
    [match.sid, accountId],
  );
  return { revoked: (deleted.rowCount ?? 0) > 0 };
}

export async function revokeOtherAccountSessions(
  pool: pg.Pool,
  accountId: string,
  currentSessionId: string,
) {
  return transaction(pool, async (db) => {
    const updated = (
      await db.query<{ credential_version: number }>(
        `UPDATE accounts
         SET credential_version = credential_version + 1
         WHERE id = $1
         RETURNING credential_version`,
        [accountId],
      )
    ).rows[0];
    requireThat(updated, 401, "unauthenticated");

    const deleted = await db.query(
      "DELETE FROM session WHERE sess->>'accountId' = $1 AND sid <> $2",
      [accountId, currentSessionId],
    );
    return {
      credentialVersion: updated.credential_version,
      revokedCount: deleted.rowCount ?? 0,
    };
  });
}
