import type pg from "pg";
import type { Router, Request, Response } from "express";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import { z } from "zod";
import {
  scopeSchema,
  selectionSchema,
  limits,
  describe,
  check,
  InvalidTransfer,
  Fault,
  requireThat,
  transaction,
  capture,
  backfillHash,
  prepareSource,
  register,
  claim,
  reserve,
  renew,
  finish,
  collect,
  status,
  download,
  recent,
  retire,
  planTransfer,
  commitBatch,
  archiveCopy,
  assertLiveWriteCredential,
  withLiveWriteCredential,
  type Job,
  type SourceDocument,
  type JobKey,
  type WriteCredentialGuard,
} from "@cms/core";
import { uuid } from "@cms/core/model";
import type { Storage } from "./files.ts";
import { readArchive, writeArchive } from "./archive.ts";

async function processJob(
  pool: pg.Pool,
  storage: Storage,
  limit: number,
  job: Job,
  dir: string,
) {
  async function stage(path: string, size: number) {
    const key = await transaction(pool, (db) => reserve(db, job));
    await storage.put(path, size, key);
    return key;
  }
  const path = join(dir, "archive");
  if (job.kind === "export") {
    const source = await transaction(
      pool,
      (db) => capture(db, job.actor, job.request),
      true,
    );
    const size = await writeArchive(
      path,
      source,
      (f) => {
        check(Number(f.byteSize) <= limit, "backup_limit");
        return storage.get(source.files.get(f.ref)!.key);
      },
      async (ref, digest) => {
        const info = source.files.get(ref)!;
        if (info.digest) check(info.digest === digest, "file_changed");
        else await transaction(pool, (db) => backfillHash(db, info.id, digest));
      },
    );
    const key = await stage(path, size);
    const description = describe(source.forest, {
      scope: source.scope,
      exclusions: source.exclusions,
      exportedAt: source.exportedAt,
    });
    await transaction(pool, (db) =>
      finish(db, job, { guard: source.guard, key, size, description }),
    );
  } else {
    const h = createHash("sha256");
    const stream = await storage.get(job.request.key);
    await pipeline(
      stream,
      async function* (chunks) {
        let size = 0;
        for await (const chunk of chunks) {
          size += chunk.length;
          check(size <= limits.archive, "backup_limit");
          h.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(path, { flags: "wx", mode: 0o600 }),
    );
    check(h.digest("hex") === job.digest, "file_changed");
    const files: SourceDocument["files"] = {};
    const { forest, manifest } = await readArchive(
      path,
      dir,
      limit,
      async (f, temp, digest) => {
        const key = await stage(temp, Number(f.byteSize));
        files[f.ref] = { key, digest };
      },
    );
    const document = prepareSource(forest, files, {
      scope: manifest.scope,
      exportedAt: manifest.exportedAt,
      exclusions: manifest.exclusions,
    });
    await transaction(pool, (db) => finish(db, job, document));
  }
}
// One streaming job per process. PostgreSQL fences publication across replicas and restarts.
export function transferWorker(pool: pg.Pool, storage: Storage, limit: number) {
  let running: Promise<void> | undefined,
    requested = false,
    stopping = false;
  async function sweep() {
    const disposable = await transaction(pool, collect);
    for (const { object_key } of disposable)
      await storage.remove(object_key).catch(() => {}); // orphan sweep retries
  }
  async function run() {
    try {
      do {
        requested = false;
        await sweep();
        if (stopping) break;
        const job = await transaction(pool, claim);
        if (!job) continue;
        requested = true;
        const timer = setInterval(
          () => void renew(pool, job).catch(() => {}),
          30000,
        );
        let dir: string | undefined;
        try {
          dir = await mkdtemp(join(tmpdir(), "outline-"));
          await processJob(pool, storage, limit, job, dir);
        } catch (e) {
          const issue =
            e instanceof InvalidTransfer
              ? { code: e.reason, path: e.path }
              : e instanceof Fault
                ? { code: e.code }
                : {
                    code:
                      job.kind === "import"
                        ? "invalid_or_unreadable_archive"
                        : "backup_unavailable",
                  };
          await transaction(pool, (db) => finish(db, job, null, issue));
        } finally {
          clearInterval(timer);
          if (dir) await rm(dir, { recursive: true, force: true });
        }
      } while (requested && !stopping);
    } catch {
      console.error("Transfer worker interrupted");
    } finally {
      running = undefined;
    }
  }
  return Object.assign(
    () => {
      if (stopping) return;
      requested = true;
      running ??= run();
    },
    {
      idle: () => running,
      stop: () => {
        stopping = true;
      },
    },
  );
}
function key(req: Request, res: Response): JobKey {
  return { actor: res.locals.actor, id: uuid.parse(req.params.transfer) };
}
export function routes(
  api: Router,
  pool: pg.Pool,
  storage: Storage,
  wake: () => void,
  guardFor?: (req: Request, res: Response) => WriteCredentialGuard,
) {
  const start = rateLimit({
    windowMs: 60_000,
    limit: 12,
    keyGenerator: (_req, res) => res.locals.actor,
    message: { code: "rate_limited" },
  });
  const root = "/transfers/:transfer";
  api.get("/transfers", async (_req, res) => {
    res.json(
      await transaction(pool, (db) => recent(db, res.locals.actor), true),
    );
  });
  api.post(root + "/export", start, async (req, res) => {
    const job = key(req, res),
      scope = scopeSchema.parse(req.body);
    const digest = createHash("sha256")
      .update(JSON.stringify(scope))
      .digest("hex");
    const credGuard = guardFor?.(req, res);
    await transaction(pool, async (db) => {
      await register(db, job, { kind: "export", scope, digest }, credGuard);
      await assertLiveWriteCredential(
        db,
        job.actor,
        undefined,
        credGuard,
        false,
      );
    });
    wake();
    res.json({ id: job.id });
  });
  const upload = multer({
    dest: tmpdir(),
    limits: {
      fileSize: limits.archive,
      files: 1,
      fields: 2,
      fieldSize: 64,
      parts: 4,
    },
  });
  api.post(root + "/import", start, upload.single("file"), async (req, res) => {
    const file = req.file;
    requireThat(file, 422, "missing_file");
    try {
      const job = key(req, res);
      const target = Object.keys(req.body).length
        ? z
            .strictObject({
              workspace: uuid,
              parent: z.union([uuid, z.literal("root").transform(() => null)]),
            })
            .parse(req.body)
        : undefined;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file.path)) hash.update(chunk);
      const digest = hash.digest("hex");
      const source = await storage.put(file.path, file.size);
      const credGuard = guardFor?.(req, res);
      const inserted = await transaction(pool, async (db) => {
        const ok = await register(
          db,
          job,
          {
            kind: "import",
            key: source,
            digest,
            target,
          },
          credGuard,
        );
        await assertLiveWriteCredential(
          db,
          job.actor,
          undefined,
          credGuard,
          false,
        );
        return ok;
      }).catch(async (error) => {
        // A domain error means rollback is certain. A connection loss during COMMIT does not.
        if (error instanceof Fault)
          await storage.remove(source).catch(() => {});
        throw error;
      });
      if (!inserted) await storage.remove(source).catch(() => {});
      wake();
      res.json({ id: job.id });
    } finally {
      await unlink(file.path).catch(() => {});
    }
  });
  api.get(root, async (req, res) => {
    res.json(await transaction(pool, (db) => status(db, key(req, res)), true));
  });
  api.get(root + "/download", async (req, res) => {
    const artifact = await transaction(
      pool,
      (db) => download(db, key(req, res)),
      true,
    );
    const stream = await storage.get(artifact.key);
    res
      .attachment(
        "Outline-" +
          artifact.description.scope +
          "-" +
          artifact.description.exportedAt.slice(0, 10) +
          ".zip",
      )
      .set({
        "Content-Length": String(artifact.size),
        "Content-Type": "application/zip",
      });
    await pipeline(stream, res);
  });
  api.post(root + "/plan", async (req, res) => {
    const { selections } = z
      .strictObject({
        selections: z.array(selectionSchema).min(1).max(limits.workspaces),
      })
      .parse(req.body);
    const job = key(req, res);
    const credGuard = guardFor?.(req, res);
    res.json(
      await transaction(pool, (db) =>
        withLiveWriteCredential(db, job.actor, undefined, credGuard, () =>
          planTransfer(db, job, selections),
        ),
      ),
    );
  });
  api.post(root + "/commit", async (req, res) => {
    const confirm = z
      .strictObject({
        planId: uuid,
        operation: uuid,
        acceptShared: z.boolean(),
        anotherCopy: z.boolean(),
      })
      .parse(req.body);
    const credGuard = guardFor?.(req, res);
    res.json(await commitBatch(pool, key(req, res), confirm, credGuard));
    wake();
  });
  api.post(root + "/archive", async (req, res) => {
    const { operation } = z.strictObject({ operation: uuid }).parse(req.body);
    const credGuard = guardFor?.(req, res);
    await transaction(pool, (db) =>
      archiveCopy(db, key(req, res), operation, credGuard),
    );
    res.json({ ok: true });
  });
  api.post(root + "/cancel", async (req, res) => {
    const job = key(req, res);
    const credGuard = guardFor?.(req, res);
    await transaction(pool, (db) =>
      withLiveWriteCredential(db, job.actor, undefined, credGuard, () =>
        retire(db, job),
      ),
    );
    wake();
    res.json({ ok: true });
  });
}
