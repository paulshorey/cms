import { createHash } from "node:crypto";
import { readFile, writeFile, readdir } from "node:fs/promises";
const paths = [
  "/index.html",
  ...(await readdir("dist/assets")).map((name) => "/assets/" + name),
];
const digest = createHash("sha256");
for (const path of paths) digest.update(await readFile("dist" + path));
const worker = await readFile("server/worker.js", "utf8");
await writeFile(
  "dist/sw.js",
  "const shell='cms-" +
    digest.digest("hex").slice(0, 16) +
    "', paths=" +
    JSON.stringify(paths) +
    ";\n" +
    worker,
);
