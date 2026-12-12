// Contract 12 교차개발 (design-stage2 C-3, F-1 X1~X3): a separate implementation conversation with the one model the
// start screen chose. 병렬모델구현 branches all run with that model; the executor's sub-agent report is compared with
// Git and every mismatch only becomes a scope warning for the planner's review. Nothing returns, counts or stops.
// beginDevelopment belongs to another branch, so `begin` below stores the start as design B-3 describes it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { applySelectionBatch } from "../server/executor-selection.ts";
import { CROSS_PLAN } from "../server/start-instructions.ts";
import { executorSelectionSchema } from "../shared/executor-selection.ts";
import { reviewSelectionSchema } from "../shared/plan-review.ts";
import { subagentPlanSchema, subagentStateSchema } from "../shared/subagent-plan.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain, received } from "./follow-up-fixture.mjs";

const model = { provider: "codex", model: "builder", thinking: "high" };
const fixed = { model: "builder", thinking: "high" };
const startChoice = build => ({ version: 12, method: "cross", build, model, review: null, placement: "wait",
  scope: "교차개발 범위", requestId: "cross-1" });
const branchList = n => Array.from({ length: n }, (_, i) => ({
  id: `B${i}`, title: `갈래 ${i}`, files: [`src/b${i}`], dependsOn: [], difficulty: "보통" }));
const run = (branch, files = [], extra = {}) => ({ branch, provider: "codex", model: "builder", effort: "high", files, ...extra });
const WARNING = "병렬모델구현 대조 경고";

