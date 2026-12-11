import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { world, document, received, containing, verdict, block, choice } from './follow-up-fixture.mjs';

/**
 * AT6-14..16: the follow-up channel shares the engine's delivery, turn counting and recovery. Every count here is
 * read from what the fake conversations received; nothing is inferred from the engine's own records.
 */
const HOUR = 3_600_000;
const transient = 'API Error: 529 overloaded_error';
const quota = role => role === 'plan' ? "You've hit your 5-hour limit · resets 8pm (Asia/Seoul)" : "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Oct 14th, 2026 9:36 PM.";

async function clocked(t, options = {}) {
  let time = Date.UTC(2026, 9, 14, 0, 0);
  const x = await world('general', t, { now: () => time, ...options });
  await x.f.engine.configure({ ...(await x.f.engine.settings()), autoResumeTransient: true, autoResumeQuota: true });
  return Object.assign(x, { advance: ms => { time += ms; } });
}
/** One answer of the follow-up channel's addressee that is not a status block, or that is a failed turn. */
async function answerRaw(f, agentId, { text = '', failed = null, id, key } = {}) {
  const w = await f.live(), messageId = id ?? w.followUp?.pending?.id, turn = key ?? `raw-${f.sent.length}-${Math.random()}`;
  f.agents.get(agentId).status = failed ? 'error' : 'idle';
  f.histories.set(agentId, { text, key: turn, failed, messageIds: messageId ? [messageId] : [] });
  await f.engine.ended(agentId, turn, text, failed, '', false, '', false, messageId ? [messageId] : []);
  await f.settle();
}
const quiet = async x => { for (let i = 0; i < 3; i++) await x.f.engine.tick(); };

async function failedReviewReceipt(t, failed = quota('reviewer')) {
  const x = await clocked(t), { f } = x;
  await x.submit([], '한도 뒤 영수증 확인');
  const reviewer = await x.reviewer(), pending = (await x.follow()).pending;
  const turnId = 'failed-reviewer-turn';
  const history = { key: 'failed-reviewer-result', turnId, text: '', failed, messageIds: [pending.id],
    messageTurns: { [pending.id]: turnId } };
  const failure = { kind: 'settled', receiptId: pending.id, turnId, outcome: 'failed', history };
  f.agents.get(reviewer).status = 'error';
  f.histories.set(reviewer, history);
  const reads = [];
  let readWithoutHook = query => query.deliveryId === pending.id && query.ended?.turnId === turnId
    ? failure : { kind: 'waiting', reason: 'completion-unproven' };
  f.port.readDeliveryTurn = async query => {
    reads.push(query);
    return reads.length === 1 ? failure : readWithoutHook(query);
  };
  await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'failed' }, { message: failed });
  const state = await f.live();
  assert.equal(state.status, 'paused');
  assert.ok(state.quotaPause?.retryAt || state.transientPause?.nextCheckAt);
  assert.equal(state.followUp.pending.id, pending.id);
  return { ...x, reviewer, pending, reads, failure, setReadWithoutHook: read => { readWithoutHook = read; } };
}

test('a quota recovery reads the failed attempt and sends one new delivery ID in the same reviewer round', async t => {
  const x = await failedReviewReceipt(t), { f, reviewer, pending } = x;
  const before = [received(f, reviewer).length, received(f, x.planner).length];
  const reservation = (await f.live()).quotaPause;
  await f.engine.started(reviewer);
  assert.equal((await f.live()).quotaPause, reservation, 'a turn without a receipt does not consume the reservation');
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'retry' })).ok, false);
  await quiet(x);
  assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], before);
  x.advance(24 * HOUR);
  await quiet(x);
  assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], [before[0] + 1, before[1]]);
  assert.notEqual(received(f, reviewer).at(-1).messageId, pending.id);
  assert.equal((await x.follow()).round, 1);
  assert.ok(x.reads.some(query => query.deliveryId === pending.id && query.ended?.outcome === 'failed'));
  assert.equal((await x.follow()).pending.sourcePendingId, pending.id);
});

