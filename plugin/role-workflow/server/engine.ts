import { planReviewSchema, reviewSelectionSchema } from "../shared/plan-review";
import { STALE_REASON, designChoiceLabels, designChoiceOf, designPlansStateSchema, designPlansView, generalPlanText, offeredPlans, parallelPlanBlock, validateDesignPlans, type DesignChoice } from "../shared/design-plans";
import { followUpSchema, followUpView, FOLLOW_UP_ACTIVE, FOLLOW_UP_FORMAT, type FollowUp } from "../shared/follow-up";
import { PlanReviewGate, planDocumentFolder } from "./plan-review";
import { integrationLocation, integrationCheck } from "./parallel-integration";
import { removeBranchWorktree, git } from "./git";
import { preserveEvidence } from "./worktree-cleanup";
import { branchIdSchema, parallelPlanSchema, parallelStateSchema, parallelChoiceSchema } from "../shared/parallel-plan";
import { checkResplit, delegationOf } from "../shared/parallel-delegation";
import { parallelOutcome, type ParallelOutcome } from "../shared/parallel-outcome";
import { addBranchWorktree, branchLocation, plannerSnapshot, plannerViolation, parallelRefs, commitViolation, registeredWorktrees } from "./parallel-git";
import { canonicalDecision, decisionHash } from "../shared/plan-approval";
import { OwnerPolicyStore } from "./owner-policy";
import { recommendedSettings } from "../shared/recommended";
import { unknownData } from "./data-records";
import { compressionDecision, type ContextUsage } from "../shared/compression";
import { executorSelectionSchema, selectionStageLabel, type SelectionStage } from "../shared/executor-selection";
import { applySelectionBatch, selectionAnswers, pendingFields, timelineSelections, explicitSelection } from "./executor-selection";
import type { ExecutorModel } from "./protocol";
import { capabilities } from "../shared/capabilities";
import { planConflictSchema } from "../shared/plan-disposition";
import { generalStateSchema, type GeneralAgent } from "../shared/general-agent";
import { verdictProblem, verdictView, VERDICT_REPAIR } from "./verdict";
import { generalAnswers, configChoice, type GeneralQuestion } from "./general-agent";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { rm, readFile, lstat, realpath } from "node:fs/promises";
import { WorkspaceLifecycle, bindWorkspaceLifecycle } from "./workspace-lifecycle";
import { z } from "zod";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type { PaseoAgentConfig } from "@getpaseo/client";
import {
  settingsSchema,
  projectDefaultsSchema,
  archiveEntrySchema,
  type Settings,
} from "../shared/contracts";
import { isFinished, type ArchiveInspection } from "./archive";
import {
  parseDecision,
  DecisionError,
  parseTitle,
  parseProgress,
  stripTitleDecor,
  decorateTitle,
  titleProgress,
  type Decision,
  type TitleRole,
} from "./protocol";
import { executorDefaults, oppositeProvider } from "../shared/assignment";
import { requestsFederation, requestsBrainstorm, normalizeModeLabel, modeLabels, workflowRequestedMode } from "../shared/mode-request";
import { JsonStore } from "./store";
import { ManagedPushRunner } from "./managed-push";
import { managedPushSchema, type ManagedPush } from "../shared/managed-push";
import type { RepoIdentity, RepoProbe } from "./git";
import { recoverParallel } from "../shared/contracts";
import { pushPending, type TurnEvidence } from "./push-evidence";
import {
  pushReviewSchema,
  pushReviewKey,
  syncPushReview,
} from "./push-review";
import {
  repositoryPathsSchema,
  pushTargetsSchema,
  proseArtifacts,
  verdictRecordSchema,
  type PushTarget,
} from "../shared/artifacts";
import {
  scopeRepositories,
  resolvedPushTargets,
  pushCheckSchema,
  verificationRecordSchema,
  inspectVerification,
} from "./artifacts";
import { resolvedFolder, pathsOverlap } from "./workspaces";
import { WorktreeCleanup } from "./worktree-cleanup";
import { placeExecutor, workFolder, worktreeContext } from "./worktree";
import { quotaPauseSchema } from "./quota";
import { transientPauseSchema, transientDelay } from "./transient";
import { Recovery, pendingCharged, recoveryCharged } from "./recovery";
import { Compaction } from "./compaction";
import { ExecutorChoice } from "./executor-choice";
import { ManagedPushes } from "./managed-pushes";
import { GeneralMode } from "./general-mode";
import { PushAudit } from "./push-audit";
import { Archives } from "./archives";
import type { ParallelUpdate } from "./parallel-update";

const memberSchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullable(),
  generation: z.number(),
  config: z.custom<PaseoAgentConfig>(
    (v) => !!v && typeof v === "object" && typeof unknownData(v, "provider") === "string",
  ),
  env: z.record(z.string(), z.string()).default({}),
  usage: z.number().nullable(),
  lastTurnKey: z.string().default(""),
  compactedForTurn: z.string().default(""),
  compaction: z.string().nullable().default(null),
  compactionTurnKey: z.string().default(""),
  compactionError: z.string().default(""),
  compactions: z.number().int().default(0),
  handoff: z.string().default(""),
  rememberedThrough: z.number().int().nonnegative().default(0),
});
export type Member = z.infer<typeof memberSchema>;
const inboxSchema = z.object({
  key: z.string(),
  agentId: z.string(),
  text: z.string(),
  failed: z.string().nullable(),
  failureCode: z.string().optional(),
  failureObservedAt: z.number().optional(),
  // A failed lifecycle event whose history was not yet readable. Null means no turn identity.
  failureTurnId: z.string().nullable().optional(),
  turnId: z.string().optional(),
  compacted: z.boolean().default(false),
  canceled: z.boolean().default(false),
  reviewerViolation: z.string().default(""),
  // The turn arrived while the flow waited for an answer.
  resumed: z.boolean().default(false),
  // The turn replies to the instruction this engine delivered, not to something the user typed.
  answers: z.boolean().default(false),
});
type Inbox = z.infer<typeof inboxSchema>;
type Role = "plan" | "execute" | "reviewer";
function memberRole(w: { plan: Member | null; execute: Member | null; reviewer?: Member | null }, id: string): Role | null {
  for (const role of ["plan", "execute", "reviewer"] as const) if (w[role]?.id === id) return role;
  return null;
}
const pendingSchema = z.object({
  id: z.string(),
  role: z.enum(["plan", "execute", "reviewer"]),
  prompt: z.string(),
  phase: z.enum(["plan", "execute", "review"]),
  rememberedThrough: z.number().int().nonnegative().optional(),
  stage: z.enum(["queued", "sending", "sent"]),
  // The executor's instruction from a plan, as opposed to a follow-up message.
  instruction: z.boolean().default(false),
  // A resend after the turn failed; its addressee already has the message.
  retry: z.boolean().optional(),
  budgetCharged: z.boolean().optional(),
  sourcePendingId: z.string().nullable().optional(),
  deliveryHash: z.string().optional(),
});
const baselineSchema = z.object({
  head: z.string(),
  dirty: z.array(z.string()),
  repositories: z
    .array(z.object({ name: z.string(), head: z.string(), dirty: z.array(z.string()) }))
    .max(8)
    .default([]),
  incomplete: z.boolean().default(false),
});
const workflowSchema = z.object({
  id: z.string(),
  selection: executorSelectionSchema.nullable().default(null),
  planIssue: z.object({ response: inboxSchema, pendingId: z.string(), reason: z.string() }).nullable().default(null),
  planConflict: planConflictSchema.nullable().default(null),
  parallel: parallelStateSchema.nullable().optional(),
  parentId: z.string().nullable().optional(),
  branchId: branchIdSchema.nullable().optional(),
  singlePlan: z.object({ stage: z.literal("planning"), review: z.boolean().nullable() }).nullable().optional(),
  contract: z.number().int().positive().default(1),
  completeRepairs: z.number().int().nonnegative().default(0),
  verdict: verdictRecordSchema.nullable().default(null),
  verdictIssue: z.string().default(""),
  /** The final report's summary, kept so the result card, the notification and the push approval show the same words. Contract 9 parallel only. */
  finalSummary: z.string().optional(),
  /** Every notification the host dispatched for this task, by what it was about; one result is one entry, and a repeat is not sent. */
  notices: z.array(z.object({ kind: z.string(), key: z.string(), at: z.string() })).max(30).optional(),
  projectId: z.string(),
  cwd: z.string(),
  title: z.string(),
  goal: z.string(),
  titled: z.boolean().default(true),
  number: z.number().int().nonnegative().default(0),
  progress: z.enum(["plan", "active", "done", "pushed", "no_push"]).default("active"),
  mode: z.enum(["undecided", "general", "federated"]).default("federated"),
  notifiedStatus: z.string().nullable().default(null),
  status: z.enum(["active", "paused", "needs_input", "completed", "error"]),
  phase: z.enum(["plan", "execute", "review"]),
  plan: memberSchema.nullable(),
  execute: memberSchema.nullable(),
  reviewer: memberSchema.nullable().default(null),
  reviewPlan: inboxSchema.nullable().default(null),
  reviewSelection: reviewSelectionSchema.default(() => reviewSelectionSchema.parse({})),
  planReview: planReviewSchema.default(() => planReviewSchema.parse({})),
  /** The newest follow-up plan review (contract 9); its runtime lives beside the main file while it is active. */
  followUp: followUpSchema.nullable().optional(),
  /** The brainstorm's two finished execution plans (contract 9); the key exists only once a plan was submitted. */
  designPlans: designPlansStateSchema.nullable().optional(),
  implementationReserved: z.boolean().default(false),
  reservedPlacement: z.enum(["worktree", "wait"]).nullable().default(null),
  cycles: z.number(),
  turns: z.number(),
  detail: z.string(),
  repositories: repositoryPathsSchema.default([]),
  /** Decided once, when the first executor is created; a replacement never moves its work. */
  isolation: z.enum(["undecided", "worktree", "shared"]).default("undecided"),
  placement: z.object({
    requested: z.enum(["worktree", "ask", "wait"]).nullable().default(null),
    stage: z.enum(["choice", "waiting"]), number: z.number(), title: z.string(), reason: z.string(), cardPosted: z.boolean().default(false),
  }).nullable().default(null),
  worktree: z
    .object({ path: z.string(), branch: z.string(), base: z.string(), baseBranch: z.string().optional(), workspaceId: z.string(), tab:z.literal(true).optional() })
    .nullable()
    .default(null),
  worktreeHistory: z.array(z.object({ path: z.string(), branch: z.string(), base: z.string(), baseBranch: z.string().optional(), workspaceId: z.string() })).default([]),
  worktreeCleanup: z.object({
    preserveSnapshot: z.boolean().optional(),
    stage: z.enum(["pending", "done", "skipped", "failed"]), attempts: z.number().int().nonnegative(),
    detail: z.string(), at: z.string(), evidenceFiles: z.number().int().nonnegative().nullable().default(null),
    permanentSince: z.number().nonnegative().nullable().default(null), permanentError: z.string().default(""), permanentErrors: z.number().int().nonnegative().default(0),
  }).nullable().default(null),
  /** Commit sets already notified about a required base merge; survives restart and retargeting. */
  worktreeMergeNotices: z.array(z.string()).default([]),
  /** Result of moving the planner's checkout to the pushed, verified commit. */
  integration: z.object({ commit: z.string(), ok: z.boolean(), detail: z.string() }).nullable().default(null),
  pushTargets: pushTargetsSchema.default([]),
  pushEpoch: z.number().int().nonnegative().default(0),
  pushAuditGeneration: z.number().int().nonnegative().default(0),
  pushAudit: z
    .object({
      version: z.number().int().positive(),
      fingerprint: z.string(),
      attempts: z.number().int().nonnegative(),
      after: z.number(),
      outcome: z.enum(["checking", "none", "retry", "unverified", "pushed"]),
    })
    .nullable()
    .default(null),
  managedPush: managedPushSchema.nullable().default(null),
  managedRetry: z
    .object({ requestId: z.string(), attempts: z.number().int(), after: z.number() })
    .nullable()
    .default(null),
  pushCheck: pushCheckSchema.nullable().default(null),
  pushUnverified: z.boolean().default(false),
  pushApprovalPending: z.boolean().default(false),
  pushReceipt: z
    .object({
      key: z.string(),
      agentId: z.string(),
      turnKey: z.string(),
      calls: z.array(z.string()).min(1),
    })
    .nullable()
    .default(null),
  pushReview: pushReviewSchema.nullable().default(null),
  startPin: pushReviewSchema.nullable().default(null),
  pushRetry: z
    .object({ attempts: z.number().int().nonnegative(), after: z.number() })
    .nullable()
    .default(null),
  artifactNotice: z.string().default(""),
  invalidTargets: z.boolean().default(false),
  verification: z.array(verificationRecordSchema).max(30).default([]),
  constraints: z.record(z.string(), z.string()).default({}),
  conflict: z.string().default(""),
  writerWait: z
    .object({ key: z.string(), text: z.string(), blocker: z.number().default(0) })
    .nullable()
    .default(null),
  notifiedWriterWait: z.string().default(""),
  generalState: generalStateSchema.default(() => generalStateSchema.parse({})),
  generalTransition: z.boolean().default(false),
  transitionTurns: z.array(inboxSchema).default([]),
  // The plan held at the cycle limit, and a resume note that goes out with it.
  limitPlan: z.string().default(""),
  // The plan held until the executor is picked on the plugin screen (contract 5).
  selectionPlan: z.string().default(""),
  // The in-chat executor picker was posted once the flow became federated (contract 5).
  pickerPosted: z.boolean().default(false),
  brainstorm: z.boolean().default(false),
  brainstormBaseline: z.array(z.string()).default([]),
  holdSeq: z.number().int().nonnegative().default(0),
  heldApproval: z.object({ id: z.number().int().positive(), inboxKey: z.string(), decisionHash: z.string(), summary: z.string(), handoff: z.string(), at: z.string() }).nullable().default(null),
  approvedHold: z.number().int().nonnegative().default(0),
  selectionDraft: executorSelectionSchema.nullable().default(null),
  pickerPostedFor: z.number().int().nonnegative().default(0),
  /** The in-chat mode card was offered once, after a turn that ended with the mode undecided. */
  modePickerPosted: z.boolean().default(false),
  resumeNote: z.string().default(""),
  generalHandoff: z.string().default(""),
  generalDelivery: z
    .object({
      id: z.string(),
      prompt: z.string(),
      stage: z.enum(["queued", "sending", "sent", "uncertain"]),
    })
    .nullable()
    .default(null),
  updatedAt: z.string(),
  lastPlan: z.string(),
  lastResult: z.string(),
  // The executor's instruction, kept outside pending so a lost delivery can be read back.
  lastInstruction: z.string().default(""),
  planFingerprint: z.string().default(""),
  repeatedPlans: z.number().int().nonnegative().default(0),
  wantsFederation: z.boolean().default(false),
  // Who asked the user something. The answer goes there, and a resume without one is refused.
  asker: z.enum(["plan", "execute", "reviewer"]).nullable().default(null),
  // An executor instruction parked while the planner's question about it is open.
  held: pendingSchema.nullable().default(null),
  repairs: z.number().int().nonnegative().default(0),
  quotaPause: quotaPauseSchema.nullable().default(null),
  transientPause: transientPauseSchema.nullable().default(null),
  recoveryCheck: z.object({
    attempts: z.number().int().nonnegative(),
    lastCheckedAt: z.number(),
    nextCheckAt: z.number(),
    reason: z.string(),
  }).nullable().optional(),
  baseline: baselineSchema.nullable().default(null),
  repositoryBaselines: z
    .array(z.object({ cwd: z.string(), snapshot: baselineSchema.nullable() }))
    .max(8)
    .default([]),
  memories: z
    .array(z.object({ sequence: z.number().int(), text: z.string() }))
    .max(50)
    .default([]),
  memorySequence: z.number().int().nonnegative().default(0),
  history: z.array(z.string()),
  processed: z.array(z.string()),
  inbox: inboxSchema.nullable(),
  pending: pendingSchema.nullable(),
});
export type Workflow = z.infer<typeof workflowSchema>;

/** Records stored by earlier contracts keep their exact shape: each key exists only once its feature ran. */
function withoutEmptyOptionals<T extends { followUp?: unknown; designPlans?: unknown }>(w: T): T {
  const copy = { ...w };
  for (const key of ["followUp", "designPlans"] as const) if (copy[key] === null || copy[key] === undefined) delete copy[key];
  return copy;
}

function describeExecutionStart(w: Workflow) {
  if (w.parallel?.approval && !w.parallel.execution) {
    const executor = [...new Set(Object.values(w.parallel.approval.selections).map(choice => choice.provider + "/" + choice.model))].join(", ");
    return { stage: "waiting" as const, executorSelected: true, reserved: true, executor,
      blocker: null, reason: w.detail, userAction: "" };
  }
  if (w.parallel?.execution) {
    const run=w.parallel.execution;
    const branches=Object.entries(run.branches).map(([id,b])=>id+" "+b.status);
    return {stage:"running", executorSelected:true,reserved:false,executor:branches.join(", "),blocker:null,
      reason:run.cleanupWarning || w.detail, userAction:"", branches};
  }
  const placement = w.placement;
  const reservation = capabilities(w).planReview && !w.approvedHold && w.implementationReserved && w.selectionDraft?.stage === "ready"
    ? w.selectionDraft : null;
  const reserved = reservation !== null;
  const selection = w.selection?.stage === "ready" ? w.selection : reservation;
  const executorSelected = selection !== null;
  const executor = selection?.provider && selection.model ? `${selection.provider}/${selection.model}` : "";
  const blocker = placement?.number ? { number: placement.number, title: placement.title } : null;
  const pending = w.pending?.role === "execute" ? w.pending : null;
  const stage =
    w.planReview.stage === "reviewing" || w.planReview.stage === "revising" ? "planReview"
      : placement?.stage === "waiting" ? "waiting"
      : placement?.stage === "choice" ? "choosing"
      : w.execute?.workspaceId && (pending?.stage === "sent" || (w.phase === "execute" && w.status === "active" && !w.pending)) ? "running"
      : !w.execute?.workspaceId && pending?.stage === "queued" ? "starting"
      : reserved ? "reserved"
      : w.mode === "federated" && w.selection && !executorSelected ? "selecting"
      : "notStarted";
  return {
    stage,
    executorSelected,
    reserved,
    executor,
    blocker,
    reason: placement?.reason ?? "",
    userAction: stage === "selecting" ? "Paseo에서 구현 담당을 선택하세요."
      : stage === "choosing" ? "Paseo에서 구현 시작 방법을 선택하세요." : "",
  };
}

/** Contract 3 keeps the original planner and shares the automatic role engine. */
function splitGeneral(w: Workflow): boolean {
  return capabilities(w).splitGeneral;
}
function automates(w: Workflow): boolean {
  return capabilities(w).automatic;
}

function generalView(w: Workflow): GeneralAgent | null {
  if (w.mode !== "general" || !w.plan) return null;
  if (capabilities(w).standalone) return configChoice(w.plan.config);
  return w.generalState.selected ?? (splitGeneral(w) ? null : configChoice(w.plan.config));
}

function isReadOnlyReview(
  w: Workflow,
  agentId: string,
  decision: Decision | undefined,
  evidence: TurnEvidence | undefined,
) {
  return (
    automates(w) &&
    agentId === w.plan?.id &&
    decision?.status === "complete" &&
    !!evidence &&
    !evidence.changed &&
    !evidence.pushes.length &&
    !pushPending(evidence.report)
  );
}

function preservesReviewedPush(w: Workflow, roots: string[], targets: PushTarget[] | undefined) {
  if (!targets?.length || !w.pushReceipt || w.invalidTargets) return false;
  const key = pushReviewKey(targets);
  return (
    w.pushReceipt.key === key &&
    pushReviewKey(w.pushTargets) === key &&
    w.repositories.every((repository) => roots.includes(repository)) &&
    targets.every((target) => roots.includes(target.repository))
  );
}

type Pending = NonNullable<Workflow["pending"]>;
const runtimeSchema = z.object({ parent: workflowSchema, children: z.array(workflowSchema) });
type ParallelRuntime = z.infer<typeof runtimeSchema>;
/** Everything a running follow-up review needs, kept where an earlier build neither reads nor writes. */
const authoritySchema = z.object({
  format: z.literal(FOLLOW_UP_FORMAT),
  id: z.string(),
  generation: z.number().int().positive(),
  hash: z.string(),
  marker: z.object({ lastInstruction: z.string(), processedLast: z.string(), executeId: z.string(), turns: z.number(), cycles: z.number() }).strict().optional(),
  runtime: z.object({
    status: z.enum(["active", "paused", "needs_input", "completed", "error"]), phase: z.enum(["plan", "execute", "review"]),
    pending: z.unknown(), inbox: z.unknown(), held: z.unknown(), asker: z.enum(["plan", "execute", "reviewer"]).nullable(),
    quotaPause: z.unknown(), transientPause: z.unknown(), selectionPlan: z.string(), detail: z.string(), followUp: followUpSchema,
  }).strict().optional(),
  /** The generation's final record: written in the save that ends it, so a rollback to an earlier build cannot lose it. */
  ended: followUpSchema.optional(),
}).strict().refine(record => !!record.runtime === !!record.marker && !!record.runtime !== !!record.ended, "권위 파일은 진행 기록 또는 종료 기록 중 하나여야 합니다");
type FollowUpAuthority = z.infer<typeof authoritySchema>;
/** Written into `detail`, a field every build keeps, so a missing authority file is never mistaken for no generation. */
const FOLLOW_UP_SENTINEL = /\[후속검토:(\d+)\]/;
const guardId = (id: string, role: Role) => `rollback-guard:${id}:${role}`;
const databaseSchema = z.object({
  parallelRuntime: z.record(z.string(), runtimeSchema).optional(),
  version: z.literal(1),
  // Counts one-time conversions of stored flows; see migrate().
  revision: z.number().int().nonnegative().default(0),
  // The last number given out before numbering went per project; kept for the earlier version.
  sequence: z.number().int().nonnegative().default(0),
  // The last number given out in each project.
  sequences: z.record(z.string(), z.number().int().nonnegative()).default({}),
  settings: settingsSchema,
  projects: z.record(z.string(), projectDefaultsSchema).default({}),
  workflows: z.array(z.preprocess((value) => {
    if (!value || typeof value !== "object") return value;
    const raw = value as Record<string, unknown>;
    // New runtime fields are parked outside legacy enums. Older builds load a safe wait.
    return raw.planReviewRuntime && typeof raw.planReviewRuntime === "object"
      ? { ...raw, ...raw.planReviewRuntime } : raw;
  }, workflowSchema)),
  archives: z.array(archiveEntrySchema).max(500).default([]),
});
export type Database = z.infer<typeof databaseSchema>;
export interface Snapshot {
  id: string;
  workspaceId: string;
  projectId: string;
  cwd: string;
  title: string;
  status: string;
  activeTurn?: boolean;
  archived: boolean;
  archivedAt?: string | null;
  permission: boolean;
  questions?: { id: string; input: unknown }[];
  usage: number | null;
  contextUsage?: ContextUsage | null;
  config?: PaseoAgentConfig;
}
export interface History {
  evidence?: TurnEvidence;
  compacted?: boolean;
  maintenance?: boolean;
  maintenanceId?: string;
  request?: string;
  goal?: string;
  auditRevision?: string;
  generalAnswers?: Partial<Record<GeneralQuestion, string>>;
  selectionAnswers?: ReturnType<typeof timelineSelections>;
  modeAnswer?: "general" | "federated";
  brainstormAnswer?: boolean;
  normalizedModeAnswer?: "general" | "federated";
  text: string;
  key: string;
  messageIds: string[];
  /** Provider turn of each user message, by message ID, when the timeline records turns. */
  messageTurns?: Record<string, string>;
  /** Provider turn of the newest timeline entry. */
  turnId?: string;
  failed: string | null;
  failureCode?: string;
}
export interface WorkflowPort {
  reviewerModes?(provider: "codex" | "claude", cwd: string): Promise<{ enabled: boolean; modes: string[] }>;
  federationAvailability?(cwd?: string): Promise<{ available: boolean; reason: string | null }>;
  models?(provider: "codex" | "claude", cwd: string): Promise<readonly ExecutorModel[]>;
  syncProjectTitles?(): Promise<void>;
  quotaAccount(provider: string): Promise<string | null>;
  /** A digest of the provider's stored login, or null when it cannot be observed; a change means the user logged in. */
  authFingerprint?(provider: string): Promise<string | null>;
  quotaAvailable(provider: string): Promise<boolean | null>;
  archiveInspection(workspaceIds: readonly string[]): Promise<ArchiveInspection>;

  workspaceName(workspaceId: string): Promise<string | null>;
  projectName(projectId: string, cwd?: string): Promise<string>;
  rename(workspaceId: string, title: string): Promise<void>;
  inspect(id: string): Promise<Snapshot | null>;
  create(
    workflow: Workflow,
    role: "plan" | "execute" | "reviewer",
    member: Member,
    marker?: boolean,
  ): Promise<string>;
  /** Creates (or returns, for the same workflow) the executor's worktree workspace. */
  createWorktree?(
    workflow: Workflow,
    baseBranch: string,
    marker?: boolean,
  ): Promise<{ workspaceId: string; path: string }>;
  createGeneral?(
    workflow: Workflow,
    transfer: NonNullable<Workflow["generalState"]["transfer"]>,
    mode: string,
  ): Promise<void>;
  generalNotice?(
    id: string,
    choice: GeneralAgent,
    message: string,
    noticeId: string,
    planner?: GeneralAgent,
  ): Promise<void>;
  /** Posts the executor picker card into the planner conversation. */
  executorPicker?(agentId: string, workflowId: string): Promise<void>;
  /** Unbudgeted underlying request: retain the in-flight entry until it actually settles. */
  ensurePickerCard?(agentId: string, workflowId: string, hold: { id: number; decisionHash: string }): Promise<boolean>;
  /** Posts the work-mode card into an undecided conversation. */
  modePicker?(agentId: string, workflowId: string): Promise<void>;
  placementPicker?(agentId: string, workflowId: string, blocker: { number: number; title: string }, generation?: number): Promise<void>;
  send(id: string, prompt: string, messageId: string): Promise<void>;
  /** Reads the latest turn. `through` is a message id the search must reach back to. */
  history(id: string, through?: string): Promise<History>;
  /** Resolves only the named response and rejects missing boundaries or later tool activity. */
  historicalPush?(agentId: string, messageId: string): Promise<{ turn: History; later: History[] }>;
  /** Strictly reads only the latest complete provider response for automatic verification. */
  pushAuditHistory?(agentId: string): Promise<History>;
  compact(id: string, messageId: string): Promise<void>;
}

export interface NotificationEvent {
  kind: "permission" | "stopped" | "completed" | "waiting";
  title: string;
  body: string;
  agentId: string;
  workspaceId: string;
}

const REVIEW =
  "구현 결과를 검토하세요. 규칙 30-verification 3.2–7절에 따라 handoff·impl-report와 실제 변경 파일·시험을 직접 확인하고, 설계 적합성(4.2)을 따로 판정한 뒤 작업 문서 폴더에 verdict.md를 쓰세요. 완료 조건 충족 시 complete, 부분 완료·미완료면 원인을 분류해 구체적 수정 계획과 함께 plan을 반환하세요.";
const REPAIR = "작업을 다시 하지 말고, 직전 응답의 결과를 그대로 반영한 상태 블록만 출력하세요.";
const INITIAL_REQUEST_READ = { attempts: 5, intervalMs: 300 } as const;

const CONTINUE = "중단된 지점부터 이어서 진행하세요. 이미 끝낸 작업은 반복하지 마세요.";
const HELD = " (전달 전인 실행 지시는 보류했습니다. 답변에 따라 계획 담당이 진행하거나 바꿉니다.)";

/** Messages this plugin delivers start with the flow id; anything else is the user's own text. */
function userText(request: string): string {
  return request.startsWith("작업 ID:") ? "" : request;
}
/** The planner's workspace is never recreated, so only what titles and pairing read is kept. */
function slimConfig(config: PaseoAgentConfig): PaseoAgentConfig {
  return {
    provider: config.provider,
    ...(config.modeId ? { modeId: config.modeId } : {}),
    ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
  };
}
function sameParallelFamily(a: Workflow, b: Workflow) {
  return a.parentId === b.id || b.parentId === a.id || (!!a.parentId && a.parentId === b.parentId);
}
function migrate(db: Database): Database {
  for (const w of db.workflows) {
    if (w.notifiedStatus === null) w.notifiedStatus = w.status;
    if (w.plan) w.plan.config = slimConfig(w.plan.config);
    if (w.processed.length > 200) w.processed.splice(0, w.processed.length - 200);
    if (db.revision < 3)
      for (const memory of w.memories)
        w.constraints[`remember:${createHash("sha256").update(memory.text).digest("hex")}`] = memory.text;
    if (db.revision < 1) adoptFlags(w);
    // Numbers were global before. Each project continues from its own highest until the
    // existing titles are renumbered.
    if (db.revision < 2)
      db.sequences[w.projectId] = Math.max(db.sequences[w.projectId] ?? 0, w.number);
  }
  db.revision = 3;
  return db;
}
/** Fills in, once, what flows stored before these fields existed must have meant. */
function adoptFlags(w: Workflow) {
  // A conversation without a planner was never a federation. Only the mode changes, so the
  // earlier version still treats these flows as it did if the plugin is rolled back.
  if (!w.plan && w.mode === "federated") w.mode = "general";
  // A wait without an unread turn came from a question, asked by the executor only if it
  // had already worked; and an unread turn from the agent holding the instruction is that
  // instruction's answer.
  if (w.status === "needs_input" && !w.inbox)
    w.asker = w.phase === "execute" && w.execute?.lastTurnKey ? "execute" : "plan";
  const holder = w.pending && w.pending.stage !== "queued" ? w[w.pending.role] : null;
  if (w.inbox && holder?.id === w.inbox.agentId) w.inbox.answers = true;
}

/** A workspace without a flow, as a script found it. */
interface Unmanaged {
  workspaceId: string;
  projectId: string;
  cwd?: string;
  provider: string;
  role: "plan" | "execute" | "reviewer" | null;
  title: string;
}
function nextNumber(sequences: Record<string, number>, projectId: string): number {
  sequences[projectId] = (sequences[projectId] ?? 0) + 1;
  return sequences[projectId];
}
/**
 * Gives every flow and flowless workspace its number within its project. Without `renumber`
 * a number already present stays. With it, each project counts from 1 in the order of the
 * old numbers, and whatever shared a number, or a legacy pair's title, still shares one.
 */
function numbering(db: Database, unmanaged: readonly Unmanaged[], renumber: boolean) {
  const entries = [
    ...db.workflows.map((w) => ({
      key: `flow:${w.id}`,
      projectId: w.projectId,
      old: w.number,
      pair: "",
    })),
    ...unmanaged.map((item) => ({
      key: `row:${item.workspaceId}`,
      projectId: item.projectId,
      old: Number(/^\S*\s*(?:CLAUDE|GPT|C|G)\[[^\]]*\]-(\d+)/iu.exec(item.title.trim())?.[1] ?? 0),
      pair: item.role ? stripTitleDecor(item.title) : "",
    })),
  ];
  const sequences: Record<string, number> = renumber ? {} : { ...db.sequences };
  const assigned = new Map<string, number>();
  const shared = new Map<string, number>();
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .toSorted((a, b) => (a.entry.old || Infinity) - (b.entry.old || Infinity) || a.index - b.index);
  for (const { entry } of ordered) {
    let slot = "";
    if (entry.old) slot = `${entry.projectId}\n#${entry.old}`;
    else if (entry.pair) slot = `${entry.projectId}\n${entry.pair}`;
    const number =
      (renumber ? 0 : entry.old) ||
      (slot && shared.get(slot)) ||
      nextNumber(sequences, entry.projectId);
    if (slot) shared.set(slot, number);
    assigned.set(entry.key, number);
  }
  return { sequences, of: (key: string) => assigned.get(key) ?? 0 };
}


/** Reported targets beyond the edit scope that this flow has not already receipted. */
function outsideScope(w: Workflow, next: PushTarget[]) {
  // Completion reports repeat their targets; an already-receipted identical
  // set was confirmed by its own turn's executions and needs no new ones.
  const key = pushReviewKey(next);
  if (w.pushReceipt?.key === key && key === pushReviewKey(w.pushTargets)) return false;
  return (
    !!w.repositories.length && next.some((target) => !w.repositories.includes(target.repository))
  );
}

export class WorkflowEngine {
  readonly store: JsonStore<Database>;
  private federation = { available: true, reason: null as string | null };
  private frozenSettings: unknown = structuredClone(recommendedSettings);
  private policyState: Awaited<ReturnType<OwnerPolicyStore["load"]>> | null = null;
  private database: Database | null = null;
  private loading: Promise<Database> | null = null;
  private readonly tickFailures = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private cleanupChecked = false;
  private pushTitlesChecked = false;
  private readonly pendingTitles = new Set<string>();
  // Display-only observations; compaction identity and deduplication remain durable.
  private readonly compressionReasons = new Map<string, string>();
  private readonly compacting = new Map<string, Promise<void>>();
  private readonly permissions = new Set<string>();
  // Flows showing a permission wait this tick; a second status line must not fight it.
  private readonly asking = new Set<string>();
  private readonly modeQuestions = new Map<string, { question: string; header?: string; review?: { question: string; header: string } }>();
  private readonly pickerInFlight = new Map<string, Promise<void>>();
  private savedDatabase: string | undefined;
  private readonly savedHandoffs = new Map<string, string>();
  private readonly scopeCache = new Map<string, Promise<string>>();
  private readonly managedRunner: ManagedPushRunner;
  private readonly managedExecutions = new Map<string, ManagedPush>();
  private readonly planReviewGate = new PlanReviewGate({
    port: () => this.port, settings: () => this.settings(),
    queue: (w, role, prompt, phase) => this.queue(w, role, prompt, phase),
    touch: (w, detail) => this.touch(w, detail),
    describeExecutionStart,
    startReserved: w => w.parallel?.enabled ? this.startReservedParallel(w) : this.startReservedImplementation(w),
    prepareMember: (w, role) => this.prepareMember(w, role),
    save: () => this.save(), seen: (w, key) => this.seen(w, key),
    vault: () => path.join(path.dirname(this.store.file), "follow-up"),
    deliver: (w, f) => this.deliver(w, f),
    lastTurn: (w, pending) => this.lastTurn(w, pending as Pending),
    failed: (w, f, turn, kind) => this.followUpFailed(w, f, turn, kind),
    resend: (w, f) => this.followUpResend(w, f),
    scopeProblems: (w, d) => this.followUpScope(w, d),
    ready: (w, d) => this.followUpReady(w, d),
    enact: (w, d, inbox, instruction) => this.followUpEnact(w, d, inbox, instruction),
  });
  private readonly archives = new Archives({
    lifecycle: () => this.lifecycle,
    port: () => this.port,
    db: () => this.db(),
    save: () => this.save(),
    serial: (work) => this.serial(work),
    settings: () => this.settings(),
    handoffPath: (w) => this.handoffPath(w),
    savedHandoffs: () => this.savedHandoffs,
  });
  private readonly pushAudit = new PushAudit({
    port: () => this.port,
    probe: () => this.probe,
    stopped: () => this.stopped,
    now: () => this.now(),
    save: () => this.save(),
    serial: (work) => this.serial(work),
    db: () => this.db(),
    setPushUnverified: (w, value) => this.setPushUnverified(w, value),
    queuePushReview: (w) => this.queuePushReview(w),
    pendingTitles: () => this.pendingTitles,
  });
  private readonly generalMode = new GeneralMode({
    port: () => this.port,
    db: () => this.db(),
    save: () => this.save(),
    touch: (w, detail) => this.touch(w, detail),
    settings: () => this.settings(),
    serial: (work) => this.serial(work),
    executorChoice: () => this.executorChoice,
    compacting: (agentId) => this.compacting.has(agentId),
    seen: (w, key) => this.seen(w, key),
    rememberProject: (w, executor) => this.rememberProject(w, executor),
    queue: (w, role, prompt, phase, instruction) => this.queue(w, role, prompt, phase, instruction),
    generalDefault: (cwd) => this.generalDefault(cwd),
    advance: (w) => this.advance(w),
    renameWorkspaces: (w, marker, keep) => this.renameWorkspaces(w, marker, keep),
    handoffPath: (w) => this.handoffPath(w),
    captureArtifacts: (w, text, evidence, agentId, turnKey) => this.captureArtifacts(w, text, evidence, agentId, turnKey),
    busyWriter: (w) => this.busyWriter(w),
    allowMode: (w, mode) => this.allowMode(w, mode),
    choosePlanningMode: (w, label, review) => this.choosePlanningMode(w, label, review),
    startBrainstorm: (w) => this.startBrainstorm(w),
  });
  private readonly worktreeCleanup = new WorktreeCleanup({
    lifecycle: () => this.lifecycle,
    port: () => this.port, probe: () => this.probe, db: () => this.db(), save: () => this.save(),
    settings: () => this.settings(), now: () => this.now(), stateFolder: () => path.dirname(this.store.file),
    touch: (w, detail) => this.touch(w, detail),
  });
  private readonly managedPushes = new ManagedPushes({
    // Read late: the runner is assigned in the constructor, after field initializers.
    runner: () => this.managedRunner,
    executions: () => this.managedExecutions,
    checking: () => this.managedChecking,
    port: () => this.port,
    probe: () => this.probe,
    stopped: () => this.stopped,
    serial: (work) => this.serial(work),
    db: () => this.db(),
    save: () => this.save(),
    now: () => this.now(),
    touch: (w, detail) => this.touch(w, detail),
    settings: () => this.settings(),
    invalidatePush: (w, progress) => this.invalidatePush(w, progress),
    setPushUnverified: (w, value) => this.setPushUnverified(w, value),
    renameWorkspaces: (w, marker) => this.renameWorkspaces(w, marker),
    cleanupWorktree: (w) => this.cleanupIntegrated(w),
    queuePushReview: (w) => this.queuePushReview(w),
    quiet: (snapshot) => this.quiet(snapshot),
    busyWriter: (w) => this.busyWriter(w),
    outcome: async (w) => this.outcomeOf(w, await this.db()),
  });
  private readonly executorChoice = new ExecutorChoice({
    port: () => this.port,
    save: () => this.save(),
    touch: (w, detail) => this.touch(w, detail),
    settings: () => this.settings(),
  });
  private readonly compaction = new Compaction({
    port: () => this.port,
    save: () => this.save(),
    touch: (w, detail) => this.touch(w, detail),
    serial: (work) => this.serial(work),
    settings: () => this.settings(),
    compacting: this.compacting,
    compressionReasons: this.compressionReasons,
  });
  private readonly recovery = new Recovery({
    port: () => this.port,
    now: () => this.now(),
    settings: () => this.settings(),
    touch: (w, detail) => this.touch(w, detail),
    resume: (w, message, automatic) => this.resume(w, message, automatic),
    limitDetail: (w) => this.limitDetail(w),
    compacting: (agentId) => this.compacting.has(agentId),
  });
  private readonly managedChecking = new Set<string>();
  constructor(
    file: string,
    private readonly port: WorkflowPort,
    private readonly notify: (event: NotificationEvent) => Promise<unknown> = async () => {},
    private readonly probe: RepoProbe | null = null,
    private readonly now: () => number = Date.now,
    managedRunner?: ManagedPushRunner,
    private readonly lifecycle = new WorkspaceLifecycle(),
    readonly policy = new OwnerPolicyStore(path.join(path.dirname(file), "owner", "policy.json")),
    private readonly parallelUpdate?: ParallelUpdate,
  ) {
    bindWorkspaceLifecycle(this.lifecycle, { db: () => this.db(), cleanupReadiness: w => this.worktreeCleanup.verifyForArchive(w) });
    this.managedRunner =
      managedRunner ?? new ManagedPushRunner(path.join(path.dirname(file), "pushes"));
    this.store = new JsonStore<Database>(
      file,
      () => ({
        version: 1,
        revision: 2,
        sequence: 0,
        sequences: {},
        settings: settingsSchema.parse({}),
        projects: {},
        workflows: [],
        archives: [],
      }),
      (v) => {
        const raw = v as Record<string, unknown>;
        this.frozenSettings = raw.settings;
        // Preserve the rollback snapshot verbatim; it is never an effective-setting source after migration.
        return databaseSchema.parse({ ...raw, settings: recommendedSettings });
      },
    );
  }
  private readonly savedParallelIds = new Set<string>();
  private readonly savedParallelV2Ids = new Set<string>();
  private readonly savedParallelV3Ids = new Set<string>();
  private readonly savedAuthorityIds = new Set<string>();

