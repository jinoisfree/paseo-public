// REQ-E14C-03 (revision 3): the executor's unread result is deferred five times (1·3·10·30·60 minutes); the sixth unread
// check stops the task for the user. REQ-E14C-02 (engine side, T02-6): stored lifecycle events are re-read latest first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { block, choice, fixture } from "./brainstorm-fixture.mjs";

const RESULT = block("result", { summary: "구현 결과 원문", checks: ["check"] });
const waiting = reason => ({ kind: "waiting", reason });
const settled = (deliveryId, turnId, text = RESULT) => ({
  kind: "settled", receiptId: deliveryId, turnId, outcome: "completed",
  history: { key: `${turnId}-response`, text, failed: null, messageIds: [deliveryId] },
});
const STOP_ADVICE = "구현 담당 대화의 마지막 응답을 확인한 뒤 재개하세요";
/** Deferrals over the whole interval ladder; the check after them stops and stores one more. */
const DEFERRALS = 5;
const STOPPED = DEFERRALS + 1;

/** A federated task whose executor instruction is sent and protected; reads report "running" until told otherwise. */
async function start(t, { failSend = false, before } = {}) {
  let now = Date.UTC(2026, 11, 12);
  const f = await fixture(t, { contract: 9, now: () => now });
  const reads = [];
  let observe = () => waiting("running");
  f.port.readDeliveryTurn = async query => { reads.push(query); return observe(query); };
  const send = f.port.send;
  let sendFails = failSend;
  f.port.send = async (id, prompt, messageId) => {
    if (sendFails && id !== "A") throw new Error("send response lost");
    return send(id, prompt, messageId);
  };
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  if (before) await before(f, () => now);
  const selected = await f.engine.selectExecutor(f.id, { ...choice, holdId });
  assert.equal(selected.ok, true, selected.detail);
  await f.settle();
  const w = await f.live();
  const executor = w.execute.id;
  sendFails = false;
  // Notices of the setup (the held first plan) are not part of these cases.
  const noticed = f.notices.filter(event => event.kind === "stopped").length;
  return {
    f, w, executor, deliveryId: w.pending.id, reads,
    set: fn => { observe = fn; },
    now: () => now,
    at: value => { now = value; },
    due: async () => { const check = (await f.live()).recoveryCheck; if (check) now = Math.max(now, check.nextCheckAt); },
    executorSent: () => f.sent.filter(row => row.id === executor).length,
    reviews: () => f.sent.filter(row => row.id === "A").length,
    stopped: () => f.notices.filter(event => event.kind === "stopped").length - noticed,
  };
}
function assertKept(x, w) {
  assert.equal(w.pending?.id, x.deliveryId, "the pending delivery stays");
  assert.equal(w.pending.role, "execute");
  const protection = x.f.engine.resultDeliveries.get(x.f.id);
  assert.ok(protection, "the result delivery protection stays");
  assert.equal(protection.deliveryId, x.deliveryId);
  assert.equal(protection.phase, "awaiting");
}
/** Ticks at each check time until the task leaves `active` or `limit` checks happened; returns the counts seen. */
async function checkUntilStop(x, limit = 10) {
  const counts = [];
  for (let i = 0; i < limit; i++) {
    await x.due();
    await x.f.engine.tick();
    const w = await x.f.live();
    counts.push(w.recoveryCheck?.attempts ?? 0);
    if (w.status !== "active") break;
  }
  return counts;
}

