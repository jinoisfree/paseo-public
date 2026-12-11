// REQ-E14C-06 (T06-2): the owner's setting approves a reviewed follow-up plan outside the approved scope only when every
// reason is the planner's or the reviewer's outside call or a changed branch layout. Kinds decide, not the shown text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, answerFollow, document, received, containing } from './follow-up-fixture.mjs';

const AUTO = '자동 승인 설정에 따라 위임 범위 밖 후속 계획을 승인했습니다';
const reasons = {
  planner: { kind: 'planner-outside', text: '계획 담당이 위임 범위 밖이라고 선언했습니다.' },
  reviewer: { kind: 'reviewer-outside', text: '검토자가 위임 범위 밖이라고 판정했습니다.' },
  branches: { kind: 'branches', text: '갈래 구성이 바뀝니다.' },
};

/** A general job with one implementation done; `on` sets the auto-approval; `problems` replaces the engine's own scope list. */
async function setup(t, { on = true, problems } = {}) {
  const x = await world('general', t), { f } = x;
  await f.engine.configure({ ...(await f.engine.settings()), autoApproveFollowUpScope: on });
  if (problems) f.engine.followUpScope = async () => problems.map(row => ({ ...row }));
  const doc = await document(f, 'b.md', 'b-본문');
  const reviewer = await x.reviewer();
  return { ...x, doc, reviewer, before: received(f, x.target).length, reviewerBefore: () => received(f, reviewer).length };
}
/** Submit, pass the review with the given scope call ('none': the reviewer gives none), and record. */
async function pass(x, { scope = 'within', verdictScope = 'within', extras = {} } = {}) {
  const { f } = x;
  await x.submit([x.doc], 'B 지시', scope, extras);
  const hash = (await x.follow()).version.hash;
  await answerFollow(f, 'reviewer', 'result', { planReview: { planHash: hash, verdict: 'APPROVED', findings: [],
    ...(verdictScope === 'none' ? {} : { scope: verdictScope }) } });
  await x.record();
  await f.engine.tick();
}
async function assertAutoDelivered(x, expectedTexts) {
  const { f, target } = x;
  const follow = await x.follow();
  assert.equal(follow.stage, 'delivered');
  assert.equal(follow.scopeApproved, true, 'recorded as the user approval records it');
  assert.ok(follow.reason.startsWith(AUTO), follow.reason);
  for (const text of expectedTexts) assert.ok(follow.reason.includes(text), text);
  assert.equal(containing(f, target, 'B 지시').length, 1);
  assert.equal(received(f, target).length, x.before + 1);
  const reviewerAfter = x.reviewerBefore();
  await f.engine.tick(); await f.restart(); await f.engine.tick();
  assert.equal(received(f, target).length, x.before + 1, 'the same version goes out once');
  assert.equal(x.reviewerBefore(), reviewerAfter, 'no other review');
  assert.equal((await f.live()).status, 'active');
}
async function assertScopeWait(x) {
  const { f, target } = x;
  const follow = await x.follow();
  assert.equal(follow.stage, 'scope');
  assert.equal(follow.scopeApproved, false);
  assert.ok(!follow.reason.includes(AUTO));
  assert.match(follow.reason, /^사용자가 승인한 위임 범위 밖입니다: /);
  assert.equal(received(f, target).length, x.before);
  assert.equal((await f.live()).status, 'needs_input');
}

test('T06-2 on: the planner declaring outside alone is approved and delivered once', async t => {
  const x = await setup(t);
  await pass(x, { scope: 'outside' });
  await assertAutoDelivered(x, [reasons.planner.text]);
});
test('T06-2 on: the reviewer judging outside alone is approved and delivered once', async t => {
  const x = await setup(t);
  await pass(x, { verdictScope: 'outside' });
  await assertAutoDelivered(x, [reasons.reviewer.text]);
});
test('T06-2 on: planner, reviewer and a changed branch layout together are approved and delivered once', async t => {
  const x = await setup(t, { problems: [reasons.branches] });
  await pass(x, { scope: 'outside', verdictScope: 'outside' });
  await assertAutoDelivered(x, [reasons.branches.text, reasons.planner.text, reasons.reviewer.text]);
});
test('T06-2 on: a changed branch layout alone is approved and delivered once', async t => {
  const x = await setup(t, { problems: [reasons.branches] });
  await pass(x);
  await assertAutoDelivered(x, [reasons.branches.text]);
});

// Each excluded reason, mixed with the approvable ones, keeps the user's approval.
const excluded = {
  model: { extras: { executorModel: 'codex/other' } },
  thinking: { extras: { executorThinking: 'low' } },
  repositories: { extras: f => ({ repositories: [`${f.dir}/another-repository`] }) },
  'push-targets': { problems: [{ kind: 'push-targets', text: 'Git 기준(푸시 대상)이 바뀝니다.' }] },
  'reviewer-unjudged': { verdictScope: 'none' },
};
for (const [name, spec] of Object.entries(excluded)) {
  test(`T06-2 on: ${name} mixed with approvable reasons waits for the user, and one approval delivers once`, async t => {
    const x = await setup(t, { problems: spec.problems ? [...spec.problems, reasons.branches] : undefined });
    const extras = typeof spec.extras === 'function' ? spec.extras(x.f) : spec.extras ?? {};
    await pass(x, { scope: 'outside', verdictScope: spec.verdictScope ?? 'outside', extras });
    await assertScopeWait(x);
    if (spec.verdictScope === 'none') assert.ok((await x.follow()).reason.includes('검토자가 위임 범위를 판정하지 않았습니다.'));
    const approved = await x.f.engine.followUpAction({ id: x.f.id, action: 'approve' });
    assert.equal(approved.ok, true, approved.detail);
    await x.f.engine.tick();
    assert.equal(containing(x.f, x.target, 'B 지시').length, 1);
  });
}

test('T06-2 the kind decides, not the text: an approvable kind with any text passes, an excluded kind with approvable text waits', async t => {
  const approvable = await setup(t, { problems: [{ kind: 'branches', text: '구현 모델이 codex에서 other로 바뀝니다.' }] });
  await pass(approvable);
  await assertAutoDelivered(approvable, ['구현 모델이 codex에서 other로 바뀝니다.']);
  const waiting = await setup(t, { problems: [{ kind: 'model', text: '갈래 구성이 바뀝니다.' }] });
  await pass(waiting);
  await assertScopeWait(waiting);
  assert.ok((await waiting.follow()).reason.includes('갈래 구성이 바뀝니다.'), 'the shown text is unchanged');
});

test('T06-2 off: an approvable reason waits exactly as before', async t => {
  const x = await setup(t, { on: false });
  await pass(x, { scope: 'outside' });
  await assertScopeWait(x);
  assert.equal((await x.follow()).reason, `사용자가 승인한 위임 범위 밖입니다: ${reasons.planner.text}`);
});

test('T06-2 a plan already waiting in scope does not move when the setting is turned on', async t => {
  const x = await setup(t, { on: false });
  await pass(x, { scope: 'outside' });
  await assertScopeWait(x);
  const { f } = x;
  await f.engine.configure({ ...(await f.engine.settings()), autoApproveFollowUpScope: true });
  await f.engine.tick(); await f.restart(); await f.engine.tick();
  await assertScopeWait(x);
  const approved = await f.engine.followUpAction({ id: f.id, action: 'approve' });
  assert.equal(approved.ok, true, approved.detail);
  await f.engine.tick();
  assert.equal(containing(f, x.target, 'B 지시').length, 1);
  assert.equal((await x.follow()).stage, 'delivered');
});
