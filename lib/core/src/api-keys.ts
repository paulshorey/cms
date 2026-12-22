import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { access, Fault, requireThat, transaction, type DB } from "./db.ts";
import { assertLiveAccountSession, revokeActiveKeysInTx } from "./auth.ts";
import { active, fileColumns } from "./read.ts";
import {
  label,
  type ApiKeyScope,
  type ApiKeySummary,
  type FileInfo,
} from "./model.ts";

export const MAX_ACTIVE_API_KEYS = 25;
export const WORKSPACE_API_KEY_PATTERN =
  /^cms_k1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
export const SUBTREE_API_KEY_PATTERN = /^cms_s1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
export const API_KEY_PATTERN = /^cms_[ks]1_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

// Subtree-restricted credentials use a distinct cms_s1_ prefix so pre-007
// releases reject them instead of misinterpreting them as full-workspace keys.
function generateToken(subtreeScoped = false) {
  const prefixId = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const kind = subtreeScoped ? "cms_s1" : "cms_k1";
  const keyPrefix = `${kind}_${prefixId}`;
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

function validateFutureExpiry(expiresAt: string | null) {
  if (expiresAt !== null) {
    const ms = Date.parse(expiresAt);
    requireThat(!Number.isNaN(ms) && ms > Date.now(), 422, "invalid_expiry");
  }
}

async function insertVerifiedApiKey(
  db: DB,
  accountId: string,
  spec: {
    name: string;
    scope: ApiKeyScope;
    allWorkspaces: boolean;
    workspaceIds: string[];
    rootItemId: string | null;
    expiresAt: string | null;
    keyPrefix: string;
    tokenHash: string;
  },
): Promise<ApiKeySummary> {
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
  for (const workspaceId of spec.workspaceIds) {
    const space = await access(
      db,
      accountId,
      workspaceId,
      spec.scope === "write" ? "editor" : "viewer",
    );
    workspaces.push({ id: space.id, name: space.name });
  }

  let rootItemLabel: string | null = null;
  if (spec.rootItemId !== null) {
    requireThat(
      !spec.allWorkspaces && spec.workspaceIds.length === 1,
      422,
      "invalid_root_scope",
    );
    const rootItem = await active(db, spec.workspaceIds[0], spec.rootItemId);
    const files = (
      await db.query<FileInfo>(
        `SELECT ${fileColumns} FROM attachments a
         WHERE workspace_id=$1 AND item_id=$2 AND removed_at IS NULL
         ORDER BY a.import_order NULLS LAST,a.created_at,a.id LIMIT 1`,
        [spec.workspaceIds[0], spec.rootItemId],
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
        spec.name,
        spec.keyPrefix,
        spec.tokenHash,
        spec.scope,
        spec.allWorkspaces,
        spec.rootItemId,
        spec.expiresAt,
      ],
    )
  ).rows[0];

  for (const space of workspaces) {
    await db.query(
      "INSERT INTO api_key_workspaces(api_key_id,workspace_id) VALUES($1,$2)",
      [row.id, space.id],
    );
  }

  return { ...row, workspaces, inaccessibleWorkspaces: 0, rootItemLabel };
}

export type ApiKeySessionGuard = {
  expectedCredentialVersion: number;
  expectedSessionVersion?: number;
  currentSessionId?: string;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
};

export type WriteCredentialGuard =
  | {
      mode: "api_key";
      apiKeyId: string;
      needScope?: ApiKeyScope;
      rootItemId?: string | null;
    }
  | ({
      mode: "session";
    } & ApiKeySessionGuard);

export async function assertLiveWriteCredential(
  db: DB,
  accountId: string,
  workspaceId: string | undefined,
  guard?: WriteCredentialGuard,
  lockRows = true,
) {
  if (!guard) return;
  if (guard.mode === "api_key") {
    const needScope = guard.needScope ?? "write";
    const row = (
      await db.query<{
        scope: ApiKeyScope;
        rootItemId: string | null;
      }>(
        `SELECT k.scope, k.root_item_id "rootItemId"
         FROM api_keys k
         WHERE k.id = $1
           AND k.account_id = $2
           AND k.revoked_at IS NULL
           AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())
           AND ($3::uuid IS NULL OR k.all_workspaces OR EXISTS (
             SELECT 1 FROM api_key_workspaces kw
             WHERE kw.api_key_id = k.id AND kw.workspace_id = $3
           ))` + (lockRows ? " FOR SHARE" : ""),
        [guard.apiKeyId, accountId, workspaceId ?? null],
      )
    ).rows[0];
    requireThat(row, 401, "invalid_token");
    if (needScope === "write") {
      requireThat(row.scope === "write", 403, "insufficient_scope");
    }
    requireThat(
      (row.rootItemId ?? null) === (guard.rootItemId ?? null),
      401,
      "invalid_token",
    );
    return;
  }

  const account = (
    await db.query<{ credential_version: number; session_version: number }>(
      "SELECT credential_version, session_version FROM accounts WHERE id=$1" +
        (lockRows ? " FOR SHARE" : ""),
      [accountId],
    )
  ).rows[0];
  requireThat(
    account &&
      account.credential_version === guard.expectedCredentialVersion &&
      (guard.expectedSessionVersion === undefined ||
        account.session_version === guard.expectedSessionVersion),
    401,
    "unauthenticated",
  );
  if (guard.currentSessionId) {
    await assertLiveAccountSession(
      db,
      accountId,
      guard.currentSessionId,
      account.credential_version,
      guard.idleTimeoutMs,
      account.session_version,
      guard.maxAgeMs,
      lockRows,
    );
  }
}

export async function finalizeLiveWriteCredential(
  db: DB,
  actorId: string,
  workspaceId: string | undefined,
  guard: WriteCredentialGuard | undefined,
) {
  await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  await assertLiveWriteCredential(db, actorId, workspaceId, guard, false);
}

export async function withLiveWriteCredential<T>(
  db: DB,
  actorId: string,
  workspaceId: string | undefined,
  guard: WriteCredentialGuard | undefined,
  run: () => Promise<T>,
): Promise<T> {
  await assertLiveWriteCredential(db, actorId, workspaceId, guard, true);
  const result = await run();
  await finalizeLiveWriteCredential(db, actorId, workspaceId, guard);
  return result;
}

async function lockVerifiedAccount(
  db: DB,
  accountId: string,
  sessionGuard?: ApiKeySessionGuard,
) {
  const account = (
    await db.query<{ credential_version: number; session_version: number }>(
      "SELECT credential_version, session_version FROM accounts WHERE id=$1 FOR NO KEY UPDATE",
      [accountId],
    )
  ).rows[0];
  requireThat(
    account &&
      (sessionGuard === undefined ||
        (account.credential_version ===
          sessionGuard.expectedCredentialVersion &&
          (sessionGuard.expectedSessionVersion === undefined ||
            account.session_version === sessionGuard.expectedSessionVersion))),
    401,
    "unauthenticated",
  );
  if (sessionGuard?.currentSessionId) {
    await assertLiveAccountSession(
      db,
      accountId,
      sessionGuard.currentSessionId,
      account.credential_version,
      sessionGuard.idleTimeoutMs,
      account.session_version,
      sessionGuard.maxAgeMs,
      true,
    );
  }
  return account;
}

async function withVerifiedAccount<T>(
  db: DB,
  accountId: string,
  sessionGuard: ApiKeySessionGuard | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const account = await lockVerifiedAccount(db, accountId, sessionGuard);
  const result = await run();
  await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  if (sessionGuard?.currentSessionId) {
    await assertLiveAccountSession(
      db,
      accountId,
      sessionGuard.currentSessionId,
      account.credential_version,
      sessionGuard.idleTimeoutMs,
      account.session_version,
      sessionGuard.maxAgeMs,
      false,
    );
  }
  return result;
}

export async function createApiKey(
  pool: pg.Pool,
  accountId: string,
  input: CreateApiKeyInput,
  sessionGuard?: ApiKeySessionGuard,
): Promise<{ key: ApiKeySummary; token: string }> {
  const name = input.name.trim();
  const expiresAt = input.expiresAt ?? null;
  validateFutureExpiry(expiresAt);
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

  const { keyPrefix, token, tokenHash } = generateToken(rootItemId !== null);
  const key = await transaction(pool, (db) =>
    withVerifiedAccount(db, accountId, sessionGuard, () =>
      insertVerifiedApiKey(db, accountId, {
        name,
        scope: input.scope,
        allWorkspaces: input.allWorkspaces,
        workspaceIds: uniqueWorkspaces,
        rootItemId,
        expiresAt,
        keyPrefix,
        tokenHash,
      }),
    ),
  );

  return { key, token };
}

export async function rotateApiKey(
  pool: pg.Pool,
  accountId: string,
  keyId: string,
  options: {
    expiresAt?: string | null;
    sessionGuard?: ApiKeySessionGuard;
    expectedScope?: ApiKeyScope;
    expectedAllWorkspaces?: boolean;
    expectedWorkspaceIds?: string[];
    expectedRootItemId?: string | null;
  } = {},
): Promise<{ key: ApiKeySummary; token: string; revokedKeyId: string }> {
  if (options.expiresAt !== undefined) validateFutureExpiry(options.expiresAt);

  const { key, token } = await transaction(pool, (db) =>
    withVerifiedAccount(db, accountId, options.sessionGuard, async () => {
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
           FOR NO KEY UPDATE`,
          [keyId, accountId],
        )
      ).rows[0];
      requireThat(existing);
      requireThat(!existing.revokedAt, 409, "key_already_revoked");

      const {
        keyPrefix,
        token: nextToken,
        tokenHash,
      } = generateToken(existing.rootItemId !== null);

      const workspaceIds = existing.allWorkspaces
        ? []
        : (
            await db.query<{ workspace_id: string }>(
              "SELECT workspace_id FROM api_key_workspaces WHERE api_key_id=$1 ORDER BY workspace_id",
              [keyId],
            )
          ).rows.map((r) => r.workspace_id);

      if (
        (options.expectedScope !== undefined &&
          options.expectedScope !== existing.scope) ||
        (options.expectedAllWorkspaces !== undefined &&
          options.expectedAllWorkspaces !== existing.allWorkspaces) ||
        (options.expectedRootItemId !== undefined &&
          options.expectedRootItemId !== existing.rootItemId)
      ) {
        throw new Fault(409, "scope_changed");
      }
      if (options.expectedWorkspaceIds !== undefined) {
        requireThat(!existing.allWorkspaces, 409, "scope_changed");
        const expectedSorted = [
          ...new Set(options.expectedWorkspaceIds),
        ].sort();
        const actualSorted = [...workspaceIds].sort();
        if (
          expectedSorted.length !== actualSorted.length ||
          expectedSorted.some((id, i) => id !== actualSorted[i])
        ) {
          throw new Fault(409, "scope_changed");
        }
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

      await db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1", [
        keyId,
      ]);

      let summary: ApiKeySummary;
      try {
        summary = await insertVerifiedApiKey(db, accountId, {
          name: existing.name,
          scope: existing.scope,
          allWorkspaces: existing.allWorkspaces,
          workspaceIds,
          rootItemId: existing.rootItemId,
          expiresAt: nextExpiresAt,
          keyPrefix,
          tokenHash,
        });
      } catch (err) {
        if (
          err instanceof Fault &&
          ((err.status === 404 && err.code === "unavailable") ||
            (err.status === 403 && err.code === "forbidden"))
        ) {
          throw new Fault(409, "scope_unavailable");
        }
        throw err;
      }
      return { key: summary, token: nextToken };
    }),
  );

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
          Omit<
            ApiKeySummary,
            "workspaces" | "inaccessibleWorkspaces" | "rootItemLabel"
          >
        >(
          `SELECT k.id, k.name, k.key_prefix "keyPrefix", k.scope, k.all_workspaces "allWorkspaces",
             k.root_item_id "rootItemId", k.created_at "createdAt", k.expires_at "expiresAt",
             k.last_used_at "lastUsedAt", k.last_used_ip "lastUsedIp", k.revoked_at "revokedAt"
           FROM api_keys k
           WHERE k.account_id = $1
           ORDER BY (k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())) DESC,
             k.created_at DESC, k.id`,
          [accountId],
        )
      ).rows;
      if (!rows.length) return [];
      const mappings = (
        await db.query<{
          apiKeyId: string;
          id: string | null;
          name: string | null;
          accessible: boolean;
        }>(
          `SELECT kw.api_key_id "apiKeyId",
             CASE WHEN (w.owner_id = $1 OR m.role IS NOT NULL) THEN w.id ELSE NULL END AS id,
             CASE WHEN (w.owner_id = $1 OR m.role IS NOT NULL) THEN w.name ELSE NULL END AS name,
             (w.owner_id IS NOT NULL AND (w.owner_id = $1 OR m.role IS NOT NULL)) AS accessible
           FROM api_key_workspaces kw
           LEFT JOIN workspaces w ON w.id = kw.workspace_id
           LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.account_id = $1
           WHERE kw.api_key_id = ANY($2::uuid[])
           ORDER BY w.created_at, w.id`,
          [accountId, rows.map((r) => r.id)],
        )
      ).rows;
      const byKey = new Map<string, { id: string; name: string }[]>();
      const inaccessibleByKey = new Map<string, number>();
      for (const m of mappings) {
        if (m.accessible && m.id && m.name) {
          const list = byKey.get(m.apiKeyId) ?? [];
          list.push({ id: m.id, name: m.name });
          byKey.set(m.apiKeyId, list);
        } else {
          inaccessibleByKey.set(
            m.apiKeyId,
            (inaccessibleByKey.get(m.apiKeyId) ?? 0) + 1,
          );
        }
      }
      const rootIds = [
        ...new Set(
          rows
            .map((r) => r.rootItemId)
            .filter((id): id is string => id !== null),
        ),
      ];
      const labelByRoot = new Map<string, string>();
      if (rootIds.length) {
        const rootRows = (
          await db.query<{
            id: string;
            body: string;
            fileName: string | null;
          }>(
            `WITH target_roots AS (
               SELECT ri.id, ri.workspace_id, ri.body
               FROM items ri
               JOIN workspaces rw ON rw.id = ri.workspace_id
               LEFT JOIN workspace_members rm ON rm.workspace_id = rw.id AND rm.account_id = $1
               WHERE ri.id = ANY($2::uuid[])
                 AND (rw.owner_id = $1 OR rm.role IS NOT NULL)
             ),
             visible_workspaces AS (
               SELECT DISTINCT workspace_id FROM target_roots
             ),
             visible_active AS (
               SELECT vw.workspace_id, av.id
               FROM visible_workspaces vw
               CROSS JOIN LATERAL active_ids(vw.workspace_id) av
             )
             SELECT tr.id, tr.body,
               (SELECT a.original_name FROM attachments a
                WHERE a.workspace_id = tr.workspace_id AND a.item_id = tr.id AND a.removed_at IS NULL
                ORDER BY a.import_order NULLS LAST, a.created_at, a.id LIMIT 1) AS "fileName"
             FROM target_roots tr
             JOIN visible_active va ON va.workspace_id = tr.workspace_id AND va.id = tr.id`,
            [accountId, rootIds],
          )
        ).rows;
        for (const root of rootRows) {
          labelByRoot.set(
            root.id,
            label(
              { body: root.body },
              root.fileName ? [{ originalName: root.fileName }] : [],
            ),
          );
        }
      }
      return rows.map((r) => ({
        ...r,
        workspaces: byKey.get(r.id) ?? [],
        inaccessibleWorkspaces: r.allWorkspaces
          ? 0
          : (inaccessibleByKey.get(r.id) ?? 0),
        rootItemLabel: r.rootItemId
          ? (labelByRoot.get(r.rootItemId) ?? null)
          : null,
      }));
    },
    true,
  );
}

export async function revokeApiKey(
  pool: pg.Pool,
  accountId: string,
  keyId: string,
  sessionGuard?: ApiKeySessionGuard,
) {
  return transaction(pool, (db) =>
    withVerifiedAccount(db, accountId, sessionGuard, async () => {
      const existing = (
        await db.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM api_keys WHERE id=$1 AND account_id=$2 FOR NO KEY UPDATE",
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
    }),
  );
}

export async function revokeAllApiKeys(
  pool: pg.Pool,
  accountId: string,
  sessionGuard?: ApiKeySessionGuard,
) {
  return transaction(pool, (db) =>
    withVerifiedAccount(db, accountId, sessionGuard, async () => {
      const revokedCount = await revokeActiveKeysInTx(db, accountId);
      return { revokedCount };
    }),
  );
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
         (k.last_used_at IS NULL OR k.last_used_at < clock_timestamp() - interval '5 minutes') "needsTouch",
         ARRAY(SELECT workspace_id FROM api_key_workspaces WHERE api_key_id = k.id ORDER BY workspace_id) "workspaceIds"
       FROM api_keys k
       WHERE k.token_hash = $1
         AND k.revoked_at IS NULL
         AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())`,
      [hashToken(token)],
    )
  ).rows[0];
  if (!row) return undefined;
  const isSubtreeToken = SUBTREE_API_KEY_PATTERN.test(token);
  if (isSubtreeToken !== (row.rootItemId !== null)) return undefined;

  if (row.needsTouch || (safeIp && row.lastUsedIp !== safeIp)) {
    const touched = await pool
      .query<{ live: boolean }>(
        `UPDATE api_keys
         SET last_used_at = clock_timestamp(), last_used_ip = COALESCE($2, last_used_ip)
         WHERE id = $1
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > clock_timestamp())
           AND (last_used_at IS NULL
             OR last_used_at < clock_timestamp() - interval '5 minutes'
             OR ($2::text IS NOT NULL AND last_used_ip IS DISTINCT FROM $2::text))
         RETURNING (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp())) AS live`,
        [row.id, safeIp],
      )
      .catch(() => undefined);
    if (touched && (touched.rowCount ?? 0) > 0) {
      if (!touched.rows[0]?.live) return undefined;
    } else {
      // Distinguish a harmless concurrent metadata refresh from a revocation,
      // rotation, or expiration that committed while UPDATE waited on the row lock.
      const stillValid = (
        await pool.query<{ ok: number }>(
          `SELECT 1 AS ok
           FROM api_keys
           WHERE id = $1
             AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
          [row.id],
        )
      ).rows[0];
      if (!stillValid) return undefined;
    }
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
