import { useEffect, useReducer, useState } from "react";
import type { Identity } from "@cms/core/model";
import { Auth, authModalTitle, type AuthMode } from "./auth";
import { GuestSync, withGuestLock } from "./guest-sync";
import { downloadGuest, changeSet } from "./guest-store";
import { Modal, Discard, counts } from "./guest-panel";
import { Outline } from "./outline";
import { Preview } from "./preview";
import { TransferContext } from "./transfer-actions";
import { itemPath } from "./hierarchy";

export function Temporary({
  enter,
  offlineReady,
}: {
  enter: (i: Identity) => void;
  offlineReady: boolean;
}) {
  const [, draw] = useReducer((n) => n + 1, 0);
  const mode = location.pathname.endsWith("/preview")
    ? "preview"
    : location.pathname.endsWith("/text")
      ? "text"
      : "item";
  const [sync] = useState(() => new GuestSync(draw, mode === "preview"));
  const [dialog, show] = useState<"auth" | "discard">();
  const [authInitial, setAuthInitial] = useState<AuthMode>("signin");
  const [authMode, setAuthMode] = useState<AuthMode>("signin");
  function openAuth(next: AuthMode) {
    setAuthInitial(next);
    setAuthMode(next);
    show("auth");
  }
  const [reading, read] = useState(false);
  useEffect(() => {
    if (sync.leader) read(false);
  }, [sync.leader]);
  const [downloading, wait] = useState(false);
  useEffect(() => {
    void sync.start();
    const refresh = () => void sync.sync();
    const warn = (e: BeforeUnloadEvent) => {
      if (sync.failed || sync.invalid || sync.saving || sync.protectedChange) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("beforeunload", warn);
    return () => {
      sync.stop();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("beforeunload", warn);
    };
  }, [sync]);
  const set = sync.saved;
  const has = !!set?.data.items.length;
  const warning = sync.failed || !!sync.invalid;
  async function backup(id?: string) {
    wait(true);
    try {
      await sync.flush();
      if (sync.saved) await downloadGuest(sync.saved, id);
    } catch {
      sync.message =
        "Couldn’t download the backup. Check storage and try again.";
    } finally {
      wait(false);
    }
  }
  async function view(target: string) {
    await sync.flush();
    if (sync.failed || sync.invalid || sync.protectedChange) return;
    const id =
      mode === "preview"
        ? location.hash.split("#item-")[1]
        : location.pathname.split("/")[4];
    const row = sync.data?.items.find((i) => i.id === id)?.id;
    location.assign(
      target === "preview"
        ? "/w/guest/preview" + (row ? "#item-" + row : "")
        : itemPath("guest", row) + (target === "text" ? "/text" : ""),
    );
  }
  const createAccount = (
    <button
      className="primary"
      disabled={warning || sync.protectedChange}
      onClick={() => openAuth("signup")}
    >
      Create account
    </button>
  );
  const signIn = (
    <button
      disabled={warning || sync.protectedChange}
      onClick={() => openAuth("signin")}
    >
      Sign in
    </button>
  );
  const download = (
    <button disabled={downloading} onClick={() => void backup()}>
      {downloading ? "Preparing backup…" : "Download backup"}
    </button>
  );
  return (
    <TransferContext.Provider
      value={{
        workspace: "guest",
        canRestore: false,
        backupOnly: true,
        open: (i) => void backup(i.item),
      }}
    >
      {warning ? (
        <section className="guest-banner" role="alert">
          <div>
            <strong>Temporary edits are not saved</strong>
            <p>
              {sync.invalid ||
                "Browser storage failed. Copy your text or free up space and retry. Keep this tab open."}
            </p>
          </div>
          <div className="actions">
            {sync.failed && (
              <button onClick={() => sync.retryLocal()}>Retry save</button>
            )}
            {has && download}
            <button
              onClick={() => {
                if (
                  confirm("Lose edits made since the last successful save?")
                ) {
                  sync.abandonUnsaved();
                  location.replace("/");
                }
              }}
            >
              Revert unsaved changes
            </button>
          </div>
        </section>
      ) : (
        has && (
          <section className="guest-banner" aria-label="Temporary edits">
            <div>
              <strong>Temporary edits: {counts(set)}</strong>
              <p>
                Changes to your notes and files are stored in this browser.
                Create an account or sign in to sync them across devices, or
                download a backup.
              </p>
            </div>
            <div className="actions">
              {createAccount}
              {signIn}
              {download}
            </div>
          </section>
        )
      )}
      <header>
        <strong className="brand">✳ Outline</strong>
        {has ? (
          <details className="temporary-menu">
            <summary>Temporary</summary>
            <button
              disabled={warning || sync.protectedChange}
              onClick={() => show("discard")}
            >
              Discard anonymous content
            </button>
          </details>
        ) : (
          <strong>Temporary</strong>
        )}
        <div className="view-switch" role="group" aria-label="View">
          {(["item", "text", "preview"] as const).map((t) => (
            <button
              key={t}
              aria-pressed={mode === t}
              disabled={warning}
              onClick={() => {
                if (mode !== t) void view(t);
              }}
            >
              {{ item: "Item", text: "Text tree", preview: "Preview" }[t]}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <small role="status">
          {warning
            ? "Not saved"
            : sync.unsupported
              ? "Storage unavailable"
              : sync.preview
                ? "Read only"
                : !sync.leader
                  ? "Read only · another tab"
                  : sync.saving
                    ? "Saving…"
                    : has
                      ? "Saved in this browser"
                      : "No account needed"}
          {offlineReady && sync.data && !warning ? " · Available offline" : ""}
        </small>
        <a className="header-link" href="/docs">
          API docs
        </a>
        {!has && !warning && (
          <>
            {createAccount}
            {signIn}
          </>
        )}
      </header>
      {sync.message && (
        <p className="notice" role="alert">
          {sync.message}
        </p>
      )}
      {sync.data && !sync.preview && !sync.leader && !sync.unsupported && (
        <div className="notice">
          {!reading && (
            <p>
              This workspace is being edited in another tab. To avoid conflicts,
              this one is read-only.
            </p>
          )}
          <button onClick={() => void sync.acquire(true)}>
            Switch editing to this tab
          </button>
          {!reading && (
            <button onClick={() => read(true)}>Continue reading</button>
          )}
        </div>
      )}
      {sync.data &&
        (sync.preview ? (
          <Preview sync={sync} />
        ) : (
          <Outline sync={sync} textMode={mode === "text"} />
        ))}
      {dialog === "auth" && (
        <Modal name={authModalTitle[authMode]} close={() => show(undefined)}>
          <Auth
            enter={enter}
            dialog
            initialMode={authInitial}
            temporarySummary={has ? counts(set) : undefined}
            onModeChange={setAuthMode}
          />
        </Modal>
      )}
      {dialog === "discard" && has && (
        <Discard
          set={set}
          close={() => show(undefined)}
          confirm={async (current) => {
            await withGuestLock(() => changeSet(current));
            location.replace("/");
          }}
        />
      )}
    </TransferContext.Provider>
  );
}
