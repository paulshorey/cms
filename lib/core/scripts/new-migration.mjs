import { readdir, writeFile } from "node:fs/promises";

const [label, ...extra] = process.argv.slice(2);
if (!label || extra.length || !/^[a-z][a-z0-9_]*$/.test(label)) {
  throw new Error("Usage: pnpm db:migration:new add_location");
}

const dir = new URL("../migrations/", import.meta.url);
const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
if (
  files.length >= 999 ||
  files.some((f, i) => Number(f.split("_")[0]) !== i + 1)
)
  throw new Error("Check migration numbering before adding another file.");
const name = String(files.length + 1).padStart(3, "0") + "_" + label + ".sql";
await writeFile(new URL(name, dir), "", { flag: "wx" });
console.log("Add forward SQL to lib/core/migrations/" + name);
