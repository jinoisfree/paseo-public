import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, block, choice } from './brainstorm-fixture.mjs';
import { startWait, startChooses } from '../shared/executor-picker.ts';

// AC12/AC13: the one '검증 통과 시 구현 시작' press works in every review stage, is judged by one server function,
// survives a restart and starts exactly once.

async function reply(f, role, status, extra = {}) {
  const w = await f.live(), a = w[role], key = `start-${role}-${f.sent.length}-${Math.random()}`, text = block(status, extra), id = w.pending?.id;
  f.agents.get(a.id).status = 'idle';
  f.histories.set(a.id, { text, key, failed: null, messageIds: id ? [id] : [] });
  await f.engine.ended(a.id, key, text, null, '', false, '', false, id ? [id] : []);
  await f.settle();
}
/** A contract 10 federated task with a held first plan whose review runs with the stored reviewer. */
async function reviewing(t) {
  const f = await fixture(t, { contract: 10, mode: 'federated' });
  f.port.reviewerModes = async () => ({ enabled: true, modes: ['auto', 'plan'] });
  await f.say('', 'plan');
  await f.engine.selectPlanReview(f.id, { ...choice, enabled: true, holdId: 1 });
  assert.equal((await f.live()).planReview.stage, 'reviewing');
  return f;
}
const press = async (f, extra = {}) =>
  f.engine.selectExecutor(f.id, { ...choice, holdId: (await f.live()).heldApproval?.id, start: true, placement: 'wait', review: { enabled: true, ...choice }, ...extra });
const verdict = async (f, approved = true) => reply(f, 'reviewer', 'result', { planReview: { planHash: (await f.live()).heldApproval.decisionHash, verdict: approved ? 'APPROVED' : 'BLOCKED', findings: approved ? [] : [{ id: 'F1', severity: '차단', text: '누락', evidence: 'x' }] } });
const executors = f => f.created.filter(row => row.role === 'execute').length;

for (const stage of ['reviewing', 'revising']) test(`AC12 pressed while the review is ${stage}: accepted, reserved, then started once at the pass`, async t => {
  const f = await reviewing(t);
  if (stage === 'revising') { await verdict(f); assert.equal((await f.live()).planReview.stage, 'revising'); }
  const view = (await f.engine.list()).workflows.find(row => row.id === f.id);
  assert.deepEqual(view.startWait, [], 'a running review is no reason to keep the button off');
  const result = await press(f);
  assert.equal(result.ok, true, result.detail);
  assert.match(result.detail, /검증을 통과하면/);
  let w = await f.live();
  assert.equal(w.implementationReserved, true);
  assert.equal(w.approvedHold, 0);
  assert.deepEqual(f.created.map(row => row.role), ['reviewer'], 'the review choice sent with the press did not create a second reviewer');
  if (stage === 'reviewing') await verdict(f);
  await reply(f, 'plan', 'note');
  w = await f.live();
  assert.equal(w.approvedHold, 1);
  assert.equal(executors(f), 1);
  await f.engine.tick();
  assert.equal(executors(f), 1, 'a later tick does not start it again');
  assert.equal(f.sent.filter(row => row.id === w.execute.id).length, 1);
});

test('AC12 pressed after the review already passed: the held plan starts at once', async t => {
  const f = await reviewing(t);
  await verdict(f);
  await reply(f, 'plan', 'note');
  let w = await f.live();
  assert.equal(w.planReview.stage, 'passed');
  assert.equal(w.execute, null, 'without a reservation the pass waits for the user');
  const result = await press(f);
  assert.equal(result.ok, true, result.detail);
  w = await f.live();
  assert.equal(w.approvedHold, 1);
  assert.equal(executors(f), 1);
});

test('AC12 with the review off the press starts the held plan at once, and before a plan it only reserves', async t => {
  const f = await fixture(t, { contract: 10, mode: 'federated' });
  const early = await f.engine.selectExecutor(f.id, { ...choice, start: true, placement: 'wait', review: { enabled: false } });
  assert.equal(early.ok, true, early.detail);
  assert.match(early.detail, /계획이 나오면 바로 구현을 시작합니다/);
  assert.equal((await f.live()).implementationReserved, true);
  await f.say('', 'plan');
  const w = await f.live();
  assert.equal(w.approvedHold, 1);
  assert.equal(executors(f), 1);
});