test("T03-1 five deferrals then the sixth unread check stops the task once, without sending the instruction again", async t => {
  const x = await start(t);
  const { f } = x;
  const sent = x.executorSent();
  assert.equal(sent, 1);
  x.set(() => waiting("completion-unproven"));
  const intervals = [];
  for (let i = 1; i <= DEFERRALS; i++) {
    await x.due();
    await f.engine.tick();
    const w = await f.live();
    assert.equal(w.status, "active", `check ${i}`);
    assert.equal(w.recoveryCheck.attempts, i);
    intervals.push(w.recoveryCheck.nextCheckAt - x.now());
  }
  assert.deepEqual(intervals, [1, 3, 10, 30, 60].map(minutes => minutes * 60_000));
  assert.equal(x.stopped(), 0);
  await x.due();
  await f.engine.tick();
  const w = await f.live();
  assert.deepEqual([w.status, w.asker, w.recoveryCheck.attempts], ["needs_input", null, STOPPED]);
  assert.match(w.detail, /구현 결과 확인 대기 \(completion-unproven\)/);
  assert.ok(w.detail.includes(STOP_ADVICE), w.detail);
  assert.equal(x.stopped(), 1, "the existing stopped notice is sent once");
  assert.equal(f.notices.filter(event => event.kind === "stopped").at(-1).body, w.detail);
  assert.equal(x.executorSent(), sent, "no resend of the instruction");
  assertKept(x, w);
  // The stop survives a restart and further ticks.
  await f.restart();
  for (let i = 0; i < 3; i++) { x.at(x.now() + 24 * 60 * 60_000); await f.engine.tick(); }
  const later = await f.live();
  assert.deepEqual([later.status, later.recoveryCheck.attempts], ["needs_input", STOPPED]);
  assert.equal(x.stopped(), 1);
  assert.equal(x.executorSent(), sent);
});

test("T03-1 a running turn is not counted and clears the wait", async t => {
  const x = await start(t);
  const { f } = x;
  x.set(() => waiting("turn-ambiguous"));
  for (let i = 1; i <= 3; i++) { await x.due(); await f.engine.tick(); }
  assert.equal((await f.live()).recoveryCheck.attempts, 3);
  x.set(() => waiting("running"));
  await x.due();
  await f.engine.tick();
  let w = await f.live();
  assert.equal(w.recoveryCheck, null, "running clears the wait");
  assert.equal(w.status, "active");
  for (let i = 0; i < 6; i++) { x.at(x.now() + 60 * 60_000); await f.engine.tick(); }
  assert.equal((await f.live()).status, "active", "running is never counted");
  x.set(() => waiting("turn-ambiguous"));
  assert.deepEqual(await checkUntilStop(x), [1, 2, 3, 4, 5, STOPPED], "the count starts again from one");
  w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(x.stopped(), 1);
});

test("T03-2 a lifecycle event before the next check time changes neither the count nor the time", async t => {
  const x = await start(t);
  const { f, executor } = x;
  x.set(() => waiting("completion-unproven"));
  await x.due();
  await f.engine.tick();
  const before = structuredClone((await f.live()).recoveryCheck);
  assert.equal(before.attempts, 1);
  const reads = x.reads.length;
  for (let i = 0; i < 6; i++) {
    x.at(x.now() + 1_000);
    await f.engine.deliveryEnded(executor, { turnId: `early-${i}`, outcome: "completed" });
  }
  assert.ok(x.reads.length > reads, "the events were read");
  const after = (await f.live()).recoveryCheck;
  assert.equal(after.attempts, before.attempts);
  assert.equal(after.nextCheckAt, before.nextCheckAt);
  assert.equal((await f.live()).status, "active");
});

test("T03-2 while stopped by the limit a tick reads nothing; a later event that settles resumes and forwards the result", async t => {
  const x = await start(t);
  const { f, executor } = x;
  x.set(() => waiting("history-incomplete"));
  await checkUntilStop(x);
  assert.equal((await f.live()).status, "needs_input");
  const reads = x.reads.length;
  for (let i = 0; i < 5; i++) { x.at(x.now() + 24 * 60 * 60_000); await f.engine.tick(); }
  assert.equal(x.reads.length, reads, "no history read while stopped");
  // An event that still waits keeps the stop as it is.
  await f.engine.deliveryEnded(executor, { turnId: "still-open", outcome: "completed" });
  let w = await f.live();
  assert.deepEqual([w.status, w.recoveryCheck.attempts], ["needs_input", STOPPED]);
  assert.equal(x.stopped(), 1);
  x.set(query => query.ended?.turnId === "final" ? settled(query.deliveryId, "final") : waiting("history-incomplete"));
  await f.engine.deliveryEnded(executor, { turnId: "final", outcome: "completed" });
  await f.settle();
  w = await f.live();
  assert.equal(w.recoveryCheck, null);
  assert.equal(w.status, "active", "the limit's own stop ends with the result");
  assert.ok(!w.detail.includes(STOP_ADVICE), w.detail);
  assert.match(w.lastResult, /구현 결과 원문/);
  assert.equal(x.reviews(), 1, "the result reached the planner once");
  assert.equal(x.executorSent(), 1, "no resend of the instruction");
  assert.equal(x.stopped(), 1, "no further notice");
});

