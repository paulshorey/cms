import { Picker } from "./picker";
import { useEffect, useState } from "react";
import type {
  Identity,
  Selection,
  Source,
  TransferStatus,
  Plan,
  TreeRow,
  Snapshot,
  Summary,
  Receipt,
} from "@cms/core/model";
import type { Intent } from "./transfer-actions";
import { request } from "./http";
import { indexTree } from "./tree";
import { title, itemPath } from "./hierarchy";

export function size(bytes: number) {
  return (
    new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
      bytes >= 1048576 ? bytes / 1048576 : bytes >= 1024 ? bytes / 1024 : bytes,
    ) + (bytes >= 1048576 ? " MiB" : bytes >= 1024 ? " KiB" : " B")
  );
}
export function Counts({ value: s }: { value: Summary }) {
  return (
    <div className="counts">
      <strong>
        {s.items} {s.items === 1 ? "item" : "items"}
      </strong>
      <span>
        {s.files} {s.files === 1 ? "file" : "files"} · {size(s.bytes)}
      </span>
      <span>{s.archived} archived or hidden</span>
      <span>{s.links} internal links</span>
      <span>{s.outside} outside references</span>
    </div>
  );
}
function indent(depth: number) {
  return (
    "　".repeat(Math.min(depth, 30)) +
    (depth > 30 ? "… " : "") +
    (depth ? "└ " : "")
  );
}
function sourceSelection(s: Source, intent: Intent): Selection {
  return {
    source: s.ref,
    workspace: intent.workspace,
    parent: intent.item ?? null,
    root: null,
    keepHidden: true,
  };
}
type Props = {
  me: Identity;
  intent: Intent;
  job: TransferStatus;
  plan?: Plan;
  review: (s: Selection[]) => void;
  confirm: (p: Plan, shared: boolean, repeat: boolean) => void;
  edit: () => void;
};
export function Restore({
  me,
  job,
  plan,
  review,
  confirm,
  edit,
  intent,
}: Props) {
  const { sources } = job.description!;
  const [choice, set] = useState<Selection>(
    () => plan?.selection ?? sourceSelection(sources[0], intent),
  );
  const [acceptedPlan, accept] = useState<string>();
  const source = sources.find((s) => s.ref === choice.source) ?? sources[0];
  if (!plan) {
    const inherited = source.rows.some(
      (r) =>
        (choice.root === null ? r.depth === 0 : r.ref === choice.root) &&
        r.inherited &&
        !r.archived,
    );
    const workspace = me.workspaces.find((w) => w.id === choice.workspace);
    return (
      <>
        {!choice.parent && source.rows.length > 1 && (
          <label>
            Content to restore
            <Picker
              label="Content to restore"
              searchable
              value={choice.root ?? ""}
              onSelect={(root) =>
                set({ ...choice, root: root || null, keepHidden: true })
              }
              options={[
                { id: "", label: "All items in " + source.name },
                ...source.rows.map((r) => ({
                  id: r.ref,
                  label:
                    indent(r.depth) + r.label + (r.hidden ? " · Archived" : ""),
                })),
              ]}
            />
          </label>
        )}
        {inherited && (
          <label className="check note">
            <input
              type="checkbox"
              checked={choice.keepHidden}
              onChange={(e) => set({ ...choice, keepHidden: e.target.checked })}
            />
            Keep the branch archived. Its archived parent is outside the
            selection.
          </label>
        )}
        <p>
          Restore from <strong>{source.name}</strong>{" "}
          {choice.parent ? "under the selected item in" : "at the top of"}{" "}
          <strong>{workspace?.name}</strong>. Existing items stay in place.
        </p>
        <button
          className="primary"
          disabled={!workspace || workspace.role === "viewer"}
          onClick={() => review([choice])}
        >
          Preview restore
        </button>
      </>
    );
  }
  const shared = plan.destination.shared;
  const consent = acceptedPlan === plan.id;
  const repeat = !!job.repeat || plan.repeat;
  return (
    <>
      <p>
        New items get their own IDs and history. Outside references stay visible
        as unresolved links.
      </p>
      <section key={plan.operation} className="transfer-block">
        <small>
          {plan.destination.create
            ? "New private workspace"
            : plan.destination.shared
              ? "Shared workspace"
              : "Private workspace"}
        </small>
        <div>
          <h2>{plan.path.join(" / ")}</h2>
          <Counts value={plan.summary} />
          {plan.duplicates > 0 && (
            <p className="note">
              {plan.duplicates} matching{" "}
              {plan.duplicates === 1 ? "name" : "names"} here. Both copies will
              be kept.
            </p>
          )}
          <Tree rows={plan.rows} />
        </div>
      </section>
      {shared && (
        <label className="check note">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => accept(e.target.checked ? plan.id : undefined)}
          />
          I understand that everyone in this shared workspace can see the
          imported content.
        </label>
      )}
      <div className="actions">
        <button
          onClick={() => {
            accept(undefined);
            edit();
          }}
        >
          Review selection
        </button>
        <button
          className="primary"
          disabled={shared && !consent}
          onClick={() => confirm(plan, consent, repeat)}
        >
          {repeat ? "Make another copy" : "Restore a copy"}
        </button>
      </div>
    </>
  );
}
export function Tree({ rows }: { rows: TreeRow[] }) {
  if (!rows.length) return <p>Empty workspace</p>;
  return (
    <div className="transfer-tree">
      {rows.map((r) => (
        <div key={r.ref} style={{ paddingLeft: 12 + 16 * r.depth }}>
          {r.depth ? "└ " : ""}
          {r.label}
          {r.hidden && (
            <small> · {r.archived ? "Archived" : "Hidden by parent"}</small>
          )}
        </div>
      ))}
    </div>
  );
}
export function Result({
  receipt: r,
  me,
  archive,
}: {
  receipt: Receipt;
  me: Identity;
  archive: () => void;
}) {
  return (
    <section className="transfer-block">
      <small>
        {r.undone ? "Archived" : "Restored"} · {r.operation.slice(0, 8)}
      </small>
      <h2>
        {me.workspaces.find((w) => w.id === r.workspace)?.name ??
          "New workspace"}
      </h2>
      <Counts value={r.summary} />
      <div className="actions">
        <a
          href={
            itemPath(r.workspace) +
            "/preview" +
            (r.roots[0] ? "#item-" + r.roots[0] : "")
          }
          target="_blank"
          rel="noopener"
        >
          View imported items ↗
        </a>
        {!r.undone && r.roots.length > 0 && (
          <button onClick={archive}>Archive imported roots</button>
        )}
      </div>
      {!r.undone && r.roots.length > 0 && (
        <details>
          <summary>Imported roots ({r.roots.length})</summary>
          <RootLinks receipt={r} me={me} />
        </details>
      )}
    </section>
  );
}
function RootLinks({ receipt: r, me }: { receipt: Receipt; me: Identity }) {
  const [snapshot, set] = useState<Snapshot>(),
    [failed, report] = useState(false);
  useEffect(() => {
    let ignore = false;
    void request<Snapshot>(
      "/workspaces/" + r.workspace + "/snapshot",
      me.accountId,
    )
      .then((s) => {
        if (!ignore) set(s);
      })
      .catch(() => report(true));
    return () => {
      ignore = true;
    };
  }, [me.accountId, r.workspace]);
  if (!snapshot) return <p>{failed ? "Couldn’t load items." : "Loading…"}</p>;
  const tree = indexTree(snapshot);
  return (
    <div className="transfer-tree">
      {r.roots.map((id) => {
        const item = tree.visible.get(id);
        return (
          <div key={id}>
            {item ? (
              <a
                href={itemPath(r.workspace, id)}
                target="_blank"
                rel="noopener"
              >
                {title(tree, item)} ↗
              </a>
            ) : (
              "Archived or unavailable"
            )}
          </div>
        );
      })}
    </div>
  );
}
