import { useEffect, useLayoutEffect, useReducer, useState } from "react";
import type { Identity } from "@cms/core/model";
import { Auth, authModalTitle, type AuthMode } from "./auth";
import { GuestSync, withGuestLock } from "./guest-sync";
import { downloadGuest, changeSet } from "./guest-store";
import { Modal, Discard, counts } from "./guest-panel";
import { Outline, type ViewMode } from "./outline";
import type { SyncNotification } from "./sync";
import { toast } from "./toast";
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
  const [mode, setMode] = useState<ViewMode>(() =>
    location.pathname.endsWith("/preview") ? "preview" : "item",
  );
  useEffect(() => {
    if (location.pathname.endsWith("/text")) {
      window.history.replaceState(
        null,
        "",
        location.pathname.slice(0, -"/text".length) || "/w/guest",
      );
    }
    const onPopState = () => {
      setMode(location.pathname.endsWith("/preview") ? "preview" : "item");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const [sync] = useState(
    () =>
      new GuestSync(draw, (notification: SyncNotification) => {
        if (notification.type === "dismiss") toast.dismiss(notification.id);
        else
          toast.show(notification.message, {
            id: notification.id,
            variant: notification.variant,
          });
      }),
  );
  const [localDirty, setLocalDirty] = useState(false);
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
    window.addEventListener("focus", refresh);
    return () => {
      sync.stop();
      window.removeEventListener("focus", refresh);
    };
  }, [sync]);
  const set = sync.saved;
  const has = !!set?.data.items.length;
  const warning = sync.failed || !!sync.invalid;
  const hasUnsavedChanges =
    warning || sync.saving > 0 || sync.protectedChange || localDirty;
  useLayoutEffect(() => {
    if (!hasUnsavedChanges) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsavedChanges]);
  const guestNotice = !sync.unsupported && !warning ? sync.message : "";
  useEffect(() => {
    if (!guestNotice) {
      toast.dismiss("guest-sync-notice");
      return;
    }
    toast.error(guestNotice, {
      id: "guest-sync-notice",
      onDismiss: () => {
        if (sync.message === guestNotice) {
          sync.message = "";
          sync.draw();
        }
      },
    });
  }, [sync, guestNotice]);
  useEffect(
    () => () => {
      toast.dismiss("branch-archived");
      toast.dismiss("branch-restored");
      toast.dismiss("guest-sync-notice");
    },
    [],
  );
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
  function view(target: ViewMode, selected?: string) {
    if (sync.failed || sync.invalid || sync.protectedChange) return;
    const id =
      selected ??
      (mode === "preview"
        ? location.hash.split("#item-")[1]
        : location.pathname.split("/")[4]);
    const row = sync.data?.items.find((i) => i.id === id)?.id;
    const nextUrl =
      target === "preview"
        ? "/w/guest/preview" + (row ? "#item-" + row : "")
        : itemPath("guest", row);
    if (location.pathname + location.hash !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
    setMode(target);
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
          {(["item", "preview"] as const).map((t) => (
            <button
              key={t}
              aria-pressed={mode === t}
              disabled={warning}
              onClick={() => {
                if (mode !== t) view(t);
              }}
            >
              {{ item: "Item", preview: "Preview" }[t]}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <small role="status">
          {warning
            ? "Not saved"
            : sync.unsupported
              ? "Storage unavailable"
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
      {(sync.unsupported || warning) && sync.message && (
        <p className="notice" role="alert">
          {sync.message}
        </p>
      )}
      {sync.data && !sync.leader && !sync.unsupported && (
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
      {sync.data && (
        <Outline
          sync={sync}
          mode={mode}
          onChangeMode={view}
          onDirtyChange={setLocalDirty}
        />
      )}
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
