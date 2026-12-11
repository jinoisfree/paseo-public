import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { world, answerMain, answerFollow, document, verdict, received, containing, sha256, choice, general, block } from './follow-up-fixture.mjs';

// Contract 8·9 parallel parents are retired; the follow-up review runs on the federated job only.
const KINDS = ['general'];

async function reviewReceipt(t, stage) {
  const x = await world('general', t), { f } = x;
  await x.submit([], '영수증 복구');
  const w = await f.live(), pending = w.followUp.pending, reviewer = w.reviewer.id;
  pending.stage = stage;
  const turnId = 'current-reviewer-turn';
  const read = {
    kind: 'settled', receiptId: pending.id, turnId, outcome: 'completed',
    history: { key: 'current-reviewer-result', turnId, text: block('result', { planReview: verdict(pending.hash) }),
      failed: null, messageIds: [pending.id], messageTurns: { [pending.id]: turnId } },
  };
  f.agents.get(reviewer).status = 'idle';
  return { ...x, w, pending, reviewer, turnId, read };
}

for (const stage of ['queued', 'sending']) {
  for (const source of ['hook', 'history after restart']) {
    test(`exact reviewer receipt recovers ${stage} through ${source} once`, async t => {
      const { f, w, pending, reviewer, planner, turnId, read } = await reviewReceipt(t, stage);
      const seen = [];
      f.port.readDeliveryTurn = async query => { seen.push(query); return read; };
      if (source !== 'hook') {
        // Old versions could leave this marker without ever accepting the verdict.
        w.processed.push(read.history.key);
        await f.engine.save();
        await f.restart();
      } else {
        w.status = 'needs_input'; w.asker = 'reviewer';
        if (stage === 'queued') {
          pending.counted = undefined;
          w.followUp.round = 0; w.followUp.reviewed = []; w.followUp.stage = 'saved'; w.followUp.step = 0;
        }
      }
      const before = [received(f, reviewer).length, received(f, planner).length];
      if (source === 'hook') assert.equal(await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' }), true);
      else await f.engine.tick();
      const state = await f.live(), nextId = state.followUp.pending.id;
      assert.equal(state.status, 'active');
      assert.equal(state.followUp.verdict?.verdict, 'APPROVED');
      assert.equal(state.followUp.round, 1);
      assert.equal(state.followUp.pending.purpose, 'record');
      assert.equal(state.processed.filter(key => key === read.history.key).length, 1);
      assert.ok(seen.some(query => query.agentId === reviewer && query.deliveryId === pending.id && query.deliveryHash === pending.deliveryHash));
      await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
      await f.restart(); await f.engine.tick();
      assert.equal((await f.live()).followUp.pending.id, nextId);
      assert.deepEqual([received(f, reviewer).length, received(f, planner).length], [before[0], before[1] + 1]);
    });
  }
}

test('a foreign same-plan turn does not consume the reviewer request, inbox, or reservation', async t => {
  const { f, w, pending, reviewer, read } = await reviewReceipt(t, 'queued');
  w.inbox = { key: 'planner-inbox', agentId: w.plan.id, text: 'unrelated planner turn', failed: null,
    compacted: false, canceled: false, reviewerViolation: '', resumed: false, answers: false };
  w.transientPause = { followUp: true, role: 'reviewer', phase: w.phase, sourcePendingId: pending.id, kind: 'error',
    failure: 'network error', prompt: pending.prompt, instruction: false, budgetCharged: true,
    lastCheckedAt: null, attempts: 0, checksFailed: 0, firstAt: 0, nextCheckAt: 60_000 };
  const inbox = w.inbox, reservation = w.transientPause;
  const old = { ...read, receiptId: 'earlier-delivery', turnId: 'earlier-turn', history: { ...read.history,
    key: 'earlier-result', turnId: 'earlier-turn', messageIds: ['earlier-delivery', pending.id],
    messageTurns: { 'earlier-delivery': 'earlier-turn', [pending.id]: read.turnId } } };
  f.port.readDeliveryTurn = async () => old;
  await f.engine.planReviewGate.followUpDeliveryEnded(w, reviewer, { turnId: 'earlier-turn', outcome: 'completed' });
  assert.equal(w.followUp.pending.id, pending.id);
  assert.equal(w.followUp.verdict, null);
  assert.equal(w.inbox, inbox);
  assert.equal(w.transientPause, reservation);
  assert.ok(!w.processed.includes('earlier-result'));
});

test('a newer plan waits behind a queued reviewer receipt without sending the first review again', async t => {
  const x = await reviewReceipt(t, 'queued'), { f, pending, reviewer, turnId, read } = x;
  f.port.readDeliveryTurn = async () => ({ kind: 'waiting', reason: 'running' });
  await x.unsolicited([], '다음 버전');
  const held = await x.follow();
  assert.equal(held.pending.id, pending.id);
  assert.equal(held.queued?.instruction, '다음 버전');
  assert.equal(containing(f, reviewer, '영수증 복구').length, 1);
  f.port.readDeliveryTurn = async query => query.deliveryId === pending.id ? read : { kind: 'waiting', reason: 'receipt-missing' };
  await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
  const state = await x.follow();
  assert.equal(state.round, 2);
  assert.equal(state.version.instruction, '다음 버전');
  assert.equal(containing(f, reviewer, '영수증 복구').length, 1);
  assert.equal(containing(f, reviewer, '다음 버전').length, 1);
});

test('a failed verdict save defers the planner receipt until restart commits the exact result', async t => {
  const { f, w, pending, reviewer, planner, turnId, read } = await reviewReceipt(t, 'sending');
  f.port.readDeliveryTurn = async () => read;
  await f.engine.save();
  const before = [received(f, reviewer).length, received(f, planner).length];
  f.engine.store.write = async () => { throw new Error('injected main state write failure'); };
  await assert.rejects(f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' }), /injected main state write failure/);
  assert.equal(w.followUp.pending.id, pending.id);
  assert.equal(w.followUp.verdict, null);
  assert.ok(!w.processed.includes(read.history.key));
  assert.deepEqual([received(f, reviewer).length, received(f, planner).length], before);
  await f.restart(); await f.engine.tick();
  const state = await f.live();
  assert.equal(state.followUp.verdict?.verdict, 'APPROVED');
  assert.equal(state.processed.filter(key => key === read.history.key).length, 1);
  await f.restart(); await f.engine.tick();
  assert.equal((await f.live()).followUp.pending.id, state.followUp.pending.id);
  assert.deepEqual([received(f, reviewer).length, received(f, planner).length], [before[0], before[1] + 1]);
});

for (const kind of KINDS) {
  test(`AT6-01 [${kind}] B blocked, C approved: reviewer sees B and C once, executor only C`, async t => {
    const world1 = await world(kind, t), { f, target } = world1;
    const doc = await document(f, 'b.md', 'b-본문');
    const reviewer0 = await world1.reviewer();
    const before = received(f, target).length, picker = f.pickers.length;
    await world1.submit([doc], 'B 지시');
    let state = await world1.follow();
    const bHash = state.version.hash, reviewer = await world1.reviewer();
    assert.notEqual(reviewer0 ?? reviewer, undefined);
    assert.equal(state.stage, 'reviewing');
    assert.equal(state.step, 1);
    assert.equal(containing(f, reviewer, bHash).length, 1);
    assert.ok(containing(f, reviewer, 'plan-review.md').length >= 1, 'record file path is in the reviewer instruction');
    await world1.verdictFor(true);
    state = await world1.follow();
    assert.equal(state.stage, 'revising');
    assert.equal(state.step, 2);
    assert.ok(containing(f, world1.planner, 'plan-review.md').length >= 1);
    await writeFile(doc, 'c-본문');
    await world1.resubmit([doc], 'C 지시');
    state = await world1.follow();
    const cHash = state.version.hash;
    assert.notEqual(cHash, bHash);
    assert.equal(state.round, 2);
    assert.equal(containing(f, reviewer, cHash).length, 1);
    await world1.verdictFor(false);
    assert.equal((await world1.follow()).step, 2);
    await world1.record();
    await f.engine.tick();
    state = await world1.follow();
    assert.equal(state.stage, 'delivered');
    assert.equal(state.step, 4);
    assert.equal(containing(f, reviewer, bHash).length, 1);
    assert.equal(containing(f, reviewer, cHash).length, 1);
    assert.equal(containing(f, target, 'B 지시').length, 0);
    assert.equal(containing(f, target, 'C 지시').length, 1);
    assert.equal(received(f, target).length, before + 1);
    for (const other of world1.others) assert.equal(received(f, other).length, 1);
    assert.equal(f.pickers.length, picker);
  });
}

const cut = async f => {
  const before = f.sent.length;
  await f.restart();
  await f.engine.tick();
  assert.equal(f.sent.length, before, 'a restart must neither repeat nor invent a delivery');
};
const ids = async x => ({ reviewer: await x.reviewer(), target: x.target });

for (const kind of KINDS) {
  test(`AT6-02 [${kind}] a restart right after each delivery loses and repeats nothing`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const before = received(f, target).length;
    await x.submit([doc], 'B 지시'); await cut(f);
    const reviewer = await x.reviewer();
    const b = (await x.follow()).version.hash;
    assert.equal(containing(f, reviewer, b).length, 1);
    await x.verdictFor(true); await cut(f);
    await writeFile(doc, 'c-본문');
    await x.resubmit([doc], 'C 지시'); await cut(f);
    const c = (await x.follow()).version.hash;
    assert.equal(containing(f, reviewer, c).length, 1);
    await x.verdictFor(false); await cut(f);
    await x.record(); await cut(f);
    const state = await x.follow();
    assert.equal(state.stage, 'delivered');
    assert.equal(containing(f, reviewer, b).length, 1);
    assert.equal(containing(f, reviewer, c).length, 1);
    assert.equal(containing(f, target, 'B 지시').length, 0);
    assert.equal(containing(f, target, 'C 지시').length, 1);
    assert.equal(received(f, target).length, before + 1);
    assert.equal(state.round, 2);
  });

  test(`AT6-03 [${kind}] an old or foreign approval while the planner revises changes nothing`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const before = received(f, target).length;
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer(), b = (await x.follow()).version.hash, oldPending = (await x.follow()).pending;
    await x.verdictFor(true);
    const revising = await x.follow();
    assert.equal(revising.stage, 'revising');
    // The same generation's older version is approved late, and so is an answer for another generation.
    await answerFollow(f, 'reviewer', 'result', { planReview: verdict(b) }, { id: oldPending.id });
    await answerFollow(f, 'reviewer', 'result', { planReview: verdict('f'.repeat(64)) }, { id: 'another-generation-delivery' });
    let state = await x.follow();
    assert.equal(state.stage, 'revising');
    assert.equal(state.generation, revising.generation);
    assert.equal(state.step, 2);
    assert.match(state.error, /맞지 않는|무시/);
    assert.equal(received(f, target).length, before);
    await writeFile(doc, 'c-본문');
    await x.resubmit([doc], 'C 지시');
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'delivered');
    assert.equal(containing(f, target, 'C 지시').length, 1);
    assert.equal(received(f, target).length, before + 1);
  });

  test(`AT6-04 [${kind}] a repeated submission and a repeated pass record run once`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const before = received(f, target).length;
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer(), b = (await x.follow()).version.hash;
    // The same plan arrives again from the planner while the reviewer holds it.
    await f.say('', 'plan', { status: 'plan', summary: '후속 B 지시', next: 'B 지시', handoff: '후속 인계', followUpReview: { documents: [doc], scope: 'within' }, ...x.extra });
    await f.settle();
    let state = await x.follow();
    assert.equal(state.round, 1);
    assert.equal(containing(f, reviewer, b).length, 1);
    await x.verdictFor(false);
    const noteId = (await x.follow()).pending.id;
    await answerFollow(f, 'plan', 'note', {}, { id: noteId, key: 'same-note-turn' });
    await f.engine.tick();
    await answerFollow(f, 'plan', 'note', {}, { id: noteId, key: 'same-note-turn-again' });
    await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'delivered');
    assert.equal(containing(f, target, 'B 지시').length, 1);
    assert.equal(received(f, target).length, before + 1);
    assert.equal(state.round, 1);
  });

  for (const point of ['reviewing', 'revising', 'recording']) {
    test(`AT6-05 [${kind}] cancel while ${point}: a late approval and a restart add nothing`, async t => {
      const x = await world(kind, t), { f, target } = x;
      const doc = await document(f, 'b.md', 'b-본문');
      await x.submit([doc], 'B 지시');
      const reviewer = await x.reviewer(), b = (await x.follow()).version.hash;
      if (point !== 'reviewing') await x.verdictFor(point === 'revising');
      const late = (await x.follow()).pending;
      const reviewerBefore = received(f, reviewer).length, targetBefore = received(f, target).length;
      const result = await f.engine.followUpAction({ id: f.id, action: 'cancel' });
      assert.equal(result.ok, true);
      const canceled = await x.follow();
      assert.equal(canceled.stage, 'canceled');
      await answerFollow(f, 'reviewer', 'result', { planReview: verdict(b) }, { id: late.id });
      await answerFollow(f, 'plan', 'note', {}, { id: late.id });
      await f.engine.tick();
      await f.restart(); await f.engine.tick();
      await answerFollow(f, 'reviewer', 'result', { planReview: verdict(b) }, { id: late.id });
      await f.engine.tick();
      const state = await x.follow();
      assert.equal(state.stage, 'canceled');
      assert.equal(state.generation, canceled.generation);
      assert.equal(received(f, reviewer).length, reviewerBefore);
      assert.equal(received(f, target).length, targetBefore);
    });
  }

  test(`AT6-06 [${kind}] the third version never reaches the reviewer when two rounds are allowed`, async t => {
    const x = await world(kind, t, { maxRounds: 2 }), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const before = received(f, target).length;
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer();
    await x.verdictFor(true);
    await writeFile(doc, 'c-본문');
    await x.resubmit([doc], 'C 지시');
    await x.verdictFor(true);
    const reviewerCount = received(f, reviewer).length;
    await writeFile(doc, 'd-본문');
    await x.resubmit([doc], 'D 지시');
    await f.engine.tick();
    let state = await x.follow();
    assert.equal(state.stage, 'limit');
    assert.ok(state.reason.length > 0 && state.action.length > 0);
    assert.equal((await f.live()).status, 'needs_input');
    assert.equal(state.round, 2, 'a new version does not reset the round');
    assert.equal(received(f, reviewer).length, reviewerCount);
    await writeFile(doc, 'e-본문');
    await x.resubmit([doc], 'E 지시');
    state = await x.follow();
    assert.equal(state.stage, 'limit');
    assert.equal(state.round, 2);
    assert.equal(received(f, reviewer).length, reviewerCount);
    assert.equal(received(f, target).length, before);
    assert.equal(containing(f, reviewer, 'D 지시').length, 0);
  });
}