test("AC-06 a task the user paused receives a settled result by event and stays paused", async t => {
  const x = await start(t);
  const { f, executor, deliveryId } = x;
  x.set(() => waiting("completion-unproven"));
  await checkUntilStop(x);
  assert.equal((await f.live()).status, "needs_input");
  await f.engine.control(f.id, "pause");
  let w = await f.live();
  assert.equal(w.status, "paused");
  x.set(query => query.ended?.turnId === "final" ? settled(deliveryId, "final") : waiting("completion-unproven"));
  await f.engine.deliveryEnded(executor, { turnId: "final", outcome: "completed" });
  await f.settle();
  w = await f.live();
  assert.equal(w.status, "paused", "a user's pause is not undone by the result");
  assert.equal(x.reviews(), 0);
  assert.equal(x.executorSent(), 1);
});

test("AC-06 another reason's needs_input is not undone by a settled result", async t => {
  const x = await start(t);
  const { f, executor, deliveryId } = x;
  x.set(() => waiting("completion-unproven"));
  await checkUntilStop(x);
  const w = await f.live();
  // A question to the planner over the same stop: not the limit's own stop any more.
  w.asker = "plan";
  await f.engine.save();
  x.set(query => query.ended?.turnId === "final" ? settled(deliveryId, "final") : waiting("completion-unproven"));
  await f.engine.deliveryEnded(executor, { turnId: "final", outcome: "completed" });
  await f.settle();
  const after = await f.live();
  assert.deepEqual([after.status, after.asker], ["needs_input", "plan"]);
  assert.equal(x.reviews(), 0);
});

test("N1 after a limit stop a reload and ticks without events read no history and send no further notice", async t => {
  const x = await start(t);
  const { f } = x;
  x.set(() => waiting("turn-ambiguous"));
  await checkUntilStop(x);
  assert.equal(x.stopped(), 1);
  await f.restart();
  const reads = x.reads.length;
  for (let i = 0; i < 4; i++) { x.at(x.now() + 6 * 60 * 60_000); await f.engine.tick(); }
  const w = await f.live();
  assert.equal(x.reads.length, reads, "no history read");
  assert.equal(x.stopped(), 1, "no further notice");
  assert.deepEqual([w.status, w.asker, w.recoveryCheck.attempts], ["needs_input", null, STOPPED]);
  assert.equal(x.executorSent(), 1);
});

test("T03-2 at the limit a task that is not active keeps its state and gets no notice; the count is the limit", async t => {
  const x = await start(t);
  const { f, executor } = x;
  x.set(() => waiting("completion-unproven"));
  for (let i = 1; i <= DEFERRALS; i++) { await x.due(); await f.engine.tick(); }
  const w = await f.live();
  assert.equal(w.recoveryCheck.attempts, DEFERRALS);
  // The user's pause as an older build stored it: the count is kept next to the pause.
  w.status = "paused";
  w.notifiedStatus = "paused";
  const detail = w.detail;
  await x.due();
  await f.engine.deliveryEnded(executor, { turnId: "late", outcome: "completed" });
  const after = await f.live();
  assert.deepEqual([after.status, after.recoveryCheck.attempts, after.detail], ["paused", STOPPED, detail]);
  assert.equal(x.stopped(), 0);
  assert.equal(x.executorSent(), 1);
  assertKept(x, after);
});

test("T03-3 resuming a limit stop reads once at once: an unread result counts again from one", async t => {
  const x = await start(t);
  const { f } = x;
  x.set(() => waiting("receipt-missing"));
  await checkUntilStop(x);
  assert.equal((await f.live()).status, "needs_input");
  const reads = x.reads.length;
  const resumed = await f.engine.control(f.id, "resume");
  assert.equal(resumed.ok, true);
  assert.equal(x.reads.length, reads + 1, "one immediate read");
  const w = await f.live();
  assert.deepEqual([w.status, w.recoveryCheck.attempts], ["active", 1]);
  assert.equal(x.executorSent(), 1, "no resend of the instruction");
  assertKept(x, w);
  assert.deepEqual(await checkUntilStop(x), [2, 3, 4, 5, STOPPED]);
  assert.equal(x.stopped(), 2);
});

