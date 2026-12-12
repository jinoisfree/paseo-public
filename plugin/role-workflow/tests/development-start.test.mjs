import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { choice, fixture } from "./brainstorm-fixture.mjs";

import { answerMain } from "./follow-up-fixture.mjs";

const simple = {
  scope: "요청 범위를 확인한다", mode: "simple", location: "current", workerChoice: null,
  branchDefault: null, reviewChoice: null, placement: "wait", requestId: "request-1",
};
const separate = { ...simple, mode: "single", location: "separate", workerChoice: choice };
const branches = ["A", "B"].map(id => ({
  id, title: id, files: [`src/${id}`], dependsOn: [], difficulty: "보통",
}));
const fresh = t => fixture(t, { contract: 11, mode: "undecided" });

test("T01/T06 simple development sends the scope to the current planner once across concurrent submissions and restart", async t => {
  const f = await fresh(t);
  assert.equal(f.sent.length, 0);
  const submissions = await Promise.all([1, 2].map(() => f.engine.startDevelopment(f.id, simple)));
  for (const reply of submissions) assert.equal(reply.ok, true, reply.detail);
  assert.deepEqual(f.created, []);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, "A");
  assert.ok(f.sent[0].prompt.includes(simple.scope));
  await f.restart();
  assert.deepEqual((await f.live()).startSelection, simple);
  const replay = await f.engine.startDevelopment(f.id, simple);
  assert.equal(replay.ok, true, replay.detail);
  assert.equal((await f.engine.startDevelopment(f.id, { ...simple, scope: "다른 범위" })).ok, false);
  assert.equal(f.sent.length, 1);
});

test("T01 missing and old contract records keep their prior mode and reject the new start", async t => {
  for (const contract of [undefined, 10]) {
    const f = await fixture(t, { contract: 10, mode: "undecided" });
    if (contract === undefined) {
      const db = structuredClone(await f.engine.db());
      delete db.workflows[0].contract;
      await f.restart(db);
    }
    assert.equal((await f.engine.startDevelopment(f.id, simple)).ok, false);
    assert.equal((await f.live()).mode, "undecided");
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.created, []);
  }
});

for (const [name, input] of [
  ["missing model", { ...separate, workerChoice: { ...choice, model: "missing" } }],
  ["unavailable reasoning", { ...separate, workerChoice: { ...choice, thinking: "invalid" } }],
  ["different product for current planner", { ...separate, location: "current" }],
  ["missing branch model", { ...separate, mode: "parallel", branchDefault: { ...choice, model: "missing" } }],
]) test(`T03 ${name} cannot reserve or dispatch`, async t => {
  const f = await fresh(t);
  assert.equal((await f.engine.startDevelopment(f.id, input)).ok, false);
  assert.equal((await f.live()).startSelection, undefined);
  assert.equal((await f.live()).implementationReserved, false);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.created, []);
});

test("T02/T03/T04 separate parallel start applies the selected default to later branches and creates one executor", async t => {
  const f = await fresh(t);
  const branch = { provider: "codex", model: "branch-model", thinking: "high" };
  const models = f.port.models;
  f.port.models = async (...args) => [...await models(...args), {
    id: branch.model, label: "Branch", thinkingOptions: [{ id: "high", label: "High" }],
  }];
  const scope = { ...separate, mode: "parallel", branchDefault: branch };
  const started = await f.engine.startDevelopment(f.id, scope);
  assert.equal(started.ok, true, started.detail);
  assert.deepEqual(f.created, [], "implementation started before the planner responded");
  await f.say("", "plan", { branches });
  const state = await f.live();
  assert.deepEqual(f.created.map(item => item.role), ["execute"]);
  for (const id of ["A", "B"]) {
    assert.equal(state.subagents.choices[id].model, branch.model);
    assert.equal(state.subagents.choices[id].thinking, "high");
  }
  assert.equal(f.sent.filter(row => row.id === state.execute.id).length, 1);
  assert.equal((await f.engine.startDevelopment(f.id, scope)).ok, true);
  assert.deepEqual(f.created.map(item => item.role), ["execute"]);
});

test("T03 catalog loss after separate reservation stops execution without a replacement", async t => {
  const f = await fresh(t);
  const accepted = await f.engine.startDevelopment(f.id, separate);
  assert.equal(accepted.ok, true, accepted.detail);
  f.port.models = async () => [];
  await f.say("", "plan");
  assert.deepEqual(f.created, []);
  const w = await f.live();
  assert.equal(w.execute, null);
  assert.deepEqual(w.startSelection.workerChoice, choice);
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /모델/);
});

