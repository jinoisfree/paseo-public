import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { WorkflowEngine } from '../server/engine.ts';
import { world, answerMain, document, received, containing, verdict, block } from './follow-up-fixture.mjs';
import { flush } from './brainstorm-fixture.mjs';

/**
 * REQ-69E0-17 and REQ-69E0-18 (handoff-r1-fix2.md): a follow-up wait for the user does not stop the main flow that is
 * running, and a flag of the main flow does not stop a finished verdict from being accepted. Everything runs through the
 * real engine; the fake port reads results like the real one: by delivery ID, and a failed or canceled outcome only when
 * the query names that turn's ending (server/paseo-port.ts:282-303, 338-343).
 */
const HOUR = 3_600_000;
const transient = 'API Error: 529 overloaded_error';
const WAITING = '후속 계획 검토: ';
const waitText = f => `${WAITING}${f.reason}${f.action ? ` · ${f.action}` : ''}`;
const copy = value => JSON.parse(JSON.stringify(value ?? null));

/** The real port's reading rule for one finished turn bound to a delivery. */
const settledRead = ({ deliveryId, turnId, outcome, text = '', failed = null, key }) => query => {
  if (query.ended && (query.ended.turnId !== turnId || query.ended.outcome !== outcome)) return { kind: 'waiting', reason: 'turn-ambiguous' };
  if (outcome !== 'completed' && !query.ended) return { kind: 'waiting', reason: 'completion-unproven' };
  return { kind: 'settled', receiptId: deliveryId, turnId, outcome,
    history: { key, turnId, text, failed, messageIds: [deliveryId], messageTurns: { [deliveryId]: turnId } } };
};

/** Conversation timelines that keep each posted wait card once. */
function timelines() {
  const posts = [], ids = new Set();
  const ensureWaitCard = async (agentId, card) => {
    if (!ids.has(`${agentId}\n${card.id}`)) { ids.add(`${agentId}\n${card.id}`); posts.push(structuredClone({ agentId, ...card })); }
    return true;
  };
  const Engine = class extends WorkflowEngine {
    constructor(file, port, ...rest) { port.ensureWaitCard = ensureWaitCard; super(file, port, ...rest); }
  };
  return { posts, Engine };
}
const cardsSettled = async f => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};

/**
 * A federated job with a reading port. `running` leaves the executor running its second instruction (the main flow has
 * an instruction in flight); otherwise the planner's review turn is the one that submits the follow-up plan.
 */
async function live(t, { running = false, maxRounds, Engine, clock = false } = {}) {
  let time = Date.UTC(2026, 9, 14, 0, 0);
  const x = await world('general', t, { running, maxRounds, ...(Engine ? { Engine } : {}), ...(clock ? { now: () => time } : {}) });
  const { f } = x;
  const reads = [], observations = new Map();
  let turn = 0, failing = null;
  f.port.readDeliveryTurn = async query => {
    reads.push(structuredClone(query));
    if (failing) return failing(query);
    const observed = observations.get(query.deliveryId);
    return observed ? observed(query) : { kind: 'waiting', reason: 'running' };
  };
  /** The reviewer's turn for its current request ends; the port can read it from now on. `hook` sends the lifecycle hook. */
  const reviewerEnds = async (outcome = 'completed', { blocked = false, scope = 'within', failure, hook = true } = {}) => {
    const w = await f.live(), pending = w.followUp.pending, reviewer = w.reviewer.id;
    const turnId = `reviewer-turn-${++turn}`, key = `${turnId}-result`;
    const text = outcome === 'completed' ? block('result', { planReview: verdict(pending.hash, blocked, scope) }) : '';
    const failed = outcome === 'completed' ? null : failure?.message ?? (outcome === 'canceled' ? '응답 중단' : '응답 실패');
    observations.set(pending.id, settledRead({ deliveryId: pending.id, turnId, outcome, text, failed, key }));
    f.agents.get(reviewer).status = outcome === 'failed' ? 'error' : 'idle';
    f.histories.set(reviewer, { key, turnId, text, failed, messageIds: [pending.id] });
    let returned;
    if (hook) returned = await f.engine.deliveryEnded(reviewer, { turnId, outcome }, failure);
    await f.settle();
    return { pending: structuredClone(pending), reviewer, turnId, key, returned };
  };
  /** The executor's running instruction ends with its result, through the real lifecycle hook. */
  const executorEnds = async () => {
    const w = await f.live(), pending = w.pending, executor = w.execute.id;
    const turnId = `executor-turn-${++turn}`, key = `${turnId}-result`, text = block('result', { summary: '두 번째 구현 완료' });
    observations.set(pending.id, settledRead({ deliveryId: pending.id, turnId, outcome: 'completed', text, key }));
    f.agents.get(executor).status = 'idle';
    f.histories.set(executor, { key, turnId, text, failed: null, messageIds: [pending.id] });
    await f.engine.deliveryEnded(executor, { turnId, outcome: 'completed' });
    await f.settle();
  };
  return Object.assign(x, { reads, observations, reviewerEnds, executorEnds,
    fail: read => { failing = read; }, advance: ms => { time += ms; } });
}
const readsOf = (x, id) => x.reads.filter(query => query.deliveryId === id);