async function completeRetry(x, attemptId) {
  const { f, reviewer, pending } = x;
  const turnId = 'successful-retry-turn';
  const history = { key: 'successful-retry-result', turnId, text: block('result', { planReview: verdict(pending.hash) }),
    failed: null, messageIds: [attemptId], messageTurns: { [attemptId]: turnId } };
  f.agents.get(reviewer).status = 'idle';
  x.setReadWithoutHook(query => query.deliveryId === attemptId
    ? { kind: 'settled', receiptId: attemptId, turnId, outcome: 'completed', history }
    : { kind: 'waiting', reason: 'receipt-missing' });
  await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
  await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
  assert.equal((await f.live()).processed.filter(key => key === history.key).length, 1);
  return history;
}

test('quota recovery keeps an unreadable attempt and consumes the new attempt verdict only after a proven failure', async t => {
  const x = await failedReviewReceipt(t), { f, reviewer, pending, failure } = x;
  const before = [received(f, reviewer).length, received(f, x.planner).length];
  x.setReadWithoutHook(() => { throw new Error('injected history outage'); });
  x.advance(24 * HOUR);
  await quiet(x);
  assert.equal((await f.live()).status, 'paused');
  assert.equal((await x.follow()).pending.id, pending.id);
  assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], before);

  x.setReadWithoutHook(query => query.deliveryId === pending.id ? failure : { kind: 'waiting', reason: 'receipt-missing' });
  x.advance(24 * HOUR);
  await quiet(x);
  const attemptId = received(f, reviewer).at(-1).messageId;
  assert.notEqual(attemptId, pending.id);
  await completeRetry(x, attemptId);
  await f.restart(); await quiet(x);
  assert.equal((await x.follow()).verdict.verdict, 'APPROVED');
  assert.equal((await x.follow()).round, 1);
  assert.equal((await f.live()).quotaPause, null);
  assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], [before[0] + 1, before[1] + 1]);
});

test('a transient retry uses the persisted exact failure identity after restart', async t => {
  const x = await failedReviewReceipt(t, transient), { f, reviewer, pending } = x;
  const before = received(f, reviewer).length;
  await f.restart(); await quiet(x);
  assert.equal(received(f, reviewer).length, before);
  x.advance(24 * HOUR);
  await quiet(x);
  assert.equal(received(f, reviewer).length, before + 1);
  assert.notEqual(received(f, reviewer).at(-1).messageId, pending.id);
  assert.equal((await x.follow()).round, 1);
});

for (const [reservation, failure] of [['quotaPause', quota('reviewer')], ['transientPause', transient]]) {
  test(`${reservation} stops after five unproven review reads and preserves the receipt for later recovery`, async t => {
    const x = await failedReviewReceipt(t, failure), { f, reviewer, pending, reads } = x;
    const before = [received(f, reviewer).length, received(f, x.planner).length], readCount = reads.length;
    x.setReadWithoutHook(() => ({ kind: 'waiting', reason: 'turn-ambiguous' }));
    for (let attempt = 1; attempt <= 5; attempt++) {
      x.advance(24 * HOUR);
      await quiet(x);
      assert.equal(reads.length, readCount + attempt);
      assert.equal((await f.live()).status, attempt < 5 ? 'paused' : 'needs_input');
    }
    const stopped = await f.live();
    assert.equal(stopped.asker, 'reviewer');
    assert.match(stopped.detail, /turn-ambiguous.*후속 검토 재시도/);
    assert.equal(stopped[reservation]?.sourcePendingId, pending.id);
    assert.deepEqual(stopped.followUp.pending, pending);
    assert.equal(stopped.followUp.verdict, null);

    await f.restart();
    x.advance(24 * HOUR);
    await quiet(x);
    assert.equal(reads.length, readCount + 5, 'the automatic lookup stays stopped across restart');
    assert.equal((await f.live())[reservation]?.sourcePendingId, pending.id);
    assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], before);

    x.setReadWithoutHook(query => query.deliveryId === pending.id ? x.failure : { kind: 'waiting', reason: 'receipt-missing' });
    assert.ok((await f.engine.followUpAction({ id: f.id, action: 'retry' })).ok);
    const attemptId = received(f, reviewer).at(-1).messageId;
    assert.notEqual(attemptId, pending.id);
    await completeRetry(x, attemptId);
    assert.equal((await x.follow()).verdict?.verdict, 'APPROVED');
    assert.equal((await f.live())[reservation], null);
    assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], [before[0] + 1, before[1] + 1]);
  });
}

