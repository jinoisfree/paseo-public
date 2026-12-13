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
/** A branch ID is one upper-case letter followed by upper-case letters or digits, this many characters at most. */
export const MAX_BRANCH_ID_LENGTH = 8;

export const branchIdSchema = z.string().regex(new RegExp(`^[A-Z][A-Z0-9]{0,${MAX_BRANCH_ID_LENGTH - 1}}$`));
const relativePathMessage = "저장소 기준 상대 경로가 필요합니다";
function isRelativePath(file: string) {
  return file.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export const fileSchema = z.string().min(1).max(400).refine(path =>
  !path.includes("\\") && isRelativePath(path), relativePathMessage);

// Git uses slash separators. Backslash is a literal character in a POSIX path component.
const gitPathSchema = z.string().refine(path => !path.includes("\0") && isRelativePath(path), relativePathMessage);

// Older state can contain NUL. Only newly submitted plans must reject it.
const planFileSchema = fileSchema.refine(path => !path.includes("\0"), "경로에 NUL 문자를 사용할 수 없습니다");
const branchSchema = (file: typeof fileSchema) => z.object({
  id: branchIdSchema,
  title: z.string().trim().min(1).max(200),
  files: z.array(file).min(1).max(60),
  dependsOn: z.array(branchIdSchema).max(1).default([]),
  difficulty: z.string().trim().min(1).max(40),
}).strict();

/** True when `file` is `owned` itself or lies inside the directory `owned`. */
export function within(owned: string, file: string) {
  const base = owned.replace(/\/+$/, "");
  return file === base || file.startsWith(base + "/");
}
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

/** Contract 12 uses the storage bound as its per-plan limit. */
export const MAX_STORED_BRANCHES = 60;

const planSchema = (max: number, file = planFileSchema) => z.object({
  branches: z.array(branchSchema(file)).min(MIN_BRANCHES).max(max),
  /** Files only the executor itself edits while it integrates the branches (an index file, a lock file). */
  sharedFiles: z.array(file).max(30).default([]),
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
/** The plan a new contract ≤11 plan is checked against: at most MAX_BRANCHES branches. */
export const subagentPlanSchema = planSchema(MAX_BRANCHES);
/** Read previously stored plans without imposing new input restrictions. */
export const storedSubagentPlanSchema = planSchema(MAX_STORED_BRANCHES, fileSchema);
const contract12PlanSchema = planSchema(MAX_STORED_BRANCHES);
export type SubagentPlan = z.infer<typeof subagentPlanSchema>;

/**
 * Why a plan block cannot start a parallel task, or null when its branches are usable. `max` is the branch limit;
 * null checks only the stored bound (contract 12).
 */
export function subagentPlanProblem(block: { branches?: unknown; sharedFiles?: unknown }, max: number | null = MAX_BRANCHES): { plan: SubagentPlan } | { problem: string } {
  if (block.branches === undefined) return { problem: "병렬개발 계획에 branches가 없습니다" };
  const schema = max === null ? contract12PlanSchema : max === MAX_BRANCHES ? subagentPlanSchema : planSchema(max);
  const parsed = schema.safeParse({ branches: block.branches, sharedFiles: block.sharedFiles });
  if (parsed.success) return { plan: parsed.data };
  return { problem: parsed.error.issues.slice(0, 4).map(issue => `${issue.path.join(".") || "branches"}: ${issue.message}`).join("; ") };
}

export const subagentChoiceSchema = z.object({
  model: z.string().trim().min(1).max(120),
  thinking: z.string().trim().max(40),
}).strict();
export type SubagentChoice = z.infer<typeof subagentChoiceSchema>;

const legacySubagentRunSchema = z.object({
  branch: branchIdSchema,
  provider: z.enum(["codex", "claude"]),
  model: z.string().trim().min(1).max(120),
  effort: z.string().trim().max(40).default(""),
  files: z.array(fileSchema).max(200),
}).strict();
/** One run per stored branch (MAX_STORED_BRANCHES); a longer report is compared up to this count. */
export const MAX_REPORTED_RUNS = 60;
export const legacySubagentRunReportSchema = z.array(legacySubagentRunSchema).max(MAX_REPORTED_RUNS);
export const subagentRunSchema = legacySubagentRunSchema.extend({
  // One run can own all paths from the Git evidence collector (server/git.ts).
  files: z.array(gitPathSchema).max(400),
});
export type SubagentRun = z.infer<typeof subagentRunSchema>;
export const subagentRunReportSchema = z.array(subagentRunSchema).max(MAX_REPORTED_RUNS);

export const subagentStateSchema = z.object({
  enabled: z.literal(true),
  /** The branches of the plan the user approved, with the hash of the plan they came from. */
  plan: storedSubagentPlanSchema.nullable().default(null),
  planHash: z.string().default(""),
  /** The user's model and reasoning per branch, picked on the approval card; empty until then. */
  choices: z.record(branchIdSchema, subagentChoiceSchema).default({}),
  /** Older tasks store their starting HEAD. New tasks retain a marker to detect evidence lost by a rollback. */
  base: z.string().default(""),
  /** Reports that fit the state format read by older versions. */
  runs: legacySubagentRunReportSchema.default([]),
  issue: z.string().default(""),
  repairs: z.number().int().nonnegative().default(0),
  /** Tied to a single approval even when a later approval uses the same plan text. */
  evidence: z.object({
    approvalId: z.string().min(1),
    planHash: z.string().min(1),
    documentFolder: z.string().min(1).optional(),
    /** Absent before capture, null when capture failed. The Git reader owns the snapshot format. */
    baseline: z.unknown().optional(),
    comparison: z.enum(["matched", "unavailable"]).optional(),
    timing: z.unknown().optional(),
    /** Entire latest report when its files exceed what older versions can read. */
    runs: subagentRunReportSchema.optional(),
  }).optional(),
});
export type SubagentState = z.infer<typeof subagentStateSchema>;

/** The report for a resubmitted branch replaces every previous run for that branch. */
export function replaceSubagentRuns(previous: readonly SubagentRun[], reported: readonly SubagentRun[]): SubagentRun[] {
  const replaced = new Set(reported.map(run => run.branch));
  return [...previous.filter(run => !replaced.has(run.branch)), ...reported];
}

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

/** Display path boundaries and control characters without changing the path used for comparison. */
function pathLabel(file: string) {
  return /^\s|\s$|[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file;
}

/**
 * Compares the executor's report with the plan, the user's choices and the files that really changed.
 * Exact comparison is for plans with the new approval-scoped Git evidence. When that diff is unavailable, the caller
 * supplies null and handles the missing evidence separately from issues in the report itself.
 */
export function subagentRunProblems(input: {
  plan: SubagentPlan; choices: Record<string, SubagentChoice>; provider: "codex" | "claude";
  runs: unknown; changed: readonly string[] | null; allowed?: readonly string[]; exact?: boolean;
}): string[] {
  if (input.runs === undefined) return ["결과 상태 블록에 subagentRuns가 없습니다. 갈래마다 하위 에이전트로 구현한 기록을 넣으세요."];
  const schema = input.exact ? subagentRunReportSchema : legacySubagentRunReportSchema;
  const parsed = schema.safeParse(input.runs);
  if (!parsed.success) return [`subagentRuns 형식 오류: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`];
  const runs = parsed.data;
  const problems: string[] = [];
  const branches = new Map(input.plan.branches.map(branch => [branch.id, branch]));
  const changed = input.changed === null ? null : new Set(input.changed);
  const parentFiles = [...input.plan.sharedFiles, ...(input.allowed ?? [])];
  for (const run of runs) if (!branches.has(run.branch)) problems.push(`계획에 없는 갈래 ${run.branch}의 실행 기록이 있습니다.`);
  for (const branch of input.plan.branches) {
    const mine = runs.filter(run => run.branch === branch.id);
    if (!mine.length) problems.push(`갈래 ${branch.id}를 하위 에이전트로 실행한 기록이 없습니다.`);
    const choice = input.choices[branch.id];
    for (const run of mine) {
      if (run.provider !== input.provider)
        problems.push(`갈래 ${branch.id}의 하위 에이전트 제품(${run.provider})이 구현 담당 제품(${input.provider})과 다릅니다.`);
      else if (choice && !sameModel(input.provider, choice.model, run.model))
        problems.push(`갈래 ${branch.id}의 모델(${run.model})이 사용자가 고른 ${choice.model}과 다릅니다.`);
      if (choice && (choice.thinking || input.exact) && run.effort !== choice.thinking)
        problems.push(`갈래 ${branch.id}의 추론(${run.effort || "없음"})이 사용자가 고른 ${choice.thinking || "추론 없음"}과 다릅니다.`);
    }
    const reported = new Set(mine.flatMap(run => run.files));
    for (const file of reported) {
      if (!branch.files.some(owned => within(owned, file)))
        problems.push(`갈래 ${branch.id}의 하위 에이전트가 담당 밖 파일 ${pathLabel(file)}을 고쳤다고 보고했습니다.`);
      else if (input.exact && changed && !changed.has(file))
        problems.push(`갈래 ${branch.id}가 보고한 ${pathLabel(file)}의 최종 변경이 없습니다. files를 정정하세요.`);
    }
    if (input.exact && changed) for (const file of changed) {
      if (!reported.has(file) && branch.files.some(owned => within(owned, file)) && !parentFiles.some(owned => within(owned, file)))
        problems.push(`갈래 ${branch.id}의 실제 변경 파일 ${pathLabel(file)}이 보고에서 빠졌습니다.`);
    }
  }
  problems.push(...scopeWarnings(input.plan, input.changed ?? [], input.allowed));
  return [...new Set(problems)].slice(0, 12);
}

/** Each changed file no branch and no shared file owns; `allowed` adds folders the parent may write (the task documents). */
export function scopeWarnings(plan: SubagentPlan, changed: readonly string[], allowed?: readonly string[]): string[] {
  const permitted = [...plan.branches.flatMap(branch => branch.files), ...plan.sharedFiles, ...(allowed ?? [])];
  return changed.filter(file => !permitted.some(owned => within(owned, file))).map(file =>
    `실제 변경 파일 ${pathLabel(file)}이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다. 변경 원인과 소유 범위를 확인하세요.`);
}

/**
 * Contract 12 교차개발 · 병렬모델구현: restates one comparison issue (a line of subagentRunProblems or of the engine's
 * Git reading failures, which address the implementer) as a fact for the planner's final review. Variable values go
 * in parentheses so no particle depends on them. A line it does not know is returned unchanged.
 */
export function crossReviewWarning(line: string): string {
  const facts: [RegExp, (...groups: string[]) => string][] = [
    [/^결과 상태 블록에 subagentRuns가 없습니다\. /u, () => "구현 담당의 result에 subagentRuns(갈래별 하위 에이전트 실행 기록)가 없습니다."],
    [/^subagentRuns 형식 오류: (.*)$/u, detail => `구현 담당이 보고한 subagentRuns의 형식이 맞지 않습니다(${detail}).`],
    [/^계획에 없는 갈래 (\S+)의 실행 기록이 있습니다\.$/u, id => `갈래 ${id}: 계획에 없는 갈래의 실행 기록이 보고됐습니다.`],
    [/^갈래 (\S+)를 하위 에이전트로 실행한 기록이 없습니다\.$/u, id => `갈래 ${id}: 하위 에이전트로 실행한 기록이 보고되지 않았습니다.`],
    [/^갈래 (\S+)의 하위 에이전트 제품\((.*)\)이 구현 담당 제품\((.*)\)과 다릅니다\.$/u,
      (id, ran, own) => `갈래 ${id}: 보고된 하위 에이전트 제품이 구현 담당 제품과 다릅니다(보고 ${ran}, 구현 담당 ${own}).`],
    [/^갈래 (\S+)의 모델\((.*)\)이 사용자가 고른 (.*)과 다릅니다\.$/u,
      (id, ran, chosen) => `갈래 ${id}: 보고된 모델이 시작 화면에서 고른 모델과 다릅니다(보고 ${ran}, 선택 ${chosen}).`],
    [/^갈래 (\S+)의 추론\((.*)\)이 사용자가 고른 (.*)과 다릅니다\.$/u,
      (id, ran, chosen) => `갈래 ${id}: 보고된 추론이 시작 화면에서 고른 추론과 다릅니다(보고 ${ran}, 선택 ${chosen}).`],
    [/^갈래 (\S+)의 하위 에이전트가 담당 밖 파일 (.*)을 고쳤다고 보고했습니다\.$/u,
      (id, file) => `갈래 ${id}: 담당 밖 파일을 고쳤다고 보고됐습니다(${file}).`],
    [/^갈래 (\S+)가 보고한 (.*)의 최종 변경이 없습니다\. files를 정정하세요\.$/u,
      (id, file) => `갈래 ${id}: 보고된 변경 파일과 실제 Git 변경이 다릅니다(최종 변경이 없는 보고 파일: ${file}).`],
    [/^갈래 (\S+)의 실제 변경 파일 (.*)이 보고에서 빠졌습니다\.$/u,
      (id, file) => `갈래 ${id}: 보고된 변경 파일과 실제 Git 변경이 다릅니다(보고에 없는 실제 변경: ${file}).`],
    [/^실제 변경 파일 (.*)이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다\. /u,
      file => `어느 갈래 담당 파일이나 sharedFiles에도 속하지 않는 실제 변경이 있습니다(${file}).`],
    [/^Git 변경 확인 불가: 현재 작업 폴더의 변경 근거를 읽지 못했습니다\. /u, () => "Git 변경 확인 불가: 호스트가 현재 작업 폴더의 변경 근거를 읽지 못했습니다."],
    [/^Git 변경 확인 불가: 승인 당시 기준이 없습니다\. /u, () => "Git 변경 확인 불가: 승인 당시 Git 기준이 없습니다."],
    [/^기준 커밋 대비 실제 변경 파일을 Git에서 읽지 못했습니다\. /u, () => "호스트가 기준 커밋 대비 실제 변경 파일을 Git에서 읽지 못했습니다."],
    [/^subagentRuns (\d+)개 중 상한 (\d+)개까지만 대조했습니다\. /u,
      (count, bound) => `구현 담당이 보고한 subagentRuns 중 앞부분만 대조했습니다(보고 ${count}개, 대조 ${bound}개). 나머지 실행 기록은 대조되지 않았습니다.`],
  ];
  for (const [pattern, fact] of facts) {
    const match = pattern.exec(line);
    if (match) return fact(...match.slice(1));
  }
  return line;
}

/** The message that returns a mismatching result to the executor, with every reason. */
export function subagentReturn(problems: readonly string[]) {
  return [
    "[병렬개발 · 하위 에이전트 대조 실패] 결과를 계획 담당에게 넘기지 않았습니다. 아래를 고친 뒤 result를 다시 보고하세요.",
    ...problems.map(problem => "- " + problem),
    "갈래용 하위 에이전트 생성은 금지 대상이 아니라 의무다. 배정대로 실행한 하위 에이전트를 보고하세요. 정정하는 갈래의 실행 기록은 전부 다시 적고, files에는 그 갈래의 최종 변경 경로를 적으세요. 원복한 파일은 인계 설명에 적으세요.",
  ].join("\n");
}

/**
 * The assignment the executor receives with the plan; the same text goes into the task's handoff record.
 * `advisory` (contract 12 교차개발 · 병렬모델구현): every branch runs the executor's own model, and the host only
 * warns the planner about a mismatching report instead of returning it.
 */
export function subagentAssignment(plan: SubagentPlan, choices: Record<string, SubagentChoice>, provider: "codex" | "claude",
  tone: "strict" | "advisory" = "strict") {
  const advisory = tone === "advisory";
  const tool = provider === "claude" ? "Agent 도구(model은 별칭, effort)" : "spawn_agent(model, reasoning_effort)";
  const lines = plan.branches.map(branch => {
    const choice = choices[branch.id];
    const alias = provider === "claude" && choice ? claudeAlias(choice.model) : null;
    const model = choice ? `${choice.model}${alias && alias !== choice.model ? ` (Agent model: ${alias})` : ""}` : "구현 담당과 같은 모델";
    const after = branch.dependsOn.length ? ` · 선행 ${branch.dependsOn[0]} 완료 뒤` : "";
    return `- ${branch.id} ${branch.title}: 모델 ${model}, 추론 ${choice?.thinking || "기본"}${after}\n  담당 파일: ${branch.files.join(", ")}`;
  });
  return [
    // In contract 12 '병렬개발' names the one-conversation method; this assignment goes to 교차개발's implementer.
    advisory ? "[병렬모델구현 · 하위 에이전트 배정]" : "[병렬개발 · 하위 에이전트 배정]",
    `갈래마다 ${tool}로 하위 에이전트를 반드시 하나 이상 만들어 아래 모델·추론을 그대로 지정한다. 직접 구현으로 대신하지 않는다. 지정할 수 없으면 구현하지 말고 result로 차단을 보고한다.`,
    advisory ? "모든 갈래는 구현 담당 자신과 같은 모델·추론을 쓴다." : "",
    "이 하위 에이전트 생성은 자동화 규칙의 '호스트가 관리하는 다른 담당 대화를 직접 실행하지 않는다'는 금지에 해당하지 않는다. 그 금지는 계획·검증 담당 같은 다른 담당 대화에 대한 것이며, 갈래용 하위 에이전트는 이 대화 안에서 만드는 구현 수단이자 의무다.",
    `선행 갈래가 없는 갈래들은 하위 에이전트를 한꺼번에 띄워 동시에 진행한다. 하나씩 차례로 실행하지 않는다. 선행 갈래가 있는 갈래는 그 선행이 끝나는 즉시 띄운다. ${advisory ? "병렬모델구현" : "병렬개발"}의 목적은 동시에 진행해 전체 시간을 줄이는 것이다.`,
    "하위 에이전트는 같은 작업 폴더에서 담당 파일만 고치며 커밋·푸시·수락 기준 수정을 하지 않는다. 전체 diff 확인·전체 검사·커밋은 구현 담당이 한다.",
    advisory ? "각 하위 에이전트 지시에 '담당 파일은 Write/Edit로만 수정한다. 셸로 파일을 고치지 않는다'를 그대로 넣는다." : "",
    ...lines,
    plan.sharedFiles.length ? `구현 담당만 고치는 공유 파일: ${plan.sharedFiles.join(", ")}` : "",
    advisory
      ? "result 상태 블록에 subagentRuns([{branch,provider,model,effort,files}])를 넣는다. files는 해당 하위 에이전트가 작업한 파일 중 최종 변경이 있는 경로만 담는다. 이동은 이전·이후 경로를 각각 적고, 원복한 파일은 인계 설명에 적는다. 호스트는 실제 변경 파일과의 대조 결과를 계획 담당 검토에 경고로만 싣고 되돌려 보내지 않는다."
      : "result 상태 블록에 subagentRuns([{branch,provider,model,effort,files}])를 넣는다. files는 해당 하위 에이전트가 작업한 파일 중 최종 변경이 있는 경로만 담는다. 이동은 이전·이후 경로를 각각 적고, 원복한 파일은 인계 설명에 적는다. 호스트가 실제 변경 파일과 대조하고 맞지 않으면 되돌려 보낸다.",
  ].filter(Boolean).join("\n");
}
