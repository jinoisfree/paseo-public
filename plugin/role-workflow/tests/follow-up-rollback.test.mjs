import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { previousBuild } from './previous-build.mjs';
import { world, answerMain, answerFollow, document, verdict, received, containing, sha256 } from './follow-up-fixture.mjs';

const BASE = '0eb04562fe2de0bd6b9ff8fda7edd737a24b6378';
let previous, Previous;
before(async () => {
  previous = await previousBuild(BASE);
  Previous = previous.WorkflowEngine;
});
after(() => previous.dispose());

const digest = async file => sha256(await readFile(file));
/** Receipts per conversation; the conversations are fixed on first use because a previous build shows guard IDs. */
const cast = new WeakMap();
const everyone = async x => {
  if (!cast.has(x)) cast.set(x, [x.planner, await x.reviewer(), x.target, ...x.others].filter(Boolean));
  return Object.fromEntries(cast.get(x).map(id => [id, received(x.f, id).length]));
};

/** Moves the world into one of the three review states the plan names. */
async function reach(x, state, doc) {
  const { f } = x;
  await x.submit([doc], 'B 지시');
  if (state === 'reviewing') return;
  await x.verdictFor(state === 'revising');
  if (state === 'revising') return;
  // 'recording': the pass is approved and the planner has been asked to record it.
}
/** Finishes whichever state the world is in and checks that the result equals the uninterrupted flow. */
async function finish(x, state, doc) {
  const { f, target } = x;
  const reviewer = await x.reviewer();
  if (state === 'reviewing') await x.verdictFor(true);
  if (state !== 'recording') {
    await writeFile(doc, 'c-본문');
    await x.resubmit([doc], 'C 지시');
    await x.verdictFor(false);
  }
  await x.record();
  await f.engine.tick();
  assert.equal((await x.follow()).stage, 'delivered');
  assert.equal(containing(f, target, 'B 지시').length, state === 'recording' ? 1 : 0);
  assert.equal(containing(f, target, state === 'recording' ? 'B 지시' : 'C 지시').length, 1);
  assert.equal(containing(f, target, '지시').filter(row => row.prompt.includes('고정 사본')).length, 1);
}

for (const state of ['reviewing', 'revising', 'recording']) {
  test(`AT6-10a ${state}: a previous build sees a safe wait, the file is untouched, and the new build resumes once`, async t => {
    const x = await world('general', t), { f } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    await reach(x, state, doc);
    const authority = path.join(f.dir, 'follow-up', `${f.id}.json`);
    const before = { generation: (await x.follow()).generation, hash: (await x.follow()).version.hash, round: (await x.follow()).round,
      stage: (await x.follow()).stage, counts: await everyone(x), bytes: await digest(authority) };
    await f.restart(undefined, Previous);
    for (let i = 0; i < 2; i++) { await f.engine.tick(); await f.restart(undefined, Previous); }
    await f.engine.tick();
    const old = (await f.engine.list()).workflows.find(row => row.id === f.id);
    assert.equal(old.status, 'needs_input');
    assert.equal((await f.engine.db()).workflows[0].pending, null);
    assert.deepEqual(await everyone(x), before.counts, 'the previous build sends nothing');
    assert.equal(await digest(authority), before.bytes, 'the authority file is byte-identical across the previous build');
    assert.equal(JSON.parse(await readFile(f.file, 'utf8')).workflows[0].followUp, undefined);
    await f.restart(); await f.engine.tick();
    const resumed = await x.follow();
    assert.deepEqual({ generation: resumed.generation, hash: resumed.version.hash, round: resumed.round, stage: resumed.stage },
      { generation: before.generation, hash: before.hash, round: before.round, stage: before.stage });
    assert.notEqual(resumed.stage, 'stopped');
    assert.deepEqual(await everyone(x), before.counts, 'resuming repeats no delivery already made');
    await finish(x, state, doc);
  });
}

