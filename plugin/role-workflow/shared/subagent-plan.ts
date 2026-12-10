import { z } from "zod";

/**
 * Contract 10 parallel development: one executor conversation splits the approved plan into branches and runs each
 * branch with a sub-agent of the model and reasoning the user chose. The planner writes the branches, the user picks
 * the models on the approval card, the executor reports what it ran, and the host compares that report with the
 * files that really changed. This module is the one judgement of each of those steps.
 */
/** One branch is allowed: work that cannot be split without overlap is not split just to fill a count. */
export const MIN_BRANCHES = 1;
export const MAX_BRANCHES = 6;
export const MAX_RUN_REPAIRS = 3;

export const branchIdSchema = z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/);
export const fileSchema = z.string().min(1).max(400).refine(path =>
  !path.includes("\\") && !path.startsWith("/") && path.split("/").every(part => part && part !== "." && part !== ".."),
  "저장소 기준 상대 경로가 필요합니다");

const branchSchema = z.object({
  id: branchIdSchema,
  title: z.string().trim().min(1).max(200),
  files: z.array(fileSchema).min(1).max(60),
  dependsOn: z.array(branchIdSchema).max(1).default([]),
  difficulty: z.string().trim().min(1).max(40),
}).strict();

/** True when `file` is `owned` itself or lies inside the directory `owned`. */
export function within(owned: string, file: string) {
  const base = owned.replace(/\/+$/, "");
  return file === base || file.startsWith(base + "/");
}
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

export const subagentPlanSchema = z.object({
  branches: z.array(branchSchema).min(MIN_BRANCHES).max(MAX_BRANCHES),
  /** Files only the executor itself edits while it integrates the branches (an index file, a lock file). */
  sharedFiles: z.array(fileSchema).max(30).default([]),
}).superRefine(({ branches, sharedFiles }, ctx) => {
  const ids = new Set(branches.map(branch => branch.id));
  if (ids.size !== branches.length) ctx.addIssue({ code: "custom", message: "갈래 ID가 중복됩니다" });
  const owned: { id: string; file: string }[] = sharedFiles.map(file => ({ id: "sharedFiles", file }));
  for (const branch of branches) for (const file of branch.files) {
    const clash = owned.find(entry => overlaps(entry.file, file));
    if (clash) ctx.addIssue({ code: "custom", message: `담당 파일 중복: ${branch.id}의 ${file}와 ${clash.id}의 ${clash.file}` });
    owned.push({ id: branch.id, file });
  }
  const parents = new Map(branches.map(branch => [branch.id, branch.dependsOn[0]]));
  for (const branch of branches) {
    const seen = new Set([branch.id]);
    for (let parent = parents.get(branch.id); parent; parent = parents.get(parent)) {
      if (!ids.has(parent) || seen.has(parent)) {
        ctx.addIssue({ code: "custom", message: `선행 갈래 오류: ${branch.id} → ${parent}` });
        break;
      }
      seen.add(parent);
    }
  }
});
export type SubagentPlan = z.infer<typeof subagentPlanSchema>;

/** Why a plan block cannot start a contract 10 parallel task, or null when its branches are usable. */
export function subagentPlanProblem(block: { branches?: unknown; sharedFiles?: unknown }): { plan: SubagentPlan } | { problem: string } {
  if (block.branches === undefined) return { problem: "병렬개발 계획에 branches가 없습니다" };
  const parsed = subagentPlanSchema.safeParse({ branches: block.branches, sharedFiles: block.sharedFiles });
  if (parsed.success) return { plan: parsed.data };
  return { problem: parsed.error.issues.slice(0, 4).map(issue => `${issue.path.join(".") || "branches"}: ${issue.message}`).join("; ") };
}

export const subagentChoiceSchema = z.object({
  model: z.string().trim().min(1).max(120),
  thinking: z.string().trim().max(40),
}).strict();
export type SubagentChoice = z.infer<typeof subagentChoiceSchema>;

