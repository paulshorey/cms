import type {
  ApiKeyOperationKind,
  ApiKeyOperationStatus,
  ApiKeyScope,
  ApiKeySummary,
} from "@cms/core/model";

export type ExternalAuthLoss = "session_lost" | "wrong_account";
export type CreatedKey = { key: ApiKeySummary; token: string };

export type PersistedKeyOperation = {
  operationId: string;
  kind: ApiKeyOperationKind;
  targetKeyId?: string;
  keyName?: string;
  scope?: ApiKeyScope;
  allWorkspaces?: boolean;
  workspaceIds?: string[];
  rootItemId?: string | null;
  expiresInDays?: string;
  recordedAt?: number;
};

export type UnresolvedKeyOperation = PersistedKeyOperation & {
  draftGen?: number;
  nameGen?: number;
  workspaceId?: string;
  hadSubtreeRoot?: boolean;
};

const VALID_KINDS = new Set<ApiKeyOperationKind>([
  "create",
  "rotate",
  "revoke",
  "revoke_all",
]);
export const API_KEY_OP_RETENTION_MS = 24 * 60 * 60 * 1000;

const memoryPendingOps = new Map<string, PersistedKeyOperation>();

function storageKeyForAccount(accountId: string) {
  return `cms:pending-api-key-op:${accountId}`;
}

function toPersistedOperation(
  op: UnresolvedKeyOperation,
): PersistedKeyOperation {
  return {
    operationId: op.operationId,
    kind: op.kind,
    ...(op.targetKeyId ? { targetKeyId: op.targetKeyId } : {}),
    ...(op.keyName ? { keyName: op.keyName } : {}),
    ...(op.scope ? { scope: op.scope } : {}),
    ...(op.allWorkspaces !== undefined
      ? { allWorkspaces: op.allWorkspaces }
      : {}),
    ...(op.workspaceIds ? { workspaceIds: [...op.workspaceIds] } : {}),
    ...(op.rootItemId !== undefined ? { rootItemId: op.rootItemId } : {}),
    ...(op.expiresInDays !== undefined
      ? { expiresInDays: op.expiresInDays }
      : {}),
    recordedAt: op.recordedAt ?? Date.now(),
  };
}

export function persistKeyOperation(
  accountId: string,
  op: UnresolvedKeyOperation,
) {
  if (!accountId) return;
  const clean = toPersistedOperation(op);
  memoryPendingOps.set(accountId, clean);
  try {
    sessionStorage.setItem(
      storageKeyForAccount(accountId),
      JSON.stringify(clean),
    );
  } catch {
    // Keep in-memory fallback when sessionStorage is unavailable.
  }
}

export function clearPersistedKeyOperation(accountId: string) {
  if (!accountId) return;
  memoryPendingOps.delete(accountId);
  try {
    sessionStorage.removeItem(storageKeyForAccount(accountId));
  } catch {
    // Ignore storage removal errors.
  }
}

export function loadPersistedKeyOperation(
  accountId: string,
): PersistedKeyOperation | undefined {
  if (!accountId) return undefined;
  try {
    const raw = sessionStorage.getItem(storageKeyForAccount(accountId));
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed.operationId === "string" &&
        typeof parsed.kind === "string" &&
        VALID_KINDS.has(parsed.kind as ApiKeyOperationKind)
      ) {
        const recordedAt =
          typeof parsed.recordedAt === "number" ? parsed.recordedAt : undefined;
        if (
          recordedAt !== undefined &&
          Date.now() - recordedAt > API_KEY_OP_RETENTION_MS
        ) {
          clearPersistedKeyOperation(accountId);
          return undefined;
        }
        const clean: PersistedKeyOperation = {
          operationId: parsed.operationId,
          kind: parsed.kind as ApiKeyOperationKind,
          ...(typeof parsed.targetKeyId === "string"
            ? { targetKeyId: parsed.targetKeyId }
            : {}),
          ...(typeof parsed.keyName === "string"
            ? { keyName: parsed.keyName }
            : {}),
          ...(parsed.scope === "read" || parsed.scope === "write"
            ? { scope: parsed.scope }
            : {}),
          ...(typeof parsed.allWorkspaces === "boolean"
            ? { allWorkspaces: parsed.allWorkspaces }
            : {}),
          ...(Array.isArray(parsed.workspaceIds) &&
          parsed.workspaceIds.every((id) => typeof id === "string")
            ? { workspaceIds: parsed.workspaceIds as string[] }
            : {}),
          ...(parsed.rootItemId === null ||
          typeof parsed.rootItemId === "string"
            ? { rootItemId: parsed.rootItemId }
            : {}),
          ...(typeof parsed.expiresInDays === "string"
            ? { expiresInDays: parsed.expiresInDays }
            : {}),
          ...(recordedAt !== undefined ? { recordedAt } : {}),
        };
        memoryPendingOps.set(accountId, clean);
        return clean;
      }
    }
  } catch {
    // Fall back to in-memory map when sessionStorage is unavailable.
  }
  return memoryPendingOps.get(accountId);
}

