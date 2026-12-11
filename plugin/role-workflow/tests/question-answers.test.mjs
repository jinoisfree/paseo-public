import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  timelineBrainstorm,
  timelineMode,
  timelinePlanningChoice,
  timelineSelections,
} from "../server/executor-selection.ts";
import { asyncGeneralAnswers } from "../server/general-agent.ts";

const PREFIX = "Answers to your questions:\n\n";
const SEL = "구현 담당 제품을 선택하세요\nCodex\n\n선택한 제품의 구현 모델을 선택하세요\ngpt-5";
const MODE_G = "진행 방식을 선택하세요\n 일반개발 (추천)";
const MODE_F = "진행 방식을 선택하세요\n연합개발";
const MODE_REVIEW_OFF = "진행 방식을 선택하세요\n연합개발\n\n계획 검증을 켤까요?\n끄기";
const MODE_REVIEW_ON = "진행 방식을 선택하세요\n일반개발 (Recommended)\n\n계획 검증을 켤까요?\n켜기";
const BRAIN = "진행 방식을 선택하세요\n브레인스토밍";
const GEN = "일반개발 구현 모델을 선택하세요\ncodex/chosen\n\n일반개발 담당 추론 강도를 선택하세요\nhigh";

let seq = 0;
const call = (text, over = {}) => ({
  type: "tool_call", name: "request_user_input_async", callId: `c${++seq}`,
  status: "completed", error: null, detail: { type: "plain_text", text }, ...over,
});
const answer = (text) => ({ type: "user_message", text: PREFIX + text });
const user = (text) => ({ type: "user_message", text });
const assistant = (text) => ({ type: "assistant_message", text });
const pair = (text, over) => [call(text, over), answer(text)];

/** Timelines shared by the preserve table; call IDs are deterministic (c1, c2, ...). */
function cases() {
  seq = 0;
  return {
    "normal pair: selection": pair(SEL),
    "normal pair: mode general": pair(MODE_G),
    "normal pair: mode federated": pair(MODE_F),
    "normal pair: brainstorm": pair(BRAIN),
    "normal pair: general agent": pair(GEN),
    "answer text mismatch": [call(MODE_F), user(PREFIX + MODE_F + " changed"), call(GEN), user(PREFIX.trim() + GEN)],
    "tool call not completed": [call(MODE_F, { status: "running" }), answer(MODE_F), call(GEN, { status: "failed" }), answer(GEN)],
    "errored call": [call(MODE_F, { error: "boom" }), answer(MODE_F), call(GEN, { error: { message: "x" } }), answer(GEN)],
    "body not plain text": [call(MODE_F, { detail: { type: "unknown", text: MODE_F } }), answer(MODE_F),
      call(GEN, { detail: { type: "unknown", text: GEN } }), answer(GEN)],
    "empty body": [call(""), answer(""), call(undefined), answer("")],
    "empty body then real pair": [call(""), answer(""), ...pair(MODE_F), ...pair(GEN)],
    "non-async request_user_input": [...pair(MODE_REVIEW_ON, { name: "request_user_input" }),
      ...pair(GEN, { name: "request_user_input" }), ...pair(SEL, { name: "request_user_input" })],
    "other tool name": [...pair(MODE_F, { name: "ask_user" }), ...pair(GEN, { name: "ask_user" })],
    "other item between call and answer": [call(MODE_F), assistant("thinking"),
      { type: "tool_call", name: "shell", callId: "x", status: "completed", error: null, detail: { type: "plain_text", text: "ls" } },
      answer(MODE_F), call(GEN), assistant("more"), answer(GEN)],
    "other user message between call and answer": [call(MODE_F), user("hello"), answer(MODE_F), call(GEN), user("hi"), answer(GEN)],
    "two questions in a row": [call(MODE_F), call(GEN), answer(GEN), call(SEL), answer(MODE_F), call(BRAIN), call(MODE_G), answer(MODE_G)],
    "two questions each answered": [...pair(BRAIN), ...pair(MODE_G), ...pair(SEL), ...pair(GEN)],
    "plan verification attached (off)": pair(MODE_REVIEW_OFF),
    "plan verification attached (on) with general": [...pair(MODE_REVIEW_ON), ...pair(GEN)],
    "answer before call": [answer(MODE_F), call(MODE_F)],
  };
}

const selection = (id) => [{
  id,
  fields: [
    { stage: "provider", keys: ["구현 담당 제품을 선택하세요"] },
    { stage: "model", keys: ["선택한 제품의 구현 모델을 선택하세요"] },
  ],
  values: { provider: "Codex", model: "gpt-5" },
}];
const general = { model: "codex/chosen", thinking: "high" };
const none = { selections: [], mode: null, modeRaw: null, planning: null, brainstorm: false, general: {} };

