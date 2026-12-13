import { startChoiceSchema, startSelectionSchema } from "./development-start";
import { storedSubagentPlanSchema, subagentChoiceSchema, subagentRunSchema } from "./subagent-plan";
import { planReviewSchema, reviewSelectionSchema } from "./plan-review";
import { followUpViewSchema } from "./follow-up";
import { executorSelectionSchema } from "./executor-selection";
import { planConflictSchema } from "./plan-disposition";
import { generalAgentSchema } from "./general-agent";
import { coordinationAnswerSchema, coordinationItemSchema, coordinationKeySchema } from "./executor-coordination";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  repositoryPathsSchema,
  pushTargetsSchema,
  verificationRecordSchema,
  verdictViewSchema,
} from "./artifacts";
import { managedPushSchema } from "./managed-push";

import { settingsValuesSchema } from "./settings-schema";
import { recommendedSettings } from "./recommended";

export const settingsSchema = z.object({
  folderRoots: settingsValuesSchema.shape.folderRoots.default(recommendedSettings.folderRoots),
  autoPinStarted: settingsValuesSchema.shape.autoPinStarted.default(recommendedSettings.autoPinStarted),
  autoPinPushed: settingsValuesSchema.shape.autoPinPushed.default(recommendedSettings.autoPinPushed),
  autoArchivePushed: settingsValuesSchema.shape.autoArchivePushed.default(recommendedSettings.autoArchivePushed),
  autoArchiveWorktree: settingsValuesSchema.shape.autoArchiveWorktree.default(recommendedSettings.autoArchiveWorktree),
  archiveAfterDays: settingsValuesSchema.shape.archiveAfterDays.default(recommendedSettings.archiveAfterDays),
  notifyPermission: settingsValuesSchema.shape.notifyPermission.default(recommendedSettings.notifyPermission),
  notifyStopped: settingsValuesSchema.shape.notifyStopped.default(recommendedSettings.notifyStopped),
  notifyCompleted: settingsValuesSchema.shape.notifyCompleted.default(recommendedSettings.notifyCompleted),
  titleMarker: settingsValuesSchema.shape.titleMarker.default(recommendedSettings.titleMarker),
  koreanTitle: settingsValuesSchema.shape.koreanTitle.default(recommendedSettings.koreanTitle),
  executorThinking: settingsValuesSchema.shape.executorThinking.default(recommendedSettings.executorThinking),
  askMode: settingsValuesSchema.shape.askMode.default(recommendedSettings.askMode),
  defaultMode: settingsValuesSchema.shape.defaultMode.default(recommendedSettings.defaultMode),
  startContract: settingsValuesSchema.shape.startContract.default(recommendedSettings.startContract),
  askExecutorModel: settingsValuesSchema.shape.askExecutorModel.default(recommendedSettings.askExecutorModel),
  rememberProjectChoices: settingsValuesSchema.shape.rememberProjectChoices.default(recommendedSettings.rememberProjectChoices),
  autoStart: settingsValuesSchema.shape.autoStart.default(recommendedSettings.autoStart),
  autoResumeQuota: settingsValuesSchema.shape.autoResumeQuota.default(recommendedSettings.autoResumeQuota),
  autoResumeTransient: settingsValuesSchema.shape.autoResumeTransient.default(recommendedSettings.autoResumeTransient),
  autoApproveFollowUpScope: settingsValuesSchema.shape.autoApproveFollowUpScope.default(recommendedSettings.autoApproveFollowUpScope),
  shellPushGuard: settingsValuesSchema.shape.shellPushGuard.default(recommendedSettings.shellPushGuard),
  executorPlacement: settingsValuesSchema.shape.executorPlacement.catch(recommendedSettings.executorPlacement).default(recommendedSettings.executorPlacement),
  threshold: settingsValuesSchema.shape.threshold.default(recommendedSettings.threshold),
  claudeCompression: settingsValuesSchema.shape.claudeCompression.default(recommendedSettings.claudeCompression),
  codexCompression: settingsValuesSchema.shape.codexCompression.default(recommendedSettings.codexCompression),
  maxCycles: settingsValuesSchema.shape.maxCycles.default(recommendedSettings.maxCycles),
  maxTurns: settingsValuesSchema.shape.maxTurns.default(recommendedSettings.maxTurns),
  executorModel: settingsValuesSchema.shape.executorModel.default(recommendedSettings.executorModel),
  reviewerMode: settingsValuesSchema.shape.reviewerMode.default(recommendedSettings.reviewerMode),
  claudeReviewerMode: settingsValuesSchema.shape.claudeReviewerMode.default(recommendedSettings.claudeReviewerMode),
  executorMode: settingsValuesSchema.shape.executorMode.default(recommendedSettings.executorMode),
  claudeExecutorModel: settingsValuesSchema.shape.claudeExecutorModel.default(recommendedSettings.claudeExecutorModel),
  claudeExecutorThinking: settingsValuesSchema.shape.claudeExecutorThinking.default(recommendedSettings.claudeExecutorThinking),
  claudeExecutorMode: settingsValuesSchema.shape.claudeExecutorMode.default(recommendedSettings.claudeExecutorMode),
  claudeStartMode: settingsValuesSchema.shape.claudeStartMode.default(recommendedSettings.claudeStartMode),
});
export type Settings = z.infer<typeof settingsSchema>;
const savedExecutorSchema = z.object({ model: z.string().max(120), thinking: z.string().max(40) });
export const projectDefaultsSchema = z.object({
  mode: z.enum(["general", "federated"]),
  general: generalAgentSchema.optional(),
  codex: savedExecutorSchema.optional(),
  claude: savedExecutorSchema.optional(),
});
export type ProjectDefaults = z.infer<typeof projectDefaultsSchema>;
export const archiveEntrySchema = z.object({
  id: z.string(),
  number: z.number().int().nonnegative(),
  title: z.string(),
  projectId: z.string(),
  folder: z.string(),
  progress: z.enum(["done", "pushed", "no_push"]),
  workspaceIds: z.array(z.string()),
  agentIds: z.array(z.string()),
  archivedAt: z.string(),
  /** Set only on a task the user ended unfinished with '작업 그만두기'; older entries omit it. */
  abandoned: z.literal(true).optional(),
});
export type ArchiveEntry = z.infer<typeof archiveEntrySchema>;
export const archiveCandidateSchema = archiveEntrySchema.omit({ archivedAt: true }).extend({
  lastActivityAt: z.string(),
});
export type ArchiveCandidate = z.infer<typeof archiveCandidateSchema>;
export const archiveFinished = defineRpc({
  name: "workflow.archive-finished",
  input: z.object({
    apply: z.boolean().default(false),
    // Applying is restricted to the rows the user confirmed in the preview.
    ids: z.array(z.string()).max(500).default([]),
  }),
  output: z.object({
    rows: z.array(archiveCandidateSchema),
    blocked: z.array(z.object({ id: z.string(), number: z.number(), title: z.string(), reason: z.string() })).default([]),
    archivedIds: z.array(z.string()),
    errors: z.array(z.object({ id: z.string(), error: z.string() })),
  }),
});
export const recoveryDiagnosticSchema = z.object({
  eventKey: z.string(),
  category: z.string(),
  observedAt: z.number().int().nonnegative(),
  decision: z.enum(["wait", "recover", "retry", "decision"]),
  reason: z.string(),
  receivedAt: z.number().int().nonnegative().nullable(),
  closed: z.boolean(),
  unattended: z.boolean(),
  duplicate: z.boolean(),
  duplicateNotice: z.string().optional(),
  manuallyRedelivered: z.boolean(),
  observationKnown: z.object({
    unattended: z.boolean(),
    duplicate: z.boolean(),
    manuallyRedelivered: z.boolean(),
  }).optional(),
});
export type RecoveryDiagnostic = z.infer<typeof recoveryDiagnosticSchema>;