for (const kind of KINDS) {
  test(`AT6-07 [${kind}] a plan submitted while the executor runs is reviewed, and delivered once after its result`, async t => {
    const x = await world(kind, t, { running: true }), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const running = received(f, target);
    const runningCount = running.length;
    const instruction = (await f.live()).lastInstruction;
    await x.unsolicited([doc], 'B 지시');
    let state = await x.follow();
    assert.ok(state, 'the review starts while the executor works');
    const reviewer = await x.reviewer(), b = state.version.hash;
    assert.equal(containing(f, reviewer, b).length, 1);
    assert.equal(received(f, target).length, runningCount, 'the running instruction is neither interrupted nor repeated');
    await x.verdictFor(true);
    await writeFile(doc, 'c-본문');
    await x.resubmit([doc], 'C 지시');
    await x.verdictFor(false);
    await x.record();
    await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'passed', 'passed but held back until the executor result was reviewed');
    assert.equal(received(f, target).length, runningCount);
    assert.equal(containing(f, target, 'B 지시').length + containing(f, target, 'C 지시').length, 0);
    for (const other of x.others) assert.equal(received(f, other).length, 1);
    await x.finishBusy();
    await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'delivered');
    assert.equal(containing(f, target, 'C 지시').length, 1);
    assert.equal(containing(f, target, 'B 지시').length, 0);
    assert.equal(received(f, target).length, runningCount + 1);
    assert.ok(instruction === '' || (await f.live()).lastInstruction !== undefined);
    await f.engine.tick(); await f.engine.tick();
    assert.equal(containing(f, target, 'C 지시').length, 1);
  });

  test(`AT6-08 [${kind}] no reviewer: nothing is delivered, one reason and action are shown, no round is used`, async t => {
    const x = await world(kind, t, { review: false }), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const before = received(f, target).length;
    await x.submit([doc], 'B 지시');
    await f.engine.tick();
    const state = await x.follow();
    assert.equal(state.stage, 'blocked');
    assert.ok(state.reason.length > 0 && state.action.length > 0);
    assert.equal(state.round, 0);
    assert.equal((await f.live()).reviewer, null);
    assert.equal(received(f, target).length, before);
    assert.equal(f.created.filter(row => row.role === 'reviewer').length, 0);
  });

  test(`AT6-08 [${kind}] a reviewer that is no longer read-only receives nothing`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const reviewer = await x.reviewer(), before = received(f, target).length, reviewerBefore = received(f, reviewer).length;
    f.port.reviewerModes = async () => ({ enabled: true, modes: ['full-access', 'bypassPermissions'] });
    await x.submit([doc], 'B 지시');
    await f.engine.tick();
    const state = await x.follow();
    assert.equal(state.stage, 'blocked');
    assert.match(state.reason, /읽기 전용/);
    assert.ok(state.action.length > 0);
    assert.equal(state.round, 0);
    assert.equal(received(f, reviewer).length, reviewerBefore);
    assert.equal(received(f, target).length, before);
  });

  test(`AT6-08 [${kind}] a reviewer turn that changed files is invalid and consumes no round`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const before = received(f, target).length;
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer(), b = (await x.follow()).version.hash;
    assert.equal((await x.follow()).round, 1);
    await answerFollow(f, 'reviewer', 'result', { planReview: verdict(b) }, { evidence: { changed: true, pushes: [], report: '' } });
    await f.engine.tick();
    const state = await x.follow();
    assert.equal(state.stage, 'blocked');
    assert.equal(state.round, 0, 'the invalid turn gives its round back');
    assert.ok(state.reason.length > 0 && state.action.length > 0);
    assert.equal(received(f, target).length, before);
    assert.equal(containing(f, reviewer, b).length, 1);
  });
}

