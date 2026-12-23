import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type { Identity, RegistrationMode } from "@cms/core/model";
import {
  HttpError,
  isDefinitePreCommitReject,
  rateLimitMessage,
  request,
} from "./http";
import { remember, quarantine } from "./sync";
import { signIn } from "./guest-sync";
import { pendingSets } from "./guest-store";
import { counts } from "./guest-panel";

const resetStorageKey = "cms-password-reset-request";
const ambiguousResetStorageKey = "cms-password-reset-ambiguous";
const revokeKeysResetStorageKey = "cms-password-reset-revoke-keys";

function readSavedResetRequest() {
  try {
    return sessionStorage.getItem(resetStorageKey) ?? "";
  } catch {
    return "";
  }
}

function saveResetRequest(id: string) {
  try {
    if (id) sessionStorage.setItem(resetStorageKey, id);
    else sessionStorage.removeItem(resetStorageKey);
  } catch {}
}

function readAmbiguousResetRequest() {
  try {
    return sessionStorage.getItem(ambiguousResetStorageKey) ?? "";
  } catch {
    return "";
  }
}

function saveAmbiguousResetRequest(id: string) {
  try {
    if (id) sessionStorage.setItem(ambiguousResetStorageKey, id);
    else sessionStorage.removeItem(ambiguousResetStorageKey);
  } catch {}
}

function readRevokeKeysResetRequest() {
  try {
    return sessionStorage.getItem(revokeKeysResetStorageKey) ?? "";
  } catch {
    return "";
  }
}

function saveRevokeKeysResetRequest(id: string) {
  try {
    if (id) sessionStorage.setItem(revokeKeysResetStorageKey, id);
    else sessionStorage.removeItem(revokeKeysResetStorageKey);
  } catch {}
}

export type AuthMode = "signin" | "signup" | "reset";

export const authModalTitle: Record<AuthMode, string> = {
  signin: "Sign in",
  signup: "Create account",
  reset: "Reset your password",
};

function authError(
  error: unknown,
  mode: "signin" | "signup",
  accountCreated = false,
) {
  if (accountCreated) {
    if (error instanceof HttpError) {
      if (error.status >= 500)
        return `Account created, but finishing sign-in failed because the server returned an error (HTTP ${error.status}). Try signing in or check the server logs.`;
      if (error.status === 401 || error.status === 403)
        return `Account created, but your browser session wasn’t accepted (HTTP ${error.status}). Check cookies and try signing in.`;
      return `Account created, but finishing sign-in failed (HTTP ${error.status}). Try signing in.`;
    }
    return "Account created, but finishing sign-in was interrupted. Reload the page or try signing in.";
  }
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "Finish saving temporary edits in the other tab, then try again.";
  if (error instanceof HttpError) {
    if (error.status === 429) return rateLimitMessage(error);
    if (mode === "signup") {
      if (error.code === "registration_closed")
        return "New account registration is disabled on this server. Sign in with an existing account.";
      if (error.code === "invalid_invite_code")
        return "Enter a valid invite code to create an account.";
      if (error.code === "username_taken")
        return "That username is already taken. Try another or sign in.";
      if (error.code === "invalid_username")
        return "Enter a valid username (up to 64 characters).";
      if (error.code === "invalid_password")
        return "Enter a password between 8 and 1,024 characters.";
      if (error.status >= 500)
        return `Couldn’t create account — the server returned an error (HTTP ${error.status}). Try again shortly.`;
      return `Couldn’t create account (HTTP ${error.status}${error.code ? `, ${error.code}` : ""}). Reload and try again.`;
    }
    if (error.status === 401 && error.code === "invalid_login")
      return "Couldn’t sign in. Check your username and password.";
    if (error.status >= 500)
      return `Couldn’t sign in — the server returned an error (HTTP ${error.status}). Try again shortly.`;
    return `Couldn’t sign in (HTTP ${error.status}${error.code ? `, ${error.code}` : ""}). Reload and try again.`;
  }
  return mode === "signup"
    ? "Couldn’t create account. Check your connection and try again."
    : "Couldn’t sign in. Check your connection and try again.";
}

