import { z } from "zod";

/** design-stage3 B-8: at most this many records of work that went on without a review are kept per task. */
export const REVIEW_GAP_LIMIT = 20;
export const reviewGapSchema = z.object({
  kind: z.enum(["plan", "follow-up"]),
  text: z.string(),
  at: z.number(),
});
export type ReviewGap = z.infer<typeof reviewGapSchema>;

/**
 * Records that a plan (or a follow-up plan) went on without a review. The same text right after itself is not
 * recorded again; past the limit the oldest record goes, so the newest unverified step is always shown.
 */
export function addReviewGap(w: { reviewGaps?: ReviewGap[] }, kind: ReviewGap["kind"], text: string, at = Date.now()): void {
  const gaps = w.reviewGaps ?? [];
  if (gaps.at(-1)?.text === text) return;
  gaps.push({ kind, text, at });
  if (gaps.length > REVIEW_GAP_LIMIT) gaps.splice(0, gaps.length - REVIEW_GAP_LIMIT);
  w.reviewGaps = gaps;
}