for (const old of [7, 8]) {
  test(`AT6-09(a) contract ${old}: a later plan still goes straight to the executor, once, with the round untouched`, async t => {
    const f = await general(t, { contract: old });
    let w = await f.live();
    const executor = w.execute.id, reviewer = w.reviewer.id, round = w.planReview.round;
    const reviewerBefore = received(f, reviewer).length, executorBefore = received(f, executor).length;
    const doc = await document(f, 'old.md', '본문');
    await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n구계약 후속 지시', followUpReview: { documents: [doc], scope: 'within' } });
    await f.engine.tick();
    w = await f.live();
    assert.equal(w.followUp ?? null, null);
    assert.equal(w.planReview.round, round);
    assert.equal(received(f, reviewer).length, reviewerBefore);
    assert.equal(containing(f, executor, '구계약 후속 지시').length, 1);
    assert.equal(received(f, executor).length, executorBefore + 1);
  });
}

for (const kind of KINDS) {
  test(`AT6-09(b) [${kind}] a plain in-scope revision with no review request reaches only its target, once`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const reviewer = await x.reviewer(), picker = f.pickers.length;
    const reviewerBefore = received(f, reviewer).length, targetBefore = received(f, target).length;
    const othersBefore = x.others.map(id => received(f, id).length);
    await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n보완 지시', ...x.extra });
    await f.engine.tick();
    assert.equal((await f.live()).followUp ?? null, null);
    assert.equal(received(f, reviewer).length, reviewerBefore);
    assert.equal(containing(f, target, '보완 지시').length, 1);
    assert.equal(received(f, target).length, targetBefore + 1);
    assert.deepEqual(x.others.map(id => received(f, id).length), othersBefore);
    assert.equal(f.pickers.length, picker);
    assert.equal((await f.live()).planReview.round, 1);
  });
}

