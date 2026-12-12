import { z } from "zod";
import { FULL_OID } from "./git-oid";
import { subagentChoiceSchema } from "./subagent-plan";

const worker = subagentChoiceSchema.extend({ provider: z.enum(["claude", "codex"]) }).strict();

export const startSelectionSchema = z.object({
  scope: z.string().trim().min(1).max(16000),
  mode: z.enum(["simple", "single", "parallel"]),
  location: z.enum(["current", "separate"]),
  workerChoice: worker.nullable(),
  branchDefault: worker.nullable(),
  reviewChoice: worker.nullable(),
  placement: z.enum(["worktree", "wait"]),
  requestId: z.string().trim().min(1).max(240),
}).strict().superRefine((selection, ctx) => {
  const { mode, location, workerChoice, branchDefault, reviewChoice } = selection;
  if (mode === "simple" && (location !== "current" || workerChoice || branchDefault || reviewChoice))
    ctx.addIssue({ code: "custom", message: "단순 개발은 현재 대화에서 직접 진행합니다." });
  if (mode !== "simple" && !workerChoice)
    ctx.addIssue({ code: "custom", message: "구현 모델과 추론을 선택하세요." });
  if (mode === "parallel" ? (!branchDefault || branchDefault.provider !== workerChoice?.provider) : !!branchDefault)
    ctx.addIssue({ code: "custom", message: "병렬개발은 구현 제품 안에서 갈래 모델과 추론을 선택해야 합니다." });
});
export type StartSelection = z.infer<typeof startSelectionSchema>;

/** Contract 12: the start screen's choice of 단독개발·병렬개발·교차개발. */
export const startChoiceSchema = z.object({
  version: z.literal(12),
  method: z.enum(["solo", "parallel", "cross"]),
  /** 교차개발 only. */
  build: z.enum(["single", "parallel"]).nullable(),
  /** 병렬개발: the sub-agent model (same product as the conversation); 교차개발: the implementer. */
  model: worker.nullable(),
  /** null = no review. */
  review: worker.nullable(),
  placement: z.enum(["worktree", "wait"]),
  scope: z.string().trim().min(1).max(16000),
  requestId: z.string().trim().min(1).max(240),
}).strict().superRefine((c, ctx) => {
  if (c.method === "solo" && (c.build || c.model || c.review))
    ctx.addIssue({ code: "custom", message: "단독개발은 현재 대화가 직접 진행하며 구현 모델·검증을 고르지 않습니다." });
  if (c.method !== "solo" && !c.model) ctx.addIssue({ code: "custom", message: "구현 모델과 추론을 선택하세요." });
  if ((c.method === "cross") !== !!c.build) ctx.addIssue({ code: "custom", message: "구현 방식은 교차개발에서만 고릅니다." });
  if (c.method !== "cross" && c.placement !== "wait")
    ctx.addIssue({ code: "custom", message: "한 대화 방식은 앞 작업이 끝나면 시작합니다." });
});
export type StartChoice = z.infer<typeof startChoiceSchema>;
export const METHOD_NAMES = { solo: "단독개발", parallel: "병렬개발", cross: "교차개발" } as const;
export const BUILD_NAMES = { single: "단일모델구현", parallel: "병렬모델구현" } as const;
/** "교차개발 · 병렬모델구현", "병렬개발", … */
export function startChoiceLabel(c: StartChoice): string {
  return c.method === "cross" && c.build ? `${METHOD_NAMES.cross} · ${BUILD_NAMES[c.build]}` : METHOD_NAMES[c.method];
}

export const delegatedExecutionSchema = z.object({
  phase: z.enum(["reserved", "executing", "verifying", "blocked"]),
  generation: z.number().int().positive(),
  riskLevel: z.enum(["low", "medium", "high"]).optional(),
  implementationCommit: z.string().regex(FULL_OID).optional(),
  deliveryHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  settledWriteDelivery: z.string().min(1).optional(),
  reviewRepairs: z.number().int().nonnegative().optional(),
  reviewIssue: z.string().optional(),
  assignments: z.array(z.object({ branch: z.string().min(1), deliveryId: z.string().min(1), childId: z.string().min(1).optional() }).strict()),
  evidenceRefs: z.array(z.string().min(1)),
}).strict();