for (const stop of ['automatic quota recovery off', 'user pause']) {
  test(`a pending reviewer receipt preserves ${stop}`, async t => {
    const x = await failedReviewReceipt(t), { f, reviewer, pending } = x;
    if (stop === 'user pause') await f.engine.control(f.id, 'pause');
    else await f.engine.configure({ ...(await f.engine.settings()), autoResumeQuota: false });
    const before = [received(f, reviewer).length, received(f, x.planner).length];
    x.advance(24 * HOUR);
    await quiet(x);
    assert.equal((await f.live()).status, 'paused');
    assert.equal((await x.follow()).pending.id, pending.id);
    assert.equal((await x.follow()).verdict, null);
    assert.deepEqual([received(f, reviewer).length, received(f, x.planner).length], before);
  });
}

for (const [name, failure] of [['a transient error', () => transient], ['a usage limit', quota]]) {
  test(`AT6-15 ${name} in the reviewer turn and in the pass-recording turn resumes with no user action`, async t => {
    const x = await clocked(t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer(), planner = x.planner;
    const b = (await x.follow()).version.hash;
    assert.equal(containing(f, reviewer, b).length, 1);
    const sentBefore = f.sent.length;
    await answerRaw(f, reviewer, { failed: failure('reviewer') });
    let state = await f.live();
    assert.equal(state.status, 'paused', 'the engine recovery owns the wait');
    assert.ok(state.quotaPause || state.transientPause, 'a recovery record was kept');
    assert.equal(state.followUp.stage, 'reviewing');
    assert.equal(state.followUp.round, 1);
    assert.equal(f.sent.length, sentBefore, 'nothing is sent before the schedule says so');
    await quiet(x);
    assert.equal(f.sent.length, sentBefore, 'ticks before the due time send nothing');
    x.advance(24 * HOUR);
    await quiet(x);
    assert.equal(containing(f, reviewer, b).length, 2, 'the same review request is sent again, once');
    assert.equal((await x.follow()).round, 1, 'the retry uses no further round');
    assert.equal((await x.follow()).pending.stage, 'sent');
    await x.verdictFor(true);
    await writeFile(doc, 'c-본문');
    await x.resubmit([doc], 'C 지시');
    await x.verdictFor(false);
    // The planner's recording turn fails the same way.
    await answerRaw(f, planner, { failed: failure('plan') });
    state = await f.live();
    assert.equal(state.status, 'paused');
    assert.equal(state.followUp.stage, 'revising');
    const plannerBefore = received(f, planner).length, reviewerBefore = received(f, reviewer).length;
    x.advance(24 * HOUR);
    await quiet(x);
    assert.equal(received(f, planner).length, plannerBefore + 1, 'only the recording request is sent again');
    assert.equal(received(f, reviewer).length, reviewerBefore, 'a planner failure never becomes a new review');
    assert.equal((await x.follow()).round, 2);
    await x.record(); await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'delivered');
    assert.equal(state.round, 2);
    assert.equal(containing(f, target, 'C 지시').length, 1);
    assert.equal(containing(f, target, 'B 지시').length, 0);
    assert.equal((await f.live()).status, 'active');
    await quiet(x);
    assert.equal(containing(f, target, 'C 지시').length, 1);
  });
}

test('AT6-15 a failure that needs a person: the retry sends the same message and uses no round', async t => {
  const x = await clocked(t), { f, target } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  const reviewer = await x.reviewer(), planner = x.planner;
  await x.verdictFor(false);
  const record = (await x.follow()).pending.prompt;
  const reviewerCount = received(f, reviewer).length;
  await answerRaw(f, planner, { failed: 'invalid request: the conversation was archived by a person' });
  let state = await f.live();
  assert.equal(state.status, 'needs_input');
  assert.equal(state.asker, 'plan');
  assert.equal(state.followUp.stage, 'revising', 'the stage is kept');
  assert.match(state.detail, /응답이 실패했습니다/);
  assert.equal(state.followUp.pending.purpose, 'record', 'the failed message waits for the retry');
  const plannerCount = received(f, planner).length;
  await quiet(x);
  assert.equal(received(f, planner).length, plannerCount, 'nothing goes out while a person has to decide');
  // The person looked at the conversation and it is usable again.
  f.agents.get(planner).status = 'idle';
  const result = await f.engine.followUpAction({ id: f.id, action: 'retry' });
  assert.equal(result.ok, true);
  await quiet(x);
  const again = received(f, planner).slice(plannerCount);
  assert.equal(again.length, 1);
  assert.ok(again[0].prompt.includes(record), 'the same request, not a new review');
  assert.equal(received(f, reviewer).length, reviewerCount, 'the reviewer received nothing more');
  state = await x.follow();
  assert.equal(state.round, 1);
  assert.equal(state.stage, 'revising');
  await x.record(); await f.engine.tick();
  assert.equal((await x.follow()).stage, 'delivered');
  assert.equal(containing(f, target, 'B 지시').length, 1);
});