/** REQ-17 (가): the executor runs its instruction while an outside-scope follow-up plan passes review. */
async function scopeWhileBusy(t, options = {}) {
  const x = await live(t, { running: true, ...options }), { f } = x;
  const executing = structuredClone((await f.live()).pending);
  assert.equal(executing.role, 'execute');
  assert.equal(executing.stage, 'sent');
  await x.unsolicited([await document(f, 'b.md', 'b-본문')], 'B 지시', 'outside');
  await x.reviewerEnds('completed', { scope: 'outside' });
  await x.record();
  assert.equal((await x.follow()).stage, 'scope');
  return Object.assign(x, { executing });
}
/** REQ-17 (나): the executor runs while the last round's blocked verdict is answered by a new version. */
async function limitWhileBusy(t, options = {}) {
  const x = await live(t, { running: true, maxRounds: 1, ...options }), { f } = x;
  const executing = structuredClone((await f.live()).pending);
  const doc = await document(f, 'b.md', 'b-본문');
  await x.unsolicited([doc], 'B 지시');
  await x.reviewerEnds('completed', { blocked: true });
  await writeFile(doc, 'c-본문');
  await x.resubmit([doc], 'C 지시');
  assert.equal((await x.follow()).stage, 'limit');
  return Object.assign(x, { executing });
}

// ---------------------------------------------------------------- REQ-69E0-17

for (const [name, reach] of [['scope', scopeWhileBusy], ['limit', limitWhileBusy]]) {
  test(`REQ-17.AC-01-T1 (${name}): entering the ${name} wait while the executor runs leaves the job active`, async t => {
    const host = timelines();
    const x = await reach(t, { Engine: host.Engine }), { f } = x;
    const w = await f.live(), follow = w.followUp;
    assert.equal(w.status, 'active');
    assert.equal(w.asker, null);
    assert.equal(w.pending.id, x.executing.id);
    assert.equal(w.pending.stage, 'sent');
    assert.equal(w.pending.prompt, x.executing.prompt);
    assert.ok(!w.detail.startsWith(WAITING), w.detail);
    if (name === 'scope') assert.equal(w.detail, `후속 계획 검증 통과를 기록했습니다 (${follow.round}회)`);
    assert.ok(follow.reason && follow.action, 'the channel keeps the wait');
    await cardsSettled(f);
    assert.equal(host.posts.filter(post => post.kind === 'follow-up-wait' && post.data.stage === name).length, 1);
  });
}

test('REQ-17.AC-02-T1: the executor result reaches the planner once while the scope wait stays', async t => {
  const x = await scopeWhileBusy(t), { f } = x;
  const before = received(f, x.planner).length;
  await x.executorEnds();
  await f.engine.tick();
  const w = await f.live();
  assert.equal(received(f, x.planner).length, before + 1, 'one result review instruction');
  assert.equal(w.pending?.role, 'plan');
  assert.equal(w.followUp.stage, 'scope');
  await f.engine.tick();
  assert.equal(received(f, x.planner).length, before + 1);
});

test('REQ-17.AC-03-T1 (가): with the main flow idle the scope and limit waits are shown at once', async t => {
  const scope = await live(t);
  await scope.submit([await document(scope.f, 'b.md', 'b-본문')], 'B 지시', 'outside');
  await scope.reviewerEnds('completed', { scope: 'outside' });
  await scope.record();
  let w = await scope.f.live();
  assert.equal(w.followUp.stage, 'scope');
  assert.deepEqual([w.status, w.asker, w.detail], ['needs_input', 'plan', waitText(w.followUp)]);

  const limit = await live(t, { maxRounds: 1 });
  const doc = await document(limit.f, 'b.md', 'b-본문');
  await limit.submit([doc], 'B 지시');
  await limit.reviewerEnds('completed', { blocked: true });
  await writeFile(doc, 'c-본문');
  await limit.resubmit([doc], 'C 지시');
  w = await limit.f.live();
  assert.equal(w.followUp.stage, 'limit');
  assert.deepEqual([w.status, w.asker, w.detail], ['needs_input', 'plan', waitText(w.followUp)]);
});

