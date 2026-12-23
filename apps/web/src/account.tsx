import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ApiKeySummary, Identity, SessionSummary } from "@cms/core/model";
import { Modal } from "./guest-panel";
import { isKeyActive, type ExternalAuthLoss } from "./api-key-lifecycle";
import {
  HttpError,
  isDefinitePreCommitReject,
  isSessionAuthFailure,
  rateLimitMessage,
  request,
} from "./http";
import { useVerifiedList } from "./verified-list";

function summarizeUserAgent(ua: string | null) {
  if (!ua) return "Browser session";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Vivaldi\//.test(ua)
      ? "Vivaldi"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua) && !/Chromium\//.test(ua)
          ? "Chrome"
          : /Chromium\//.test(ua)
            ? "Chromium"
            : /Safari\//.test(ua)
              ? "Safari"
              : null;
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  if (browser && os) return `${browser} on ${os}`;
  if (browser) return browser;
  return ua.length > 48 ? ua.slice(0, 48) + "…" : ua;
}

function accountError(error: unknown) {
  if (error instanceof HttpError) {
    if (error.code === "invalid_current_password")
      return "Enter your current password correctly.";
    if (error.status === 401)
      return "Your session expired. Sign in again to manage your account.";
    if (error.status === 429) return rateLimitMessage(error);
    if (error.code === "wrong_account")
      return "This tab’s account changed. Reload and try again.";
    if (error.code === "invalid_password")
      return "Enter a new password between 8 and 1,024 characters.";
    if (error.code === "cannot_revoke_current_session")
      return "Use Sign out in the header to end this browser’s session.";
    if (error.code === "unavailable")
      return "That browser session has already ended.";
  }
  return "Couldn’t update account security. Check your connection and try again.";
}