test('AT6-10a an unsent delivery is sent exactly once after the round trip', async t => {
  const x = await world('general', t), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  f.agents.get(x.planner).status = 'running';
  await x.verdictFor(false);
  assert.equal((await x.follow()).pending.stage, 'queued', 'the pass record waits for a busy planner');
  const counts = await everyone(x);
  await f.restart(undefined, Previous); await f.engine.tick();
  assert.deepEqual(await everyone(x), counts);
  await f.restart(); f.agents.get(x.planner).status = 'idle';
  await f.engine.tick(); await f.engine.tick();
  assert.equal(containing(f, x.planner, '통과').length + containing(f, x.planner, '기록하세요').length >= 1, true);
  assert.equal(received(f, x.planner).length, counts[x.planner] + 1);
  assert.equal((await x.follow()).pending.stage, 'sent');
  await x.record(); await f.engine.tick();
  assert.equal(containing(f, x.target, 'B 지시').length, 1);
});

const damage = {
  deleted: { file: file => rm(file), reason: /기록 파일이 없/ },
  truncated: { file: async file => { const text = await readFile(file, 'utf8'); await writeFile(file, text.slice(0, Math.floor(text.length / 2))); }, reason: /읽지 못/ },
  'another job': { file: async file => { const row = JSON.parse(await readFile(file, 'utf8')); row.id = 'another-job'; await writeFile(file, JSON.stringify(row)); }, reason: /작업 ID/ },
  'fingerprint changed': { file: async file => { const row = JSON.parse(await readFile(file, 'utf8')); row.hash = 'e'.repeat(64); await writeFile(file, JSON.stringify(row)); }, reason: /세대 또는 버전 지문/ },
  'progressed by the previous build': { progressed: true, reason: /이전 버전이 실행되는 동안 작업이 진행/ },
};
for (const [name, spec] of Object.entries(damage)) {
  test(`AT6-10c ${name}: the generation stops, nothing is sent, the remaining file is kept`, async t => {
    const x = await world('general', t), { f } = x;
    const doc = await document(f, 'b.md', 'b-본문');
    await x.submit([doc], 'B 지시');
    const authority = path.join(f.dir, 'follow-up', `${f.id}.json`);
    const counts = await everyone(x), b = (await x.follow()).version.hash;
    await f.restart(undefined, Previous); await f.engine.tick();
    if (spec.progressed) {
      // The user talks to the planner in the previous build, which moves the main record on.
      await f.engine.ended(x.planner, 'previous-build-turn', '<paseo-workflow>{"status":"note","summary":"n","next":"","handoff":"h","checks":[]}</paseo-workflow>', null, '', false, '사용자 질문');
      await f.settle();
    } else await spec.file(authority);
    const kept = await stat(authority).then(() => digest(authority), () => null);
    await f.restart(); await f.engine.tick();
    let state = await x.follow();
    assert.equal(state.stage, 'stopped');
    assert.match(state.reason, spec.reason);
    assert.deepEqual(await everyone(x), counts);
    assert.equal(await stat(authority).then(() => digest(authority), () => null), kept, 'the file is neither rewritten nor deleted');
    await answerFollow(f, 'reviewer', 'result', { planReview: verdict(b) }, { id: 'late' });
    await f.engine.tick(); await f.restart(); await f.engine.tick(); await f.engine.tick();
    state = await x.follow();
    assert.equal(state.stage, 'stopped');
    assert.deepEqual(await everyone(x), counts);
    assert.equal(containing(f, x.target, 'B 지시').length, 0);
  });
}

/**
 * AT6-13: a generation that has ended is a closed record. A previous build drops the key from the main
 * file, and the new build must neither read the last working stage as a live generation nor reuse its number.
 */