test('REQ-17.AC-03-T1 (나): a limit entered while the planner asks keeps the existing wait', async t => {
  const x = await live(t, { running: true, maxRounds: 1 }), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.unsolicited([doc], 'B 지시');
  await x.reviewerEnds('completed', { blocked: true });
  const w0 = await f.live();
  w0.status = 'needs_input'; w0.asker = 'plan';
  await f.engine.save();
  await writeFile(doc, 'c-본문');
  await x.resubmit([doc], 'C 지시');
  const w = await f.live();
  assert.equal(w.followUp.stage, 'limit');
  assert.deepEqual([w.status, w.asker, w.detail], ['needs_input', 'plan', waitText(w.followUp)]);
});

test('REQ-17.AC-03-T1 (다): a blocked wait while the executor runs keeps the existing wait', async t => {
  const x = await live(t, { running: true }), { f } = x;
  f.port.reviewerModes = async () => ({ enabled: false, modes: [] });
  await x.unsolicited([await document(f, 'b.md', 'b-본문')], 'B 지시');
  const w = await f.live();
  assert.equal(w.followUp.stage, 'blocked');
  assert.deepEqual([w.status, w.asker, w.detail], ['needs_input', 'plan', waitText(w.followUp)]);
  assert.equal(w.pending.role, 'execute');
});

/** The planner answers the result review with a plan that the open generation holds: the main flow is idle. */
async function mainFlowEmpties(x) {
  const { f } = x;
  await x.executorEnds();
  await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n검토 요청 없는 다음 계획' });
  const w = await f.live();
  assert.equal(w.pending, null);
  assert.equal(w.inbox, null);
}

test('REQ-17.AC-04-T1: once the main flow is idle one tick shows the deferred wait, once', async t => {
  const x = await scopeWhileBusy(t), { f } = x;
  await mainFlowEmpties(x);
  await f.engine.tick();
  const w = await f.live();
  assert.equal(w.followUp.stage, 'scope');
  assert.deepEqual([w.status, w.asker, w.detail], ['needs_input', 'plan', waitText(w.followUp)]);
  assert.match(w.detail, /^후속 계획 검토: 사용자가 승인한 위임 범위 밖입니다: .* · 이 변경을 승인하거나 거절하세요\.$/);
  const shown = { status: w.status, asker: w.asker, detail: w.detail, updatedAt: w.updatedAt }, sent = f.sent.length;
  for (let i = 0; i < 3; i++) await f.engine.tick();
  const after = await f.live();
  assert.deepEqual({ status: after.status, asker: after.asker, detail: after.detail, updatedAt: after.updatedAt }, shown);
  assert.equal(f.sent.length, sent);
});

test('REQ-17.AC-04-T1 (variant): approving before the main flow is idle shows no wait', async t => {
  const x = await scopeWhileBusy(t), { f } = x;
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'approve' })).ok, true);
  await mainFlowEmpties(x).catch(() => {});
  for (let i = 0; i < 3; i++) await f.engine.tick();
  const w = await f.live();
  assert.notEqual(w.followUp.stage, 'scope');
  assert.ok(!(w.status === 'needs_input' && w.detail.startsWith(WAITING)), w.detail);
});

test('REQ-17.AC-05-T1: approval while the executor runs delivers the passed plan once after the main flow is idle', async t => {
  const x = await scopeWhileBusy(t), { f, target } = x;
  const executorBefore = received(f, target).length;
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'approve' })).ok, true);
  let w = await f.live();
  assert.equal(w.followUp.stage, 'passed');
  assert.equal(w.pending.id, x.executing.id);
  assert.equal(w.pending.prompt, x.executing.prompt);
  assert.equal(received(f, target).length, executorBefore);
  await x.executorEnds();
  await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n검토 요청 없는 다음 계획' });
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, 'B 지시').length, 1);
  assert.equal((await x.follow()).stage, 'delivered');
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, 'B 지시').length, 1);
});

test('REQ-17.AC-06-T1: a paused job and a job waiting for delivery recovery are left as they are', async t => {
  const paused = await scopeWhileBusy(t);
  await paused.f.engine.control(paused.f.id, 'pause');
  const before = structuredClone(await paused.f.live()), sent = paused.f.sent.length;
  await mainFlowEmpties(paused).catch(() => {});
  for (let i = 0; i < 3; i++) await paused.f.engine.tick();
  let w = await paused.f.live();
  assert.equal(w.status, 'paused');
  assert.equal(w.asker, before.asker);
  assert.equal(w.followUp.stage, 'scope');

  const recovering = await scopeWhileBusy(t), { f } = recovering;
  await f.engine.close();
  const snapshot = JSON.parse(await (await import('node:fs/promises')).readFile(f.file, 'utf8'));
  const row = snapshot.workflows[0];
  row.plan = { ...row.plan, id: `rollback-guard:${row.id}:plan` };
  row.detail = `전달 복구 대기 [result-delivery:v1:1:${'d'.repeat(64)}]`;
  await f.restart(snapshot);
  const stored = structuredClone(await f.live()), count = f.sent.length;
  for (let i = 0; i < 3; i++) await f.engine.tick();
  w = await f.live();
  assert.deepEqual([w.status, w.asker, w.detail], [stored.status, stored.asker, stored.detail]);
  assert.equal(f.sent.length, count);
  assert.ok(paused.f.sent.length >= sent);
});

