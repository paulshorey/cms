import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { type DB, requireThat, access } from "./db.ts";
import {
  assertLiveWriteCredential,
  type WriteCredentialGuard,
} from "./api-keys.ts";
import { allowDownload, type Guard } from "./export.ts";
import {
  check,
  describe,
  sourceInfoSchema,
  validateForest,
  type Description,
  type Forest,
  type ExportScope,
  type Plan,
  type Receipt,
  type TransferStatus,
} from "./portable.ts";

export type StagedFile = { key: string; digest: string };
export type SourceDocument = {
  forest: Forest;
  files: Record<string, StagedFile>;
  description: Description;
};
// Adapter boundary for ZIP uploads and future signed-in device imports. Only the server
// can supply privately staged keys. Revalidate raw content regardless of its origin.
export function prepareSource(
  input: unknown,
  files: Record<string, StagedFile>,
  info: Pick<Description, "scope" | "exclusions" | "exportedAt">,
): SourceDocument {
  const forest = validateForest(input),
    keys = new Set<string>();
  check(sourceInfoSchema.safeParse(info).success, "invalid_description");
  for (const section of forest)
    for (const node of section.nodes)
      for (const file of node.attachments) {
        const staged = files[file.ref];
        check(
          staged &&
            !keys.has(staged.key) &&
            /^[0-9a-f]{64}$/.test(staged.digest),
          "staging_incomplete",
        );
        keys.add(staged.key);
      }
  check(Object.keys(files).length === keys.size, "staging_incomplete");
  return { forest, files, description: describe(forest, info) };
}
export type Artifact = {
  guard: Guard[];
  key: string;
  size: number;
  description: Description;
};
export type DeviceRequest = {
  claim: string;
  hashes: Record<string, string>;
};
type BaseJob = {
  guest: boolean;
  request_hash: string;
  actor: string;
  id: string;
  status: TransferStatus["status"];
  expires_at: string;
  worker: string;
  live: boolean;
  digest: string;
  problem?: TransferStatus["problem"];
  plan?: Plan;
};
export type Job = BaseJob &
  (
    | { kind: "export"; request: ExportScope; document: Artifact }
    | {
        kind: "import";
        request: {
          key: string;
          device?: DeviceRequest;
          target?: TransferStatus["target"];
        };
        document: SourceDocument;
      }
  );