const ended = {
  delivered: async x => {
    await x.submit([await document(x.f, 'b.md', 'b-본문')], 'B 지시');
    await x.verdictFor(false); await x.record(); await x.f.engine.tick();
  },
  canceled: async x => {
    await x.submit([await document(x.f, 'b.md', 'b-본문')], 'B 지시');
    assert.equal((await x.f.engine.followUpAction({ id: x.f.id, action: 'cancel' })).ok, true);
  },
  expired: async x => {
    await x.submit([await document(x.f, 'b.md', 'b-본문')], 'B 지시', 'outside');
    await x.verdictFor(false); await x.record(); await x.f.engine.tick();
    assert.equal((await x.follow()).stage, 'scope');
    assert.equal((await x.f.engine.followUpAction({ id: x.f.id, action: 'reject' })).ok, true);
  },
};
for (const [stage, reach] of Object.entries(ended)) {
  test(`AT6-13 ${stage}: new build, previous build, new build keeps the closed generation and the running work`, async t => {
    const x = await world('general', t), { f } = x;
    await reach(x);
    const authority = path.join(f.dir, 'follow-up', `${f.id}.json`);
    const closed = await x.follow();
    assert.equal(closed.stage, stage);
    // The ending transition and the authority file are written together.
    assert.equal(JSON.parse(await readFile(authority, 'utf8')).ended.stage, stage);
    const live = await f.live();
    const before = { status: live.status, pending: live.pending && { id: live.pending.id, role: live.pending.role, stage: live.pending.stage },
      detail: live.detail, counts: await everyone(x), generation: closed.generation, bytes: await digest(authority) };
    await f.restart(undefined, Previous);
    for (let i = 0; i < 2; i++) { await f.engine.tick(); await f.restart(undefined, Previous); }
    await f.engine.tick();
    assert.equal(JSON.parse(await readFile(f.file, 'utf8')).workflows[0].followUp, undefined, 'the previous build dropped the key');
    await f.restart(); await f.engine.tick(); await f.engine.tick();
    const back = await f.live();
    assert.equal(back.followUp.stage, stage, 'the generation is still closed');
    assert.equal(back.followUp.generation, before.generation);
    assert.notEqual(back.followUp.stage, 'stopped');
    assert.equal(back.status, before.status);
    assert.deepEqual(back.pending && { id: back.pending.id, role: back.pending.role, stage: back.pending.stage }, before.pending);
    assert.deepEqual(await everyone(x), before.counts, 'the planner, the reviewer and the executor received nothing more');
    assert.equal(await digest(authority), before.bytes);
    // A new request is the next generation and goes through a normal round trip.
    const doc = await document(f, 'next.md', 'n-본문');
    // A cancelled review leaves its conversation idle again; the others are as they were.
    f.agents.get(await x.reviewer()).status = 'idle';
    await x.unsolicited([doc], 'N 지시');
    const next = await x.follow();
    assert.equal(next.generation, before.generation + 1);
    assert.equal(containing(f, await x.reviewer(), 'N 지시').length, 1);
    await x.verdictFor(false); await x.record(); await f.engine.tick();
    if (stage === 'delivered') {
      // The executor is still running the first delivery: the second pass waits for its result, exactly as AT6-07.
      assert.equal((await x.follow()).stage, 'passed');
      assert.equal(containing(f, x.target, 'N 지시').length, 0);
    } else {
      assert.equal((await x.follow()).stage, 'delivered');
      assert.equal(containing(f, x.target, 'N 지시').length, 1);
    }
  });
}

test('REQ-17.AC-03-T2: a scope wait kept beside a running executor survives a round trip through the previous build', async t => {
  const x = await world('general', t, { running: true }), { f } = x;
  const reads = new Map();
  f.port.readDeliveryTurn = async query => reads.get(query.deliveryId)?.(query) ?? { kind: 'waiting', reason: 'running' };
  await x.unsolicited([await document(f, 'b.md', 'b-본문')], 'B 지시', 'outside');
  const w0 = await f.live(), review = w0.followUp.pending, reviewer = w0.reviewer.id, turnId = 'scope-review-turn';
  const text = `<paseo-workflow>${JSON.stringify({ status: 'result', summary: 'r', next: '', handoff: 'h', checks: [], planReview: verdict(review.hash, false, 'outside') })}</paseo-workflow>`;
  const history = { key: 'scope-review-result', turnId, text, failed: null, messageIds: [review.id], messageTurns: { [review.id]: turnId } };
  reads.set(review.id, () => ({ kind: 'settled', receiptId: review.id, turnId, outcome: 'completed', history }));
  f.agents.get(reviewer).status = 'idle';
  f.histories.set(reviewer, history);
  await f.engine.deliveryEnded(reviewer, { turnId, outcome: 'completed' });
  await f.settle();
  await x.record();
  const w = await f.live();
  assert.equal(w.followUp.stage, 'scope');
  assert.equal(w.status, 'active');
  const slots = row => ({ stage: row.followUp?.stage, main: row.pending && { id: row.pending.id, role: row.pending.role, stage: row.pending.stage },
    channel: row.followUp?.pending ?? null });
  const before = slots(w);
  assert.equal(before.main.role, 'execute');
  await f.restart(undefined, Previous);
  await f.engine.list();
  await f.restart();
  assert.deepEqual(slots(await f.live()), before);
});
