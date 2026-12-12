import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fixedBranchChoice } from "../server/engine.ts";
import { CROSS_PLAN, PARALLEL_PLAN, SOLO_START } from "../server/start-instructions.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

// Contract 12 start (design-stage2 B-3·B-4·C-1, U1·U7): what beginDevelopment leaves right after a submission.
// The flow after the first instruction (plan, start, results) belongs to the parallel and cross branches.
const claude = { provider: "claude", model: "builder", thinking: "high" };
const codex = { provider: "codex", model: "builder", thinking: "high" };
const scope = "요청 범위를 구현한다";
const choice = (extra = {}) => ({ version: 12, method: "solo", build: null, model: null, review: null, placement: "wait",
  scope, requestId: "request-1", ...extra });
const solo = choice();
const parallel = choice({ method: "parallel", model: claude });
const crossSingle = choice({ method: "cross", build: "single", model: codex, placement: "worktree" });
const crossParallel = choice({ method: "cross", build: "parallel", model: codex, placement: "wait" });
const fresh = async t => {
  const f = await fixture(t, { contract: 12, mode: "undecided" });
  f.port.reviewerModes = async () => ({ enabled: true, modes: ["auto", "full-access"] });
  return f;
};
const untouched = async (f, contract = 12) => {
  const w = await f.live();
  assert.equal(w.mode, "undecided");
  assert.equal(w.startChoice, undefined);
  assert.equal(w.pending, null);
  assert.equal(w.implementationReserved, false);
  assert.equal(w.contract, contract);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.created, []);
};

test("S1 단독개발 becomes general development and sends SOLO_START to the conversation", async t => {
  const f = await fresh(t);
  const reply = await f.engine.beginDevelopment(f.id, solo);
  assert.equal(reply.ok, true, reply.detail);
  const w = await f.live();
  assert.equal(w.mode, "general");
  assert.deepEqual(w.startChoice, solo);
  assert.equal(w.goal, scope);
  assert.equal(w.status, "active");
  assert.equal(w.implementationReserved, false);
  assert.equal(w.delegatedExecution, undefined);
  assert.equal(w.execute, null);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, "A");
  assert.ok(f.sent[0].prompt.includes(SOLO_START(scope)), f.sent[0].prompt);
  assert.deepEqual(f.created, []);
});

test("S1 병렬개발 reserves the sub-agent model and review choice and sends PARALLEL_PLAN to the planner", async t => {
  const f = await fresh(t);
  const submitted = { ...parallel, review: codex };
  const reply = await f.engine.beginDevelopment(f.id, submitted);
  assert.equal(reply.ok, true, reply.detail);
  const w = await f.live();
  assert.equal(w.mode, "federated");
  assert.deepEqual(w.startChoice, submitted);
  assert.equal(w.execute, null);
  assert.equal(w.delegatedExecution, undefined);
  assert.equal(w.implementationReserved, true);
  assert.equal(w.reservedPlacement, "wait", "U1: one-conversation methods start once an earlier writer finishes");
  assert.equal(w.subagents.enabled, true);
  assert.equal(w.subagents.plan, null);
  assert.deepEqual([w.selectionDraft.stage, w.selectionDraft.provider, w.selectionDraft.model, w.selectionDraft.thinking],
    ["ready", "claude", "builder", "high"]);
  assert.deepEqual([w.reviewSelection.enabled, w.reviewSelection.stage, w.reviewSelection.provider, w.reviewSelection.model],
    [true, "ready", "codex", "builder"]);
  assert.equal(w.pending.role, "plan");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, "A");
  assert.ok(f.sent[0].prompt.includes(PARALLEL_PLAN(scope)), f.sent[0].prompt);
  assert.deepEqual(f.created, []);
});

test("S1 교차개발 reserves the implementer and placement and sends CROSS_PLAN to the planner", async t => {
  for (const [submitted, branches] of [[crossSingle, false], [crossParallel, true]]) {
    const f = await fresh(t);
    const reply = await f.engine.beginDevelopment(f.id, submitted);
    assert.equal(reply.ok, true, reply.detail);
    const w = await f.live();
    assert.equal(w.mode, "federated");
    assert.deepEqual(w.startChoice, submitted);
    assert.equal(w.execute, null);
    assert.equal(w.delegatedExecution, undefined);
    assert.equal(w.implementationReserved, true);
    assert.equal(w.reservedPlacement, submitted.placement);
    assert.equal(w.reviewSelection.enabled, false);
    assert.deepEqual([w.selectionDraft.stage, w.selectionDraft.provider, w.selectionDraft.model], ["ready", "codex", "builder"]);
    assert.equal(!!w.subagents?.enabled, branches);
    // 병렬모델구현: every branch is fixed to the implementer's model and reasoning.
    if (branches) assert.deepEqual(fixedBranchChoice(w),{ model: "builder", thinking: "high" });
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].id, "A");
    assert.ok(f.sent[0].prompt.includes(CROSS_PLAN(submitted.build, scope)), f.sent[0].prompt);
    assert.deepEqual(f.created, [], "the implementer is created only after the plan");
  }
});