/** A contract 12 task in a real Git repository whose provider evidence calls are counted. */
async function crossTask(t) {
  const f = await fixture(t, { mode: "undecided", contract: 12, probe: createRepoProbe() });
  await mkdir(path.join(f.dir, "repository"), { recursive: true });
  const repository = await realpath(path.join(f.dir, "repository"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  for (let i = 0; i < 8; i++) {
    await mkdir(path.join(repository, `src/b${i}`), { recursive: true });
    await writeFile(path.join(repository, `src/b${i}/one.ts`), `${i}\n`);
  }
  git("add", ".");
  git("commit", "-q", "-m", "base");
  (await f.live()).cwd = repository;
  f.agents.get("A").cwd = repository;
  const calls = { observe: 0, delegation: 0, settled: 0 };
  f.port.observeDelegatedChildren = async () => { calls.observe++; return { kind: "unavailable", reason: "fixture" }; };
  f.port.currentDelegationAvailable = async () => { calls.delegation++; return false; };
  f.port.delegatedWritersSettled = async () => { calls.settled++; return false; };
  return { f, repository, git, calls };
}

/** The start as beginDevelopment stores it for 교차개발 (design B-3): no delegated execution, a reserved start. */
async function begin(f, build) {
  const choice = startChoice(build);
  const engine = f.engine;
  await engine.serial(async () => {
    const w = (await engine.db()).workflows.find(row => row.id === f.id);
    const draft = executorSelectionSchema.parse({});
    await applySelectionBatch(draft, choice.model, provider => engine.executorChoice.catalog(w, provider));
    engine.newPushPhase(w);
    Object.assign(w, {
      pushTargets: [], startChoice: choice, goal: choice.scope, brainstorm: false, singlePlan: null, wantsFederation: false,
      status: "active", asker: null, mode: "federated", selectionDraft: draft,
      reviewSelection: reviewSelectionSchema.parse({ enabled: false }), implementationReserved: true,
      reservedPlacement: choice.placement,
    });
    if (build === "parallel") w.subagents = subagentStateSchema.parse({ enabled: true });
    engine.queue(w, "plan", CROSS_PLAN(build, choice.scope), "plan");
    engine.touch(w, "개발 시작을 접수했습니다.");
    await engine.save();
    await engine.advance(w);
  });
  await f.settle();
  return choice;
}

/** Plan, start and the executor's instruction; returns the executor's id. */
async function planned(f, build, extra = {}) {
  await begin(f, build);
  assert.ok(received(f, "A").at(-1).prompt.includes(CROSS_PLAN(build, "교차개발 범위")));
  await answerMain(f, "plan", "plan", extra);
  const w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.ok(w.execute, w.detail);
  assert.equal(w.pending?.role, "execute", w.detail);
  assert.equal(received(f, w.execute.id).length, 1, "the executor received its instruction");
  return w.execute.id;
}

/** The task never stopped, never returned the result and handed it to the planner's review. */
async function inReview(f, executor) {
  const w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.asker, null);
  assert.equal(w.pending?.role, "plan", w.detail);
  assert.equal(w.pending.phase, "review");
  assert.equal(received(f, executor).length, 1, "nothing went back to the executor");
  assert.equal(w.subagents?.repairs ?? 0, 0);
  return w;
}

test("X1 교차개발 · 단일모델구현 creates the chosen executor and runs the contract 10 review up to push approval", async t => {
  const { f, repository, git, calls } = await crossTask(t);
  const executor = await planned(f, "single");
  let w = await f.live();
  assert.deepEqual(f.created.map(item => item.role), ["execute"]);
  assert.equal(w.execute.config.provider, "codex/builder");
  assert.equal(w.execute.config.thinkingOptionId, "high");
  assert.equal(w.delegatedExecution, undefined);
  assert.equal(w.subagents ?? null, null);
  assert.deepEqual(f.pickers, [], "no executor card");
  assert.ok(!received(f, executor)[0].prompt.includes("하위 에이전트 배정]"));

  await writeFile(path.join(repository, "src/b0/one.ts"), "changed\n");
  git("add", ".");
  git("commit", "-q", "-m", "implement");
  const commit = git("rev-parse", "HEAD");
  await answerMain(f, "execute", "result", { summary: "구현 완료" });
  w = await inReview(f, executor);
  assert.ok(!w.pending.prompt.includes("푸시 승인 요청은 input 상태 블록에 verification"), "no contract 11 final review guide");
  assert.ok(!w.pending.prompt.includes(WARNING));

  await writeFile(path.join(repository, "verdict.md"), "완료\n");
  const target = { repository, remote: "origin", branch: "main", commit };
  await answerMain(f, "plan", "complete", { summary: "완료", pushTargets: [target],
    verdict: { path: "verdict.md", judgement: "완료", condition: "교차 모델" } });
  w = await f.live();
  assert.deepEqual(w.pushTargets, [target], w.artifactNotice);
  assert.equal(w.pushApprovalPending, true, w.detail);
  // Contract 10's ending: the review completes and the approval stays open until the user approves the push.
  assert.equal(w.status, "completed", w.detail);
  assert.notEqual(w.progress, "pushed");
  assert.ok(!w.artifactNotice.includes("최종 검증 기록 없음"), w.artifactNotice);
  assert.deepEqual(calls, { observe: 0, delegation: 0, settled: 0 });
});

test("X2 교차개발 · 병렬모델구현 runs every branch with the executor's model and turns report mismatches into a warning", async t => {
  const { f, repository, calls } = await crossTask(t);
  const branches = branchList(2);
  const executor = await planned(f, "parallel", { branches });
  let w = await f.live();
  assert.deepEqual(w.subagents.choices, { B0: fixed, B1: fixed });
  assert.equal(w.execute.config.provider, "codex/builder");
  assert.equal(w.execute.config.thinkingOptionId, "high");
  assert.deepEqual(f.pickers, [], "no per-branch card");
  assert.equal(w.delegatedExecution, undefined);
  assert.ok(w.subagents.evidence.baseline, "the Git baseline was taken when the instruction left");

  // A missing branch, another model, a file outside the branch and a real change nobody owns.
  await writeFile(path.join(repository, "src/b0/two.ts"), "two\n");
  await writeFile(path.join(repository, "README.md"), "outside\n");
  await answerMain(f, "execute", "result", { subagentRuns: [run("B0", ["src/b0/two.ts", "src/b1/one.ts"], { model: "other" })] });
  w = await inReview(f, executor);
  assert.match(w.scopeWarning, /^범위 경고: /);
  // The stored issue and the screen keep the original lines; the planner's review states each one as a fact.
  const reasons = [
    [/갈래 B1를 하위 에이전트로 실행한 기록이 없습니다/, /- 갈래 B1: 하위 에이전트로 실행한 기록이 보고되지 않았습니다\./],
    [/갈래 B0의 모델\(other\)/, /- 갈래 B0: 보고된 모델이 시작 화면에서 고른 모델과 다릅니다\(보고 other, 선택 builder\)\./],
    [/담당 밖 파일 src\/b1\/one\.ts/, /- 갈래 B0: 담당 밖 파일을 고쳤다고 보고됐습니다\(src\/b1\/one\.ts\)\./],
    [/실제 변경 파일 README\.md이 어느 갈래/, /- 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않는 실제 변경이 있습니다\(README\.md\)\./],
  ];
  for (const [original, fact] of reasons) {
    assert.match(w.scopeWarning, original);
    assert.match(w.subagents.issue, original);
    assert.doesNotMatch(w.pending.prompt, original);
    assert.match(w.pending.prompt, fact);
  }
  assert.ok(w.pending.prompt.includes(WARNING), "the planner's review carries the comparison warning");
  assert.match(w.pending.prompt, /병렬모델구현 파일 대조: 불일치\(아래 대조 경고\)/);
  const view = (await f.engine.list()).workflows.find(row => row.id === f.id);
  assert.equal(view.scopeWarning, w.scopeWarning);
  assert.deepEqual(calls, { observe: 0, delegation: 0, settled: 0 }, "no provider evidence on contract 12");
});

test("X2 a result without subagentRuns or with an unchanged tree still reaches the planner with a warning", async t => {
  const { f, calls } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  await answerMain(f, "execute", "result", { summary: "보고 없음" });
  const w = await inReview(f, executor);
  assert.match(w.scopeWarning, /subagentRuns가 없습니다/);
  assert.ok(w.pending.prompt.includes(WARNING));
  assert.equal(calls.observe, 0);
});

test("X2 a report whose files have no final change is a warning, and a matching report clears it", async t => {
  const { f, repository, calls } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  await answerMain(f, "execute", "result", { subagentRuns: [run("B0", ["src/b0/one.ts"]), run("B1")] });
  let w = await inReview(f, executor);
  assert.match(w.scopeWarning, /src\/b0\/one\.ts의 최종 변경이 없습니다/);

  // The planner asks for another round; this time the report matches Git.
  await answerMain(f, "plan", "plan", { branches: branchList(2), next: "작업 ID: fixture\n다시 구현" });
  w = await f.live();
  assert.equal(w.pending?.role, "execute", w.detail);
  await writeFile(path.join(repository, "src/b1/one.ts"), "changed\n");
  await answerMain(f, "execute", "result", { subagentRuns: [run("B0"), run("B1", ["src/b1/one.ts"])] });
  w = await f.live();
  assert.equal(w.pending?.role, "plan", w.detail);
  assert.equal(w.scopeWarning, undefined);
  assert.equal(w.subagents.issue, "");
  assert.equal(w.subagents.evidence.comparison, "matched");
  assert.ok(!w.pending.prompt.includes(WARNING));
  assert.match(w.pending.prompt, /병렬모델구현 파일 대조: 승인된 계획의 시작 기준과 일치/);
  assert.equal(calls.observe, 0);
});

test("X2 a branch catalog that cannot be read keeps the start screen's model with a warning instead of stopping", async t => {
  const { f } = await crossTask(t);
  const models = f.port.models;
  let broken = false;
  f.port.models = async (...args) => { if (broken) throw new Error("catalog down"); return models(...args); };
  const check = f.engine.checkedSubagentChoices.bind(f.engine);
  f.engine.checkedSubagentChoices = async (...args) => {
    broken = true;
    try { return await check(...args); } finally { broken = false; }
  };
  await planned(f, "parallel", { branches: branchList(3) });
  const w = await f.live();
  assert.deepEqual(w.subagents.choices, { B0: fixed, B1: fixed, B2: fixed });
  assert.match(w.scopeWarning, /^범위 경고: 갈래 B0, B1, B2의 모델·추론을 카탈로그에서 확인하지 못해 시작 화면에서 고른 값으로 진행합니다\(builder · 추론 high\)/);
});

test("X2 the fixed branch choice is confirmed against the catalog only on contract 12 leniently", async t => {
  const plan = subagentPlanSchema.parse({ branches: branchList(2) });
  const { f } = await crossTask(t);
  await begin(f, "parallel");
  const w = await f.live();
  f.port.models = async () => { throw new Error("catalog down"); };
  assert.deepEqual(await f.engine.checkedSubagentChoices(w, plan, "codex", { model: "x", thinking: "" }), { B0: fixed, B1: fixed });
  assert.match(w.scopeWarning, /카탈로그에서 확인하지 못해/);
  // A model the catalog does not list is a warning too, not a stop.
  delete w.scopeWarning;
  f.port.models = async () => [{ id: "other", label: "Other", thinkingOptions: [] }];
  assert.deepEqual(await f.engine.checkedSubagentChoices(w, plan, "codex", { model: "x", thinking: "" }), { B0: fixed, B1: fixed });
  assert.match(w.scopeWarning, /builder 모델이 없습니다/);
  // Contract 11 with a branch default keeps failing closed.
  const g = await fixture(t, { mode: "federated", contract: 11 });
  const v = await g.live();
  v.startSelection = { scope: "s", mode: "parallel", location: "separate", workerChoice: model, branchDefault: model,
    reviewChoice: null, placement: "wait", requestId: "r" };
  g.port.models = async () => { throw new Error("catalog down"); };
  await assert.rejects(g.engine.checkedSubagentChoices(v, plan, "codex", fixed), /catalog down/);
  g.port.models = async () => [{ id: "other", label: "Other", thinkingOptions: [] }];
  await assert.rejects(g.engine.checkedSubagentChoices(v, plan, "codex", fixed), /갈래 B0의 모델·추론 선택을 확인하세요/);
  assert.equal(v.scopeWarning, undefined);
});

test("X2 eight branches are accepted and a matching report reaches the planner without a warning", async t => {
  const { f, repository, calls } = await crossTask(t);
  const branches = branchList(8);
  const executor = await planned(f, "parallel", { branches });
  let w = await f.live();
  assert.equal(w.subagents.plan.branches.length, 8);
  assert.equal(Object.keys(w.subagents.choices).length, 8);
  for (let i = 0; i < 8; i++) await writeFile(path.join(repository, `src/b${i}/one.ts`), `changed ${i}\n`);
  await answerMain(f, "execute", "result", { subagentRuns: branches.map(b => run(b.id, [`${b.files[0]}/one.ts`])) });
  w = await inReview(f, executor);
  assert.equal(w.scopeWarning, undefined);
  assert.equal(w.subagents.evidence.comparison, "matched");
  assert.equal(calls.observe, 0);
});

test("X2 a restart during execution and after the warning continues from the same point", async t => {
  const { f, repository } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(8) });
  await f.restart();
  let w = await f.live();
  assert.equal(w.pending?.role, "execute");
  assert.equal(w.subagents.plan.branches.length, 8);
  assert.equal(w.startChoice.build, "parallel");
  await writeFile(path.join(repository, "README.md"), "outside\n");
  await answerMain(f, "execute", "result", { subagentRuns: branchList(8).map(b => run(b.id)) });
  w = await inReview(f, executor);
  const warning = w.scopeWarning;
  assert.match(warning, /README\.md/);
  const review = w.pending.id;
  await f.restart();
  w = await f.live();
  assert.equal(w.scopeWarning, warning);
  assert.equal(w.pending?.id, review);
  assert.equal(w.status, "active");
  // The planner's next answer still moves the flow.
  await answerMain(f, "plan", "input", { summary: "확인", next: "범위 경고를 확인했습니다." });
  w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.asker, "plan");
});

