import { questionAdvice, startAdviceInstruction } from "../shared/recommendation.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { automationBlock, SOLO_EXCLUDED } from "../server/protocol.ts";
import { composeCurrentPrompt, executorInstructions, reviewerInstructions } from "../server/roles.ts";
import { CROSS_PLAN, PARALLEL_PLAN, SELF_RESULT_NUDGE, SOLO_START, parallelRun } from "../server/start-instructions.ts";
import { crossReviewWarning, subagentAssignment, subagentRunProblems } from "../shared/subagent-plan.ts";
import { MESSAGE_CASES, SCOPE, mask, systemPrompts12, undecidedContext12, unpack, waiting } from "./prompt-contract-12-capture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

// Contract 12 (단독개발·병렬개발·교차개발) prompts. The capture format, keys and capture command are described in
// tests/prompt-contract-12-capture.mjs. This file pins what the instructions branch alone decides: the system
// prompts and the undecided header. The host messages per start choice need the start, parallel and cross engine
// paths together; their capture and comparison are in tests/prompt-contract-12-messages.pending.mjs, which the
// conductor captures and renames to a .test.mjs file after the branches are integrated.
const CAPTURE = JSON.parse(
  await readFile(new URL("./fixtures/prompt-contract-12-base.json", import.meta.url), "utf8"),
);
const BASE = unpack(CAPTURE);

const METHODS = ["단독개발", "병렬개발", "교차개발"];
/**
 * Splits text into clauses, each tagged with the method it speaks about: the method a clause names last, or the one
 * named earlier on the same line (a line such as "교차개발: …" or "- 병렬개발: …" is that method's section).
 */
function clauses(text) {
  const out = [];
  for (const line of text.split("\n")) {
    let method = null;
    for (const clause of line.split(/(?<=[.])\s+|,\s+/u)) {
      const named = METHODS.map((name) => [name, clause.lastIndexOf(name)]).filter(([, at]) => at >= 0).sort((a, b) => b[1] - a[1])[0];
      if (named) method = named[0];
      out.push({ clause, method });
    }
  }
  return out;
}
const methodsOf = (text, pattern) => clauses(text).filter(({ clause }) => pattern.test(clause)).map(({ method }) => method);
const block = (text, tag) => text.match(new RegExp(`<${tag}>[^]*?</${tag}>`, "u"))?.[0] ?? "";

const PRODUCT_CODE_BAN = /제품 코드(?:는|를) 고치지 않/u;
// 병렬개발 reports its finished work with push targets in an input block; no verdict.
const PUSH_REPORT = /status input 상태 블록에 pushTargets\(\[\{repository, remote, branch, commit\}\] — commit은 전체 해시\)를 넣어 보고/u;
const HANDOVER = /그대로 실행할|구현 대화/u;
const OWN_NEXT = /next는 이 대화 자신의 다음 행동/u;
const PLAN = { branches: [
  { id: "A", title: "기반", files: ["shared/a.ts"], dependsOn: [], difficulty: "보통" },
  { id: "B", title: "화면", files: ["client/b.tsx", "client/b2.tsx"], dependsOn: ["A"], difficulty: "단순" },
], sharedFiles: ["package.json"] };

test("REQ-DS2-D1-T0 the capture expands every shared block and leaves no reference unresolved", () => {
  const used = new Set();
  for (const lines of Object.values(CAPTURE.texts))
    for (const line of lines) if (line.startsWith("@")) used.add(line.slice(1));
  assert.deepEqual([...used].sort(), Object.keys(CAPTURE.blocks).sort());
  for (const text of Object.values(BASE)) assert.ok(!/^@/mu.test(text));
});

test("REQ-DS2-D1-T1 contract 12 system prompts and the undecided header equal the capture", async (t) => {
  const actual = [...await systemPrompts12(t), ...Object.entries(await undecidedContext12(t))];
  for (const [key, text] of actual) {
    assert.equal(typeof BASE[key], "string", key);
    let expected = BASE[key];
    if (key.startsWith("system/12/planner/"))
      expected = expected.replace(/첫 선택은 호스트의 개발 시작 화면[^\n]*/u, line => line + "\n" + startAdviceInstruction(12));
    if (key === "system/12/managed/execute")
      expected = expected.replace("</paseo-role-workflow-v1>", questionAdvice + "\n</paseo-role-workflow-v1>");
    assert.equal(text, expected, key);
  }
  assert.equal(actual.length, 9);
  // The host messages (message/12/...) are compared by tests/prompt-contract-12-messages.test.mjs.
  assert.deepEqual([...new Set(actual.map(([key]) => key))].sort(), Object.keys(BASE).filter(key => !key.startsWith("message/12/")).sort(),
    "no captured text is missing or new");
});