// ---------------------------------------------------------------- REQ-69E0-18

/** The main-flow flags the plan names; each leaves the reviewer request otherwise as it was. */
const FLAGS = {
  'planner question': w => { w.status = 'needs_input'; w.asker = 'plan'; w.detail = '계획 담당의 별도 질문'; },
  'executor question': w => { w.status = 'needs_input'; w.asker = 'execute'; w.detail = '구현 담당의 별도 질문'; },
  'push approval': w => { w.status = 'active'; w.asker = null; w.pushApprovalPending = true; w.detail = '원격 반영 승인을 기다립니다'; },
};
const QUIET_PUSH = { 'push approval with no asker': w => { w.status = 'needs_input'; w.asker = null; w.pushApprovalPending = true; w.detail = '원격 반영 승인을 기다립니다'; } };
const lower = w => { w.status = 'active'; w.asker = null; w.pushApprovalPending = false; };

/** A follow-up review sent normally (round counted); the reviewer has not ended yet. */
async function reviewing(t, options = {}) {
  const x = await live(t, options), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  const follow = await x.follow();
  assert.equal(follow.pending.stage, 'sent');
  assert.equal(follow.pending.counted, true);
  assert.equal(follow.round, 1);
  return Object.assign(x, { doc, reviewer: await x.reviewer() });
}
async function flag(x, set) {
  const w = await x.f.live();
  set(w);
  await x.f.engine.save();
  return structuredClone({ status: w.status, asker: w.asker, detail: w.detail, push: w.pushApprovalPending });
}

for (const [name, set] of Object.entries(FLAGS)) {
  test(`REQ-18.AC-02-T1 (${name}): the lifecycle hook accepts a finished verdict once without another round`, async t => {
    const x = await reviewing(t), { f } = x;
    await flag(x, set);
    const processed = (await f.live()).processed.length;
    const ended = await x.reviewerEnds('completed');
    assert.equal(ended.returned, true);
    let w = await f.live();
    assert.equal(w.followUp.verdict?.verdict, 'APPROVED');
    assert.equal(w.followUp.round, 1);
    assert.equal(w.processed.filter(key => key === ended.key).length, 1);
    assert.equal(w.processed.length, processed + 1);
    const planner = received(f, x.planner).length, state = structuredClone(w.followUp);
    assert.equal(await f.engine.deliveryEnded(ended.reviewer, { turnId: ended.turnId, outcome: 'completed' }), true);
    w = await f.live();
    assert.equal(w.processed.filter(key => key === ended.key).length, 1);
    assert.deepEqual(copy(w.followUp), copy(state));
    assert.equal(received(f, x.planner).length, planner);
  });
}

for (const [name, set] of Object.entries({ ...FLAGS, ...QUIET_PUSH })) {
  test(`REQ-18.AC-02-T2 (${name}): restart and tick accept a counted verdict once without another round`, async t => {
    const x = await reviewing(t), { f } = x;
    await flag(x, set);
    const ended = await x.reviewerEnds('completed', { hook: false });
    await f.restart();
    for (let i = 0; i < 3; i++) await f.engine.tick();
    const w = await f.live();
    assert.equal(w.followUp.verdict?.verdict, 'APPROVED');
    assert.equal(w.followUp.round, 1);
    assert.equal(w.processed.filter(key => key === ended.key).length, 1);
  });
}

for (const stage of ['queued', 'sending']) {
  for (const [name, set] of Object.entries(FLAGS)) {
    test(`REQ-18.AC-02-T2 (${stage}, ${name}): a proven but uncounted request is accepted once and counts one round`, async t => {
      const x = await reviewing(t), { f } = x;
      const w0 = await f.live(), pending = w0.followUp.pending;
      // The receipt is proven but the send was never settled: the round is not counted yet.
      pending.stage = stage; pending.counted = undefined;
      w0.followUp.round = 0; w0.followUp.reviewed = []; w0.followUp.stage = 'saved'; w0.followUp.step = 0;
      await flag(x, set);
      const ended = await x.reviewerEnds('completed', { hook: false });
      await f.restart();
      for (let i = 0; i < 3; i++) await f.engine.tick();
      const w = await f.live();
      assert.equal(w.followUp.verdict?.verdict, 'APPROVED');
      assert.equal(w.followUp.round, 1);
      assert.equal(w.processed.filter(key => key === ended.key).length, 1);
    });
  }
}

