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
  archiveEntries,
  validPath,
  entryLimit,
  manifestSchema,
  metadataSchema,
  validateForest,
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
  const entries = archiveEntries(data);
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
      if (value instanceof Uint8Array) {
        digest = hash(Buffer.from(value));
        yield Buffer.from(value);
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
            (/\/files\/[^/]+$/.test(key) ? fileLimit : entryLimit(key)),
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
      const entry = entries.get(key);
      if (entry)
        check(entry.uncompressedSize <= entryLimit(key), "backup_limit");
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