function resetError(
  error: unknown,
  step: "request" | "complete",
  afterInterruptedComplete = false,
) {
  if (error instanceof HttpError) {
    if (error.status === 429) return rateLimitMessage(error);
    if (error.code === "recovery_unavailable")
      return "Password recovery is currently unavailable.";
    if (error.code === "invalid_username") return "Enter a username.";
    if (error.code === "invalid_reset_code")
      return afterInterruptedComplete
        ? "That reset code has already been used or expired. Because the previous response was interrupted, your new password may already be active—try signing in with your new password before requesting another code."
        : "That reset code is invalid or has expired.";
    if (error.code === "invalid_password")
      return "Enter a password between 8 and 1,024 characters.";
    if (error.status >= 500)
      return step === "complete"
        ? `The password-reset response failed (HTTP ${error.status})—your new password may already be saved. Try signing in with your new password first; if it wasn’t applied, retry the code or request a new one.`
        : `The server returned an error (HTTP ${error.status}). Try again shortly.`;
  }
  return step === "complete"
    ? "The password-reset response was interrupted—your new password may already be saved. Try signing in with your new password first; if it wasn’t applied, retry the code or request a new one."
    : "Something went wrong. Try again shortly.";
}

export function Auth({
  enter,
  dialog,
  initialMode = "signin",
  temporarySummary,
  onModeChange,
}: {
  enter: (i: Identity) => void;
  dialog?: boolean;
  initialMode?: AuthMode;
  temporarySummary?: string;
  onModeChange?: (mode: AuthMode) => void;
}) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [username, setUsername] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [registrationMode, setRegistrationMode] =
    useState<RegistrationMode>("open");
  const [waiting, wait] = useState(false);
  const [error, setError] = useState("");
  const [requestId, setRequestId] = useState(() => readSavedResetRequest());
  const [resetStep, setResetStep] = useState<"request" | "complete">(() =>
    readSavedResetRequest() ? "complete" : "request",
  );
  const [revokeKeysOnReset, setRevokeKeysOnReset] = useState(() => {
    const saved = readSavedResetRequest();
    return Boolean(saved && readRevokeKeysResetRequest() === saved);
  });
  const [revokedKeysOnComplete, setRevokedKeysOnComplete] = useState(false);
  const [resetComplete, setResetComplete] = useState(false);
  const [ambiguousRequestId, setAmbiguousRequestId] = useState(() =>
    readAmbiguousResetRequest(),
  );
  const [localTemporary, setLocalTemporary] = useState<string>();
  const baseId = useId();
  const signinTabId = baseId + "-signin-tab";
  const signupTabId = baseId + "-signup-tab";
  const signinPanelId = baseId + "-signin-panel";
  const signupPanelId = baseId + "-signup-panel";
  const signinTabRef = useRef<HTMLButtonElement>(null);
  const signupTabRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let active = true;
    void request<{ registration: RegistrationMode }>("/auth-config")
      .then((cfg) => {
        if (active && cfg?.registration) setRegistrationMode(cfg.registration);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (temporarySummary !== undefined) return;
    let active = true;
    void pendingSets("")
      .then(([set]) => {
        if (active)
          setLocalTemporary(set?.data.items.length ? counts(set) : undefined);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [temporarySummary]);

  const summary = temporarySummary ?? localTemporary;

  function switchMode(next: AuthMode) {
    if (next === mode) return;
    setMode(next);
    setError("");
    setResetComplete(false);
    if (next === "reset") {
      const saved = readSavedResetRequest();
      setRequestId(saved);
      setAmbiguousRequestId(readAmbiguousResetRequest());
      setRevokeKeysOnReset(
        Boolean(saved && readRevokeKeysResetRequest() === saved),
      );
      setResetStep(saved ? "complete" : "request");
    }
    if (
      !dialog &&
      (location.pathname === "/login" || location.pathname === "/signup")
    ) {
      if (next === "signup") window.history.replaceState(null, "", "/signup");
      else if (next === "signin")
        window.history.replaceState(null, "", "/login");
    }
    onModeChange?.(next);
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (waiting) return;
    let next: "signin" | "signup" | undefined;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      next = mode === "signin" ? "signup" : "signin";
    } else if (event.key === "Home") {
      next = "signin";
    } else if (event.key === "End") {
      next = "signup";
    }
    if (!next) return;
    event.preventDefault();
    switchMode(next);
    (next === "signin" ? signinTabRef : signupTabRef).current?.focus();
  }

  async function submitCredentials(
    event: FormEvent<HTMLFormElement>,
    kind: "signin" | "signup",
  ) {
    event.preventDefault();
    if (waiting) return;
    if (kind === "signup" && registrationMode === "off") {
      setError(
        "New account registration is disabled on this server. Sign in with an existing account.",
      );
      return;
    }
    const form = new FormData(event.currentTarget);
    const trimmed = username.trim();
    const password = String(form.get("password") ?? "");
    if (!trimmed) {
      setError("Enter a username.");
      return;
    }
    if (
      kind === "signup" &&
      (password.length < 8 || password.length > 1024 || password.trim() === "")
    ) {
      setError("Enter a password between 8 and 1,024 characters.");
      return;
    }
    if (
      kind === "signup" &&
      registrationMode === "invite" &&
      !inviteCode.trim()
    ) {
      setError("Enter a valid invite code to create an account.");
      return;
    }
    setError("");
    wait(true);
    let accountCreated = false;
    try {
      const i = await signIn(
        async (captureAttempt) => {
          const payload =
            kind === "signup" &&
            (registrationMode === "invite" || inviteCode.trim())
              ? {
                  username: trimmed,
                  password,
                  captureAttempt,
                  inviteCode: inviteCode.trim(),
                }
              : { username: trimmed, password, captureAttempt };
          const result = await request<{ accountId: string }>(
            kind === "signup" ? "/register" : "/login",
            undefined,
            payload,
          );
          if (kind === "signup") accountCreated = true;
          return request<Identity>("/me", result.accountId);
        },
        { autoMerge: kind === "signup" },
      );
      saveResetRequest("");
      saveAmbiguousResetRequest("");
      saveRevokeKeysResetRequest("");
      await quarantine(i).catch(() => {});
      await remember(i).catch(() => {});
      if (
        dialog ||
        kind === "signup" ||
        location.pathname === "/login" ||
        location.pathname === "/signup"
      )
        window.history.replaceState(null, "", "/");
      enter(i);
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.code === "invalid_invite_code") setRegistrationMode("invite");
        if (e.code === "registration_closed") setRegistrationMode("off");
      }
      setError(authError(e, kind, accountCreated));
    } finally {
      wait(false);
    }
  }

  async function submitReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (waiting) return;
    const form = new FormData(event.currentTarget);
    setError("");
    if (resetStep === "request") {
      const trimmed = username.trim();
      if (!trimmed) {
        setError("Enter a username.");
        return;
      }
      wait(true);
      try {
        const result = await request<{ requestId: string }>(
          "/password-reset/request",
          undefined,
          { username: trimmed },
        );
        saveResetRequest(result.requestId);
        saveAmbiguousResetRequest("");
        saveRevokeKeysResetRequest("");
        setRequestId(result.requestId);
        setAmbiguousRequestId("");
        setRevokeKeysOnReset(false);
        setResetStep("complete");
      } catch (e) {
        setError(resetError(e, "request"));
      } finally {
        wait(false);
      }
      return;
    }

    const trimmedRequestId = requestId.trim();
    const code = String(form.get("code") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const confirmation = String(form.get("confirmation") ?? "");
    if (!trimmedRequestId || !code) {
      setError("Enter the request reference and reset code.");
      return;
    }
    if (
      password.length < 8 ||
      password.length > 1024 ||
      password.trim() === ""
    ) {
      setError("Enter a password between 8 and 1,024 characters.");
      return;
    }
    if (password !== confirmation) {
      setError("The passwords must match.");
      return;
    }
    wait(true);
    try {
      await request<{ ok: true }>("/password-reset/complete", undefined, {
        requestId: trimmedRequestId,
        code,
        password,
        revokeApiKeys: revokeKeysOnReset,
      });
      saveResetRequest("");
      saveAmbiguousResetRequest("");
      saveRevokeKeysResetRequest("");
      setRequestId("");
      setAmbiguousRequestId("");
      setRevokedKeysOnComplete(revokeKeysOnReset);
      setRevokeKeysOnReset(false);
      setResetStep("request");
      setResetComplete(true);
    } catch (e) {
      const wasAmbiguous = Boolean(
        trimmedRequestId && ambiguousRequestId === trimmedRequestId,
      );
      if (!isDefinitePreCommitReject(e) && trimmedRequestId) {
        saveAmbiguousResetRequest(trimmedRequestId);
        setAmbiguousRequestId(trimmedRequestId);
      }
      setError(resetError(e, "complete", wasAmbiguous));
    } finally {
      wait(false);
    }
  }

  return (
    <main className={dialog ? "guest-login" : "login"}>
      {!dialog && <div className="brand">✳ Outline</div>}
      {mode !== "reset" && (
        <div
          className="view-switch auth-switch"
          role="tablist"
          aria-label="Account"
          onKeyDown={onTabKeyDown}
        >
          <button
            ref={signinTabRef}
            id={signinTabId}
            type="button"
            role="tab"
            aria-selected={mode === "signin"}
            aria-controls={signinPanelId}
            tabIndex={mode === "signin" ? 0 : -1}
            disabled={waiting}
            onClick={() => switchMode("signin")}
          >
            Sign in
          </button>
          <button
            ref={signupTabRef}
            id={signupTabId}
            type="button"
            role="tab"
            aria-selected={mode === "signup"}
            aria-controls={signupPanelId}
            tabIndex={mode === "signup" ? 0 : -1}
            disabled={waiting}
            onClick={() => switchMode("signup")}
          >
            Create account
          </button>
        </div>
      )}
      {mode === "signin" && (
        <div id={signinPanelId} role="tabpanel" aria-labelledby={signinTabId}>
          {!dialog && <h1>Welcome back</h1>}
          <form
            key="signin"
            onSubmit={(e) => void submitCredentials(e, "signin")}
          >
            <label>
              Username
              <input
                name="username"
                autoComplete="username"
                maxLength={64}
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </label>
            <label>
              Password
              <input
                name="password"
                type="password"
                autoComplete="current-password"
                maxLength={1024}
                required
              />
            </label>
            <p>
              Use a trusted browser. Workspace content stays readable here
              offline. Changes on this device can be lost if you clear browser
              storage.
            </p>
            <button disabled={waiting} className="primary">
              Sign in
            </button>
            <div className="auth-actions">
              <button
                type="button"
                className="quiet"
                disabled={waiting}
                onClick={() => switchMode("reset")}
              >
                Forgot password?
              </button>
              {!dialog && <a href="/">Write without signing in</a>}
            </div>
            <p role="alert">{error}</p>
          </form>
        </div>
      )}
      {mode === "signup" && (
        <div id={signupPanelId} role="tabpanel" aria-labelledby={signupTabId}>
          {!dialog && <h1>Create your account</h1>}
          {registrationMode === "off" && (
            <p className="notice" role="status">
              New account registration is disabled on this server. Sign in with
              an existing account.
            </p>
          )}
          <form
            key="signup"
            onSubmit={(e) => void submitCredentials(e, "signup")}
          >
            <label>
              Username
              <input
                name="username"
                autoComplete="username"
                maxLength={64}
                required
                disabled={registrationMode === "off"}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </label>
            <label>
              Password
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                aria-describedby="signup-password-hint"
                minLength={8}
                maxLength={1024}
                required
                disabled={registrationMode === "off"}
              />
            </label>
            <small id="signup-password-hint" className="field-hint">
              Minimum 8 characters, any type of characters.
            </small>
            {registrationMode === "invite" && (
              <label>
                Invite code
                <input
                  name="inviteCode"
                  type="password"
                  autoComplete="off"
                  maxLength={512}
                  required
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                />
              </label>
            )}
            <p>
              {summary
                ? `Your account starts with a Personal workspace. Your temporary edits (${summary}) will be moved into it automatically.`
                : "Your account starts with a Personal workspace. Use a trusted browser—workspace content stays readable here offline."}
            </p>
            <button
              disabled={waiting || registrationMode === "off"}
              className="primary"
            >
              Create account
            </button>
            {!dialog && (
              <div className="auth-actions">
                <a href="/">Write without signing in</a>
              </div>
            )}
            <p role="alert">{error}</p>
          </form>
        </div>
      )}
      {mode === "reset" && (
        <>
          {!dialog && <h1>Reset your password</h1>}
          {resetComplete ? (
            <div>
              <p role="status">
                {revokedKeysOnComplete
                  ? "Password updated. Active browser sessions and all active API keys have been revoked—you can now sign in with your new password."
                  : "Password updated. Active browser sessions have been signed out—you can now sign in with your new password. Existing API keys remain active; review or revoke them in API keys if needed."}
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="primary"
                  onClick={() => switchMode("signin")}
                >
                  Sign in
                </button>
              </div>
            </div>
          ) : (
            <form
              key={
                resetStep === "complete" ? "reset-complete" : "reset-request"
              }
              onSubmit={(e) => void submitReset(e)}
            >
              {resetStep === "complete" ? (
                <>
                  <p role="status">
                    If your account is eligible, Outline sends the code to Paul.{" "}
                    <a
                      href="https://paulshorey.com/#contact-title"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Contact Paul
                    </a>{" "}
                    with this reference so he can verify your account and share
                    the code. The code expires in 30 minutes.
                  </p>
                  <label>
                    Request reference
                    <input
                      name="requestId"
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={64}
                      required
                      value={requestId}
                      onChange={(e) => {
                        const next = e.target.value;
                        const trimmedNext = next.trim();
                        const prevTrimmed = requestId.trim();
                        setRequestId(next);
                        saveResetRequest(trimmedNext);
                        if (trimmedNext !== prevTrimmed) {
                          if (
                            ambiguousRequestId &&
                            ambiguousRequestId !== trimmedNext
                          ) {
                            saveAmbiguousResetRequest("");
                            setAmbiguousRequestId("");
                          }
                          const savedRevokeId = readRevokeKeysResetRequest();
                          if (savedRevokeId !== trimmedNext) {
                            saveRevokeKeysResetRequest("");
                            setRevokeKeysOnReset(false);
                          } else if (trimmedNext) {
                            setRevokeKeysOnReset(true);
                          }
                        }
                      }}
                      onFocus={(e) => {
                        if (e.currentTarget.value) e.currentTarget.select();
                      }}
                    />
                  </label>
                  <label>
                    Reset code
                    <input
                      name="code"
                      autoComplete="one-time-code"
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={64}
                      required
                    />
                  </label>
                  <label>
                    New password
                    <input
                      name="password"
                      type="password"
                      autoComplete="new-password"
                      aria-describedby="reset-password-hint"
                      minLength={8}
                      maxLength={1024}
                      required
                    />
                  </label>
                  <small id="reset-password-hint" className="field-hint">
                    Minimum 8 characters, any type of characters.
                  </small>
                  <label>
                    Confirm new password
                    <input
                      name="confirmation"
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      maxLength={1024}
                      required
                    />
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={revokeKeysOnReset}
                      onChange={(e) => {
                        const nextChecked = e.target.checked;
                        const trimmedId = requestId.trim();
                        setRevokeKeysOnReset(nextChecked);
                        saveRevokeKeysResetRequest(
                          nextChecked && trimmedId ? trimmedId : "",
                        );
                      }}
                    />
                    Also revoke all active API keys
                  </label>
                  <div className="actions">
                    <button disabled={waiting} className="primary">
                      Reset password
                    </button>
                    <button
                      type="button"
                      disabled={waiting}
                      onClick={() => {
                        saveResetRequest("");
                        saveAmbiguousResetRequest("");
                        saveRevokeKeysResetRequest("");
                        setRequestId("");
                        setAmbiguousRequestId("");
                        setRevokeKeysOnReset(false);
                        setResetStep("request");
                        setError("");
                      }}
                    >
                      Start over
                    </button>
                  </div>
                  <div className="auth-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={waiting}
                      onClick={() => switchMode("signin")}
                    >
                      Back to sign in
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p>
                    Request a code from Paul to recover your Outline account.
                  </p>
                  <label>
                    Username
                    <input
                      name="username"
                      autoComplete="username"
                      maxLength={64}
                      required
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  <button disabled={waiting} className="primary">
                    Request reset code
                  </button>
                  <div className="auth-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={waiting}
                      onClick={() => {
                        saveResetRequest("");
                        saveAmbiguousResetRequest("");
                        saveRevokeKeysResetRequest("");
                        setRequestId("");
                        setAmbiguousRequestId("");
                        setRevokeKeysOnReset(false);
                        setError("");
                        setResetStep("complete");
                      }}
                    >
                      I already have a code
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      disabled={waiting}
                      onClick={() => switchMode("signin")}
                    >
                      Back to sign in
                    </button>
                  </div>
                </>
              )}
              <p role="alert">{error}</p>
            </form>
          )}
        </>
      )}
      {!dialog && (
        <p className="docs-auth-link">
          <a href="/docs">API &amp; AI Agent documentation</a>
        </p>
      )}
    </main>
  );
}