test('AT6-15 a reviewer turn that fails for a person to settle is sent again as the same review, not as a second round', async t => {
  const x = await clocked(t), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  const reviewer = await x.reviewer(), b = (await x.follow()).version.hash;
  await answerRaw(f, reviewer, { failed: 'invalid request: not retryable by itself' });
  assert.equal((await f.live()).status, 'needs_input');
  assert.equal((await x.follow()).round, 1);
  f.agents.get(reviewer).status = 'idle';
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'retry' })).ok, true);
  await quiet(x);
  assert.equal(containing(f, reviewer, b).length, 2);
  assert.equal((await x.follow()).round, 1);
  assert.equal((await x.follow()).stage, 'reviewing');
});

test('AT6-14 follow-up deliveries count against maxTurns and stop at the existing limit wait', async t => {
  const x = await world('general', t), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  const turns = (await f.live()).turns;
  // Two deliveries fit (review B, record the verdict); the third would be the second review.
  await f.engine.configure({ ...(await f.engine.settings()), maxTurns: turns + 2 });
  await x.submit([doc], 'B 지시');
  assert.equal((await f.live()).turns, turns + 1, 'the review delivery is counted');
  await x.verdictFor(true);
  assert.equal((await f.live()).turns, turns + 2, 'the planner delivery is counted');
  const reviewer = await x.reviewer(), planner = x.planner;
  const counts = [received(f, reviewer).length, received(f, planner).length, received(f, x.target).length];
  await writeFile(doc, 'c-본문');
  await x.resubmit([doc], 'C 지시');
  let state = await f.live();
  assert.equal(state.status, 'paused');
  assert.match(state.detail, /왕복 한도/);
  assert.equal(state.followUp.pending.stage, 'queued', 'the second review waits');
  assert.equal(state.followUp.round, 1, 'an undelivered review uses no round');
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.deepEqual([received(f, reviewer).length, received(f, planner).length, received(f, x.target).length], counts, 'no further delivery at the limit');
  // The user's resume grants a fresh budget; the held review goes out exactly once.
  await f.engine.control(f.id, 'resume');
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, reviewer, 'C 지시').length, 1);
  assert.equal((await x.follow()).round, 2);
});

test('AT6-14 a planner that keeps answering without a readable status block is asked once more, then a person decides', async t => {
  const x = await world('general', t), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  await x.verdictFor(true);
  const planner = x.planner, before = received(f, planner).length;
  await answerRaw(f, planner, { text: '상태 블록 없이 말만 합니다.' });
  assert.equal(received(f, planner).length, before + 1, 'one repeated request');
  assert.equal((await f.live()).status, 'active');
  await answerRaw(f, planner, { text: '이번에도 블록이 없습니다.' });
  const state = await f.live();
  assert.equal(state.status, 'needs_input', 'after the single repeat a person decides');
  assert.match(state.followUp.reason, /상태 블록/);
  for (let i = 0; i < 4; i++) await f.engine.tick();
  assert.equal(received(f, planner).length, before + 1, 'no endless re-asking');
  // A planner turn that never carried followUpReview on a resubmission request behaves the same way.
  f.agents.get(planner).status = 'idle';
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'retry' })).ok, true);
  await quiet(x);
  assert.equal(received(f, planner).length, before + 2, 'the retry is one more send of the same request');
});

