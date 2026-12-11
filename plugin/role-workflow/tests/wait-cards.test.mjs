import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { WorkflowEngine } from '../server/engine.ts';
import { pushReviewKey } from '../server/push-review.ts';
import { world, document, received, containing, answerMain, choice } from './follow-up-fixture.mjs';
import { fixture, block, flush } from './brainstorm-fixture.mjs';
import { followUpScopeWait, pushApprovalWait, storedShape, PUSH_TARGET } from './fixtures/wait-card-scenarios.mjs';

// REQ-69E0-15 AC-05 and REQ-69E0-16 (server side): the plugin's waits for the user appear as cards in the conversation.
const STALE = '카드가 가리키는 후속 검토가 바뀌었습니다. 최신 카드에서 다시 선택하세요.';
const base = JSON.parse(await readFile(new URL('./fixtures/wait-card-keys-base.json', import.meta.url), 'utf8'));

/**
 * The conversation timelines a real port reads: a card id is posted once per conversation, and a card already in the
 * timeline (for example after a restart) is found instead of posted again. `mode` makes the port fail or stay unsure.
 */
function timelines() {
  const cards = new Map(), posts = [];
  const host = {
    posts, cards, mode: 'ok', calls: 0,
    ensureWaitCard: async (agentId, card) => {
      host.calls++;
      if (host.mode === 'throw') throw new Error('offline');
      if (host.mode === 'unknown') return false;
      const ids = cards.get(agentId) ?? new Set();
      cards.set(agentId, ids);
      if (!ids.has(card.id)) { ids.add(card.id); posts.push(structuredClone({ agentId, ...card })); }
      return true;
    },
  };
  host.Engine = class extends WorkflowEngine {
    constructor(file, port, ...rest) { port.ensureWaitCard = host.ensureWaitCard; super(file, port, ...rest); }
  };
  return host;
}
const settled = async f => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};
const followUpCards = host => host.posts.filter(post => post.kind === 'follow-up-wait');
const pushCards = host => host.posts.filter(post => post.kind === 'push-approval');
/** A copy: the live follow-up record changes in place. */
const follow = async x => structuredClone(await x.follow());
const expectOf = follow => ({ generation: follow.generation, stage: follow.stage, hash: follow.version?.hash ?? '' });
const followUpId = (id, e) => `role-workflow-follow-up:${id}:${e.generation}:${e.stage}:${e.hash}`;
/** The planner answers the push approval wait again, with targets at `commit`. */
async function reportPushWait(f, commit) {
  const w = await f.live(), agent = w.plan;
  f.agents.get(agent.id).status = 'idle';
  const key = `push-wait-${f.sent.length}-${commit.slice(0, 4)}`;
  const text = `푸시 승인을 기다립니다.\n${block('input', { summary: '푸시 승인 대기', next: '푸시 승인 대기', repositories: [f.dir], pushTargets: [{ ...PUSH_TARGET, repository: f.dir, commit }] })}`;
  f.histories.set(agent.id, { text, key, failed: null, messageIds: [] });
  await f.engine.ended(agent.id, key, text, null, '', false, '', false, []);
  await f.settle();
}
/** A second version of the same generation: the planner reports a changed plan, the reviewer passes it, outside the delegation. */
async function nextVersion(x, name, content) {
  const doc = await document(x.f, name, content);
  await x.unsolicited([doc], `${name} 지시`, 'outside');
  await x.verdictFor(false, 'within');
  await x.record();
  await x.f.engine.tick();
}

test('REQ-15.AC-05-T1: a planner turn that asked through the question tool and then planned is handled once', async t => {
  const x = await world('general', t, { contract: 10 }), { f } = x;
  const planner = x.planner, before = f.sent.length, executorBefore = received(f, x.target).length;
  f.agents.get(planner).status = 'running';
  const questions = [{ question: '어느 범위로 진행할까요?', header: '범위', options: [{ label: '좁게 (추천)' }, { label: '넓게' }] }];
  await f.engine.permission(planner, { id: 'permission-scope-q', kind: 'question', name: 'request_user_input', input: { questions } });
  await f.engine.permissionResolved(planner, 'permission-scope-q', { behavior: 'allow', updatedInput: { questions, answers: { 범위: '좁게 (추천)' } } });
  await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n질문 뒤 구현' });
  await f.engine.tick();
  const w = await f.live();
  assert.ok(!['error', 'needs_input'].includes(w.status), `${w.status}: ${w.detail}`);
  assert.equal(containing(f, x.target, '질문 뒤 구현').length, 1);
  assert.equal(received(f, x.target).length, executorBefore + 1);
  assert.equal(f.sent.slice(before).filter(row => row.id === planner && /계획을 다시/.test(row.prompt)).length, 0);
});

