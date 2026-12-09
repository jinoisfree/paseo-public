import { z } from "zod";
import { MAX_BRANCHES, MIN_BRANCHES, branchIdSchema, fileSchema, parallelPlanSchema, requiredBaseCommitSchema } from "./parallel-plan";

/**
 * The two ways to carry out one brainstormed request, finished before the user chooses. Both derive from the same
 * requirements: every acceptance criterion and every check appears in the general plan and in the parallel plan,
 * so either choice delivers the same result. A split that is not possible is stored with its reason instead.
 */
const text = (max: number) => z.string().trim().min(1).max(max);
const acceptanceId = z.string().regex(/^AC[0-9]{1,3}$/);
const checkId = z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/);

export const designRequirementsSchema = z.object({
  goal: text(2000),
  scope: z.array(text(500)).min(1).max(20),
  exclusions: z.array(text(500)).max(20).default([]),
  /** Repository and base the user agreed on, in words; the parallel plan carries the exact commit. */
  base: text(500),
  requiredBaseCommit: requiredBaseCommitSchema.optional(),
  acceptance: z.array(z.object({ id: acceptanceId, text: text(1000) }).strict()).min(1).max(30),
  checks: z.array(z.object({ id: checkId, command: text(1000) }).strict()).min(1).max(20),
}).strict();

export const generalPlanSchema = z.object({
  steps: z.array(z.object({
    title: text(300),
    targets: z.array(text(300)).min(1).max(30),
    deliverable: text(500),
    covers: z.array(acceptanceId).min(1).max(30),
    checks: z.array(checkId).min(1).max(20),
  }).strict()).min(1).max(30),
}).strict();

export const parallelDesignSchema = z.object({
  /** Why this many branches: the number is part of the choice the user sees. */
  countReason: text(1000),
  branches: z.array(z.object({
    id: branchIdSchema,
    title: text(300),
    files: z.array(fileSchema).min(1).max(60),
    dependsOn: z.array(branchIdSchema).max(1),
    difficulty: text(100),
    deliverable: text(500),
    covers: z.array(acceptanceId).min(1).max(30),
    checks: z.array(checkId).max(20).default([]),
  }).strict()).min(MIN_BRANCHES).max(MAX_BRANCHES),
  integration: z.object({
    order: z.array(branchIdSchema).min(MIN_BRANCHES).max(MAX_BRANCHES),
    checks: z.array(checkId).min(1).max(20),
  }).strict(),
}).strict();

export const designPlansSchema = z.object({
  requirements: designRequirementsSchema,
  general: generalPlanSchema,
  parallel: parallelDesignSchema.nullable().default(null),
  /** Present exactly when `parallel` is null. */
  parallelUnavailable: text(1000).optional(),
}).strict();
export type DesignPlans = z.infer<typeof designPlansSchema>;

export type DesignValidation = { ok: true; plans: DesignPlans } | { ok: false; reasons: string[] };

const missing = (needed: Iterable<string>, given: Iterable<string>) => {
  const have = new Set(given);
  return [...needed].filter(id => !have.has(id));
};

