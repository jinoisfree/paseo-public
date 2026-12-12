// design-stage3 B (F-1 R1·R4~R8·R10): in contract 12 병렬개발·교차개발 the first plan review never stops development by
// itself. An unusable reviewer is replaced once and then the plan continues unverified with a record; a review that cannot
// be settled stops at the three choices; the user may skip the review at any stage before the start. The RM branch wires
// `ReviewerUnavailable` from member preparation and delivery, so those situations call `recoverReviewer` directly here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { BLOCKED_NOTE_REASK, HALT_TEXT, PLAN_HASH_REPAIR } from "../shared/plan-review.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain, received } from "./follow-up-fixture.mjs";

const START = "[병렬개발 · 시작 지시]";
const claude = { provider: "claude", model: "builder", thinking: "high" };
const codex = { provider: "codex", model: "builder", thinking: "high" };
const scope = "요청 범위를 구현한다";
const startChoice = method => ({ version: 12, method, build: method === "cross" ? "single" : null,
  model: method === "cross" ? codex : claude, review: codex, placement: "wait", scope, requestId: `request-${method}` });
const branches = n => Array.from({ length: n }, (_, i) => ({ id: `B${i}`, title: `갈래 ${i}`, files: [`B${i}.txt`], dependsOn: [], difficulty: "보통" }));
const modes = provider => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
const blocked = hash => ({ planReview: { planHash: hash, verdict: "BLOCKED", findings: [{ id: "F1", severity: "차단", text: "수락 시험 누락", evidence: "design.md" }] } });
const approved = hash => ({ planReview: { planHash: hash, verdict: "APPROVED", findings: [] } });

/** A contract 12 task in a Git folder, started from the screen with the plan review on. */
async function task(t, method = "parallel", { contract = 12 } = {}) {
  const f = await fixture(t, { mode: "undecided", contract, probe: createRepoProbe() });
  const git = (...args) => execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!*.txt\n");
  git("commit", "-qm", "Initial", "--allow-empty");
  f.port.reviewerModes = async provider => modes(provider);
  for (const name of ["observeDelegatedChildren", "currentDelegationAvailable", "delegatedWritersSettled"])
    f.port[name] = async () => ({ kind: "unavailable", reason: "fixture" });
  const reply = await f.engine.beginDevelopment(f.id, startChoice(method));
  assert.equal(reply.ok, true, reply.detail);
  await f.settle();
  return f;
}
const submitPlan = (f, method, extra = {}) => answerMain(f, "plan", "plan", { ...(method === "parallel" ? { branches: branches(2) } : {}), ...extra });
/** Plan submitted; the reviewer has the first round. */
async function reviewing(t, method = "parallel") {
  const f = await task(t, method);
  await submitPlan(f, method);
  const w = await f.live();
  assert.equal(w.planReview.stage, "reviewing", w.detail);
  assert.equal(w.pending?.role, "reviewer");
  return f;
}
const reviewers = f => f.created.filter(row => row.role === "reviewer");
const reviewerMessages = (f, w) => received(f, w.reviewer.id);
/** Runs a gate entry the way an engine path would: under the lock, then saved and advanced. */
async function gate(f, run) {
  await f.engine.serial(async () => {
    const w = (await f.engine.db()).workflows[0];
    await run(f.engine.planReviewGate, w);
    await f.engine.save();
    if (w.status === "active") await f.engine.advance(w);
  });
  await f.settle();
}
/** A turn whose text carries no readable state block. */
async function answerRaw(f, role, text) {
  const w = await f.live(), agent = w[role];
  f.agents.get(agent.id).status = "idle";
  const key = `raw-${f.sent.length}-${Math.random()}`, messageId = w.pending?.id;
  f.histories.set(agent.id, { text, key, failed: null, messageIds: messageId ? [messageId] : [] });
  await f.engine.ended(agent.id, key, text, null, "", false, "", false, messageId ? [messageId] : []);
  await f.settle();
}
/** The held plan went to implementation without a pass, with a record and without saying it passed. */
async function startedUnverified(f, method, reason) {
  const w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.planReview.stage, "done");
  assert.equal(w.planReview.outcome, "unverified_approved");
  if (method === "parallel") {
    assert.equal(f.sent.at(-1).id, "A");
    assert.ok(f.sent.at(-1).prompt.includes(START), "the start instruction goes to the same conversation");
    assert.equal(w.execute, null);
  } else {
    assert.ok(w.execute?.workspaceId, w.detail);
    assert.equal(received(f, w.execute.id).length, 1, "the implementation conversation got its instruction");
  }
  assert.equal(w.reviewGaps?.length, 1, JSON.stringify(w.reviewGaps));
  assert.equal(w.reviewGaps[0].kind, "plan");
  assert.ok(w.reviewGaps[0].text.startsWith("첫 계획 검증 없음: "), w.reviewGaps[0].text);
  if (reason) assert.ok(w.reviewGaps[0].text.includes(reason), w.reviewGaps[0].text);
  assert.ok(!w.detail.includes("계획 검증 통과"), w.detail);
  const view = (await f.engine.list()).workflows.find(row => row.id === w.id);
  assert.deepEqual(view.reviewGaps, w.reviewGaps.map(gap => gap.text));
  return w;
}
/** The review stopped at the three choices with the given reason. */
async function halted(f, kind) {
  const w = await f.live();
  assert.equal(w.planReview.stage, "limit", w.detail);
  assert.equal(w.planReview.halt, kind);
  assert.equal(w.status, "needs_input");
  assert.equal(w.asker, "plan");
  assert.equal(w.pending, null);
  assert.equal(w.inbox?.key, w.heldApproval.inboxKey, "the held plan waits for the choice");
  assert.match(w.detail, /계획 검증을 확정하지 못했습니다: .*'검증 없이 계속', '검증 1회 더', '새 검증 대화로 다시'/);
  return w;
}

