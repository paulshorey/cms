import { workspaceOptions, Picker } from "./picker";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Identity, Space } from "@cms/core/model";
import { AppHeader } from "./app-header";
import { request, uuid, HttpError } from "./http";
import {
  Sync,
  remember,
  savedUser,
  channel,
  pending,
  clearAccount,
  quarantine,
  type SyncNotification,
} from "./sync";
import { toast, ToastViewport } from "./toast";
import { Outline, type OutlineHandle, type ViewMode } from "./outline";
import { itemPath } from "./hierarchy";
import { Transfers, resume } from "./transfers";
import { TransferContext, type Intent } from "./transfer-actions";
import { Temporary } from "./guest";
import { Pending } from "./guest-panel";
import { recoverGuest } from "./guest-sync";
import { Auth } from "./auth";
import { AccountModal } from "./account";
import type { ExternalAuthLoss } from "./api-key-lifecycle";
import { ApiKeysModal } from "./api-keys";
import "./style.css";

const ApiDocs = React.lazy(() =>
  import("./api-docs").then((m) => ({ default: m.ApiDocs })),
);

class DocsBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed)
      return (
        <main className="docs-main">
          <h1>Couldn’t load API docs</h1>
          <p>
            A newer version of Outline may have deployed. Reload to fetch the
            latest bundle, or open <a href="/docs/skill.md">/docs/skill.md</a>.
          </p>
          <button type="button" onClick={() => location.reload()}>
            Reload
          </button>
        </main>
      );
    return this.props.children;
  }
}

function isDocsPath(pathname: string) {
  return (
    pathname === "/docs" ||
    pathname === "/docs/" ||
    pathname === "/docs/api" ||
    pathname === "/docs/api/"
  );
}

