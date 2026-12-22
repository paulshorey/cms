// Browser-safe content contract. No archive, persistence or authentication dependencies.
import { z } from "zod";
import { sortDateSchema, sortMode, sortedTree } from "./order.ts";
import { body, fields, uuid, version } from "./model.ts";

export const limits = {
  workspaces: 1,
  nodes: 10000,
  edges: 50000,
  files: 1000,
  entries: 32000,
  archive: 128 * 1024 ** 2,
  expanded: 192 * 1024 ** 2,
  text: 16 * 1024 ** 2,
};
export const attachmentTypes = {
  "image/jpeg": [".jpeg", ".jpg"],
  "image/png": [".png"],
  "image/gif": [".gif"],
  "image/webp": [".webp"],
  "image/avif": [".avif"],
  "application/pdf": [".pdf"],
  "text/plain": [".txt", ".md"],
  "text/csv": [".csv"],
};
export function check(
  ok: unknown,
  reason = "invalid_backup",
  path?: string,
): asserts ok {
  if (!ok) throw new InvalidTransfer(reason, path);
}
export class InvalidTransfer extends Error {
  constructor(
    public reason: string,
    public path?: string,
  ) {
    super(reason);
  }
}
const iso = z.iso
  .datetime()
  .max(35)
  .refine((s) => !s.startsWith("0000") && Number.isFinite(Date.parse(s)));
const name = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => !!s.trim() && !s.includes("\0") && s === s.toWellFormed());
const fileName = z
  .string()
  .min(1)
  .max(240)
  .refine((s) => s === s.toWellFormed() && !/[\\/\p{Cc}]/u.test(s));
const persistedString = (s: string) =>
  s === s.toWellFormed() && !s.includes("\0");
export const spaceRef = z.string().regex(/^w\d{1,8}$/),
  nodeRef = z.string().regex(/^n\d{1,8}$/);
export const attachmentSchema = z
  .strictObject({
    ref: z.string().regex(/^f\d{1,8}$/),
    path: z.string().regex(/^files\/[a-z0-9_-]+\.[a-z0-9]+$/),
    originalName: fileName,
    mediaType: z.enum(
      Object.keys(attachmentTypes) as (keyof typeof attachmentTypes)[],
    ),
    byteSize: version,
    createdAt: iso,
  })
  .refine((file) => {
    const extensions = attachmentTypes[file.mediaType];
    return [file.originalName, file.path].every((name) => {
      const dot = name.lastIndexOf(".");
      return dot > 0 && extensions.includes(name.slice(dot).toLowerCase());
    });
  });
export const metadataSchema = z
  .strictObject({
    ref: nodeRef,
    parent: nodeRef.nullable(),
    order: version,
    archived: z.boolean(),
    ...fields,
    completedAt: iso.nullable(),
    createdAt: iso,
    updatedAt: iso,
    outgoing: z.array(nodeRef),
    unresolved: z.array(z.string().regex(/^x\d{1,8}$/)),
    attachments: z.array(attachmentSchema),
    extensions: z.strictObject({
      sortDate: sortDateSchema.optional(),
      childSort: sortMode.optional(),
    }),
  })
  .required();
export const rootSchema = z.strictObject({
  ref: nodeRef,
  hiddenByAncestor: z.boolean(),
});
export const sectionSchema = z.strictObject({
  ref: spaceRef,
  name,
  revision: z.union([z.literal("0"), version]),
  rootSort: sortMode.optional(),
  roots: z.array(rootSchema),
  nodes: z.array(metadataSchema.extend({ body })).max(limits.nodes),
});
export const forestSchema = z
  .array(sectionSchema)
  .min(1)
  .max(limits.workspaces);
export type Forest = z.infer<typeof forestSchema>;
export type Section = Forest[number];
export type NodeData = Section["nodes"][number];
export type PortableFile = NodeData["attachments"][number];
export const features = [
  "tree",
  "typed-fields",
  "private-files",
  "links",
  "unresolved-references",
] as const;
export const manifestSchema = z.strictObject({
  format: z.literal("outline-portable"),
  version: z.strictObject({ major: z.literal(1), minor: z.literal(0) }),
  requiredFeatures: z.array(z.enum(features)),
  example: z.boolean().optional(),
  exportId: uuid,
  exportedAt: iso,
  scope: z.enum(["branch", "workspace"]),
  workspaces: z
    .array(
      sectionSchema.omit({ nodes: true }).extend({
        directories: z.record(
          nodeRef,
          z.string().max(160).refine(persistedString),
        ),
      }),
    )
    .min(1)
    .max(limits.workspaces),
  counts: z.strictObject({
    workspaces: z.int(),
    items: z.int(),
    files: z.int(),
    internalLinks: z.int(),
    externalReferences: z.int(),
  }),
  exclusions: z.array(z.string().max(300).refine(persistedString)).max(200),
});
export const sourceInfoSchema = manifestSchema.pick({
  scope: true,
  exclusions: true,
  exportedAt: true,
});
export type Manifest = z.infer<typeof manifestSchema>;
export const scopeSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("workspace"), workspace: uuid }),
  z.strictObject({
    scope: z.literal("branch"),
    workspace: uuid,
    item: uuid,
    includeArchived: z.boolean(),
  }),
]);
export const selectionSchema = z.strictObject({
  source: spaceRef,
  root: nodeRef.nullable(),
  keepHidden: z.boolean(),
  workspace: uuid.nullable(),
  parent: uuid.nullable(),
  name: name.optional(),
});
export type Selection = z.infer<typeof selectionSchema>;
export type ExportScope = z.infer<typeof scopeSchema>;
export type Summary = {
  items: number;
  files: number;
  bytes: number;
  archived: number;
  outside: number;
  links: number;
};
export type TreeRow = {
  ref: string;
  label: string;
  depth: number;
  hidden: boolean;
  archived: boolean;
  inherited: boolean;
};
export type Source = {
  ref: string;
  name: string;
  revision: string;
  rows: TreeRow[];
};
export type Destination = {
  workspace: string;
  name: string;
  create: boolean;
  shared: boolean;
  revision: string;
};
export type Preview = {
  selection: Selection;
  path: string[];
  rows: TreeRow[];
  summary: Summary;
  duplicates: number;
};