const scopeCases = {
  model: { extras: { executorModel: 'codex/other' } },
  thinking: { extras: { executorThinking: 'low' } },
  repositories: { extras: f => ({ repositories: [`${f.dir}/another-repository`] }) },
  planner: { scope: 'outside' },
  reviewer: { verdictScope: 'outside' },
};
async function reachScope(x, name, doc) {
  const { f } = x, spec = scopeCases[name];
  const extras = typeof spec.extras === 'function' ? spec.extras(f) : spec.extras ?? {};
  await x.submit([doc], 'B 지시', spec.scope ?? 'within', extras);
  await x.verdictFor(false, spec.verdictScope ?? 'within');
  await x.record();
  await f.engine.tick();
}
for (const kind of KINDS) for (const name of Object.keys(scopeCases)) {
  test(`AT6-11 [${kind}] ${name} outside the delegation stops before any delivery, then one approval delivers once`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const reviewer = await x.reviewer();
    const before = received(f, target).length, createdBefore = f.created.length, reviewerBefore = () => received(f, reviewer).length;
    const othersBefore = x.others.map(id => received(f, id).length);
    await reachScope(x, name, doc);
    let state = await x.follow();
    assert.equal(state.stage, 'scope');
    assert.ok(state.reason.length > 0 && state.action.length > 0);
    assert.equal(received(f, target).length, before);
    assert.equal(f.created.length, createdBefore);
    const reviewerAfter = reviewerBefore(), pendingId = state.pending?.id ?? 'gone';
    // A restart and a repeated pass record must not move it.
    await f.restart(); await f.engine.tick();
    await answerFollow(f, 'plan', 'note', {}, { id: pendingId });
    await answerFollow(f, 'reviewer', 'result', { planReview: verdict(state.version.hash) }, { id: pendingId });
    await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'scope');
    assert.equal(received(f, target).length, before);
    assert.equal(f.created.length, createdBefore);
    const approved = await f.engine.followUpAction({ id: f.id, action: 'approve' });
    assert.equal(approved.ok, true, approved.detail);
    await f.engine.tick();
    assert.equal(containing(f, target, 'B 지시').length, 1);
    assert.equal(received(f, target).length, before + 1);
    assert.equal(reviewerBefore(), reviewerAfter, 'approval delivers the same fingerprint without another review');
    assert.deepEqual(x.others.map(id => received(f, id).length), othersBefore);
    assert.equal((await f.engine.followUpAction({ id: f.id, action: 'approve' })).ok, false);
    await f.engine.tick(); await f.restart(); await f.engine.tick();
    assert.equal(received(f, target).length, before + 1);
    assert.equal((await x.follow()).stage, 'delivered');
  });
  test(`AT6-11 [${kind}] ${name} rejected: the generation expires and nothing arrives later`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    const reviewer = await x.reviewer();
    const before = received(f, target).length;
    await reachScope(x, name, doc);
    const hash = (await x.follow()).version.hash;
    const rejected = await f.engine.followUpAction({ id: f.id, action: 'reject' });
    assert.equal(rejected.ok, true);
    assert.equal((await x.follow()).stage, 'expired');
    const reviewerAfter = received(f, reviewer).length;
    await answerFollow(f, 'reviewer', 'result', { planReview: verdict(hash) }, { id: 'late' });
    await answerFollow(f, 'plan', 'note', {}, { id: 'late-note' });
    await f.restart(); await f.engine.tick(); await f.engine.tick();
    assert.equal((await x.follow()).stage, 'expired');
    assert.equal(received(f, target).length, before);
    assert.equal(received(f, reviewer).length, reviewerAfter);
  });
}
const D1 = 'D1-원문: 첫 번째 문서 내용입니다.\n둘째 줄 ✓', D2 = 'D2-원문: 교체된 두 번째 문서입니다.\n둘째 줄 ✗';
const COPY = /\n고정 사본: (.+)\n문서 지문: ([a-f0-9]{64})\n/;
/** The message and the fixed-copy file it points at must both equal the fixture bytes. */
async function assertCopy(message, original) {
  assert.ok(message.prompt.includes(original), 'the message carries the document verbatim');
  const m = COPY.exec(message.prompt);
  assert.ok(m, 'the message names its fixed copy and fingerprint');
  assert.equal((await readFile(m[1])).toString('utf8'), original);
  assert.equal(m[2], sha256(Buffer.from(original)));
}
const mentions = (f, agent, ...texts) => received(f, agent).filter(row => texts.some(text => row.prompt.includes(text)));

