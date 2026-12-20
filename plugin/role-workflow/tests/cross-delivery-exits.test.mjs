// design-stage3 D (F-1 D1~D7): the user's exits from a stopped cross delivery, and the bounds of its quiet waits.
// Decision I: nothing is sent again automatically; '다시 보내기(중복될 수 있음)' sends only when the user presses it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkflowEngine } from "../server/engine.ts";
import { CROSS_PLAN } from "../server/start-instructions.ts";
import { FAILURE_LINK_DEFERRALS, RESEND_PREFIX, UNLINKED_FAILURE } from "../server/delivery-exits.ts";
import { executorSelectionSchema } from "../shared/executor-selection.ts";
import { reviewSelectionSchema } from "../shared/plan-review.ts";
import { applySelectionBatch } from "../server/executor-selection.ts";
import { block, choice, fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

const RESULT = block("result", { summary: "새 전달의 구현 결과" });
const OLD_RESULT = block("result", { summary: "옛 전달의 늦은 결과" });
const waiting = reason => ({ kind: "waiting", reason });
const settled = (deliveryId, turnId, text = RESULT) => ({
  kind: "settled", receiptId: deliveryId, turnId, outcome: "completed",
  history: { key: `${turnId}-response`, text, failed: null, messageIds: [deliveryId] },
});
const model = { provider: "codex", model: "builder", thinking: "high" };

/** The 교차개발 start as beginDevelopment stores it (cross-development-12.test.mjs `begin`). */
async function begin(f) {
  const startChoice = { version: 12, method: "cross", build: "single", model, review: null, placement: "wait",
    scope: "교차개발 범위", requestId: "cross-exits" };
  const engine = f.engine;
  await engine.serial(async () => {
    const w = (await engine.db()).workflows.find(row => row.id === f.id);
    const draft = executorSelectionSchema.parse({});
    await applySelectionBatch(draft, startChoice.model, provider => engine.executorChoice.catalog(w, provider));
    engine.newPushPhase(w);
    Object.assign(w, {
      pushTargets: [], startChoice, goal: startChoice.scope, brainstorm: false, singlePlan: null, wantsFederation: false,
      status: "active", asker: null, mode: "federated", selectionDraft: draft,
      reviewSelection: reviewSelectionSchema.parse({ enabled: false }), implementationReserved: true,
      reservedPlacement: startChoice.placement,
    });
    engine.queue(w, "plan", CROSS_PLAN("single", startChoice.scope), "plan");
    engine.touch(w, "개발 시작을 접수했습니다.");
    await engine.save();
    await engine.advance(w);
  });
  await f.settle();
}

/**
 * A task whose executor instruction is out and protected; reads answer by delivery ID through `set`. `cross` builds a
 * contract 12 교차개발 task, otherwise a contract 9 연합개발 task as result-wait-limit.test.mjs does.
 */
async function start(t, { cross = true } = {}) {
  let now = Date.UTC(2026, 11, 13);
  const f = await fixture(t, cross ? { mode: "undecided", contract: 12, now: () => now } : { contract: 9, now: () => now });
  const reads = [];
  let observe = () => waiting("running");
  f.port.readDeliveryTurn = async query => { reads.push(query); return observe(query); };
  if (cross) {
    await begin(f);
    await answerMain(f, "plan", "plan");
  } else {
    await f.say("", "plan");
    const holdId = (await f.live()).heldApproval.id;
    await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
    assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId })).ok, true);
    await f.settle();
  }
  const w = await f.live();
  assert.equal(w.pending?.role, "execute", w.detail);
  const executor = w.execute.id;
  const x = {
    f, executor, deliveryId: w.pending.id, reads,
    set: fn => { observe = fn; },
    now: () => now,
    at: value => { now = value; },
    due: async () => { const check = (await f.live()).recoveryCheck; if (check) now = Math.max(now, check.nextCheckAt); },
    toExecutor: () => f.sent.filter(row => row.id === executor),
    reviews: () => f.sent.filter(row => row.id === "A" && /새 전달의 구현 결과|옛 전달의 늦은 결과/.test(row.prompt)),
    view: async () => (await f.engine.list()).workflows.find(row => row.id === f.id),
    control: (action, message = "") => f.engine.control(f.id, action, message),
    idle: () => { f.agents.get(executor).status = "idle"; },
    /** The executor's turn on `id` ends with `text`, read through the protected path. */
    finish: async (id, text, turnId) => {
      const before = observe;
      observe = query => query.deliveryId === id ? settled(id, turnId, text) : before(query);
      f.agents.get(executor).status = "idle";
      await f.engine.deliveryEnded(executor, { turnId, outcome: "completed" });
      await f.settle();
    },
  };
  return x;
}
/** Ticks at each check time until the task leaves `active`; the result wait then stopped at its limit. */
async function stopResultWait(x, reason = "history-incomplete") {
  x.set(() => waiting(reason));
  x.idle();
  for (let i = 0; i < 10; i++) {
    await x.due();
    await x.f.engine.tick();
    if ((await x.f.live()).status !== "active") break;
  }
  const w = await x.f.live();
  assert.deepEqual([w.status, w.asker, w.recoveryCheck?.attempts], ["needs_input", null, 6], w.detail);
  return w;
}