test("X3 the planner's push targets after the cross review are stored and open approval without a final review gate", async t => {
  const { f, repository, git, calls } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  await writeFile(path.join(repository, "src/b0/one.ts"), "changed\n");
  git("add", ".");
  git("commit", "-q", "-m", "implement");
  const commit = git("rev-parse", "HEAD");
  await answerMain(f, "execute", "result", { subagentRuns: [run("B0", ["src/b0/one.ts"], { model: "other" })] });
  await inReview(f, executor);
  const target = { repository, remote: "origin", branch: "main", commit };
  await answerMain(f, "plan", "input", { summary: "푸시 승인 요청", next: "푸시를 승인하세요.", pushTargets: [target] });
  const w = await f.live();
  assert.deepEqual(w.pushTargets, [target], w.artifactNotice);
  assert.equal(w.pushApprovalPending, true, w.detail);
  assert.equal(w.status, "needs_input");
  assert.ok(!w.artifactNotice.includes("최종 검증 기록 없음"), w.artifactNotice);
  assert.match(w.scopeWarning, /갈래 B0의 모델\(other\)/, "the warning stays visible beside the approval");
  assert.equal(calls.observe, 0);
});

/** Makes the model catalog fail only inside the branch catalog check. */
function breakBranchCatalog(f) {
  const models = f.port.models;
  let broken = false;
  f.port.models = async (...args) => { if (broken) throw new Error("catalog down"); return models(...args); };
  const check = f.engine.checkedSubagentChoices.bind(f.engine);
  f.engine.checkedSubagentChoices = async (...args) => {
    broken = true;
    try { return await check(...args); } finally { broken = false; }
  };
}