for (const method of ["parallel", "cross"]) {
  test(`R1 ${method}: a reviewer whose read-only mode is gone is replaced once, then the plan starts unverified with no input`, async t => {
    const f = await task(t, method);
    f.port.reviewerModes = async provider => provider === "codex" ? { enabled: true, modes: ["full-access"] } : modes(provider);
    await submitPlan(f, method);
    const w = await startedUnverified(f, method, "검증 담당을 쓸 수 없어 검증 없이 계속합니다");
    assert.deepEqual(reviewers(f), [], "validation fails before any reviewer conversation is created");
    assert.equal(w.planReview.regenerated, true);
    assert.equal(w.planReview.skipped, true);
    if (method === "cross") assert.match(w.detail, /계획 검증 없이 — 예약한 구현 담당으로 구현을 시작합니다/);
  });

  test(`R1 ${method}: an unusable reviewer conversation is recreated for the same round; a second failure continues unverified`, async t => {
    const f = await reviewing(t, method);
    let w = await f.live();
    const old = w.reviewer, hash = w.heldApproval.decisionHash;
    assert.equal(reviewerMessages(f, w).length, 1);
    await gate(f, (g, x) => g.recoverReviewer(x, "다음 담당 대화를 사용할 수 없습니다."));
    w = await f.live();
    assert.notEqual(w.reviewer.id, old.id, "a new reviewer member");
    assert.ok(w.history.includes(old.id));
    assert.equal(w.reviewer.generation, old.generation + 1, "a new create key");
    assert.equal(w.reviewer.config.provider, old.config.provider, "the same choice from the start screen");
    assert.equal(reviewers(f).length, 2);
    assert.equal(w.planReview.round, 1, "the same round");
    assert.equal(w.planReview.regenerated, true);
    assert.equal(w.status, "active");
    const request = reviewerMessages(f, w);
    assert.equal(request.length, 1, "the new conversation gets the review request");
    assert.ok(request[0].prompt.includes(`planHash: ${hash}`) && request[0].prompt.includes("회차: 1/"), request[0].prompt);

    // The new conversation fails too: no second recreation, the plan goes on unverified.
    await gate(f, (g, x) => g.recoverReviewer(x, "다음 담당 대화를 사용할 수 없습니다."));
    w = await startedUnverified(f, method, "다음 담당 대화를 사용할 수 없습니다.");
    assert.equal(reviewers(f).length, 2, "no third reviewer");
  });
}