test("D2 a stopped result wait shows its exits; resend_anyway sends once under a new ID; an old late result is never taken", async t => {
  const x = await start(t);
  const { f, deliveryId: old } = x;
  await stopResultWait(x);
  const inspect = t.mock.method(f.port, "inspect");
  const history = t.mock.method(f.port, "history");
  const beforeView = [x.reads.length, f.writes.length, f.sent.length];
  let view = await x.view();
  assert.deepEqual([x.reads.length, f.writes.length, f.sent.length], beforeView);
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(history.mock.callCount(), 0);
  inspect.mock.restore();
  history.mock.restore();
  assert.deepEqual(view.resultWait, { reason: "history-incomplete", duplicate: false });
  assert.equal(view.deliveryUnconfirmed, false, "the protected delivery has no '전달 확인 후 다시 보내기'");
  assert.equal(x.toExecutor().length, 1);

  // The full read still finds no receipt of the old instruction.
  x.set(query => query.deliveryId === old ? waiting("receipt-missing") : waiting("running"));
  const reads = x.reads.length;
  const result = await x.control("resend_anyway");
  assert.equal(result.ok, true);
  assert.equal(x.reads[reads].deliveryId, old, "the history is read once more before anything is sent");
  assert.equal(x.toExecutor().length, 2, "sent once");
  const resent = x.toExecutor().at(-1);
  let w = await f.live();
  assert.notEqual(resent.messageId, old, "a new delivery ID");
  assert.equal(w.pending.id, resent.messageId);
  assert.equal(w.pending.sourcePendingId, old);
  assert.ok(resent.prompt.includes(RESEND_PREFIX(old)), "the resend leads with the prefix naming the old ID");
  assert.ok(resent.prompt.endsWith(`전달 ID: ${resent.messageId}`));
  assert.deepEqual([w.status, w.asker, w.recoveryCheck], ["active", null, null]);
  assert.equal(f.engine.resultDeliveries.get(f.id).deliveryId, resent.messageId, "the new instruction is protected on its own");
  view = await x.view();
  assert.equal(view.resultWait, undefined);

  // A second press does not send again.
  await assert.rejects(x.control("resend_anyway"), /자동으로 확인/);
  assert.equal(x.toExecutor().length, 2);

  // Restart: the new delivery and its protection stay.
  await f.restart();
  w = await f.live();
  assert.equal(w.pending.id, resent.messageId);
  assert.equal(f.engine.resultDeliveries.get(f.id).deliveryId, resent.messageId);

  // The old instruction's late result arrives after the resend: it is not the new delivery's result.
  x.set(query => query.deliveryId === old ? settled(old, "old-late", OLD_RESULT) : waiting("running"));
  x.idle();
  await f.engine.deliveryEnded(x.executor, { turnId: "old-late", outcome: "completed" });
  await f.settle();
  assert.equal(x.reviews().length, 0, "the old turn is not forwarded");
  assert.equal((await f.live()).status, "active");

  await x.finish(resent.messageId, RESULT, "new-turn");
  await f.engine.tick();
  assert.equal(x.reviews().length, 1, "the new delivery's result reaches the planner once");
  assert.match(x.reviews()[0].prompt, /새 전달의 구현 결과/);
  assert.doesNotMatch(x.reviews()[0].prompt, /옛 전달의 늦은 결과/);
  await f.engine.deliveryEnded(x.executor, { turnId: "old-late", outcome: "completed" });
  await f.settle();
  assert.equal(x.reviews().length, 1, "handled once");
  assert.equal(x.toExecutor().length, 2);
});

