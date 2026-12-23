import { createHash } from "node:crypto";
import { z } from "zod";
import { access, Fault, requireThat, type DB } from "./db.ts";
import {
  assertLiveWriteCredential,
  type WriteCredentialGuard,
} from "./api-keys.ts";
import { uuid, version } from "./model.ts";
import { snapshot } from "./read.ts";
import { planTransfer } from "./import.ts";
import {
  canRegister,
  getJob,
  retire,
  receipts,
  type JobKey,
  type StagedFile,
} from "./transfers.ts";
import {
  check,
  describe,
  validateForest,
  guestLimits,
  type GuestProgress,
} from "./portable.ts";

const hash = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");
const envelope = z.strictObject({
  secret: z.string().regex(/^[a-f0-9]{64}$/),
  target: z.strictObject({
    workspace: uuid,
    parent: uuid.nullable(),
    revision: z.union([z.literal("0"), version]),
    shared: z.boolean(),
  }),
  forest: z.unknown(),
  hashes: z.record(
    z.string().regex(/^f\d{1,8}$/),
    z.string().regex(/^[a-f0-9]{64}$/),
  ),
});

export async function guestTarget(db: DB, actor: string, workspace: string) {
  const space = await access(db, actor, workspace, "editor");
  const shared =
    space.role !== "owner" ||
    !!(
      await db.query(
        "SELECT 1 FROM workspace_members WHERE workspace_id=$1 LIMIT 1",
        [workspace],
      )
    ).rowCount;
  return { shared, snapshot: await snapshot(db, actor, workspace) };
}

// The wire digest binds the reviewed tree, file digests and destination to a single intent.
// Stage into an ordinary transfer job with no ZIP object and no worker lease.
export async function beginGuest(
  db: DB,
  key: JobKey,
  bytes: Buffer,
  fileLimit: number,
  credentialGuard?: WriteCredentialGuard,
) {
  const digest = hash(bytes);
  if (!(await canRegister(db, key, "import", digest, credentialGuard))) return;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    check(false, "invalid_request");
  }
  const { secret, target, hashes, forest: input } = envelope.parse(value);
  const forest = validateForest(input);
  const [section] = forest;
  const files = section.nodes.flatMap((n) => n.attachments);
  const description = describe(forest, {
    scope: "workspace",
    exclusions: [],
    exportedAt: new Date().toISOString(),
  });
  check(
    section.revision !== "0" &&
      section.nodes.length > 0 &&
      section.nodes.length <= guestLimits.items &&
      section.nodes.reduce(
        (sum, node) => sum + Buffer.byteLength(node.body),
        0,
      ) <= guestLimits.text &&
      description.summary.links + description.summary.outside <=
        guestLimits.edges &&
      section.roots.every((r) => !r.hiddenByAncestor) &&
      files.length === Object.keys(hashes).length &&
      files.length <= guestLimits.files &&
      description.summary.bytes <= guestLimits.total &&
      files.every((f) => hashes[f.ref]),
    "invalid_capture",
  );
  requireThat(
    files.every((f) => Number(f.byteSize) <= fileLimit),
    413,
    "too_large",
  );
  const { workspace, parent } = target;
  await db.query(
    `INSERT INTO transfer_jobs(actor,id,kind,status,guest,request,digest,request_hash,document)
    VALUES($1,$2,'import','ready',true,$3,$4,$4,$5)`,
    [
      key.actor,
      key.id,
      {
        device: { claim: hash(secret), hashes },
        target: { workspace, parent },
      },
      digest,
      { forest, description, files: {} },
    ],
  );
  const plan = await planTransfer(
    db,
    key,
    [{ source: section.ref, workspace, parent, root: null, keepHidden: true }],
    true,
  );
  requireThat(
    plan.destination.revision === target.revision &&
      plan.destination.shared === target.shared,
    409,
    "destination_changed",
  );
}
export async function guestProgress(
  db: DB,
  key: JobKey,
): Promise<GuestProgress> {
  // Wait for a concurrent commit before reporting an expired attempt closed.
  const job = await getJob(db, key, true);
  requireThat(job.guest && job.kind === "import");
  const digest = job.request_hash;
  if (job.status === "complete") {
    const [result] = await receipts(db, key);
    await access(db, key.actor, result.workspace, "viewer").catch((error) => {
      if (error instanceof Fault && error.status === 404)
        throw new Fault(403, "receipt_unavailable");
      throw error;
    });
    return { digest, status: "complete", receipt: result };
  }
  if (job.status === "ready" && !job.live) await retire(db, key);
  if (job.status !== "ready" || !job.live) return { digest, status: "closed" };
  const { operation, id: planId } = job.plan!;
  const missing = Object.keys(job.request.device!.hashes).filter(
    (ref) => !job.document.files[ref],
  );
  return { digest, status: "ready", missing, operation, planId };
}
// Record an early cancel even when registration is still in flight. Registration
// takes the same actor lock, so it can only observe the closed job on a retry.
export async function cancelGuest(
  db: DB,
  key: JobKey,
  digest: string,
  credentialGuard?: WriteCredentialGuard,
) {
  await db.query("SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE", [
    key.actor,
  ]);
  await assertLiveWriteCredential(db, key.actor, undefined, credentialGuard);
  await db.query(
    `INSERT INTO transfer_jobs(actor,id,kind,status,guest,request,digest,request_hash)
    VALUES($1,$2,'import','closed',true,'{}',$3,$3) ON CONFLICT DO NOTHING`,
    [key.actor, key.id, digest],
  );
  const job = await getJob(db, key, true);
  requireThat(job.guest && job.request_hash === digest, 409, "job_reused");
  await retire(db, key);
  return guestProgress(db, key);
}
export async function expectedFile(
  db: DB,
  key: JobKey,
  ref: string,
  lock = false,
) {
  const job = await getJob(db, key, lock);
  requireThat(
    job.guest && job.kind === "import" && job.status === "ready" && job.live,
    409,
    "job_closed",
  );
  const file = job.document.forest[0].nodes
    .flatMap((n) => n.attachments)
    .find((f) => f.ref === ref);
  requireThat(file);
  return {
    file,
    hash: job.request.device!.hashes[ref],
    present: !!job.document.files[ref],
  };
}
export async function stageGuestFile(
  db: DB,
  key: JobKey,
  ref: string,
  file: StagedFile,
) {
  const expected = await expectedFile(db, key, ref, true);
  check(file.digest === expected.hash, "file_changed");
  if (expected.present) return false;
  await db.query(
    "INSERT INTO transfer_objects(object_key,actor,job) VALUES($1,$2,$3)",
    [file.key, key.actor, key.id],
  );
  await db.query(
    "UPDATE transfer_jobs SET document=jsonb_set(document,ARRAY['files',$3::text],$4::jsonb) WHERE actor=$1 AND id=$2",
    [key.actor, key.id, ref, file],
  );
  return true;
}
