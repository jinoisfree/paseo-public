// design-stage3 RM (B-4 connection, B-6, D-5 D1·D6): contract 12 병렬·교차 never stops for its plan reviewer, and a stopped
// task shows an archived member before the user tries to resume. The review's own recovery (recoverReviewer: recreate
// once, then unverified) belongs to the plan review branch; these tests replace it and check only that the engine calls
// it under the right conditions with the right arguments. Contracts 10 and 11 keep stopping exactly as before.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { DELIVERY_UNCONFIRMED_REFUSAL, STOPPED_MEMBER_RECHECK_MS } from "../server/delivery-exits.ts";
import { ReviewerUnavailable } from "../server/reviewer-unavailable.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain, choice, document, submission } from "./follow-up-fixture.mjs";

const ARCHIVED_REFUSAL = "연결된 대화가 보관되어 재개할 수 없습니다. 새 대화에서 다시 시작하세요.";
const ARCHIVED_REASON = "검증 대화가 보관되었거나 없습니다.";
const claude = { provider: "claude", model: "builder", thinking: "high" };
const codex = { provider: "codex", model: "builder", thinking: "high" };
const start12 = extra => ({ version: 12, method: "parallel", build: null, model: claude, review: codex, placement: "wait",
  scope: "검증 구성원 범위", requestId: "rm-1", ...extra });
const PARALLEL_REVIEW = start12();
const CROSS_REVIEW = start12({ method: "cross", build: "single", model: codex });
const READ_ONLY = async provider => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
const NO_READ_ONLY = async () => ({ enabled: true, modes: ["full-access", "bypassPermissions"] });
const branches = n => Array.from({ length: n }, (_, i) => ({ id: `B${i}`, title: `갈래 ${i}`, files: [`B${i}.txt`], dependsOn: [], difficulty: "보통" }));

const row = async f => (await f.engine.db()).workflows.find(w => w.id === f.id);
const view = async f => (await f.engine.list()).workflows.find(w => w.id === f.id);

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
/** Replaces the review's recovery: records each call and, when given, applies what the real one would leave behind. */
function interceptRecovery(f, effect) {
  const calls = [];
  f.engine.planReviewGate.recoverReviewer = async (w, reason) => {
    assert.equal(typeof reason, "string");
    calls.push({ id: w.id, reason, stage: w.planReview.stage, status: w.status, pendingRole: w.pending?.role ?? null, reviewer: w.reviewer?.id ?? null });
    await effect?.(w, calls.length);
  };
  return calls;
}
/** What recoverReviewer leaves once it gives up on the reviewer (B-4 step 2), for the advance that follows. */
function settleUnverified(w) {
  w.planReview.stage = "unverified_approved";
  if (w.pending?.role === "reviewer") w.pending = null;
}
/** Counts the conversation reads the engine makes from now on, by conversation. */
function countInspects(f) {
  const inspect = f.port.inspect;
  const calls = { count: 0, ids: [] };
  f.port.inspect = async id => { calls.count++; calls.ids.push(id); return inspect(id); };
  return calls;
}

/** A contract 12 task submitted from the start screen, with its plan held for review and the reviewer's request sent. */
async function reviewing12(t, startChoice = PARALLEL_REVIEW, { beforePlan, now } = {}) {
  const f = await fixture(t, { mode: "undecided", contract: 12, probe: createRepoProbe(), ...(now ? { now } : {}) });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!*.txt\n!*.md\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  for (const name of ["observeDelegatedChildren", "currentDelegationAvailable", "delegatedWritersSettled"])
    f.port[name] = async () => { throw new Error(`${name} must not be called`); };
  f.port.reviewerModes = READ_ONLY;
  const reply = await f.engine.beginDevelopment(f.id, startChoice);
  await f.settle();
  assert.equal(reply.ok, true, reply.detail);
  await beforePlan?.(f);
  await answerMain(f, "plan", "plan", startChoice.method === "parallel" ? { branches: branches(2) } : {});
  return f;
}
async function reviewerSent(f) {
  const w = await row(f);
  assert.equal(w.planReview.stage, "reviewing", w.detail);
  assert.equal(w.pending?.role, "reviewer", w.detail);
  assert.equal(w.pending.stage, "sent");
  assert.ok(w.reviewer?.workspaceId, "the reviewer conversation exists");
  return w;
}
/** A contract 10 task whose first plan is held and whose reviewer's request was sent (the contract 9~10 review flow). */
async function reviewing10(t, { contract = 10, beforeReview } = {}) {
  const f = await fixture(t, { contract });
  f.port.reviewerModes = READ_ONLY;
  await f.say("", "plan", { next: "작업 ID: test\ndocs/changes/test/handoff.md 구현" });
  await beforeReview?.(f);
  await f.engine.selectPlanReview(f.id, { ...choice, enabled: true, holdId: (await f.live()).heldApproval.id });
  return f;
}

