import { Picker } from "./picker";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  label,
  type ApiKeyOperationStatus,
  type ApiKeyScope,
  type ApiKeySummary,
  type FileInfo,
  type Identity,
  type Item,
  type Snapshot,
} from "@cms/core/model";
import {
  clearPersistedKeyOperation,
  committedOperationNotice,
  isKeyActive,
  loadPersistedKeyOperation,
  pendingOperationMessage,
  persistKeyOperation,
  postIssueAuthLossMessage,
  reconcileOperationBanner,
  type CreatedKey,
  type ExternalAuthLoss,
  type UnresolvedKeyOperation,
} from "./api-key-lifecycle";
import { Modal } from "./guest-panel";
import {
  HttpError,
  isDefinitePreCommitReject,
  isSessionAuthFailure,
  rateLimitMessage,
  request,
} from "./http";
import { useVerifiedList } from "./verified-list";

export { isKeyActive };
type SubtreeOption = { id: string; text: string; path: string };

function buildSubtreeOptions(snapshot: Snapshot): SubtreeOption[] {
  const filesByItem = new Map<string, FileInfo[]>();
  for (const file of snapshot.attachments) {
    const list = filesByItem.get(file.itemId) ?? [];
    list.push(file);
    filesByItem.set(file.itemId, list);
  }
  const byId = new Map<string, Item>(snapshot.items.map((i) => [i.id, i]));
  const clippedTitleOf = (item: Item) => {
    const title = label(item, filesByItem.get(item.id));
    return title.length > 52 ? title.slice(0, 52) + "…" : title;
  };
  const titleCounts = new Map<string, number>();
  for (const item of snapshot.items) {
    const t = clippedTitleOf(item);
    titleCounts.set(t, (titleCounts.get(t) ?? 0) + 1);
  }
  const lineageOf = (item: Item) => {
    const parts = [clippedTitleOf(item)];
    let depth = 0;
    let cur = item.parentId;
    const seen = new Set<string>([item.id]);
    while (cur && !seen.has(cur) && depth < 8) {
      seen.add(cur);
      const parent = byId.get(cur);
      if (!parent) break;
      depth++;
      parts.unshift(clippedTitleOf(parent));
      cur = parent.parentId;
    }
    return { depth, path: parts.join(" / ") };
  };
  return snapshot.items.map((item) => {
    const clipped = clippedTitleOf(item);
    const { depth, path } = lineageOf(item);
    const duplicate = (titleCounts.get(clipped) ?? 0) > 1;
    return {
      id: item.id,
      text:
        (depth ? "— ".repeat(depth) : "") +
        clipped +
        (duplicate ? ` (${item.id.slice(0, 8)})` : ""),
      path,
    };
  });
}

function formatSubtreeTarget(key: ApiKeySummary) {
  if (!key.rootItemId) return "";
  const shortId = key.rootItemId.slice(0, 8);
  return key.rootItemLabel
    ? `${key.rootItemLabel} (${shortId})`
    : `unavailable (${shortId})`;
}

function formatKeyWorkspaceTarget(key: ApiKeySummary) {
  if (key.allWorkspaces) return "All workspaces";
  const hidden = key.inaccessibleWorkspaces ?? 0;
  const hiddenSuffix =
    hidden > 0
      ? `${hidden} inaccessible workspace${hidden === 1 ? "" : "s"}`
      : "";
  const visible = key.workspaces.map((w) => w.name).join(", ");
  if (visible && hiddenSuffix) return `${visible} + ${hiddenSuffix}`;
  if (hiddenSuffix) return hiddenSuffix;
  return visible || "No accessible workspaces";
}

function formatRotationGrantSummary(key: ApiKeySummary) {
  const permission = key.scope === "write" ? "Read & write" : "Read-only";
  const hidden = key.allWorkspaces ? 0 : (key.inaccessibleWorkspaces ?? 0);
  const hiddenSuffix =
    hidden > 0
      ? `${hidden} inaccessible workspace${hidden === 1 ? "" : "s"}`
      : "";
  const visible = key.workspaces.map((w) => w.name).join(", ");
  const workspaceSummary =
    visible && hiddenSuffix
      ? `${visible} + ${hiddenSuffix}`
      : hiddenSuffix || visible || "no currently accessible workspaces";
  const target = key.allWorkspaces
    ? "all workspaces in this account (including any workspaces added since this key was issued)"
    : workspaceSummary +
      (key.rootItemId ? ` → subtree ${formatSubtreeTarget(key)}` : "");
  let renewal = "no expiration";
  if (key.expiresAt) {
    const durationMs = Math.max(
      86_400_000,
      Date.parse(key.expiresAt) - Date.parse(key.createdAt),
    );
    const days = Math.max(1, Math.round(durationMs / 86_400_000));
    const until = new Date(Date.now() + durationMs).toLocaleDateString();
    renewal = `renewed for ~${days} day${days === 1 ? "" : "s"} (expires ${until})`;
  }
  return `${permission} access to ${target} · ${renewal}.`;
}

function workspaceMembershipSignature(workspaces: Identity["workspaces"]) {
  return workspaces
    .map((w) => `${w.id}:${w.role}`)
    .sort()
    .join(",");
}

function keyError(error: unknown) {
  if (error instanceof HttpError) {
    if (error.code === "invalid_current_password")
      return "Enter your current password correctly.";
    if (error.status === 401)
      return "Your session expired. Sign in again to manage API keys.";
    if (error.status === 429) return rateLimitMessage(error, "requests");
    if (error.code === "wrong_account")
      return "This tab’s account changed. Reload and try again.";
    if (error.code === "scope_unavailable")
      return "Can’t rotate this API key while its workspace or subtree is archived or inaccessible. The existing key was not revoked—restore access or unarchive the subtree first, or revoke the key if it’s no longer needed.";
    if (error.code === "scope_changed")
      return "This key’s accessible workspaces changed since keys were loaded. Review the updated replacement grant below and confirm your password again to rotate.";
    if (error.code === "unavailable")
      return "That API key, workspace, or subtree item is no longer available.";
    if (error.code === "api_key_limit")
      return "You can have at most 25 active API keys. Revoke an unused key first.";
    if (error.code === "workspaces_required")
      return "Choose at least one workspace or allow all workspaces.";
    if (error.code === "invalid_root_scope")
      return "Subtree scoping requires selecting exactly one workspace.";
    if (error.code === "key_already_revoked")
      return "That API key was already rotated or revoked. Check Active keys below—if a replacement key was created before an interrupted response, rotate that new key to get a fresh token.";
    if (error.code === "operation_in_progress")
      return "That API key request is still finishing on the server. Wait a moment and click Reload keys to verify the result.";
    if (error.code === "operation_already_committed")
      return "That API key request already completed on the server. Check Active keys below and rotate the new key to get a fresh copyable token.";
    if (error.code === "operation_expired")
      return "That delayed API key request expired before completing and was rolled back. Reload keys and try again.";
    if (error.code === "operation_cancelled")
      return "That interrupted API key request was cancelled before completing. Submit again to retry.";
    if (error.code === "invalid_name")
      return "Enter a key name up to 100 characters.";
    if (error.code === "forbidden")
      return "Write keys require edit access to each selected workspace.";
  }
  return "Couldn’t complete that API key request. Check your connection and try again.";
}