// Captured from the baseline commit 8b9be06 before the pairing was shared.
const expected = {
  "normal pair: selection": { ...none, selections: selection("c1") },
  "normal pair: mode general": { ...none, mode: "general", planning: { label: "일반개발", review: undefined } },
  "normal pair: mode federated": { ...none, mode: "federated", modeRaw: "federated", planning: { label: "연합개발", review: undefined } },
  "normal pair: brainstorm": { ...none, planning: { label: "브레인스토밍", review: undefined }, brainstorm: true },
  "normal pair: general agent": { ...none, general },
  "answer text mismatch": none,
  "tool call not completed": none,
  "errored call": none,
  "body not plain text": none,
  "empty body": none,
  "empty body then real pair": { ...none, mode: "federated", modeRaw: "federated", planning: { label: "연합개발", review: undefined }, general },
  "non-async request_user_input": { ...none, selections: selection("c21"), planning: { label: "일반개발", review: true } },
  "other tool name": none,
  "other item between call and answer": { ...none, mode: "federated", modeRaw: "federated", planning: { label: "연합개발", review: undefined }, general },
  "other user message between call and answer": none,
  "two questions in a row": { ...none, mode: "general", planning: { label: "일반개발", review: undefined }, general },
  "two questions each answered": { selections: selection("c35"), mode: "general", modeRaw: null, planning: { label: "브레인스토밍", review: undefined }, brainstorm: true, general },
  "plan verification attached (off)": { ...none, planning: { label: "연합개발", review: false } },
  "plan verification attached (on) with general": { ...none, planning: { label: "일반개발", review: true }, general },
  "answer before call": none,
};

test("REQ-23.AC-02-T1 five timeline readers keep their baseline outputs", () => {
  const table = cases();
  assert.deepEqual(Object.keys(table), Object.keys(expected));
  for (const [name, items] of Object.entries(table)) {
    const actual = {
      selections: timelineSelections(items),
      mode: timelineMode(items),
      modeRaw: timelineMode(items, false),
      planning: timelinePlanningChoice(items),
      brainstorm: timelineBrainstorm(items),
      general: asyncGeneralAnswers(items),
    };
    assert.deepEqual(actual, expected[name], name);
  }
});

test("REQ-23.AC-02-T1 empty-body pairs never change the four executor readers", () => {
  // An empty body starts with no question text, so skipping it is unobservable.
  const empty = [call(""), answer(""), call(undefined), answer("")];
  for (const items of [empty, [...empty, ...pair(MODE_F)], [...pair(BRAIN), ...empty], [...empty, ...pair(SEL)]]) {
    const filtered = items.filter((item, index) =>
      !(item.type === "tool_call" && !item.detail.text) && !(index > 0 && items[index - 1].type === "tool_call" && !items[index - 1].detail.text));
    assert.deepEqual(timelineSelections(items), timelineSelections(filtered));
    assert.deepEqual(timelineMode(items), timelineMode(filtered));
    assert.deepEqual(timelinePlanningChoice(items), timelinePlanningChoice(filtered));
    assert.equal(timelineBrainstorm(items), timelineBrainstorm(filtered));
  }
  assert.deepEqual(timelineSelections(empty), []);
  assert.equal(timelineMode(empty), null);
  assert.equal(timelinePlanningChoice(empty), null);
  assert.equal(timelineBrainstorm(empty), false);
});

const ASYNC_ONLY = ["request_user_input_async"];
const BOTH = ["request_user_input_async", "request_user_input"];

test("REQ-23.AC-01-T1 answeredQuestions pairs exact answers per tool-name set, in order", async () => {
  // Loaded lazily so the preserve tests above still report when the module is absent.
  const { answeredQuestions } = await import("../server/question-answers.ts");
  seq = 0;
  const items = [
    ...pair(MODE_F, { name: "request_user_input" }), // c1
    call(GEN), assistant("between"), answer(GEN), // c2
    call(SEL, { status: "running" }), answer(SEL), // c3
    call(BRAIN, { error: "boom" }), answer(BRAIN), // c4
    call(MODE_G, { detail: { type: "unknown", text: MODE_G } }), answer(MODE_G), // c5
    call(""), answer(""), // c6
    ...pair(SEL, { name: "ask_user" }), // c7
    call(MODE_REVIEW_OFF), user("not the answer"), answer(MODE_REVIEW_OFF), // c8
    call(BRAIN), call(SEL), answer(SEL), // c9, c10
    ...pair(MODE_REVIEW_ON), // c11
  ];
  assert.deepEqual(answeredQuestions(items, BOTH), [
    { callId: "c1", body: MODE_F },
    { callId: "c2", body: GEN },
    { callId: "c10", body: SEL },
    { callId: "c11", body: MODE_REVIEW_ON },
  ]);
  assert.deepEqual(answeredQuestions(items, ASYNC_ONLY), [
    { callId: "c2", body: GEN },
    { callId: "c10", body: SEL },
    { callId: "c11", body: MODE_REVIEW_ON },
  ]);
  assert.deepEqual(answeredQuestions(items, ["ask_user"]), [{ callId: "c7", body: SEL }]);
  assert.deepEqual(answeredQuestions(items, []), []);
  assert.deepEqual(answeredQuestions([], BOTH), []);
  assert.deepEqual(answeredQuestions([answer(MODE_F), call(MODE_F)], BOTH), []);
});

test("REQ-23.AC-01-T2 only the pairing module and paseo-port spell the answer prefix", async () => {
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server");
  const files = (await readdir(server, { recursive: true })).filter((name) => /\.tsx?$/.test(name)).sort();
  const owners = [];
  for (const name of files)
    if ((await readFile(path.join(server, name), "utf8")).includes("Answers to your questions:")) owners.push(name);
  assert.deepEqual(owners, ["paseo-port.ts", "question-answers.ts"]);
});