export function AccountModal({
  me,
  externalAuthLoss,
  close,
  onAuthLoss,
  onSessionExpired,
  onSessionRotationStart,
  onSessionRotationEnd,
}: {
  me: Identity;
  externalAuthLoss?: ExternalAuthLoss;
  close: () => void;
  onAuthLoss?: (reason: ExternalAuthLoss) => void;
  onSessionExpired?: () => void;
  onSessionRotationStart?: () => void;
  onSessionRotationEnd?: (rotated: boolean) => void;
}) {
  const sessionList = useVerifiedList<SessionSummary>();
  const sessions = sessionList.items;
  const sessionsState = sessionList.state;
  const [activeKeyCount, setActiveKeyCount] = useState<number>();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeApiKeys, setRevokeApiKeys] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [sessionLost, setSessionLost] = useState(false);
  const [accountChanged, setAccountChanged] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const authGenRef = useRef(0);
  const mountedRef = useRef(true);
  const authLost = sessionLost || accountChanged;
  const authLostRef = useRef(false);
  authLostRef.current = authLost;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionList.invalidateRefreshes();
    };
  }, []);

  function handleAccountAuthFailure(
    err: HttpError,
    updateError = true,
    customMessage?: string,
    notifyParent = true,
  ) {
    authGenRef.current += 1;
    authLostRef.current = true;
    sessionList.invalidateRefreshes();
    sessionList.markUnverified();
    setActiveKeyCount(undefined);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setRevokeApiKeys(false);
    setStatus("");
    const reason: ExternalAuthLoss =
      err.code === "wrong_account" ? "wrong_account" : "session_lost";
    setSessionLost(err.status === 401);
    setAccountChanged(err.code === "wrong_account");
    if (updateError) {
      setError(
        customMessage ??
          (err.status === 401
            ? "This browser session has ended. Sign in again to continue—any unsaved local edits on this device are preserved."
            : accountError(err)),
      );
    }
    if (notifyParent) onAuthLoss?.(reason);
  }

  async function refresh(
    clearError = true,
  ): Promise<"ok" | "auth_failed" | "failed" | "stale"> {
    if (!mountedRef.current) return "stale";
    if (authLostRef.current) return "auth_failed";
    const authGen = authGenRef.current;
    const ticket = sessionList.beginRefresh();
    setActiveKeyCount(undefined);
    void request<ApiKeySummary[]>("/api-keys", me.accountId)
      .then((keys) => {
        if (
          mountedRef.current &&
          ticket.isCurrent() &&
          authGen === authGenRef.current &&
          !authLostRef.current
        ) {
          setActiveKeyCount(keys.filter(isKeyActive).length);
        }
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          !ticket.isCurrent() ||
          authGen !== authGenRef.current ||
          authLostRef.current
        )
          return;
        if (isSessionAuthFailure(err)) {
          handleAccountAuthFailure(err, clearError);
          return;
        }
        setActiveKeyCount(undefined);
      });

    try {
      const loaded = await request<SessionSummary[]>("/sessions", me.accountId);
      if (!mountedRef.current) return "stale";
      if (authGen !== authGenRef.current || authLostRef.current) {
        return "auth_failed";
      }
      if (!ticket.succeed(loaded)) return "stale";
      setSessionLost(false);
      setAccountChanged(false);
      if (clearError) setError("");
      return "ok";
    } catch (err) {
      if (!mountedRef.current) return "stale";
      if (authGen !== authGenRef.current || authLostRef.current) {
        return "auth_failed";
      }
      if (!ticket.isCurrent()) return "stale";
      if (isSessionAuthFailure(err)) {
        handleAccountAuthFailure(err, clearError);
        return "auth_failed";
      }
      ticket.fail();
      if (clearError) {
        setError(
          "Couldn’t load active sessions. Check your connection and try again.",
        );
      }
      return "failed";
    }
  }

  async function reloadSessions() {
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
    authLostRef.current = false;
    setSessionLost(false);
    setAccountChanged(false);
    void refresh();
  }, [me.accountId]);

  useEffect(() => {
    if (!externalAuthLoss || authLostRef.current) return;
    const syntheticErr =
      externalAuthLoss === "wrong_account"
        ? new HttpError(403, "wrong_account")
        : new HttpError(401, "unauthenticated");
    handleAccountAuthFailure(syntheticErr, !error, undefined, false);
  }, [externalAuthLoss]);

  async function handleAccountFailure(
    kind: "password" | "revoke-one" | "revoke-others",
    e: unknown,
  ) {
    if (
      kind === "revoke-one" &&
      e instanceof HttpError &&
      e.code === "unavailable"
    ) {
      setError(accountError(e));
      const outcome = await refresh(false);
      if (outcome !== "ok" && outcome !== "auth_failed") {
        sessionList.markUnverified();
        setActiveKeyCount(undefined);
      }
      return;
    }

    if (isDefinitePreCommitReject(e)) {
      if (isSessionAuthFailure(e)) {
        handleAccountAuthFailure(
          e,
          true,
          e.status === 401
            ? "Your session expired. Sign in again to manage your account—any unsaved local edits on this device are preserved."
            : accountError(e),
        );
        return;
      }
      setError(accountError(e));
      await sessionList.recoverAfterDefiniteReject(
        e,
        async () => (await refresh(false)) === "ok",
      );
      return;
    }

    try {
      await request<Identity>("/me", me.accountId);
      const outcome = await refresh(false);
      if (outcome === "auth_failed") return;
      const refreshed = outcome === "ok";
      if (!refreshed) {
        sessionList.markUnverified();
      }
      if (kind === "password") {
        setError(
          "The password-change response was interrupted. This browser session is still active, though your new password may already be saved—check which password applies before trying again.",
        );
      } else {
        setError(
          refreshed
            ? "The session-revocation response was interrupted, so Active sessions were reloaded. Verify the remaining sessions below."
            : "The session-revocation response was interrupted and active sessions couldn’t be reloaded. Click Reload sessions once your connection returns to verify.",
        );
      }
    } catch (probeErr) {
      if (isSessionAuthFailure(probeErr)) {
        handleAccountAuthFailure(
          probeErr,
          true,
          probeErr.status === 401
            ? kind === "password"
              ? "The password-change response was interrupted after your previous session ended. Your new password is likely already active—sign in with your new password first (if that fails, try your previous password). Any unsaved local edits on this device are preserved."
              : "The session-revocation response was interrupted after this browser’s previous session ended. Sign in again to continue—any unsaved local edits on this device are preserved."
            : accountError(probeErr),
        );
        return;
      }
      sessionList.markUnverified();
      setActiveKeyCount(undefined);
      setError(
        kind === "password"
          ? "The password-change response was interrupted and session status couldn’t be verified. Your new password may already be active—once your connection returns, click Reload sessions or sign in with your new password first (unsaved local edits stay on this device)."
          : "The session-revocation response was interrupted and active sessions couldn’t be reloaded. Once your connection returns, click Reload sessions to verify.",
      );
    }
  }

  async function submitPasswordChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setError("Enter your current password.");
      return;
    }
    if (
      newPassword.length < 8 ||
      newPassword.length > 1024 ||
      newPassword.trim() === ""
    ) {
      setError("Enter a new password between 8 and 1,024 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("The new passwords must match.");
      return;
    }
    const authGen = authGenRef.current;
    const submittedCurrent = currentPassword;
    const submittedNew = newPassword;
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    sessionList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    setStatus("");
    let rotated = false;
    onSessionRotationStart?.();
    try {
      const result = await request<{
        ok: true;
        revokedSessions: number;
        revokedApiKeys: number;
      }>("/account/password", me.accountId, {
        currentPassword: submittedCurrent,
        newPassword: submittedNew,
        revokeApiKeys,
      });
      rotated = true;
      onSessionRotationEnd?.(true);
      if (authGen !== authGenRef.current || authLostRef.current) {
        setRevokeApiKeys(false);
        setStatus("");
        setError(
          "Password updated, but your session ended or this tab’s account changed before active sessions could be reloaded.",
        );
        return;
      }
      setRevokeApiKeys(false);
      const parts = [
        "Password updated.",
        result.revokedSessions > 0
          ? `Signed out ${result.revokedSessions} other browser session${result.revokedSessions === 1 ? "" : "s"}.`
          : "All other browser sessions remain signed out.",
      ];
      if (result.revokedApiKeys > 0) {
        parts.push(
          `Revoked ${result.revokedApiKeys} active API key${result.revokedApiKeys === 1 ? "" : "s"}.`,
        );
      }
      setStatus(parts.join(" "));
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(
          "Password updated, but your session ended or this tab’s account changed before active sessions could be reloaded.",
        );
      } else if (refreshOutcome === "failed") {
        sessionList.markUnverified();
        setError(
          "Couldn’t reload active sessions—click Reload sessions to verify the updated list.",
        );
      }
    } catch (e) {
      if (!rotated) {
        rotated = true;
        onSessionRotationEnd?.(false);
      }
      if (authGen !== authGenRef.current || authLostRef.current) return;
      await handleAccountFailure("password", e);
    } finally {
      if (!rotated) onSessionRotationEnd?.(false);
      setBusy(false);
    }
  }

  async function revokeOne(session: SessionSummary) {
    if (busy) return;
    const authGen = authGenRef.current;
    sessionList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await request(
        "/sessions/" + session.id,
        me.accountId,
        undefined,
        undefined,
        "DELETE",
      );
      if (authGen !== authGenRef.current || authLostRef.current) {
        setStatus("");
        setError(
          "Signed out that browser session, but your session ended or this tab’s account changed before active sessions could be reloaded.",
        );
        return;
      }
      setStatus("Signed out that browser session.");
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(
          "Signed out that browser session, but your session ended or this tab’s account changed before active sessions could be reloaded.",
        );
      } else if (refreshOutcome === "failed") {
        sessionList.markUnverified();
        setError(
          "Couldn’t reload active sessions—click Reload sessions to verify the updated list.",
        );
      }
    } catch (e) {
      if (authGen !== authGenRef.current || authLostRef.current) return;
      await handleAccountFailure("revoke-one", e);
    } finally {
      setBusy(false);
    }
  }

  async function revokeOthers() {
    if (
      busy ||
      !confirm(
        "Sign out all other browsers and devices signed in to this account?",
      )
    )
      return;
    const authGen = authGenRef.current;
    sessionList.invalidateRefreshes();
    setReloading(false);
    setBusy(true);
    setError("");
    setStatus("");
    let rotated = false;
    onSessionRotationStart?.();
    try {
      const result = await request<{ ok: true; revokedCount: number }>(
        "/sessions/revoke-others",
        me.accountId,
        {},
      );
      rotated = true;
      onSessionRotationEnd?.(true);
      if (authGen !== authGenRef.current || authLostRef.current) {
        setStatus("");
        setError(
          "Signed out other browser sessions, but your session ended or this tab’s account changed before active sessions could be reloaded.",
        );
        return;
      }
      setStatus(
        result.revokedCount > 0
          ? `Signed out ${result.revokedCount} other browser session${result.revokedCount === 1 ? "" : "s"}.`
          : "No other active browser sessions were found.",
      );
      const refreshOutcome = await refresh(false);
      if (refreshOutcome === "auth_failed") {
        setError(
          "Signed out other browser sessions, but your session ended or this tab’s account changed before active sessions could be reloaded.",
        );
      } else if (refreshOutcome === "failed") {
        sessionList.markUnverified();
        setError(
          "Couldn’t reload active sessions—click Reload sessions to verify the updated list.",
        );
      }
    } catch (e) {
      if (!rotated) {
        rotated = true;
        onSessionRotationEnd?.(false);
      }
      if (authGen !== authGenRef.current || authLostRef.current) return;
      await handleAccountFailure("revoke-others", e);
    } finally {
      if (!rotated) onSessionRotationEnd?.(false);
      setBusy(false);
    }
  }

  const otherSessions = (sessions ?? []).filter((s) => !s.current);

  function requestClose() {
    if (busy) return;
    close();
  }

  return (
    <Modal name="Account & security" close={requestClose} busy={busy}>
      {accountChanged ? (
        <p>
          This tab’s signed-in account changed. Reload the page to manage the
          current account.
        </p>
      ) : sessionLost ? (
        <p>
          Session ended for <strong>{me.username ?? me.accountId}</strong>. Sign
          in again to manage your account and active browser sessions.
        </p>
      ) : (
        <p>
          Signed in as <strong>{me.username ?? me.accountId}</strong>. Manage
          your password and active browser sessions (sessions expire after 14
          days of inactivity, up to 30 days after sign-in).
        </p>
      )}

      {status && (
        <p className="notice" role="status">
          {status}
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

      {!authLost && (
        <form
          className="transfer-block"
          onSubmit={(e) => void submitPasswordChange(e)}
        >
          <h2>Change password</h2>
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
          <label>
            New password
            <input
              name="newPassword"
              type="password"
              autoComplete="new-password"
              minLength={8}
              maxLength={1024}
              required
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </label>
          <small className="field-hint">
            Minimum 8 characters, any type of characters. Changing your password
            signs out other browsers automatically.
          </small>
          <label>
            Confirm new password
            <input
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              minLength={8}
              maxLength={1024}
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={revokeApiKeys}
              onChange={(e) => setRevokeApiKeys(e.target.checked)}
            />
            Also revoke all active API keys
            {activeKeyCount !== undefined ? ` (${activeKeyCount} active)` : ""}
          </label>
          <div className="actions">
            <button className="primary" disabled={busy}>
              Update password
            </button>
          </div>
        </form>
      )}

      <div className="line">
        <h2>
          {sessions && sessionsState === "error"
            ? `Last known sessions (${sessions.length})`
            : `Active sessions${sessions ? ` (${sessions.length})` : ""}`}
        </h2>
        {!authLost && (
          <button
            type="button"
            disabled={busy || reloading}
            onClick={() => void reloadSessions()}
          >
            Reload sessions
          </button>
        )}
        {!authLost && otherSessions.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void revokeOthers()}
          >
            Sign out other sessions
          </button>
        )}
      </div>

      {sessions !== undefined && sessionsState === "error" && (
        <p className="note">
          Couldn’t verify current sessions with the server—showing last known
          sessions until Reload sessions succeeds.
        </p>
      )}

      {sessions === undefined ? (
        sessionsState === "error" ? (
          sessionLost ? (
            <p>Active sessions aren’t available until you sign in again.</p>
          ) : accountChanged ? (
            <p>
              Active sessions aren’t available because this tab’s account
              changed. Reload the page to continue.
            </p>
          ) : (
            <p>
              Active sessions couldn’t be loaded. Use Reload sessions to try
              again.
            </p>
          )
        ) : (
          <p>Loading active sessions…</p>
        )
      ) : sessions.length === 0 ? (
        <p>No active sessions.</p>
      ) : (
        sessions.map((session) => (
          <div key={session.id} className="transfer-block key-row">
            <div className="line">
              <strong>{summarizeUserAgent(session.userAgent)}</strong>
              <span className="key-badge">
                {session.current ? "This browser" : "Active"}
              </span>
            </div>
            <small>
              {session.ip ? `IP ${session.ip} · ` : ""}
              {session.lastSeenAt
                ? `Last active ${new Date(session.lastSeenAt).toLocaleString()}`
                : session.createdAt
                  ? `Signed in ${new Date(session.createdAt).toLocaleString()}`
                  : "Active session"}{" "}
              · Expires {new Date(session.expiresAt).toLocaleDateString()}
            </small>
            {!session.current && (
              <div className="actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void revokeOne(session)}
                >
                  Sign out session
                </button>
              </div>
            )}
          </div>
        ))
      )}
    </Modal>
  );
}