// R2: the reviewer conversation is archived, or gone, while it reviews.
for (const [name, startChoice] of [["병렬개발", PARALLEL_REVIEW], ["교차개발", CROSS_REVIEW]])
  for (const [how, lose] of [
    ["archived", (f, id) => { f.agents.get(id).archived = true; }],
    ["closed (no longer found)", (f, id) => { f.agents.delete(id); }],
  ]) test(`R2 contract 12 ${name}: a reviewer ${how} during the review goes to recoverReviewer, never a pause`, async t => {
    const f = await reviewing12(t, startChoice);
    const w = await reviewerSent(f);
    const calls = interceptRecovery(f);
    const reviewer = w.reviewer.id;
    lose(f, reviewer);
    await f.engine.tick();
    assert.equal(w.status, "active", w.detail);
    assert.doesNotMatch(w.detail, /보관되었거나 없어 자동 진행을 멈췄습니다/);
    assert.deepEqual(calls.map(c => [c.id, c.reason, c.stage, c.reviewer]), [[f.id, ARCHIVED_REASON, "reviewing", reviewer]]);
    assert.equal(f.engine.archivedMembers.has(f.id), false, "the reviewer is not remembered as a resume refusal");
    assert.equal((await view(f)).resumeRefusal, undefined);
  });

test("R2 contract 12: a reviewer whose model or read-only mode is gone at delivery goes to recoverReviewer, never an error", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  const calls = interceptRecovery(f, settleUnverified);
  // The request is to go out again (as after a resend) and the catalogue no longer offers a read-only mode.
  w.pending.stage = "queued";
  f.port.reviewerModes = NO_READ_ONLY;
  const expected = await f.engine.planReviewGate.validate(w, w.reviewSelection).then(() => "", error => error.message);
  assert.ok(expected, "the catalogue refuses the reviewer");
  const sent = f.sent.length;
  await f.engine.tick();
  assert.notEqual(w.status, "error", w.detail);
  assert.deepEqual(calls.map(c => [c.reason, c.stage, c.pendingRole]), [[expected, "reviewing", "reviewer"]]);
  assert.equal(f.sent.length, sent, "nothing went to a reviewer that cannot be used");
});

test("R2 contract 12: a reviewer whose actual mode changed is not used and goes to recoverReviewer", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  const calls = interceptRecovery(f, settleUnverified);
  w.pending.stage = "queued";
  f.agents.get(w.reviewer.id).config = { ...f.agents.get(w.reviewer.id).config, modeId: "full-access" };
  const sent = f.sent.length;
  await f.engine.tick();
  assert.notEqual(w.status, "error", w.detail);
  assert.deepEqual(calls.map(c => c.reason), ["검증 대화의 실제 읽기 전용 모드가 바뀌었습니다."]);
  assert.equal(f.sent.length, sent, "the read-only check still holds: nothing is sent to a writable reviewer");
});

test("R2 contract 12: a reviewer not created yet whose model is gone goes to recoverReviewer from its preparation", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  const calls = interceptRecovery(f, settleUnverified);
  w.reviewer.workspaceId = null;
  w.pending.stage = "queued";
  f.port.reviewerModes = NO_READ_ONLY;
  const created = f.created.length;
  await f.engine.tick();
  assert.notEqual(w.status, "error", w.detail);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].stage, "reviewing");
  assert.equal(f.created.length, created, "no conversation is created for an unusable reviewer");
});

