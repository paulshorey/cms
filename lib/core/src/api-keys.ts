import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { access, requireThat, transaction } from "./db.ts";
import { active, fileColumns } from "./read.ts";
import {
  label,
  type ApiKeyScope,
  type ApiKeySummary,
  type FileInfo,
} from "./model.ts";

export const MAX_ACTIVE_API_KEYS = 25;
export const API_KEY_PATTERN = /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

function generateToken() {
  const prefixId = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const keyPrefix = `cms_k1_${prefixId}`;
  const token = `${keyPrefix}_${secret}`;
  return { keyPrefix, token, tokenHash: hashToken(token) };
}

export type AuthenticatedApiKey = {
  id: string;
  accountId: string;
  scope: ApiKeyScope;
  allWorkspaces: boolean;
  workspaceIds: string[];
  rootItemId: string | null;
};

export type CreateApiKeyInput = {
  name: string;
  scope: ApiKeyScope;
  allWorkspaces: boolean;
  workspaceIds?: string[];
  rootItemId?: string | null;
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
  const rootItemId = input.rootItemId ?? null;
  if (rootItemId !== null) {
    requireThat(
      !input.allWorkspaces && uniqueWorkspaces.length === 1,
      422,
      "invalid_root_scope",
    );
  }

  const { keyPrefix, token, tokenHash } = generateToken();

  const key = await transaction(pool, async (db) => {
    await db.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [
      accountId,
    ]);
    const activeCount = (
      await db.query<{ n: number }>(
        `SELECT count(*)::int n FROM api_keys
         WHERE account_id=$1 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [accountId],
      )
    ).rows[0].n;
    requireThat(activeCount < MAX_ACTIVE_API_KEYS, 422, "api_key_limit");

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

    let rootItemLabel: string | null = null;
    if (rootItemId !== null) {
      const rootItem = await active(db, uniqueWorkspaces[0], rootItemId);
      const files = (
        await db.query<FileInfo>(
          `SELECT ${fileColumns} FROM attachments a
           WHERE workspace_id=$1 AND item_id=$2 AND removed_at IS NULL
           ORDER BY a.import_order NULLS LAST,a.created_at,a.id LIMIT 1`,
          [uniqueWorkspaces[0], rootItemId],
        )
      ).rows;
      rootItemLabel = label(rootItem, files);
    }

    const row = (
      await db.query<{
        id: string;
        name: string;
        keyPrefix: string;
        scope: ApiKeyScope;
        allWorkspaces: boolean;
        rootItemId: string | null;
        createdAt: string;
        expiresAt: string | null;
        lastUsedAt: string | null;
        lastUsedIp: string | null;
        revokedAt: string | null;
      }>(
        `INSERT INTO api_keys(account_id,name,key_prefix,token_hash,scope,all_workspaces,root_item_id,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id,name,key_prefix "keyPrefix",scope,all_workspaces "allWorkspaces",
           root_item_id "rootItemId",created_at "createdAt",expires_at "expiresAt",
           last_used_at "lastUsedAt",last_used_ip "lastUsedIp",revoked_at "revokedAt"`,
        [
          accountId,
          name,
          keyPrefix,
          tokenHash,
          input.scope,
          input.allWorkspaces,
          rootItemId,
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

    return { ...row, workspaces, rootItemLabel };
  });

  return { key, token };
}

export async function rotateApiKey(
  pool: pg.Pool,
  accountId: string,
  keyId: string,
  options: { expiresAt?: string | null } = {},
): Promise<{ key: ApiKeySummary; token: string; revokedKeyId: string }> {
  if (options.expiresAt !== undefined && options.expiresAt !== null) {
    const ms = Date.parse(options.expiresAt);
    requireThat(!Number.isNaN(ms) && ms > Date.now(), 422, "invalid_expiry");
  }

  const { keyPrefix, token, tokenHash } = generateToken();

  const key = await transaction(pool, async (db) => {
    await db.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [
      accountId,
    ]);
    const existing = (
      await db.query<{
        id: string;
        name: string;
        scope: ApiKeyScope;
        allWorkspaces: boolean;
        rootItemId: string | null;
        createdAt: string;
        expiresAt: string | null;
        revokedAt: string | null;
      }>(
        `SELECT id, name, scope, all_workspaces "allWorkspaces", root_item_id "rootItemId",
           created_at "createdAt", expires_at "expiresAt", revoked_at "revokedAt"
         FROM api_keys
         WHERE id=$1 AND account_id=$2
         FOR UPDATE`,
        [keyId, accountId],
      )
    ).rows[0];
    requireThat(existing);
    requireThat(!existing.revokedAt, 409, "key_already_revoked");

    const workspaceIds = existing.allWorkspaces
      ? []
      : (
          await db.query<{ workspace_id: string }>(
            "SELECT workspace_id FROM api_key_workspaces WHERE api_key_id=$1 ORDER BY workspace_id",
            [keyId],
          )
        ).rows.map((r) => r.workspace_id);

    const workspaces: { id: string; name: string }[] = [];
    for (const workspaceId of workspaceIds) {
      const space = await access(
        db,
        accountId,
        workspaceId,
        existing.scope === "write" ? "editor" : "viewer",
      );
      workspaces.push({ id: space.id, name: space.name });
    }

    let rootItemLabel: string | null = null;
    if (existing.rootItemId !== null) {
      requireThat(
        !existing.allWorkspaces && workspaceIds.length === 1,
        422,
        "invalid_root_scope",
      );
      const rootItem = await active(db, workspaceIds[0], existing.rootItemId);
      const files = (
        await db.query<FileInfo>(
          `SELECT ${fileColumns} FROM attachments a
           WHERE workspace_id=$1 AND item_id=$2 AND removed_at IS NULL
           ORDER BY a.import_order NULLS LAST,a.created_at,a.id LIMIT 1`,
          [workspaceIds[0], existing.rootItemId],
        )
      ).rows;
      rootItemLabel = label(rootItem, files);
    }

    let nextExpiresAt: string | null;
    if (options.expiresAt !== undefined) {
      nextExpiresAt = options.expiresAt;
    } else if (existing.expiresAt) {
      const durationMs = Math.max(
        86_400_000,
        Date.parse(existing.expiresAt) - Date.parse(existing.createdAt),
      );
      nextExpiresAt = new Date(Date.now() + durationMs).toISOString();
    } else {
      nextExpiresAt = null;
    }

    await db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1", [keyId]);

    const activeCount = (
      await db.query<{ n: number }>(
        `SELECT count(*)::int n FROM api_keys
         WHERE account_id=$1 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [accountId],
      )
    ).rows[0].n;
    requireThat(activeCount < MAX_ACTIVE_API_KEYS, 422, "api_key_limit");

    const row = (
      await db.query<{
        id: string;
        name: string;
        keyPrefix: string;
        scope: ApiKeyScope;
        allWorkspaces: boolean;
        rootItemId: string | null;
        createdAt: string;
        expiresAt: string | null;
        lastUsedAt: string | null;
        lastUsedIp: string | null;
        revokedAt: string | null;
      }>(
        `INSERT INTO api_keys(account_id,name,key_prefix,token_hash,scope,all_workspaces,root_item_id,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id,name,key_prefix "keyPrefix",scope,all_workspaces "allWorkspaces",
           root_item_id "rootItemId",created_at "createdAt",expires_at "expiresAt",
           last_used_at "lastUsedAt",last_used_ip "lastUsedIp",revoked_at "revokedAt"`,
        [
          accountId,
          existing.name,
          keyPrefix,
          tokenHash,
          existing.scope,
          existing.allWorkspaces,
          existing.rootItemId,
          nextExpiresAt,
        ],
      )
    ).rows[0];

    for (const space of workspaces) {
      await db.query(
        "INSERT INTO api_key_workspaces(api_key_id,workspace_id) VALUES($1,$2)",
        [row.id, space.id],
      );
    }

    return { ...row, workspaces, rootItemLabel };
  });

  return { key, token, revokedKeyId: keyId };
}

