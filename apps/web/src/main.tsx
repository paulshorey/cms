import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Identity, Space } from "@cms/core/model";
import { request, uuid, HttpError } from "./http";
import {
  Sync,
  remember,
  savedUser,
  channel,
  pending,
  clearAccount,
  quarantine,
} from "./sync";
import { Outline } from "./outline";
import { Preview } from "./preview";
import { itemPath } from "./hierarchy";
import { Transfers, resume } from "./transfers";
import { TransferContext, type Intent } from "./transfer-actions";
import { Temporary } from "./guest";
import { Pending } from "./guest-panel";
import { signIn } from "./guest-sync";
import { bindGuest } from "./guest-store";
import "./style.css";

function Login({
  enter,
  dialog,
}: {
  enter: (i: Identity) => void;
  dialog?: boolean;
}) {
  const [waiting, wait] = useState(false);
  const [error, setError] = useState("");
  return (
    <main className={dialog ? "guest-login" : "login"}>
      <div className="brand">✳ Outline</div>
      {!dialog && <h1>Welcome back</h1>}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (waiting) return;
          wait(true);
          try {
            const form = new FormData(e.currentTarget);
            const i = await signIn(async (captureAttempt) => {
              const result = await request<{ accountId: string }>(
                "/login",
                undefined,
                { ...Object.fromEntries(form), captureAttempt },
              );
              return request<Identity>("/me", result.accountId);
            });
            await quarantine(i).catch(() => {});
            await remember(i).catch(() => {});
            if (dialog || location.pathname === "/login")
              window.history.replaceState(null, "", "/");
            enter(i);
          } catch (e) {
            setError(
              e instanceof DOMException && e.name === "TimeoutError"
                ? "Finish saving temporary edits in the other tab, then try again."
                : "Couldn’t sign in. Check your connection and credentials.",
            );
          } finally {
            wait(false);
          }
        }}
      >
        <label>
          Username
          <input
            name="username"
            autoComplete="username"
            required
            defaultValue="paul"
          />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
        </label>
        <p>
          Use a trusted browser. Workspace content stays readable here offline.
          Changes on this device can be lost if you clear browser storage.
        </p>
        <button disabled={waiting} className="primary">
          Sign in
        </button>
        {!dialog && (
          <p>
            <a href="/">Write without signing in</a>
          </p>
        )}
        <p role="alert">{error}</p>
      </form>
    </main>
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
  const mode = location.pathname.endsWith("/preview")
    ? "preview"
    : location.pathname.endsWith("/text")
      ? "text"
      : "item";
  const [sync] = useState(
    () => new Sync(me.accountId, space, draw, update, mode === "preview"),
  );
  const [notice, setNotice] = useState("");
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
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visible);
      channel.removeEventListener("message", broadcast);
    };
  }, [sync]);
  const go = async (w: string, target = mode, selected?: string) => {
    const intent = ++navigation.current;
    const hadProblem = !!sync.meta.problem;
    // Preview deliberately leaves pending writes to an editor. Give the
    // current editor a chance to send the last keystrokes before leaving.
    if (target === "preview" && sync.connected && sync.meta.queue.length) {
      await sync.waitForSync();
      if (sync.connected && sync.meta.queue.length) await sync.sync();
    }
    await sync.flush();
    if (
      intent !== navigation.current ||
      sync.failed ||
      sync.stopped ||
      (target === "preview" && !hadProblem && sync.meta.problem)
    )
      return;
    const id =
      selected && sync.view?.items.some((i) => i.id === selected)
        ? selected
        : undefined;
    location.assign(
      target === "preview"
        ? itemPath(w) + "/preview" + (id ? "#item-" + id : "")
        : itemPath(w, id) + (target === "text" ? "/text" : ""),
    );
  };
  async function logout() {
    if (!sync.online || sync.failed) return;
    try {
      setLeaving(true);
      await sync.sync(true);
      if (sync.failed || !sync.online) throw Error();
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
  const busy = sync.meta.queue.length;
  const status = sync.failed
    ? "Not saved — copy your text"
    : sync.preview
      ? "Read only" +
        (sync.online ? "" : " · Offline") +
        (sync.meta.problem ? " · Review needed" : "")
      : sync.unsupported
        ? "Read only · local storage or locks unavailable"
        : !sync.leader
          ? "Read only · another tab"
          : sync.meta.problem
            ? "Review needed"
            : sync.saving
              ? "Saving…"
              : busy
                ? "Saved on this device"
                : sync.busy
                  ? "Syncing…"
                  : sync.online
                    ? "Synced"
                    : "Offline";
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
      <Pending key={me.accountId} me={me} sync={sync} />
      <header>
        <strong className="brand">✳ Outline</strong>
        <select
          aria-label="Workspace"
          value={space.id}
          disabled={sync.failed}
          onChange={(e) => void go(e.target.value)}
        >
          {me.workspaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {!sync.preview && (
          <button
            disabled={!sync.online || sync.failed}
            onClick={async () => {
              const name = prompt("Workspace name")?.trim();
              if (!name) return;
              const id = uuid();
              try {
                await request("/workspaces", me.accountId, { name, id });
                await go(id);
              } catch {
                setNotice("Couldn’t create workspace. Try syncing.");
              }
            }}
          >
            + Workspace
          </button>
        )}
        <div className="view-switch" role="group" aria-label="View">
          {(["item", "text", "preview"] as const).map((target) => (
            <button
              key={target}
              aria-pressed={mode === target}
              disabled={sync.failed}
              onClick={() => {
                if (target === mode) return;
                const selected =
                  mode === "preview"
                    ? location.hash.split("#item-")[1]
                    : location.pathname.split("/")[4];
                void go(space.id, target, selected);
              }}
            >
              {{ item: "Item", text: "Text tree", preview: "Preview" }[target]}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <small role="status">
          {status}
          {offlineReady &&
          sync.data &&
          (!sync.preview || sync.prepared) &&
          !sync.failed &&
          !sync.saving &&
          !sync.unsupported
            ? " · Available offline"
            : ""}
        </small>
        {me.transfers !== false && (
          <button
            disabled={!sync.online || sync.failed}
            onClick={() => setTransfer({ mode: "backup", workspace: space.id })}
          >
            Backup &amp; restore
          </button>
        )}
        <button onClick={() => void sync.sync(true)}>Sync</button>
        <button
          disabled={!sync.online || sync.failed}
          onClick={() => void logout()}
        >
          Sign out
        </button>
      </header>
      {(notice || sync.message) && (
        <p className="notice">{notice || sync.message}</p>
      )}
      {!sync.preview && !sync.leader && !sync.unsupported && sync.data && (
        <p className="notice">
          Close the other editing tab for this workspace to edit here. Preview
          can stay open.
        </p>
      )}
      {sync.denied ? (
        <p className="notice">Access removed. Drafts are locked.</p>
      ) : sync.data ? (
        sync.preview ? (
          <Preview sync={sync} />
        ) : (
          <Outline sync={sync} textMode={mode === "text"} />
        )
      ) : (
        <main>
          {sync.online
            ? "Opening workspace…"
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

  function update(i?: Identity) {
    allowGuest(false);
    setMe(i ?? null);
    void remember(i, me?.accountId).catch(() => {});
  }
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js")
        .then(() => navigator.serviceWorker.ready)
        .then(() => setReady(true))
        .catch(() => {});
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
        await bindGuest(verified.accountId, verified.captureAttempt).catch(
          () => {},
        );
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
  }, []);
  if (me === undefined) return <main>Opening Outline…</main>;
  if (!me)
    return guest ? (
      <Temporary login={<Login enter={update} dialog />} offlineReady={ready} />
    ) : (
      <Login enter={update} />
    );
  const space =
    me.workspaces.find((s) => s.id === location.pathname.split("/")[2]) ??
    me.workspaces[0];
  if (!space) return <p>No accessible workspaces</p>;
  return (
    <Workspace
      key={me.accountId + space.id}
      me={me}
      space={space}
      update={update}
      offlineReady={ready}
    />
  );
}
createRoot(document.getElementById("root")!).render(<App />);
