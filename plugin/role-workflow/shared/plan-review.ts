import { z } from "zod";
import { executorSelectionSchema } from "./executor-selection";

export const planReviewVerdictSchema = z.object({
  planHash: z.string().regex(/^[a-fA-F0-9]{64}$/),
  verdict: z.enum(["APPROVED", "BLOCKED"]),
  // Follow-up reviews only: whether the reviewer judges the plan to stay inside the user's delegation.
  scope: z.enum(["within", "outside"]).optional(),
  findings: z.array(z.object({
    id: z.string().min(1), severity: z.enum(["차단", "권고"]),
    text: z.string().min(1).max(2000), evidence: z.string().min(1).max(2000),
  }).strict()).max(30),
}).strict().superRefine((value, ctx) => {
  const blocked = value.findings.some(f => f.severity === "차단");
  if ((value.verdict === "BLOCKED") !== blocked)
    ctx.addIssue({ code: "custom", message: "BLOCKED는 차단 지적이 필요하고 APPROVED는 차단 지적을 허용하지 않습니다." });
});
export const reviewSelectionSchema = executorSelectionSchema.extend({ enabled: z.boolean().nullable().default(null) });
export const DEFAULT_REVIEW_ROUNDS = 20;
export const planReviewSchema = z.object({
  stage: z.enum(["off", "waiting_choice", "reviewing", "revising", "passed", "limit", "unverified_approved", "done"]).default("waiting_choice"),
  round: z.number().int().nonnegative().default(0),
  maxRounds: z.number().int().positive().default(DEFAULT_REVIEW_ROUNDS),
  hash: z.string().default(""),
  verdict: planReviewVerdictSchema.nullable().default(null),
  path: z.string().default(""),
  outcome: z.enum(["passed", "unverified_approved", "off"]).nullable().default(null),
  error: z.string().default(""),
  // design-stage3 B-2: optional keys only, so an earlier build drops them and a record without them is stored unchanged.
  /** Why a `limit` stage stopped on a review it could not settle rather than on the round count. */
  halt: z.enum(["violation", "hash", "format", "note", "reviewer"]).optional(),
  /** Continue unverified at the next hold or recording answer (the user's skip, or a failed reviewer replacement). */
  skipped: z.boolean().optional(),
  /** The reviewer conversation was already recreated once for this held plan. */
  regenerated: z.boolean().optional(),
  /** The planner was asked once for a plan after a BLOCKED verdict answered by a note. */
  noteAsked: z.boolean().optional(),
  /** Why the plan went on without a pass, in words the user reads. */
  unverifiedReason: z.string().optional(),
});
export type PlanReview = z.infer<typeof planReviewSchema>;
export type PlanReviewHalt = NonNullable<PlanReview["halt"]>;

/** design-stage3 B-5: the one correction asked of a reviewer whose planHash names another plan. */
export const PLAN_HASH_REPAIR = (hash: string) =>
  `planHash가 현재 보관 계획과 다릅니다. 현재 보관 계획의 planHash는 ${hash}입니다. 작업을 다시 하지 말고 이 계획에 대한 판정을 같은 형식의 상태 블록으로만 다시 출력하세요.`;
/** design-stage3 B-5: the one request after a BLOCKED verdict was answered by a note. */
export const BLOCKED_NOTE_REASK = "계획 검증에 차단 지적이 있어 note로는 진행할 수 없습니다. 지적을 반영한 plan을 내거나, 계획을 유지한다면 반박 근거를 summary에 적고 같은 plan을 다시 내세요. 다시 낸 plan은 검증을 한 번 더 받습니다.";
/** design-stage3 B-5: the stop sentences of `halt` that are not a problem text of their own. */
export const HALT_TEXT = {
  violation: "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다.",
  note: "계획 담당이 차단 판정 뒤 새 계획 없이 두 번 응답했습니다.",
} as const;
export type ReviewSelection = z.infer<typeof reviewSelectionSchema>;

export function reviewerEligibility(planner: string, provider: string, model: string,
  enabled: boolean, modes: readonly string[], mode: string): string | null {
  if (!enabled) return "꺼진 제품입니다.";
  // Codex exposes auto in its mode catalog; its reviewer gets a per-agent read-only
  // sandbox independently of that mode. Keep native read-only catalogs compatible.
  if (!(provider === "codex" ? ["auto", "read-only"].includes(mode) : mode === "plan")) return "읽기 전용 권한 모드가 아닙니다.";
  if (!modes.includes(mode)) return `읽기 전용 권한 모드 ${mode}를 사용할 수 없습니다.`;
  if (planner === provider) return "계획 담당 모델을 확인한 뒤 같은 제품의 검증 모델을 선택하세요.";
  if (planner === `${provider}/${model}`) return "계획 담당과 다른 (제품, 모델)을 선택하세요.";
  return null;
}

/** User-facing progress shared by the picker and dashboard. */
export function reviewProgress(review: Partial<PlanReview>, context: { selection?: Partial<Pick<ReviewSelection, "enabled" | "stage">>; hasPlan?: boolean } = {}): string {
  const stages = { off: "검증 안 함", waiting_choice: "검증 설정 필요", reviewing: "검증 중", revising: "계획 담당이 반영 중",
    passed: "통과", limit: "횟수 소진", unverified_approved: "통과 없이 승인", done: "구현에 넘김" };
  let stage = stages[review.stage ?? "waiting_choice"];
  let guidance = "";
  if (!review.stage || review.stage === "waiting_choice") {
    if (context.selection?.enabled === false) stage = "검증 안 함";
    else if (context.selection?.enabled === true && context.selection.stage === "ready") {
      stage = context.hasPlan ? "검증 시작 대기" : "첫 계획 기다리는 중";
      if (!context.hasPlan) guidance = " · 검증 설정이 저장되었습니다. 계획 담당이 첫 계획을 제출하면 자동으로 검증합니다.";
    }
  }
  const outcomes = { passed: "통과", unverified_approved: "통과 없이 승인", off: "검증 안 함" };
  return `검증 ${review.round ?? 0}/${review.maxRounds ?? DEFAULT_REVIEW_ROUNDS}회 · ${stage} · 판정: ${review.verdict ? (review.verdict.verdict === "APPROVED" ? "통과" : "고칠 점 있음") : "아직 없음"} · 꼭 고칠 점 ${review.verdict?.findings.filter(f => f.severity === "차단").length ?? 0}개${guidance}\n기록 파일: ${review.path ?? ""}\n최종 결과: ${review.outcome ? outcomes[review.outcome] : "아직 없음"}`;
}
