import { application } from "./app.ts";
import { poolFor } from "./config.ts";
import { storage } from "./files.ts";
import { z } from "zod";
const pool = poolFor();
const env = process.env;
const server = application({
  pool,
  secret: env.SESSION_SECRET ?? "",
  storage: storage(),
  secure: !!env.RAILWAY_PROJECT_ID || env.NODE_ENV === "production",
  limit: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .parse(env.UPLOAD_LIMIT_BYTES),
}).listen(Number(env.PORT ?? 4380), "0.0.0.0", () => console.log("CMS ready"));
server.requestTimeout = 180000;
process.on("SIGTERM", () => server.close(() => void pool.end()));