function Workspace({
  me,
  space,
  update,
  offlineReady,
}: {
  me: Identity;
  space: Space;
  update: (i?: Identity) => void;
  offlineReady: boolean;
}) {
  const [, draw] = React.useReducer((n) => n + 1, 0);
  const [mode, setMode] = useState<ViewMode>(() =>
    location.pathname.endsWith("/preview") ? "preview" : "item",
  );
  useEffect(() => {
    if (location.pathname.endsWith("/text")) {
      window.history.replaceState(
        null,
        "",
        location.pathname.slice(0, -"/text".length) || itemPath(space.id),
      );
    }
    const onPopState = () => {
      setMode(location.pathname.endsWith("/preview") ? "preview" : "item");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [space.id]);
  const [showApiKeys, setShowApiKeys] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
  const [externalAuthLoss, setExternalAuthLoss] = useState<ExternalAuthLoss>();
  const openModalsRef = useRef({ apiKeys: false, account: false });
  openModalsRef.current = { apiKeys: showApiKeys, account: showAccount };
  const deferredSignOutRef = useRef(false);
  const authHandlerRef = useRef<
    (next?: Identity, authReason?: ExternalAuthLoss) => void
  >(() => {});
  const [sync] = useState(
    () =>
      new Sync(
        me.accountId,
        space,
        draw,
        (next, authReason) => authHandlerRef.current(next, authReason),
        (notification: SyncNotification) => {
          if (notification.type === "dismiss") toast.dismiss(notification.id);
          else
            toast.show(notification.message, {
              id: notification.id,
              variant: notification.variant,
            });
        },
      ),
  );
  const finishAuthLoss = () => {
    deferredSignOutRef.current = false;
    sync.stop();
    update();
  };
  const reportAuthLoss = (reason: ExternalAuthLoss) => {
    sync.stop();
    // Forget this account's offline `user/last` identity immediately once
    // authentication loss is confirmed (leaving any newer identity saved by
    // another tab intact and preserving account-scoped IndexedDB snapshots and
    // queued edits for legitimate re-authentication), even if the tab closes
    // before the recovery modal is dismissed.
    void remember(undefined, me.accountId).catch(() => {});
    setTransfer(undefined);
    draw();
    if (openModalsRef.current.apiKeys || openModalsRef.current.account) {
      deferredSignOutRef.current = true;
      setExternalAuthLoss(reason);
      return;
    }
    finishAuthLoss();
  };
  authHandlerRef.current = (next, authReason) => {
    if (next) {
      deferredSignOutRef.current = false;
      setExternalAuthLoss(undefined);
      update(next);
      return;
    }
    reportAuthLoss(authReason ?? "session_lost");
  };
  const [localDirty, setLocalDirty] = useState(false);
  const outlineRef = useRef<OutlineHandle>(null);
  const [transfer, setTransfer] = useState<Intent | undefined>(() =>
    resume(me.accountId),
  );
  const [leaving, setLeaving] = useState(false);
  const navigation = React.useRef(0);
  useEffect(() => {
    void sync.start();
    const check = () => void sync.sync(true);
    window.addEventListener("online", check);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    const offline = () => {
      sync.online = false;
      draw();
    };
    window.addEventListener("offline", offline);
    const visible = () => {
      if (!document.hidden) check();
    };
    document.addEventListener("visibilitychange", visible);
    const broadcast = async (e: MessageEvent) => {
      if (
        sync.leader &&
        e.data.checkAccess === me.accountId &&
        e.data.workspaceId === space.id
      )
        check();
      if (e.data.freeze === me.accountId) {
        sync.stop();
        setLeaving(true);
      }
      if (e.data.resume === me.accountId) location.reload();
      if (
        e.data.logout === me.accountId ||
        (e.data.changed && e.data.changed !== me.accountId)
      ) {
        sync.stop();
        update();
      }
    };
    channel.addEventListener("message", broadcast);
    return () => {
      sync.stop();
      window.removeEventListener("online", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visible);
      channel.removeEventListener("message", broadcast);
    };
  }, [sync]);
  const switchMode = (target: ViewMode, selected?: string) => {
    if (sync.failed || Boolean(externalAuthLoss)) return;
    const raw =
      selected ??
      (mode === "preview"
        ? location.hash.split("#item-")[1]
        : location.pathname.split("/")[4]);
    const id =
      raw && sync.view?.items.some((i) => i.id === raw) ? raw : undefined;
    const nextUrl =
      target === "preview"
        ? itemPath(space.id) + "/preview" + (id ? "#item-" + id : "")
        : itemPath(space.id, id);
    if (location.pathname + location.hash !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
    setMode(target);
  };
  const go = async (w: string, target: ViewMode = mode, selected?: string) => {
    const intent = ++navigation.current;
    await sync.flush();
    if (intent !== navigation.current || sync.failed || sync.stopped) return;
    if (w !== space.id) sync.releaseServerLeaseBeacon();
    const id =
      selected && sync.view?.items.some((i) => i.id === selected)
        ? selected
        : undefined;
    location.assign(
      target === "preview"
        ? itemPath(w) + "/preview" + (id ? "#item-" + id : "")
        : itemPath(w, id),
    );
  };
  async function logout() {
    if (!sync.online || sync.failed) return;
    try {
      setLeaving(true);
      await sync.sync(true);
      if (sync.failed || !sync.online) throw Error();
      await sync.releaseServerLease();
      sync.stop();
      channel.postMessage({ freeze: me.accountId });
      await sync.flush();
      const finish = async () => {
        const unsaved = (await pending(me.accountId)).filter(
          (e) => e.meta.queue.length,
        );
        if (unsaved.length) {
          const verified = await request<Identity>("/me", me.accountId);
          const exportable = unsaved.filter(
            (e) =>
              !e.meta.held &&
              verified.workspaces.some(
                (w) => w.id === e.key.split("/")[1] && w.role !== "viewer",
              ),
          );
          if (
            exportable.length < unsaved.length &&
            !confirm(
              "Some pending edits are locked after an access change. Discard the locked edits from this browser and continue signing out?",
            )
          )
            throw Error();
          if (exportable.length) {
            if (
              !confirm(
                "Export pending commands as JSON and clear this browser? Cancel to stay signed in.",
              )
            )
              throw Error();
            const a = document.createElement("a");
            a.download = "pending.json";
            a.href = URL.createObjectURL(
              new Blob([JSON.stringify(exportable)]),
            );
            a.click();
          }
        }
        await request("/logout", me.accountId, {});
        await clearAccount(me.accountId);
        channel.postMessage({ logout: me.accountId });
        update();
      };
      if (navigator.locks)
        await navigator.locks.request("cms-signout/" + me.accountId, finish);
      else await finish();
    } catch {
      channel.postMessage({ resume: me.accountId });
      location.reload();
    }
  }
  const syncNotice =
    sync.handoffMessage || (!sync.unsupported ? sync.message : "");
  useEffect(() => {
    if (!syncNotice) {
      toast.dismiss("sync-notice");
      return;
    }
    toast.error(syncNotice, {
      id: "sync-notice",
      onDismiss: () => {
        if (sync.handoffMessage === syncNotice) sync.handoffMessage = "";
        if (sync.message === syncNotice) sync.message = "";
        sync.draw();
      },
    });
  }, [sync, syncNotice]);
  useEffect(
    () => () => {
      toast.dismiss("branch-archived");
      toast.dismiss("branch-restored");
      toast.dismiss("sync-notice");
      toast.dismiss("workspace-create-error");
    },
    [],
  );
  const busy = sync.meta.queue.length;
  const hasUnsavedChanges =
    !leaving &&
    (busy > 0 ||
      sync.saving > 0 ||
      sync.failed ||
      sync.protectedChange ||
      localDirty);
  useLayoutEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedChanges]);
  const unverifiedEditor =
    sync.leader &&
    !sync.guest &&
    !sync.denied &&
    sync.space.role !== "viewer" &&
    sync.data?.role !== "viewer" &&
    sync.leaseState === "unverified";
  const status = sync.failed
    ? "Not saved — copy your text"
    : sync.unsupported
      ? "Read only · local storage or locks unavailable"
      : sync.blockedByOtherTab
        ? "Read only · another tab"
        : sync.blockedByOtherDevice
          ? "Read only · another device"
          : unverifiedEditor && sync.leaseCheckFailed
            ? "Read only · couldn’t verify editor"
            : sync.meta.problem
              ? "Review needed"
              : sync.saving
                ? "Saving…"
                : busy
                  ? "Saved on this device"
                  : sync.busy || sync.switching
                    ? "Syncing…"
                    : unverifiedEditor && sync.online
                      ? "Read only · verifying editor"
                      : sync.online
                        ? "Synced"
                        : "Offline";
  const statusText =
    status +
    (offlineReady &&
    sync.data &&
    !sync.failed &&
    !sync.saving &&
    !sync.unsupported
      ? " · Available offline"
      : "");
  const showEditorLockBanner =
    !sync.unsupported &&
    !sync.denied &&
    Boolean(sync.data) &&
    sync.data?.role !== "viewer" &&
    space.role !== "viewer" &&
    (sync.blockedByOtherTab ||
      sync.blockedByOtherDevice ||
      (unverifiedEditor && sync.leaseCheckFailed));
  const transferActions = React.useMemo(
    () =>
      me.transfers !== false && sync.online && !sync.denied && !sync.failed
        ? {
            workspace: space.id,
            canRestore: space.role !== "viewer",
            open: setTransfer,
          }
        : null,
    [me.transfers, sync.online, sync.denied, sync.failed, space.id, space.role],
  );
  if (leaving) return <main>Signing out…</main>;
  return (
    <TransferContext.Provider value={transferActions}>
      {me.transfers !== false && transfer && (
        <Transfers
          key={JSON.stringify([transfer.mode, transfer.item, transfer.job])}
          me={me}
          sync={sync}
          intent={transfer}
          set={setTransfer}
        />
      )}
      {showApiKeys && (
        <ApiKeysModal
          me={me}
          activeWorkspaceId={space.id}
          externalAuthLoss={externalAuthLoss}
          onAuthLoss={reportAuthLoss}
          close={() => {
            openModalsRef.current.apiKeys = false;
            setShowApiKeys(false);
            if (deferredSignOutRef.current && !openModalsRef.current.account) {
              finishAuthLoss();
            }
          }}
          onSessionExpired={() => {
            openModalsRef.current = { apiKeys: false, account: false };
            setShowApiKeys(false);
            setShowAccount(false);
            finishAuthLoss();
          }}
        />
      )}
      {showAccount && (
        <AccountModal
          me={me}
          externalAuthLoss={externalAuthLoss}
          onAuthLoss={reportAuthLoss}
          close={() => {
            openModalsRef.current.account = false;
            setShowAccount(false);
            if (deferredSignOutRef.current && !openModalsRef.current.apiKeys) {
              finishAuthLoss();
            }
          }}
          onSessionExpired={() => {
            openModalsRef.current = { apiKeys: false, account: false };
            setShowApiKeys(false);
            setShowAccount(false);
            finishAuthLoss();
          }}
          onSessionRotationStart={() => sync.beginSessionRotation()}
          onSessionRotationEnd={(rotated) => sync.endSessionRotation(rotated)}
        />
      )}
      <Pending key={me.accountId} me={me} sync={sync} />
      <AppHeader
        canAddRoot={Boolean(
          sync.data &&
          sync.editable &&
          !sync.denied &&
          !sync.failed &&
          !externalAuthLoss,
        )}
        onAddRoot={() => outlineRef.current?.addRoot()}
        workspacePicker={
          <Picker
            label="Workspace"
            value={space.id}
            options={workspaceOptions(me.workspaces)}
            searchable
            disabled={sync.failed || Boolean(externalAuthLoss)}
            onSelect={go}
            validate={(name) =>
              name.length > 100 ? "Use up to 100 characters." : undefined
            }
            onCreate={
              sync.online
                ? async (name) => {
                    const id = uuid();
                    try {
                      await request("/workspaces", me.accountId, { name, id });
                      await go(id);
                    } catch {
                      toast.error("Couldn’t create workspace. Try syncing.", {
                        id: "workspace-create-error",
                      });
                    }
                  }
                : undefined
            }
          />
        }
        mode={mode}
        viewDisabled={sync.failed || Boolean(externalAuthLoss)}
        onSelectView={switchMode}
        statusText={statusText}
        menuTitle={me.username ?? me.accountId}
        menuGroups={[
          [
            {
              kind: "button",
              label: "Sync",
              disabled: Boolean(externalAuthLoss),
              onSelect: () => void sync.sync(true),
            },
            ...(me.transfers !== false
              ? [
                  {
                    kind: "button" as const,
                    label: "Backup & restore",
                    disabled:
                      !sync.online || sync.failed || Boolean(externalAuthLoss),
                    onSelect: () =>
                      setTransfer({ mode: "backup", workspace: space.id }),
                  },
                ]
              : []),
            {
              kind: "button",
              label: "API keys",
              disabled:
                !sync.online || sync.failed || Boolean(externalAuthLoss),
              onSelect: () => setShowApiKeys(true),
            },
            { kind: "link", label: "API docs", href: "/docs" },
          ],
          [
            {
              kind: "button",
              label: "Account",
              disabled:
                !sync.online || sync.failed || Boolean(externalAuthLoss),
              onSelect: () => setShowAccount(true),
            },
            {
              kind: "button",
              label: "Sign out",
              disabled:
                !sync.online || sync.failed || Boolean(externalAuthLoss),
              onSelect: () => void logout(),
            },
          ],
        ]}
      />
      {sync.unsupported && sync.message && (
        <p className="notice" role="alert">
          {sync.message}
        </p>
      )}
      {showEditorLockBanner && (
        <div className="notice editor-lock-banner" role="alert">
          <span>
            {unverifiedEditor && sync.leaseCheckFailed
              ? "Couldn’t verify editing control with the server. This tab is read-only until verification succeeds."
              : sync.leaseState === "superseded"
                ? "Editing moved to another tab or device. Switch editing here to load the latest changes and disable other instances."
                : sync.blockedByOtherDevice
                  ? "This workspace is being edited on another device or browser. To avoid conflicts, this tab is read-only."
                  : "This workspace is being edited in another tab. To avoid conflicts, this tab is read-only."}
            {sync.blockedByOtherDevice && busy > 0
              ? ` (${busy} unsent ${busy === 1 ? "change" : "changes"} on this device will sync when you switch back.)`
              : ""}
          </span>
          {unverifiedEditor && sync.leaseCheckFailed ? (
            <button
              type="button"
              className="primary"
              disabled={sync.busy || Boolean(externalAuthLoss)}
              onClick={() => void sync.sync(true)}
            >
              {sync.busy ? "Retrying…" : "Retry"}
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={sync.switching || Boolean(externalAuthLoss)}
              onClick={() => void sync.switchToThisTab()}
            >
              {sync.switching ? "Switching…" : "Switch editing to this tab"}
            </button>
          )}
        </div>
      )}
      {sync.denied ? (
        <p className="notice">Access removed. Drafts are locked.</p>
      ) : sync.data ? (
        <Outline
          sync={sync}
          mode={mode}
          onChangeMode={switchMode}
          onDirtyChange={setLocalDirty}
          actionsRef={outlineRef}
        />
      ) : (
        <main>
          {sync.online
            ? "Opening workspace…"
            : sync.leaseCheckFailed
              ? "Couldn’t verify editing control. Retrying…"
              : "Connect to prepare this workspace."}
        </main>
      )}
    </TransferContext.Provider>
  );
}
function App() {
  const [me, setMe] = useState<Identity | null>();
  const [ready, setReady] = useState(false);
  const [guest, allowGuest] = useState(false);
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(
    null,
  );
  const [updating, setUpdating] = useState(false);
  const [updateFallback, setUpdateFallback] = useState(false);
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);

  function update(i?: Identity) {
    allowGuest(false);
    setMe(i ?? null);
    void remember(i, me?.accountId).catch(() => {});
  }
  useEffect(() => {
    let active = true;
    let cleanupSw: (() => void) | undefined;
    if ("serviceWorker" in navigator) {
      let hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;
      const disposers: (() => void)[] = [];
      const onController = () => {
        if (!hadController) {
          hadController = true;
          return;
        }
        if (reloading) return;
        reloading = true;
        location.reload();
      };
      navigator.serviceWorker.addEventListener(
        "controllerchange",
        onController,
      );
      const track = (
        reg: ServiceWorkerRegistration,
        worker: ServiceWorker | null,
      ) => {
        if (!worker) return;
        const onState = () => {
          if (!active) return;
          if (
            worker.state === "installed" &&
            navigator.serviceWorker.controller
          ) {
            setWaitingWorker(reg.waiting ?? worker);
            worker.removeEventListener("statechange", onState);
          } else if (worker.state === "redundant") {
            worker.removeEventListener("statechange", onState);
          }
        };
        worker.addEventListener("statechange", onState);
        disposers.push(() =>
          worker.removeEventListener("statechange", onState),
        );
        onState();
      };
      const onUpdateFound = () => {
        const reg = registrationRef.current;
        if (active && reg) track(reg, reg.installing);
      };
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          if (!active) return;
          registrationRef.current = reg;
          if (reg.waiting && navigator.serviceWorker.controller)
            setWaitingWorker(reg.waiting);
          track(reg, reg.installing);
          reg.addEventListener("updatefound", onUpdateFound);
          return navigator.serviceWorker.ready;
        })
        .then((readyReg) => {
          if (active && readyReg) setReady(true);
        })
        .catch(() => {});
      let checking = false;
      const checkUpdate = () => {
        const reg = registrationRef.current;
        if (!active || checking || !reg) return;
        checking = true;
        void reg
          .update()
          .catch(() => {})
          .finally(() => {
            checking = false;
          });
      };
      const onVisible = () => {
        if (document.visibilityState === "visible") checkUpdate();
      };
      window.addEventListener("focus", checkUpdate);
      window.addEventListener("online", checkUpdate);
      document.addEventListener("visibilitychange", onVisible);
      cleanupSw = () => {
        active = false;
        navigator.serviceWorker.removeEventListener(
          "controllerchange",
          onController,
        );
        registrationRef.current?.removeEventListener(
          "updatefound",
          onUpdateFound,
        );
        registrationRef.current = null;
        for (const dispose of disposers) dispose();
        window.removeEventListener("focus", checkUpdate);
        window.removeEventListener("online", checkUpdate);
        document.removeEventListener("visibilitychange", onVisible);
      };
    }
    void navigator.storage?.persist?.().catch(() => {});
    void (async () => {
      const last = await savedUser().catch(() => undefined);
      if (last && !navigator.onLine) {
        setMe(last);
        return;
      }
      try {
        const verified = await request<Identity>("/me");
        await recoverGuest(verified).catch(() => {});
        await quarantine(verified).catch(() => {});
        update(verified);
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) {
          allowGuest(
            !last &&
              (location.pathname === "/" ||
                location.pathname.startsWith("/w/guest")),
          );
          setMe(null);
          if (last) void remember(undefined, last.accountId).catch(() => {});
        } else {
          allowGuest(
            !last &&
              (location.pathname === "/" ||
                location.pathname.startsWith("/w/guest")),
          );
          setMe(last ?? null);
        }
      }
    })();
    return cleanupSw;
  }, []);
  useEffect(() => {
    setUpdating(false);
    setUpdateFallback(false);
    if (!waitingWorker) return;
    const syncWaiting = () => {
      if (
        waitingWorker.state === "redundant" ||
        waitingWorker.state === "activated"
      ) {
        const live = registrationRef.current?.waiting;
        setWaitingWorker(
          live && live !== waitingWorker && live.state !== "redundant"
            ? live
            : null,
        );
        setUpdating(false);
      }
    };
    syncWaiting();
    waitingWorker.addEventListener("statechange", syncWaiting);
    return () => {
      waitingWorker.removeEventListener("statechange", syncWaiting);
    };
  }, [waitingWorker]);
  useEffect(() => {
    if (!updating || !waitingWorker) return;
    const timer = window.setTimeout(() => {
      setUpdating(false);
      setUpdateFallback(true);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [updating, waitingWorker]);
  const updateNotice = waitingWorker && (
    <div className="notice update-banner" role="status">
      <span>
        {updateFallback
          ? "Couldn’t activate the update automatically. Close all Outline tabs and reopen to update."
          : "A newer version of Outline is available. Updating reloads open tabs."}
      </span>
      <button
        type="button"
        className="primary"
        disabled={updating}
        onClick={() => {
          const target = registrationRef.current?.waiting ?? waitingWorker;
          if (!target || target.state === "redundant") {
            setWaitingWorker(null);
            setUpdating(false);
            void registrationRef.current?.update().catch(() => {});
            return;
          }
          setUpdateFallback(false);
          setUpdating(true);
          target.postMessage("skipWaiting");
        }}
      >
        {updating ? "Updating…" : "Update now"}
      </button>
    </div>
  );
  let content: React.ReactNode;
  if (isDocsPath(location.pathname)) {
    content = (
      <>
        {updateNotice}
        <DocsBoundary>
          <React.Suspense fallback={<main>Loading API docs…</main>}>
            <ApiDocs me={me ?? undefined} />
          </React.Suspense>
        </DocsBoundary>
      </>
    );
  } else if (me === undefined) {
    content = <main>Opening Outline…</main>;
  } else if (!me) {
    content = (
      <>
        {updateNotice}
        {guest ? (
          <Temporary enter={update} offlineReady={ready} />
        ) : (
          <Auth
            enter={update}
            initialMode={location.pathname === "/signup" ? "signup" : "signin"}
          />
        )}
      </>
    );
  } else {
    const space =
      me.workspaces.find((s) => s.id === location.pathname.split("/")[2]) ??
      me.workspaces[0];
    content = !space ? (
      <p>No accessible workspaces</p>
    ) : (
      <>
        {updateNotice}
        <Workspace
          key={me.accountId + space.id}
          me={me}
          space={space}
          update={update}
          offlineReady={ready}
        />
      </>
    );
  }
  return (
    <>
      <ToastViewport />
      {content}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