for (const kind of KINDS) {
  test(`AT6-12 [${kind}] control: unchanged document reaches reviewer and executor byte for byte, once each`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'd.md', D1);
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer();
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    const toReviewer = mentions(f, reviewer, D1), toTarget = mentions(f, target, D1);
    assert.equal(toReviewer.length, 1);
    assert.equal(toTarget.length, 1);
    await assertCopy(toReviewer[0], D1);
    await assertCopy(toTarget[0], D1);
  });

  test(`AT6-12(a) [${kind}] replaced before the reviewer received it: neither role gets d1, and d2 flows after resubmission`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'd.md', D1);
    const reviewer = await x.reviewer();
    const targetBefore = received(f, target).length;
    f.agents.get(reviewer).status = 'running';
    await x.submit([doc], 'B 지시');
    await writeFile(doc, D2);
    f.agents.get(reviewer).status = 'idle';
    await f.engine.tick();
    let state = await x.follow();
    assert.equal(state.stage, 'replace');
    assert.ok(state.action.length > 0 && state.reason.includes('바뀌'));
    assert.equal(state.round, 0);
    assert.equal(mentions(f, reviewer, D1, state.version.hash).length, 0);
    assert.equal(mentions(f, target, D1, D2).length, 0);
    assert.ok(mentions(f, x.planner, '다시 제출').length >= 1, 'the planner is told to resubmit');
    await x.resubmit([doc], 'D2 지시');
    state = await x.follow();
    assert.equal(state.round, 1);
    const toReviewer = mentions(f, reviewer, D2);
    assert.equal(toReviewer.length, 1);
    await assertCopy(toReviewer[0], D2);
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    const toTarget = mentions(f, target, D2);
    assert.equal(toTarget.length, 1);
    await assertCopy(toTarget[0], D2);
    assert.equal(mentions(f, target, D1).length, 0);
    assert.equal(received(f, target).length, targetBefore + 1);
  });

  test(`AT6-12(b) [${kind}] replaced after the reviewer read d1: the executor gets neither, d2 is round 2`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'd.md', D1);
    const targetBefore = received(f, target).length;
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer();
    await assertCopy(mentions(f, reviewer, D1)[0], D1);
    await writeFile(doc, D2);
    await x.verdictFor(false);
    await f.engine.tick();
    let state = await x.follow();
    assert.equal(state.stage, 'replace');
    assert.equal(received(f, target).length, targetBefore);
    assert.equal(mentions(f, target, D1, D2).length, 0);
    await x.resubmit([doc], 'D2 지시');
    state = await x.follow();
    assert.equal(state.round, 2);
    assert.equal(mentions(f, reviewer, D2).length, 1);
    await assertCopy(mentions(f, reviewer, D2)[0], D2);
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    assert.equal(mentions(f, target, D2).length, 1);
    await assertCopy(mentions(f, target, D2)[0], D2);
    assert.equal(mentions(f, target, D1).length, 0);
    assert.equal(mentions(f, reviewer, D1).length, 1);
  });

  test(`AT6-12(c) [${kind}] replaced after the pass was recorded, before delivery: the executor gets neither version`, async t => {
    const x = await world(kind, t, { running: true }), { f, target } = x;
    const doc = await document(f, 'd.md', D1);
    const targetBefore = received(f, target).length;
    await x.unsolicited([doc], 'B 지시');
    const reviewer = await x.reviewer();
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    assert.equal((await x.follow()).stage, 'passed');
    await writeFile(doc, D2);
    await x.finishBusy(); await f.engine.tick();
    let state = await x.follow();
    assert.equal(state.stage, 'replace');
    assert.equal(received(f, target).length, targetBefore);
    assert.equal(mentions(f, target, D1, D2).length, 0);
    await assertCopy(mentions(f, reviewer, D1)[0], D1);
    await x.resubmit([doc], 'D2 지시');
    assert.equal((await x.follow()).round, 2);
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    assert.equal(mentions(f, target, D2).length, 1);
    await assertCopy(mentions(f, target, D2)[0], D2);
    assert.equal(mentions(f, target, D1).length, 0);
  });

  test(`AT6-12(d) [${kind}] replaced after the executor received d1: nothing newer is delivered`, async t => {
    const x = await world(kind, t), { f, target } = x;
    const doc = await document(f, 'd.md', D1);
    await x.submit([doc], 'B 지시');
    const reviewer = await x.reviewer();
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    await assertCopy(mentions(f, target, D1)[0], D1);
    await assertCopy(mentions(f, reviewer, D1)[0], D1);
    const reviewerCount = received(f, reviewer).length, targetCount = received(f, target).length;
    await writeFile(doc, D2);
    await f.engine.tick(); await f.restart(); await f.engine.tick();
    assert.equal(received(f, reviewer).length, reviewerCount);
    assert.equal(received(f, target).length, targetCount);
    assert.equal(mentions(f, reviewer, D2).length + mentions(f, target, D2).length, 0);
    assert.equal((await x.follow()).stage, 'delivered');
  });
}

