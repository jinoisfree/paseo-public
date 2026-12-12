import { z } from "zod";
import { planReviewVerdictSchema } from "./plan-review";

/** Format of the follow-up authority file; a reader refuses any other value instead of guessing. */
export const FOLLOW_UP_FORMAT = 1;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * The planner's structured request in a `plan` block: review this plan before the executor sees it.
 * `documents` names the files whose content is part of the reviewed plan; `scope` is the planner's
 * own declaration of whether the plan stays inside what the user already approved.
 */
export const followUpRequestSchema = z.object({
  documents: z.array(z.string().min(1).max(500)).max(5).default([]),
  scope: z.enum(["within", "outside"]),
}).strict();
export type FollowUpRequest = z.infer<typeof followUpRequestSchema>;

/** One submitted plan: the host-owned fixed copy that reviewer and executor read. */
export const followUpVersionSchema = z.object({
  hash: sha256,
  text: z.string(),
  instruction: z.string(),
  documents: z.array(z.object({ path: z.string(), fingerprint: sha256, copy: z.string() }).strict()).max(5),
  /** Folder of the fixed copies, relative to the follow-up vault. */
  folder: z.string(),
  planScope: z.enum(["within", "outside"]),
  /** The planner's decision as submitted, kept so the executor delivery uses the reviewed bytes. */
  decision: z.record(z.string(), z.unknown()),
  inboxKey: z.string(),
  inboxText: z.string().default(""),
  inboxAgentId: z.string().default(""),
}).strict();
export type FollowUpVersion = z.infer<typeof followUpVersionSchema>;

export const followUpStageSchema = z.enum([
  "saved", "reviewing", "revising", "passed",
  "replace", "scope", "limit", "blocked", "stopped",
  "delivered", "canceled", "expired",
]);
export type FollowUpStage = z.infer<typeof followUpStageSchema>;
/** Stages in which the generation still owns the follow-up channel. */
export const FOLLOW_UP_ACTIVE: readonly FollowUpStage[] = ["saved", "reviewing", "revising", "passed", "replace", "scope", "limit", "blocked"];

export const followUpPendingSchema = z.object({
  id: z.string(),
  role: z.enum(["plan", "reviewer"]),
  purpose: z.enum(["review", "record", "revise", "resubmit", "notice"]),
  hash: sha256,
  prompt: z.string(),
  stage: z.enum(["queued", "sending", "sent"]),
  /** Same fields as the engine's own pending message: one delivery implementation serves both channels. */
  phase: z.enum(["plan", "execute", "review"]).default("plan"),
  instruction: z.boolean().default(false),
  retry: z.boolean().optional(),
  budgetCharged: z.boolean().optional(),
  sourcePendingId: z.string().nullable().optional(),
  rememberedThrough: z.number().int().nonnegative().optional(),
  /** A review delivery counts against the round limit once, however often the same message is sent again. */
  counted: z.boolean().optional(),
  deliveryHash: z.string().optional(),
}).strict();

export const followUpSchema = z.object({
  generation: z.number().int().positive(),
  stage: followUpStageSchema,
  /** Index into FOLLOW_UP_STEPS this version has reached; set only where the matching event happens. */
  step: z.number().int().min(0).max(4).default(0),
  round: z.number().int().nonnegative().default(0),
  maxRounds: z.number().int().positive(),
  version: followUpVersionSchema.nullable().default(null),
  /** The newest submission that arrived while the reviewer still held an earlier version. */
  queued: followUpVersionSchema.nullable().default(null),
  /** Hashes already given to the reviewer in this generation, in order. */
  reviewed: z.array(sha256).default([]),
  verdict: planReviewVerdictSchema.nullable().default(null),
  pending: followUpPendingSchema.nullable().default(null),
  scopeApproved: z.boolean().default(false),
  /** Asks already made of the planner for this version: each repair request goes out once, then a user decides. */
  asked: z.object({ format: z.boolean(), resubmit: z.boolean() }).strict().default({ format: false, resubmit: false }),
  /** A plan without a review request arrived while this generation ran; the planner is told once per generation. */
  notice: z.string().default(""),
  noticeSent: z.boolean().default(false),
  /** Set once the passed version has been handed to the executor path; makes delivery exactly-once. */
  enacted: z.boolean().default(false),
  path: z.string().default(""),
  reason: z.string().default(""),
  action: z.string().default(""),
  error: z.string().default(""),
  /** The stage before a user-facing wait, so a decision can return to it. */
  resumeStage: followUpStageSchema.nullable().default(null),
}).strict();
export type FollowUp = z.infer<typeof followUpSchema>;
export type FollowUpPending = z.infer<typeof followUpPendingSchema>;

export const FOLLOW_UP_STEPS = ["재검토 요청 저장", "검토자 수신", "계획 보완 중", "통과 기록", "구현 담당 수신"] as const;
export interface FollowUpView {
  generation: number;
  stage: FollowUpStage;
  round: number;
  maxRounds: number;
  hash: string;
  path: string;
  reason: string;
  action: string;
  step: number;
  steps: string[];
  // design-stage3 C-6: present (true) only when they hold.
  /** The task waits for the user on this generation's own reason (retry is offered). */
  waiting?: boolean;
  /** '검증 없이 전달' may be chosen. */
  skippable?: boolean;
  /** '새 검증 대화로 다시' may be chosen. */
  renewable?: boolean;
  /** The last verdict was BLOCKED; the skip warning names it. */
  blockedVerdict?: boolean;
}

export const followUpViewSchema = z.object({
  generation: z.number(), stage: followUpStageSchema, round: z.number(), maxRounds: z.number(), hash: z.string(),
  path: z.string(), reason: z.string(), action: z.string(), step: z.number(), steps: z.array(z.string()),
  waiting: z.boolean().optional(), skippable: z.boolean().optional(), renewable: z.boolean().optional(), blockedVerdict: z.boolean().optional(),
});
/** Stages in which the user may hand the submitted version on without its review (design-stage3 C-2; `replace` is refused). */
export const FOLLOW_UP_SKIPPABLE: readonly FollowUpStage[] = ["limit", "blocked", "revising", "saved", "reviewing"];
/** Stages in which the user may restart the review in a new reviewer conversation (design-stage3 C-3). */
export const FOLLOW_UP_RENEWABLE: readonly FollowUpStage[] = ["blocked", "revising", "saved", "reviewing", "limit"];
/** `extra` is the task's own state the follow-up record does not hold; without it the view is the earlier one. */
export function followUpView(f: FollowUp | null | undefined, extra?: { status: string; reviewEnabled: boolean }): FollowUpView | null {
  if (!f) return null;
  const view: FollowUpView = {
    generation: f.generation, stage: f.stage, round: f.round, maxRounds: f.maxRounds,
    hash: f.version?.hash ?? "", path: f.path, reason: f.reason || f.notice, action: f.action,
    step: f.step, steps: [...FOLLOW_UP_STEPS],
  };
  if (!extra) return view;
  if (extra.status === "needs_input" && FOLLOW_UP_ACTIVE.includes(f.stage) && !!f.reason) view.waiting = true;
  if (!!f.version && FOLLOW_UP_SKIPPABLE.includes(f.stage)) view.skippable = true;
  // The same condition as the server's renew: a submitted version, a chosen reviewer and a renewable stage.
  if (!!f.version && extra.reviewEnabled && FOLLOW_UP_RENEWABLE.includes(f.stage)) view.renewable = true;
  if (f.verdict?.verdict === "BLOCKED") view.blockedVerdict = true;
  return view;
}
