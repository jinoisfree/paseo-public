import { z } from "zod";
import { publicVerdictSchema, pushBlockSchema } from "./parallel-outcome";

export const MIN_BRANCHES = 2;
export const MAX_BRANCHES = 6;
export const requiredBaseCommitSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const parallelUpdateReceiptSchema = z.object({
  previousCommit: requiredBaseCommitSchema, targetCommit: requiredBaseCommitSchema,
  logDirectory: z.string(), stateFile: z.string(),
});
export const branchIdSchema = z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/);
export const fileSchema = z.string().min(1).refine(path =>
  !path.includes("\\") && path.split("/").every(part => part && part !== "." && part !== ".."),
  "저장소 기준 파일 경로가 필요합니다");
/** A requirement or acceptance criterion the plan keeps track of, such as REQ1 or AC3. */
export const requirementIdSchema = z.string().regex(/^(?:REQ|AC)[0-9A-Za-z_.-]{1,30}$/);
const branchSchema = z.object({
  id: branchIdSchema,
  title: z.string().trim().min(1),
  files: z.array(fileSchema).min(1),
  dependsOn: z.array(branchIdSchema).max(1),
  difficulty: z.string().trim().min(1),
  /** Requirements and criteria this branch carries; read when a plan is split differently under a delegation. */
  covers: z.array(requirementIdSchema).max(40).optional(),
  /** Work units of the approved plan this branch continues (a re-split names its predecessors). */
  from: z.array(branchIdSchema).max(12).optional(),
}).strict();
export const parallelPlanSchema = z.object({
  requiredBaseCommit: requiredBaseCommitSchema.optional(),
  branches: z.array(branchSchema).min(MIN_BRANCHES).max(MAX_BRANCHES),
  recommendedBranches: z.number().int().min(MIN_BRANCHES).max(MAX_BRANCHES),
  /** The requirements and criteria the whole plan answers for; the approved set a re-split must keep. */
  requirements: z.array(z.object({ id: requirementIdSchema, text: z.string().trim().min(1).max(1000) }).strict()).max(60).optional(),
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
export const parallelReviewChoiceSchema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }),
  branchChoiceSchema.extend({ enabled: z.literal(true) }),
]);
export const parallelCandidateSchema = z.object({ root: z.string(), common: z.string(), head: z.string(), branch: z.string() });
const parallelApprovalSchema = z.object({
  holdId: z.number().int().positive(),
  inboxKey: z.string(),
  planVersion: z.string(),
  requiredBaseCommit: requiredBaseCommitSchema,
  candidate: parallelCandidateSchema,
  selections: z.record(branchIdSchema, branchChoiceSchema),
  common: z.boolean(),
  review: parallelReviewChoiceSchema,
});

/**
 * What the user approved with the one start press, kept apart from the start reservation: a new plan version
 * discards the reservation but not this. It names the scope inside which the host may re-split before the first
 * delivery (2 to 6 branches), and each accepted or refused version leaves its correspondence table here.
 */
export const delegationSchema = z.object({
  generation: z.number().int().positive(),
  state: z.enum(["active", "expired"]),
  reason: z.string().default(""),
  approvedVersion: z.string(),
  requiredBaseCommit: requiredBaseCommitSchema,
  candidate: parallelCandidateSchema,
  /** The approved work units: ids, owned paths, requirements, prerequisites. */
  units: z.array(z.object({
    id: branchIdSchema, title: z.string(), files: z.array(z.string()), dependsOn: z.array(branchIdSchema), covers: z.array(z.string()),
  }).strict()),
  requirements: z.array(z.object({ id: requirementIdSchema, text: z.string() }).strict()),
  checks: z.array(z.object({ id: z.string(), command: z.string() }).strict()),
  /** Assignment per approved unit; `common` records that one assignment applies to every unit. */
  selections: z.record(branchIdSchema, branchChoiceSchema),
  common: z.boolean(),
  review: parallelReviewChoiceSchema,
  versions: z.array(z.object({
    planVersion: z.string(),
    outcome: z.enum(["accepted", "refused"]),
    reasons: z.array(z.string()),
    /** New branches whose assignment cannot be kept; only these are asked of the user. */
    affected: z.array(branchIdSchema),
    branches: z.array(z.object({
      id: branchIdSchema, from: z.array(branchIdSchema), covers: z.array(z.string()), files: z.array(z.string()),
      selection: branchChoiceSchema.nullable(),
    }).strict()),
  }).strict()).max(20),
}).strict();
export type Delegation = z.infer<typeof delegationSchema>;