test("R1 parallel: the recreated reviewer's approval brings the start with a pass and no record", async t => {
  const f = await reviewing(t);
  await gate(f, (g, x) => g.recoverReviewer(x, "검증 대화의 읽기 전용 모드가 바뀌었습니다."));
  let w = await f.live();
  await answerMain(f, "reviewer", "result", approved(w.heldApproval.decisionHash));
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(w.planReview.outcome, "passed");
  assert.equal(w.reviewGaps, undefined);
  assert.ok(f.sent.at(-1).prompt.includes(START));
});

test("R1: a review that is no longer needed only drops the reviewer's message and its never-created conversation", async t => {
  const f = await task(t);
  await gate(f, async (g, x) => {
    x.planReview.stage = "done";
    x.reviewer = { ...structuredClone(x.plan), id: "R-never", workspaceId: null };
    x.pending = { id: "p", role: "reviewer", prompt: "x", phase: "plan", stage: "queued", instruction: false };
    await g.recoverReviewer(x, "사유");
    assert.equal(x.reviewer, null);
    assert.equal(x.pending, null);
    assert.equal(x.planReview.regenerated, undefined);
    x.status = "paused";
  });
});

test("R4 a violation is not repaired: it stops at the choices and '검증 없이 계속' starts unverified", async t => {
  const f = await reviewing(t, "cross");
  let w = await f.live();
  await answerMain(f, "reviewer", "result", approved(w.heldApproval.decisionHash), { changed: true, pushes: [], report: "" });
  w = await halted(f, "violation");
  assert.equal(reviewerMessages(f, w).length, 1, "no repair request to the reviewer");
  assert.equal(w.planReview.error, HALT_TEXT.violation);
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  w = await startedUnverified(f, "cross", "계획 검증을 확정하지 못해");
  assert.equal(w.planReview.halt, undefined);
});

test("R4 a violation then '새 검증 대화로 다시' reviews the same plan in a new conversation", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  const old = w.reviewer;
  await answerMain(f, "reviewer", "result", approved(w.heldApproval.decisionHash), { changed: true, pushes: [], report: "" });
  w = await halted(f, "violation");
  assert.equal((await f.engine.selectPlanReview(f.id, { enabled: true, renew: true, holdId: w.heldApproval.id + 1 })).ok, false);
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, renew: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  w = await f.live();
  assert.notEqual(w.reviewer.id, old.id);
  assert.ok(w.history.includes(old.id));
  assert.equal(reviewers(f).length, 2);
  assert.equal(w.planReview.round, 2);
  assert.equal(w.planReview.maxRounds, 20, "a stop before the limit does not raise it");
  assert.equal(w.planReview.stage, "reviewing");
  assert.equal(w.planReview.halt, undefined);
  assert.equal(w.status, "active");
  assert.ok(reviewerMessages(f, w).at(-1).prompt.includes("회차: 2/20"));
  await answerMain(f, "reviewer", "result", approved(w.heldApproval.decisionHash));
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.equal(w.planReview.outcome, "passed");
  assert.ok(f.sent.at(-1).prompt.includes(START));
});

test("R4 a stop's '검증 1회 더' asks the same reviewer again without raising the limit", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  await answerMain(f, "reviewer", "result", approved(w.heldApproval.decisionHash), { changed: true, pushes: [], report: "" });
  w = await halted(f, "violation");
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, extra: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  w = await f.live();
  assert.equal(reviewers(f).length, 1);
  assert.equal(w.planReview.round, 2);
  assert.equal(w.planReview.maxRounds, 20);
  assert.equal(w.planReview.halt, undefined);
  assert.equal(reviewerMessages(f, w).length, 2);
});

