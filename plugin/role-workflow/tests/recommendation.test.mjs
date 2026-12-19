import { test } from "node:test";
import assert from "node:assert/strict";
import { readAdvice, startAdviceInstruction, questionAdvice } from "../shared/recommendation.ts";
import { modePickerCardSchema } from "../shared/timeline-cards.ts";
import { fixture, block } from "./brainstorm-fixture.mjs";

const row = { group: "placement", optionId: "wait", reason: "같은 파일 변경이 겹칩니다." };
const tag = (...items) => `<paseo-advice>${JSON.stringify(items)}</paseo-advice>`;

test("standalone advice only, malformed or ambiguous suggestions do not block the card", () => {
  for (const value of ["", "> " + tag(row), "~~~js\n" + tag(row) + "\n~~~", "```\n" + tag(row) + "\n```",
    tag(row) + "\n" + tag(row), tag(row, row), tag({ ...row, reason: " " }), tag({ ...row, reason: "a".repeat(161) }),
    tag({ ...row, command: "submit" }), "<paseo-advice>{</paseo-advice>"])
    assert.deepEqual(readAdvice(value), []);
  assert.deepEqual(readAdvice(tag(null, row)), [row]);
  assert.deepEqual(modePickerCardSchema.parse({ workflowId: "a" }), { workflowId: "a" });
  assert.match(questionAdvice, /label.*추천.*impact.*추천 이유/);
});

test("advice ignores indented examples and respects fence lengths across CRLF lines", () => {
  for (const marker of ["~~~~", "````"]) {
    const example = ["\t" + marker + "json", marker.slice(1), tag(row)].join("\r\n");
    assert.deepEqual(readAdvice(example), []);
    const actual = { ...row, optionId: "worktree" };
    assert.deepEqual(readAdvice([example, marker + marker[0], tag(actual), ""].join("\r\n")), [actual]);
  }
  assert.deepEqual(readAdvice("```inline```\n" + tag(row)), [row]);
});

for (const contract of [11, 12]) {
  test(`contract ${contract} planner advice reaches the start card once without selecting anything`, async t => {
    const f = await fixture(t, { contract, mode: "undecided" });
    const instruction = startAdviceInstruction(contract);
    assert.match(instruction, contract === 11 ? /start-mode=simple/ : /start-method=solo/);
    assert.match(instruction, /위험도로 추천하거나 자동 설정하지 않는다/);
    const text = ["작업 요약", tag(row), "제목: 작업", block("note")].join("\n");
    await f.engine.ended("A", "one", text, null, "goal", false, tag({ ...row, optionId: "worktree" }));
    await f.settle();
    assert.deepEqual(f.modeCards, [["A", f.id, [row]]]);
    assert.equal((await f.state()).mode, "undecided");
    assert.equal(f.sent.length, 0);
    await f.restart();
    await f.say("next");
    assert.equal(f.modeCards.length, 1);
  });
}
