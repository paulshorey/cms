import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { ZipFile } from "yazl";
import { openPromise, type Entry } from "yauzl";
import {
  limits,
  check,
  InvalidTransfer,
  features,
  json,
  slug,
  manifestSchema,
  metadataSchema,
  validateForest,
  walk,
  labelOf,
  summarize,
  type Forest,
  type ExportData,
  type Manifest,
  type NodeData,
  type PortableFile,
} from "@cms/core";
import { inspect } from "./files.ts";

const hash = (value: Buffer) =>
  createHash("sha256").update(value).digest("hex");
function escape(s: string) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function validPath(p: string) {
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
          n.taskStatus,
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
export type Bytes = (file: PortableFile) => Promise<Readable>;
// Payload bytes are pulled only when their entry reaches the front of the ZIP stream.
export async function writeArchive(
  path: string,
  data: Pick<
    ExportData,
    "forest" | "scope" | "exportId" | "exportedAt" | "exclusions"
  >,
  open: Bytes,
  verified: (ref: string, digest: string) => Promise<void>,
) {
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
  const entries = new Map<string, Buffer | PortableFile>();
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
      entries.set(dir + "/text.md", Buffer.from(body));
      entries.set(dir + "/item.json", Buffer.from(json(metadata)));
      for (const f of n.attachments) entries.set(dir + "/" + f.path, f);
    }
  }
  check(manifestSchema.safeParse(manifest).success, "backup_limit");
  entries.set("manifest.json", Buffer.from(json(manifest)));
  entries.set("index.html", Buffer.from(readingView(data.forest, manifest)));
  let expanded = 0;
  for (const [key, v] of entries) {
    check(validPath(key), "invalid_path");
    expanded += Buffer.isBuffer(v) ? v.length : Number(v.byteSize);
    if (Buffer.isBuffer(v)) check(v.length <= entryLimit(key), "backup_limit");
    expanded += key.length + 67;
  }
  check(
    entries.size + 1 <= limits.entries && expanded <= limits.expanded,
    "backup_limit",
  );
  const zip = new ZipFile(),
    sums: string[] = [];
  const output = zip.outputStream as Readable;
  zip.on("error", (e) => output.destroy(e));
  const writing = pipeline(
    output,
    createWriteStream(path, { mode: 0o600, flags: "wx" }),
  );
  function lazy(key: string, read: () => AsyncGenerator<Buffer>) {
    zip.addReadStreamLazy(key, (callback) => {
      const stream = Readable.from(read());
      stream.on("error", (e) => output.destroy(e));
      callback(null, stream);
    });
  }
  for (const [key, value] of entries)
    lazy(key, async function* () {
      let digest: string;
      if (Buffer.isBuffer(value)) {
        digest = hash(value);
        yield value;
      } else {
        const h = createHash("sha256");
        let size = 0;
        const stream = await open(value);
        for await (const chunk of stream) {
          size += chunk.length;
          check(size <= Number(value.byteSize), "file_changed");
          h.update(chunk);
          yield chunk;
        }
        check(size === Number(value.byteSize), "file_changed");
        digest = h.digest("hex");
        await verified(value.ref, digest);
      }
      sums.push(digest + "  " + key + "\n");
    });
  lazy("checksums.sha256", async function* () {
    yield Buffer.from(sums.join(""));
  });
  zip.end();
  await writing;
  const size = (await stat(path)).size;
  check(size <= limits.archive, "backup_limit");
  return size;
}
const MiB = 1024 * 1024;
function entryLimit(key: string) {
  if (key === "index.html") return 64 * MiB;
  if (key === "manifest.json" || key === "checksums.sha256") return 8 * MiB;

  return MiB;
}
function decode(b: Buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    throw new InvalidTransfer("invalid_utf8");
  }
}
function parse(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidTransfer("invalid_json");
  }
}
export type StageFile = (
  file: PortableFile,
  path: string,
  digest: string,
) => Promise<void>;
// Read by validated central-directory entries. No archive path is ever used as a filesystem path.
export async function readArchive(
  path: string,
  scratch: string,
  fileLimit: number,
  stage: StageFile,
) {
  const zip = await openPromise(path, {
    lazyEntries: true,
    autoClose: false,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const entries = new Map<string, Entry>(),
    sums = new Map<string, string>();
  let expanded = 0,
    actual = 0;
  const deadline = Date.now() + 10 * 60_000;
  try {
    check(
      zip.entryCount <= limits.entries && zip.fileSize <= limits.archive,
      "backup_limit",
    );
    for await (const e of zip.eachEntry()) {
      const key = e.fileName,
        mode = (e.externalFileAttributes >>> 16) & 0xf000;
      check(
        validPath(key) &&
          !e.extraFields.some((extra) => extra.id === 0x7075) &&
          Buffer.from(key).equals(e.fileNameRaw) &&
          !entries.has(key) &&
          (!mode || mode === 0x8000) &&
          !(e.externalFileAttributes & 16) &&
          !e.isEncrypted() &&
          [0, 8].includes(e.compressionMethod),
        "invalid_entry",
      );
      expanded += e.uncompressedSize;
      check(
        expanded <= limits.expanded &&
          e.uncompressedSize <=
            (key.includes("/files/") ? fileLimit : entryLimit(key)),
        "backup_limit",
      );
      entries.set(key, e);
    }
    async function* chunks(key: string) {
      const e = entries.get(key);
      check(e, "missing_entry", key);
      entries.delete(key);
      check(key.length <= 160 && validPath(key), "invalid_path");
      const local = await zip.readLocalFileHeaderPromise(e);
      check(
        local.fileName.equals(e.fileNameRaw) &&
          local.compressionMethod === e.compressionMethod &&
          local.generalPurposeBitFlag === e.generalPurposeBitFlag,
        "invalid_entry",
      );
      const h = createHash("sha256");
      let size = 0,
        crc = 0;
      for await (const chunk of await zip.openReadStreamPromise(e)) {
        size += chunk.length;
        actual += chunk.length;
        check(
          actual <= limits.expanded &&
            size <= e.uncompressedSize &&
            Date.now() <= deadline,
          "backup_limit",
        );
        h.update(chunk);
        crc = crc32(chunk, crc);
        yield chunk as Buffer;
      }
      check(
        size === e.uncompressedSize &&
          crc === e.crc32 &&
          (key === "checksums.sha256" || h.digest("hex") === sums.get(key)),
        "checksum_mismatch",
        key,
      );
    }
    async function text(key: string) {
      const buffers = [];
      for await (const b of chunks(key)) buffers.push(b);
      return decode(Buffer.concat(buffers));
    }
    for (const line of (await text("checksums.sha256"))
      .trimEnd()
      .split(/\r?\n/)) {
      const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
      check(
        match && validPath(match[2]) && !sums.has(match[2]),
        "invalid_checksums",
      );
      check(entries.has(match[2]), "missing_entry", match[2]);
      sums.set(match[2], match[1]);
    }
    check(sums.size === entries.size, "unlisted_entry");
    const parsed = manifestSchema.safeParse(parse(await text("manifest.json")));
    check(parsed.success, "unsupported_manifest");
    const manifest = parsed.data;
    check(manifest.workspaces.length === 1, "invalid_scope");
    for await (const _ of chunks("index.html")) {
    } // Never display uploaded HTML.
    const forest: Forest = [],
      paths = new Set<string>();
    let itemCount = 0,
      fileCount = 0,
      edgeCount = 0,
      bodySize = 0;
    for (const { directories, ...section } of manifest.workspaces) {
      const nodes: NodeData[] = [];
      forest.push({ ...section, nodes });
      if (manifest.scope === "branch")
        check(section.roots.length === 1, "invalid_scope");
      for (const [ref, dir] of Object.entries(directories)) {
        check(++itemCount <= limits.nodes, "backup_limit");
        check(
          validPath(dir) &&
            dir.startsWith(section.ref + "-") &&
            !paths.has(dir),
          "invalid_path",
        );
        paths.add(dir);
        const key = dir + "/item.json";
        check(
          entries.get(key)?.uncompressedSize !== undefined &&
            entries.get(key)!.uncompressedSize <= MiB,
          "invalid_entry",
        );
        const meta = metadataSchema.safeParse(parse(await text(key)));
        check(meta.success && meta.data.ref === ref, "invalid_fields", key);
        const n = meta.data;
        edgeCount += n.outgoing.length + n.unresolved.length;
        fileCount += n.attachments.length;
        check(
          edgeCount <= limits.edges && fileCount <= limits.files,
          "backup_limit",
        );
        const body = await text(dir + "/text.md");
        bodySize += Buffer.byteLength(body);
        check(bodySize <= limits.text, "backup_limit");
        nodes.push({ ...n, body });
      }
    }
    const validated = validateForest(forest),
      summary = summarize(validated),
      counts = manifest.counts;
    check(
      counts.workspaces === forest.length &&
        counts.items === summary.items &&
        counts.files === summary.files &&
        counts.internalLinks === summary.links &&
        counts.externalReferences === summary.outside,
      "invalid_counts",
    );
    for (const [i, s] of validated.entries())
      for (const node of s.nodes)
        for (const f of node.attachments) {
          const key =
            manifest.workspaces[i].directories[node.ref] + "/" + f.path;
          check(
            String(entries.get(key)?.uncompressedSize) === f.byteSize,
            "invalid_size",
            key,
          );
          const temp = join(scratch, randomUUID());
          try {
            await pipeline(
              chunks(key),
              createWriteStream(temp, { flags: "wx", mode: 0o600 }),
            );
            const info = await inspect({
              originalname: f.originalName,
              path: temp,
              size: Number(f.byteSize),
            });
            check(
              info.mediaType === f.mediaType &&
                info.originalName === f.originalName &&
                info.digest === sums.get(key),
              "invalid_file",
              key,
            );
            await stage(f, temp, info.digest);
          } finally {
            await unlink(temp).catch(() => {});
          }
        }
    check(entries.size === 0, "unlisted_entry");
    return { forest: validated, manifest };
  } finally {
    zip.close();
  }
}
