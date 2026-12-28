import { SchemaError, verifySchema } from "@cms/core";
import { application } from "./app.ts";
import { ConfigError, poolFor, validateStartupConfig } from "./config.ts";
import { storage } from "./files.ts";

const env = process.env;
let config: ReturnType<typeof validateStartupConfig>;
try {
  config = validateStartupConfig(env);
} catch (err) {
  console.error(
    JSON.stringify({
      event: "startup_failed",
      reason: "config",
      ...(err instanceof ConfigError && err.target
        ? { target: err.target }
        : {}),
      message: err instanceof Error ? err.message : "Invalid configuration",
    }),
  );
  process.exit(1);
}

const pool = poolFor(config.databaseUrl);
try {
  await verifySchema(pool);
} catch (err) {
  console.error(
    JSON.stringify(
      err instanceof SchemaError
        ? {
            event: "startup_failed",
            reason: "schema",
            target: config.databaseTarget,
            message: err.message,
          }
        : {
            event: "startup_failed",
            reason: "database",
            target: config.databaseTarget,
            kind: err instanceof Error ? err.name : "error",
            code: (err as { code?: string })?.code,
          },
    ),
  );
  await pool.end().catch(() => {});
  process.exit(1);
}

const app = application({
  pool,
  secret: config.sessionSecret,
  storage: storage(),
  secure: config.secure,
  tailscaleHost: config.tailscaleHost,
  trustProxyHops: config.trustProxyHops,
  registration: config.registration,
  signupCode: config.signupCode,
  limit: config.limit,
});
let timer: NodeJS.Timeout | undefined;
if (app.locals.transferWorker) {
  app.locals.transferWorker();
  timer = setInterval(app.locals.transferWorker, 30000).unref();
}
const displayHost = config.host === "0.0.0.0" ? "localhost" : config.host;
const server = app.listen(config.port, config.host, () =>
  console.log(
    `CMS ready on http://${displayHost}:${config.port} (db: ${config.databaseTarget}, storage: ${config.bucket ? `s3:${config.bucket}` : "local"})`,
  ),
);
server.requestTimeout = 180000;
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  app.locals.transferWorker?.stop();
  server.close(async () => {
    try {
      await app.locals.transferWorker?.idle();
      await app.locals.drainPasswordResets?.();
    } finally {
      await pool.end().catch(() => {});
    }
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
