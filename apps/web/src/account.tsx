import { useEffect, useState, type FormEvent } from "react";
import type { ApiKeySummary, Identity, SessionSummary } from "@cms/core/model";
import { Modal } from "./guest-panel";
import { HttpError, request } from "./http";

function isKeyActive(key: ApiKeySummary) {
  if (key.revokedAt) return false;
  if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return false;
  return true;
}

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
    if (error.status === 429) {
      const secs = error.delay ? Math.max(1, Math.ceil(error.delay / 1000)) : 0;
      return secs
        ? `Too many attempts. Wait ${secs}s and try again.`
        : "Too many attempts. Wait a moment and try again.";
    }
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
  close,
}: {
  me: Identity;
  close: () => void;
}) {
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const [activeKeyCount, setActiveKeyCount] = useState<number>();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeApiKeys, setRevokeApiKeys] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  async function refresh() {
    try {
      const [loadedSessions, loadedKeys] = await Promise.all([
        request<SessionSummary[]>("/sessions", me.accountId),
        request<ApiKeySummary[]>("/api-keys", me.accountId),
      ]);
      setSessions(loadedSessions);
      setActiveKeyCount(loadedKeys.filter(isKeyActive).length);
    } catch {
      setError(
        "Couldn’t load active sessions. Check your connection and try again.",
      );
    }
  }

  useEffect(() => {
    void refresh();
  }, [me.accountId]);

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
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const result = await request<{
        ok: true;
        revokedSessions: number;
        revokedApiKeys: number;
      }>("/account/password", me.accountId, {
        currentPassword,
        newPassword,
        revokeApiKeys,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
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
      await refresh();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  }

  async function revokeOne(session: SessionSummary) {
    if (busy) return;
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
      setStatus("Signed out that browser session.");
      await refresh();
    } catch (e) {
      setError(accountError(e));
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
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const result = await request<{ ok: true; revokedCount: number }>(
        "/sessions/revoke-others",
        me.accountId,
        {},
      );
      setStatus(
        result.revokedCount > 0
          ? `Signed out ${result.revokedCount} other browser session${result.revokedCount === 1 ? "" : "s"}.`
          : "No other active browser sessions were found.",
      );
      await refresh();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  }

  const otherSessions = (sessions ?? []).filter((s) => !s.current);

  return (
    <Modal name="Account & security" close={close}>
      <p>
        Signed in as <strong>{me.username ?? me.accountId}</strong>. Manage your
        password and active browser sessions.
      </p>

      {status && (
        <p className="notice" role="status">
          {status}
        </p>
      )}
      {error && <p role="alert">{error}</p>}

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

      <div className="line">
        <h2>Active sessions{sessions ? ` (${sessions.length})` : ""}</h2>
        {otherSessions.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void revokeOthers()}
          >
            Sign out other sessions
          </button>
        )}
      </div>

      {sessions === undefined ? (
        <p>Loading active sessions…</p>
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