test("REQ-DS2-D2-T1 the first conversation's prompt has one section per method and no contract 10·11 wording", () => {
  for (const provider of ["claude", "codex"]) {
    const prompt = BASE[`system/12/planner/${provider}`];
    // The host passes "undecided" and no selection block; contract 12 ignores both.
    assert.equal(composeCurrentPrompt(provider, undefined, "federated", null, "<SELECTION>", "", 12), composeCurrentPrompt(provider, undefined, "undecided", null, "", "", 12));
    for (const banned of ["[연합개발 전용]", "1~6", "갈래는 1~", "배정 식별 줄", "paseo-assignment", "일반개발에서는 따르지"])
      assert.ok(!prompt.includes(banned), `${provider}: ${banned}`);
    const mode = block(prompt, "paseo-work-mode-v7");
    for (const method of METHODS) assert.match(mode, new RegExp(`^${method}: `, "mu"), `${provider}: ${method} section`);
    assert.match(mode, /진행 방식은 호스트 메시지의 '진행 방식:' 표지가 정한다/u);
    // "Do not edit product code" binds only the planner of 교차개발.
    const bans = methodsOf(prompt, PRODUCT_CODE_BAN);
    assert.ok(bans.length >= 2, `${provider}: product code ban in the mode and role blocks`);
    assert.deepEqual([...new Set(bans)], ["교차개발"], `${provider}: product code ban outside 교차개발`);
    // Only 교차개발 hands work to another conversation.
    const handovers = methodsOf(prompt, HANDOVER);
    assert.ok(handovers.length >= 2);
    assert.deepEqual([...new Set(handovers)], ["교차개발"], `${provider}: handover outside 교차개발`);
    // In both one-conversation methods next is the conversation's own next action.
    for (const method of ["단독개발", "병렬개발"])
      assert.ok(methodsOf(mode, OWN_NEXT).includes(method), `${provider}: ${method} own next`);
    // 병렬개발 tells every sub-agent the Write/Edit rule and sets no branch count.
    for (const pattern of [/Write\/Edit로만 수정한다/u, /셸로 파일을 고치지 않는다/u, /한 계획에 최대 60갈래/u, /나눈 탓에 통합·검토가 늘면 묶는다/u])
      for (const section of [mode, block(prompt, "paseo-automation-v1")])
        assert.ok(methodsOf(section, pattern).includes("병렬개발"), `${provider}: 병렬개발 ${pattern}`);
  }
});

test("REQ-DS2-D2-T2 what a 단독개발 conversation follows addresses no planner or implementer", () => {
  for (const provider of ["claude", "codex"]) {
    const prompt = BASE[`system/12/planner/${provider}`];
    const role = block(prompt, "paseo-role-workflow-v1");
    const automation = block(prompt, "paseo-automation-v1");
    // Both blocks state that 단독개발 does not follow them; the mode block says so too.
    assert.match(role.split("\n")[1], /단독개발에서는 이 블록을 따르지 않는다\.$/u);
    assert.equal(automation.split("\n")[1], SOLO_EXCLUDED);
    assert.match(block(prompt, "paseo-work-mode-v7"), /^단독개발: .*paseo-role-workflow-v1, paseo-automation-v1 블록을 적용하지 않는다/mu);
    const followed = prompt.replace(role, "").replace(automation, "")
      .split("\n").filter((line) => !/^(?:병렬개발|교차개발): /u.test(line)).join("\n") + "\n" + SOLO_START(SCOPE);
    for (const pattern of [PRODUCT_CODE_BAN, /구현 담당/u, /계획 담당/u, /plan 상태 블록/u, HANDOVER])
      assert.doesNotMatch(followed, pattern, `${provider}: ${pattern}`);
  }
});