test("D2 a receipt found on the second read is taken as the result and nothing is sent", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  await stopResultWait(x);
  x.set(() => settled(deliveryId, "late"));
  await x.control("resend_anyway");
  await f.settle();
  const w = await f.live();
  assert.equal(x.toExecutor().length, 1, "not sent again");
  assert.equal(w.status, "active");
  assert.equal(x.reviews().length, 1, "the result reached the planner");
  assert.match(w.lastResult, /새 전달의 구현 결과/);
});

test("D2 a full read that cannot finish resends only when the latest page shows no receipt", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  await stopResultWait(x);
  x.set(() => waiting("history-incomplete"));
  // The fixture's page after the send lists the old ID: received, so refused.
  await assert.rejects(x.control("resend_anyway"), /도착/);
  assert.equal(x.toExecutor().length, 1);
  f.histories.set(x.executor, { text: "", key: "", failed: null, messageIds: [] });
  await x.control("resend_anyway");
  assert.equal(x.toExecutor().length, 2);
  assert.ok(x.toExecutor().at(-1).prompt.includes(RESEND_PREFIX(deliveryId)));
});

test("D7 resend_anyway refusals: running executor, a running or received turn, a proven duplicate, a child assignment", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  await stopResultWait(x);
  const before = structuredClone(await f.live());
  f.agents.get(x.executor).status = "running";
  await assert.rejects(x.control("resend_anyway"), /실행 중/);
  x.idle();
  f.agents.get(x.executor).permission = true;
  await assert.rejects(x.control("resend_anyway"), /권한 응답/);
  f.agents.get(x.executor).permission = false;
  x.set(() => waiting("running"));
  await assert.rejects(x.control("resend_anyway"), /실행 중입니다/);
  for (const reason of ["turn-ambiguous", "completion-unproven"]) {
    x.set(() => waiting(reason));
    await assert.rejects(x.control("resend_anyway"), /도착/, reason);
  }
  x.set(() => ({ ...waiting("turn-ambiguous"), duplicateTurns: ["t1", "t2"] }));
  await assert.rejects(x.control("resend_anyway"), /세 번째 실행/);
  assert.equal(x.toExecutor().length, 1, "nothing was sent");
  const w = await f.live();
  assert.deepEqual([w.status, w.pending.id, w.recoveryCheck.attempts], [before.status, deliveryId, 6]);
  assert.equal(f.engine.resultDeliveries.get(f.id).deliveryId, deliveryId, "the protection stays");
  // A contract 11 child creation instruction is never sent again.
  w.delegatedExecution = { phase: "executing", generation: 1, assignments: [{ branch: "B0", deliveryId }], evidenceRefs: [] };
  x.set(() => waiting("receipt-missing"));
  await assert.rejects(x.control("resend_anyway"), /자식 생성 지시는 다시 보내지 않습니다/);
  delete w.delegatedExecution;
  // While the wait still counts, the user resumes instead.
  await x.control("resume");
  assert.equal((await f.live()).status, "active");
  await assert.rejects(x.control("resend_anyway"), /자동으로 확인/);
  assert.equal(x.toExecutor().length, 1);
});

test("D7 a proven duplicate still allows accept_result", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  x.set(() => ({ ...waiting("turn-ambiguous"), duplicateTurns: ["t1", "t2"] }));
  x.idle();
  for (let i = 0; i < 10 && (await f.live()).status === "active"; i++) { await x.due(); await f.engine.tick(); }
  assert.equal((await f.live()).status, "needs_input");
  await assert.rejects(x.control("resend_anyway"), /세 번째 실행/);
  f.histories.set(x.executor, { text: RESULT, key: "chosen", failed: null, messageIds: [deliveryId] });
  await x.control("accept_result");
  await f.settle();
  assert.equal(x.reviews().length, 1);
  assert.equal(x.toExecutor().length, 1);
});