test('REQ-18.AC-04-T1: without a main-flow flag acceptance is as before for no queued version, a queued version, and the limit', async t => {
  const none = await reviewing(t);
  await none.reviewerEnds('completed', { blocked: true });
  let w = await none.f.live();
  assert.deepEqual([w.followUp.stage, w.followUp.round, w.followUp.verdict?.verdict, w.followUp.pending?.purpose], ['revising', 1, 'BLOCKED', 'revise']);
  assert.equal(containing(none.f, none.planner, w.followUp.version.hash).length >= 1, true);

  const queued = await reviewing(t);
  await writeFile(queued.doc, 'c-본문');
  await queued.unsolicited([queued.doc], 'C 지시');
  const plannerBefore = received(queued.f, queued.planner).length;
  await queued.reviewerEnds('completed');
  for (let i = 0; i < 2; i++) await queued.f.engine.tick();
  w = await queued.f.live();
  assert.equal(w.followUp.version.instruction, 'C 지시');
  assert.equal(w.followUp.round, 2);
  assert.equal(w.followUp.verdict, null);
  assert.equal(containing(queued.f, queued.reviewer, w.followUp.version.hash).length, 1);
  assert.equal(received(queued.f, queued.planner).length, plannerBefore);

  const limit = await reviewing(t, { maxRounds: 1 });
  await writeFile(limit.doc, 'c-본문');
  await limit.unsolicited([limit.doc], 'C 지시');
  const sends = [received(limit.f, limit.reviewer).length, received(limit.f, limit.planner).length];
  await limit.reviewerEnds('completed');
  w = await limit.f.live();
  assert.equal(w.followUp.stage, 'limit');
  assert.equal(w.followUp.version.instruction, 'C 지시');
  assert.deepEqual([w.status, w.asker], ['needs_input', 'plan']);
  assert.deepEqual([received(limit.f, limit.reviewer).length, received(limit.f, limit.planner).length], sends);
});

test('REQ-18.AC-05-T1: during a push approval wait the accepted verdict sends the queued version to the reviewer once', async t => {
  const x = await reviewing(t), { f } = x;
  await writeFile(x.doc, 'c-본문');
  await x.unsolicited([x.doc], 'C 지시');
  await flag(x, FLAGS['push approval']);
  await x.reviewerEnds('completed', { hook: false });
  const before = [received(f, x.reviewer).length, received(f, x.planner).length];
  for (let i = 0; i < 3; i++) await f.engine.tick();
  const w = await f.live();
  assert.equal(w.followUp.version.instruction, 'C 지시');
  assert.equal(received(f, x.reviewer).length, before[0] + 1);
  assert.equal(containing(f, x.reviewer, w.followUp.version.hash).length, 1);
  assert.equal(received(f, x.planner).length, before[1]);
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(received(f, x.reviewer).length, before[0] + 1);
});

test('REQ-18.AC-05-T1 (held approval): a held approval accepts and sends nothing', async t => {
  const x = await reviewing(t), { f } = x;
  await writeFile(x.doc, 'c-본문');
  await x.unsolicited([x.doc], 'C 지시');
  await flag(x, w => {
    FLAGS['push approval'](w);
    w.heldApproval = { id: 1, inboxKey: 'held-plan', decisionHash: 'held-plan-hash', summary: 'held', handoff: '', at: '' };
  });
  const ended = await x.reviewerEnds('completed', { hook: false });
  const before = [received(f, x.reviewer).length, x.reads.length];
  for (let i = 0; i < 3; i++) await f.engine.tick();
  await f.engine.deliveryEnded(ended.reviewer, { turnId: ended.turnId, outcome: 'completed' });
  const w = await f.live();
  assert.equal(w.followUp.verdict, null);
  assert.ok(!w.processed.includes(ended.key));
  assert.equal(w.followUp.version.instruction, 'B 지시');
  assert.deepEqual([received(f, x.reviewer).length, x.reads.length], before);
});

test('REQ-18.AC-06-T1: a blocked verdict accepted during a planner question asks the planner once, or reviews the queued version', async t => {
  const x = await reviewing(t), { f } = x;
  await flag(x, FLAGS['planner question']);
  const hash = (await x.follow()).version.hash, before = [received(f, x.reviewer).length, received(f, x.planner).length];
  await x.reviewerEnds('completed', { blocked: true });
  let w = await f.live();
  assert.equal(w.status, 'active');
  assert.equal(received(f, x.planner).length, before[1] + 1);
  assert.equal(received(f, x.planner).at(-1).prompt.includes(hash), true);
  assert.equal(received(f, x.planner).at(-1).prompt.includes('BLOCKED'), true);
  assert.equal(received(f, x.reviewer).length, before[0]);

  const y = await reviewing(t);
  await writeFile(y.doc, 'c-본문');
  await y.unsolicited([y.doc], 'C 지시');
  await flag(y, FLAGS['planner question']);
  const sends = [received(y.f, y.reviewer).length, received(y.f, y.planner).length];
  await y.reviewerEnds('completed', { blocked: true });
  for (let i = 0; i < 2; i++) await y.f.engine.tick();
  w = await y.f.live();
  assert.equal(w.followUp.version.instruction, 'C 지시');
  assert.equal(received(y.f, y.reviewer).length, sends[0] + 1);
  assert.equal(containing(y.f, y.reviewer, w.followUp.version.hash).length, 1);
  assert.equal(received(y.f, y.planner).length, sends[1]);
});

