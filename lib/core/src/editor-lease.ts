import type pg from "pg";
import { access, Fault, transaction, type DB } from "./db.ts";
import { sessionLeaseHash } from "./auth.ts";
import {
  assertLiveWriteCredential,
  finalizeLiveWriteCredential,
  type WriteCredentialGuard,
} from "./api-keys.ts";
import type { EditorLeaseStatus } from "./model.ts";

type LeaseRow = {
  editorId: string;
  sessionHash: string | null;
  epoch: string;
  claimedAt: string;
  releasedAt: string | null;
};

export async function getEditorLease(
  pool: pg.Pool,
  actor: string,
  workspaceId: string,
  editorId?: string,
): Promise<EditorLeaseStatus> {
  return transaction(
    pool,
    async (db) => {
      await access(db, actor, workspaceId, "viewer");
      const row = (
        await db.query<Omit<LeaseRow, "sessionHash">>(
          `SELECT editor_id AS "editorId",
                  epoch::text AS epoch,
                  claimed_at AS "claimedAt",
                  released_at AS "releasedAt"
           FROM workspace_editor_leases
           WHERE workspace_id = $1 AND account_id = $2`,
          [workspaceId, actor],
        )
      ).rows[0];
      if (!row) {
        return {
          workspaceId,
          active: false,
          owner: false,
          epoch: "0",
          claimedAt: null,
        };
      }
      const active = row.releasedAt === null;
      return {
        workspaceId,
        active,
        owner: active && Boolean(editorId) && row.editorId === editorId,
        epoch: row.epoch,
        claimedAt: row.claimedAt,
      };
    },
    true,
  );
}

export async function claimEditorLease(
  pool: pg.Pool,
  actor: string,
  workspaceId: string,
  input: {
    editorId: string;
    previousEditorId?: string;
    force?: boolean;
  },
  credentialGuard?: WriteCredentialGuard,
): Promise<EditorLeaseStatus> {
  return transaction(pool, async (db) => {
    await access(db, actor, workspaceId, "editor", true);
    await assertLiveWriteCredential(db, actor, workspaceId, credentialGuard);
    const sessionHash =
      credentialGuard?.mode === "session" && credentialGuard.currentSessionId
        ? sessionLeaseHash(credentialGuard.currentSessionId)
        : null;
    const existing = (
      await db.query<LeaseRow>(
        `SELECT editor_id AS "editorId",
                session_hash AS "sessionHash",
                epoch::text AS epoch,
                claimed_at AS "claimedAt",
                released_at AS "releasedAt"
         FROM workspace_editor_leases
         WHERE workspace_id = $1 AND account_id = $2
         FOR UPDATE`,
        [workspaceId, actor],
      )
    ).rows[0];

    if (!existing) {
      // access(..., true) holds FOR NO KEY UPDATE on workspaces, serializing
      // concurrent first-time claims for the same workspace without PK races.
      const inserted = (
        await db.query<{ epoch: string; claimedAt: string }>(
          `INSERT INTO workspace_editor_leases(
             workspace_id, account_id, editor_id, session_hash, epoch, claimed_at, released_at
           )
           VALUES ($1, $2, $3, $4, 1, clock_timestamp(), NULL)
           RETURNING epoch::text AS epoch, claimed_at AS "claimedAt"`,
          [workspaceId, actor, input.editorId, sessionHash],
        )
      ).rows[0];
      await finalizeLiveWriteCredential(
        db,
        actor,
        workspaceId,
        credentialGuard,
      );
      return {
        workspaceId,
        active: true,
        owner: true,
        epoch: inserted.epoch,
        claimedAt: inserted.claimedAt,
      };
    }

    if (existing.releasedAt === null && existing.editorId === input.editorId) {
      if (sessionHash !== null && existing.sessionHash !== sessionHash) {
        await db.query(
          `UPDATE workspace_editor_leases
           SET session_hash = $3
           WHERE workspace_id = $1 AND account_id = $2`,
          [workspaceId, actor, sessionHash],
        );
        await finalizeLiveWriteCredential(
          db,
          actor,
          workspaceId,
          credentialGuard,
        );
      }
      return {
        workspaceId,
        active: true,
        owner: true,
        epoch: existing.epoch,
        claimedAt: existing.claimedAt,
      };
    }

    const canClaim =
      Boolean(input.force) ||
      existing.releasedAt !== null ||
      Boolean(
        input.previousEditorId && existing.editorId === input.previousEditorId,
      );

    if (!canClaim) {
      return {
        workspaceId,
        active: true,
        owner: false,
        epoch: existing.epoch,
        claimedAt: existing.claimedAt,
      };
    }

    const updated = (
      await db.query<{ epoch: string; claimedAt: string }>(
        `UPDATE workspace_editor_leases
         SET editor_id = $3,
             session_hash = $4,
             epoch = epoch + 1,
             claimed_at = clock_timestamp(),
             released_at = NULL
         WHERE workspace_id = $1 AND account_id = $2
         RETURNING epoch::text AS epoch, claimed_at AS "claimedAt"`,
        [workspaceId, actor, input.editorId, sessionHash],
      )
    ).rows[0];
    await finalizeLiveWriteCredential(db, actor, workspaceId, credentialGuard);
    return {
      workspaceId,
      active: true,
      owner: true,
      epoch: updated.epoch,
      claimedAt: updated.claimedAt,
    };
  });
}