test("R3 contract 12: the reviewer's creation fails → recoverReviewer twice (recreate, then unverified), never an error", async t => {
  let calls;
  const f = await reviewing12(t, PARALLEL_REVIEW, { beforePlan: f => {
    const create = f.port.create;
    f.port.create = async (w, role, m) => {
      if (role === "reviewer") throw new Error("검증 대화를 만들지 못했습니다 (fixture).");
      return create(w, role, m);
    };
    // The plan's arrival already prepares the reviewer, so the recovery is replaced before it.
    calls = interceptRecovery(f, (task, count) => { if (count === 2) settleUnverified(task); });
  } });
  const w = await row(f);
  assert.notEqual(w.status, "error", w.detail);
  assert.deepEqual(calls.map(c => [c.reason, c.stage]), [
    ["검증 대화를 만들지 못했습니다 (fixture).", "reviewing"],
    ["검증 대화를 만들지 못했습니다 (fixture).", "reviewing"],
  ]);
  assert.deepEqual(f.created.map(c => c.role), [], "no reviewer conversation was created");
  // Once the review is no longer needed the reviewer is not prepared again, so nothing loops.
  await f.engine.tick();
  assert.equal(calls.length, 2);
  assert.notEqual(w.status, "error", w.detail);
});

test("R3 contract 12: a recovery that itself fails stops visibly as before", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  f.engine.planReviewGate.recoverReviewer = async () => { throw new Error("recovery failed (fixture)"); };
  w.reviewer.workspaceId = null;
  w.pending.stage = "queued";
  f.port.create = async () => { throw new Error("create down"); };
  await f.engine.tick();
  assert.equal(w.status, "error");
  assert.equal(w.detail.startsWith("recovery failed (fixture)"), true, w.detail);
});

test("R3 contract 12: a recovery that never settles the reviewer stops visibly after two recoveries (no silent loop)", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  const calls = interceptRecovery(f);
  w.reviewer.workspaceId = null;
  w.pending.stage = "queued";
  f.port.create = async () => { throw new Error("create down"); };
  await f.engine.tick();
  assert.equal(calls.length, 2);
  assert.equal(w.status, "error");
  assert.equal(w.detail.startsWith("create down"), true, w.detail);
});

test("contract 10: the reviewer's creation failing is the same error as before, and no recovery is called", async t => {
  let calls;
  const f = await reviewing10(t, { beforeReview: f => {
    f.port.create = async (w, role) => { if (role === "reviewer") throw new Error("검증 대화 생성 실패 (fixture)."); return "ws"; };
    calls = interceptRecovery(f);
  } });
  const w = await row(f);
  assert.equal(w.status, "error");
  assert.equal(w.detail.startsWith("검증 대화 생성 실패 (fixture)."), true, w.detail);
  assert.deepEqual(calls, []);
});

for (const contract of [9, 10]) test(`contract ${contract}: a reviewer archived during the review still pauses and refuses the resume`, async t => {
  const f = await reviewing10(t, { contract });
  const w = await row(f);
  assert.equal(w.pending?.role, "reviewer", w.detail);
  assert.ok(w.reviewer.workspaceId);
  const calls = interceptRecovery(f);
  f.agents.get(w.reviewer.id).archived = true;
  await f.engine.tick();
  assert.equal(w.status, "paused", w.detail);
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  await assert.rejects(f.engine.control(f.id, "resume"), /보관되어 재개할 수 없습니다/);
  assert.deepEqual(calls, []);
});

test("contract 11 (same record, contract 11): a reviewer archived during the review still pauses and refuses the resume", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  w.contract = 11;
  const calls = interceptRecovery(f);
  f.agents.get(w.reviewer.id).archived = true;
  await f.engine.tick();
  assert.equal(w.status, "paused", w.detail);
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  await assert.rejects(f.engine.control(f.id, "resume"), /보관되어 재개할 수 없습니다/);
  assert.deepEqual(calls, []);
});