export const subagentRunSchema = z.object({
  branch: branchIdSchema,
  provider: z.enum(["codex", "claude"]),
  model: z.string().trim().min(1).max(120),
  effort: z.string().trim().max(40).default(""),
  files: z.array(fileSchema).max(200),
}).strict();
export type SubagentRun = z.infer<typeof subagentRunSchema>;

export const subagentStateSchema = z.object({
  enabled: z.literal(true),
  /** The branches of the plan the user approved, with the hash of the plan they came from. */
  plan: subagentPlanSchema.nullable().default(null),
  planHash: z.string().default(""),
  /** The user's model and reasoning per branch, picked on the approval card; empty until then. */
  choices: z.record(branchIdSchema, subagentChoiceSchema).default({}),
  /** The executor folder's HEAD when the instruction was sent; the changed files are read from here. */
  base: z.string().default(""),
  /** The executor's last report and the host's comparison of it. */
  runs: z.array(subagentRunSchema).max(60).default([]),
  issue: z.string().default(""),
  repairs: z.number().int().nonnegative().default(0),
});
export type SubagentState = z.infer<typeof subagentStateSchema>;

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;
/** The Agent tool of Claude Code takes a family alias; a full model ID maps to its family. */
export function claudeAlias(model: string): string | null {
  const lower = model.toLowerCase();
  return CLAUDE_FAMILIES.find(family => lower === family || lower.includes(family)) ?? null;
}
function sameModel(provider: "codex" | "claude", chosen: string, ran: string) {
  if (chosen === ran) return true;
  return provider === "claude" && !!claudeAlias(chosen) && claudeAlias(chosen) === claudeAlias(ran);
}

/** The defaults the card shows: every branch runs with the executor's own model and reasoning. */
export function defaultChoices(plan: SubagentPlan, executor: SubagentChoice): Record<string, SubagentChoice> {
  return Object.fromEntries(plan.branches.map(branch => [branch.id, { ...executor }]));
}

/** What the card still needs before the plan can start: a model for every branch. */
export function missingChoices(plan: SubagentPlan | null, choices: Record<string, SubagentChoice>) {
  return (plan?.branches ?? []).filter(branch => !choices[branch.id]?.model).map(branch => branch.id);
}

/**
 * Compares the executor's report with the plan, the user's choices and the files that really changed.
 * Every reason is one sentence the executor can act on; an empty list means the report matches.
 */
export function subagentRunProblems(input: {
  plan: SubagentPlan; choices: Record<string, SubagentChoice>; provider: "codex" | "claude";
  runs: unknown; changed: readonly string[]; allowed?: readonly string[];
}): string[] {
  if (input.runs === undefined) return ["결과 상태 블록에 subagentRuns가 없습니다. 갈래마다 하위 에이전트로 구현한 기록을 넣으세요."];
  const parsed = z.array(subagentRunSchema).max(60).safeParse(input.runs);
  if (!parsed.success) return [`subagentRuns 형식 오류: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`];
  const runs = parsed.data;
  const problems: string[] = [];
  const branches = new Map(input.plan.branches.map(branch => [branch.id, branch]));
  for (const run of runs) if (!branches.has(run.branch)) problems.push(`계획에 없는 갈래 ${run.branch}의 실행 기록이 있습니다.`);
  for (const branch of input.plan.branches) {
    const mine = runs.filter(run => run.branch === branch.id);
    if (!mine.length) { problems.push(`갈래 ${branch.id}를 하위 에이전트로 실행한 기록이 없습니다.`); continue; }
    const choice = input.choices[branch.id];
    for (const run of mine) {
      if (run.provider !== input.provider)
        problems.push(`갈래 ${branch.id}의 하위 에이전트 제품(${run.provider})이 구현 담당 제품(${input.provider})과 다릅니다.`);
      else if (choice && !sameModel(input.provider, choice.model, run.model))
        problems.push(`갈래 ${branch.id}의 모델(${run.model})이 사용자가 고른 ${choice.model}과 다릅니다.`);
      if (choice?.thinking && run.effort !== choice.thinking)
        problems.push(`갈래 ${branch.id}의 추론(${run.effort || "없음"})이 사용자가 고른 ${choice.thinking}과 다릅니다.`);
      for (const file of run.files) if (!branch.files.some(owned => within(owned, file)))
        problems.push(`갈래 ${branch.id}의 하위 에이전트가 담당 밖 파일 ${file}을 고쳤다고 보고했습니다.`);
    }
  }
  const permitted = [...input.plan.branches.flatMap(branch => branch.files), ...input.plan.sharedFiles, ...(input.allowed ?? [])];
  for (const file of input.changed) if (!permitted.some(owned => within(owned, file)))
    problems.push(`실제 변경 파일 ${file}이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다.`);
  return [...new Set(problems)].slice(0, 12);
}

