import { adviceSchema } from "./recommendation";
import { z } from "zod";
import { generalCardSchema } from "./general-agent";
import { executorPickerCardSchema } from "./executor-picker";
import { coordinationKeySchema } from "./executor-coordination";
export const modePickerCardSchema = z.object({ workflowId: z.string(), advice: z.array(adviceSchema).max(20).optional() }).strict();
export const placementPickerCardSchema = z.object({ workflowId: z.string(), number: z.number(), title: z.string() }).strict();
export const coordinationCardSchema = coordinationKeySchema;
/** A follow-up review waiting for the user. The card reads the current state; these values pin the wait it was posted for. */
export const followUpWaitCardSchema = z.object({
  // design-stage3 C-4: contract 12 also posts the visible waits of the other active stages (e.g. revising).
  workflowId: z.string(), generation: z.number(), stage: z.enum(["scope", "limit", "blocked", "saved", "reviewing", "revising", "passed", "replace"]), hash: z.string(),
}).strict();
/** A push approval wait. `key` is the approval target fingerprint (`pushReviewKey`) when the card was posted. */
export const pushApprovalCardSchema = z.object({ workflowId: z.string(), key: z.string() }).strict();
/**
 * The text `pushReviewKey` (server/push-review.ts) hashes with SHA-256. The push card hashes the targets it reads from
 * the status view the same way to tell whether the approval target changed after the card was posted.
 */
export function pushTargetsCanonical(targets: readonly {
  repository: string; remote: string; branch: string; commit: string;
  snapshot?: { developmentCommit: string } | null; publicIntegration?: { developmentCommit: string; publicBase: string } | null;
}[]): string {
  return JSON.stringify(targets.map((t) => [t.repository, t.remote, t.branch, t.commit, ...(t.snapshot ? [t.snapshot.developmentCommit] : []), ...(t.publicIntegration ? ["public-integration", t.publicIntegration.developmentCommit, t.publicIntegration.publicBase] : [])]).sort());
}
export const timelineCardSchemas = {
  "mode-picker": modePickerCardSchema,
  "executor-picker": executorPickerCardSchema,
  "placement-picker": placementPickerCardSchema,
  "general-agent": generalCardSchema,
  "executor-coordination": coordinationCardSchema,
  "follow-up-wait": followUpWaitCardSchema,
  "push-approval": pushApprovalCardSchema,
} as const;
export type TimelineCardKind = keyof typeof timelineCardSchemas;