test("contract 12: a reviewer archived while the task is stopped does not refuse the resume", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  const calls = interceptRecovery(f);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  f.agents.get(w.reviewer.id).archived = true;
  assert.equal((await view(f)).resumeRefusal, undefined);
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  assert.equal(w.status, "active", w.detail);
  // The resume left the reviewer to the review: the next step recovers it.
  await f.engine.tick();
  assert.deepEqual(calls.map(c => c.reason), [ARCHIVED_REASON]);
});

test("R9 contract 12: a reviewer archived after its review (done) neither pauses, nor refuses, nor is recovered", async t => {
  const f = await reviewing12(t);
  let w = await reviewerSent(f);
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
  await answerMain(f, "plan", "note");
  w = await row(f);
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(w.planReview.stage, "done");
  const calls = interceptRecovery(f);
  f.agents.get(w.reviewer.id).archived = true;
  await f.engine.tick();
  assert.equal(w.status, "active", w.detail);
  assert.equal(f.engine.archivedMembers.has(f.id), false);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  assert.equal((await view(f)).resumeRefusal, undefined);
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  assert.equal(w.status, "active", w.detail);
  assert.deepEqual(calls, []);
});

test("contract 12: a reviewer archived during a follow-up review is not required; the follow-up review recovers it (C-5)", async t => {
  const f = await reviewing12(t, CROSS_REVIEW);
  let w = await reviewerSent(f);
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
  await answerMain(f, "plan", "note");
  await answerMain(f, "execute", "result", { summary: "구현 완료" });
  w = await row(f);
  assert.equal(w.planReview.stage, "done");
  assert.equal(w.pending?.role, "plan", w.detail);
  await answerMain(f, "plan", "plan", submission([await document(f, "b.md", "b-본문")], "B 지시"));
  w = await row(f);
  assert.equal(w.followUp?.stage, "reviewing", w.detail);
  assert.equal(w.followUp.pending?.role, "reviewer");
  const old = w.reviewer.id;
  const calls = interceptRecovery(f);
  f.agents.get(old).archived = true;
  assert.equal((await view(f)).resumeRefusal, undefined, "not a required member");
  await f.engine.tick();
  w = await row(f);
  assert.equal(w.status, "active", w.detail);
  assert.doesNotMatch(w.detail, /자동 진행을 멈췄습니다/);
  assert.equal(f.engine.archivedMembers.has(f.id), false);
  assert.ok(w.history.includes(old), "the follow-up review set the archived reviewer aside");
  assert.deepEqual(w.followUpRenewed, { generation: w.followUp.generation, hash: w.followUp.version.hash });
  assert.deepEqual(calls, [], "the first plan's recovery is not involved");
});

for (const [name, startChoice, role] of [["병렬개발 planner", PARALLEL_REVIEW, "plan"], ["교차개발 implementer", CROSS_REVIEW, "execute"]])
  test(`contract 12 ${name}: an archived required member still pauses and refuses the resume with its reason`, async t => {
    const f = await reviewing12(t, startChoice);
    let w = await reviewerSent(f);
    if (role === "execute") {
      await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
      await answerMain(f, "plan", "note");
      w = await row(f);
      assert.ok(w.execute?.workspaceId, w.detail);
    }
    const calls = interceptRecovery(f);
    f.agents.get(w[role].id).archived = true;
    await f.engine.tick();
    assert.equal(w.status, "paused", w.detail);
    assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
    await assert.rejects(f.engine.control(f.id, "resume"), /보관되어 재개할 수 없습니다/);
    assert.deepEqual(calls, []);
  });