test("S3 a second submission never starts twice: the same request is acknowledged, another is refused", async t => {
  const f = await fresh(t);
  assert.equal((await f.engine.beginDevelopment(f.id, parallel)).ok, true);
  const same = await f.engine.beginDevelopment(f.id, parallel);
  assert.equal(same.ok, true, same.detail);
  assert.match(same.detail, /이미 접수/);
  for (const other of [solo, crossSingle, { ...parallel, scope: "다른 범위" }]) {
    const reply = await f.engine.beginDevelopment(f.id, other);
    assert.equal(reply.ok, false);
    assert.match(reply.detail, /이미 접수/);
  }
  assert.deepEqual((await f.live()).startChoice, parallel);
  assert.equal(f.sent.length, 1);
});

test("S3 concurrent submissions in the same tick start once", async t => {
  const f = await fresh(t);
  const same = await Promise.all([1, 2].map(() => f.engine.beginDevelopment(f.id, solo)));
  for (const reply of same) assert.equal(reply.ok, true, reply.detail);
  assert.equal(f.sent.length, 1);
  const g = await fresh(t);
  const mixed = await Promise.all([g.engine.beginDevelopment(g.id, crossSingle), g.engine.beginDevelopment(g.id, solo)]);
  assert.deepEqual(mixed.map(reply => reply.ok), [true, false]);
  assert.deepEqual((await g.live()).startChoice, crossSingle);
  assert.equal(g.sent.length, 1);
});

test("S3 a model or reasoning outside the catalog is refused with its reason and the task can be submitted again", async t => {
  for (const bad of [
    { ...crossSingle, model: { ...codex, model: "missing" } },
    { ...crossSingle, model: { ...codex, thinking: "invalid" } },
    { ...parallel, model: { ...claude, model: "missing" } },
    { ...parallel, review: { ...codex, model: "missing" } },
  ]) {
    const f = await fresh(t);
    const refused = await f.engine.beginDevelopment(f.id, bad);
    assert.equal(refused.ok, false);
    assert.match(refused.detail, /모델|추론/);
    await untouched(f);
    const accepted = await f.engine.beginDevelopment(f.id, { ...bad, model: bad.method === "parallel" ? claude : codex, review: null });
    assert.equal(accepted.ok, true, accepted.detail);
    assert.equal(f.sent.length, 1);
  }
});

test("S3 schema and product refusals leave the task undecided", async t => {
  const f = await fresh(t);
  for (const [input, reason] of [
    [{ ...solo, review: codex }, /단독개발/],
    [{ ...parallel, model: codex }, /같은 제품/],
    [{ ...crossSingle, build: null }, /교차개발/],
    [{ ...parallel, placement: "worktree" }, /앞 작업이 끝나면/],
  ]) {
    const reply = await f.engine.beginDevelopment(f.id, input);
    assert.equal(reply.ok, false);
    assert.match(reply.detail, reason);
  }
  await untouched(f);
});

test("S3 contract 11 and 10 tasks refuse the contract 12 start, and a contract 12 task refuses the contract 11 start", async t => {
  for (const contract of [11, 10]) {
    const f = await fixture(t, { contract, mode: "undecided" });
    const reply = await f.engine.beginDevelopment(f.id, solo);
    assert.equal(reply.ok, false);
    assert.match(reply.detail, /사용할 수 없습니다/);
    await untouched(f, contract);
  }
  const f = await fresh(t);
  const legacy = { scope, mode: "simple", location: "current", workerChoice: null, branchDefault: null, reviewChoice: null,
    placement: "wait", requestId: "r" };
  assert.equal((await f.engine.startDevelopment(f.id, legacy)).ok, false);
  await untouched(f);
});

test("S3 a failed save rolls the submission back and a later submission starts", async t => {
  const f = await fresh(t);
  const write = f.engine.store.write;
  f.engine.store.write = async () => { throw new Error("disk full"); };
  const failed = await f.engine.beginDevelopment(f.id, crossParallel);
  f.engine.store.write = write;
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /저장하지 못했습니다/);
  const w = await f.live();
  assert.equal(w.mode, "undecided");
  assert.equal(w.startChoice, undefined);
  assert.equal(w.pending, null);
  assert.equal(w.subagents ?? null, null);
  assert.equal(w.implementationReserved, false);
  assert.deepEqual(f.sent, []);
  assert.equal((await f.engine.beginDevelopment(f.id, crossParallel)).ok, true);
  assert.equal(f.sent.length, 1);
});