test("T04 a reserved execution begins only after a corrected plan passes the reviewer", async t => {
  const f = await fresh(t);
  f.port.reviewerModes = async () => ({ enabled: true, modes: ["auto", "full-access"] });
  const selected = await f.engine.startDevelopment(f.id, { ...separate, reviewChoice: choice });
  assert.equal(selected.ok, true, selected.detail);
  await answerMain(f, "plan", "plan");
  assert.deepEqual(f.created.map(item => item.role), ["reviewer"]);
  const firstHash = (await f.live()).heldApproval.decisionHash;
  await answerMain(f, "reviewer", "result", { planReview: {
    planHash: firstHash, verdict: "BLOCKED", findings: [{ id: "F1", severity: "차단", text: "오류", evidence: "문서" }],
  } });
  assert.deepEqual(f.created.map(item => item.role), ["reviewer"]);
  await answerMain(f, "plan", "plan", { summary: "고친 계획", next: "고친 계획대로 구현" });
  const secondHash = (await f.live()).heldApproval.decisionHash;
  assert.notEqual(secondHash, firstHash);
  assert.deepEqual(f.created.map(item => item.role), ["reviewer"]);
  await answerMain(f, "reviewer", "result", { planReview: { planHash: secondHash, verdict: "APPROVED", findings: [] } });
  await answerMain(f, "plan", "note");
  assert.deepEqual(f.created.map(item => item.role), ["reviewer", "execute"]);
});

test("T01 ending brainstorming preserves the discussion and reopening only starts after an explicit choice", async t => {
  for (const contract of [10, 11]) {
    const f = await fixture(t, { contract, mode: "undecided" });
    assert.equal((await f.engine.selectMode(f.id, "brainstorm")).ok, true);
    const messages = f.sent.length;
    await f.say("개발 안 함");
    await f.restart();
    const ended = await f.live();
    assert.equal(ended.brainstorm, true);
    assert.equal(ended.status, "active");
    assert.equal(ended.mode, "undecided");
    assert.equal(ended.detail, "개발하지 않고 논의로 마쳤습니다.");
    await f.say("기존 논의의 내용을 알려줘");
    assert.equal(f.sent.length, messages);
    assert.deepEqual(f.created, []);
    if (contract === 10) {
      await f.say("연합개발");
    } else {
      await f.say("연합개발");
      assert.equal((await f.live()).mode, "undecided");
      const started = await f.engine.startDevelopment(f.id, separate);
      assert.equal(started.ok, true, started.detail);
    }
    assert.equal((await f.live()).mode, "federated");
    assert.equal((await f.live()).brainstorm, false);
    assert.deepEqual(f.created, []);
  }
});

for (const stage of ["queued", "sending"]) test(`T06 restoring a simple start at ${stage} submits one delivery ID`, async t => {
  const f = await fresh(t);
  let snapshot;
  const save = f.engine.store.write.bind(f.engine.store);
  f.engine.store.write = async db => {
    await save(db);
    const guard = db.workflows.find(w => w.id === f.id);
    const hash = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(guard.detail)?.[1];
    if (!hash || snapshot) return;
    const file = path.join(f.dir, "development-start", f.id, hash + ".json");
    const bytes = await readFile(file);
    const checkpoint = JSON.parse(bytes);
    if (checkpoint.startSelection.requestId === simple.requestId && checkpoint.pending?.stage === stage)
      snapshot = { db: structuredClone(db), file, bytes };
  };
  assert.equal((await f.engine.startDevelopment(f.id, simple)).ok, true);
  const original = f.sent[0];
  assert.ok(snapshot, stage);
  if (stage === "queued") {
    // Death before transport. The fake transport has observed no request yet.
    f.sent.length = 0;
    f.histories.clear();
    f.agents.get("A").status = "idle";
  }
  await writeFile(snapshot.file, snapshot.bytes);
  await f.restart(snapshot.db);
  await f.engine.tick();
  await f.engine.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].messageId, original.messageId);
  assert.deepEqual(f.created, []);
  assert.deepEqual((await f.live()).startSelection, simple);
});

test("mentioning future push approval in an initial conversation never opens approval", async t => {
  const f = await fresh(t);
  const text = "시작 화면에서 선택한 뒤 구현하고 푸시 승인 대기 상태에서 멈춥니다.";
  f.histories.set("A", { text, key: "initial", failed: null, messageIds: [] });
  await f.engine.ended("A", "initial", text, null, "구현해 주세요");
  await f.settle();
  assert.equal((await f.live()).pushApprovalPending, false);
  // A task loaded from an earlier candidate may already have the stale flag.
  (await f.live()).pushApprovalPending = true;
  assert.equal((await f.engine.startDevelopment(f.id, separate)).ok, true);
  assert.equal((await f.live()).pushApprovalPending, false);
  assert.deepEqual((await f.live()).pushTargets, []);
});