export const recoveryDiagnosticsSchema = z.object({
  current: recoveryDiagnosticSchema.nullable(),
  recent: z.array(recoveryDiagnosticSchema).max(32),
});

export const coordinationClickSchema = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false), reason: z.literal("user-provenance-unavailable") }),
  z.object({ supported: z.literal(true), reason: z.null() }),
]);
export type CoordinationClick = z.infer<typeof coordinationClickSchema>;

const recoveryViewSchema = z.object({
  recoveryDiagnostics: recoveryDiagnosticsSchema.optional(),
  coordinationClick: coordinationClickSchema.optional(),
});

export const workflowViewSchema = recoveryViewSchema.extend({
  coordination: z.array(coordinationItemSchema).default([]),
  coordinationCardPending: z.array(coordinationKeySchema).default([]),
  coordinationCardFailed: z.array(coordinationKeySchema).default([]),
  /** A contract 8·9 parallel task: kept as it was, never driven again, shown read-only. */
  retired: z.boolean().default(false),
  /** Contract 10 parallel development: the branches, the user's model per branch and the host's last comparison. */
  subagents: z.object({
    plan: storedSubagentPlanSchema.nullable(),
    choices: z.record(z.string(), subagentChoiceSchema),
    runs: z.array(subagentRunSchema),
    issue: z.string(),
  }).nullable().default(null),
  /** Why '검증 통과 시 구현 시작' cannot run now, from the server's one judgement; empty when only the user's picks are missing. */
  startWait: z.array(z.string()).default([]),
  contract: z.number().int().default(1),
  selection: executorSelectionSchema.nullable().default(null),
  startScope: z.string().optional(),
  startSelection: startSelectionSchema.nullable().optional(),
  /** Contract 12 rows only: the start screen's choice. */
  startChoice: startChoiceSchema.nullable().optional(),
  /** Contract 12 병렬개발: changed files outside the plan, a warning that never blocks. */
  scopeWarning: z.string().optional(),
  heldPlan: z.boolean().default(false),
  reviewSelection: reviewSelectionSchema.optional(),
  planReview: planReviewSchema.optional(),
  followUp: followUpViewSchema.nullable().default(null),
  implementationReserved: z.boolean().default(false),
  reservedPlacement: z.enum(["worktree", "wait"]).nullable().default(null),
  reviewerAgentId: z.string().nullable().default(null),
  brainstorm: z.boolean().default(false),
  firstPlan: z.boolean().default(false),
  heldApproval: z.object({ id: z.number().int().positive(), decisionHash: z.string(), summary: z.string(), handoff: z.string() }).nullable().default(null),
  planConflict: planConflictSchema.nullable().default(null),
  planIssue: z.object({ key: z.string(), reason: z.string() }).nullable().default(null),
  id: z.string(),
  number: z.number(),
  title: z.string(),
  cwd: z.string(),
  mode: z.enum(["undecided", "general", "federated"]),
  status: z.enum(["active", "paused", "needs_input", "completed", "error"]),
  phase: z.enum(["plan", "execute", "review"]),
  cycles: z.number(),
  turns: z.number(),
  detail: z.string(),
  updatedAt: z.string(),
  progress: z.enum(["plan", "active", "done", "pushed", "no_push"]).default("active"),
  /** Present (true) only while the task waits for the user's push approval; a finished task can still be abandoned then. */
  pushApprovalPending: z.boolean().optional(),
  planAgentId: z.string().nullable(),
  executeAgentId: z.string().nullable(),
  planGeneration: z.number(),
  executeGeneration: z.number(),
  planCompactions: z.number(),
  executeCompactions: z.number(),
  planCompressionReason: z.string().default(""),
  executeCompressionReason: z.string().default(""),
  compactionRecovery: z.boolean().default(false),
  planUsage: z.number().nullable(),
  executeUsage: z.number().nullable(),
  repositories: repositoryPathsSchema.default([]),
  pushTargets: pushTargetsSchema.default([]),
  managedPush: managedPushSchema.nullable().default(null),
  pushHistory: z.array(managedPushSchema).default([]),
  verification: z.array(verificationRecordSchema).default([]),
  artifactNotice: z.string().default(""),
  conflict: z.string().default(""),
  waitingFor: z.number().optional(),
  generalAgent: generalAgentSchema.nullable().default(null),
  plannerAgent: generalAgentSchema.nullable().default(null),
  automatic: z.boolean().default(false),
  verdict: verdictViewSchema.nullable().default(null),
  generalTransition: z.boolean().default(false),
  deliveryUnconfirmed: z.boolean().default(false),
  quotaWaiting: z.boolean().default(false),
  /** Why a resume is certain to be refused now (protected safe wait, archived member conversation, retired task); omitted otherwise. */
  resumeRefusal: z.string().optional(),
  // design-stage3 E-6: computed from the stored state only, each omitted when it does not hold.
  /** What went on without a review, in the order it happened. */
  reviewGaps: z.array(z.string()).optional(),
  /** The executor's result wait stopped at its limit: the reason in its parentheses and whether a duplicate run was proven. */
  resultWait: z.object({ reason: z.string(), duplicate: z.boolean() }).optional(),
  /** The executor asked an unstructured question twice and waits for the user's answer. */
  executorQuestion: z.boolean().optional(),
  /** Contract 11: the current-conversation delegation stopped on its child comparison. */
  delegatedBlocked: z.boolean().optional(),
});
const runtimeCopyStatusSchema = z.object({
  state: z.enum(["ok", "drift", "unknown"]),
  root: z.string().nullable(),
  branch: z.string().nullable(),
  dirty: z.number().int().nonnegative(),
  ahead: z.number().int().nonnegative(),
  worktrees: z.number().int().nonnegative(),
  reasons: z.array(z.enum(["branch", "dirty", "ahead", "worktrees"])),
});
export type RuntimeCopyStatus = z.infer<typeof runtimeCopyStatusSchema>;

