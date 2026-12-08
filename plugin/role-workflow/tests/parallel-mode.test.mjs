import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./brainstorm-fixture.mjs";
import { composeCurrentPrompt } from "../server/roles.ts";

test("AT-01 contract 8 prompt specifies the choices for each planning stage", () => {
  const prompt = contract => composeCurrentPrompt("codex", "", "undecided", null, "", "", contract);
  assert.match(prompt(8), /선택지는 정확히 브레인스토밍, 일반개발, 연합개발, 병렬개발이다/);
  assert.match(prompt(8), /선택지는 정확히 단일개발, 병렬개발, 개발 안 함이다/);
  assert.match(prompt(8), /일반개발, 연합개발만 제시/);
  assert.match(prompt(8), /계획 검증을 켤까요\?/);
  assert.doesNotMatch(prompt(7), /병렬개발|paseo-work-mode-v5/);
});

for (const [label, mode] of [["브레인스토밍","undecided"],["일반개발","general"],["연합개발","federated"],["병렬개발","federated"]]) {
  test("AT-02 initial chat choice " + label, async t => {
    const f = await fixture(t, {contract:8, mode:"undecided"});
    await f.say(label);
    const w = await f.live();
    assert.equal(w.mode, mode);
    assert.equal(!!w.parallel?.enabled, label === "병렬개발");
    assert.equal(w.brainstorm, label === "브레인스토밍");
  });
}

for (const after of ["일반개발","연합개발","병렬개발","개발 안 함"]) {
  test("AT-02 brainstorm planning choice followed by " + after, async t => {
    const f = await fixture(t, {contract:8, mode:"undecided"});
    await f.say("브레인스토밍");
    const label = ["일반개발","연합개발"].includes(after) ? "단일개발" : after;
    const question = (question,header,labels)=>({question,header,options:labels.map(label=>({label}))});
    await f.engine.permission("A",{id:"q",kind:"question",input:{questions:[
      question("진행 방식을 선택하세요","방식",["단일개발","병렬개발","개발 안 함"]),
      question("계획 검증을 켤까요?","계획검증",["켜기","끄기"]),
    ]}});
    await f.engine.permissionResolved("A","q",{behavior:"allow",updatedInput:{answers:{방식:label,계획검증:"켜기"}}});
    if (label === "단일개발") {
      await f.say("계획","plan");
      assert.equal((await f.live()).singlePlan.stage,"planning");
      await f.say(after);
    }
    const w = await f.live();
    assert.equal(w.mode, after === "개발 안 함" ? "undecided" : after === "일반개발" ? "general" : "federated");
    if (w.mode === "federated") assert.equal(w.reviewSelection.enabled,true);
    assert.equal(!!w.parallel, after === "병렬개발");
  });
}

test("unanswered review survives single planning and federation", async t => {
  const f = await fixture(t, {contract:8, mode:"undecided"});
  await f.say("브레인스토밍");
  await f.say("단일개발");
  assert.equal((await f.live()).singlePlan.review, null);
  await f.restart();
  await f.say("연합개발");
  assert.equal((await f.live()).reviewSelection.enabled, null);
});
