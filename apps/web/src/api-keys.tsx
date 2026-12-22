import { useEffect, useState, type FormEvent } from "react";
import type { ApiKeyScope, ApiKeySummary, Identity } from "@cms/core/model";
import { Modal } from "./guest-panel";
import { HttpError, request } from "./http";

type CreatedKey = { key: ApiKeySummary; token: string };

function isKeyActive(key: ApiKeySummary) {
  if (key.revokedAt) return false;
  if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return false;
  return true;
}

function keyError(error: unknown) {
  if (error instanceof HttpError) {
    if (error.status === 401)
      return "Your session expired. Sign in again to manage API keys.";
    if (error.status === 429)
      return "Too many requests. Wait a moment and try again.";
    if (error.code === "wrong_account")
      return "This tab’s account changed. Reload and try again.";
    if (error.code === "unavailable")
      return "That API key or workspace is no longer available.";
    if (error.code === "api_key_limit")
      return "You can have at most 25 active API keys. Revoke an unused key first.";
    if (error.code === "workspaces_required")
      return "Choose at least one workspace or allow all workspaces.";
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
  close,
}: {
  me: Identity;
  activeWorkspaceId: string;
  close: () => void;
}) {
  const [keys, setKeys] = useState<ApiKeySummary[]>();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiKeyScope>("read");
  const [allWorkspaces, setAllWorkspaces] = useState(false);
  const [selected, setSelected] = useState<string[]>([activeWorkspaceId]);
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [created, setCreated] = useState<CreatedKey>();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function refresh() {
    try {
      setKeys(await request<ApiKeySummary[]>("/api-keys", me.accountId));
      setError("");
    } catch {
      setError("Couldn’t load API keys. Check your connection and try again.");
    }
  }

  useEffect(() => {
    void refresh();
  }, [me.accountId]);

  const eligibleWorkspaces = me.workspaces.filter(
    (w) => scope === "read" || w.role !== "viewer",
  );
  const effectiveSelected = selected.filter((id) =>
    eligibleWorkspaces.some((w) => w.id === id),
  );

  function toggleWorkspace(id: string) {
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
    setBusy(true);
    setError("");
    try {
      const result = await request<CreatedKey>("/api-keys", me.accountId, {
        name: trimmed,
        scope,
        allWorkspaces,
        workspaceIds: allWorkspaces ? [] : effectiveSelected,
        expiresInDays: expiresInDays ? Number(expiresInDays) : null,
      });
      setCreated(result);
      setCopied(false);
      setCopyError(false);
      setName("");
      await refresh();
    } catch (e) {
      setError(keyError(e));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(key: ApiKeySummary) {
    if (
      busy ||
      !confirm(
        `Revoke "${key.name}" (${key.keyPrefix}…)? Any agent or script using it will immediately lose access.`,
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      await request(
        "/api-keys/" + key.id,
        me.accountId,
        undefined,
        undefined,
        "DELETE",
      );
      if (created?.key.id === key.id) setCreated(undefined);
      await refresh();
    } catch (e) {
      setError(keyError(e));
    } finally {
      setBusy(false);
    }
  }

  async function revokeAll() {
    if (
      busy ||
      !confirm(
        "Revoke all active API keys for this account? Every agent and backend script using them will immediately lose access.",
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      await request("/api-keys/revoke-all", me.accountId, {});
      setCreated(undefined);
      await refresh();
    } catch (e) {
      setError(keyError(e));
    } finally {
      setBusy(false);
    }
  }

  const activeKeys = (keys ?? []).filter(isKeyActive);
  const inactiveKeys = (keys ?? []).filter((k) => !isKeyActive(k));
  const exampleUrl =
    created && !created.key.allWorkspaces && created.key.workspaces[0]
      ? `${location.origin}/api/v1/workspaces/${created.key.workspaces[0].id}/snapshot`
      : `${location.origin}/api/v1/me`;

  return (
    <Modal name="API keys" close={close}>
      <p>
        Create scoped API keys for AI agents and website backend scripts. API
        keys cannot manage workspace members, backups, or other API keys.
      </p>

      {created && (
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
            />
          </label>
          <div className="actions">
            <button
              type="button"
              className="primary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created.token);
                  setCopied(true);
                  setCopyError(false);
                } catch {
                  setCopied(false);
                  setCopyError(true);
                }
              }}
            >
              {copied ? "Copied" : "Copy key"}
            </button>
            <button type="button" onClick={() => setCreated(undefined)}>
              Done
            </button>
          </div>
          {copyError && (
            <small role="alert">Select and copy the key manually.</small>
          )}
          <pre className="key-snippet">
            {`curl -H "Authorization: Bearer ${created.token}" \\\n  "${exampleUrl}"`}
          </pre>
        </section>
      )}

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
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Permission
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value as ApiKeyScope)}
          >
            <option value="read">Read only (active items &amp; files)</option>
            <option value="write">
              Read &amp; write (items, links, files &amp; history)
            </option>
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={allWorkspaces}
            onChange={(e) => setAllWorkspaces(e.target.checked)}
          />
          All workspaces in this account
        </label>
        {!allWorkspaces && (
          <div className="key-workspaces" role="group" aria-label="Workspaces">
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
        <label>
          Expiration
          <select
            value={expiresInDays}
            onChange={(e) => setExpiresInDays(e.target.value)}
          >
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
            <option value="">No expiration</option>
          </select>
        </label>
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

      {error && <p role="alert">{error}</p>}

      <div className="line">
        <h2>Active keys ({activeKeys.length})</h2>
        {activeKeys.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void revokeAll()}
          >
            Revoke all API keys
          </button>
        )}
      </div>

      {keys === undefined ? (
        <p>Loading API keys…</p>
      ) : activeKeys.length === 0 ? (
        <p>No active API keys.</p>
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
              <code>{key.keyPrefix}…</code> ·{" "}
              {key.allWorkspaces
                ? "All workspaces"
                : key.workspaces.map((w) => w.name).join(", ") ||
                  "No accessible workspaces"}
            </small>
            <small>
              Created {new Date(key.createdAt).toLocaleDateString()} ·{" "}
              {key.expiresAt
                ? `Expires ${new Date(key.expiresAt).toLocaleDateString()}`
                : "No expiration"}{" "}
              ·{" "}
              {key.lastUsedAt
                ? `Last used ${new Date(key.lastUsedAt).toLocaleString()}`
                : "Never used"}
            </small>
            <div className="actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => void revoke(key)}
              >
                Revoke
              </button>
            </div>
          </div>
        ))
      )}

      {inactiveKeys.length > 0 && (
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
                {key.revokedAt
                  ? `Revoked ${new Date(key.revokedAt).toLocaleString()}`
                  : `Expired ${new Date(key.expiresAt!).toLocaleDateString()}`}
              </small>
            </div>
          ))}
        </details>
      )}
    </Modal>
  );
}
