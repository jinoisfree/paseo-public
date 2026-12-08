import { z } from "zod";

export const MIN_BRANCHES = 2;
export const MAX_BRANCHES = 6;
export const branchIdSchema = z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/);
const fileSchema = z.string().min(1).refine(path =>
  !path.includes("\\") && path.split("/").every(part => part && part !== "." && part !== ".."),
  "저장소 기준 파일 경로가 필요합니다");
const branchSchema = z.object({
  id: branchIdSchema,
  title: z.string().trim().min(1),
  files: z.array(fileSchema).min(1),
  dependsOn: z.array(branchIdSchema).max(1),
  difficulty: z.string().trim().min(1),
}).strict();
export const parallelPlanSchema = z.object({
  branches: z.array(branchSchema).min(MIN_BRANCHES).max(MAX_BRANCHES),
  recommendedBranches: z.number().int().min(MIN_BRANCHES).max(MAX_BRANCHES),
  requiredChecks: z.array(z.object({
    id: z.string().trim().min(1),
    command: z.string().trim().min(1),
  }).strict()).min(1),
}).superRefine(({ branches }, ctx) => {
  const parents = new Map(branches.map(branch => [branch.id, branch.dependsOn[0]]));
  const files = new Set<string>();
  const directories = new Set<string>();
  if (parents.size !== branches.length)
    ctx.addIssue({ code: "custom", message: "갈래 ID가 중복됩니다" });
  for (const branch of branches) {
    for (const file of branch.files) {
      const parts = file.split("/");
      let prefix = "";
      let overlap = files.has(file) || directories.has(file);
      for (const part of parts.slice(0, -1)) {
        prefix = prefix ? prefix + "/" + part : part;
        if (files.has(prefix)) overlap = true;
        directories.add(prefix);
      }
      if (overlap) ctx.addIssue({ code: "custom", message: "담당 파일 중복: " + file });
      files.add(file);
    }
    const visited = new Set([branch.id]);
    let parent = parents.get(branch.id);
    while (parent) {
      if (!parents.has(parent) || visited.has(parent)) {
        ctx.addIssue({ code: "custom", message: "선행 갈래 오류: " + parent });
        break;
      }
      visited.add(parent);
      parent = parents.get(parent);
    }
  }
});

export const branchChoiceSchema = z.object({
  provider: z.enum(["codex", "claude"]),
  model: z.string().trim().min(1).max(120),
  thinking: z.string().trim().max(40),
});
export const parallelStateSchema = z.object({
  enabled: z.literal(true),
  baseCommit: z.string().optional(),
  execution: z.object({
    approvedTarget: z.string().optional(), cleaned: z.array(z.string()).optional(), cleanupWarning: z.string().optional(),
    baseBranch: z.string(), docs: z.string(), workspaceId: z.string(),
    snapshot: z.object({head:z.string(),branch:z.string(),index:z.string(),files:z.array(z.tuple([z.string(),z.string()]))}),
    branches: z.record(branchIdSchema, z.object({
      status:z.enum(["queued","running","review","accepted","failed"]), childId:z.string().nullable(),
      base:z.string(), initialRefs:z.record(z.string(),z.string()), allowedInherit:z.array(z.string()),
      acceptedSha:z.string().nullable(), acceptedHistory:z.array(z.string()), tip:z.string(), issue:z.string(),
    })),
    reviewQueue:z.array(branchIdSchema), reviewing:branchIdSchema.nullable(),
  }).optional(),
  planVersion: z.string().nullable().default(null),
  plan: parallelPlanSchema.nullable().default(null),
  requestedCount: z.number().int().min(MIN_BRANCHES).max(MAX_BRANCHES).nullable().optional(),
  selections: z.record(branchIdSchema, branchChoiceSchema).optional(),
  commonChoice: branchChoiceSchema.nullable().optional(),
});
export const parallelChoiceSchema = z.object({
  id: z.string(),
  planVersion: z.string().regex(/^[a-f0-9]{64}$/),
  count: z.number().int().min(MIN_BRANCHES).max(MAX_BRANCHES),
  selections: z.record(branchIdSchema, branchChoiceSchema),
  common: z.boolean().default(false),
  start: z.boolean().optional(),
});

export const branchViewSchema = z.object({
  id:branchIdSchema, executor:z.string(), status:z.string(), worktree:z.string(),
  reviewPosition:z.number().int().nullable(), issue:z.string(),
});
export type BranchView = z.infer<typeof branchViewSchema>;