/** The structural schema plus the rule that makes the two plans one request: nothing required is left out of either. */
export function validateDesignPlans(raw: unknown): DesignValidation {
  const parsed = designPlansSchema.safeParse(raw);
  if (!parsed.success)
    return { ok: false, reasons: parsed.error.issues.slice(0, 6).map(i => `${i.path.join(".") || "designPlans"}: ${i.message}`) };
  const plans = parsed.data;
  const reasons: string[] = [];
  const acceptance = plans.requirements.acceptance.map(a => a.id);
  const checks = plans.requirements.checks.map(c => c.id);
  if (new Set(acceptance).size !== acceptance.length) reasons.push("requirements.acceptance: 수락 기준 ID가 중복됩니다");
  if (new Set(checks).size !== checks.length) reasons.push("requirements.checks: 검사 ID가 중복됩니다");
  const unknown = (label: string, used: string[], known: string[]) => {
    const extra = missing(used, known);
    if (extra.length) reasons.push(`${label}: 요구에 없는 ID ${extra.join(", ")}`);
  };
  const general = plans.general.steps;
  unknown("general.covers", general.flatMap(s => s.covers), acceptance);
  unknown("general.checks", general.flatMap(s => s.checks), checks);
  const uncoveredG = missing(acceptance, general.flatMap(s => s.covers));
  if (uncoveredG.length) reasons.push(`일반안이 수락 기준을 빠뜨렸습니다: ${uncoveredG.join(", ")}`);
  const uncheckedG = missing(checks, general.flatMap(s => s.checks));
  if (uncheckedG.length) reasons.push(`일반안이 검사를 빠뜨렸습니다: ${uncheckedG.join(", ")}`);

  const { parallel, parallelUnavailable } = plans;
  if (!parallel === !parallelUnavailable)
    reasons.push("parallel과 parallelUnavailable 중 정확히 하나만 있어야 합니다(분할이 불가능하면 이유만 적습니다)");
  if (parallel) {
    const ids = parallel.branches.map(b => b.id);
    unknown("parallel.covers", parallel.branches.flatMap(b => b.covers), acceptance);
    unknown("parallel.checks", [...parallel.branches.flatMap(b => b.checks), ...parallel.integration.checks], checks);
    const uncovered = missing(acceptance, parallel.branches.flatMap(b => b.covers));
    if (uncovered.length) reasons.push(`병렬안이 수락 기준을 빠뜨렸습니다: ${uncovered.join(", ")}`);
    const unchecked = missing(checks, parallel.integration.checks);
    if (unchecked.length) reasons.push(`병렬안의 통합 검사가 검사를 빠뜨렸습니다: ${unchecked.join(", ")}`);
    const order = parallel.integration.order;
    if (order.length !== ids.length || missing(ids, order).length || new Set(order).size !== order.length)
      reasons.push("integration.order는 모든 갈래를 한 번씩 포함해야 합니다");
    else for (const branch of parallel.branches) {
      const before = branch.dependsOn[0];
      if (before && order.indexOf(before) > order.indexOf(branch.id)) reasons.push(`통합 순서에서 ${branch.id}가 선행 ${before}보다 앞섭니다`);
    }
    const executable = parallelPlanSchema.safeParse(parallelPlanOf(plans));
    if (!executable.success)
      reasons.push(...executable.error.issues.slice(0, 4).map(i => `갈래 구성: ${i.path.join(".") || "계획"} ${i.message}`));
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, plans };
}

/** The part of the parallel design the existing parallel plan schema and screens already read. */
export function parallelPlanOf(plans: DesignPlans) {
  const p = plans.parallel;
  if (!p) return null;
  return {
    ...(plans.requirements.requiredBaseCommit ? { requiredBaseCommit: plans.requirements.requiredBaseCommit } : {}),
    // The acceptance criteria are the requirements the delegation keeps; each branch names the ones it carries.
    requirements: plans.requirements.acceptance.map(({ id, text }) => ({ id, text })),
    branches: p.branches.map(({ id, title, files, dependsOn, difficulty, covers }) => ({ id, title, files, dependsOn, difficulty, covers })),
    recommendedBranches: p.branches.length,
    requiredChecks: plans.requirements.checks,
  };
}

/** Branches that can start at once: the ones with nothing to wait for. */
export function immediateBranches(plans: DesignPlans): number {
  return plans.parallel ? plans.parallel.branches.filter(b => b.dependsOn.length === 0).length : 0;
}

export type DesignChoice = "general" | "parallel" | "single" | "discuss";
/** The labels of the last screen. A way to develop that needs a finished plan is offered only when it exists. */
export function designChoiceLabels(plans: DesignPlans | null | undefined): Record<DesignChoice, string | null> {
  return {
    general: plans ? "일반개발로 진행" : null,
    parallel: plans?.parallel ? `병렬개발로 진행 · ${plans.parallel.branches.length}갈래` : null,
    // A single plan is written after the choice, so it does not wait for the two finished plans.
    single: "단일개발",
    discuss: "논의로 마침",
  };
}
/** Typed choices: the label itself, or the bare mode name. The branch count in the label is not read back. */
export function designChoiceOf(label: string, plans: DesignPlans | null | undefined): DesignChoice | null {
  const normalized = label.trim().replace(/\s*\((?:추천|Recommended)\)\s*$/i, "").replace(/\s*·\s*\d+\s*갈래$/u, "");
  const table: Array<[DesignChoice, RegExp]> = [
    ["general", /^일반개발(?:로 진행)?$/u], ["parallel", /^병렬개발(?:로 진행)?$/u],
    ["single", /^단일개발$/u], ["discuss", /^(?:논의로 마침|개발 안 함)$/u],
  ];
  const found = table.find(([, pattern]) => pattern.test(normalized))?.[0] ?? null;
  if (!found) return null;
  return designChoiceLabels(plans)[found] === null ? null : found;
}

