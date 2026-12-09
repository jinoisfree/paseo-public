import { z } from "zod";

/**
 * What a parallel task came to, decided in one place. The parent's progress rows, the result card, the notification and
 * the push approval all read this and nothing else, so they cannot disagree about whether the work is finished.
 */
export interface CheckRecord { command: string; commit: string; exitCode: number | null; state?: string; logPath?: string }
export interface RequiredCheck { id: string; command: string }
export const checkResultSchema = z.object({
  id: z.string(), command: z.string(), state: z.enum(["passed", "failed", "missing"]),
  exitCode: z.number().int().nullable(), commit: z.string(), logPath: z.string(),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

/**
 * Each required check against the records of one commit: passed only with a record that matched the commit's own log and
 * ended with 0; failed when any record of that commit failed; missing otherwise. A record of another commit is no evidence.
 */
export function checkResults(required: RequiredCheck[], records: CheckRecord[], commit: string): CheckResult[] {
  const own = records.filter(row => row.commit === commit);
  const broken = own.some(row => row.state === "failed" || (row.exitCode !== null && row.exitCode !== 0));
  return required.map(check => {
    const hit = own.find(row => row.command === check.command && row.state === "matched" && row.exitCode === 0);
    const failing = own.find(row => row.command === check.command && (row.state === "failed" || (row.exitCode !== null && row.exitCode !== 0)));
    const row = hit ?? failing;
    return { id: check.id, command: check.command, state: hit ? "passed" as const : failing || broken ? "failed" as const : "missing" as const,
      exitCode: row?.exitCode ?? null, commit, logPath: row?.logPath ?? "" };
  });
}

export const outcomeSchema = z.object({
  state: z.enum(["running", "waiting", "incomplete", "completed"]),
  progress: z.object({
    total: z.number().int(), received: z.number().int(),
    /** Branches that have no conversation yet because a branch they follow is not accepted. */
    waiting: z.array(z.string()), repairing: z.array(z.string()), login: z.array(z.string()),
    accepted: z.array(z.string()), failed: z.array(z.string()), integrating: z.boolean(),
  }),
  result: z.object({
    commit: z.string(), worktree: z.string(), summary: z.string(), checks: z.array(checkResultSchema), condition: z.string(),
  }).nullable(),
  incomplete: z.object({
    cause: z.string(), attempts: z.number().int(), preserved: z.array(z.string()), resume: z.string(),
  }).nullable(),
  /** The one thing only the user can do, with its reason; null when nothing is waiting on them. */
  /** `at` (ms) is the next fixed login check when the login cannot be observed; the screen shows it in the viewer's own time zone. */
  action: z.object({ reason: z.string(), label: z.string(), at: z.number().optional() }).nullable(),
});
export type ParallelOutcome = z.infer<typeof outcomeSchema>;

export interface OutcomeBranch {
  id: string;
  dependsOn: string[];
  status: "queued" | "running" | "review" | "accepted" | "failed";
  /** A first instruction was really delivered (not only reserved). */
  received: boolean;
  repairs: number;
  login: string | null;
  /** When the login cannot be observed: the time of the next fixed check (ms), which the card names. */
  loginCheckAt?: number | null;
  childStatus: string | null;
  tip: string;
  worktree: string;
  incomplete?: { cause: string; attempts: number; preserved: string[]; resume: string; at: string };
}
export interface OutcomeInput {
  status: string;
  detail: string;
  required: RequiredCheck[];
  branches: OutcomeBranch[];
  verification: CheckRecord[];
  pushTargets: { commit: string }[];
  verdictIssue: string;
  verdictCondition: string;
  integrationWorktree: string;
  summary: string;
  /** The parent is waiting for the user for a reason of its own (a refused completion, a stopped round). */
  stopped: boolean;
}

export function parallelOutcome(input: OutcomeInput): ParallelOutcome {
  const { branches } = input;
  const accepted = branches.filter(b => b.status === "accepted").map(b => b.id);
  const failed = branches.filter(b => b.status === "failed").map(b => b.id);
  const byId = new Map(branches.map(b => [b.id, b]));
  const blocked = (b: OutcomeBranch): boolean => b.dependsOn.some(id => byId.get(id)?.status === "failed" || (byId.get(id) && blocked(byId.get(id)!)));
  const progress = {
    total: branches.length,
    received: branches.filter(b => b.received).length,
    waiting: branches.filter(b => b.status === "queued" && !b.received && !blocked(b)).map(b => b.id),
    repairing: branches.filter(b => b.status === "running" && b.repairs > 0).map(b => b.id),
    login: branches.filter(b => !!b.login).map(b => b.id),
    accepted, failed,
    integrating: branches.length > 0 && accepted.length === branches.length && input.status === "active",
  };
  const commit = input.pushTargets.length === 1 ? input.pushTargets[0].commit : "";
  const checks = commit ? checkResults(input.required, input.verification, commit) : [];
  // Any failing record of the commit, a required check or not, keeps it from counting as finished.
  const broken = !!commit && input.verification.some(v => v.commit === commit && (v.state === "failed" || (v.exitCode !== null && v.exitCode !== 0)));
  const unfinished = branches.filter(b => b.status !== "accepted" && b.status !== "failed" && !blocked(b));
  const stuckBranches = branches.filter(b => b.status === "failed" || blocked(b));
  if (input.status === "completed" && !input.verdictIssue && commit && !broken && checks.length > 0 && checks.every(c => c.state === "passed")) {
    return { state: "completed", progress, incomplete: null, action: null,
      result: { commit, worktree: input.integrationWorktree, summary: input.summary, checks, condition: input.verdictCondition } };
  }
  const reason = failed.length
    ? branches.filter(b => b.incomplete).map(b => `${b.id}: ${b.incomplete!.cause}`).join(" / ")
    : input.status === "completed" ? "필수 검사가 통과하지 않아 완료로 표시하지 않았습니다"
    : checks.some(c => c.state !== "passed") && commit ? `필수 검사 미통과: ${checks.filter(c => c.state !== "passed").map(c => c.id).join(", ")}`
    : input.verdictIssue || input.detail;
  const settled = failed.length > 0 && unfinished.length === 0;
  if (settled || (input.status === "completed" && (!commit || broken || checks.some(c => c.state !== "passed") || !!input.verdictIssue))) {
    const incomplete = branches.filter(b => b.incomplete);
    return { state: "incomplete", progress, result: null,
      incomplete: {
        cause: reason,
        attempts: incomplete.reduce((sum, b) => sum + b.incomplete!.attempts, 0),
        preserved: [...new Set([...incomplete.flatMap(b => b.incomplete!.preserved), ...branches.filter(b => b.status === "accepted" && b.tip).map(b => `${b.id} 수락 ${b.tip}`)])],
        resume: incomplete.length ? [...new Set(incomplete.map(b => b.incomplete!.resume))].join(" / ") : "원인을 해결한 뒤 계획 담당에게 보완을 요청하세요",
      },
      action: incomplete.length ? { reason: `갈래 ${incomplete.map(b => b.id).join(", ")}를 끝내지 못했습니다`, label: `갈래 ${incomplete[0].id} 다시 시도` } : null };
  }
  const loggingIn = branches.filter(b => !!b.login);
  return { state: input.stopped || loggingIn.length ? "waiting" : "running", progress, result: null, incomplete: null,
    action: input.stopped ? { reason: input.detail, label: "계획 담당 대화 열기" }
      : loggingIn.length ? { reason: `갈래 ${loggingIn.map(b => b.id).join(", ")}에 ${loggingIn[0].login} 로그인이 필요합니다`, ...(loggingIn[0].loginCheckAt ? { at: loggingIn[0].loginCheckAt } : {}), label: "운영체제 인증 창에서 로그인" } : null };
}
