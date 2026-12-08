import assert from "node:assert/strict";
import test from "node:test";
import { parallelPlanSchema } from "../shared/parallel-plan.ts";

import { block, fixture } from "./brainstorm-fixture.mjs";
import { parseDecision } from "../shared/decision.ts";
import { decisionHash } from "../shared/plan-approval.ts";

function plan(ids = ["A", "B"]) {
  return {
    branches: ids.map(id => ({ id, title: id, difficulty: "보통", files: [id + ".ts"], dependsOn: [] })),
    recommendedBranches: 2,
    requiredChecks: [{ id: "unit", command: "npm test" }],
  };
}

test("AT-03 parallel plan accepts a single predecessor and the branch ID INT", () => {
  const input = plan(["INT", "B"]);
  input.branches[1].dependsOn = ["INT"];
  assert.deepEqual(parallelPlanSchema.parse(input), input);
});

const invalidPlans = {
  missing: input => delete input.branches,
  overlap: input => input.branches[1].files.push("A.ts"),
  one: input => input.branches.pop(),
  seven: input => Object.assign(input, plan("ABCDEFG".split(""))),
  unknown: input => input.branches[0].dependsOn.push("C"),
  self: input => input.branches[0].dependsOn.push("A"),
  cycle: input => { input.branches[0].dependsOn.push("B"); input.branches[1].dependsOn.push("A"); },
  multiple: input => input.branches[0].dependsOn.push("B", "C"),
  checks: input => delete input.requiredChecks,
  ...Object.fromEntries(["int", "b-A", "ABCDEFGHI", "1A"].map(id => [id, input => { input.branches[0].id = id; }])),
};
for (const [name, mutate] of Object.entries(invalidPlans)) {
  test("AT-03 parallel plan rejects " + name, () => {
    const input = plan();
    mutate(input);
    assert.equal(parallelPlanSchema.safeParse(input).success, false);
  });
}

for (const [name, mutate] of Object.entries(invalidPlans)) {
  test("AT-03 one repair then input for " + name, async t => {
    const f = await fixture(t, { contract: 8 });
    (await f.live()).parallel = { enabled: true, planVersion: null, plan: null };
    const invalid = plan();
    mutate(invalid);
    await f.say("계획", "plan", invalid);
    assert.equal(f.sent.length, 1);
    assert.equal((await f.live()).repairs, 1);
    await f.say("", "plan", invalid);
    assert.equal((await f.live()).status, "needs_input");
    assert.equal(f.sent.length, 1);
    assert.equal(f.created.length, 0);
  });
}

test("only parallel decisions allow branch and mergeFrom", () => {
  const text = block("plan", {branch:"B", mergeFrom:["int","A"]});
  assert.throws(() => parseDecision(text));
  assert.deepEqual(parseDecision(text,true).mergeFrom, ["int","A"]);
});

test("AT-03 valid plan stores its canonical version without starting an executor", async t => {
  const f = await fixture(t, { contract: 8 });
  (await f.live()).parallel = { enabled: true, planVersion: null, plan: null };
  await f.say("계획", "plan", plan());
  assert.equal((await f.live()).parallel.planVersion, decisionHash(parseDecision(block("plan", plan()), true)));
  assert.equal(f.created.length, 0);
});

test("branch file ownership respects directory boundaries in both orders", () => {
  for (const [first, second, valid] of [
    ["server", "server/engine.ts", false],
    ["server/engine.ts", "server", false],
    ["server/a.ts", "server/ab.ts", true],
  ]) {
    const input = plan();
    input.branches[0].files = [first];
    input.branches[1].files = [second];
    assert.equal(parallelPlanSchema.safeParse(input).success, valid);
  }
});