test("P2b contract 10: a reviewer never created is not reported archived; the resume tries the creation again", async t => {
  let failing = true;
  const f = await reviewing10(t, { beforeReview: f => {
    const create = f.port.create;
    f.port.create = async (w, role, m) => {
      if (role === "reviewer" && failing) throw new Error("검증 대화 생성 실패 (fixture).");
      return create(w, role, m);
    };
  } });
  const w = await row(f);
  assert.equal(w.status, "error");
  assert.equal(w.reviewer.workspaceId, null);
  assert.equal((await view(f)).resumeRefusal, undefined);
  failing = false;
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  assert.equal(w.status, "active", w.detail);
  assert.ok(w.reviewer.workspaceId, "the reviewer was created on resume");
  assert.equal(f.sent.at(-1).id, w.reviewer.id);
});

test("P2b contract 10: the same creation failure after resume is the same error, not a false archive", async t => {
  const f = await reviewing10(t, { beforeReview: f => {
    f.port.create = async (w, role) => { if (role === "reviewer") throw new Error("검증 대화 생성 실패 (fixture)."); return "ws"; };
  } });
  const w = await row(f);
  assert.equal(w.status, "error");
  await f.engine.control(f.id, "resume");
  assert.equal(w.status, "error");
  assert.equal(w.detail.startsWith("검증 대화 생성 실패 (fixture)."), true, w.detail);
  assert.doesNotMatch(w.detail, /보관되어/);
});

test("R11: the user's resume clears the reviewer's recreation mark; an automatic resume keeps it", async t => {
  const f = await reviewing12(t);
  const w = await reviewerSent(f);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  w.planReview.regenerated = true;
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  assert.equal(w.planReview.regenerated, undefined);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  w.planReview.regenerated = true;
  await f.engine.serial(() => f.engine.resume(w, "", true));
  assert.equal(w.planReview.regenerated, true);
});

/**
 * The D1 stop: the reviewer's request is outstanding as `sending` and its conversation shows no receipt, so the next
 * step's confirmDelivery stops with the unconfirmed-delivery error (an unprotected delivery, not an unusable reviewer).
 */
async function unconfirmed(f) {
  const w = await row(f);
  assert.equal(w.pending?.role, "reviewer", w.detail);
  w.pending.stage = "sending";
  f.agents.get(w.reviewer.id).status = "idle";
  f.histories.set(w.reviewer.id, { text: "", key: "", failed: null, messageIds: [] });
  await f.engine.tick();
  assert.equal(w.status, "error", w.detail);
  assert.match(w.detail, /^이전 메시지의 전달 여부를 확인할 수 없습니다/);
  return w;
}

for (const [name, open] of [["contract 10", t => reviewing10(t)], ["contract 12", t => reviewing12(t)]])
  test(`D8 ${name}: an unprotected delivery stopped unconfirmed offers resend, not a resume that repeats the same stop`, async t => {
    const f = await open(t);
    const calls = interceptRecovery(f);
    let w = await unconfirmed(f);
    assert.deepEqual(calls, [], "an unconfirmed delivery is not an unusable reviewer");
    // The plain resume repeats the receipt check and comes back to the same stop.
    await f.engine.control(f.id, "resume");
    assert.equal(w.status, "error");
    assert.match(w.detail, /^이전 메시지의 전달 여부를 확인할 수 없습니다/);
    const shown = await view(f);
    assert.equal(shown.resumeRefusal, DELIVERY_UNCONFIRMED_REFUSAL);
    assert.equal(shown.deliveryUnconfirmed, true, "the resend button stays");
    const sent = f.sent.length;
    await f.engine.control(f.id, "resend");
    assert.equal(f.sent.length, sent + 1);
    w = await row(f);
    assert.equal(w.pending.stage, "sent");
    assert.equal((await view(f)).resumeRefusal, undefined);
  });

test("D8: a proven duplicate keeps the resume offered (resend refuses it), so no new dead end", async t => {
  const f = await reviewing10(t);
  await unconfirmed(f);
  assert.equal((await view(f)).resumeRefusal, DELIVERY_UNCONFIRMED_REFUSAL);
  f.engine.recovery.pendingDuplicate = () => true;
  assert.equal((await view(f)).resumeRefusal, undefined);
});