test("T03-3 resuming a limit stop reads once at once: a readable result is received and forwarded", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  x.set(() => waiting("completion-unproven"));
  await checkUntilStop(x);
  x.set(() => settled(deliveryId, "original-turn"));
  const reads = x.reads.length;
  await f.engine.control(f.id, "resume");
  await f.settle();
  assert.equal(x.reads.length, reads + 1);
  const w = await f.live();
  assert.equal(w.status, "active");
  assert.equal(w.recoveryCheck, null);
  assert.match(w.lastResult, /구현 결과 원문/);
  assert.equal(x.reviews(), 1, "the result reached the planner");
  assert.equal(x.executorSent(), 1, "no resend of the instruction");
});

test("T03-4 the receipt check (sending) stops at the same limit", async t => {
  const x = await start(t);
  const { f } = x;
  // Only the receipt check of the delivery path counts here: the protected read is left out.
  f.engine.readPendingResult = async () => {};
  const w = await f.live();
  w.pending.stage = "sending";
  f.histories.set(x.executor, { text: "", key: "", failed: null, messageIds: [] });
  f.agents.get(x.executor).status = "idle";
  await f.engine.save();
  assert.deepEqual(await checkUntilStop(x), [1, 2, 3, 4, 5, STOPPED]);
  const stopped = await f.live();
  assert.deepEqual([stopped.status, stopped.asker], ["needs_input", null]);
  assert.match(stopped.detail, /구현 결과 확인 대기 \(receipt-missing\)/);
  assert.ok(stopped.detail.includes(STOP_ADVICE));
  assert.equal(x.stopped(), 1);
  assert.equal(x.executorSent(), 1);
});

test("T03-4 a failed send of the executor instruction uses the same limit", async t => {
  const x = await start(t, { failSend: true, before: async (f, now) => {
    // A count already spent on this wait: the failed send is the sixth check.
    (await f.live()).recoveryCheck = { attempts: DEFERRALS, reason: "구현 결과 확인 대기 (read-failed)", lastCheckedAt: now(), nextCheckAt: now() };
  } });
  const w = await x.f.live();
  assert.deepEqual([w.status, w.asker, w.recoveryCheck.attempts], ["needs_input", null, STOPPED]);
  assert.match(w.detail, /구현 결과 확인 대기 \(read-failed\)/);
  assert.ok(w.detail.includes(STOP_ADVICE));
  assert.equal(w.pending.role, "execute");
  assert.equal(x.executorSent(), 0);
});

test("T03-4 a failed send below the limit defers once, as before", async t => {
  const x = await start(t, { failSend: true });
  const w = await x.f.live();
  assert.equal(w.status, "active");
  assert.equal(w.recoveryCheck.attempts, 1);
  assert.match(w.detail, /구현 결과 확인 대기 \(read-failed\)/);
});

/** A task stored by an earlier build with `attempts` past the limit and a next check time still ahead. */
async function storedPastLimit(t, status = "active") {
  const x = await start(t);
  const { f } = x;
  x.set(() => waiting("completion-unproven"));
  await x.due();
  await f.engine.tick();
  const w = await f.live();
  w.recoveryCheck = { ...w.recoveryCheck, attempts: 39, nextCheckAt: x.now() + 60 * 60_000 };
  if (status !== "active") { w.status = status; w.notifiedStatus = status; }
  await f.engine.save();
  await f.restart();
  return x;
}

test("T03-5 a stored count of 39 waits for its next check time, then stops at exactly the limit; resume counts from zero", async t => {
  const x = await storedPastLimit(t);
  const { f, executor } = x;
  const due = (await f.live()).recoveryCheck.nextCheckAt;
  let reads = x.reads.length;
  for (let i = 0; i < 4; i++) { x.at(x.now() + 60_000); await f.engine.tick(); }
  assert.equal(x.reads.length, reads, "no read before the stored check time");
  await f.engine.deliveryEnded(executor, { turnId: "early", outcome: "completed" });
  let w = await f.live();
  assert.deepEqual([w.recoveryCheck.attempts, w.recoveryCheck.nextCheckAt, w.status], [39, due, "active"],
    "an early event changes neither the count nor the time");
  x.at(due);
  reads = x.reads.length;
  await f.engine.tick();
  // One check; the stored early event and the plain receipt query are both asked within it.
  assert.ok(x.reads.length > reads, "read at the stored time");
  w = await f.live();
  assert.deepEqual([w.status, w.asker, w.recoveryCheck.attempts], ["needs_input", null, STOPPED]);
  assert.ok(w.detail.includes(STOP_ADVICE));
  assert.equal(x.stopped(), 1);
  assert.equal(x.executorSent(), 1);
  assertKept(x, w);
  reads = x.reads.length;
  await f.engine.control(f.id, "resume");
  assert.ok(x.reads.length > reads, "resume reads at once");
  w = await f.live();
  assert.deepEqual([w.status, w.recoveryCheck.attempts], ["active", 1]);
});

