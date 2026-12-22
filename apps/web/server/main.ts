import { SchemaError, verifySchema } from "@cms/core";
import { application } from "./app.ts";
import { poolFor, serverConfig } from "./config.ts";
import { storage } from "./files.ts";
import { z } from "zod";
const pool = poolFor();
try {
  await verifySchema(pool);
} catch (err) {
  console.error(
    JSON.stringify(
      err instanceof SchemaError
        ? { event: "startup_failed", reason: "schema", message: err.message }
        : {
            event: "startup_failed",
            kind: err instanceof Error ? err.name : "error",
            code: (err as { code?: string })?.code,
          },
    ),
  );
  await pool.end().catch(() => {});
  process.exit(1);
}
const env = process.env;
const {
  secure,
  host,
  port,
  tailscaleHost,
  trustProxyHops,
  registration,
  signupCode,
} = serverConfig(env);
const app = application({
  pool,
  secret: env.SESSION_SECRET ?? "",
  storage: storage(),
  secure,
  tailscaleHost,
  trustProxyHops,
  registration,
  signupCode,
  limit: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .parse(env.UPLOAD_LIMIT_BYTES),
});
let timer: NodeJS.Timeout | undefined;
if (app.locals.transferWorker) {
  app.locals.transferWorker();
  timer = setInterval(app.locals.transferWorker, 30000).unref();
}
const server = app.listen(port, host, () => console.log("CMS ready"));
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