/** A fixture task on a clock the test moves. */
async function clocked(t) {
  const clock = { now: Date.now() };
  const f = await fixture(t, { now: () => clock.now });
  return { f, clock };
}

test("D9: a member archived after the stop shows as the resume refusal on the next recheck, not before", async t => {
  const { f, clock } = await clocked(t);
  const w = await row(f);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  await f.engine.tick();
  f.agents.get("A").archived = true;
  const calls = countInspects(f);
  await f.engine.tick();
  clock.now += STOPPED_MEMBER_RECHECK_MS - 1;
  await f.engine.tick();
  assert.equal(calls.count, 0, "no conversation is read before the interval");
  assert.equal((await view(f)).resumeRefusal, undefined);
  clock.now += 1;
  await f.engine.tick();
  assert.equal(calls.count, 1, "one read of the planner");
  assert.equal(w.status, "paused", "the recheck changes nothing but the shown reason");
  calls.count = 0;
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  assert.equal(calls.count, 0, "the status read still inspects nothing");
  await assert.rejects(f.engine.control(f.id, "resume"), /보관되어 재개할 수 없습니다/);
  // Unarchived: the remembered member is read each tick and the reason goes away.
  f.agents.get("A").archived = false;
  calls.count = 0;
  await f.engine.tick();
  assert.equal(calls.count, 1, "the remembered member is read once, not again by the stopped check");
  assert.equal((await view(f)).resumeRefusal, undefined);
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
});

test("D9: a failed read during the recheck decides nothing; a running task is not rechecked", async t => {
  const { f, clock } = await clocked(t);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  await f.engine.tick();
  f.agents.get("A").archived = true;
  const inspect = f.port.inspect;
  f.port.inspect = async () => { throw new Error("read failed"); };
  clock.now += STOPPED_MEMBER_RECHECK_MS;
  await f.engine.tick();
  assert.equal((await view(f)).resumeRefusal, undefined);
  f.port.inspect = inspect;
  assert.equal(f.engine.stoppedMemberChecks.has(f.id), true);
  (await row(f)).status = "active";
  f.agents.get("A").archived = false;
  await f.engine.tick();
  assert.equal(f.engine.stoppedMemberChecks.has(f.id), false, "a task that runs again starts a fresh interval when it stops");
});

test("D9 contract 10: a reviewer archived after the stop is a required member and shows as the refusal", async t => {
  const clock = { now: Date.now() };
  const f = await fixture(t, { contract: 10, now: () => clock.now });
  f.port.reviewerModes = READ_ONLY;
  await f.say("", "plan", { next: "작업 ID: test\ndocs/changes/test/handoff.md 구현" });
  await f.engine.selectPlanReview(f.id, { ...choice, enabled: true, holdId: (await f.live()).heldApproval.id });
  const w = await row(f);
  assert.ok(w.reviewer?.workspaceId);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  await f.engine.tick();
  f.agents.get(w.reviewer.id).archived = true;
  clock.now += STOPPED_MEMBER_RECHECK_MS;
  await f.engine.tick();
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
});

test("D9 contract 12: a reviewer archived after the stop is never read by the recheck nor shown", async t => {
  const clock = { now: Date.now() };
  const f = await reviewing12(t, PARALLEL_REVIEW, { now: () => clock.now });
  const w = await reviewerSent(f);
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  await f.engine.tick();
  f.agents.get(w.reviewer.id).archived = true;
  const calls = countInspects(f);
  clock.now += STOPPED_MEMBER_RECHECK_MS;
  await f.engine.tick();
  assert.equal(calls.ids.includes(w.reviewer.id), false);
  assert.ok(calls.ids.includes(w.plan.id), "the planner is still rechecked");
  assert.equal((await view(f)).resumeRefusal, undefined);
});

test("the ReviewerUnavailable class carries the same sentence, so a caller that ignores the class sees no change", () => {
  const error = new ReviewerUnavailable("다음 담당 대화를 사용할 수 없습니다.");
  assert.ok(error instanceof Error);
  assert.equal(String(error).endsWith("다음 담당 대화를 사용할 수 없습니다."), true);
});
