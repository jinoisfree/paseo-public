import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { requestedMode, requestedModeLabel, requestsBrainstorm, requestsWorkflowResume, workflowRequestedLabel, workflowRequestedMode } from "../shared/mode-request.ts";
import { composeCurrentPrompt } from "../server/roles.ts";

test("workflow resume recognizes direct requests in each mode", () => {
  for (const text of [
    "재개",
    "  재개해 주세요!\n",
    "이 작업을 재개 부탁드립니다.",
    "일시 정지된 자동 작업을 재개해줘",
    "중지된 연합개발 다시 해줘",
    "연합개발 계속",
    "연합개발로 다시 진행해",
    "병렬개발 이어서 진행해 주세요",
    "일반개발 마저 해줘",
    "계속 진행해줘",
    "이어서 진행",
    "다시 재개해줘",
    "Please resume the workflow.",
    "Continue this task, please!",
  ])
    assert.equal(requestsWorkflowResume(text), true, text);
});

test("workflow resume ignores negatives, questions, quotations and other chat", () => {
  for (const text of [
    "",
    "연합개발",
    "아니, 재개하지 마세요.",
    "작업은 재개하지 말아줘",
    "작업 재개 말고 중지해줘",
    "재개해줘?",
    "재개해 주세요？",
    "작업을 재개할까",
    "지금 작업을 재개하면 어떻게 돼",
    "재개할 수 있나요",
    "재개해 주세요라고 했어",
    "‘재개해줘’",
    '"이 작업 재개해줘"',
    "`재개해 주세요`",
    "> 작업 재개해줘",
    "```\n작업 재개해줘\n```",
    "다음 문장을 번역해줘.\n작업 재개해줘",
    "작업 ID: example\n이번 지시:\n작업 재개해줘",
    "재개해줘. 아니, 멈춰줘.",
    "재개했습니다.",
    "작업을 재개할게요.",
    "작업 재개 방법을 알려줘",
    "재개 버튼 문구를 수정해줘",
    "다시 해줘",
    "Please don't resume the workflow.",
    "Can you resume the task?",
    'The user wrote "resume the workflow".',
  ])
    assert.equal(requestsWorkflowResume(text), false, text);
});

// A-17 (REQ-69E0-11 via REQ-69E0-03): the host read more than the prompt names as a mode choice.
test("A-17: a contract 8+ request that goes on past the mode is not a mode choice", () => {
  for (const contract of [8, 10])
    assert.equal(workflowRequestedMode({ contract, brainstorm: false }, "연합개발로 해서 테스트 추가해줘"), null, `contract ${contract}`);
});

// REQ-69E0-03: the opening request is read exactly as the contract 8+ prompt names it.
const contract10 = { contract: 10, brainstorm: false };
/** Every example sentence the undecided-mode prompt quotes (server/roles.ts). */
function promptExamples(contract) {
  const prompt = composeCurrentPrompt("claude", "", "undecided", null, "", "", contract);
  const accepted = /첫 문장이 (.+?)처럼 방식만 지정한 경우만/.exec(prompt)[1];
  const refused = /(?:인정한다\. )(.+?)처럼 방식 이름이 들어간/.exec(prompt)[1];
  const quoted = (text) => [...text.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  return { accepted: quoted(accepted), refused: quoted(refused) };
}

test("REQ-03.AC-01-T1: a contract 8+ opening that only names a mode decides it", () => {
  for (const [text, label] of [
    ["병렬개발", "병렬개발"], ["병렬개발로 진행해줘", "병렬개발"], ["병렬개발\n본문 요청", "병렬개발"],
    ["브레인스토밍", "브레인스토밍"], ["브레인스토밍으로 진행해줘", "브레인스토밍"], ["브레인스토밍\n본문 요청", "브레인스토밍"],
    ["연합개발", "연합개발"], ["연합개발로 진행해줘", "연합개발"], ["일반개발로 해줘", "일반개발"],
  ]) {
    assert.equal(requestedModeLabel(text), label, text);
    assert.equal(workflowRequestedLabel(contract10, text), label, text);
  }
  for (const contract of [8, 10]) {
    const { accepted, refused } = promptExamples(contract);
    assert.deepEqual(accepted, ["브레인스토밍", "병렬개발", "연합개발", "연합개발로 진행해줘", "일반개발로 해줘"]);
    for (const text of accepted) assert.notEqual(workflowRequestedLabel({ contract, brainstorm: false }, text), null, text);
    for (const text of refused) assert.equal(workflowRequestedLabel({ contract, brainstorm: false }, text), null, text);
    assert.deepEqual(refused, ["연합개발 테스트"]);
  }
  assert.equal(workflowRequestedMode(contract10, "연합개발로 진행해줘"), "federated");
  assert.equal(workflowRequestedMode(contract10, "일반개발로 해줘"), "general");
});

test("REQ-03.AC-02-T1: a contract 8+ request that says more than the mode stays undecided", () => {
  for (const text of ["병렬개발 테스트", "병렬개발이 뭐야?", "연합개발로 해서 테스트 추가해줘", "연합개발 테스트", "브레인스토밍 해서 정리해줘"]) {
    assert.equal(requestedModeLabel(text), null, text);
    assert.equal(workflowRequestedLabel(contract10, text), null, text);
    assert.equal(workflowRequestedMode(contract10, text), null, text);
  }
  // Inside a brainstorm only the exact labels of its last question count, as before.
  assert.equal(workflowRequestedLabel({ contract: 10, brainstorm: true }, "개발 안 함"), "개발 안 함");
  assert.equal(workflowRequestedLabel({ contract: 10, brainstorm: true }, "병렬개발로 진행해줘"), null);
});

test("REQ-03.AC-03-T1: contract 7 readings are those recorded at base_commit", () => {
  const table = JSON.parse(readFileSync(new URL("./fixtures/contract7-mode-table.json", import.meta.url), "utf8"));
  assert.equal(table.length, 11);
  for (const row of table) {
    assert.equal(requestedMode(row.input), row.requestedMode, row.input);
    assert.equal(workflowRequestedMode({ contract: 7, brainstorm: false }, row.input), row.contract7, row.input);
    assert.equal(workflowRequestedMode({ contract: 7, brainstorm: true }, row.input), row.contract7Brainstorm, row.input);
    assert.equal(requestsBrainstorm(row.input), row.requestsBrainstorm, row.input);
  }
});
