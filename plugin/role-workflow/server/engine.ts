import { readAdvice, type Advice } from "../shared/recommendation";
import { isFullOid } from "../shared/git-oid";
import type { DelegatedChildQuery, DelegatedChildObservation } from "./delegated-children";
import { delegatedExecutionSchema, startChoiceSchema, startSelectionSchema, type StartChoice, type StartSelection } from "../shared/development-start";
import { PLAN_HASH_REPAIR, planReviewSchema, reviewSelectionSchema } from "../shared/plan-review";
import { MAX_BRANCHES, MAX_RUN_REPAIRS, crossReviewWarning, defaultChoices, legacySubagentRunReportSchema, replaceSubagentRuns, subagentAssignment, subagentReturn, subagentPlanProblem, subagentRunProblems, subagentRunReportSchema, subagentStateSchema, within, type SubagentChoice, type SubagentPlan, type SubagentState } from "../shared/subagent-plan";
import { followUpSchema, followUpView, FOLLOW_UP_ACTIVE, FOLLOW_UP_FORMAT, type FollowUp } from "../shared/follow-up";
import { PlanReviewGate, planDocumentFolder } from "./plan-review";
import { ReviewerUnavailable } from "./reviewer-unavailable";
import { DELIVERY_UNCONFIRMED_REFUSAL, STOPPED_MEMBER_RECHECK_MS } from "./delivery-exits";
import { observeSubagentTiming } from "./subagent-timing";
import { canonicalDecision, decisionHash } from "../shared/plan-approval";
import { OwnerPolicyStore } from "./owner-policy";
import { recommendedSettings } from "../shared/recommended";
import { resolveModelFromCatalog } from "./model-resolution";
import { unknownData } from "./data-records";
import { compressionDecision, type ContextUsage } from "../shared/compression";
import { executorSelectionSchema, selectionStageLabel, type ExecutorSelection } from "../shared/executor-selection";
import { applySelectionBatch, selectionAnswers, pendingFields, timelineSelections, explicitSelection } from "./executor-selection";
import type { ExecutorModel } from "./protocol";
import { capabilities, contract11, crossLiveness, reviewNeverStalls, screenStart } from "../shared/capabilities";
import { REVIEW_GAP_LIMIT, addReviewGap, reviewGapSchema } from "./review-gaps";
import { startWait } from "../shared/executor-picker";
import { planConflictSchema } from "../shared/plan-disposition";
import { generalStateSchema, type GeneralAgent } from "../shared/general-agent";
import { verdictProblem, verdictView, VERDICT_REPAIR } from "./verdict";
import { generalAnswers, configChoice, type GeneralQuestion } from "./general-agent";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { rm, stat } from "node:fs/promises";
import { WorkspaceLifecycle, bindWorkspaceLifecycle } from "./workspace-lifecycle";
import { z } from "zod";
import type { followUpWaitCardSchema, pushApprovalCardSchema } from "../shared/timeline-cards";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type { PaseoAgentConfig } from "@getpaseo/client";
import {
  settingsSchema,
  projectDefaultsSchema,
  archiveEntrySchema,
  recoveryDiagnosticsSchema,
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
  PUSH_TARGETS_SPEC,
  type Decision,
  type TitleRole,
} from "./protocol";
import { executorDefaults, oppositeProvider } from "../shared/assignment";
import { requestsWorkflowResume, requestsBrainstorm, normalizeModeLabel, modeLabels, workflowRequestedMode, workflowRequestedLabel } from "../shared/mode-request";
import { JsonStore } from "./store";
import { DevelopmentStartCheckpoints, startCheckpointMarker } from "./development-start-checkpoint";
import { CROSS_PLAN, PARALLEL_PLAN, SOLO_START } from "./start-instructions";
import { ManagedPushRunner } from "./managed-push";
import { authorizeRetirement, capturedImplementation, expireReviewedFollowUp, verifyRetirement } from "./implementation-retirement";
import { managedPushSchema, retireImplementationInput, type RetirementInput, type ManagedPush } from "../shared/managed-push";
import type { RepoProbe } from "./git";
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
import { FAILURE_LINK_DEFERRALS, RESEND_PREFIX, UNLINKED_FAILURE } from "./delivery-exits";
import { Recovery, duplicateNotice, pendingCharged, recoveryCharged, verifiedDuplicateTurns, type RecoveryDecision, type RecoveryTrigger } from "./recovery";
import { type ScopeProblem, reviewCanAccept, reviewCanProceed, reviewerQuotaBlocked, reviewerRecovery, stagedReviewRetry, storedFollowUpSchema } from "./follow-up";
import { Compaction } from "./compaction";
import { ExecutorChoice } from "./executor-choice";
import { ManagedPushes } from "./managed-pushes";
import { GeneralMode } from "./general-mode";
import { PushAudit } from "./push-audit";
import { Archives } from "./archives";
import { hasResultDeliveryMarker, resultDeliveryMarker, ResultDeliveryJournal, type ResultDelivery, type StagedResultDelivery } from "./result-delivery";
import { coordinationAckSchema, coordinationAnswerSchema, coordinationSubmitSchema, type CoordinationSubmit, type Event as CoordinationEvent, type Item as CoordinationItem, type Key as CoordinationKey } from "../shared/executor-coordination";
import { authorizeCoordinationEvent, completeCoordinationEffect, emptyCoordination, hasPendingCoordination, sameCoordinationKey, transitionCoordination, type CoordinationCaller } from "./executor-coordination";
import { SELF_RESULT_NUDGE, parallelRun } from "./start-instructions";
import { scopeWarnings } from "../shared/subagent-plan";
import { MAX_REPORTED_RUNS } from "../shared/subagent-plan";
import { abandonable } from "../shared/workflow-list";

// Older engines strip evidence when saving. The marker blocks HEAD comparison
// in older engines and distinguishes the lost baseline from a legacy task.
const SUBAGENT_EVIDENCE_REQUIRED = "role-workflow:subagent-evidence-v1";

function subagentRuns(state: SubagentState) {
  return state.evidence?.runs ?? state.runs;
}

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
  evidence: z.custom<TurnEvidence>().optional(),
  artifactsCaptured: z.boolean().optional(),
  reconciled: z.boolean().optional(),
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
  startSelection: startSelectionSchema.optional(),
  /** Contract 12: the start screen's 단독개발·병렬개발·교차개발 choice. */
  startChoice: startChoiceSchema.optional(),
  /** Contract 12 병렬개발: changed files outside the plan, recorded as a warning that never blocks. */
  scopeWarning: z.string().optional(),
  /**
   * Contract 12: the start screen's model the catalog could not confirm at this plan's delivery. It never stops the
   * task; it is shown first in scopeWarning and carried to 교차개발's review. Cleared when the next plan is delivered.
   */
  catalogWarning: z.string().optional(),
  /**
   * Contract 12 병렬개발: the host's last correction of a report ("targets": a complete whose push targets were not
   * taken, "result": a result without targets). The same report once more stops for the user instead of another
   * message; any other decision and a manual resume clear it.
   */
  selfRepair: z.object({ kind: z.enum(["targets", "result"]), reason: z.string() }).optional(),
  /** 병렬개발: target corrections in the current "targets" selfRepair streak (read only beside it), and the start (approval id) whose unpushed commits were asked about once. */
  selfReportChecks: z.object({ corrections: z.number().int().positive().optional(), unpushedAsked: z.string().optional() }).optional(),
  delegatedExecution: delegatedExecutionSchema.optional(),
  selection: executorSelectionSchema.nullable().default(null),
  planIssue: z.object({ response: inboxSchema, pendingId: z.string(), reason: z.string() }).nullable().default(null),
  planConflict: planConflictSchema.nullable().default(null),
  /** A contract 8·9 parallel task's own record, kept verbatim and never driven again (see retiredParallel). */
  parallel: z.unknown().optional(),
  parentId: z.string().nullable().optional(),
  branchId: z.string().nullable().optional(),
  /** Contract 10 parallel development: the executor runs each approved branch with a sub-agent. */
  subagents: subagentStateSchema.nullable().optional(),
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
  followUp: storedFollowUpSchema.nullable().optional(),
  // design-stage3 B-8·C-2·C-5: optional records on the task, never in the strict follow-up authority file (H-3).
  /** What went on without a review; kept to the end of the task and shown at the push approval. */
  reviewGaps: z.array(reviewGapSchema).max(REVIEW_GAP_LIMIT).optional(),
  /** The follow-up version the user handed on without its review; matched by generation and hash. */
  followUpSkip: z.object({ generation: z.number(), hash: z.string() }).optional(),
  /** The follow-up version whose reviewer conversation was already recreated once. */
  followUpRenewed: z.object({ generation: z.number(), hash: z.string() }).optional(),
  /** A contract 9 brainstorm's stored plans, kept verbatim; the screen that used them is gone. */
  designPlans: z.unknown().optional(),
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
  // The wait was opened by a structured report outside the final review; a later automatic step lowers it again and
  // returns the progress to this value (the wait itself marks the task done).
  pushApprovalRequested: z.enum(["plan", "active"]).optional(),
  // Why reported push targets were not taken: reasons already noted to the reporter in this push phase, and reasons waiting to
  // ride on the host's next ordinary message to it. The host never sends a message for them alone.
  pushReplies: z.object({
    sent: z.array(z.string()).default([]),
    queued: z.object({ agentId: z.string(), reasons: z.array(z.string()) }).nullable().default(null),
  }).optional(),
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
    delivery: z.object({
      eventKey: z.string(), deliveryId: z.string(), agentId: z.string(),
      ending: z.object({ turnId: z.string(), outcome: z.enum(["completed", "failed", "canceled"]) }).optional(),
      failure: z.object({ turnId: z.string(), receiptId: z.string(), quotaRetryAt: z.number().optional() }).optional(),
      stopped: z.boolean().optional(), retryId: z.string().optional(), explicitChecked: z.boolean().optional(),
    }).optional(),
    /** 교차개발: each bounded wait's count while the other wait holds the check (design-stage3 D-3); optional. */
    waits: z.object({ result: z.number().int().nonnegative().optional(), unlinked: z.number().int().nonnegative().optional() }).optional(),
  }).nullable().optional(),
  recoveryDiagnostics: recoveryDiagnosticsSchema.optional(),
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

/**
 * A contract 8·9 parallel task (a parent projected for rollback, a parent still carrying its runtime, or one of its
 * branches). Its records and worktrees stay as they were; this build never drives, pushes or cleans it.
 */
export function retiredParallel(w: { id: string; parentId?: string | null; parallel?: unknown; plan: { id: string } | null; detail?: string }) {
  const enabled = !!w.parallel && typeof w.parallel === "object" && (w.parallel as { enabled?: unknown }).enabled === true;
  return !!w.parentId || enabled || (w.plan?.id === guardId(w.id, "plan") && !deliveryRecoveryWait(w));
}
/**
 * A result delivery whose protected record could not be restored at load: it keeps the safe wait an earlier build reads
 * (the guard planner, so that build never drives it) and still carries its delivery marker. It is not a parallel task.
 */
function deliveryRecoveryWait(w: { id: string; plan: { id: string } | null; detail?: string }) {
  return w.plan?.id === guardId(w.id, "plan") && hasResultDeliveryMarker(w.detail ?? "");
}
/** A record this build never drives, pushes or cleans: a retired parallel task or a delivery waiting for recovery. */
function inertRecord(w: Workflow) {
  return retiredParallel(w) || deliveryRecoveryWait(w);
}
/** The executor's result wait that `deferResultWait` stopped at its limit; only a resume or the result ends it. */
function resultWaitStopped(check: { reason: string; attempts: number } | null | undefined) {
  return !!check?.reason.startsWith(RESULT_WAIT) && check.attempts > RESULT_WAIT_DEFERRALS;
}
/** Part of the sub-agent check's reason for a changed file that no branch and no shared file owns (shared/subagent-plan.ts). */
const UNOWNED_FILE = "어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다";
const UNOWNED_FILE_ADVICE = "그 변경이 승인된 것이면 계획 담당에게 그 파일을 sharedFiles에 넣은 새 계획을 요청하세요(새 계획이 승인되면 기준을 다시 잡습니다).";
/** 병렬개발's scope warning (design-stage2 G-2): it is recorded and shown, never a reason to stop. */
const SCOPE_WARNING = "범위 경고: ";
const SCOPE_UNKNOWN = "범위 확인 불가: 시작 지시 때의 Git 기준과 비교하지 못했습니다.";
const SELF_EARLY_RESULT = "병렬개발 시작 지시 전에 결과 보고가 왔습니다. 계획을 branches가 있는 plan 상태 블록으로 내면 시작 지시를 보냅니다. 대화에서 이어가세요.";
const SELF_PUSH_WAIT = "병렬개발 결과의 푸시 대상 확인에서 승인하세요. 승인 전에는 완료로 처리하지 않습니다.";
/** 병렬개발 never runs a follow-up plan review: the field is not dropped silently (design-stage2 fix 1). */
const SELF_FOLLOW_UP_SKIPPED = "병렬개발에서는 후속 계획 검증을 하지 않습니다. 재계획은 바로 시작 지시로 이어집니다.";
const SELF_RESULT_STOP = "병렬개발 결과에 푸시 대상이 없습니다. 대화에서 커밋과 푸시 대상을 보고하게 하거나 재개하세요.";
/** A start still waiting (behind another flow in the folder, or held for the user's answer) is never replaced by these. */
const SELF_START_KEPT = "대기 중인 병렬개발 시작 지시를 그대로 보냅니다.";
const SELF_EARLY_RESULT_KEPT = "병렬개발 시작 지시가 나가기 전에 결과 보고가 왔습니다. 대기 중인 시작 지시를 그대로 보냅니다.";
/** 병렬개발 corrects unreadable push targets at most this many times in a row, whatever the reasons; then the user decides. */
const MAX_SELF_TARGET_CORRECTIONS = 2;
/** The one question for a complete without push targets after commits since the start's Git baseline. */
const SELF_UNPUSHED_ASK = "커밋이 있는데 푸시 대상이 없습니다. 푸시할 것이면 status input 상태 블록에 pushTargets를 넣어 보고하고, " +
  "푸시하지 않을 것이면 본문에 '작업상태: 푸시 불필요'와 사유를 적어 complete로 끝내세요.";
/** Push targets the host could not take, as the screen says it (the user has the conversation report again). */
const targetsRefused = (reason: string) => `푸시 대상을 받지 못했습니다: ${reason.replace(/[.\s]+$/, "")}.`;
/** 병렬개발's one correction, in the words of its push request guidance (status input with pushTargets, no verdict). */
const targetsCorrection = (reason: string) => `${targetsRefused(reason)} status input 상태 블록에 ${PUSH_TARGETS_SPEC}를 ` +
  "고쳐 넣어 다시 보고하세요. 푸시할 변경이 없으면 pushTargets 없이 complete로 끝내세요.";
/** The response reports push targets, in a '푸시대상:' line or its state block, readable or not. */
function reportsTargets(text: string) {
  const prose = proseArtifacts(text);
  if (prose.invalidTargets || prose.pushTargets) return true;
  try { return !!parseDecision(text).pushTargets; } catch { return false; }
}
const DELIVERY_RECOVERY_REFUSAL = "전달 복구 확인 필요: 구현 결과 전달 기록을 복구하지 못해 이 작업을 진행하지 않습니다. 기록은 보존됩니다.";
const RETIRED_REFUSAL = "지원이 끝난 예전 병렬개발 작업은 이어서 진행할 수 없습니다. 기록과 worktree는 보존됩니다.";
/** The resume refusal of a development start whose checkpoint could not be restored (control refuses it as retired). */
const START_CHECKPOINT_REFUSAL = "개발 시작 복구 기록을 확인하지 못해 이 작업을 이어서 진행할 수 없습니다. 기록은 보존됩니다.";
/** checkResume's refusal when a member conversation is archived or gone; the view repeats it before the user tries. */
const MEMBER_ARCHIVED_REFUSAL = "연결된 대화가 보관되어 재개할 수 없습니다. 새 대화에서 다시 시작하세요.";
/** How confirmDelivery's stop of an unprotected delivery begins; resume repeats the same check, resend settles it (D-5 D1). */
const DELIVERY_UNCONFIRMED_ERROR = "이전 메시지의 전달 여부를 확인할 수 없습니다.";
/** Added to what a user's choice recorded on a paused task: nothing starts until the user resumes. */
const PAUSED_RECORDED = "일시정지 상태라 재개하면 이어집니다.";
/**
 * Contract 12 병렬·교차 (design-stage3 B-6): the plan reviewer is not a required member once its review is no longer
 * needed, so neither its archive nor its absence pauses, refuses or is shown for the task. A skipped review (the user's
 * skip, or a reviewer that could not be replaced) needs no reviewer either, even while the planner still records it.
 */
function reviewSettled(w: Workflow) {
  return !w.reviewSelection.enabled || ["done", "off", "unverified_approved", "passed"].includes(w.planReview.stage) ||
    !!w.planReview.skipped;
}
/** The same failure as a reviewer that cannot be used, so contract 12 recovers it instead of stopping (B-4). */
function reviewerUnavailable(error: unknown) {
  return error instanceof ReviewerUnavailable ? error : new ReviewerUnavailable(error instanceof Error ? error.message : String(error));
}
const ABANDONED = "작업을 그만두었습니다. 파일과 커밋, 대화는 그대로 남고 작업 기록은 보관 목록으로 옮겼습니다.";
const UNCONFIRMED_PUSH = "확인되지 않은 푸시 기록이 있었습니다. 원격 상태는 직접 확인하세요.";