test('REQ-16.AC-01-T1: a follow-up review waiting at scope posts one card to the planner conversation', async t => {
  const host = timelines();
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  const state = await follow(x);
  assert.equal(state.stage, 'scope');
  const cards = followUpCards(host);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].agentId, (await f.live()).plan.id);
  assert.deepEqual(cards[0].data, { workflowId: f.id, generation: state.generation, stage: 'scope', hash: state.version.hash });
  assert.equal(cards[0].id, followUpId(f.id, cards[0].data));
  assert.ok(cards[0].id.endsWith(`:${state.version.hash}`));
});

test('REQ-16.AC-02-T1: a push approval wait with targets posts one card to the reporting conversation', async t => {
  const host = timelines();
  const x = await pushApprovalWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  const w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  const cards = pushCards(host), key = pushReviewKey(w.pushTargets);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].agentId, w.plan.id);
  assert.deepEqual(cards[0].data, { workflowId: f.id, key });
  assert.equal(cards[0].id, `role-workflow-push-approval:${f.id}:${key}`);
});

test('REQ-16.AC-02-T1: a general (single conversation) task reporting a push wait on a 푸시대상 line gets one card', async t => {
  const host = timelines();
  const f = await fixture(t, { mode: 'general', contract: 10, Engine: host.Engine });
  f.engine.probe = { repository: async dir => dir };
  const target = { ...PUSH_TARGET, repository: f.dir };
  const text = `구현과 검증을 마쳤습니다. 푸시 승인을 기다립니다.\n푸시대상: ${JSON.stringify([target])}`;
  f.agents.get('A').status = 'idle';
  f.histories.set('A', { text, key: 'general-push', failed: null, messageIds: [] });
  await f.engine.ended('A', 'general-push', text, null, 'goal', false, 'goal');
  await f.settle();
  await settled(f);
  const w = await f.live();
  assert.equal(w.mode, 'general');
  assert.equal(w.pushApprovalPending, true);
  const cards = pushCards(host);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].agentId, 'A');
  assert.deepEqual(cards[0].data, { workflowId: f.id, key: pushReviewKey([target]) });
});

test('REQ-16.AC-04-T1: one card per wait across saves and a restart; a new generation, version or push target adds one', async t => {
  const host = timelines();
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  for (let i = 0; i < 3; i++) { await f.engine.tick(); await settled(f); }
  await f.restart();
  await f.engine.tick(); await f.engine.tick();
  await settled(f);
  assert.equal(followUpCards(host).length, 1);
  // Same generation and stage, another plan version.
  await nextVersion(x, 'v2.md', 'v2-본문');
  await settled(f);
  assert.equal((await follow(x)).generation, 1);
  assert.equal(followUpCards(host).length, 2);
  // A new generation.
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'cancel' })).ok, true);
  await nextVersion(x, 'g2.md', 'g2-본문');
  await settled(f);
  assert.equal((await follow(x)).generation, 2);
  assert.equal(followUpCards(host).length, 3);
  assert.equal(new Set(followUpCards(host).map(card => card.id)).size, 3);
});

test('REQ-16.AC-04-T1: a push target with another commit adds one card; the same targets do not', async t => {
  const host = timelines();
  const x = await pushApprovalWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  await reportPushWait(f, 'a'.repeat(40));
  await f.restart(); await f.engine.tick();
  // The scenario's repository probe belongs to the engine instance.
  f.engine.probe = { repository: async dir => dir };
  await settled(f);
  assert.equal(pushCards(host).length, 1);
  await reportPushWait(f, 'b'.repeat(40));
  await settled(f);
  assert.equal(pushCards(host).length, 2);
  assert.notEqual(pushCards(host)[0].id, pushCards(host)[1].id);
});

test('REQ-16.AC-05-T1: a failed or unsettled post changes nothing and is tried again on the next tick', async t => {
  const host = timelines();
  host.mode = 'throw';
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  assert.ok(host.calls >= 1, 'the post was attempted');
  assert.equal(host.posts.length, 0);
  const failed = await f.live(), stored = await readFile(f.file, 'utf8');
  assert.equal(failed.status, 'needs_input');
  assert.equal((await follow(x)).stage, 'scope');
  // Unknown presence posts nothing either.
  host.mode = 'unknown';
  await f.engine.tick(); await settled(f);
  assert.equal(host.posts.length, 0);
  assert.equal(await readFile(f.file, 'utf8'), stored, 'nothing about the card is stored');
  host.mode = 'ok';
  await f.engine.tick(); await settled(f);
  assert.equal(followUpCards(host).length, 1);
  const after = await f.live();
  assert.deepEqual([after.status, after.detail], [failed.status, failed.detail]);
  assert.equal(await readFile(f.file, 'utf8'), stored, 'a successful post stores nothing either');
  await f.engine.tick(); await settled(f);
  assert.equal(followUpCards(host).length, 1);
});