export type JobKey = Pick<Job, "actor" | "id">;
export async function getJob(db: DB, { actor, id }: JobKey, lock = false) {
  const job = (
    await db.query<Job>(
      "SELECT *,expires_at>clock_timestamp() live FROM transfer_jobs WHERE actor=$1 AND id=$2" +
        (lock ? " FOR UPDATE" : ""),
      [actor, id],
    )
  ).rows[0];
  requireThat(job);
  return job;
}
export async function canRegister(
  db: DB,
  { actor, id }: JobKey,
  kind: Job["kind"],
  requestHash: string,
  credentialGuard?: WriteCredentialGuard,
) {
  await db.query("SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE", [
    actor,
  ]);
  await assertLiveWriteCredential(db, actor, undefined, credentialGuard);
  const prior = (
    await db.query(
      "SELECT kind,request_hash FROM transfer_jobs WHERE actor=$1 AND id=$2",
      [actor, id],
    )
  ).rows[0];
  if (prior) {
    requireThat(
      prior.kind === kind && prior.request_hash === requestHash,
      409,
      "job_reused",
    );
    return false;
  }

  const active = await db.query(
    `SELECT 1 FROM transfer_jobs WHERE actor=$1 AND status IN ('queued','working','ready') AND expires_at>now()`,
    [actor],
  );
  requireThat(active.rows.length < 6, 429, "transfer_quota");
  return true;
}
export async function register(
  db: DB,
  key: JobKey,
  input:
    | {
        kind: "import";
        key: string;
        digest: string;
        target?: TransferStatus["target"];
      }
    | { kind: "export"; scope: ExportScope; digest: string },
  credentialGuard?: WriteCredentialGuard,
) {
  const { actor, id } = key;
  // Byte equality detects repeated restores across jobs. A retry of the same
  // job must also match the destination supplied with those bytes.
  const requestHash =
    input.kind === "export"
      ? input.digest
      : createHash("sha256")
          .update(
            JSON.stringify([
              input.digest,
              input.target?.workspace ?? null,
              input.target?.parent ?? null,
            ]),
          )
          .digest("hex");
  if (!(await canRegister(db, key, input.kind, requestHash, credentialGuard)))
    return false;
  if (input.kind === "import" && input.target)
    await access(db, actor, input.target.workspace, "editor");
  await db.query(
    "INSERT INTO transfer_jobs(actor,id,kind,status,request,digest,request_hash) VALUES($1,$2,$3,'queued',$4,$5,$6)",
    [
      actor,
      id,
      input.kind,
      input.kind === "export"
        ? input.scope
        : { key: input.key, target: input.target },
      input.digest,
      requestHash,
    ],
  );
  if (input.kind === "import")
    await db.query(
      "INSERT INTO transfer_objects(object_key,actor,job) VALUES($1,$2,$3)",
      [input.key, actor, id],
    );
  return true;
}
export async function claim(db: DB) {
  const result = await db.query<Job>(`WITH candidate AS (
 SELECT actor,id FROM transfer_jobs WHERE expires_at>now() AND (status='queued' OR (status='working' AND lease_until<now()))
 AND attempts<3 ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
 UPDATE transfer_jobs t SET status='working', worker=gen_random_uuid(),lease_until=now()+interval '2 minutes',attempts=attempts+1
 FROM candidate c WHERE t.actor=c.actor AND t.id=c.id RETURNING t.*,true live`);
  return result.rows[0] as Job | undefined;
}
export async function renew(pool: pg.Pool, j: Job) {
  return pool.query(
    "UPDATE transfer_jobs SET lease_until=now()+interval '2 minutes' WHERE actor=$1 AND id=$2 AND worker=$3 AND status='working' AND expires_at>now()",
    [j.actor, j.id, j.worker],
  );
}
export async function reserve(db: DB, j: Job) {
  const current = await getJob(db, j, true);
  requireThat(
    current.live && current.status === "working" && current.worker === j.worker,
    409,
    "job_closed",
  );
  const key = "cms/" + randomUUID();
  await db.query(
    "INSERT INTO transfer_objects(object_key,actor,job,worker) VALUES($1,$2,$3,$4)",
    [key, j.actor, j.id, j.worker],
  );
  return key;
}
export async function finish(
  db: DB,
  j: Job,
  document: Artifact | SourceDocument | null,
  problem?: TransferStatus["problem"],
) {
  await db.query(
    `UPDATE transfer_jobs SET status=$4,document=$5,problem=$6,lease_until=NULL
  WHERE actor=$1 AND id=$2 AND worker=$3 AND status='working' AND expires_at>now()`,
    [j.actor, j.id, j.worker, problem ? "failed" : "ready", document, problem],
  );
}
export async function retire(db: DB, key: JobKey) {
  const job = await getJob(db, key, true);
  if (job.status !== "complete")
    await db.query(
      "UPDATE transfer_jobs SET status='closed',document=NULL,plan=NULL,request='{}' WHERE actor=$1 AND id=$2",
      [key.actor, key.id],
    );
}
// Close first, under the same job lock as commit. Only unclaimed keys may be reclaimed.
// A crash after releasing a reservation leaves an ordinary orphan for files:cleanup.
export async function collect(db: DB) {
  await db.query(`UPDATE transfer_jobs SET status='closed',document=NULL,plan=NULL,request='{}'
 WHERE status IN ('queued','working','ready','failed') AND expires_at<=now()`);
  await db.query(`UPDATE transfer_jobs SET status='failed',problem='{"code":"worker_interrupted"}'
 WHERE attempts>=3 AND status='working' AND lease_until<now()`);
  return (
    await db.query<{
      object_key: string;
    }>(`DELETE FROM transfer_objects o USING transfer_jobs t
 WHERE o.actor=t.actor AND o.job=t.id AND (t.status IN ('failed','closed','complete')
 OR (t.status='ready' AND o.worker IS DISTINCT FROM t.worker))
 RETURNING object_key`)
  ).rows;
}
export async function receipts(db: DB, key: JobKey) {
  return (
    await db.query<{ result: Receipt; undone_at: string | null }>(
      `SELECT result,undone_at FROM transfer_receipts WHERE actor=$1 AND job=$2 ORDER BY recorded_at`,
      [key.actor, key.id],
    )
  ).rows.map((r) => ({ ...r.result, undone: !!r.undone_at }));
}
export async function repeated(db: DB, job: Job) {
  return !!(
    await db.query(
      "SELECT 1 FROM transfer_receipts WHERE actor=$1 AND digest=$2 AND job<>$3 LIMIT 1",
      [job.actor, job.digest, job.id],
    )
  ).rowCount;
}
export async function status(db: DB, key: JobKey): Promise<TransferStatus> {
  const j = await getJob(db, key);
  requireThat(!j.guest || j.status === "complete");
  const result: TransferStatus = {
    kind: j.kind,
    id: j.id,
    status: j.live || j.status === "complete" ? j.status : "closed",
    expires: j.expires_at,
    receipts: [],
  };
  if (j.kind === "import") {
    const permissions = new Set(
      (
        await db.query(
          `SELECT id FROM workspaces WHERE owner_id=$1 UNION SELECT workspace_id FROM workspace_members WHERE account_id=$1 AND role='editor'`,
          [key.actor],
        )
      ).rows.map((r) => r.id),
    );
    const all = await receipts(db, key);
    result.receipts = all.filter((r) => permissions.has(r.workspace));
    if (result.status === "ready") {
      result.repeat = await repeated(db, j);
      result.description = j.document.description;
      result.target = j.request.target;
      if (
        j.plan &&
        (j.plan.destination.create ||
          permissions.has(j.plan.destination.workspace))
      )
        result.plan = j.plan;
    }
  } else if (result.status === "ready") {
    await allowDownload(db, j.actor, j.document.guard);
    result.description = j.document.description;
    result.size = j.document.size;
  }
  if (result.status === "failed") result.problem = j.problem;
  return result;
}
export async function download(db: DB, key: JobKey) {
  const job = await getJob(db, key);
  requireThat(
    job.kind === "export" && job.live && job.status === "ready",
    409,
    "job_closed",
  );
  await allowDownload(db, job.actor, job.document.guard);
  return job.document;
}
export async function recent(db: DB, actor: string) {
  return (
    await db.query(
      `SELECT id,kind,status,created_at "createdAt" FROM transfer_jobs WHERE actor=$1
 AND (NOT guest OR status='complete') AND ((status IN ('queued','working','ready','failed') AND expires_at>now()) OR (kind='import' AND status='complete') OR EXISTS
 (SELECT 1 FROM transfer_receipts r WHERE r.actor=$1 AND r.job=transfer_jobs.id)) ORDER BY created_at DESC LIMIT 40`,
      [actor],
    )
  ).rows;
}
