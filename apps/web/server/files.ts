import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  paginateListObjectsV2,
} from "@aws-sdk/client-s3";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, extname } from "node:path";
import type { Readable } from "node:stream";
import type pg from "pg";
import { fileTypeFromFile } from "file-type";
import { Fault, requireThat } from "@cms/core";
import { z } from "zod";

const types: Record<string, string[]> = {
  "image/jpeg": [".jpeg", ".jpg"],
  "image/png": [".png"],
  "image/gif": [".gif"],
  "image/webp": [".webp"],
  "image/avif": [".avif"],
  "application/pdf": [".pdf"],
  "text/plain": [".txt", ".md"],
  "text/csv": [".csv"],
};
export async function inspect(
  file: Pick<Express.Multer.File, "originalname" | "size" | "path">,
) {
  const originalName = file.originalname.normalize("NFC");
  requireThat(
    file.size > 0 &&
      originalName.length <= 240 &&
      !/[\\/\p{Cc}]/u.test(originalName),
    415,
    "invalid_file",
  );
  const ext = extname(originalName).toLowerCase();
  const text = [".txt", ".md", ".csv"].includes(ext);
  const mediaType = text
    ? ext === ".csv"
      ? "text/csv"
      : "text/plain"
    : (await fileTypeFromFile(file.path).catch(() => null))?.mime;
  requireThat(
    mediaType && types[mediaType]?.includes(ext),
    415,
    "unsupported_type",
  );
  const checksum = createHash("sha256");
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of createReadStream(file.path)) {
    checksum.update(chunk);
    if (text) {
      try {
        if (
          /[\x00-\x08\x0b\x0e-\x1f]/.test(utf8.decode(chunk, { stream: true }))
        )
          throw Error();
      } catch {
        throw new Fault(415, "invalid_text");
      }
    }
  }
  if (text) {
    try {
      utf8.decode();
    } catch {
      throw new Fault(415, "invalid_text");
    }
  }
  return {
    originalName,
    mediaType,
    byteSize: String(file.size),
    digest: checksum.digest("hex"),
  };
}
export function storage(
  directory = process.env.STORAGE_DIR ?? ".storage",
  env: NodeJS.ProcessEnv = process.env,
) {
  const Bucket = env.BUCKET;
  if (env.RAILWAY_PROJECT_ID && !Bucket)
    throw new Error("Bucket configuration required");
  const required = z.string().min(1);
  const client = Bucket
    ? new S3Client({
        endpoint: required.parse(env.ENDPOINT),
        region: required.parse(env.REGION),
        forcePathStyle: true,
        requestChecksumCalculation: "WHEN_REQUIRED",
        credentials: {
          accessKeyId: required.parse(env.ACCESS_KEY_ID),
          secretAccessKey: required.parse(env.SECRET_ACCESS_KEY),
        },
      })
    : null;
  async function put(path: string, size: number, Key = "cms/" + randomUUID()) {
    if (client)
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: createReadStream(path),
          ContentLength: size,
        }),
        { abortSignal: AbortSignal.timeout(120000) },
      );
    else {
      await mkdir(join(directory, "cms"), { recursive: true, mode: 0o700 });
      await copyFile(path, join(directory, Key));
    }
    return Key;
  }
  async function get(Key: string) {
    if (client)
      return (await client.send(new GetObjectCommand({ Bucket, Key })))
        .Body as Readable;
    return createReadStream(join(directory, Key));
  }
  async function remove(Key: string) {
    if (client) await client.send(new DeleteObjectCommand({ Bucket, Key }));
    else await unlink(join(directory, Key));
  }
  async function* list() {
    if (client) {
      for await (const page of paginateListObjectsV2(
        { client },
        { Bucket, Prefix: "cms/" },
      ))
        for (const obj of page.Contents ?? [])
          if (obj.Key && obj.LastModified)
            yield { key: obj.Key, time: obj.LastModified.getTime() };
    } else {
      await mkdir(join(directory, "cms"), { recursive: true });
      for (const name of await readdir(join(directory, "cms"))) {
        const key = "cms/" + name;
        yield { key, time: (await stat(join(directory, key))).mtimeMs };
      }
    }
  }
  async function cleanup(pool: pg.Pool, cutoff = Date.now() - 86400000) {
    let removed = 0,
      failures = 0;
    for await (const { key, time } of list()) {
      if (time > cutoff || !/^cms\/[0-9a-f-]{36}$/.test(key)) continue;
      const row = (
        await pool.query(
          "SELECT removed_at FROM attachments WHERE object_key=$1 UNION ALL SELECT NULL FROM transfer_objects WHERE object_key=$1",
          [key],
        )
      ).rows[0];
      if (row && (!row.removed_at || Date.parse(row.removed_at) > cutoff))
        continue;
      try {
        await remove(key);
        removed++;
      } catch {
        failures++;
        console.error(
          JSON.stringify({ event: "cleanup_failed", id: key.slice(4) }),
        );
      }
    }
    return { removed, failures };
  }
  return { put, get, remove, cleanup };
}
export type Storage = ReturnType<typeof storage>;