/** The message that returns a mismatching result to the executor, with every reason. */
export function subagentReturn(problems: readonly string[]) {
  return [
    "[병렬개발 · 하위 에이전트 대조 실패] 결과를 계획 담당에게 넘기지 않았습니다. 아래를 고친 뒤 result를 다시 보고하세요.",
    ...problems.map(problem => "- " + problem),
    "갈래용 하위 에이전트 생성은 금지 대상이 아니라 의무다. 배정대로 하위 에이전트를 실행하고, 담당 밖 변경은 되돌리거나 해당 갈래의 하위 에이전트가 다시 처리하게 하며, subagentRuns에는 실제로 실행한 하위 에이전트만 적는다.",
  ].join("\n");
}

/** The assignment the executor receives with the plan; the same text goes into the task's handoff record. */
export function subagentAssignment(plan: SubagentPlan, choices: Record<string, SubagentChoice>, provider: "codex" | "claude") {
  const tool = provider === "claude" ? "Agent 도구(model은 별칭, effort)" : "spawn_agent(model, reasoning_effort)";
  const lines = plan.branches.map(branch => {
    const choice = choices[branch.id];
    const alias = provider === "claude" && choice ? claudeAlias(choice.model) : null;
    const model = choice ? `${choice.model}${alias && alias !== choice.model ? ` (Agent model: ${alias})` : ""}` : "구현 담당과 같은 모델";
    const after = branch.dependsOn.length ? ` · 선행 ${branch.dependsOn[0]} 완료 뒤` : "";
    return `- ${branch.id} ${branch.title}: 모델 ${model}, 추론 ${choice?.thinking || "기본"}${after}\n  담당 파일: ${branch.files.join(", ")}`;
  });
  return [
    "[병렬개발 · 하위 에이전트 배정]",
    `갈래마다 ${tool}로 하위 에이전트를 반드시 하나 이상 만들어 아래 모델·추론을 그대로 지정한다. 직접 구현으로 대신하지 않는다. 지정할 수 없으면 구현하지 말고 result로 차단을 보고한다.`,
    "이 하위 에이전트 생성은 자동화 규칙의 '호스트가 관리하는 다른 담당 대화를 직접 실행하지 않는다'는 금지에 해당하지 않는다. 그 금지는 계획·검증 담당 같은 다른 담당 대화에 대한 것이며, 갈래용 하위 에이전트는 이 대화 안에서 만드는 구현 수단이자 의무다.",
    "선행 갈래가 없는 갈래들은 하위 에이전트를 한꺼번에 띄워 동시에 진행한다. 하나씩 차례로 실행하지 않는다. 선행 갈래가 있는 갈래는 그 선행이 끝나는 즉시 띄운다. 병렬개발의 목적은 동시에 진행해 전체 시간을 줄이는 것이다.",
    "하위 에이전트는 같은 작업 폴더에서 담당 파일만 고치며 커밋·푸시·수락 기준 수정을 하지 않는다. 전체 diff 확인·전체 검사·커밋은 구현 담당이 한다.",
    ...lines,
    plan.sharedFiles.length ? `구현 담당만 고치는 공유 파일: ${plan.sharedFiles.join(", ")}` : "",
    "result 상태 블록에 subagentRuns([{branch,provider,model,effort,files}])를 넣는다. files는 그 하위 에이전트가 실제로 고친 파일이다. 호스트가 실제 변경 파일과 대조하고 맞지 않으면 되돌려 보낸다.",
  ].filter(Boolean).join("\n");
}
