import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mutate, provision } from "@cms/core";
import { install, hash, ownerUsername, poolFor } from "./config.ts";
import { storage } from "./files.ts";
const pool = poolFor();
try {
  const command = process.argv[2];
  if (command === "migrate") {
    await install(pool);
    console.log("Database ready");
  } else if (command === "cleanup") {
    const result = await storage().cleanup(pool);
    console.log(result);
    if (result.failures) process.exitCode = 1;
  } else if (command === "account") {
    const name = z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .parse(process.argv[3]);
    const id = await provision(
      pool,
      name,
      await hash(z.string().min(16).parse(process.env.NEW_PASSWORD)),
    );
    if (!id) throw Error("Account exists");
    console.log("Account ID", id);
  } else if (command === "seed") {
    const url = new URL(process.env.DATABASE_URL!);
    if (
      process.env.RAILWAY_PROJECT_ID ||
      !["localhost", "127.0.0.1", "/tmp"].includes(
        url.searchParams.get("host") ?? url.hostname,
      )
    )
      throw Error("Use local database only");
    await install(pool);
    const owner = ownerUsername();
    const row = (
      await pool.query(
        "SELECT a.id,w.id w FROM accounts a JOIN workspaces w ON w.owner_id=a.id WHERE lower(auth_subject)=lower($1) ORDER BY w.created_at LIMIT 1",
        [owner],
      )
    ).rows[0];
    if (!row) throw Error(`Owner account '${owner}' not found`);
    const { id, w } = row;
    let parentId: string | null = null;
    for (const body of ["Japan trip", "Renew passport", "Take photo"]) {
      const itemId = randomUUID();
      await mutate(pool, id, w, {
        op: "create",
        itemId,
        baseVersion: "0",
        mutationId: randomUUID(),
        data: { body, parentId },
      });
      parentId = itemId;
    }
  } else throw Error("Expected migrate, account, seed or cleanup");
} finally {
  await pool.end();
}