test('REQ-18.AC-06-T2: at the last round the queued version waits at the limit, or at blocked without a reviewer', async t => {
  {
    const x = await reviewing(t, { maxRounds: 1 }), { f } = x;
    await writeFile(x.doc, 'c-본문');
    await x.unsolicited([x.doc], 'C 지시');
    const queuedHash = (await x.follow()).queued.hash;
    await flag(x, FLAGS['planner question']);
    const sends = [received(f, x.reviewer).length, received(f, x.planner).length];
    await x.reviewerEnds('completed', { blocked: true });
    for (let i = 0; i < 2; i++) await f.engine.tick();
    const w = await f.live();
    assert.equal(w.followUp.stage, 'limit');
    assert.equal(w.followUp.version.hash, queuedHash);
    assert.deepEqual([received(f, x.reviewer).length, received(f, x.planner).length], sends);
  }
  const blocked = await reviewing(t);
  await writeFile(blocked.doc, 'c-본문');
  await blocked.unsolicited([blocked.doc], 'C 지시');
  await flag(blocked, FLAGS['planner question']);
  blocked.f.port.reviewerModes = async () => ({ enabled: false, modes: [] });
  const sends = [received(blocked.f, blocked.reviewer).length, received(blocked.f, blocked.planner).length];
  await blocked.reviewerEnds('completed', { blocked: true });
  for (let i = 0; i < 2; i++) await blocked.f.engine.tick();
  const w = await blocked.f.live();
  assert.equal(w.followUp.stage, 'blocked');
  assert.equal(w.followUp.version.instruction, 'C 지시');
  assert.deepEqual([received(blocked.f, blocked.reviewer).length, received(blocked.f, blocked.planner).length], sends);
});

/** Reads per tick while the reader keeps failing; the clock moves a day between ticks. */
async function failingReads(x, ticks = 8) {
  const counts = [];
  for (let i = 0; i < ticks; i++) {
    const before = x.reads.length;
    await x.f.engine.tick();
    counts.push(x.reads.length - before);
    x.advance(24 * HOUR);
  }
  return counts;
}
async function failingControl(t) {
  const control = await reviewing(t, { clock: true });
  await flag(control, w => { w.status = 'needs_input'; w.asker = null; });
  control.fail(() => { throw new Error('history outage'); });
  await control.f.restart();
  const counts = await failingReads(control);
  const w = await control.f.live();
  return { counts, status: w.status, asker: w.asker, attempts: w.recoveryCheck?.attempts };
}

test('REQ-18.AC-07-T1: failing reads during a planner question follow the same interval and limit as without one', async t => {
  const expected = await failingControl(t);
  assert.equal(expected.counts.reduce((a, b) => a + b, 0), 5);
  const x = await reviewing(t, { clock: true }), { f } = x;
  await flag(x, FLAGS['planner question']);
  x.fail(() => { throw new Error('history outage'); });
  await f.restart();
  const counts = await failingReads(x);
  let w = await f.live();
  assert.deepEqual(counts, expected.counts);
  assert.deepEqual([w.status, w.asker, w.recoveryCheck?.attempts], ['needs_input', 'reviewer', expected.attempts]);
  assert.equal(w.followUp.verdict, null);
  const reads = x.reads.length;
  for (let i = 0; i < 3; i++) { await f.engine.tick(); x.advance(24 * HOUR); }
  assert.equal(x.reads.length, reads);

  const y = await reviewing(t, { clock: true });
  await flag(y, FLAGS['planner question']);
  const ended = await y.reviewerEnds('completed', { hook: false });
  let failures = 0;
  y.fail(query => {
    if (++failures <= 2) throw new Error('history outage');
    return y.observations.get(query.deliveryId)(query);
  });
  await y.f.restart();
  await failingReads(y, 6);
  w = await y.f.live();
  assert.equal(w.followUp.verdict?.verdict, 'APPROVED');
  assert.equal(w.processed.filter(key => key === ended.key).length, 1);
});

