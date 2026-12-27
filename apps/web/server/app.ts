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
  archivedSnapshot,
  assertActiveEditorLease,
  assertInSubtree,
  assertLiveWriteCredential,
  assertReceiptInSubtree,
  abortApiKeyOperation,
  authenticateApiKey,
  beginApiKeyOperation,
  changeAccountPassword,
  claimEditorLease,
  completeLoginAttempt,
  computeCappedSessionExpireMs,
  createApiKey,
  createSpace,
  detail,
  Fault,
  fileForDownload,
  findAccountByIdForLogin,
  getApiKeyOperationStatus,
  getEditorLease,
  history,
  isCurrentCredentialVersion,
  isSessionLifetimeExpired,
  listAccountSessions,
  listApiKeys,
  membership,
  mutate,
  mutateBatch,
  provision,
  rebindSessionEditorLeases,
  reconcileApiKeyOperation,
  releaseEditorLease,
  releaseSessionEditorLeases,
  requireThat,
  reserveLoginAttempt,
  reservePasswordReset,
  resetPasswordWithCode,
  resolveSessionCreatedAt,
  revokeAccountSession,
  revokeAllApiKeys,
  revokeApiKey,
  revokeOtherAccountSessions,
  rotateApiKey,
  snapshotFor,
  snapshotMeta,
  spaces,
  touchAccountSession,
  transaction,
  withLiveWriteCredential,
  type ApiKeySessionGuard,
  type AuthenticatedApiKey,
  type DB,
  type LoginAttemptReservation,
  type LoginThrottleScope,
  type WriteCredentialGuard,
} from "@cms/core";
import {
  buildAgentSkillMarkdown,
  buildLlmsTxt,
  safeOriginFromHost,
} from "@cms/core/docs";
import {
  apiKeyNameSchema,
  apiKeyScopeSchema,
  base,
  batchCommandSchema,
  commandSchema,
  editorLeaseClaimSchema,
  editorLeaseReleaseSchema,
  newPasswordSchema,
  resetCodeSchema,
  usernameSchema,
  uuid,
  uuidV4,
  version,
  type Ack,
  type ApiKeyScope,
  type BatchAck,
  type RegistrationMode,
  type Role,
  type Upload,
} from "@cms/core/model";
import { guestRoutes } from "./guest.ts";
import { routes, transferWorker } from "./transfers.ts";
import {
  hash,
  login,
  verifyPasswordForAccount,
  verifySignupCode,
} from "./config.ts";
import { inspect, type Storage } from "./files.ts";
import { readSmsConfig, sendSms, SmsError, type SmsConfig } from "./sms.ts";

declare module "express-session" {
  interface SessionData {
    accountId: string;
    credentialVersion?: number;
    sessionVersion?: number;
    captureAttempt?: string;
    createdAt?: string;
    lastSeenAt?: string;
    userAgent?: string;
    ip?: string;
  }
}