test("R5 a planHash mismatch is repaired once; the right hash then passes", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  const hash = w.heldApproval.decisionHash;
  await answerMain(f, "reviewer", "result", approved("0".repeat(64)));
  w = await f.live();
  assert.equal(w.planReview.stage, "reviewing");
  assert.equal(w.status, "active");
  const messages = reviewerMessages(f, w);
  assert.equal(messages.length, 2);
  assert.ok(messages[1].prompt.includes(PLAN_HASH_REPAIR(hash)), messages[1].prompt);
  await answerMain(f, "reviewer", "result", approved(hash));
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.equal(w.planReview.outcome, "passed", w.detail);
  assert.ok(f.sent.at(-1).prompt.includes(START));
});

test("R5 a second planHash mismatch stops at the choices", async t => {
  const f = await reviewing(t);
  await answerMain(f, "reviewer", "result", approved("0".repeat(64)));
  await answerMain(f, "reviewer", "result", approved("1".repeat(64)));
  const w = await halted(f, "hash");
  assert.equal(reviewerMessages(f, w).length, 2, "one repair only");
});

test("R6 a format error is repaired once, then stops at the choices with the planner as asker", async t => {
  const f = await reviewing(t);
  await answerRaw(f, "reviewer", "판정 블록이 없습니다");
  let w = await f.live();
  assert.equal(w.planReview.stage, "reviewing");
  assert.equal(reviewerMessages(f, w).length, 2, "one format repair");
  await answerRaw(f, "reviewer", "또 블록이 없습니다");
  w = await halted(f, "format");
  assert.equal(reviewerMessages(f, w).length, 2);
});

for (const maxRounds of [20, 1]) {
  test(`R7 a BLOCKED verdict answered by a note is asked about once, then stops (maxRounds ${maxRounds})`, async t => {
    const f = await task(t);
    (await f.live()).planReview.maxRounds = maxRounds;
    await submitPlan(f, "parallel");
    let w = await f.live();
    await answerMain(f, "reviewer", "result", blocked(w.heldApproval.decisionHash));
    await answerMain(f, "plan", "note");
    w = await f.live();
    assert.equal(w.status, "active", w.detail);
    assert.equal(w.planReview.noteAsked, true);
    assert.equal(w.pending?.role, "plan");
    assert.equal(f.sent.at(-1).id, "A");
    assert.ok(f.sent.at(-1).prompt.includes(BLOCKED_NOTE_REASK), f.sent.at(-1).prompt);
    await answerMain(f, "plan", "note");
    w = await halted(f, "note");
    assert.equal(w.planReview.error, HALT_TEXT.note);
    const reply = await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: w.heldApproval.id });
    assert.equal(reply.ok, true, reply.detail);
    await startedUnverified(f, "parallel", HALT_TEXT.note);
  });
}

test("R7 a plan after the asked-again note is reviewed again and the ask is reset", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  await answerMain(f, "reviewer", "result", blocked(w.heldApproval.decisionHash));
  await answerMain(f, "plan", "note");
  await submitPlan(f, "parallel", { summary: "보완 계획" });
  w = await f.live();
  assert.equal(w.planReview.stage, "reviewing");
  assert.equal(w.planReview.round, 2);
  assert.equal(w.planReview.noteAsked, undefined);
});

test("R8(a) a skip before the first plan starts that plan unverified as soon as it arrives", async t => {
  const f = await task(t);
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true });
  assert.equal(reply.ok, true, reply.detail);
  assert.match(reply.detail, /첫 계획이 나오면 검증 없이 시작합니다/);
  assert.equal((await f.live()).planReview.skipped, true);
  await submitPlan(f, "parallel");
  await startedUnverified(f, "parallel", "사용자가 검증 건너뛰기를 골랐습니다.");
  assert.deepEqual(reviewers(f), []);
});