test('AT6-14 a resubmission request answered without followUpReview is repeated once, then a person decides', async t => {
  const x = await world('general', t), { f, target } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  await x.verdictFor(false);
  // The document changes after the review, before the pass reaches the executor.
  await writeFile(doc, 'changed-본문');
  await x.record(); await f.engine.tick();
  assert.equal((await x.follow()).stage, 'replace');
  const planner = x.planner, asked = received(f, planner).length;
  assert.equal(containing(f, planner, '다시 제출하세요').length, 1, 'the planner was asked to resubmit');
  const noRequest = `<paseo-workflow>${JSON.stringify({ status: 'plan', summary: 's', next: '요청 없는 계획', handoff: 'h', checks: [] })}</paseo-workflow>`;
  await answerRaw(f, planner, { text: noRequest });
  assert.equal(received(f, planner).length, asked + 1, 'one repeated request');
  await answerRaw(f, planner, { text: noRequest });
  const state = await f.live();
  assert.equal(state.status, 'needs_input');
  assert.match(state.followUp.reason, /followUpReview/);
  for (let i = 0; i < 4; i++) await f.engine.tick();
  assert.equal(received(f, planner).length, asked + 1, 'no endless re-asking');
  assert.equal(received(f, target).filter(row => row.prompt.includes('B 지시')).length, 0, 'the held plan never reaches the executor');
});

test('AT6-16 (a) a plan without a review request during a generation is shown at once, never reaches the executor, and the planner is told once', async t => {
  const x = await world('general', t, { running: true }), { f, target } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.unsolicited([doc], 'B 지시');
  const before = await x.follow();
  const executorCount = received(f, target).length;
  await f.say('', 'plan', { next: '요청 없는 새 계획', summary: '요청 없음', handoff: 'h' });
  await f.settle(); await quiet(x);
  let after = await x.follow();
  assert.equal(received(f, target).length, executorCount, 'the executor receives nothing');
  assert.equal(containing(f, target, '요청 없는 새 계획').length, 0);
  assert.deepEqual([after.generation, after.round, after.stage], [before.generation, before.round, before.stage]);
  const view = (await f.engine.list()).workflows.find(row => row.id === f.id).followUp;
  assert.match(view.reason, /followUpReview/, 'the card shows why');
  // The reviewer still holds the channel; the planner's next message from the review carries the notice, once.
  assert.equal(containing(f, x.planner, '전달하지 않았습니다. 새 계획은 검토 요청과 함께 제출하세요').length, 0);
  await x.verdictFor(false);
  assert.equal(containing(f, x.planner, '전달하지 않았습니다. 새 계획은 검토 요청과 함께 제출하세요').length, 1, 'the planner is told once');
  // The planner is answering the recording request with a plan: that is asked again once, without telling the notice again.
  await f.say('', 'plan', { next: '요청 없는 두 번째 계획', summary: '요청 없음', handoff: 'h' });
  await f.settle(); await quiet(x);
  assert.equal(containing(f, x.planner, '전달하지 않았습니다. 새 계획은 검토 요청과 함께 제출하세요').length, 1, 'the notice is not repeated');
  assert.equal(received(f, target).length, executorCount);
  await x.record(); await f.engine.tick();
  after = await x.follow();
  assert.equal(after.stage, 'passed', 'the generation went on undisturbed');
  assert.equal(after.generation, before.generation);
});

test('AT6-16 (a) with the channel idle the planner gets a message of its own', async t => {
  const x = await world('general', t, { running: true }), { f, target } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.unsolicited([doc], 'B 지시');
  await x.verdictFor(false); await x.record(); await f.engine.tick();
  assert.equal((await x.follow()).stage, 'passed', 'held until the running executor is done');
  const executorCount = received(f, target).length, plannerCount = received(f, x.planner).length;
  await f.say('', 'plan', { next: '요청 없는 새 계획', summary: '요청 없음', handoff: 'h' });
  await f.settle(); await quiet(x);
  assert.equal(containing(f, x.planner, '전달하지 않았습니다. 새 계획은 검토 요청과 함께 제출하세요').length, 1);
  assert.equal(received(f, x.planner).length, plannerCount + 1);
  assert.equal(received(f, target).length, executorCount);
  await f.say('', 'plan', { next: '요청 없는 두 번째 계획', summary: '요청 없음', handoff: 'h' });
  await f.settle(); await quiet(x);
  assert.equal(received(f, x.planner).length, plannerCount + 1);
});

