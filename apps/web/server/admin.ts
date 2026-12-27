import { z } from "zod";
import { provision } from "@cms/core";
import {
  hash,
  install,
  poolFor,
  validateDatabaseTargetForEnv,
} from "./config.ts";
import { storage } from "./files.ts";

const { databaseUrl, databaseTarget } = validateDatabaseTargetForEnv(
  process.env,
  { allowLocalFlag: true },
);
const pool = poolFor(databaseUrl);
try {
  const command = process.argv[2];
  if (command === "migrate") {
    await install(pool);
    console.log(`Database ready (${databaseTarget})`);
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
  } else throw Error("Expected migrate, account or cleanup");
} finally {
  await pool.end();
}
