import { application } from "./app.ts";
import { poolFor, serverConfig } from "./config.ts";
import { storage } from "./files.ts";
import { z } from "zod";
const pool = poolFor();
const env = process.env;
const { secure, host, port, tailscaleHost } = serverConfig(env);
const app = application({
  pool,
  secret: env.SESSION_SECRET ?? "",
  storage: storage(),
  secure,
  tailscaleHost,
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
process.on("SIGTERM", () => {
  clearInterval(timer);
  app.locals.transferWorker?.stop();
  server.close(async () => {
    await app.locals.transferWorker?.idle();
    await app.locals.drainPasswordResets?.();
    await pool.end();
  });
});