export const branchIncompleteSchema = z.object({
  cause: z.string(), attempts: z.number().int().nonnegative(), preserved: z.array(z.string()), resume: z.string(), at: z.string(),
}).strict();

export const parallelStateSchema = z.object({
  enabled: z.literal(true),
  /** 2 keeps the family in parallel-v2; 3 (contract 9) keeps it in a vault no earlier build reads. */
  runtimeVersion: z.union([z.literal(2), z.literal(3)]).optional(),
  updateReceipt: parallelUpdateReceiptSchema.optional(),
  rollbackRecovery: z.boolean().optional(),
  acknowledgedOfflineBackup: z.string().optional(),
  approval: parallelApprovalSchema.optional(),
  delegation: delegationSchema.optional(),
  basisIssue: z.enum(["missing", "invalid", "excluded", "changed"]).optional(),
  displayCandidate: parallelCandidateSchema.optional(),
  firstPlanRequest: z.object({
    id: z.string(),
    stage: z.enum(["waiting", "sending", "sent", "retry", "check"]),
    prompt: z.string().optional(),
  }).optional(),
  successor: z.object({
    id: z.string(), agentId: z.string(), holdId: z.number(),
    candidate: parallelCandidateSchema, required: requiredBaseCommitSchema,
    prompt: z.string(),
  }).optional(),
  continuation: z.object({
    sourceId: z.string(), candidate: parallelCandidateSchema, required: requiredBaseCommitSchema,
  }).optional(),
  baseCommit: z.string().optional(),
  execution: z.object({
    approvedTarget: z.string().optional(),
    /** A public candidate's two-sided judgement and why the push approval is not offered; both written by the engine. */
    publicVerdict: publicVerdictSchema.optional(), pushBlock: pushBlockSchema.optional(),
    cleaned: z.array(z.string()).optional(), cleanupWarning: z.string().optional(),
    baseBranch: z.string(), docs: z.string(), workspaceId: z.string(),
    snapshot: z.object({head:z.string(),branch:z.string(),index:z.string(),files:z.array(z.tuple([z.string(),z.string()]))}),
    branches: z.record(branchIdSchema, z.object({
      status:z.enum(["queued","running","review","accepted","failed"]), childId:z.string().nullable(),
      launch: z.object({ childId: z.string(), agentId: z.string(), deliveryId: z.string(), path: z.string(), branch: z.string() }).optional(),
      base:z.string(), initialRefs:z.record(z.string(),z.string()), allowedInherit:z.array(z.string()),
      acceptedSha:z.string().nullable(), acceptedHistory:z.array(z.string()), tip:z.string(), issue:z.string(),
      /** Repair rounds the host sent for failing checks, the fingerprint of the last failure, and how often it came back unchanged. */
      repairs: z.number().int().nonnegative().optional(), failureKey: z.string().optional(), stalled: z.number().int().nonnegative().optional(),
      /** What is left when a branch could not be finished within its rounds: cause, attempts, what was kept and how to continue. */
      incomplete: branchIncompleteSchema.optional(),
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
  holdId: z.number().int().positive().optional(),
  requiredBaseCommit: requiredBaseCommitSchema.optional(),
  candidate: parallelCandidateSchema.optional(),
  review: parallelReviewChoiceSchema.optional(),
});

export const branchViewSchema = z.object({
  id:branchIdSchema, executor:z.string(), status:z.string(), worktree:z.string(),
  reviewPosition:z.number().int().nullable(), issue:z.string(),
  agentId: z.string().optional(),
  recovery: z.enum(["lookup", "placement", "retry"]).optional(),
  /** Contract 9: the provider whose login this branch waits for, and the repair rounds spent on failing checks. */
  login: z.string().optional(),
  /** The next fixed login check (ms) when the login cannot be observed. */
  loginAt: z.number().optional(),
  repairs: z.number().int().nonnegative().optional(),
});
export type BranchView = z.infer<typeof branchViewSchema>;