export const status = defineRpc({
  name: "workflow.status",
  input: z.object({}),
  output: z.object({
    settings: settingsSchema.nullable(),
    settingsRevision: z.number().int().nonnegative().nullable(),
    startContractOverride: z.union([z.literal(11), z.literal(12)]).nullable().optional(),
    federation: z.object({ available: z.boolean(), reason: z.string().nullable() }),
    projects: z.record(z.string(), projectDefaultsSchema).default({}),
    workflows: z.array(workflowViewSchema),
    archives: z.array(archiveEntrySchema).default([]),
    error: z.string().nullable(),
    devices: z.number(),
    runtimeCopy: runtimeCopyStatusSchema,
  }),
});
export const configure = defineRpc({
  name: "workflow.configure",
  input: z.object({ settings: settingsValuesSchema.strict(), expectedRevision: z.number().int().nonnegative() }).strict(),
  output: z.object({ settings: settingsSchema, revision: z.number().int().nonnegative() }),
});
export const forgetProject = defineRpc({
  name: "workflow.forget-project",
  input: z.object({ cwd: z.string().min(1).max(4096) }),
  output: z.object({ ok: z.literal(true) }),
});
export const setRepositories = defineRpc({
  name: "workflow.repositories",
  input: z.object({ id: z.string(), paths: repositoryPathsSchema }),
  output: z.object({ repositories: repositoryPathsSchema }),
});
export const currentDelegationSupport = defineRpc({
  name: "workflow.current-delegation-support",
  input: z.object({ id: z.string().min(1) }).strict(),
  output: z.object({ supported: z.boolean() }),
});
export const startDevelopment = defineRpc({
  name: "workflow.start-development",
  input: z.object({ id: z.string().min(1), selection: startSelectionSchema }).strict(),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
/** Contract 12: the start screen's 단독개발·병렬개발·교차개발 submission. */
export const beginDevelopment = defineRpc({
  name: "workflow.begin-development",
  input: z.object({ id: z.string().min(1), choice: startChoiceSchema }).strict(),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
export const selectMode = defineRpc({
  name: "workflow.select-mode",
  input: z.object({
    id: z.string(), mode: z.enum(["brainstorm", "general", "federated", "parallel"]),
  }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
export const selectPlacement = defineRpc({
  name: "workflow.select-placement",
  input: z.object({ id: z.string(), placement: z.enum(["worktree", "wait"]) }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
const reviewChoiceSchema = z.object({
  enabled: z.boolean(), provider: z.enum(["codex", "claude"]).optional(),
  model: z.string().optional(), thinking: z.string().optional(),
});
export const followUpAction = defineRpc({
  name: "workflow.follow-up-action",
  input: z.object({
    id: z.string(),
    action: z.enum(["approve", "reject", "retry", "extra", "cancel", "reviewer", "skip", "renew"]),
    provider: z.enum(["codex", "claude"]).optional(), model: z.string().optional(), thinking: z.string().optional(),
    // The wait the caller saw. When present the action applies only if the current follow-up review still matches.
    expect: z.object({ generation: z.number(), stage: z.string(), hash: z.string() }).optional(),
  }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
export const selectExecutor = defineRpc({
  name: "workflow.select-executor",
  input: z.object({
    id: z.string(),
    holdId: z.number().int().positive().optional(),
    unverified: z.boolean().optional(),
    /** '검증 통과 시 구현 시작': save the whole card and start now, or as soon as the plan passes its review. */
    start: z.boolean().optional(),
    review: reviewChoiceSchema.optional(),
    placement: z.enum(["worktree", "wait"]).nullable().optional(),
    provider: z.enum(["codex", "claude"]),
    model: z.string().trim().min(1).max(120),
    // An empty value is only valid for a model without thinking options.
    thinking: z.string().trim().max(40).default(""),
    /** Contract 10 parallel development: the model and reasoning of each branch's sub-agent, within the executor's product. */
    subagents: z.record(z.string(), subagentChoiceSchema).optional(),
  }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
export const control = defineRpc({
  name: "workflow.control",
  input: z.object({
    id: z.string(),
    /** "abandon" ends any unfinished task: its records and protections are released, files and conversations stay. */
    action: z.enum(["pause", "resume", "general", "resend", "retry_compaction", "abandon",
      // design-stage3 D-2: the user's exits from a stopped delivery; answer_executor carries its answer in message.
      "resend_anyway", "accept_result", "answer_executor", "accept_plan_response", "replan"]),
    message: z.string().max(30000).default(""),
  }),
  output: z.object({
    ok: z.literal(true),
    status: workflowViewSchema.shape.status,
    detail: z.string(),
  }),
});

export const answerCoordination = defineRpc({
  name: "workflow.answer-coordination",
  input: coordinationAnswerSchema.extend({ workflowId: z.string().min(1) }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});

export const testNotification = defineRpc({
  name: "workflow.test-notification",
  input: z.object({}),
  output: z.object({
    tokens: z.number(),
    status: z.number().nullable(),
    ok: z.boolean(),
    error: z.string().nullable(),
  }),
});

export const executorModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  thinkingOptions: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean() })),
});
export type ExecutorModel = z.infer<typeof executorModelSchema>;
export const models = defineRpc({
  name: "workflow.models",
  input: z.object({ provider: z.enum(["claude", "codex"]).default("codex") }),
  output: z.object({ models: z.array(executorModelSchema), error: z.string().nullable() }),
});

export const reviewOptions = defineRpc({
  name: "workflow.review-options", input: z.object({ id: z.string() }),
  output: z.object({ providers: z.array(z.object({ provider: z.enum(["codex", "claude"]), mode: z.string(), reason: z.string().nullable(),
    models: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean().optional(),
      thinkingOptions: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean().optional() })).optional(), reason: z.string().nullable() })) })) }),
});
export const selectPlanReview = defineRpc({
  name: "workflow.select-plan-review",
  input: z.object({ id: z.string(), holdId: z.number().int().positive().optional(), ...reviewChoiceSchema.shape, extra: z.boolean().optional(), unverified: z.boolean().optional(),
    // design-stage3 B-7: contract 12 병렬·교차 '검증 건너뛰기' and '새 검증 대화로 다시'.
    skip: z.boolean().optional(), renew: z.boolean().optional() }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
export const cancelImplementationReservation = defineRpc({
  name: "workflow.cancel-implementation-reservation",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
});
export const setProgress = defineRpc({
  name: "workflow.progress",
  input: z.object({
    number: z.number().int().positive(),
    progress: z.enum(["plan", "active", "done", "pushed", "no_push"]),
    // Numbers repeat across projects; a project id, folder path or folder name picks one.
    project: z.string().max(500).default(""),
    // Repair an existing task against its reported commit, not another task's current HEAD.
    targets: pushTargetsSchema.min(1).optional(),
    // An explicit historical response may be checked; this never searches old turns itself.
    source: z
      .object({
        agentId: z.string().trim().min(1).max(200),
        messageId: z.string().trim().min(1).max(500),
      })
      .optional(),
  }),
  output: z.object({ titles: z.array(z.string()) }),
});
// One-time adoption of pins recorded by the earlier plugin, guarded by their exact timestamps.
export const adoptReviewPins = defineRpc({
  name: "workflow.review-pins",
  input: z.object({
    id: z.string(),
    key: z.string(),
    pins: z
      .array(z.object({ workspaceId: z.string(), pinnedAt: z.string() }))
      .min(1)
      .max(2),
  }),
  output: z.object({ adopted: z.number().int().nonnegative() }),
});
export const retitle = defineRpc({
  name: "workflow.retitle",
  input: z.object({
    apply: z.boolean().default(false),
    // Numbers every project from 1 in the order its work was created.
    renumber: z.boolean().default(false),
    unmanaged: z
      .array(
        z.object({
          workspaceId: z.string(),
          projectId: z.string().default(""),
          cwd: z.string().default(""),
          provider: z.string(),
          role: z.enum(["plan", "execute", "reviewer"]).nullable().default(null),
          title: z.string().max(500),
        }),
      )
      .max(500)
      .default([]),
  }),
  output: z.object({
    rows: z.array(
      z.object({ workspaceId: z.string(), title: z.string(), error: z.string().nullable() }),
    ),
  }),
});