for (const method of ["parallel", "cross"]) {
  test(`R8(b) ${method}: a skip while the reviewer reads starts now; its late answer moves nothing`, async t => {
    const f = await reviewing(t, method);
    let w = await f.live();
    const hash = w.heldApproval.decisionHash;
    const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true, holdId: w.heldApproval.id });
    assert.equal(reply.ok, true, reply.detail);
    w = await startedUnverified(f, method, "사용자가 검증 건너뛰기를 골랐습니다.");
    const before = structuredClone({ status: w.status, phase: w.phase, pending: w.pending, review: w.planReview, sent: f.sent.length });
    await answerMain(f, "reviewer", "result", blocked(hash));
    w = await f.live();
    assert.deepEqual({ status: w.status, phase: w.phase, pending: w.pending, review: w.planReview, sent: f.sent.length }, before);
  });
}

test("R8(c) a skip while the planner records the verdict starts after its note", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  await answerMain(f, "reviewer", "result", blocked(w.heldApproval.decisionHash));
  w = await f.live();
  assert.equal(w.planReview.stage, "revising");
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  w = await f.live();
  assert.equal(w.planReview.stage, "revising");
  assert.equal(w.pending?.role, "plan");
  assert.match(w.detail, /계획 담당의 기록 응답이 끝나면 시작합니다/);
  await answerMain(f, "plan", "note");
  await startedUnverified(f, "parallel", "사용자가 검증 건너뛰기를 골랐습니다.");
});

for (const [name, lose] of [
  ["archived", (f, w) => { f.agents.get(w.reviewer.id).archived = true; }],
  ["whose conversation cannot be created", (f, w) => {
    // As after a replacement: a reviewer member not created yet, and its creation failing.
    w.reviewer.workspaceId = null;
    const create = f.port.create;
    f.port.create = async (task, role, m, ...rest) => {
      if (role === "reviewer") throw new Error("검증 대화를 만들지 못했습니다 (fixture).");
      return create(task, role, m, ...rest);
    };
  }],
]) test(`R8(c) after a skip, while the planner records, a reviewer ${name} is not needed: no recovery, no stop`, async t => {
  const f = await reviewing(t);
  let w = await f.live();
  await answerMain(f, "reviewer", "result", blocked(w.heldApproval.decisionHash));
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true, holdId: (await f.live()).heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  w = await f.live();
  assert.deepEqual([w.planReview.stage, w.planReview.skipped, w.pending?.role], ["revising", true, "plan"]);
  const created = reviewers(f).length, member = w.reviewer.id;
  lose(f, w);
  for (let i = 0; i < 3; i++) await f.engine.tick();
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.reviewer?.id, member, "the reviewer is not replaced");
  assert.equal(w.planReview.regenerated, undefined, "no recovery");
  assert.equal(reviewers(f).length, created, "no reviewer conversation is created");
  assert.equal(w.pending?.role, "plan");
  await answerMain(f, "plan", "note");
  await startedUnverified(f, "parallel", "사용자가 검증 건너뛰기를 골랐습니다.");
});

test("R8 a skip on a paused task only records it; the resume starts the plan unverified", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  const sent = f.sent.length;
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  assert.match(reply.detail, /일시정지 상태라 재개하면 이어집니다\.$/);
  w = await f.live();
  assert.equal(w.status, "paused", w.detail);
  assert.equal(w.planReview.skipped, true);
  assert.equal(w.phase, "plan");
  assert.equal(w.pending, null, "the reviewer's request is dropped");
  for (let i = 0; i < 2; i++) await f.engine.tick();
  assert.equal((await f.live()).status, "paused");
  assert.equal(f.sent.length, sent, "nothing starts while paused");
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  await f.settle();
  await startedUnverified(f, "parallel", "사용자가 검증 건너뛰기를 골랐습니다.");
});