export function isKeyActive(key: ApiKeySummary) {
  if (key.revokedAt) return false;
  if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return false;
  return true;
}

export function pendingOperationMessage(op: UnresolvedKeyOperation) {
  if (op.kind === "create") {
    return "The previous key-creation request is still finishing on the server. Wait a moment and click Reload keys before retrying so you don’t create a duplicate key.";
  }
  if (op.kind === "rotate") {
    return "The previous key-rotation request is still finishing on the server. Wait a moment and click Reload keys to verify the final result.";
  }
  if (op.kind === "revoke_all") {
    return "The previous revoke-all request is still finishing on the server. Wait a moment and click Reload keys to verify remaining active keys.";
  }
  return "The previous key-revocation request is still finishing on the server. Wait a moment and click Reload keys to verify remaining active keys.";
}

export function committedOperationNotice(
  op: UnresolvedKeyOperation,
  opStatus: Extract<ApiKeyOperationStatus, { status: "committed" }>,
  loaded: ApiKeySummary[],
) {
  const createdMatch = opStatus.createdKeyId
    ? loaded.find((k) => k.id === opStatus.createdKeyId)
    : undefined;
  if (op.kind === "create") {
    return createdMatch
      ? `API key "${createdMatch.name}" (${createdMatch.keyPrefix}…) finished creating on the server. Because its one-time response was interrupted, click Rotate on "${createdMatch.name}" (${createdMatch.keyPrefix}…) below to issue a fresh copyable token or Revoke if you don’t need it.`
      : "The interrupted key-creation request finished on the server. Review Active keys below and rotate the new key to issue a fresh token.";
  }
  if (op.kind === "rotate") {
    return createdMatch
      ? `Replacement API key "${createdMatch.name}" (${createdMatch.keyPrefix}…) is now active and the previous key was revoked. Because the rotation response was interrupted, click Rotate on "${createdMatch.name}" (${createdMatch.keyPrefix}…) below to issue a fresh copyable token.`
      : "The interrupted key rotation finished on the server. Click Rotate on the active replacement key below to issue a fresh copyable token.";
  }
  return "";
}

export function postIssueAuthLossMessage(
  kind: "create" | "rotate",
  key: Pick<ApiKeySummary, "name" | "keyPrefix">,
) {
  return kind === "create"
    ? `API key "${key.name}" (${key.keyPrefix}…) was created and remains active, but your session ended or changed accounts before verification finished, so its one-time token was cleared. Sign back in to the issuing account and rotate or revoke that key.`
    : `API key "${key.name}" (${key.keyPrefix}…) was rotated and the replacement remains active, but your session ended or changed accounts before verification finished, so its one-time token was cleared. Sign back in to the issuing account and rotate or revoke that replacement key.`;
}

export function reconcileOperationBanner(
  op: UnresolvedKeyOperation | undefined,
  resolution: "pending" | "committed" | "cancelled" | "unknown",
  loaded: ApiKeySummary[],
  current: CreatedKey | undefined,
  currentlyPendingVerify: boolean,
): { created: CreatedKey | undefined; pendingVerify: boolean } {
  if (!current) {
    return { created: undefined, pendingVerify: false };
  }
  if (op && (resolution === "pending" || resolution === "unknown")) {
    const affectsCurrent =
      op.kind === "revoke_all" || op.targetKeyId === current.key.id;
    return {
      created: current,
      pendingVerify: currentlyPendingVerify || affectsCurrent,
    };
  }
  if (
    op &&
    resolution === "committed" &&
    (op.kind === "revoke_all" ||
      (op.targetKeyId !== undefined && current.key.id === op.targetKeyId))
  ) {
    return { created: undefined, pendingVerify: false };
  }
  const activeInInventory = loaded.some(
    (k) => k.id === current.key.id && isKeyActive(k),
  );
  return {
    created: activeInInventory ? current : undefined,
    pendingVerify: false,
  };
}