test('REQ-18.AC-08-T1: a request never sent is not read during a planner question and goes out once afterwards', async t => {
  const x = await live(t), { f } = x;
  const reviewer = (await f.live()).reviewer.id;
  f.agents.get(reviewer).status = 'running';
  await x.submit([await document(f, 'b.md', 'b-본문')], 'B 지시');
  let w = await f.live();
  const pending = structuredClone(w.followUp.pending);
  assert.deepEqual([pending.stage, pending.budgetCharged, pending.deliveryHash], ['queued', false, undefined]);
  await f.say('', 'input', { next: '어느 쪽으로 할까요?' });
  w = await f.live();
  assert.deepEqual([w.status, w.asker], ['needs_input', 'plan']);
  const before = structuredClone({ asker: w.asker, detail: w.detail, recoveryCheck: w.recoveryCheck ?? null });
  const sends = received(f, reviewer).length, reads = x.reads.length;
  for (let i = 0; i < 8; i++) await f.engine.tick();
  await f.engine.deliveryEnded(reviewer, { turnId: 'other-reviewer-turn', outcome: 'completed' });
  w = await f.live();
  assert.equal(x.reads.length, reads);
  assert.equal(received(f, reviewer).length, sends);
  assert.deepEqual(structuredClone({ asker: w.asker, detail: w.detail, recoveryCheck: w.recoveryCheck ?? null }), before);
  f.agents.get(reviewer).status = 'idle';
  await f.engine.control(f.id, 'resume', '왼쪽으로 하세요');
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.deepEqual(received(f, reviewer).slice(sends).map(row => row.messageId), [pending.id]);
});

const failureOf = outcome => outcome === 'failed' ? { message: transient, code: 'overloaded_error', observedAt: 1_700_000_000_000 } : undefined;
/** What a failed or canceled review leaves once handled, compared without IDs and times. */
const handled = w => copy({
  status: w.status, asker: w.asker, stage: w.followUp.stage, error: w.followUp.error, verdict: w.followUp.verdict,
  round: w.followUp.round, pendingStage: w.followUp.pending?.stage,
  ending: w.followUp.reviewAttempt?.ending && { ...w.followUp.reviewAttempt.ending, turnId: undefined, receiptId: undefined },
  transient: w.transientPause && { failure: w.transientPause.failure, role: w.transientPause.role, code: w.transientPause.failureCode },
  quota: !!w.quotaPause,
});

for (const [name, set] of Object.entries(FLAGS)) {
  for (const outcome of ['canceled', 'failed']) {
    test(`REQ-18.AC-09-T1 (${name}, ${outcome}): a proven ${outcome} review is kept, not accepted, until the flag is lowered`, async t => {
      const x = await reviewing(t), { f } = x;
      const flagged = await flag(x, set);
      const processed = [...(await f.live()).processed], sends = received(f, x.reviewer).length;
      const ended = await x.reviewerEnds(outcome, { failure: failureOf(outcome) });
      let w = await f.live();
      assert.equal(readsOf(x, ended.pending.id).length, 1);
      assert.deepEqual(w.processed, processed);
      assert.equal(w.followUp.verdict, null);
      assert.deepEqual({ status: w.status, asker: w.asker, detail: w.detail, push: w.pushApprovalPending }, flagged);
      assert.notEqual(w.status, 'paused');
      assert.equal(w.quotaPause, null);
      assert.equal(w.transientPause, null);
      assert.equal(w.recoveryCheck ?? null, null);
      assert.equal(received(f, x.reviewer).length, sends);
      assert.deepEqual(copy(w.followUp.reviewAttempt.ending),
        copy({ turnId: ended.turnId, outcome, failure: failureOf(outcome), confirmed: true, receiptId: ended.pending.id }));
      for (let i = 0; i < 8; i++) await f.engine.tick();
      assert.equal(readsOf(x, ended.pending.id).length, 1);
      await f.restart();
      for (let i = 0; i < 8; i++) await f.engine.tick();
      assert.equal(readsOf(x, ended.pending.id).length, 1);
      assert.equal(received(f, x.reviewer).length, sends);

      w = await f.live();
      lower(w);
      await f.engine.save();
      await f.engine.tick();
      const queries = readsOf(x, ended.pending.id);
      assert.equal(queries.length, 2);
      assert.deepEqual(queries[1].ended, { turnId: ended.turnId, outcome });

      // The same hook on a job without the flag.
      const control = await reviewing(t);
      await control.reviewerEnds(outcome, { failure: failureOf(outcome) });
      assert.deepEqual(handled(await f.live()), handled(await control.f.live()));
    });
  }
}

test('REQ-18.AC-09-T2: a missed hook during a planner question follows the failed-read path', async t => {
  const expected = await failingControl(t);
  const x = await reviewing(t, { clock: true }), { f } = x;
  await flag(x, FLAGS['planner question']);
  const ended = await x.reviewerEnds('failed', { failure: failureOf('failed'), hook: false });
  await f.restart();
  const counts = await failingReads(x);
  const w = await f.live();
  assert.deepEqual(counts, expected.counts);
  assert.deepEqual([w.status, w.asker, w.recoveryCheck?.attempts], [expected.status, expected.asker, expected.attempts]);
  assert.equal(w.followUp.verdict, null);
  assert.ok(!w.processed.includes(ended.key));
});

