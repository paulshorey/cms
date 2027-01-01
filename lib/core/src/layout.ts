import {
  limits,
  check,
  features,
  manifestSchema,
  walk,
  labelOf,
  summarize,
  type Forest,
  type Manifest,
  type PortableFile,
} from "./portable.ts";
export function ref(prefix: string, index: number) {
  return prefix + String(index).padStart(2, "0");
}
export function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 22)
      .replace(/^-|-$/g, "") || "item"
  );
}
export function json(v: unknown) {
  return JSON.stringify(v, null, 2) + "\n";
}
function escape(s: string) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
export function validPath(p: string) {
  return (
    p.length <= 160 &&
    p
      .split("/")
      .every(
        (s) =>
          /^[a-z0-9_-]+(?:\.[a-z0-9]+)?$/.test(s) &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(s),
      )
  );
}
function readingView(forest: Forest, manifest: Manifest) {
  const lines = [
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
 <title>Outline backup</title><style>body{color:#193c32;background:#fcfcfa;font:16px/1.55 system-ui;margin:3% auto;padding:0 4%;max-width:62rem;overflow-wrap:anywhere}
 h1,h2{font-family:Georgia,serif}article{padding:1rem;border-left:1px solid #b3cec0;border-bottom:1px solid #ddd}
 a{color:#166548}pre{white-space:pre-wrap;font:inherit}img{display:block;max-width:100%;max-height:70vh}small{color:#506b61}</style>
 <h1 id="top">Outline backup</h1><p>${manifest.exportedAt} · ${manifest.counts.items} items · ${manifest.counts.files} files</p>`,
  ];
  lines.push(
    "<p>Excluded — " + manifest.exclusions.map(escape).join(", ") + "</p>",
  );
  for (const [i, section] of forest.entries()) {
    const dirs = manifest.workspaces[i].directories,
      ordered = walk(section),
      incoming = new Map<string, string[]>();
    const labels = new Map(
      section.nodes.map((n) => [n.ref, escape(labelOf(n))]),
    );
    const link = (r: string) =>
      '<a href="#' + r + '">' + labels.get(r) + "</a>";
    const indent = (depth: number) =>
      ' style="margin-left:min(' + depth * 1.3 + 'rem,18%)"';
    const level = (depth: number) =>
      depth >= 4 ? " · Level " + (depth + 1) : "";
    lines.push("<h2>" + escape(section.name) + "</h2><nav>");
    for (const { node: n, depth, hidden } of ordered) {
      for (const target of n.outgoing) {
        const list = incoming.get(target) ?? [];
        list.push(n.ref);
        incoming.set(target, list);
      }
      lines.push(
        "<div" +
          indent(depth) +
          ">" +
          link(n.ref) +
          "<small>" +
          level(depth) +
          (hidden ? " · Archived" : "") +
          "</small></div>",
      );
    }
    lines.push("</nav>");
    for (const { node: n, depth, hidden } of ordered) {
      const dir = dirs[n.ref];
      lines.push(
        '<article id="' +
          n.ref +
          '"' +
          indent(depth) +
          "><small>" +
          (n.parent ? link(n.parent) + " / " : "") +
          labels.get(n.ref) +
          level(depth) +
          (n.archived ? " · Archived" : hidden ? " · Hidden by parent" : "") +
          "</small>",
        "<pre>" + escape(n.body) + "</pre>",
        [
          n.numberValue,
          n.dateValue,
          n.taskStatus && escape(n.taskStatus),
          n.dueOn && "Due " + n.dueOn,
          n.completedAt && "Completed " + n.completedAt,
        ]
          .filter(Boolean)
          .join(" · "),
      );
      for (const f of n.attachments) {
        const path = dir + "/" + f.path;
        lines.push(
          '<p><a href="' + path + '">' + escape(f.originalName) + "</a></p>",
        );
        if (f.mediaType.startsWith("image/"))
          lines.push(
            '<img loading="lazy" alt="' +
              escape(f.originalName) +
              '" src="' +
              path +
              '">',
          );
      }
      if (n.outgoing.length || n.unresolved.length)
        lines.push(
          "<p>Links · " +
            [
              ...n.outgoing.map(link),
              ...n.unresolved.map(() => "Outside this backup"),
            ].join(", ") +
            "</p>",
        );
      if (incoming.has(n.ref))
        lines.push(
          "<p>Linked from · " +
            incoming.get(n.ref)!.map(link).join(", ") +
            "</p>",
        );
      lines.push(
        '<p><a href="' +
          dir +
          '/item.json">Metadata</a> · <a href="' +
          dir +
          '/text.md">Text</a> · ' +
          '<a href="#top">Top</a></p></article>',
      );
    }
  }
  lines.push("</html>");
  return lines.join("\n");
}
const MiB = 1024 * 1024;
export function entryLimit(key: string) {
  if (key === "index.html") return 64 * MiB;
  if (key === "manifest.json" || key === "checksums.sha256") return 8 * MiB;

  return MiB;
}

// Both offline and server writers emit the same paths, fields, checks and reading view.
export function archiveEntries(
  data: Pick<Manifest, "scope" | "exportId" | "exportedAt" | "exclusions"> & {
    forest: Forest;
  },
) {
  const encoder = new TextEncoder();
  const totals = summarize(data.forest);
  const manifest: Manifest = {
    format: "outline-portable",
    version: { major: 1, minor: 0 },
    requiredFeatures: [...features],
    scope: data.scope,
    exportId: data.exportId,
    exportedAt: data.exportedAt,
    workspaces: [],
    counts: {
      workspaces: data.forest.length,
      items: totals.items,
      files: totals.files,
      internalLinks: totals.links,
      externalReferences: totals.outside,
    },
    exclusions: data.exclusions,
  };
  const entries = new Map<string, Uint8Array | PortableFile>();
  for (const { nodes, ...section } of data.forest) {
    const directories: Record<string, string> = {};
    manifest.workspaces.push({ ...section, directories });
    const folder = section.ref + "-" + slug(section.name);
    for (const { node: n } of walk({ ...section, nodes })) {
      const { body, ...metadata } = n;
      const proposed =
        (n.parent ? directories[n.parent] : folder) +
        "/" +
        n.order.padStart(3, "0") +
        "-" +
        slug(labelOf(n)) +
        "--" +
        n.ref;
      const dir = (directories[n.ref] =
        proposed.length <= 110 ? proposed : folder + "/deep/" + n.ref);
      entries.set(dir + "/text.md", encoder.encode(body));
      entries.set(dir + "/item.json", encoder.encode(json(metadata)));
      for (const f of n.attachments) entries.set(dir + "/" + f.path, f);
    }
  }
  check(manifestSchema.safeParse(manifest).success, "backup_limit");
  entries.set("manifest.json", encoder.encode(json(manifest)));
  entries.set("index.html", encoder.encode(readingView(data.forest, manifest)));
  let expanded = 0;
  for (const [key, v] of entries) {
    check(validPath(key), "invalid_path");
    expanded += v instanceof Uint8Array ? v.length : Number(v.byteSize);
    if (v instanceof Uint8Array)
      check(v.length <= entryLimit(key), "backup_limit");
    expanded += key.length + 67;
  }
  check(
    entries.size + 1 <= limits.entries && expanded <= limits.expanded,
    "backup_limit",
  );
  return entries;
}