test("R8 a skip on a paused task while the planner records keeps the pause; the note after the resume starts it", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  await answerMain(f, "reviewer", "result", blocked(w.heldApproval.decisionHash));
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true, holdId: (await f.live()).heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  assert.match(reply.detail, /일시정지 상태라 재개하면 이어집니다\.$/);
  w = await f.live();
  assert.equal(w.status, "paused", w.detail);
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  await answerMain(f, "plan", "note");
  await startedUnverified(f, "parallel", "사용자가 검증 건너뛰기를 골랐습니다.");
});

test("R8 a skip at a stop starts at once", async t => {
  const f = await reviewing(t);
  await answerRaw(f, "reviewer", "블록 없음");
  await answerRaw(f, "reviewer", "블록 없음");
  const w = await halted(f, "format");
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  await startedUnverified(f, "parallel", "사용자가 검증 건너뛰기를 골랐습니다.");
});

test("R8(d) a skip after the start, or with nothing to skip, is refused; renew only at a stop", async t => {
  const f = await reviewing(t);
  let w = await f.live();
  assert.equal((await f.engine.selectPlanReview(f.id, { enabled: true, renew: true, holdId: w.heldApproval.id })).ok, false,
    "renew while the review runs");
  await answerMain(f, "reviewer", "result", approved(w.heldApproval.decisionHash));
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.equal(w.planReview.stage, "done");
  await assert.rejects(f.engine.selectPlanReview(f.id, { enabled: true, skip: true }), /첫 계획에서만/);
  assert.equal((await f.live()).planReview.skipped, undefined);
});

test("R8(d) a review already settled for the held plan has nothing to skip", async t => {
  const f = await task(t);
  for (const stage of ["off", "unverified_approved", "done"]) {
    (await f.live()).planReview.stage = stage;
    const reply = await f.engine.selectPlanReview(f.id, { enabled: true, skip: true });
    assert.equal(reply.ok, false, stage);
    assert.equal(reply.detail, "건너뛸 검증이 없습니다.");
  }
  assert.equal((await f.live()).planReview.skipped, undefined);
});

test("R8 contract 11 has no skip or renew and keeps its review", async t => {
  const f = await fixture(t, { contract: 11, mode: "undecided" });
  f.port.reviewerModes = async provider => modes(provider);
  const started = await f.engine.startDevelopment(f.id, { scope, mode: "single", location: "separate", workerChoice: codex,
    branchDefault: null, reviewChoice: codex, placement: "wait", requestId: "r" });
  assert.equal(started.ok, true, started.detail);
  await answerMain(f, "plan", "plan");
  const w = await f.live();
  assert.equal(w.planReview.stage, "reviewing");
  for (const extra of [{ skip: true }, { renew: true }]) {
    const reply = await f.engine.selectPlanReview(f.id, { enabled: true, holdId: w.heldApproval.id, ...extra });
    assert.equal(reply.ok, false);
    assert.match(reply.detail, /병렬개발·교차개발에서만/);
  }
  assert.equal((await f.live()).planReview.stage, "reviewing");
  assert.equal((await f.live()).planReview.skipped, undefined);
});

test("R10 '검증 없이 계속' at the round limit records the default reason and never says it passed", async t => {
  const f = await task(t, "cross");
  (await f.live()).planReview.maxRounds = 1;
  await submitPlan(f, "cross");
  let w = await f.live();
  await answerMain(f, "reviewer", "result", blocked(w.heldApproval.decisionHash));
  await submitPlan(f, "cross", { summary: "고친 계획", next: "고친 계획대로 구현" });
  w = await f.live();
  assert.equal(w.planReview.stage, "limit");
  assert.equal(w.planReview.halt, undefined, "the count limit is not a settled stop");
  const reply = await f.engine.selectPlanReview(f.id, { enabled: true, unverified: true, holdId: w.heldApproval.id });
  assert.equal(reply.ok, true, reply.detail);
  w = await startedUnverified(f, "cross", "검증 횟수를 다 쓴 뒤 사용자가 검증 없이 계속을 골랐습니다.");
  assert.match(w.detail, /계획 검증 없이 — /);
});