test('AT6-16 (b) a pass held by the cycle limit is not delivered, is not shown as delivered, and goes out once after the limit is lifted', async t => {
  const x = await world('general', t), { f, target } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await f.engine.configure({ ...(await f.engine.settings()), maxCycles: (await f.live()).cycles });
  await x.submit([doc], 'B 지시');
  await x.verdictFor(false); await x.record(); await f.engine.tick();
  let state = await f.live();
  assert.equal(state.followUp.stage, 'passed', 'the generation is not "delivered"');
  assert.equal(state.followUp.step, 3);
  assert.equal(state.status, 'paused');
  assert.match(state.detail, /왕복 한도/);
  const counted = received(f, target).length;
  assert.equal(containing(f, target, 'B 지시').length, 0);
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(received(f, target).length, counted, 'nothing arrives while the limit holds');
  assert.equal((await f.live()).pending, null, 'no half-queued instruction is left behind');
  await f.engine.control(f.id, 'resume');
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, 'B 지시').length, 1, 'exactly one delivery after the limit is lifted');
  assert.equal((await x.follow()).stage, 'delivered');
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, 'B 지시').length, 1);
});

for (const reason of ['a later manual turn', 'a lost attempt mapping']) {
  test(`a staged retry ID cannot send after restart with ${reason}`, async t => {
    const x = await failedReviewReceipt(t, transient), { f, reviewer, pending, failure } = x;
    x.advance(24 * HOUR);
    const w = await f.live();
    assert.equal(await f.engine.followUpBeforeRetry(w), true);
    const attempt = w.followUp.pending.id;
    assert.notEqual(attempt, pending.id);
    assert.equal(w.followUp.pending.stage, 'queued');
    if (reason === 'a lost attempt mapping') delete w.followUp.reviewAttempt;
    else f.histories.set(reviewer, { ...failure.history, turnId: 'manual-turn-after-reservation' });
    await f.engine.save();
    const before = received(f, reviewer).length;
    await f.restart(); await quiet(x);
    const after = await x.follow();
    assert.equal(after.pending.id, attempt);
    assert.equal(after.pending.stage, 'queued');
    assert.equal(after.verdict, null);
    assert.equal(after.round, 1);
    assert.equal(received(f, reviewer).length, before);
  });
}

for (const [field, failure] of [['quotaPause', quota('reviewer')], ['transientPause', transient]]) {
  test(`staged retry remains with ${field} across one unavailable latest-turn read, then sends the same staged ID`, async t => {
    const x = await failedReviewReceipt(t, failure), { f, reviewer, pending } = x;
    x.advance(24 * HOUR);
    const w = await f.live();
    assert.equal(await f.engine.followUpBeforeRetry(w), true);
    const staged = w.followUp.pending.id, modelAttempts = w[field].attempts;
    assert.notEqual(staged, pending.id);
    // Quota resumes just far enough to persist active before the process stops.
    if (field === 'quotaPause') w.status = 'active';
    await f.engine.save();

    f.agents.get(reviewer).status = 'idle';
    const history = f.port.history;
    let latestReads = 0;
    f.port.history = async id => {
      if (id !== reviewer) return history(id);
      if (++latestReads === 1) throw new Error('temporarily unavailable');
      return history(id);
    };
    await f.restart();
    const sent = received(f, reviewer).length;
    await f.engine.tick();
    const waiting = await f.live();
    assert.equal(waiting.status, 'paused');
    assert.equal(waiting[field].attempts, modelAttempts);
    assert.equal(waiting.followUp.pending.id, staged);
    assert.equal(waiting.followUp.pending.stage, 'queued');
    assert.equal(waiting.recoveryCheck.attempts, 1);
    assert.match(waiting.detail, /completion-unproven/);
    assert.equal(received(f, reviewer).length, sent);

    x.advance(59_999);
    await f.engine.tick();
    assert.equal(latestReads, 1);
    x.advance(1);
    await f.engine.tick();
    assert.equal(latestReads, 2);
    assert.deepEqual(received(f, reviewer).slice(sent).map(row => row.messageId), [staged]);
    assert.equal((await x.follow()).round, 1);
  });
}