test('REQ-16.AC-05-T1: an archived or missing planner conversation gets no card', async t => {
  const host = timelines();
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  const planner = (await f.live()).plan.id;
  host.posts.length = 0;
  host.cards.clear();
  await f.restart();
  f.agents.get(planner).archived = true;
  await f.engine.tick(); await settled(f);
  assert.equal(host.posts.length, 0);
});

test('REQ-16.AC-07-T1: the waits post their cards and store exactly the base key sets', async t => {
  const scopeHost = timelines();
  const scope = await followUpScopeWait(t, { Engine: scopeHost.Engine });
  await settled(scope.f);
  assert.equal(followUpCards(scopeHost).length, 1);
  assert.deepEqual(await storedShape(scope), base.followUpScope);
  const pushHost = timelines();
  const push = await pushApprovalWait(t, { Engine: pushHost.Engine });
  await settled(push.f);
  assert.equal(pushCards(pushHost).length, 1);
  assert.deepEqual(await storedShape(push), base.pushApproval);
});

test('REQ-16.AC-07-T2: a retired parallel task and a delivery recovery wait get no card; the control gets one', async t => {
  const host = timelines();
  const x = await pushApprovalWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  await f.engine.close();
  const snapshot = JSON.parse(await readFile(f.file, 'utf8'));
  const row = snapshot.workflows[0];
  snapshot.workflows.push({ ...structuredClone(row), id: 'parallel-task', number: 90, parallel: { enabled: true } });
  snapshot.workflows.push({ ...structuredClone(row), id: 'recovery-task', number: 91,
    plan: { ...row.plan, id: 'rollback-guard:recovery-task:plan' }, detail: `전달 복구 대기 [result-delivery:v1:1:${'d'.repeat(64)}]` });
  await f.restart(snapshot);
  await f.engine.tick(); await f.engine.tick();
  await settled(f);
  const by = id => pushCards(host).filter(card => card.data.workflowId === id).length;
  assert.equal(by(f.id), 1, 'the control task has its card');
  assert.equal(by('parallel-task'), 0);
  assert.equal(by('recovery-task'), 0);
});

test('REQ-16.AC-09-T1: an expect from an earlier generation changes nothing; the current one approves once', async t => {
  const host = timelines();
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f, target } = x;
  const first = expectOf(await follow(x));
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'cancel' })).ok, true);
  await nextVersion(x, 'g2.md', 'g2-본문');
  const second = await follow(x);
  assert.deepEqual([second.generation, second.stage], [2, 'scope']);
  const before = received(f, target).length;
  for (const action of ['approve', 'cancel', 'reject']) {
    const result = await f.engine.followUpAction({ id: f.id, action, expect: first });
    assert.deepEqual(result, { ok: false, detail: STALE });
    const now = await follow(x);
    assert.deepEqual([now.generation, now.stage, now.scopeApproved], [2, 'scope', false]);
  }
  await f.engine.tick();
  assert.equal(received(f, target).length, before);
  const approved = await f.engine.followUpAction({ id: f.id, action: 'approve', expect: expectOf(second) });
  assert.equal(approved.ok, true, approved.detail);
  await f.engine.tick();
  assert.equal(received(f, target).length, before + 1);
  assert.equal(containing(f, target, 'g2.md 지시').length, 1);
});

test('REQ-16.AC-09-T2: a changed stage or version refuses the old expect; no expect behaves as before', async t => {
  const host = timelines();
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f } = x;
  const a = expectOf(await follow(x));
  // Same generation, the version is replaced (and waits at scope again).
  await nextVersion(x, 'v2.md', 'v2-본문');
  const b = await follow(x);
  assert.deepEqual([b.generation, b.stage], [a.generation, 'scope']);
  assert.notEqual(b.version.hash, a.hash);
  const unchanged = JSON.stringify(await follow(x));
  assert.deepEqual(await f.engine.followUpAction({ id: f.id, action: 'cancel', expect: a }), { ok: false, detail: STALE });
  assert.equal(JSON.stringify(await follow(x)), unchanged);
  // Same generation and version, the stage moved on after the approval.
  assert.equal((await f.engine.followUpAction({ id: f.id, action: 'approve', expect: expectOf(b) })).ok, true);
  const moved = await follow(x);
  assert.notEqual(moved.stage, 'scope');
  const after = JSON.stringify(moved);
  for (const action of ['approve', 'cancel'])
    assert.deepEqual(await f.engine.followUpAction({ id: f.id, action, expect: expectOf(b) }), { ok: false, detail: STALE });
  assert.equal(JSON.stringify(await follow(x)), after);
  // Without expect the server judges the current state as before: its own refusal, not the card's.
  const plain = await f.engine.followUpAction({ id: f.id, action: 'approve' });
  assert.equal(plain.ok, false);
  assert.notEqual(plain.detail, STALE);
});

