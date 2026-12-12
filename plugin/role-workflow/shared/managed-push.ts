import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { pushTargetSchema, verificationSchema, verdictSchema } from "./artifacts";
import { FULL_OID } from "./git-oid";

export const managedPushStateSchema = z.enum([
  "prepared",
  "running",
  "checking",
  "pushed",
  "failed",
  "unknown",
]);
export const managedPushTargetSchema = pushTargetSchema.extend({
  remoteUrl: z.string(),
  snapshotTree: z.string().regex(FULL_OID).optional(),
  exitCode: z.number().int().nullable().default(null),
  verified: z.boolean().nullable().default(null),
  alreadyIncluded: z.boolean().default(false),
  startedAt: z.string().nullable().default(null),
  finishedAt: z.string().nullable().default(null),
  error: z.string().default(""),
}).superRefine((target, ctx) => {
  if (target.snapshot && target.publicIntegration)
    ctx.addIssue({ code: "custom", message: "공개 모드를 함께 지정할 수 없습니다." });
  if (!!target.snapshot !== !!target.snapshotTree)
    ctx.addIssue({ code: "custom", message: "스냅샷 검증 기록이 불완전합니다. 새 요청을 준비하세요." });
});
export const managedPushSchema = z.object({
  id: z.string().uuid(),
  workflowId: z.string(),
  epoch: z.number().int().nonnegative(),
  state: managedPushStateSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  approvedAt: z.string().nullable().default(null),
  targets: z.array(managedPushTargetSchema).min(1).max(8),
  error: z.string().default(""),
});
export type ManagedPush = z.infer<typeof managedPushSchema>;
export const preparePush = defineRpc({
  name: "workflow.push-prepare",
  input: z.object({ id: z.string() }),
  output: managedPushSchema,
});
export const executePush = defineRpc({
  name: "workflow.push-execute",
  input: z.object({ id: z.string(), requestId: z.string().uuid(), approved: z.literal(true) }),
  output: managedPushSchema,
});
export const recheckPush = defineRpc({
  name: "workflow.push-recheck",
  input: z.object({ id: z.string(), requestId: z.string().uuid() }),
  output: managedPushSchema,
});

const retirementTarget = pushTargetSchema.omit({ snapshot: true, publicIntegration: true }).strict();
export const retireImplementationInput = z.strictObject({
  id: z.string().min(1).max(240),
  deliveryId: z.string().min(1).max(240),
  deliveryHash: z.string().regex(/^[0-9a-f]{64}$/),
  turnKey: z.string().min(1).max(240),
  followUp: z.strictObject({ generation: z.number().int().positive(), planHash: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
  expectedTarget: retirementTarget,
  target: retirementTarget,
  verification: z.array(verificationSchema.strict()).min(1).max(32),
  verdict: verdictSchema.extend({ judgement: z.literal("완료"), condition: z.literal("교차 모델") }).strict(),
});
export type RetirementInput = z.infer<typeof retireImplementationInput>;
export const retireImplementation = defineRpc({
  name: "workflow.retire-implementation",
  input: retireImplementationInput,
  output: z.strictObject({ ok: z.literal(true), detail: z.string() }),
});