export async function listApiKeys(
  pool: pg.Pool,
  accountId: string,
): Promise<ApiKeySummary[]> {
  return transaction(
    pool,
    async (db) => {
      const rows = (
        await db.query<
          Omit<ApiKeySummary, "workspaces" | "rootItemLabel"> & {
            rootBody: string | null;
            rootFile: string | null;
          }
        >(
          `SELECT k.id, k.name, k.key_prefix "keyPrefix", k.scope, k.all_workspaces "allWorkspaces",
             k.root_item_id "rootItemId", k.created_at "createdAt", k.expires_at "expiresAt",
             k.last_used_at "lastUsedAt", k.last_used_ip "lastUsedIp", k.revoked_at "revokedAt",
             CASE
               WHEN k.root_item_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM items ri
                 JOIN workspaces rw ON rw.id = ri.workspace_id
                 LEFT JOIN workspace_members rm ON rm.workspace_id = rw.id AND rm.account_id = $1
                 WHERE ri.id = k.root_item_id AND (rw.owner_id = $1 OR rm.role IS NOT NULL)
               ) THEN (SELECT ri.body FROM items ri WHERE ri.id = k.root_item_id)
               ELSE NULL
             END AS "rootBody",
             CASE
               WHEN k.root_item_id IS NOT NULL THEN (
                 SELECT a.original_name FROM attachments a
                 JOIN workspaces rw ON rw.id = a.workspace_id
                 LEFT JOIN workspace_members rm ON rm.workspace_id = rw.id AND rm.account_id = $1
                 WHERE a.item_id = k.root_item_id AND a.removed_at IS NULL
                   AND (rw.owner_id = $1 OR rm.role IS NOT NULL)
                 ORDER BY a.import_order NULLS LAST, a.created_at, a.id LIMIT 1
               )
               ELSE NULL
             END AS "rootFile"
           FROM api_keys k
           WHERE k.account_id = $1
           ORDER BY (k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())) DESC,
             k.created_at DESC, k.id`,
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
      return rows.map(({ rootBody, rootFile, ...r }) => {
        let rootItemLabel: string | null = null;
        if (r.rootItemId) {
          const line = (rootBody ?? "")
            .trim()
            .split(/\r?\n/, 1)[0]
            .slice(0, 90);
          rootItemLabel = line || rootFile || "Untitled";
        }
        return {
          ...r,
          workspaces: byKey.get(r.id) ?? [],
          rootItemLabel,
        };
      });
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
  clientIp?: string,
): Promise<AuthenticatedApiKey | undefined> {
  if (!API_KEY_PATTERN.test(token)) return undefined;
  const safeIp = clientIp ? clientIp.trim().slice(0, 128) || null : null;
  const row = (
    await pool.query<{
      id: string;
      accountId: string;
      scope: ApiKeyScope;
      allWorkspaces: boolean;
      rootItemId: string | null;
      lastUsedIp: string | null;
      needsTouch: boolean;
      workspaceIds: string[];
    }>(
      `SELECT k.id, k.account_id "accountId", k.scope, k.all_workspaces "allWorkspaces",
         k.root_item_id "rootItemId", k.last_used_ip "lastUsedIp",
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

  if (row.needsTouch || (safeIp && row.lastUsedIp !== safeIp)) {
    await pool
      .query(
        `UPDATE api_keys
         SET last_used_at = now(), last_used_ip = COALESCE($2, last_used_ip)
         WHERE id = $1
           AND (last_used_at IS NULL
             OR last_used_at < now() - interval '5 minutes'
             OR ($2::text IS NOT NULL AND last_used_ip IS DISTINCT FROM $2::text))`,
        [row.id, safeIp],
      )
      .catch(() => {});
  }
  return {
    id: row.id,
    accountId: row.accountId,
    scope: row.scope,
    allWorkspaces: row.allWorkspaces,
    workspaceIds: row.workspaceIds,
    rootItemId: row.rootItemId,
  };
}
