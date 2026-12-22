import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { access, requireThat, transaction } from "./db.ts";
import type { ApiKeyScope, ApiKeySummary } from "./model.ts";

export const MAX_ACTIVE_API_KEYS = 25;
export const API_KEY_PATTERN = /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export type AuthenticatedApiKey = {
  id: string;
  accountId: string;
  scope: ApiKeyScope;
  allWorkspaces: boolean;
  workspaceIds: string[];
};

export type CreateApiKeyInput = {
  name: string;
  scope: ApiKeyScope;
  allWorkspaces: boolean;
  workspaceIds?: string[];
  expiresAt?: string | null;
};

export async function createApiKey(
  pool: pg.Pool,
  accountId: string,
  input: CreateApiKeyInput,
): Promise<{ key: ApiKeySummary; token: string }> {
  const name = input.name.trim();
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null) {
    const ms = Date.parse(expiresAt);
    requireThat(!Number.isNaN(ms) && ms > Date.now(), 422, "invalid_expiry");
  }
  const uniqueWorkspaces = input.allWorkspaces
    ? []
    : [...new Set(input.workspaceIds ?? [])];
  if (!input.allWorkspaces)
    requireThat(uniqueWorkspaces.length > 0, 422, "workspaces_required");

  const prefixId = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const keyPrefix = `cms_k1_${prefixId}`;
  const token = `${keyPrefix}_${secret}`;
  const tokenHash = hashToken(token);

  const key = await transaction(pool, async (db) => {
    await db.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [
      accountId,
    ]);
    const active = (
      await db.query<{ n: number }>(
        `SELECT count(*)::int n FROM api_keys
         WHERE account_id=$1 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [accountId],
      )
    ).rows[0].n;
    requireThat(active < MAX_ACTIVE_API_KEYS, 422, "api_key_limit");

    const workspaces: { id: string; name: string }[] = [];
    for (const workspaceId of uniqueWorkspaces) {
      const space = await access(
        db,
        accountId,
        workspaceId,
        input.scope === "write" ? "editor" : "viewer",
      );
      workspaces.push({ id: space.id, name: space.name });
    }

    const row = (
      await db.query<{
        id: string;
        name: string;
        keyPrefix: string;
        scope: ApiKeyScope;
        allWorkspaces: boolean;
        createdAt: string;
        expiresAt: string | null;
        lastUsedAt: string | null;
        revokedAt: string | null;
      }>(
        `INSERT INTO api_keys(account_id,name,key_prefix,token_hash,scope,all_workspaces,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         RETURNING id,name,key_prefix "keyPrefix",scope,all_workspaces "allWorkspaces",
           created_at "createdAt",expires_at "expiresAt",last_used_at "lastUsedAt",revoked_at "revokedAt"`,
        [
          accountId,
          name,
          keyPrefix,
          tokenHash,
          input.scope,
          input.allWorkspaces,
          expiresAt,
        ],
      )
    ).rows[0];

    for (const space of workspaces) {
      await db.query(
        "INSERT INTO api_key_workspaces(api_key_id,workspace_id) VALUES($1,$2)",
        [row.id, space.id],
      );
    }

    return { ...row, workspaces };
  });

  return { key, token };
}

export async function listApiKeys(
  pool: pg.Pool,
  accountId: string,
): Promise<ApiKeySummary[]> {
  return transaction(
    pool,
    async (db) => {
      const rows = (
        await db.query<Omit<ApiKeySummary, "workspaces">>(
          `SELECT id,name,key_prefix "keyPrefix",scope,all_workspaces "allWorkspaces",
             created_at "createdAt",expires_at "expiresAt",last_used_at "lastUsedAt",revoked_at "revokedAt"
           FROM api_keys
           WHERE account_id=$1
           ORDER BY (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) DESC, created_at DESC, id`,
          [accountId],
        )
      ).rows;
      if (!rows.length) return [];
      const mappings = (
        await db.query<{ apiKeyId: string; id: string; name: string }>(
          `SELECT kw.api_key_id "apiKeyId", w.id, w.name
           FROM api_key_workspaces kw
           JOIN workspaces w ON w.id = kw.workspace_id
           LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.account_id = $1
           WHERE kw.api_key_id = ANY($2::uuid[])
             AND (w.owner_id = $1 OR m.role IS NOT NULL)
           ORDER BY w.created_at, w.id`,
          [accountId, rows.map((r) => r.id)],
        )
      ).rows;
      const byKey = new Map<string, { id: string; name: string }[]>();
      for (const m of mappings) {
        const list = byKey.get(m.apiKeyId) ?? [];
        list.push({ id: m.id, name: m.name });
        byKey.set(m.apiKeyId, list);
      }
      return rows.map((r) => ({ ...r, workspaces: byKey.get(r.id) ?? [] }));
    },
    true,
  );
}

export async function revokeApiKey(
  pool: pg.Pool,
  accountId: string,
  keyId: string,
) {
  return transaction(pool, async (db) => {
    const existing = (
      await db.query<{ revoked_at: string | null }>(
        "SELECT revoked_at FROM api_keys WHERE id=$1 AND account_id=$2 FOR UPDATE",
        [keyId, accountId],
      )
    ).rows[0];
    requireThat(existing);
    if (!existing.revoked_at) {
      await db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1", [
        keyId,
      ]);
      return { revoked: true };
    }
    return { revoked: false };
  });
}

export async function revokeAllApiKeys(pool: pg.Pool, accountId: string) {
  const result = await pool.query(
    `UPDATE api_keys SET revoked_at=now()
     WHERE account_id=$1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())`,
    [accountId],
  );
  return { revokedCount: result.rowCount ?? 0 };
}

export async function authenticateApiKey(
  pool: pg.Pool,
  token: string,
): Promise<AuthenticatedApiKey | undefined> {
  if (!API_KEY_PATTERN.test(token)) return undefined;
  const row = (
    await pool.query<{
      id: string;
      accountId: string;
      scope: ApiKeyScope;
      allWorkspaces: boolean;
      needsTouch: boolean;
      workspaceIds: string[];
    }>(
      `SELECT k.id, k.account_id "accountId", k.scope, k.all_workspaces "allWorkspaces",
         (k.last_used_at IS NULL OR k.last_used_at < now() - interval '5 minutes') "needsTouch",
         ARRAY(SELECT workspace_id FROM api_key_workspaces WHERE api_key_id = k.id ORDER BY workspace_id) "workspaceIds"
       FROM api_keys k
       WHERE k.token_hash = $1
         AND k.revoked_at IS NULL
         AND (k.expires_at IS NULL OR k.expires_at > now())`,
      [hashToken(token)],
    )
  ).rows[0];
  if (!row) return undefined;

  if (row.needsTouch) {
    await pool
      .query(
        `UPDATE api_keys SET last_used_at = now()
         WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`,
        [row.id],
      )
      .catch(() => {});
  }
  return {
    id: row.id,
    accountId: row.accountId,
    scope: row.scope,
    allWorkspaces: row.allWorkspaces,
    workspaceIds: row.workspaceIds,
  };
}