for (const evidence of ['saved identity', 'late first hook']) {
  test(`reconciliation waits on an uncertain review ID and applies the original verdict once through ${evidence}`, async t => {
  let now = Date.UTC(2026, 9, 14);
  const x = await world('general', t, { now: () => now }), { f, planner } = x;
  const queries = [];
  f.port.readDeliveryTurn = async query => {
    queries.push(query);
    return { kind: 'waiting', reason: 'receipt-missing' };
  };
  const send = f.port.send;
  let lost;
  f.port.send = async (id, prompt, messageId) => {
    await send(id, prompt, messageId);
    if (prompt.includes('후속 계획을 읽기 전용으로 검증하세요')) {
      lost = messageId;
      throw Error('response lost after daemon accepted the send');
    }
  };
  await x.submit([], '원본 송신 응답 유실');
  const before = await f.live();
  const reviewer = before.reviewer.id, review = before.followUp.pending;
  assert.equal(review.stage, 'sending');
  assert.equal(review.id, lost);
  assert.equal(received(f, reviewer).filter(row => row.messageId === lost).length, 1);
  const plannerBefore = received(f, planner).length;
  const turnId = 'later-verified-review-outcome';
  f.agents.get(reviewer).status = 'idle';
  if (evidence === 'saved identity') {
    await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
    assert.equal((await x.follow()).reviewAttempt.ending.turnId, turnId);
  }
  await f.restart();
  const checks = evidence === 'saved identity' ? 1 : 6;
  for (let i = 0; i < checks; i++) { now += 24 * 60 * 60_000; await f.engine.tick(); }
  assert.ok(queries.every(query => query.deliveryId === lost));
  assert.equal((await x.follow()).verdict, null);
  assert.equal(received(f, reviewer).filter(row => row.messageId === lost).length, 1);
  assert.equal(received(f, planner).length, plannerBefore);
  assert.match((await f.live()).detail, /receipt-missing/);
  const history = { key: 'late-original-review', turnId, text: block('result', { planReview: verdict(review.hash) }),
    failed: null, messageIds: [lost], messageTurns: { [lost]: turnId } };
  f.port.readDeliveryTurn = async query => query.deliveryId === lost && query.ended?.turnId === turnId
    ? { kind: 'settled', receiptId: lost, turnId, outcome: 'completed', history }
    : { kind: 'waiting', reason: 'receipt-missing' };
  if (evidence === 'saved identity') {
    now += 24 * 60 * 60_000;
    await f.engine.tick();
  } else {
    await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
  }
  await f.restart(); await f.engine.tick();
  const after = await f.live();
  assert.equal(after.followUp.verdict.verdict, 'APPROVED');
  assert.equal(after.followUp.round, 1);
  assert.equal(after.processed.filter(key => key === history.key).length, 1);
  assert.equal(received(f, planner).length, plannerBefore + 1);
  assert.equal(received(f, reviewer).filter(row => row.messageId === lost).length, 1);
});
}