  private parallelStore(id: string, version: 1 | 2 | 3 = 1) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("병렬 작업 ID 오류");
    return new JsonStore<ParallelRuntime | null>(
      path.join(path.dirname(this.store.file), ({ 1: "parallel", 2: "parallel-v2", 3: "parallel-v3" })[version], id + ".json"),
      () => null, value => runtimeSchema.parse(value),
    );
  }

  private async restoreParallel(db: Database) {
    const restored: Workflow[] = [];
    for (const projected of db.workflows) {
      const { id } = projected;
      if (projected.contract < 8 || projected.plan?.id !== guardId(id, "plan")) {
        restored.push(projected);
        continue;
      }
      const inline = db.parallelRuntime?.[id];
      const legacy = inline ?? await this.parallelStore(id).read();
      const replacement = await this.parallelStore(id, 2).read();
      const isolated = projected.contract >= 9 ? await this.parallelStore(id, 3).read() : null;
      if (legacy && replacement && (replacement.parent.parallel?.approval || replacement.children.length ||
          replacement.parent.parallel?.successor || replacement.parent.parallel?.firstPlanRequest))
        throw new Error("실행 가능한 구·신 병렬 가족 기록이 겹칩니다. 두 기록을 보존합니다.");
      if (isolated && (legacy || replacement))
        throw new Error("격리 사물함과 구 병렬 가족 기록이 겹칩니다. 두 기록을 보존합니다.");
      const current = isolated ?? (legacy ? null : replacement);
      const runtime = legacy ?? current;
      if (!runtime) {
        projected.status = "needs_input";
        projected.pending = null;
        projected.inbox = null;
        projected.detail = "갈래 기록 없음, worktree는 보존됨";
        restored.push(projected);
        continue;
      }
      if (runtime.parent.id !== id || runtime.children.some(child => child.parentId !== id))
        throw new Error("병렬 작업 복구 사본의 부모 ID가 다릅니다.");
      if (current) {
        if (current.parent.parallel?.runtimeVersion !== (isolated ? 3 : 2))
          throw new Error("병렬 작업의 저장 계약을 확인할 수 없습니다.");
        const p = current.parent.parallel;
        if (p.updateReceipt) {
          if (await this.parallelUpdate?.updated(p.updateReceipt).catch(() => false)) {
            delete p.updateReceipt;
          } else {
            p.rollbackRecovery = true;
            this.touch(current.parent, "업데이트 회차의 성공을 확인하지 못했습니다. 수신 내역을 확인하고 복구를 승인하세요.");
          }
        }
        const offlineBackup = await this.parallelUpdate?.offlineBackup(id);
        if (offlineBackup && offlineBackup !== p.acknowledgedOfflineBackup) {
          p.rollbackRecovery = true;
          this.touch(current.parent, "수동 롤백 백업과 현재 상태를 확인했습니다. 이어가기 전에 복구를 확인하세요.");
        }
        (isolated ? this.savedParallelV3Ids : this.savedParallelV2Ids).add(id);
      } else this.savedParallelIds.add(id);
      const family = [runtime.parent, ...runtime.children];
      if (!inline && !current) for (const member of family) {
        member.status = "paused";
        member.detail = "롤백 뒤 복구: 상태 확인 필요";
        member.quotaPause = null;
        member.transientPause = null;
      }
      restored.push(...family);
    }
    db.workflows = restored;
    delete db.parallelRuntime;
    return db;
  }

  private async db(): Promise<Database> {
    // A failed load (transient I/O, a bad file being repaired) is retried on the next call.
    this.loading ??= this.store
      .read()
      .then(db => this.restoreParallel(db))
      .then(db => this.restoreFollowUps(db))
      .then(migrate)
      .catch((error: unknown) => {
        this.loading = null;
        throw error;
      });
    const db = (this.database ??= await this.loading);
    this.policyState = await this.policy.load(this.frozenSettings === undefined ? undefined
      : { settings: this.frozenSettings, source: this.store.file });
    db.settings = this.policyState.settings;
    return db;
  }
  private followUpVault() {
    return path.join(path.dirname(this.store.file), "follow-up");
  }
  private authorityStore(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("작업 ID 오류");
    return new JsonStore<FollowUpAuthority | null>(path.join(this.followUpVault(), id + ".json"), () => null, value => authoritySchema.parse(value));
  }
  /** A general job whose follow-up review is running keeps its runtime in the authority file only. */
  private followUpRuntime(w: Workflow) {
    return capabilities(w).followUpReview && !w.parallel?.enabled && !!w.followUp && FOLLOW_UP_ACTIVE.includes(w.followUp.stage);
  }
  /** A general job with any follow-up generation keeps its authority file; ended ones hold only the final record. */
  private followUpRecorded(w: Workflow) {
    return capabilities(w).followUpReview && !w.parallel?.enabled && !w.parentId && !!w.followUp && !FOLLOW_UP_ACTIVE.includes(w.followUp.stage) && w.followUp.stage !== "stopped";
  }
  private followUpEndedRecord(w: Workflow): FollowUpAuthority {
    return { format: FOLLOW_UP_FORMAT, id: w.id, generation: w.followUp!.generation, hash: w.followUp!.version?.hash ?? "", ended: w.followUp! };
  }
  private followUpAuthority(w: Workflow): FollowUpAuthority {
    return {
      format: FOLLOW_UP_FORMAT, id: w.id, generation: w.followUp!.generation, hash: w.followUp!.version?.hash ?? "",
      marker: { lastInstruction: w.lastInstruction, processedLast: w.processed.at(-1) ?? "", executeId: w.execute?.id ?? "", turns: w.turns, cycles: w.cycles },
      runtime: { status: w.status, phase: w.phase, pending: w.pending, inbox: w.inbox, held: w.held, asker: w.asker,
        quotaPause: w.quotaPause, transientPause: w.transientPause, selectionPlan: w.selectionPlan, detail: w.detail, followUp: w.followUp! },
    };
  }
  /** What an earlier build is allowed to see while the review runs: a wait that dispatches nothing. */
  private followUpSafeWait(w: Workflow) {
    return { ...w, followUp: null, status: "needs_input" as const, pending: null, inbox: null, held: null, asker: "plan" as const,
      quotaPause: null, transientPause: null, selectionPlan: "",
      detail: `후속 계획 검토가 진행 중입니다. 새 버전에서만 이어집니다. [후속검토:${w.followUp!.generation}]` };
  }
  /**
   * Re-reads a running review after a restart or an upgrade. The state is resumed only when the
   * authority file and the main record agree on everything an earlier build could have changed.
   */
  private async restoreFollowUps(db: Database) {
    for (const w of db.workflows) {
      if (!capabilities(w).followUpReview || w.parentId || w.parallel?.enabled || w.followUp) continue;
      const sentinel = FOLLOW_UP_SENTINEL.exec(w.detail)?.[1];
      let stop = "";
      let record: FollowUpAuthority | null = null;
      try {
        record = await this.authorityStore(w.id).read();
      } catch (error) {
        stop = `후속 검토 기록을 읽지 못했습니다(${error instanceof Error ? error.message.slice(0, 120) : "형식 오류"}). 파일은 그대로 보존했습니다.`;
      }
      if (!stop && !record) {
        if (!sentinel) continue;
        stop = "후속 검토 기록 파일이 없어 이어갈 수 없습니다.";
      } else if (!stop && record?.ended) {
        // A finished generation: the main record is the job's truth; only the generation itself is brought back,
        // so an earlier build that dropped the key cannot make the next generation reuse a number.
        if (record.id !== w.id || record.generation !== record.ended.generation) stop = "후속 검토 종료 기록의 작업 ID 또는 세대가 맞지 않습니다.";
        else if (sentinel) stop = "종료된 후속 검토 기록이 있으나 작업 기록은 진행 중 상태로 남아 있습니다.";
        else { w.followUp = record.ended; this.savedAuthorityIds.add(w.id); continue; }
      } else if (!stop && record?.runtime && record.marker) {
        if (!FOLLOW_UP_ACTIVE.includes(record.runtime.followUp.stage)) continue;
        const m = record.marker;
        if (record.id !== w.id) stop = "후속 검토 기록의 작업 ID가 다릅니다.";
        else if (record.generation !== record.runtime.followUp.generation || record.hash !== (record.runtime.followUp.version?.hash ?? ""))
          stop = "후속 검토 기록의 세대 또는 버전 지문이 맞지 않습니다.";
        else if (w.status !== "needs_input" || w.pending || w.inbox || m.lastInstruction !== w.lastInstruction || m.processedLast !== (w.processed.at(-1) ?? "") ||
          m.executeId !== (w.execute?.id ?? "") || m.turns !== w.turns || m.cycles !== w.cycles)
          stop = "이전 버전이 실행되는 동안 작업이 진행되어 후속 검토 기록과 맞지 않습니다.";
      }
      if (stop) {
        const generation = record?.runtime?.followUp.generation ?? record?.ended?.generation ?? Number(sentinel ?? 1);
        w.followUp = followUpSchema.parse({ generation, stage: "stopped", maxRounds: w.planReview.maxRounds, path: w.planReview.path, reason: stop,
          action: "후속 계획을 새 검토 요청으로 다시 제출하려면 먼저 이 세대를 취소하세요." });
        w.status = "needs_input"; w.asker = "plan"; w.pending = null; w.inbox = null; w.held = null;
        w.detail = `후속 계획 검토가 멈췄습니다: ${stop}`;
        continue;
      }
      const runtime = record!.runtime!;
      Object.assign(w, { status: runtime.status, phase: runtime.phase, pending: runtime.pending, inbox: runtime.inbox, held: runtime.held,
        asker: runtime.asker, quotaPause: runtime.quotaPause, transientPause: runtime.transientPause, selectionPlan: runtime.selectionPlan,
        detail: runtime.detail, followUp: runtime.followUp });
      this.savedAuthorityIds.add(w.id);
    }
    return db;
  }
  /** What a plan asks for, compared with the executor, repositories and Git basis the user already approved. */
  private async followUpScope(w: Workflow, d: Decision): Promise<string[]> {
    const reasons: string[] = [];
    const run = w.parallel?.execution;
    const branch = run ? d.branch ?? run.reviewing ?? "" : "";
    const child = run && branch ? (await this.db()).workflows.find(row => row.id === run.branches[branch]?.childId) : null;
    const executor = (child ?? w).execute;
    if (d.executorModel && executor && d.executorModel !== executor.config.provider)
      reasons.push(`구현 모델이 ${executor.config.provider}에서 ${d.executorModel}로 바뀝니다.`);
    if (d.executorThinking !== undefined && executor && d.executorThinking !== (executor.config.thinkingOptionId ?? ""))
      reasons.push(`구현 추론이 ${executor.config.thinkingOptionId ?? "기본값"}에서 ${d.executorThinking}로 바뀝니다.`);
    const same = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    if (d.repositories && !same(d.repositories, w.repositories)) reasons.push("저장소 집합이 바뀝니다.");
    if (d.pushTargets && w.pushTargets.length && pushReviewKey(d.pushTargets) !== pushReviewKey(w.pushTargets)) reasons.push("Git 기준(푸시 대상)이 바뀝니다.");
    const plan = w.parallel?.plan;
    if (plan && d.requiredBaseCommit && d.requiredBaseCommit !== plan.requiredBaseCommit) reasons.push("Git 기준 커밋이 바뀝니다.");
    if (plan && d.branches && !same(d.branches.map(row => row.id), plan.branches.map(row => row.id))) reasons.push("갈래 구성이 바뀝니다.");
    return reasons;
  }
  /** Whether the flow the reviewed plan targets can take its instruction now; `limit` explains a hold by the cycle limit. */
  private async followUpReady(w: Workflow, d: Decision): Promise<{ ok: boolean; limit?: string }> {
    const run = w.parallel?.execution;
    if (run) {
      const id = d.branch ?? run.reviewing;
      const state = id ? run.branches[id] : undefined;
      return { ok: !!state && ["review", "accepted"].includes(state.status) && (!run.reviewing || run.reviewing === id) };
    }
    if (!(w.status === "active" && !w.pending && !w.inbox && !(w.planConflict && w.planConflict.stage !== "resolved"))) return { ok: false };
    const settings = await this.startSettings(w.cwd, w.plan?.config.provider ?? "claude");
    if (w.cycles >= settings.maxCycles) return { ok: false, limit: this.limitDetail(w) };
    return { ok: true };
  }
  /** Hands the passed plan to the flow's own path; true only when the executor's instruction is really queued. */
  private async followUpEnact(w: Workflow, d: Decision, inbox: Inbox, instruction: string): Promise<boolean> {
    if (w.parallel?.execution) {
      const run = w.parallel.execution;
      const id = d.branch ?? run.reviewing ?? "";
      delete run.approvedTarget;
      await this.parallelDecision(w, d);
      return !!id && run.branches[id]?.status === "running";
    }
    await this.plan(w, d, `${d.summary}\n${d.handoff}\n검증:\n${d.checks.join("\n")}`, inbox, false);
    const queued = w.pending?.role === "execute" && w.pending.prompt.startsWith(d.next);
    // The executor's text carries the fixed copies; the flow still compares against the planner's own instruction.
    if (queued) w.lastInstruction = instruction;
    return queued;
  }
  /** A view of the flow whose `pending` is the follow-up channel's message, so recovery code reads the right slot. */
  private channelView(w: Workflow, f: FollowUp): Workflow {
    return new Proxy(w, {
      get: (target, key) => key === "pending" ? (f.pending as unknown as Pending | null) : Reflect.get(target, key),
      set: (target, key, value) => {
        if (key === "pending") f.pending = value as FollowUp["pending"];
        else Reflect.set(target, key, value);
        return true;
      },
    });
  }
  /**
   * A failed follow-up turn goes through the same usage-limit and transient-error recovery as every other turn.
   * The failed message stays in its slot as a resend of the same role and purpose; "auto" means the engine
   * resumes it by itself, "user" means a person has to decide.
   */
  private async followUpFailed(w: Workflow, f: FollowUp, turn: Inbox, kind: "turn" | "error"): Promise<"auto" | "user"> {
    const failed = f.pending!;
    const view = this.channelView(w, f);
    const role = failed.role;
    if (kind === "turn") await this.recovery.quotaFailure(view, role, turn);
    if (!w.quotaPause && !turn.canceled) await this.recovery.recordTransient(view, role, turn.failed ?? "", kind, turn.failureCode, failed as unknown as Pending);
    const recovery = w.quotaPause ?? w.transientPause;
    // A send that failed may still have arrived: its message stays as it is and the engine settles it from the conversation.
    if (kind === "turn") f.pending = { ...failed, id: randomUUID(), stage: "queued", retry: true, deliveryHash: undefined,
      budgetCharged: recovery ? recoveryCharged(recovery) : true, sourcePendingId: recovery?.sourcePendingId ?? failed.sourcePendingId ?? failed.id };
    if (!recovery) return "user";
    w.status = "paused";
    this.recovery.describeTransient(w);
    this.recovery.describeQuota(w);
    return "auto";
  }
  /** The user's retry of a delivery whose arrival is unknown: only a conversation without the message gets it again. */
  private async followUpResend(w: Workflow, f: FollowUp) {
    const pending = f.pending;
    if (!pending || pending.stage !== "sending") return;
    const member = w[pending.role];
    if (!member) throw new Error("다음 담당 대화가 없습니다.");
    const snapshot = await this.port.inspect(member.id);
    if (!snapshot || snapshot.archived) throw new Error("다음 담당 대화를 사용할 수 없습니다.");
    if (!this.receptive(snapshot)) throw new Error("담당 대화가 아직 응답 중입니다. 응답이 끝난 뒤 다시 확인하세요.");
    const history = await this.port.history(member.id, pending.id);
    if (this.deliveryReceipt(pending, history)) pending.stage = "sent";
    else { pending.budgetCharged = pendingCharged(pending as unknown as Pending); pending.stage = "queued"; }
  }
  followUpAction(input: { id: string; action: "approve" | "reject" | "retry" | "extra" | "cancel" | "reviewer";
    provider?: "codex" | "claude"; model?: string; thinking?: string }) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(row => row.id === input.id);
      if (!w || !capabilities(w).followUpReview) return { ok: false, detail: "후속 계획 검토 대상 작업이 아닙니다." };
      if (w.parallel?.rollbackRecovery) return { ok: false, detail: w.detail };
      try {
        if (input.action === "reviewer") {
          if (!input.provider || !input.model) return { ok: false, detail: "검증 제품·모델을 선택하세요." };
          await this.planReviewGate.chooseFollowUpReviewer(w, { provider: input.provider, model: input.model, thinking: input.thinking });
          const result = await this.planReviewGate.followUpAct(w, "retry");
          await this.save();
          return result;
        }
        const result = await this.planReviewGate.followUpAct(w, input.action);
        await this.save();
        await this.planReviewGate.followUpStep(w);
        if (w.status === "active") await this.advance(w);
        return result;
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    });
  }
  private handoffPath(w: Workflow) {
    return path.join(path.dirname(this.store.file), "handoffs", `${w.id}.json`);
  }
  private markWriterWaits(db: Database, events: NotificationEvent[]) {
    const marked: [Workflow, string][] = [];
    for (const w of db.workflows) {
      if (
        automates(w) &&
        w.status === "active" &&
        w.pending?.stage === "queued" &&
        w.writerWait &&
        w.writerWait.key !== w.notifiedWriterWait
      ) {
        marked.push([w, w.notifiedWriterWait]);
        w.notifiedWriterWait = w.writerWait.key;
        const member = w.plan ?? w.execute;
        if (db.settings.notifyStopped && member)
          events.push({
            kind: "waiting",
            title: `진행 예정 · #${w.number} ${w.title}`,
            body: w.writerWait.text,
            agentId: member.id,
            workspaceId: member.workspaceId ?? "",
          });
      }
    }
    return marked;
  }
  /** What a parallel task came to; the cards, the notification and the push approval all read this. Null outside contract 9. */
  private outcomeOf(w: Workflow, db: Database): ParallelOutcome | null {
    const p = w.parallel;
    if (!p?.execution || !p.plan || w.contract < 9) return null;
    const run = p.execution;
    const branches = p.plan.branches.map(({ id, dependsOn }) => {
      const state = run.branches[id], child = db.workflows.find(row => row.id === state.childId);
      const launch = state.launch;
      return { id, dependsOn, status: state.status, received: !!child && !!launch && !(child.pending?.id === launch.deliveryId && child.pending.stage !== "sent"),
        repairs: state.repairs ?? 0, login: child?.status === "paused" ? child.transientPause?.auth?.provider ?? null : null,
        loginCheckAt: child?.status === "paused" && child.transientPause?.auth && !child.transientPause.auth.fingerprint ? child.transientPause.nextCheckAt : null, childStatus: child?.status ?? null,
        tip: state.acceptedSha ?? state.tip, worktree: child?.worktree?.path ?? launch?.path ?? "", ...(state.incomplete ? { incomplete: state.incomplete } : {}) };
    });
    // A public candidate is read from the one judgement of server/parallel-integration.ts, kept with the task; a judgement of
    // another target (an earlier candidate) is not one of this push.
    const publicVerdict = run.publicVerdict && run.publicVerdict.key === pushReviewKey(w.pushTargets) ? run.publicVerdict : null;
    return parallelOutcome({ status: w.status, detail: w.detail, required: p.plan.requiredChecks, branches, verification: w.verification, pushTargets: w.pushTargets, publicVerdict,
      verdictIssue: w.verdictIssue, verdictCondition: w.verdict?.condition ?? "", integrationWorktree: w.worktree?.path ?? "", summary: w.finalSummary ?? "",
      stopped: ["needs_input", "paused", "error"].includes(w.status) });
  }
  private async save() {
    const db = await this.db();
    const events: NotificationEvent[] = [];
    const ledger: [Workflow, number][] = [];
    const marked: [Workflow, Workflow["notifiedStatus"]][] = [];
    const markedWaits = this.markWriterWaits(db, events);
    for (const w of db.workflows) {
      if (w.notifiedStatus === w.status) continue;
      const previous = w.notifiedStatus;
      marked.push([w, previous]);
      w.notifiedStatus = w.status;
      let kind: NotificationEvent["kind"] | null = null;
      if (
        previous === "active" &&
        ["paused", "needs_input", "error"].includes(w.status) &&
        db.settings.notifyStopped &&
        !(w.quotaPause?.attempts || w.transientPause?.attempts)
      )
        kind = "stopped";
      else if (w.status === "completed" && (w.cycles >= 1 || (w.contract >= 9 && !!w.parallel?.execution)) && db.settings.notifyCompleted)
        kind = "completed";
      const member = w.plan ?? w.execute;
      const queuedReview = w.parentId && w.branchId && db.workflows.find(p=>p.id===w.parentId)?.parallel?.execution?.branches[w.branchId]?.status === "review";
      let key = "";
      if (kind && w.contract >= 9) {
        // One result for a parallel task, from the one judgement: a branch never reports on its own, and a task that is not
        // finished and verified is never announced as complete. The same result is not announced twice, even after a restart.
        const parent = w.parentId ? db.workflows.find(p => p.id === w.parentId) : null;
        const outcome = this.outcomeOf(parent ?? w, db);
        if (parent && outcome) kind = kind === "completed" || outcome.progress.failed.includes(w.branchId ?? "") ? null : kind;
        else if (outcome) {
          if (kind === "completed" && outcome.state !== "completed") kind = "stopped";
          key = `${kind}:${outcome.result?.commit ?? outcome.incomplete?.cause ?? w.detail}${outcome.result?.public ? ":" + outcome.result.public.commit : ""}`.slice(0, 300);
          if (w.notices?.some(row => row.key === key)) kind = null;
        }
      }
      if (kind && member && automates(w) && !(queuedReview && w.status === "needs_input")) {
        if (w.contract >= 9 && w.parallel?.execution) {
          ledger.push([w, w.notices?.length ?? 0]);
          w.notices = [...(w.notices ?? []), { kind, key, at: new Date().toISOString() }].slice(-30);
        }
        events.push({
          kind,
          title: `${kind === "stopped" ? "작업 중단" : "작업 완료"} · ${w.title}${w.branchId ? " · 갈래 " + w.branchId : ""}`,
          body: w.detail,
          agentId: member.id,
          workspaceId: member.workspaceId ?? "",
        });
      }
    }
    // Contract 5 offers the picker as soon as the flow is federated, not after the plan.
    const pickers = db.workflows.filter(
      (w) => capabilities(w).screenSelection && !capabilities(w).firstPlanGate && !w.pickerPosted && w.plan && !w.execute &&
        w.status !== "completed" && !this.executorChoice.selectedExecutor(w),
    );
    for (const w of pickers) w.pickerPosted = true;
    const parallelRuntime: Record<string, ParallelRuntime> = {};
    const parallelV2: Record<string, ParallelRuntime> = {};
    const parallelV3: Record<string, ParallelRuntime> = {};
    const authorities: Record<string, FollowUpAuthority> = {};
    const roots = db.workflows.filter(w => !w.parentId);
    const persisted = { ...db, settings: this.frozenSettings, workflows: roots.map(w => {
      if (capabilities(w).parallel && w.parallel?.enabled) {
        // Contract 9 families never touch the folders an earlier build reads.
        const families = w.contract >= 9 ? parallelV3 : w.parallel.runtimeVersion === 2 ? parallelV2 : parallelRuntime;
        families[w.id] = { parent: withoutEmptyOptionals(w), children: db.workflows.filter(child => child.parentId === w.id).map(withoutEmptyOptionals) };
        const guard = (role: Role) => w[role] && { ...w[role], id: guardId(w.id, role) };
        return { ...w, parallel: undefined, plan: guard("plan"), execute: guard("execute"), reviewer: guard("reviewer"),
          status: "needs_input", pending: null, inbox: null, held: null, asker: "plan", quotaPause: null,
          transientPause: null, selectionPlan: "", detail: "병렬개발 작업은 새 버전에서만 이어집니다" };
      }
      if (this.followUpRuntime(w)) {
        authorities[w.id] = this.followUpAuthority(w);
        return this.followUpSafeWait(w);
      }
      if (this.followUpRecorded(w)) authorities[w.id] = this.followUpEndedRecord(w);
      const reviewerRuntime = w.pending?.role === "reviewer" || w.asker === "reviewer" || w.quotaPause?.role === "reviewer" || w.transientPause?.role === "reviewer" || w.held?.role === "reviewer";
      if (!reviewerRuntime && (!capabilities(w).planReview || !this.firstPlan(w) || w.reviewSelection.enabled === false)) return w;
      // One authoritative runtime snapshot. Legacy fields are only a rollback-safe projection;
      // they cannot dispatch either a reviewer or an unapproved executor after rollback.
      return { ...w, status: "needs_input", pending: null, inbox: null, held: null,
        asker: "plan", quotaPause: null, transientPause: null, selectionPlan: "",
        planReviewRuntime: { status: w.status, pending: w.pending, inbox: w.inbox, held: w.held,
          asker: w.asker, quotaPause: w.quotaPause, transientPause: w.transientPause, selectionPlan: w.selectionPlan } };
    }) };
    persisted.workflows = persisted.workflows.map(withoutEmptyOptionals);
    if (Object.keys(parallelRuntime).length) persisted.parallelRuntime = parallelRuntime;
    const serialized = JSON.stringify([persisted, parallelV2, parallelV3, authorities]);
    if (serialized !== this.savedDatabase) {
      try {
        for (const [id, runtime] of Object.entries(parallelV2)) {
          await this.parallelStore(id, 2).write(runtime);
          this.savedParallelV2Ids.add(id);
          if (this.savedParallelIds.has(id)) {
            await rm(this.parallelStore(id).file, { force: true });
            this.savedParallelIds.delete(id);
          }
        }
        for (const [id, runtime] of Object.entries(parallelV3)) {
          await this.parallelStore(id, 3).write(runtime);
          this.savedParallelV3Ids.add(id);
        }
        for (const [id, record] of Object.entries(authorities)) {
          await this.authorityStore(id).write(record);
          this.savedAuthorityIds.add(id);
        }
        for (const [id, runtime] of Object.entries(parallelRuntime)) {
          await this.parallelStore(id).write(runtime);
          this.savedParallelIds.add(id);
        }
        await this.store.write(persisted as Database);
        for (const id of this.savedParallelIds) {
          if (!db.workflows.some(w => w.id === id)) {
            await rm(this.parallelStore(id).file, { force: true });
            this.savedParallelIds.delete(id);
          }
        }
        for (const id of this.savedParallelV2Ids) {
          if (!db.workflows.some(w => w.id === id)) {
            await rm(this.parallelStore(id, 2).file, { force: true });
            this.savedParallelV2Ids.delete(id);
          }
        }
        for (const id of this.savedParallelV3Ids) {
          if (!db.workflows.some(w => w.id === id)) {
            await rm(this.parallelStore(id, 3).file, { force: true });
            this.savedParallelV3Ids.delete(id);
          }
        }
        for (const id of this.savedAuthorityIds) {
          if (!db.workflows.some(w => w.id === id)) {
            await rm(this.authorityStore(id).file, { force: true });
            await rm(path.join(this.followUpVault(), id), { recursive: true, force: true });
            this.savedAuthorityIds.delete(id);
          }
        }
      } catch (error) {
        // Unsent notifications stay pending for the next successful save.
        for (const [w, previous] of marked) w.notifiedStatus = previous;
        for (const [w, length] of ledger) w.notices = w.notices?.slice(0, length);
        for (const w of pickers) w.pickerPosted = false;
        markedWaits.forEach(([w, previous]) => {
          w.notifiedWriterWait = previous;
        });
        throw error;
      }
      this.savedDatabase = serialized;
    }
    for (const event of events) this.dispatch(event);
    // A failed post leaves the plan card and dashboard pickers as the fallback.
    for (const w of pickers) void this.port.executorPicker?.(w.plan!.id, w.id).catch(() => {});
    for (const w of db.workflows) {
      const earlyCard = capabilities(w).planReview && w.pickerPosted && w.pickerPostedFor === 0;
      if (this.firstPlan(w) && (this.earlyReviewPicker(w) || earlyCard)) {
        if (!w.pickerPosted) void this.ensurePickerCard(w.id, 0);
      } else if (this.firstPlan(w) && w.heldApproval && w.pickerPostedFor !== w.heldApproval.id)
        void this.ensurePickerCard(w.id, w.heldApproval.id);
      await this.saveHandoff(w);
    }
  }
  private earlyReviewPicker(w: Workflow) {
    return capabilities(w).planReview && !w.parallel?.enabled && w.mode === "federated";
  }
  private firstPlan(w: Workflow) {
    return (
      capabilities(w).firstPlanGate &&
      !w.parallel?.execution &&
      !w.parentId &&
      !w.execute &&
      !w.lastInstruction
    );
  }
  private invalidateApproval(w: Workflow) {
    if (!this.firstPlan(w)) return;
    if (w.parallel?.enabled) {
      delete w.parallel.approval;
      w.parallel.selections = {};
      w.parallel.commonChoice = null;
    }
    if (w.approvedHold && w.selection) w.selectionDraft = structuredClone(w.selection);
    w.selection = executorSelectionSchema.parse({});
    w.heldApproval = null;
    w.approvedHold = 0;
  }
  private ensurePickerCard(workflowId: string, holdId: number): Promise<void> {
    const key = `${workflowId}:${holdId}`;
    const running = this.pickerInFlight.get(key);
    if (running) return running;
    const request = (async () => {
      const w = (await this.db()).workflows.find(w => w.id === workflowId);
      if (!w?.plan || !this.port.ensurePickerCard) return;
      const early = holdId === 0 && this.earlyReviewPicker(w);
      if (!early && w.heldApproval?.id !== holdId) return;
      const posted = await this.port.ensurePickerCard(w.plan.id, w.id, early ? { id: 0, decisionHash: "" } : { ...w.heldApproval! });
      if (posted) await this.serial(async () => {
        if (early) {
          w.pickerPosted = true;
          w.pickerPostedFor = 0;
        } else {
          if (w.heldApproval?.id !== holdId) return;
          w.pickerPostedFor = holdId;
        }
        await this.save();
      });
    })().catch(() => {}).finally(() => { this.pickerInFlight.delete(key); });
    this.pickerInFlight.set(key, request);
    return request;
  }
  private async brainstormDirty(w: Workflow): Promise<string[]> {
    const snapshot = await this.probe?.snapshot(w.cwd).catch(() => null);
    if (!snapshot || snapshot.incomplete) return [];
    // Ignore file-size/mtime changes on paths that were already dirty at entry.
    return [...snapshot.dirty.map(row => row.split("\t")[0]),
      ...(snapshot.repositories ?? []).flatMap(repo => repo.dirty.map(row => `${repo.name}/${row.split("\t")[0]}`))];
  }
  private async startBrainstorm(w: Workflow) {
    if (!capabilities(w).brainstorm || w.brainstorm) return;
    w.brainstormBaseline = await this.brainstormDirty(w);
    w.brainstorm = true;
    w.modePickerPosted = true;
    this.touch(w, "브레인스토밍: 파일을 바꾸지 않고 논의·조사합니다. 규칙 15-design-guide 5절을 따르세요.");
    await this.save();
  }
  private async warnBrainstormChanges(w: Workflow) {
    if (!capabilities(w).brainstorm || !w.brainstorm) return;
    const dirty = await this.brainstormDirty(w);
    const added = dirty.filter(row => !w.brainstormBaseline.includes(row));
    if (!added.length) return;
    w.brainstormBaseline = [...new Set([...w.brainstormBaseline, ...dirty])];
    const detail = "브레인스토밍 중 저장소 변경이 늘었습니다. 파일을 바꾸지 않고 논의·조사하세요.";
    this.touch(w, detail);
    if (w.plan) this.dispatch({ kind: "stopped", title: `브레인스토밍 변경 확인 · ${w.title}`, body: detail, agentId: w.plan.id, workspaceId: w.plan.workspaceId ?? "" });
    await this.save();
  }
  private async saveHandoff(w: Workflow) {
    const artifact = new JsonStore<unknown>(
      this.handoffPath(w),
      () => null,
      (value) => value,
    );
    const handoff = {
      id: w.id,
      planConflict: w.planConflict,
      planIssue: w.planIssue,
      selection: w.selection,
      executionStart: describeExecutionStart(w),
      goal: w.goal,
      cwd: w.cwd,
      status: w.status,
      mode: w.mode,
      detail: w.detail,
      lastPlan: w.lastPlan,
      lastInstruction: w.lastInstruction,
      lastResult: w.lastResult,
      planHandoff: w.plan?.handoff,
      executeHandoff: w.execute?.handoff,
      reviewerHandoff: w.reviewer?.handoff, reviewSelection: w.reviewSelection, planReview: w.planReview,
      remember: w.memories.map((item) => item.text),
      constraints: w.constraints,
      repositories: w.repositories,
      pushTargets: w.pushTargets,
      pushCheck: w.pushCheck,
      verification: w.verification,
      generalHandoff: w.generalHandoff,
      generalTransition: w.generalTransition,
      transitionTurns: w.transitionTurns,
      previousAgentIds: w.history,
      planAgentId: w.plan?.id,
      executeAgentId: w.execute?.id,
      reviewerAgentId: w.reviewer?.id,
    };
    const serializedHandoff = JSON.stringify(handoff);
    if (serializedHandoff !== this.savedHandoffs.get(w.id)) {
      await artifact.write(handoff);
      this.savedHandoffs.set(w.id, serializedHandoff);
    }
  }
  private touch(w: Workflow, detail: string) {
    w.detail = detail;
    w.updatedAt = new Date().toISOString();
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const task = this.tail.then(work);
    this.tail = task.catch(() => {});
    return task;
  }
  async close() {
    this.stopped = true;
    this.pushAudit.stop();
    await Promise.allSettled(this.compacting.values());
    await this.tail;
  }
  async settings(): Promise<Settings> {
    return (await this.db()).settings;
  }
  async generalDefault(cwd: string): Promise<GeneralAgent | null> {
    const db = await this.db();
    return db.settings.rememberProjectChoices
      ? (db.projects[path.resolve(cwd)]?.general ?? null)
      : null;
  }
  async startSettings(cwd: string, planner: string): Promise<Settings> {
    const db = await this.db();
    const saved = db.settings.rememberProjectChoices ? db.projects[path.resolve(cwd)] : undefined;
    if (!saved) return db.settings;
    const provider = oppositeProvider(planner);
    const executor = saved[provider];
    return {
      ...db.settings,
      // Remembered choices must not disable an explicitly enabled mode or model question;
      // they only become the first offered option.
      defaultMode: saved.mode,
      ...(executor && provider === "codex"
        ? { executorModel: executor.model, executorThinking: executor.thinking }
        : {}),
      ...(executor && provider === "claude"
        ? { claudeExecutorModel: executor.model, claudeExecutorThinking: executor.thinking }
        : {}),
    };
  }
  private async rememberProject(w: Workflow, executor = false) {
    const db = await this.db();
    if (!db.settings.rememberProjectChoices || w.mode === "undecided") return;
    const key = path.resolve(w.cwd);
    const saved = { ...db.projects[key], mode: w.mode };
    if (executor && w.execute) {
      const provider = this.executorChoice.executorProvider(w);
      saved[provider] = {
        model: w.execute.config.provider,
        thinking: w.execute.config.thinkingOptionId ?? "",
      };
    }
    db.projects[key] = saved;
  }
  forgetProject(cwd: string) {
    return this.serial(async () => {
      delete (await this.db()).projects[path.resolve(cwd)];
      await this.save();
      return { ok: true as const };
    });
  }
  configure(settings: Settings) {
    return this.configureWithRevision(settings).then(result => result.settings);
  }
  configureWithRevision(settings: Settings, expectedRevision?: number) {
    return this.serial(async () => {
      const db = await this.db();
      if (this.policyState?.error || !this.policyState?.policy)
        throw new Error(this.policyState?.error ?? "지시서를 읽은 뒤 저장하세요.");
      const saved = await this.policy.save(settings, expectedRevision ?? this.policyState.policy.revision);
      db.settings = (await this.policy.load()).settings;
      if (!db.settings.autoResumeTransient) {
        for (const w of db.workflows)
          if (w.transientPause && ["paused", "error"].includes(w.status))
            this.recovery.stopTransient(w, w.transientPause.failure);
      }
      if (!db.settings.autoResumeQuota) for (const w of db.workflows) this.recovery.stopQuota(w);
      await this.save();
      return saved;
    });
  }
  setRepositories(id: string, paths: string[]) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((entry) => entry.id === id);
      if (!w) throw new Error("작업을 찾을 수 없습니다.");
      const roots = await scopeRepositories(this.probe, w.cwd, repositoryPathsSchema.parse(paths));
      if (JSON.stringify(roots) !== JSON.stringify(w.repositories)) this.newPushPhase(w);
      this.assignRepositories(w, roots);
      await this.refreshConflicts();
      await this.save();
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
      return { repositories: w.repositories };
    });
  }
  reviewOptions(id: string) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(w => w.id === id);
      if (!w || !capabilities(w).planReview) throw new Error("계획 검증 대상 작업이 아닙니다.");
      return { providers: await this.planReviewGate.options(w) };
    });
  }
  selectPlanReview(id: string, choice: { holdId?: number; enabled: boolean; provider?: "codex" | "claude"; model?: string; thinking?: string; extra?: boolean }) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(w => w.id === id);
      if (!w || !capabilities(w).planReview || !this.firstPlan(w)) throw new Error("첫 계획에서만 검증을 선택할 수 있습니다.");
      const draft = this.earlyReviewPicker(w) && !w.heldApproval && choice.holdId === undefined && !choice.extra;
      if (!draft && (!choice.holdId || w.heldApproval?.id !== choice.holdId)) return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 다시 확인하세요." };
      if (w.parallel?.rollbackRecovery) return { ok: false, detail: w.detail };
      if (w.parallel?.enabled && (!choice.extra || !choice.enabled || !w.parallel.approval))
        return { ok: false, detail: "현재 병렬 카드에서 검증 선택과 시작을 함께 확정하세요." };
      await this.planReviewGate.choose(w, choice);
      await this.save();
      if (!draft && w.status === "active") await this.advance(w);
      return { ok: true, detail: draft && choice.enabled ? "검증 담당 초안을 저장했습니다. 첫 계획이 나오면 검증합니다." : w.detail };
    });
  }
  private async parallelHandoff(w: Workflow) {
    try {
      const document = await realpath(path.resolve(w.cwd, path.dirname(w.planReview.path), "handoff.md"));
      const relative = path.relative(await resolvedFolder(w.cwd), document);
      if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep))
        throw new Error("병렬 작업 인계서는 계획 폴더 안에 있어야 합니다.");
      return await readFile(document, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
  /**
   * A new plan version arrived before the first delivery while a delegation is active. Inside the approved scope the
   * host carries the approval over (same assignment, same review policy) and has the new version verified; outside it
   * nothing is reserved and only the choices that cannot be kept are asked of the user. The correspondence table of
   * each version is saved either way.
   */
  private async carryDelegation(w: Workflow) {
    const p = w.parallel!, delegation = p.delegation;
    if (!delegation || delegation.state !== "active" || p.execution || !p.plan || !p.planVersion || w.contract < 9) return;
    const version = p.planVersion, check = checkResplit(delegation, p.plan);
    const refuse = async (reasons: string[], affected = check.affected) => {
      delegation.versions = [...delegation.versions.filter(row => row.planVersion !== version),
        { planVersion: version, outcome: "refused" as const, reasons, affected, branches: check.branches }].slice(-20);
      delete p.approval;
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, `재분할한 계획을 자동으로 승인하지 않았습니다: ${reasons.join("; ")}. 영향받는 선택만 확인하세요.`);
      await this.save();
    };
    p.selections = Object.fromEntries(check.branches.filter(row => row.selection).map(row => [row.id, row.selection!]));
    if (!check.ok) return refuse(check.reasons);
    const candidate = await this.parallelBasis(w);
    if (!candidate || canonicalDecision(candidate) !== canonicalDecision(delegation.candidate)) {
      p.selections = {};
      return refuse(["Git 기준 또는 현재 폴더 상태가 승인했을 때와 다릅니다"]);
    }
    const hold = w.heldApproval;
    if (!hold || w.inbox?.key !== hold.inboxKey) return;
    p.commonChoice = delegation.common ? Object.values(delegation.selections)[0] : null;
    p.approval = {
      holdId: hold.id, inboxKey: hold.inboxKey, planVersion: version, requiredBaseCommit: delegation.requiredBaseCommit,
      candidate, selections: structuredClone(p.selections), common: delegation.common, review: structuredClone(delegation.review),
    };
    try {
      await this.planReviewGate.choose(w, delegation.review.enabled ? delegation.review : { enabled: false });
    } catch (error) {
      p.selections = {};
      p.commonChoice = null;
      return refuse([String(error instanceof Error ? error.message : error)]);
    }
    delegation.versions = [...delegation.versions.filter(row => row.planVersion !== version),
      { planVersion: version, outcome: "accepted" as const, reasons: [], affected: [], branches: check.branches }].slice(-20);
    this.touch(w, delegation.review.enabled
      ? `승인한 범위 안에서 ${p.plan.branches.length}갈래로 다시 나눴습니다. 새 버전을 검증합니다.`
      : `승인한 범위 안에서 ${p.plan.branches.length}갈래로 다시 나눴습니다.`);
    await this.save();
    if (!delegation.review.enabled) await this.startReservedParallel(w);
  }
  /** The user withdrew the start before anything was delivered: the delegation generation ends with it. */
  private async cancelParallelStart(w: Workflow) {
    const p = w.parallel!;
    if (p.execution) return { ok: false, detail: "이미 시작한 작업은 갈래별로 처리하세요." };
    if (!p.approval && p.delegation?.state !== "active") return { ok: false, detail: "취소할 시작 예약이 없습니다." };
    if (p.delegation) { p.delegation.state = "expired"; p.delegation.reason = "사용자가 시작을 취소했습니다"; }
    delete p.approval;
    p.selections = {};
    p.commonChoice = null;
    if (w.pending?.stage === "queued") w.pending = null;
    w.reviewSelection = reviewSelectionSchema.parse({});
    w.planReview.stage = "waiting_choice";
    w.planReview.verdict = null;
    // An answer still in flight is read when it arrives and ignored then; the card returns with it.
    if (!w.pending || w.pending.stage === "queued") this.planReviewGate.restore(w);
    this.touch(w, "병렬 시작을 취소했습니다. 이전 검증 결과로는 시작하지 않습니다.");
    await this.save();
    return { ok: true, detail: w.detail };
  }
  private async parallelBasis(w: Workflow) {
    const parallel = w.parallel!;
    const required = parallel.plan?.requiredBaseCommit;
    const candidate = await this.probe?.identity?.(w.cwd);
    parallel.baseCommit = candidate?.head;
    parallel.displayCandidate = candidate ?? undefined;
    if (!required) {
      parallel.basisIssue = "missing";
      return null;
    }
    const continuation = parallel.continuation;
    if (continuation && (required !== continuation.required ||
        canonicalDecision(candidate) !== canonicalDecision(continuation.candidate))) {
      parallel.basisIssue = "changed";
      return null;
    }
    const handoff = await this.parallelHandoff(w).catch(() => null);
    const documented = /^.*?\bbase_commit[ :=`]+([a-f0-9]{7,40})\b/im.exec(handoff ?? "")?.[1]?.toLowerCase();
    if (!candidate || candidate.root !== await resolvedFolder(w.cwd) || !candidate.branch ||
        handoff === null || (documented && !required.startsWith(documented)) ||
        await this.probe?.hasCommit?.(w.cwd, required) !== true) {
      parallel.basisIssue = "invalid";
      return null;
    }
    if (await this.probe?.isAncestor?.(w.cwd, required, candidate.head) !== true) {
      parallel.basisIssue = "excluded";
      return null;
    }
    delete parallel.basisIssue;
    return candidate;
  }
  private async startReservedParallel(w: Workflow) {
    const p = w.parallel, approval = p?.approval, hold = w.heldApproval;
    if (!p || !approval || p.execution || this.parallelBlocked(w) || !hold || w.pending || w.status === "paused" ||
        hold.id !== approval.holdId || hold.inboxKey !== approval.inboxKey ||
        p.planVersion !== approval.planVersion || p.plan?.requiredBaseCommit !== approval.requiredBaseCommit ||
        (approval.review.enabled && (w.planReview.stage !== "passed" || w.planReview.hash !== p.planVersion)))
      return false;
    await this.save();
    return (await this.startParallel(w)).ok;
  }
  private async startParallel(w: Workflow) {
    const parallel = w.parallel!;
    const plan = parallel.plan!;
    const reviewed =
      w.reviewSelection.enabled === false ||
      (w.reviewSelection.enabled &&
        w.planReview.stage === "passed" &&
        w.planReview.hash === parallel.planVersion);
    if (!reviewed || w.pending || !w.plan?.workspaceId)
      return { ok: false, detail: "현재 계획의 검증 선택과 응답을 먼저 확인하세요." };
    const candidate = await this.parallelBasis(w);
    if (!candidate || canonicalDecision(candidate) !== canonicalDecision(parallel.approval?.candidate)) {
      if (candidate) parallel.basisIssue = "changed";
      w.status = "needs_input";
      this.touch(w, "승인한 배정 기준과 현재 Git 상태가 다릅니다. 요구 기준과 배정 후보를 확인하세요.");
      await this.save();
      return { ok: false, detail: w.detail };
    }
    const docs = path.resolve(w.cwd, path.dirname(w.planReview.path));
    let snapshot;
    try {
      snapshot = await plannerSnapshot(w.cwd, docs);
    } catch (error) {
      parallel.basisIssue = "invalid";
      this.touch(w, "계획 폴더의 격리 기준 확인 불가: " + String(error));
      await this.save();
      return { ok: false, detail: w.detail };
    }
    if (snapshot.head !== candidate.head || snapshot.branch !== "refs/heads/" + candidate.branch) {
      parallel.basisIssue = "changed";
      this.touch(w, "계획 확정 이후 배정 후보가 달라졌습니다.");
      await this.save();
      return { ok: false, detail: w.detail };
    }
    parallel.execution = {
      baseBranch: snapshot.branch.replace(/^refs\/heads\//, ""),
      docs,
      workspaceId: w.plan.workspaceId,
      snapshot,
      branches: {},
      reviewQueue: [],
      reviewing: null,
    };
    for (const branch of plan.branches)
      parallel.execution.branches[branch.id] = {
        status: "queued",
        childId: null,
        base: "",
        initialRefs: {},
        allowedInherit: [],
        acceptedSha: null,
        acceptedHistory: [],
        tip: "",
        issue: "",
      };
    w.reviewPlan = null;
    w.selectionPlan = "";
    w.inbox = null;
    w.asker = null;
    w.planReview.stage = "done";
    w.status = "active";
    this.touch(w, "갈래별 실행을 시작합니다.");
    await this.save();
    await this.launchReadyBranches(w);
    return {
      ok: !Object.values(parallel.execution.branches).some((b) => b.status === "failed"),
      detail: w.detail,
    };
  }

  private branchRefs(w: Workflow) {
    const p = w.parallel!;
    const names = p.plan!.branches.map((b) => branchLocation(w.cwd, w.number, w.id, b.id).branch);
    return parallelRefs(w.cwd, [
      ...names,
      p.execution!.baseBranch,
      `role-workflow/${w.number}-${w.id.slice(0, 8)}-int`,
    ]);
  }

  private async launchReadyBranches(w: Workflow) {
    if (this.parallelBlocked(w)) return;
    const p = w.parallel!,
      run = p.execution!,
      db = await this.db();
    for (const branch of p.plan!.branches) {
      const state = run.branches[branch.id];
      const predecessor = run.branches[branch.dependsOn[0]];
      if (state.status !== "queued" || (predecessor && predecessor.status !== "accepted")) continue;
      const loc = branchLocation(w.cwd, w.number, w.id, branch.id);
      const base = predecessor?.acceptedSha ?? p.baseCommit!;
      try {
        if (!state.launch) {
          state.initialRefs = await this.branchRefs(w);
          if (state.initialRefs[loc.branch] || await lstat(loc.path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          })) throw new Error("이미 있는 갈래 경로 또는 브랜치의 소유자를 확인할 수 없습니다: " + loc.path);
          state.base = base;
          state.launch = { childId: randomUUID(), agentId: randomUUID(), deliveryId: randomUUID(), path: loc.path, branch: loc.branch };
          await this.bindParallelUpdate(w);
          await this.save();
        }
        const launch = state.launch;
        if (launch.path !== loc.path || launch.branch !== loc.branch || state.base !== base)
          throw new Error("갈래 배정 기록이 현재 경로 또는 기준과 다릅니다.");
        const selected = p.selections![branch.id];
        const settings = await this.startSettings(w.cwd, w.plan!.config.provider);
        const mode = selected.provider === "codex" ? settings.executorMode : settings.claudeExecutorMode;
        if (mode !== (selected.provider === "codex" ? "full-access" : "bypassPermissions"))
          throw new Error("갈래 담당의 쓰기 제한 모드를 확인하세요.");
        const registered = (await registeredWorktrees(w.cwd)).includes(await resolvedFolder(loc.path));
        if (!registered) await addBranchWorktree(w.cwd, loc, base);
        await this.checkParallelCheckout(w, loc, base);
        if (await git(loc.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
          throw new Error("첫 전달 전 갈래 폴더에 확인할 변경이 있습니다: " + loc.path);
        const id = launch.childId;
        const child = workflowSchema.parse({
          id,
          parentId: w.id,
          branchId: branch.id,
          contract: w.contract,
          mode: "federated",
          number: w.number,
          title: w.title,
          projectId: w.projectId,
          cwd: w.cwd,
          goal: w.goal,
          status: "active",
          phase: "execute",
          plan: null,
          execute: {
            id: launch.agentId,
            workspaceId: null,
            generation: 1,
            usage: null,
            env: loc.env,
            config: {
              provider: selected.provider + "/" + selected.model,
              thinkingOptionId: selected.thinking || undefined,
              modeId: mode,
            },
          },
          selection: { ...selected, stage: "ready" },
          isolation: "worktree",
          worktree: {
            path: loc.path,
            branch: loc.branch,
            workspaceId: run.workspaceId,
            baseBranch: run.baseBranch,
            base,
            tab: true,
          },
          cycles: 0,
          turns: 0,
          detail: "갈래 실행",
          updatedAt: new Date().toISOString(),
          lastPlan: w.lastPlan,
          lastResult: "",
          history: [],
          processed: [],
          inbox: null,
          pending: null,
          constraints: w.constraints,
        });
        state.childId = id;
        state.base = base;
        state.status = "running";
        if (predecessor) state.allowedInherit.push(base);
        db.workflows.push(child);
        const instruction = `planVersion: ${p.planVersion}\n갈래: ${JSON.stringify(branch)}\n기준 커밋: ${base}\n모든 변경·시험·커밋은 ${loc.path}에서만 진행한다. 탭의 cwd는 계획 폴더다. 계획 폴더에는 ${path.join(run.docs, "impl-report-" + branch.id + ".md")}만 기록한다. 커미터 환경 변수를 바꾸지 않는다. 결과는 result로 보고한다.`;
        this.queue(child, "execute", instruction, "execute", true);
        child.pending!.id = launch.deliveryId;
        child.lastInstruction = instruction;
        await this.save();
        await this.advance(child);
        if (p.updateReceipt && child.status === "error") {
          w.status = "needs_input";
          this.touch(w, branch.id + " 갈래의 첫 전달을 확인한 뒤 나머지 갈래를 시작합니다.");
          await this.save();
          break;
        }
      } catch (error) {
        state.status = "failed";
        state.issue = String(error);
        w.status = "needs_input";
        this.touch(w, branch.id + " 갈래 생성 실패: " + state.issue);
        await this.save();
        // The first updater can roll back while this instance is still handling the call.
        // Stop opening siblings on a failed update-round transition.
        if (p.updateReceipt) break;
      }
    }
  }

  private async checkParallelCheckout(w: Workflow, loc: {path: string; branch: string}, base: string) {
    const own = await this.probe?.identity?.(loc.path);
    const origin = await this.probe?.identity?.(w.cwd);
    const required = w.parallel?.approval?.requiredBaseCommit;
    if (!own || !origin || own.root !== await resolvedFolder(loc.path) || own.common !== origin.common ||
        own.branch !== loc.branch || own.head !== base || !(await registeredWorktrees(w.cwd)).includes(own.root) ||
        (required && await this.probe?.isAncestor?.(loc.path, required, own.head) !== true))
      throw new Error("갈래 worktree 소속·브랜치·HEAD 또는 요구 기준이 배정과 다릅니다: " + loc.path);
  }
  private async inspectBranch(parent: Workflow, id: string, reported?: string) {
    const run = parent.parallel!.execution!,
      state = run.branches[id];
    const loc = branchLocation(parent.cwd, parent.number, parent.id, id);
    try {
      const refs = await this.branchRefs(parent);
      const tip = refs[loc.branch];
      delete refs[loc.branch];
      const identity = await this.probe?.identity?.(loc.path);
      const planner = await this.probe?.identity?.(parent.cwd);
      if (
        !tip ||
        !identity ||
        identity.root !== (await resolvedFolder(loc.path)) ||
        identity.head !== tip ||
        identity.branch !== loc.branch ||
        identity.common !== planner?.common
      )
        throw new Error("갈래 worktree 브랜치 불일치");
      const reportPath = path.join(run.docs, "impl-report-" + id + ".md");
      const report = await readFile(reportPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      const targets = [
        ...report.matchAll(/(?:대상\s*커밋|targetCommit|target commit)[\s:`*=|]+([a-f0-9]{40})\b/gi),
      ];
      if (targets.some((match) => match[1] !== tip))
        throw new Error("보고서 대상 커밋과 갈래 tip이 다릅니다.");
      const snapshot = await plannerSnapshot(parent.cwd, run.docs);
      const issue =
        plannerViolation(run.snapshot, snapshot) ??
        (await commitViolation(parent.cwd, {
          base: state.base,
          tip,
          reported: reported ?? tip,
          email: loc.env.GIT_COMMITTER_EMAIL,
          allowedInherit: state.allowedInherit,
          accepted: [...state.acceptedHistory, ...(state.acceptedSha ? [state.acceptedSha] : [])],
          initialRefs: state.initialRefs,
          currentRefs: refs,
        }));
      return { tip, issue: issue ?? "" };
    } catch (error) {
      return { tip: "", issue: "확인 불가: " + String(error) };
    }
  }

  private async parallelResult(child: Workflow, d: Decision, report: string) {
    const parent = (await this.db()).workflows.find((w) => w.id === child.parentId);
    if (!parent?.parallel?.execution) throw new Error("병렬 부모 작업을 확인할 수 없습니다.");
    const run = parent.parallel.execution,
      id = child.branchId!,
      state = run.branches[id];
    if (state.status !== "running") return;
    const observed = await this.inspectBranch(parent, id, d.pushTargets?.[0]?.commit);
    if (d.pushTargets?.some((target) => target.commit !== observed.tip))
      observed.issue = "보고한 커밋과 갈래 tip이 다릅니다.";
    // From contract 9 a branch that reports failing checks is sent back to its own executor first, inside its rounds.
    const failing = parent.contract >= 9 ? (d.verification ?? []).filter(v => v.exitCode !== null && v.exitCode !== 0) : [];
    if (failing.length) {
      await this.repairBranch(parent, child, id, observed.tip, failing, report);
      return;
    }
    Object.assign(state, observed, { status: "review" });
    child.status = "needs_input";
    child.lastResult = report;
    run.reviewQueue.push(id);
    await this.nextBranchReview(parent);
  }

  /**
   * A branch reported failing build or test checks. The cause is the executor's to find: the same conversation gets the failing
   * commands and logs and is asked to fix them and run the failed and affected checks again. Rounds are limited by the
   * configured round limit; a failure that comes back unchanged is investigated differently on each round, and when the rounds
   * are spent the branch is left unfinished with what was tried and kept, while the independent branches go on.
   */
  private async repairBranch(parent: Workflow, child: Workflow, id: string, tip: string,
    failing: { command: string; exitCode: number | null; logPath: string }[], report: string) {
    const run = parent.parallel!.execution!, state = run.branches[id];
    const limit = (await this.settings()).maxCycles;
    const key = createHash("sha256").update(JSON.stringify([tip, failing.map(row => [row.command, row.exitCode])])).digest("hex");
    state.stalled = key === state.failureKey ? (state.stalled ?? 0) + 1 : 0;
    state.failureKey = key;
    state.tip = tip;
    const rounds = state.repairs ?? 0;
    if (rounds >= limit) {
      const commands = failing.map(row => row.command).join(", ");
      state.status = "failed";
      state.incomplete = {
        cause: `검사 ${commands}가 보완 ${rounds}회 뒤에도 통과하지 않았습니다${state.stalled ? "(같은 실패가 반복됨)" : ""}`,
        attempts: rounds,
        preserved: [child.worktree?.path ?? "", `${id} 마지막 커밋 ${tip}`, path.join(run.docs, "impl-report-" + id + ".md")].filter(Boolean),
        resume: `원인을 해결한 뒤 갈래 ${id}의 '다시 시도'를 누르거나 계획 담당에게 보완 계획을 요청하세요`,
        at: new Date().toISOString(),
      };
      child.status = "paused";
      child.pending = null;
      child.asker = null;
      child.lastResult = report;
      this.touch(child, `미완료: ${state.incomplete.cause}`);
      this.touch(parent, `갈래 ${id}를 끝내지 못했습니다: ${state.incomplete.cause}. 다른 갈래를 마무리합니다.`);
      await this.save();
      await this.settleParallel(parent);
      return;
    }
    state.repairs = rounds + 1;
    state.status = "running";
    state.issue = "";
    child.status = "active";
    child.lastResult = report;
    const lines = failing.map(row => `- ${row.command} → 종료 ${row.exitCode} (로그: ${row.logPath})`).join("\n");
    this.queue(child, "execute", [
      `갈래 ${id}의 검사가 통과하지 않았습니다(보완 ${state.repairs}/${limit}회).`, lines,
      state.stalled
        ? "같은 실패가 지난 시도 뒤에도 반복됩니다. 로그를 처음부터 다시 읽어 원인을 새로 좁히고, 지금까지와 다른 접근으로 고치세요."
        : "로그로 원인을 좁혀 코드를 수정하세요.",
      "실패한 검사와 영향받는 검사를 다시 실행한 뒤 결과를 verification과 함께 result로 보고하세요. 승인된 소유 경로 밖은 바꾸지 않습니다.",
    ].join("\n"), "execute", true);
    this.touch(parent, `갈래 ${id} 검사 실패: 같은 담당에게 보완을 보냈습니다(${state.repairs}/${limit}회).`);
    await this.save();
    await this.advance(child);
  }
  /**
   * A branch was left unfinished and nothing else can move: every other branch is accepted or waits behind the failed one. The
   * task is reported as unfinished with the causes, and nothing more is sent; it is never marked complete.
   */
  private async settleParallel(parent: Workflow) {
    const run = parent.parallel?.execution;
    if (!run || parent.contract < 9 || parent.status !== "active" || parent.pending || run.reviewing || run.reviewQueue.length) return;
    const states = parent.parallel!.plan!.branches.map(b => ({ b, state: run.branches[b.id] }));
    if (!states.some(row => row.state.status === "failed")) return;
    const dead = (id: string): boolean => {
      const parentId = parent.parallel!.plan!.branches.find(b => b.id === id)!.dependsOn[0];
      return !!parentId && (run.branches[parentId].status === "failed" || dead(parentId));
    };
    if (states.some(({ b, state }) => state.status === "running" || state.status === "review" || (state.status === "queued" && !dead(b.id)))) return;
    const causes = states.filter(row => row.state.incomplete).map(row => `${row.b.id}: ${row.state.incomplete!.cause}`);
    parent.status = "needs_input";
    parent.asker = "plan";
    this.touch(parent, `미완료: ${causes.join(" / ")}. 보존한 작업과 다시 시도하는 방법을 결과 화면에서 확인하세요.`);
    await this.save();
  }

  private async nextBranchReview(parent: Workflow) {
    const run = parent.parallel!.execution!;
    if (parent.status !== "active" || parent.pending || run.reviewing || !run.reviewQueue.length) return;
    const id = run.reviewQueue.shift()!,
      state = run.branches[id];
    const child = (await this.db()).workflows.find((w) => w.id === state.childId)!;
    run.reviewing = id;
    parent.status = "active";
    parent.asker = null;
    this.queue(
      parent,
      "plan",
      `갈래 ${id} 검토. worktree: ${child.worktree!.path}, 브랜치: ${child.worktree!.branch}, 기준: ${state.base}\n보고: ${path.join(run.docs, "impl-report-" + id + ".md")}\n격리 검사: ${state.issue || "통과"}\n${child.lastResult}\n판정은 verdict-${id}.md에 기록하고 branch=${id}와 complete 또는 보완 plan을 반환하세요.`,
      "review",
    );
    await this.save();
    await this.advance(parent);
  }

  private async cleanupIntegrated(w: Workflow) {
    const run = w.parallel?.execution;
    if (!run) return this.worktreeCleanup.run(w);
    // A public candidate's push never cleans the development side: its worktrees, branches and evidence stay.
    if (w.managedPush?.targets.some(target => target.publicIntegration || target.snapshot)) return;
    if (!this.probe || !w.integration?.ok || w.managedPush?.state !== "pushed" ||
        !run.approvedTarget || run.approvedTarget !== pushReviewKey(w.managedPush.targets) || run.cleanupWarning) return;
    const db = await this.db();
    for (const id of [...Object.keys(run.branches), "int"]) {
      if (run.cleaned?.includes(id)) continue;
      const child = db.workflows.find(row => row.id === run.branches[id]?.childId);
      const loc = id === "int" ? integrationLocation(w) : branchLocation(w.cwd,w.number,w.id,id);
      try {
        if (id !== "int") {
          const tab = child?.execute && await this.port.inspect(child.execute.id);
          if (!tab || !this.lifecycle.supportsTabArchive || !this.quiet(tab) || tab.workspaceId !== run.workspaceId)
            throw new Error("실행 탭 소속·대기 상태 확인 필요");
        }
        await removeBranchWorktree(w.cwd, loc, w.integration.commit, this.probe, async () => {
          for (const name of ["evidence",".build"]) await preserveEvidence(path.join(loc.path,name),
            path.join(path.dirname(this.store.file),"evidence",w.id,id,name));
        });
        if (child?.execute) await this.lifecycle.archiveBranchTab(w, child);
        (run.cleaned ??= []).push(id);
        await this.save();
      } catch (error) {
        run.cleanupWarning = id + " 정리 중단: " + String(error);
        this.touch(w,run.cleanupWarning);
        await this.save(); return;
      }
    }
  }

  private async directIntegration(w: Workflow) {
    const p = w.parallel!, run = p.execution!, loc = integrationLocation(w);
    if (!w.worktree) {
      await addBranchWorktree(w.cwd,loc,p.baseCommit!);
      w.worktree = {...loc, base:p.baseCommit!, baseBranch:run.baseBranch, workspaceId:run.workspaceId, tab:true};
      w.isolation = "worktree";
    }
    const branches = p.plan!.branches.map(({id})=>({id,branch:branchLocation(w.cwd,w.number,w.id,id).branch,acceptedSha:run.branches[id].acceptedSha}));
    this.queue(w,"plan",[
      "병렬 통합 worktree: "+loc.path, "갈래 순서: "+JSON.stringify(branches),
      "필수 검사: "+JSON.stringify(p.plan!.requiredChecks),
      "통합 worktree에서 순서대로 수락 SHA를 git merge --no-ff로 병합한다. 충돌 시 git merge --abort 후 해당 branch와 mergeFrom:[\"int\"] 보완 plan을 보낸다. 제품 파일을 직접 수정하지 않는다.",
      "깨끗한 작업 트리에서 검사하고 로그는 Git 무시 경로 또는 worktree 밖 절대 경로에 기록한다.",
      "통합 HEAD에 대한 verification, verdict 및 pushTargets 한 개를 complete로 보고한다. 대상 저장소 "+w.cwd+" 기준 브랜치 "+run.baseBranch,
      ...(w.contract >= 9 ? ["별도 공개 저장소의 후보를 푸시하려면 계획 저장소 대신 그 저장소(독립 저장소 또는 별도 worktree)의 최상위 폴더를 pushTargets 한 개로 쓰고 publicIntegration:{developmentCommit:통합 HEAD 전체 SHA, publicBase:공개 원격의 현재 끝 전체 SHA}를 함께 보고한다. 공개 후보는 개발 이력이 아닌 별도 이력이어야 하고 개발 원격과 다른 주소의 원격으로 보낸다. 필수 검사는 개발 쪽(통합 worktree, developmentCommit)과 공개 쪽(공개 저장소, 후보 SHA)에서 각각 실행해 같은 complete의 verification에 두 쪽 기록을 모두 담는다(각 기록의 cwd는 실행한 폴더). 종료 코드는 계획 담당의 보고값이다."] : [])
    ].join("\n"),"review");
  }

  private async parallelDecision(w: Workflow, d: Decision) {
    const run = w.parallel!.execution!,
      id = d.branch ?? run.reviewing,
      state = id && run.branches[id];
    const stop = (message: string) => {
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, message);
    };
    if (
      !id ||
      !state ||
      (run.reviewing && run.reviewing !== id) ||
      !["review", "accepted"].includes(state.status)
    ) {
      stop("현재 검토할 갈래를 확인하세요.");
      return;
    }
    if (d.status === "complete") {
      const checked = await this.inspectBranch(w, id, state.tip);
      if (state.issue || checked.issue) {
        stop("갈래 수락 거부: " + (state.issue || checked.issue));
        return;
      }
      if (state.acceptedSha && state.acceptedSha !== checked.tip)
        state.acceptedHistory.push(state.acceptedSha);
      state.acceptedSha = checked.tip;
      state.status = "accepted";
    } else {
      if (!d.branch) {
        stop("보완 plan에 갈래 ID가 필요합니다.");
        return;
      }
      const refs = await this.branchRefs(w);
      const allowed: string[] = [];
      for (const source of d.mergeFrom ?? []) {
        const sha =
          source === "int"
            ? refs[`role-workflow/${w.number}-${w.id.slice(0, 8)}-int`]
            : run.branches[source]?.acceptedSha;
        if (!sha || source === id) {
          stop("승인된 병합 기준을 확인할 수 없습니다: " + source);
          return;
        }
        allowed.push(sha);
      }
      state.allowedInherit = [...new Set([...state.allowedInherit, ...allowed])];
      const child = (await this.db()).workflows.find((row) => row.id === state.childId)!;
      state.status = "running";
      state.issue = "";
      child.status = "active";
      run.reviewing = null;
      this.queue(child, "execute", d.next + "\n허용된 병합 SHA: " + allowed.join(", "), "execute", true);
      await this.save();
      await this.advance(child);
    }
    run.reviewing = null;
    await this.launchReadyBranches(w);
    if (Object.values(run.branches).every((branch) => branch.status === "accepted")) {
      try { await this.directIntegration(w); } catch (error) { stop("통합 생성 실패: "+String(error)); }
      return;
    }
    await this.nextBranchReview(w);
    await this.settleParallel(w);
  }

  selectParallel(choice: z.infer<typeof parallelChoiceSchema>) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(row => row.id === choice.id);
      const parallel = w?.parallel;
      const hold = w?.heldApproval;
      if (!w || !parallel?.plan || !hold || choice.holdId !== hold.id ||
          parallel.planVersion !== choice.planVersion || hold.decisionHash !== choice.planVersion)
        return {ok:false, detail:"계획이 바뀌었습니다. 현재 계획을 다시 확인하세요."};
      if (parallel.successor) return { ok: false, detail: "기준에 맞는 후속 작업에서 새 계획을 확인하세요." };
      if (parallel.rollbackRecovery) return { ok: false, detail: w.detail };
      if (parallel.approval) {
        const prior = parallel.approval;
        const equal = choice.start && choice.count === parallel.plan.branches.length &&
          canonicalDecision(choice.candidate) === canonicalDecision(prior.candidate) &&
          canonicalDecision(choice.selections) === canonicalDecision(prior.selections) &&
          canonicalDecision(choice.review) === canonicalDecision(prior.review) &&
          choice.requiredBaseCommit === prior.requiredBaseCommit && choice.common === prior.common;
        return { ok: !!equal, detail: equal ? w.detail : "현재 계획에는 다른 시작 설정이 이미 예약되어 있습니다." };
      }
      if (parallel.execution) return { ok: false, detail: "병렬 실행이 이미 시작됐습니다." };
      const {branches} = parallel.plan;
      if (choice.count !== branches.length) {
        if (w.pending || choice.start) return {ok:false, detail:"현재 응답을 받은 뒤 다시 나누세요."};
        parallel.requestedCount = choice.count;
        parallel.planVersion = null;
        parallel.plan = null;
        parallel.selections = {};
        parallel.commonChoice = null;
        w.reviewSelection = reviewSelectionSchema.parse({});
        this.invalidateApproval(w);
        w.reviewPlan = null;
        w.planReview = planReviewSchema.parse({});
        w.inbox = null;
        w.selectionPlan = "";
        w.status = "active";
        w.asker = null;
        this.queue(w, "plan", `갈래를 ${choice.count}개로 다시 나눠 같은 형식으로 plan을 다시 내세요.`, "plan");
        await this.save();
        await this.advance(w);
        return {ok:true, detail:"계획 담당에게 재분할을 요청했습니다."};
      }
      const settings = await this.startSettings(w.cwd, w.plan?.config.provider ?? "claude");
      if (Object.keys(choice.selections).some(id => !branches.some(branch => branch.id === id)))
        return {ok:false, detail:"현재 계획에 없는 갈래입니다."};
      for (const branch of branches) {
        const selected = choice.selections[branch.id];
        if (!selected) return {ok:false, detail:branch.id + " 갈래 담당을 선택하세요."};
        const writable = selected.provider === "codex" ? settings.executorMode === "full-access" : settings.claudeExecutorMode === "bypassPermissions";
        if (!writable) return {ok:false, detail:branch.id + " 갈래 담당의 쓰기 제한 모드를 확인하세요."};
        const draft = executorSelectionSchema.parse({});
        try {
          await applySelectionBatch(draft, {...selected, thinking:selected.thinking || "추론 없음"}, provider => this.executorChoice.catalog(w, provider));
        } catch (error) { return {ok:false, detail:branch.id + ": " + String(error)}; }
        if (draft.stage !== "ready") return {ok:false, detail:branch.id + ": " + draft.error};
      }
      if (choice.common && Object.values(choice.selections).some(value =>
        value.provider !== choice.selections[branches[0].id].provider ||
        value.model !== choice.selections[branches[0].id].model ||
        value.thinking !== choice.selections[branches[0].id].thinking))
        return {ok:false, detail:"모든 갈래에 같은 담당을 지정하세요."};
      if (choice.start) {
        if (!choice.review || choice.requiredBaseCommit !== parallel.plan.requiredBaseCommit || !choice.requiredBaseCommit)
          return { ok: false, detail: "현재 카드에서 요구 기준과 검증 여부를 확인하세요." };
        if (w.pending || w.status === "paused" || w.inbox?.key !== hold.inboxKey)
          return { ok: false, detail: "계획 또는 검증 응답을 먼저 확인하세요." };
        const candidate = await this.parallelBasis(w);
        if (!candidate) {
          this.touch(w, "이 계획의 요구 기준으로 현재 폴더에서 시작할 수 없습니다.");
          await this.save();
          return { ok: false, detail: w.detail };
        }
        if (canonicalDecision(choice.candidate) !== canonicalDecision(candidate))
          return this.rejectParallelCandidate(w);
        const draft = structuredClone(w);
        draft.parallel!.approval = {
          holdId: hold.id, inboxKey: hold.inboxKey, planVersion: choice.planVersion,
          requiredBaseCommit: choice.requiredBaseCommit, candidate, selections: structuredClone(choice.selections),
          common: choice.common, review: choice.review,
        };
        draft.parallel!.selections = draft.parallel!.approval.selections;
        draft.parallel!.commonChoice = choice.common ? choice.selections[branches[0].id] : null;
        // The same press delegates the re-split inside this scope; a new plan version drops the reservation, not this.
        if (draft.contract >= 9)
          draft.parallel!.delegation = delegationOf(draft.parallel!.plan!, draft.parallel!.approval, (draft.parallel!.delegation?.generation ?? 0) + 1);
        if (choice.review.enabled) draft.reviewPlan = draft.inbox;
        const saved = draft.reviewSelection;
        const reusePassed = choice.review.enabled && draft.planReview.stage === "passed" &&
          draft.planReview.hash === hold.decisionHash && saved.enabled && saved.provider === choice.review.provider &&
          saved.model === choice.review.model && saved.thinking === choice.review.thinking;
        try {
          if (reusePassed) await this.planReviewGate.validate(draft, draft.reviewSelection);
          else await this.planReviewGate.choose(draft, choice.review);
        } catch (error) { return { ok: false, detail: String(error) }; }
        if (!choice.review.enabled) draft.asker = null;
        draft.parallel!.runtimeVersion = draft.contract >= 9 ? 3 : 2;
        await this.bindParallelUpdate(draft);
        if (canonicalDecision(await this.probe?.identity?.(w.cwd)) !== canonicalDecision(candidate)) {
          await this.parallelBasis(w);
          return this.rejectParallelCandidate(w);
        }
        if (!await this.convertParallel(w))
          return { ok: false, detail: "기존 병렬 작업이 안전하게 정지한 뒤 시작하세요." };
        Object.assign(w, draft);
        await this.save();
        if (choice.review.enabled && !reusePassed) await this.advance(w);
        else await this.startReservedParallel(w);
        return { ok: !w.parallel!.basisIssue, detail: w.detail };
      }
      parallel.selections = structuredClone(choice.selections);
      parallel.commonChoice = choice.common ? choice.selections[branches[0].id] : null;
      this.touch(w, "갈래별 담당 선택을 저장했습니다.");
      await this.save();
      return {ok:true, detail:w.detail};
    });
  }
  private async rejectParallelCandidate(w: Workflow) {
    this.touch(w, "갱신된 폴더·브랜치·HEAD를 확인하고 다시 시작을 누르세요.");
    await this.save();
    return { ok: false, detail: w.detail };
  }
  private async followupCandidates(w: Workflow, required: string) {
    const source = await this.probe?.identity?.(w.cwd);
    if (!source || source.root !== await resolvedFolder(w.cwd)) return [];
    const records = [];
    for (const folder of await registeredWorktrees(w.cwd)) {
      const identity = await this.probe?.identity?.(folder);
      if (!identity || (!w.parallel?.continuation && identity.root === source.root) || identity.common !== source.common ||
          identity.root !== await resolvedFolder(folder)) continue;
      const includes = await this.probe?.isAncestor?.(identity.root, required, identity.head) === true;
      const proposed = { ...w, cwd: identity.root, repositories: [], worktree: null };
      const blocker = includes ? await this.placementBlocker(proposed) ?? await this.busyWriter(proposed) : null;
      records.push({ identity, includes, reason: !identity.branch ? "브랜치가 지정된 worktree를 선택하세요." :
        blocker ? `#${blocker.number} 작업이 이 폴더를 사용 중입니다.` : "" });
    }
    return records;
  }
  recoverParallel(input: Parameters<typeof recoverParallel.input.parse>[0] & z.infer<typeof recoverParallel.input>) {
    return this.serial(async () => {
      const db = await this.db();
      const w = db.workflows.find(row => row.id === input.id);
      const p = w?.parallel, hold = w?.heldApproval;
      if (!w || !p || !w.plan)
        return { ok: false, detail: "현재 병렬 계획을 다시 확인하세요." };
      if (input.action === "confirm" && p.rollbackRecovery) {
        const problem = await this.parallelRollbackProblem(w);
        if (problem) return { ok: false, detail: problem };
        p.acknowledgedOfflineBackup = await this.parallelUpdate?.offlineBackup(w.id);
        delete p.rollbackRecovery;
        delete p.updateReceipt;
        this.touch(w, "복구를 확인했습니다. 저장된 진행과 수신 내역을 대조합니다.");
        await this.save();
        return { ok: true, detail: w.detail };
      }
      if (input.action === "cancel" && !p.rollbackRecovery) return this.cancelParallelStart(w);
      if (!hold || input.holdId !== hold.id || p.rollbackRecovery)
        return { ok: false, detail: "현재 병렬 계획을 다시 확인하세요." };
      if (input.action === "confirm") return this.confirmParallelProgress(w, input.branchId);
      if (p.execution || w.pending || w.held) return { ok: false, detail: "이미 시작한 작업은 갈래별 복구를 사용하세요." };
      if (input.action === "basis") {
        const candidate = await this.parallelBasis(w);
        this.touch(w, candidate ? "현재 폴더에 요구 기준이 포함되어 있습니다." : "요구 기준 또는 배정 후보를 확인하세요.");
        await this.save();
        return { ok: !!candidate, detail: w.detail };
      }
      if (input.action === "replan" || input.action === "revise") {
        if (p.successor) return { ok: false, detail: "후속 작업에서 기준을 확인하세요." };
        const findings = w.planReview.verdict;
        if (input.action === "revise" && findings?.verdict !== "BLOCKED")
          return { ok: false, detail: "현재 계획에 기록할 차단 지적이 없습니다." };
        this.invalidateApproval(w);
        w.reviewPlan = null;
        w.inbox = null;
        w.selectionPlan = "";
        w.planReview.stage = "waiting_choice";
        w.status = "active";
        w.asker = null;
        const review = input.action === "revise" ?
          "계획 검증의 차단 지적을 기록하고 보완한 새 plan을 내세요.\n" + JSON.stringify(findings) + "\n" : "";
        this.queue(w, "plan", review + "기존 목표와 수락 기준을 유지하고 인계서의 개발 기준을 확인하세요. 설치 기준과 구분한 requiredBaseCommit 전체 SHA를 넣어 새 plan을 내세요.", "plan");
        this.touch(w, input.action === "revise" ? "계획 담당에게 차단 지적 보완을 요청했습니다." : "계획 담당에게 개발 기준 보완을 요청했습니다.");
        await this.save();
        await this.advance(w);
        return { ok: true, detail: w.detail };
      }
      const required = p.plan?.requiredBaseCommit;
      if (!required || !["excluded", "changed"].includes(p.basisIssue ?? ""))
        return { ok: false, detail: "먼저 요구 기준과 폴더의 불일치를 확인하세요." };
      if (input.action === "follow" && p.successor) {
        const successor = await this.connectParallelSuccessor(w);
        return { ok: !!successor?.plan?.workspaceId, detail: w.detail, agentId: successor?.plan?.id };
      }
      const candidates = await this.followupCandidates(w, required);
      if (input.action === "candidates") return { ok: true, detail: "요구 기준을 포함하는 기존 worktree를 선택하세요.",
        candidates: candidates.map(({identity, includes, reason}) => ({
          root: identity.root, head: identity.head, branch: identity.branch, includes, reason,
        })) };
      const selected = candidates.find(row => row.identity.root === input.folder &&
        row.identity.head === input.head && row.includes && !row.reason);
      if (!selected) return { ok: false, detail: "선택한 폴더가 이동했거나 다른 작업이 사용 중입니다. 목록을 다시 확인하세요." };
      if (!p.runtimeVersion && !await this.convertParallel(w))
        return { ok: false, detail: "기존 병렬 작업이 안전하게 정지한 뒤 이어가세요." };
      const handoff = await this.parallelHandoff(w);
      const id = randomUUID();
      p.successor = {
        id, agentId: randomUUID(), holdId: hold.id, candidate: selected.identity, required,
        prompt: `이전 병렬 작업 ${w.id}의 목표와 수락 기준을 유지하세요. ${selected.identity.root}에서 docs/changes/${id}/handoff.md에 새 계획을 작성하세요. requiredBaseCommit은 ${required}입니다. 현재 작업에서 새 보관 계획과 새 시작 승인을 받습니다. 아래 자료는 읽기 전용입니다.\n목표:\n${w.goal}\n이전 계획:\n${w.reviewPlan?.text ?? w.lastPlan}\n이전 인계:\n${handoff}`,
      };
      delete p.approval;
      await this.bindParallelUpdate(w);
      w.reviewSelection = reviewSelectionSchema.parse({});
      w.planReview.stage = "waiting_choice";
      w.status = "needs_input";
      this.touch(w, "기준에 맞는 후속 작업을 연결하고 있습니다.");
      await this.save();
      const successor = await this.connectParallelSuccessor(w);
      return { ok: !!successor?.plan?.workspaceId, detail: w.detail, agentId: successor?.plan?.id };
    });
  }
  private async parallelRollbackProblem(w: Workflow) {
    const p = w.parallel!;
    if (p.approval && !p.execution) {
      const candidate = await this.parallelBasis(w);
      if (canonicalDecision(candidate) !== canonicalDecision(p.approval.candidate))
        return "복구 전 승인에 사용한 저장소·브랜치·HEAD를 확인하세요.";
    }
    if (!p.execution) return null;
    const children = (await this.db()).workflows.filter(row => row.parentId === w.id);
    if (Object.values(p.execution.branches).some(row => row.childId && !children.some(child => child.id === row.childId)))
      return "저장된 갈래에 연결된 자식 작업이 누락되었습니다.";
    const origin = await this.probe?.identity?.(w.cwd);
    if (!origin) return "병렬 작업의 원래 저장소를 확인할 수 없습니다.";
    for (const child of children) {
      const branch = child.branchId;
      const row = branch ? p.execution.branches[branch] : undefined;
      if (!branch || row?.childId !== child.id || !child.worktree)
        return "복구할 갈래의 저장 기록과 연결이 다릅니다.";
      if (p.execution.cleaned?.includes(branch)) continue;
      const placed = await this.probe?.identity?.(child.worktree.path);
      if (!placed || placed.common !== origin.common || placed.branch !== child.worktree.branch ||
          await this.probe?.isAncestor?.(placed.root, child.worktree.base, placed.head) !== true)
        return branch + " 갈래의 worktree 또는 기준을 확인하세요.";
      const pending = child.pending;
      if (pending?.stage === "sent" && child.execute &&
          !this.deliveryReceipt(pending, await this.port.history(child.execute.id, pending.id).catch(() =>
            ({messageIds:[],key:"",text:"",failed:null})))) {
        pending.stage = "sending";
        child.status = "error";
        this.touch(child, "복구할 첫 지시의 수신 내역을 확인해주세요.");
      }
    }
    const interrupted = Object.values(p.execution.branches).filter(row => row.status === "failed" && row.launch && !row.childId);
    for (const row of interrupted) {
      row.status = "queued";
      row.issue = "";
    }
    if ((interrupted.length || children.some(child => child.status === "error" && child.pending?.stage === "sending")) &&
        w.status === "needs_input" && !w.asker) w.status = "active";
    return null;
  }
  private async confirmParallelProgress(parent: Workflow, branchId?: string) {
    const state = branchId ? parent.parallel?.execution?.branches[branchId] : undefined;
    if (branchId && !state) return { ok: false, detail: "현재 계획의 갈래를 확인하세요." };
    const w = state ? (await this.db()).workflows.find(row => row.id === state.childId) : parent;
    if (!w && state?.status === "failed") {
      state.status = "queued";
      state.issue = "";
      parent.status = "active";
      await this.save();
      await this.launchReadyBranches(parent);
      return { ok: state.issue === "", detail: parent.detail };
    }
    if (!w) return { ok: false, detail: "연결된 갈래를 찾을 수 없습니다." };
    if (state?.incomplete) {
      // The user fixed the cause: a new round of repairs starts from what was kept, and the task is open again.
      const id = branchId!;
      delete state.incomplete;
      state.repairs = 0; state.stalled = 0; delete state.failureKey;
      state.status = "running"; state.issue = "";
      w.status = "active"; w.pending = null;
      parent.status = "active"; parent.asker = null;
      this.queue(w, "execute", `갈래 ${id}를 다시 시도합니다. 마지막 실패와 보존된 작업을 확인하고 이어서 수정한 뒤 검사를 다시 실행해 result로 보고하세요.`, "execute", true);
      this.touch(parent, `갈래 ${id}를 다시 시도합니다.`);
      await this.save();
      await this.advance(w);
      return { ok: true, detail: parent.detail };
    }
    const pending = w.pending, member = pending ? w[pending.role] : null;
    if (state?.launch && pending?.id === state.launch.deliveryId && pending.stage === "queued" && w.worktree) {
      try {
        await this.checkParallelCheckout(parent, w.worktree, w.worktree.base);
        w.status = "active";
        await this.save();
        await this.advance(w);
        return { ok: w.status === "active", detail: w.detail };
      } catch (error) {
        return { ok: false, detail: String(error) };
      }
    }
    if (pending?.stage !== "sending" || !member)
      return { ok: false, detail: "조회할 미확인 전달이 없습니다." };
    try {
      await this.confirmDelivery(pending, member);
      w.status = "active";
      w.recoveryCheck = null;
      w.transientPause = null;
      this.touch(w, "수신 내역을 확인했습니다.");
      await this.save();
      await this.recover(w);
      await this.advance(w);
      return { ok: true, detail: w.detail };
    } catch (error) {
      return { ok: false, detail: String(error) };
    }
  }
  private async convertParallel(w: Workflow) {
    const p = w.parallel!;
    if (p.runtimeVersion) return true;
    // A contract 9 family was never stored where an earlier build reads it.
    if (w.contract >= 9) { p.runtimeVersion = 3; return true; }
    // The previous revision must not find an instruction it could continue.
    if (p.execution || w.status !== "needs_input" || w.pending || w.held || w.quotaPause || w.transientPause ||
        [w.plan, w.reviewer].some(member => member?.compaction)) return false;
    p.runtimeVersion = 2;
    await this.save();
    return true;
  }
  private async connectParallelSuccessor(w: Workflow) {
    const link = w.parallel!.successor!;
    const db = await this.db();
    let next = db.workflows.find(row => row.id === link.id);
    if (!next) {
      const candidate = (await this.followupCandidates(w, link.required)).find(row =>
        canonicalDecision(row.identity) === canonicalDecision(link.candidate) && row.includes && !row.reason);
      if (!candidate) {
        this.touch(w, "선택한 폴더가 이동했거나 다른 작업이 사용 중입니다. 목록을 다시 확인하세요.");
        delete w.parallel!.successor;
        await this.save();
        return null;
      }
      next = workflowSchema.parse({
        id: link.id, contract: w.contract, mode: "federated", title: w.title, projectId: w.projectId,
        cwd: link.candidate.root, goal: w.goal, status: "active", phase: "plan",
        plan: { id: link.agentId, workspaceId: null, generation: 1, usage: null, config: w.plan!.config },
        execute: null, cycles: 0, turns: 0, detail: "후속 병렬 계획 요청을 준비하고 있습니다.",
        updatedAt: new Date().toISOString(), lastPlan: "", lastResult: "", history: [], processed: [],
        inbox: null, pending: null, constraints: w.constraints, progress: "plan",
        parallel: {
          enabled: true, runtimeVersion: w.contract >= 9 ? 3 : 2,
          firstPlanRequest: { id: `role-workflow-mode:${link.id}:parallel`, stage: "waiting", prompt: link.prompt },
          continuation: {sourceId: w.id, required: link.required, candidate: link.candidate},
        },
      });
      db.workflows.push(next);
      await this.bindParallelUpdate(next);
      await this.save();
    }
    if (next.status === "active" && !next.plan!.workspaceId) await this.requestParallelPlan(next);
    if (next.plan?.workspaceId && w.detail !== "기준에 맞는 후속 작업이 연결됐습니다.") {
      this.touch(w, "기준에 맞는 후속 작업이 연결됐습니다.");
      await this.save();
    }
    return next;
  }
  /** The executor chosen on the plugin screen; a held plan goes out once it is valid. */
  selectExecutor(
    id: string,
    choice: { provider: "codex" | "claude"; model: string; thinking: string; holdId?: number; unverified?: boolean; reserve?: boolean;
    review?: { enabled: boolean; provider?: "codex" | "claude"; model?: string; thinking?: string }; placement?: "worktree" | "wait" | null },
  ) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((entry) => entry.id === id);
      if (!w) throw new Error("작업을 찾을 수 없습니다.");
      if (w.parallel?.enabled) return { ok: false, detail: "병렬 담당 선택 카드에서 시작하세요." };
      if (!capabilities(w).executorSelection) throw new Error("연합개발 작업에서만 구현 담당을 선택할 수 있습니다.");
      if (capabilities(w).firstPlanGate && choice.holdId && w.approvedHold === choice.holdId)
        return { ok: true, detail: "승인한 계획을 이미 처리했습니다." };
      if (this.firstPlan(w)) {
        const draft = structuredClone(w.selectionDraft ?? executorSelectionSchema.parse({}));
        try {
          await applySelectionBatch(draft, { provider: choice.provider, model: choice.model,
            thinking: choice.thinking || "추론 없음" }, provider => this.executorChoice.catalog(w, provider));
        } catch (error) { draft.error = error instanceof Error ? error.message : String(error); }
        const hold = w.heldApproval;
        const early = this.earlyReviewPicker(w) && !hold && choice.holdId === undefined;
        const combined = capabilities(w).planReview && !!choice.review;
        // Bind a combined setup to the displayed plan before review can queue any work.
        if (combined && !early && (!hold || choice.holdId !== hold.id ||
            !w.selectionPlan || w.inbox?.key !== hold.inboxKey || w.selectionPlan !== hold.inboxKey))
          return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 다시 확인하세요." };
        if (combined && (w.pending || ["reviewing", "revising", "limit", "done"].includes(w.planReview.stage)))
          return { ok: false, detail: "진행 중인 검증·기록 또는 검토 한도를 확인하세요." };
        // Validate the combined review choice before replacing an existing reserved executor.
        if ((early || combined) && draft.stage === "ready" && choice.review)
          await this.planReviewGate.choose(w, choice.review);
        w.selectionDraft = draft;
        if (capabilities(w).planReview && draft.stage !== "ready") w.implementationReserved = false;
        if (early || combined) {
          if (draft.stage !== "ready") { await this.save(); return { ok: false, detail: draft.error }; }
          if (w.reviewSelection.enabled === null || (w.reviewSelection.enabled && w.reviewSelection.stage !== "ready"))
            return { ok: false, detail: "계획 검증을 받을지와 검증할 AI를 고르세요." };
          if (choice.placement !== undefined) w.reservedPlacement = choice.placement;
          w.implementationReserved = true;
          await this.save();
          if (!early) {
            if (w.reviewSelection.enabled) await this.advance(w);
            else await this.startReservedImplementation(w);
            return { ok: true, detail: w.detail };
          }
          return { ok: true, detail: w.reviewSelection.enabled ? "검증을 통과하면 이 담당으로 바로 구현을 시작합니다." : "계획이 나오면 바로 구현을 시작합니다." };
        }
        if (capabilities(w).planReview && choice.placement !== undefined) w.reservedPlacement = choice.placement;
        if (capabilities(w).planReview && choice.reserve && w.reviewSelection.enabled === true &&
            ["reviewing", "revising"].includes(w.planReview.stage) && hold && choice.holdId === hold.id) {
          w.implementationReserved = draft.stage === "ready";
          await this.save();
          return { ok: w.implementationReserved, detail: draft.error || "검증 통과 시 구현 시작을 예약했습니다." };
        }
        return this.approveExecutor(w, choice.holdId, !!choice.unverified);
      }
      // An executor whose selection fell out of ready (e.g. a failed catalog) may be re-picked within its product.
      if (w.execute && w.selection?.stage === "ready") throw new Error("구현 담당이 이미 생성되어 바꿀 수 없습니다.");
      if (w.execute && w.execute.config.provider.split("/")[0] !== choice.provider)
        throw new Error("이미 만든 구현 담당과 같은 제품의 모델만 고를 수 있습니다.");
      const state = w.selection!;
      // A still-open chat question is retired; its late answer cannot override this choice.
      if (state.pending) { state.answered.push(state.pending.id); state.pending = null; }
      try {
        await applySelectionBatch(state, { provider: choice.provider, model: choice.model,
          thinking: choice.thinking || "추론 없음" }, provider => this.executorChoice.catalog(w, provider));
      } catch (error) { state.error = error instanceof Error ? error.message : String(error); }
      const selected = this.executorChoice.selectedExecutor(w);
      if (!selected) {
        this.touch(w, state.error);
        await this.save();
        return { ok: false, detail: state.error };
      }
      w.asker = null;
      this.touch(w, `구현 담당 선택 확인: ${selected.provider}/${selected.model} · 추론 ${selected.thinking || "없음"}. 최초 담당 설정은 유지합니다.`);
      const held = !!w.selectionPlan && w.inbox?.key === w.selectionPlan;
      if (held && w.status === "needs_input") w.status = "active";
      await this.save();
      if (held) await this.advance(w);
      return { ok: true, detail: held ? "보관한 계획을 구현 담당에게 전달합니다." : "구현 담당을 확정했습니다. 계획이 나오면 바로 전달합니다." };
    });
  }
  /** Manual and reserved starts share the same held-plan approval and dispatch checks. */
  private async approveExecutor(w: Workflow, holdId?: number, unverified = false, automatic = false) {
    const hold = w.heldApproval, draft = w.selectionDraft;
    if (!draft) return { ok: false, detail: "구현 담당 선택을 확인하세요." };
    if (!holdId || hold?.id !== holdId || !w.selectionPlan ||
        w.inbox?.key !== w.selectionPlan || w.selectionPlan !== hold.inboxKey) {
      await this.save();
      return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 확인하고 다시 고르세요." };
    }
    if (draft.stage !== "ready" || draft.pending || !draft.provider || draft.thinking === null) {
      await this.save();
      return { ok: false, detail: draft.error || "구현 담당 선택을 확인하세요." };
    }
    if (capabilities(w).planReview) {
      const review = w.planReview;
      if (w.reviewSelection.enabled === null) return { ok: false, detail: "먼저 계획 검증을 받을지 고르세요." };
      if (w.pending) return { ok: false, detail: "진행 중인 검증·기록 응답을 기다리세요." };
      if (w.reviewSelection.enabled) {
        if (review.stage === "limit" && unverified) {
          review.stage = "unverified_approved"; review.hash = hold.decisionHash;
        }
        if (!["passed", "unverified_approved"].includes(review.stage) || review.hash !== hold.decisionHash)
          return { ok: false, detail: "현재 계획의 검증이 끝나지 않았습니다." };
      }
    }
    w.selection = structuredClone(draft);
    w.approvedHold = holdId;
    if (capabilities(w).planReview) w.implementationReserved = false;
    w.asker = null;
    if (w.status === "needs_input") w.status = "active";
    await this.save();
    await this.advance(w);
    if (automatic && w.status === "active" && w.execute?.workspaceId && !w.placement) {
      this.touch(w, w.reviewSelection.enabled ? "계획 검증 통과 — 예약한 구현 담당으로 구현을 시작합니다." : "계획 검증 끔 — 예약한 구현 담당으로 구현을 시작합니다.");
      await this.save();
    }
    return { ok: true, detail: "승인한 계획을 구현 담당에게 전달합니다." };
  }
  private async startReservedImplementation(w: Workflow): Promise<boolean> {
    if (w.parallel?.enabled || !capabilities(w).planReview || !this.firstPlan(w) || !w.implementationReserved || !w.heldApproval ||
        !(w.reviewSelection.enabled === false && w.planReview.stage === "off" ||
          w.reviewSelection.enabled === true && w.planReview.stage === "passed" && w.planReview.hash === w.heldApproval.decisionHash) ||
        w.selectionDraft?.stage !== "ready" || w.pending) return false;
    return (await this.approveExecutor(w, w.heldApproval.id, false, true)).ok;
  }
  cancelImplementationReservation(id: string) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(w => w.id === id);
      if (!w || !capabilities(w).planReview || !this.firstPlan(w)) return { ok: false, detail: "구현 시작 예약을 취소할 수 없습니다." };
      w.implementationReserved = false;
      w.reservedPlacement = null;
      this.touch(w, "구현 시작 예약을 취소했습니다. 검증 뒤 직접 구현 담당을 확정하세요.");
      await this.save();
      return { ok: true, detail: w.detail };
    });
  }
  private assignRepositories(w: Workflow, roots: string[], preservePush = false) {
    if (JSON.stringify(roots) === JSON.stringify(w.repositories)) return;
    w.repositories = roots;
    if (!preservePush && w.managedPush?.state !== "pushed") {
      w.pushTargets = [];
      this.invalidatePush(w);
      w.invalidTargets = false;
      w.artifactNotice =
        "작업 저장소가 바뀌었습니다. 푸시할 원격·브랜치·커밋과 승인 범위를 다시 확인하세요.";
    }
    w.baseline = null;
    w.repositoryBaselines = [];
    w.planFingerprint = "";
    this.scopeCache.clear();
  }
  private invalidatePush(w: Workflow, progress: Workflow["progress"] = "done") {
    this.setPushUnverified(w, false);
    w.pushReceipt = null;
    w.pushCheck = null;
    w.pushRetry = null;
    if (w.progress === "pushed" || w.progress === "no_push") w.progress = progress;
  }
  private newPushPhase(w: Workflow) {
    w.pushApprovalPending = false;
    this.pushAudit.invalidatePushAudit(w);
    this.setPushUnverified(w, false);
    if (!w.managedPush) return;
    // The durable execution journal is never deleted when a new phase begins.
    w.pushEpoch++;
    w.managedPush = null;
    w.managedRetry = null;
  }
  private supersedeManagedTargets(w: Workflow, next: PushTarget[]) {
    if (w.managedPush && pushReviewKey(next) !== pushReviewKey(w.managedPush.targets))
      this.newPushPhase(w);
  }
  /** Records evidence, never executes reported commands or interprets a report as approval. */
  private async captureArtifacts(
    w: Workflow,
    text: string,
    evidence: TurnEvidence | undefined,
    agentId: string,
    turnKey: string,
  ) {
    const before = w.progress;
    const progress = parseProgress(text);
    if (progress === "active" || progress === "plan" || evidence?.changed) {
      this.newPushPhase(w);
      // A new phase cannot inherit another phase's successful push or deferred check.
      w.pushTargets = [];
      this.invalidatePush(w, progress === "plan" ? "plan" : "active");
      if (evidence?.changed) w.progress = "active";
      w.invalidTargets = false;
    }
    let decision: Decision | undefined;
    try {
      decision = parseDecision(text);
    } catch {
      /* General prose has no decision block. */
    }
    const prose = proseArtifacts(text);
    const readOnlyReview = isReadOnlyReview(w, agentId, decision, evidence);
    await this.captureTargets(w, prose, decision, evidence, readOnlyReview);
    await this.capturePushEvidence(
      w,
      evidence ?? { report: text, changed: false, pushes: [] },
      !!(decision?.pushTargets ?? prose.pushTargets),
      agentId,
      turnKey,
      progress,
    );
    if (decision?.verification)
      w.verification = await Promise.all(
        decision.verification.map((item) => inspectVerification(this.probe, w.cwd, item)),
      );
    for (const item of decision?.constraints ?? []) {
      // A stable id updates a rule without evicting an unrelated older constraint.
      if (item.text.trim()) w.constraints[`rule:${item.id}`] = item.text.trim();
      else delete w.constraints[`rule:${item.id}`];
    }
    if (decision) {
      this.remember(w, decision.remember);
      this.recordVerdict(w, decision.verdict);
    }
    await this.save();
    if (before !== w.progress) await this.renameWorkspaces(w, (await this.settings()).titleMarker);
  }
  private recordVerdict(w: Workflow, verdict: Decision["verdict"]) {
    if (!verdict) return;
    w.verdict = { ...verdict, recordedAt: new Date().toISOString() };
    w.verdictIssue = "";
  }
  private async observedPushes(
    w: Workflow,
    executions: TurnEvidence["pushes"],
    reportedTargets: PushTarget[] = [],
  ) {
    const observed = new Map<string, { target: PushTarget; callId: string }>();
    for (const execution of executions) {
      const repository = await this.probe?.repository?.(execution.cwd).catch(() => null);
      const commit = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(execution.commit)
        ? execution.commit
        : await this.probe?.commit?.(execution.cwd, execution.commit).catch(() => null);
      if (!repository || !commit) continue;
      const parsed = pushTargetsSchema.safeParse([
        { repository, remote: execution.remote, branch: execution.branch, commit },
      ]);
      if (!parsed.success) continue;
      const target = parsed.data[0];
      if (
        w.repositories.length &&
        !w.repositories.includes(repository) &&
        !reportedTargets.some((reported) => pushReviewKey([reported]) === pushReviewKey([target]))
      )
        continue;
      observed.set(JSON.stringify([repository, target.remote, target.branch]), {
        target,
        callId: execution.callId,
      });
    }
    return [...observed.values()];
  }
  private async capturePushEvidence(
    w: Workflow,
    evidence: TurnEvidence,
    reported: boolean,
    agentId: string,
    turnKey: string,
    progress: Workflow["progress"] | null,
  ) {
    if (pushPending(evidence.report)) {
      // Repeated approval wording for the existing preview must not discard it.
      if (w.managedPush?.state !== "prepared") this.newPushPhase(w);
      this.invalidatePush(w);
      w.progress = progress === "active" || progress === "plan" ? progress : "done";
      w.pushApprovalPending = true;
      w.artifactNotice =
        "푸시 승인 또는 실행을 기다립니다. 다른 작업의 원격 반영으로 완료 처리하지 않습니다.";
      return;
    }
    if (!evidence.pushes.length || w.invalidTargets) return;
    const rows = await this.observedPushes(w, evidence.pushes, reported ? w.pushTargets : []);
    const targets = rows.map((row) => row.target);
    if (!targets.length) return;
    // The stored state holds at most eight targets; more would make the file unreadable.
    if (targets.length > 8) {
      this.invalidatePush(w);
      w.artifactNotice =
        "한 번에 확인할 수 있는 푸시 대상(8개)을 넘었습니다. 푸시 완료로 표시하지 않습니다.";
      return;
    }
    const key = pushReviewKey(targets);
    // Metadata is a claim; only matching successful push commands in this flow establish a receipt.
    if (reported && key !== pushReviewKey(w.pushTargets)) {
      this.invalidatePush(w);
      return;
    }
    if (key !== pushReviewKey(w.pushTargets)) this.invalidatePush(w);
    w.pushTargets = targets;
    w.pushReceipt = { key, agentId, turnKey, calls: rows.map((row) => row.callId) };
  }
  private async captureTargets(
    w: Workflow,
    prose: ReturnType<typeof proseArtifacts>,
    decision?: Decision,
    evidence?: TurnEvidence,
    readOnlyReview = false,
  ) {
    const unverified = w.pushUnverified;
    try {
      const paths = decision?.repositories ?? prose.repositories;
      if (prose.invalidTargets) throw new Error("푸시대상 형식이 올바르지 않습니다.");
      const targets = decision?.pushTargets ?? prose.pushTargets;
      const next = targets ? await resolvedPushTargets(this.probe, w.cwd, targets) : undefined;
      if (paths) {
        const roots = await scopeRepositories(this.probe, w.cwd, paths);
        // Reviewers may include an extra checkout they inspected. That read-only scope
        // expansion must not discard the executor's receipt for the exact same targets.
        const preservePush = readOnlyReview && preservesReviewedPush(w, roots, next);
        this.assignRepositories(w, roots, preservePush);
      }
      if (next) {
        if (outsideScope(w, next)) {
          // A task can edit one checkout and publish its settings mirror in another.
          // Only matching executions in this turn may confirm explicitly reported targets
          // outside the earlier edit scope. Keep that scope for conflict/change detection.
          const observed = await this.observedPushes(w, evidence?.pushes ?? [], next);
          if (pushReviewKey(next) !== pushReviewKey(observed.map((row) => row.target)))
            throw new Error(
              "푸시 대상이 선택된 작업 저장소에 포함되지 않으며 같은 대화의 실행 증거도 일치하지 않습니다.",
            );
        }
        if (pushReviewKey(next) !== pushReviewKey(w.pushTargets)) {
          this.supersedeManagedTargets(w, next);
          this.invalidatePush(w);
          w.artifactNotice =
            "푸시 대상이 바뀌었습니다. 이 저장소·원격·브랜치·커밋에 대한 사용자 승인을 확인하세요.";
        }
        w.pushTargets = next;
        w.invalidTargets = false;
      }
    } catch (error) {
      w.invalidTargets = true;
      this.invalidatePush(w);
      this.setPushUnverified(w, unverified);
      w.artifactNotice = error instanceof Error ? error.message : String(error);
    }
  }
  prepareManagedPush(id: string) {
    return this.managedPushes.prepareManagedPush(id);
  }
  executeManagedPush(id: string, requestId: string, approved: boolean) {
    return this.managedPushes.executeManagedPush(id, requestId, approved);
  }
  recheckManagedPush(id: string, requestId: string) {
    return this.managedPushes.recheckManagedPush(id, requestId);
  }
  async list() {
    const db = await this.db();
    const histories = new Map(
      await Promise.all(
        db.workflows.map(
          async (w) =>
            [
              w.id,
              w.managedPush || w.pushEpoch ? await this.managedRunner.history(w.id) : [],
            ] as const,
        ),
      ),
    );
    return {
      settings: db.settings,
      settingsRevision: this.policyState?.policy?.revision ?? null,
      federation: this.federation,
      projects: db.projects,
      error: this.policyState?.error ?? null,
      archives: db.archives.toSorted((a, b) => b.archivedAt.localeCompare(a.archivedAt)),
      workflows: db.workflows
        .filter((w) => !w.parentId)
        .map((w) => ({
        id: w.id,
        contract: w.contract,
        selection: this.firstPlan(w) ? w.selectionDraft ?? w.selection : w.selection,
        ...(w.parallel?.execution && w.parallel.plan ? {branches:w.parallel.plan.branches.map(({id})=>{
          const run=w.parallel!.execution!, b=run.branches[id];
          const child=db.workflows.find(row=>row.id===b.childId);
          const position=run.reviewQueue.indexOf(id);
          const recovery = child?.pending?.stage === "sending" ? "lookup" as const :
            b.incomplete ? "retry" as const :
            b.status === "failed" || child?.pending?.stage === "queued" && child.status === "error" ? "placement" as const : undefined;
          const login = child?.status === "paused" ? child.transientPause?.auth?.provider : undefined;
          return {id, executor:child?.execute?.config.provider ?? [w.parallel?.selections?.[id]?.provider,w.parallel?.selections?.[id]?.model].filter(Boolean).join("/"),
            status:b.status==="running" && child?.status!=="active" ? child?.status ?? b.status : b.status,
            worktree:child?.worktree?.path ?? b.launch?.path ?? "",
            reviewPosition:run.reviewing===id?0:position<0?null:position+1,
            issue:b.issue || (child && child.status !== "active" ? child.detail : ""),
            agentId:child?.execute?.workspaceId ? child.execute.id : undefined,recovery,
            ...(login ? {login} : {}), ...(login && !child?.transientPause?.auth?.fingerprint ? {loginAt:child?.transientPause?.nextCheckAt} : {}), ...(b.repairs ? {repairs:b.repairs} : {})};
        })} : {}),
        ...(() => { const outcome = this.outcomeOf(w, db); return outcome ? { outcome } : {}; })(),
        ...(w.contract >= 8 ? { parallel: w.parallel ?? null } : {}),
        brainstorm: w.brainstorm,
        firstPlan: this.firstPlan(w),
        heldApproval: w.heldApproval,
        implementationReserved: w.implementationReserved,
        reservedPlacement: w.reservedPlacement,
        reviewSelection: w.reviewSelection, planReview: w.planReview, reviewerAgentId: w.reviewer?.id ?? null,
        ...(w.contract >= 9 ? { followUp: followUpView(w.followUp), designPlans: designPlansView(w.designPlans) } : {}),
        heldPlan: !!w.selectionPlan && w.inbox?.key === w.selectionPlan,
        planConflict: w.planConflict,
        planIssue: w.planIssue ? { key: w.planIssue.response.key, reason: w.planIssue.reason } : null,
        number: w.number,
        title: w.title,
        cwd: w.cwd,
        status: w.status,
        mode: w.mode,
        phase: w.phase,
        cycles: w.cycles,
        turns: w.turns,
        detail: w.detail,
        repositories: w.repositories,
        pushTargets: w.pushTargets,
        managedPush: w.managedPush,
        pushHistory: histories.get(w.id) ?? [],
        verification: w.verification,
        artifactNotice: w.artifactNotice,
        conflict: w.conflict,
        waitingFor: this.waitingFor(w),
        generalAgent: generalView(w),
        plannerAgent: automates(w) && w.contract >= 3 && w.plan ? configChoice(w.plan.config) : null,
        automatic: automates(w),
        verdict: verdictView(w),
        generalTransition: w.generalTransition,
        deliveryUnconfirmed: w.pending?.stage === "sending" && w.status !== "active",
        quotaWaiting: !!w.quotaPause && (w.status === "paused" || w.status === "error"),
        updatedAt: w.updatedAt,
        progress: w.progress,
        planAgentId: w.plan?.id ?? null,
        executeAgentId: w.execute?.id ?? null,
        planGeneration: w.plan?.generation ?? 0,
        executeGeneration: w.execute?.generation ?? 0,
        planCompactions: w.plan?.compactions ?? 0,
        executeCompactions: w.execute?.compactions ?? 0,
        planCompressionReason: this.compressionReasons.get(w.plan?.id ?? "") ?? "",
        compactionRecovery: capabilities(w).standalone && !!(w.plan?.compaction || w.plan?.compactionError),
        executeCompressionReason: this.compressionReasons.get(w.execute?.id ?? "") ?? "",
        planUsage: w.plan?.usage ?? null,
        executeUsage: w.execute?.usage ?? null,
      })),
    };
  }
  enroll(
    snapshot: Snapshot,
    config: PaseoAgentConfig,
    env: Record<string, string> = {},
    mode: Workflow["mode"] = "federated",
    titled = true,
    contract = 1,
    firstPrompt = "",
  ) {
    return this.serial(async () => {
      const db = await this.db();
      const known = db.workflows.find(
        (w) =>
          w.plan?.id === snapshot.id ||
          w.execute?.id === snapshot.id ||
          w.reviewer?.id === snapshot.id ||
          w.history.includes(snapshot.id),
      );
      if (known) return known.id;
      if (snapshot.archived) throw new Error("보관된 대화는 자동 작업에 연결할 수 없습니다.");
      const availability = mode === "federated" ? await this.federationStatus(snapshot.cwd) : null;
      if (availability && !availability.available) mode = "undecided";
      // Only new root conversations enroll; persisted members retain their original roles.
      const member: Member = {
        id: snapshot.id,
        workspaceId: snapshot.workspaceId,
        generation: 1,
        config: slimConfig(contract >= 3 ? {
          ...config,
          provider: snapshot.config?.provider || config.provider,
          modeId: snapshot.config?.modeId ?? config.modeId,
          thinkingOptionId: snapshot.config?.thinkingOptionId ?? config.thinkingOptionId,
        } : config),
        env,
        usage: snapshot.usage,
        lastTurnKey: "",
        compactedForTurn: "",
        compaction: null,
        compactionTurnKey: "",
        compactionError: "",
        compactions: 0,
        handoff: "",
        rememberedThrough: 0,
      };
      const w: Workflow = {
        id: randomUUID(),
        selection: contract >= 4 ? executorSelectionSchema.parse({responses:{}}) : null,
        reviewer: null,
        reviewPlan: null,
        reviewSelection: reviewSelectionSchema.parse({}),
        planReview: planReviewSchema.parse({}),
        implementationReserved: false,
        reservedPlacement: null,
        planIssue: null,
        planConflict: null,
        ...(contract >= 8 ? { parallel: null, singlePlan: null, parentId: null, branchId: null } : {}),
        contract: mode === "general" && contract < 3 ? 1 : contract,
        completeRepairs: 0,
        verdict: null,
        verdictIssue: "",
        projectId: snapshot.projectId,
        cwd: snapshot.cwd,
        title: stripTitleDecor(snapshot.title),
        goal: "",
        status: "active",
        notifiedStatus: "active",
        mode,
        titled,
        number: nextNumber(db.sequences, snapshot.projectId),
        progress: "active",
        phase: "plan",
        plan: member,
        execute: null,
        cycles: 0,
        turns: 0,
        detail: availability?.reason ?? "첫 작업을 기다리고 있습니다.",
        repositories: [],
        isolation: "undecided",
        placement: null,
        worktree: null,
        worktreeMergeNotices: [],
        worktreeHistory: [],
        worktreeCleanup: null,
        integration: null,
        pushTargets: [],
        pushEpoch: 0,
        pushAuditGeneration: 0,
        pushAudit: null,
        managedPush: null,
        managedRetry: null,
        pushReview: null,
        startPin:
          db.settings.autoPinStarted && this.lifecycle.supportsPins && snapshot.workspaceId
            ? {
                key: "start",
                workspaces: [{ id: snapshot.workspaceId, phase: "queued", ownedPinAt: null }],
              }
            : null,
        pushRetry: null,
        pushCheck: null,
        pushUnverified: false,
        pushApprovalPending: false,
        pushReceipt: null,
        artifactNotice: "",
        invalidTargets: false,
        verification: [],
        constraints: {},
        conflict: "",
        writerWait: null,
        notifiedWriterWait: "",
        generalState: generalStateSchema.parse({}),
        generalTransition: false,
        transitionTurns: [],
        limitPlan: "",
        selectionPlan: "",
        pickerPosted: false,
        brainstorm: false,
        brainstormBaseline: [],
        holdSeq: 0,
        heldApproval: null,
        approvedHold: 0,
        selectionDraft: null,
        pickerPostedFor: 0,
        modePickerPosted: false,
        resumeNote: "",
        generalHandoff: "",
        generalDelivery: null,
        updatedAt: new Date().toISOString(),
        lastPlan: "",
        lastResult: "",
        lastInstruction: "",
        planFingerprint: "",
        repeatedPlans: 0,
        wantsFederation: false,
        asker: null,
        held: null,
        repairs: 0,
        baseline: null,
        repositoryBaselines: [],
        quotaPause: null,
        transientPause: null,
        memories: [],
        memorySequence: 0,
        history: [],
        processed: [],
        inbox: null,
        pending: null,
      };
      db.workflows.push(w);
      await this.detectInitialFederation(w, snapshot.id, firstPrompt);
      await this.save();
      return w.id;
    });
  }
  /** Keep an immediate failure in the existing inbox until its delivery can be proved. */
  deferredFailure(agentId: string, turnId: string | null, failure: string, failureCode?: string,
    failureObservedAt = this.now(),
  ) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(candidate => memberRole(candidate, agentId) !== null);
      if (!w || w.status !== "active" || w.inbox) return;
      const role = memberRole(w, agentId)!;
      if (w.pending) {
        if (w.pending.stage === "queued" || w.pending.role !== role) return;
      } else if (!turnId || !(automates(w) || capabilities(w).standalone) || this.floor(w) !== role ||
          this.recovery.quotaBlocked(w, role) || !this.recovery.quotaLimit(w, role, failure, failureCode)) return;
      const key = `failed-event:${turnId ?? w.pending!.id}`;
      if (w.processed.includes(key)) return;
      w.inbox = { agentId, key, text: "", failed: failure, failureCode, failureObservedAt, failureTurnId: turnId,
        compacted: false, canceled: false, reviewerViolation: "", resumed: false, answers: false };
      this.touch(w, "실패 이벤트의 전달 내역을 확인하고 있습니다. 확인 전에는 자동 실행하지 않습니다.");
      await this.save();
    });
  }
  ended(
    agentId: string,
    key: string,
    text: string,
    failed: string | null,
    goal = "",
    compacted = false,
    request = "",
    canceled = false,
    messageIds?: readonly string[],
    evidence?: TurnEvidence,
    failureCode?: string,
    turnId?: string,
    failureObservedAt = failed !== null && !canceled ? this.now() : undefined,
  ) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(
        (candidate) => memberRole(candidate, agentId) !== null,
      );
      if (!w || await this.parallelFamilyBlocked(w)) return;
      const followUpViolation = evidence?.changed || evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "";
      if (this.planReviewGate.followUpActive(w) &&
          await this.planReviewGate.followUpEnded(w, { agentId, key, text, failed, ...(failureCode ? { failureCode } : {}), failureObservedAt, turnId,
            compacted, canceled, reviewerViolation: followUpViolation, resumed: false, answers: true }, messageIds, followUpViolation)) {
        await this.save();
        await this.planReviewGate.followUpStep(w);
        if (w.status === "active") await this.advance(w);
        await this.save();
        return;
      }
      if (memberRole(w, agentId) === "reviewer" && w.planReview.stage === "done") return;
      if (w.processed.includes(key) || w.inbox?.key === key || w.planIssue?.response.key === key) return;
      if (capabilities(w).brainstorm && requestsBrainstorm(userText(request || goal))) await this.startBrainstorm(w);
      if (canceled) {
        this.recovery.stopQuota(w);
        w.transientPause = null;
      }
      this.pushAudit.invalidatePushAudit(w);
      let foreignReview = false;
      try { foreignReview = memberRole(w, agentId) !== "reviewer" && !!parseDecision(text).planReview; } catch { /* read() owns malformed-block handling. */ }
      if (foreignReview && w.pending?.role !== memberRole(w, agentId)) {
        const error = this.assignmentError(w, memberRole(w, agentId)!, parseDecision(text))!;
        w.planReview.error = error; this.touch(w, error); this.seen(w, key);
        await this.save(); return;
      }
      if (memberRole(w, agentId) !== "reviewer" && !foreignReview) await this.recordTurnEvidence(w, text, failed, evidence, agentId, key);
      await this.refreshConflicts();
      const sameDeferredFailure = failed !== null && turnId && w.inbox?.failureTurnId === turnId &&
        w.inbox.agentId === agentId;
      const turn = {
        agentId,
        key,
        text,
        failed,
        ...(failureCode ? { failureCode } : {}),
        failureObservedAt: sameDeferredFailure ? w.inbox?.failureObservedAt : failureObservedAt,
        turnId,
        compacted,
        canceled,
        reviewerViolation: evidence?.changed || evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "",
        resumed: false,
        answers: true,
      };
      // The goal is the planner's own opening request. A brainstorm ends without an admitted planner turn, so it is read here;
      // otherwise the first reviewer answer would carry its instruction in as the goal of the whole task and of every branch.
      if (!w.goal && w.plan?.id === agentId && w.brainstorm && goal.trim()) w.goal = goal.slice(0, 32000);
      await this.designPlansTurn(w, agentId, text, failed, userText(request), messageIds);
      if (w.contract >= 8 && w.mode === "undecided" && w.plan?.id === agentId) {
        const label = userText(request || goal).trim();
        await this.choosePlanningMode(w, label);
        if (w.singlePlan && w.mode === "undecided") {
          this.seen(w, key);
          this.touch(w, "먼저 일반개발/연합개발을 고르세요.");
          await this.save();
          return;
        }
      }
      // The prompt asks for the mode before the first reply. When a turn ends with the mode still
      // undecided (the model skipped the question), the conversation gets a one-click card instead.
      if (
        capabilities(w).current &&
        w.mode === "undecided" &&
        w.plan?.id === agentId &&
        !w.modePickerPosted &&
        !w.brainstorm &&
        !workflowRequestedMode(w, userText(request || goal))
      ) {
        w.modePickerPosted = true;
        void this.port.modePicker?.(agentId, w.id).catch(() => {});
      }
      if (w.contract >= 6 && w.mode === "undecided") {
        const requested = workflowRequestedMode(w, userText(request || goal));
        if (requested && w.singlePlan) await this.choosePlanningMode(w, requested === "general" ? "일반개발" : "연합개발");
        else if (requested && await this.allowMode(w, requested)) { w.mode = requested; await this.rememberProject(w); }
      }
      await this.warnBrainstormChanges(w);
      if (this.firstPlan(w) && w.plan?.id === agentId && !w.selectionDraft?.explicitRead) {
        const draft = w.selectionDraft ?? executorSelectionSchema.parse({});
        draft.explicitRead = true;
        const explicit = explicitSelection(userText(goal || request));
        try {
          if (Object.keys(explicit).length) await applySelectionBatch(draft, explicit, provider => this.executorChoice.catalog(w, provider));
        } catch (error) { draft.error = error instanceof Error ? error.message : String(error); }
        w.selectionDraft = draft;
        await this.save();
      }
      // An informational turn with no outstanding work must not consume the initial
      // selection or trigger recovery/continuation. Live deliveries keep their existing
      // receipt and side-turn rules, including rejection of note as an instruction answer.
      const note = failed === null ? this.sideDecision(w, memberRole(w, agentId)!, text) : null;
      if (capabilities(w).current && !capabilities(w).standalone && !w.pending && !w.inbox && note?.status === "note") {
        this.seen(w, key);
        this.remember(w, note.remember);
        await this.renameFromResponse(w, agentId, text, false, request, evidence?.report ?? text, key);
        await this.save();
        return;
      }
      if (capabilities(w).current && w.mode === "undecided") {
        const requested = workflowRequestedMode(w, userText(request || goal));
        if (requested && await this.allowMode(w, requested)) w.mode = requested;
      }
      if (capabilities(w).executorSelection && !this.firstPlan(w) && w.plan?.id === agentId && !w.selection!.explicitRead) {
        w.selection!.explicitRead = true;
        const explicit = explicitSelection(userText(goal || request));
        if (Object.keys(explicit).length) {
          await this.executorChoice.acceptSelection(w, "explicit", explicit, undefined, true);
        }
      }
      if (capabilities(w).executorSelection && !w.parallel?.enabled && w.plan?.id === agentId &&
          w.selection!.stage !== "ready" && failed === null && !this.sideDecision(w, "plan", text)) {
        const snapshot = await this.port.inspect(agentId);
        if (w.status !== "paused") w.status = snapshot?.permission ? "active" : "needs_input";
        this.seen(w, key);
        this.touch(w, w.selection!.error || `구현 담당 ${selectionStageLabel[w.selection!.stage]} 선택의 실제 답변을 기다립니다.`);
        await this.save();
        return;
      }
      if (await this.generalMode.finishGeneralChoice(w, agentId, text, goal, request, failed, key)) return;
      if (await this.transitionTurn(w, turn, request, messageIds)) return;
      const chatResume = await this.chatResume(w, turn, request);
      const role: Role = memberRole(w, agentId)!;
      if (chatResume === "resumed" && !this.sideDecision(w, role, text)) {
        this.seen(w, key);
        // This turn may itself have ended the outstanding instruction. Settle it before
        // keepMoving, so a later tick does not mistake its seen answer for a new stop.
        await this.clearSettled(w);
        await this.save();
        await this.advance(w);
      } else {
        await this.admitTurn(
          w,
          turn,
          request,
          goal,
          evidence,
          chatResume === "blocked",
          messageIds,
        );
      }
      if (chatResume === "resumed") await this.keepMoving(w);
      if (capabilities(w).standalone && w.plan?.id === agentId) {
        this.noteStandaloneTurn(w, key, failed, canceled, compacted);
        await this.compaction.maintainStandalone(w);
        await this.save();
      }
    });
  }
  /** A /compact turn is maintenance, never a new product response or a role handoff. */
  maintenanceEnded(agentId: string, key: string, compacted: boolean, maintenanceId?: string) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(w => memberRole(w, agentId) !== null);
      if (!w || !compacted || w.processed.includes(key)) return;
      const member = w[memberRole(w, agentId)!]!;
      this.seen(w, key);
      if (!this.compacting.has(member.id)) {
        if (member.compaction && maintenanceId === member.compaction) {
          const recovering = !!member.compactionError;
          this.compaction.finishCompaction(w, member, member.compactionTurnKey || member.lastTurnKey);
          if (recovering) member.compactionError = "압축 완료 확인됨. 압축 복구 버튼으로 유지보수를 재개하세요.";
        } else {
          member.compactedForTurn = member.lastTurnKey;
          // A confirmed explicit compaction also settles an older uncertain request.
          member.compaction = null;
          member.compactionTurnKey = "";
        }
      }
      await this.save();
    });
  }
  private async admitTurn(
    w: Workflow,
    turn: Inbox,
    request: string,
    goal: string,
    evidence: TurnEvidence | undefined,
    chatBlocked: boolean,
    messageIds?: readonly string[],
  ) {
    const { agentId, key, text, failed } = turn;
    const report = evidence?.report ?? text;
    const role: Role = memberRole(w, agentId)!;
    if (!(await this.admits(w, agentId, text, failed, request, key, report))) {
      if (capabilities(w).standalone && role === "plan") {
        if (w.inbox?.failureTurnId) w.inbox = null;
        await this.standaloneTurn(w, turn);
      }
      await this.rememberSideTurn(w, key, evidence);
      return;
    }
    if (failed !== null && w.status === "needs_input") {
      await this.rememberSideTurn(w, key, evidence);
      return;
    }
    // An agent runs one turn at a time, so while an instruction is in flight to it, the turn
    // it ends is that instruction's, even when the user steered or interrupted it on the way.
    let mine =
      !!w.pending &&
      w.pending.stage !== "queued" &&
      w.pending.role === role &&
      this.carries(w, w.pending, request, messageIds);
    // A lifecycle event may omit the delivered message, as when the user steered a long turn
    // or a compaction cut it from view. Only this exact completed response, read from the same
    // member's history, can establish that it ends the delivered instruction's turn.
    if (!mine && w.pending?.role === role && w.pending.stage === "sent" && failed === null &&
        this.sideDecision(w, role, text))
      mine = await this.received(w, turn, w.pending.id);
    // A review answer that comes after the user withdrew the start is no news about the held plan.
    if (role === "reviewer" && w.inbox && failed === null && !mine && w.parallel?.enabled && w.parallel.delegation?.state === "expired" &&
        !w.parallel.approval && !w.parallel.execution) {
      this.seen(w, key);
      await this.save();
      return;
    }
    const answers = w.inbox ? this.supersedes(w, role, agentId, text, failed, mine) : mine;
    if (answers === null) {
      // A result nobody has read yet outranks what the user says on the side meanwhile.
      this.seen(w, key);
      await this.save();
      return;
    }
    if (w.inbox) {
      this.invalidateApproval(w);
      this.seen(w, w.inbox.key);
      w.selectionPlan = "";
    }
    const resumed = !chatBlocked && w.status === "needs_input";
    if (resumed) w.status = "active";
    // A failure pause ends when the user carries the failed instruction on to a decision.
    if (w.status === "paused" && w.pending?.retry && w.pending.stage === "queued" &&
        w.pending.role === role && failed === null && this.sideDecision(w, role, text))
      w.status = "active";
    if (!w.goal && role === "plan") w.goal = goal.slice(0, 32000);
    w.inbox = { ...turn, resumed, answers };
    await this.save();
    await this.advance(w);
  }
  private async chatResume(
    w: Workflow,
    turn: Inbox,
    request: string,
  ): Promise<"resumed" | "blocked" | null> {
    const said = userText(request);
    if (
      !automates(w) ||
      !["paused", "error", "needs_input"].includes(w.status) ||
      w.generalTransition ||
      turn.failed !== null ||
      turn.canceled ||
      !requestsFederation(said)
    )
      return null;
    try {
      // The user's message also answers an open question; its finished turn decides what follows.
      await this.checkResume(w, w.asker ? said : "");
    } catch (error) {
      this.touch(w, `채팅 재개 불가: ${error instanceof Error ? error.message : String(error)}`);
      await this.save();
      return "blocked";
    }
    await this.prepareResume(w, false);
    w.asker = null;
    this.touch(w, "채팅의 연합개발 요청으로 자동 작업을 재개합니다.");
    await this.save();
    return "resumed";
  }
  private async recordTurnEvidence(
    w: Workflow,
    text: string,
    failed: string | null,
    evidence: TurnEvidence | undefined,
    agentId: string,
    key: string,
  ) {
    if (failed === null) return this.captureArtifacts(w, text, evidence, agentId, key);
    w.pushRetry = null;
    if (!evidence?.changed) return;
    this.newPushPhase(w);
    this.invalidatePush(w, "active");
    w.progress = "active";
    await this.renameWorkspaces(w, (await this.settings()).titleMarker);
    await this.save();
  }
  private async rememberSideTurn(w: Workflow, key: string, evidence?: TurnEvidence) {
    if (
      (w.mode !== "undecided" || evidence?.changed || evidence?.pushes.length) &&
      !w.processed.includes(key)
    )
      this.seen(w, key);
    await this.save();
  }
  private async transitionTurn(
    w: Workflow,
    turn: Inbox,
    request: string,
    messageIds?: readonly string[],
  ) {
    if (capabilities(w).current) {
      const requested = workflowRequestedMode(w, userText(request));
      if (requested && requested !== w.mode) {
        if (w.mode === "undecided") {
          if (await this.allowMode(w, requested)) {
            w.mode = requested;
            await this.rememberProject(w);
          }
        } else this.touch(w, "진행 중인 작업의 방식은 바꿀 수 없습니다. 현재 방식을 유지합니다. 다른 방식은 새 작업으로 시작하세요.");
        await this.save();
      }
      return false;
    }
    const switching =
      automates(w) &&
      !!w.execute &&
      w.plan?.id === turn.agentId &&
      workflowRequestedMode(w, userText(request)) === "general";
    if (splitGeneral(w) && workflowRequestedMode(w, userText(request)) === "federated" && await this.allowMode(w, "federated")) {
      w.mode = "federated";
      await this.rememberProject(w);
      await this.save();
    }
    if (switching && w.contract >= 3) {
      w.mode = "general";
      await this.rememberProject(w);
      await this.save();
      return false;
    }
    if (switching || w.generalTransition) {
      if (w.inbox && !w.transitionTurns.some((entry) => entry.key === w.inbox!.key))
        w.transitionTurns.push(w.inbox);
      w.transitionTurns.push(turn);
      // Only the latest turns matter for the handoff; an endless wait must not grow the file.
      if (w.transitionTurns.length > 20) w.transitionTurns.splice(0, w.transitionTurns.length - 20);
      this.seen(w, turn.key);
      await this.generalMode.returnToGeneral(w);
      return true;
    }
    // A real response establishes receipt even if a send acknowledgement was lost.
    if (
      w.mode === "general" &&
      w.generalDelivery &&
      (messageIds?.includes(w.generalDelivery.id) || request === w.generalDelivery.prompt)
    ) {
      w.generalDelivery.stage = "sent";
      w.status = "active";
      await this.save();
    }
    return false;
  }
  /**
   * Settles what a turn means before the flow itself sees it: the title, the mode, and
   * whether a finished flow starts again. False means the turn goes no further.
   */
  private async admits(
    w: Workflow,
    agentId: string,
    text: string,
    failed: string | null,
    request: string,
    key: string,
    report = text,
  ): Promise<boolean> {
    let transitioned = false;
    if (!capabilities(w).current && automates(w) && !w.execute && workflowRequestedMode(w, userText(request)) === "general") {
      this.generalMode.generalize(w);
      await this.rememberProject(w);
      await this.save();
    }
    if (capabilities(w).standalone) {
      if (failed === null) await this.renameFromResponse(w, agentId, text, false, request, report, key);
      return false;
    }
    if (capabilities(w).current && w.mode === "undecided") {
      if (failed === null) await this.renameFromResponse(w, agentId, text, false, request, report, key);
      return false;
    }
    if (!automates(w)) {
      // The request counts even when the turn that carried it failed.
      await this.noteModeRequest(w, userText(request));
      if (failed !== null) return false;
      if (!this.federates(w, text)) {
        await this.renameFromResponse(w, agentId, text, false, request, report, key);
        return false;
      }
      w.mode = "federated";
      w.wantsFederation = false;
      transitioned = true;
    }
    if (failed === null)
      await this.renameFromResponse(w, agentId, text, transitioned, request, report, key);
    if (w.status !== "completed") return true;
    if (w.plan?.id !== agentId || failed !== null) return false;
    try {
      const d = parseDecision(text);
      if (d.status === "note") {
        this.seen(w, key);
        this.remember(w, d.remember);
        await this.save();
        return false;
      }
    } catch {
      return false;
    }
    w.cycles = 0;
    w.turns = 0;
    w.planFingerprint = "";
    w.repeatedPlans = 0;
    w.status = "active";
    if (w.execute && w.execute.workspaceId === null) await this.executorChoice.restoreExecutor(w);
    return true;
  }
  /**
   * Whether the delivered message is part of the turn that just ended. A turn that finished
   * a moment before the delivery, or one that never received it, does not carry it. With no
   * record of the turn's messages there is nothing to judge by, and the turn counts.
   */
  private carries(
    w: Workflow,
    pending: Pending,
    request: string,
    messageIds?: readonly string[],
  ): boolean {
    if (!messageIds || (!messageIds.length && !request)) return true;
    return messageIds.includes(pending.id) || request.startsWith(`작업 ID: ${w.id}`);
  }
  /**
   * Decides what a side turn does to an inbox that is still unread, as happens while paused.
   * True: it takes the answer's place. False: it is stored as an ordinary turn. Null: the
   * unread answer stays and this turn is dropped.
   */
  private supersedes(
    w: Workflow,
    role: Role,
    agentId: string,
    text: string,
    failed: string | null,
    mine: boolean,
  ): boolean | null {
    const unread = w.inbox!;
    const d = failed === null ? this.sideDecision(w, role, text) : null;
    if (d?.status === "note") {
      this.remember(w, d.remember);
      return null;
    }
    if (!unread.answers) return mine;
    if (unread.failed !== null) {
      // That instruction ended in failure, so the user is driving from here.
      w.pending = null;
      return false;
    }
    // The addressee's newer decision replaces its answer and ends the instruction in its place.
    if (d && unread.agentId === agentId) return true;
    if (d?.status !== "complete" || role !== "plan") return null;
    // A planner may call the work done over a result it has not read. The answer did arrive,
    // so the instruction is over even if this turn is itself replaced before a resume.
    w.pending = null;
    return false;
  }
  /** A general conversation federates only after the user names that mode. */
  private async noteModeRequest(w: Workflow, said: string) {
    if (w.mode === "federated") return;
    const mode = workflowRequestedMode(w, said);
    if (!mode) return;
    if (mode === "general") {
      if (w.mode === "undecided") this.generalMode.generalize(w);
      await this.rememberProject(w);
    }
    const wants = mode === "federated";
    if (wants === w.wantsFederation && mode !== "general") return;
    w.wantsFederation = wants;
    await this.save();
  }
  /** Only a plan starts a federation; other blocks leave an unconnected conversation alone. */
  private federates(w: Workflow, text: string): boolean {
    if (!w.plan || (w.mode === "general" && !w.wantsFederation)) return false;
    try {
      return parseDecision(text).status === "plan";
    } catch {
      return false;
    }
  }
  private seen(w: Workflow, key: string) {
    w.processed.push(key);
    if (w.processed.length > 200) w.processed.splice(0, w.processed.length - 200);
  }
  private async renameFromResponse(
    w: Workflow,
    agentId: string,
    text: string,
    transitioned: boolean,
    request: string,
    report: string,
    key: string,
  ) {
    const settings = await this.settings();
    const requested = this.declared(w, agentId, text, request, report, key);
    const declared = await this.verified(w, requested);
    const progressed = declared !== null && declared !== w.progress;
    if (progressed) w.progress = declared;
    const member = w.plan ?? w.execute;
    const first = member?.id === agentId && !w.titled;
    if (![first, transitioned, progressed, this.pendingTitles.has(w.id)].some(Boolean)) return;
    const parsed = first && settings.koreanTitle ? parseTitle(text) : null;
    w.titled = true;
    if (!parsed && !settings.titleMarker && !transitioned) {
      await this.save();
      return;
    }
    let title = parsed ?? w.title;
    if (first && !parsed && member.workspaceId) {
      try {
        title = (await this.port.workspaceName(member.workspaceId)) ?? w.title;
      } catch {
        /* Keep the stored title when the workspace cannot be read. */
      }
    }
    w.title = stripTitleDecor(title);
    await this.save();
    await this.renameWorkspaces(w, settings.titleMarker, !parsed);
  }
  private async managedProgress(
    w: Workflow,
    declared: Workflow["progress"] | null,
  ): Promise<Workflow["progress"] | undefined> {
    if (
      w.managedPush &&
      w.managedPush.epoch === w.pushEpoch &&
      declared !== "active" &&
      declared !== "plan"
    ) {
      if (w.managedPush.state === "pushed") {
        await this.managedPushes.managedCompleted(w, w.managedPush);
        return "pushed";
      }
      return "done";
    }
    return undefined;
  }
  private setPushUnverified(w: Workflow, value: boolean) {
    if (w.pushUnverified === value) return;
    w.pushUnverified = value;
    this.pendingTitles.add(w.id);
  }
  private hasPushObligation(w: Workflow) {
    return !!(
      w.pushTargets.length ||
      w.invalidTargets ||
      w.managedPush ||
      w.pushReceipt ||
      w.pushUnverified ||
      w.pushApprovalPending
    );
  }
  private noPushProgress(w: Workflow): Workflow["progress"] {
    if (this.hasPushObligation(w)) {
      w.artifactNotice = "푸시 대상 또는 미확인 실행이 남아 있어 푸시 불필요로 완료할 수 없습니다.";
      return "done";
    }
    w.pushRetry = null;
    w.artifactNotice = "";
    return "no_push";
  }
  private async assertNoPushCompletion(w: Workflow) {
    if (w.progress !== "done" && w.progress !== "no_push")
      throw new Error("완료한 작업만 푸시 불필요로 정리할 수 있습니다.");
    if (this.hasPushObligation(w)) throw new Error("푸시 대상 또는 미확인 실행이 남아 있습니다.");
    if (
      w.pending ||
      w.inbox ||
      w.held ||
      w.asker ||
      w.generalTransition ||
      ["needs_input", "error"].includes(w.status)
    )
      throw new Error("대기 중인 작업이나 확인 요청을 먼저 마쳐 주세요.");
    await this.assertQuietProgressChange(w);
  }
  private async assertQuietProgressChange(w: Workflow) {
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (!member) continue;
      const snapshot = await this.port.inspect(member.id);
      if (!snapshot || !this.quiet(snapshot))
        throw new Error("진행 중인 대화가 끝난 뒤 완료 또는 푸시 상태를 변경하세요.");
    }
  }
  /** A same-flow execution receipt and remote confirmation are both required. */
  private async verified(
    w: Workflow,
    declared: Workflow["progress"] | null,
  ): Promise<Workflow["progress"] | null> {
    if (declared === "no_push") return this.noPushProgress(w);
    const managed = await this.managedProgress(w, declared);
    if (managed) return managed;
    if (declared !== "pushed") {
      if (declared === "active" || declared === "plan") this.setPushUnverified(w, false);
      if (declared !== null) w.pushRetry = null;
      return declared;
    }
    // Keep an unchanged legacy display during read-only follow-ups. This cannot promote
    // green work, create a receipt or pin it; new edits/targets/pending approval clear it first.
    if (w.progress === "pushed" && !w.pushReceipt && !w.invalidTargets) return "pushed";
    let pushed: boolean | null = null;
    w.pushRetry = null;
    if (
      !w.invalidTargets &&
      this.probe &&
      w.pushTargets.length &&
      w.pushReceipt?.key === pushReviewKey(w.pushTargets)
    ) {
      const targets = await Promise.all(
        w.pushTargets.map(async (target) => {
          const result = await this.probe?.pushedTarget?.(target).catch(() => null);
          if (result === true) return { ...target, result: "pushed" as const };
          if (result === false) return { ...target, result: "missing" as const };
          return { ...target, result: "unknown" as const };
        }),
      );
      w.pushCheck = { checkedAt: new Date().toISOString(), targets };
      pushed = targets.every((target) => target.result === "pushed");
      if (!pushed) w.pushRetry = { attempts: 0, after: this.now() + 30_000 };
      w.artifactNotice = "";
      if (!pushed)
        w.artifactNotice = w.pushRetry
          ? "원격 반영 확인을 재시도합니다. 기록한 저장소·원격·브랜치·커밋만 조회합니다."
          : "원격 반영을 확인하지 못했습니다. 작업 저장소와 푸시 대상 커밋을 확인하세요.";
    } else
      w.artifactNotice =
        "이 작업의 성공한 푸시 실행 기록과 대상 커밋이 일치하지 않습니다. 원격에 있다는 이유만으로 푸시 완료 처리하지 않습니다.";
    if (pushed === true) await this.queuePushReview(w);
    this.setPushUnverified(w, pushed !== true);
    // A failed confirmation can stay green; its pinned retry still needs durable storage.
    await this.save();
    if (pushed === true) return declared;
    return "done";
  }
  private async queuePushReview(w: Workflow) {
    if (!(await this.settings()).autoPinPushed || !this.lifecycle.supportsPins || !w.pushTargets.length)
      return;
    const key = pushReviewKey(w.pushTargets);
    if (w.pushReview?.key === key) {
      for (const row of w.pushReview.workspaces)
        if (row.phase === "withdrawn") row.phase = "queued";
      return;
    }
    const ids = [w.plan?.workspaceId, w.isolation === "worktree" ? null : w.execute?.workspaceId].filter((id): id is string => !!id);
    w.pushReview = {
      key,
      workspaces: [...new Set(ids)].map((id) => ({ id, phase: "queued", ownedPinAt: null })),
    };
  }
  private async syncStartPin(w: Workflow) {
    if (!w.startPin || !this.lifecycle.supportsPins) return;
    try {
      // Always active: starting a new phase never withdraws a workflow's start pin.
      await syncPushReview(w.startPin, this.lifecycle, () => this.save(), true, w.isolation === "worktree" ? w.execute?.workspaceId ?? null : null);
    } catch {
      w.artifactNotice =
        "새 작업 상단 고정 응답을 확인하지 못했습니다. 목록의 고정 상태를 다시 확인합니다.";
      await this.save();
    }
  }
  private async syncPushReview(w: Workflow) {
    if (!w.pushReview || !this.lifecycle.supportsPins) return false;
    const active =
      w.progress === "pushed" &&
      w.pushReview.key === pushReviewKey(w.pushTargets) &&
      !!w.pushCheck?.targets.length &&
      w.pushCheck.targets.every((target) => target.result === "pushed");
    try {
      return await syncPushReview(w.pushReview, this.lifecycle, () => this.save(), active, w.isolation === "worktree" ? w.execute?.workspaceId ?? null : null);
    } catch {
      w.artifactNotice =
        "상단 고정 변경 응답을 확인하지 못했습니다. 목록의 고정 상태를 다시 확인합니다.";
      await this.save();
      return false;
    }
  }
  adoptReviewPins(id: string, key: string, pins: { workspaceId: string; pinnedAt: string }[]) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((entry) => entry.id === id);
      const review = w?.pushReview;
      if (!w || !review || review.key !== key || w.progress !== "pushed" || !this.lifecycle.supportsPins)
        throw new Error("이전 자동 고정 기록과 현재 푸시 상태가 다릅니다.");
      const rows = [];
      for (const pin of pins) {
        const row = review.workspaces.find((entry) => entry.id === pin.workspaceId);
        const current = await this.lifecycle.get(pin.workspaceId);
        if (!row || row.phase !== "pinned" || row.ownedPinAt || current?.pinnedAt !== pin.pinnedAt)
          throw new Error("고정이 변경됐거나 이미 확인됐습니다. 기존 고정을 보존합니다.");
        rows.push({ row, expectedPin: pin });
      }
      for (const { row, expectedPin } of rows) row.ownedPinAt = expectedPin.pinnedAt;
      await this.save();
      return { adopted: rows.length };
    });
  }
  /** Retry only a reported push, with its pinned targets, while both conversations are idle. */
  private async retryPush(w: Workflow) {
    // The strict history port moves this verification outside the shared workflow queue.
    if ([this.port.pushAuditHistory, w.managedPush].some(Boolean)) return;
    const retry = w.pushRetry;
    if (!retry || retry.after > this.now()) return;
    if (w.progress !== "done" || w.invalidTargets || !w.pushTargets.length) {
      w.pushRetry = null;
      return;
    }
    if (w.generalTransition || w.inbox || w.pending || w.status === "needs_input") return;
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (!member) continue;
      const snapshot = await this.port.inspect(member.id).catch(() => null);
      if (!snapshot || snapshot.archived || !this.quiet(snapshot)) return;
    }
    const progress = await this.verified(w, "pushed");
    if (progress === "pushed") {
      w.progress = "pushed";
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
    } else if (w.pushRetry) {
      const attempts = retry.attempts + 1;
      w.pushRetry =
        attempts < 5
          ? { attempts, after: this.now() + Math.min(30_000 * 2 ** attempts, 300_000) }
          : null;
      if (!w.pushRetry)
        w.artifactNotice =
          "원격 반영 재확인이 끝났습니다. 작업 저장소와 푸시 대상 커밋을 확인하세요.";
    }
  }
  auditPushes() {
    return this.pushAudit.auditPushes();
  }
  private declared(
    w: Workflow,
    agentId: string,
    text: string,
    request = "",
    report = text,
    key = "",
  ): Workflow["progress"] | null {
    if (pushPending(report)) return w.contract >= 3 && automates(w) && w.status !== "completed" ? null : "done";
    // The user's own line wins and works in conversations created before the progress prompt.
    // Messages delivered by this plugin start with the flow id and are never read as one.
    const user = parseProgress(userText(request));
    if (user) return user;
    const stated = parseProgress(report) ?? parseProgress(text);
    if (
      stated !== "active" &&
      stated !== "plan" &&
      w.pushReceipt?.agentId === agentId &&
      w.pushReceipt.turnKey === key
    )
      return "pushed";
    // Contract 3 promotes completion only after the planner verdict gate in complete().
    if (w.contract >= 3 && automates(w) && ["done", "no_push"].includes(stated ?? "")) return null;
    if (stated) return stated;
    // A block completes the work only from a federation's planner or a lone legacy executor.
    const finishes = w.plan ? automates(w) && w.plan.id === agentId : true;
    if (!finishes || w.progress === "pushed" || w.progress === "no_push" || w.contract >= 3) return null;
    try {
      return parseDecision(text).status === "complete" ? "done" : null;
    } catch {
      return null;
    }
  }
  /** Flows from before progress tracking are green when finished or awaiting a read complete. */
  private legacyProgress(w: Workflow): Workflow["progress"] {
    if (w.progress !== "active" || !automates(w)) return w.progress;
    const waiting = w.inbox?.failed === null && this.declared(w, w.inbox.agentId, w.inbox.text);
    return w.status === "completed" || waiting === "done" ? "done" : w.progress;
  }
  private async ensureNumber(w: Workflow) {
    if (w.number) return;
    w.number = nextNumber((await this.db()).sequences, w.projectId);
    await this.save();
  }
  private pushTitleState(w: Workflow) {
    return w.managedPush?.state ?? (w.pushUnverified ? "unknown" : undefined);
  }
  private waitingFor(w: Workflow) {
    return automates(w) && w.status === "active" && w.pending?.stage === "queued"
      ? w.writerWait?.blocker || undefined
      : undefined;
  }
  /** Each workspace keeps its current name unless a new title was just chosen. */
  private async titles(
    w: Workflow,
    marker: boolean,
    detail: { number: number; progress: Workflow["progress"] },
    keep: boolean,
  ) {
    const paired = automates(w) && !!w.plan;
    // The executor is a tab in the planner's workspace. Only flows from before that keep
    // two workspaces, each naming its role.
    const apart = !!w.execute?.workspaceId && w.execute.workspaceId !== w.plan?.workspaceId;
    const projectName = await this.port.projectName(w.projectId, w.cwd);
    const rows: {
      workspaceId: string;
      title: string;
      base: string;
      found: boolean;
    }[] = [];
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (!member?.workspaceId || rows.some((row) => row.workspaceId === member.workspaceId))
        continue;
      const name = keep
        ? await this.port.workspaceName(member.workspaceId).catch(() => null)
        : null;
      const base = (name && stripTitleDecor(name)) || w.title;
      const review = w.pushReview?.workspaces.find((row) => row.id === member.workspaceId);
      const pushReview =
        detail.progress === "pushed" &&
        !!review &&
        ["queued", "sent", "pinned"].includes(review.phase);
      let role: TitleRole = "pair";
      if (apart) role = member === w.plan ? "plan" : "execute";
      rows.push({
        workspaceId: member.workspaceId,
        base,
        found: name !== null,
        title: decorateTitle(member.config.provider, paired ? role : null, base, marker, {
          ...detail,
          projectName,
          generation: member.generation,
          pushReview,
          pushState: this.pushTitleState(w),
          waitingFor: this.waitingFor(w),
        }).slice(0, 120),
      });
    }
    return rows;
  }
  private async renameWorkspaces(w: Workflow, marker: boolean, keep = true) {
    await this.syncStartPin(w);
    await this.syncPushReview(w);
    await this.ensureNumber(w);
    let failed = false;
    for (const row of await this.titles(w, marker, w, keep)) {
      try {
        await this.port.rename(row.workspaceId, row.title);
      } catch {
        failed = true;
        console.error("role-workflow: workspace rename failed");
      }
    }
    if (failed) this.pendingTitles.add(w.id);
    else this.pendingTitles.delete(w.id);
  }
  /** Re-read same-task execution evidence without replaying agent actions or messages. */
  private async recoverPushReceipt(w: Workflow, reported: boolean) {
    if (w.pushReceipt?.key === pushReviewKey(w.pushTargets)) return;
    const members = [w.execute, w.plan].filter((member) => !!member);
    const histories = [];
    for (const member of members) {
      const snapshot = await this.port.inspect(member.id);
      if (!snapshot || !this.quiet(snapshot))
        throw new Error("진행 중인 대화가 끝난 뒤 푸시 상태를 확인하세요.");
      const turn = await this.port.history(member.id);
      const report = turn.evidence?.report ?? turn.text;
      if (
        turn.failed ||
        pushPending(report) ||
        ["active", "plan"].includes(parseProgress(report) ?? "")
      )
        return;
      histories.push({ member, turn, report });
    }
    for (const { member, turn, report } of histories) {
      if (parseProgress(report) !== "pushed" || !turn.evidence?.pushes.length) continue;
      if (reported)
        await this.capturePushEvidence(w, turn.evidence, true, member.id, turn.key, "pushed");
      else {
        // Re-read rejected targets, without replaying old edit scopes, memories or checks.
        const prose = proseArtifacts(turn.text);
        let targets = prose.pushTargets;
        try {
          targets = parseDecision(turn.text)?.pushTargets ?? targets;
        } catch {
          /* General prose has no decision block. */
        }
        await this.captureTargets(
          w,
          { repositories: undefined, pushTargets: targets, invalidTargets: prose.invalidTargets },
          undefined,
          turn.evidence,
        );
        await this.capturePushEvidence(w, turn.evidence, !!targets, member.id, turn.key, "pushed");
      }
    }
  }
  private async historicalPushReady(w: Workflow, agentId: string) {
    if (
      w.mode !== "general" ||
      w.progress !== "done" ||
      !["active", "completed"].includes(w.status) ||
      w.generalTransition ||
      w.pending ||
      w.inbox ||
      w.managedPush ||
      w.pushReceipt
    )
      throw new Error("새 작업이나 기존 푸시 기록이 있는 작업은 과거 응답으로 복구할 수 없습니다.");
    const members = [w.plan, w.execute, w.reviewer].filter((member) => !!member);
    if (!members.some((member) => member.id === agentId))
      throw new Error("현재 작업의 대화에서만 과거 푸시를 확인할 수 있습니다.");
    for (const member of members) {
      const snapshot = await this.port.inspect(member.id);
      if (
        !snapshot ||
        snapshot.archived ||
        member.compaction ||
        snapshot.status !== "idle" ||
        snapshot.permission
      )
        throw new Error("현재 대화가 모두 대기 상태일 때만 과거 푸시를 확인할 수 있습니다.");
    }
  }
  private historicalDecision(text: string) {
    try {
      return parseDecision(text);
    } catch {
      if (text.includes("<paseo-workflow>"))
        throw new Error("과거 응답 이후의 구조화된 작업 상태를 확인할 수 없습니다.");
      return undefined;
    }
  }
  private async validateHistoricalFollowup(w: Workflow, turn: History, targetKey: string) {
    const report = turn.evidence?.report ?? turn.text;
    if (
      turn.failed !== null ||
      turn.compacted ||
      turn.evidence?.changed ||
      turn.evidence?.pushes.length ||
      pushPending(report) ||
      ["active", "plan"].includes(parseProgress(report) ?? "") ||
      this.historicalFollowupStartsWork(turn.text)
    )
      throw new Error("선택한 푸시 뒤에 새 작업이나 미확인 실행이 있어 복구하지 않습니다.");
    await this.validateHistoricalFollowupArtifacts(w, turn.text, targetKey);
  }
  private historicalFollowupStartsWork(text: string) {
    // Check each declaration with the normal fence/block rules, not only the final one.
    return [...text.matchAll(/^작업상태:[ \t]*(계획|진행)[ \t]*$/gm)].some((match) =>
      ["active", "plan"].includes(
        parseProgress(text.slice(0, match.index + match[0].length)) ?? "",
      ),
    );
  }
  private async validateHistoricalFollowupArtifacts(w: Workflow, text: string, targetKey: string) {
    if (text.split("<paseo-workflow>").length > 2)
      throw new Error("선택한 푸시 뒤에 여러 작업 상태 블록이 있어 복구하지 않습니다.");
    const prose = proseArtifacts(text);
    const decision = this.historicalDecision(text);
    // Completion replies are told to repeat their exact targets; only a different set is new.
    const repeated =
      prose.pushTargets !== undefined &&
      pushReviewKey(await resolvedPushTargets(this.probe, w.cwd, prose.pushTargets)) === targetKey;
    if (
      prose.invalidTargets ||
      (prose.pushTargets !== undefined && !repeated) ||
      prose.repositories !== undefined ||
      decision?.pushTargets !== undefined ||
      decision?.repositories !== undefined ||
      (decision && !["note", "complete"].includes(decision.status))
    )
      throw new Error("선택한 푸시 뒤에 작업 계획 또는 저장소·푸시 대상이 다시 보고되었습니다.");
  }
  private async validateHistoricalSourceTargets(w: Workflow, turn: History, targetKey: string) {
    const prose = proseArtifacts(turn.text);
    const decision = this.historicalDecision(turn.text);
    const reported = decision?.pushTargets ?? prose.pushTargets;
    if (prose.invalidTargets) throw new Error("선택한 응답의 푸시 대상 보고를 읽을 수 없습니다.");
    if (reported) {
      const targets = await resolvedPushTargets(this.probe, w.cwd, reported);
      if (pushReviewKey(targets) !== targetKey)
        throw new Error("선택한 응답의 푸시 대상 보고가 현재 작업 대상과 다릅니다.");
    }
  }
  private async recoverHistoricalPush(w: Workflow, source: { agentId: string; messageId: string }) {
    await this.historicalPushReady(w, source.agentId);
    if (!this.port.historicalPush || !w.pushTargets.length || w.invalidTargets)
      throw new Error("현재 푸시 대상과 과거 응답을 함께 확인할 수 없습니다.");
    const targetKey = pushReviewKey(w.pushTargets);
    const { turn, later } = await this.port.historicalPush(source.agentId, source.messageId);
    const report = turn.evidence?.report ?? turn.text;
    if (
      turn.failed !== null ||
      !turn.key ||
      !turn.evidence?.pushes.length ||
      parseProgress(report) !== "pushed" ||
      pushPending(report)
    )
      throw new Error("선택한 응답에서 성공한 푸시 실행과 완료 보고를 확인할 수 없습니다.");
    await this.validateHistoricalSourceTargets(w, turn, targetKey);
    for (const followup of later) await this.validateHistoricalFollowup(w, followup, targetKey);
    const executions = await Promise.all(
      turn.evidence.pushes.map((push) => this.observedPushes(w, [push], w.pushTargets)),
    );
    if (
      executions.some((rows) => rows.length !== 1) ||
      pushReviewKey(executions.flat().map((row) => row.target)) !== targetKey
    )
      throw new Error("선택한 응답의 실제 푸시 대상이 현재 작업 대상과 다릅니다.");
    const latest = await this.port.history(source.agentId);
    if (
      !latest.key ||
      latest.key !== (later.at(-1) ?? turn).key ||
      pushReviewKey(w.pushTargets) !== targetKey
    )
      throw new Error("확인 중 대화 또는 푸시 대상이 바뀌었습니다. 최신 기록을 다시 확인하세요.");
    await this.historicalPushReady(w, source.agentId);
    await this.capturePushEvidence(w, turn.evidence, true, source.agentId, turn.key, "pushed");
  }
  /** Sets the colour of one numbered flow, verifying a requested push from its own evidence. */
  setProgress(
    number: number,
    progress: Workflow["progress"],
    project = "",
    targets?: PushTarget[],
    source?: { agentId: string; messageId: string },
  ) {
    return this.serial(async () => {
      const db = await this.db();
      const matches = db.workflows.filter(
        (candidate) =>
          candidate.number === number &&
          (!project ||
            [candidate.projectId, candidate.cwd, path.basename(candidate.cwd)].includes(project)),
      );
      if (!matches.length) throw new Error(`${number}번 작업을 찾을 수 없습니다.`);
      if (matches.length > 1)
        throw new Error(
          `${number}번 작업이 여러 프로젝트에 있습니다(${matches
            .map((match) => path.basename(match.cwd))
            .join(", ")}). 프로젝트 폴더 이름을 함께 지정하세요.`,
        );
      const w = matches[0];
      if (progress === "no_push") await this.assertNoPushCompletion(w);
      if (source) {
        if (progress !== "pushed" || targets !== undefined)
          throw new Error(
            "과거 푸시 복구는 현재 대상을 유지한 푸시 상태 확인에만 사용할 수 있습니다.",
          );
        await this.recoverHistoricalPush(w, source);
      }
      if (targets && progress !== "pushed")
        throw new Error("푸시 상태를 확인할 때만 푸시 대상을 지정하세요.");
      if (progress === "active" || progress === "plan") {
        this.newPushPhase(w);
        w.pushTargets = [];
        this.invalidatePush(w, progress);
      }
      if (targets) {
        await this.assertQuietProgressChange(w);
        const next = await resolvedPushTargets(
          this.probe,
          w.cwd,
          pushTargetsSchema.min(1).parse(targets),
        );
        if (
          w.repositories.length &&
          next.some((target) => !w.repositories.includes(target.repository))
        )
          throw new Error("푸시 대상이 선택된 작업 저장소에 포함되지 않습니다.");
        if (pushReviewKey(next) !== pushReviewKey(w.pushTargets)) {
          this.newPushPhase(w);
          this.invalidatePush(w);
        }
        w.pushTargets = next;
        w.pushCheck = null;
        w.invalidTargets = false;
      }
      if (progress !== "pushed") {
        this.newPushPhase(w);
        this.invalidatePush(w, progress);
      } else if (!source) await this.recoverPushReceipt(w, !!targets);
      w.progress = (await this.verified(w, progress))!;
      await this.save();
      await this.renameWorkspaces(w, db.settings.titleMarker);
      return (await this.titles(w, db.settings.titleMarker, w, true)).map((row) => row.title);
    });
  }
  /** Converts existing titles to the current format. Unmanaged rows have no workflow. */
  retitle(apply: boolean, unmanaged: Unmanaged[], renumber = false) {
    return this.serial(async () => {
      const db = await this.db();
      const marker = db.settings.titleMarker;
      const managed = new Set(
        db.workflows.flatMap((w) => [w.plan?.workspaceId, w.execute?.workspaceId]),
      );
      const flowless = unmanaged.filter((item) => !managed.has(item.workspaceId));
      const numbers = numbering(db, flowless, renumber);
      const rows: {
        workspaceId: string;
        title: string;
        error: string | null;
      }[] = [];
      for (const w of db.workflows) {
        const number = numbers.of(`flow:${w.id}`);
        const progress = this.legacyProgress(w);
        const titles = await this.titles(w, marker, { number, progress }, true);
        if (apply) Object.assign(w, { number, progress, title: titles[0]?.base ?? w.title });
        // Archived or unreadable workspaces keep their titles.
        for (const row of titles)
          if (row.found) rows.push({ workspaceId: row.workspaceId, title: row.title, error: null });
      }
      for (const item of flowless)
        rows.push({
          workspaceId: item.workspaceId,
          title: decorateTitle(item.provider, item.role, stripTitleDecor(item.title), marker, {
            projectName: await this.port.projectName(item.projectId, item.cwd),
            number: numbers.of(`row:${item.workspaceId}`),
            // Without a flow the colour lives only in the title, so it is carried over.
            progress: titleProgress(item.title) ?? "active",
          }).slice(0, 120),
          error: null,
        });
      if (!apply) return rows;
      db.sequences = numbers.sequences;
      await this.save();
      for (const row of rows) {
        try {
          await this.port.rename(row.workspaceId, row.title);
        } catch (error) {
          row.error = error instanceof Error ? error.message : String(error);
        }
      }
      return rows;
    });
  }
  private dispatch(event: NotificationEvent) {
    void Promise.resolve()
      .then(() => this.notify(event))
      .catch(() => console.error("role-workflow: notification failed"));
  }
  permission(
    agentId: string,
    request: {
      id: string;
      title?: string;
      description?: string;
      name?: string;
      kind: string;
      input?: unknown;
    },
  ) {
    return this.serial(async () => {
      const db = await this.db();
      const w = db.workflows.find(
        (candidate) => memberRole(candidate, agentId) !== null,
      );
      const key = `${agentId}:${request.id}`;
      if (w && capabilities(w).current && w.mode === "undecided" && w.plan?.id === agentId) {
        const history = await this.port.history(agentId).catch(() => null);
        const requested = workflowRequestedMode(w, history?.goal ?? "");
        if (requested && w.singlePlan) await this.choosePlanningMode(w, requested === "general" ? "일반개발" : "연합개발");
        else if (requested && await this.allowMode(w, requested)) { w.mode = requested; await this.rememberProject(w); }
      }
      const questionId = request.id.replace(/^permission-/, "");
      if (w && capabilities(w).executorSelection && !this.firstPlan(w) && w.plan?.id === agentId && request.kind === "question") {
        this.executorChoice.rememberSelectionQuestion(w, questionId, request.input);
        await this.save();
      } else await this.generalMode.rememberGeneralQuestion(w, agentId, request, db.settings);
      if (w?.plan?.id === agentId && request.kind === "question") {
        const parsed = z
          .object({
            questions: z.array(
              z.object({
                question: z.string(),
                header: z.string().optional(),
                options: z.array(z.object({ label: z.string() })),
              }),
            ),
          })
          .safeParse(request.input);
        const question = parsed.success
          ? parsed.data.questions.find(
              (item) => w.contract >= 8
                ? item.question === "진행 방식을 선택하세요" && item.header === "방식" &&
                  item.options.length === modeLabels(w).length &&
                  modeLabels(w).every(label => item.options.some(option => normalizeModeLabel(option.label) === label))
                : (w.contract < 6 || item.question === "진행 방식을 선택하세요") &&
                item.options.some((option) => (w.contract >= 6 ? normalizeModeLabel(option.label) : option.label) === "일반개발") &&
                item.options.some((option) => (w.contract >= 6 ? normalizeModeLabel(option.label) : option.label) === "연합개발"),
            )
          : undefined;
        if (question) {
          const review = w.contract >= 7 && w.brainstorm && w.mode === "undecided" && parsed.success
            ? parsed.data.questions.find(item => item.question === "계획 검증을 켤까요?" && item.header === "계획검증" &&
              item.options.length === 2 && item.options.some(o => o.label === "켜기") && item.options.some(o => o.label === "끄기")) : undefined;
          this.modeQuestions.set(key, { question: question.question, header: question.header,
            ...(review ? { review: { question: review.question, header: review.header! } } : {}) });
          if (this.modeQuestions.size > 200)
            this.modeQuestions.delete(this.modeQuestions.keys().next().value!);
        }
      }
      if (
        !w ||
        !automates(w) ||
        !db.settings.notifyPermission ||
        this.permissions.has(key)
      )
        return;
      this.permissions.add(key);
      if (this.permissions.size > 200)
        this.permissions.delete(this.permissions.values().next().value!);
      const member = w[memberRole(w, agentId)!];
      this.dispatch({
        kind: "permission",
        title: `권한 요청 · ${w.title}`,
        body: request.title || request.description || request.name || request.kind,
        agentId,
        workspaceId: member?.workspaceId ?? "",
      });
    });
  }
  permissionResolved(agentId: string, requestId: string, resolution: AgentPermissionResponse) {
    return this.serial(async () => {
      const key = `${agentId}:${requestId}`;
      const workflow = (await this.db()).workflows.find(w => w.plan?.id === agentId);
      if (workflow && capabilities(workflow).executorSelection && !this.firstPlan(workflow)) {
        const pending = workflow.selection?.pending;
        if (pending?.id === requestId.replace(/^permission-/, "") && resolution.behavior === "allow") {
          const values = selectionAnswers(resolution.updatedInput, pendingFields(pending));
          await this.executorChoice.acceptSelection(workflow, requestId, values);
        }
      } else await this.generalMode.resolveGeneralQuestion(agentId, requestId, resolution);
      const question = this.modeQuestions.get(key);
      this.modeQuestions.delete(key);
      if (!question || resolution.behavior !== "allow") return;
      const parsed = z
        .object({ answers: z.record(z.string(), z.unknown()) })
        .safeParse(resolution.updatedInput);
      if (!parsed.success) return;
      const answers = parsed.data.answers;
      const answer =
        answers[question.question] ?? (question.header ? answers[question.header] : undefined);
      const label = typeof answer === "string" ? ((workflow?.contract ?? 1) >= 6 ? normalizeModeLabel(answer) : answer) : "";
      if (workflow && workflow.contract >= 8) {
        const reviewAnswer = question.review && (answers[question.review.question] ?? answers[question.review.header]);
        await this.choosePlanningMode(workflow, label, reviewAnswer === "켜기" ? true : reviewAnswer === "끄기" ? false : undefined);
        return;
      }
      if (label !== "브레인스토밍" && label !== "일반개발" && label !== "연합개발") return;
      const w = (await this.db()).workflows.find(
        (candidate) => memberRole(candidate, agentId) !== null,
      );
      if (label === "브레인스토밍") {
        if (w) await this.startBrainstorm(w);
        return;
      }
      const mode = label === "일반개발" ? "general" : "federated";
      if (!w || !w.plan) return;
      if (w.mode !== mode) await this.applyModeChoice(w, agentId, mode);
      if (w.contract >= 7 && question.review && label === "연합개발" && w.mode === "federated" && this.firstPlan(w)) {
        const values = [question.review.question, question.review.header].filter(key => Object.hasOwn(answers, key)).map(key => answers[key]);
        if (values.length && values.every(value => value === values[0]) && (values[0] === "켜기" || values[0] === "끄기")) {
          w.reviewSelection.enabled = values[0] === "켜기";
          await this.save();
        }
      }
    });
  }
  async federationStatus(cwd?: string) {
    return (this.federation = await (this.port.federationAvailability?.(cwd) ?? { available: true, reason: null }));
  }
  private async allowMode(w: Workflow, mode: "general" | "federated") {
    if (mode === "general") return true;
    const availability = await this.federationStatus(w.cwd);
    if (availability.available) {
      if (availability.reason) this.touch(w, availability.reason);
      return true;
    }
    this.touch(w, availability.reason ?? "실행 가능한 제품이 없어 연합개발을 선택할 수 없습니다.");
    return false;
  }
  /** The planner's two finished plans, validated and stored before the user chooses (contract 9). */
  private async designPlansTurn(w: Workflow, agentId: string, text: string, failed: string | null, request: string, messageIds?: readonly string[]) {
    if (w.contract < 9 || !w.brainstorm || w.mode !== "undecided" || w.plan?.id !== agentId || failed !== null) return;
    const box = w.designPlans?.outbox;
    // A real turn that answers the owed message establishes its receipt even if the send acknowledgement was lost.
    if (box && box.stage !== "sent" && messageIds?.includes(box.id)) box.stage = "sent";
    let submitted: Record<string, unknown> | undefined;
    try { submitted = parseDecision(text).designPlans; } catch { /* a block this turn cannot carry plans */ }
    if (!submitted) {
      // The user kept talking after the plans were stored: they no longer describe the discussion until new ones arrive.
      // A label typed as a choice, and the host's own messages, are not discussion.
      const current = w.designPlans;
      if (current?.plans && !current.stale && request.trim() && !designChoiceOf(request, current.plans)) {
        current.stale = true;
        this.touch(w, `${STALE_REASON}.`);
        await this.save();
      }
      return;
    }
    const checked = validateDesignPlans(submitted);
    if (checked.ok) {
      const version = createHash("sha256").update(JSON.stringify(checked.plans)).digest("hex");
      if (w.designPlans?.version !== version)
        w.designPlans = designPlansStateSchema.parse({ version, plans: checked.plans, posted: w.designPlans?.posted, outbox: w.designPlans?.outbox });
      w.designPlans!.stale = false;
      this.touch(w, `두 실행안이 준비됐습니다. 일반개발${checked.plans.parallel ? ` · 병렬개발 ${checked.plans.parallel.branches.length}갈래` : ""} 중 고르세요.`);
    } else {
      const issue = `실행안이 완성되지 않아 개발 선택지를 내지 않습니다: ${checked.reasons.join("; ")}`;
      const asked = !!w.designPlans && !w.designPlans.plans && w.designPlans.repairAsked;
      w.designPlans = designPlansStateSchema.parse({ issue, repairAsked: true, posted: w.designPlans?.posted, outbox: w.designPlans?.outbox });
      this.touch(w, issue);
      // One repair request per incomplete streak; after that the user sees the reason on the card.
      if (!asked) this.queueDesignMessage(w,
        `작업 ID: ${w.id}\n두 실행안을 저장하지 못했습니다: ${checked.reasons.join("; ")}\n빠진 항목을 채워 note 상태 블록의 designPlans로 다시 내세요. 방식은 묻지 않는다.`);
    }
    // The earlier brainstorm start suppresses the ordinary mode card; this screen has its own marker.
    if (w.designPlans && !w.designPlans.posted && this.port.modePicker)
      w.designPlans.posted = await this.port.modePicker(w.plan.id, w.id).then(() => true, () => false);
    await this.save();
    await this.deliverDesign(w);
  }
  /** Records the one message the planner is owed; it goes out when the conversation is free, and only once. */
  private queueDesignMessage(w: Workflow, prompt: string) {
    if (!w.designPlans) w.designPlans = designPlansStateSchema.parse({});
    w.designPlans.outbox = { id: randomUUID(), prompt, stage: "queued", attempts: 0 };
  }
  /**
   * Sends the owed message once the planner is free. A failed send is looked up in the history before anything is
   * sent again; one more attempt is made, and after that the card says the receipt is unknown instead of staying silent.
   */
  private async deliverDesign(w: Workflow) {
    const box = w.designPlans?.outbox;
    if (!box || !w.plan || box.stage === "sent" || box.stage === "uncertain") return;
    const received = async () => (await this.port.history(w.plan!.id, box.id).catch(() => null))?.messageIds.includes(box.id) ?? false;
    if (box.stage === "sending") {
      if (await received()) box.stage = "sent";
      else if (box.attempts < 2) box.stage = "queued";
      else { box.stage = "uncertain"; this.touch(w, "계획 담당에게 보낸 안내의 수신을 확인하지 못했습니다. 계획 담당 대화에서 확인하고 직접 이어가세요."); }
      await this.save();
      if (box.stage !== "queued") return;
    }
    const snapshot = await this.port.inspect(w.plan.id).catch(() => null);
    if (!snapshot || snapshot.archived || snapshot.permission || snapshot.status === "running" || snapshot.status === "initializing") return;
    box.stage = "sending";
    box.attempts++;
    await this.save();
    try {
      await this.port.send(w.plan.id, box.prompt, box.id);
      box.stage = "sent";
    } catch {
      // The next check reads the history first: a send that did arrive is never repeated.
      this.touch(w, "계획 담당에게 안내를 보내지 못했습니다. 수신 여부를 확인하고 한 번 더 시도합니다.");
    }
    await this.save();
  }

  private async choosePlanningMode(w: Workflow, label: string, review?: boolean) {
    if (w.contract < 8 || w.mode !== "undecided" || !w.plan) return false;
    let designed: DesignChoice | null = null;
    if (w.contract >= 9 && w.brainstorm) {
      designed = designChoiceOf(label, offeredPlans(w.designPlans));
      if (!designed) return false;
      if (designed === "discuss") {
        // Ending the discussion asks nothing and sends nothing.
        if (w.designPlans) w.designPlans.closed = true;
        this.touch(w, "논의로 마쳤습니다.");
        await this.save();
        return true;
      }
      label = { general: "일반개발", parallel: "병렬개발", single: "단일개발" }[designed];
    } else if (!modeLabels(w).includes(label)) return false;
    if (label === "브레인스토밍") await this.startBrainstorm(w);
    else if (label === "단일개발") {
      w.singlePlan = {stage: "planning", review: review ?? null};
      w.brainstorm = false;
      this.touch(w, "단일 계획을 작성한 뒤 일반개발 또는 연합개발을 선택하세요.");
    } else if (label !== "개발 안 함") {
      const mode = label === "일반개발" ? "general" : "federated";
      if (mode === "federated" && !await this.allowMode(w, mode)) { await this.save(); return false; }
      const stored = designed === "parallel" ? parallelPlanBlock(w.designPlans!.plans!) : null;
      if (label === "병렬개발") {
        w.parallel = {
          enabled: true, runtimeVersion: w.contract >= 9 ? 3 : 2, planVersion: null, plan: null,
          // A plan finished before the choice needs no request: the stored one is read as if it had just arrived.
          ...(stored ? {} : { firstPlanRequest: { id: `role-workflow-mode:${w.id}:parallel`, stage: "waiting" as const } }),
        };
        if (w.status === "needs_input") w.status = "active";
        this.touch(w, stored ? "확정된 갈래 계획을 불러왔습니다." : "담당 응답을 기다립니다.");
        await this.bindParallelUpdate(w);
      }
      const selectedReview = w.singlePlan ? w.singlePlan.review : review;
      if (mode === "federated" && selectedReview !== undefined) w.reviewSelection.enabled = selectedReview;
      w.singlePlan = null;
      w.brainstorm = false;
      await this.applyModeChoice(w, w.plan.id, mode, true);
      if (stored) {
        w.inbox = inboxSchema.parse({ key: `design-plan:${w.designPlans!.version}`, agentId: w.plan.id, text: stored,
          failed: null, compacted: false, answers: false });
        await this.save();
        await this.advance(w);
      }
      if (w.parallel?.firstPlanRequest && !w.modePickerPosted && this.port.modePicker) {
        w.modePickerPosted = await this.port.modePicker(w.plan.id, w.id).then(() => true, () => false);
      }
    }
    await this.save();
    return true;
  }

  /** Records a work-mode choice from the question tool or the in-chat card. */
  private async applyModeChoice(w: Workflow, agentId: string, mode: "general" | "federated", allowed = false) {
    if (capabilities(w).current && w.mode !== "undecided") {
      this.touch(w, "진행 중인 작업의 방식은 바꿀 수 없습니다. 다른 방식은 새 작업으로 시작하세요.");
      await this.save();
      return;
    }
    if (!allowed && !await this.allowMode(w, mode)) { await this.save(); return; }
    // Clear stale questions before queuing a transition as well as before an immediate choice.
    for (const pending of this.modeQuestions.keys())
      if (pending.startsWith(`${agentId}:`)) this.modeQuestions.delete(pending);
    if (mode === "general" && w.execute && w.contract < 3) {
      await this.generalMode.returnToGeneral(w);
      return;
    }
    if (w.singlePlan) {
      if (mode === "federated") w.reviewSelection.enabled = w.singlePlan.review;
      w.singlePlan = null;
    }
    const established = w.mode !== "undecided";
    if (mode === "general" && !(w.contract >= 3 && automates(w))) this.generalMode.generalize(w);
    else w.mode = mode;
    w.wantsFederation = false;
    await this.rememberProject(w);
    await this.save();
    if ((mode === "federated" || established) && w.titled)
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
  }
  private async requestParallelPlan(w: Workflow) {
    const request = w.parallel?.firstPlanRequest;
    if (!request || !w.plan || this.parallelBlocked(w) || w.status !== "active" || w.inbox || w.pending ||
        w.asker || request.stage === "retry") return;
    const prompt = (request.prompt ?? "병렬개발을 선택했습니다. 직전 요청의 갈래별 계획을 작성하세요.") + "\n전달 ID: " + request.id;
    try {
      const continuation = w.parallel?.continuation;
      if (continuation && request.stage === "waiting") {
        const identity = await this.probe?.identity?.(w.cwd);
        if (canonicalDecision(identity) !== canonicalDecision(continuation.candidate) ||
            await this.placementBlocker(w) || await this.busyWriter(w))
          throw new Error("선택한 폴더의 기준 또는 사용 상태가 달라졌습니다.");
        if (!w.plan.workspaceId) await this.prepareMember(w, "plan");
      }
      const snapshot = await this.port.inspect(w.plan.id);
      if (!snapshot || snapshot.archived) throw new Error("계획 담당 대화를 확인할 수 없습니다.");
      if (request.stage === "waiting" && !this.receptive(snapshot)) return;
      if (continuation && await resolvedFolder(snapshot.cwd) !== continuation.candidate.root)
        throw new Error("후속 대화의 실제 폴더가 배정과 다릅니다.");
      const history = await this.port.history(w.plan.id, request.id);
      const decision = history.failed === null ? this.sideDecision(w, "plan", history.text) : null;
      if (this.quiet(snapshot) && history.key && decision?.status === "plan" && !decision.branch &&
          parallelPlanSchema.safeParse(decision).success && !w.processed.includes(history.key)) {
        if (!w.goal && history.goal) w.goal = history.goal.slice(0, 32000);
        w.inbox = inboxSchema.parse({
          key: history.key, agentId: w.plan.id, text: history.text, failed: null,
          turnId: history.turnId, compacted: history.compacted, answers: false,
        });
        await this.save();
        await this.advance(w);
        return;
      }
      const receipt = this.deliveryReceipt({
        id: request.id,
        deliveryHash: createHash("sha256").update(prompt).digest("hex"),
      }, history);
      if (receipt) {
        if (request.stage !== "sent") {
          request.stage = "sent";
          this.touch(w, "갈래 계획 요청을 전달했습니다.");
          await this.save();
        }
        return;
      }
      if (request.stage === "sent") return;
      if (request.stage === "sending" || request.stage === "check") {
        if (request.stage === "check") return;
        throw new Error("계획 요청의 수신 내역을 확인하지 못했습니다.");
      }
      if (!this.receptive(snapshot)) return;
      await this.bindParallelUpdate(w);
      request.stage = "sending";
      await this.save();
      await this.port.send(w.plan.id, prompt, request.id);
      request.stage = "sent";
      this.touch(w, "갈래 계획 요청을 전달했습니다.");
      await this.save();
    } catch (error) {
      if (request.stage === "sent") return;
      request.stage = request.stage === "waiting" ? "retry" : "check";
      this.touch(w, error instanceof Error ? error.message : String(error));
      await this.save();
    }
  }
  /** The mode card: chooses the mode, then tells the planner so the request continues. */
  selectMode(id: string, mode: "parallel" | "brainstorm" | "general" | "federated" | "single" | "discuss", recovery?: "retry" | "check") {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((candidate) => candidate.id === id);
      if (!w?.plan) return { ok: false, detail: "작업을 찾을 수 없습니다." };
      if (mode === "parallel" && w.parallel?.enabled) {
        const request = w.parallel.firstPlanRequest;
        if (request && recovery === "retry" && request.stage === "retry") {
          request.stage = "waiting";
          await this.save();
          await this.requestParallelPlan(w);
        } else if (recovery === "check" && request && ["check", "sending"].includes(request.stage))
          await this.requestParallelPlan(w);
        return { ok: true, detail: w.detail };
      }
      if (w.mode !== "undecided")
        return { ok: w.mode === mode, detail: `진행 방식은 이미 ${w.mode === "general" ? "일반개발" : "연합개발"}입니다.` };
      if (mode === "single" || mode === "discuss" || w.contract >= 9 && w.brainstorm && (mode === "general" || mode === "parallel"))
        return this.chooseDesign(w, mode as DesignChoice);
      const labels = {parallel:"병렬개발", brainstorm:"브레인스토밍", general:"일반개발", federated:"연합개발"};
      if (w.contract >= 8 && !modeLabels(w).includes(labels[mode as keyof typeof labels]))
        return {ok:false, detail:"현재 계획 단계에 맞는 방식을 선택하세요."};
      if (mode === "parallel") {
        const ok = await this.choosePlanningMode(w, "병렬개발");
        if (ok) await this.requestParallelPlan(w);
        return { ok, detail: w.detail };
      }
      if (mode === "brainstorm") {
        if (!capabilities(w).brainstorm) return { ok: false, detail: "이 작업은 브레인스토밍을 지원하지 않습니다." };
        await this.startBrainstorm(w);
        const snapshot = await this.port.inspect(w.plan.id).catch(() => null);
        if (snapshot && this.quiet(snapshot)) await this.port.send(w.plan.id,
          `작업 ID: ${w.id}\n진행 방식: 브레인스토밍 (사용자가 화면에서 선택). 진행 방식을 다시 묻지 않고 규칙 15-design-guide 5절에 따라 파일을 바꾸지 않고 논의·조사한다.`, `role-workflow-mode:${w.id}:brainstorm`).catch(() => {});
        return { ok: true, detail: "브레인스토밍으로 논의·조사합니다." };
      }
      if (w.contract >= 8) await this.choosePlanningMode(w, labels[mode]);
      else await this.applyModeChoice(w, w.plan.id, mode);
      // applyModeChoice may refuse; read the mode again after it.
      if ((w.mode as Workflow["mode"]) !== mode) return { ok: false, detail: w.detail };
      const label = mode === "general" ? "일반개발" : "연합개발";
      const snapshot = await this.port.inspect(w.plan.id).catch(() => null);
      if (snapshot && this.quiet(snapshot))
        await this.port
          .send(
            w.plan.id,
            `작업 ID: ${w.id}\n진행 방식: ${label} (사용자가 화면에서 선택). 진행 방식을 다시 묻지 않고, 직전 요청을 이 방식으로 이어서 진행한다.`,
            `role-workflow-mode:${w.id}`,
          )
          .catch(() => {});
      return { ok: true, detail: `${label}로 진행합니다.${mode === "federated" && this.federation.reason ? " " + this.federation.reason : ""}` };
    });
  }
  /** The last screen of a brainstorm (contract 9): each choice goes straight to the plan that was finished before it. */
  private async chooseDesign(w: Workflow, choice: DesignChoice) {
    const label = designChoiceLabels(offeredPlans(w.designPlans))[choice];
    if (w.contract < 9 || !w.brainstorm || !label)
      return { ok: false, detail: "완성된 실행안이 없어 이 방식은 고를 수 없습니다." };
    const ok = await this.choosePlanningMode(w, label);
    if (!ok) return { ok: false, detail: w.detail };
    if (choice === "discuss") return { ok: true, detail: "논의로 마쳤습니다." };
    const prompt = choice === "general"
      ? `진행 방식: 일반개발 (사용자가 화면에서 선택). 저장된 일반개발안으로 바로 진행한다. 새 계획을 쓰지 않고 방식을 다시 묻지 않는다.\n${generalPlanText(w.designPlans!.plans!)}`
      : choice === "single" ? "진행 방식: 단일개발 (사용자가 화면에서 선택). 단일 계획을 작성한 뒤 일반개발 또는 연합개발을 선택하게 한다." : "";
    if (prompt) {
      this.queueDesignMessage(w, `작업 ID: ${w.id}\n${prompt}`);
      await this.save();
      await this.deliverDesign(w);
    }
    const detail = { general: "일반개발로 진행합니다.", parallel: w.detail, single: "단일 계획을 작성합니다." }[choice];
    return { ok: true, detail };
  }
  /** A placement choice is valid only while this task is awaiting its first placement. */
  selectPlacement(id: string, placement: "worktree" | "wait") {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((candidate) => candidate.id === id);
      if (!w?.plan) return { ok: false, detail: "작업을 찾을 수 없습니다." };
      if (!capabilities(w).executorSelection) return { ok: false, detail: "연합개발 작업이 아닙니다." };
      if (w.isolation !== "undecided") return { ok: false, detail: "구현 시작 방법이 이미 정해졌습니다." };
      if (w.placement?.stage !== "choice" || w.status !== "active" || !w.execute || w.execute.workspaceId)
        return { ok: false, detail: "구현 시작 방법 선택을 기다리는 상태가 아닙니다." };
      const result = await this.applyPlacement(w, placement);
      if (result.ok) {
        const snapshot = await this.port.inspect(w.plan.id).catch(() => null);
        if (snapshot && this.quiet(snapshot))
          await this.port.send(w.plan.id, `작업 ID: ${w.id}\n${result.detail}`, `role-workflow-placement:${w.id}`).catch(() => {});
        await this.advance(w);
      }
      return result;
    });
  }
  /** User and reserved placement share worktree creation and failure handling. */
  private async applyPlacement(w: Workflow, placement: "worktree" | "wait") {
    try {
      await placeExecutor(w, this.probe, this.port, await this.settings(), await this.placementBlocker(w), placement);
    } catch (error) {
      w.status = "error";
      this.touch(w, String(error));
      await this.save();
      return { ok: false, detail: w.detail };
    }
    await this.save();
    const detail = (w.isolation as Workflow["isolation"]) === "worktree" ? "따로 작업 공간에서 시작합니다." : "앞 작업이 끝나면 자동으로 시작합니다.";
    return { ok: true, detail };
  }
  generalTimeline(...args: Parameters<GeneralMode["generalTimeline"]>) {
    return this.generalMode.generalTimeline(...args);
  }
  control(id: string, action: "pause" | "resume" | "general" | "resend" | "retry_compaction", message = "") {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((candidate) => candidate.id === id);
      if (!w) throw new Error("자동 작업을 찾을 수 없습니다.");
      if (capabilities(w).standalone) {
        if (isFinished(w) || w.status === "completed") throw new Error("완료된 작업은 압축 유지보수를 시작하지 않습니다.");
        if (action === "pause") await this.pause(w);
        else if (action === "retry_compaction") await this.compaction.retryCompaction(w);
        else if (action === "resume" && !message.trim()) {
          if (w.plan?.compactionError && w.status !== "paused")
            throw new Error("압축 복구·재시도 버튼으로 완료 상태를 먼저 확인하세요.");
          this.recovery.stopQuota(w);
          w.pending = null;
          w.inbox = null;
          if (w.plan?.compactionError) {
            w.status = "error";
            this.touch(w, "압축 오류가 남아 있습니다. 압축 복구·재시도로 완료 상태를 확인하세요.");
          } else {
            w.status = "active";
            await this.compaction.maintainStandalone(w);
          }
          await this.save();
        } else throw new Error("단일 대화에서는 압축 유지보수 일시정지·재개·복구만 지원합니다.");
        return { ok: true as const, status: w.status, detail: w.detail };
      }
      if (action === "retry_compaction") throw new Error("이 작업은 기존 재개 기능으로 복구하세요.");
      if (!automates(w)) throw new Error("연합개발이 시작되지 않은 대화입니다.");
      if (action === "general") {
      if (capabilities(w).current) throw new Error("진행 중 방식 전환은 지원하지 않습니다. 일반개발은 새 작업으로 시작하세요.");
        if (w.contract >= 3) {
          w.mode = "general";
          await this.rememberProject(w);
          await this.save();
          return { ok: true as const, status: w.status, detail: w.detail };
        }
        await this.generalMode.returnToGeneral(w);
        return { ok: true as const, status: w.status, detail: w.detail };
      }
      if (w.generalTransition)
        throw new Error("일반개발 전환을 기다리고 있습니다. 현재 응답이 끝나면 이어집니다.");
      if (w.status === "completed")
        throw new Error("완료된 작업입니다. 계획 대화에 새 지시를 보내면 다시 시작합니다.");
      if (action === "resend") await this.resend(w);
      else if (action === "pause") await this.pause(w);
      else await this.resume(w, message.trim());
      return { ok: true as const, status: w.status, detail: w.detail };
    });
  }
  private async pause(w: Workflow) {
    this.recovery.stopQuota(w);
    if (capabilities(w).standalone) {
      w.pending = null;
      w.inbox = null;
    }
    w.transientPause = null;
    w.recoveryCheck = null;
    w.status = "paused";
    w.notifiedStatus = "paused";
    this.touch(w, "일시정지: 현재 응답은 마무리하고 다음 자동 작업은 시작하지 않습니다.");
    await this.save();
  }
  private async resume(
    w: Workflow,
    message: string,
    automatic = false,
  ): Promise<Workflow["status"]> {
    // Refusals come before any change, so a rejected resume leaves the flow as it was.
    await this.checkResume(w, message);
    await this.prepareResume(w, automatic);
    if (w.status !== "active") { await this.save(); return w.status; }
    const recovery = w.quotaPause ?? w.transientPause;
    if (automatic && recovery) w.recoveryCheck = null;
    if (automatic && recovery && !recovery.followUp && !w.pending && !w.inbox && !w.asker && !w.held) {
      this.queue(w, recovery.role, recovery.prompt ?? CONTINUE, recovery.phase, recovery.instruction);
      w.pending!.retry = true;
      w.pending!.budgetCharged = recoveryCharged(recovery);
      if (w.quotaPause === recovery) recovery.sourcePendingId ??= w.pending!.id;
      w.pending!.sourcePendingId = recovery.sourcePendingId;
    }
    if (message && !w.planIssue) this.redirect(w, message);
    this.touch(w, "자동 작업을 재개합니다.");
    await this.save();
    await this.advance(w);
    if (automates(w)) await this.keepMoving(w);
    return w.status;
  }
  private async prepareResume(w: Workflow, automatic: boolean) {
    if (!automatic) {
      w.recoveryCheck = null;
      this.recovery.stopQuota(w);
      w.transientPause = null;
      w.planFingerprint = "";
      w.repeatedPlans = 0;
    }
    const settings = await this.settings();
    // Only the user may grant a fresh budget; automatic retries stop at the limit instead.
    if (!automatic && (w.cycles >= settings.maxCycles || w.turns >= settings.maxTurns)) {
      w.cycles = 0;
      w.turns = 0;
    }
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (member?.compaction && !this.compacting.has(member.id)) member.compaction = null;
    }
    w.status = "active";
    if (w.execute && w.execute.workspaceId === null) await this.executorChoice.restoreExecutor(w);
    if (w.planIssue) {
      const issue = w.planIssue;
      if (w.pending?.id === issue.pendingId &&
          await this.received(w, issue.response, issue.pendingId)) {
        w.inbox = { ...issue.response, answers: true };
        w.planIssue = null;
      } else {
        w.status = "needs_input";
        this.touch(w, issue.reason);
      }
    }
    await this.clearSettled(w);
  }
  private async received(w: Workflow, response: Inbox, pendingId: string): Promise<boolean> {
    const member = [w.plan, w.execute, w.reviewer].find((m) => m?.id === response.agentId);
    if (!member) return false;
    const history = await this.port.history(member.id, pendingId).catch(() => null);
    if (!history || history.failed !== null || history.key !== response.key ||
        history.text !== response.text || !history.messageIds.includes(pendingId)) return false;
    // A later turn also lists the delivery, so only the turn the delivery opened answers it.
    // Histories without turns keep the planner's earlier exact-response rule.
    return history.turnId
      ? history.messageTurns?.[pendingId] === history.turnId
      : member === w.plan || member === w.reviewer;
  }
  private async checkResume(w: Workflow, message: string) {
    for (const member of [w.plan, w.execute, w.reviewer]) {
      // An executor whose creation failed is restored by resume below.
      if (!member || (member === w.execute && member.workspaceId === null)) continue;
      const snapshot = await this.port.inspect(member.id);
      if (!snapshot || snapshot.archived)
        throw new Error("연결된 대화가 보관되어 재개할 수 없습니다. 새 대화에서 다시 시작하세요.");
    }
    if (message && w.pending?.stage === "sending")
      throw new Error("전달 중인 요청이 있습니다. 답변 없이 재개하여 전달 상태를 먼저 확인하세요.");
    if (!message && w.asker && !w.pending && !w.inbox)
      throw new Error(
        "답변을 기다리는 질문이 있습니다. 답변을 입력해 재개하거나 그 대화에 직접 답하세요.",
      );
  }
  /** Clears what a resume must not trip over again. */
  private async clearSettled(w: Workflow) {
    // A failure the user has now seen must not pause the flow a second time.
    const failure = w.inbox?.failed === null ? null : w.inbox;
    if (failure) {
      this.seen(w, failure.key);
      w.inbox = null;
      if (failure.answers) w.pending = null;
    }
    if (await this.over(w)) w.pending = null;
  }
  private redirect(w: Workflow, message: string) {
    const note = `사용자의 추가 지시/답변:\n${message}\n기존 목표와 검증 기준을 지켜 계속 진행하세요.`;
    // An instruction that has not gone out yet carries the note with it.
    if (w.pending?.stage === "queued") {
      w.pending.prompt += `\n\n${note}`;
      return;
    }
    // The plan held at the cycle limit is still dispatched; the note travels with it.
    if (w.inbox && [w.limitPlan, w.selectionPlan].includes(w.inbox.key)) {
      w.resumeNote = w.resumeNote ? `${w.resumeNote}\n\n${note}` : note;
      return;
    }
    if (w.inbox) {
      this.seen(w, w.inbox.key);
      w.inbox = null;
    }
    // An answer goes to whoever asked. A parked instruction waits for what they then decide.
    const to = w.asker ?? this.floor(w);
    w.asker = null;
    this.queue(w, to, note, w.phase);
  }
  /** The role expected to act when no instruction is outstanding. */
  private floor(w: Workflow): Role {
    if (w.planReview.stage === "reviewing" && w.reviewSelection.enabled) return "reviewer";
    return !w.held && w.phase === "execute" && w.execute ? "execute" : "plan";
  }
  /** A resume must leave something queued, running or asked, or the flow looks alive and idles. */
  private async keepMoving(w: Workflow) {
    if (w.parallel?.execution || w.status !== "active" || w.pending || w.inbox || !w.processed.length || this.planReviewGate.followUpActive(w)) return;
    if (w.asker) this.keepWaiting(w);
    else this.queue(w, this.floor(w), CONTINUE, w.phase);
    await this.save();
    await this.advance(w);
  }
  archived(agentId: string) {
    return this.archives.archived(agentId);
  }
  archiveFinished(apply = false, ids: readonly string[] = []) {
    return this.archives.archiveFinished(apply, ids);
  }
  syncProjectTitles() {
    return this.serial(async () => {
      if (!this.stopped) await this.port.syncProjectTitles?.();
    });
  }
  tick() {
    return this.serial(async () => {
      if (this.stopped) return;
      if (!this.cleanupChecked) {
        await this.db();
        this.cleanupChecked = true;
        await this.archives.cleanupArchived();
        if ((await this.db()).workflows.some((w) => w.conflict)) await this.refreshConflicts();
      }
      if (!this.pushTitlesChecked) {
        this.pushTitlesChecked = true;
        for (const w of (await this.db()).workflows)
          if (
            w.progress === "pushed" ||
            w.progress === "no_push" ||
            w.managedPush ||
            w.pushUnverified
          )
            await this.renameWorkspaces(w, (await this.settings()).titleMarker);
      }
      // One workflow's failed read must not skip the others or the final save.
      for (const w of (await this.db()).workflows)
        await this.syncWorkflow(w).catch((error) =>
          console.error(`role-workflow: #${w.number} sync failed; will retry:`, error),
        );
      await this.archives.checkArchives().catch((error) =>
        console.error("role-workflow: archive check failed; will retry:", error),
      );
      for (const w of (await this.db()).workflows) {
        const ready = await this.tidyWorkflow(w).catch((error) => {
          console.error(`role-workflow: #${w.number} housekeeping failed; will retry:`, error);
          return false;
        });
        if (ready) await this.stepWorkflow(w);
        else if (capabilities(w).standalone) await this.compaction.maintainStandalone(w).catch(error => {
          w.status = "error";
          this.touch(w, `압축 유지보수 확인 실패: ${String(error)}. 압축 복구·재시도를 사용하세요.`);
        });
      }
      await this.save();
    });
  }
  private async syncWorkflow(w: Workflow) {
    if (await this.parallelFamilyBlocked(w)) return;
    await this.syncStartPin(w);
    await this.managedPushes.syncManagedPush(w);
    await this.cleanupIntegrated(w);
    if (this.pendingTitles.has(w.id))
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
    if (await this.syncPushReview(w))
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
  }
  /** Retries and mode transitions; true when the federated flow may take its next step. */
  private async tidyWorkflow(w: Workflow) {
    if (w.parallel?.rollbackRecovery) return false;
    if (w.parallel?.successor) {
      await this.connectParallelSuccessor(w);
      return false;
    }
    if (await this.parallelFamilyBlocked(w)) return false;
    if (w.designPlans?.outbox) await this.deliverDesign(w);
    if (w.parallel?.approval && !w.parallel.execution && !w.parallel.basisIssue &&
        (!w.asker || ["off", "passed"].includes(w.planReview.stage))) await this.startReservedParallel(w);
    await this.retryPush(w);
    if (w.generalTransition) {
      await this.generalMode.finishGeneralTransition(w);
      return false;
    }
    if (w.mode === "general" && !splitGeneral(w) && !capabilities(w).current) {
      if (w.generalState.transfer?.stage === "queued") await this.generalMode.applyGeneralChoice(w);
      await this.generalMode.deliverGeneral(w);
    }
    await this.recovery.retryQuota(w);
    await this.recovery.retryTransient(w);
    return w.status === "active" && (automates(w) || (capabilities(w).standalone && !!(w.pending || w.inbox)));
  }
  private deferObservation(w: Workflow, reason: string) {
    const attempts = (w.recoveryCheck?.attempts ?? 0) + 1;
    w.recoveryCheck = { attempts, reason, lastCheckedAt: this.now(), nextCheckAt: this.now() + transientDelay(attempts - 1) };
    this.touch(w, `${reason} · 다음 이력 확인 ${new Date(w.recoveryCheck.nextCheckAt).toISOString()}`);
  }
  private async stepWorkflow(w: Workflow) {
    if (w.recoveryCheck && this.now() < w.recoveryCheck.nextCheckAt) return;
    try {
      if ((await this.observe(w)) === false) return;
      if (w.parallel?.firstPlanRequest?.stage !== "check") await this.requestParallelPlan(w);
      if (w.parallel?.execution && w.status === "active") {
        await this.launchReadyBranches(w);
        await this.nextBranchReview(w);
        await this.settleParallel(w);
      }
      await this.planReviewGate.followUpStep(w);
      await this.recover(w);
      await this.advance(w);
      this.tickFailures.delete(w.id);
      if (w.recoveryCheck && w.recoveryCheck.nextCheckAt <= this.now()) w.recoveryCheck = null;
    } catch (error) {
      // A single failed daemon read is retried; a failure that persists stops the flow.
      const failures = (this.tickFailures.get(w.id) ?? 0) + 1;
      this.tickFailures.set(w.id, failures);
      this.deferObservation(w, `대화 조회 실패: ${String(error)}`);
      if (failures < 3) return;
      this.tickFailures.delete(w.id);
      await this.recovery.recordTransient(w, w.pending?.role ?? this.floor(w), String(error), "error");
      w.status = "error";
      this.touch(w, String(error));
      this.recovery.describeTransient(w, String(error));
    }
  }
  private async observe(w: Workflow) {
    this.asking.delete(w.id);
    let responding = false;
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (!member?.workspaceId) continue;
      const snapshot = await this.port.inspect(member.id);
      // Finished work is being collected, possibly with only one legacy half archived.
      // It must neither resume nor produce a stopped notification because of that archive.
      if (member === w.execute && w.worktreeCleanup?.stage === "done") continue;
      if (snapshot?.archived && isFinished(w)) {
        if (member === w.execute) await this.worktreeCleanup.manuallyArchived(w);
        return false;
      }
      if (!snapshot) {
        member.usage = null;
        this.compressionReasons.set(member.id, compressionDecision(member.config.provider, await this.settings(), null).reason);
        this.deferObservation(w, "연결된 대화를 일시적으로 조회하지 못했습니다. 다시 확인합니다.");
        return false;
      }
      if (snapshot.archived) {
        member.usage = null;
        this.recovery.stopQuota(w);
        w.transientPause = null;
        this.compressionReasons.set(member.id, compressionDecision(member.config.provider, await this.settings(), null).reason);
        w.status = "paused";
        this.touch(w, "연결된 대화가 보관되었거나 없어 자동 진행을 멈췄습니다.");
        return;
      }
      member.usage = snapshot.usage;
      responding ||= snapshot.status === "running" || snapshot.status === "initializing";

      const waiting = "권한 또는 질문에 대한 사용자 응답을 기다리고 있습니다.";
      if (!snapshot.permission) continue;
      this.asking.add(w.id);
      if (w.detail !== waiting) this.touch(w, waiting);
    }
    // Permission text is transient, not a durable workflow decision. A resolved
    // question (including a note-only turn) must not leave a false wait forever.
    if (
      !this.asking.has(w.id) &&
      w.detail === "권한 또는 질문에 대한 사용자 응답을 기다리고 있습니다."
    ) {
      let detail = "자동 전달할 지시가 없습니다. 다음 사용자 요청을 기다립니다.";
      if (responding) detail = "담당 대화가 응답을 처리하고 있습니다.";
      else if (w.pending) detail = "다음 담당자에게 전달할 지시를 확인하고 있습니다.";
      this.touch(w, detail);
    }
  }
  private async recover(w: Workflow) {
    if (w.inbox || w.pending?.stage !== "sent") return;
    const turn = await this.lastTurn(w, w.pending);
    if (!turn) return;
    if (w.processed.includes(turn.history.key)) {
      // The turn ended and was already seen, so no answer is coming. Stop where it shows.
      w.pending = null;
      w.status = "needs_input";
      this.touch(
        w,
        "전달한 지시의 응답이 이미 끝나 다음 단계가 정해지지 않았습니다. 대화를 확인하고 재개하세요.",
      );
    } else if (turn.history.text || turn.failed !== null) {
      // The turn-ended event for this turn will now find it taken and skip its evidence,
      // so push receipts and reported artifacts are recorded here, as in a transition.
      if (turn.failed === null && w.pending!.role !== "reviewer")
        await this.captureArtifacts(
          w,
          turn.history.text,
          turn.history.evidence,
          turn.agentId,
          turn.history.key,
        );
      w.inbox = {
        agentId: turn.agentId,
        key: turn.history.key,
        text: turn.history.text,
        failed: turn.failed,
        ...(turn.history.failureCode ? { failureCode: turn.history.failureCode } : {}),
        turnId: turn.history.turnId,
        compacted: turn.history.compacted ?? false,
        canceled: false,
        reviewerViolation: turn.history.evidence?.changed || turn.history.evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "",
        resumed: false,
        // The last turn after a confirmed delivery stands for the instruction's answer.
        answers: true,
      };
    } else return;
    await this.save();
  }
  /** The addressee's latest turn, once it is idle and the instruction is known to have arrived. */
  private async lastTurn(w: Workflow, pending: Pending) {
    const member = w[pending.role];
    if (!member) return null;
    if (w.recoveryCheck && this.now() < w.recoveryCheck.nextCheckAt) return null;
    const snapshot = await this.port.inspect(member.id);
    if (!snapshot || !this.quiet(snapshot)) return null;
    const history = await this.port.history(member.id, pending.id);
    const receipt = this.deliveryReceipt(pending, history);
    if (!receipt) return null;
    // A page can contain the pending message and a later, unrelated failed turn.
    if (history.failed !== null && (!history.turnId || history.messageTurns?.[receipt] !== history.turnId)) {
      this.deferObservation(
        w,
        "실패 이력이 전달한 지시와 같은 턴인지 확인하지 못했습니다. 대화 내역을 확인하세요.",
      );
      return null;
    }
    if (snapshot.status === "error" && history.failed === null) {
      this.deferObservation(w, "실패 원인을 확인하지 못해 자동 실행하지 않습니다. 대화의 오류·전달 내역을 확인하고 원인 해결 후 재개하세요. 이력 확인은 계속합니다.");
      return null;
    }
    return { agentId: member.id, history, failed: history.failed };
  }
  private quiet(snapshot: Snapshot): boolean {
    return (
      snapshot.status !== "running" && snapshot.status !== "initializing" && !snapshot.permission && !snapshot.activeTurn
    );
  }
  /**
   * True when the instruction in flight has in fact ended: its addressee is idle and the turn
   * it produced was already seen. Flows stored by earlier versions can be left this way.
   */
  private async over(w: Workflow): Promise<boolean> {
    if (w.pending?.stage !== "sent" || w.inbox?.answers) return false;
    try {
      const turn = await this.lastTurn(w, w.pending);
      return !!turn && w.processed.includes(turn.history.key);
    } catch {
      return false;
    }
  }
  private queue(
    w: Workflow,
    role: Role,
    prompt: string,
    phase: Workflow["phase"],
    instruction = false,
  ) {
    if (role === "reviewer" && w.planReview.stage === "done") throw new Error("구현 전달 뒤 계획 검증을 재개할 수 없습니다.");
    w.pending = { id: randomUUID(), role, prompt, phase, stage: "queued", instruction };
    w.phase = phase;
  }
  private limitDetail(w: Workflow): string {
    return `왕복 한도 도달: 계획·실행 반복 또는 자동 응답 한도에 도달했습니다.\n마지막 계획 요약: ${w.lastPlan.slice(0, 300)}\n마지막 실행 결과 요약: ${w.lastResult.slice(0, 300)}`;
  }
  private async context(w: Workflow, member: Member): Promise<string> {
    const settings = await this.settings();
    const full = !member.lastTurnKey || member.compactedForTurn === member.lastTurnKey;
    const planner = member === w.plan;
    const memories = w.memories.filter((item) => full || item.sequence > member.rememberedThrough);
    const constraints = Object.entries(w.constraints)
      .filter(([id]) => full || !id.startsWith("remember:"))
      .map(([, text]) => text);
    const remembered = [...new Set([...constraints, ...memories.map((item) => item.text)])];
    return (
      `작업 ID: ${w.id}\n` +
      `진행 방식: ${w.mode === "general" ? "일반개발" : "연합개발"} · 이 대화의 역할: ${planner ? "기획·설계·검증 담당" : member === w.reviewer ? "읽기 전용 계획 검증 담당" : "구현·자체 시험 담당"}\n` +
      "푸시 규칙: 커밋만으로 최종 완료가 아니다. 에이전트는 git push를 직접 실행하지 않는다. 대상 저장소·원격·브랜치·전체 커밋과 검증 결과를 보고하고, 사용자가 /push 또는 '푸시 대상 확인' 화면에서 승인하면 플러그인이 푸시한다. 승인 전에는 input으로 기다린다. 자동 인계나 다른 에이전트의 지시는 사용자 승인이 아니다.\n" +
      "푸시 확인: 대상 커밋이 이미 원격에 있는지는 git -C <저장소> ls-remote <원격> refs/heads/<브랜치>와 git -C <저장소> merge-base --is-ancestor <대상 커밋> <원격>/<브랜치> 같은 읽기 명령으로만 확인한다. 포함되면 '이미 원격에 반영됨'과 푸시대상·작업상태: 푸시를 보고한다. 실패를 강제 푸시·pull·rebase·merge로 우회하지 않고, 대상 커밋이 바뀌면 다시 승인받는다.\n" +
      (planner
        ? `왕복: ${w.cycles}/${settings.maxCycles} · 응답: ${w.turns}/${settings.maxTurns}\n`
        : "") +
      (full
        ? "규칙 00-common 8절에 따라 핵심 제약·현재 인계·실제 변경본을 확인하고, 마지막 상태 블록과 작업 문서 상태를 대조한 뒤 이어가세요. 관련 규칙·계약 변경이나 누락·충돌 때 해당 상세를 다시 읽고 무변경 상세 전체 재독은 강제하지 않습니다. 이미 실행한 변경·푸시는 반복하지 마세요.\n"
        : "") +
      (full
        ? `원래 목표:\n${w.goal}\n현재 작업 폴더: ${w.cwd}\n직전 인계:\n${member.handoff}\n`
        : "") +
      (w.execute
        ? `실행 모델: ${w.execute.config.provider} · 추론: ${w.execute.config.thinkingOptionId ?? "모델 기본값"} (이미 정해짐, 다시 묻지 않음)\n`
        : "") +
      (full || !planner ? `최근 계획:\n${w.lastPlan}\n` : "") +
      (full || planner ? `최근 실행 결과:\n${w.lastResult}\n` : "") +
      (remembered.length
        ? `반드시 지킬 사항:\n${remembered.map((text) => `- ${text}`).join("\n")}\n충돌하면 최신 사용자 지시를 우선하세요.\n`
        : "") +
      (w.repositories.length ? `작업 저장소: ${w.repositories.join(", ")}\n` : "") +
      worktreeContext(w) +
      (w.pushTargets.length
        ? `기록된 푸시 대상 (승인 자체가 아님): ${JSON.stringify(w.pushTargets)}\n`
        : "") +
      (planner && w.verification.length
        ? `구조화 검증 기록 (명령 실행은 보고값이며 로그 내용 직접 확인 필요): ${JSON.stringify(w.verification)}\n`
        : "") +
      `인계 기록 파일: ${this.handoffPath(w)}\n` +
      "현재 코드와 실제 검증 결과를 확인하세요. 이미 완료한 작업을 반복하지 마세요. 상태 파일은 읽기 전용 참고 자료이며 직접 수정하지 마세요.\n"
    );
  }

  private async advance(w: Workflow) {
    if (this.stopped || w.status !== "active" || w.generalTransition || await this.parallelFamilyBlocked(w)) return;
    const reviewingKey = w.planConflict?.stage === "review" ? w.planConflict.key : undefined;
    try {
      if (w.inbox) await this.consumeInbox(w);
      if (w.status !== "active") {
        await this.save();
        return;
      }
      if (capabilities(w).standalone) {
        await this.deliver(w);
        return;
      }
      await this.prepareMember(w, "plan");
      await this.prepareMember(w, "execute");
      if (w.reviewSelection.enabled && w.planReview.stage !== "done") await this.prepareMember(w, "reviewer");
      await this.deliver(w);
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error);
      if (!await this.parallelCriticalPending(w))
        await this.recovery.recordTransient(w, w.pending?.role ?? this.floor(w), failure, "error");
      w.status = "error";
      this.touch(w, failure);
      this.recovery.describeTransient(w, failure);
      await this.save();
    } finally {
      if (reviewingKey !== undefined && w.planConflict?.key === reviewingKey &&
          w.planConflict.stage === "resolved" && w.planConflict.confirmedKey === undefined) {
        this.touch(w, `${w.detail} 보류했던 계획은 검토 결과에 따라 적용하지 않았습니다.`);
        await this.save();
      }
    }
  }
  private async prepareMember(w: Workflow, role: "plan" | "execute" | "reviewer") {
    const member = w[role];
    if (!member) return;
    const snapshot = member.workspaceId ? await this.port.inspect(member.id) : null;
    if (await this.compaction.prepareCompaction(w, member, snapshot, role === "plan" ? "계획" : "실행")) return;
    const current = w[role]!;
    if (!current.workspaceId) {
      if (role === "reviewer") {
        current.config.modeId = await this.planReviewGate.validate(w, w.reviewSelection);
      }
      if (role === "execute" && capabilities(w).executorSelection) {
        await this.executorChoice.restoreExecutor(w);
        if (w.status !== "active") return;
      }
      await this.ensureNumber(w);
      if (role === "execute" && !w.worktree?.tab) {
        const waiting = w.placement;
        // Old forced waits are attributable only when a worktree was reserved.
        const requested = waiting?.requested ?? (w.reservedPlacement === "worktree" ? "worktree" : null);
        let reevaluate = waiting?.stage === "waiting" && waiting.reason !== "" &&
          (requested === "worktree" || requested === "ask");
        if (reevaluate) {
          try {
            const roots = await scopeRepositories(this.probe, w.cwd, w.repositories);
            if (await this.probe?.identity?.(w.cwd)) this.assignRepositories(w, roots);
            else reevaluate = false;
          } catch {
            // Keep the saved placement, but still let an ended blocker release shared work.
            reevaluate = false;
          }
          if (reevaluate) {
            w.isolation = "undecided";
            w.placement = null;
          }
        }
        const blocker = w.placement || (w.isolation === "undecided" && capabilities(w).executorSelection && (current.generation === 1 || w.worktreeHistory.length > 0))
          ? await this.placementBlocker(w) : null;
        if (reevaluate) {
          const settings = { ...await this.settings(), executorPlacement: requested! };
          await placeExecutor(w, this.probe, this.port, settings, blocker);
          await this.save();
        } else if (capabilities(w).planReview && w.reservedPlacement && blocker && w.isolation === "undecided") {
          if (!(await this.applyPlacement(w, w.reservedPlacement)).ok) return;
        } else if (await placeExecutor(w, this.probe, this.port, await this.settings(), blocker)) await this.save();
        if (w.placement) {
          if (blocker) {
            w.placement.number = blocker.number;
            w.placement.title = blocker.title;
            const detail = w.placement.stage === "choice"
              ? `구현 시작 방법 선택을 기다립니다: 같은 폴더에서 #${blocker.number} 작업이 진행 중입니다.`
              : w.placement.reason
                ? `${w.placement.reason} #${blocker.number} ${blocker.title} 작업이 끝나면 #${w.number} 구현을 자동으로 시작합니다.`
                : `같은 폴더의 #${blocker.number} ${blocker.title} 작업이 끝나면 #${w.number} 구현을 자동으로 시작합니다.`;
            const explained = detail + " 그 작업을 완료 표시하거나 보관하면 바로 시작합니다.";
            if (w.detail !== explained) this.touch(w, explained);
            await this.save();
            if (w.placement.stage === "choice" && w.plan && !w.placement.cardPosted && this.port.placementPicker) {
              try {
                await this.port.placementPicker(w.plan.id, w.id, { number: blocker.number, title: blocker.title }, w.worktreeHistory.length ? current.generation : undefined);
                w.placement.cardPosted = true;
                await this.save();
              } catch {
                // A timeline failure leaves the choice pending and retries on the next tick.
              }
            }
            return;
          }
          w.placement = null;
          await this.save();
        }
      }
      current.workspaceId = await this.port.create(
        w,
        role,
        current,
        (await this.settings()).titleMarker,
      );
      if (!(role === "execute" && w.isolation === "worktree") && w.startPin && !w.startPin.workspaces.some((row) => row.id === current.workspaceId))
        w.startPin.workspaces.push({
          id: current.workspaceId,
          phase: "queued",
          ownedPinAt: null,
        });
      await this.save();
    }
  }
  /**
   * The one delivery path. A follow-up review's message has a slot of its own (`channel`), but is sent,
   * confirmed, counted against maxTurns and recovered exactly like the flow's own pending message.
   */
  private async deliver(w: Workflow, channel?: FollowUp) {
    if ([w.plan, w.execute, w.reviewer].some(m => m?.compaction)) return;
    const pending = (channel ? channel.pending : w.pending) as Pending | null;
    if (!pending || pending.stage === "sent" || w.status !== "active") return;
    if (pending.role === "reviewer" && !channel) {
      if (w.planReview.stage === "done" || !w.reviewSelection.enabled) return;
      const mode = await this.planReviewGate.validate(w, w.reviewSelection);
      if (w.reviewer?.config.modeId !== mode) throw new Error("검증 대화의 읽기 전용 모드가 바뀌었습니다.");
    }
    const member = w[pending.role];
    if (!member) throw new Error("다음 담당 대화가 없습니다.");
    if (!member.workspaceId) return;
    const snapshot = await this.port.inspect(member.id);
    if (!snapshot || snapshot.archived) throw new Error("다음 담당 대화를 사용할 수 없습니다.");
    if (pending.role === "reviewer" && snapshot.config?.modeId && snapshot.config.modeId !== member.config.modeId)
      throw new Error("검증 대화의 실제 읽기 전용 모드가 바뀌었습니다.");
    if (pending.stage === "sending") return this.confirmDelivery(pending, member);
    const recovery = w.quotaPause ?? w.transientPause;
    const retryingFailure = !!pending.retry && recovery?.role === pending.role &&
      recovery.sourcePendingId === (pending.sourcePendingId ?? null);
    if (!this.receptive(snapshot, retryingFailure)) return;
    const standalone = capabilities(w).standalone;
    const quotaRetry = retryingFailure ? w.quotaPause : null;
    if (quotaRetry && (this.recovery.quotaBlocked(w, pending.role) || !(await this.settings()).autoResumeQuota)) {
      this.recovery.stopQuota(w);
      w.status = standalone ? "active" : "needs_input";
      this.touch(w, "현재 작업 상태 또는 설정에 따라 한도 자동 재개를 취소했습니다.");
      return;
    }
    if (!standalone && w.turns >= (await this.settings()).maxTurns && !pendingCharged(pending)) {
      w.status = "paused";
      this.touch(w, this.limitDetail(w));
      await this.save();
      return;
    }
    if (pending.role === "execute" && !(await this.clearToExecute(w, pending))) return;
    const parent = w.parentId ? (await this.db()).workflows.find(row => row.id === w.parentId) : null;
    const initial = w.branchId ? parent?.parallel?.execution?.branches[w.branchId]?.launch : null;
    if (initial?.deliveryId === pending.id && w.worktree && parent)
      await this.checkParallelCheckout(parent, w.worktree, w.worktree.base);
    if (standalone && await this.busyWriter(w)) return;
    if (quotaRetry?.failedTurnId) {
      const history = await this.port.history(member.id);
      if (!history.turnId) throw new Error("한도에 걸린 턴의 최신 이력을 확인하지 못했습니다.");
      if (history.turnId !== quotaRetry.failedTurnId) {
        this.recovery.stopQuota(w);
        w.status = standalone ? "active" : "needs_input";
        this.touch(w, "새 대화 요청을 확인해 한도 자동 재개를 취소했습니다.");
        await this.save();
        return;
      }
    }
    if (quotaRetry) {
      // The timeline and repository checks above can take time. Re-read before reserving a send.
      const latest = await this.port.inspect(member.id);
      if (!latest) throw new Error("자동 재개 직전 대화 상태를 조회하지 못했습니다.");
      if (latest.archived || latest.permission) {
        this.recovery.stopQuota(w);
        w.status = standalone ? "active" : "needs_input";
        this.touch(w, "대화의 보관 또는 권한 대기를 확인해 한도 자동 재개를 취소했습니다.");
        return;
      }
      if (!this.receptive(latest, true)) return;
    }
    pending.rememberedThrough = w.memorySequence;
    if (!standalone && !pendingCharged(pending)) w.turns++;
    pending.budgetCharged = !standalone;
    pending.sourcePendingId ??= pending.id;
    pending.stage = "sending";
    const parallelDelivery = !!(channel || w.parentId || w.parallel?.approval || w.parallel?.execution);
    if (!parallelDelivery) await this.save();
    const continuation = "현재 대화의 상태와 이미 끝낸 작업을 확인하고 사용 한도에 막힌 지점부터 이어가세요. 완료한 명령·변경·푸시를 반복하지 말고, 새 질문이나 승인이 필요하면 기다리세요.";
    const prompt = standalone ? continuation : (await this.context(w, member)) +
      (quotaRetry ? "\n사용 한도 복구: " + continuation : "") + "\n이번 지시:\n" + pending.prompt;
    const delivery = parallelDelivery ? prompt + "\n전달 ID: " + pending.id : prompt;
    if (parallelDelivery) {
      pending.deliveryHash = createHash("sha256").update(delivery).digest("hex");
      await this.save();
    }
    await this.port.send(member.id, delivery, pending.id);
    pending.stage = "sent";
    member.rememberedThrough = pending.rememberedThrough;
    const descriptions = {
      plan: "계획 담당이 계획을 작성하고 있습니다.",
      execute: "실행 담당이 계획을 실행하고 있습니다.",
      review: "계획 담당이 구현 결과를 검토하고 있습니다.",
    };
    // A note to the planner during the executor's phase is not the executor working.
    const answering = pending.role === "plan" && pending.phase === "execute";
    if (channel) {
      await this.save();
      return;
    }
    this.touch(
      w,
      standalone ? "같은 대화에서 사용 한도로 중단된 작업을 이어가고 있습니다." :
        pending.role === "reviewer" ? `${w.planReview.error ? w.planReview.error + "\n" : ""}계획 검증 중 (${w.planReview.round}/${w.planReview.maxRounds})` : answering ? "계획 담당이 답변을 처리하고 있습니다." : descriptions[pending.phase],
    );
    await this.save();
  }
  /**
   * The user's explicit retry after a failed send. Only a quiet conversation whose history
   * lacks the message is sent again, under the same message ID; a delivered one just resumes.
   */
  private async resend(w: Workflow) {
    const pending = w.pending;
    if (!pending || pending.stage !== "sending" || w.status === "active")
      throw new Error("다시 보낼 미확인 전달이 없습니다.");
    if (await this.parallelCriticalPending(w))
      throw new Error("병렬 첫 전달은 부모 화면의 ‘전달 내역 다시 확인’을 사용하세요.");
    const member = w[pending.role];
    if (!member) throw new Error("다음 담당 대화가 없습니다.");
    const snapshot = await this.port.inspect(member.id);
    if (!snapshot || snapshot.archived) throw new Error("다음 담당 대화를 사용할 수 없습니다.");
    if (!this.receptive(snapshot))
      throw new Error("담당 대화가 아직 응답 중입니다. 응답이 끝난 뒤 다시 확인하세요.");
    const history = await this.port.history(member.id, pending.id);
    if (!this.deliveryReceipt(pending, history)) {
      pending.budgetCharged = pendingCharged(pending);
      pending.stage = "queued";
    }
    await this.resume(w, "");
  }
  private deliveryReceipt(pending: Pick<Pending, "id" | "deliveryHash">, history: History) {
    if (history.messageIds.includes(pending.id)) return pending.id;
    // A rehydrated provider timeline may replace the client ID. Only match the
    // latest request, including the unique delivery ID embedded in its bytes.
    if (
      pending.deliveryHash &&
      history.request &&
      history.maintenanceId &&
      createHash("sha256").update(history.request).digest("hex") === pending.deliveryHash
    )
      return history.maintenanceId;
    return null;
  }
  private async parallelCriticalPending(w: Workflow) {
    if (!w.pending) return false;
    if (w.parallel?.approval && !w.parallel.execution) return true;
    const parent = w.parentId ? (await this.db()).workflows.find(row => row.id === w.parentId) : null;
    return !!w.branchId && parent?.parallel?.execution?.branches[w.branchId]?.launch?.deliveryId === w.pending.id;
  }
  private parallelBlocked(w: Workflow) {
    return !!(w.parallel?.rollbackRecovery || w.parallel?.successor);
  }
  private async parallelFamilyBlocked(w: Workflow) {
    if (this.parallelBlocked(w)) return true;
    const parent = w.parentId ? (await this.db()).workflows.find(row => row.id === w.parentId) : null;
    return parent ? this.parallelBlocked(parent) : false;
  }
  private async bindParallelUpdate(w: Workflow) {
    const p = w.parallel;
    if (!p?.runtimeVersion) return;
    if (p.updateReceipt && await this.parallelUpdate?.updated(p.updateReceipt).catch(() => false)) delete p.updateReceipt;
    if (p.updateReceipt) return;
    p.updateReceipt = await this.parallelUpdate?.applying();
  }
  /** A send that may or may not have arrived is settled from the conversation, never resent. */
  private async confirmDelivery(pending: Pending, member: Member) {
    const history = await this.port.history(member.id, pending.id);
    if (!this.deliveryReceipt(pending, history))
      throw new Error(
        "이전 메시지의 전달 여부를 확인할 수 없습니다. 중복 실행을 막기 위해 정지했습니다. 대화에서 전달 내역을 확인하세요.",
      );
    pending.stage = "sent";
    member.rememberedThrough = pending.rememberedThrough ?? member.rememberedThrough;
    await this.save();
  }
  /** Whether the conversation can take a message now; throws when it needs the user first. */
  private receptive(snapshot: Snapshot, retryingFailure = false): boolean {
    if (!this.quiet(snapshot)) return false;
    // Sending with a message ID lets the daemon reload a closed conversation.
    if (snapshot.status !== "idle" && snapshot.status !== "closed" && !(snapshot.status === "error" && retryingFailure))
      throw new Error("담당 대화에 오류가 있습니다. 대화를 확인한 뒤 재개하세요.");
    return true;
  }
  /** False while another flow writes in the folder; otherwise marks where this run starts. */
  private async clearToExecute(w: Workflow, pending: Pending): Promise<boolean> {
    const busy = await this.busyWriter(w);
    if (busy) {
      // Unchanged text must not move updatedAt, or every tick would rewrite the state file.
      const waiting = `같은 저장소의 다른 작업 #${busy.number} ${busy.title} 진행 후 #${w.number} ${w.title} 진행 예정입니다. 해당 대화의 응답이 끝나면 자동 전달합니다.`;
      w.conflict = waiting;
      if (w.writerWait?.blocker !== busy.number) this.pendingTitles.add(w.id);
      w.writerWait = { key: `${pending.id}:${busy.id}`, text: waiting, blocker: busy.number };
      if (w.detail !== waiting && !this.asking.has(w.id)) this.touch(w, waiting);
      return false;
    }
    w.conflict = "";
    if (w.writerWait) {
      w.writerWait = null;
      this.pendingTitles.add(w.id);
    }
    // The baseline belongs to the plan; follow-up messages to the executor keep it.
    if (pending.instruction) {
      w.repositoryBaselines = await Promise.all(
        w.repositories.map(async (cwd) => ({
          cwd,
          snapshot: baselineSchema
            .nullable()
            .parse((await this.probe?.snapshot(cwd).catch(() => null)) ?? null),
        })),
      );
      w.baseline = w.repositories.length
        ? null
        : baselineSchema
            .nullable()
            .parse((await this.probe?.snapshot(workFolder(w)).catch(() => null)) ?? null);
    }
    return true;
  }
  /** Unlike busyWriter, an unfinished writer between turns still owns this folder. */
  private async placementBlocker(w: Workflow): Promise<Workflow | null> {
    const scopes = await this.scopes(w);
    for (const other of (await this.db()).workflows) {
      const writer = this.writer(other);
      if (
        other.id === w.id ||
        sameParallelFamily(w, other) ||
        !writer?.workspaceId ||
        other.status === "completed" ||
        isFinished(other)
      )
        continue;
      const snapshot = await this.port.inspect(writer.id);
      if (!snapshot || snapshot.archived) continue;
      const others = await this.scopes(other);
      if (scopes.some(left => others.some(right => pathsOverlap(left, right)))) return other;
    }
    return null;
  }
  private async busyWriter(w: Workflow): Promise<Workflow | null> {
    const scopes = await this.scopes(w);
    for (const other of (await this.db()).workflows) {
      const writer = this.writer(other);
      if (other.id === w.id || sameParallelFamily(w, other) || !writer?.workspaceId) continue;
      const active = await this.port.inspect(writer.id);
      if (
        !active ||
        active.archived ||
        (!active.permission && active.status !== "running" && active.status !== "initializing")
      )
        continue;
      const others = await this.scopes(other);
      if (scopes.some((left) => others.some((right) => pathsOverlap(left, right)))) return other;
    }
    return null;
  }
  private writer(w: Workflow) {
    const member = automates(w) ? w.execute : w.plan;
    return member?.config.modeId === "plan" || member?.config.modeId === "read-only"
      ? null
      : member;
  }
  private scopes(w: Workflow) {
    const folders =
      w.isolation === "worktree" && w.worktree && this.writer(w) === w.execute
        ? [w.worktree.path]
        : w.repositories.length
          ? w.repositories
          : [w.cwd];
    return Promise.all(
      folders.map((folder) => {
        let resolved = this.scopeCache.get(folder);
        if (!resolved) {
          resolved = (async () =>
            (await this.probe?.repository?.(folder).catch(() => null)) ??
            (await resolvedFolder(folder)))();
          this.scopeCache.set(folder, resolved);
        }
        return resolved;
      }),
    );
  }
  private async detectInitialFederation(w: Workflow, agentId: string, firstPrompt = "", observed?: History | null): Promise<"empty" | undefined> {
    if (w.contract < 7 || w.mode !== "undecided" || w.plan?.id !== agentId || w.execute || w.lastInstruction) return;
    const history = observed === undefined ? await this.port.history(agentId).catch(() => null) : observed;
    const request = userText(history?.request || history?.goal || firstPrompt);
    if (!request.trim()) return "empty";
    if (workflowRequestedMode(w, request) !== "federated") return;
    if (!w.goal) w.goal = history?.goal || request;
    if (w.contract >= 8) await this.choosePlanningMode(w, "연합개발");
    else await this.applyModeChoice(w, agentId, "federated");
  }
  async started(agentId: string) {
    const initial = await this.serial(async () => {
      const w = (await this.db()).workflows.find(
        (entry) => memberRole(entry, agentId) !== null,
      );
      if (!w) return;
      const initial = await this.detectInitialFederation(w, agentId);
      this.pushAudit.invalidatePushAudit(w);
      // A later user turn supersedes the deferred colour change, even before it replies.
      w.pushRetry = null;
      const channel = w.followUp?.pending && FOLLOW_UP_ACTIVE.includes(w.followUp.stage) ? w.followUp.pending : null;
      const own = (pending: { stage: string; role: Role } | null | undefined) => !!pending && pending.stage !== "queued" && w[pending.role]?.id === agentId;
      const automatic = w.status === "active" && (own(w.pending) || own(channel));
      if (!automatic) w.transientPause = null;
      const quotaInFlight = (w.pending?.retry && own(w.pending)) || (channel?.retry && own(channel));
      if (!automatic && !quotaInFlight && w.quotaPause) {
        this.recovery.stopQuota(w);
        if (capabilities(w).standalone && w.status === "paused") w.status = "active";
      }
      if (!w.pending && w.inbox?.failureTurnId) w.inbox = null;
      if (w?.mode === "general" && w.generalDelivery?.stage === "uncertain") {
        w.generalDelivery = null;
        w.status = "active";
        this.touch(w, "일반개발 대화에서 직접 이어가고 있습니다.");
      }
      this.scopeCache.clear();
      await this.refreshConflicts(agentId);
      await this.save();
      return initial;
    });
    if (initial !== "empty") return;
    // Timeline visibility can lag turn.before. Neither delay nor re-read holds the queue.
    for (let attempt = 1; attempt < INITIAL_REQUEST_READ.attempts; attempt++) {
      await new Promise(resolve => setTimeout(resolve, INITIAL_REQUEST_READ.intervalMs));
      if (this.stopped) return;
      const history = await this.port.history(agentId).catch(() => null);
      const retry = await this.serial(async () => {
        if (this.stopped) return;
        const w = (await this.db()).workflows.find(entry => entry.plan?.id === agentId);
        if (w) return this.detectInitialFederation(w, agentId, "", history);
      });
      if (retry !== "empty") return;
    }
  }
  /** Ordinary turns cannot be blocked by this API; show their overlap and delay automated writes. */
  private async refreshConflicts(starting = "") {
    const active: Workflow[] = [];
    for (const w of (await this.db()).workflows) {
      w.conflict = "";
      const member = this.writer(w);
      if (!member) continue;
      const snapshot = await this.port.inspect(member.id).catch(() => null);
      if (
        snapshot &&
        !snapshot.archived &&
        (member.id === starting ||
          snapshot.permission ||
          snapshot.status === "running" ||
          snapshot.status === "initializing")
      )
        active.push(w);
    }
    for (let i = 0; i < active.length; i++) {
      const left = active[i];
      const scopes = await this.scopes(left);
      for (const right of active.slice(i + 1)) {
        if (sameParallelFamily(left, right)) continue;
        const others = await this.scopes(right);
        if (!scopes.some((a) => others.some((b) => pathsOverlap(a, b)))) continue;
        left.conflict = `같은 저장소에서 #${right.number} ${right.title} 작업이 실행 중입니다. 동시 수정을 피하거나 별도 worktree를 사용하세요.`;
        right.conflict = `같은 저장소에서 #${left.number} ${left.title} 작업이 실행 중입니다. 동시 수정을 피하거나 별도 worktree를 사용하세요.`;
      }
    }
  }
  private async evidence(w: Workflow): Promise<string> {
    if (!this.probe) return "";
    if (w.repositoryBaselines.length) {
      const sections = await Promise.all(
        w.repositoryBaselines.map(async (item) => {
          const text = item.snapshot
            ? await this.probe!.changes(item.cwd, item.snapshot).catch(() => "")
            : "";
          return `저장소: ${item.cwd}\n${text || "변경 증거 수집 실패. 이 저장소는 직접 확인하세요."}`;
        }),
      );
      return `\n\n${sections.join("\n\n")}`;
    }
    if (!w.baseline) return "";
    try {
      const text = await this.probe.changes(workFolder(w), w.baseline);
      return text ? `\n\n${text}` : "";
    } catch {
      return "";
    }
  }
  /** Drops a turn that changes nothing, such as the user chatting beside queued work. */
  private setAside(w: Workflow, inbox: Inbox) {
    this.seen(w, inbox.key);
    w.inbox = null;
    if (inbox.resumed) this.keepWaiting(w);
  }
  /** Puts back a wait that a turn briefly lifted, without announcing the stop a second time. */
  private keepWaiting(w: Workflow) {
    w.status = "needs_input";
    w.notifiedStatus = "needs_input";
  }
  private recordCompaction(member: Member, inbox: Inbox) {
    if (inbox.compacted) member.compactedForTurn = inbox.key;
  }
  private remember(w: Workflow, items: string[]) {
    for (const item of items) {
      const text = item.replace(/\s+/g, " ").trim();
      if (!text || w.memories.some((memory) => memory.text === text)) continue;
      w.constraints[`remember:${createHash("sha256").update(text).digest("hex")}`] = text;
      w.memories.push({ sequence: ++w.memorySequence, text });
      if (w.memories.length > 50) w.memories.shift();
    }
    // Every full context repeats these; keep the newest 100 so a long flow stays bounded.
    const remembered = Object.keys(w.constraints).filter((key) => key.startsWith("remember:"));
    for (const key of remembered.slice(0, Math.max(0, remembered.length - 100)))
      delete w.constraints[key];
  }
  private assignmentError(w: Workflow, role: Role, d: Decision): string | null {
    if (role === "reviewer") {
      if (!["result", "input"].includes(d.status) || (d.status === "result" && !d.planReview))
        return "assignmentError: 계획 검증 담당은 result(planReview 필수) 또는 input만 반환할 수 있습니다.";
      if (w.planReview.stage === "done" || (!w.reviewSelection.enabled && w.planReview.stage !== "off"))
        return "assignmentError: 이 계획 검증은 종료됐습니다.";
      return null;
    }
    if (d.planReview) return "assignmentError: planReview는 계획 검증 담당만 사용할 수 있습니다.";
    if (
      (d.status === "plan" && role !== "plan") ||
      (d.status === "result" && role !== "execute") ||
      (d.status === "complete" && role === "execute" && (w.plan || w.parentId))
    )
      return "담당 역할과 완료 상태가 맞지 않습니다. 대화 내용을 확인하세요.";
    if (
      d.status === "plan" &&
      !w.execute &&
      d.executorModel &&
      d.executorModel.split("/")[0] !== this.executorChoice.executorProvider(w)
    )
      return `실행 모델은 ${this.executorChoice.executorProvider(w)} 제공자여야 합니다.`;
    return null;
  }
  private async consume(w: Workflow) {
    const inbox = w.inbox!;
    const role = memberRole(w, inbox.agentId);
    if (!role) { w.inbox = null; return; }
    if (inbox.failureTurnId !== undefined) {
      const pending = w.pending;
      const history = await this.port.history(inbox.agentId, pending?.id);
      if (!inbox.failureTurnId || history.turnId !== inbox.failureTurnId ||
          (pending && (pending.role !== role || pending.stage === "queued" ||
            history.messageTurns?.[pending.id] !== inbox.failureTurnId))) {
        this.deferObservation(w, "실패 이벤트와 전달된 턴의 연결을 확인하지 못했습니다. 대화의 오류·전달 내역을 확인하세요.");
        return;
      }
      // A delayed failure notification cannot replay a response already consumed.
      if (w.processed.includes(history.key)) { w.inbox = null; await this.save(); return; }
      this.seen(w, inbox.key);
      inbox.key = history.key;
      inbox.turnId = history.turnId;
      inbox.answers = !!pending;
      delete inbox.failureTurnId;
    }
    if (capabilities(w).standalone) {
      w.inbox = null;
      await this.standaloneTurn(w, inbox);
      // The tick's history recovery can take a finished turn before its hook arrives, and the hook then finds it taken:
      // the conversation's turn record must be left the same way on either route.
      if (inbox.agentId === w.plan?.id) this.noteStandaloneTurn(w, inbox.key, inbox.failed, inbox.canceled, inbox.compacted);
      this.seen(w, inbox.key);
      await this.save();
      return;
    }
    if (role === "reviewer" && w.reviewSelection.enabled === false) {
      if (w.pending?.role === "reviewer") w.pending = null;
      this.seen(w, inbox.key); w.inbox = null; w.planReview.stage = "off";
      this.planReviewGate.restore(w); await this.save(); return;
    }
    const side =
      !inbox.answers && inbox.failed === null ? this.sideDecision(w, role, inbox.text) : null;
    if (side?.status === "note" && !(role === "plan" && w.planReview.stage === "revising")) {
      this.remember(w, side.remember);
      this.setAside(w, inbox);
    } else if (inbox.answers) await this.answered(w, role, inbox);
    else if (w.pending) await this.beside(w, role, inbox, w.pending);
    else await this.driven(w, role, inbox);
    await this.save();
  }
  /** What a finished turn of a standalone conversation leaves on its member; shared by the turn-end hook and the recovery from history. */
  private noteStandaloneTurn(w: Workflow, key: string, failed: string | null, canceled: boolean, compacted: boolean) {
    if (!w.plan) return;
    if (failed === null && !canceled) w.plan.lastTurnKey = key;
    if (compacted) w.plan.compactedForTurn = key;
  }
  private async standaloneTurn(w: Workflow, inbox: Inbox) {
    const recovering = !!w.quotaPause;
    if (w.status === "active" && inbox.failed !== null && !w.plan?.compactionError)
      await this.recovery.quotaFailure(w, "plan", inbox);
    else this.recovery.stopQuota(w);
    w.pending = null;
    if (w.quotaPause) {
      w.status = "paused";
      this.recovery.describeQuota(w);
    } else if (recovering && w.status === "paused") {
      w.status = "active";
      this.touch(w, "대화에 새 응답이 도착해 한도 재개 대기를 마쳤습니다.");
    }
  }
  /** The reply to a delivered instruction. Whatever it says, that instruction is over. */
  private async answered(w: Workflow, role: Role, inbox: Inbox) {
    if (inbox.failed !== null) await this.recovery.quotaFailure(w, role, inbox);
    else if (w.quotaPause?.role === role) w.quotaPause = null;
    const pending = w.pending;
    w.pending = null;
    w.planIssue = null;
    w.asker = null;
    if (inbox.failed !== null) {
      this.seen(w, inbox.key);
      w.inbox = null;
      if (!inbox.canceled) await this.recovery.recordTransient(w, role, inbox.failed, "turn", inbox.failureCode, pending);
      if (w.transientPause) {
        this.queue(
          w,
          role,
          pending?.prompt ?? CONTINUE,
          pending?.phase ?? w.phase,
          pending?.instruction,
        );
        w.pending!.retry = true;
        w.pending!.budgetCharged = recoveryCharged(w.transientPause);
        w.pending!.sourcePendingId = w.transientPause.sourcePendingId;
      }
      // A turn the user stopped is picked up by their next message; a failure waits for a resume.
      w.status = inbox.canceled ? "needs_input" : "paused";
      this.touch(
        w,
        inbox.canceled
          ? "응답이 중단되었습니다. 대화에서 직접 이어가거나 재개하세요."
          : `응답 중단: ${inbox.failed}. 대화를 확인하고 재개하세요.`,
      );
      this.recovery.describeTransient(w);
      this.recovery.describeQuota(w);
      return;
    }
    const d = this.read(w, role, inbox, true, decision => {
      const conflict = w.planConflict;
      if (role !== "plan" || conflict?.stage !== "review" || !inbox.answers) return;
      conflict.stage = "resolved";
      if (decision.status === "plan") conflict.confirmedKey = inbox.key;
      else {
        delete conflict.confirmedKey;
      }
    });
    if (d) await this.act(w, role, d, this.record(w, role, d, inbox), inbox);
  }
  /** Nothing is outstanding, so the conversation the user is in moves the flow. */
  private async driven(w: Workflow, role: Role, inbox: Inbox) {
    if (inbox.canceled) w.quotaPause = null;
    // A stopped turn decides nothing, and the executor has the floor only in its own phase.
    if (inbox.canceled || (role === "execute" && this.floor(w) !== "execute"))
      return this.setAside(w, inbox);
    if (inbox.failed !== null) {
      await this.recovery.quotaFailure(w, role, inbox);
      this.seen(w, inbox.key);
      w.inbox = null;
      await this.recovery.recordTransient(w, role, inbox.failed, "turn", inbox.failureCode);
      if (w.transientPause) {
        this.queue(w, role, w.transientPause.prompt ?? CONTINUE, w.phase, w.transientPause.instruction);
        w.pending!.retry = true;
      }
      w.status = "paused";
      this.touch(w, `응답 중단: ${inbox.failed}. 대화를 확인하고 재개하세요.`);
      this.recovery.describeTransient(w);
      this.recovery.describeQuota(w);
      return;
    }
    // While the flow waits for the user, a turn that decides nothing leaves that wait as it is.
    if (inbox.resumed && !this.sideDecision(w, role, inbox.text)) return this.setAside(w, inbox);
    const d = this.read(w, role, inbox, capabilities(w).parallel && !!w.parallel?.enabled);
    if (d) await this.act(w, role, d, this.record(w, role, d, inbox), inbox);
  }
  /**
   * The user spoke to a conversation while an instruction was queued or running. That
   * instruction stands; only the planner can change work addressed to the executor.
   */
  private async beside(w: Workflow, role: Role, inbox: Inbox, pending: Pending) {
    const d = inbox.failed === null ? this.sideDecision(w, role, inbox.text) : null;
    // A plan submitted while the executor runs still goes to review; the running instruction stands.
    if (d?.status === "plan" && role === "plan" && await this.planReviewGate.holdFollowUp(w, inbox, d)) return;
    // The user carried a failed instruction on in its own conversation. That turn answers it,
    // and the queued resend would only repeat the work.
    if (d && pending.retry && pending.stage === "queued" && pending.role === role) {
      w.pending = null;
      w.transientPause = null;
      w.status = "active";
      await this.act(w, role, d, this.record(w, role, d, inbox), inbox);
      return;
    }
    if (d?.status === "plan" && role === "plan" && pending.role === "plan" &&
        pending.stage !== "queued") {
      const reason = "계획 응답의 전달 연관성을 확인하지 못했습니다. 응답을 보존했습니다. 원 대화의 수신 내역을 확인한 뒤 재개하면 같은 응답의 이력을 다시 조회합니다.";
      if (!w.planIssue) w.planIssue = { response: inbox, pendingId: pending.id, reason };
      w.inbox = null;
      w.status = "needs_input";
      this.touch(w, reason);
      return;
    }
    if (d?.status === "plan" && role === "plan" && pending.role === "execute" &&
        (pending.stage !== "queued" || (w.planConflict && w.planConflict.stage !== "resolved")) && d.next !== w.lastInstruction) {
      const reason = "실행 중인 지시와 새 계획이 충돌합니다. 새 계획은 적용하지 않았습니다. 기존 실행의 결과를 먼저 검토한 뒤 계획 담당이 재확정해야 합니다.";
      if (!w.planConflict || w.planConflict.stage === "resolved") {
        w.planConflict = { pendingId: pending.id, agentId: inbox.agentId, key: inbox.key,
          text: inbox.text, next: d.next, reason, stage: "executing" };
      } else if (w.planConflict.key !== inbox.key) {
        w.planConflict.rejected = { key: inbox.key, next: d.next,
          reason: "미처리 계획 충돌이 있어 추가 계획을 거부했습니다. 최초 보존 계획은 유지합니다." };
      }
      this.seen(w, inbox.key);
      w.inbox = null;
      this.touch(w, w.planConflict.rejected?.reason ?? reason);
      return;
    }
    const report = d ? this.absorb(w, d, inbox) : "";
    if (!d) {
      this.seen(w, inbox.key);
      w.inbox = null;
    }
    const moved =
      d && role === "plan" && pending.role === "execute"
        ? await this.overrule(w, d, report, inbox, pending)
        : false;
    if (!moved && inbox.resumed) this.keepWaiting(w);
  }
  /** What a planner's side decision does to work addressed to the executor; false if nothing. */
  private async overrule(
    w: Workflow,
    d: Decision,
    report: string,
    inbox: Inbox,
    pending: Pending,
  ): Promise<boolean> {
    const queued = pending.stage === "queued";
    // Repeating the plan that is already out is not a new plan.
    const revised = d.status === "plan" && d.next !== w.lastInstruction;
    if (d.status === "complete") {
      w.pending = null;
      await this.complete(w, d, "plan");
    } else if (revised && queued) {
      w.pending = null;
      await this.plan(w, d, report, inbox, pending.instruction);
    } else if (d.status === "input" && queued) {
      // The instruction is parked rather than left queued, so an answer can reach the planner.
      w.held = pending;
      w.pending = null;
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, (d.next || d.summary) + HELD);
    } else if (d.status === "continue" || (d.status === "plan" && !revised)) {
      // The planner said to go on, so what is queued goes out.
      w.asker = null;
    } else return false;
    return true;
  }
  private sideDecision(w: Workflow, role: Role, text: string): Decision | null {
    try {
      const d = parseDecision(text, capabilities(w).parallel && !!w.parallel?.enabled);
      return this.assignmentError(w, role, d) ? null : d;
    } catch {
      return null;
    }
  }
  /** Returns the turn's decision, or settles why there is none and returns null. */
  private read(
    w: Workflow,
    role: Role,
    inbox: Inbox,
    repairable: boolean,
    onDecision?: (d: Decision) => void,
  ): Decision | null {
    let problem: string;
    // A malformed block cannot erase a read-only violation via the formatting repair turn.
    if (role === "reviewer" && w.reviewSelection.enabled && inbox.reviewerViolation) {
      w.status = "needs_input"; w.asker = "reviewer";
      w.planReview.error = inbox.reviewerViolation; this.touch(w, inbox.reviewerViolation);
      this.seen(w, inbox.key); w.inbox = null; return null;
    }
    try {
      const parallel = capabilities(w).parallel && !!w.parallel?.enabled;
      const d = parseDecision(inbox.text, parallel);
      // After the user withdrew the start, an answer to the earlier review request has nothing left to start.
      if (role === "reviewer" && parallel && d.planReview && w.parallel!.delegation?.state === "expired" && !w.parallel!.approval && !w.parallel!.execution) {
        this.seen(w, inbox.key); w.inbox = null;
        if (w.pending?.role === "reviewer") w.pending = null;
        this.planReviewGate.restore(w);
        return null;
      }
      if (parallel && !w.parallel?.execution && role === "plan" && d.status === "plan") {
        if (d.branch) throw new DecisionError("갈래 실행 전에는 보완 plan을 전달할 수 없습니다.");
        const plan = parallelPlanSchema.safeParse(d);
        if (!plan.success) throw new DecisionError(plan.error.issues[0].message);
        if (w.parallel?.requestedCount && plan.data.branches.length !== w.parallel.requestedCount)
          throw new DecisionError(`요청한 갈래 수는 ${w.parallel.requestedCount}개입니다.`);
      }
      const assignmentError = this.assignmentError(w, role, d);
      // A correlated review answer settles the proposal even when note retains its existing rejection.
      if (!assignmentError) onDecision?.(d);
      const invalid = assignmentError ?? (
        inbox.answers && d.status === "note" && !(role === "plan" && w.planReview.stage === "revising")
          ? "전달한 지시에는 note로 답할 수 없습니다. 담당 역할의 작업 결과를 확인하세요." : null);
      if (!invalid) {
        if (role === "reviewer" && d.planReview && w.reviewSelection.enabled &&
            (d.planReview.planHash !== w.heldApproval?.decisionHash || inbox.reviewerViolation)) {
          w.status = "needs_input"; w.asker = "reviewer";
          w.planReview.error = inbox.reviewerViolation || "검증 planHash가 현재 보관 계획과 다릅니다.";
          this.touch(w, w.planReview.error); this.seen(w, inbox.key); w.inbox = null;
          return null;
        }
        return d;
      }
      problem = invalid;
      if (repairable && w.repairs === 0 && (role === "reviewer" || d.planReview)) {
        if (role === "reviewer" || d.planReview) w.planReview.error = invalid;
        w.repairs++; this.seen(w, inbox.key); w.inbox = null;
        this.queue(w, role, `${invalid} ${REPAIR}`, w.phase);
        this.touch(w, invalid + " 상태 블록을 한 번 보정 요청합니다.");
        return null;
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      if (repairable && w.repairs === 0) {
        // Ask once for the block, naming what was wrong with it, before stopping for the user.
        w.repairs++;
        this.seen(w, inbox.key);
        w.inbox = null;
        const reason = error instanceof DecisionError ? error.reason : "형식 오류";
        this.queue(
          w,
          role,
          `직전 응답 끝에서 작업 상태 블록을 읽지 못했습니다(${reason}). ${REPAIR}`,
          w.phase,
        );
        this.touch(w, "응답 끝의 작업 상태가 없어 한 번 다시 요청합니다.");
        return null;
      }
    }
    this.seen(w, inbox.key);
    w.inbox = null;
    w.repairs = 0;
    w.status = "needs_input";
    if (role === "reviewer") w.asker = "reviewer";
    this.touch(w, problem);
    return null;
  }
  /** Keeps what a side turn established without moving the flow, and returns its report. */
  private absorb(w: Workflow, d: Decision, inbox: Inbox): string {
    this.remember(w, d.remember);
    const role = memberRole(w, inbox.agentId);
    const member = role ? w[role] : null;
    // A compaction during the side turn means the next delivery owes the full context again.
    if (inbox.compacted && member) member.compactedForTurn = member.lastTurnKey;
    const report = `${d.summary}\n${d.handoff}\n검증:\n${d.checks.join("\n")}`;
    if (d.status === "result" && !d.planReview) w.lastResult = report;
    this.seen(w, inbox.key);
    w.inbox = null;
    return report;
  }
  /** Stores what a turn on the main line reported and returns it as the other role reads it. */
  private record(w: Workflow, role: Role, d: Decision, inbox: Inbox): string {
    if (w.quotaPause?.role === role) w.quotaPause = null;
    w.transientPause = null;
    this.remember(w, d.remember);
    this.recordCompaction(w[role]!, inbox);
    w[role]!.handoff = d.handoff;
    w[role]!.lastTurnKey = inbox.key;
    const report = `${d.summary}\n${d.handoff}\n검증:\n${d.checks.join("\n")}`;
    this.seen(w, inbox.key);
    w.inbox = null;
    w.repairs = 0;
    if (role === "plan" && d.status !== "complete") w.completeRepairs = 0;
    w.asker = null;
    this.touch(w, d.summary);
    if (d.status === "result" && !d.planReview) w.lastResult = report;
    return report;
  }
  private async act(w: Workflow, role: Role, d: Decision, report: string, inbox: Inbox) {
    if (w.parentId && role === "execute" && d.status === "result") {
      await this.parallelResult(w, d, report);
      return;
    }
    // A later plan from the planner is judged by the follow-up review before any flow can deliver it.
    if (role === "plan" && d.status === "plan" && await this.planReviewGate.holdFollowUp(w, inbox, d)) return;
    if (w.parallel?.execution && role === "plan" && (d.status === "complete" || d.status === "plan")) {
      if (d.status === "complete" && !d.branch && (!w.parallel.execution.reviewing || d.pushTargets?.length)) {
        await this.complete(w,d,role);
      } else {
        delete w.parallel.execution.approvedTarget;
        await this.parallelDecision(w,d);
      }
      return;
    }
    if (await this.planReviewGate.receive(w, role, d)) return;
    if (role === "plan" && d.status === "plan" && w.planConflict &&
        w.planConflict.stage !== "resolved") {
      // The instruction the conflict waited on is over without its result reaching review,
      // so nothing else would deliver one. Send the review now instead of waiting for good.
      if (w.planConflict.stage === "executing" && w.pending?.role !== "execute") {
        await this.reviewConflict(w);
        return;
      }
      w.status = "needs_input";
      this.touch(w, "기존 실행 결과와 보존된 충돌 계획을 먼저 검토해야 새 계획을 실행할 수 있습니다.");
      return;
    }
    if (d.status === "input") {
      w.status = "needs_input";
      w.asker = role;
      this.touch(w, (d.next || d.summary) + (w.held ? HELD : ""));
      return;
    }
    // Only the planner settles what happens to an instruction it parked.
    const held = role === "plan" ? w.held : null;
    if (held) w.held = null;
    const proceeds =
      d.status === "continue" || (d.status === "plan" && d.next === w.lastInstruction);
    if (d.status === "complete") await this.complete(w, d, role);
    else if (held && proceeds) w.pending = held;
    else if (d.status === "continue") this.queue(w, role, d.next, w.phase);
    else if (d.status === "plan") await this.plan(w, d, report, inbox, !!held?.instruction);
    else if (w.plan) await this.reviewConflict(w);
    else w.status = "completed";
  }
  /** Queues the planner's review, carrying any plan held back while the result was pending. */
  private async reviewConflict(w: Workflow) {
    let conflict = "";
    if (w.planConflict && w.planConflict.stage !== "resolved") {
      w.planConflict.stage = "review";
      conflict = `\n\n적용하지 않은 새 계획(응답 ${w.planConflict.key}):\n${w.planConflict.next}\n${w.planConflict.reason}\n기존 결과와 함께 검토하고 실행할 지시를 plan으로 재확정하세요.`;
    }
    const folder = w.planReview.path ? path.dirname(w.planReview.path)
      : planDocumentFolder(w.id, { next: w.lastInstruction, handoff: w.plan?.handoff ?? "" });
    const instruction = w.contract >= 7 ? REVIEW.replace("작업 문서 폴더에 verdict.md", path.join(folder, "verdict.md")) : REVIEW;
    this.queue(w, "plan", instruction + (await this.evidence(w)) + conflict, "review");
  }
  private async complete(w: Workflow, d: Decision, role: Role) {
    if (automates(w) && w.contract >= 2 && role === "plan") {
      const run = w.parallel?.execution;
      if (run && w.contract >= 9) w.finalSummary = d.summary.slice(0, 2000);
      const checked = run ? await integrationCheck(w,d.pushTargets ?? [],this.probe) : null;
      let problem = checked?.problem ?? null, fix = checked?.fix ?? "";
      if (run && !problem && (w.invalidTargets || pushReviewKey(w.pushTargets) !== pushReviewKey(await resolvedPushTargets(this.probe,w.cwd,d.pushTargets!)))) {
        problem ??= "통합 푸시 대상 확인 필요";
        fix = "푸시대상 줄의 저장소 경로·원격·브랜치·전체 커밋을 다시 확인해 보고하세요.";
      }
      if (!problem) { problem = await verdictProblem(w.cwd, d.verdict); if (problem) fix = "작업 문서 폴더에 verdict.md를 쓰고 판정 정보를 다시 보고하세요."; }
      if (run) {
        run.approvedTarget = problem ? undefined : pushReviewKey(w.pushTargets);
        // The judgement of a public candidate and the reason for a missing approval stay with the task for the screen to read.
        if (checked?.public) run.publicVerdict = { ...checked.public, key: pushReviewKey(w.pushTargets) }; else delete run.publicVerdict;
        if (problem) run.pushBlock = { reason: problem, fix, at: new Date().toISOString() }; else delete run.pushBlock;
      }
      if (
        !problem && w.contract >= 3 && w.plan && w.execute &&
        w.plan.config.provider === w.execute.config.provider &&
        d.verdict?.condition !== "단일 모델"
      ) problem = "같은 모델의 별도 대화 검증은 단일 모델로 보고해야 합니다.";
      w.verdict = d.verdict ? { ...d.verdict, recordedAt: new Date().toISOString() } : null;
      w.verdictIssue = problem;
      if (problem && w.completeRepairs === 0) {
        w.completeRepairs++;
        this.queue(w, "plan", VERDICT_REPAIR.replace("<사유>", problem), w.phase);
        this.touch(w, `완료 판정 정보를 한 번 다시 요청합니다: ${problem}`);
        return;
      }
      if (problem) {
        this.touch(w, problem === "판정 없음" ? problem : `판정 불일치: ${problem}`);
        if (w.contract >= 3) {
          w.status = "needs_input";
          w.asker = "plan";
          return;
        }
      }
    }
    w.completeRepairs = 0;
    w.quotaPause = null;
    w.transientPause = null;
    w.status = "completed";
    w.asker = null;
    w.held = null;
    if (w.progress !== "pushed" && w.progress !== "no_push") {
      w.progress = w.contract >= 3 && parseProgress(`${d.summary}\n${d.handoff}`) === "no_push"
        ? this.noPushProgress(w) : "done";
    }
  }
  private async consumeInbox(w: Workflow) {
    const progress = w.progress;
    await this.consume(w);
    if (w.progress !== progress && (await this.settings()).titleMarker)
      await this.renameWorkspaces(w, true);
  }
  private async reassessRepeatedPlan(w: Workflow, d: Decision): Promise<boolean> {
    if (this.probe && w.lastResult) {
      const snapshots = await Promise.all(
        (w.repositories.length ? w.repositories : [w.cwd]).map((cwd) =>
          this.probe!.snapshot(cwd).catch(() => null),
        ),
      );
      const fingerprint =
        snapshots.every((snapshot) => snapshot && !snapshot.incomplete) && w.lastResult
          ? createHash("sha256")
              .update(JSON.stringify([snapshots, d.next, w.lastResult]))
              .digest("hex")
          : "";
      w.repeatedPlans = fingerprint && fingerprint === w.planFingerprint ? w.repeatedPlans + 1 : 0;
      w.planFingerprint = fingerprint;
      if (w.repeatedPlans === 2) {
        this.queue(
          w,
          "plan",
          "같은 실행 지시와 결과가 반복되며 저장소 상태도 바뀌지 않았습니다. 동일 지시를 다시 보내기 전에 원인과 기존 검증 증거를 재검토하세요. 새 근거가 있는 수정 계획은 plan, 완료 조건 충족은 complete, 외부 변화나 사용자 답변이 꼭 필요하면 input으로 보고하세요.",
          "review",
        );
        this.touch(w, "변경 없이 같은 지시·결과가 반복되어 계획 담당이 원인을 다시 검토합니다.");
        return true;
      }
      if (w.repeatedPlans > 2) {
        w.status = "needs_input";
        w.asker = "plan";
        this.touch(
          w,
          "원인 재검토 후에도 같은 지시와 결과가 반복됩니다. 새 근거나 추가 지시와 함께 재개하세요.",
        );
        return true;
      }
    }
    return false;
  }
  private async plan(
    w: Workflow,
    d: Decision,
    report: string,
    inbox: NonNullable<Workflow["inbox"]>,
    replaces: boolean,
  ) {
    const settings = await this.startSettings(w.cwd, w.plan?.config.provider ?? "claude");
    if (this.firstPlan(w) && w.heldApproval?.inboxKey !== inbox.key) {
      this.invalidateApproval(w);
      w.heldApproval = { id: ++w.holdSeq, inboxKey: inbox.key, decisionHash: decisionHash(d), summary: d.summary, handoff: d.handoff, at: new Date().toISOString() };
    }
    if (capabilities(w).parallel && w.parallel?.enabled && !d.branch) {
      delete w.parallel.firstPlanRequest;
      w.parallel.selections = {};
      w.parallel.commonChoice = null;
      w.reviewSelection = reviewSelectionSchema.parse({});
      w.planReview = planReviewSchema.parse({
        path: path.join(planDocumentFolder(w.id, d), "plan-review.md"),
        maxRounds: w.planReview.maxRounds,
        round: w.planReview.round,
        stage: "waiting_choice",
      });
      w.parallel.requestedCount = null;
      w.parallel.plan = parallelPlanSchema.parse(d);
      w.parallel.planVersion = decisionHash(d);
      await this.parallelBasis(w);
      w.reviewPlan = inbox;
      w.inbox = inbox;
      w.selectionPlan = inbox.key;
      w.status = "needs_input";
      this.touch(w, "갈래별 담당 선택 대기");
      await this.save();
      await this.carryDelegation(w);
      return;
    }
    if (await this.planReviewGate.hold(w, inbox, d)) return;
    if (capabilities(w).executorSelection && !(await this.executorChoice.selectionReady(w))) {
      if (capabilities(w).screenSelection) {
        // Like the cycle limit, keep the plan unread so the screen choice dispatches it once.
        if (w.processed.at(-1) === inbox.key) w.processed.pop();
        w.inbox = inbox;
        w.selectionPlan = inbox.key;
        await this.save();
        await this.startReservedImplementation(w);
      }
      return;
    }
    if (splitGeneral(w) && (!w.generalState.settled || !w.generalState.selected)) {
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, "구현 담당이 정해지지 않았습니다. 구현 에이전트·모델·추론을 선택한 뒤 인계하세요.");
      return;
    }
    if (!replaces && (await this.reassessRepeatedPlan(w, d))) return;
    if (!replaces && w.cycles >= settings.maxCycles) {
      // Keep the plan as inbox so raising the limit and resuming dispatches it.
      w.processed.pop();
      w.inbox = inbox;
      w.limitPlan = inbox.key;
      w.status = "paused";
      this.touch(w, this.limitDetail(w));
    } else {
      if (!replaces) w.cycles++;
      const hadManagedPush = !!w.managedPush;
      this.newPushPhase(w);
      this.invalidatePush(w, "active");
      w.progress = "active";
      if (hadManagedPush) await this.renameWorkspaces(w, settings.titleMarker);
      if (w.contract >= 3) {
        w.verdict = null;
        w.verdictIssue = "";
        w.completeRepairs = 0;
      }
      w.lastPlan = report;
      w.lastInstruction = d.next;
      let generation = 1;
      // A user may have archived the executor directly; only a confirmed missing path
      // permits replacing that worktree. Unknown filesystem/API state preserves it.
      const manuallyCleaned = await this.worktreeCleanup.manuallyArchived(w);
      if ((w.worktreeCleanup?.stage === "done" || manuallyCleaned) && w.worktree) {
        generation = (w.execute?.generation ?? 0) + 1;
        w.worktreeHistory.push(w.worktree);
        if (w.execute) w.history.push(w.execute.id);
        w.execute = null;
        w.worktree = null;
        w.isolation = "undecided";
        w.placement = null;
        w.integration = null;
      }
      // Reset the cleanup budget, but snapshot retention outlives targets/receipts and cycles.
      if (!w.worktreeCleanup?.preserveSnapshot) w.worktreeCleanup = null;
      if (!w.execute) {
        const defaults = executorDefaults(settings, this.executorChoice.executorProvider(w));
        const selected = this.executorChoice.selectedExecutor(w);
        const model = selected
          ? (selected.model ? `${selected.provider}/${selected.model}` : selected.provider)
          : d.executorModel ?? defaults.model;
        const thinking = selected
          ? selected.thinking
          : d.executorThinking ?? (model === defaults.model ? defaults.thinking : "");
        w.execute = {
          id: randomUUID(),
          workspaceId: null,
          generation,
          config: {
            provider: model,
            ...(thinking ? { thinkingOptionId: thinking } : {}),
            modeId: defaults.mode,
          },
          env: {},
          usage: null,
          lastTurnKey: "",
          compactedForTurn: "",
          compaction: null,
          compactionTurnKey: "",
          compactionError: "",
          compactions: 0,
          handoff: "",
          rememberedThrough: 0,
        };
        await this.rememberProject(w, true);
      }
      const note = w.resumeNote;
      w.limitPlan = "";
      w.selectionPlan = "";
      w.heldApproval = null;
      if (capabilities(w).planReview && w.planReview.stage !== "done") {
        w.planReview.outcome = w.reviewSelection.enabled ? (w.planReview.stage === "passed" ? "passed" : "unverified_approved") : "off";
        w.planReview.stage = "done"; w.reviewPlan = null;
      }
      w.resumeNote = "";
      this.queue(w, "execute", note ? `${d.next}\n\n${note}` : d.next, "execute", true);
    }
  }
}