export async function releaseEditorLease(
  pool: pg.Pool,
  actor: string,
  workspaceId: string,
  input: { editorId: string; epoch: string },
  credentialGuard?: WriteCredentialGuard,
): Promise<{ released: boolean }> {
  return transaction(pool, async (db) => {
    await assertLiveWriteCredential(db, actor, undefined, credentialGuard);
    const updated = await db.query(
      `UPDATE workspace_editor_leases
       SET released_at = clock_timestamp()
       WHERE workspace_id = $1
         AND account_id = $2
         AND editor_id = $3
         AND epoch = $4::bigint
         AND released_at IS NULL`,
      [workspaceId, actor, input.editorId, input.epoch],
    );
    await finalizeLiveWriteCredential(db, actor, undefined, credentialGuard);
    return { released: (updated.rowCount ?? 0) > 0 };
  });
}

export async function releaseSessionEditorLeases(
  pool: pg.Pool,
  accountId: string,
  sessionId: string,
) {
  await pool.query(
    `UPDATE workspace_editor_leases
     SET released_at = clock_timestamp()
     WHERE account_id = $1
       AND session_hash = $2
       AND released_at IS NULL`,
    [accountId, sessionLeaseHash(sessionId)],
  );
}

export async function rebindSessionEditorLeases(
  pool: pg.Pool,
  accountId: string,
  previousSessionId: string,
  nextSessionId: string,
) {
  await pool.query(
    `UPDATE workspace_editor_leases
     SET session_hash = $3
     WHERE account_id = $1
       AND session_hash = $2
       AND released_at IS NULL`,
    [
      accountId,
      sessionLeaseHash(previousSessionId),
      sessionLeaseHash(nextSessionId),
    ],
  );
}

export async function assertActiveEditorLease(
  db: DB,
  actor: string,
  workspaceId: string,
  editorId?: string,
  lockRow = true,
): Promise<void> {
  if (!editorId) return;
  const row = (
    await db.query<{
      editorId: string;
      epoch: string;
      releasedAt: string | null;
    }>(
      `SELECT editor_id AS "editorId",
              epoch::text AS epoch,
              released_at AS "releasedAt"
       FROM workspace_editor_leases
       WHERE workspace_id = $1 AND account_id = $2` +
        (lockRow ? " FOR SHARE" : ""),
      [workspaceId, actor],
    )
  ).rows[0];
  if (!row || row.releasedAt !== null || row.editorId !== editorId) {
    throw new Fault(409, "editor_superseded", {
      active: Boolean(row && row.releasedAt === null),
      epoch: row?.epoch ?? "0",
    });
  }
}
