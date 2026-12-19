import express, {
  type Request,
  type Response,
  type ErrorRequestHandler,
} from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { unlink } from "node:fs/promises";
import multer from "multer";
import type pg from "pg";
import { z } from "zod";
import {
  InvalidTransfer,
  access,
  active,
  createSpace,
  detail,
  Fault,
  fileForDownload,
  history,
  membership,
  mutate,
  requireThat,
  snapshot,
  spaces,
  transaction,
  type DB,
} from "@cms/core";
import {
  base,
  commandSchema,
  uuid,
  version,
  type Role,
  type Upload,
} from "@cms/core/model";
import { guestRoutes } from "./guest.ts";
import { routes, transferWorker } from "./transfers.ts";
import { login } from "./config.ts";
import { inspect, type Storage } from "./files.ts";

declare module "express-session" {
  interface SessionData {
    accountId: string;
    captureAttempt?: string;
  }
}
type Options = {
  pool: pg.Pool;
  storage: Storage;
  secret: string;
  secure: boolean;
  limit?: number;
  tailscaleHost?: string;
};
const dnsHostname =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
function parseTailscaleHost(raw?: string) {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 253 && dnsHostname.test(trimmed))
    return trimmed.toLowerCase();
  console.warn(JSON.stringify({ event: "invalid_tailscale_host" }));
  return undefined;
}
function isTailscaleHostHeader(host: string, privateHost: string) {
  const match = /^([A-Za-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(host);
  if (!match) return false;
  if (match[2] !== undefined && Number(match[2]) > 65535) return false;
  return match[1].toLowerCase() === privateHost;
}
export function application({
  pool,
  storage,
  secret,
  secure,
  limit = 25 * 1024 * 1024,
  tailscaleHost,
}: Options) {
  const app = express();
  const api = express.Router();
  const transfers = process.env.CMS_TRANSFERS !== "off";
  const Store = connectPgSimple(session);
  const name = secure ? "__Host-cms" : "cms";
  const privateHost = secure ? undefined : parseTailscaleHost(tailscaleHost);
  // Trust the loopback proxy so express-rate-limit reads forwarded client IPs;
  // CSRF validation still checks the raw Host header against privateHost.
  if (secure) app.set("trust proxy", 1);
  else if (privateHost) app.set("trust proxy", "loopback");
  app.use(
    helmet({
      strictTransportSecurity: secure ? undefined : false,
      contentSecurityPolicy: {
        directives: {
          "upgrade-insecure-requests": secure ? [] : null,
          "img-src": ["'self'", "data:", "blob:"],
          "object-src": ["'none'"],
          "frame-ancestors": ["'none'"],
        },
      },
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  app.get("/api/health", async (_req, res) => {
    await pool.query("SELECT 1 FROM items LIMIT 0");
    res.json({ ok: true, commit: process.env.RAILWAY_GIT_COMMIT_SHA });
  });
  app.use("/api/v1", api);
  api.use((req, res, next) => {
    const start = performance.now();
    res.on("finish", () =>
      console.log(
        JSON.stringify({
          event: "api",
          route: req.route?.path,
          status: res.statusCode,
          ms: Math.round(performance.now() - start),
          mutationId: res.locals.mutation,
          code: res.locals.code,
        }),
      ),
    );
    // Custom header forces a preflight. No cross-origin access is enabled.
    if (!["HEAD", "GET"].includes(req.method)) {
      const host = req.get("host");
      const scheme =
        secure ||
        (privateHost && host && isTailscaleHostHeader(host, privateHost))
          ? "https"
          : "http";
      requireThat(
        req.get("X-CMS") === "1" &&
          (!req.get("origin") ||
            (!!host && req.get("origin") === scheme + "://" + host)),
        403,
        "csrf",
      );
    }
    next();
  });
  api.use(express.json({ limit: "2mb" }));
  api.use(
    session({
      name,
      secret: z.string().min(32).parse(secret),
      store: new Store({
        pool,
        pruneSessionInterval: 900,
        errorLog: () => console.error("session store error"),
      }),
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "strict",
        secure,
        maxAge: 30 * 86400000,
      },
    }),
  );
  api.post(
    "/login",
    rateLimit({
      windowMs: 60_000,
      limit: 20,
      skipSuccessfulRequests: true,
      message: { code: "rate_limited" },
    }),
    async (req, res) => {
      const { username, password, captureAttempt } = z
        .strictObject({
          username: z.string().max(64),
          captureAttempt: uuid.optional(),
          password: z.string().max(512),
        })
        .parse(req.body);
      const accountId = await login(pool, username, password);
      requireThat(accountId, 401, "invalid_login");
      await new Promise<void>((ok, fail) =>
        req.session.regenerate((e) => (e ? fail(e) : ok())),
      );
      req.session.accountId = accountId;
      req.session.captureAttempt = captureAttempt;
      res.json({ accountId });
    },
  );
  api.use((req, res, next) => {
    const actor = req.session.accountId;
    requireThat(actor, 401, "unauthenticated");
    if (req.method !== "GET" || req.get("X-Expected-Account-Id"))
      requireThat(
        actor === req.get("X-Expected-Account-Id"),
        403,
        "wrong_account",
      );
    res.locals.actor = actor;
    next();
  });
  api.post("/logout", async (req, res) => {
    await new Promise<void>((ok, fail) =>
      req.session.destroy((err) => (err ? fail(err) : ok())),
    );
    res
      .clearCookie(name, { secure, httpOnly: true, sameSite: "strict" })
      .json({ ok: true });
  });
  api.get("/me", async (req, res) => {
    const accountId = res.locals.actor;
    res.json({
      accountId,
      captureAttempt: req.session.captureAttempt,
      username: (
        await pool.query("SELECT auth_subject FROM accounts WHERE id=$1", [
          accountId,
        ])
      ).rows[0].auth_subject,
      workspaces: await transaction(pool, (db) => spaces(db, accountId), true),
      transfers,
      guestMerge: transfers && process.env.CMS_GUEST !== "off",
    });
  });
  api.post("/workspaces", async (req, res) => {
    const { id, name } = z
      .strictObject({ id: uuid, name: z.string().trim().min(1).max(100) })
      .parse(req.body);
    res.json(
      await transaction(pool, (db) =>
        createSpace(db, res.locals.actor, id, name),
      ),
    );
  });
  const W = "/workspaces/:w",
    I = W + "/items/:id";
  for (const key of ["w", "id", "member", "file", "mutation"])
    api.param(key, (req, _res, next, value) => {
      req.params[key] = uuid.parse(value);
      next();
    });
  function read(
    req: Request,
    res: Response,
    role: Role,
    fn: (db: DB, w: string, id: string) => Promise<unknown>,
  ) {
    const w = String(req.params.w);
    return transaction(
      pool,
      async (db) => {
        await access(db, res.locals.actor, w, role);
        return fn(db, w, String(req.params.id));
      },
      true,
    );
  }
  api.get(W + "/snapshot", async (req, res) => {
    res.json(
      await transaction(
        pool,
        (db) => snapshot(db, res.locals.actor, String(req.params.w)),
        true,
      ),
    );
  });
  api.get(W + "/members", async (req, res) => {
    res.json(
      await read(
        req,
        res,
        "owner",
        async (db, w) =>
          (
            await db.query(
              `SELECT owner_id "accountId",'owner' role FROM workspaces WHERE id=$1 UNION ALL SELECT account_id,role FROM workspace_members WHERE workspace_id=$1`,
              [w],
            )
          ).rows,
      ),
    );
  });
  const member = async (req: Request, res: Response) => {
    const role =
      req.method === "DELETE"
        ? null
        : z.strictObject({ role: z.enum(["editor", "viewer"]) }).parse(req.body)
            .role;
    res.json(
      await transaction(pool, (db) =>
        membership(
          db,
          res.locals.actor,
          String(req.params.w),
          String(req.params.member),
          role,
        ),
      ),
    );
  };
  api.put(W + "/members/:member", member);
  api.delete(W + "/members/:member", member);
  api.get(I, async (req, res) => {
    res.json(await read(req, res, "viewer", detail));
  });
  api.get(I + "/history", async (req, res) => {
    const { beforeVersion } = z
      .strictObject({ beforeVersion: version.optional() })
      .parse(req.query);
    res.json(
      await read(req, res, "editor", (db, w, id) =>
        history(db, w, id, beforeVersion ?? null),
      ),
    );
  });
  api.get(I + "/history/:version", async (req, res) => {
    res.json(
      await read(req, res, "editor", (db, w, id) =>
        history(db, w, id, null, version.parse(req.params.version)),
      ),
    );
  });
  api.get(W + "/receipts/:mutation", async (req, res) => {
    const result = await read(
      req,
      res,
      "editor",
      async (db, w) =>
        (
          await db.query(
            "SELECT result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
            [w, res.locals.actor, req.params.mutation],
          )
        ).rows[0]?.result,
    );
    requireThat(result);
    res.json(result);
  });
  api.post(W + "/commands", async (req, res) => {
    const command = commandSchema.parse(req.body);
    res.locals.mutation = command.mutationId;
    res.json(
      await mutate(pool, res.locals.actor, String(req.params.w), command),
    );
  });
  const upload = multer({
    dest: tmpdir(),
    limits: { fileSize: limit, files: 1, fields: 3, fieldSize: 200, parts: 5 },
    defParamCharset: "utf8",
  } as multer.Options);
  api.post(
    I + "/attachments",
    async (req, res, next) => {
      await read(req, res, "editor", async () => {});
      next();
    },
    upload.single("file"),
    async (req, res) => {
      const file = req.file;
      requireThat(file, 422, "missing_file");
      try {
        const { mutationId, baseVersion, parentId } = z
          .strictObject({
            mutationId: uuid,
            baseVersion: base.baseVersion,
            parentId: z.union([uuid, z.literal("root")]).optional(),
          })
          .parse(req.body);
        res.locals.mutation = mutationId;
        const itemId = String(req.params.id);
        const w = String(req.params.w);
        requireThat(
          (baseVersion === "0") === (parentId !== undefined),
          422,
          "invalid_parent",
        );
        const prior = await read(req, res, "editor", async (db) => {
          const row = (
            await db.query(
              "SELECT result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
              [w, res.locals.actor, mutationId],
            )
          ).rows[0];
          if (!row && baseVersion !== "0") await active(db, w, itemId);
          if (!row && parentId && parentId !== "root")
            await active(db, w, parentId);
          return row;
        });
        const data = await inspect(file);
        const command: Upload = {
          op: "upload",
          mutationId,
          itemId,
          baseVersion,
          data: {
            ...data,
            ...(parentId
              ? { parentId: parentId === "root" ? null : parentId }
              : {}),
          },
        };
        // A receipt never goes away. The duplicate doesn't need another transfer.
        const key = prior ? undefined : await storage.put(file.path, file.size);
        const result = await mutate(pool, res.locals.actor, w, command, key);
        // A concurrent winning upload can have a different key. Leave ambiguous failures for the sweeper.
        if (
          key &&
          !(
            await pool.query("SELECT 1 FROM attachments WHERE object_key=$1", [
              key,
            ])
          ).rowCount
        )
          await storage.remove(key);
        res.json(result);
      } finally {
        await unlink(file.path).catch(() => {});
      }
    },
  );
  api.get(I + "/attachments/:file", async (req, res) => {
    const f = (await read(req, res, "viewer", (db, w, id) =>
      fileForDownload(db, w, id, String(req.params.file)),
    )) as Awaited<ReturnType<typeof fileForDownload>>;
    const stream = await storage.get(f.object_key);
    res.attachment(f.original_name).set({
      "Content-Type": f.media_type,
      "Content-Length": f.byte_size,
      "X-Content-Type-Options": "nosniff",
    });
    await pipeline(stream, res);
  });
  if (transfers) {
    const wake = transferWorker(pool, storage, limit);
    app.locals.transferWorker = wake;
    routes(api, pool, storage, wake);
    guestRoutes(api, pool, storage, limit, wake);
  }
  app.use("/api", () => {
    throw new Fault(404, "unavailable");
  });
  app.use(express.static("dist", { index: false }));
  app.get("/{*path}", (_req, res) =>
    res.sendFile("index.html", { root: resolve("dist") }),
  );
  const errors: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    let e: Fault;
    if (err instanceof Fault) e = err;
    else if (err instanceof InvalidTransfer) e = new Fault(422, err.reason);
    else if (err instanceof z.ZodError || err.type === "entity.parse.failed")
      e = new Fault(422, "invalid_request");
    else if (err instanceof multer.MulterError || err.status === 413)
      e = new Fault(413, "too_large");
    else {
      console.error(
        JSON.stringify({
          event: "request_error",
          kind: err.name,
          code: err.code,
        }),
      );
      e = new Fault(500, "server_error");
    }
    res.locals.code = e.code;
    res.status(e.status).json({ code: e.code, ...e.details });
  };
  app.use(errors);
  return app;
}
