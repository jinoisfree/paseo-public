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