test("fix 6: a new plan clears the previous run's scope warning when it is delivered", async t => {
  const { f } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  await answerMain(f, "execute", "result", { summary: "보고 없음" });
  let w = await inReview(f, executor);
  assert.match(w.scopeWarning, /subagentRuns가 없습니다/);
  await answerMain(f, "plan", "plan", { branches: branchList(2), next: "작업 ID: fixture\n다시 구현" });
  w = await f.live();
  assert.equal(w.pending?.role, "execute", w.detail);
  assert.equal(w.scopeWarning, undefined, "the earlier run's warning left with the new delivery");
  assert.equal((await f.engine.list()).workflows[0].scopeWarning, undefined);
});

test("fix 6: the branch catalog warning reaches the planner's review even when the report matches", async t => {
  const { f, repository } = await crossTask(t);
  breakBranchCatalog(f);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  await writeFile(path.join(repository, "src/b1/one.ts"), "changed\n");
  await answerMain(f, "execute", "result", { subagentRuns: [run("B0"), run("B1", ["src/b1/one.ts"])] });
  const w = await inReview(f, executor);
  assert.equal(w.subagents.evidence.comparison, "matched");
  // Under its own heading, without the screen's "범위 경고:" head and apart from the comparison warning.
  assert.match(w.pending.prompt, /시작 모델 카탈로그 경고\(호스트는 멈추지 않고 시작 화면의 선택대로 진행했습니다\):\n- 갈래 B0, B1의 모델·추론을 카탈로그에서 확인하지 못해 시작 화면에서 고른 값으로 진행합니다\(builder · 추론 high\)/);
  assert.doesNotMatch(w.pending.prompt, /범위 경고: 갈래 B0, B1의 모델/);
  assert.ok(!w.pending.prompt.includes(WARNING), "a matching report carries no comparison warning");
  assert.match(w.pending.prompt, /병렬모델구현 파일 대조: 승인된 계획의 시작 기준과 일치/);
  assert.match(w.scopeWarning, /^범위 경고: 갈래 B0, B1의 모델·추론/);
});