test('an attributable latest different turn leaves a staged review waiting after five checks across restart', async t => {
  const x = await failedReviewReceipt(t, transient), { f, reviewer, failure } = x;
  x.advance(24 * HOUR);
  const w = await f.live();
  assert.equal(await f.engine.followUpBeforeRetry(w), true);
  const staged = w.followUp.pending.id, sent = received(f, reviewer).length;
  await f.engine.save();
  const history = f.port.history;
  let latestReads = 0;
  f.port.history = async id => {
    if (id !== reviewer) return history(id);
    latestReads++;
    return { ...failure.history, turnId: 'later-different-turn' };
  };
  await f.restart();
  for (let i = 0; i < 8; i++) { await f.engine.tick(); x.advance(24 * HOUR); }
  const waiting = await f.live();
  assert.equal(waiting.status, 'needs_input');
  assert.equal(waiting.asker, 'reviewer');
  assert.equal(waiting.recoveryCheck.attempts, 5);
  assert.match(waiting.detail, /later-turn/);
  assert.equal(waiting.followUp.pending.id, staged);
  assert.equal(waiting.followUp.pending.stage, 'queued');
  assert.equal(waiting.followUp.verdict, null);
  assert.equal(latestReads, 5);
  assert.equal(received(f, reviewer).length, sent);
  await f.restart(); await f.engine.tick();
  assert.equal(latestReads, 5);
  assert.equal(received(f, reviewer).length, sent);
});

for (const wait of ['planner question', 'held approval', 'push approval', 'explicit pause', 'unrelated reservation']) {
  test(`a staged reviewer retry respects the existing ${wait}`, async t => {
    const x = await failedReviewReceipt(t, transient), { f, reviewer } = x;
    x.advance(24 * HOUR);
    let w = await f.live();
    assert.equal(await f.engine.followUpBeforeRetry(w), true);
    const set = {
      'planner question'() { w.status = 'needs_input'; w.asker = 'plan'; },
      'held approval'() {
        w.status = 'active';
        w.heldApproval = { id: 1, inboxKey: 'held-plan', decisionHash: 'held-plan-hash', summary: 'held', handoff: '', at: '' };
      },
      'push approval'() { w.status = 'active'; w.pushApprovalPending = true; },
      async 'explicit pause'() { await f.engine.control(f.id, 'pause'); w = await f.live(); },
      'unrelated reservation'() { w.transientPause.sourcePendingId = 'different-review-request'; },
    };
    await set[wait]();
    await f.engine.save();
    await f.restart();
    w = await f.live();
    const before = structuredClone({
      status: w.status, asker: w.asker, heldApproval: w.heldApproval, pushApprovalPending: w.pushApprovalPending,
      pending: w.followUp.pending, attempt: w.followUp.reviewAttempt, reservation: w.transientPause,
    });
    const receives = received(f, reviewer).length, reads = x.reads.length;
    const result = await f.engine.followUpAction({ id: f.id, action: 'retry' });
    assert.equal(result.ok, false);
    assert.equal(await f.engine.followUpBeforeRetry(w), false);
    await f.engine.planReviewGate.followUpStep(w, true);
    await f.engine.deliver(w, w.followUp);
    const after = await f.live();
    assert.deepEqual({
      status: after.status, asker: after.asker, heldApproval: after.heldApproval, pushApprovalPending: after.pushApprovalPending,
      pending: after.followUp.pending, attempt: after.followUp.reviewAttempt, reservation: after.transientPause,
    }, before);
    assert.equal(received(f, reviewer).length, receives);
    assert.equal(x.reads.length, reads);

    if (wait === 'explicit pause') {
      await f.engine.tick();
      assert.equal(received(f, reviewer).length, receives);
      await f.engine.control(f.id, 'resume');
      await f.engine.tick();
      assert.deepEqual(received(f, reviewer).slice(receives).map(row => row.messageId), [before.pending.id]);
    }
  });
}