test("D3 accept_result takes the executor's last unhandled turn; refusals leave the stop as it was", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  x.idle();
  f.histories.set(x.executor, { text: RESULT, key: "final-turn", failed: null, messageIds: [deliveryId] });
  await assert.rejects(x.control("accept_result"), /자동으로 확인/, "not while the wait is still checked");
  await stopResultWait(x);
  f.histories.set(x.executor, { text: RESULT, key: "failed-turn", failed: "응답 실패", messageIds: [deliveryId] });
  await assert.rejects(x.control("accept_result"), /받을 수 없습니다/);
  (await f.live()).processed.push("handled-turn");
  f.histories.set(x.executor, { text: RESULT, key: "handled-turn", failed: null, messageIds: [deliveryId] });
  await assert.rejects(x.control("accept_result"), /이미 처리/);
  f.agents.get(x.executor).status = "running";
  f.histories.set(x.executor, { text: RESULT, key: "final-turn", failed: null, messageIds: [deliveryId] });
  await assert.rejects(x.control("accept_result"), /응답 중/);
  let w = await f.live();
  assert.deepEqual([w.status, w.pending.id], ["needs_input", deliveryId]);
  assert.equal(f.engine.resultDeliveries.get(f.id).deliveryId, deliveryId);
  x.idle();
  await x.control("accept_result");
  await f.settle();
  w = await f.live();
  assert.equal(w.status, "active");
  assert.ok(w.processed.includes("final-turn"));
  assert.equal(x.reviews().length, 1, "the planner reviews the taken result");
  assert.match(w.lastResult, /새 전달의 구현 결과/);
  assert.notEqual(f.engine.resultDeliveries.get(f.id)?.deliveryId, deliveryId, "the old protection is closed");
  assert.equal(x.toExecutor().length, 1, "nothing was sent to the executor");
  await assert.rejects(x.control("accept_result"), /자동으로 확인|결과로 받을 구현 지시가 없습니다/);
});

test("D3 accept_result never takes a turn from before the stopped instruction; the stop stays as it was", async t => {
  const x = await start(t);
  const { f, deliveryId } = x;
  await stopResultWait(x);
  const before = structuredClone(await f.live());
  // The executor's latest turn does not follow this instruction (the instruction never arrived).
  f.histories.set(x.executor, { text: RESULT, key: "earlier-turn", failed: null, messageIds: ["earlier-request"] });
  await assert.rejects(x.control("accept_result"),
    /^Error: 구현 대화에 이 지시 뒤의 응답이 없습니다\. 구현 대화를 확인하거나 '다시 보내기'를 쓰세요\.$/);
  let w = await f.live();
  assert.deepEqual([w.status, w.asker, w.pending.id, w.inbox, w.recoveryCheck], [before.status, before.asker, deliveryId, before.inbox, before.recoveryCheck]);
  assert.ok(!w.processed.includes("earlier-turn"));
  assert.equal(f.engine.resultDeliveries.get(f.id).deliveryId, deliveryId, "the protection stays");
  assert.equal(x.reviews().length, 0);
  // A turn after the instruction is taken.
  f.histories.set(x.executor, { text: RESULT, key: "after-turn", failed: null, messageIds: ["earlier-request", deliveryId] });
  await x.control("accept_result");
  await f.settle();
  w = await f.live();
  assert.ok(w.processed.includes("after-turn"));
  assert.equal(x.reviews().length, 1);
});

