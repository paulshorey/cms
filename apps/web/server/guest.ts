import express, { type Router, type Request, type Response } from "express";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import type pg from "pg";
import {
  assertLiveWriteCredential,
  withLiveWriteCredential,
  beginGuest,
  cancelGuest,
  guestProgress,
  guestTarget,
  stageGuestFile,
  expectedFile,
  transaction,
  requireThat,
  guestLimits,
  Fault,
  type WriteCredentialGuard,
} from "@cms/core";
import { uuid } from "@cms/core/model";
import { inspect, type Storage } from "./files.ts";

// Mounted behind the normal authenticated actor and CSRF guards.
export function guestRoutes(
  api: Router,
  pool: pg.Pool,
  storage: Storage,
  limit: number,
  wake: () => void,
  guardFor?: (req: Request, res: Response) => WriteCredentialGuard,
) {
  const path = "/guest/:job";
  const fileLimit = Math.min(limit, guestLimits.file);
  const key = (req: Request, res: Response) => ({
    actor: res.locals.actor as string,
    id: uuid.parse(req.params.job),
  });
  const throttle = (limit: number) =>
    rateLimit({
      windowMs: 60000,
      limit,
      keyGenerator: (_, res) => res.locals.actor,
      message: { code: "rate_limited" },
    });
  api.get("/guest/targets/:workspace", async (req, res) => {
    const workspace = uuid.parse(req.params.workspace);
    res.json(
      await transaction(
        pool,
        (db) => guestTarget(db, res.locals.actor, workspace),
        true,
      ),
    );
  });
  api.get(path, async (req, res) =>
    res.json(await transaction(pool, (db) => guestProgress(db, key(req, res)))),
  );
  api.post(
    path,
    throttle(12),
    express.raw({ type: "application/octet-stream", limit: "32mb" }),
    async (req, res) => {
      requireThat(process.env.CMS_GUEST !== "off", 503, "guest_disabled");
      requireThat(Buffer.isBuffer(req.body), 422, "invalid_request");
      const job = key(req, res);
      const credGuard = guardFor?.(req, res);
      await transaction(pool, async (db) => {
        await beginGuest(db, job, req.body, fileLimit, credGuard);
        await assertLiveWriteCredential(
          db,
          job.actor,
          undefined,
          credGuard,
          false,
        );
      });
      res.json(await transaction(pool, (db) => guestProgress(db, job)));
    },
  );
  api.post(path + "/cancel", throttle(24), async (req, res) => {
    const digest = req.body?.digest;
    requireThat(
      typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest),
      422,
      "invalid_request",
    );
    const job = key(req, res);
    const credGuard = guardFor?.(req, res);
    res.json(
      await transaction(pool, async (db) => {
        const out = await cancelGuest(db, job, digest, credGuard);
        await assertLiveWriteCredential(
          db,
          job.actor,
          undefined,
          credGuard,
          false,
        );
        return out;
      }),
    );
    wake();
  });
  const upload = multer({
    dest: tmpdir(),
    limits: {
      files: 1,
      fileSize: fileLimit + 1,
      fields: 0,
      parts: 2,
    },
  });
  api.post(
    path + "/files/:ref",
    throttle(150),
    upload.single("file"),
    async (req, res) => {
      const file = req.file;
      requireThat(file, 422, "missing_file");
      try {
        requireThat(file.size <= fileLimit, 413, "too_large");
        const job = key(req, res),
          ref = String(req.params.ref);
        const expected = await transaction(
          pool,
          (db) => expectedFile(db, job, ref),
          true,
        );
        const info = await inspect({
          ...file,
          originalname: expected.file.originalName,
        });
        requireThat(
          info.digest === expected.hash &&
            info.originalName === expected.file.originalName &&
            info.mediaType === expected.file.mediaType &&
            info.byteSize === expected.file.byteSize,
          422,
          "file_changed",
        );
        if (!expected.present) {
          const stored = await storage.put(file.path, file.size);
          const credGuard = guardFor?.(req, res);
          const added = await transaction(pool, (db) =>
            withLiveWriteCredential(db, job.actor, undefined, credGuard, () =>
              stageGuestFile(db, job, ref, {
                key: stored,
                digest: info.digest,
              }),
            ),
          ).catch(async (e) => {
            // Never delete a key on ambiguous COMMIT failure.
            if (e instanceof Fault)
              await storage.remove(stored).catch(() => {});
            throw e;
          });
          if (!added) await storage.remove(stored).catch(() => {});
        }
        res.json({ ok: true });
      } finally {
        await unlink(file.path).catch(() => {});
      }
    },
  );
}