function describeExecutionStart(w: Workflow) {
  const placement = w.placement;
  const reservation = capabilities(w).planReview && !w.approvedHold && w.implementationReserved && w.selectionDraft?.stage === "ready"
    ? w.selectionDraft : null;
  const reserved = reservation !== null;
  const selection = w.selection?.stage === "ready" ? w.selection : reservation;
  const executorSelected = selection !== null;
  const subagent = selfBuilds(w) ? fixedBranchChoice(w) : null;
  const executor = subagent && w.startChoice?.model ? `하위 에이전트 ${w.startChoice.model.provider}/${subagent.model}`
    : selection?.provider && selection.model ? `${selection.provider}/${selection.model}` : "";
  const blocker = placement?.number ? { number: placement.number, title: placement.title } : null;
  const pending = w.pending?.role === "execute" ? w.pending : null;
  const stage =
    w.planReview.stage === "reviewing" || w.planReview.stage === "revising" ? "planReview"
      : placement?.stage === "waiting" ? "waiting"
      : placement?.stage === "choice" ? "choosing"
      : directing(w) && w.status === "active" ? w.pending?.stage === "queued" ? "starting" : "running"
      : selfBuilds(w) && w.phase === "execute" && w.status === "active" ? w.pending?.stage === "queued" && w.pending.instruction ? "starting" : "running"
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
    quotaPause: z.unknown(), transientPause: z.unknown(), selectionPlan: z.string(), detail: z.string(), followUp: storedFollowUpSchema,
  }).strict().optional(),
  /** The generation's final record: written in the save that ends it, so a rollback to an earlier build cannot lose it. */
  ended: storedFollowUpSchema.optional(),
}).strict().refine(record => !!record.runtime === !!record.marker && !!record.runtime !== !!record.ended, "권위 파일은 진행 기록 또는 종료 기록 중 하나여야 합니다");
type FollowUpAuthority = z.infer<typeof authoritySchema>;
const authorityPredecessorSchema = z.object({ replacements: z.array(z.string()).max(2), record: authoritySchema }).strict();
const authorityDigest = (record: FollowUpAuthority) => createHash("sha256").update(JSON.stringify(authoritySchema.parse(record))).digest("hex");
/** Written into `detail`, a field every build keeps, so a missing authority file is never mistaken for no generation. */
const FOLLOW_UP_SENTINEL = /\[후속검토:(\d+)\]/;
const guardId = (id: string, role: Role) => `rollback-guard:${id}:${role}`;
const databaseSchema = z.object({
  /** An earlier build's inline parallel runtime; kept verbatim, never read. */
  parallelRuntime: z.unknown().optional(),
  version: z.union([z.literal(1), z.literal(2)]),
  // Actual current-planner dispatches whose children have not all returned verified results.
  childWriteDeliveries: z.record(z.string().min(1), z.string().min(1)).optional(),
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
// The version follows the child write entries (2 while any exists). A file where they disagree is
// aligned by validateChildWriteOwners at load instead of refusing every task.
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
export type DeliveryQuery = {
  agentId: string;
  deliveryId: string;
  deliveryHash?: string;
  ended?: { turnId: string; outcome: "completed" | "failed" | "canceled" };
};
export type DeliveryRead =
  | { kind: "settled"; receiptId: string; turnId: string; outcome: "completed" | "failed" | "canceled"; history: History }
  | { kind: "waiting"; reason: "running" | "receipt-missing" | "turn-ambiguous" | "completion-unproven" | "history-incomplete" | "read-failed";
      duplicateTurns?: readonly [string, string] };
export type ReadDeliveryTurn = (query: DeliveryQuery) => Promise<DeliveryRead>;
type DeliveryFailure = { message: string; code?: string; observedAt?: number };
/** A card that tells the user, in a conversation, that the plugin waits for them. It pins the wait it was posted for. */
export type WaitCard =
  | { id: string; kind: "follow-up-wait"; data: z.infer<typeof followUpWaitCardSchema> }
  | { id: string; kind: "push-approval"; data: z.infer<typeof pushApprovalCardSchema> };
function directsChildren(w: Workflow) {
  return contract11(w) && w.startSelection?.location === "current" && w.startSelection.mode !== "simple";
}
/** The start screen's submission was stored (contracts 11 and 12). */
export function started(w: Workflow): StartSelection | StartChoice | null {
  return w.startSelection ?? w.startChoice ?? null;
}
/** Contract 12's chosen method, or null before the start (and on every other contract). */
export function startMethod(w: Workflow): "solo" | "parallel" | "cross" | null {
  return w.contract === 12 ? w.startChoice?.method ?? null : null;
}
/** 병렬개발: the same conversation plans, runs sub-agents, integrates and checks. */
export function selfBuilds(w: Workflow) {
  return startMethod(w) === "parallel";
}
/** 병렬개발's start instruction not yet out: queued (behind another flow in the folder) or held for the user's answer. */
function unsentSelfStart(w: Workflow) {
  return !!w.held?.instruction || w.pending?.stage === "queued" && w.pending.role === "plan" && w.pending.instruction;
}
/**
 * 병렬개발's start instruction really went out. lastInstruction is set when the start is queued (plan()), but only its
 * send records the start's Git baseline (null when Git could not be read), so a start still waiting is not started yet.
 * A record without the plan's evidence (an earlier build dropped it) falls back to whether a start is still waiting.
 */
function selfStarted(w: Workflow) {
  if (!w.lastInstruction) return false;
  const evidence = w.subagents?.evidence;
  return evidence ? evidence.baseline !== undefined : !unsentSelfStart(w);
}
/**
 * A branch plan the host cannot use. In contract 12 '병렬개발' names the one-conversation method, so 교차개발's planner
 * reads its own build's name (병렬모델구현); every earlier contract keeps the 병렬개발 wording.
 */
function branchPlanError(w: Workflow, problem: string) {
  if (startMethod(w) !== "cross") return `병렬개발 갈래 계획 오류: ${problem}`;
  return `병렬모델구현 갈래 계획 오류: ${problem.replace(/^병렬개발 계획/, "병렬모델구현 계획")}`;
}
/** A single-conversation start: contract 11 simple development or contract 12 단독개발. */
export function soloStart(w: Workflow) {
  return w.startSelection?.mode === "simple" || startMethod(w) === "solo";
}
/** The one model every branch uses when the user does not pick per branch. */
export function fixedBranchChoice(w: Workflow): SubagentChoice | null {
  const fixed = contract11(w) ? w.startSelection?.branchDefault : w.contract === 12 ? w.startChoice?.model : null;
  return fixed ? { model: fixed.model, thinking: fixed.thinking } : null;
}
/** The branch count a new plan is checked against; null checks only the stored bound (contract 12). */
export function branchLimit(w: Workflow): number | null {
  return w.contract === 12 ? null : MAX_BRANCHES;
}
function directing(w: Workflow) {
  return directsChildren(w) && w.phase === "execute" && w.delegatedExecution?.phase === "executing";
}

export interface WorkflowPort {
  currentDelegationAvailable?(agentId: string, pick?: NonNullable<StartSelection["workerChoice"]>): Promise<boolean>;
  observeDelegatedChildren?(query: DelegatedChildQuery): Promise<DelegatedChildObservation>;
  delegatedWritersSettled?(query: DelegatedChildQuery): Promise<boolean>;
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
  /**
   * Posts the wait card once: true when the card is confirmed in the timeline or was posted, false when that could not be
   * settled yet (nothing posted). Unbudgeted like `ensurePickerCard`; the in-flight entry is kept until it settles.
   */
  ensureWaitCard?(agentId: string, card: WaitCard): Promise<boolean>;
  /** Posts the work-mode card into an undecided conversation. */
  modePicker?(agentId: string, workflowId: string, advice?: Advice[]): Promise<void>;
  placementPicker?(agentId: string, workflowId: string, blocker: { number: number; title: string }, generation?: number): Promise<void>;
  send(id: string, prompt: string, messageId: string): Promise<void>;
  readDeliveryTurn?: ReadDeliveryTurn;
  steer?(id: string, prompt: string, messageId: string): Promise<"unsupported" | "submitted" | "uncertain">;
  showCoordinationCard?(agentId: string, key: CoordinationKey): Promise<void>;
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

const UNVERIFIED_PUSH_NOTICE = "최초 계획 담당이 구현 결과, 변경본, 시험 로그, 판정 보고서를 검증한 뒤 푸시를 요청하세요.";
/** The approval panel (client/managed-push-panel.tsx) shows its warning while the notice starts with this phrase. */
const UNVERIFIED_TARGET_MARK = "최종 검증 기록 없음";
const UNVERIFIED_TARGET_NOTICE = `${UNVERIFIED_TARGET_MARK}: 최초 계획 담당의 최종 검증을 거치지 않은 푸시 대상입니다. 변경본과 시험 결과를 직접 확인한 뒤 승인하세요.`;
const UNVERIFIED_AFTER_REVIEW = "최종 검증한 커밋·저장소와 다른 푸시 대상이 보고되어 최종 검증 기록을 무효로 했습니다. 대상은 최종 검증 기록 없음 경고와 함께 승인 화면에 표시합니다.";
const HIGH_RISK_TARGETS = "고위험 구현은 독립 최종 검증 전까지 푸시 대상을 받지 않습니다.";
const REQUESTED_TARGETS_KEPT = "푸시 대상을 저장했습니다. 이어지는 작업이 끝난 뒤 다시 승인을 요청하면 승인 화면을 엽니다.";
const UNDECIDED_TARGETS = "개발 방식이 정해지기 전에는 푸시 대상을 받지 않습니다. 개발 시작 화면에서 방식을 정한 뒤 다시 보고하세요.";
const REVIEW =
  "구현 결과를 검토하세요. 규칙 30-verification 3.2–7절에 따라 handoff·impl-report와 실제 변경 파일·시험을 직접 확인하고, 설계 적합성(4.2)을 따로 판정한 뒤 작업 문서 폴더에 verdict.md를 쓰세요. 완료 조건 충족 시 complete, 부분 완료·미완료면 원인을 분류해 구체적 수정 계획과 함께 plan을 반환하세요.";
const REPAIR = "작업을 다시 하지 말고, 직전 응답의 결과를 그대로 반영한 상태 블록만 출력하세요.";
const REVIEW_RECEIPT_WAIT = "계획 담당에게 보낸 결과의 전달 확인 대기";
/** The executor's result has not been read yet; `deferResultWait` counts and limits these checks. */
const RESULT_WAIT = "구현 결과 확인 대기";
/**
 * Deferrals of the executor's unread result: the whole interval ladder (1, 3, 10, 30 and 60 minutes). The check after
 * the last one stops the flow and stores one more than this count.
 */
const RESULT_WAIT_DEFERRALS = 5;
const REVIEW_IN_PROGRESS = "계획 담당이 구현 결과를 검토하고 있습니다.";
/** A branch accepted on Git change scope alone, because the child's Write/Edit record could not replay its bytes. */
const SCOPE_ATTESTED = "변경 범위만 대조(바이트 대조 생략)";
const scopeAttested = (branch: string) => `갈래 ${branch}: ${SCOPE_ATTESTED}`;
/** The review detail repeats the scope-only branches its queued instruction names; no stored field records them. */
function reviewDetail(prompt: string | undefined) {
  const scope = (prompt ?? "").split("\n").filter(line => /^갈래 \S+: 변경 범위만 대조\(바이트 대조 생략\)$/.test(line));
  return scope.length ? REVIEW_IN_PROGRESS + "\n" + [...new Set(scope)].join("\n") : REVIEW_IN_PROGRESS;
}
/** Provider evidence stages that another report from the director cannot change: the flow stops at the first one. */
const UNREPAIRABLE_STAGES = new Set(["assignment", "completion", "files", "ownership", "opaque"]);
/** paseo-child-rule: the line every Claude child receives verbatim; the host replays only Write/Edit records. */
const CHILD_RULE = "paseo-child-rule 파일 변경은 Write/Edit 도구로만 한다. 셸 명령(perl·python·sed·cp·mv·리다이렉션·git checkout/restore)으로 파일을 만들거나 고치거나 되돌리지 않는다.";
const CHILD_FOLLOW_UP = "자식 완료 뒤 담당 파일 보완이 필요하면 새 자식을 만들지 말고 같은 자식을 재개해 고치게 하고, 그 자식이 끝난 뒤 시험·커밋한다.";
/** Document-only commits accepted after the implementation commit at the final review. */
const MAX_DOCUMENT_COMMITS = 20;
const INITIAL_REQUEST_READ = { attempts: 5, intervalMs: 300 } as const;

const CONTINUE = "중단된 지점부터 이어서 진행하세요. 이미 끝낸 작업은 반복하지 마세요.";
/** The planner's re-request after the user releases a preserved plan response that can no longer be correlated. */
const REPLAN = "직전 계획 응답은 전달 연관성을 확인하지 못해 적용하지 않았습니다. 현재 계획을 다시 내 주세요(plan 상태 블록).";
const PLAN_ISSUE_DROPPED = "보존했던 계획 응답을 버렸습니다. 진행 중인 요청이 끝나면 계획 담당에게 계획을 다시 요청하세요.";
/** The way out of a kept plan response that the screen shows while the task waits. */
const PLAN_ISSUE_ESCAPE = "메시지를 붙여 재개하면 보존한 계획 응답을 버리고 계획을 다시 요청합니다.";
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
function isStartCheckpointGuard(w: Workflow) {
  return screenStart(w) && !started(w) && w.plan?.id === guardId(w.id, "plan") &&
    w.plan.workspaceId === null && startCheckpointMarker.test(w.detail);
}

const CHILD_WRITE_UNVERIFIED = "자식 쓰기 보호 기록을 확인할 수 없습니다. '작업 그만두기'로 보호를 해제할 수 있습니다.";
const CHILD_WRITE_REFUSAL = "자식 쓰기 보호 기록을 확인할 수 없어 재개할 수 없습니다. '작업 그만두기'로 보호를 해제하세요.";
/**
 * The task's child write entry does not match its assignments: the condition validateChildWriteOwners isolates,
 * computed again from the state rather than from the reason text, which a later detail may replace.
 */
function childWriteMismatch(db: Database, job: Workflow) {
  const entries = db.childWriteDeliveries;
  if (!entries || !Object.hasOwn(entries, job.id)) return false;
  // A damaged individual checkpoint retains its original root identity and repository scopes.
  // Its frozen row keeps blocking only those scopes until the selected checkpoint is restored.
  if (isStartCheckpointGuard(job) && job.status === "needs_input" && !job.pending && !job.inbox) return false;
  const assignments = job.delegatedExecution?.assignments;
  return !(directsChildren(job) && assignments?.length && assignments.every(a => a.deliveryId === entries[job.id]));
}
/**
 * A child write entry that does not match its task stops only that task: it waits for the user and keeps the entry,
 * so its folder stays blocked. An entry whose task is gone is dropped at load. Changes only what differs, so
 * repeated loads and saves write nothing new.
 */
function validateChildWriteOwners(db: Database, load = false) {
  const entries = db.childWriteDeliveries ?? {};
  let dropped = false;
  for (const id of Object.keys(entries)) {
    const job = db.workflows.find(w => w.id === id);
    if (!job) {
      // Only at load: a task removed during this run may still be restored by its caller.
      if (load) {
        delete entries[id];
        dropped = true;
        console.error(`role-workflow: dropped the child write entry of missing task ${id}`);
      }
      continue;
    }
    if (!childWriteMismatch(db, job)) continue;
    if (load) console.error(`role-workflow: child write entry of task ${id} does not match its assignments`);
    // A retired record or a delivery waiting for recovery is written back exactly as it was read (its restore rebuilds
    // the detail on every load); its entry still blocks the folder.
    if (inertRecord(job) || (job.status === "needs_input" && job.detail.includes(CHILD_WRITE_UNVERIFIED))) continue;
    job.status = "needs_input";
    job.detail = job.detail.includes(CHILD_WRITE_UNVERIFIED) ? job.detail
      : job.detail ? `${CHILD_WRITE_UNVERIFIED} ${job.detail}` : CHILD_WRITE_UNVERIFIED;
    job.updatedAt = new Date().toISOString();
  }
  if (!load) return;
  const held = Object.keys(entries).length > 0;
  if (dropped && !held) delete db.childWriteDeliveries;
  if ((db.version === 2) !== held) {
    console.error(`role-workflow: aligned the state version with its child write entries`);
    db.version = held ? 2 : 1;
  }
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
  // Included only in the immutable ended generation staged by the current serialized transition.
  private readonly retirementArchives = new Map<string, Record<string, unknown>>();
  private readonly resultJournal: ResultDeliveryJournal;
  private readonly resultDeliveries = new Map<string, ResultDelivery>();
  private readonly coordinationHistory = new Map<string, CoordinationItem[]>();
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
  // Task id → the member the periodic check (observe) last saw archived. Not stored: the view's
  // resume refusal reads it instead of inspecting conversations on every status read.
  private readonly archivedMembers = new Map<string, string>();
  // Task id → when its members were last read while it stood stopped (design-stage3 D-5 D6); not stored either.
  private readonly stoppedMemberChecks = new Map<string, number>();
  private readonly modeQuestions = new Map<string, { question: string; header?: string; review?: { question: string; header: string } }>();
  private readonly pickerInFlight = new Map<string, Promise<void>>();
  // Wait cards are not stored: the timeline is the record, these only spare repeated reads in this process.
  private readonly waitCardInFlight = new Map<string, Promise<void>>();
  private readonly waitCardsSettled = new Set<string>();
  // The conversation that last reported a push approval wait, by task; after a restart the planner is assumed.
  private readonly pushReporters = new Map<string, string>();
  private savedDatabase: string | undefined;
  private readonly startCheckpoints: DevelopmentStartCheckpoints;
  private readonly savedHandoffs = new Map<string, string>();
  /**
   * Branches the accepted result's provider observation attested on change scope only, held from the result check to
   * the review instruction queued in the same step. Never stored: the queued prompt and the detail carry the note.
   */
  private readonly scopeAttestations = new Map<string, string[]>();
  /**
   * 병렬개발 start instructions (by task, the pending id) queued from a re-plan whose followUpReview was ignored: the
   * start's detail says so once. Never stored; the detail set when the plan arrived says it too.
   */
  private readonly skippedFollowUps = new Map<string, string>();
  private readonly scopeCache = new Map<string, Promise<string>>();
  private readonly managedRunner: ManagedPushRunner;
  private readonly managedExecutions = new Map<string, ManagedPush>();
  private readonly planReviewGate = new PlanReviewGate({
    port: () => this.port, settings: () => this.settings(),
    queue: (w, role, prompt, phase) => this.queue(w, role, prompt, phase),
    touch: (w, detail) => this.touch(w, detail),
    describeExecutionStart: w => ({ ...describeExecutionStart(w), selfBuilds: selfBuilds(w) }),
    startReserved: w => this.startReservedImplementation(w),
    prepareMember: (w, role) => this.prepareMember(w, role),
    save: () => this.save(), seen: (w, key) => this.seen(w, key),
    vault: () => path.join(path.dirname(this.store.file), "follow-up"),
    deliver: (w, f) => this.deliver(w, f),
    lastTurn: (w, pending) => this.lastTurn(w, pending as Pending),
    now: () => this.now(),
    deferReview: (w, reason) => this.deferFollowUpReview(w, reason),
    readLatest: (agentId) => this.port.history(agentId),
    failed: (w, f, turn, kind) => this.followUpFailed(w, f, turn, kind),
    resend: (w, f) => this.followUpResend(w, f),
    scopeProblems: (w, d) => this.followUpScope(w, d),
    autoApproveScope: async () => (await this.settings()).autoApproveFollowUpScope,
    ready: (w) => this.followUpReady(w),
    mainFlowPending: (w) => this.mainFlowPending(w),
    enact: (w, d, inbox, instruction) => this.followUpEnact(w, d, inbox, instruction),
    reviewNeverStalls: (w) => reviewNeverStalls(w),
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
    cleanupWorktree: (w) => this.worktreeCleanup.run(w),
    queuePushReview: (w) => this.queuePushReview(w),
    retiredPreview: (w) => this.retiredPreview(w),
    quiet: (snapshot) => this.quiet(snapshot),
    busyWriter: (w) => this.busyWriter(w),
  });
  private readonly executorChoice = new ExecutorChoice({
    port: () => this.port,
    save: () => this.save(),
    touch: (w, detail) => this.touch(w, detail),
    settings: () => this.settings(),
    catalogWarning: (w, warning) => this.noteCatalogWarning(w, warning),
    clearCatalogWarning: (w, prefix) => this.dropCatalogWarning(w, prefix),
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
    readOriginal: (query) => this.port.readDeliveryTurn?.(query) ?? Promise.resolve({ kind: "waiting", reason: "completion-unproven" }),
    readLatest: (agentId) => this.port.history(agentId),
    checkpoint: () => this.save(),
    protectedDelivery: (w) => inertRecord(w) || this.planReviewGate.followUpActive(w) ||
      this.resultDeliveries.has(w.id) || w.status === "active" && !!this.pendingResultDelivery(w) && w.pending?.stage !== "queued",
    now: () => this.now(),
    settings: () => this.settings(),
    touch: (w, detail) => this.touch(w, detail),
    resume: (w, message, automatic) => this.resume(w, message, automatic),
    followUpBeforeRetry: (w) => this.followUpBeforeRetry(w),
    limitDetail: (w) => this.limitDetail(w),
    compacting: (agentId) => this.compacting.has(agentId),
  });
  private readonly managedChecking = new Set<string>();
  private lastRecoveryTick = "";
  private readonly recoveryRetryIds = new Set<string>();
  constructor(
    file: string,
    private readonly port: WorkflowPort,
    private readonly notify: (event: NotificationEvent) => Promise<unknown> = async () => {},
    private readonly probe: RepoProbe | null = null,
    private readonly now: () => number = Date.now,
    managedRunner?: ManagedPushRunner,
    private readonly lifecycle = new WorkspaceLifecycle(),
    readonly policy = new OwnerPolicyStore(path.join(path.dirname(file), "owner", "policy.json")),
  ) {
    bindWorkspaceLifecycle(this.lifecycle, { db: () => this.db(), cleanupReadiness: w => this.worktreeCleanup.verifyForArchive(w) });
    this.managedRunner =
      managedRunner ?? new ManagedPushRunner(path.join(path.dirname(file), "pushes"));
    this.startCheckpoints = new DevelopmentStartCheckpoints(path.join(path.dirname(file), "development-start"));
    this.resultJournal = new ResultDeliveryJournal(path.join(path.dirname(file), "result-delivery"));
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
  private readonly savedAuthorityIds = new Set<string>();
  private readonly savedAuthorities = new Map<string, FollowUpAuthority>();

  private async db(): Promise<Database> {
    // A failed load (transient I/O, a bad file being repaired) is retried on the next call.
    this.loading ??= this.store
      .read()
      .then(db => this.restoreResultDeliveries(db))
      .then(db => this.restoreFollowUps(db))
      .then(db => {
        validateChildWriteOwners(db, true);
        return migrate(db);
      })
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
  private resultDeliverySafeWait(w: Workflow, marker: string, detail = `구현 결과 전달 보호 중입니다. 새 버전에서 이어집니다. ${marker}`): Workflow {
    return {
      ...w, status: "needs_input", progress: "active", pending: null, inbox: null, held: null, asker: null,
      plan: memberSchema.parse({ id: guardId(w.id, "plan"), workspaceId: null, generation: 0,
        config: { provider: w.plan?.config.provider ?? "codex" }, usage: null }),
      execute: null, reviewer: null, followUp: null, quotaPause: null, transientPause: null, recoveryCheck: null, recoveryDiagnostics: undefined,
      placement: null, implementationReserved: false, reservedPlacement: null, heldApproval: null, selectionPlan: "",
      selectionDraft: null, reviewPlan: null, planIssue: null, planConflict: null,
      startPin: null, pushReview: null, managedPush: null, managedRetry: null, pushRetry: null, pushAudit: null,
      pushTargets: [], pushCheck: null, pushUnverified: false, pushApprovalPending: false, pushReceipt: null,
      worktreeCleanup: null, worktree: null, worktreeHistory: [], writerWait: null, history: [],
      generalState: generalStateSchema.parse({}), generalTransition: false, generalDelivery: null, transitionTurns: [],
      detail,
    };
  }
  private async pruneResultDelivery(id: string, active?: StagedResultDelivery) {
    await this.resultJournal.prune(id, active).catch(error => console.error("role-workflow: result-delivery cleanup:", error));
  }
  private async openStartCheckpoint(guard: Workflow) {
    const marker = startCheckpointMarker.exec(guard.detail);
    if (!marker || !screenStart(guard) || guard.plan?.id !== guardId(guard.id, "plan"))
      throw new Error("개발 시작 복구 작업 표지가 다릅니다.");
    const restored = workflowSchema.parse(await this.startCheckpoints.read(guard.id, marker[1]));
    // Contract 12 rows are kept here from enrollment on (save), so an undecided one restores as it was.
    if (restored.id !== guard.id || restored.contract !== guard.contract || !(started(restored) || restored.contract === 12) ||
        restored.projectId !== guard.projectId || restored.cwd !== guard.cwd || inertRecord(restored))
      throw new Error("개발 시작 복구 기록의 작업이 다릅니다.");
    return restored;
  }
  private async restoreResultDeliveries(db: Database) {
    for (let i = 0; i < db.workflows.length; i++) {
      const w = db.workflows[i];
      if (!hasResultDeliveryMarker(w.detail)) {
        if (isStartCheckpointGuard(w)) {
          try {
            if (w.status !== "needs_input" || w.execute || w.pending || w.inbox)
              throw new Error("개발 시작 대기 행이 다릅니다.");
            db.workflows[i] = await this.openStartCheckpoint(w);
          } catch {
            const marker = startCheckpointMarker.exec(w.detail)![0];
            db.workflows[i] = this.resultDeliverySafeWait(w, marker, `개발 시작 복구 기록을 확인하세요. ${marker}`);
          }
        }
        if (!retiredParallel(db.workflows[i])) {
          const history = await this.resultJournal.history(w.id);
          this.coordinationHistory.set(w.id, history.flatMap(record => record.coordination.items));
          await this.pruneResultDelivery(w.id);
        }
        continue;
      }
      try {
        const { delivery, workflow, staged } = await this.resultJournal.read(w.id, w.detail);
        const inner = workflowSchema.parse(workflow);
        const restored = isStartCheckpointGuard(inner)
          ? await this.openStartCheckpoint(inner) : inner;
        const pending = restored.pending;
        if (restored.id !== w.id || retiredParallel(restored) || !restored.plan || restored.execute?.id !== delivery.agentId ||
          w.plan?.id !== guardId(w.id, "plan") || w.plan.workspaceId !== null || w.plan.config.provider !== restored.plan.config.provider ||
          w.execute || w.reviewer || w.pending || w.inbox || w.held || w.status !== "needs_input" ||
          (delivery.phase === "awaiting" && (pending?.id !== delivery.deliveryId || pending.role !== "execute" || delivery.turnKey || delivery.reviewDeliveryId)) ||
          (delivery.phase !== "awaiting" && (!delivery.turnKey || !delivery.receiptId || !delivery.turnId || !delivery.outcome || !delivery.resultMessageId ||
            (restored.inbox?.key !== delivery.turnKey && !restored.processed.includes(delivery.turnKey)))) ||
          (delivery.phase === "forwarding" && (pending?.id !== delivery.reviewDeliveryId || pending?.role !== "plan")))
          throw new Error("저장된 작업·담당·전달 연결 불일치");
        const history = await this.resultJournal.history(w.id, delivery.deliveryId);
        this.coordinationHistory.set(w.id, history.flatMap(record => record.coordination.items));
        this.resultJournal.commit(staged);
        // Older records tracked a single boundary for the instruction. Existing questions
        // may already have received that continuation, so only new IDs can request one.
        delivery.continuedQuestions ??= delivery.coordinationBoundary
          ? delivery.coordination.items.filter(item => item.payload.kind === "question").map(item => item.itemId) : [];
        this.resultDeliveries.set(w.id, delivery);
        db.workflows[i] = restored;
        await this.pruneResultDelivery(w.id, staged);
      } catch (error) {
        const marker = w.detail.slice(w.detail.indexOf("[result-delivery:"));
        db.workflows[i] = this.resultDeliverySafeWait(w, marker,
          `전달 복구 확인 필요 (${error instanceof Error ? error.message.slice(0, 120) : "기록 읽기 실패"}). ${marker}`);
      }
    }
    return db;
  }
  private followUpVault() {
    return path.join(path.dirname(this.store.file), "follow-up");
  }
  private authorityStore(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("작업 ID 오류");
    return new JsonStore<FollowUpAuthority | null>(path.join(this.followUpVault(), id + ".json"), () => null, value => authoritySchema.parse(value));
  }
  private authorityPredecessorStore(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("작업 ID 오류");
    return new JsonStore<z.infer<typeof authorityPredecessorSchema> | null>(path.join(this.followUpVault(), id, "authority-previous.json"),
      () => null, value => authorityPredecessorSchema.parse(value));
  }
  private sameFollowUpMarker(w: Workflow, record: FollowUpAuthority) {
    const m = record.marker;
    return !!m && w.status === "needs_input" && !w.pending && !w.inbox && m.lastInstruction === w.lastInstruction &&
      m.processedLast === (w.processed.at(-1) ?? "") && m.executeId === (w.execute?.id ?? "") && m.turns === w.turns && m.cycles === w.cycles;
  }
  /** A general job whose follow-up review is running keeps its runtime in the authority file only. */
  private followUpRuntime(w: Workflow) {
    return capabilities(w).followUpReview && !inertRecord(w) && !!w.followUp && FOLLOW_UP_ACTIVE.includes(w.followUp.stage);
  }
  /** A general job with any follow-up generation keeps its authority file; ended ones hold only the final record. */
  private followUpRecorded(w: Workflow) {
    return capabilities(w).followUpReview && !inertRecord(w) && !w.parentId && !!w.followUp && !FOLLOW_UP_ACTIVE.includes(w.followUp.stage) && w.followUp.stage !== "stopped";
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
      if (!capabilities(w).followUpReview || w.parentId || inertRecord(w)) continue;
      // A prior reader with a strict schema can project a format wait and leave
      // the authority file untouched. Its original marker must still agree.
      const previousFormatWait = w.followUp?.stage === "stopped" && w.followUp.reason.startsWith("후속 검토 기록을 읽지 못했습니다(");
      if (w.followUp && !previousFormatWait) continue;
      const sentinel = FOLLOW_UP_SENTINEL.exec(w.detail)?.[1] ??
        (previousFormatWait ? String(w.followUp!.generation) : undefined);
      let stop = "";
      let record: FollowUpAuthority | null = null;
      try {
        record = await this.authorityStore(w.id).read();
        if (record?.id === w.id && sentinel && !this.sameFollowUpMarker(w, record)) {
          const predecessor = await this.authorityPredecessorStore(w.id).read();
          if (predecessor?.replacements.includes(authorityDigest(record)) && predecessor.record.id === w.id &&
              String(predecessor.record.generation) === sentinel && this.sameFollowUpMarker(w, predecessor.record))
            record = predecessor.record;
        }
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
        else { w.followUp = record.ended; this.savedAuthorityIds.add(w.id); this.savedAuthorities.set(w.id, structuredClone(record)); continue; }
      } else if (!stop && record?.runtime && record.marker) {
        if (!FOLLOW_UP_ACTIVE.includes(record.runtime.followUp.stage)) continue;
        if (record.id !== w.id) stop = "후속 검토 기록의 작업 ID가 다릅니다.";
        else if (record.generation !== record.runtime.followUp.generation || record.hash !== (record.runtime.followUp.version?.hash ?? ""))
          stop = "후속 검토 기록의 세대 또는 버전 지문이 맞지 않습니다.";
        else if (previousFormatWait && !record.runtime.followUp.reviewAttempt)
          stop = "이전 버전이 저장한 중단 상태의 검토 시도를 확인하지 못했습니다.";
        else if (!this.sameFollowUpMarker(w, record))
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
      this.savedAuthorities.set(w.id, structuredClone(record!));
    }
    return db;
  }
  /** What a plan asks for, compared with the executor, repositories and Git basis the user already approved. */
  private async followUpScope(w: Workflow, d: Decision): Promise<ScopeProblem[]> {
    const reasons: ScopeProblem[] = [];
    const executor = w.execute;
    if (d.executorModel && executor && d.executorModel !== executor.config.provider)
      reasons.push({ kind: "model", text: `구현 모델이 ${executor.config.provider}에서 ${d.executorModel}로 바뀝니다.` });
    if (d.executorThinking !== undefined && executor && d.executorThinking !== (executor.config.thinkingOptionId ?? ""))
      reasons.push({ kind: "thinking", text: `구현 추론이 ${executor.config.thinkingOptionId ?? "기본값"}에서 ${d.executorThinking}로 바뀝니다.` });
    const same = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    if (d.repositories && !same(d.repositories, w.repositories)) reasons.push({ kind: "repositories", text: "저장소 집합이 바뀝니다." });
    if (d.pushTargets && w.pushTargets.length && pushReviewKey(d.pushTargets) !== pushReviewKey(w.pushTargets))
      reasons.push({ kind: "push-targets", text: "Git 기준(푸시 대상)이 바뀝니다." });
    const plan = w.subagents?.plan;
    const ids = (d.branches ?? []).map(row => row && typeof row === "object" && !Array.isArray(row) ? String((row as { id?: unknown }).id ?? "") : "");
    if (plan && d.branches && !same(ids, plan.branches.map(row => row.id))) reasons.push({ kind: "branches", text: "갈래 구성이 바뀝니다." });
    if (directsChildren(w) && plan && d.branches) {
      const revised = subagentPlanProblem(d);
      if ("plan" in revised && revised.plan.branches.some(b => b.files.some(file =>
        !plan.branches.find(original => original.id === b.id)?.files.some(owner => within(owner, file)))))
        reasons.push({ kind: "branches", text: "이전에 승인한 갈래의 소유 경로가 확장됩니다." });
    }
    return reasons;
  }
  /** Whether the flow the reviewed plan targets can take its instruction now; `limit` explains a hold by the cycle limit. */
  private async followUpReady(w: Workflow): Promise<{ ok: boolean; limit?: string }> {
    if (!(w.status === "active" && !w.pending && !w.inbox && !(w.planConflict && w.planConflict.stage !== "resolved"))) return { ok: false };
    const settings = await this.startSettings(w.cwd, w.plan?.config.provider ?? "claude");
    if (w.cycles >= settings.maxCycles) return { ok: false, limit: this.limitDetail(w) };
    return { ok: true };
  }
  /** The main flow has work outstanding: its pending message, its inbox, or a protected result delivery. */
  private mainFlowPending(w: Workflow) {
    return !!w.pending || !!w.inbox || this.resultDeliveries.has(w.id);
  }
  /** Hands the passed plan to the flow's own path; true only when the executor's instruction is really queued. */
  private async followUpEnact(w: Workflow, d: Decision, inbox: Inbox, instruction: string): Promise<boolean> {
    await this.plan(w, d, `${d.summary}\n${d.handoff}\n검증:\n${d.checks.join("\n")}`, inbox, false);
    // A start the planning conversation runs itself (contract 11 direction, 병렬개발) is queued to the planner.
    const queued = directsChildren(w) || selfBuilds(w)
      ? w.pending?.role === "plan" && w.pending.instruction && w.pending.prompt.includes(d.next)
      : w.pending?.role === "execute" && w.pending.prompt.startsWith(d.next);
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
    if (kind === "turn" && (failed.purpose !== "review" || !this.port.readDeliveryTurn)) f.pending = { ...failed, id: randomUUID(), stage: "queued", retry: true, deliveryHash: undefined,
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
  followUpAction(input: { id: string; action: "approve" | "reject" | "retry" | "extra" | "cancel" | "reviewer" | "skip" | "renew";
    provider?: "codex" | "claude"; model?: string; thinking?: string; expect?: { generation: number; stage: string; hash: string } }) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(row => row.id === input.id);
      if (!w || !capabilities(w).followUpReview) return { ok: false, detail: "후속 계획 검토 대상 작업이 아닙니다." };
      if (inertRecord(w)) return { ok: false, detail: w.detail };
      // The wait the caller saw, checked once before any change (the reviewer choice included) for all six actions.
      const expected = input.expect, f = w.followUp;
      if (expected && (!f || f.generation !== expected.generation || f.stage !== expected.stage || (f.version?.hash ?? "") !== expected.hash))
        return { ok: false, detail: "카드가 가리키는 후속 검토가 바뀌었습니다. 최신 카드에서 다시 선택하세요." };
      try {
        if (input.action === "reviewer") {
          if (!input.provider || !input.model) return { ok: false, detail: "검증 제품·모델을 선택하세요." };
          const attempt = stagedReviewRetry(w.followUp);
          const reviewer = w.reviewer;
          if (attempt && (!reviewer || (attempt.agentId && attempt.agentId !== reviewer.id) ||
              reviewer.config.provider !== `${input.provider}/${input.model}` ||
              (reviewer.config.thinkingOptionId ?? "") !== (input.thinking === "추론 없음" ? "" : input.thinking ?? "")))
            return { ok: false, detail: "현재 재시도는 앞선 검토를 받은 담당 대화에서만 진행할 수 있습니다." };
          await this.planReviewGate.chooseFollowUpReviewer(w, { provider: input.provider, model: input.model, thinking: input.thinking });
          const result = await this.planReviewGate.followUpAct(w, "retry");
          await this.save();
          return result;
        }
        const result = await this.planReviewGate.followUpAct(w, input.action);
        await this.save();
        if (!result.ok) return result;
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
  private async save() {
    const db = await this.db();
    validateChildWriteOwners(db);
    const events: NotificationEvent[] = [];
    const marked: [Workflow, Workflow["notifiedStatus"]][] = [];
    const markedWaits = this.markWriterWaits(db, events);
    for (const w of db.workflows) {
      if (!inertRecord(w)) this.syncDuplicateNotice(w);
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
      else if (w.status === "completed" && w.cycles >= 1 && db.settings.notifyCompleted)
        kind = "completed";
      const member = w.plan ?? w.execute;
      if (kind && member && automates(w) && !inertRecord(w)) {
        events.push({
          kind,
          title: `${kind === "stopped" ? "작업 중단" : "작업 완료"} · ${w.title}`,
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
    const authorities: Record<string, FollowUpAuthority> = {};
    const stagedDeliveries: StagedResultDelivery[] = [];
    const stagedStarts = new Map<string, string>();
    const roots = db.workflows.filter(w => !w.parentId);
    const persisted = { ...db, settings: this.frozenSettings, workflows: (await Promise.all(roots.map(async w => {
      // A retired parallel task is written back exactly as it was read; its runtime files are never touched.
      if (inertRecord(w)) return w;
      const delivery = this.resultDeliveries.get(w.id);
      let startGuard: Workflow | undefined;
      // A contract 12 row is protected before its start too: an earlier build would otherwise offer it the contract 10
      // method card or drive its undecided row as federated work.
      if (screenStart(w) && (started(w) || w.contract === 12)) {
        const hash = await this.startCheckpoints.stage(withoutEmptyOptionals(w));
        stagedStarts.set(w.id, hash);
        const marker = `[development-start:v1:${hash}]`;
        startGuard = this.resultDeliverySafeWait(w, marker, `개발 시작 작업은 지원 버전에서 이어집니다. ${marker}`);
        delete startGuard.startSelection;
        delete startGuard.delegatedExecution;
        // Earlier builds store at most six branches: a contract 12 plan stays in the checkpoint only.
        if (w.contract === 12) {
          delete startGuard.startChoice;
          delete startGuard.subagents;
          delete startGuard.scopeWarning;
          delete startGuard.catalogWarning;
          delete startGuard.selfRepair;
          delete startGuard.selfReportChecks;
        }
      }
      if (delivery) {
        // Old updaters inspect status and executor on the inner result generation. Old engines
        // reject its retired planner, leaving both the journal pointer and start checkpoint intact.
        const inner = startGuard ? { ...startGuard, execute: w.execute, status: w.status } : withoutEmptyOptionals(w);
        const staged = await this.resultJournal.stage(delivery, delivery.ended ? this.retirementArchives.get(w.id) ?? { id: w.id } : inner);
        stagedDeliveries.push(staged);
        if (!delivery.ended) return this.resultDeliverySafeWait(startGuard ?? w, resultDeliveryMarker(staged.pointer));
      }
      if (startGuard) return startGuard;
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
    }))) };
    persisted.workflows = persisted.workflows.map(withoutEmptyOptionals);
    const serialized = JSON.stringify([persisted, authorities]);
    if (serialized !== this.savedDatabase) {
      try {
        for (const [id, record] of Object.entries(authorities)) {
          const previous = this.savedAuthorities.get(id);
          // If the state write fails, its old marker still selects this predecessor.
          if (previous?.marker && JSON.stringify(previous.marker) !== JSON.stringify(record.marker)) {
            const onDisk = await this.authorityStore(id).read();
            await this.authorityPredecessorStore(id).write({ replacements: [authorityDigest(record), ...(onDisk ? [authorityDigest(onDisk)] : [])], record: previous });
          }
          await this.authorityStore(id).write(record);
          this.savedAuthorityIds.add(id);
        }
        await this.store.write(persisted as Database);
        await this.startCheckpoints.committed(stagedStarts, new Set(roots.map(w => w.id)))
          .catch(error => console.error("role-workflow: development-start cleanup:", error));
        for (const [id, record] of Object.entries(authorities)) {
          this.savedAuthorities.set(id, structuredClone(record));
          await rm(this.authorityPredecessorStore(id).file, { force: true })
            .catch(error => console.error("role-workflow: follow-up checkpoint cleanup:", error));
        }
        for (const staged of stagedDeliveries) {
          if (!this.resultJournal.commit(staged)) continue;
          if (staged.ended) {
            const delivery = this.resultDeliveries.get(staged.workflowId)!;
            this.resultDeliveries.delete(staged.workflowId);
            this.coordinationHistory.set(staged.workflowId, [...(this.coordinationHistory.get(staged.workflowId) ?? []), ...delivery.coordination.items]);
          }
          await this.pruneResultDelivery(staged.workflowId, staged.ended ? undefined : staged);
        }
        for (const id of this.savedAuthorityIds) {
          if (!db.workflows.some(w => w.id === id)) {
            await rm(this.authorityStore(id).file, { force: true });
            await rm(path.join(this.followUpVault(), id), { recursive: true, force: true });
            this.savedAuthorityIds.delete(id);
            this.savedAuthorities.delete(id);
          }
        }
      } catch (error) {
        // Unsent notifications stay pending for the next successful save.
        for (const [w, previous] of marked) w.notifiedStatus = previous;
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
      if (!screenStart(w) && this.firstPlan(w) && (this.earlyReviewPicker(w) || earlyCard)) {
        if (!w.pickerPosted) void this.ensurePickerCard(w.id, 0);
      } else if (!screenStart(w) && this.firstPlan(w) && w.heldApproval && w.pickerPostedFor !== w.heldApproval.id)
        void this.ensurePickerCard(w.id, w.heldApproval.id);
      // Outside the queue: a failed or unsettled post leaves the task as it is and is tried again on the next save.
      for (const { agentId, card } of this.waitCards(w)) void this.ensureWaitCard(agentId, card);
      await this.saveHandoff(w);
    }
  }
  /** The waits for the user that this task shows in a conversation now: one card per wait, keyed by what it waits on. */
  private waitCards(w: Workflow): { agentId: string; card: WaitCard }[] {
    if (w.parentId || inertRecord(w)) return [];
    const cards: { agentId: string; card: WaitCard }[] = [];
    const f = w.followUp;
    // design-stage3 C-4: contract 12 also shows the follow-up's other visible waits (a repeated request that stayed unanswered).
    if (f && w.plan && (f.stage === "scope" || f.stage === "limit" || f.stage === "blocked" ||
        reviewNeverStalls(w) && w.status === "needs_input" && FOLLOW_UP_ACTIVE.includes(f.stage) && !!f.reason)) {
      const hash = f.version?.hash ?? "";
      cards.push({ agentId: w.plan.id, card: { id: `role-workflow-follow-up:${w.id}:${f.generation}:${f.stage}:${hash}`,
        kind: "follow-up-wait", data: { workflowId: w.id, generation: f.generation, stage: f.stage as z.infer<typeof followUpWaitCardSchema>["stage"], hash } } });
    }
    const reporter = this.pushReporters.get(w.id) ?? w.plan?.id;
    if (w.pushApprovalPending && w.pushTargets.length && reporter) {
      const key = pushReviewKey(w.pushTargets);
      cards.push({ agentId: reporter, card: { id: `role-workflow-push-approval:${w.id}:${key}`, kind: "push-approval", data: { workflowId: w.id, key } } });
    }
    return cards;
  }
  private ensureWaitCard(agentId: string, card: WaitCard): Promise<void> {
    const key = `${agentId}\n${card.id}`;
    if (this.stopped || !this.port.ensureWaitCard || this.waitCardsSettled.has(key)) return Promise.resolve();
    const running = this.waitCardInFlight.get(key);
    if (running) return running;
    const request = (async () => {
      // A missing or archived conversation gets no card.
      const snapshot = await this.port.inspect(agentId);
      if (!snapshot || snapshot.archived) return;
      if (await this.port.ensureWaitCard!(agentId, card)) this.waitCardsSettled.add(key);
    })().catch(() => {}).finally(() => { this.waitCardInFlight.delete(key); });
    this.waitCardInFlight.set(key, request);
    return request;
  }
  private earlyReviewPicker(w: Workflow) {
    return capabilities(w).planReview && !inertRecord(w) && w.mode === "federated";
  }
  private firstPlan(w: Workflow) {
    return (
      capabilities(w).firstPlanGate &&
      !inertRecord(w) &&
      !w.execute &&
      !w.lastInstruction
    );
  }
  private invalidateApproval(w: Workflow) {
    if (!this.firstPlan(w)) return;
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
      ...(w.startSelection ? { startSelection: w.startSelection, delegatedExecution: w.delegatedExecution } : {}),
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
      ...(w.subagents ? { subagents: {
        ...w.subagents,
        runs: subagentRuns(w.subagents),
        evidence: w.subagents.evidence && {
          approvalId: w.subagents.evidence.approvalId,
          planHash: w.subagents.evidence.planHash,
          comparison: w.subagents.evidence.comparison,
          timing: w.subagents.evidence.timing,
        },
      } } : {}),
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
      if (!w || !(capabilities(w).planReview || screenStart(w) && w.mode === "undecided")) throw new Error("계획 검증 대상 작업이 아닙니다.");
      return { providers: await this.planReviewGate.options(w) };
    });
  }
  selectPlanReview(id: string, choice: { holdId?: number; enabled: boolean; provider?: "codex" | "claude"; model?: string; thinking?: string; extra?: boolean; unverified?: boolean; skip?: boolean; renew?: boolean }) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(w => w.id === id);
      if (!w || !capabilities(w).planReview || !this.firstPlan(w)) throw new Error("첫 계획에서만 검증을 선택할 수 있습니다.");
      // design-stage3 B-7 '검증 건너뛰기' and B-5 '새 검증 대화로 다시' (contract 12 병렬·교차 only).
      if (choice.skip || choice.renew) {
        if (!reviewNeverStalls(w)) return { ok: false, detail: "검증 건너뛰기와 새 검증 대화는 병렬개발·교차개발에서만 고를 수 있습니다." };
        if (inertRecord(w)) return { ok: false, detail: w.detail };
        // The held plan is checked only when the screen saw one: a skip before the first plan has none to name.
        if ((choice.renew || choice.holdId !== undefined) && (!choice.holdId || w.heldApproval?.id !== choice.holdId))
          return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 다시 확인하세요." };
        const review = w.planReview;
        if (choice.skip) {
          if (w.reviewSelection.enabled !== true || ["done", "off", "unverified_approved"].includes(review.stage) ||
              review.stage === "passed" && review.hash === w.heldApproval?.decisionHash) return { ok: false, detail: "건너뛸 검증이 없습니다." };
          await this.planReviewGate.skip(w);
          // A paused task only records the skip; the user's resume goes on from it.
          if (w.status === "paused") this.touch(w, `${w.detail} ${PAUSED_RECORDED}`);
        } else {
          if (review.stage !== "limit") return { ok: false, detail: "새 검증 대화는 계획 검증이 멈췄을 때만 고를 수 있습니다." };
          await this.planReviewGate.choose(w, { enabled: true, renew: true });
        }
        await this.save();
        if (w.status === "active") await this.advance(w);
        return { ok: true, detail: w.detail };
      }
      // Contract 12 at the review limit: '검증 없이 계속' starts the reserved implementation without a pass (U7).
      if (w.contract === 12 && choice.unverified && !choice.extra) {
        if (inertRecord(w)) return { ok: false, detail: w.detail };
        if (!choice.holdId || w.heldApproval?.id !== choice.holdId) return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 다시 확인하세요." };
        if (w.planReview.stage !== "limit") return { ok: false, detail: "검증 없이 계속은 검증 한도에 닿았을 때만 고를 수 있습니다." };
        // The push approval shows why this plan went on without a pass (B-8); a settled stop no longer stands.
        w.planReview.unverifiedReason = w.planReview.halt ? `계획 검증을 확정하지 못해 사용자가 검증 없이 계속을 골랐습니다: ${w.planReview.error}`
          : "검증 횟수를 다 쓴 뒤 사용자가 검증 없이 계속을 골랐습니다.";
        const result = await this.approveExecutor(w, choice.holdId, true, true);
        if (result.ok && w.planReview.halt) { delete w.planReview.halt; await this.save(); }
        return result;
      }
      if (screenStart(w) && !choice.extra) return { ok: false, detail: "최초 시작에서 선택한 검증 담당이 적용됩니다." };
      const draft = this.earlyReviewPicker(w) && !w.heldApproval && choice.holdId === undefined && !choice.extra;
      if (!draft && (!choice.holdId || w.heldApproval?.id !== choice.holdId)) return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 다시 확인하세요." };
      if (inertRecord(w)) return { ok: false, detail: w.detail };
      await this.planReviewGate.choose(w, choice);
      await this.save();
      if (!draft && w.status === "active") await this.advance(w);
      return { ok: true, detail: draft && choice.enabled ? "검증 담당 초안을 저장했습니다. 첫 계획이 나오면 검증합니다." : w.detail };
    });
  }
  /** The executor chosen on the plugin screen; a held plan goes out once it is valid. */
  selectExecutor(
    id: string,
    choice: { provider: "codex" | "claude"; model: string; thinking: string; holdId?: number; unverified?: boolean; start?: boolean;
    review?: { enabled: boolean; provider?: "codex" | "claude"; model?: string; thinking?: string }; placement?: "worktree" | "wait" | null;
    subagents?: Record<string, { model: string; thinking: string }> },
  ) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((entry) => entry.id === id);
      if (!w) throw new Error("작업을 찾을 수 없습니다.");
      if (deliveryRecoveryWait(w)) return { ok: false, detail: DELIVERY_RECOVERY_REFUSAL };
      if (retiredParallel(w)) return { ok: false, detail: "지원이 끝난 예전 병렬개발 작업은 시작할 수 없습니다." };
      if (screenStart(w)) return { ok: false, detail: "개발 시작 화면에서 구현 담당을 선택하세요." };
      if (!capabilities(w).executorSelection) throw new Error("연합개발 작업에서만 구현 담당을 선택할 수 있습니다.");
      if (capabilities(w).firstPlanGate && choice.holdId && w.approvedHold === choice.holdId)
        return { ok: true, detail: "승인한 계획을 이미 처리했습니다." };
      if (this.firstPlan(w)) {
        const draft = structuredClone(w.selectionDraft ?? executorSelectionSchema.parse({}));
        try {
          await applySelectionBatch(draft, { provider: choice.provider, model: choice.model,
            thinking: choice.thinking || "추론 없음" }, provider => this.executorChoice.catalog(w, provider));
        } catch (error) { draft.error = error instanceof Error ? error.message : String(error); }
        if (capabilities(w).planReview && choice.start) return this.startAfterReview(w, draft, choice);
        w.selectionDraft = draft;
        if (capabilities(w).planReview && draft.stage !== "ready") w.implementationReserved = false;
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
  /** The server's judgement of what keeps '검증 통과 시 구현 시작' from being pressed now (shared/executor-picker.ts). */
  private startWait(w: Workflow) {
    return startWait({ retired: retiredParallel(w), firstPlan: this.firstPlan(w), status: w.status, detail: w.detail,
      pendingStage: w.pending?.stage ?? null, planIssue: !!w.planIssue });
  }
  private executorProvider(w: Workflow): "codex" | "claude" {
    const provider = (w.execute?.config.provider ?? (w.selection?.stage === "ready" ? w.selection.provider : w.selectionDraft?.provider) ?? "codex").split("/")[0];
    return provider === "claude" ? "claude" : "codex";
  }
  /**
   * '검증 통과 시 구현 시작' (contract 7 and later). Saves the executor, the review choice (only while no review ran), the
   * placement and the sub-agent models, reserves the start and starts at once when the held plan may already go. A review that
   * is running, passed or done is never a reason to refuse: the reservation follows it. Only `startWait` refuses.
   */
  private async startAfterReview(w: Workflow, draft: ExecutorSelection,
    choice: { holdId?: number; review?: { enabled: boolean; provider?: "codex" | "claude"; model?: string; thinking?: string };
      placement?: "worktree" | "wait" | null; subagents?: Record<string, { model: string; thinking: string }> }) {
    const wait = this.startWait(w);
    if (wait.length) return { ok: false, detail: wait.join(" · ") };
    if (draft.stage !== "ready") { await this.save(); return { ok: false, detail: draft.error || "구현 담당 선택을 확인하세요." }; }
    const hold = w.heldApproval;
    if (choice.holdId !== undefined && hold?.id !== choice.holdId)
      return { ok: false, detail: "계획이 바뀌었습니다. 현재 계획을 다시 확인하세요." };
    const reviewFree = ["off", "waiting_choice"].includes(w.planReview.stage) && w.pending?.role !== "reviewer";
    if (choice.review && reviewFree) await this.planReviewGate.choose(w, choice.review);
    if (w.reviewSelection.enabled === null || (w.reviewSelection.enabled && w.reviewSelection.stage !== "ready"))
      return { ok: false, detail: "계획 검증을 받을지와 검증할 AI를 고르세요." };
    if (w.subagents && choice.subagents) {
      const plan = w.subagents.plan;
      for (const [id, pick] of Object.entries(choice.subagents)) {
        if (plan && !plan.branches.some(branch => branch.id === id)) return { ok: false, detail: `계획에 없는 갈래 ${id}의 모델을 골랐습니다.` };
        if (!pick.model.trim()) return { ok: false, detail: `갈래 ${id}의 모델을 고르세요.` };
      }
      // The card sends its whole selection: a branch it leaves out runs with the executor's own model (REQ-69E0-04).
      const picked = { ...choice.subagents };
      if (plan && draft.provider && draft.thinking !== null) {
        try {
          await this.checkedSubagentChoices(w, plan, draft.provider, { model: draft.model, thinking: draft.thinking }, picked);
        } catch (error) {
          return { ok: false, detail: String(error) };
        }
      }
      w.subagents.choices = picked;
    }
    w.selectionDraft = draft;
    if (choice.placement !== undefined) w.reservedPlacement = choice.placement;
    w.implementationReserved = true;
    await this.save();
    if (hold && w.reviewSelection.enabled && reviewFree && w.reviewPlan) {
      // The review was chosen just now: it starts with the held plan and the reservation waits for its pass.
      if (w.status === "needs_input") w.status = "active";
      await this.save();
      await this.advance(w);
    } else if (await this.startReservedImplementation(w)) return { ok: true, detail: "승인한 계획을 구현 담당에게 전달합니다." };
    return { ok: true, detail: !hold ? (w.reviewSelection.enabled ? "계획이 나오고 검증을 통과하면 이 담당으로 바로 구현을 시작합니다." : "계획이 나오면 바로 구현을 시작합니다.")
      : w.planReview.stage === "limit" ? "검증 횟수를 다 썼습니다. '검증 1회 더' 또는 '검증 통과 없이 구현'을 고르세요."
      : "검증을 통과하면 이 담당으로 바로 구현을 시작합니다." };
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
    // Branches the user left at the default run with the executor's own model and reasoning.
    if (w.subagents?.plan) {
      try {
        w.subagents.choices = await this.checkedSubagentChoices(w, w.subagents.plan, draft.provider, { model: draft.model, thinking: draft.thinking });
      } catch (error) {
        w.implementationReserved = false;
        this.touch(w, String(error));
        await this.save();
        return { ok: false, detail: w.detail };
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
      // A plan that went on without a pass never reads as passed (design-stage3 P10).
      this.touch(w, !w.reviewSelection.enabled ? "계획 검증 끔 — 예약한 구현 담당으로 구현을 시작합니다."
        : w.planReview.outcome === "unverified_approved" || w.planReview.stage === "unverified_approved" ? "계획 검증 없이 — 예약한 구현 담당으로 구현을 시작합니다."
        : "계획 검증 통과 — 예약한 구현 담당으로 구현을 시작합니다.");
      await this.save();
    }
    return { ok: true, detail: "승인한 계획을 구현 담당에게 전달합니다." };
  }
  private async startReservedImplementation(w: Workflow): Promise<boolean> {
    if (inertRecord(w) || !capabilities(w).planReview || !this.firstPlan(w) || !w.implementationReserved || !w.heldApproval ||
        !(w.reviewSelection.enabled === false && w.planReview.stage === "off" ||
          w.reviewSelection.enabled === true && w.planReview.stage === "passed" && w.planReview.hash === w.heldApproval.decisionHash ||
          // A skipped review (design-stage3 B-4) goes through the existing unverified approval of the same held plan.
          reviewNeverStalls(w) && w.reviewSelection.enabled === true && w.planReview.stage === "unverified_approved" &&
            !!w.planReview.skipped && w.planReview.hash === w.heldApproval.decisionHash) ||
        w.selectionDraft?.stage !== "ready" || w.pending) return false;
    return (await this.approveExecutor(w, w.heldApproval.id, false, true)).ok;
  }
  cancelImplementationReservation(id: string) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(w => w.id === id);
      if (!w || !capabilities(w).planReview || !this.firstPlan(w)) return { ok: false, detail: "구현 시작 예약을 취소할 수 없습니다." };
      if (screenStart(w)) return { ok: false, detail: "최초 개발 시작에 연결된 예약입니다." };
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
    delete w.pushApprovalRequested;
    if (w.pushReplies) w.pushReplies.sent = [];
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
  private needsFinalDevelopmentReview(w: Workflow) {
    return screenStart(w) && w.mode === "undecided" || contract11(w) && w.mode === "federated" &&
      (w.delegatedExecution?.phase !== "verifying" || !w.delegatedExecution.evidenceRefs.length);
  }
  /** Why targets reported before the final review cannot be kept; empty when they are kept with a warning. */
  private earlyTargetRefusal(w: Workflow, finalReview: boolean) {
    if (finalReview && w.delegatedExecution?.reviewIssue) return w.delegatedExecution.reviewIssue;
    if (w.mode === "undecided") return UNDECIDED_TARGETS;
    if (w.delegatedExecution?.riskLevel === "high") return HIGH_RISK_TARGETS;
    return "";
  }
  /** A structured request may open the approval wait unless the push already ran, runs or is unconfirmed. */
  private approvalOpen(w: Workflow) {
    if (w.progress === "pushed" || w.pushReceipt?.key === pushReviewKey(w.pushTargets)) return false;
    return !w.managedPush || w.managedPush.state === "prepared" || w.managedPush.state === "failed";
  }
  /** Keeps reasons for the reporting conversation; a reason already noted in this push phase is not kept again. */
  private queuePushReply(w: Workflow, agentId: string, reasons: string[]) {
    const sent = w.pushReplies?.sent ?? [];
    const fresh = [...new Set(reasons.map(reason => reason.trim()))].filter(reason => reason && !sent.includes(reason));
    if (!fresh.length) return;
    const queued = w.pushReplies?.queued;
    const kept = queued?.agentId === agentId ? queued.reasons.filter(reason => !fresh.includes(reason)) : [];
    w.pushReplies = { sent, queued: { agentId, reasons: [...kept, ...fresh].slice(-8) } };
  }
  /**
   * Reads the kept reasons for one line at the end of the host's next ordinary message to their reporter, without taking
   * them: settlePushNote records them once the message went out. The host never sends a message for them alone: such a
   * turn would be read as an answer, revive a finished task or break the writer release.
   */
  private pushNote(w: Workflow, agentId: string) {
    const replies = w.pushReplies, queued = replies?.queued;
    if (!replies || queued?.agentId !== agentId) return { reasons: [] as string[], text: "" };
    const reasons = queued.reasons.filter(reason => !replies.sent.includes(reason));
    return { reasons, text: reasons.length ? `\n\n참고(푸시 대상): ${reasons.join(" / ")}` : "" };
  }
  /**
   * After a successful send: the noted reasons leave the queue for this push phase's noted list. A failed or stopped send
   * leaves them queued for the next message; a restart before the following save may note them once more, never lose them.
   */
  private settlePushNote(w: Workflow, agentId: string, reasons: string[]) {
    const replies = w.pushReplies;
    if (!replies || !reasons.length) return;
    replies.sent = [...replies.sent.filter(reason => !reasons.includes(reason)), ...reasons].slice(-30);
    const queued = replies.queued;
    if (queued?.agentId !== agentId) return;
    const left = queued.reasons.filter(reason => !reasons.includes(reason));
    replies.queued = left.length ? { agentId, reasons: left } : null;
  }
  /**
   * A wait opened by a structured report does not stay beside the automatic step that follows it: the targets stay stored
   * and a later stop can ask again. A wait from the final review or approval wording is left as it is.
   */
  private lowerRequestedApproval(w: Workflow) {
    const progress = w.pushApprovalRequested;
    if (!progress) return;
    delete w.pushApprovalRequested;
    if (!w.pushApprovalPending) return;
    w.pushApprovalPending = false;
    if (w.progress === "done") w.progress = progress;
    w.artifactNotice = w.artifactNotice.startsWith(UNVERIFIED_TARGET_MARK) ? UNVERIFIED_TARGET_NOTICE : REQUESTED_TARGETS_KEPT;
  }

  private async verifiedDevelopmentTargets(w: Workflow, targets: PushTarget[]) {
    if (directsChildren(w)) {
      if (!targets.length) return false;
      const cwd = await resolvedFolder(workFolder(w));
      const expected = w.delegatedExecution?.implementationCommit;
      const snapshot = await this.probe?.snapshot(cwd).catch(() => null);
      if (!expected || !snapshot || snapshot.head !== expected || snapshot.incomplete || snapshot.dirty.length) return false;
      const checkedRoots = await Promise.all(w.verification.filter(item => item.state === "matched" && item.commit === expected)
        .map(item => resolvedFolder(item.cwd)));
      if (!checkedRoots.includes(cwd)) return false;
      for (const target of targets) {
        if (await resolvedFolder(path.resolve(w.cwd, target.repository)) !== cwd || target.commit !== expected) return false;
      }
    }
    if (!targets.length) return true;
    const repository = async (directory: string) => {
      const root = await this.probe?.repository?.(directory).catch(() => null);
      return root ? resolvedFolder(root) : null;
    };
    const records = await Promise.all(w.verification.filter(item => item.state === "matched")
      .map(async item => ({ commit: item.commit, root: await repository(item.cwd) })));
    for (const target of targets) {
      const root = await repository(path.resolve(w.cwd, target.repository));
      const commit = target.snapshot?.developmentCommit ?? target.publicIntegration?.developmentCommit ?? target.commit;
      if (!root || !records.some(item => item.root === root && item.commit === commit)) return false;
    }
    return true;
  }

  private developmentReviewGuide(w: Workflow) {
    const condition = directsChildren(w) ? "자체 점검" :
      w.execute?.config.provider === w.plan?.config.provider ? "단일 모델" : "교차 모델";
    return [
      "검토한 커밋은 재커밋·amend하지 마세요. git rev-parse HEAD와 git status --porcelain을 확인하고, 실제 검사 로그와 존재하는 verdict.md를 읽으세요. 로그가 없으면 원래 검사를 실행해 실제 출력과 종료 코드를 남기세요.",
      "푸시 승인 요청은 input 상태 블록에 verification, pushTargets, verdict를 함께 넣으세요. checks는 요약입니다. cwd는 검사한 저장소 루트, logPath는 그 cwd 기준의 실제 로그 상대 경로입니다. verification.commit과 pushTargets.commit은 검증한 동일한 전체 해시입니다.",
      `필드 예시(꺾쇠를 실제 값으로 바꾸세요): {"verification":[{"command":"<실행한 검사>","cwd":"<저장소 루트>","commit":"<전체 해시>","exitCode":0,"logPath":"<로그 상대 경로>","criterion":"<검사한 조건>"}],"pushTargets":[{"repository":"<저장소 루트>","remote":"<원격>","branch":"<브랜치>","commit":"<전체 해시>"}],"verdict":{"path":"<실제 verdict.md>","judgement":"완료","condition":"${condition}"}}`,
      "호스트가 증거와 대상을 대조한 뒤 사용자에게 푸시 승인을 표시합니다. 검사 실패나 실제 사용자 결정이 필요하면 해당 이유로 input을 제출하세요.",
    ].join("\n");
  }

  private finalPushRequest(d: Decision, text: string) {
    if (d.status !== "input") return false;
    if (/\/push\b|푸시\s*대상\s*확인/.test(d.next) || pushPending(d.next)) return true;
    if (/[?？]/.test(d.next)) return false;
    return pushPending(text);
  }

  private repairFinalApproval(w: Workflow, reason: string) {
    const final = w.delegatedExecution!;
    w.pushApprovalPending = false;
    w.asker = null;
    w.artifactNotice = reason;
    if (directsChildren(w) && final.riskLevel === "high" || w.verification.some(item => item.state === "failed") ||
        (final.reviewRepairs ?? 0) >= 2) {
      w.status = "needs_input";
      this.touch(w, "최종 검증 중단 · " + reason);
    } else {
      final.reviewRepairs = (final.reviewRepairs ?? 0) + 1;
      w.status = "active";
      this.queue(w, "plan", reason + "\n" + this.developmentReviewGuide(w), "review");
      this.touch(w, `계획 담당에게 최종 검증 기록 정정을 요청했습니다 (${final.reviewRepairs}/2). ${reason}`);
    }
  }

  private async finalReviewProblem(w: Workflow, d: Decision, targets: PushTarget[]) {
    const current = directsChildren(w);
    if (current && w.delegatedExecution?.riskLevel === "high") return "고위험 구현의 독립 최종 검증이 필요합니다.";
    if (!d.verification?.length) return "상태 블록에 구조화된 verification 검사 기록이 없습니다.";
    const issue = w.verification.find(item => item.state !== "matched");
    if (issue) return issue.detail;
    if (current && (!d.pushTargets?.length || !targets.length)) return "상태 블록에 검증할 pushTargets가 없습니다.";
    if (current && d.verdict?.condition !== "자체 점검") return "현재 대화의 최종 점검을 verdict.condition에 자체 점검으로 기록하세요.";
    const verdict = await verdictProblem(w.cwd, d.verdict);
    if (verdict) return verdict;
    if (current) {
      if (!w.subagents || !w.delegatedExecution || !["low", "medium"].includes(w.delegatedExecution.riskLevel ?? "") ||
          !w.delegatedExecution.assignments.length || w.delegatedExecution.assignments.some(a => !a.childId))
        return "확인된 자식 배정과 계획 위험도 기록이 필요합니다.";
      const problems = await this.checkDelegatedChildren(w, subagentRuns(w.subagents), true);
      if (problems.length) return problems.join(" ");
    }
    return await this.verifiedDevelopmentTargets(w, targets) ? "" : "검사한 커밋·저장소와 푸시 대상이 일치하지 않습니다.";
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
    const development = w.contract === 11 && w.mode === "federated";
    const replies: string[] = [];
    const finalReview = development && w.phase === "review" && w.delegatedExecution?.phase === "verifying" &&
      w.plan?.id === agentId && !!w.lastResult && !!decision && (decision.status === "complete" ||
        decision.status === "input" && (!!decision.verification?.length || this.finalPushRequest(decision, text)));
    if (finalReview)
      w.verification = await Promise.all(
        (decision?.verification ?? []).map((item) => inspectVerification(this.probe, w.cwd, item)),
      );
    if (development && w.delegatedExecution) {
      if (evidence?.changed || progress === "active" || progress === "plan" || finalReview)
        w.delegatedExecution.evidenceRefs = [];
      const targets = decision?.pushTargets ?? prose.pushTargets;
      if (finalReview && decision) {
        const issue = await this.finalReviewProblem(w, decision, targets ?? w.pushTargets);
        w.delegatedExecution.reviewIssue = issue;
        if (issue) {
          w.pushApprovalPending = false;
          w.pushTargets = [];
        } else {
          w.delegatedExecution.evidenceRefs = [turnKey];
        }
      }
      else if (targets?.length && w.delegatedExecution.evidenceRefs.length &&
          !await this.verifiedDevelopmentTargets(w, targets)) {
        w.delegatedExecution.evidenceRefs = [];
        w.pushTargets = [];
        this.invalidatePush(w, "active");
        replies.push(UNVERIFIED_AFTER_REVIEW);
      }
    }
    const reported = !!(decision?.pushTargets ?? prose.pushTargets);
    const needsReview = this.needsFinalDevelopmentReview(w);
    // Valid targets are kept at any stage; only a failed final review, high risk and an undecided mode still refuse them.
    const refusal = needsReview ? this.earlyTargetRefusal(w, finalReview) : "";
    if (!refusal) {
      await this.captureTargets(w, prose, decision, evidence, readOnlyReview, replies);
      const accepted = reported && !w.invalidTargets && w.pushTargets.length > 0;
      // A structured report waiting for the user is an approval request whatever its wording.
      // 병렬개발 has no reviewer between its result and the user, so a result with targets asks for approval too.
      // Contract 12 단독개발: valid targets in the turn's last response ask for approval whatever the wording, unless the
      // turn changed files after that response (the user's approval stays the gate).
      const soloRequest = startMethod(w) === "solo" && !evidence?.changedAfterReport;
      const requested = accepted && (soloRequest || !!decision?.pushTargets?.length &&
        (decision.status === "input" || decision.status === "complete" || selfBuilds(w) && decision.status === "result")) &&
        this.approvalOpen(w);
      const prior = w.progress === "plan" ? "plan" : "active";
      await this.capturePushEvidence(
        w, evidence ?? { report: text, changed: false, pushes: [] },
        reported, agentId, turnKey, progress, requested,
      );
      // Only a wait the structured report alone opened gives way to a later automatic step (lowerRequestedApproval).
      if (requested && w.pushApprovalPending && !finalReview && !pushPending(evidence?.report ?? text)) w.pushApprovalRequested = prior;
      if (needsReview && accepted)
        w.artifactNotice = UNVERIFIED_TARGET_NOTICE + (w.pushApprovalPending ? " 푸시 승인 또는 실행을 기다립니다." : "");
    } else {
      // Repository scopes still pass through the ordinary path validation during implementation.
      await this.captureTargets(w, { ...prose, pushTargets: undefined }, decision && { ...decision, pushTargets: undefined }, evidence);
      if (finalReview && w.delegatedExecution?.reviewIssue)
        w.artifactNotice = w.delegatedExecution.reviewIssue;
      else if (pushPending(evidence?.report ?? text) || decision?.pushTargets?.length)
        w.artifactNotice = UNVERIFIED_PUSH_NOTICE;
      // A final review correction and the high-risk review instruction already carry the reason to the planner; noting it
      // again on the host's next message would only repeat it.
      const carried = finalReview && !!w.delegatedExecution?.reviewIssue ||
        refusal === HIGH_RISK_TARGETS && w.delegatedExecution?.phase === "verifying";
      if (!carried && reported && (decision?.pushTargets ?? prose.pushTargets)?.length) replies.push(refusal);
    }
    this.queuePushReply(w, agentId, replies);
    if (!development && decision?.verification)
      w.verification = await Promise.all(decision.verification.map(item => inspectVerification(this.probe, w.cwd, item)));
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
    if (directsChildren(w) && w.delegatedExecution?.riskLevel === "high" && verdict.judgement === "완료") {
      w.verdict = { ...verdict, condition: "자체 점검", judgement: "부분 완료", recordedAt: new Date().toISOString() };
      w.verdictIssue = "고위험 구현의 독립 최종 검증이 필요합니다.";
      return;
    }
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
  private awaitPushApproval(w: Workflow, agentId: string, progress: Workflow["progress"] | null) {
    // Repeated approval wording for the existing preview must not discard it.
    if (w.managedPush?.state !== "prepared") this.newPushPhase(w);
    this.invalidatePush(w);
    w.progress = progress === "active" || progress === "plan" ? progress : "done";
    w.pushApprovalPending = true;
    delete w.pushApprovalRequested;
    this.pushReporters.set(w.id, agentId);
    w.artifactNotice =
      "푸시 승인 또는 실행을 기다립니다. 다른 작업의 원격 반영으로 완료 처리하지 않습니다.";
  }
  private async capturePushEvidence(
    w: Workflow,
    evidence: TurnEvidence,
    reported: boolean,
    agentId: string,
    turnKey: string,
    progress: Workflow["progress"] | null,
    requested = false,
  ) {
    // A structured request opens the wait too, unless this turn ran its own push or reported it as done.
    if (pushPending(evidence.report) || requested && !evidence.pushes.length && progress !== "pushed") {
      this.awaitPushApproval(w, agentId, progress);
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
    replies?: string[],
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
        const held = w.pushTargets.length;
        this.assignRepositories(w, roots, preservePush);
        if (held && !w.pushTargets.length && !next?.length) replies?.push(w.artifactNotice);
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
      if (prose.invalidTargets || (decision?.pushTargets ?? prose.pushTargets)) replies?.push(w.artifactNotice);
    }
  }
  private async retiredPreview(w: Workflow) {
    if (!w.plan || w.pending || w.inbox || w.held || w.status !== "needs_input" || w.asker !== "plan" ||
        w.progress !== "done" || w.phase !== "review" || !w.pushApprovalPending || w.pushTargets.length !== 1 ||
        this.resultDeliveries.has(w.id) || this.compacting.has(w.plan.id) || this.planReviewGate.followUpActive(w)) return false;
    const last = (await this.resultJournal.history(w.id)).at(-1)?.workflow.retirement;
    return !!last && typeof last === "object" && unknownData(last, "planId") === w.plan.id && unknownData(last, "epoch") === w.pushEpoch &&
      canonicalDecision(unknownData(last, "target")) === canonicalDecision(w.pushTargets[0]);
  }

  retireImplementation(value: RetirementInput) {
    return this.serial(async () => {
      const input = retireImplementationInput.parse(value);
      await authorizeRetirement(this.policy.file, input);
      const db = await this.db(), index = db.workflows.findIndex(w => w.id === input.id);
      const original = db.workflows[index], originalDelivery = this.resultDeliveries.get(input.id);
      if (!original || inertRecord(original)) throw new Error("복구할 구현 작업을 찾을 수 없습니다.");
      const requestHash = createHash("sha256").update(canonicalDecision(input)).digest("hex");
      const detail = "운영자 복구로 구현 인계를 종료했습니다. 미답 질문은 답변 없이 이력에 보존했습니다. 검증된 커밋의 푸시 대상 확인을 기다립니다.";
      if (!originalDelivery) {
        const last = (await this.resultJournal.history(input.id)).at(-1);
        if (!original.pending && !original.inbox && last?.deliveryId === input.deliveryId && last.workflow.retirement &&
            typeof last.workflow.retirement === "object" && unknownData(last.workflow.retirement, "requestHash") === requestHash &&
            canonicalDecision(original.pushTargets) === canonicalDecision([input.target]))
          return { ok: true as const, detail };
        throw new Error("지정한 보호 인계가 현재 작업에 없습니다.");
      }
      const questions = capturedImplementation(original, originalDelivery, input);
      const w = structuredClone(original), delivery = structuredClone(originalDelivery);
      expireReviewedFollowUp(w, input.followUp);
      if (db.childWriteDeliveries?.[input.id] || await this.busyWriter(original)) throw new Error("실행 또는 검토 중인 작업이 있습니다.");
      const verification = await verifyRetirement(original, this.probe, input);
      for (const member of [original.execute, original.reviewer, original.plan]) {
        if (!member) continue;
        const snap = await this.port.inspect(member.id);
        const reviewing = member.id === original.plan?.id && snap?.status === "running";
        const idle = snap && ["idle", "closed"].includes(snap.status) && snap.activeTurn === false;
        if (!snap || member.compaction || this.compacting.has(member.id) || snap.archived || snap.permission ||
            snap.questions?.length || (!idle && !reviewing))
          throw new Error("담당자의 대화·권한·실행 상태가 복구 조건과 다릅니다.");
      }
      await authorizeRetirement(this.policy.file, input);
      for (const q of questions) {
        if (!this.coordinationEvent(w, delivery, { kind: "host" }, {
          kind: "cancel", workflowId: q.workflowId, instructionId: q.instructionId, approvalId: q.approvalId,
          itemId: q.itemId, eventId: `retire-${requestHash}-${questions.indexOf(q)}`,
        })) throw new Error("미답 질문이 현재 구현 인계에 속하지 않습니다.");
      }
      if (hasPendingCoordination(delivery.coordination)) throw new Error("미결 조정 항목이 남아 있습니다.");
      this.newPushPhase(w);
      this.invalidatePush(w);
      w.pushEpoch++;
      w.pushTargets = [input.target];
      w.verification = verification;
      w.verdict = { ...input.verdict, recordedAt: new Date(this.now()).toISOString() };
      w.pushApprovalPending = true;
      w.phase = "review"; w.status = "needs_input"; w.asker = "plan";
      w.pending = null; w.inbox = null; w.recoveryCheck = null;
      w.execute!.lastTurnKey = input.turnKey;
      if (!w.processed.includes(input.turnKey)) this.seen(w, input.turnKey);
      this.touch(w, detail);
      const retirement = { requestHash, target: input.target, planId: w.plan!.id, epoch: w.pushEpoch,
        retiredAt: w.verdict.recordedAt, previousPending: original.pending, previousInbox: original.inbox,
        previousTarget: input.expectedTarget, previousVerification: original.verification, previousVerdict: original.verdict,
        previousResult: original.lastResult, previousFollowUp: original.followUp, previousCoordination: originalDelivery.coordination };
      delete delivery.continuedQuestions;
      delete delivery.coordinationRepairRequested;
      delivery.ended = true;
      // Stage history first. The atomic state write releases the old pointer and installs the new target together.
      this.retirementArchives.set(w.id, { id: w.id, retirement });
      db.workflows[index] = w;
      this.resultDeliveries.set(w.id, delivery);
      try {
        await this.save();
      } catch (error) {
        if (this.resultDeliveries.get(w.id) === delivery) {
          db.workflows[index] = original;
          this.resultDeliveries.set(w.id, originalDelivery);
        }
        throw error;
      } finally { this.retirementArchives.delete(w.id); }
      return { ok: true as const, detail };
    });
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
    for (const id of this.archivedMembers.keys())
      if (!db.workflows.some(w => w.id === id)) this.archivedMembers.delete(id);
    const refusals = new Map(db.workflows.map(w => [w.id, this.resumeRefusal(db, w)] as const));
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
        ...(screenStart(w) ? { startScope: w.goal, startSelection: w.startSelection ?? null } : {}),
        ...(w.contract === 12 ? { startChoice: w.startChoice ?? null, ...(w.scopeWarning ? { scopeWarning: w.scopeWarning } : {}) } : {}),
        selection: this.firstPlan(w) ? w.selectionDraft ?? w.selection : w.selection,
        retired: retiredParallel(w),
        coordination: this.coordinationItems(w.id),
        coordinationCardPending: this.coordinationCardKeys(w.id),
        coordinationCardFailed: this.coordinationCardKeys(w.id, true),
        subagents: w.subagents ? { plan: w.subagents.plan, choices: w.subagents.choices, runs: subagentRuns(w.subagents), issue: w.subagents.issue } : null,
        startWait: this.startWait(w),
        brainstorm: w.brainstorm,
        firstPlan: this.firstPlan(w),
        heldApproval: w.heldApproval,
        implementationReserved: w.implementationReserved,
        reservedPlacement: w.reservedPlacement,
        reviewSelection: w.reviewSelection, planReview: w.planReview, reviewerAgentId: w.reviewer?.id ?? null,
        ...(w.contract >= 9 ? { followUp: followUpView(w.followUp, { status: w.status, reviewEnabled: w.reviewSelection.enabled === true }) } : {}),
        ...(w.recoveryDiagnostics ? { recoveryDiagnostics: structuredClone(w.recoveryDiagnostics) } : {}),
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
        plannerAgent: (automates(w) || screenStart(w)) && w.contract >= 3 && w.plan ? configChoice(w.plan.config) : null,
        automatic: automates(w),
        verdict: verdictView(w),
        generalTransition: w.generalTransition,
        // A protected delivery is never resent by '전달 확인 후 다시 보내기'; its stop shows the result wait exits instead.
        deliveryUnconfirmed: w.pending?.stage === "sending" && w.status !== "active" && !this.resultDeliveries.has(w.id) && !this.pendingResultDelivery(w),
        quotaWaiting: !!w.quotaPause && (w.status === "paused" || w.status === "error"),
        ...(refusals.get(w.id) ? { resumeRefusal: refusals.get(w.id) } : {}),
        ...this.stage3View(w),
        updatedAt: w.updatedAt,
        progress: w.progress,
        ...(w.pushApprovalPending ? { pushApprovalPending: true } : {}),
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
  /** design-stage3 E-6: the stopped flows' exits, from the stored state and this process's records only (no conversation is read). */
  private stage3View(w: Workflow) {
    const gaps = w.reviewGaps?.map(g => g.text) ?? [];
    const resultWait = resultWaitStopped(w.recoveryCheck)
      ? { reason: new RegExp(`^${RESULT_WAIT} \\((.*)\\)$`, "s").exec(w.recoveryCheck!.reason)?.[1] ?? "", duplicate: this.recovery.pendingDuplicate(w) }
      : null;
    return {
      ...(gaps.length ? { reviewGaps: gaps } : {}),
      ...(resultWait ? { resultWait } : {}),
      ...(this.resultDeliveries.get(w.id)?.coordinationRepairRequested ? { executorQuestion: true } : {}),
      ...(contract11(w) && w.delegatedExecution?.phase === "blocked" ? { delegatedBlocked: true } : {}),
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
      if (screenStart({ contract })) mode = "undecided";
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
        ...(contract >= 8 ? { singlePlan: null } : {}),
        contract: mode === "general" && contract < 3 ? 1 : contract,
        completeRepairs: 0,
        verdict: null,
        verdictIssue: "",
        projectId: snapshot.projectId,
        cwd: snapshot.cwd,
        title: stripTitleDecor(snapshot.title),
        goal: screenStart({ contract }) ? firstPrompt : "",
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
      if (role === "execute" && (this.pendingResultDelivery(w) || this.resultDeliveries.has(w.id))) return;
      if (w.pending) {
        if (w.pending.stage === "queued" || w.pending.role !== role || this.recovery.pendingDuplicate(w)) return;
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
  /** Accepts only identity from the lifecycle event; the port supplies its exact body and evidence. */
  deliveryEnded(agentId: string, ended?: DeliveryQuery["ended"], failure?: DeliveryFailure) {
    return this.serial(async () => {
      if (this.stopped || !this.port.readDeliveryTurn) return false;
      const w = (await this.db()).workflows.find(row => row.execute?.id === agentId || row.reviewer?.id === agentId);
      if (!w || inertRecord(w)) return false;
      if (w.reviewer?.id === agentId) {
        if (!(await this.planReviewGate.followUpDeliveryEnded(w, agentId, ended, failure))) return false;
        await this.planReviewGate.followUpStep(w);
        if (w.status === "active") await this.advance(w);
        await this.save();
        return true;
      }
      return this.handleDeliveryEnded(w, ended, failure);
    });
  }
  private async handleDeliveryEnded(w: Workflow, ended?: DeliveryQuery["ended"], failure?: DeliveryFailure) {
    const delivery = this.resultDeliveries.get(w.id) ?? await this.protectPendingResult(w);
    if (!delivery) return w.mode === "federated" && w.phase === "review" && !!w.lastResult;
    if (ended && !delivery.endings.some(observed => observed.turnId === ended.turnId && observed.outcome === ended.outcome)) {
      delivery.endings = [...delivery.endings, { ...ended, failure }].slice(-8);
      await this.save();
    }
    await this.readPendingResult(w, delivery, ended);
    await this.save();
    await this.publishCoordination(w, delivery, "ended");
    await this.advance(w);
    return true;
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
    ending?: DeliveryQuery["ended"],
  ) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(
        (candidate) => memberRole(candidate, agentId) !== null,
      );
      if (!w || inertRecord(w)) return;
      // Internal callers without a provider lifecycle identity still require the exact port read.
      if (this.port.readDeliveryTurn && w.execute?.id === agentId && await this.handleDeliveryEnded(w)) return;
      // Pausing removes the automatic check, but an exact late hook still belongs to the duplicate delivery.
      const duplicatePending = w.pending;
      if (duplicatePending && w[duplicatePending.role]?.id === agentId && this.recovery.pendingDuplicate(w) &&
          (messageIds?.includes(duplicatePending.id) || duplicatePending.deliveryHash &&
            createHash("sha256").update(request).digest("hex") === duplicatePending.deliveryHash)) return;
      const forwarding = this.resultDeliveries.get(w.id);
      if (forwarding?.phase === "forwarding" && w.plan?.id === agentId) {
        const pending = w.pending;
        if (!pending || pending.id !== forwarding.reviewDeliveryId || pending.stage === "queued") return;
        if (pending.stage === "sending") {
          if (!(await this.confirmDelivery(pending, w.plan, { workflow: w, delivery: forwarding }))) return;
        } else await this.releaseResultDelivery(w, forwarding);
      }
      if (failed === null && w.plan?.id === agentId && !w.processed.includes(key)) {
        const coordination = this.sideDecision(w, "plan", text)?.coordination;
        if (coordination?.kind === "register" && coordination.submit.payload.kind !== "question") {
          const result = this.registerCoordination(w, agentId, coordination.submit);
          this.seen(w, key);
          if (!result.ok) this.touch(w, result.detail);
          await this.save();
          if (result.ok) this.scheduleCoordination(w);
          return;
        }
      }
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
      if (memberRole(w, agentId) === "reviewer" && (w.planReview.stage === "done" || reviewNeverStalls(w) && ["unverified_approved", "off"].includes(w.planReview.stage))) return;
      if (w.processed.includes(key) || w.inbox?.key === key || w.planIssue?.response.key === key) return;
      if (!screenStart(w) && capabilities(w).brainstorm && requestsBrainstorm(userText(request || goal))) await this.startBrainstorm(w);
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
      if (memberRole(w, agentId) !== "reviewer" && !foreignReview && !this.recovery.candidate(w))
        await this.recordTurnEvidence(w, text, failed, evidence, agentId, key);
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
      if (!w.goal && w.plan?.id === agentId && (w.brainstorm || screenStart(w) && w.mode === "undecided") && goal.trim()) w.goal = screenStart(w) ? goal : goal.slice(0, 32000);
      if (screenStart(w) && w.brainstorm && w.mode === "undecided" && w.plan?.id === agentId &&
          workflowRequestedLabel(w, userText(request || goal)) === "개발 안 함")
        await this.choosePlanningMode(w, "개발 안 함");
      if (w.contract >= 8 && !screenStart(w) && w.mode === "undecided" && w.plan?.id === agentId) {
        const label = workflowRequestedLabel(w, userText(request || goal));
        if (label) await this.choosePlanningMode(w, label);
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
        (screenStart(w) || !workflowRequestedMode(w, userText(request || goal)))
      ) {
        w.modePickerPosted = true;
        const advice = screenStart(w) && !failed && !canceled ? readAdvice(text) : [];
        void this.port.modePicker?.(agentId, w.id, ...(advice.length ? [advice] : [])).catch(() => {});
      }
      if (w.contract >= 6 && !screenStart(w) && w.mode === "undecided") {
        const requested = workflowRequestedMode(w, userText(request || goal));
        if (requested && w.singlePlan) await this.choosePlanningMode(w, requested === "general" ? "일반개발" : "연합개발");
        else if (requested && await this.allowMode(w, requested)) { w.mode = requested; await this.rememberProject(w); }
      }
      await this.warnBrainstormChanges(w);
      if (!screenStart(w) && this.firstPlan(w) && w.plan?.id === agentId && !w.selectionDraft?.explicitRead) {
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
      if (!screenStart(w) && capabilities(w).current && w.mode === "undecided") {
        const requested = workflowRequestedMode(w, userText(request || goal));
        if (requested && await this.allowMode(w, requested)) w.mode = requested;
      }
      if (!screenStart(w) && capabilities(w).executorSelection && !this.firstPlan(w) && w.plan?.id === agentId && !w.selection!.explicitRead) {
        w.selection!.explicitRead = true;
        const explicit = explicitSelection(userText(goal || request));
        if (Object.keys(explicit).length) {
          await this.executorChoice.acceptSelection(w, "explicit", explicit, undefined, true);
        }
      }
      if (!screenStart(w) && capabilities(w).executorSelection && !inertRecord(w) && w.plan?.id === agentId &&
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
      if (await this.chatResume(w, turn, request, messageIds)) {
        if (w.inbox?.key !== key && !w.processed.includes(key)) this.seen(w, key);
        await this.save();
      } else if (!(await this.admitRecoveryTurn(w, turn, request, messageIds, evidence, ending))) {
        await this.admitTurn(w, turn, request, goal, evidence, messageIds);
      }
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
    const duplicatePending = w.pending?.role === role && this.recovery.pendingDuplicate(w);
    let mine =
      !duplicatePending &&
      !!w.pending &&
      w.pending.stage !== "queued" &&
      w.pending.role === role &&
      this.carries(w, w.pending, request, messageIds);
    // A lifecycle event may omit the delivered message, as when the user steered a long turn
    // or a compaction cut it from view. Only this exact completed response, read from the same
    // member's history, can establish that it ends the delivered instruction's turn.
    if (!mine && !duplicatePending && w.pending?.role === role && w.pending.stage === "sent" && failed === null &&
        this.sideDecision(w, role, text))
      mine = await this.received(w, turn, w.pending.id);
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
    const resumed = w.status === "needs_input";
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
    messageIds?: readonly string[],
  ): Promise<boolean> {
    const mode = capabilities(w);
    if (!(mode.automatic || mode.standalone) || w.status === "completed" ||
        (!this.recovery.candidate(w) && !["paused", "error", "needs_input"].includes(w.status)) ||
        turn.failed !== null || turn.canceled || !requestsWorkflowResume(userText(request))) return false;
    const pending = w.pending, channel = w.followUp?.pending;
    const ids = [pending?.id, pending?.sourcePendingId, channel?.id, channel?.sourcePendingId];
    if (request.startsWith("작업 ID:") || request.startsWith("역할:") ||
        request === pending?.prompt || request === channel?.prompt ||
        messageIds?.some(id => ids.includes(id)) ||
        [pending?.deliveryHash, channel?.deliveryHash].includes(createHash("sha256").update(request).digest("hex"))) return false;
    // The public user_message timeline does not prove that its origin was a person.
    // Text can request a due exact read, but cannot grant the permissions of the control screen.
    if (this.recovery.candidate(w)?.member.id === turn.agentId) await this.reconcileDelivery(w, "request");
    return true;
  }

  private async admitRecoveryTurn(w: Workflow, turn: Inbox, request: string, messageIds?: readonly string[],
    evidence?: TurnEvidence, ending?: DeliveryQuery["ended"]) {
    const item = this.recovery.candidate(w);
    if (!item) return false;
    if (turn.agentId !== item.member.id) {
      // A planner can preserve a revised plan beside an uncertain executor delivery.
      return !(w.plan?.id === turn.agentId && turn.failed === null && this.sideDecision(w, "plan", turn.text)?.status === "plan");
    }
    if (!turn.turnId || !ending || ending.turnId !== turn.turnId) return true;
    const direct = messageIds?.includes(item.deliveryId);
    const fingerprint = item.pending.id === item.deliveryId && item.pending.deliveryHash &&
      createHash("sha256").update(request).digest("hex") === item.pending.deliveryHash;
    if (!direct && !fingerprint) return true;
    const receiptId = direct ? item.deliveryId : messageIds?.[0];
    if (!receiptId || this.recovery.hasDuplicate(w, item.diagnosticKey)) return true;
    if (ending.outcome === "failed" && turn.failed !== null && !turn.canceled) {
      if (w.inbox?.failureTurnId !== ending.turnId) {
        w.inbox = { ...turn, failureTurnId: ending.turnId, answers: false };
        await this.save();
      }
      return true;
    }
    if (ending.outcome !== "completed" || turn.failed !== null || turn.canceled || !turn.text.trim()) return true;
    await this.applyRecovery(w, item, { kind: "recover", deliveryId: item.deliveryId, settled: {
      kind: "settled", receiptId, turnId: turn.turnId, outcome: "completed",
      history: { key: turn.key, text: turn.text, failed: null, messageIds: [...messageIds!], request, evidence,
        turnId: turn.turnId, compacted: turn.compacted },
    } });
    await this.advance(w);
    return true;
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
    if (screenStart(w)) return false;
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
    this.retrySubagentReturn(w);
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
    if (screenStart(w)) return;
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
    if (this.needsFinalDevelopmentReview(w)) {
      const progress = parseProgress(report);
      return progress === "active" || progress === "plan" ? progress : null;
    }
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
      if (this.needsFinalDevelopmentReview(w) && progress !== "active" && progress !== "plan")
        throw new Error("최초 계획 담당의 최종 검증 기록이 필요합니다.");
      if (contract11(w) && w.mode === "federated" && targets && !await this.verifiedDevelopmentTargets(w, targets))
        throw new Error("최종 검증을 마친 변경본에 해당하는 푸시 대상이 필요합니다.");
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
      if (w && !screenStart(w) && capabilities(w).current && w.mode === "undecided" && w.plan?.id === agentId) {
        const history = await this.port.history(agentId).catch(() => null);
        const requested = workflowRequestedMode(w, history?.goal ?? "");
        if (requested && w.singlePlan) await this.choosePlanningMode(w, requested === "general" ? "일반개발" : "연합개발");
        else if (requested && await this.allowMode(w, requested)) { w.mode = requested; await this.rememberProject(w); }
      }
      const questionId = request.id.replace(/^permission-/, "");
      if (w && !screenStart(w) && capabilities(w).executorSelection && !this.firstPlan(w) && w.plan?.id === agentId && request.kind === "question") {
        this.executorChoice.rememberSelectionQuestion(w, questionId, request.input);
        await this.save();
      } else await this.generalMode.rememberGeneralQuestion(w, agentId, request, db.settings);
      if (w && !screenStart(w) && w.plan?.id === agentId && request.kind === "question") {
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
  /**
   * Contract 8 and later: the mode question and the brainstorm's last question. 병렬개발 is a federated task whose
   * executor must run each branch of the approved plan with a sub-agent (contract 10); it has no runtime of its own.
   */
  private async choosePlanningMode(w: Workflow, label: string, review?: boolean) {
    if (w.contract < 8 || w.mode !== "undecided" || !w.plan) return false;
    if (!modeLabels(w).includes(label)) return false;
    if (label === "브레인스토밍") await this.startBrainstorm(w);
    else if (label === "개발 안 함") {
      this.touch(w, "개발하지 않고 논의로 마쳤습니다.");
    } else {
      const mode = label === "일반개발" ? "general" : "federated";
      if (mode === "federated" && !await this.allowMode(w, mode)) { await this.save(); return false; }
      if (label === "병렬개발") {
        w.subagents = subagentStateSchema.parse({ enabled: true });
        this.touch(w, "병렬개발: 계획 담당이 갈래 계획을 쓰면 구현 담당이 갈래마다 하위 에이전트로 구현합니다.");
      }
      const selectedReview = w.singlePlan ? w.singlePlan.review : review;
      if (mode === "federated" && selectedReview !== undefined) w.reviewSelection.enabled = selectedReview;
      w.singlePlan = null;
      w.brainstorm = false;
      await this.applyModeChoice(w, w.plan.id, mode, true);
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
  private async currentParentFolder(w: Workflow) {
    const snapshot = w.plan && await this.port.inspect(w.plan.id).catch(() => null);
    return !!snapshot && !snapshot.archived && await resolvedFolder(snapshot.cwd) === await resolvedFolder(w.cwd);
  }
  async currentDelegationSupport(id: string): Promise<boolean> {
    const w = (await this.db()).workflows.find(workflow => workflow.id === id);
    return !!(w && contract11(w) && w.plan && !inertRecord(w) && this.port.observeDelegatedChildren && await this.currentParentFolder(w) &&
      await this.port.currentDelegationAvailable?.(w.plan.id).catch(() => false));
  }

  /** The start form owns the initial selection. Persist its reservation and first delivery together. */
  startDevelopment(id: string, input: StartSelection) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(workflow => workflow.id === id);
      if (!w?.plan || !contract11(w) || inertRecord(w)) return { ok: false, detail: "이 작업에서는 새 개발 시작을 사용할 수 없습니다." };
      const parsed = startSelectionSchema.safeParse(input);
      if (!parsed.success) return { ok: false, detail: parsed.error.issues.map(issue => issue.message).join(" · ") };
      const selection = parsed.data;
      if (w.startSelection) {
        const same = canonicalDecision(w.startSelection) === canonicalDecision(selection);
        if (same) await this.save();
        return { ok: same, detail: same ? "같은 시작 요청을 이미 접수했습니다." : "다른 시작 요청을 이미 접수했습니다." };
      }
      if (w.mode !== "undecided" || w.execute || w.pending || w.inbox || w.lastInstruction ||
          w.status !== "active" && w.status !== "needs_input")
        return { ok: false, detail: "현재 작업 단계에서 개발을 시작할 수 없습니다." };
      if (selection.mode !== "simple" && selection.location === "current") {
        const provider = w.plan.config.provider.split("/")[0];
        if (provider !== selection.workerChoice?.provider)
          return { ok: false, detail: "현재 대화와 같은 제품의 구현 모델을 선택하세요." };
        const pick = selection.branchDefault ?? selection.workerChoice!;
        if (!this.port.observeDelegatedChildren || !await this.currentParentFolder(w) ||
            !await this.port.currentDelegationAvailable?.(w.plan.id, pick).catch(() => false))
          return { ok: false, detail: "현재 대화의 하위 에이전트 실행 권한과 모델·추론을 실제 제공자에서 확인하지 못했습니다." };
      }
      const draft = executorSelectionSchema.parse({});
      const review = reviewSelectionSchema.parse({ enabled: !!selection.reviewChoice });
      if (selection.mode !== "simple") {
        const availability = await this.federationStatus(w.cwd);
        if (!availability.available) return { ok: false, detail: availability.reason ?? "실행 가능한 제품이 없습니다." };
        const apply = (state: ExecutorSelection, pick: NonNullable<StartSelection["workerChoice"]>) =>
          applySelectionBatch(state, { ...pick, thinking: pick.thinking || "추론 없음" }, provider => this.executorChoice.catalog(w, provider));
        try {
          await apply(draft, selection.workerChoice!);
          if (selection.branchDefault) await apply(executorSelectionSchema.parse({}), selection.branchDefault);
          if (selection.reviewChoice) {
            await apply(review, selection.reviewChoice);
            await this.planReviewGate.validate(w, review);
          }
        } catch (error) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
      }
      // An older candidate may have interpreted the first prompt as a push request.
      this.newPushPhase(w);
      w.pushTargets = [];
      w.startSelection = selection;
      w.goal = selection.scope;
      w.brainstorm = false;
      w.singlePlan = null;
      w.wantsFederation = false;
      w.status = "active";
      w.asker = null;
      if (selection.mode === "simple") this.generalMode.generalize(w);
      else {
        w.mode = "federated";
        w.selectionDraft = draft;
        w.reviewSelection = review;
        w.delegatedExecution = { phase: "reserved", generation: 1, assignments: [], evidenceRefs: [] };
        w.implementationReserved = true;
        w.reservedPlacement = selection.placement;
        if (selection.mode === "parallel" || selection.location === "current") w.subagents = subagentStateSchema.parse({ enabled: true });
      }
      const instruction = selection.mode === "simple"
        ? "단순 개발을 시작합니다. 현재 대화에서 아래 범위를 직접 구현하고 자체 검증하세요."
        : selection.location === "current"
          ? `현재 대화에서 하위 에이전트에게 맡길 개발 계획을 작성하세요. plan에 ${selection.mode === "single" ? "하나의" : "각"} 갈래와 소유 파일을 branches로 기록하고 sharedFiles는 비워 두세요. riskLevel은 00-common 4절에 따라 low(경미)·medium(일반)·high(고위험)로 명시하세요. 고위험은 독립 최종 검증 전까지 부분 완료입니다.`
          : selection.mode === "parallel"
          ? "병렬개발 계획을 작성하고 plan에 갈래별 소유 경로를 포함하세요. 별도 구현 담당과 모든 갈래의 모델·추론은 시작 화면에서 선택했습니다."
          : "단일 개발 계획을 작성하세요. 계획은 시작 화면에서 선택한 별도 구현 담당에게 전달됩니다.";
      this.queue(w, "plan", instruction + "\n\n사용자가 승인한 범위\n" + selection.scope, "plan");
      this.touch(w, "개발 시작을 접수했습니다.");
      await this.save();
      await this.advance(w);
      return { ok: true, detail: w.detail };
    });
  }
  /** Contract 12: the start screen's 단독개발·병렬개발·교차개발 submission. */
  beginDevelopment(id: string, input: StartChoice): Promise<{ ok: boolean; detail: string }> {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(workflow => workflow.id === id);
      if (!w?.plan || w.contract !== 12 || inertRecord(w)) return { ok: false, detail: "이 작업에서는 새 개발 시작을 사용할 수 없습니다." };
      const parsed = startChoiceSchema.safeParse(input);
      if (!parsed.success) return { ok: false, detail: parsed.error.issues.map(issue => issue.message).join(" · ") };
      const choice = parsed.data;
      if (w.startChoice) {
        const same = canonicalDecision(w.startChoice) === canonicalDecision(choice);
        if (same) await this.save();
        return { ok: same, detail: same ? "같은 시작 요청을 이미 접수했습니다." : "다른 시작 요청을 이미 접수했습니다." };
      }
      if (w.mode !== "undecided" || w.execute || w.pending || w.inbox || w.lastInstruction ||
          w.status !== "active" && w.status !== "needs_input")
        return { ok: false, detail: "현재 작업 단계에서 개발을 시작할 수 없습니다." };
      // No current-conversation delegation check, child observation or write guard: contract 12 does not track sub-agents.
      if (choice.method === "parallel" && choice.model!.provider !== w.plan.config.provider.split("/")[0])
        return { ok: false, detail: "현재 대화와 같은 제품의 하위 에이전트 모델을 선택하세요." };
      const draft = executorSelectionSchema.parse({});
      const review = reviewSelectionSchema.parse({ enabled: !!choice.review });
      if (choice.method !== "solo") {
        if (choice.method === "cross") {
          const availability = await this.federationStatus(w.cwd);
          if (!availability.available) return { ok: false, detail: availability.reason ?? "실행 가능한 제품이 없습니다." };
        }
        const apply = (state: ExecutorSelection, pick: NonNullable<StartChoice["model"]>) =>
          applySelectionBatch(state, { ...pick, thinking: pick.thinking || "추론 없음" }, provider => this.executorChoice.catalog(w, provider));
        try {
          await apply(draft, choice.model!);
          if (choice.review) {
            await apply(review, choice.review);
            await this.planReviewGate.validate(w, review);
          }
        } catch (error) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
      }
      const before = structuredClone(w);
      // An older candidate may have interpreted the first prompt as a push request.
      this.newPushPhase(w);
      w.pushTargets = [];
      w.startChoice = choice;
      w.goal = choice.scope;
      w.brainstorm = false;
      w.singlePlan = null;
      w.wantsFederation = false;
      w.status = "active";
      w.asker = null;
      if (choice.method === "solo") this.generalMode.generalize(w);
      else {
        w.mode = "federated";
        w.selectionDraft = draft;
        w.reviewSelection = review;
        w.implementationReserved = true;
        // 단독·병렬 run in this conversation's folder: they start once an earlier writer there finishes (U1).
        w.reservedPlacement = choice.placement;
        if (choice.method === "parallel" || choice.build === "parallel") w.subagents = subagentStateSchema.parse({ enabled: true });
      }
      const instruction = choice.method === "solo" ? SOLO_START(choice.scope)
        : choice.method === "parallel" ? PARALLEL_PLAN(choice.scope) : CROSS_PLAN(choice.build!, choice.scope);
      this.queue(w, "plan", instruction, "plan");
      this.touch(w, "개발 시작을 접수했습니다.");
      try {
        await this.save();
      } catch (error) {
        for (const key of Object.keys(w)) if (!Object.hasOwn(before, key)) delete (w as Record<string, unknown>)[key];
        Object.assign(w, before);
        return { ok: false, detail: `개발 시작을 저장하지 못했습니다. 다시 시도하세요. ${error instanceof Error ? error.message : String(error)}` };
      }
      await this.advance(w);
      return { ok: true, detail: w.detail };
    });
  }
  /** The mode card: chooses the mode, then tells the planner so the request continues. */
  selectMode(id: string, mode: "parallel" | "brainstorm" | "general" | "federated") {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((candidate) => candidate.id === id);
      if (!w?.plan) return { ok: false, detail: "작업을 찾을 수 없습니다." };
      if (screenStart(w) && mode !== "brainstorm") return { ok: false, detail: "개발 시작 화면에서 작업 범위와 실행 방식을 선택하세요." };
      if (deliveryRecoveryWait(w)) return { ok: false, detail: DELIVERY_RECOVERY_REFUSAL };
      if (retiredParallel(w)) return { ok: false, detail: "지원이 끝난 예전 병렬개발 작업입니다." };
      if (w.mode !== "undecided") {
        const current = w.subagents ? "parallel" : w.mode;
        return { ok: current === mode, detail: `진행 방식은 이미 ${w.subagents ? "병렬개발" : w.mode === "general" ? "일반개발" : "연합개발"}입니다.` };
      }
      const labels = {parallel:"병렬개발", brainstorm:"브레인스토밍", general:"일반개발", federated:"연합개발"};
      if (w.contract >= 8 && !modeLabels(w).includes(labels[mode]))
        return {ok:false, detail:"현재 단계에 맞는 방식을 선택하세요."};
      if (mode === "parallel" && w.contract < 8) return { ok: false, detail: "이 작업은 병렬개발을 지원하지 않습니다." };
      if (mode === "brainstorm") {
        if (screenStart(w) && w.brainstorm) return { ok: true, detail: w.detail };
        if (!capabilities(w).brainstorm) return { ok: false, detail: "이 작업은 브레인스토밍을 지원하지 않습니다." };
        await this.startBrainstorm(w);
        const snapshot = await this.port.inspect(w.plan.id).catch(() => null);
        if (snapshot && this.quiet(snapshot)) await this.port.send(w.plan.id,
          `작업 ID: ${w.id}\n진행 방식: 브레인스토밍 (사용자가 화면에서 선택). 진행 방식을 다시 묻지 않고 규칙 15-design-guide 5절에 따라 파일을 바꾸지 않고 논의·조사한다.`, `role-workflow-mode:${w.id}:brainstorm`).catch(() => {});
        return { ok: true, detail: "브레인스토밍으로 논의·조사합니다." };
      }
      if (w.contract >= 8) await this.choosePlanningMode(w, labels[mode]);
      else await this.applyModeChoice(w, w.plan.id, mode as "general" | "federated");
      // applyModeChoice may refuse; read the mode again after it.
      const want = mode === "general" ? "general" : "federated";
      if ((w.mode as Workflow["mode"]) !== want) return { ok: false, detail: w.detail };
      const label = labels[mode];
      const guide = mode === "parallel" ? " 첫 plan 상태 블록에 branches(갈래 1~6개, 담당 파일 겹침 없음)를 반드시 넣고, 최대한 동시에 진행되게 나누되 얽힌 작업은 한 갈래로 묶는다." : "";
      const snapshot = await this.port.inspect(w.plan.id).catch(() => null);
      if (snapshot && this.quiet(snapshot))
        await this.port
          .send(
            w.plan.id,
            `작업 ID: ${w.id}\n진행 방식: ${label} (사용자가 화면에서 선택). 진행 방식을 다시 묻지 않고, 직전 요청을 이 방식으로 이어서 진행한다.${guide}`,
            `role-workflow-mode:${w.id}`,
          )
          .catch(() => {});
      return { ok: true, detail: `${label}로 진행합니다.${want === "federated" && this.federation.reason ? " " + this.federation.reason : ""}` };
    });
  }
  /** A placement choice is valid only while this task is awaiting its first placement. */
  selectPlacement(id: string, placement: "worktree" | "wait") {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((candidate) => candidate.id === id);
      if (!w?.plan) return { ok: false, detail: "작업을 찾을 수 없습니다." };
      if (screenStart(w)) return { ok: false, detail: "최초 시작에서 선택한 배치가 적용됩니다." };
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
  control(id: string, action: "pause" | "resume" | "general" | "resend" | "retry_compaction" | "abandon" |
    "resend_anyway" | "accept_result" | "answer_executor" | "accept_plan_response" | "replan", message = "") {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find((candidate) => candidate.id === id);
      if (!w) throw new Error("자동 작업을 찾을 수 없습니다.");
      // The user's way out of any unfinished task: none of the refusals below apply to it.
      if (action === "abandon") return this.abandon(w);
      if (deliveryRecoveryWait(w)) throw new Error(DELIVERY_RECOVERY_REFUSAL);
      if (retiredParallel(w)) throw new Error(RETIRED_REFUSAL);
      // Before anything changes: the save would isolate the task again after its resume had already acted.
      if (action !== "pause" && childWriteMismatch(await this.db(), w)) throw new Error(CHILD_WRITE_REFUSAL);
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
      else if (action === "resend_anyway") await this.resendAnyway(w);
      else if (action === "accept_result") await this.acceptResult(w);
      else if (action === "answer_executor") await this.answerExecutor(w, message);
      else if (action === "accept_plan_response") await this.acceptPlanResponse(w);
      else if (action === "replan") await this.replan(w);
      else if (action === "pause") await this.pause(w);
      else await this.resume(w, message.trim());
      return { ok: true as const, status: w.status, detail: w.detail };
    });
  }
  /**
   * '작업 그만두기': the task leaves the active list for the archive list, and everything this plugin kept for it
   * (child write protection, result delivery, development start, follow-up authority, handoff file, pending and inbox,
   * reservations) is released. Git, files, worktrees and conversations are left exactly as they are.
   * Called inside the serial queue.
   */
  private async abandon(w: Workflow) {
    // A finished task still waiting for its push approval is not over yet: the user can leave that wait too.
    if (!abandonable(w)) throw new Error("완료된 작업은 그만둘 수 없습니다. 보관 목록 정리를 사용하세요.");
    // A push this process is running or confirming must keep its record; the result settles it first. A stored
    // running, checking or unknown state with nothing behind it in this process (it died mid-push) does not hold the task.
    // A recheck is registered under its request: the automatic one under managedRetry, the user's under managedPush.
    if ([...this.managedExecutions.values()].some(record => record.workflowId === w.id) ||
        (w.managedRetry && this.managedChecking.has(w.managedRetry.requestId)) ||
        (w.managedPush && this.managedChecking.has(w.managedPush.id)))
      throw new Error("관리형 푸시가 실행 중이거나 결과를 확인하고 있습니다. 푸시 결과가 확정된 뒤 그만둘 수 있습니다.");
    const unconfirmedPush = !!w.managedPush && ["running", "checking", "unknown"].includes(w.managedPush.state);
    const db = await this.db();
    const previous = { workflows: db.workflows, archives: db.archives, version: db.version,
      childWriteDeliveries: db.childWriteDeliveries ? { ...db.childWriteDeliveries } : undefined };
    const delivery = this.resultDeliveries.get(w.id);
    // A retired parallel parent's branch rows go with it; nothing else names this task.
    const removed = db.workflows.filter(row => row.id === w.id || row.parentId === w.id);
    db.workflows = db.workflows.filter(row => row.id !== w.id && row.parentId !== w.id);
    const entry = this.archives.abandonedEntry(w, new Date(this.now()).toISOString());
    db.archives = [...db.archives.filter(a => a.id !== w.id), entry]
      .toSorted((a, b) => b.archivedAt.localeCompare(a.archivedAt))
      .slice(0, 500);
    // The same release as releaseSettledWriters, for the task and its branch rows: the last protection returns
    // the state to format 1.
    if (removed.some(row => db.childWriteDeliveries && Object.hasOwn(db.childWriteDeliveries, row.id))) {
      const remaining = { ...db.childWriteDeliveries };
      for (const row of removed) delete remaining[row.id];
      if (Object.keys(remaining).length) db.childWriteDeliveries = remaining;
      else {
        delete db.childWriteDeliveries;
        db.version = 1;
      }
    }
    // An unstaged protected delivery must not be written for a task that is no longer listed.
    this.resultDeliveries.delete(w.id);
    // The state file's identity before the save tells a failed write (rolled back) from a cleanup failure after it.
    const written = () => stat(this.store.file).then(s => `${s.ino}:${s.size}:${s.mtimeMs}`, () => "");
    const before = await written();
    try {
      // The save drops the follow-up authority of every task no longer listed, and the start checkpoints it committed.
      await this.save();
    } catch (error) {
      if (await written() !== before) {
        // The state file no longer names the task; restoring it here would leave memory and disk apart.
        console.error("role-workflow: abandon cleanup after the state write:", error);
      } else {
        db.workflows = previous.workflows;
        db.archives = previous.archives;
        db.version = previous.version;
        if (previous.childWriteDeliveries) db.childWriteDeliveries = previous.childWriteDeliveries;
        else delete db.childWriteDeliveries;
        if (delivery) this.resultDeliveries.set(w.id, delivery);
        throw error;
      }
    }
    // The state no longer names the task. What the save cannot reach is removed here; each removal is idempotent
    // and a failure only leaves an unreferenced file behind.
    for (const row of removed) {
      for (const map of [this.coordinationHistory, this.pushReporters, this.tickFailures, this.scopeAttestations, this.savedHandoffs, this.archivedMembers])
        map.delete(row.id);
      this.pendingTitles.delete(row.id);
    }
    const folder = path.dirname(this.store.file);
    const files = removed.map(row => this.handoffPath(row));
    // Ids are checked before a path is built from them, as the stores do.
    if (/^[A-Za-z0-9_-]+$/.test(w.id))
      files.push(
        // An active delivery and its history; a record that failed to restore is never staged, so no save prunes it.
        path.join(folder, "result-delivery", w.id),
        // A checkpoint this process never committed (one that failed to restore) is not known to the save.
        path.join(folder, "development-start", w.id),
        // An authority file this process never loaded (a stopped review) is not known to the save.
        path.join(this.followUpVault(), w.id + ".json"), path.join(this.followUpVault(), w.id));
    for (const file of files)
      await rm(file, { recursive: true, force: true }).catch(error => console.error("role-workflow: abandon cleanup:", error));
    return { ok: true as const, status: w.status, detail: unconfirmedPush ? `${ABANDONED} ${UNCONFIRMED_PUSH}` : ABANDONED };
  }
  /**
   * Why a resume is certain to be refused now; undefined when it may proceed or that cannot be known. Reads only the
   * state and what this process already observed, so a status read never inspects a conversation.
   */
  private resumeRefusal(db: Database, w: Workflow): string | undefined {
    if (w.status === "completed") return undefined;
    if (deliveryRecoveryWait(w)) return DELIVERY_RECOVERY_REFUSAL;
    if (isStartCheckpointGuard(w)) return START_CHECKPOINT_REFUSAL;
    if (retiredParallel(w)) return RETIRED_REFUSAL;
    if (childWriteMismatch(db, w)) return CHILD_WRITE_REFUSAL;
    // Only the automatic resume reads its members (checkResume); a running task offers pause instead.
    if (!automates(w) || capabilities(w).standalone || w.status === "active") return undefined;
    const archived = this.archivedMembers.get(w.id);
    // A member seen archived counts only while it is still one of this task's required members (checkResume's list).
    if (archived && this.requiredMembers(w).some(member => member.id === archived)) return MEMBER_ARCHIVED_REFUSAL;
    // An unprotected delivery stopped unconfirmed: resume repeats the same check, '전달 확인 후 다시 보내기' settles it.
    // Where resend itself refuses (a proven duplicate, a contract 11 child assignment) resume stays offered as before.
    const pending = w.pending;
    if (w.status === "error" && pending?.stage === "sending" && w.detail.startsWith(DELIVERY_UNCONFIRMED_ERROR) &&
        !this.resultDeliveries.has(w.id) && !this.pendingResultDelivery(w) && !this.recovery.pendingDuplicate(w) &&
        !(directsChildren(w) && w.delegatedExecution?.assignments.some(a => a.deliveryId === pending.id)))
      return DELIVERY_UNCONFIRMED_REFUSAL;
    return undefined;
  }
  /**
   * The members a resume must find usable: an executor not created yet is restored by resume, a reviewer never created
   * is not archived (design-stage3 P2b), and contract 12 병렬·교차 never requires its reviewer (B-6).
   */
  private requiredMembers(w: Workflow): Member[] {
    return [w.plan, w.execute, w.reviewer].filter((member): member is Member => !!member &&
      !(member === w.execute && member.workspaceId === null) &&
      !(member === w.reviewer && (member.workspaceId === null || this.optionalReviewer(w))));
  }
  /**
   * Contract 12 병렬·교차's reviewer is never a required member (B-6), during a follow-up review too: observe hands an
   * archived or missing follow-up reviewer to the follow-up review's own recovery (C-5), so nothing waits silently.
   */
  private optionalReviewer(w: Workflow) {
    return reviewNeverStalls(w);
  }
  /**
   * The periodic check's second look at members it remembered archived: one read each, as observe reads them. A member
   * seen back, or no longer one of its task's members, clears the reason, so the view offers resume again; a failed or
   * empty read keeps it until the next tick.
   */
  private async recheckArchivedMembers() {
    const workflows = (await this.db()).workflows;
    // The members read here, so the stopped tasks' check (recheckStoppedMembers) does not read them again this tick.
    const read = new Set<string>();
    for (const [id, agentId] of [...this.archivedMembers]) {
      const w = workflows.find(row => row.id === id);
      if (!w || ![w.plan, w.execute, w.reviewer].some(member => member?.id === agentId)) {
        this.archivedMembers.delete(id);
        continue;
      }
      read.add(agentId);
      const snapshot = await this.port.inspect(agentId).catch(() => null);
      if (snapshot && !snapshot.archived) this.noteMember(w, agentId, false);
    }
    return read;
  }
  private noteMember(w: Workflow, agentId: string, gone: boolean) {
    if (gone) this.archivedMembers.set(w.id, agentId);
    else if (this.archivedMembers.get(w.id) === agentId) this.archivedMembers.delete(w.id);
  }
  requestRecovery(id: string, agentId: string) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(row => row.id === id && row.plan?.id === agentId);
      if (this.stopped || !w || inertRecord(w)) return { ok: false, detail: "현재 계획 담당의 작업 문맥을 확인하지 못했습니다." };
      if (!this.recovery.candidate(w)) return { ok: false, detail: "대조할 미결 일반 전달이 없습니다." };
      const outcome = await this.reconcileDelivery(w, "request", true);
      if (outcome?.kind === "decision" && outcome.reason === "explicit-check-used")
        return { ok: false, detail: "이 전달 사건에 대한 명시적 대조를 이미 사용했습니다." };
      return { ok: true, detail: w.detail };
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
    // An isolated task (control refuses it) is never resumed automatically either; recovery sees it stay as it is.
    if (childWriteMismatch(await this.db(), w)) {
      if (automatic) return w.status;
      throw new Error(CHILD_WRITE_REFUSAL);
    }
    if (!automatic && !w.asker && !w.held && !w.heldApproval && this.recovery.pendingDuplicate(w))
      throw new Error("중복 실행이 확인되어 인계를 보류합니다. 담당 대화에서 두 실행 결과를 확인하세요.");
    await this.checkResume(w, message);
    const resultStop = !automatic && resultWaitStopped(w.recoveryCheck);
    const notice = await this.prepareResume(w, automatic, message);
    if (w.status !== "active") { await this.save(); return w.status; }
    const recovery = w.quotaPause ?? w.transientPause;
    if (automatic && recovery && !recovery.followUp) w.recoveryCheck = null;
    if (automatic && recovery && !recovery.followUp && !w.pending && !w.inbox && !w.asker && !w.held) {
      this.queue(w, recovery.role, recovery.prompt ?? CONTINUE, recovery.phase, recovery.instruction);
      w.pending!.retry = true;
      w.pending!.budgetCharged = recoveryCharged(recovery);
      if (w.quotaPause === recovery) recovery.sourcePendingId ??= w.pending!.id;
      w.pending!.sourcePendingId = recovery.sourcePendingId;
    }
    if (message && !w.planIssue) this.redirect(w, message);
    this.touch(w, notice ? `자동 작업을 재개합니다. ${notice}` : "자동 작업을 재개합니다.");
    await this.save();
    // A result wait stopped at its limit is read once right away, counting from zero; the instruction is not sent again.
    const delivery = resultStop ? this.resultDeliveries.get(w.id) : undefined;
    if (delivery && (delivery.phase === "awaiting" || delivery.continuation)) {
      await this.readPendingResult(w, delivery);
      await this.save();
    }
    if (automatic && recovery?.followUp) await this.planReviewGate.followUpStep(w, true);
    await this.advance(w);
    if (automates(w)) await this.keepMoving(w);
    return w.status;
  }
  private childRepair(w: Workflow, problems: string[]) {
    if (!screenStart(w)) return subagentReturn(problems);
    return "배정한 자식을 다시 실행하지 마세요. 같은 전달 ID에 대해 기존 자식과 파일 기록을 확인하고 result에 정정한 subagentRuns를 제출하세요.\n" + problems.join("\n");
  }
  private retrySubagentReturn(w: Workflow) {
    const stopped = w.subagents;
    if (!stopped?.issue || stopped.repairs <= MAX_RUN_REPAIRS || w.pending || w.inbox || (!w.execute && !directsChildren(w))) return;
    if (w.delegatedExecution?.phase === "blocked") w.delegatedExecution.phase = "executing";
    stopped.repairs = 0;
    w.asker = null;
    this.queue(w, directsChildren(w) ? "plan" : "execute", this.childRepair(w, stopped.issue.split("\n")), "execute", !screenStart(w));
  }
  /** Returns a notice the resume must show, when it discarded something the user should know about. */
  private async prepareResume(w: Workflow, automatic: boolean, message = ""): Promise<string | null> {
    if (!automatic) {
      w.recoveryCheck = null;
      this.recovery.stopQuota(w);
      w.transientPause = null;
      w.planFingerprint = "";
      w.repeatedPlans = 0;
      // 병렬개발's repeated-report stop: the user's resume allows one more correction.
      delete w.selfRepair;
      // The user's resume also allows one more recreation of an unusable reviewer (design-stage3 B-2, R3).
      delete w.planReview.regenerated;
      // The user's resume also grants fresh report repairs; automatic recovery keeps what it has used.
      // High risk always needs an independent final review, so a correction could never pass and none is granted.
      if (w.delegatedExecution?.riskLevel !== "high") {
        w.completeRepairs = 0;
        if (w.delegatedExecution) delete w.delegatedExecution.reviewRepairs;
      }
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
    if (!automatic) this.retrySubagentReturn(w);
    if (w.execute && w.execute.workspaceId === null) await this.executorChoice.restoreExecutor(w);
    let notice: string | null = null;
    if (w.planIssue) {
      const issue = w.planIssue;
      if (w.pending?.id === issue.pendingId &&
          await this.received(w, issue.response, issue.pendingId)) {
        w.inbox = { ...issue.response, answers: true };
        w.planIssue = null;
      } else if (!automatic && (notice = await this.releasePlanIssue(w, issue, message)) !== null) {
        // Released: the flow continues with what is outstanding or with a fresh plan request.
      } else {
        // The response may still be matched later, so the delivery it answers stays outstanding as well.
        w.status = "needs_input";
        this.touch(w, automatic ? issue.reason : `${issue.reason} ${PLAN_ISSUE_ESCAPE}`);
        return null;
      }
    }
    await this.clearSettled(w);
    return notice || null;
  }
  /**
   * The user's resume of a preserved plan response that history did not match. Null keeps it: the planner's latest turn
   * is that response (or cannot be read), so a later resume may still match it. Otherwise the response is discarded for
   * good. An arrived reply or another outstanding request stands as it is (`queue` would replace it); only when nothing
   * else is outstanding, or the outstanding delivery can no longer be answered, is the planner asked for the plan again.
   * A user message is the explicit way out of the keep case: the same-id pending is replaced by the re-request, and
   * `resume` then adds the message to that queued request.
   */
  private async releasePlanIssue(w: Workflow, issue: NonNullable<Workflow["planIssue"]>, message: string): Promise<string | null> {
    const samePending = w.pending?.id === issue.pendingId;
    if (!w.inbox && samePending && !message && !(await this.plannerMovedOn(w, issue))) return null;
    w.planIssue = null;
    this.seen(w, issue.response.key);
    if (w.inbox || (w.pending && !samePending)) return PLAN_ISSUE_DROPPED;
    this.queue(w, "plan", REPLAN, w.phase);
    return "";
  }
  /** The planner already finished a later turn that the engine handled, so history can never match the preserved response again. */
  private async plannerMovedOn(w: Workflow, issue: NonNullable<Workflow["planIssue"]>): Promise<boolean> {
    if (!w.plan || w.plan.id !== issue.response.agentId) return false;
    const history = await this.port.history(w.plan.id, issue.pendingId).catch(() => null);
    return !!history && !!history.key && history.key !== issue.response.key && w.processed.includes(history.key);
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
    // An executor whose creation failed is restored by resume below; a reviewer never created is not archived (its
    // creation is tried again), and contract 12's reviewer is recovered by the review instead (design-stage3 B-6).
    for (const member of this.requiredMembers(w)) {
      const snapshot = await this.port.inspect(member.id);
      // A refused resume changes nothing, the view included; only a member seen back clears a remembered archive.
      if (snapshot && !snapshot.archived) this.noteMember(w, member.id, false);
      if (!snapshot || snapshot.archived)
        throw new Error("연결된 대화가 보관되어 재개할 수 없습니다. 새 대화에서 다시 시작하세요.");
    }
    if (message && this.resultDeliveries.has(w.id))
      throw new Error("기존 구현 지시의 결과를 확인하고 있습니다. 미결 선택 질문에는 질문 카드에서 답변하세요.");
    if (message && w.pending?.stage === "sending")
      throw new Error("전달 중인 요청이 있습니다. 답변 없이 재개하여 전달 상태를 먼저 확인하세요.");
    // Releasing a preserved plan leaves an arrived reply or another request as it is, so there is nothing to carry a message.
    if (message && w.planIssue && (w.inbox || (w.pending && w.pending.id !== w.planIssue.pendingId)))
      throw new Error("진행 중인 요청이 있어 재개 메시지를 함께 전달할 수 없습니다. 메시지 없이 재개하면 보존했던 계획 응답을 버리고 진행 중인 요청을 이어 갑니다.");
    // A parallel task stopped after its last sub-agent return (an earlier build recorded it as the planner's question) resumes plainly.
    const subagentStop = !!w.subagents?.issue && w.subagents.repairs > MAX_RUN_REPAIRS;
    if (!message && w.asker && !w.pending && !w.inbox && !subagentStop)
      throw new Error(
        "답변을 기다리는 질문이 있습니다. 답변을 입력해 재개하거나 그 대화에 직접 답하세요.",
      );
  }
  /** Clears what a resume must not trip over again. */
  private async clearSettled(w: Workflow) {
    if (this.resultDeliveries.has(w.id) || this.pendingResultDelivery(w)) return;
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
    if (inertRecord(w) || this.resultDeliveries.has(w.id) || w.status !== "active" || w.pending || w.inbox || !w.processed.length || this.planReviewGate.followUpActive(w)) return;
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
      const restart = !this.cleanupChecked;
      if (restart) {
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
        await this.syncWorkflow(w, restart).catch((error) =>
          console.error(`role-workflow: #${w.number} sync failed; will retry:`, error),
        );
      await this.archives.checkArchives().catch((error) =>
        console.error("role-workflow: archive check failed; will retry:", error),
      );
      await this.recheckStoppedMembers(await this.recheckArchivedMembers());
      const workflows = (await this.db()).workflows;
      const due = workflows.flatMap(w => {
        const at = this.recovery.due(w);
        return at !== null && at <= this.now() ? [{ id: w.id, at }] : [];
      }).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      const chosen = due.find(item => item.at === due[0].at && item.id > this.lastRecoveryTick) ?? due[0];
      if (chosen) this.lastRecoveryTick = chosen.id;
      for (const w of workflows) {
        const ready = await this.tidyWorkflow(w, chosen?.id === w.id ? restart ? "restart" : "tick" : undefined).catch((error) => {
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
  /**
   * design-stage3 D-5 D6: a stopped task is no longer observed, so a member archived after the stop would only show when
   * a resume is refused. Every STOPPED_MEMBER_RECHECK_MS of standing stopped, the members a resume requires are read once
   * and the first archived one is remembered for the view's refusal. Only that memory changes, never the flow; a failed
   * read keeps what is remembered. A task already showing an archive is left to recheckArchivedMembers, and a member it
   * read this tick (`read`) is not read again.
   */
  private async recheckStoppedMembers(read: Set<string>) {
    const workflows = (await this.db()).workflows;
    const stopped = (w: Workflow) => automates(w) && !capabilities(w).standalone && !inertRecord(w) &&
      (w.status === "paused" || w.status === "needs_input" || w.status === "error");
    for (const id of [...this.stoppedMemberChecks.keys()])
      if (!workflows.some(w => w.id === id && stopped(w))) this.stoppedMemberChecks.delete(id);
    const now = this.now();
    for (const w of workflows) {
      if (!stopped(w)) continue;
      const last = this.stoppedMemberChecks.get(w.id);
      // The interval counts from when the task was first seen stopped; observe read its members up to the stop.
      if (last === undefined) { this.stoppedMemberChecks.set(w.id, now); continue; }
      if (now - last < STOPPED_MEMBER_RECHECK_MS) continue;
      this.stoppedMemberChecks.set(w.id, now);
      if (this.archivedMembers.has(w.id)) continue;
      for (const member of this.requiredMembers(w)) {
        if (!member.workspaceId || read.has(member.id)) continue;
        // As checkResume reads it: an archived or missing conversation refuses the resume; a failed read decides nothing.
        const snapshot = await this.port.inspect(member.id).catch(() => undefined);
        if (snapshot === undefined) continue;
        if (!snapshot || snapshot.archived) { this.noteMember(w, member.id, true); break; }
      }
    }
  }
  private async verifiedPartialReview(w: Workflow, text: string) {
    if (w.delegatedExecution?.riskLevel !== "high" || !w.subagents || !w.lastResult) return false;
    let decision: Decision;
    try { decision = parseDecision(text); } catch { return false; }
    if (decision.status !== "input" || decision.verdict?.judgement !== "부분 완료" ||
        decision.verdict.condition !== "자체 점검" || !decision.verification?.length) return false;
    const checks = await Promise.all(decision.verification.map(item => inspectVerification(this.probe, w.cwd, item)));
    const cwd = await resolvedFolder(workFolder(w));
    if (checks.some(item => item.state !== "matched" || item.commit !== checks[0].commit) ||
        !(await Promise.all(checks.map(item => resolvedFolder(item.cwd)))).includes(cwd)) return false;
    const report = await stat(path.resolve(w.cwd, decision.verdict.path)).catch(() => null);
    if (!report?.isFile()) return false;
    const problems = await this.checkDelegatedChildren(w, subagentRuns(w.subagents), true);
    return !problems.length && w.delegatedExecution.implementationCommit === checks[0].commit;
  }
  private async releaseSettledWriters(w: Workflow) {
    const execution = w.delegatedExecution;
    if (!execution || !directsChildren(w) || !w.plan || !w.subagents?.plan || w.inbox || w.pending) return;
    const approved = !!execution.implementationCommit && !!execution.evidenceRefs.length && !execution.reviewIssue &&
      (w.pushApprovalPending || w.progress === "pushed" || w.status === "completed");
    const finalWait = w.phase === "review" && execution.phase === "verifying" && w.status === "needs_input" &&
      (execution.riskLevel === "high" || !!execution.reviewIssue);
    const stopped = execution.phase === "blocked" || w.status === "error" || w.status === "paused" || finalWait;
    if (!approved && !stopped) return;
    const db = await this.db();
    const deliveryId = db.childWriteDeliveries?.[w.id];
    if (!deliveryId || !execution.assignments.length || !execution.assignments.every(a => a.deliveryId === deliveryId)) return;
    let verified = approved;
    if (approved || finalWait) {
      // A final user wait can follow an independent-review requirement or exhausted corrections.
      // Both outcomes require the observed planner to be idle on the same terminal turn.
      if (!w.plan.lastTurnKey || !execution.assignments.every(a => a.childId) ||
          (approved && !execution.evidenceRefs.includes(w.plan.lastTurnKey))) return;
      if (!verified && execution.riskLevel === "high") {
        const review = await this.port.history(w.plan.id).catch(() => null);
        if (!review || review.failed !== null || review.key !== w.plan.lastTurnKey) return;
        verified = await this.verifiedPartialReview(w, review.text);
      }
      const parent = await this.port.inspect(w.plan.id).catch(() => null);
      if (!parent || parent.id !== w.plan.id || parent.status !== "idle" || parent.activeTurn !== false ||
          parent.archived || parent.permission) return;
      const latest = await this.port.history(w.plan.id).catch(() => null);
      if (!latest || latest.failed !== null || latest.key !== w.plan.lastTurnKey) return;
    }
    if (!verified) {
      // Releasing an unaccepted assignment requires fresh provider termination receipts. It confers no verdict.
      const baseline = w.subagents.evidence?.baseline;
      const baseCommit = baseline && typeof baseline === "object" ? unknownData(baseline, "head") : null;
      if (typeof baseCommit !== "string" || !isFullOid(baseCommit) || !this.port.delegatedWritersSettled) return;
      const query = { agentId: w.plan.id, provider: this.executorProvider(w), cwd: workFolder(w), baseCommit, deliveryId,
        deliveryHash: execution.deliveryHash,
        branches: w.subagents.plan.branches.map(b => ({ id: b.id, ...w.subagents!.choices[b.id], files: b.files,
          childId: execution.assignments.find(a => a.branch === b.id)?.childId })) };
      if (!await this.port.delegatedWritersSettled(query).catch(() => false)) return;
    }
    execution.settledWriteDelivery = deliveryId;
    delete db.childWriteDeliveries![w.id];
    if (!Object.keys(db.childWriteDeliveries!).length) {
      delete db.childWriteDeliveries;
      db.version = 1;
    }
    await this.save();
  }
  private async syncWorkflow(w: Workflow, restart: boolean) {
    if (inertRecord(w)) return;
    await this.releaseSettledWriters(w);
    if (restart && directsChildren(w) && w.status === "needs_input" && w.asker === "plan" && w.phase === "review" &&
        !w.pending && !w.inbox && w.plan?.lastTurnKey && w.delegatedExecution?.phase === "verifying" &&
        w.delegatedExecution.reviewIssue === undefined && !w.delegatedExecution.evidenceRefs.length &&
        !w.pushApprovalPending && !w.pushTargets.length && w.artifactNotice === UNVERIFIED_PUSH_NOTICE) {
      // Old builds stored the planner's approval wording even if verification was missing. Only recover that exact turn.
      const history = await this.port.history(w.plan.id).catch(() => null);
      const d = history?.key === w.plan.lastTurnKey && history.failed === null && this.sideDecision(w, "plan", history.text);
      if (d && w.detail === (d.next || d.summary) && this.finalPushRequest(d, history!.text) && !d.verification?.length) {
        w.delegatedExecution.reviewIssue = w.delegatedExecution.riskLevel === "high" ? "고위험 구현의 독립 최종 검증이 필요합니다." :
          "상태 블록에 구조화된 verification 검사 기록이 없습니다.";
        this.repairFinalApproval(w, w.delegatedExecution.reviewIssue);
        await this.save();
      }
    }
    await this.syncStartPin(w);
    await this.managedPushes.syncManagedPush(w);
    await this.worktreeCleanup.run(w);
    if (this.pendingTitles.has(w.id))
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
    if (await this.syncPushReview(w))
      await this.renameWorkspaces(w, (await this.settings()).titleMarker);
  }
  /** Retries and mode transitions; true when the federated flow may take its next step. */
  private async tidyWorkflow(w: Workflow, reconcile?: "tick" | "restart") {
    if (inertRecord(w)) return false;
    // A reservation survives a restart: once its plan may go, it starts here exactly once (approveExecutor records the hold).
    if (w.implementationReserved && w.heldApproval && w.approvedHold !== w.heldApproval.id && this.firstPlan(w))
      await this.startReservedImplementation(w);
    await this.retryPush(w);
    if (w.generalTransition) {
      await this.generalMode.finishGeneralTransition(w);
      return false;
    }
    if (w.mode === "general" && !splitGeneral(w) && !capabilities(w).current) {
      if (w.generalState.transfer?.stage === "queued") await this.generalMode.applyGeneralChoice(w);
      await this.generalMode.deliverGeneral(w);
    }
    const followUp = w.followUp;
    if (w.status === "active" && reviewCanProceed(w) && reviewerRecovery(w) && stagedReviewRetry(followUp)) {
      // Resume can stop after its active checkpoint and before this staged ID reaches the sender.
      w.status = "paused";
    }
    const recoveryItem = this.recovery.candidate(w);
    const reserved = !!(w.quotaPause || w.transientPause);
    if (recoveryItem && reserved) {
      await this.recovery.reconcile(w, "tick");
    }
    await this.recovery.retryQuota(w);
    await this.recovery.retryTransient(w);
    if (recoveryItem && reserved && !w.quotaPause && !w.transientPause) {
      const retained = !!this.recovery.candidate(w);
      this.recovery.observe(w, recoveryItem.diagnosticKey, "delivery-recovery", "wait",
        "reservation-released", { closed: !retained, unattended: false });
    }
    const current = this.recovery.candidate(w);
    if (current && !w.quotaPause && !w.transientPause) {
      if (reconcile && !reserved) await this.reconcileDelivery(w, reconcile);
      else if (!w.recoveryDiagnostics?.current)
        this.recovery.observe(w, current.diagnosticKey, "delivery-recovery", "wait", "lookup-scheduled", { unattended: false });
      if (this.recovery.candidate(w)) return false;
    }
    const followUpStage = w.followUp?.stage;
    if (w.status === "needs_input" && (!w.asker || w.asker === "plan" || w.asker === "execute") && reviewCanAccept(w) &&
        (!w.recoveryCheck || w.recoveryCheck.nextCheckAt <= this.now()) && (followUpStage === "saved" || followUpStage === "reviewing")) {
      const observed = await this.planReviewGate.followUpRecoverReview(w);
      if (observed.kind === "handled") await this.planReviewGate.followUpStep(w);
      if (observed.kind === "waiting") this.deferFollowUpReview(w, observed.reason);
    }
    return w.status === "active" && (automates(w) || (capabilities(w).standalone && !!(w.pending || w.inbox)));
  }

  private async reconcileDelivery(w: Workflow, trigger: RecoveryTrigger, explicit = false) {
    const item = this.recovery.candidate(w);
    if (!item) return;
    const outcome = await this.recovery.reconcile(w, trigger, explicit);
    if (outcome.kind === "decision" && outcome.reason === "explicit-check-used") return outcome;
    if (outcome.kind === "decision" || outcome.kind === "wait") {
      if (w.quotaPause || w.transientPause || outcome.kind === "wait" && !w.recoveryCheck?.delivery) return outcome;
      if (!this.recovery.hasDuplicate(w, item.diagnosticKey)) {
        const next = outcome.kind === "wait" && outcome.nextCheckAt !== null
          ? ` · 다음 확인 ${new Date(outcome.nextCheckAt).toISOString()}` : " · 담당 대화의 전달 내역을 확인하세요.";
        const detail = `일반 전달 원본 확인 대기 (${outcome.reason})${next}`;
        if (w.detail !== detail) this.touch(w, detail);
      }
      await this.save();
      return outcome;
    }
    await this.applyRecovery(w, item, outcome);
    return outcome;
  }

  private syncDuplicateNotice(w: Workflow) {
    const event = w.recoveryDiagnostics?.current;
    if (!event) return;
    if (!event.duplicate || event.closed) return this.recovery.clearDuplicateNotice(w);
    const item = this.recovery.candidate(w);
    const protectedResult = this.resultDeliveries.get(w.id);
    let notice: string | undefined;
    if (item?.diagnosticKey === event.eventKey && !w.quotaPause && !w.transientPause && !this.asking.has(w.id) &&
        (!w.recoveryCheck?.delivery || w.recoveryCheck.delivery.agentId === item.member.id)) {
      notice = duplicateNotice({ role: item.pending.role, agentId: item.member.id, deliveryId: item.deliveryId },
        this.recovery.duplicateCheckTime(w, item));
    } else if (protectedResult && !w.asker && !w.held && !w.heldApproval && !w.pushApprovalPending &&
        !w.quotaPause && !w.transientPause && !this.asking.has(w.id) && ["active", "error"].includes(w.status)) {
      const target = this.resultObservation(w, protectedResult);
      if (target?.eventKey === event.eventKey) {
        const check = w.recoveryCheck;
        const next = w.status === "active" && check?.reason.startsWith("구현 결과 확인 대기") ? check.nextCheckAt : null;
        notice = duplicateNotice({ ...target.query, role: "execute" }, next);
      }
    }
    if (notice) {
      event.duplicateNotice = notice;
      if (w.detail !== notice) this.touch(w, notice);
    } else this.recovery.clearDuplicateNotice(w);
  }

  private async applyRecovery(w: Workflow, item: NonNullable<ReturnType<Recovery["candidate"]>>,
    outcome: Extract<RecoveryDecision, { kind: "recover" | "retry" }>) {
    const current = this.recovery.candidate(w);
    if (current?.pending !== item.pending || current.member !== item.member || current.deliveryId !== outcome.deliveryId ||
        w.quotaPause || w.transientPause) return;
    const before = structuredClone(w);
    if (outcome.kind === "recover") {
      const { history, turnId } = outcome.settled;
      if (w.processed.includes(history.key)) return;
      // The original inbox is durable before consuming it through the normal transition.
      w.pending = { ...current.pending, id: outcome.deliveryId, stage: "sent" };
      w.inbox = { agentId: current.member.id, key: history.key, text: history.text, failed: null,
        turnId, compacted: history.compacted ?? false, canceled: false, answers: true, resumed: false,
        reconciled: true, evidence: history.evidence,
        reviewerViolation: history.evidence?.changed || history.evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "" };
      this.recovery.observe(w, item.diagnosticKey, "delivery-recovery", "recover", "original-received",
        { receivedAt: this.now(), closed: true, ...(outcome.observedSingleTurn ? { duplicate: false } : {}) });
      this.touch(w, "원본 지시의 완료 응답을 확인했습니다.");
    } else {
      const check = w.recoveryCheck?.delivery;
      if (!check?.failure) return;
      const next = { ...current.pending, id: check.retryId ?? randomUUID(), stage: "queued" as const,
        sourcePendingId: current.pending.sourcePendingId ?? outcome.deliveryId, retry: true,
        budgetCharged: pendingCharged(current.pending), deliveryHash: undefined };
      w.pending = next;
      if (w.inbox?.failureTurnId) w.inbox = null;
      check.retryId = next.id;
      // A queued attempt is persisted in error, including its ID, before it can be sent.
      // An older engine observes an inert queue; a new engine can revalidate and use the same ID.
      w.status = "error";
      this.touch(w, "원본 지시의 실패와 최신 턴을 확인해 재시도를 예약했습니다.");
      try { await this.save(); }
      catch (error) { Object.assign(w, before); throw error; }
      try {
        w.status = "active";
        this.recoveryRetryIds.add(next.id);
        await this.deliver(w);
      } finally {
        this.recoveryRetryIds.delete(next.id);
        if (w.pending?.stage === "sent") {
          w.recoveryCheck = null;
          this.recovery.observe(w, item.diagnosticKey, "delivery-recovery", "retry", "failed-turn-confirmed", { closed: true });
        } else {
          w.status = "error";
          if (w.pending?.stage === "sending") {
            // The daemon may have accepted this new ID. Its receipt is the only one to query from now on.
            w.recoveryCheck = null;
          }
        }
        await this.save();
      }
      return;
    }
    w.status = "active";
    w.recoveryCheck = null;
    try {
      await this.save();
    } catch (error) {
      Object.assign(w, before);
      throw error;
    }
  }
  private deferFollowUpReview(w: Workflow, reason: string) {
    if (reason === "running") return;
    if (w.recoveryCheck && w.recoveryCheck.nextCheckAt > this.now()) return;
    const detail = `후속 검토 원본 확인 대기 (${reason})`;
    if ((w.recoveryCheck?.attempts ?? 0) >= 4) {
      w.status = "needs_input";
      w.asker = "reviewer";
      if (w.recoveryCheck && w.recoveryCheck.attempts < 5)
        w.recoveryCheck = { ...w.recoveryCheck, attempts: 5, lastCheckedAt: this.now(), reason: detail };
      this.touch(w, `${detail}. 대화의 전달 내역을 확인한 뒤 후속 검토 재시도를 사용하세요.`);
      return;
    }
    this.deferObservation(w, detail);
  }
  private async followUpBeforeRetry(w: Workflow) {
    const protectedReview = this.port.readDeliveryTurn && w.followUp?.pending?.purpose === "review";
    const staged = stagedReviewRetry(w.followUp);
    if (staged && !protectedReview) return false;
    if (protectedReview && !reviewCanProceed(w, true)) return false;
    if (protectedReview && reviewerQuotaBlocked(w, this.now())) return false;
    if (protectedReview && w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기") &&
        (w.recoveryCheck.attempts >= 5 || w.recoveryCheck.nextCheckAt > this.now())) return false;
    if (staged) return true;
    const observed = await this.planReviewGate.followUpRecoverReview(w, true);
    if (observed.kind === "handled") await this.planReviewGate.followUpStep(w);
    if (observed.kind === "retry") this.planReviewGate.followUpRetryReviewDelivery(w);
    if (observed.kind === "waiting") this.deferFollowUpReview(w, observed.reason);
    return observed.kind === "retry" || (observed.kind === "none" && !protectedReview);
  }
  /**
   * The executor's result is still unread for a reason other than a running turn. A read before the next check time
   * (a lifecycle event) changes neither the count nor that time. Once five deferrals are spent, the sixth unread check
   * stops an active flow for the user without sending the instruction again; the pending delivery and its protection
   * stay. A count stored by an earlier build at or above five is brought to exactly six.
   */
  private deferResultWait(w: Workflow, reason: string) {
    const check = w.recoveryCheck;
    if (check && check.nextCheckAt > this.now()) return;
    const detail = `${RESULT_WAIT} (${reason})`;
    if (check && !check.reason.startsWith(RESULT_WAIT)) this.switchWait(w, "result");
    if ((w.recoveryCheck?.attempts ?? 0) < RESULT_WAIT_DEFERRALS) {
      this.deferObservation(w, detail, reason === "continue"
        ? "구현 담당이 작업을 이어가고 있습니다. 미결 조정 항목의 반영과 구현 결과를 기다립니다. " : "");
      return;
    }
    w.recoveryCheck = { ...w.recoveryCheck!, attempts: RESULT_WAIT_DEFERRALS + 1, lastCheckedAt: this.now(), reason: detail };
    // A flow the user already stopped keeps its state and gets no notice.
    if (w.status !== "active") return;
    w.status = "needs_input";
    w.asker = null;
    this.touch(w, `${detail}. 구현 담당 대화의 마지막 응답을 확인한 뒤 재개하세요.`);
  }
  private deferObservation(w: Workflow, reason: string, detailPrefix = "") {
    const attempts = (w.recoveryCheck?.attempts ?? 0) + 1;
    const waits = w.recoveryCheck?.waits;
    w.recoveryCheck = { attempts, reason, lastCheckedAt: this.now(), nextCheckAt: this.now() + transientDelay(attempts - 1),
      ...(waits ? { waits } : {}) };
    this.touch(w, `${detailPrefix}${reason} · 다음 이력 확인 ${new Date(w.recoveryCheck.nextCheckAt).toISOString()}`);
  }
  /**
   * design-stage3 D-3 (D4): a failure that cannot be linked to its delivered turn. Other contracts defer it as before,
   * without a bound. 교차개발 counts the checks of this wait (an early event changes neither the count nor the time) and
   * stops for the user after FAILURE_LINK_DEFERRALS of them; a resume counts from zero again. Nothing is sent again.
   */
  private deferUnlinkedFailure(w: Workflow, reason: string) {
    if (!crossLiveness(w)) { this.deferObservation(w, reason); return; }
    const check = w.recoveryCheck;
    const counted = !!check && (Object.values(UNLINKED_FAILURE) as string[]).includes(check.reason);
    if (counted && check!.nextCheckAt > this.now()) return;
    if (check && !counted) this.switchWait(w, "unlinked");
    if ((w.recoveryCheck?.attempts ?? 0) < FAILURE_LINK_DEFERRALS) { this.deferObservation(w, reason); return; }
    w.recoveryCheck = { ...w.recoveryCheck!, attempts: FAILURE_LINK_DEFERRALS + 1, lastCheckedAt: this.now(), reason };
    // A flow the user already stopped keeps its state, as the result wait does.
    if (w.status !== "active") return;
    w.status = "needs_input";
    w.asker = null;
    this.touch(w, `${reason} 이 확인을 ${FAILURE_LINK_DEFERRALS}회 미룬 뒤 자동 확인을 멈췄습니다. 대화의 오류·전달 내역을 확인하고 재개하거나 화면의 선택지를 고르세요.`);
  }
  /**
   * A check held by another reason gives way to the `kind` wait. Other contracts start that wait from zero, as before.
   * 교차개발 counts its two bounded waits apart (design-stage3 D-3): the count of the bounded wait it leaves is kept in
   * `waits` and `kind` goes on from its own kept count, so neither wait can reset the other's bound.
   */
  private switchWait(w: Workflow, kind: "result" | "unlinked") {
    const check = w.recoveryCheck!;
    if (!crossLiveness(w)) { w.recoveryCheck = null; return; }
    const waits = { ...check.waits };
    if (check.reason.startsWith(RESULT_WAIT)) waits.result = check.attempts;
    else if ((Object.values(UNLINKED_FAILURE) as string[]).includes(check.reason)) waits.unlinked = check.attempts;
    w.recoveryCheck = { attempts: waits[kind] ?? 0, reason: check.reason, lastCheckedAt: check.lastCheckedAt,
      nextCheckAt: check.nextCheckAt, waits };
  }
  private async stepWorkflow(w: Workflow) {
    if (w.recoveryCheck && this.now() < w.recoveryCheck.nextCheckAt) return;
    try {
      if ((await this.observe(w)) === false) return;
      await this.planReviewGate.followUpStep(w);
      await this.recover(w);
      await this.advance(w);
      this.tickFailures.delete(w.id);
      if (w.recoveryCheck && w.recoveryCheck.nextCheckAt <= this.now() &&
          !w.recoveryCheck.reason.startsWith("후속 검토 원본 확인 대기") && !resultWaitStopped(w.recoveryCheck)) w.recoveryCheck = null;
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
      // Contract 12 병렬·교차 (design-stage3 B-6): an archived or missing reviewer never pauses the task. Once its review is
      // not needed it is passed over; during the review it is recovered (recreated once, then unverified) and the step ends.
      // A follow-up review waiting on it recovers it the same way (C-5); between its rounds it is passed over too.
      if (member === w.reviewer && this.optionalReviewer(w) && (!snapshot || snapshot.archived)) {
        if (this.planReviewGate.followUpActive(w)) {
          if (await this.planReviewGate.followUpReviewerLost(w, "검증 대화가 보관되었거나 없습니다.")) return false;
          continue;
        }
        if (reviewSettled(w)) continue;
        await this.planReviewGate.recoverReviewer(w, "검증 대화가 보관되었거나 없습니다.");
        return false;
      }
      if (!snapshot) {
        member.usage = null;
        this.compressionReasons.set(member.id, compressionDecision(member.config.provider, await this.settings(), null).reason);
        this.deferObservation(w, "연결된 대화를 일시적으로 조회하지 못했습니다. 다시 확인합니다.");
        return false;
      }
      this.noteMember(w, member.id, snapshot.archived);
      if (snapshot.archived) {
        member.usage = null;
        this.recovery.stopQuota(w);
        w.transientPause = null;
        this.compressionReasons.set(member.id, compressionDecision(member.config.provider, await this.settings(), null).reason);
        w.status = "paused";
        this.touch(w, "연결된 대화가 보관되었거나 없어 자동 진행을 멈췄습니다.");
        // Like every other stop here: the rest of the step (recovery, delivery) must not run over this pause.
        return false;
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
    const delivery = this.resultDeliveries.get(w.id) ?? await this.protectPendingResult(w);
    if (delivery) {
      if (delivery.phase === "awaiting" || delivery.continuation) await this.readPendingResult(w, delivery);
      await this.publishCoordination(w, delivery, "observe");
      await this.releaseResultDelivery(w, delivery);
      return;
    }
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
  private pendingResultDelivery(w: Workflow) {
    return !w.inbox?.reconciled && this.port.readDeliveryTurn && w.mode === "federated" && w.plan && w.execute && w.pending?.role === "execute" && w.pending.phase === "execute"
      ? w.pending : null;
  }
  private startResultDelivery(w: Workflow, pending: Pending) {
    const delivery: ResultDelivery = {
      format: 1, workflowId: w.id, agentId: w.execute!.id, deliveryId: pending.id, deliveryHash: pending.deliveryHash,
      resultMessageId: null, receiptId: null, turnId: null, turnKey: null, outcome: null, phase: "awaiting", reviewDeliveryId: null,
      coordination: emptyCoordination(), coordinationAttempts: {}, failedCards: [], coordinationBoundary: false,
      continuedQuestions: [], continuation: null, endings: [],
    };
    this.resultDeliveries.set(w.id, delivery);
    return delivery;
  }
  private async protectPendingResult(w: Workflow) {
    const pending = this.pendingResultDelivery(w);
    if (!pending || pending.stage === "queued") return undefined;
    const delivery = this.startResultDelivery(w, pending);
    await this.save();
    return delivery;
  }
  private resultObservation(w: Workflow, delivery: ResultDelivery) {
    const pending = w.pending;
    if (delivery.ended || delivery.phase === "forwarding" || pending?.id !== delivery.deliveryId || pending.stage === "queued" ||
        w.execute?.id !== delivery.agentId) return;
    const continuation = delivery.continuation;
    if (continuation?.stage === "queued" || (!continuation && (delivery.phase !== "awaiting" || delivery.coordinationBoundary))) return;
    if (w.inbox && w.inbox.agentId !== delivery.agentId) return;
    const query = { agentId: delivery.agentId, deliveryId: continuation?.id ?? delivery.deliveryId,
      deliveryHash: continuation?.hash ?? delivery.deliveryHash };
    const eventKey = this.recovery.eventKey(pending.sourcePendingId ?? pending.id, query.deliveryId);
    return { pending, continuation, query, eventKey };
  }
  private async readPendingResult(w: Workflow, delivery: ResultDelivery, ended?: DeliveryQuery["ended"]) {
    const target = this.resultObservation(w, delivery);
    if (!target) return;
    const { pending, continuation, query, eventKey } = target;
    const knownDuplicate = this.recovery.hasDuplicate(w, eventKey);
    const read = this.port.readDeliveryTurn!;
    let duplicate = false;
    const attempt = async (observation?: DeliveryQuery["ended"]): Promise<DeliveryRead> => {
      try {
        const result = await read({ ...query, ended: observation && { turnId: observation.turnId, outcome: observation.outcome } });
        if (result.kind === "waiting" && verifiedDuplicateTurns(result)) duplicate = true;
        return result;
      } catch { return { kind: "waiting", reason: "read-failed" }; }
    };
    let observed = await attempt(ended ?? delivery.endings.at(-1));
    // Old lifecycle events may arrive after newer or unrelated turns. Only the port can bind an event to this receipt.
    if (observed.kind === "waiting" && !duplicate && !knownDuplicate && !ended &&
        (observed.reason === "completion-unproven" || observed.reason === "turn-ambiguous")) {
      for (const earlier of delivery.endings.slice(0, -1).reverse()) {
        const candidate = await attempt(earlier);
        if (candidate.kind === "settled" || duplicate) { observed = candidate; break; }
      }
      if (observed.kind === "waiting" && !duplicate && delivery.endings.length) observed = await attempt();
    }
    if (knownDuplicate && observed.kind === "settled") observed = { kind: "waiting", reason: "turn-ambiguous" };
    const diagnosed = duplicate || w.recoveryDiagnostics?.current?.eventKey === eventKey;
    if (observed.kind === "waiting") {
      if (diagnosed) this.recovery.observe(w, eventKey, "delivery-recovery", "wait", observed.reason,
        { unattended: false, duplicate: duplicate || undefined });
      if (observed.reason === "running") {
        if (w.recoveryCheck?.reason.startsWith(RESULT_WAIT)) {
          w.recoveryCheck = null;
          this.touch(w, "실행 담당이 계획을 실행하고 있습니다.");
        }
      } else {
        if (w.status === "active") w.asker = null;
        this.deferResultWait(w, observed.reason);
      }
      return;
    }
    const { history, outcome } = observed;
    const failure = delivery.endings.find(event => event.turnId === observed.turnId && event.outcome === outcome)?.failure;
    if (history.maintenance || !history.key) return;
    if (diagnosed) this.recovery.observe(w, eventKey, "delivery-recovery", outcome === "completed" ? "recover" : "decision",
      outcome === "completed" ? "original-received" : `turn-${outcome}`, {
        closed: true, duplicate: duplicate || undefined, ...(outcome === "completed" ? { receivedAt: this.now() } : {}),
      });
    let decision: Decision | undefined;
    if (outcome === "completed") {
      try { decision = parseDecision(history.text); } catch { /* Unstructured replies retain normal result handling. */ }
    }
    if (delivery.phase === "awaiting" && decision?.status === "continue" && !decision.coordination &&
        !w.processed.includes(history.key) && hasPendingCoordination(delivery.coordination)) {
      pending.stage = "sent";
      // The coordination request has an answer; retain its ID to read later automatic turns.
      delivery.coordinationBoundary = false;
      if (continuation) continuation.stage = "sent";
      this.deferResultWait(w, "continue");
      return;
    }
    // A stop made by the result wait's limit ends with the result it waited for; a pause or another wait stays.
    if (w.status === "needs_input" && !w.asker && resultWaitStopped(w.recoveryCheck)) {
      w.status = "active";
      this.touch(w, "구현 결과를 확인했습니다.");
    }
    w.recoveryCheck = null;
    pending.stage = "sent";
    if (continuation) delivery.continuation = null;
    if (w.processed.includes(history.key)) return;
    if (decision && await this.coordinationTurn(w, delivery, history, decision)) return;
    if (decision?.status === "result") {
      for (const item of delivery.coordination.items) {
        if (item.stage === "received" && item.deliveryId)
          this.acknowledgeCoordination(w, delivery, delivery.agentId, { itemId: item.itemId, deliveryId: item.deliveryId, applied: true });
      }
    }
    // The original report was already captured. A coordination-only turn cannot replace its evidence.
    if (delivery.phase === "captured") { await this.save(); return; }
    delivery.resultMessageId = query.deliveryId;
    delivery.receiptId = observed.receiptId;
    delivery.turnId = observed.turnId;
    delivery.turnKey = history.key;
    delivery.outcome = outcome;
    delivery.phase = "captured";
    w.inbox = {
      agentId: delivery.agentId, key: history.key, turnId: observed.turnId, text: history.text,
      failed: outcome === "completed" ? null : history.failed ?? failure?.message ?? (outcome === "canceled" ? "응답 중단" : "응답 실패"),
      failureCode: outcome === "failed" ? history.failureCode ?? failure?.code : undefined,
      failureObservedAt: outcome === "failed" ? failure?.observedAt ?? this.now() : undefined,
      compacted: history.compacted ?? false, canceled: outcome === "canceled", reviewerViolation: "", resumed: false, answers: true,
      evidence: history.evidence,
    };
    if (hasPendingCoordination(delivery.coordination))
      this.touch(w, "구현 결과를 보존했습니다. 미결 조정 항목의 수신과 반영을 기다립니다.");
    await this.save();
  }
  private async releaseResultDelivery(w: Workflow, delivery: ResultDelivery) {
    if (!delivery.turnKey || !w.processed.includes(delivery.turnKey) || w.inbox?.key === delivery.turnKey ||
      hasPendingCoordination(delivery.coordination) || delivery.continuation) return;
    if (delivery.phase === "forwarding" && (w.pending?.id !== delivery.reviewDeliveryId || w.pending?.stage !== "sent")) return;
    // A phase with a planner delivery must be durable in its own right before clearing the rollback guard.
    await this.save();
    // Closed records keep question history readable by builds that cannot recover the live continuation fields.
    delete delivery.continuedQuestions;
    delete delivery.coordinationRepairRequested;
    delivery.ended = true;
    await this.save();
  }
  async coordinationRole(agentId: string): Promise<"plan" | "execute" | null> {
    const w = (await this.db()).workflows.find(row => memberRole(row, agentId) !== null && row.contract >= 4 && !inertRecord(row));
    const role = w && memberRole(w, agentId);
    return role === "plan" || role === "execute" ? role : null;
  }
  private coordinationItems(id: string) {
    return [...(this.coordinationHistory.get(id) ?? []), ...(this.resultDeliveries.get(id)?.coordination.items ?? [])];
  }
  private coordinationCardKeys(id: string, failed = false): CoordinationKey[] {
    const delivery = this.resultDeliveries.get(id);
    return delivery?.coordination.outbox.flatMap(({ workflowId, approvalId, instructionId, itemId, kind, id }) =>
      kind === "show_card" && (!failed || delivery.failedCards.includes(id)) ? [{ workflowId, approvalId, instructionId, itemId }] : []) ?? [];
  }
  private coordinationScope(w: Workflow, instructionId: string) {
    const ownership = w.subagents?.plan;
    const targets = ownership ? [...ownership.branches.map(branch => branch.id), "main"] : ["main"];
    return {
      workflowId: w.id, instructionId, approvalId: w.subagents?.evidence?.approvalId ?? (w.approvedHold ? `hold-${w.approvedHold}` : instructionId),
      planAgentId: w.plan!.id, executeAgentId: w.execute!.id, targets,
      repositories: w.repositories.length ? w.repositories : [workFolder(w)],
      filesByTarget: ownership ? Object.fromEntries([...ownership.branches.map(branch => [branch.id, branch.files]), ["main", ownership.sharedFiles]]) : undefined,
    };
  }
  private canCoordinate(w: Workflow) {
    return !inertRecord(w) && w.contract >= 4 && w.mode === "federated" && !!w.plan && !!w.execute &&
      w.status !== "completed" && this.resultDeliveries.get(w.id)?.phase !== "forwarding";
  }
  private coordinationEvent(w: Workflow, delivery: ResultDelivery, caller: CoordinationCaller, event: CoordinationEvent, request?: CoordinationSubmit) {
    if (!authorizeCoordinationEvent(this.coordinationScope(w, delivery.deliveryId), caller, event, request)) return false;
    const next = transitionCoordination(delivery.coordination, event);
    if (next === delivery.coordination) return false;
    delivery.coordination = next;
    if (event.kind === "register" || event.kind === "answer") {
      const item = next.items.find(candidate => sameCoordinationKey(candidate, event));
      if (item?.deliveryId) delivery.coordinationAttempts[item.deliveryId] = "ready";
    }
    return true;
  }
  private registerCoordination(w: Workflow, agentId: string, input: CoordinationSubmit) {
    if (!this.canCoordinate(w)) return { ok: false as const, detail: "현재 구현 지시가 없습니다." };
    let delivery = this.resultDeliveries.get(w.id);
    const pending = this.pendingResultDelivery(w);
    if (!delivery && !pending) return { ok: false as const, detail: "현재 구현 지시가 없습니다." };
    const scope = this.coordinationScope(w, delivery?.deliveryId ?? pending!.id);
    const key = { workflowId: w.id, approvalId: scope.approvalId, instructionId: scope.instructionId, itemId: input.itemId };
    const role = input.payload.kind === "question" ? "execute" : "plan";
    const item: CoordinationItem = { ...key, sourceRole: role, sourceAgentId: agentId, targets: input.targets, payload: input.payload,
      stage: role === "execute" ? "open" : "ready", answer: null, deliveryId: null, receiptId: null };
    const event = { ...key, eventId: `register:${input.itemId}`, kind: "register" as const, item };
    const caller = { kind: "agent" as const, agentId };
    if (!authorizeCoordinationEvent(scope, caller, event, input))
      return { ok: false as const, detail: "현재 담당 역할과 승인된 대상·저장소·파일에 해당하는 요청만 등록할 수 있습니다." };
    const existing = this.coordinationItems(w.id).find(current => sameCoordinationKey(current, item));
    if (existing) {
      const same = existing.sourceAgentId === agentId && JSON.stringify([existing.targets, existing.payload]) === JSON.stringify([item.targets, item.payload]);
      return same ? { ok: true as const, itemId: item.itemId, detail: "등록된 항목입니다." }
        : { ok: false as const, detail: "이 항목 ID는 이미 다른 요청에 사용됐습니다." };
    }
    delivery ??= this.startResultDelivery(w, pending!);
    if (!this.coordinationEvent(w, delivery, caller, event, input)) return { ok: false as const, detail: "항목을 등록하지 못했습니다." };
    if (role === "execute") delete delivery.coordinationRepairRequested;
    return { ok: true as const, itemId: item.itemId, detail: "항목을 등록했습니다." };
  }
  private scheduleCoordination(w: Workflow) {
    void this.serial(async () => {
      const delivery = this.resultDeliveries.get(w.id);
      if (this.stopped || !delivery) return;
      await this.publishCoordination(w, delivery, "event");
      await this.advance(w);
    }).catch(error => console.error("role-workflow: coordination delivery:", error));
  }
  coordinationSubmit(agentId: string, input: unknown) {
    return this.serial(async () => {
      const parsed = coordinationSubmitSchema.safeParse(input);
      const w = (await this.db()).workflows.find(row => memberRole(row, agentId) !== null);
      if (!w || !parsed.success) return { ok: false, detail: "질문 또는 보완 항목의 담당과 입력을 확인하세요." };
      const result = this.registerCoordination(w, agentId, parsed.data);
      if (result.ok) { await this.save(); this.scheduleCoordination(w); }
      return result;
    });
  }
  coordinationCheckpoint(agentId: string) {
    return this.serial(async () => {
      const w = (await this.db()).workflows.find(row => row.execute?.id === agentId);
      if (!w || !this.canCoordinate(w)) return { ok: false, detail: "현재 구현 담당만 작업 경계에서 확인할 수 있습니다.", items: [] };
      const items = this.resultDeliveries.get(w.id)?.coordination.items ?? [];
      return { ok: true, items: items.filter(item => item.stage !== "open" && item.stage !== "applied" && item.stage !== "cancelled") };
    });
  }
  private acknowledgeCoordination(w: Workflow, delivery: ResultDelivery, agentId: string, input: z.output<typeof coordinationAckSchema>) {
    const item = delivery.coordination.items.find(row => row.itemId === input.itemId && row.deliveryId === input.deliveryId);
    if (!item) return false;
    const kind = input.applied ? "applied" : "received";
    if (item.stage === "applied" || (!input.applied && item.stage === "received")) return true;
    const { workflowId, approvalId, instructionId, itemId } = item;
    const key = { workflowId, approvalId, instructionId, itemId };
    if (!this.coordinationEvent(w, delivery, { kind: "agent", agentId }, { ...key, kind,
      eventId: `${kind}:${input.deliveryId}`, deliveryId: input.deliveryId, receiptId: input.deliveryId })) return false;
    delete delivery.coordinationAttempts[input.deliveryId];
    return true;
  }
  coordinationAck(agentId: string, input: unknown) {
    return this.serial(async () => {
      const parsed = coordinationAckSchema.safeParse(input);
      const w = (await this.db()).workflows.find(row => row.execute?.id === agentId);
      const delivery = w && this.resultDeliveries.get(w.id);
      if (!w || !delivery || !parsed.success || !this.canCoordinate(w) || !this.acknowledgeCoordination(w, delivery, agentId, parsed.data))
        return { ok: false, detail: "현재 구현 지시의 실제 전달 ID와 수신·반영 순서를 확인하세요." };
      await this.save(); this.scheduleCoordination(w);
      return { ok: true, detail: parsed.data.applied ? "반영을 기록했습니다." : "수신을 기록했습니다." };
    });
  }
  coordinationAnswer(workflowId: string, input: unknown) {
    return this.serial(async () => {
      const parsed = coordinationAnswerSchema.safeParse(input);
      const w = (await this.db()).workflows.find(row => row.id === workflowId);
      const delivery = w && this.resultDeliveries.get(w.id);
      if (!w || !delivery || !parsed.success || !this.canCoordinate(w)) return { ok: false, detail: "현재 지시에서 답할 수 있는 질문이 없습니다." };
      const { approvalId, instructionId, itemId, replyId, value } = parsed.data;
      const key = { workflowId, approvalId, instructionId, itemId };
      const previous = this.coordinationItems(w.id).find(item => item.answer?.replyId === replyId);
      if (previous) {
        const same = sameCoordinationKey(previous, key) && JSON.stringify(previous.answer?.value) === JSON.stringify(value);
        return { ok: same, detail: same ? "이미 같은 답변을 기록했습니다." : "이미 사용한 회신 ID입니다." };
      }
      if (!this.coordinationEvent(w, delivery, { kind: "user" }, { ...key, eventId: `answer:${replyId}`, kind: "answer", answer: { replyId, value } }))
        return { ok: false, detail: "현재 승인 회차·질문과 선택지를 확인하세요." };
      await this.save(); this.scheduleCoordination(w);
      return { ok: true, detail: "답변을 기록했습니다." };
    });
  }
  private async hasPushApprovalInput(w: Workflow, decision: Decision, text: string) {
    const prose = proseArtifacts(text);
    if (prose.invalidTargets) return false;
    let targets = decision.pushTargets ?? prose.pushTargets;
    if (!targets) {
      const request = w.managedPush;
      // A completion declaration can refer to this task's current approval preview.
      // The preview by itself says nothing about an unrelated question in this turn.
      if (parseProgress(text) !== "done" || w.invalidTargets || request?.state !== "prepared" ||
          request.workflowId !== w.id || request.epoch !== w.pushEpoch ||
          pushReviewKey(request.targets) !== pushReviewKey(w.pushTargets)) return false;
      targets = w.pushTargets;
    }
    if (!targets.length) return false;
    try {
      const resolved = await resolvedPushTargets(this.probe, w.cwd, targets);
      if (outsideScope(w, resolved)) return false;
      const commits = await Promise.all(
        resolved.map(({ repository, commit }) => this.probe?.hasCommit?.(repository, commit)),
      );
      return commits.every(found => found === true);
    } catch {
      return false;
    }
  }
  private async coordinationTurn(w: Workflow, delivery: ResultDelivery, history: History, decision: Decision) {
    if (!this.canCoordinate(w)) return false;
    const event = decision.coordination;
    let asksForInput = false;
    if (!event) {
      if (decision.status !== "input") return false;
      const summary = decision.summary.trim();
      const body = history.text.slice(0, history.text.lastIndexOf("<paseo-workflow>")).trim();
      asksForInput = !!(decision.next.trim() || (summary && summary !== decision.status) || body);
      if ((!asksForInput && !hasPendingCoordination(delivery.coordination)) ||
          (await this.port.inspect(delivery.agentId).catch(() => null))?.permission ||
          await this.hasPushApprovalInput(w, decision, history.text)) return false;
    }
    const resultTurn = decision.status === "result";
    if (!resultTurn) {
      this.seen(w, history.key);
      if (delivery.phase === "awaiting" && w.inbox?.agentId === delivery.agentId) w.inbox = null;
      w.asker = null;
    }
    delivery.coordinationBoundary = true;
    if (event?.kind === "register") {
      const result = this.registerCoordination(w, delivery.agentId, event.submit);
      if (result.ok) {
        const continued = delivery.continuedQuestions ??= [];
        if (!resultTurn && event.continueIndependent && !continued.includes(result.itemId)) {
          continued.push(result.itemId);
          this.queueCoordinationContinuation(delivery, `question:${result.itemId}`, "답에 의존하지 않는 작업을 계속하세요.");
          this.touch(w, "구현 담당 질문을 등록했습니다. 답에 의존하지 않는 작업은 계속할 수 있습니다.");
        } else if (!resultTurn) this.touch(w, "구현 담당이 작업 경계에서 미결 항목을 기다리고 있습니다.");
      } else if (!resultTurn) this.requestCoordinationRepair(w, delivery, history.key, result.detail);
    } else if (event?.kind === "ack") {
      const before = delivery.coordination;
      const received = this.acknowledgeCoordination(w, delivery, delivery.agentId, { ...event.ack, applied: false });
      const applied = received && (!event.ack.applied || this.acknowledgeCoordination(w, delivery, delivery.agentId, event.ack));
      if (!resultTurn && delivery.phase !== "captured" && applied && delivery.coordination !== before &&
          (!event.ack.applied || !hasPendingCoordination(delivery.coordination)))
        this.queueCoordinationContinuation(delivery, history.key, "현재 지시의 나머지 작업을 마치면 구현 결과를 제출하세요.");
      if (!resultTurn) this.touch(w, applied ? "구현 담당이 작업 경계에서 조정 항목을 확인했습니다."
        : "현재 지시의 조정 항목과 실제 전달 ID를 다시 확인하세요.");
    } else if (asksForInput) {
      this.requestCoordinationRepair(w, delivery, history.key);
    } else {
      this.touch(w, "구현 담당이 작업 경계에서 미결 항목을 기다리고 있습니다.");
    }
    if (!resultTurn) await this.save();
    return !resultTurn;
  }
  private requestCoordinationRepair(w: Workflow, delivery: ResultDelivery, key: string, problem = "") {
    if (delivery.coordinationRepairRequested) {
      // design-stage3 D-3 (D3): 교차개발 does not wait quietly for a question that never comes structured; the user answers
      // with 'answer_executor' (or takes the last turn with 'accept_result'). A user's pause stays as it is.
      if (crossLiveness(w) && w.status === "active") {
        w.status = "needs_input";
        w.asker = null;
        this.touch(w, "구현 담당이 사용자 결정 질문을 두 번 구조화하지 못했습니다. 구현 대화의 질문을 읽고 화면의 '구현 담당에게 답 보내기'로 답하세요.");
        return;
      }
      this.touch(w, "구조화된 사용자 결정 질문의 등록을 기다립니다.");
      return;
    }
    delivery.coordinationRepairRequested = true;
    this.queueCoordinationContinuation(delivery, `repair:${key}`, (problem ? `${problem}\n` : "") +
      "방금 요청한 사용자 결정의 질문 ID, 대상 작업, 질문, 선택지별 ID·표시 이름·영향을 구조화하세요. coordination_submit 또는 상태 블록의 coordination({kind:\"register\",submit:{itemId,targets,payload}})로 등록하세요. " +
      "제품 결정은 사용자가 답하기 전까지 가정하지 마세요. 답에 의존하지 않는 작업을 계속하고 이미 질문을 등록했다면 기존 질문 ID를 사용하세요.");
    this.touch(w, "구현 담당에게 사용자 결정 질문의 구조화 보완을 요청했습니다.");
  }
  private queueCoordinationContinuation(delivery: ResultDelivery, key: string, instruction: string) {
    const id = `coordination-${createHash("sha256").update(JSON.stringify([delivery.deliveryId, key])).digest("hex")}`;
    const prompt = `${instruction}\n기존 승인 범위를 지키고 끝낸 작업을 반복하지 마세요.\n전달 ID: ${id}`;
    delivery.continuation = { id, prompt, hash: createHash("sha256").update(prompt).digest("hex"), stage: "queued" };
  }
  private async publishCoordination(w: Workflow, delivery: ResultDelivery, origin: "event" | "ended" | "observe") {
    for (const effect of delivery.coordination.outbox) {
      if (effect.kind !== "show_card" || !this.port.showCoordinationCard || !w.plan) continue;
      const { workflowId, approvalId, instructionId, itemId } = effect;
      try { await this.port.showCoordinationCard(w.plan.id, { workflowId, approvalId, instructionId, itemId }); }
      catch {
        if (!delivery.failedCards.includes(effect.id)) {
          delivery.failedCards.push(effect.id);
          await this.save();
        }
        continue;
      }
      delivery.failedCards = delivery.failedCards.filter(id => id !== effect.id);
      delivery.coordination = completeCoordinationEffect(delivery.coordination, effect.id);
      await this.save();
    }
    const continuation = delivery.continuation;
    if (w.status !== "active" || w.pending?.stage !== "sent") return;
    // A continuation and a previously attempted reply can both have independent receipt evidence.
    for (const item of delivery.coordination.items) {
      const id = item.deliveryId;
      if (item.stage !== "ready" || !id || delivery.coordinationAttempts[id] !== "sending") continue;
      const history = await this.port.history(delivery.agentId, id).catch(() => null);
      const receipt = history && this.deliveryReceipt({ id, deliveryHash: continuation?.id === id ? continuation.hash : undefined }, history);
      if (receipt) await this.recordCoordinationSent(w, delivery, item, id, receipt);
    }
    const ready = delivery.coordination.items.find(item => item.stage === "ready" && item.deliveryId &&
      delivery.coordinationAttempts[item.deliveryId] !== "sent" && delivery.coordinationAttempts[item.deliveryId] !== "sending");
    if (!ready && continuation?.stage !== "queued") return;
    const snapshot = await this.port.inspect(delivery.agentId).catch(() => null);
    if (!snapshot || snapshot.archived || snapshot.permission) return;
    const idle = this.quiet(snapshot) && snapshot.status !== "error";
    if (continuation?.stage === "queued" && idle) {
      continuation.stage = "sending";
      await this.save();
      try { await this.port.send(delivery.agentId, continuation.prompt, continuation.id); }
      catch { this.touch(w, "구현 담당 계속 요청의 전달 확인을 기다립니다."); await this.save(); return; }
      continuation.stage = "sent";
      await this.save();
      return;
    }
    // A continuation is sent at a coordination boundary. A settled plain continue leaves that boundary,
    // keeping the same query ID until a new message is sent. An unanswered continuation still owns the floor.
    const afterContinue = delivery.phase === "awaiting" && (continuation
      ? !delivery.coordinationBoundary && continuation.stage === "sent"
      : w.recoveryCheck?.reason === `${RESULT_WAIT} (continue)`);
    if (!ready || (continuation && !afterContinue)) return;
    const id = ready.deliveryId!;
    const wake = idle && (afterContinue || delivery.coordinationBoundary || delivery.phase === "captured");
    const attempt = delivery.coordinationAttempts[id];
    if (origin === "observe" && ((!wake && !afterContinue) || attempt !== "ready" && attempt !== "unsupported")) return;
    if (idle && !wake || !idle && (!this.port.steer || attempt === "unsupported")) return;
    const answer = ready.answer?.value;
    const option = answer && "optionId" in answer && ready.payload.kind === "question"
      ? ready.payload.options.find(choice => choice.id === answer.optionId) : undefined;
    const answerText = answer ? ("text" in answer ? answer.text : option?.label ?? answer.optionId) : "";
    const prompt = `승인 범위 안의 조정 항목을 확인하세요. 현재 승인·파일·권한·푸시 범위는 그대로 적용합니다.\n대상 작업: ${ready.targets.join(", ")}\n조정 항목 ID: ${ready.itemId}\n${ready.payload.text}` +
      (answerText ? `\n사용자 답변: ${answerText}` : "") +
      `\ncoordination_ack로 수신을 기록하고, 실제 반영 후 applied=true를 기록하세요. 도구가 없으면 상태 블록의 coordination({kind:"ack",ack:{itemId,deliveryId,applied}})를 사용하세요.\n전달 ID: ${id}`;
    delivery.coordinationAttempts[id] = "sending";
    if (wake) {
      delivery.coordinationBoundary = true;
      delivery.continuation = { id, prompt, hash: createHash("sha256").update(prompt).digest("hex"), stage: "sending" };
      if (afterContinue && w.recoveryCheck?.reason.startsWith(RESULT_WAIT)) w.recoveryCheck = null;
    }
    await this.save();
    let submitted = false;
    try {
      if (wake) { await this.port.send(delivery.agentId, prompt, id); submitted = true; }
      else {
        const result = await this.port.steer!(delivery.agentId, prompt, id);
        if (result === "unsupported") {
          delivery.coordinationAttempts[id] = "unsupported";
          await this.save();
          return;
        }
        submitted = result === "submitted";
      }
    } catch { /* A stored attempt can only be resolved with receipt evidence or an explicit acknowledgment. */ }
    if (!submitted) {
      this.touch(w, "조정 항목 전달 확인을 기다립니다.");
      await this.save();
      return;
    }
    await this.recordCoordinationSent(w, delivery, ready, id, id);
  }
  private async recordCoordinationSent(w: Workflow, delivery: ResultDelivery, item: CoordinationItem, id: string, receiptId: string) {
    const { workflowId, approvalId, instructionId, itemId } = item;
    if (delivery.continuation?.id === id) delivery.continuation.stage = "sent";
    delivery.coordinationAttempts[id] = "sent";
    this.coordinationEvent(w, delivery, { kind: "host" }, { workflowId, approvalId, instructionId, itemId,
      kind: "sent", eventId: `sent:${id}`, deliveryId: id, receiptId });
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
      this.deferUnlinkedFailure(w, UNLINKED_FAILURE.turn);
      return null;
    }
    if (snapshot.status === "error" && history.failed === null) {
      this.deferUnlinkedFailure(w, UNLINKED_FAILURE.cause);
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
    if (this.resultDeliveries.has(w.id) || this.pendingResultDelivery(w)) return false;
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
    this.lowerRequestedApproval(w);
  }
  private limitDetail(w: Workflow): string {
    return `왕복 한도 도달: 계획·실행 반복 또는 자동 응답 한도에 도달했습니다.\n마지막 계획 요약: ${w.lastPlan.slice(0, 300)}\n마지막 실행 결과 요약: ${w.lastResult.slice(0, 300)}`;
  }
  private async context(w: Workflow, member: Member): Promise<string> {
    const settings = await this.settings();
    const full = !member.lastTurnKey || member.compactedForTurn === member.lastTurnKey;
    const planner = member === w.plan;
    let mode = directsChildren(w) ? `현재 계획 대화의 ${w.startSelection!.mode === "single" ? "단일" : "병렬"} 위임 개발`
      : w.mode === "general" ? "일반개발" : w.subagents ? "병렬개발(연합개발 · 구현 담당이 갈래마다 하위 에이전트 사용)" : "연합개발";
    let role = planner ? directing(w) ? "하위 에이전트 배정·통합 지휘 담당" : "기획·설계·검증 담당"
      : member === w.reviewer ? "읽기 전용 계획 검증 담당" : "구현·자체 시험 담당";
    // Contract 12 names the start screen's method. 병렬개발 has no implementer to receive next (R9).
    let ownNext = "";
    if (w.contract === 12) {
      const method = startMethod(w);
      mode = method === "solo" ? "단독개발"
        // The reviewer reads the same method, but the work belongs to the planning conversation, not to it.
        : method === "parallel" ? `병렬개발(${planner ? "이 대화" : "계획 대화"}가 계획·하위 에이전트 구현·통합·점검)`
        : method === "cross" ? `교차개발 · ${w.startChoice?.build === "parallel" ? "병렬모델구현(구현 담당이 같은 모델의 하위 에이전트 사용)" : "단일모델구현"}`
        : "방식 미정(시작 화면 대기)";
      role = member === w.reviewer ? "읽기 전용 계획 검증 담당"
        : !planner ? "구현·자체 시험 담당"
        : method === null ? "시작 지시 대기"
        : method === "solo" ? "조사·구현·자체 점검 담당"
        : method === "parallel" ? w.phase === "execute" ? "구현·통합·점검 담당" : "계획 담당"
        : "기획·설계·검증 담당";
      if (method === "parallel" && planner) ownNext = "상태 블록 next는 이 대화 자신의 다음 행동입니다.\n";
    }
    const scope = w.startSelection?.scope ?? w.startChoice?.scope;
    const memories = w.memories.filter((item) => full || item.sequence > member.rememberedThrough);
    const constraints = Object.entries(w.constraints)
      .filter(([id]) => full || !id.startsWith("remember:"))
      .map(([, text]) => text);
    const remembered = [...new Set([...constraints, ...memories.map((item) => item.text)])];
    return (
      `작업 ID: ${w.id}\n` +
      (scope ? `사용자가 승인한 작업 범위: ${scope}\n` : "") +
      `진행 방식: ${mode} · 이 대화의 역할: ${role}\n` +
      ownNext +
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

  /** `recovered` counts the reviewer recoveries this call already made (design-stage3 B-4: recreate once, then unverified). */
  private async advance(w: Workflow, recovered = 0) {
    if (this.stopped || w.status !== "active" || w.generalTransition || inertRecord(w)) return;
    if (this.recovery.candidate(w) && !w.quotaPause && !w.transientPause) return;
    const reviewingKey = w.planConflict?.stage === "review" ? w.planConflict.key : undefined;
    try {
      const forwarding = this.resultDeliveries.get(w.id);
      const pending = w.pending;
      if (forwarding?.phase === "forwarding" && pending?.id === forwarding.reviewDeliveryId &&
          w.plan && w.inbox?.agentId === w.plan.id && w.inbox.failureTurnId !== undefined) {
        if (pending.stage === "sending") {
          if (!(await this.confirmDelivery(pending, w.plan, { workflow: w, delivery: forwarding }))) return;
        } else await this.releaseResultDelivery(w, forwarding);
      }
      if (w.inbox) await this.consumeInbox(w);
      const delivery = this.resultDeliveries.get(w.id);
      if (delivery) await this.releaseResultDelivery(w, delivery);
      if (w.status !== "active") {
        await this.save();
        return;
      }
      if (delivery?.coordinationBoundary && !delivery.continuation && w.pending?.id === delivery.deliveryId &&
          w.pending.stage === "sent") return;
      if (capabilities(w).standalone) {
        await this.deliver(w);
        return;
      }
      await this.prepareMember(w, "plan");
      await this.prepareMember(w, "execute");
      if (w.reviewSelection.enabled && w.planReview.stage !== "done" && !(reviewNeverStalls(w) && reviewSettled(w)))
        await this.prepareMember(w, "reviewer");
      await this.deliver(w);
    } catch (caught) {
      let error = caught;
      // Contract 12 병렬·교차: an unusable reviewer goes to the review's recovery instead of stopping the task. Two
      // recoveries settle it (recreated, then unverified); a third failure, or a failed recovery, stops as before.
      if (error instanceof ReviewerUnavailable && reviewNeverStalls(w) && recovered < 2) {
        try {
          await this.planReviewGate.recoverReviewer(w, error.message);
          await this.save();
          if (w.status === "active") await this.advance(w, recovered + 1);
          return;
        } catch (failed) {
          error = failed;
        }
      }
      const failure = error instanceof Error ? error.message : String(error);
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
        try { current.config.modeId = await this.planReviewGate.validate(w, w.reviewSelection); }
        catch (error) { throw reviewerUnavailable(error); }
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
      const titleMarker = (await this.settings()).titleMarker;
      try {
        current.workspaceId = await this.port.create(
          w,
          role,
          current,
          titleMarker,
        );
      } catch (error) {
        throw role === "reviewer" ? reviewerUnavailable(error) : error;
      }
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
    const reviewRetry = channel ? stagedReviewRetry(w.followUp) : undefined;
    if (reviewRetry && (!this.port.readDeliveryTurn || !reviewCanProceed(w) ||
        (reviewRetry.agentId && reviewRetry.agentId !== w.reviewer?.id) || reviewerQuotaBlocked(w, this.now()))) return;
    const primaryExecute = !channel && this.pendingResultDelivery(w) === pending;
    const resultDelivery = !channel && this.resultDeliveries.get(w.id);
    const primaryReview = !!resultDelivery && resultDelivery.phase === "forwarding" && resultDelivery.reviewDeliveryId === pending.id;
    if (pending.role === "reviewer" && !channel) {
      if (w.planReview.stage === "done" || !w.reviewSelection.enabled) return;
      const mode = await this.planReviewGate.validate(w, w.reviewSelection).catch(error => { throw reviewerUnavailable(error); });
      if (w.reviewer?.config.modeId !== mode) throw new ReviewerUnavailable("검증 대화의 읽기 전용 모드가 바뀌었습니다.");
    }
    // A reviewer that cannot be used is a ReviewerUnavailable (same sentence); contract 12 recovers it (design-stage3 B-4).
    const Unusable = pending.role === "reviewer" ? ReviewerUnavailable : Error;
    const member = w[pending.role];
    if (!member) throw new Unusable("다음 담당 대화가 없습니다.");
    if (!member.workspaceId) return;
    const snapshot = await this.port.inspect(member.id);
    if (!snapshot || snapshot.archived) throw new Unusable("다음 담당 대화를 사용할 수 없습니다.");
    if (pending.role === "reviewer" && snapshot.config?.modeId && snapshot.config.modeId !== member.config.modeId)
      throw new ReviewerUnavailable("검증 대화의 실제 읽기 전용 모드가 바뀌었습니다.");
    if (pending.stage === "sending") {
      if (primaryReview) {
        await this.confirmDelivery(pending, member, { workflow: w, delivery: resultDelivery });
      } else if (primaryExecute) {
        try { await this.confirmDelivery(pending, member); }
        catch {
          this.deferResultWait(w, "receipt-missing");
        }
      } else await this.confirmDelivery(pending, member);
      return;
    }
    const recovery = reviewRetry ? reviewerRecovery(w) : w.quotaPause ?? w.transientPause;
    const retryingFailure = !!pending.retry && (!!reviewRetry || this.recoveryRetryIds.has(pending.id) ||
      recovery?.role === pending.role && recovery.sourcePendingId === (pending.sourcePendingId ?? null));
    if (!this.receptive(snapshot, retryingFailure)) return;
    const standalone = capabilities(w).standalone;
    const quotaRetry = retryingFailure && recovery === w.quotaPause ? w.quotaPause : null;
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
    const childAssignment = directing(w) && pending.role === "plan";
    const dispatchPick = w.startSelection?.branchDefault ?? w.startSelection?.workerChoice;
    if (childAssignment && pending.instruction && (!dispatchPick ||
        !await this.port.currentDelegationAvailable?.(member.id, dispatchPick).catch(() => false))) {
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, "위임 직전 현재 대화의 하위 에이전트 실행 권한과 모델·추론을 확인하지 못했습니다.");
      await this.save();
      return;
    }
    if (childAssignment && await resolvedFolder(snapshot.cwd) !== await resolvedFolder(workFolder(w))) {
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, "현재 계획 대화가 승인된 작업 폴더에서 위임할 수 없습니다. 기존 대화와 파일을 보존했습니다.");
      await this.save();
      return;
    }
    const finalDirectedReview = directsChildren(w) && pending.role === "plan" && pending.phase === "review";
    // 병렬개발's start instruction: the planner itself writes from here; it waits only while another flow really writes.
    const selfStart = selfBuilds(w) && pending.role === "plan" && pending.instruction;
    if ((pending.role === "execute" || childAssignment || finalDirectedReview || selfStart) && !(await this.clearToExecute(w, pending))) return;
    if (standalone && await this.busyWriter(w)) return;
    if (quotaRetry?.failedTurnId && !reviewRetry) {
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
    if (reviewRetry) {
      const latest = await this.port.history(member.id).catch(() => null);
      if (latest?.turnId !== reviewRetry.turnId || !latest.messageIds.includes(reviewRetry.receiptId ?? reviewRetry.deliveryId)) {
        if (recovery?.followUp) {
          // The channel still owns this staged ID. Keep its existing reservation in
          // charge until a due preflight proves the previous turn is still the last one.
          w.status = "paused";
        }
        this.deferFollowUpReview(w, latest?.turnId ? "later-turn" : "completion-unproven");
        return;
      }
      if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기")) w.recoveryCheck = null;
    }
    const parallelEvidence = pending.role === "execute" || childAssignment || selfStart ? w.subagents?.evidence : undefined;
    if (parallelEvidence && parallelEvidence.baseline === undefined) {
      const baseline = await this.probe?.captureSubagentBaseline?.(workFolder(w)).catch(() => null) ?? null;
      if (childAssignment) {
        const docs = baseline ? this.subagentDocumentPaths(w, baseline.root) : [];
        const owners = w.subagents?.plan?.branches.flatMap(branch => branch.files) ?? [];
        if (!baseline || baseline.dirty.some(([file]) => owners.some(owner => within(owner, file)) ||
            !docs.some(doc => within(doc, file)))) {
          w.status = "needs_input";
          w.asker = "plan";
          this.touch(w, "위임 전 Git 기준에 기존 미커밋 변경이 있거나 기준을 확인하지 못했습니다. 기존 파일을 보존하고 지시를 보내지 않았습니다.");
          await this.save();
          return;
        }
      }
      parallelEvidence.baseline = baseline;
    }
    pending.rememberedThrough = w.memorySequence;
    if (!standalone && !pendingCharged(pending)) w.turns++;
    pending.budgetCharged = !standalone;
    pending.sourcePendingId ??= pending.id;
    pending.stage = "sending";
    this.recoveryRetryIds.delete(pending.id);
    const guarded = primaryExecute || primaryReview;
    const childDispatch = w.contract === 11 && (childAssignment || pending.role === "execute") &&
      !!w.delegatedExecution?.assignments.length;
    const initialDispatch = childDispatch && !pending.retry && w.delegatedExecution!.assignments.every(a => a.deliveryId === pending.id);
    const claudeChildren = initialDispatch && this.executorProvider(w) === "claude";
    const childTools = claudeChildren
      ? "각 갈래를 같은 메시지의 동기 Agent 도구 호출로 배정하세요(run_in_background=false). 자식은 Write/Edit로 파일을 변경합니다."
      : "각 갈래의 spawn_agent에 선택한 모델·추론을 명시하세요. 자식은 파일 변경 도구를 사용합니다.";
    // Codex children change files with apply_patch, which the provider records; only Claude children get the rule line.
    const childLines = claudeChildren
      ? "각 자식에게 배정한 지시에 자기 갈래의 paseo-assignment 줄과 모든 자식 공통의 paseo-child-rule 줄을 그대로 넣으세요."
      : "각 자식에게 배정한 지시에 자기 갈래의 paseo-assignment 줄을 그대로 넣으세요.";
    const writeDelivery = (childAssignment || finalDirectedReview) && w.delegatedExecution?.assignments[0]?.deliveryId;
    const tracked = !!channel || guarded || childAssignment || !!writeDelivery;
    // Refused push targets ride on an unfingerprinted host message to their reporter; they stay queued until the send
    // succeeds, and the save after it records them as noted.
    const pushNote = tracked || standalone || pending.role === "reviewer" ? { reasons: [], text: "" } : this.pushNote(w, member.id);
    if (!tracked) await this.save();
    const continuation = "현재 대화의 상태와 이미 끝낸 작업을 확인하고 사용 한도에 막힌 지점부터 이어가세요. 완료한 명령·변경·푸시를 반복하지 말고, 새 질문이나 승인이 필요하면 기다리세요.";
    const simpleStart = standalone && soloStart(w) && !pending.retry;
    const prompt = standalone ? (simpleStart ? pending.prompt : continuation) : (await this.context(w, member)) +
      (quotaRetry ? "\n사용 한도 복구: " + continuation : "") + "\n이번 지시:\n" + (childDispatch && pending.retry
        ? this.childRepair(w, ["이전 지시의 실행 결과를 확인하고 보고하세요."]) : pending.prompt) +
      ((pending.role === "execute" || childAssignment) && w.subagents?.plan && (!contract11(w) || initialDispatch)
        ? "\n\n" + subagentAssignment(w.subagents.plan, w.subagents.choices, this.executorProvider(w), w.contract === 12 ? "advisory" : "strict") +
          (w.contract === 11 ? "\n" + childTools + " 부모는 자식 실행 중에는 제공자의 자식 완료 영수증을 기다리세요. 셸 조회, 파일 편집, 시험과 커밋은 모든 자식의 완료 영수증을 받은 뒤에 실행하세요. 갈래마다 자식을 한 번만 만들고 결과를 수신한 뒤 result로 보고하세요. " +
            CHILD_FOLLOW_UP + " " + childLines + "\n" +
            w.delegatedExecution?.assignments.map(a => `paseo-assignment ${a.deliveryId} ${a.branch}`).join("\n") +
            (claudeChildren ? "\n" + CHILD_RULE : "") : "") : "") +
      (primaryExecute && w.contract >= 4 ? `\n조정 대상 작업 ID: ${this.coordinationScope(w, pending.id).targets.join(", ")}. 사용자 제품 결정은 coordination_submit으로 질문을 등록하고, 독립 작업을 계속하세요. 작업 경계에서 coordination_checkpoint를 확인하고 실제 수신과 반영을 coordination_ack로 각각 기록하세요.` : "");
    const delivery = tracked ? prompt + "\n전달 ID: " + pending.id : prompt + pushNote.text;
    if (tracked) {
      pending.deliveryHash = createHash("sha256").update(delivery).digest("hex");
      if (writeDelivery && w.delegatedExecution) {
        const db = await this.db();
        db.childWriteDeliveries ??= {};
        const active = db.childWriteDeliveries[w.id];
        if (active && active !== writeDelivery) throw new Error("이전 자식 배정이 아직 파일을 쓸 수 있습니다.");
        if (initialDispatch) w.delegatedExecution.deliveryHash = pending.deliveryHash;
        delete w.delegatedExecution.settledWriteDelivery;
        db.childWriteDeliveries[w.id] = writeDelivery;
        // The ordinary state save below must finish before transport. Older writers only accept version 1.
        db.version = 2;
      }
      if (primaryExecute) {
        const protection = resultDelivery || this.startResultDelivery(w, pending);
        protection.deliveryHash = pending.deliveryHash;
      }
      await this.save();
    }
    // A save that isolated the task (its child write entry no longer matches) stops the send; the stage stays
    // "sending", which a later look confirms against history instead of treating the delivery as sent.
    if (w.status !== "active") return;
    try { await this.port.send(member.id, delivery, pending.id); }
    catch (error) {
      if (!guarded) throw error;
      if (primaryReview) this.deferObservation(w, `${REVIEW_RECEIPT_WAIT} (read-failed)`);
      else this.deferResultWait(w, "read-failed");
      await this.save();
      return;
    }
    // Only an untracked delivery carries a note; the save at the end of this delivery records it.
    this.settlePushNote(w, member.id, pushNote.reasons);
    if (primaryReview) {
      await this.confirmDelivery(pending, member, { workflow: w, delivery: resultDelivery });
      return;
    }
    pending.stage = "sent";
    member.rememberedThrough = pending.rememberedThrough;
    const descriptions = {
      plan: "계획 담당이 계획을 작성하고 있습니다.",
      execute: "실행 담당이 계획을 실행하고 있습니다.",
      review: REVIEW_IN_PROGRESS,
    };
    // A note to the planner during the executor's phase is not the executor working.
    const answering = pending.role === "plan" && pending.phase === "execute";
    if (channel) {
      await this.save();
      return;
    }
    this.touch(
      w,
      simpleStart ? (w.contract === 12 ? "현재 대화에서 단독개발을 시작했습니다." : "현재 대화에서 단순 개발을 시작했습니다.") :
        standalone ? "같은 대화에서 사용 한도로 중단된 작업을 이어가고 있습니다." :
        childAssignment ? "현재 계획 대화가 하위 에이전트의 구현을 지휘하고 있습니다." :
        selfStart ? "현재 대화가 하위 에이전트로 병렬개발 구현을 시작했습니다." +
          (this.skippedFollowUps.get(w.id) === pending.id ? `\n${SELF_FOLLOW_UP_SKIPPED}` : "") :
        selfBuilds(w) && answering ? "현재 대화가 병렬개발 구현·통합·점검을 이어가고 있습니다." :
        pending.role === "reviewer" ? `${w.planReview.error ? w.planReview.error + "\n" : ""}계획 검증 중 (${w.planReview.round}/${w.planReview.maxRounds})` : answering ? "계획 담당이 답변을 처리하고 있습니다." :
        pending.phase === "review" && directsChildren(w) ? reviewDetail(pending.prompt) : descriptions[pending.phase],
    );
    if (this.skippedFollowUps.get(w.id) === pending.id) this.skippedFollowUps.delete(w.id);
    await this.save();
  }
  /**
   * The user's explicit retry after a failed send. Only a quiet conversation whose history
   * lacks the message is sent again, under the same message ID; a delivered one just resumes.
   */
  private async resend(w: Workflow) {
    const pending = w.pending;
    if (this.resultDeliveries.has(w.id) || this.pendingResultDelivery(w))
      throw new Error("보호 중인 전달은 수신 이력을 확인할 때까지 다시 보내지 않습니다.");
    if (this.recovery.pendingDuplicate(w))
      throw new Error("중복 실행이 확인되어 인계를 보류합니다. 담당 대화에서 두 실행 결과를 확인하세요.");
    if (!pending || pending.stage !== "sending" || w.status === "active")
      throw new Error("다시 보낼 미확인 전달이 없습니다.");
    const member = w[pending.role];
    if (!member) throw new Error("다음 담당 대화가 없습니다.");
    const snapshot = await this.port.inspect(member.id);
    if (!snapshot || snapshot.archived) throw new Error("다음 담당 대화를 사용할 수 없습니다.");
    if (!this.receptive(snapshot))
      throw new Error("담당 대화가 아직 응답 중입니다. 응답이 끝난 뒤 다시 확인하세요.");
    const history = await this.port.history(member.id, pending.id);
    if (!this.deliveryReceipt(pending, history)) {
      if (directsChildren(w) && w.delegatedExecution?.assignments.some(a => a.deliveryId === pending.id))
        throw new Error("자식 생성 지시의 도착 여부를 확인할 수 없습니다. 기존 실행을 보존하고 재전송을 중지합니다.");
      pending.budgetCharged = pendingCharged(pending);
      pending.stage = "queued";
    }
    await this.resume(w, "");
  }
  // design-stage3 D-2: the user's exits from a stopped delivery, called from control; bodies belong to the cross delivery branch (CD).
  /** '다시 보내기(중복될 수 있음)': ends the protected record and sends the instruction again under a new delivery ID. */
  // Only for a protected implementation instruction whose result wait stopped at its limit. Every refusal comes before
  // any change. The history is read once more: a settled turn is taken as the result and nothing is sent; a running
  // turn, a turn the history shows received, or a proven duplicate refuses. Otherwise the old protection is closed
  // first (a crash in between leaves the old instruction unprotected, which the next look protects and stops again)
  // and the same instruction is queued under a new delivery ID, led by RESEND_PREFIX, as a new protected delivery.
  // A child creation instruction (contract 11) is never sent again.
  private async resendAnyway(w: Workflow): Promise<void> {
    const pending = w.pending;
    if (w.status === "active") throw new Error("구현 결과를 자동으로 확인하고 있습니다. 확인 대기가 멈춘 뒤 다시 보낼 수 있습니다.");
    if (!pending || pending.role !== "execute" || pending.stage === "queued" || !w.execute || this.pendingResultDelivery(w) !== pending)
      throw new Error("다시 보낼 구현 지시가 없습니다. 이 동작은 결과 확인 대기로 멈춘 구현 지시에만 씁니다.");
    if (w.delegatedExecution?.assignments.length || directsChildren(w))
      throw new Error("자식 생성 지시는 다시 보내지 않습니다. 같은 갈래가 두 번 실행될 수 있습니다. 기존 실행을 확인하거나 작업을 그만두세요.");
    if (!resultWaitStopped(w.recoveryCheck))
      throw new Error("구현 결과 확인 대기가 멈춘 뒤에만 다시 보낼 수 있습니다. 재개하면 한 번 더 확인합니다.");
    const duplicate = () => new Error("중복 실행이 확인되어 다시 보내지 않습니다. 다시 보내면 세 번째 실행이 됩니다. '받은 것으로 보고 계속'으로 결과 하나를 고르세요.");
    if (this.recovery.pendingDuplicate(w) || this.recovery.hasDuplicate(w, this.recovery.eventKey(pending.sourcePendingId ?? pending.id, pending.id)))
      throw duplicate();
    const delivery = this.resultDeliveries.get(w.id) ?? await this.protectPendingResult(w);
    const arrived = "구현 대화에 그 지시가 도착해 응답이 있었습니다. 다시 보내지 않습니다. 재개하거나 '받은 것으로 보고 계속'을 고르세요.";
    if (!delivery || delivery.ended || delivery.deliveryId !== pending.id || delivery.agentId !== w.execute.id ||
        delivery.phase !== "awaiting" || delivery.turnKey || delivery.continuation || delivery.coordinationBoundary ||
        w.inbox?.agentId === w.execute.id) throw new Error(arrived);
    const snapshot = await this.port.inspect(w.execute.id);
    if (!snapshot || snapshot.archived) throw new Error("다음 담당 대화를 사용할 수 없습니다.");
    if (!this.receptive(snapshot)) throw new Error("구현 담당이 그 지시를 실행 중이거나 권한 응답을 기다리고 있습니다. 응답이 끝난 뒤 다시 확인하세요.");
    const read: DeliveryRead = await this.port.readDeliveryTurn!({ agentId: w.execute.id, deliveryId: pending.id, deliveryHash: pending.deliveryHash })
      .catch(() => ({ kind: "waiting", reason: "read-failed" } as const));
    if (read.kind === "settled") {
      // It did arrive and its turn ended: the result goes on through the ordinary read; nothing is sent.
      await this.readPendingResult(w, delivery);
      await this.save();
      // The read can still wait (an earlier turn's event, for one); the stop then stays as it was.
      if ((w.status as Workflow["status"]) !== "active") throw new Error(arrived);
      await this.advance(w);
      return;
    }
    if (read.reason === "running") throw new Error("구현 담당이 그 지시를 실행 중입니다.");
    if (verifiedDuplicateTurns(read)) throw duplicate();
    if (read.reason === "turn-ambiguous" || read.reason === "completion-unproven") throw new Error(arrived);
    if (read.reason !== "receipt-missing") {
      // The full read could not finish; a receipt the latest page shows still refuses.
      const history = await this.port.history(w.execute.id, pending.id).catch(() => null);
      if (history && this.deliveryReceipt(pending, history)) throw new Error(arrived);
    }
    const dropped = delivery.coordination.items.filter(item => item.stage !== "applied" && item.stage !== "cancelled").length;
    delete delivery.continuedQuestions;
    delete delivery.coordinationRepairRequested;
    delivery.ended = true;
    await this.save();
    if (this.resultDeliveries.get(w.id) === delivery) this.resultDeliveries.delete(w.id);
    const resent: Pending = { ...pending, id: randomUUID(), stage: "queued", retry: true,
      sourcePendingId: pending.sourcePendingId ?? pending.id, prompt: `${RESEND_PREFIX(pending.id)}\n${pending.prompt}` };
    delete resent.deliveryHash;
    w.pending = resent;
    w.recoveryCheck = null;
    w.status = "active";
    w.asker = null;
    this.touch(w, "구현 지시를 새 전달 ID로 다시 보냅니다(중복될 수 있음)." +
      (dropped ? ` 이전 지시에 걸려 있던 조정 항목 ${dropped}개는 새 지시에 옮기지 않았습니다.` : ""));
    await this.save();
    await this.advance(w);
  }
  /**
   * '받은 것으로 보고 계속': the executor's last turn becomes the result of the stopped instruction. Nothing is sent, so a
   * proven duplicate does not refuse it. Only a finished, unfailed turn the flow has not handled is taken, and only from
   * a quiet executor; the protection is closed before the result is stored, as releaseResultDelivery closes it.
   */
  private async acceptResult(w: Workflow): Promise<void> {
    const pending = w.pending;
    const delivery = this.resultDeliveries.get(w.id);
    // ≤11 keeps the unstructured question's wait active; its exit is offered there too.
    if (w.status === "active" && !delivery?.coordinationRepairRequested)
      throw new Error("구현 결과를 자동으로 확인하고 있습니다. 확인 대기가 멈춘 뒤 고를 수 있습니다.");
    if (!pending || pending.role !== "execute" || pending.stage === "queued" || !w.execute)
      throw new Error("결과로 받을 구현 지시가 없습니다.");
    if (w.inbox) throw new Error("처리할 응답이 이미 있습니다. 재개로 이어가세요.");
    if (delivery && (delivery.ended || delivery.phase !== "awaiting" || delivery.agentId !== w.execute.id || delivery.deliveryId !== pending.id))
      throw new Error("이 지시의 구현 결과는 이미 받았습니다.");
    const snapshot = await this.port.inspect(w.execute.id);
    if (!snapshot || snapshot.archived) throw new Error("구현 대화를 사용할 수 없습니다.");
    if (!this.quiet(snapshot)) throw new Error("구현 담당이 아직 응답 중이거나 권한 응답을 기다리고 있습니다. 응답이 끝난 뒤 다시 고르세요.");
    const history = await this.port.history(w.execute.id, pending.id);
    // Only a turn after this instruction (or its outstanding continuation) answers it: an earlier turn is never taken.
    const continuation = delivery?.continuation;
    if (!this.deliveryReceipt(pending, history) &&
        !(continuation && this.deliveryReceipt({ id: continuation.id, deliveryHash: continuation.hash }, history)))
      throw new Error("구현 대화에 이 지시 뒤의 응답이 없습니다. 구현 대화를 확인하거나 '다시 보내기'를 쓰세요.");
    if (!history.key || history.maintenance || history.failed !== null)
      throw new Error("구현 대화의 마지막 응답을 결과로 받을 수 없습니다. 응답이 없거나 실패한 턴입니다.");
    if (w.processed.includes(history.key)) throw new Error("구현 대화의 마지막 응답은 이미 처리했습니다. 결과로 받을 새 응답이 없습니다.");
    if (delivery) {
      delete delivery.continuedQuestions;
      delete delivery.coordinationRepairRequested;
      delivery.ended = true;
      await this.save();
      if (this.resultDeliveries.get(w.id) === delivery) this.resultDeliveries.delete(w.id);
    }
    w.inbox = { agentId: w.execute.id, key: history.key, text: history.text, failed: null, turnId: history.turnId,
      compacted: history.compacted ?? false, canceled: false, answers: true, resumed: false, reconciled: true,
      evidence: history.evidence, reviewerViolation: "" };
    pending.stage = "sent";
    w.recoveryCheck = null;
    w.status = "active";
    w.asker = null;
    this.touch(w, "사용자 확인으로 구현 대화의 마지막 응답을 결과로 받았습니다.");
    await this.save();
    await this.advance(w);
  }
  /**
   * '구현 담당에게 답 보내기': the user's answer to the executor's unstructured question goes as a continuation of the
   * same protected delivery (its own ID, read for the result as any continuation is). Once per question: the request
   * flag is cleared with it, so a second click is refused.
   */
  private async answerExecutor(w: Workflow, message: string): Promise<void> {
    const answer = message.trim();
    if (!answer) throw new Error("구현 담당에게 보낼 답을 입력하세요.");
    const delivery = this.resultDeliveries.get(w.id);
    if (!delivery?.coordinationRepairRequested || delivery.ended || delivery.phase === "forwarding" ||
        w.pending?.id !== delivery.deliveryId || w.execute?.id !== delivery.agentId)
      throw new Error("구현 담당이 기다리는 질문이 없습니다.");
    const key = `user:${createHash("sha256").update(`${this.now()}\n${answer}`).digest("hex").slice(0, 16)}`;
    this.queueCoordinationContinuation(delivery, key,
      `사용자 답변:\n${answer}\n이 답을 반영해 현재 지시를 계속하고, 끝나면 구현 결과를 제출하세요.`);
    delete delivery.coordinationRepairRequested;
    w.status = "active";
    w.asker = null;
    this.touch(w, "사용자 답을 구현 담당에게 보냅니다.");
    await this.save();
    await this.publishCoordination(w, delivery, "event");
    await this.advance(w);
  }
  /**
   * '보존한 계획 응답으로 계속': the planner response kept by planIssue answers the delivery it was kept for. Only while that
   * delivery is still the outstanding one (or none is) and nothing else waits to be handled; otherwise a resume or
   * '계획 다시 요청' decides.
   */
  private async acceptPlanResponse(w: Workflow): Promise<void> {
    const issue = w.planIssue;
    if (!issue) throw new Error("보존한 계획 응답이 없습니다.");
    if (issue.response.agentId !== w.plan?.id || w.processed.includes(issue.response.key))
      throw new Error("보존한 응답은 현재 계획 담당의 처리하지 않은 응답이 아닙니다. 계획 다시 요청을 고르세요.");
    if (w.inbox || (w.pending && w.pending.id !== issue.pendingId))
      throw new Error("보존한 응답 뒤에 처리할 다른 요청이 있습니다. 재개하거나 계획 다시 요청을 고르세요.");
    w.inbox = { ...issue.response, answers: true };
    w.planIssue = null;
    if (w.pending?.id === issue.pendingId) w.pending.stage = "sent";
    // A task the user paused only records the choice; the resume handles the taken response.
    const paused = w.status === "paused";
    if (!paused) w.status = "active";
    w.asker = null;
    this.touch(w, `사용자 확인으로 보존한 계획 응답을 받았습니다.${paused ? ` ${PAUSED_RECORDED}` : ""}`);
    await this.save();
    if (!paused) await this.advance(w);
  }
  /**
   * '계획 다시 요청': the kept planner response is dropped for good and, as releasePlanIssue would, the plan is asked for
   * again in one step: the request it was kept for is replaced even while it is still being confirmed (`sending`);
   * an arrived reply or another outstanding request stands as it is.
   */
  private async replan(w: Workflow): Promise<void> {
    const issue = w.planIssue;
    if (!issue) throw new Error("보존한 계획 응답이 없습니다.");
    this.seen(w, issue.response.key);
    w.planIssue = null;
    const kept = !!w.inbox || (!!w.pending && w.pending.id !== issue.pendingId);
    if (!kept) this.queue(w, "plan", REPLAN, w.phase);
    // A task the user paused only records the choice; the resume sends the request.
    const paused = w.status === "paused";
    if (!paused) w.status = "active";
    w.asker = null;
    this.touch(w, `${kept ? PLAN_ISSUE_DROPPED : "보존한 계획 응답을 버리고 계획 담당에게 계획을 다시 요청합니다."}${paused ? ` ${PAUSED_RECORDED}` : ""}`);
    await this.save();
    if (!paused) await this.advance(w);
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
  /** A send that may or may not have arrived is settled from the conversation, never resent. */
  private async confirmDelivery(pending: Pending, member: Member, review?: { workflow: Workflow; delivery: ResultDelivery }) {
    let unconfirmed: "receipt-missing" | "read-failed" | null = null;
    try {
      const history = await this.port.history(member.id, pending.id);
      if (!this.deliveryReceipt(pending, history)) unconfirmed = "receipt-missing";
    } catch (error) {
      if (!review) throw error;
      unconfirmed = "read-failed";
    }
    if (unconfirmed) {
      if (!review) throw new Error(
        "이전 메시지의 전달 여부를 확인할 수 없습니다. 중복 실행을 막기 위해 정지했습니다. 대화에서 전달 내역을 확인하세요.",
      );
      const w = review.workflow;
      const reason = `${REVIEW_RECEIPT_WAIT} (${unconfirmed})`;
      if (w.recoveryCheck?.reason !== reason || w.recoveryCheck.nextCheckAt <= this.now()) {
        this.deferObservation(w, reason);
        await this.save();
      }
      return false;
    }
    pending.stage = "sent";
    member.rememberedThrough = pending.rememberedThrough ?? member.rememberedThrough;
    if (review) {
      review.workflow.recoveryCheck = null;
      if (review.workflow.status === "active")
        this.touch(review.workflow, directsChildren(review.workflow) ? reviewDetail(pending.prompt) : REVIEW_IN_PROGRESS);
    }
    await this.save();
    if (review) await this.releaseResultDelivery(review.workflow, review.delivery);
    return true;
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
    const initialAssignment = directing(w) && w.delegatedExecution!.assignments.some(a => a.deliveryId === pending.id);
    const busy = initialAssignment ? await this.placementBlocker(w) : await this.busyWriter(w);
    if (busy) {
      if (initialAssignment && w.reservedPlacement === "worktree") {
        w.status = "needs_input";
        w.asker = "plan";
        this.touch(w, "같은 폴더의 작업과 충돌합니다. 현재 대화의 자식을 다른 작업 폴더에 배정할 수 없습니다.");
        return false;
      }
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
    const db = await this.db();
    for (const other of db.workflows) {
      const writer = this.writer(other);
      if (other.id === w.id) continue;
      if (!db.childWriteDeliveries?.[other.id]) {
        if (!writer?.workspaceId || other.status === "completed" || isFinished(other)) continue;
        const snapshot = await this.port.inspect(writer.id);
        if (!snapshot || snapshot.archived) continue;
      }
      const others = await this.scopes(other);
      if (scopes.some(left => others.some(right => pathsOverlap(left, right)))) return other;
    }
    return null;
  }
  private async busyWriter(w: Workflow): Promise<Workflow | null> {
    const scopes = await this.scopes(w);
    const db = await this.db();
    for (const other of db.workflows) {
      const writer = this.writer(other);
      if (other.id === w.id) continue;
      if (!db.childWriteDeliveries?.[other.id]) {
        if (!writer?.workspaceId) continue;
        const active = await this.port.inspect(writer.id);
        if (!active || active.archived ||
            (!active.permission && active.status !== "running" && active.status !== "initializing")) continue;
      }
      const others = await this.scopes(other);
      if (scopes.some((left) => others.some((right) => pathsOverlap(left, right)))) return other;
    }
    return null;
  }
  private writer(w: Workflow) {
    if (directsChildren(w) && w.delegatedExecution?.assignments.length) {
      // Keep the folder through verification and commit. An unsent reservation has not acquired it yet.
      const pending = w.pending;
      const waiting = pending?.stage === "queued" && w.delegatedExecution.assignments.some(a => a.deliveryId === pending.id);
      return waiting || w.delegatedExecution.settledWriteDelivery === w.delegatedExecution.assignments[0].deliveryId ? null : w.plan;
    }
    // 병렬개발: the planner writes once its start instruction left; planning and an unsent (queued or held) start hold no folder.
    if (selfBuilds(w) && (!selfStarted(w) || unsentSelfStart(w))) return null;
    const member = automates(w) && !selfBuilds(w) ? w.execute : w.plan;
    return member?.config.modeId === "plan" || member?.config.modeId === "read-only"
      ? null
      : member;
  }
  private scopes(w: Workflow) {
    const folders =
      w.isolation === "worktree" && w.worktree && this.writer(w) === w.execute
        ? [w.worktree.path]
        : directsChildren(w) || isStartCheckpointGuard(w) || selfBuilds(w)
          ? [...new Set([w.cwd, ...w.repositories])]
          : w.repositories.length ? w.repositories : [w.cwd];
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
    if (w.contract < 7 || screenStart(w) || w.mode !== "undecided" || w.plan?.id !== agentId || w.execute || w.lastInstruction) return;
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
      // The start hook lacks a delivery ID. Only a matched review can clear its recovery.
      const reviewPending = this.port.readDeliveryTurn && channel?.purpose === "review";
      if (!automatic && !(reviewPending && w.transientPause?.followUp && w.transientPause.role === "reviewer")) w.transientPause = null;
      const quotaInFlight = (w.pending?.retry && own(w.pending)) || (channel?.retry && own(channel));
      if (!automatic && !quotaInFlight && w.quotaPause && !(reviewPending && w.quotaPause.followUp && w.quotaPause.role === "reviewer")) {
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
      // 병렬개발's planner implements itself: its result is read at any stage (selfAct), never refused here.
      (d.status === "result" && role !== "execute" && !(role === "plan" && (directing(w) || selfBuilds(w)))) ||
      (role === "plan" && directing(w) && (d.status === "plan" || d.status === "complete")) ||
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
    if (inbox.reconciled && !inbox.artifactsCaptured) {
      await this.recordTurnEvidence(w, inbox.text, inbox.failed, inbox.evidence, inbox.agentId, inbox.key);
      inbox.artifactsCaptured = true;
    }
    if (role === "execute" && this.port.readDeliveryTurn) {
      const delivery = this.resultDeliveries.get(w.id);
      if (delivery?.phase === "captured" && delivery.turnKey === inbox.key) {
        if (hasPendingCoordination(delivery.coordination) || delivery.continuation) return;
        if (inbox.evidence !== undefined || inbox.failed === null && !inbox.artifactsCaptured) {
          const evidence = inbox.evidence;
          inbox.evidence = undefined;
          inbox.artifactsCaptured = true;
          await this.recordTurnEvidence(w, inbox.text, inbox.failed, evidence, inbox.agentId, inbox.key);
        }
      } else if (!inbox.reconciled && this.pendingResultDelivery(w)) return;
    }
    if (inbox.failureTurnId !== undefined) {
      const pending = w.pending;
      const history = await this.port.history(inbox.agentId, pending?.id);
      if (!inbox.failureTurnId || history.turnId !== inbox.failureTurnId ||
          (pending && (pending.role !== role || pending.stage === "queued" ||
            history.messageTurns?.[pending.id] !== inbox.failureTurnId))) {
        this.deferUnlinkedFailure(w, UNLINKED_FAILURE.event);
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
    // Contract 12 병렬·교차: a reviewer answer after the review was skipped or settled moves nothing (design-stage3 B-6).
    if (role === "reviewer" && reviewNeverStalls(w) && (["done", "unverified_approved"].includes(w.planReview.stage) || w.planReview.skipped)) {
      if (w.pending?.role === "reviewer") w.pending = null;
      this.seen(w, inbox.key); w.inbox = null; await this.save(); return;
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
    // 단독개발 reads no state block for its flow and the host sends it nothing to carry a note: push targets this turn
    // reported but the host could not take are said on the screen, never dropped silently.
    if (startMethod(w) === "solo" && inbox.failed === null && w.invalidTargets && reportsTargets(inbox.text))
      this.touch(w, `${targetsRefused(w.artifactNotice.trim() || "푸시 대상 형식이 올바르지 않습니다.")} 대화에서 푸시 대상을 고쳐 다시 보고하게 하세요.`);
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
    const d = this.read(w, role, inbox, !!w.subagents);
    if (d) await this.act(w, role, d, this.record(w, role, d, inbox), inbox);
  }
  /**
   * The user spoke to a conversation while an instruction was queued or running. That
   * instruction stands; only the planner can change work addressed to the executor.
   */
  private async beside(w: Workflow, role: Role, inbox: Inbox, pending: Pending) {
    const d = inbox.failed === null ? this.sideDecision(w, role, inbox.text) : null;
    if (contract11(w) && role === "plan" && pending.role !== "plan" && d?.status === "complete") {
      this.setAside(w, inbox);
      this.touch(w, "실행 중인 담당의 응답을 기다립니다. 최종 검증 전에는 완료할 수 없습니다.");
      return;
    }
    // 병렬개발 has no counterpart whose reply this turn could be: whatever the planning conversation decides is the current
    // decision. The message still waiting for it (queued, or out without a matching receipt) is replaced, as `overrule`
    // replaces the executor's queued instruction, instead of the decision being absorbed and the old start going out.
    if (selfBuilds(w) && role === "plan" && pending.role === "plan" && d && d.status !== "note") {
      // A start instruction not out yet (waiting for the folder) is kept: only a new plan replaces it and a complete ends
      // the run. A question parks it until the answer, continue and an early result let it go out as it is.
      if (pending.instruction && pending.stage === "queued" && !pending.retry && d.status !== "plan" && d.status !== "complete") {
        const decided = this.read(w, role, inbox, true);
        if (!decided) return;
        const report = this.record(w, role, decided, inbox);
        if (decided.status === "input") {
          w.held = pending;
          w.pending = null;
          await this.act(w, role, decided, report, inbox);
        } else if (decided.status === "result") await this.act(w, role, decided, report, inbox);
        else {
          if (w.status === "needs_input" && !w.quotaPause && !w.transientPause) w.status = "active";
          this.touch(w, SELF_START_KEPT);
        }
        return;
      }
      w.pending = null;
      if (w.planIssue) this.seen(w, w.planIssue.response.key);
      w.planIssue = null;
      w.asker = null;
      if (pending.retry) w.transientPause = null;
      if (w.quotaPause?.role === "plan") w.quotaPause = null;
      if (w.status === "paused" && !w.quotaPause && !w.transientPause) w.status = "active";
      const decided = this.read(w, role, inbox, true);
      if (decided) await this.act(w, role, decided, this.record(w, role, decided, inbox), inbox);
      return;
    }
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
      // The latest plan is the one history can still match; the response it replaces is never admitted later.
      if (w.planIssue && w.planIssue.response.key !== inbox.key) this.seen(w, w.planIssue.response.key);
      w.planIssue = { response: inbox, pendingId: pending.id, reason };
      w.inbox = null;
      w.status = "needs_input";
      this.touch(w, reason);
      return;
    }
    if (d?.status === "plan" && role === "plan" && pending.role === "execute" &&
        (pending.stage !== "queued" || (w.planConflict && w.planConflict.stage !== "resolved")) && !this.sameInstruction(w, d)) {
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
    const revised = d.status === "plan" && !this.sameInstruction(w, d);
    if (this.resultDeliveries.has(w.id) && (d.status === "complete" || queued && (revised || d.status === "input"))) {
      this.touch(w, "현재 구현 지시의 결과와 미결 항목을 먼저 처리해야 합니다.");
      return false;
    }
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
  private sameInstruction(w: Workflow, d: Decision): boolean {
    if (d.next !== w.lastInstruction) return false;
    if (!w.subagents?.plan) return true;
    const checked = subagentPlanProblem(d, branchLimit(w));
    return "plan" in checked && canonicalDecision(checked.plan) === canonicalDecision(w.subagents.plan);
  }
  private sideDecision(w: Workflow, role: Role, text: string): Decision | null {
    try {
      const d = parseDecision(text);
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
    // Contract 12 병렬·교차 (design-stage3 B-3·B-5): a review that cannot be settled stops at the three choices, never at a
    // question only the reviewer could answer. A violation is not repaired; a hash or a format error is asked about once.
    const halts = role === "reviewer" && reviewNeverStalls(w) && w.reviewSelection.enabled === true && !!w.heldApproval &&
      !!w.reviewPlan && w.planReview.stage === "reviewing";
    const halt = (kind: "violation" | "hash" | "format", text: string) => {
      this.seen(w, inbox.key); w.inbox = null; w.repairs = 0;
      this.planReviewGate.halt(w, kind, text);
      return null;
    };
    if (halts && inbox.reviewerViolation) return halt("violation", inbox.reviewerViolation);
    // A malformed block cannot erase a read-only violation via the formatting repair turn.
    if (role === "reviewer" && w.reviewSelection.enabled && inbox.reviewerViolation) {
      w.status = "needs_input"; w.asker = "reviewer";
      w.planReview.error = inbox.reviewerViolation; this.touch(w, inbox.reviewerViolation);
      this.seen(w, inbox.key); w.inbox = null; return null;
    }
    try {
      const d = parseDecision(inbox.text);
      if (w.subagents && role === "plan" && d.status === "plan") {
        const checked = subagentPlanProblem(d, branchLimit(w));
        if ("problem" in checked) throw new DecisionError(branchPlanError(w, checked.problem));
        if (directsChildren(w)) {
          if (!d.riskLevel) throw new DecisionError("현재 대화 위임 계획에 riskLevel이 필요합니다.");
          if (checked.plan.sharedFiles.length) throw new DecisionError("현재 대화의 모든 제품 파일에 자식 갈래를 배정하세요.");
          if (w.startSelection?.mode === "single" && checked.plan.branches.length !== 1)
            throw new DecisionError("현재 대화 단일 위임은 갈래 하나가 필요합니다.");
        }
        if (this.firstPlan(w)) this.adoptSubagentPlan(w, checked.plan, decisionHash(d));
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
          if (halts) {
            const mismatch = "검증 planHash가 현재 보관 계획과 다릅니다.";
            if (!repairable || w.repairs > 0) return halt("hash", mismatch);
            w.repairs++; this.seen(w, inbox.key); w.inbox = null;
            w.planReview.error = mismatch;
            this.queue(w, role, PLAN_HASH_REPAIR(w.heldApproval!.decisionHash), w.phase);
            this.touch(w, `${mismatch} 판정을 한 번 보정 요청합니다.`);
            return null;
          }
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
    if (halts) return halt("format", problem);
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
  /** Reflects the held first plan on the approval card. */
  private adoptSubagentPlan(w: Workflow, plan: SubagentPlan, hash: string) {
    const state = w.subagents!;
    const ids = new Set(plan.branches.map(branch => branch.id));
    state.choices = Object.fromEntries(Object.entries(state.choices).filter(([id]) => ids.has(id)));
    state.plan = plan;
    state.planHash = hash;
    state.issue = "";
  }
  private async checkedSubagentChoices(w: Workflow, plan: SubagentPlan, provider: "codex" | "claude", fallback: SubagentChoice,
    picked = w.subagents?.choices ?? {}) {
    const fixed = fixedBranchChoice(w);
    // Contract 12 has no per-branch picker: a catalog it cannot read or confirm keeps the start screen's one model
    // with a warning instead of a stop the user could only resume.
    const lenient = w.contract === 12 && !!fixed;
    const models = lenient ? await this.executorChoice.catalog(w, provider).catch(() => null) : await this.executorChoice.catalog(w, provider);
    const choices = defaultChoices(plan, fixed ?? fallback);
    const unconfirmed: string[] = [];
    let reason = "";
    for (const branch of plan.branches) {
      const choice = fixed ? choices[branch.id] : picked[branch.id] ?? choices[branch.id];
      try {
        if (!models) throw new Error("모델 카탈로그를 읽지 못했습니다.");
        const model = resolveModelFromCatalog({ provider: `${provider}/${choice.model}`, thinkingOptionId: choice.thinking }, models);
        if (!choice.thinking && models.find(entry => entry.id === model)?.thinkingOptions?.length)
          throw new Error("지원하는 추론 수준을 확인하세요.");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!lenient) throw new Error(`갈래 ${branch.id}의 모델·추론 선택을 확인하세요. ${message}`);
        unconfirmed.push(branch.id);
        reason ||= message;
      }
      choices[branch.id] = choice;
    }
    if (unconfirmed.length && fixed) {
      // Variable values go in parentheses so no particle depends on them (as in crossReviewWarning).
      this.noteCatalogWarning(w, `범위 경고: 갈래 ${unconfirmed.join(", ")}의 모델·추론을 카탈로그에서 확인하지 못해 시작 화면에서 고른 ` +
        `값으로 진행합니다(${fixed.model} · 추론 ${fixed.thinking || "기본"}). ${reason}`);
    }
    return choices;
  }
  /** Keeps a contract 12 catalog warning for this delivery (once per text) and shows it first in the scope warning. */
  private noteCatalogWarning(w: Workflow, warning: string) {
    const previous = w.catalogWarning ?? "";
    // What the scope warning shows beside the previous catalog text is the comparison's part.
    const shown = w.scopeWarning ?? "";
    const comparison = !previous ? shown : shown.startsWith(previous) ? shown.slice(previous.length).replace(/^\n/, "") : "";
    const lines = previous ? previous.split("\n") : [];
    if (!lines.includes(warning)) lines.push(warning);
    w.catalogWarning = lines.join("\n");
    this.showScopeWarning(w, comparison);
  }
  /** Removes the catalog warning lines a later check confirmed (by their head); the comparison's part stays shown. */
  private dropCatalogWarning(w: Workflow, prefix: string) {
    const previous = w.catalogWarning ?? "";
    if (!previous.split("\n").some(line => line.startsWith(prefix))) return;
    const shown = w.scopeWarning ?? "";
    const comparison = shown.startsWith(previous) ? shown.slice(previous.length).replace(/^\n/, "") : "";
    const lines = previous.split("\n").filter(line => !line.startsWith(prefix));
    if (lines.length) w.catalogWarning = lines.join("\n");
    else delete w.catalogWarning;
    this.showScopeWarning(w, comparison);
  }
  /** Contract 12's shown warning: this delivery's catalog warning first, then the scope comparison's (never a stop). */
  private showScopeWarning(w: Workflow, comparison: string) {
    const text = [w.catalogWarning, comparison].filter(Boolean).join("\n");
    if (text) w.scopeWarning = text;
    else delete w.scopeWarning;
  }
  private async checkDelegatedChildren(w: Workflow, runs: ReturnType<typeof subagentRuns>, final: boolean) {
    return (await this.inspectDelegatedChildren(w, runs, final)).problems;
  }
  /**
   * Provider evidence for the director's children. `stop` marks a failure another report cannot change (the evidence
   * stage of an unavailable observation); `scope` lists branches accepted on Git change scope instead of replayed bytes.
   * Observations without a stage or attestation (older providers) count as "unknown" and "bytes".
   */
  private async inspectDelegatedChildren(w: Workflow, runs: ReturnType<typeof subagentRuns>, final: boolean):
    Promise<{ problems: string[]; stop?: boolean; scope?: string[] }> {
    const fail = (...problems: string[]) => ({ problems });
    const state = w.subagents;
    const plan = state?.plan;
    const execution = w.delegatedExecution;
    const parent = directsChildren(w) ? w.plan : w.execute;
    const folder = workFolder(w);
    const provider = this.executorProvider(w);
    const deliveryId = execution?.assignments[0]?.deliveryId;
    const baseline = state?.evidence?.baseline;
    const baseCommit = baseline && typeof baseline === "object" ? unknownData(baseline, "head") : null;
    if (!plan || !execution || !parent || !deliveryId || typeof baseCommit !== "string" || !isFullOid(baseCommit) ||
        execution.phase !== (final ? "verifying" : "executing") || execution.assignments.length !== plan.branches.length ||
        !plan.branches.every(branch => execution.assignments.some(a => a.branch === branch.id && a.deliveryId === deliveryId)))
      return fail("자식 실행과 승인된 배정·Git 기준을 연결할 수 없습니다.");
    const before = final ? await this.probe?.snapshot(folder).catch(() => null) : null;
    if (final && (!before || before.incomplete || before.dirty.length)) return fail("최종 커밋과 깨끗한 작업 폴더를 먼저 확인하세요.");
    const observation = await this.port.observeDelegatedChildren?.({
      agentId: parent.id, cwd: folder, provider, deliveryId, baseCommit, deliveryHash: execution.deliveryHash,
      branches: plan.branches.map(branch => ({ id: branch.id, ...state.choices[branch.id], files: branch.files })),
    }).catch(() => null);
    if (observation?.kind !== "observed") {
      // Read loosely: providers built before the evidence stage carry only the reason.
      const failure: { reason?: unknown; stage?: unknown; branch?: unknown; file?: unknown } = observation ?? {};
      const reason = typeof failure.reason === "string" && failure.reason ? failure.reason
        : "제공자의 실제 자식 실행 ID·모델·추론을 확인하지 못했습니다.";
      const stage = typeof failure.stage === "string" ? failure.stage : "unknown";
      const branch = plan.branches.find(b => b.id === failure.branch)?.id;
      // Repository-relative paths only; the reason line must never carry an absolute path or a record line.
      const file = typeof failure.file === "string" && failure.file && failure.file.length <= 300 &&
        !path.isAbsolute(failure.file) && !/^[A-Za-z]:/.test(failure.file) && !failure.file.split(/[\\/]/).includes("..") &&
        !/[\u0000-\u001f\u007f]/.test(failure.file) ? failure.file : "";
      const where = file ? ` (${file})` : "";
      return { problems: (branch ? [branch] : plan.branches.map(b => b.id)).map(id => `갈래 ${id}${where}: ${reason} 기존 실행을 보존하세요.`),
        stop: UNREPAIRABLE_STAGES.has(stage) };
    }
    const children = observation.children;
    if (children.length !== plan.branches.length || new Set(children.map(c => c.childId)).size !== plan.branches.length)
      return fail("배정과 실제 자식의 수 또는 고유 ID가 일치하지 않습니다.");
    const problems: string[] = [];
    for (const assignment of execution.assignments) {
      const child = children.find(c => c.branch === assignment.branch);
      const choice = state.choices[assignment.branch];
      const files = new Set(runs.filter(run => run.branch === assignment.branch).flatMap(run => run.files));
      if (!child?.childId || final && child.childId !== assignment.childId ||
          !choice || child.model !== choice.model || child.effort !== choice.thinking ||
          !child.files.length || child.files.length !== files.size || new Set(child.files).size !== files.size ||
          child.files.some(file => !files.has(file)))
        problems.push(`갈래 ${assignment.branch}: 제공자가 관측한 실제 자식 ID·모델·추론·변경 파일이 배정과 결과에 일치하지 않습니다.`);
    }
    if (problems.length) return { problems };
    if (directsChildren(w)) {
      const revision = await this.probe?.snapshot(folder).catch(() => null);
      if (!revision || revision.incomplete || final && before?.head !== revision.head)
        return fail("제공자 조회 전후 동일한 구현 변경본을 확인하지 못했습니다.");
      if (final || revision.head !== baseCommit) {
        // A result carries exactly one commit on the base. The final review also accepts document-only commits after it.
        const chain = revision.dirty.length ? null
          : await this.implementationChain(folder, revision.head, baseCommit, final ? MAX_DOCUMENT_COMMITS : 0);
        if (!chain || execution.implementationCommit && !chain.includes(execution.implementationCommit))
          return fail("승인한 시작 커밋에서 자식 변경을 한 번 커밋한 깨끗한 변경본이 필요합니다.");
        const root = (await this.probe?.identity?.(folder))?.root ?? folder;
        const allowed = this.subagentDocumentPaths(w, root);
        // Every suffix of the later commits stays inside the document folder, so no single commit changed a path outside it.
        for (const commit of chain.slice(0, -1)) {
          const later = await this.probe?.changedFiles?.(folder, commit).catch(() => null);
          if (!later || !allowed.length || later.some(file => !allowed.some(doc => within(doc, file))))
            return fail("구현 커밋 뒤에는 작업 문서 폴더 안 경로만 바꾼 단일 부모 커밋만 더할 수 있습니다.");
        }
        if (final) {
          const changed = await this.probe?.compareSubagentBaseline?.(folder, baseline).catch(() => null);
          if (!changed) return fail("최종 커밋을 승인한 작업 기준과 대조하지 못했습니다.");
          const issues = subagentRunProblems({ plan, provider, choices: state.choices, runs, changed, exact: true, allowed });
          if (issues.length) return { problems: issues };
        }
        // Push targets and checks follow HEAD: the implementation commit, or the last document-only commit after it.
        execution.implementationCommit = revision.head;
      }
    }
    if (!final) {
      for (const assignment of execution.assignments)
        assignment.childId = children.find(child => child.branch === assignment.branch)!.childId;
    }
    const scope = plan.branches.map(branch => branch.id).filter(id =>
      (children.find(child => child.branch === id) as { attestation?: unknown } | undefined)?.attestation === "scope");
    return { problems: [], scope };
  }
  /**
   * Single-parent commits from the implementation commit (whose only parent is `base`) to `head`, with at most `extra`
   * commits after it. null for a merge, a root, an unreadable commit or a head that does not descend from `base`.
   */
  private async implementationChain(folder: string, head: string, base: string, extra: number) {
    const chain: string[] = [];
    let commit = head;
    for (let step = 0; step <= extra; step++) {
      const info = await this.probe?.commitInfo?.(folder, commit).catch(() => null);
      if (!info || info.parents.length !== 1) return null;
      chain.unshift(commit);
      if (info.parents[0] === base) return chain;
      commit = info.parents[0];
    }
    return null;
  }
  private subagentDocumentPaths(w: Workflow, root: string) {
    const folder = w.subagents?.evidence?.documentFolder ?? planDocumentFolder(w.id, { next: w.lastInstruction, handoff: "" });
    const docs = path.relative(root, path.resolve(root, folder));
    return docs && docs !== ".." && !docs.startsWith(".." + path.sep) && !path.isAbsolute(docs) ? [docs] : [];
  }
  /**
   * Compares the executor's sub-agent report with the plan, the user's choices and the files that really changed since
   * the instruction left. A mismatch is sent back to the executor with every reason (at most MAX_RUN_REPAIRS times; then
   * the user decides). True when the result was sent back or stopped here.
   * Contract 12 교차개발 never returns or stops: it skips the provider evidence, records every mismatch as a scope
   * warning and hands the result to the planner's review (false).
   */
  private async returnSubagentResult(w: Workflow, d: Decision): Promise<boolean> {
    const state = w.subagents!;
    const plan = state.plan!;
    const provider = this.executorProvider(w);
    const folder = workFolder(w);
    const evidence = state.evidence;
    const exact = !!evidence || state.base === SUBAGENT_EVIDENCE_REQUIRED;
    const changed = exact
      ? evidence?.baseline != null && evidence.planHash === state.planHash
        ? await this.probe?.compareSubagentBaseline?.(folder, evidence.baseline).catch(() => null) ?? null
        : null
      : state.base ? await this.probe?.changedFiles?.(folder, state.base) ?? null : null;
    const reportSchema = exact ? subagentRunReportSchema : legacySubagentRunReportSchema;
    // 교차개발 compares a report longer than the stored bound up to that bound and warns about the rest.
    const overflow = startMethod(w) === "cross" && (d.subagentRuns?.length ?? 0) > MAX_REPORTED_RUNS;
    const reportedRuns = overflow ? d.subagentRuns!.slice(0, MAX_REPORTED_RUNS) : d.subagentRuns;
    const reported = reportedRuns === undefined ? undefined : reportSchema.safeParse(reportedRuns);
    const previous = subagentRuns(state);
    const merged = reported?.success ? replaceSubagentRuns(previous, reported.data) : previous;
    const root = (await this.probe?.identity?.(folder))?.root ?? folder;
    const problems = subagentRunProblems({ plan, choices: state.choices, provider,
      runs: reported && !reported.success ? reportedRuns : merged.length || reported ? merged : undefined,
      changed, exact, allowed: this.subagentDocumentPaths(w, root) });
    if (reported?.success) {
      const valid = reportSchema.safeParse(merged.filter(run => plan.branches.some(branch => branch.id === run.branch)));
      if (valid.success) {
        const legacyCompatible = legacySubagentRunReportSchema.safeParse(valid.data).success;
        // A truncated report could be mistaken for evidence. Store the entire report
        // in one field and keep the old state readable by previous engines.
        state.runs = legacyCompatible ? valid.data : [];
        if (evidence) evidence.runs = legacyCompatible ? undefined : valid.data;
      }
    }
    this.scopeAttestations.delete(w.id);
    let unrepairable = false;
    if (contract11(w) && changed !== null && !problems.length) {
      const inspection = await this.inspectDelegatedChildren(w, merged, false);
      problems.push(...inspection.problems);
      // The separate implementation conversation keeps its repair loop; only the director's evidence stops here.
      unrepairable = !!inspection.stop && directsChildren(w);
      if (!inspection.problems.length && inspection.scope?.length) this.scopeAttestations.set(w.id, inspection.scope);
    }
    if (evidence) evidence.comparison = changed === null ? "unavailable" : undefined;
    if (changed === null) problems.push(exact
      ? evidence?.baseline != null
        ? "Git 변경 확인 불가: 현재 작업 폴더의 변경 근거를 읽지 못했습니다. 파일을 보존한 상태에서 Git 상태를 확인하세요."
        : "Git 변경 확인 불가: 승인 당시 기준이 없습니다. 파일을 보존하고 계획 담당에게 기준을 새로 기록할 실행 계획을 요청하세요."
      : "기준 커밋 대비 실제 변경 파일을 Git에서 읽지 못했습니다. 작업 폴더의 Git 상태를 확인하세요.");
    if (startMethod(w) === "cross") {
      // The planner judges the comparison in its review; no return, no repair count, no stop.
      if (overflow)
        problems.push(`subagentRuns ${d.subagentRuns!.length}개 중 상한 ${MAX_REPORTED_RUNS}개까지만 대조했습니다. 나머지 실행 기록은 직접 확인하세요.`);
      state.issue = problems.join("\n");
      state.repairs = 0;
      this.showScopeWarning(w, problems.length ? `범위 경고: ${state.issue}` : "");
      if (evidence && !problems.length) {
        evidence.comparison = "matched";
        evidence.timing = observeSubagentTiming(plan.branches);
      }
      return false;
    }
    if (!problems.length) {
      if (evidence) {
        evidence.comparison = "matched";
        // The public provider API exposes no verified branch binding plus child lifecycle times.
        evidence.timing = observeSubagentTiming(plan.branches);
      }
      state.issue = "";
      state.repairs = 0;
      return false;
    }
    state.issue = problems.join("\n");
    state.repairs++;
    if (unrepairable) {
      // Same stopped state as an exhausted repair loop, so a resume still sends the reasons back once more.
      state.repairs = MAX_RUN_REPAIRS + 1;
      if (w.delegatedExecution) w.delegatedExecution.phase = "blocked";
      w.status = "needs_input";
      w.asker = null;
      this.touch(w, "하위 에이전트 대조 실패: 지휘에게 되돌려도 바뀌지 않는 사유라 되돌리지 않고 바로 멈췄습니다. 확인 후 재개하세요." +
        `\n${state.issue}`);
      return true;
    }
    if (state.repairs > MAX_RUN_REPAIRS) {
      if (w.delegatedExecution) w.delegatedExecution.phase = "blocked";
      // A stop, not a question: nobody owes an answer, so a plain resume sends the reasons to the executor again.
      w.status = "needs_input";
      w.asker = null;
      // The rule stays; an approved change outside every branch is resolved by a new plan that lists the file.
      const unowned = problems.some(problem => problem.includes(UNOWNED_FILE));
      const advice = directsChildren(w) ? "승인된 변경이면 계획에 해당 경로를 소유하는 자식 갈래를 명시하세요." : UNOWNED_FILE_ADVICE;
      this.touch(w, `하위 에이전트 실행 기록이 ${MAX_RUN_REPAIRS}회 되돌린 뒤에도 배정과 맞지 않습니다. 확인 후 재개하세요.` +
        (unowned ? ` ${advice}` : "") + `\n${state.issue}`);
      return true;
    }
    this.queue(w, directsChildren(w) ? "plan" : "execute", this.childRepair(w, problems), "execute", w.contract < 11);
    this.touch(w, `하위 에이전트 대조 실패로 구현 담당에게 되돌렸습니다 (${state.repairs}/${MAX_RUN_REPAIRS}).`);
    return true;
  }
  private async act(w: Workflow, role: Role, d: Decision, report: string, inbox: Inbox) {
    // Contract 10: a result that does not match the sub-agent assignment goes back to the executor, not to the planner.
    const childResult = (role === "execute" || role === "plan" && directing(w)) && d.status === "result" && !d.planReview;
    if (childResult && w.subagents?.plan && await this.returnSubagentResult(w, d)) return;
    if (role === "plan" && d.status === "plan" && (await this.db()).childWriteDeliveries?.[w.id]) {
      w.status = "needs_input";
      this.touch(w, "현재 자식의 실행 결과를 확인하기 전에 배정을 교체할 수 없습니다.");
      return;
    }
    // A later plan from the planner is judged by the follow-up review before any flow can deliver it.
    if (role === "plan" && d.status === "plan" && await this.planReviewGate.holdFollowUp(w, inbox, d)) return;
    // 병렬개발 has no follow-up review (capabilities): a re-plan asking for one is an ordinary new start, and says so.
    const skippedFollowUp = selfBuilds(w) && role === "plan" && d.status === "plan" && !!d.followUpReview && !!w.lastInstruction;
    if (skippedFollowUp) this.touch(w, SELF_FOLLOW_UP_SKIPPED);
    if (await this.planReviewGate.receive(w, role, d)) return;
    if (selfBuilds(w) && role === "plan" && await this.selfAct(w, d, inbox)) return;
    if (childResult && w.delegatedExecution?.phase === "executing")
      w.delegatedExecution.phase = "verifying";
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
    const final = w.contract === 11 && role === "plan" && w.phase === "review" &&
      w.delegatedExecution?.phase === "verifying" ? w.delegatedExecution : null;
    const prematureComplete = directsChildren(w) && d.status === "complete" && d.pushTargets?.length && w.progress !== "pushed";
    if (final && (prematureComplete || this.finalPushRequest(d, inbox.text))) {
      if (final.reviewIssue || !final.evidenceRefs.length || !w.pushTargets.length || w.invalidTargets) {
        this.repairFinalApproval(w, final.reviewIssue || "상태 블록에 유효한 pushTargets와 검증된 대상 커밋이 필요합니다.");
        return;
      }
      delete final.reviewRepairs;
      if (!w.pushApprovalPending) this.awaitPushApproval(w, inbox.agentId, "done");
      delete w.pushApprovalRequested;
      if (prematureComplete) {
        w.status = "needs_input";
        w.asker = "plan";
        this.touch(w, "최종 검증을 확인했습니다. 푸시 대상 확인에서 승인하세요.");
        return;
      }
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
      d.status === "continue" || (d.status === "plan" && this.sameInstruction(w, d));
    if (d.status === "complete") await this.complete(w, d, role);
    else if (held && proceeds) {
      w.pending = held;
      this.lowerRequestedApproval(w);
    }
    else if (d.status === "continue") this.queue(w, role, d.next, w.phase);
    else if (d.status === "plan") {
      await this.plan(w, d, report, inbox, !!held?.instruction);
      if (skippedFollowUp && w.pending?.role === "plan" && w.pending.instruction) this.skippedFollowUps.set(w.id, w.pending.id);
    }
    else if (w.plan) await this.reviewConflict(w);
    else w.status = "completed";
  }
  /**
   * 병렬개발 (contract 12): the planner's own report after its start instruction. No child record, review round trip or
   * stage refusal: the scope is compared with the start's Git baseline as a warning, and the report either waits for the
   * user's push approval or goes back to the same conversation. False leaves the ordinary `act` path (plan, input,
   * continue, note and a complete without a pending approval).
   */
  private async selfAct(w: Workflow, d: Decision, inbox: Inbox): Promise<boolean> {
    // Only the same report repeated stops; any other decision clears the last correction.
    const kind = d.status === "complete" ? "targets" : d.status === "result" ? "result" : null;
    if (w.selfRepair && w.selfRepair.kind !== kind) delete w.selfRepair;
    // Started means the start instruction really went out (its Git baseline is recorded), not merely queued.
    if (!selfStarted(w)) {
      if (d.status !== "result") return false;
      // A start still waiting (for the folder, or held for the user's answer) goes out as it is after an early result.
      if (w.held?.instruction && !w.pending) {
        w.pending = w.held;
        w.held = null;
      }
      if (w.pending?.role === "plan" && w.pending.instruction && w.pending.stage === "queued") {
        w.asker = null;
        if (w.status === "needs_input" && !w.quotaPause && !w.transientPause) w.status = "active";
        this.touch(w, SELF_EARLY_RESULT_KEPT);
        return true;
      }
      // Before any start nobody asked for an implementation; the conversation's next turn continues the flow.
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, SELF_EARLY_RESULT);
      return true;
    }
    if (d.status === "input" || d.status === "complete" || d.status === "result" || d.pushTargets?.length)
      await this.recordScopeWarning(w);
    const reports = d.status === "complete" || d.status === "result";
    let awaiting = w.pushApprovalPending && w.progress !== "pushed";
    // Valid targets still stored from a wait a later step lowered owe their push: the report waits for it again.
    if (reports && !awaiting && w.pushTargets.length && !w.invalidTargets && w.progress !== "pushed" && w.progress !== "no_push" &&
        !(d.status === "complete" && parseProgress(`${d.summary}\n${d.handoff}`) === "no_push") && this.approvalOpen(w)) {
      this.awaitPushApproval(w, inbox.agentId, "done");
      awaiting = true;
    }
    if (awaiting && reports) {
      // captureArtifacts opened the approval for the reported targets: a complete or result waits there (U3).
      delete w.selfRepair;
      w.status = "needs_input";
      w.asker = "plan";
      this.touch(w, SELF_PUSH_WAIT + (w.scopeWarning ? `\n${w.scopeWarning}` : ""));
      return true;
    }
    // Only a complete that itself reports targets is refused: the correction lets a complete without pushTargets end a
    // run with nothing to push, so the earlier unreadable targets still stored do not hold that one back.
    if (d.status === "complete" && w.invalidTargets && reportsTargets(inbox.text)) {
      // Targets the host could not take never complete the task: the reason goes back, the same reason again stops, and
      // so does a report after two corrections in a row whatever its reason.
      const reason = w.artifactNotice.trim() || "푸시 대상 형식이 올바르지 않습니다.";
      w.asker = null;
      const corrections = w.selfRepair?.kind === "targets" ? w.selfReportChecks?.corrections ?? 1 : 0;
      if (corrections && (w.selfRepair!.reason === reason || corrections >= MAX_SELF_TARGET_CORRECTIONS)) {
        w.status = "needs_input";
        this.touch(w, `${targetsRefused(reason)} 대화에서 다시 보고하게 하거나 재개하세요.`);
        return true;
      }
      w.selfRepair = { kind: "targets", reason };
      w.selfReportChecks = { ...w.selfReportChecks, corrections: corrections + 1 };
      // The correction itself carries the reason; the next message does not note it again.
      this.settlePushNote(w, inbox.agentId, [reason]);
      this.queue(w, "plan", targetsCorrection(reason), w.phase);
      this.touch(w, `푸시 대상을 받지 못해 완료하지 않고 정정을 요청했습니다(${corrections + 1}/${MAX_SELF_TARGET_CORRECTIONS}): ${reason}`);
      return true;
    }
    if (d.status === "result") {
      // Targets this result reported but the host could not take: their reason, not "no targets", is what the stop says.
      const refused = w.invalidTargets && reportsTargets(inbox.text) ? w.artifactNotice.trim() || "푸시 대상 형식이 올바르지 않습니다." : "";
      // A second result in a row without targets would only repeat the nudge: the user decides instead.
      if (w.selfRepair?.kind === "result") {
        const reason = refused || w.selfRepair.reason;
        w.status = "needs_input";
        w.asker = null;
        this.touch(w, (reason ? `병렬개발 결과의 ${targetsRefused(reason)} 대화에서 푸시 대상을 고쳐 다시 보고하게 하거나 재개하세요.` : SELF_RESULT_STOP) +
          (w.scopeWarning ? `\n${w.scopeWarning}` : ""));
        return true;
      }
      w.selfRepair = { kind: "result", reason: refused };
      this.queue(w, "plan", SELF_RESULT_NUDGE, "execute");
      return true;
    }
    if (d.status === "complete" && !d.pushTargets?.length && w.progress !== "pushed" && w.progress !== "no_push" &&
        parseProgress(`${d.summary}\n${d.handoff}`) !== "no_push" && parseProgress(inbox.text) !== "no_push") {
      // Commits since the start's Git baseline with nothing to push them: asked once per start, then completed with a
      // warning. Git that cannot tell completes as before.
      const unpushed = await this.unpushedCommits(w);
      const start = w.subagents?.evidence?.approvalId ?? w.lastInstruction;
      if (unpushed && w.selfReportChecks?.unpushedAsked !== start) {
        delete w.selfRepair;
        w.selfReportChecks = { ...w.selfReportChecks, unpushedAsked: start };
        w.asker = null;
        this.queue(w, "plan", SELF_UNPUSHED_ASK, w.phase);
        this.touch(w, `커밋이 있는데 푸시 대상이 없어 완료하지 않고 한 번 물었습니다(${unpushed}).`);
        return true;
      }
      if (unpushed) {
        delete w.selfRepair;
        await this.complete(w, d, "plan");
        this.touch(w, `${w.detail}\n푸시되지 않은 커밋이 있습니다(${unpushed}).`);
        return true;
      }
    }
    if (d.status === "complete") delete w.selfRepair;
    return false;
  }
  /** 병렬개발: the commits made since the start's Git baseline, as text for the screen; "" when none or Git cannot tell. */
  private async unpushedCommits(w: Workflow): Promise<string> {
    const baseline = w.subagents?.evidence?.baseline as { root?: unknown; head?: unknown } | null | undefined;
    if (!baseline || typeof baseline.head !== "string" || !baseline.head) return "";
    const root = typeof baseline.root === "string" ? baseline.root : workFolder(w);
    const head = (await this.probe?.identity?.(root).catch(() => null))?.head;
    if (!head || head === baseline.head) return "";
    if (await this.probe?.isAncestor?.(root, baseline.head, head).catch(() => null) !== true) return "";
    return `시작 기준 ${baseline.head.slice(0, 12)} 이후 HEAD ${head.slice(0, 12)}`;
  }
  /** 병렬개발's start instruction head: the one sub-agent model the user picked, for the planner's own product. */
  private selfRun(w: Workflow, plan: SubagentPlan, choices?: Record<string, SubagentChoice>) {
    const first = plan.branches[0] ? choices?.[plan.branches[0].id] : undefined;
    const choice = fixedBranchChoice(w) ?? first ?? { model: "", thinking: "" };
    const provider = w.startChoice?.model?.provider ?? w.plan?.config.provider.split("/")[0];
    return parallelRun(plan, choice, provider === "codex" ? "codex" : "claude");
  }
  /** Changed files since the start instruction that no branch or shared file owns; the stored warning never blocks. */
  private async recordScopeWarning(w: Workflow) {
    const state = w.subagents;
    const plan = state?.plan;
    const baseline = state?.evidence?.baseline as { root?: unknown } | null | undefined;
    const changed = plan && baseline
      ? await this.probe?.compareSubagentBaseline?.(workFolder(w), baseline).catch(() => null) ?? null
      : null;
    const root = typeof baseline?.root === "string" ? baseline.root : workFolder(w);
    const warnings = plan && changed ? scopeWarnings(plan, changed, this.subagentDocumentPaths(w, root)) : [];
    const warning = !plan || changed === null ? SCOPE_UNKNOWN : warnings.length ? SCOPE_WARNING + warnings.join(" ") : "";
    this.showScopeWarning(w, warning);
    if (state) state.issue = warning;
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
    const subagents = w.subagents;
    let parallel = "";
    if (subagents?.plan) {
      const comparison = subagents.evidence?.comparison;
      const legacy = !subagents.evidence && !!subagents.base && subagents.base !== SUBAGENT_EVIDENCE_REQUIRED;
      const crossIssue = startMethod(w) === "cross" ? subagents.issue : "";
      const files = crossIssue && comparison !== "unavailable" ? "불일치(아래 대조 경고)"
        : comparison === "matched" ? "승인된 계획의 시작 기준과 일치"
        : comparison === "unavailable" || subagents.base === SUBAGENT_EVIDENCE_REQUIRED && !subagents.evidence ? "확인 불가"
          : legacy && !subagents.issue ? "구형 기준(시작 HEAD)으로 검토됨" : "대조 결과 대기";
      const branches = subagents.plan.branches.map(branch => branch.id).join(", ");
      // In contract 12 '병렬개발' names the one-conversation method; the cross review names its own build.
      const label = startMethod(w) === "cross" ? "병렬모델구현" : "병렬개발";
      parallel = `\n\n${label} 파일 대조: ${files}.\n갈래 실행 시간: 측정 불가 (${branches}). 제공자 이벤트로 갈래와 실제 시작·종료 시각을 연결할 수 없습니다.`;
      if (crossIssue)
        parallel += "\n병렬모델구현 대조 경고(호스트는 되돌리지 않았습니다. 구현 담당의 subagentRuns와 실제 Git 변경을 직접 확인해 판정하세요):\n" +
          // The stored issue addresses the implementer; the planner reads each one as a fact to judge.
          crossIssue.split("\n").map(line => "- " + crossReviewWarning(line)).join("\n");
      const scope = directsChildren(w) ? this.scopeAttestations.get(w.id) ?? [] : [];
      if (scope.length)
        parallel += "\n자식 기록으로 바이트를 재현하지 못해 Git 변경 범위로만 받은 갈래:\n" + scope.map(scopeAttested).join("\n") +
          "\n판정 문서에 위 갈래는 변경 범위만 대조(바이트 대조 생략)했다고 적으세요.";
    }
    this.scopeAttestations.delete(w.id);
    // 교차개발: the start model the catalog could not confirm for this delivery is judged in the same review.
    // The stored lines carry the screen's "범위 경고:" head; the review lists them under their own heading.
    if (startMethod(w) === "cross" && w.catalogWarning)
      parallel += "\n\n시작 모델 카탈로그 경고(호스트는 멈추지 않고 시작 화면의 선택대로 진행했습니다):\n" +
        w.catalogWarning.split("\n").map(line => "- " + line.replace(/^범위 경고: /, "")).join("\n");
    const verification = directsChildren(w)
      ? "\n현재 대화가 지휘한 구현입니다. 승인된 변경과 시험을 확인하고 판정 문서를 작성하세요. 아직 커밋 전이면 수락한 변경을 한 번 커밋하세요. 셸 조회·시험·커밋은 가능한 경우 각각 독립된 포그라운드 호출로 실행하세요. 그 커밋을 verification에 실제 로그와 함께 연결하고 condition은 자체 점검으로 기록하세요." +
        (w.delegatedExecution?.riskLevel === "high" ? " 고위험은 독립 최종 검증 전까지 부분 완료로 기록하고 input으로 대기하세요." : "")
      : "";
    const guide = contract11(w) && !(directsChildren(w) && w.delegatedExecution?.riskLevel === "high")
      ? "\n" + this.developmentReviewGuide(w) : "";
    this.queue(w, "plan", instruction + verification + guide + parallel + (await this.evidence(w)) + conflict, "review");
    const delivery = this.resultDeliveries.get(w.id);
    if (delivery?.phase === "captured" && delivery.turnKey && w.processed.includes(delivery.turnKey)) {
      delivery.phase = "forwarding";
      delivery.reviewDeliveryId = w.pending!.id;
    }
  }
  private async complete(w: Workflow, d: Decision, role: Role) {
    if (automates(w) && w.contract >= 2 && role === "plan") {
      // 병렬개발 has no final review record: a complete without a verdict ends without a correction round trip, and one
      // it writes anyway is only checked for the warning below.
      let problem = selfBuilds(w) && !d.verdict ? "" : this.needsFinalDevelopmentReview(w)
        ? "구현 결과와 최초 계획 담당이 확인한 변경본·시험·판정 기록이 필요합니다."
        : await verdictProblem(w.cwd, d.verdict);
      if (
        !problem && w.contract >= 3 && w.plan && w.execute &&
        w.plan.config.provider === w.execute.config.provider &&
        d.verdict?.condition !== "단일 모델"
      ) problem = "같은 모델의 별도 대화 검증은 단일 모델로 보고해야 합니다.";
      if (d.verdict) this.recordVerdict(w, d.verdict);
      else w.verdict = null;
      if (directsChildren(w) && w.delegatedExecution?.riskLevel === "high")
        problem = "고위험 구현의 독립 최종 검증이 필요합니다.";
      w.verdictIssue = problem;
      if (problem && w.completeRepairs === 0 && !selfBuilds(w)) {
        w.completeRepairs++;
        this.queue(w, "plan", VERDICT_REPAIR.replace("<사유>", problem), w.phase);
        this.touch(w, `완료 판정 정보를 한 번 다시 요청합니다: ${problem}`);
        return;
      }
      if (problem && selfBuilds(w)) {
        // 병렬개발 is its own check and the push approval is the gate: the problem stays as a warning (R2, U8).
        this.touch(w, `판정 경고(자체 점검): ${problem}`);
      } else if (problem) {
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
    // 병렬개발's screen says it ended, not the last step ("구현을 시작했습니다"); a verdict warning stays beside it.
    if (selfBuilds(w) && role === "plan")
      this.touch(w, "병렬개발 작업을 완료했습니다." + (w.verdictIssue ? `\n판정 경고(자체 점검): ${w.verdictIssue}` : ""));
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
    const branchPlan = w.subagents ? subagentPlanProblem(d, branchLimit(w)) : null;
    if (branchPlan && "problem" in branchPlan) {
      this.touch(w, branchPlanError(w, branchPlan.problem));
      w.status = "needs_input";
      w.asker = "plan";
      return;
    }
    if (directsChildren(w) && w.lastInstruction && !(w.followUp?.scopeApproved && w.followUp.enacted && w.followUp.version?.inboxKey === inbox.key)) {
      const issues = await this.followUpScope(w, d);
      if (issues.length) {
        w.status = "needs_input";
        w.asker = "plan";
        this.touch(w, issues.map(issue => issue.text).join(" ") + " 후속 계획의 범위 변경 승인이 필요합니다.");
        return;
      }
    }
    const settings = await this.startSettings(w.cwd, w.plan?.config.provider ?? "claude");
    if (this.firstPlan(w) && w.heldApproval?.inboxKey !== inbox.key) {
      this.invalidateApproval(w);
      w.heldApproval = { id: ++w.holdSeq, inboxKey: inbox.key, decisionHash: decisionHash(d), summary: d.summary, handoff: d.handoff, at: new Date().toISOString() };
    }
    if (await this.planReviewGate.hold(w, inbox, d)) return;
    // A new delivery is compared with its own baseline and catalog, so the previous run's warnings go before this plan's
    // catalog checks below can write their own.
    if (startMethod(w) === "parallel" || startMethod(w) === "cross") {
      delete w.scopeWarning;
      delete w.catalogWarning;
    }
    // 병렬개발 has no executor to pick again: after its first start the stored choice stands without another catalog read.
    if (capabilities(w).executorSelection && !(selfBuilds(w) && w.lastInstruction) && !(await this.executorChoice.selectionReady(w))) {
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
    let subagentChoices: Record<string, SubagentChoice> | undefined;
    if (branchPlan && w.subagents) {
      const selected = this.executorChoice.selectedExecutor(w);
      const provider = this.executorProvider(w);
      const fallback = {
        model: w.execute?.config.provider.split("/")[1] ?? selected?.model ?? "",
        thinking: w.execute?.config.thinkingOptionId ?? selected?.thinking ?? "",
      };
      try {
        subagentChoices = await this.checkedSubagentChoices(w, branchPlan.plan, provider, fallback);
      } catch (error) {
        w.status = "needs_input";
        w.asker = "plan";
        this.touch(w, String(error));
        return;
      }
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
      if (!w.execute && !directsChildren(w) && !selfBuilds(w)) {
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
      if (branchPlan && w.subagents && subagentChoices) {
        const hash = w.heldApproval?.decisionHash ?? decisionHash(d);
        this.adoptSubagentPlan(w, branchPlan.plan, hash);
        Object.assign(w.subagents, {
          choices: subagentChoices, base: SUBAGENT_EVIDENCE_REQUIRED, runs: [], repairs: 0,
          evidence: { approvalId: inbox.key, planHash: hash, documentFolder: planDocumentFolder(w.id, d) },
        });
      }
      w.limitPlan = "";
      w.selectionPlan = "";
      w.heldApproval = null;
      if (capabilities(w).planReview && w.planReview.stage !== "done") {
        w.planReview.outcome = w.reviewSelection.enabled ? (w.planReview.stage === "passed" ? "passed" : "unverified_approved") : "off";
        if (w.planReview.outcome === "unverified_approved") addReviewGap(w, "plan", `첫 계획 검증 없음: ${w.planReview.unverifiedReason || "검증 횟수를 다 쓴 뒤 사용자가 검증 없이 계속을 골랐습니다."}`);
        w.planReview.stage = "done"; w.reviewPlan = null;
      }
      w.resumeNote = "";
      const self = selfBuilds(w) && w.subagents?.plan ? this.selfRun(w, w.subagents.plan, subagentChoices) : "";
      const instruction = (directsChildren(w)
        ? "이 계획 대화가 지금부터 배정된 자식의 구현을 지휘합니다. 자식이 담당 파일을 수정하게 하고 부모는 제품 파일을 직접 쓰지 마세요. 자식 완료 후 전체 diff와 시험을 확인하고 result로 보고하세요. 호스트가 결과를 대조하면 최종 검증 지시가 도착합니다.\n"
        : self ? self + "\n" : "") + d.next;
      this.queue(w, directsChildren(w) || selfBuilds(w) ? "plan" : "execute", note ? `${instruction}\n\n${note}` : instruction, "execute", true);
      if (w.delegatedExecution) {
        w.delegatedExecution = {
          phase: "executing", generation: w.cycles,
          ...(directsChildren(w) ? { riskLevel: w.delegatedExecution.riskLevel === "high" || d.riskLevel === "high" ? "high" :
            w.delegatedExecution.riskLevel === "medium" || d.riskLevel === "medium" ? "medium" : d.riskLevel } : {}),
          assignments: (w.subagents?.plan?.branches ?? []).map(({ id }) => ({ branch: id, deliveryId: w.pending!.id })),
          evidenceRefs: [],
        };
        w.verification = [];
      }
    }
  }
}