for (const cross of [true, false]) {
  test(`D5 the result wait and an unlinked failure ${cross ? "count apart in 교차개발, so the bound still stops" : "keep resetting each other outside 교차개발, as before"}`, async t => {
    const x = await start(t, { cross });
    const { f } = x;
    const w = await f.live();
    const calls = [];
    for (let i = 0; i < 12 && w.status === "active"; i++) {
      if (w.recoveryCheck) x.at(Math.max(x.now(), w.recoveryCheck.nextCheckAt));
      const kind = i % 2 ? "unlinked" : "result";
      if (kind === "result") f.engine.deferResultWait(w, "history-incomplete");
      else f.engine.deferUnlinkedFailure(w, UNLINKED_FAILURE.turn);
      calls.push([kind, w.recoveryCheck.attempts]);
    }
    if (cross) {
      assert.deepEqual(calls.filter(([kind]) => kind === "result").map(([, n]) => n), [1, 2, 3, 4, 5, 6]);
      assert.deepEqual(calls.filter(([kind]) => kind === "unlinked").map(([, n]) => n), [1, 2, 3, 4, 5]);
      assert.deepEqual([w.status, w.asker], ["needs_input", null]);
      assert.ok(w.recoveryCheck.reason.startsWith("구현 결과 확인 대기"), w.recoveryCheck.reason);
      assert.deepEqual((await x.view()).resultWait, { reason: "history-incomplete", duplicate: false });
    } else {
      // As before: the unlinked failure is not bounded here, and each switch starts the result wait from zero again.
      assert.ok(calls.filter(([kind]) => kind === "result").every(([, n]) => n === 1), JSON.stringify(calls));
      assert.equal(w.status, "active");
      assert.equal(w.recoveryCheck.waits, undefined);
    }
  });
}

test("D6 on a paused task replan and accept_plan_response only record the choice; the resume goes on", async t => {
  for (const action of ["replan", "accept_plan_response"]) {
    const p = await planIssue(t);
    assert.equal((await p.engine.control(p.id, "pause")).ok, true);
    const before = p.sent.length;
    const result = await p.engine.control(p.id, action);
    assert.match(result.detail, /일시정지 상태라 재개하면 이어집니다\.$/, action);
    let w = await p.state();
    assert.equal(w.status, "paused", action);
    assert.equal(w.planIssue, null);
    assert.equal(p.sent.length, before, `${action}: nothing goes out while paused`);
    assert.equal((await p.engine.control(p.id, "resume")).ok, true);
    w = await p.state();
    assert.notEqual(w.status, "paused");
    if (action === "replan") assert.ok(p.sent.slice(before).some(row => row.id === "A" && /계획을 다시 내 주세요/.test(row.prompt)));
    else assert.ok(p.sent.slice(before).some(row => row.id !== "A" && /보존된 계획의 구현 지시/.test(row.prompt)),
      "the kept plan went on to the executor after the resume");
  }
});

for (const cross of [true, false]) {
  test(`D4 a second unstructured question ${cross ? "stops 교차개발 visibly" : "keeps 연합개발 waiting as before"}; answer_executor answers it once`, async t => {
    const x = await start(t, { cross });
    const { f, deliveryId } = x;
    await x.finish(deliveryId, block("input", { next: "내보내기 형식을 정해 주세요?" }), "q1");
    assert.equal(x.toExecutor().length, 2, "one structure repair request");
    const repair = x.toExecutor().at(-1);
    assert.match(repair.messageId, /^coordination-/);
    let view = await x.view();
    assert.equal(view.executorQuestion, true);
    assert.equal(view.status, "active");
    await x.finish(repair.messageId, block("input", { next: "형식을 정해 주세요?" }), "q2");
    let w = await f.live();
    assert.equal(x.toExecutor().length, 2, "no third message by itself");
    if (cross) {
      assert.deepEqual([w.status, w.asker], ["needs_input", null]);
      assert.match(w.detail, /두 번 구조화하지 못했습니다.*구현 담당에게 답 보내기/);
      await f.restart();
      w = await f.live();
      assert.equal(w.status, "needs_input", "the stop survives a restart");
    } else {
      assert.equal(w.status, "active");
      assert.equal(w.detail, "구조화된 사용자 결정 질문의 등록을 기다립니다.");
    }
    view = await x.view();
    assert.equal(view.executorQuestion, true, "the answer exit is offered");
    await assert.rejects(x.control("answer_executor", "   "), /답을 입력/);
    await x.control("answer_executor", "CSV로 해 주세요");
    assert.equal(x.toExecutor().length, 3, "the answer went once");
    const answer = x.toExecutor().at(-1);
    assert.match(answer.messageId, /^coordination-/);
    assert.notEqual(answer.messageId, repair.messageId);
    assert.match(answer.prompt, /사용자 답변:\nCSV로 해 주세요/);
    w = await f.live();
    assert.deepEqual([w.status, w.asker], ["active", null]);
    assert.equal((await x.view()).executorQuestion, undefined);
    await assert.rejects(x.control("answer_executor", "CSV로 해 주세요"), /기다리는 질문이 없습니다/, "a second click sends nothing");
    assert.equal(x.toExecutor().length, 3);
    await x.finish(answer.messageId, RESULT, "final");
    await f.engine.tick();
    assert.equal(x.reviews().length, 1, "the result read on the answer's ID reaches the planner");
  });
}