for (const action of ['retry', 'reviewer']) {
  test(`a staged review resumes with the same reviewer and ID after validation recovers through ${action}`, async t => {
    const x = await failedReviewReceipt(t, transient), { f, reviewer, pending } = x;
    x.advance(24 * HOUR);
    const w = await f.live();
    assert.equal(await f.engine.followUpBeforeRetry(w), true);
    const attempt = w.followUp.pending.id, receivedBefore = received(f, reviewer).length;
    assert.notEqual(attempt, pending.id);
    const reviewerModes = f.port.reviewerModes;
    f.port.reviewerModes = async () => ({ enabled: false, modes: [] });
    await f.engine.save();
    await f.restart();
    await f.engine.tick();
    const blocked = await f.live();
    assert.equal(blocked.status, 'needs_input');
    assert.equal(blocked.asker, 'reviewer');
    assert.equal(blocked.followUp.stage, 'blocked');
    assert.equal(blocked.followUp.verdict, null);
    assert.equal(blocked.followUp.pending.id, attempt);
    assert.equal(blocked.followUp.pending.stage, 'queued');
    assert.equal(blocked.followUp.reviewAttempt.retryOf.agentId, reviewer);
    assert.equal(received(f, reviewer).length, receivedBefore);

    f.port.reviewerModes = reviewerModes;
    await f.restart();
    assert.equal((await f.engine.followUpAction({ id: f.id, action: 'reviewer', ...choice, thinking: 'another' })).ok, false);
    assert.equal((await f.live()).reviewer.id, reviewer);
    assert.equal(received(f, reviewer).length, receivedBefore);
    assert.equal((await f.engine.followUpAction({ id: f.id, action, ...(action === 'reviewer' ? choice : {}) })).ok, true);
    await quiet(x);
    const resumed = await f.live();
    assert.equal(resumed.reviewer.id, reviewer);
    assert.equal(resumed.followUp.round, 1);
    assert.equal(resumed.followUp.pending.id, attempt);
    assert.equal(resumed.followUp.pending.stage, 'sent');
    assert.deepEqual(received(f, reviewer).slice(receivedBefore).map(row => row.messageId), [attempt]);
  });
}

for (const expiry of ['known', 'unknown']) {
  test(`a staged review respects a reviewer quota for a different logical delivery with ${expiry} expiry`, async t => {
    const x = await failedReviewReceipt(t), { f, reviewer } = x;
    x.advance(24 * HOUR);
    const w = await f.live();
    assert.equal(await f.engine.followUpBeforeRetry(w), true);
    const attempt = w.followUp.pending.id, receivedBefore = received(f, reviewer).length;
    w.status = 'active';
    w.quotaPause.sourcePendingId = 'other-review-id';
    w.quotaPause.retryAt = expiry === 'unknown' ? null : Date.UTC(2026, 9, 15, 1);
    const reservation = structuredClone(w.quotaPause);
    await f.engine.save();
    await f.restart();
    await quiet(x);
    assert.equal((await f.engine.followUpAction({ id: f.id, action: 'retry' })).ok, false);
    assert.equal((await f.live()).followUp.pending.id, attempt);
    assert.equal((await f.live()).followUp.pending.stage, 'queued');
    assert.deepEqual((await f.live()).quotaPause, reservation);
    assert.equal(received(f, reviewer).length, receivedBefore);

    if (expiry === 'known') {
      x.advance(HOUR);
      await quiet(x);
      assert.deepEqual(received(f, reviewer).slice(receivedBefore).map(row => row.messageId), [attempt]);
      assert.deepEqual((await f.live()).quotaPause, reservation);
    }
  });
}

for (const [role, detail] of [['plan', '계획 담당의 별도 질문'], ['execute', '구현 담당의 별도 질문']]) {
  test(`canceling a staged review preserves the separate ${role} question`, async t => {
    const x = await failedReviewReceipt(t, transient), { f, reviewer } = x;
    x.advance(24 * HOUR);
    const w = await f.live();
    assert.equal(await f.engine.followUpBeforeRetry(w), true);
    const attempt = w.followUp.pending.id;
    w.status = 'needs_input';
    w.asker = role;
    w.detail = detail;
    const before = f.sent.length;
    await f.engine.save();
    await f.restart();
    assert.equal((await f.engine.followUpAction({ id: f.id, action: 'cancel' })).ok, true);
    await f.engine.tick();
    const canceled = await f.live();
    assert.equal(canceled.followUp.stage, 'canceled');
    assert.equal(canceled.status, 'needs_input');
    assert.equal(canceled.asker, role);
    assert.equal(canceled.detail, detail);
    assert.equal(canceled.transientPause, null);
    assert.equal(f.sent.length, before);
    assert.ok(received(f, reviewer).every(row => row.messageId !== attempt));
  });
}