test("T03-5 a stored count of 39 receives a readable result at its check time", async t => {
  const x = await storedPastLimit(t);
  const { f, deliveryId } = x;
  x.set(() => settled(deliveryId, "original-turn"));
  await x.due();
  await f.engine.tick();
  await f.settle();
  const w = await f.live();
  assert.equal(w.status, "active");
  assert.equal(w.recoveryCheck, null);
  assert.match(w.lastResult, /구현 결과 원문/);
  assert.equal(x.reviews(), 1);
  assert.equal(x.executorSent(), 1);
  assert.equal(x.stopped(), 0);
});

test("T03-5 a paused task stored with a count of 39 keeps its state, gets no notice and stores the limit", async t => {
  const x = await storedPastLimit(t, "paused");
  const { f, executor } = x;
  await x.due();
  const reads = x.reads.length;
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(x.reads.length, reads, "a paused task is not read by ticks");
  const detail = (await f.live()).detail;
  await f.engine.deliveryEnded(executor, { turnId: "late", outcome: "completed" });
  const w = await f.live();
  assert.deepEqual([w.status, w.recoveryCheck.attempts, w.detail], ["paused", STOPPED, detail]);
  assert.equal(x.stopped(), 0);
  assert.equal(x.executorSent(), 1);
  assertKept(x, w);
});

test("T02-6 stored events of the receipt turn (continue) and the result turn (result) re-read to the result, without a resend", async t => {
  const x = await start(t);
  const { f, executor, deliveryId } = x;
  // At the time of the events nothing could be proven yet.
  x.set(() => waiting("completion-unproven"));
  await f.engine.deliveryEnded(executor, { turnId: "turn-3", outcome: "completed" });
  await f.engine.deliveryEnded(executor, { turnId: "turn-9", outcome: "completed" });
  assert.deepEqual(f.engine.resultDeliveries.get(f.id).endings.map(row => row.turnId), ["turn-3", "turn-9"]);
  await f.restart();
  // The port double: the receipt turn alone ends with continue; the result turn carries the result.
  x.set(query => query.ended?.turnId === "turn-3"
    ? settled(deliveryId, "turn-3", block("continue", { summary: "계속 진행" }))
    : query.ended?.turnId === "turn-9" ? settled(deliveryId, "turn-9") : waiting("completion-unproven"));
  const reads = x.reads.length;
  await x.due();
  await f.engine.tick();
  await f.settle();
  assert.equal(x.reads[reads].ended?.turnId, "turn-9", "the latest stored event is read first");
  const w = await f.live();
  assert.match(w.lastResult, /구현 결과 원문/);
  assert.doesNotMatch(w.lastResult, /계속 진행/);
  assert.equal(x.reviews(), 1, "the result reached the planner");
  assert.equal(x.executorSent(), 1, "the executor instruction was not sent again");
});

test("SF12 T03-1 a different observation wait keeps its deadline then starts the result count at one", async t => {
  const x = await start(t);
  const { f } = x;
  const prior = { reason: "대화 조회 실패", attempts: 5, lastCheckedAt: x.now(), nextCheckAt: x.now() + 30_000 };
  (await f.live()).recoveryCheck = { ...prior };
  x.set(() => waiting("read-failed"));
  await f.engine.deliveryEnded(x.executor, { turnId: "early", outcome: "completed" });
  assert.deepEqual((await f.live()).recoveryCheck, prior);
  await x.due();
  await f.engine.tick();
  const w = await f.live();
  assert.deepEqual([w.status, w.recoveryCheck.attempts, w.recoveryCheck.nextCheckAt], ["active", 1, x.now() + 60_000]);
  assert.equal(w.recoveryCheck.reason, "구현 결과 확인 대기 (read-failed)");
});