test("D5 an unlinked failure stops 교차개발 after the bounded checks; resume counts again", async t => {
  let now = Date.UTC(2026, 11, 13);
  const f = await fixture(t, { mode: "undecided", contract: 12, now: () => now });
  f.port.readDeliveryTurn = async () => waiting("running");
  await begin(f);
  let w = await f.live();
  assert.deepEqual([w.pending.role, w.pending.stage], ["plan", "sent"]);
  f.agents.get("A").status = "idle";
  await f.engine.deferredFailure("A", "turn-x", "응답 실패");
  const counts = [];
  for (let i = 0; i < 10; i++) {
    const check = (await f.live()).recoveryCheck;
    if (check) now = Math.max(now, check.nextCheckAt);
    await f.engine.tick();
    w = await f.live();
    counts.push(w.recoveryCheck?.attempts ?? 0);
    if (w.status !== "active") break;
  }
  assert.deepEqual(counts.slice(0, FAILURE_LINK_DEFERRALS), [1, 2, 3, 4, 5]);
  assert.deepEqual([w.status, w.asker], ["needs_input", null]);
  assert.match(w.detail, /실패 이벤트와 전달된 턴의 연결을 확인하지 못했습니다.*5회 미룬 뒤 자동 확인을 멈췄습니다/);
  // The stop survives a restart and further ticks.
  await f.restart();
  for (let i = 0; i < 3; i++) { now += 2 * 60 * 60_000; await f.engine.tick(); }
  w = await f.live();
  assert.equal(w.status, "needs_input");
  const sent = f.sent.length;
  await f.engine.control(f.id, "resume");
  w = await f.live();
  assert.equal(w.status, "active");
  assert.equal(w.inbox, null, "the seen failure is set aside by the resume");
  assert.equal(f.sent.length, sent, "nothing is sent again");
});

test("D5 other contracts defer an unlinked failure as before, without a bound", async t => {
  let now = Date.UTC(2026, 11, 13);
  const f = await fixture(t, { contract: 9, now: () => now });
  const w = await f.live();
  w.status = "active";
  const reason = "실패 이벤트와 전달된 턴의 연결을 확인하지 못했습니다. 대화의 오류·전달 내역을 확인하세요.";
  for (let i = 1; i <= 8; i++) {
    f.engine.deferUnlinkedFailure(w, reason);
    assert.deepEqual([w.status, w.recoveryCheck.attempts], ["active", i]);
    // As before, an early call defers again.
    if (i % 2) now = w.recoveryCheck.nextCheckAt;
  }
});