test('REQ-18.AC-09-T3: an unconfirmed hint of another turn is cleared and the completed verdict is accepted once', async t => {
  const x = await reviewing(t, { clock: true }), { f } = x;
  await flag(x, FLAGS['planner question']);
  const w0 = await f.live(), pending = w0.followUp.pending;
  w0.followUp.reviewAttempt = { deliveryId: pending.id, ending: { turnId: 'hint-turn-x', outcome: 'failed' } };
  await f.engine.save();
  const ended = await x.reviewerEnds('completed', { hook: false });
  await f.restart();
  await f.engine.tick();
  assert.deepEqual(x.reads.map(query => query.ended?.turnId), ['hint-turn-x']);
  assert.equal((await f.live()).followUp.verdict, null);
  await failingReads(x, 4);
  const w = await f.live();
  assert.equal(w.followUp.verdict?.verdict, 'APPROVED');
  assert.equal(w.processed.filter(key => key === ended.key).length, 1);
  assert.equal(w.followUp.round, 1);
});

for (const [name, set] of Object.entries(FLAGS)) {
  for (const outcome of ['canceled', 'failed', 'completed']) {
    test(`REQ-18.AC-09-T4 (${name}, ${outcome}): without a reader the flagged job is left as before`, async t => {
      const x = await world('general', t), { f } = x;
      await x.submit([await document(f, 'b.md', 'b-본문')], 'B 지시');
      const reviewer = await x.reviewer();
      await flag(x, set);
      let w = await f.live();
      const pending = structuredClone(w.followUp.pending);
      const snapshot = copy({ status: w.status, asker: w.asker, detail: w.detail, processed: w.processed, stage: w.followUp.stage,
        main: w.pending && { id: w.pending.id, stage: w.pending.stage }, channel: { id: pending.id, stage: pending.stage } });
      const key = `reviewer-${outcome}`, text = outcome === 'completed' ? block('result', { planReview: verdict(pending.hash) }) : '';
      f.agents.get(reviewer).status = 'idle';
      f.histories.set(reviewer, { key, text, failed: null, messageIds: [pending.id] });
      const sends = received(f, reviewer).length;
      await f.engine.ended(reviewer, key, text, outcome === 'failed' ? transient : null, '', false, '', outcome === 'canceled', [pending.id]);
      await f.settle();
      const check = async () => {
        w = await f.live();
        assert.equal(w.followUp.verdict, null);
        assert.notEqual(w.status, 'paused');
        assert.equal(w.quotaPause, null);
        assert.equal(w.transientPause, null);
        assert.deepEqual(copy({ status: w.status, asker: w.asker, detail: w.detail, processed: w.processed, stage: w.followUp.stage,
          main: w.pending && { id: w.pending.id, stage: w.pending.stage }, channel: { id: w.followUp.pending.id, stage: w.followUp.pending.stage } }), snapshot);
        assert.equal(received(f, reviewer).length, sends);
      };
      await check();
      for (let i = 0; i < 3; i++) await f.engine.tick();
      await check();
    });
  }
}

test('REQ-18.AC-09-T5: a retry taken before any tick after the flag is lowered sends the request once under a new ID', async t => {
  const x = await reviewing(t), { f } = x;
  await flag(x, FLAGS['planner question']);
  const ended = await x.reviewerEnds('failed', { failure: failureOf('failed') });
  let w = await f.live();
  assert.equal(w.followUp.reviewAttempt?.ending?.confirmed, true);
  const round = w.followUp.round, processed = [...w.processed], sends = received(f, x.reviewer).length;
  const oldReads = readsOf(x, ended.pending.id).length;
  lower(w);
  await f.engine.save();
  const result = await f.engine.followUpAction({ id: f.id, action: 'retry' });
  assert.equal(result.ok, true, result.detail);
  w = await f.live();
  const resent = received(f, x.reviewer).slice(sends);
  assert.equal(resent.length, 1);
  assert.notEqual(resent[0].messageId, ended.pending.id);
  assert.equal(readsOf(x, ended.pending.id).length, oldReads + 1);
  assert.deepEqual(w.processed, processed);
  assert.equal(w.followUp.verdict, null);
  assert.equal(w.followUp.round, round);
  for (let i = 0; i < 3; i++) await f.engine.tick();
  w = await f.live();
  assert.equal(readsOf(x, ended.pending.id).length, oldReads + 1);
  assert.equal(received(f, x.reviewer).length, sends + 1);
  assert.equal(w.transientPause, null);
  assert.notEqual(w.status, 'paused');
});