test('REQ-16.AC-09-T4: version A and B each post a card; only B\'s card approves, and the executor gets B', async t => {
  const host = timelines();
  const x = await followUpScopeWait(t, { Engine: host.Engine }), { f, target } = x;
  await settled(f);
  await nextVersion(x, 'b.md', 'B-본문');
  await settled(f);
  const cards = followUpCards(host);
  assert.equal(cards.length, 2);
  assert.notEqual(cards[0].id, cards[1].id);
  const [cardA, cardB] = cards;
  assert.equal(cardB.data.hash, (await follow(x)).version.hash);
  assert.ok(cardA.id.endsWith(cardA.data.hash) && cardB.id.endsWith(cardB.data.hash));
  const before = received(f, target).length;
  const { workflowId: _a, ...expectA } = cardA.data, { workflowId: _b, ...expectB } = cardB.data;
  assert.deepEqual(await f.engine.followUpAction({ id: f.id, action: 'approve', expect: expectA }), { ok: false, detail: STALE });
  await f.engine.tick();
  assert.equal(received(f, target).length, before);
  assert.equal((await follow(x)).stage, 'scope');
  const approved = await f.engine.followUpAction({ id: f.id, action: 'approve', expect: expectB });
  assert.equal(approved.ok, true, approved.detail);
  await f.engine.tick();
  assert.equal(received(f, target).length, before + 1);
  assert.equal(containing(f, target, 'b.md 지시').length, 1);
  assert.equal(containing(f, target, 'B 지시').length, 0);
});

test('REQ-16.AC-09-T5: a stale reviewer choice changes no reviewer setting, conversation or delivery', async t => {
  const host = timelines();
  const x = await world('general', t, { review: false, Engine: host.Engine }), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시');
  await f.engine.tick();
  const stale = expectOf(await follow(x));
  assert.equal(stale.stage, 'blocked');
  await writeFile(doc, 'b2-본문');
  await x.unsolicited([doc], 'B2 지시');
  const current = await follow(x);
  assert.deepEqual([current.stage, current.generation], ['blocked', stale.generation]);
  assert.notEqual(current.version.hash, stale.hash);
  const snapshot = async () => { const w = await f.live(); return JSON.stringify([w.reviewSelection, w.reviewer, w.followUp]); };
  const before = await snapshot(), created = f.created.length, sent = f.sent.length;
  const choose = expect => f.engine.followUpAction({ id: f.id, action: 'reviewer', ...choice, expect });
  assert.deepEqual(await choose(stale), { ok: false, detail: STALE });
  assert.equal(await snapshot(), before);
  assert.equal(f.created.length, created);
  assert.equal(f.sent.length, sent);
  // The current wait behaves as without expect: the reviewer is chosen and the review goes out.
  const result = await choose(expectOf(current));
  assert.equal(result.ok, true, result.detail);
  assert.equal((await f.live()).reviewSelection.provider, choice.provider);
  assert.equal((await follow(x)).stage, 'saved', 'the version is queued for the chosen reviewer');
  // A task with no follow-up review in progress refuses any expect.
  const plain = await world('general', t, { Engine: host.Engine });
  const unchanged = JSON.stringify(await plain.f.live());
  assert.deepEqual(await plain.f.engine.followUpAction({ id: plain.f.id, action: 'cancel', expect: current.version ? expectOf(current) : stale }), { ok: false, detail: STALE });
  assert.equal(JSON.stringify(await plain.f.live()), unchanged);
});

test('REQ-16.AC-10-T1: after the targets change, prepare reads only the current targets and writes no remote', async t => {
  const host = timelines();
  const x = await pushApprovalWait(t, { Engine: host.Engine }), { f } = x;
  await settled(f);
  const oldKey = pushCards(host)[0].data.key;
  await reportPushWait(f, 'b'.repeat(40));
  await settled(f);
  const cards = pushCards(host);
  assert.equal(cards.length, 2);
  assert.notEqual(cards[1].data.key, oldKey);
  const prepared = [], executed = [];
  f.engine.managedRunner = {
    prepare: async (id, epoch, targets) => { prepared.push(structuredClone(targets)); throw new Error('stop after recording the targets'); },
    execute: async (...args) => { executed.push(args); throw new Error('no remote writes'); },
  };
  await assert.rejects(f.engine.prepareManagedPush(f.id), /stop after recording/);
  assert.equal(prepared.length, 1);
  assert.deepEqual(prepared[0].map(target => target.commit), ['b'.repeat(40)]);
  assert.equal(pushReviewKey(prepared[0]), cards[1].data.key);
  assert.equal(executed.length, 0);
});