/** A planIssue through the real lifecycle (plan-issue-resume.test.mjs `issue`), on a contract 2 task. */
async function planIssue(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "cross-delivery-exits-"));
  const file = path.join(dir, "fixture-db.json");
  const agents = new Map([["A", { id: "A", workspaceId: "ws", projectId: "project", cwd: dir, title: "Plan issue",
    status: "idle", archived: false, permission: false, usage: 0, config: { provider: "codex/planner", thinkingOptionId: "medium" } }]]);
  const sent = [], histories = new Map();
  const port = {
    inspect: async id => agents.get(id) ?? null,
    projectName: async () => "Fixture", workspaceName: async () => "Fixture", rename: async () => {},
    quotaAccount: async () => null, quotaAvailable: async () => null,
    history: async id => histories.get(id) ?? { text: "", key: "", messageIds: [], failed: null },
    create: async (w, role, member) => { agents.set(member.id, { ...agents.get("A"), id: member.id, config: member.config, status: "idle" }); return "ws"; },
    send: async (id, prompt, messageId) => { sent.push(structuredClone({ id, prompt, messageId })); agents.get(id).status = "running"; },
  };
  let engine;
  const install = () => { engine = new WorkflowEngine(file, port); };
  install();
  await engine.configure({ ...await engine.settings(), autoPinStarted: false, autoArchivePushed: false,
    autoResumeTransient: false, autoResumeQuota: false, titleMarker: false, maxCycles: 20, maxTurns: 50 });
  const id = await engine.enroll(agents.get("A"), agents.get("A").config, {}, "federated", true, 2);
  const state = async () => JSON.parse(await readFile(file, "utf8")).workflows[0];
  const plain = (status, next = "보존된 계획의 구현 지시") =>
    `<paseo-workflow>${JSON.stringify({ status, summary: status, next, handoff: "격리 재현", checks: [] })}</paseo-workflow>`;
  t.after(async () => { await engine.close(); await rm(dir, { recursive: true, force: true }); });
  const text = plain("note");
  histories.set("A", { text, key: "note-0", failed: null, messageIds: [] });
  await engine.ended("A", "note-0", text, null, "fixture goal", false, "", false, []);
  await engine.control(id, "pause");
  await engine.control(id, "resume");
  const pending = (await state()).pending;
  assert.deepEqual([pending.role, pending.stage], ["plan", "sent"]);
  const key = "preserved", planText = plain("plan");
  agents.get("A").status = "idle";
  histories.set("A", { key, text: planText, failed: null, messageIds: [] });
  await engine.ended("A", key, planText, null, "", false, "추가 지시", false, ["steer"]);
  const w = await state();
  assert.equal(w.status, "needs_input");
  assert.equal(w.planIssue.response.key, key);
  return { id, sent, histories, agents, state, key, pending, get engine() { return engine; },
    restart: async () => { await engine.close(); install(); await engine.list(); } };
}

test("D6 replan asks for the plan again in one step even while the request is still sending", async t => {
  const p = await planIssue(t);
  const live = (await p.engine.db()).workflows[0];
  live.pending.stage = "sending";
  await p.engine.save();
  await p.restart();
  const view = (await p.engine.list()).workflows[0];
  assert.equal(view.planIssue.key, p.key, "the kept response survives a restart and is shown");
  // The old two-step escape still refuses a message here.
  await assert.rejects(p.engine.control(p.id, "resume", "추가 지시"), /전달 중인 요청/);
  const before = p.sent.length;
  await p.engine.control(p.id, "replan");
  const toPlanner = p.sent.slice(before).filter(row => row.id === "A");
  assert.equal(toPlanner.length, 1, "one plan request");
  assert.match(toPlanner[0].prompt, /계획을 다시 내 주세요/);
  const w = await p.state();
  assert.equal(w.planIssue, null);
  assert.ok(w.processed.includes(p.key), "the kept response is dropped for good");
  assert.equal(w.status, "active");
  await assert.rejects(p.engine.control(p.id, "replan"), /보존한 계획 응답이 없습니다/);
});

test("D6 accept_plan_response takes the kept response as the answer", async t => {
  const p = await planIssue(t);
  const before = p.sent.length;
  await p.engine.control(p.id, "accept_plan_response");
  const w = await p.state();
  assert.equal(w.planIssue, null);
  assert.ok(w.processed.includes(p.key), "the kept response was handled");
  assert.notEqual(w.status, "needs_input", w.detail);
  assert.ok(p.sent.slice(before).some(row => row.id !== "A" && /보존된 계획의 구현 지시/.test(row.prompt)),
    "the kept plan went on to the executor");
  await assert.rejects(p.engine.control(p.id, "accept_plan_response"), /보존한 계획 응답이 없습니다/);
});

test("D6 accept_plan_response refuses when another request follows the kept response", async t => {
  const p = await planIssue(t);
  const live = (await p.engine.db()).workflows[0];
  live.pending = { ...live.pending, id: "another-request" };
  await assert.rejects(p.engine.control(p.id, "accept_plan_response"), /다른 요청/);
  assert.equal((await p.engine.db()).workflows[0].planIssue.response.key, p.key, "nothing changed");
});