export function ApiKeysModal({
  me,
  activeWorkspaceId,
  externalAuthLoss,
  close,
  onAuthLoss,
  onSessionExpired,
}: {
  me: Identity;
  activeWorkspaceId: string;
  externalAuthLoss?: ExternalAuthLoss;
  close: () => void;
  onAuthLoss?: (reason: ExternalAuthLoss) => void;
  onSessionExpired?: () => void;
}) {
  const keyList = useVerifiedList<ApiKeySummary>();
  const keys = keyList.items;
  const keysState = keyList.state;
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiKeyScope>("read");
  const [allWorkspaces, setAllWorkspaces] = useState(false);
  const [selected, setSelected] = useState<string[]>([activeWorkspaceId]);
  const [rootByWorkspace, setRootByWorkspace] = useState<
    Record<string, string>
  >({});
  const [subtreeOptions, setSubtreeOptions] = useState<SubtreeOption[]>([]);
  const [subtreeState, setSubtreeState] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [subtreeNonce, setSubtreeNonce] = useState(0);
  const [confirmFullOnSubtreeError, setConfirmFullOnSubtreeError] =
    useState(false);
  const [pendingScopeReview, setPendingScopeReview] = useState(false);
  const prevWorkspacesRef = useRef<Identity["workspaces"]>(me.workspaces);
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [currentPassword, setCurrentPassword] = useState("");
  const [rotatingId, setRotatingId] = useState<string>();
  const [rotatePassword, setRotatePassword] = useState("");
  const [created, setCreated] = useState<CreatedKey>();
  const createdRef = useRef<CreatedKey>(undefined);
  createdRef.current = created;
  const [createdPendingVerify, setCreatedPendingVerify] = useState(false);
  const createdPendingVerifyRef = useRef(false);
  createdPendingVerifyRef.current = createdPendingVerify;
  const [copiedKeyId, setCopiedKeyId] = useState<string>();
  const [copyError, setCopyError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [locallyMutatedKeys, setLocallyMutatedKeys] = useState(false);
  const [sessionLost, setSessionLost] = useState(false);
  const [accountChanged, setAccountChanged] = useState(false);
  const [error, setError] = useState("");
  const [recoveryNotice, setRecoveryNotice] = useState("");
  const [unresolvedOp, setUnresolvedOpState] =
    useState<UnresolvedKeyOperation>();
  const unresolvedOpRef = useRef<UnresolvedKeyOperation>(undefined);
  unresolvedOpRef.current = unresolvedOp;
  const subtreeGenRef = useRef(0);
  const authGenRef = useRef(0);
  const mountedRef = useRef(true);
  const createDraftGenRef = useRef(0);
  const nameDraftGenRef = useRef(0);
  const copied = Boolean(created && copiedKeyId === created.key.id);
  const authLost = sessionLost || accountChanged;
  const authLostRef = useRef(false);
  authLostRef.current = authLost;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      keyList.invalidateRefreshes();
    };
  }, []);

  function setUnresolvedOp(
    next: UnresolvedKeyOperation | undefined,
    syncStorage = true,
  ) {
    unresolvedOpRef.current = next;
    setUnresolvedOpState(next);
    if (!syncStorage) return;
    if (next) persistKeyOperation(me.accountId, next);
    else clearPersistedKeyOperation(me.accountId);
  }

  function clearUnresolvedOpIfMatches(expectedOperationId: string) {
    clearPersistedKeyOperation(me.accountId, expectedOperationId);
    if (unresolvedOpRef.current?.operationId === expectedOperationId) {
      unresolvedOpRef.current = undefined;
      if (mountedRef.current) setUnresolvedOpState(undefined);
    }
  }

  function clearCreatedBanner() {
    createdRef.current = undefined;
    createdPendingVerifyRef.current = false;
    setCreated(undefined);
    setCreatedPendingVerify(false);
    setCopiedKeyId(undefined);
    setCopyError(false);
  }

  function applyBannerState(nextBanner: {
    created: CreatedKey | undefined;
    pendingVerify: boolean;
  }) {
    if (!nextBanner.created) {
      clearCreatedBanner();
      return;
    }
    createdRef.current = nextBanner.created;
    createdPendingVerifyRef.current = nextBanner.pendingVerify;
    setCreated(nextBanner.created);
    setCreatedPendingVerify(nextBanner.pendingVerify);
  }

  function handleSessionAuthFailure(
    err: HttpError,
    updateError = true,
    notifyParent = true,
  ) {
    authGenRef.current += 1;
    authLostRef.current = true;
    keyList.invalidateRefreshes();
    subtreeGenRef.current += 1;
    markKeysUnverified();
    clearCreatedBanner();
    setUnresolvedOp(undefined, false);
    setRecoveryNotice("");
    setCurrentPassword("");
    setSubtreeOptions([]);
    setSubtreeState("idle");
    setConfirmFullOnSubtreeError(false);
    setPendingScopeReview(false);
    createDraftGenRef.current += 1;
    nameDraftGenRef.current += 1;
    const reason: ExternalAuthLoss =
      err.code === "wrong_account" ? "wrong_account" : "session_lost";
    setSessionLost(err.status === 401);
    setAccountChanged(err.code === "wrong_account");
    if (updateError) setError(keyError(err));
    if (notifyParent) onAuthLoss?.(reason);
  }

  function confirmDiscardUncopiedToken(
    action: "close" | "dismiss" | "replace",
    replacingKeyId?: string,
  ): boolean {
    if (authLostRef.current || !created || copied) return true;
    if (replacingKeyId && created.key.id === replacingKeyId) return true;
    const knownInactive = keys?.some(
      (k) => k.id === created.key.id && !isKeyActive(k),
    );
    if (knownInactive) return true;
    const message =
      action === "close"
        ? `Close without copying the API key for "${created.key.name}"? You won’t be able to view this token again.`
        : action === "dismiss"
          ? `Dismiss the uncopied API key for "${created.key.name}"? You won’t be able to view this token again.`
          : `Continue without copying the API key for "${created.key.name}"? Completing this action will replace its one-time token display, and you won’t be able to view it again.`;
    return confirm(message);
  }

  function applyLocalKeyUpdate(
    updater: (prev: ApiKeySummary[] | undefined) => ApiKeySummary[] | undefined,
  ) {
    setLocallyMutatedKeys(true);
    keyList.setItems(updater);
  }

  function markKeysUnverified() {
    setLocallyMutatedKeys(false);
    keyList.markUnverified();
    setRotatingId(undefined);
    setRotatePassword("");
  }

  async function handleDefiniteKeyReject(e: HttpError) {
    setError(keyError(e));
    const outcome = await keyList.recoverAfterDefiniteReject(
      e,
      async () => (await refresh(false)) === "ok",
    );
    if (outcome === "session_invalid") {
      handleSessionAuthFailure(e, false);
    }
  }

  async function reconcileServerOperation(
    op: UnresolvedKeyOperation,
    authGen: number,
    ticket: ReturnType<typeof keyList.beginRefresh>,
    clearError: boolean,
    fallbackOnNetworkError?: ApiKeyOperationStatus,
  ): Promise<
    | { outcome: "ok"; status: ApiKeyOperationStatus }
    | { outcome: "stale" }
    | { outcome: "auth_failed" }
    | { outcome: "failed" }
  > {
    try {
      const status = await request<ApiKeyOperationStatus>(
        `/api-keys/operations/${op.operationId}`,
        me.accountId,
        {
          kind: op.kind,
          targetKeyId: op.targetKeyId ?? null,
        },
      );
      if (!mountedRef.current) return { outcome: "stale" };
      if (authGen !== authGenRef.current || authLostRef.current) {
        return { outcome: "auth_failed" };
      }
      if (!ticket.isCurrent()) return { outcome: "stale" };
      return { outcome: "ok", status };
    } catch (opErr) {
      if (!mountedRef.current) return { outcome: "stale" };
      if (authGen !== authGenRef.current || authLostRef.current) {
        return { outcome: "auth_failed" };
      }
      if (isSessionAuthFailure(opErr)) {
        handleSessionAuthFailure(opErr, clearError);
        return { outcome: "auth_failed" };
      }
      if (!ticket.isCurrent()) return { outcome: "stale" };
      if (fallbackOnNetworkError !== undefined) {
        return { outcome: "ok", status: fallbackOnNetworkError };
      }
      return { outcome: "failed" };
    }
  }

  async function refresh(
    clearError = true,
  ): Promise<"ok" | "pending" | "auth_failed" | "failed" | "stale"> {
    if (!mountedRef.current) return "stale";
    if (authLostRef.current) return "auth_failed";
    const authGen = authGenRef.current;
    // Claim the refresh generation BEFORE the initial operation-status request
    // so any mutation start, superseding refresh, auth transition, or modal
    // unmount immediately invalidates this entire reconciliation sequence.
    const ticket = keyList.beginRefresh();
    const op = unresolvedOpRef.current;
    let opStatus: ApiKeyOperationStatus | undefined;
    if (op) {
      const firstLookup = await reconcileServerOperation(
        op,
        authGen,
        ticket,
        clearError,
      );
      if (firstLookup.outcome === "stale") return "stale";
      if (firstLookup.outcome === "auth_failed") return "auth_failed";
      if (firstLookup.outcome === "failed") {
        ticket.fail();
        if (
          createdRef.current &&
          (op.kind === "revoke_all" ||
            op.targetKeyId === createdRef.current.key.id)
        ) {
          createdPendingVerifyRef.current = true;
          setCreatedPendingVerify(true);
        }
        markKeysUnverified();
        if (clearError) {
          setError(
            "Couldn’t load API keys. Check your connection and try again.",
          );
        }
        return "failed";
      }
      opStatus = firstLookup.status;
    }

    let loaded: ApiKeySummary[];
    try {
      loaded = await request<ApiKeySummary[]>("/api-keys", me.accountId);
    } catch (listErr) {
      if (!mountedRef.current) return "stale";
      if (authGen !== authGenRef.current || authLostRef.current) {
        return "auth_failed";
      }
      if (isSessionAuthFailure(listErr)) {
        handleSessionAuthFailure(listErr, clearError);
        return "auth_failed";
      }
      if (!ticket.fail()) return "stale";
      if (
        op &&
        createdRef.current &&
        (op.kind === "revoke_all" ||
          op.targetKeyId === createdRef.current.key.id)
      ) {
        createdPendingVerifyRef.current = true;
        setCreatedPendingVerify(true);
      }
      if (op) markKeysUnverified();
      if (clearError) {
        setError(
          "Couldn’t load API keys. Check your connection and try again.",
        );
      }
      return "failed";
    }
    if (!mountedRef.current) return "stale";
    if (authGen !== authGenRef.current || authLostRef.current) {
      return "auth_failed";
    }
    if (!ticket.isCurrent()) return "stale";

    if (op && opStatus?.status === "pending") {
      const targetAlreadyChanged =
        (op.targetKeyId &&
          loaded.some(
            (k) => k.id === op.targetKeyId && Boolean(k.revokedAt),
          )) ||
        (op.kind === "revoke_all" && loaded.every((k) => !isKeyActive(k)));
      if (targetAlreadyChanged) {
        const secondLookup = await reconcileServerOperation(
          op,
          authGen,
          ticket,
          clearError,
          opStatus,
        );
        if (secondLookup.outcome === "stale") return "stale";
        if (secondLookup.outcome === "auth_failed") return "auth_failed";
        if (secondLookup.outcome === "ok") {
          opStatus = secondLookup.status;
        }
      }
    }

    if (!mountedRef.current || !ticket.succeed(loaded)) {
      return "stale";
    }
    setLocallyMutatedKeys(false);
    setSessionLost(false);
    setAccountChanged(false);

    if (
      op &&
      (opStatus?.status === "pending" || opStatus?.status === "unknown")
    ) {
      applyBannerState(
        reconcileOperationBanner(
          op,
          opStatus.status,
          loaded,
          createdRef.current,
          createdPendingVerifyRef.current,
        ),
      );
      setRotatingId((prev) =>
        prev && loaded.some((k) => k.id === prev && !k.revokedAt)
          ? prev
          : undefined,
      );
      setRecoveryNotice("");
      setError(pendingOperationMessage(op));
      return "pending";
    }

    if (op && opStatus?.status === "committed") {
      clearUnresolvedOpIfMatches(op.operationId);
      applyBannerState(
        reconcileOperationBanner(
          op,
          "committed",
          loaded,
          createdRef.current,
          createdPendingVerifyRef.current,
        ),
      );
      if (op.kind === "create") {
        if (
          op.nameGen !== undefined &&
          nameDraftGenRef.current === op.nameGen
        ) {
          setName("");
        }
        if (
          op.draftGen !== undefined &&
          createDraftGenRef.current === op.draftGen
        ) {
          if (op.workspaceId) {
            if (op.hadSubtreeRoot) setCurrentPassword("");
            setRootByWorkspace((prev) => {
              const copy = { ...prev };
              delete copy[op.workspaceId!];
              return copy;
            });
          }
          setConfirmFullOnSubtreeError(false);
          setPendingScopeReview(false);
        }
      }
      setRotatingId((prev) =>
        prev && loaded.some((k) => k.id === prev && !k.revokedAt)
          ? prev
          : undefined,
      );
      setRecoveryNotice(committedOperationNotice(op, opStatus, loaded));
      if (clearError) setError("");
      return "ok";
    }

    if (op) {
      // Authoritatively tombstoned (`status === "cancelled"`) on the server:
      // delayed pre-admission or expired-lease copies of `op` can no longer commit.
      clearUnresolvedOpIfMatches(op.operationId);
      setRecoveryNotice("");
    }
    applyBannerState(
      reconcileOperationBanner(
        op,
        "cancelled",
        loaded,
        createdRef.current,
        createdPendingVerifyRef.current,
      ),
    );
    setRotatingId((prev) =>
      prev && loaded.some((k) => k.id === prev && !k.revokedAt)
        ? prev
        : undefined,
    );
    if (clearError) setError("");
    return "ok";
  }

  async function reloadKeys() {
    if (busy || reloading || authLostRef.current) return;
    setReloading(true);
    try {
      await refresh(true);
    } finally {
      setReloading(false);
    }
  }

  useEffect(() => {
    authGenRef.current += 1;
    createDraftGenRef.current += 1;
    nameDraftGenRef.current += 1;
    authLostRef.current = false;
    prevWorkspacesRef.current = me.workspaces;
    setPendingScopeReview(false);
    setLocallyMutatedKeys(false);
    setSessionLost(false);
    setAccountChanged(false);
    setRecoveryNotice("");
    clearCreatedBanner();
    const persisted = loadPersistedKeyOperation(me.accountId);
    if (persisted) {
      if (persisted.kind === "create") {
        if (persisted.keyName !== undefined) setName(persisted.keyName);
        if (persisted.scope !== undefined) setScope(persisted.scope);
        if (persisted.allWorkspaces !== undefined) {
          setAllWorkspaces(persisted.allWorkspaces);
        }
        if (persisted.workspaceIds !== undefined) {
          setSelected(persisted.workspaceIds);
        }
        if (
          !persisted.allWorkspaces &&
          persisted.workspaceIds?.length === 1 &&
          persisted.rootItemId
        ) {
          const wsId = persisted.workspaceIds[0];
          setRootByWorkspace((prev) => ({
            ...prev,
            [wsId]: persisted.rootItemId!,
          }));
        }
        if (persisted.expiresInDays !== undefined) {
          setExpiresInDays(persisted.expiresInDays);
        }
      }
      const singleWs =
        !persisted.allWorkspaces && persisted.workspaceIds?.length === 1
          ? persisted.workspaceIds[0]
          : undefined;
      setUnresolvedOp(
        {
          ...persisted,
          ...(persisted.kind === "create"
            ? {
                draftGen: createDraftGenRef.current,
                nameGen: nameDraftGenRef.current,
                workspaceId: singleWs,
                hadSubtreeRoot: Boolean(persisted.rootItemId),
              }
            : {}),
        },
        false,
      );
    } else {
      setUnresolvedOp(undefined, false);
    }
    void refresh();
  }, [me.accountId]);

  useEffect(() => {
    if (!externalAuthLoss || authLostRef.current) return;
    const syntheticErr =
      externalAuthLoss === "wrong_account"
        ? new HttpError(403, "wrong_account")
        : new HttpError(401, "unauthenticated");
    handleSessionAuthFailure(syntheticErr, !error, false);
  }, [externalAuthLoss]);

  useEffect(() => {
    const prevWorkspaces = prevWorkspacesRef.current;
    const nextWorkspaces = me.workspaces;
    if (
      workspaceMembershipSignature(prevWorkspaces) ===
      workspaceMembershipSignature(nextWorkspaces)
    ) {
      prevWorkspacesRef.current = nextWorkspaces;
      return;
    }
    prevWorkspacesRef.current = nextWorkspaces;
    const isEligible = (w: Identity["workspaces"][number]) =>
      scope === "read" || w.role !== "viewer";
    const prevEligible = new Set(
      prevWorkspaces.filter(isEligible).map((w) => w.id),
    );
    const nextEligible = new Set(
      nextWorkspaces.filter(isEligible).map((w) => w.id),
    );
    const prevRoleById = new Map(prevWorkspaces.map((w) => [w.id, w.role]));
    const nextRoleById = new Map(nextWorkspaces.map((w) => [w.id, w.role]));

    // Never silently expand `selected` with a workspace that was previously
    // ineligible when checked under another permission level, and never drop
    // an existing single-workspace subtree restriction due to background sync.
    const prevReviewedSelected = selected.filter((id) => prevEligible.has(id));
    const stabilizedSelected = prevReviewedSelected.filter((id) =>
      nextEligible.has(id),
    );
    const selectedEligibilityChanged = selected.some(
      (id) => prevEligible.has(id) !== nextEligible.has(id),
    );
    const reviewedRoleChanged = prevReviewedSelected.some(
      (id) => prevRoleById.get(id) !== nextRoleById.get(id),
    );
    const eligibleSetChanged =
      prevEligible.size !== nextEligible.size ||
      [...prevEligible].some((id) => !nextEligible.has(id));

    if (
      stabilizedSelected.length !== selected.length ||
      stabilizedSelected.some((id, i) => id !== selected[i])
    ) {
      setSelected(stabilizedSelected);
    }

    if (
      allWorkspaces ||
      selectedEligibilityChanged ||
      reviewedRoleChanged ||
      (currentPassword !== "" && eligibleSetChanged)
    ) {
      createDraftGenRef.current += 1;
      setCurrentPassword("");
      setPendingScopeReview(true);
    }
  }, [me.workspaces, scope, selected, allWorkspaces, currentPassword]);

  const eligibleWorkspaces = me.workspaces.filter(
    (w) => scope === "read" || w.role !== "viewer",
  );
  const effectiveSelected = selected.filter((id) =>
    eligibleWorkspaces.some((w) => w.id === id),
  );
  const singleWorkspaceId =
    !allWorkspaces && effectiveSelected.length === 1
      ? effectiveSelected[0]
      : undefined;
  const rootItemId = singleWorkspaceId
    ? (rootByWorkspace[singleWorkspaceId] ?? "")
    : "";
  const selectedSubtreeOption = rootItemId
    ? subtreeOptions.find((o) => o.id === rootItemId)
    : undefined;
  const missingSelectedSubtree = Boolean(
    singleWorkspaceId &&
    subtreeState === "ready" &&
    rootItemId &&
    !selectedSubtreeOption,
  );

  function setWorkspaceRoot(workspaceId: string, nextRootId: string) {
    createDraftGenRef.current += 1;
    setCurrentPassword("");
    setPendingScopeReview(false);
    setRootByWorkspace((prev) => {
      if (!nextRootId) {
        if (!(workspaceId in prev)) return prev;
        const copy = { ...prev };
        delete copy[workspaceId];
        return copy;
      }
      return { ...prev, [workspaceId]: nextRootId };
    });
  }

  useEffect(() => {
    setConfirmFullOnSubtreeError(false);
    if (!singleWorkspaceId || authLost) {
      setSubtreeOptions([]);
      setSubtreeState("idle");
      return;
    }
    let active = true;
    const gen = ++subtreeGenRef.current;
    setSubtreeState("loading");
    void request<Snapshot>(
      `/workspaces/${singleWorkspaceId}/snapshot`,
      me.accountId,
    )
      .then((snap) => {
        if (!active || subtreeGenRef.current !== gen) return;
        const opts = buildSubtreeOptions(snap);
        setSubtreeOptions(opts);
        setSubtreeState("ready");
      })
      .catch((err) => {
        if (!active || subtreeGenRef.current !== gen) return;
        if (isSessionAuthFailure(err)) {
          handleSessionAuthFailure(err, true);
          return;
        }
        setSubtreeOptions([]);
        setSubtreeState("error");
      });
    return () => {
      active = false;
    };
  }, [singleWorkspaceId, me.accountId, subtreeNonce, authLost]);

  function toggleWorkspace(id: string) {
    createDraftGenRef.current += 1;
    setCurrentPassword("");
    setPendingScopeReview(false);
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Enter a key name.");
      return;
    }
    if (!allWorkspaces && !effectiveSelected.length) {
      setError("Choose at least one workspace or allow all workspaces.");
      return;
    }
    if (
      singleWorkspaceId &&
      (subtreeState === "idle" || subtreeState === "loading")
    ) {
      setError(
        "Wait for workspace items to finish loading before creating a single-workspace key.",
      );
      return;
    }
    if (
      singleWorkspaceId &&
      subtreeState === "error" &&
      !confirmFullOnSubtreeError
    ) {
      setError(
        "Workspace items couldn’t be loaded. Retry loading items or confirm entire-workspace access.",
      );
      return;
    }
    if (missingSelectedSubtree) {
      setError(
        "The previously selected subtree is no longer available. Choose another subtree or select Entire workspace.",
      );
      return;
    }
    if (pendingScopeReview) {
      setError(
        "Your workspace permissions changed while configuring this key. Review and confirm the workspace and subtree scope above before creating an API key.",
      );
      return;
    }
    if (!currentPassword) {
      setError("Confirm your current password to create an API key.");
      return;
    }
    const existingOp = unresolvedOpRef.current;
    if (
      existingOp &&
      !(
        existingOp.kind === "create" &&
        existingOp.draftGen === createDraftGenRef.current &&
        existingOp.nameGen === nameDraftGenRef.current
      )
    ) {
      setError(
        "A previous API key request hasn’t been verified yet. Click Reload keys to confirm its result before creating another key.",
      );
      return;
    }
    if (!confirmDiscardUncopiedToken("replace")) {
      return;
    }
    const authGen = authGenRef.current;
    const submittedDraftGen = createDraftGenRef.current;
    const submittedNameGen = nameDraftGenRef.current;
    const submittedWorkspaceId = singleWorkspaceId;
    const submittedRootItemId =
      singleWorkspaceId && subtreeState === "ready" && rootItemId
        ? rootItemId
        : null;
    const wasRetryingUnresolved = Boolean(existingOp);
    const operationId = existingOp?.operationId ?? crypto.randomUUID();
    const submittedWorkspaceIds = allWorkspaces ? [] : [...effectiveSelected];
    const opMeta: UnresolvedKeyOperation = {
      operationId,
      kind: "create",
      keyName: trimmed,
      scope,
      allWorkspaces,
      workspaceIds: submittedWorkspaceIds,
      rootItemId: submittedRootItemId,
      expiresInDays,
      draftGen: submittedDraftGen,
      nameGen: submittedNameGen,
      workspaceId: submittedWorkspaceId,
      hadSubtreeRoot: Boolean(submittedRootItemId),
    };
    persistKeyOperation(me.accountId, opMeta);
    const submittedPassword = currentPassword;
    setCurrentPassword("");
    setRecoveryNotice("");
    keyList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    try {
      const result = await request<CreatedKey>("/api-keys", me.accountId, {
        name: trimmed,
        scope,
        allWorkspaces,
        workspaceIds: submittedWorkspaceIds,
        rootItemId: submittedRootItemId,
        expiresInDays: expiresInDays ? Number(expiresInDays) : null,
        currentPassword: submittedPassword,
        operationId,
      });
      clearUnresolvedOpIfMatches(operationId);
      if (authGen !== authGenRef.current || authLostRef.current) {
        clearCreatedBanner();
        markKeysUnverified();
        if (nameDraftGenRef.current === submittedNameGen) setName("");
        setError(postIssueAuthLossMessage("create", result.key));
        return;
      }
      createdRef.current = result;
      createdPendingVerifyRef.current = false;
      setCreated(result);
      setCreatedPendingVerify(false);
      setCopiedKeyId(undefined);
      setCopyError(false);
      if (nameDraftGenRef.current === submittedNameGen) {
        setName("");
      }
      if (createDraftGenRef.current === submittedDraftGen) {
        if (submittedWorkspaceId) {
          if (submittedRootItemId) {
            // Resetting a completed subtree draft back to Entire workspace
            // changes the form's effective grant, so clear any password typed
            // while waiting on the response.
            setCurrentPassword("");
          }
          setRootByWorkspace((prev) => {
            const copy = { ...prev };
            delete copy[submittedWorkspaceId];
            return copy;
          });
        }
        setConfirmFullOnSubtreeError(false);
        setPendingScopeReview(false);
      }
      applyLocalKeyUpdate((prev) => [
        result.key,
        ...(prev ?? []).filter((k) => k.id !== result.key.id),
      ]);
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(postIssueAuthLossMessage("create", result.key));
      } else if (refreshOutcome === "failed") {
        setError(
          "API key created—copy it above now. The full key list couldn’t be reloaded; click Reload keys once your connection returns to verify all keys.",
        );
      }
    } catch (e) {
      const confirmedCancelled =
        e instanceof HttpError && e.code === "operation_cancelled";
      if (authGen !== authGenRef.current || authLostRef.current) {
        if (
          isDefinitePreCommitReject(
            e,
            "operation_in_progress",
            "operation_already_committed",
          ) &&
          (!wasRetryingUnresolved || confirmedCancelled)
        ) {
          clearPersistedKeyOperation(me.accountId, operationId);
        }
        clearCreatedBanner();
        markKeysUnverified();
        if (!isDefinitePreCommitReject(e)) {
          setError(
            "The key-creation response was interrupted after your session ended or changed accounts. Sign back in to the issuing account—if the new key was created, rotate or revoke it before trying again.",
          );
        }
        return;
      }
      if (
        isDefinitePreCommitReject(
          e,
          "operation_in_progress",
          "operation_already_committed",
        )
      ) {
        if (!wasRetryingUnresolved || confirmedCancelled) {
          clearUnresolvedOpIfMatches(operationId);
        }
        await handleDefiniteKeyReject(e);
      } else {
        setUnresolvedOp(opMeta);
        const refreshOutcome = await refresh(false);
        if (refreshOutcome === "auth_failed") {
          setError(
            "The key-creation response was interrupted and your session ended or changed accounts before verification finished. Sign back in to the issuing account—if the new key was created, rotate or revoke it before trying again.",
          );
        } else if (refreshOutcome === "pending") {
          // pendingOperationMessage(op) was already set by refresh(false).
        } else if (refreshOutcome !== "ok") {
          markKeysUnverified();
          setError(
            "The key-creation response was interrupted and active keys couldn’t be reloaded. Once your connection returns, click Reload keys—if the new key was created, rotate or revoke it before trying again.",
          );
        } else {
          setError(
            e instanceof HttpError && e.code === "operation_already_committed"
              ? keyError(e)
              : "The key-creation response was interrupted, so Active keys were reloaded. If the new key appeared below, rotate it to get a fresh token or revoke it before creating another.",
          );
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function rotate(event: FormEvent<HTMLFormElement>, key: ApiKeySummary) {
    event.preventDefault();
    if (busy) return;
    if (!key.allWorkspaces && (key.inaccessibleWorkspaces ?? 0) > 0) {
      setRotatePassword("");
      setError(
        "Can’t rotate this API key until all of its authorized workspaces are accessible. Restore workspace access and click Reload keys to review the complete replacement grant.",
      );
      return;
    }
    if (!rotatePassword) {
      setError("Confirm your current password to rotate this API key.");
      return;
    }
    const existingOp = unresolvedOpRef.current;
    if (
      existingOp &&
      !(existingOp.kind === "rotate" && existingOp.targetKeyId === key.id)
    ) {
      setRotatePassword("");
      setError(
        "A previous API key request hasn’t been verified yet. Click Reload keys to confirm its result before rotating this key.",
      );
      return;
    }
    if (!confirmDiscardUncopiedToken("replace", key.id)) {
      return;
    }
    const authGen = authGenRef.current;
    const wasRetryingUnresolved = Boolean(existingOp);
    const operationId = existingOp?.operationId ?? crypto.randomUUID();
    const opMeta: UnresolvedKeyOperation = {
      operationId,
      kind: "rotate",
      targetKeyId: key.id,
      keyName: key.name,
    };
    persistKeyOperation(me.accountId, opMeta);
    const submittedPassword = rotatePassword;
    setRotatePassword("");
    setRecoveryNotice("");
    keyList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    try {
      const result = await request<CreatedKey & { revokedKeyId: string }>(
        `/api-keys/${key.id}/rotate`,
        me.accountId,
        {
          currentPassword: submittedPassword,
          expectedScope: key.scope,
          expectedAllWorkspaces: key.allWorkspaces,
          ...(key.allWorkspaces
            ? {}
            : { expectedWorkspaceIds: key.workspaces.map((w) => w.id) }),
          expectedRootItemId: key.rootItemId,
          operationId,
        },
      );
      clearUnresolvedOpIfMatches(operationId);
      if (authGen !== authGenRef.current || authLostRef.current) {
        clearCreatedBanner();
        markKeysUnverified();
        setError(postIssueAuthLossMessage("rotate", result.key));
        return;
      }
      const nextCreated = { key: result.key, token: result.token };
      createdRef.current = nextCreated;
      createdPendingVerifyRef.current = false;
      setCreated(nextCreated);
      setCreatedPendingVerify(false);
      setCopiedKeyId(undefined);
      setCopyError(false);
      setRotatingId(undefined);
      const nowIso = new Date().toISOString();
      applyLocalKeyUpdate((prev) => [
        result.key,
        ...(prev ?? [])
          .filter((k) => k.id !== result.key.id)
          .map((k) =>
            k.id === result.revokedKeyId && !k.revokedAt
              ? { ...k, revokedAt: nowIso }
              : k,
          ),
      ]);
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(postIssueAuthLossMessage("rotate", result.key));
      } else if (refreshOutcome === "failed") {
        setError(
          "API key rotated—copy the replacement key above now. The full key list couldn’t be reloaded; click Reload keys once your connection returns to verify all keys.",
        );
      }
    } catch (e) {
      const confirmedKeyRevoked =
        e instanceof HttpError &&
        (e.code === "key_already_revoked" ||
          e.code === "operation_already_committed");
      const scopeChanged = e instanceof HttpError && e.code === "scope_changed";
      const scopeOrTargetUnavailable =
        e instanceof HttpError &&
        (e.code === "scope_unavailable" || e.code === "unavailable");
      const confirmedCancelled =
        e instanceof HttpError && e.code === "operation_cancelled";
      const definitePreCommitReject = isDefinitePreCommitReject(
        e,
        "key_already_revoked",
        "operation_in_progress",
        "operation_already_committed",
      );
      if (authGen !== authGenRef.current || authLostRef.current) {
        if (
          definitePreCommitReject &&
          (!wasRetryingUnresolved || confirmedCancelled)
        ) {
          clearPersistedKeyOperation(me.accountId, operationId);
        }
        clearCreatedBanner();
        markKeysUnverified();
        if (!definitePreCommitReject) {
          setError(
            confirmedKeyRevoked
              ? "That API key was already rotated or revoked, and your session ended or changed accounts before active keys could be reloaded. Sign back in to the issuing account and rotate or revoke any active replacement."
              : "The rotation response was interrupted after your session ended or changed accounts. Sign back in to the issuing account—if this key moved to Revoked, rotate its active replacement to get a fresh token.",
          );
        }
        return;
      }
      if (confirmedKeyRevoked && created?.key.id === key.id) {
        clearCreatedBanner();
      } else if (!definitePreCommitReject && created?.key.id === key.id) {
        createdPendingVerifyRef.current = true;
        setCreatedPendingVerify(true);
      }
      if (definitePreCommitReject) {
        if (!wasRetryingUnresolved || confirmedCancelled) {
          clearUnresolvedOpIfMatches(operationId);
        }
        if (scopeOrTargetUnavailable) {
          setRotatingId((prev) => (prev === key.id ? undefined : prev));
        }
        await handleDefiniteKeyReject(e);
        if ((scopeOrTargetUnavailable || scopeChanged) && keys !== undefined) {
          await refresh(false);
        }
      } else {
        setRotatingId((prev) => (prev === key.id ? undefined : prev));
        if (confirmedKeyRevoked) {
          if (
            e instanceof HttpError &&
            e.code === "operation_already_committed"
          ) {
            setUnresolvedOp(opMeta);
          } else {
            clearUnresolvedOpIfMatches(operationId);
          }
          const nowIso = new Date().toISOString();
          applyLocalKeyUpdate((prev) =>
            prev?.map((k) =>
              k.id === key.id && !k.revokedAt ? { ...k, revokedAt: nowIso } : k,
            ),
          );
        } else {
          setUnresolvedOp(opMeta);
        }
        const refreshOutcome = await refresh(false);
        if (refreshOutcome === "auth_failed") {
          setError(
            confirmedKeyRevoked
              ? "That API key was already rotated or revoked, and your session ended or changed accounts before active keys could be reloaded. Sign back in to the issuing account and rotate or revoke any active replacement."
              : "The rotation response was interrupted and your session ended or changed accounts before active keys could be reloaded. Sign back in to the issuing account—if this key moved to Revoked, rotate its active replacement to get a fresh token.",
          );
        } else if (refreshOutcome === "pending") {
          // pendingOperationMessage(op) was already set by refresh(false).
        } else if (refreshOutcome !== "ok") {
          markKeysUnverified();
          setError(
            confirmedKeyRevoked
              ? "That API key was already rotated or revoked, and active keys couldn’t be reloaded. Once your connection returns, click Reload keys—if a replacement key was created, rotate that active key to get a fresh token."
              : "The rotation response was interrupted and active keys couldn’t be reloaded. Once your connection returns, click Reload keys—if this key moved to Revoked, rotate its active replacement to get a fresh token.",
          );
        } else {
          setError(
            confirmedKeyRevoked
              ? keyError(e)
              : "The rotation response was interrupted, so Active keys were reloaded. If the previous key moved to Revoked and a replacement key appeared below, rotate that replacement key to get a fresh token.",
          );
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function revoke(key: ApiKeySummary) {
    const existingOp = unresolvedOpRef.current;
    if (
      existingOp &&
      !(existingOp.kind === "revoke" && existingOp.targetKeyId === key.id)
    ) {
      setError(
        "A previous API key request hasn’t been verified yet. Click Reload keys to confirm its result before revoking another key.",
      );
      return;
    }
    if (
      busy ||
      !confirm(
        `Revoke "${key.name}" (${key.keyPrefix}…)? Any agent or script using it will immediately lose access.`,
      )
    )
      return;
    const authGen = authGenRef.current;
    const wasRetryingUnresolved = Boolean(existingOp);
    const operationId = existingOp?.operationId ?? crypto.randomUUID();
    const opMeta: UnresolvedKeyOperation = {
      operationId,
      kind: "revoke",
      targetKeyId: key.id,
      keyName: key.name,
    };
    persistKeyOperation(me.accountId, opMeta);
    setCurrentPassword("");
    setRotatePassword("");
    setRecoveryNotice("");
    keyList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    try {
      await request(
        `/api-keys/${key.id}?operationId=${encodeURIComponent(operationId)}`,
        me.accountId,
        undefined,
        undefined,
        "DELETE",
      );
      clearUnresolvedOpIfMatches(operationId);
      if (authGen !== authGenRef.current || authLostRef.current) {
        clearCreatedBanner();
        markKeysUnverified();
        setError(
          "API key revoked, but your session ended or changed accounts before remaining keys could be reloaded. Sign back in to review active keys.",
        );
        return;
      }
      if (created?.key.id === key.id) {
        clearCreatedBanner();
      }
      if (rotatingId === key.id) {
        setRotatingId(undefined);
        setRotatePassword("");
      }
      const nowIso = new Date().toISOString();
      applyLocalKeyUpdate((prev) =>
        prev?.map((k) =>
          k.id === key.id && !k.revokedAt ? { ...k, revokedAt: nowIso } : k,
        ),
      );
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(
          "API key revoked, but your session ended or changed accounts before remaining keys could be reloaded. Sign back in to review active keys.",
        );
      } else if (refreshOutcome === "failed") {
        setError(
          "API key revoked, but the full key list couldn’t be reloaded. Click Reload keys once your connection returns to verify remaining keys.",
        );
      }
    } catch (e) {
      const confirmedGone = e instanceof HttpError && e.code === "unavailable";
      const definitePreCommitReject = isDefinitePreCommitReject(
        e,
        "unavailable",
        "operation_in_progress",
      );
      const confirmedCancelled =
        e instanceof HttpError && e.code === "operation_cancelled";
      if (authGen !== authGenRef.current || authLostRef.current) {
        if (
          definitePreCommitReject &&
          (!wasRetryingUnresolved || confirmedCancelled)
        ) {
          clearPersistedKeyOperation(me.accountId, operationId);
        }
        clearCreatedBanner();
        markKeysUnverified();
        if (!definitePreCommitReject) {
          setError(
            "The revocation response was interrupted after your session ended or changed accounts. Sign back in to verify which keys remain active.",
          );
        }
        return;
      }
      if (confirmedGone && created?.key.id === key.id) {
        clearCreatedBanner();
      } else if (!definitePreCommitReject && created?.key.id === key.id) {
        createdPendingVerifyRef.current = true;
        setCreatedPendingVerify(true);
      }
      if (definitePreCommitReject) {
        if (!wasRetryingUnresolved || confirmedCancelled) {
          clearUnresolvedOpIfMatches(operationId);
        }
        await handleDefiniteKeyReject(e);
      } else {
        if (confirmedGone) {
          clearUnresolvedOpIfMatches(operationId);
        } else {
          setUnresolvedOp(opMeta);
        }
        const refreshOutcome = await refresh(false);
        if (refreshOutcome === "auth_failed") {
          setError(
            "The revocation response was interrupted and your session ended or changed accounts before active keys could be reloaded. Sign back in to verify which keys remain active.",
          );
        } else if (refreshOutcome === "pending") {
          // pendingOperationMessage(op) was already set by refresh(false).
        } else if (refreshOutcome !== "ok") {
          markKeysUnverified();
          setError(
            "The revocation response was interrupted and active keys couldn’t be reloaded. Once your connection returns, click Reload keys to verify which keys remain active.",
          );
        } else {
          setError(
            confirmedGone
              ? keyError(e)
              : "The revocation response was interrupted, so Active keys were reloaded. Verify below that the key moved to Revoked.",
          );
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function revokeAll() {
    const existingOp = unresolvedOpRef.current;
    if (existingOp && existingOp.kind !== "revoke_all") {
      setError(
        "A previous API key request hasn’t been verified yet. Click Reload keys to confirm its result before revoking all keys.",
      );
      return;
    }
    const wasRetryingUnresolved = Boolean(existingOp);
    const confirmPrompt = wasRetryingUnresolved
      ? "Retry the previous revoke-all request to confirm its outcome? Any API keys created after that request committed may still be active until you reload and revoke them."
      : "Revoke all active API keys for this account? Every agent and backend script using them will immediately lose access.";
    if (busy || !confirm(confirmPrompt)) return;
    const authGen = authGenRef.current;
    const operationId = existingOp?.operationId ?? crypto.randomUUID();
    const opMeta: UnresolvedKeyOperation = {
      operationId,
      kind: "revoke_all",
    };
    persistKeyOperation(me.accountId, opMeta);
    setCurrentPassword("");
    setRotatePassword("");
    setRecoveryNotice("");
    keyList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    try {
      const result = await request<{
        ok: true;
        revokedCount: number;
        replayed?: boolean;
      }>("/api-keys/revoke-all", me.accountId, { operationId });
      const replayedReceipt = Boolean(result.replayed) || wasRetryingUnresolved;
      clearUnresolvedOpIfMatches(operationId);
      if (authGen !== authGenRef.current || authLostRef.current) {
        clearCreatedBanner();
        markKeysUnverified();
        setError(
          replayedReceipt
            ? "The previous revoke-all request completed, but your session ended or changed accounts before the current key list could be verified. Newer API keys may still be active—sign back in to confirm."
            : "All active API keys were revoked, but your session ended or changed accounts before the key list could be reloaded. Sign back in to confirm.",
        );
        return;
      }
      clearCreatedBanner();
      // A revoke-all acknowledgement proves only that the operationId committed
      // at its original execution time (which may precede credentials created
      // in another browser when retrying an unresolved operationId). Invalidate
      // the displayed inventory instead of synthesizing local revokedAt values
      // so only an authoritative GET /api-keys read establishes current active keys.
      markKeysUnverified();
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(
          replayedReceipt
            ? "The previous revoke-all request completed, but your session ended or changed accounts before the current key list could be verified. Newer API keys may still be active—sign back in to confirm."
            : "All active API keys were revoked, but your session ended or changed accounts before the key list could be reloaded. Sign back in to confirm.",
        );
      } else if (refreshOutcome !== "ok") {
        markKeysUnverified();
        setError(
          replayedReceipt
            ? "The previous revoke-all request completed. Newer API keys may still be active. Reload keys to verify the current list."
            : "All active API keys were revoked, but the key list couldn’t be reloaded. Click Reload keys once your connection returns to confirm.",
        );
      } else if (replayedReceipt) {
        const remainingActive = (keyList.getItems() ?? []).filter(
          isKeyActive,
        ).length;
        setRecoveryNotice(
          remainingActive > 0
            ? `The previous revoke-all request completed, and ${remainingActive} newer API key${remainingActive === 1 ? " remains" : "s remain"} active below. Click Revoke all API keys again to revoke current credentials.`
            : "The previous revoke-all request completed on the server and no active API keys remain.",
        );
      }
    } catch (e) {
      const confirmedCancelled =
        e instanceof HttpError && e.code === "operation_cancelled";
      if (authGen !== authGenRef.current || authLostRef.current) {
        if (
          isDefinitePreCommitReject(e, "operation_in_progress") &&
          (!wasRetryingUnresolved || confirmedCancelled)
        ) {
          clearPersistedKeyOperation(me.accountId, operationId);
        }
        clearCreatedBanner();
        markKeysUnverified();
        if (!isDefinitePreCommitReject(e)) {
          setError(
            "The revoke-all response was interrupted after your session ended or changed accounts. Sign back in to verify that no active keys remain.",
          );
        }
        return;
      }
      if (isDefinitePreCommitReject(e, "operation_in_progress")) {
        if (!wasRetryingUnresolved || confirmedCancelled) {
          clearUnresolvedOpIfMatches(operationId);
        }
        await handleDefiniteKeyReject(e);
      } else {
        setUnresolvedOp(opMeta);
        if (created) {
          createdPendingVerifyRef.current = true;
          setCreatedPendingVerify(true);
        }
        const refreshOutcome = await refresh(false);
        if (refreshOutcome === "auth_failed") {
          setError(
            "The revoke-all response was interrupted and your session ended or changed accounts before active keys could be reloaded. Sign back in to verify that no active keys remain.",
          );
        } else if (refreshOutcome === "pending") {
          // pendingOperationMessage(op) was already set by refresh(false).
        } else if (refreshOutcome !== "ok") {
          markKeysUnverified();
          setError(
            "The revoke-all response was interrupted and active keys couldn’t be reloaded. Once your connection returns, click Reload keys to verify that no active keys remain.",
          );
        } else {
          setError(
            "The revoke-all response was interrupted, so Active keys were reloaded. Verify below that no active keys remain.",
          );
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const activeKeys = (keys ?? []).filter(isKeyActive);
  const inactiveKeys = (keys ?? []).filter((k) => !isKeyActive(k));
  const selectedWorkspaceNames = effectiveSelected
    .map((id) => eligibleWorkspaces.find((w) => w.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  const displayRootValue =
    subtreeState === "error" && confirmFullOnSubtreeError ? "" : rootItemId;
  const grantTargetSummary = allWorkspaces
    ? "all workspaces in this account"
    : effectiveSelected.length === 0
      ? "no workspaces selected"
      : singleWorkspaceId
        ? subtreeState === "idle" || subtreeState === "loading"
          ? `${selectedWorkspaceNames[0]} (loading subtree options…)`
          : subtreeState === "error"
            ? confirmFullOnSubtreeError
              ? `${selectedWorkspaceNames[0]} (entire workspace)`
              : `${selectedWorkspaceNames[0]} (subtree scope unresolved)`
            : missingSelectedSubtree
              ? `${selectedWorkspaceNames[0]} (selected subtree unavailable)`
              : selectedSubtreeOption
                ? `${selectedWorkspaceNames[0]} → subtree “${selectedSubtreeOption.path}” (${selectedSubtreeOption.id.slice(0, 8)})`
                : `${selectedWorkspaceNames[0]} (entire workspace)`
        : `${selectedWorkspaceNames.length} workspaces (${selectedWorkspaceNames.join(", ")})`;
  const exampleUrl =
    created && !created.key.allWorkspaces && created.key.workspaces[0]
      ? `${location.origin}/api/v1/workspaces/${created.key.workspaces[0].id}/snapshot`
      : `${location.origin}/api/v1/me`;

  function renderRotationForm(key: ApiKeySummary) {
    const expired = Boolean(
      key.expiresAt && Date.parse(key.expiresAt) <= Date.now(),
    );
    const hiddenCount = key.allWorkspaces
      ? 0
      : (key.inaccessibleWorkspaces ?? 0);
    return (
      <form onSubmit={(e) => void rotate(e, key)}>
        <p className="field-hint" data-testid="rotation-grant-summary">
          {expired ? "Reactivating with: " : "Replacement grant: "}
          <strong>{formatRotationGrantSummary(key)}</strong>
        </p>
        {hiddenCount > 0 ? (
          <>
            <p
              className="note"
              role="alert"
              data-testid="incomplete-rotation-grant"
            >
              {`This key also includes ${hiddenCount} workspace${hiddenCount === 1 ? "" : "s"} you couldn’t access when keys were loaded. Restore workspace access and reload keys to review the complete grant before rotating, or revoke this key and create a narrower replacement.`}
            </p>
            <div className="actions">
              <button
                type="button"
                className="primary"
                disabled={busy || reloading}
                onClick={() => void reloadKeys()}
              >
                Reload keys to review grant
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setRotatingId(undefined);
                  setRotatePassword("");
                }}
              >
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <label>
              Confirm password to rotate {key.name}
              <input
                type="password"
                autoComplete="current-password"
                maxLength={1024}
                required
                value={rotatePassword}
                onChange={(e) => setRotatePassword(e.target.value)}
              />
            </label>
            <div className="actions">
              <button className="primary" disabled={busy}>
                Confirm rotate
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setRotatingId(undefined);
                  setRotatePassword("");
                }}
              >
                Cancel
              </button>
            </div>
          </>
        )}
      </form>
    );
  }

  function requestClose() {
    if (busy) return;
    if (!confirmDiscardUncopiedToken("close")) {
      return;
    }
    close();
  }

  return (
    <Modal name="API keys" close={requestClose} busy={busy}>
      <p>
        Create scoped API keys for AI agents and website backend scripts. API
        keys cannot manage workspace members, backups, sessions, or other API
        keys.{" "}
        <a href="/docs" target="_blank" rel="noopener">
          API &amp; AI Agent docs ↗
        </a>
      </p>

      {!authLost && created && !createdPendingVerify && (
        <section className="transfer-block" aria-label="New API key">
          <p className="note" role="status">
            Copy this API key now. You won’t be able to see it again.
          </p>
          <label>
            API key for {created.key.name}
            <input
              className="key-secret"
              value={created.token}
              readOnly
              onFocus={(e) => e.currentTarget.select()}
              onCopy={(e) => {
                const el = e.currentTarget;
                const start = el.selectionStart ?? 0;
                const end = el.selectionEnd ?? 0;
                if (start === 0 && end === created.token.length) {
                  setCopiedKeyId(created.key.id);
                  setCopyError(false);
                }
              }}
            />
          </label>
          <div className="actions">
            <button
              type="button"
              className="primary"
              onClick={async () => {
                const targetKeyId = created.key.id;
                const targetToken = created.token;
                try {
                  await navigator.clipboard.writeText(targetToken);
                  if (createdRef.current?.key.id === targetKeyId) {
                    setCopiedKeyId(targetKeyId);
                    setCopyError(false);
                  }
                } catch {
                  if (createdRef.current?.key.id === targetKeyId) {
                    setCopiedKeyId((prev) =>
                      prev === targetKeyId ? undefined : prev,
                    );
                    setCopyError(true);
                  }
                }
              }}
            >
              {copied ? "Copied" : "Copy key"}
            </button>
            <button
              type="button"
              onClick={() => {
                if (!confirmDiscardUncopiedToken("dismiss")) return;
                clearCreatedBanner();
              }}
            >
              Done
            </button>
          </div>
          {copyError && (
            <small role="alert">Select and copy the key manually.</small>
          )}
          <pre className="key-snippet">
            {`# Store the copied key in CMS_API_KEY (avoid pasting secrets directly into shell history):\ncurl -H "Authorization: Bearer $CMS_API_KEY" \\\n  "${exampleUrl}"`}
          </pre>
        </section>
      )}

      {!authLost && (
        <form className="transfer-block" onSubmit={(e) => void create(e)}>
          <h2>Create API key</h2>
          <label>
            Key name
            <input
              name="name"
              placeholder="e.g. Website backend or AI agent"
              maxLength={100}
              required
              value={name}
              onChange={(e) => {
                nameDraftGenRef.current += 1;
                setName(e.target.value);
              }}
            />
          </label>
          <label>
            Permission
            <Picker<ApiKeyScope>
              label="Permission"
              value={scope}
              onSelect={(next) => {
                createDraftGenRef.current += 1;
                setCurrentPassword("");
                setPendingScopeReview(false);
                setScope(next);
              }}
              options={[
                { id: "read", label: "Read only (active items & files)" },
                {
                  id: "write",
                  label:
                    "Read & write (items, batch edits, files, archived & history)",
                },
              ]}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={allWorkspaces}
              onChange={(e) => {
                createDraftGenRef.current += 1;
                setCurrentPassword("");
                setPendingScopeReview(false);
                setAllWorkspaces(e.target.checked);
              }}
            />
            All workspaces in this account
          </label>
          {!allWorkspaces && (
            <div
              className="key-workspaces"
              role="group"
              aria-label="Workspaces"
            >
              {eligibleWorkspaces.length ? (
                eligibleWorkspaces.map((w) => (
                  <label key={w.id} className="check">
                    <input
                      type="checkbox"
                      checked={effectiveSelected.includes(w.id)}
                      onChange={() => toggleWorkspace(w.id)}
                    />
                    {w.name} ({w.role})
                  </label>
                ))
              ) : (
                <small>
                  No writable workspaces available. Switch permission to Read
                  only.
                </small>
              )}
            </div>
          )}
          {singleWorkspaceId && (
            <>
              <label>
                Subtree scope
                <Picker
                  label="Subtree scope"
                  searchable
                  value={displayRootValue}
                  disabled={
                    subtreeState !== "ready" ||
                    (subtreeOptions.length === 0 && !missingSelectedSubtree)
                  }
                  onSelect={(id) => setWorkspaceRoot(singleWorkspaceId, id)}
                  options={[
                    {
                      id: "",
                      label:
                        subtreeState === "idle" || subtreeState === "loading"
                          ? "Entire workspace (loading items…)"
                          : subtreeState === "ready" &&
                              subtreeOptions.length === 0
                            ? "Entire workspace (no items yet)"
                            : "Entire workspace",
                    },
                    ...(displayRootValue && !selectedSubtreeOption
                      ? [
                          {
                            id: displayRootValue,
                            disabled: true,
                            label:
                              subtreeState === "ready"
                                ? "Previously selected subtree (unavailable — choose a new scope)"
                                : subtreeState === "error"
                                  ? "Previously selected subtree (couldn’t verify)"
                                  : "Previously selected subtree (loading items…)",
                          },
                        ]
                      : []),
                    ...subtreeOptions.map((opt) => ({
                      id: opt.id,
                      label: opt.text,
                    })),
                  ]}
                />
              </label>
              {missingSelectedSubtree && (
                <small role="alert">
                  The previously selected subtree is no longer available in this
                  workspace. Choose another subtree or select Entire workspace.
                </small>
              )}
              {subtreeState === "error" && (
                <div className="subtree-error" role="alert">
                  <small>
                    Couldn’t load workspace items for subtree scoping.{" "}
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => setSubtreeNonce((n) => n + 1)}
                    >
                      Retry loading items
                    </button>
                  </small>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={confirmFullOnSubtreeError}
                      onChange={(e) => {
                        createDraftGenRef.current += 1;
                        setCurrentPassword("");
                        setPendingScopeReview(false);
                        setConfirmFullOnSubtreeError(e.target.checked);
                      }}
                    />
                    Grant access to the entire workspace without subtree
                    restriction
                  </label>
                </div>
              )}
            </>
          )}
          <label>
            Expiration
            <Picker
              label="Expiration"
              value={expiresInDays}
              onSelect={(days) => {
                createDraftGenRef.current += 1;
                setCurrentPassword("");
                setExpiresInDays(days);
              }}
              options={[
                { id: "30", label: "30 days" },
                { id: "90", label: "90 days" },
                { id: "365", label: "1 year" },
                { id: "", label: "No expiration" },
              ]}
            />
          </label>
          <label>
            Current password
            <input
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              maxLength={1024}
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </label>
          <small className="field-hint">
            Confirm your account password to create an API key.
          </small>
          {pendingScopeReview && (
            <div
              className="subtree-error"
              role="alert"
              data-testid="scope-review-notice"
            >
              <small>
                Your workspace permissions changed while configuring this key.
                Review the selected workspaces and subtree scope below, or
                adjust your selection before continuing.
              </small>
              <div className="actions">
                <button
                  type="button"
                  onClick={() => {
                    setPendingScopeReview(false);
                    setError("");
                  }}
                >
                  Confirm reviewed scope
                </button>
              </div>
            </div>
          )}
          <p className="field-hint" data-testid="grant-summary">
            Effective grant:{" "}
            <strong>{scope === "write" ? "Read & write" : "Read-only"}</strong>{" "}
            access to <strong>{grantTargetSummary}</strong>.
          </p>
          <div className="actions">
            <button
              className="primary"
              disabled={
                busy || (!allWorkspaces && eligibleWorkspaces.length === 0)
              }
            >
              Create API key
            </button>
          </div>
        </form>
      )}

      {!authLost && recoveryNotice && (
        <p
          className="notice"
          role="status"
          data-testid="operation-recovery-notice"
        >
          {recoveryNotice}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {sessionLost && onSessionExpired && (
        <div className="actions">
          <button
            type="button"
            className="primary"
            onClick={() => {
              close();
              onSessionExpired();
            }}
          >
            Sign in again
          </button>
        </div>
      )}
      {accountChanged && (
        <div className="actions">
          <button
            type="button"
            className="primary"
            onClick={() => location.reload()}
          >
            Reload page
          </button>
        </div>
      )}

      <div className="line">
        <h2>
          {!authLost && keys !== undefined
            ? keysState === "error"
              ? locallyMutatedKeys
                ? `Locally updated keys${activeKeys.length > 0 ? ` (${activeKeys.length})` : ""}`
                : `Last known keys${activeKeys.length > 0 ? ` (${activeKeys.length})` : ""}`
              : `Active keys (${activeKeys.length})`
            : "Active keys"}
        </h2>
        {!authLost && (
          <button
            type="button"
            disabled={busy || reloading}
            onClick={() => void reloadKeys()}
          >
            Reload keys
          </button>
        )}
        {!authLost &&
          (activeKeys.length > 0 || unresolvedOp?.kind === "revoke_all") && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void revokeAll()}
            >
              Revoke all API keys
            </button>
          )}
      </div>

      {!authLost && keys !== undefined && keysState === "error" && (
        <p className="note">
          {locallyMutatedKeys
            ? "Showing locally updated credentials—click Reload keys to verify the full list from the server."
            : "Couldn’t verify current API keys with the server—showing last known credentials until Reload keys succeeds."}
        </p>
      )}

      {authLost || keys === undefined ? (
        authLost || keysState === "error" ? (
          sessionLost ? (
            <p>Active API keys aren’t available until you sign in again.</p>
          ) : accountChanged ? (
            <p>
              This tab’s account changed. Reload or sign back in to the issuing
              account to view API keys.
            </p>
          ) : (
            <p>
              Active API keys couldn’t be verified. Use Reload keys to check
              current credentials.
            </p>
          )
        ) : (
          <p>Loading API keys…</p>
        )
      ) : activeKeys.length === 0 ? (
        keysState === "error" ? (
          <p>
            Active API keys couldn’t be verified. Use Reload keys to check
            current credentials.
          </p>
        ) : (
          <p>No active API keys.</p>
        )
      ) : (
        activeKeys.map((key) => (
          <div key={key.id} className="transfer-block key-row">
            <div className="line">
              <strong>{key.name}</strong>
              <span className="key-badge">
                {key.scope === "write" ? "Read & write" : "Read only"}
              </span>
            </div>
            <small>
              <code>{key.keyPrefix}…</code> · {formatKeyWorkspaceTarget(key)}
              {key.rootItemId ? ` · Subtree: ${formatSubtreeTarget(key)}` : ""}
            </small>
            <small>
              Created {new Date(key.createdAt).toLocaleString()} ·{" "}
              {key.expiresAt
                ? `Expires ${new Date(key.expiresAt).toLocaleDateString()}`
                : "No expiration"}{" "}
              ·{" "}
              {key.lastUsedAt
                ? `Last used ${new Date(key.lastUsedAt).toLocaleString()}${key.lastUsedIp ? ` (${key.lastUsedIp})` : ""}`
                : "Never used"}
            </small>
            {rotatingId === key.id ? (
              renderRotationForm(key)
            ) : (
              <div className="actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setCurrentPassword("");
                    setRotatingId(key.id);
                    setRotatePassword("");
                  }}
                >
                  Rotate
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void revoke(key)}
                >
                  Revoke
                </button>
              </div>
            )}
          </div>
        ))
      )}

      {!authLost && inactiveKeys.length > 0 && (
        <details>
          <summary>Revoked or expired keys ({inactiveKeys.length})</summary>
          {inactiveKeys.map((key) => (
            <div key={key.id} className="transfer-block key-row">
              <div className="line">
                <strong>{key.name}</strong>
                <span className="key-badge">
                  {key.revokedAt ? "Revoked" : "Expired"}
                </span>
              </div>
              <small>
                <code>{key.keyPrefix}…</code> ·{" "}
                {key.scope === "write" ? "Read & write" : "Read only"} ·{" "}
                {formatKeyWorkspaceTarget(key)}
                {key.rootItemId
                  ? ` · Subtree: ${formatSubtreeTarget(key)}`
                  : ""}
              </small>
              <small>
                Created {new Date(key.createdAt).toLocaleString()} ·{" "}
                {key.revokedAt
                  ? `Revoked ${new Date(key.revokedAt).toLocaleString()}`
                  : `Expired ${new Date(key.expiresAt!).toLocaleDateString()}`}
              </small>
              {!key.revokedAt &&
                (rotatingId === key.id ? (
                  renderRotationForm(key)
                ) : (
                  <div className="actions">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setError("");
                        setCurrentPassword("");
                        setRotatingId(key.id);
                        setRotatePassword("");
                      }}
                    >
                      Rotate
                    </button>
                  </div>
                ))}
            </div>
          ))}
        </details>
      )}
    </Modal>
  );
}
