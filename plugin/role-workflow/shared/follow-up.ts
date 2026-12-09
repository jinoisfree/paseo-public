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
}

export const followUpViewSchema = z.object({
  generation: z.number(), stage: followUpStageSchema, round: z.number(), maxRounds: z.number(), hash: z.string(),
  path: z.string(), reason: z.string(), action: z.string(), step: z.number(), steps: z.array(z.string()),
});
export function followUpView(f: FollowUp | null | undefined): FollowUpView | null {
  if (!f) return null;
  return {
    generation: f.generation, stage: f.stage, round: f.round, maxRounds: f.maxRounds,
    hash: f.version?.hash ?? "", path: f.path, reason: f.reason || f.notice, action: f.action,
    step: f.step, steps: [...FOLLOW_UP_STEPS],
  };
}