test("REQ-DS2-D2-T3 host-created contract 12 conversations keep their role text and carry the contract 12 paragraph", () => {
  const execute = BASE["system/12/managed/execute"];
  const reviewer = BASE["system/12/managed/reviewer"];
  assert.ok(execute.includes(executorInstructions("선택된 담당 모델", true)));
  assert.ok(reviewer.includes(reviewerInstructions()));
  for (const [key, text] of Object.entries(BASE).filter(([key]) => key.startsWith("system/12/managed/"))) {
    assert.ok(text.includes(automationBlock(false, 12).trim()), key);
    for (const banned of ["[연합개발 전용]", SOLO_EXCLUDED, "1~6", "배정 식별 줄"]) assert.ok(!text.includes(banned), `${key}: ${banned}`);
    assert.deepEqual([...new Set(methodsOf(text, PRODUCT_CODE_BAN))].filter(Boolean), key.includes("/plan/") ? ["교차개발"] : [], key);
  }
});

test("REQ-DS2-D2-T4 each host message names its method; one-conversation messages address only themselves", () => {
  const solo = SOLO_START(SCOPE);
  assert.equal(solo.split("\n")[0], "단독개발을 시작합니다. 진행 방식: 단독개발.");
  assert.ok(solo.endsWith(`사용자가 승인한 범위\n${SCOPE}`));
  assert.match(solo, /푸시대상: \[/u);

  const plan = PARALLEL_PLAN(SCOPE);
  assert.ok(plan.startsWith("진행 방식: 병렬개발. 지금은 계획만 작성하세요"));
  for (const pattern of [/한 계획에 최대 60갈래/u, OWN_NEXT, /모델 이름은 계획에 적지 않습니다/u]) assert.match(plan, pattern);

  const claude = parallelRun(PLAN, { model: "claude-opus-5", thinking: "high" }, "claude");
  const codex = parallelRun(PLAN, { model: "gpt-5.5", thinking: "" }, "codex");
  assert.ok(claude.startsWith("[병렬개발 · 시작 지시] 이 대화가 지금부터 구현합니다."));
  assert.ok(claude.endsWith("\n\n계획의 다음 행동:"));
  assert.match(claude, /claude-opus-5 \(Agent model: opus\) · 추론 high\. 도구: Agent 도구/u);
  assert.match(codex, /gpt-5\.5 · 추론 기본\. 도구: spawn_agent\(model, reasoning_effort\)/u);
  assert.match(claude, /^- A 기반\n {2}담당 파일: shared\/a\.ts$/mu);
  assert.match(claude, /^- B 화면 · 선행 A 완료 뒤\n {2}담당 파일: client\/b\.tsx, client\/b2\.tsx$/mu);
  assert.match(claude, /^이 대화만 고치는 공유 파일: package\.json$/mu);
  for (const pattern of [/담당 파일은 Write\/Edit로만 수정한다\. 셸로 파일을 고치지 않는다/u, /한 계획에 최대 60갈래/u, OWN_NEXT, PUSH_REPORT])
    assert.match(claude, pattern);
  assert.doesNotMatch(parallelRun({ ...PLAN, sharedFiles: [] }, { model: "x", thinking: "" }, "codex"), /공유 파일/u);

  for (const [name, text] of Object.entries({ solo, plan, claude, codex, nudge: SELF_RESULT_NUDGE }))
    for (const pattern of [/구현 담당/u, /계획 담당/u, PRODUCT_CODE_BAN, HANDOVER, /paseo-assignment|배정 식별 줄/u, /\[연합개발 전용\]/u])
      assert.doesNotMatch(text, pattern, `${name}: ${pattern}`);
  assert.doesNotMatch(solo, /plan 상태 블록|next/u);

  const single = CROSS_PLAN("single", SCOPE);
  const parallel = CROSS_PLAN("parallel", SCOPE);
  assert.ok(single.startsWith("진행 방식: 교차개발 · 단일모델구현. 이 대화는 기획·설계·검증 담당이며 제품 코드를 고치지 않습니다."));
  assert.ok(parallel.startsWith("진행 방식: 교차개발 · 병렬모델구현."));
  for (const text of [single, parallel]) {
    assert.match(text, /구현 담당이 그대로 실행할 지시/u);
    assert.ok(text.endsWith(`사용자가 승인한 범위\n${SCOPE}`));
  }
  assert.doesNotMatch(single, /branches|갈래/u);
  assert.match(parallel, /한 계획에 최대 60갈래.*같은 모델·추론의 하위 에이전트/u);
});

test("REQ-DS2-D2-T5 the advisory assignment keeps the duty but only warns about a mismatching report", () => {
  const choices = { A: { model: "builder", thinking: "high" }, B: { model: "builder", thinking: "high" } };
  const strict = subagentAssignment(PLAN, choices, "codex");
  const advisory = subagentAssignment(PLAN, choices, "codex", "advisory");
  assert.equal(subagentAssignment(PLAN, choices, "codex", "strict"), strict);
  // In contract 12 '병렬개발' is the one-conversation method, so 교차개발's assignment names its own build.
  assert.equal(advisory.split("\n")[0], "[병렬모델구현 · 하위 에이전트 배정]");
  assert.equal(strict.split("\n")[0], "[병렬개발 · 하위 에이전트 배정]");
  assert.doesNotMatch(advisory, /병렬개발/u);
  for (const line of ["모든 갈래는 구현 담당 자신과 같은 모델·추론을 쓴다.", "각 하위 에이전트 지시에 '담당 파일은 Write/Edit로만 수정한다. 셸로 파일을 고치지 않는다'를 그대로 넣는다."]) {
    assert.ok(advisory.split("\n").includes(line), line);
    assert.ok(!strict.includes(line), line);
  }
  assert.match(advisory, /지정할 수 없으면 구현하지 말고 result로 차단을 보고한다/u);
  assert.ok(advisory.endsWith("호스트는 실제 변경 파일과의 대조 결과를 계획 담당 검토에 경고로만 싣고 되돌려 보내지 않는다."));
  assert.doesNotMatch(advisory, /맞지 않으면 되돌려 보낸다/u);
  assert.ok(strict.endsWith("호스트가 실제 변경 파일과 대조하고 맞지 않으면 되돌려 보낸다."));
});

test("REQ-DS2-D2-T6 the contract 12 header names the method and tells 병렬개발 that next is its own", async (t) => {
  const f = await waiting(t);
  const w = await f.live();
  const progress = async (member) => (await mask(f, await f.engine["context"](w, member))).match(/^진행 방식: .*$/mu)[0];
  const ownNext = async (member) => (await f.engine["context"](w, member)).includes("상태 블록 next는 이 대화 자신의 다음 행동입니다.\n");
  const other = { ...w.plan, id: "E" };
  const choice = (method, build = null) => ({ version: 12, method, build, model: null, review: null, placement: "wait", scope: SCOPE, requestId: "r" });

  assert.equal(await progress(w.plan), "진행 방식: 방식 미정(시작 화면 대기) · 이 대화의 역할: 시작 지시 대기");
  assert.equal(await ownNext(w.plan), false);
  w.startChoice = choice("parallel");
  w.phase = "plan";
  assert.equal(await progress(w.plan), "진행 방식: 병렬개발(이 대화가 계획·하위 에이전트 구현·통합·점검) · 이 대화의 역할: 계획 담당");
  assert.equal(await ownNext(w.plan), true);
  assert.match(await f.engine["context"](w, w.plan), new RegExp(`^사용자가 승인한 작업 범위: ${SCOPE}$`, "mu"));
  w.phase = "execute";
  assert.equal(await progress(w.plan), "진행 방식: 병렬개발(이 대화가 계획·하위 에이전트 구현·통합·점검) · 이 대화의 역할: 구현·통합·점검 담당");
  w.reviewer = other;
  assert.equal(await progress(other), "진행 방식: 병렬개발(계획 대화가 계획·하위 에이전트 구현·통합·점검) · 이 대화의 역할: 읽기 전용 계획 검증 담당");
  assert.equal(await ownNext(other), false);
  w.reviewer = null;
  w.startChoice = choice("cross", "single");
  assert.equal(await progress(w.plan), "진행 방식: 교차개발 · 단일모델구현 · 이 대화의 역할: 기획·설계·검증 담당");
  assert.equal(await progress(other), "진행 방식: 교차개발 · 단일모델구현 · 이 대화의 역할: 구현·자체 시험 담당");
  assert.equal(await ownNext(w.plan), false);
  w.startChoice = choice("cross", "parallel");
  assert.equal(await progress(w.plan), "진행 방식: 교차개발 · 병렬모델구현(구현 담당이 같은 모델의 하위 에이전트 사용) · 이 대화의 역할: 기획·설계·검증 담당");
  w.startChoice = choice("solo");
  assert.equal(await progress(w.plan), "진행 방식: 단독개발 · 이 대화의 역할: 조사·구현·자체 점검 담당");
  // Every method a header names has its section in the first conversation's prompt.
  for (const method of METHODS) assert.match(BASE["system/12/planner/claude"], new RegExp(`^${method}: `, "mu"));
});

const automation12 = automationBlock(false, 12);
const lineOf = (text, start) => text.split("\n").find((line) => line.startsWith(start)) ?? "";
const PARALLEL_ITEM = lineOf(automation12, "- 병렬개발: ");
const CROSS_PARALLEL_ITEM = lineOf(automation12, "- 교차개발 · 병렬모델구현: ");

test("REQ-DS2-S2-T1 병렬개발·단독개발 guidance asks for no verdict and reports push targets in an input block", () => {
  const run = parallelRun(PLAN, { model: "claude-opus-5", thinking: "high" }, "claude");
  for (const [name, text] of Object.entries({ solo: SOLO_START(SCOPE), plan: PARALLEL_PLAN(SCOPE), run, nudge: SELF_RESULT_NUDGE, item: PARALLEL_ITEM }))
    assert.doesNotMatch(text, /verdict/u, name);
  for (const [name, text] of Object.entries({ run, nudge: SELF_RESULT_NUDGE, item: PARALLEL_ITEM })) {
    assert.match(text, PUSH_REPORT, name);
    assert.match(text, /본문에 자체 점검으로 확인한 내용을 적/u, name);
    assert.match(text, /호스트가 푸시 승인 카드를 띄우고, 푸시가 끝난 뒤에는 추가 보고가 필요 없/u, name);
  }
  // Only 교차개발's planner writes a verdict for its final review; the shared sentence names it.
  assert.match(automation12, /^교차개발의 계획 담당이 complete를 낼 때 verdict \{path, judgement, condition\}을 함께 적는다\./mu);
  assert.doesNotMatch(automation12, /^계획 담당이 complete를 낼 때/mu);
  assert.match(automationBlock(false, 11), /^계획 담당이 complete를 낼 때 verdict/mu, "contract 11 keeps its sentence");
  for (const provider of ["claude", "codex"]) {
    const prompt = BASE[`system/12/planner/${provider}`];
    const methods = methodsOf(prompt, /verdict/u);
    assert.ok(methods.includes("교차개발"), provider);
    for (const method of ["병렬개발", "단독개발"]) assert.ok(!methods.includes(method), `${provider}: verdict for ${method}`);
    assert.doesNotMatch(block(prompt, "paseo-work-mode-v7"), /verdict/u, provider);
  }
});

test("REQ-DS2-S2-T2 병렬개발 replans by a new plan; the follow-up review guide is for 교차개발 only", () => {
  assert.match(PARALLEL_ITEM, /재계획은 plan을 다시 내면 호스트가 새 시작 지시를 보낸다\. followUpReview는 쓰지 않는다\./u);
  const guide = lineOf(automation12, "교차개발에서만 구현 전달 뒤 수정 계획을 독립 검토받으려면");
  assert.match(guide, /followUpReview\(\{documents/u);
  assert.deepEqual([...new Set(methodsOf(automation12, /followUpReview\(/u))], ["교차개발"]);
  // The guide no longer stands unconditioned in contract 12 and keeps its wording in contract 11.
  assert.equal(automation12.split("\n").filter((line) => line.startsWith("구현 전달 뒤 수정 계획을")).length, 0);
  assert.equal(automationBlock(false, 11).split("\n").filter((line) => line.startsWith("구현 전달 뒤 수정 계획을")).length, 1);
  // The title the model reads names no contract number; the mode block maps the shared blocks' older names.
  assert.ok(automation12.split("\n").includes("진행 방식별 상태 블록:"));
  assert.doesNotMatch(automation12, /계약12/u);
  for (const provider of ["claude", "codex"])
    assert.ok(block(BASE[`system/12/planner/${provider}`], "paseo-work-mode-v7").split("\n")
      .includes("아래 블록들에서 '일반개발'은 단독개발, '연합개발'은 병렬개발·교차개발에 해당한다."), provider);
});

test("REQ-DS2-S2-T3 every branch guide of 병렬개발 and 병렬모델구현 caps a plan at 60 branches", () => {
  const mode = block(BASE["system/12/planner/claude"], "paseo-work-mode-v7");
  const texts = {
    mode: lineOf(mode, "병렬개발: "), item: PARALLEL_ITEM, cross: CROSS_PARALLEL_ITEM, plan: PARALLEL_PLAN(SCOPE),
    crossPlan: CROSS_PLAN("parallel", SCOPE), run: parallelRun(PLAN, { model: "x", thinking: "" }, "codex"),
  };
  for (const [name, text] of Object.entries(texts)) {
    assert.match(text, /한 계획에 최대 60갈래/u, name);
    assert.doesNotMatch(text, /한도(?:가)? 없|무제한/u, name);
  }
  assert.doesNotMatch(CROSS_PLAN("single", SCOPE), /60갈래/u);
});

test("REQ-DS2-S2-T4 교차개발's comparison warnings tell the planner facts, not the implementer's corrections", () => {
  const plan = { branches: [{ id: "A", title: "a", files: ["src/a"], dependsOn: [], difficulty: "보통" },
    { id: "B", title: "b", files: ["src/b"], dependsOn: [], difficulty: "보통" }], sharedFiles: [] };
  const choices = { A: { model: "builder", thinking: "high" }, B: { model: "builder", thinking: "high" } };
  const run = (branch, files, extra = {}) => ({ branch, provider: "codex", model: "builder", effort: "high", files, ...extra });
  const problems = [
    ...subagentRunProblems({ plan, choices, provider: "codex", exact: true, changed: ["src/a/y.ts", "README.md"],
      runs: [run("A", ["src/a/x.ts", "src/b/z.ts"], { model: "other", effort: "low" }), run("C", []), run("B", [], { provider: "claude" })] }),
    ...subagentRunProblems({ plan, choices, provider: "codex", exact: true, changed: [], runs: undefined }),
    ...subagentRunProblems({ plan, choices, provider: "codex", exact: true, changed: [], runs: [{ branch: "A" }] }),
    "Git 변경 확인 불가: 현재 작업 폴더의 변경 근거를 읽지 못했습니다. 파일을 보존한 상태에서 Git 상태를 확인하세요.",
    "Git 변경 확인 불가: 승인 당시 기준이 없습니다. 파일을 보존하고 계획 담당에게 기준을 새로 기록할 실행 계획을 요청하세요.",
    "기준 커밋 대비 실제 변경 파일을 Git에서 읽지 못했습니다. 작업 폴더의 Git 상태를 확인하세요.",
  ];
  assert.ok(problems.length >= 12, problems.join("\n"));
  const facts = problems.map(crossReviewWarning);
  for (const [n, fact] of facts.entries()) {
    assert.notEqual(fact, problems[n], `unconverted: ${problems[n]}`);
    assert.doesNotMatch(fact, /세요\.?$|정정|넣으세요|요청하세요|builder과|high과/u, fact);
  }
  assert.ok(facts.includes("갈래 A: 보고된 모델이 시작 화면에서 고른 모델과 다릅니다(보고 other, 선택 builder)."), facts.join("\n"));
  assert.ok(facts.includes("갈래 A: 보고된 변경 파일과 실제 Git 변경이 다릅니다(최종 변경이 없는 보고 파일: src/a/x.ts)."), facts.join("\n"));
  assert.ok(facts.includes("갈래 A: 보고된 변경 파일과 실제 Git 변경이 다릅니다(보고에 없는 실제 변경: src/a/y.ts)."), facts.join("\n"));
  assert.ok(facts.includes("어느 갈래 담당 파일이나 sharedFiles에도 속하지 않는 실제 변경이 있습니다(README.md)."), facts.join("\n"));
  // Unknown lines pass through.
  assert.equal(crossReviewWarning("다른 경고"), "다른 경고");
});

test("REQ-DS2-S2-T5 the planner's final review of 교차개발 · 병렬모델구현 carries the warnings as facts", async (t) => {
  const f = await waiting(t);
  const { choice, plan, report } = MESSAGE_CASES["cross-parallel"];
  const reply = await f.engine.beginDevelopment(f.id, { version: 12, placement: "wait", scope: SCOPE, requestId: "start-1", ...choice });
  assert.equal(reply.ok, true, reply.detail);
  await answerMain(f, "plan", "plan", plan);
  await answerMain(f, ...report);
  const w = await f.live();
  assert.equal(w.pending?.role, "plan", w.detail);
  const review = w.pending.prompt;
  assert.ok(review.includes("병렬모델구현 대조 경고"), review);
  const warnings = review.split("\n").filter((line) => line.startsWith("- 갈래 "));
  assert.ok(warnings.length >= 2, review);
  for (const line of warnings) assert.doesNotMatch(line, /세요\.$|정정|builder과/u, line);
  assert.ok(warnings.includes("- 갈래 A: 보고된 모델이 시작 화면에서 고른 모델과 다릅니다(보고 other, 선택 builder)."), review);
  assert.ok(warnings.includes("- 갈래 B: 하위 에이전트로 실행한 기록이 보고되지 않았습니다."), review);
});
