import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { transaction } from "./db.ts";

const hashCode = (code: string) =>
  createHash("sha256").update(code).digest("hex");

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
    }
    return Boolean(account);
  });
}
