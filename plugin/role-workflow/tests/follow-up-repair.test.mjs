import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { world, document, received, containing } from './follow-up-fixture.mjs';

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
