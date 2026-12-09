import { z } from "zod";
import { usageLimit, permanentFailure } from "./quota";

export const transientPauseSchema = z.object({
  role: z.enum(["plan", "execute", "reviewer"]),
  phase: z.enum(["plan", "execute", "review"]),
  failure: z.string(),
  prompt: z.string().nullable().default(null),
  instruction: z.boolean().default(false),
  budgetCharged: z.boolean().default(false),
  sourcePendingId: z.string().nullable().default(null),
  followUp: z.boolean().optional(),
  lastCheckedAt: z.number().nullable().default(null),
  attempts: z.number().int().nonnegative(),
  checksFailed: z.number().int().nonnegative().default(0),
  nextCheckAt: z.number(),
  firstAt: z.number(),
  kind: z.enum(["turn", "error"]),
  /**
   * The login the conversation's provider needs. The retry waits for the credentials to change, which only the user can
   * cause at the operating system's login window; `fingerprint` is what they were when the turn failed (null when the
   * host cannot observe them, and the retry then follows the saved schedule).
   */
  auth: z.object({ provider: z.string(), fingerprint: z.string().nullable() }).optional(),
});
/** How often a waiting login is looked at. Reading one credentials file is cheap, so this is short. */
export const AUTH_POLL_MS = 5_000;
/** When the login cannot be observed (for example a keychain), the request is repeated at this fixed interval instead of the backoff that reaches an hour. */
export const AUTH_BLIND_RETRY_MS = 120_000;
export function transientFailure(text: string, code?: string): boolean {
  if (permanentFailure(text, code)) return false;
  if (usageLimit("codex", text, code) || usageLimit("claude", text, code)) return false;
  if (code === "rate_limit_exceeded" || /rate[ -]?limit|too many requests|\b429\b/i.test(text)) return true;
  return /at capacity|overloaded|\b(?:529|500|502|503|504)\b|\b(?:timeout|timed\s+out)\b|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)\b|socket hang up|network error|fetch failed|DaemonConnectionError|Transport not connected|\bdisconnected\b|app-server exited/i.test(
    text,
  );
}
export function transientDelay(attempts: number): number {
  return [1, 3, 10, 30, 60][Math.min(Math.max(attempts, 0), 4)] * 60_000;
}
