import { sortMode, type SortMode } from "./order.ts";
import { z } from "zod";
export const uuid = z.uuid().transform((s) => s.toLowerCase());
export const usernameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (s) => s === s.toWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s),
  );
export const newPasswordSchema = z
  .string()
  .min(8)
  .max(1024)
  .refine((s) => s.trim().length > 0 && s === s.toWellFormed());
export const resetCodeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{32}$/);
export const uuidV4 = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
export const apiKeyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (s) => s === s.toWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s),
  );
export const apiKeyScopeSchema = z.enum(["read", "write"]);
export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
export type ApiKeyOperationKind = "create" | "rotate" | "revoke" | "revoke_all";
export type ApiKeyOperationStatus =
  | { status: "unknown" }
  | { status: "cancelled" }
  | {
      status: "pending";
      kind: ApiKeyOperationKind;
      targetKeyId: string | null;
    }
  | {
      status: "committed";
      kind: ApiKeyOperationKind;
      targetKeyId: string | null;
      createdKeyId: string | null;
      revokedCount: number;
    };
export type ApiKeySummary = {
  id: string;
  name: string;
  keyPrefix: string;
  scope: ApiKeyScope;
  allWorkspaces: boolean;
  workspaces: { id: string; name: string }[];
  inaccessibleWorkspaces: number;
  rootItemId: string | null;
  rootItemLabel: string | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
};
export type SessionSummary = {
  id: string;
  current: boolean;
  createdAt: string | null;
  lastSeenAt: string | null;
  expiresAt: string;
  userAgent: string | null;
  ip: string | null;
};
export type RegistrationMode = "open" | "invite" | "off";
export const version = z
  .string()
  .refine(
    (s) => /^[1-9]\d{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n,
  );
export const body = z
  .string()
  .max(250000)
  .refine((s) => !s.includes("\0") && s === s.toWellFormed());
const day = z.iso.date().refine((s) => !s.startsWith("0000"));
export function isCustomTaskStatus(status: string | null | undefined) {
  return !!status && status !== "open" && status !== "done";
}
export const taskStatusSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => {
    // Allow emoji sequences while rejecting invisible or multi-line names.
    const visible = s.replaceAll("\u200d", "");
    return (
      s === s.toWellFormed() &&
      !!visible.trim() &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(visible) &&
      !/^no\s+task$/iu.test(s)
    );
  })
  .transform((s) => {
    const key = s.toLowerCase();
    return isCustomTaskStatus(key) ? s : key;
  });
export const fields = {
  numberValue: z
    .string()
    .regex(/^-?\d{1,200}(\.\d{1,200})?$/)
    .nullable()
    .optional(),
  dateValue: day.nullable().optional(),
  taskStatus: taskStatusSchema.nullable().optional(),
  dueOn: day.nullable().optional(),
};
export type Fields = z.infer<ReturnType<typeof fieldSchema>>;
function fieldSchema() {
  return z.strictObject(fields);
}
const parent = { parentId: uuid.nullable() };
export const base = {
  mutationId: uuid,
  itemId: uuid,
  baseVersion: z.union([z.literal("0"), version]),
};
function action<T extends string, S extends z.ZodType>(op: T, data: S) {
  return z.strictObject({ ...base, op: z.literal(op), data });
}
const reset = z
  .array(z.strictObject({ id: uuid, version }))
  .max(10000)
  .optional();
const placement = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.enum(["manual", "manual-desc"]),
    beforeId: uuid.nullable(),
    afterId: uuid.nullable(),
  }),
  z.strictObject({ mode: sortMode.exclude(["manual", "manual-desc"]) }),
]);
export const commandSchema = z.discriminatedUnion("op", [
  action(
    "create",
    z.strictObject({
      ...parent,
      body: body.optional(),
      ...fields,
      targetId: uuid.optional(),
    }),
  ),
  action("setText", z.strictObject({ body })),
  action("move", z.strictObject({ ...parent, slot: placement.optional() })),
  action("setSort", z.strictObject({ mode: sortMode.nullable(), reset })),
  action("setRootSort", z.strictObject({ mode: sortMode, reset })),
  action(
    "setFields",
    fieldSchema().refine((d) => Object.keys(d).length > 0),
  ),
  action("setLink", z.strictObject({ targetId: uuid, present: z.boolean() })),
  action(
    "resolveLink",
    z.strictObject({ referenceId: uuid, targetId: uuid.nullable() }),
  ),
  action("setArchived", z.strictObject({ archived: z.boolean() })),
  action("restoreText", z.strictObject({ fromVersion: version })),
  action("removeAttachment", z.strictObject({ attachmentId: uuid })),
]);
export type Command = z.infer<typeof commandSchema>;
export const MAX_BATCH_COMMANDS = 250;
export const batchCommandSchema = z
  .strictObject({
    batchId: uuid,
    commands: z.array(commandSchema).min(1).max(MAX_BATCH_COMMANDS),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>([val.batchId]);
    for (const [idx, cmd] of val.commands.entries()) {
      if (seen.has(cmd.mutationId)) {
        ctx.addIssue({
          code: "custom",
          path: ["commands", idx, "mutationId"],
          message: "duplicate_mutation",
        });
      }
      seen.add(cmd.mutationId);
    }
  });