export type Plan = Preview & {
  id: string;
  operation: string;
  destination: Destination;
  repeat: boolean;
};
export type Receipt = {
  workspace: string;
  operation: string;
  sources: string[];
  revision: string;
  roots: string[];
  summary: Summary;
  undone?: boolean;
};
export type Description = {
  scope: Manifest["scope"];
  exportedAt: string;
  summary: Summary;
  exclusions: string[];
  sources: Source[];
};
export type TransferStatus = {
  id: string;
  kind: "export" | "import";
  status: "queued" | "working" | "ready" | "failed" | "complete" | "closed";
  expires: string;
  target?: { workspace: string; parent: string | null };
  problem?: { code: string; path?: string };
  description?: Description;
  size?: number;
  repeat?: boolean;
  plan?: Plan;
  receipts: Receipt[];
};
export type Entry = {
  node: NodeData;
  depth: number;
  inherited: boolean;
  hidden: boolean;
};
export function labelOf(node: NodeData) {
  return (
    node.body.trim().split(/\r?\n/, 1)[0] ||
    node.attachments[0]?.originalName ||
    node.numberValue ||
    node.dateValue ||
    node.taskStatus ||
    (node.unresolved.length ? "Outside this backup" : "Linked item")
  )
    .slice(0, 90)
    .toWellFormed();
}
export function rows(section: Section): TreeRow[] {
  return walk(section).map(({ node, depth, hidden, inherited }) => ({
    ref: node.ref,
    label: labelOf(node),
    archived: node.archived,
    depth,
    hidden,
    inherited,
  }));
}
export function summarize(forest: Forest): Summary {
  const summary = {
    items: 0,
    files: 0,
    bytes: 0,
    archived: 0,
    outside: 0,
    links: 0,
  };
  for (const s of forest)
    for (const { node, hidden } of walk(s)) {
      summary.items++;
      if (hidden) summary.archived++;
      summary.outside += node.unresolved.length;
      summary.links += node.outgoing.length;
      for (const f of node.attachments) {
        summary.files++;
        summary.bytes += Number(f.byteSize);
      }
    }
  return summary;
}
// Iterative preorder. References can form cycles, but containment cannot.
export function walk(s: Section): Entry[] {
  const children = new Map<string | null, NodeData[]>(),
    seen = new Set<string>();
  for (const n of s.nodes) {
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  for (const list of children.values()) {
    list.sort((a, b) => Number(BigInt(a.order) - BigInt(b.order)));
    for (let i = 1; i < list.length; i++)
      check(list[i - 1].order !== list[i].order, "ambiguous_order");
  }
  const roots = children.get(null) ?? [];
  check(roots.length === s.roots.length, "invalid_roots");
  const stack = roots
    .map((node, i) => {
      check(s.roots[i].ref === node.ref, "invalid_roots");
      return { node, depth: 0, inherited: s.roots[i].hiddenByAncestor };
    })
    .reverse();
  const result: Entry[] = [];
  while (stack.length) {
    const { node, depth, inherited } = stack.pop()!;
    check(!seen.has(node.ref), "invalid_parent");
    seen.add(node.ref);
    const hidden = inherited || node.archived;
    result.push({ node, depth, hidden, inherited });
    const list = children.get(node.ref) ?? [];
    for (let i = list.length - 1; i >= 0; i--)
      stack.push({ node: list[i], depth: depth + 1, inherited: hidden });
  }
  check(seen.size === s.nodes.length, "invalid_parent");
  return result;
}
export function validateForest(input: unknown): Forest {
  const parsed = forestSchema.safeParse(input);
  check(parsed.success, "invalid_fields");
  const forest = parsed.data,
    ids = new Set<string>();
  let edges = 0,
    files = 0,
    bytes = 0,
    items = 0,
    text = 0;
  function claim(ref: string) {
    check(!ids.has(ref), "duplicate_reference");
    ids.add(ref);
  }
  for (const section of forest) {
    claim(section.ref);
    const local = new Set(section.nodes.map((n) => n.ref));
    for (const { node: n } of walk(section)) {
      claim(n.ref);
      items++;
      text += new TextEncoder().encode(n.body).length;
      check(
        (n.taskStatus === "done") === (n.completedAt !== null) &&
          (!n.dueOn || n.taskStatus),
        "invalid_task",
      );
      check(
        n.body.trim() ||
          n.numberValue !== null ||
          n.dateValue ||
          n.taskStatus ||
          n.attachments.length ||
          n.unresolved.length ||
          n.outgoing.length,
        "content_required",
      );
      check(
        new Set(n.outgoing).size === n.outgoing.length &&
          new Set(n.unresolved).size === n.unresolved.length,
        "duplicate_link",
      );
      edges += n.outgoing.length + n.unresolved.length;
      for (const ref of n.outgoing)
        check(local.has(ref) && ref !== n.ref, "invalid_link");
      for (const f of n.attachments) {
        claim(f.ref);
        files++;
        bytes += Number(f.byteSize);
      }
      check(
        items <= limits.nodes &&
          edges <= limits.edges &&
          files <= limits.files &&
          bytes <= limits.expanded &&
          text <= limits.text,
        "backup_limit",
      );
    }
  }
  return forest;
}
// Encode the same visible order in the plain offline index, directories and
// restore preview. Archive flags are retained but do not hide rows here.
export function orderSection(section: Section) {
  const files = new Map(
    section.nodes.map((n) => [n.ref, n.attachments[0]?.originalName]),
  );
  const items = section.nodes.map((n) => ({
    ...n,
    id: n.ref,
    parentId: n.parent,
    archived: false,
    sortKey: n.order,
    sortDate: n.extensions.sortDate,
    childSort: n.extensions.childSort,
    version: "1",
  }));
  const { children } = sortedTree({ items, rootSort: section.rootSort }, (id) =>
    files.get(id),
  );
  const byRef = new Map(section.nodes.map((n) => [n.ref, n]));
  for (const list of children.values())
    list.forEach(
      (item, index) => (byRef.get(item.id)!.order = String(index + 1)),
    );
  const roots = new Map(section.roots.map((r) => [r.ref, r]));
  section.roots = (children.get(null) ?? []).map((i) => roots.get(i.id)!);
}

// Narrow a parsed backup or a device tree without crossing a reference boundary.
export function selectBranch(
  section: Section,
  ref: string | null,
  keepHidden: boolean,
): Section {
  const ordered = walk(section);
  const start = ref === null ? 0 : ordered.findIndex((e) => e.node.ref === ref);
  check(start >= 0, "unknown_branch");
  let end = start + 1;
  if (ref === null) end = ordered.length;
  else
    while (end < ordered.length && ordered[end].depth > ordered[start].depth)
      end++;
  const selected = ordered.slice(start, end),
    inside = new Set(selected.map((e) => e.node.ref));
  const roots: Section["roots"] = [];
  const outside = new Map<string, string>();
  function token(target: string) {
    if (!outside.has(target)) outside.set(target, "x" + (outside.size + 1));
    return outside.get(target)!;
  }
  const nodes = selected.map(({ node: n, inherited }) => {
    const root = n.parent === null || n.ref === ref;
    if (root) roots.push({ ref: n.ref, hiddenByAncestor: false });
    return {
      ...n,
      parent: root ? null : n.parent,
      archived: n.archived || (root && inherited && keepHidden),
      outgoing: n.outgoing.filter((t) => inside.has(t)),
      unresolved: [
        ...n.unresolved,
        ...n.outgoing.filter((t) => !inside.has(t)),
      ].map(token),
    };
  });
  let rootSort = section.rootSort;
  if (ref) {
    const byId = new Map(section.nodes.map((n) => [n.ref, n]));
    let parent = ordered[start].node.parent;
    while (parent) {
      const ancestor = byId.get(parent)!;
      if (ancestor.extensions.childSort) {
        rootSort = ancestor.extensions.childSort;
        break;
      }
      parent = ancestor.parent;
    }
  }
  return { ...section, rootSort, roots, nodes };
}
export function describe(
  forest: Forest,
  info: Pick<Description, "scope" | "exportedAt" | "exclusions">,
): Description {
  return {
    ...info,
    summary: summarize(forest),
    sources: forest.map((s) => ({
      ref: s.ref,
      name: s.name,
      revision: s.revision,
      rows: rows(s),
    })),
  };
}

export const guestLimits = {
  file: 10 * 1024 ** 2,
  total: 50 * 1024 ** 2,
  items: 1000,
  files: 100,
  text: 4 * 1024 ** 2,
  edges: 5000,
};
export type GuestProgress = { digest: string } & (
  | { status: "closed" }
  | { status: "ready"; missing: string[]; operation: string; planId: string }
  | { status: "complete"; receipt: Receipt }
);
