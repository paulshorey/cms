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
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { unlink } from "node:fs/promises";
import multer from "multer";
import type pg from "pg";
import { z } from "zod";
import {
  InvalidTransfer,
  access,
  accountExists,
  active,
  authenticateApiKey,
  createApiKey,
  createSpace,
  detail,
  Fault,
  fileForDownload,
  history,
  isCurrentCredentialVersion,
  listApiKeys,
  membership,
  mutate,
  provision,
  requireThat,
  reservePasswordReset,
  resetPasswordWithCode,
  revokeAllApiKeys,
  revokeApiKey,
  snapshotFor,
  snapshotMeta,
  spaces,
  transaction,
  type AuthenticatedApiKey,
  type DB,
} from "@cms/core";
import {
  apiKeyNameSchema,
  apiKeyScopeSchema,
  base,
  commandSchema,
  newPasswordSchema,
  resetCodeSchema,
  usernameSchema,
  uuid,
  uuidV4,
  version,
  type ApiKeyScope,
  type Role,
  type Upload,
} from "@cms/core/model";
import { guestRoutes } from "./guest.ts";
import { routes, transferWorker } from "./transfers.ts";
import { hash, login } from "./config.ts";
import { inspect, type Storage } from "./files.ts";
import { readSmsConfig, sendSms, SmsError, type SmsConfig } from "./sms.ts";

