import { useEffect, useRef } from "react";
import { ItemActions } from "./transfer-actions";
import { indexTree } from "./tree";
import { itemPath, title, treeRows, type Tree } from "./hierarchy";
import type { Sync } from "./sync";
import type { Item } from "@cms/core/model";

function References({
  ids,
  tree,
  heading,
}: {
  ids?: string[];
  tree: Tree;
  heading: string;
}) {
  if (!ids?.length) return null;
  return (
    <div className="references">
      <small>{heading}</small>
      {ids.map((id) => (
        <a key={id} href={"#item-" + id}>
          {title(tree, tree.visible.get(id)!)}
        </a>
      ))}
    </div>
  );
}
function Facts({ item }: { item: Item }) {
  return (
    <div className="facts">
      {item.numberValue !== null && (
        <span>
          Number <b>{item.numberValue}</b>
        </span>
      )}
      {item.dateValue && (
        <span>
          Date <time>{item.dateValue}</time>
        </span>
      )}
      {item.taskStatus && (
        <span>{item.taskStatus === "done" ? "✓ Done" : "○ Open"}</span>
      )}
      {item.dueOn && (
        <span>
          Due <time>{item.dueOn}</time>
        </span>
      )}
      {item.completedAt && (
        <span>
          Completed{" "}
          <time dateTime={item.completedAt}>
            {new Date(item.completedAt).toLocaleString()}
          </time>
        </span>
      )}
    </div>
  );
}
export function Preview({ sync }: { sync: Sync }) {
  const tree = indexTree(sync.view!);
  const rows = treeRows(tree);
  const initialHash = useRef(location.hash);
  useEffect(() => {
    // Fragment navigation can run before the asynchronously loaded tree exists.
    if (!initialHash.current || initialHash.current !== location.hash) return;
    const item = document.getElementById(initialHash.current.slice(1));
    if (item) {
      item.scrollIntoView();
      initialHash.current = "";
    }
  }, [sync.data]);
  return (
    <main className="preview">
      <div className="view-heading">
        <div>
          <small>Read-only preview</small>
          <h1>{sync.space.name}</h1>
        </div>
        <span>
          {rows.length} {rows.length === 1 ? "item" : "items"}
        </span>
      </div>
      {!!sync.meta.queue.length && !sync.meta.held && (
        <p className="notice">
          {sync.meta.problem
            ? "A pending change needs review. Open an editor to review it."
            : "Includes pending changes from this device. Open an editor to sync."}
        </p>
      )}
      {!rows.length && <p>No active items in this workspace.</p>}
      <div className="tree-canvas">
        {rows.map(({ item, depth }) => {
          const attachments = tree.files.get(item.id) ?? [];
          return (
            <section
              key={item.id}
              id={"item-" + item.id}
              className="preview-item"
              data-depth={depth}
              style={{ marginInlineStart: depth * 28 }}
            >
              <div className="preview-title">
                <span className="stem" aria-hidden="true">
                  {depth ? "└" : "●"}
                </span>
                <div className="preview-body">
                  {item.body.trim() ? item.body : <em>{title(tree, item)}</em>}
                </div>
                <a
                  className="edit-link"
                  role="button"
                  href={itemPath(sync.space.id, item.id)}
                  target="_blank"
                  rel="noopener"
                  aria-label={"Edit " + title(tree, item) + " in a new tab"}
                >
                  Edit ↗
                </a>
              </div>
              <ItemActions id={item.id} />
              <Facts item={item} />
              {item.unresolved?.map((ref) => (
                <p key={ref}>Outside this backup</p>
              ))}
              {attachments.map((file) => {
                const url =
                  "/api/v1" +
                  sync.path +
                  "/items/" +
                  item.id +
                  "/attachments/" +
                  file.id;
                return (
                  <div key={file.id} className="preview-file">
                    {sync.online && file.mediaType.startsWith("image/") && (
                      <img loading="lazy" alt={file.originalName} src={url} />
                    )}
                    <a href={sync.online ? url : undefined}>
                      {file.originalName}
                    </a>
                    <small>
                      {file.mediaType} · {file.byteSize} bytes
                      {!sync.online && " · Connect to download"}
                    </small>
                  </div>
                );
              })}
              <References
                ids={tree.outgoing.get(item.id)}
                tree={tree}
                heading="Links to"
              />
              <References
                ids={tree.incoming.get(item.id)}
                tree={tree}
                heading="Linked from"
              />
            </section>
          );
        })}
      </div>
    </main>
  );
}