test("fix 7: a catalog that cannot confirm the start model at the first delivery warns instead of pointing at an executor card", async t => {
  const { f } = await crossTask(t);
  await begin(f, "single");
  f.port.models = async () => { throw new Error("catalog down"); };
  await answerMain(f, "plan", "plan");
  const w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.doesNotMatch(w.detail, /구현 담당 선택 카드/);
  assert.ok(w.execute, w.detail);
  assert.equal(w.pending?.role, "execute");
  assert.equal(w.execute.config.provider, "codex/builder");
  assert.equal(w.execute.config.thinkingOptionId, "high");
  assert.equal(w.selection.model, "builder", "the stored start choice is left as it was");
  assert.equal(w.selection.thinking, "high");
  assert.match(w.scopeWarning, /시작 화면에서 고른 구현 모델·추론을 카탈로그에서 확인하지 못해 그대로 진행합니다\(codex\/builder · 추론 high\)/);
});

test("fix 5: a report of more than sixty runs is compared up to sixty and warns about the rest instead of being unreadable", async t => {
  const { f } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  await answerMain(f, "execute", "result", { subagentRuns: Array.from({ length: 61 }, (_, i) => run(i % 2 ? "B1" : "B0")) });
  const w = await inReview(f, executor);
  assert.match(w.scopeWarning, /subagentRuns 61개 중 상한 60개까지만 대조했습니다/);
  assert.ok(w.pending.prompt.includes(WARNING));
  assert.match(w.pending.prompt, /- 구현 담당이 보고한 subagentRuns 중 앞부분만 대조했습니다\(보고 61개, 대조 60개\)\./);
});

test("a 교차개발 plan of sixty-one branches is a plan error named after its build, not the one-conversation method", async t => {
  const { f } = await crossTask(t);
  await begin(f, "parallel");
  await answerMain(f, "plan", "plan", { branches: branchList(61) });
  const w = await f.live();
  assert.equal(w.pending?.role, "plan", w.detail);
  assert.match(w.pending.prompt, /병렬모델구현 갈래 계획 오류: /);
  assert.doesNotMatch(w.pending.prompt, /병렬개발 갈래 계획 오류/);
  assert.ok(!w.execute, "no implementer for an unusable plan");
});

test("X2 the executor instruction carries the advisory sub-agent assignment", async t => {
  const { f } = await crossTask(t);
  const executor = await planned(f, "parallel", { branches: branchList(2) });
  const prompt = received(f, executor)[0].prompt;
  assert.match(prompt, /\[병렬모델구현 · 하위 에이전트 배정\]/);
  assert.ok(!prompt.includes("[병렬개발 · 하위 에이전트 배정]"), prompt);
  assert.ok(prompt.includes("모든 갈래는 구현 담당 자신과 같은 모델·추론을 쓴다."), prompt);
  assert.ok(prompt.includes("경고로만 싣고 되돌려 보내지 않는다"), prompt);
  assert.ok(!prompt.includes("맞지 않으면 되돌려 보낸다"), prompt);
  assert.ok(!prompt.includes("paseo-assignment"), prompt);
});