export const designPlansStateSchema = z.object({
  /** sha256 of the stored plans (empty while only a problem is stored); a changed plan is a new version. */
  version: z.string().regex(/^(?:[a-f0-9]{64})?$/).default(""),
  /** Null when the newest submission was incomplete: an unfinished plan is never offered. */
  plans: designPlansSchema.nullable().default(null),
  /** What was wrong with the newest submission; the planner is asked once per version and then the user is told. */
  issue: z.string().default(""),
  repairAsked: z.boolean().default(false),
  /** The selection screen was posted to the conversation once; it then follows the stored state. */
  posted: z.boolean().default(false),
  /** The user ended the discussion without developing; nothing is asked or sent for that. */
  closed: z.boolean().default(false),
  /** The discussion went on after the plans were stored: they stay for reading but are no longer offered as ways to develop. */
  stale: z.boolean().default(false),
  /** The one message the host still owes the planner (a repair request or the instruction after a choice). */
  outbox: z.object({
    id: z.string(),
    prompt: z.string(),
    stage: z.enum(["queued", "sending", "sent", "uncertain"]),
    attempts: z.number().int().nonnegative().default(0),
  }).strict().nullable().default(null),
}).strict();
export type DesignPlansState = z.infer<typeof designPlansStateSchema>;

/** What the screen may offer as a way to develop: nothing once the plans are out of date. */
export function offeredPlans(state: { plans?: DesignPlans | null; stale?: boolean } | null | undefined): DesignPlans | null {
  return state && !state.stale ? state.plans ?? null : null;
}
export const STALE_REASON = "논의가 이어져 실행안을 다시 받아야 합니다";

export const designPlansViewSchema = z.object({
  version: z.string(), closed: z.boolean(), issue: z.string(), stale: z.boolean().default(false), notice: z.string().default(""),
  plans: designPlansSchema.nullable(),
  labels: z.object({ general: z.string().nullable(), parallel: z.string().nullable(), single: z.string().nullable(), discuss: z.string() }),
  immediate: z.number(),
});
export type DesignPlansView = z.infer<typeof designPlansViewSchema>;
export function designPlansView(state: DesignPlansState | null | undefined): DesignPlansView | null {
  if (!state) return null;
  const labels = designChoiceLabels(offeredPlans(state));
  const box = state.outbox;
  const notice = !box || box.stage === "sent" ? ""
    : box.stage === "uncertain" ? "계획 담당에게 보낸 안내의 수신을 확인하지 못했습니다. 계획 담당 대화에서 확인하고 직접 이어가세요."
      : "계획 담당이 응답을 마치면 안내를 한 번 보냅니다.";
  return {
    version: state.version, closed: state.closed, stale: state.stale, notice,
    issue: state.issue || (state.stale ? STALE_REASON : ""), plans: state.plans,
    labels: { general: labels.general, parallel: labels.parallel, single: labels.single, discuss: labels.discuss! },
    immediate: state.plans ? immediateBranches(state.plans) : 0,
  };
}

/** The general plan in the words handed to the conversation that carries it out. */
export function generalPlanText(plans: DesignPlans): string {
  const { requirements: r, general } = plans;
  return [
    `목표: ${r.goal}`,
    `범위: ${r.scope.join(" / ")}${r.exclusions.length ? `\n제외: ${r.exclusions.join(" / ")}` : ""}\n기준: ${r.base}`,
    "수락 기준: " + r.acceptance.map(a => `${a.id} ${a.text}`).join(" | "),
    ...general.steps.map((s, i) => `${i + 1}. ${s.title} — 변경 대상: ${s.targets.join(", ")} / 결과물: ${s.deliverable} / 검사: ${s.checks.join(", ")}`),
    "검사 명령: " + r.checks.map(c => `${c.id} ${c.command}`).join(" | "),
  ].join("\n");
}

/**
 * The parallel plan as the state block a planner would have sent for it, so the existing first-plan path
 * (hold, screen choices, review, start) reads it exactly like a plan written after the choice.
 */
export function parallelPlanBlock(plans: DesignPlans): string | null {
  const plan = parallelPlanOf(plans);
  const design = plans.parallel;
  if (!plan || !design) return null;
  const next = [
    "브레인스토밍에서 확정한 병렬개발안을 갈래별로 구현한다.",
    `목표: ${plans.requirements.goal}`,
    `갈래 수 이유: ${design.countReason}`,
    ...design.branches.map(b => `${b.id}. ${b.title} — 파일: ${b.files.join(", ")} / 선행: ${b.dependsOn[0] ?? "없음"} / 결과물: ${b.deliverable}`),
    `통합 순서: ${design.integration.order.join(" → ")} / 통합 검사: ${design.integration.checks.join(", ")}`,
  ].join("\n");
  return `<paseo-workflow>${JSON.stringify({
    status: "plan", summary: plans.requirements.goal.slice(0, 16000), next: next.slice(0, 32000),
    handoff: "브레인스토밍에서 확정한 병렬개발안", checks: [], ...plan,
  })}</paseo-workflow>`;
}
