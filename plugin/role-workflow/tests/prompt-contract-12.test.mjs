import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { automationBlock, SOLO_EXCLUDED } from "../server/protocol.ts";
import { composeCurrentPrompt, executorInstructions, reviewerInstructions } from "../server/roles.ts";
import { CROSS_PLAN, PARALLEL_PLAN, SELF_RESULT_NUDGE, SOLO_START, parallelRun } from "../server/start-instructions.ts";
import { subagentAssignment } from "../shared/subagent-plan.ts";
import { SCOPE, mask, systemPrompts12, undecidedContext12, unpack, waiting } from "./prompt-contract-12-capture.mjs";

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
    assert.equal(text, BASE[key], key);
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
    for (const pattern of [/Write\/Edit로만 수정한다/u, /셸로 파일을 고치지 않는다/u, /갈래 수에 한도가 없다/u, /나눈 탓에 통합·검토가 늘면 묶는다/u])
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
  for (const pattern of [/갈래 수에 한도가 없다/u, OWN_NEXT, /모델 이름은 계획에 적지 않습니다/u]) assert.match(plan, pattern);

  const claude = parallelRun(PLAN, { model: "claude-opus-5", thinking: "high" }, "claude");
  const codex = parallelRun(PLAN, { model: "gpt-5.5", thinking: "" }, "codex");
  assert.ok(claude.startsWith("[병렬개발 · 시작 지시] 이 대화가 지금부터 구현합니다."));
  assert.ok(claude.endsWith("\n\n계획의 다음 행동:"));
  assert.match(claude, /claude-opus-5 \(Agent model: opus\) · 추론 high\. 도구: Agent 도구/u);
  assert.match(codex, /gpt-5\.5 · 추론 기본\. 도구: spawn_agent\(model, reasoning_effort\)/u);
  assert.match(claude, /^- A 기반\n {2}담당 파일: shared\/a\.ts$/mu);
  assert.match(claude, /^- B 화면 · 선행 A 완료 뒤\n {2}담당 파일: client\/b\.tsx, client\/b2\.tsx$/mu);
  assert.match(claude, /^이 대화만 고치는 공유 파일: package\.json$/mu);
  for (const pattern of [/담당 파일은 Write\/Edit로만 수정한다\. 셸로 파일을 고치지 않는다/u, /갈래 수에 한도가 없다/u, OWN_NEXT, /verdict\(condition: 자체 점검\)/u])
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
  assert.match(parallel, /갈래 수에 한도가 없다.*같은 모델·추론의 하위 에이전트/u);
});

test("REQ-DS2-D2-T5 the advisory assignment keeps the duty but only warns about a mismatching report", () => {
  const choices = { A: { model: "builder", thinking: "high" }, B: { model: "builder", thinking: "high" } };
  const strict = subagentAssignment(PLAN, choices, "codex");
  const advisory = subagentAssignment(PLAN, choices, "codex", "advisory");
  assert.equal(subagentAssignment(PLAN, choices, "codex", "strict"), strict);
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