export type BatchCommand = z.infer<typeof batchCommandSchema>;
export type Upload = {
  op: "upload";
  itemId: string;
  mutationId: string;
  baseVersion: string;
  data: {
    parentId?: string | null;
    originalName: string;
    mediaType: string;
    byteSize: string;
    digest: string;
  };
};
export type RequestCommand = Command | Upload;
export type Role = "owner" | "editor" | "viewer";
export type EditorLeaseStatus = {
  workspaceId: string;
  active: boolean;
  owner: boolean;
  epoch: string;
  claimedAt: string | null;
};
export const editorLeaseClaimSchema = z.strictObject({
  editorId: uuid,
  previousEditorId: uuid.optional(),
  force: z.boolean().optional(),
});
export const editorLeaseReleaseSchema = z.strictObject({
  editorId: uuid,
  epoch: version,
});
export type Space = {
  rootSort?: SortMode;
  sortVersion?: string;
  id: string;
  name: string;
  role: Role;
  revision: string;
};
export type Identity = {
  transfers?: boolean;
  guestMerge?: boolean;
  username?: string;
  captureAttempt?: string;
  authMode?: "session" | "api_key";
  scope?: ApiKeyScope;
  rootItemId?: string | null;
  accountId: string;
  workspaces: Space[];
};
export type FileInfo = {
  id: string;
  itemId: string;
  originalName: string;
  mediaType: string;
  byteSize: string;
  createdAt: string;
  createdBy: string;
};
export type Item = {
  unresolved?: string[];
  id: string;
  parentId: string | null;
  version: string;
  sortKey: string;
  sortDate?: string;
  childSort?: SortMode | null;
  createdAt?: string;
  updatedAt?: string;
  sourceCreatedAt?: string | null;
  sourceUpdatedAt?: string | null;
  body: string;
  archived: boolean;
  completedAt: string | null;
} & Required<Fields>;
export type Link = { sourceId: string; targetId: string };
export type Snapshot = Space & {
  // Custom labels only. Absent on subtree snapshots and older local caches.
  taskStatuses?: string[];
  items: Item[];
  links: Link[];
  attachments: FileInfo[];
};
export type Detail = Item & {
  outgoing: string[];
  backlinks: string[];
  attachments: FileInfo[];
};
export type ArchivedItem = Item & {
  canUnarchive: boolean;
  hiddenByAncestor: boolean;
};
export type ArchivedDetail = Detail & {
  canUnarchive: boolean;
  hiddenByAncestor: boolean;
};
export type ArchivedSnapshot = {
  workspaceId: string;
  revision: string;
  items: ArchivedItem[];
  links: Link[];
  attachments: FileInfo[];
};
export type Ack = {
  mutationId: string;
  itemId: string;
  version: string;
  workspaceRevision: string;
  changed: boolean;
  actorId: string;
  recordedAt: string;
  sortKey: string;
  sortDate?: string;
  childSort?: SortMode | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt: string | null;
  attachment?: FileInfo;
};
export type BatchAck = {
  batchId: string;
  workspaceRevision: string;
  changed: boolean;
  results: Ack[];
};
export type HistoryEntry = {
  version: string;
  actorId: string;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  action: string;
  recordedAt: string;
  preview: string;
};
export const emptyFields = {
  numberValue: null,
  dateValue: null,
  taskStatus: null,
  dueOn: null,
  completedAt: null,
};
export function applyFields(item: Item, patch: Fields) {
  const next = { ...item, ...patch };
  if (patch.taskStatus === null) {
    next.dueOn = null;
  }
  if (next.dueOn && !next.taskStatus) next.taskStatus = "open";
  if (next.taskStatus !== "done") next.completedAt = null;
  return next;
}
export function label(
  i: Pick<Item, "body">,
  files: readonly Pick<FileInfo, "originalName">[] = [],
) {
  return (
    i.body.trim().split(/\r?\n/, 1)[0].slice(0, 90) ||
    files[0]?.originalName ||
    "Untitled"
  );
}
export function wouldCycle(
  index: Map<string, Item>,
  id: string,
  parent: string | null,
) {
  const seen = new Set([id]);
  while (parent) {
    if (seen.has(parent)) return true;
    seen.add(parent);
    parent = index.get(parent)?.parentId ?? null;
  }
  return false;
}
export type {
  Selection,
  Destination,
  Preview,
  Plan,
  Summary,
  TreeRow,
  Source,
  Receipt,
  Description,
  TransferStatus,
  ExportScope,
} from "./portable.ts";