type Options = {
  pool: pg.Pool;
  storage: Storage;
  secret: string;
  secure: boolean;
  limit?: number;
  tailscaleHost?: string;
  trustProxyHops?: number;
  registration?: RegistrationMode;
  signupCode?: string;
  sessionIdleTimeoutMs?: number;
  sessionMaxAgeMs?: number;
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
function sanitizeUserAgent(raw?: string) {
  if (!raw) return undefined;
  const cleaned = Array.from(raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return cleaned || undefined;
}
function clientIp(req: Request) {
  return (
    (req.ip || req.socket.remoteAddress || "unknown").trim().slice(0, 128) ||
    "unknown"
  );
}

const defaultSessionIdleTimeoutMs = 14 * 86_400_000;
const defaultSessionMaxAgeMs = 30 * 86_400_000;
const sessionTouchIntervalMs = 5 * 60_000;
const invalidBearerWindowMs = 60_000;
const invalidBearerLimit = 30;
const knownApiSegments = new Set([
  "api",
  "v1",
  "health",
  "auth-config",
  "login",
  "register",
  "logout",
  "me",
  "account",
  "password",
  "sessions",
  "revoke-others",
  "password-reset",
  "request",
  "complete",
  "api-keys",
  "operations",
  "revoke-all",
  "rotate",
  "workspaces",
  "members",
  "snapshot",
  "archived",
  "items",
  "history",
  "receipts",
  "commands",
  "batch",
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
  trustProxyHops = 1,
  registration = "open",
  signupCode,
  sessionIdleTimeoutMs = defaultSessionIdleTimeoutMs,
  sessionMaxAgeMs = defaultSessionMaxAgeMs,
  passwordReset,
}: Options) {
  if (
    registration === "invite" &&
    (!signupCode || signupCode.trim().length < 8)
  )
    throw new Error(
      "signupCode (>= 8 chars) is required when registration='invite'",
    );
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
  const freshSessionIds = new Set<string>();
  const cappedSessionExpireMs = (
    sess: Partial<session.SessionData> | undefined,
    nowMs = Date.now(),
  ) => computeCappedSessionExpireMs(sess, nowMs, sessionMaxAgeMs);
  // Only newly regenerated login/register/rotation sessions may INSERT a row;
  // subsequent saves use conditional UPDATE so an in-flight request that
  // touched session metadata can never recreate an individually revoked row,
  // and both set/touch cap database expiration at createdAt + sessionMaxAgeMs.
  class SessionStore extends Store {
    override set(
      sid: string,
      sess: session.SessionData,
      fn?: (err?: unknown) => void,
    ) {
      const expireMs = cappedSessionExpireMs(sess);
      if (sess?.cookie) sess.cookie.expires = new Date(expireMs);
      if (freshSessionIds.delete(sid)) {
        super.set(sid, sess, fn);
        return;
      }
      const expires = Math.ceil(expireMs / 1000);
      void pool
        .query(
          'UPDATE "session" SET sess = $1, expire = to_timestamp($2) WHERE sid = $3',
          [sess, expires, sid],
        )
        .then(
          () => fn?.(),
          (err) => fn?.(err),
        );
    }

    override touch(sid: string, sess: session.SessionData, fn?: () => void) {
      const expires = Math.ceil(cappedSessionExpireMs(sess) / 1000);
      void pool
        .query(
          `UPDATE "session"
           SET expire = LEAST(
             to_timestamp($1),
             COALESCE(
               (sess->>'createdAt')::timestamptz + ($3::double precision * interval '1 millisecond'),
               to_timestamp($1)
             )
           )
           WHERE sid = (
             SELECT sid FROM "session"
             WHERE sid = $2
             FOR NO KEY UPDATE SKIP LOCKED
           )`,
          [expires, sid, sessionMaxAgeMs],
        )
        .then(
          () => fn?.(),
          () => fn?.(),
        );
    }
  }
  const name = secure ? "__Host-cms" : "cms";
  const privateHost = secure ? undefined : parseTailscaleHost(tailscaleHost);
  // Trust the configured number of reverse-proxy hops in production (1 for
  // direct Railway, 2 when Cloudflare proxies in front of Railway).
  if (secure) app.set("trust proxy", trustProxyHops);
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
  function checkInvalidBearerLimit(req: Request, res: Response) {
    const now = Date.now();
    const key = clientIp(req);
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
    const key = clientIp(req);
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

  async function reserveAuthAttempt(
    req: Request,
    res: Response,
    subject: string,
    scope: LoginThrottleScope = "account",
  ): Promise<LoginAttemptReservation> {
    const attempt = await reserveLoginAttempt(
      pool,
      subject,
      clientIp(req),
      scope,
    );
    if (!attempt.allowed) {
      res.set("Retry-After", String(attempt.retryAfterSeconds));
      throw new Fault(429, "rate_limited");
    }
    return attempt.reservation;
  }

  async function verifyCurrentSessionPassword(
    req: Request,
    res: Response,
    actor: string,
    guard: ApiKeySessionGuard,
    currentPassword: string,
  ) {
    const account = await findAccountByIdForLogin(pool, actor);
    const expectedSessionVersion = guard.expectedSessionVersion ?? 0;
    requireThat(
      account &&
        account.credential_version === guard.expectedCredentialVersion &&
        account.session_version === expectedSessionVersion,
      401,
      "unauthenticated",
    );
    const reservation = await reserveAuthAttempt(
      req,
      res,
      account.auth_subject,
    );
    let verified: Awaited<ReturnType<typeof verifyPasswordForAccount>>;
    try {
      verified = await verifyPasswordForAccount(account, currentPassword);
    } catch (err) {
      await completeLoginAttempt(pool, reservation, "aborted");
      throw err;
    }
    if (!verified) {
      await completeLoginAttempt(pool, reservation, "failed");
      throw new Fault(401, "invalid_current_password");
    }
    await completeLoginAttempt(pool, reservation, "success");
    requireThat(
      verified.credentialVersion === guard.expectedCredentialVersion &&
        verified.sessionVersion === expectedSessionVersion,
      401,
      "unauthenticated",
    );
    return verified;
  }

  function applySessionCookieDeadline(
    req: Request,
    createdAtIso: string,
    nowMs = Date.now(),
  ) {
    const createdMs = Date.parse(createdAtIso);
    const remainingMs = Number.isNaN(createdMs)
      ? sessionMaxAgeMs
      : Math.max(1, createdMs + sessionMaxAgeMs - nowMs);
    req.session.cookie.maxAge = Math.min(sessionMaxAgeMs, remainingMs);
  }

  function stampSessionMetadata(req: Request, createdAt?: string) {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const effectiveCreatedAt = createdAt ?? now;
    req.session.createdAt = effectiveCreatedAt;
    req.session.lastSeenAt = now;
    req.session.userAgent = sanitizeUserAgent(req.get("user-agent"));
    req.session.ip = clientIp(req);
    applySessionCookieDeadline(req, effectiveCreatedAt, nowMs);
  }

  function saveSession(req: Request) {
    return new Promise<void>((ok, fail) =>
      req.session.save((err) => (err ? fail(err) : ok())),
    );
  }

  async function establishSession(
    req: Request,
    data: {
      accountId: string;
      credentialVersion: number;
      sessionVersion: number;
      captureAttempt?: string;
      createdAt?: string;
    },
  ) {
    await new Promise<void>((ok, fail) =>
      req.session.regenerate((err) => (err ? fail(err) : ok())),
    );
    req.session.accountId = data.accountId;
    req.session.credentialVersion = data.credentialVersion;
    req.session.sessionVersion = data.sessionVersion;
    req.session.captureAttempt = data.captureAttempt;
    stampSessionMetadata(req, data.createdAt);
    const sid = req.sessionID;
    freshSessionIds.add(sid);
    try {
      await saveSession(req);
    } finally {
      freshSessionIds.delete(sid);
    }
  }

  async function rotateCurrentSession(
    req: Request,
    actor: string,
    credentialVersion: number,
    sessionVersion: number,
    freshLifetime: boolean,
  ) {
    const previousSessionId = req.sessionID;
    const nowMs = Date.now();
    const preservedCreatedAt = freshLifetime
      ? undefined
      : (resolveSessionCreatedAt(req.session, nowMs, sessionMaxAgeMs) ??
        new Date(nowMs).toISOString());
    await establishSession(req, {
      accountId: actor,
      credentialVersion,
      sessionVersion,
      captureAttempt: req.session.captureAttempt,
      createdAt: preservedCreatedAt,
    });
    await rebindSessionEditorLeases(
      pool,
      actor,
      previousSessionId,
      req.sessionID,
    );
  }

  function sessionGuardFor(req: Request, res: Response): ApiKeySessionGuard {
    return {
      expectedCredentialVersion: Number(res.locals.credentialVersion ?? 0),
      expectedSessionVersion: Number(res.locals.sessionVersion ?? 0),
      currentSessionId: req.sessionID,
      idleTimeoutMs: sessionIdleTimeoutMs,
      maxAgeMs: sessionMaxAgeMs,
    };
  }

  function writeCredentialGuardFor(
    req: Request,
    res: Response,
  ): WriteCredentialGuard {
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    if (apiKey) {
      return {
        mode: "api_key",
        apiKeyId: apiKey.id,
        needScope: "write",
        rootItemId: apiKey.rootItemId,
      };
    }
    return {
      mode: "session",
      ...sessionGuardFor(req, res),
    };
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

  api.get("/auth-config", (_req, res) => {
    res.json({ registration });
  });

  api.use(
    session({
      name,
      secret: z.string().min(32).parse(secret),
      store: new SessionStore({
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
        maxAge: sessionMaxAgeMs,
      },
    }),
  );

  api.post(
    "/login",
    csrfGuard,
    jsonBody,
    rateLimit({
      windowMs: 60_000,
      limit: 60,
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
      const reservation = await reserveAuthAttempt(req, res, username);
      let auth: Awaited<ReturnType<typeof login>>;
      let valid = false;
      try {
        auth = await login(pool, username, password);
        valid = Boolean(
          auth &&
          (await isCurrentCredentialVersion(
            pool,
            auth.accountId,
            auth.credentialVersion,
            auth.sessionVersion,
          )),
        );
      } catch (err) {
        await completeLoginAttempt(pool, reservation, "aborted");
        throw err;
      }
      if (!valid || !auth) {
        await completeLoginAttempt(pool, reservation, "failed");
        throw new Fault(401, "invalid_login");
      }
      await completeLoginAttempt(pool, reservation, "success");
      await establishSession(req, {
        accountId: auth.accountId,
        credentialVersion: auth.credentialVersion,
        sessionVersion: auth.sessionVersion,
        captureAttempt,
      });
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
      const { username, password, captureAttempt, inviteCode } = z
        .strictObject({
          username: z.string(),
          password: z.string(),
          captureAttempt: uuid.optional(),
          inviteCode: z.string().max(512).optional(),
        })
        .parse(req.body);
      requireThat(registration !== "off", 403, "registration_closed");
      if (registration === "invite") {
        const reservation = await reserveAuthAttempt(req, res, "", "invite");
        if (!signupCode || !verifySignupCode(signupCode, inviteCode)) {
          await completeLoginAttempt(pool, reservation, "failed");
          throw new Fault(403, "invalid_invite_code");
        }
        await completeLoginAttempt(pool, reservation, "success");
      }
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
      await establishSession(req, {
        accountId,
        credentialVersion: 0,
        sessionVersion: 0,
        captureAttempt,
      });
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
      limit: 60,
      skipSuccessfulRequests: true,
      message: { code: "rate_limited" },
    }),
    async (req, res) => {
      const { requestId, code, password, revokeApiKeys } = z
        .strictObject({
          requestId: z.string(),
          code: z.string(),
          password: z.string(),
          revokeApiKeys: z.boolean().optional(),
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
        { revokeApiKeys },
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
        ? await authenticateApiKey(pool, match[1], clientIp(req))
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

    const nowMs = Date.now();
    const lastSeenMs = req.session.lastSeenAt
      ? Date.parse(req.session.lastSeenAt)
      : undefined;
    if (
      isSessionLifetimeExpired(req.session, nowMs, {
        idleTimeoutMs: sessionIdleTimeoutMs,
        maxAgeMs: sessionMaxAgeMs,
      })
    ) {
      // Remove the stale server-side session without emitting a cookie-clearing
      // header that could erase a concurrently rotated or newly signed-in cookie.
      await new Promise<void>((ok) => req.session.destroy(() => ok()));
      throw new Fault(401, "unauthenticated");
    }

    const expectedVersion = req.session.credentialVersion ?? 0;
    const expectedSessionVersion = req.session.sessionVersion ?? 0;
    if (
      !(await isCurrentCredentialVersion(
        pool,
        actor,
        expectedVersion,
        expectedSessionVersion,
      ))
    ) {
      await new Promise<void>((ok) => req.session.destroy(() => ok()));
      throw new Fault(401, "unauthenticated");
    }
    if (req.method !== "GET" || req.get("X-Expected-Account-Id"))
      requireThat(
        actor === req.get("X-Expected-Account-Id"),
        403,
        "wrong_account",
      );

    const ip = clientIp(req);
    if (
      !req.session.createdAt ||
      lastSeenMs === undefined ||
      Number.isNaN(lastSeenMs) ||
      nowMs - lastSeenMs >= sessionTouchIntervalMs ||
      req.session.ip !== ip
    ) {
      // Persist routine session metadata directly via conditional UPDATE
      // without mutating req.session in memory, so express-session never emits
      // a late Set-Cookie header that could overwrite a concurrent rotation.
      const nowIso = new Date(nowMs).toISOString();
      const effectiveCreatedAt =
        resolveSessionCreatedAt(req.session, nowMs, sessionMaxAgeMs) ?? nowIso;
      const cappedExpireMs = cappedSessionExpireMs(req.session, nowMs);
      await touchAccountSession(pool, {
        sid: req.sessionID,
        accountId: actor,
        createdAt: effectiveCreatedAt,
        lastSeenAt: nowIso,
        ip,
        userAgent:
          sanitizeUserAgent(req.get("user-agent")) ?? req.session.userAgent,
        expireMs: cappedExpireMs,
      });
    }

    res.locals.actor = actor;
    res.locals.authMode = "session";
    res.locals.credentialVersion = expectedVersion;
    res.locals.sessionVersion = expectedSessionVersion;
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
  function sessionEditorId(req: Request, res: Response): string | undefined {
    if (res.locals.authMode !== "session") return undefined;
    const raw = req.get("X-Editor-Id");
    if (!raw) return undefined;
    return uuid.parse(raw);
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
    const sid = req.sessionID;
    await releaseSessionEditorLeases(pool, res.locals.actor, sid);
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
        ? {
            authMode: "api_key" as const,
            scope: apiKey.scope,
            rootItemId: apiKey.rootItemId,
          }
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

  api.post("/account/password", async (req, res) => {
    requireSession(res);
    const { currentPassword, newPassword, revokeApiKeys } = z
      .strictObject({
        currentPassword: z.string().max(1024),
        newPassword: z.string(),
        revokeApiKeys: z.boolean().optional(),
      })
      .parse(req.body);
    const parsedNew = newPasswordSchema.safeParse(newPassword);
    requireThat(parsedNew.success, 422, "invalid_password");
    const guard = sessionGuardFor(req, res);
    await verifyCurrentSessionPassword(
      req,
      res,
      res.locals.actor,
      guard,
      currentPassword,
    );
    const result = await changeAccountPassword(
      pool,
      res.locals.actor,
      guard.expectedCredentialVersion,
      () => hash(parsedNew.data),
      {
        expectedSessionVersion: guard.expectedSessionVersion,
        currentSessionId: guard.currentSessionId,
        revokeApiKeys,
        idleTimeoutMs: sessionIdleTimeoutMs,
        maxAgeMs: sessionMaxAgeMs,
      },
    );
    await rotateCurrentSession(
      req,
      res.locals.actor,
      result.credentialVersion,
      result.sessionVersion,
      true,
    );
    res.json({
      ok: true,
      revokedSessions: result.revokedSessions,
      revokedApiKeys: result.revokedApiKeys,
    });
  });

  api.get("/sessions", async (req, res) => {
    requireSession(res);
    res.json(
      await listAccountSessions(
        pool,
        res.locals.actor,
        req.sessionID,
        sessionIdleTimeoutMs,
        sessionMaxAgeMs,
      ),
    );
  });

  api.post("/sessions/revoke-others", async (req, res) => {
    requireSession(res);
    const guard = sessionGuardFor(req, res);
    const result = await revokeOtherAccountSessions(
      pool,
      res.locals.actor,
      req.sessionID,
      guard.expectedCredentialVersion,
      sessionIdleTimeoutMs,
      {
        expectedSessionVersion: guard.expectedSessionVersion,
        maxAgeMs: sessionMaxAgeMs,
      },
    );
    await rotateCurrentSession(
      req,
      res.locals.actor,
      result.credentialVersion,
      result.sessionVersion,
      false,
    );
    res.json({ ok: true, revokedCount: result.revokedCount });
  });

  api.delete("/sessions/:sessionKey", async (req, res) => {
    requireSession(res);
    const guard = sessionGuardFor(req, res);
    const sessionKey = z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .parse(req.params.sessionKey);
    res.json({
      ok: true,
      ...(await revokeAccountSession(
        pool,
        res.locals.actor,
        req.sessionID,
        sessionKey,
        sessionIdleTimeoutMs,
        guard.expectedCredentialVersion,
        guard.expectedSessionVersion,
        sessionMaxAgeMs,
      )),
    });
  });

  api.get("/api-keys", async (_req, res) => {
    requireSession(res);
    res.json(await listApiKeys(pool, res.locals.actor));
  });

  api.get("/api-keys/operations/:operationId", async (req, res) => {
    requireSession(res);
    const operationId = uuid.parse(req.params.operationId);
    res.json(
      await getApiKeyOperationStatus(pool, res.locals.actor, operationId),
    );
  });

  api.post("/api-keys/operations/:operationId", async (req, res) => {
    requireSession(res);
    const operationId = uuid.parse(req.params.operationId);
    const { kind, targetKeyId } = z
      .strictObject({
        kind: z.enum(["create", "rotate", "revoke", "revoke_all"]),
        targetKeyId: uuid.nullable().optional(),
      })
      .parse(req.body ?? {});
    const guard = sessionGuardFor(req, res);
    res.json(
      await reconcileApiKeyOperation(pool, {
        accountId: res.locals.actor,
        operationId,
        kind,
        targetKeyId: targetKeyId ?? null,
        sessionGuard: guard,
      }),
    );
  });

  api.post("/api-keys", async (req, res) => {
    requireSession(res);
    const {
      name: keyName,
      scope,
      allWorkspaces,
      workspaceIds,
      rootItemId,
      expiresInDays,
      currentPassword,
      operationId,
    } = z
      .strictObject({
        name: z.string(),
        scope: apiKeyScopeSchema,
        allWorkspaces: z.boolean(),
        workspaceIds: z.array(uuid).max(100).optional(),
        rootItemId: uuid.nullable().optional(),
        expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
        currentPassword: z.string().max(1024),
        operationId: uuid.optional(),
      })
      .parse(req.body);
    const parsedName = apiKeyNameSchema.safeParse(keyName);
    requireThat(parsedName.success, 422, "invalid_name");
    let opClaim: { operationId: string; executionId: string } | undefined;
    if (operationId) {
      const started = await beginApiKeyOperation(pool, {
        accountId: res.locals.actor,
        operationId,
        kind: "create",
      });
      if (!started.alreadyCommitted) {
        opClaim = { operationId, executionId: started.executionId };
      }
    }
    try {
      const guard = sessionGuardFor(req, res);
      await verifyCurrentSessionPassword(
        req,
        res,
        res.locals.actor,
        guard,
        currentPassword,
      );
      const expiresAt = expiresInDays
        ? new Date(Date.now() + expiresInDays * 86400000).toISOString()
        : null;
      const created = await createApiKey(
        pool,
        res.locals.actor,
        {
          name: parsedName.data,
          scope,
          allWorkspaces,
          workspaceIds,
          rootItemId: rootItemId ?? null,
          expiresAt,
          operation: opClaim,
        },
        guard,
      );
      res.status(201).json(created);
    } catch (err) {
      await abortApiKeyOperation(pool, res.locals.actor, opClaim);
      throw err;
    }
  });

  api.post("/api-keys/revoke-all", async (req, res) => {
    requireSession(res);
    const { operationId } = z
      .strictObject({ operationId: uuid.optional() })
      .parse(req.body ?? {});
    let opClaim: { operationId: string; executionId: string } | undefined;
    if (operationId) {
      const started = await beginApiKeyOperation(pool, {
        accountId: res.locals.actor,
        operationId,
        kind: "revoke_all",
      });
      if (started.alreadyCommitted && started.kind === "revoke_all") {
        res.json({
          ok: true,
          revokedCount: started.revokedCount,
          replayed: true,
        });
        return;
      }
      if (!started.alreadyCommitted) {
        opClaim = { operationId, executionId: started.executionId };
      }
    }
    try {
      const guard = sessionGuardFor(req, res);
      res.json({
        ok: true,
        ...(await revokeAllApiKeys(pool, res.locals.actor, guard, opClaim)),
      });
    } catch (err) {
      await abortApiKeyOperation(pool, res.locals.actor, opClaim);
      throw err;
    }
  });

  api.post("/api-keys/:keyId/rotate", async (req, res) => {
    requireSession(res);
    const parsedKeyId = uuid.safeParse(req.params.keyId);
    requireThat(parsedKeyId.success);
    const targetKeyId = parsedKeyId.data;
    const {
      currentPassword,
      expiresInDays,
      expectedScope,
      expectedAllWorkspaces,
      expectedWorkspaceIds,
      expectedRootItemId,
      operationId,
    } = z
      .strictObject({
        currentPassword: z.string().max(1024),
        expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
        expectedScope: apiKeyScopeSchema.optional(),
        expectedAllWorkspaces: z.boolean().optional(),
        expectedWorkspaceIds: z.array(uuid).max(100).optional(),
        expectedRootItemId: uuid.nullable().optional(),
        operationId: uuid.optional(),
      })
      .parse(req.body);
    let opClaim: { operationId: string; executionId: string } | undefined;
    if (operationId) {
      const started = await beginApiKeyOperation(pool, {
        accountId: res.locals.actor,
        operationId,
        kind: "rotate",
        targetKeyId,
      });
      if (!started.alreadyCommitted) {
        opClaim = { operationId, executionId: started.executionId };
      }
    }
    try {
      const guard = sessionGuardFor(req, res);
      await verifyCurrentSessionPassword(
        req,
        res,
        res.locals.actor,
        guard,
        currentPassword,
      );
      const expiresAt =
        expiresInDays === undefined
          ? undefined
          : expiresInDays === null
            ? null
            : new Date(Date.now() + expiresInDays * 86400000).toISOString();
      const rotated = await rotateApiKey(pool, res.locals.actor, targetKeyId, {
        expiresAt,
        sessionGuard: guard,
        expectedScope,
        expectedAllWorkspaces,
        expectedWorkspaceIds,
        expectedRootItemId,
        operation: opClaim,
      });
      res.status(201).json(rotated);
    } catch (err) {
      await abortApiKeyOperation(pool, res.locals.actor, opClaim);
      throw err;
    }
  });

  api.delete("/api-keys/:keyId", async (req, res) => {
    requireSession(res);
    const parsedKeyId = uuid.safeParse(req.params.keyId);
    requireThat(parsedKeyId.success);
    const targetKeyId = parsedKeyId.data;
    const operationId =
      typeof req.query.operationId === "string"
        ? uuid.parse(req.query.operationId)
        : undefined;
    let opClaim: { operationId: string; executionId: string } | undefined;
    if (operationId) {
      const started = await beginApiKeyOperation(pool, {
        accountId: res.locals.actor,
        operationId,
        kind: "revoke",
        targetKeyId,
      });
      if (started.alreadyCommitted && started.kind === "revoke") {
        res.json({ ok: true, revoked: started.revoked });
        return;
      }
      if (!started.alreadyCommitted) {
        opClaim = { operationId, executionId: started.executionId };
      }
    }
    try {
      const guard = sessionGuardFor(req, res);
      res.json({
        ok: true,
        ...(await revokeApiKey(
          pool,
          res.locals.actor,
          targetKeyId,
          guard,
          opClaim,
        )),
      });
    } catch (err) {
      await abortApiKeyOperation(pool, res.locals.actor, opClaim);
      throw err;
    }
  });

  api.post("/workspaces", async (req, res) => {
    requireSession(res);
    const { id, name: wsName } = z
      .strictObject({ id: uuid, name: z.string().trim().min(1).max(100) })
      .parse(req.body);
    const credGuard = writeCredentialGuardFor(req, res);
    res.json(
      await transaction(pool, (db) =>
        withLiveWriteCredential(
          db,
          res.locals.actor,
          undefined,
          credGuard,
          () => createSpace(db, res.locals.actor, id, wsName),
        ),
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
    const credGuard = writeCredentialGuardFor(req, res);
    const w = String(req.params.w);
    res.json(
      await transaction(pool, (db) =>
        membership(
          db,
          res.locals.actor,
          w,
          String(req.params.member),
          role,
          (txDb, run) =>
            withLiveWriteCredential(txDb, res.locals.actor, w, credGuard, run),
        ),
      ),
    );
  };
  api.put(W + "/members/:member", member);
  api.delete(W + "/members/:member", member);
  api.use(W + "/editor-lease", (_req, res, next) => {
    requireSession(res);
    next();
  });
  api.get(W + "/editor-lease", async (req, res) => {
    requireSession(res);
    const { editorId } = z
      .strictObject({ editorId: uuid.optional() })
      .parse(req.query);
    res.json(
      await getEditorLease(
        pool,
        res.locals.actor,
        String(req.params.w),
        editorId,
      ),
    );
  });
  api.post(W + "/editor-lease", async (req, res) => {
    requireSession(res);
    const input = editorLeaseClaimSchema.parse(req.body);
    const credGuard = writeCredentialGuardFor(req, res);
    res.json(
      await claimEditorLease(
        pool,
        res.locals.actor,
        String(req.params.w),
        input,
        credGuard,
      ),
    );
  });
  api.post(W + "/editor-lease/release", async (req, res) => {
    requireSession(res);
    const input = editorLeaseReleaseSchema.parse(req.body);
    const credGuard = writeCredentialGuardFor(req, res);
    res.json(
      await releaseEditorLease(
        pool,
        res.locals.actor,
        String(req.params.w),
        input,
        credGuard,
      ),
    );
  });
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
          apiKey?.rootItemId,
        );
        const role = apiKey
          ? effectiveKeyRole(space.role, apiKey.scope)
          : space.role;
        const scopeTag = apiKey?.rootItemId ? `:s:${apiKey.rootItemId}` : "";
        const etag = `"w:${w}:r:${space.revision}:${role}${scopeTag}${rootItem ? ":" + rootItem.id : ""}"`;
        if (matchesIfNoneMatch(ifNoneMatch, etag))
          return { etag, notModified: true as const };
        const data = await snapshotFor(db, space, rootItem, apiKey?.rootItemId);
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

  api.get(W + "/archived", async (req, res) => {
    const w = String(req.params.w);
    requireWorkspaceKeyAccess(res, w, "editor");
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    res.json(
      await transaction(
        pool,
        (db) => archivedSnapshot(db, res.locals.actor, w, apiKey?.rootItemId),
        true,
      ),
    );
  });

  api.get(I, async (req, res) => {
    const { includeArchived } = z
      .strictObject({
        includeArchived: z.enum(["true", "false", "1", "0"]).optional(),
      })
      .parse(req.query);
    const wantArchived = includeArchived === "true" || includeArchived === "1";
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    res.json(
      await read(req, res, wantArchived ? "editor" : "viewer", (db, w, id) =>
        wantArchived
          ? detail(db, w, id, {
              rootItemId: apiKey?.rootItemId,
              includeArchived: true,
            })
          : detail(db, w, id, { rootItemId: apiKey?.rootItemId }),
      ),
    );
  });

  api.get(I + "/history", async (req, res) => {
    const { beforeVersion } = z
      .strictObject({ beforeVersion: version.optional() })
      .parse(req.query);
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    res.json(
      await read(req, res, "editor", (db, w, id) =>
        history(
          db,
          w,
          id,
          beforeVersion ?? null,
          undefined,
          apiKey?.rootItemId,
        ),
      ),
    );
  });

  api.get(I + "/history/:version", async (req, res) => {
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    res.json(
      await read(req, res, "editor", (db, w, id) =>
        history(
          db,
          w,
          id,
          null,
          version.parse(req.params.version),
          apiKey?.rootItemId,
        ),
      ),
    );
  });

  api.get(W + "/receipts/:mutation", async (req, res) => {
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    const result = await read(req, res, "editor", async (db, w) => {
      const saved = (
        await db.query(
          "SELECT result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
          [w, res.locals.actor, req.params.mutation],
        )
      ).rows[0]?.result as (Ack | BatchAck) | undefined;
      if (!saved) return undefined;
      await assertReceiptInSubtree(
        db,
        w,
        saved,
        apiKey?.rootItemId,
        "unavailable",
      );
      return saved;
    });
    requireThat(result);
    res.json(result);
  });

  api.post(W + "/commands", async (req, res) => {
    const w = String(req.params.w);
    requireWorkspaceKeyAccess(res, w, "editor");
    const command = commandSchema.parse(req.body);
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    const credGuard = writeCredentialGuardFor(req, res);
    const editorId = sessionEditorId(req, res);
    res.locals.mutation = command.mutationId;
    res.json(
      await mutate(
        pool,
        res.locals.actor,
        w,
        command,
        undefined,
        apiKey?.id,
        apiKey?.rootItemId,
        credGuard,
        editorId,
      ),
    );
  });

  api.post(W + "/commands/batch", async (req, res) => {
    const w = String(req.params.w);
    requireWorkspaceKeyAccess(res, w, "editor");
    const parsedBatch = batchCommandSchema.safeParse(req.body);
    if (!parsedBatch.success) {
      const dupIssue = parsedBatch.error.issues.find(
        (i) => i.message === "duplicate_mutation",
      );
      const issue = dupIssue ?? parsedBatch.error.issues[0];
      const code = dupIssue ? "duplicate_mutation" : "invalid_request";
      const rawCommands = Array.isArray(req.body?.commands)
        ? (req.body.commands as unknown[])
        : undefined;
      const commandIndex =
        issue?.path[0] === "commands" && typeof issue.path[1] === "number"
          ? issue.path[1]
          : undefined;
      const rawCmd =
        commandIndex !== undefined && rawCommands
          ? rawCommands[commandIndex]
          : undefined;
      const rawMut =
        rawCmd && typeof rawCmd === "object" && "mutationId" in rawCmd
          ? uuid.safeParse((rawCmd as { mutationId?: unknown }).mutationId)
          : undefined;
      throw new Fault(422, code, {
        ...(commandIndex !== undefined ? { commandIndex } : {}),
        ...(rawMut?.success ? { mutationId: rawMut.data } : {}),
      });
    }
    const batch = parsedBatch.data;
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    const credGuard = writeCredentialGuardFor(req, res);
    const editorId = sessionEditorId(req, res);
    res.locals.mutation = batch.batchId;
    res.json(
      await mutateBatch(pool, res.locals.actor, w, batch, {
        apiKeyId: apiKey?.id,
        rootItemId: apiKey?.rootItemId,
        credentialGuard: credGuard,
        editorId,
      }),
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
      const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
      await read(req, res, "editor", async (db, w) => {
        if (apiKey?.rootItemId) await active(db, w, apiKey.rootItemId);
      });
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
        const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
        const editorId = sessionEditorId(req, res);
        requireThat(
          (baseVersion === "0") === (parentId !== undefined),
          422,
          "invalid_parent",
        );
        const prior = await read(req, res, "editor", async (db) => {
          const row = (
            await db.query<{ result: Ack }>(
              "SELECT result FROM mutation_receipts WHERE workspace_id=$1 AND actor_id=$2 AND mutation_id=$3",
              [w, res.locals.actor, mutationId],
            )
          ).rows[0];
          if (row) {
            await assertReceiptInSubtree(
              db,
              w,
              row.result,
              apiKey?.rootItemId,
              "forbid",
            );
            return row;
          }
          await assertActiveEditorLease(
            db,
            res.locals.actor,
            w,
            editorId,
            false,
          );
          if (apiKey?.rootItemId) {
            if (baseVersion === "0") {
              requireThat(
                parentId !== undefined && parentId !== "root",
                403,
                "insufficient_scope",
              );
              await assertInSubtree(db, w, parentId, apiKey.rootItemId, false);
            } else {
              await assertInSubtree(db, w, itemId, apiKey.rootItemId, false);
            }
          }
          if (baseVersion !== "0") await active(db, w, itemId);
          if (parentId && parentId !== "root") await active(db, w, parentId);
          return undefined;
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
        const credGuard = writeCredentialGuardFor(req, res);
        const result = await mutate(
          pool,
          res.locals.actor,
          w,
          command,
          key,
          apiKey?.id,
          apiKey?.rootItemId,
          credGuard,
          editorId,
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
    const apiKey = res.locals.apiKey as AuthenticatedApiKey | undefined;
    const f = (await read(req, res, "viewer", (db, w, id) =>
      fileForDownload(db, w, id, String(req.params.file), apiKey?.rootItemId),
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
    routes(api, pool, storage, wake, writeCredentialGuardFor);
    guestRoutes(api, pool, storage, limit, wake, writeCredentialGuardFor);
  }
  app.use("/api", () => {
    throw new Fault(404, "unavailable");
  });
  function publicOrigin(req: Request) {
    const host = req.get("host");
    const https = Boolean(
      secure ||
      (privateHost && host && isTailscaleHostHeader(host, privateHost)),
    );
    return safeOriginFromHost(host, https);
  }
  app.get("/docs/skill.md", (req, res) => {
    res
      .type("text/markdown; charset=utf-8")
      .set("Cache-Control", "no-cache")
      .set("X-Content-Type-Options", "nosniff")
      .vary("Host")
      .send(buildAgentSkillMarkdown(publicOrigin(req)));
  });
  app.get("/llms.txt", (req, res) => {
    res
      .type("text/plain; charset=utf-8")
      .set("Cache-Control", "no-cache")
      .set("X-Content-Type-Options", "nosniff")
      .vary("Host")
      .send(buildLlmsTxt(publicOrigin(req)));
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
    else if (err instanceof z.ZodError)
      e = new Fault(
        422,
        err.issues.some((i) => i.message === "duplicate_mutation")
          ? "duplicate_mutation"
          : "invalid_request",
      );
    else if (err.type === "entity.parse.failed")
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
