import { application } from "./app.ts";
import { poolFor } from "./config.ts";
import { storage } from "./files.ts";
import { z } from "zod";
const pool = poolFor();
const env = process.env;
const host = env.HOST?.trim() || "0.0.0.0";
const app = application({
  pool,
  secret: env.SESSION_SECRET ?? "",
  storage: storage(),
  secure: !!env.RAILWAY_PROJECT_ID || env.NODE_ENV === "production",
  tailscaleHost: env.TAILSCALE_DEV_HOST,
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
const server = app.listen(Number(env.PORT ?? 4380), host, () =>
  console.log("CMS ready"),
);
server.requestTimeout = 180000;
process.on("SIGTERM", () => {
  clearInterval(timer);
  app.locals.transferWorker?.stop();
  server.close(async () => {
    await app.locals.transferWorker?.idle();
    await pool.end();
  });
});