declare module "express-session" {
  interface SessionData {
    accountId: string;
    credentialVersion?: number;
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
  passwordReset?: {
    readConfig?: () => SmsConfig;
    send?: (message: string, config: SmsConfig) => Promise<void>;
  };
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
function matchesIfNoneMatch(header: string | undefined, etag: string) {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  return trimmed
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .includes(etag);
}
function effectiveKeyRole(role: Role, scope: ApiKeyScope): Role {
  if (scope === "read") return "viewer";
  return role === "owner" ? "editor" : role;
}
const invalidBearerWindowMs = 60_000;
const invalidBearerLimit = 30;
const knownApiSegments = new Set([
  "api",
  "v1",
  "health",
  "login",
  "register",
  "logout",
  "me",
  "password-reset",
  "request",
  "complete",
  "api-keys",
  "revoke-all",
  "workspaces",
  "members",
  "snapshot",
  "items",
  "history",
  "receipts",
  "commands",
  "attachments",
  "transfers",
  "export",
  "import",
  "download",
  "plan",
  "commit",
  "archive",
  "cancel",
  "guest",
  "targets",
  "files",
]);
const uuidSegment =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function safeLogPath(path: string) {
  return (
    "/" +
    path
      .split("/")
      .filter(Boolean)
      .slice(0, 8)
      .map((segment) =>
        knownApiSegments.has(segment)
          ? segment
          : uuidSegment.test(segment)
            ? ":id"
            : ":param",
      )
      .join("/")
  );
}
export function application({
  pool,
  storage,
  secret,
  secure,
  limit = 25 * 1024 * 1024,
  tailscaleHost,
  passwordReset,
}: Options) {
  const app = express();
  const api = express.Router();
  const transfers = process.env.CMS_TRANSFERS !== "off";
  const readSms = passwordReset?.readConfig ?? readSmsConfig;
  const deliverSms = passwordReset?.send ?? sendSms;
  const pendingResets = new Set<Promise<void>>();
  app.locals.drainPasswordResets = async () => {
    while (pendingResets.size) await Promise.allSettled([...pendingResets]);
  };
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
  const invalidBearerHits = new Map<
    string,
    { count: number; resetAt: number }
  >();
  function invalidBearerKey(req: Request) {
    return req.ip || req.socket.remoteAddress || "unknown";
  }
  function checkInvalidBearerLimit(req: Request, res: Response) {
    const now = Date.now();
    const key = invalidBearerKey(req);
    const entry = invalidBearerHits.get(key);
    if (!entry) return;
    if (entry.resetAt <= now) {
      invalidBearerHits.delete(key);
      return;
    }
    if (entry.count >= invalidBearerLimit) {
      res.set(
        "Retry-After",
        String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))),
      );
      throw new Fault(429, "rate_limited");
    }
  }
  function recordInvalidBearer(req: Request) {
    const now = Date.now();
    if (invalidBearerHits.size >= 1024) {
      for (const [k, entry] of invalidBearerHits)
        if (entry.resetAt <= now) invalidBearerHits.delete(k);
      while (invalidBearerHits.size >= 4096) {
        const oldest = invalidBearerHits.keys().next().value;
        if (oldest === undefined) break;
        invalidBearerHits.delete(oldest);
      }
    }
    const key = invalidBearerKey(req);
    const entry = invalidBearerHits.get(key);
    if (!entry || entry.resetAt <= now) {
      invalidBearerHits.set(key, {
        count: 1,
        resetAt: now + invalidBearerWindowMs,
      });
      return;
    }
    entry.count++;
  }
  function requireCsrf(req: Request) {
    if (["HEAD", "GET"].includes(req.method)) return;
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
  const csrfGuard: express.RequestHandler = (req, _res, next) => {
    requireCsrf(req);
    next();
  };
  const jsonBody = express.json({ limit: "2mb" });
  api.use((req, res, next) => {
    const start = performance.now();
    res.on("finish", () =>
      console.log(
        JSON.stringify({
          event: "api",
          method: req.method,
          route: req.route?.path ?? safeLogPath(req.path),
          status: res.statusCode,
          ms: Math.round(performance.now() - start),
          mutationId: res.locals.mutation,
          apiKeyId: res.locals.apiKey?.id,
          code: res.locals.code,
        }),
      ),
    );
    // Custom header forces a preflight for cookie-authenticated writes.
    // Requests carrying Authorization authenticate exclusively via Bearer on
    // authenticated routes (no cookie fallback); public cookie routes still
    // enforce csrfGuard directly before parsing JSON or hitting rate limits.
    if (req.get("authorization") === undefined) requireCsrf(req);
    next();
  });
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
    csrfGuard,
    jsonBody,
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
          password: z.string().max(1024),
        })
        .parse(req.body);
      const auth = await login(pool, username, password);
      requireThat(
        auth &&
          (await isCurrentCredentialVersion(
            pool,
            auth.accountId,
            auth.credentialVersion,
          )),
        401,
        "invalid_login",
      );
      await new Promise<void>((ok, fail) =>
        req.session.regenerate((e) => (e ? fail(e) : ok())),
      );
      req.session.accountId = auth.accountId;
      req.session.credentialVersion = auth.credentialVersion;
      req.session.captureAttempt = captureAttempt;
      res.json({ accountId: auth.accountId });
    },
  );
  api.post(
    "/register",
    csrfGuard,
    jsonBody,
    rateLimit({
      windowMs: 60_000,
      limit: 20,
      message: { code: "rate_limited" },
    }),
    async (req, res) => {
      const { username, password, captureAttempt } = z
        .strictObject({
          username: z.string(),
          password: z.string(),
          captureAttempt: uuid.optional(),
        })
        .parse(req.body);
      const parsedUsername = usernameSchema.safeParse(username);
      requireThat(parsedUsername.success, 422, "invalid_username");
      const parsedPassword = newPasswordSchema.safeParse(password);
      requireThat(parsedPassword.success, 422, "invalid_password");
      requireThat(
        !(await accountExists(pool, parsedUsername.data)),
        409,
        "username_taken",
      );
      const accountId = await provision(
        pool,
        parsedUsername.data,
        await hash(parsedPassword.data),
      );
      requireThat(accountId, 409, "username_taken");
      await new Promise<void>((ok, fail) =>
        req.session.regenerate((e) => (e ? fail(e) : ok())),
      );
      req.session.accountId = accountId;
      req.session.credentialVersion = 0;
      req.session.captureAttempt = captureAttempt;
      res.status(201).json({ accountId });
    },
  );
  api.post(
    "/password-reset/request",
    csrfGuard,
    jsonBody,
    rateLimit({
      windowMs: 60_000,
      limit: 20,
      message: { code: "rate_limited" },
    }),
    async (req, res) => {
      const { username } = z
        .strictObject({ username: z.string().max(320) })
        .parse(req.body);
      const identifier = username.trim();
      requireThat(
        identifier.length > 0 && !identifier.includes("\0"),
        422,
        "invalid_username",
      );
      let smsConfig: SmsConfig;
      try {
        smsConfig = readSms();
      } catch {
        throw new Fault(503, "recovery_unavailable");
      }
      const requestId = randomUUID();
      res.json({ requestId });
      // Keep account lookup, throttling and provider timing out of the public response.
      let task!: Promise<void>;
      task = Promise.resolve()
        .then(async () => {
          try {
            const delivery = await reservePasswordReset(
              pool,
              identifier,
              requestId,
            );
            if (!delivery) return;
            const safeUsername = Array.from(
              delivery.username.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "),
            )
              .slice(0, 80)
              .join("");
            await deliverSms(
              `Outline password reset\nAccount: ${safeUsername}\nRequest: ${requestId}\nCode: ${delivery.code}\nExpires in 30 min. Verify the account owner before sharing.`,
              smsConfig,
            );
          } catch (error) {
            console.error(
              JSON.stringify({
                event: "password_reset_sms_failed",
                requestId,
                code:
                  error instanceof SmsError
                    ? error.code
                    : "service_unavailable",
              }),
            );
          }
        })
        .finally(() => {
          pendingResets.delete(task);
        });
      pendingResets.add(task);
    },
  );
  api.post(
    "/password-reset/complete",
    csrfGuard,
    jsonBody,
    rateLimit({
      windowMs: 60_000,
      limit: 20,
      skipSuccessfulRequests: true,
      message: { code: "rate_limited" },
    }),
    async (req, res) => {
      const { requestId, code, password } = z
        .strictObject({
          requestId: z.string(),
          code: z.string(),
          password: z.string(),
        })
        .parse(req.body);
      const parsedRequestId = uuidV4.safeParse(requestId);
      const parsedCode = resetCodeSchema.safeParse(code);
      requireThat(
        parsedRequestId.success && parsedCode.success,
        422,
        "invalid_reset_code",
      );
      const parsedPassword = newPasswordSchema.safeParse(password);
      requireThat(parsedPassword.success, 422, "invalid_password");
      const changed = await resetPasswordWithCode(
        pool,
        parsedRequestId.data,
        parsedCode.data,
        () => hash(parsedPassword.data),
      );
      requireThat(changed, 422, "invalid_reset_code");
      res.json({ ok: true });
    },
  );
  api.use(async (req, res, next) => {
    const authorization = req.get("authorization");
    if (authorization !== undefined) {
      checkInvalidBearerLimit(req, res);
      const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
      const apiKey = match
        ? await authenticateApiKey(pool, match[1])
        : undefined;
      if (!apiKey) {
        recordInvalidBearer(req);
        throw new Fault(401, "invalid_token");
      }
      if (req.get("X-Expected-Account-Id"))
        requireThat(
          apiKey.accountId === req.get("X-Expected-Account-Id"),
          403,
          "wrong_account",
        );
      res.locals.actor = apiKey.accountId;
      res.locals.authMode = "api_key";
      res.locals.apiKey = apiKey;
      next();
      return;
    }
    const actor = req.session.accountId;
    requireThat(actor, 401, "unauthenticated");
    const expectedVersion = req.session.credentialVersion ?? 0;
    if (!(await isCurrentCredentialVersion(pool, actor, expectedVersion))) {
      await new Promise<void>((ok) => req.session.destroy(() => ok()));
      res.clearCookie(name, { secure, httpOnly: true, sameSite: "strict" });
      throw new Fault(401, "unauthenticated");
    }
    if (req.method !== "GET" || req.get("X-Expected-Account-Id"))
      requireThat(
        actor === req.get("X-Expected-Account-Id"),
        403,
        "wrong_account",
      );
    res.locals.actor = actor;
    res.locals.authMode = "session";
    next();
  });
  api.use(
    rateLimit({
      windowMs: 60_000,
      limit: 300,
      skip: (req, res) =>
        res.locals.authMode !== "api_key" ||
        !["GET", "HEAD"].includes(req.method),
      keyGenerator: (_req, res) => "r:" + res.locals.apiKey.id,
      message: { code: "rate_limited" },
    }),
  );
  api.use(
    rateLimit({
      windowMs: 60_000,
      limit: 60,
      skip: (req, res) =>
        res.locals.authMode !== "api_key" ||
        ["GET", "HEAD"].includes(req.method),
      keyGenerator: (_req, res) => "w:" + res.locals.apiKey.id,
      message: { code: "rate_limited" },
    }),
  );
  api.use(jsonBody);
  function requireSession(res: Response) {
    requireThat(res.locals.authMode === "session", 403, "session_required");
  }
  function requireWorkspaceKeyAccess(
    res: Response,
    workspaceId: string,
    role: Role,
  ) {
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    if (!apiKey) return;
    requireThat(
      apiKey.allWorkspaces || apiKey.workspaceIds.includes(workspaceId),
      404,
      "unavailable",
    );
    if (role === "owner") throw new Fault(403, "insufficient_scope");
    if (role === "editor" && apiKey.scope !== "write")
      throw new Fault(403, "insufficient_scope");
  }
  api.post("/logout", async (req, res) => {
    requireSession(res);
    await new Promise<void>((ok, fail) =>
      req.session.destroy((err) => (err ? fail(err) : ok())),
    );
    res
      .clearCookie(name, { secure, httpOnly: true, sameSite: "strict" })
      .json({ ok: true });
  });
  api.get("/me", async (req, res) => {
    const accountId = res.locals.actor;
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    const allWorkspaces = await transaction(
      pool,
      (db) => spaces(db, accountId),
      true,
    );
    const visibleWorkspaces = apiKey
      ? allWorkspaces
          .filter(
            (w) => apiKey.allWorkspaces || apiKey.workspaceIds.includes(w.id),
          )
          .map((w) => ({ ...w, role: effectiveKeyRole(w.role, apiKey.scope) }))
      : allWorkspaces;
    res.json({
      accountId,
      ...(apiKey
        ? { authMode: "api_key" as const, scope: apiKey.scope }
        : {
            authMode: "session" as const,
            captureAttempt: req.session.captureAttempt,
          }),
      username: (
        await pool.query("SELECT auth_subject FROM accounts WHERE id=$1", [
          accountId,
        ])
      ).rows[0].auth_subject,
      workspaces: visibleWorkspaces,
      transfers: apiKey ? false : transfers,
      guestMerge: apiKey ? false : transfers && process.env.CMS_GUEST !== "off",
    });
  });
  api.get("/api-keys", async (_req, res) => {
    requireSession(res);
    res.json(await listApiKeys(pool, res.locals.actor));
  });
  api.post("/api-keys", async (req, res) => {
    requireSession(res);
    const { name, scope, allWorkspaces, workspaceIds, expiresInDays } = z
      .strictObject({
        name: z.string(),
        scope: apiKeyScopeSchema,
        allWorkspaces: z.boolean(),
        workspaceIds: z.array(uuid).max(100).optional(),
        expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
      })
      .parse(req.body);
    const parsedName = apiKeyNameSchema.safeParse(name);
    requireThat(parsedName.success, 422, "invalid_name");
    const expiresAt = expiresInDays
      ? new Date(Date.now() + expiresInDays * 86400000).toISOString()
      : null;
    const created = await createApiKey(pool, res.locals.actor, {
      name: parsedName.data,
      scope,
      allWorkspaces,
      workspaceIds,
      expiresAt,
    });
    res.status(201).json(created);
  });
  api.post("/api-keys/revoke-all", async (_req, res) => {
    requireSession(res);
    res.json({
      ok: true,
      ...(await revokeAllApiKeys(pool, res.locals.actor)),
    });
  });
  api.delete("/api-keys/:keyId", async (req, res) => {
    requireSession(res);
    res.json({
      ok: true,
      ...(await revokeApiKey(pool, res.locals.actor, String(req.params.keyId))),
    });
  });
  api.post("/workspaces", async (req, res) => {
    requireSession(res);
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
  for (const key of ["w", "id", "member", "file", "mutation", "keyId"])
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
    requireWorkspaceKeyAccess(res, w, role);
    return transaction(
      pool,
      async (db) => {
        await access(db, res.locals.actor, w, role);
        return fn(db, w, String(req.params.id));
      },
      true,
    );
  }
  api.use(W + "/members", (_req, res, next) => {
    requireSession(res);
    next();
  });
  api.get(W + "/members", async (req, res) => {
    requireSession(res);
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
    requireSession(res);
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
  // Central defense-in-depth workspace allowlist and write-method scope gate
  // for all non-member workspace routes (runs before multer on uploads).
  api.use(W, (req, res, next) => {
    requireWorkspaceKeyAccess(
      res,
      String(req.params.w),
      ["GET", "HEAD"].includes(req.method) ? "viewer" : "editor",
    );
    next();
  });
  api.get(W + "/snapshot", async (req, res) => {
    const w = String(req.params.w);
    requireWorkspaceKeyAccess(res, w, "viewer");
    const { root } = z.strictObject({ root: uuid.optional() }).parse(req.query);
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    const ifNoneMatch = req.get("if-none-match");
    const result = await transaction(
      pool,
      async (db) => {
        const { space, root: rootItem } = await snapshotMeta(
          db,
          res.locals.actor,
          w,
          root,
        );
        const role = apiKey
          ? effectiveKeyRole(space.role, apiKey.scope)
          : space.role;
        const etag = `"w:${w}:r:${space.revision}:${role}${root ? ":" + root : ""}"`;
        if (matchesIfNoneMatch(ifNoneMatch, etag))
          return { etag, notModified: true as const };
        const data = await snapshotFor(db, space, rootItem);
        return {
          etag,
          notModified: false as const,
          data: apiKey ? { ...data, role } : data,
        };
      },
      true,
    );
    res.set("ETag", result.etag);
    res.vary("Authorization");
    res.vary("Cookie");
    if (result.notModified) {
      res.status(304).end();
      return;
    }
    res.json(result.data);
  });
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
    const w = String(req.params.w);
    requireWorkspaceKeyAccess(res, w, "editor");
    const command = commandSchema.parse(req.body);
    res.locals.mutation = command.mutationId;
    res.json(
      await mutate(
        pool,
        res.locals.actor,
        w,
        command,
        undefined,
        res.locals.apiKey?.id,
      ),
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
        const result = await mutate(
          pool,
          res.locals.actor,
          w,
          command,
          key,
          res.locals.apiKey?.id,
        );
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
    api.use("/transfers", (_req, res, next) => {
      requireSession(res);
      next();
    });
    api.use("/guest", (_req, res, next) => {
      requireSession(res);
      next();
    });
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
  const errors: ErrorRequestHandler = (err, req, res, next) => {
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
          method: req.method,
          route: req.route?.path ?? safeLogPath(req.path),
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