test("B-4 the start choice survives a restart through the checkpoint and guard row", async t => {
  for (const submitted of [solo, { ...parallel, review: codex }, crossParallel]) {
    const f = await fresh(t);
    assert.equal((await f.engine.beginDevelopment(f.id, submitted)).ok, true);
    const before = structuredClone(await f.live());
    const stored = JSON.parse(await readFile(f.file, "utf8")).workflows[0];
    assert.equal(Object.hasOwn(stored, "startChoice"), false, "the guard row carries no contract 12 choice");
    await f.restart();
    const after = await f.live();
    assert.equal(after.plan.id, "A");
    assert.deepEqual(after.startChoice, submitted);
    assert.equal(after.mode, before.mode);
    assert.deepEqual(after.reviewSelection, before.reviewSelection);
    assert.deepEqual(after.selectionDraft, before.selectionDraft);
    assert.equal(after.implementationReserved, before.implementationReserved);
    assert.equal((await f.engine.list()).workflows[0].startChoice.method, submitted.method);
    assert.equal((await f.engine.beginDevelopment(f.id, submitted)).ok, true);
    assert.equal(f.sent.length, 1);
  }
});

test("C-1 a brainstorming task starts development from the screen like contract 11", async t => {
  const f = await fresh(t);
  assert.equal((await f.engine.selectMode(f.id, "brainstorm")).ok, true);
  assert.equal((await f.live()).brainstorm, true);
  await f.say("개발 안 함");
  assert.equal((await f.live()).mode, "undecided");
  const messages = f.sent.length;
  const reply = await f.engine.beginDevelopment(f.id, crossSingle);
  assert.equal(reply.ok, true, reply.detail);
  const w = await f.live();
  assert.equal(w.brainstorm, false);
  assert.equal(w.mode, "federated");
  assert.equal(f.sent.length, messages + 1);
  assert.ok(f.sent.at(-1).prompt.includes(CROSS_PLAN("single", scope)));
});

/** Starts with review on, lowers the round limit to one and blocks the first plan so the review stops at its limit. */
async function atReviewLimit(t, contract = 12) {
  const f = contract === 12 ? await fresh(t) : await fixture(t, { contract, mode: "undecided" });
  f.port.reviewerModes = async () => ({ enabled: true, modes: ["auto", "full-access"] });
  const started = contract === 12
    ? await f.engine.beginDevelopment(f.id, { ...crossSingle, review: codex })
    : await f.engine.startDevelopment(f.id, { scope, mode: "single", location: "separate", workerChoice: codex, branchDefault: null,
      reviewChoice: codex, placement: "wait", requestId: "r" });
  assert.equal(started.ok, true, started.detail);
  (await f.live()).planReview.maxRounds = 1;
  await answerMain(f, "plan", "plan");
  const hash = (await f.live()).heldApproval.decisionHash;
  await answerMain(f, "reviewer", "result", { planReview: { planHash: hash, verdict: "BLOCKED",
    findings: [{ id: "F1", severity: "차단", text: "오류", evidence: "문서" }] } });
  await answerMain(f, "plan", "plan", { summary: "고친 계획", next: "고친 계획대로 구현" });
  const w = await f.live();
  assert.equal(w.planReview.stage, "limit");
  assert.equal(w.status, "needs_input");
  assert.equal(f.created.filter(row => row.role === "execute").length, 0);
  return f;
}

test("V1/U7 contract 12 at the review limit continues without verification", async t => {
  const f = await atReviewLimit(t);
  const hold = (await f.live()).heldApproval.id;
  assert.equal((await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: hold + 1 })).ok, false);
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: hold });
  assert.equal(reply.ok, true, reply.detail);
  const w = await f.live();
  assert.equal(w.planReview.outcome, "unverified_approved");
  assert.equal(w.approvedHold, hold);
  assert.equal(w.implementationReserved, false);
  assert.equal(w.selection.stage, "ready");
  assert.equal(f.created.filter(row => row.role === "execute").length, 1, "the reserved implementer starts");
});

test("V1/U7 contract 12 continues without verification only at the limit", async t => {
  const f = await fresh(t);
  assert.equal((await f.engine.beginDevelopment(f.id, { ...crossSingle, review: codex })).ok, true);
  await answerMain(f, "plan", "plan");
  const w = await f.live();
  assert.equal(w.planReview.stage, "reviewing");
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, false);
  assert.equal((await f.live()).planReview.stage, "reviewing");
});

test("V1/U7 contract 12 at the review limit can ask for one more review", async t => {
  const f = await atReviewLimit(t);
  const reviews = f.sent.filter(row => row.id === (f.created.find(c => c.role === "reviewer")?.m.id)).length;
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, extra: true, holdId: (await f.live()).heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  const w = await f.live();
  assert.equal(w.planReview.round, 2);
  assert.equal(w.planReview.maxRounds, 2);
  assert.equal(w.planReview.stage, "reviewing");
  assert.equal(f.sent.filter(row => row.id === w.reviewer.id).length, reviews + 1);
  assert.equal(f.created.filter(row => row.role === "execute").length, 0);
});

test("V1/U7 contract 11 keeps refusing an unverified continuation from the review choice", async t => {
  const f = await atReviewLimit(t, 11);
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: (await f.live()).heldApproval.id });
  assert.equal(reply.ok, false);
  assert.match(reply.detail, /최초 시작에서 선택한 검증 담당/);
  assert.equal((await f.live()).planReview.stage, "limit");
  assert.equal(f.created.filter(row => row.role === "execute").length, 0);
});