test('AC12 only the server reasons refuse the press, and the view carries the same reasons', async t => {
  const f = await reviewing(t);
  const cases = [
    [w => { w.status = 'error'; w.detail = '전달 실패'; }, /오류로 멈췄습니다: 전달 실패/],
    [w => { w.planIssue = { response: w.inbox ?? { key: 'k', agentId: 'A', text: '', failed: null, compacted: false, answers: false }, pendingId: 'p', reason: 'r' }; }, /계획 응답의 전달을 확인하지 못했습니다/],
    [w => { w.pending = { ...(w.pending ?? { id: 'p', role: 'reviewer', prompt: '', phase: 'plan', instruction: false }), stage: 'sending' }; }, /직전 전달의 수신을 확인하는 중/],
  ];
  for (const [damage, reason] of cases) {
    const w = await f.live(), saved = structuredClone({ status: w.status, detail: w.detail, planIssue: w.planIssue, pending: w.pending });
    damage(w);
    const view = (await f.engine.list()).workflows.find(row => row.id === f.id);
    assert.ok(view.startWait.some(text => reason.test(text)), String(reason));
    const result = await press(f);
    assert.equal(result.ok, false);
    assert.match(result.detail, reason);
    assert.equal((await f.live()).implementationReserved, false, 'a refused press reserves nothing');
    Object.assign(w, saved);
  }
  assert.equal((await press(f)).ok, true, 'once the reason is gone the same press is accepted');
});

test('AC12 the server and card judgement functions name every reason and nothing else', () => {
  const base = { retired: false, firstPlan: true, status: 'active', detail: '', pendingStage: null, planIssue: false };
  assert.deepEqual(startWait(base), []);
  assert.deepEqual(startWait({ ...base, status: 'needs_input' }), [], 'waiting for the user is not a reason');
  assert.deepEqual(startWait({ ...base, retired: true }), ['지원이 끝난 예전 병렬개발 작업입니다']);
  assert.deepEqual(startWait({ ...base, firstPlan: false }), ['구현이 이미 시작됐습니다']);
  const picks = { localReview: true, localReviewComplete: true, model: 'builder', thinking: 'high', placement: 'wait' };
  for (const stage of ['reviewing', 'revising', 'passed', 'done', 'unverified_approved', 'waiting_choice', 'off'])
    assert.deepEqual(startChooses({ ...picks, stage }), [], `stage ${stage} needs no further pick`);
  assert.deepEqual(startChooses({ ...picks, stage: 'reviewing', localReview: null, localReviewComplete: false }), [], 'a locked review asks nothing');
  assert.deepEqual(startChooses({ ...picks, stage: 'waiting_choice', localReview: null }), ['계획 검증 받을지']);
  assert.match(startChooses({ ...picks, stage: 'limit' })[0], /검증 횟수 소진/);
  assert.deepEqual(startChooses({ ...picks, model: '', placement: null }), ['구현 모델', '다른 작업과 겹칠 때 방법']);
});

test('AC13 a reservation survives a restart and a start missed at the pass is made by the next tick, exactly once', async t => {
  const f = await reviewing(t);
  assert.equal((await press(f)).ok, true);
  await verdict(f);
  // The pass is recorded, but the process stops before the reserved start: the stored state has the pass and the reservation.
  const w = await f.live();
  w.planReview.stage = 'passed';
  w.planReview.hash = w.heldApproval.decisionHash;
  w.pending = null;
  w.inbox = w.reviewPlan;
  w.selectionPlan = w.reviewPlan.key;
  w.status = 'needs_input';
  w.asker = 'plan';
  await f.engine.configure({ ...await f.engine.settings() });
  await f.restart();
  const restored = await f.live();
  assert.equal(restored.implementationReserved, true);
  assert.equal(restored.approvedHold, 0);
  assert.equal(executors(f), 0);
  await f.engine.tick();
  assert.equal((await f.live()).approvedHold, 1);
  assert.equal(executors(f), 1);
  await f.engine.tick();
  await f.restart();
  await f.engine.tick();
  assert.equal(executors(f), 1, 'neither another tick nor another restart starts it again');
});

test('AC13 a stop because a conversation was archived keeps the reservation; 다시 확인 resumes it and it starts once', async t => {
  const f = await reviewing(t);
  assert.equal((await press(f)).ok, true);
  f.agents.get('A').archived = true;
  await f.engine.tick();
  let w = await f.live();
  assert.equal(w.status, 'paused');
  assert.match(w.detail, /보관/);
  assert.equal(w.implementationReserved, true, 'the stop does not clear the reservation');
  await assert.rejects(f.engine.control(f.id, 'resume'), /보관|대화/, 'while still archived the recheck says why');
  f.agents.get('A').archived = false;
  const resumed = await f.engine.control(f.id, 'resume');
  assert.notEqual(resumed.status, 'paused', resumed.detail);
  await verdict(f);
  await reply(f, 'plan', 'note');
  w = await f.live();
  assert.equal(w.approvedHold, 1);
  assert.equal(executors(f), 1);
});
