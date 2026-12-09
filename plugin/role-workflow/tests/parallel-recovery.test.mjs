import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recovering } from './parallel-recovery-fixture.mjs';

const AUTH = 'authentication_error: 401 Invalid authentication credentials. Please run /login';

test('AT4-01 a branch that needs a login waits alone; the independent branch finishes, the dependent one gets no first message, and the login resumes it', async t => {
  const x = await recovering(t);
  let fingerprint = 'login-1';
  x.f.port.authFingerprint = async () => fingerprint;
  const { A, B, C } = await x.children();
  assert.equal(C, undefined, 'C waits for B before it has a conversation');
  assert.equal(x.received(A.execute.id).length, 1);
  assert.equal(x.received(B.execute.id).length, 1);
  await x.fail(B.execute.id, AUTH);
  // Only B waits, with the reason and no retry that would be sent without the user logging in.
  assert.equal(B.status, 'paused');
  assert.equal(B.transientPause.auth.provider, 'codex');
  assert.match(B.detail, /로그인이 필요합니다/);
  assert.equal(A.transientPause, null);
  assert.equal(A.status, 'active');
  // The independent branch is carried through its review and accepted while B waits.
  await x.accept('A');
  assert.equal(x.parent.parallel.execution.branches.A.status, 'accepted');
  assert.equal(x.parent.parallel.execution.branches.C.status, 'queued');
  for (let i = 0; i < 3; i++) await x.f.engine.tick();
  assert.equal(x.received(B.execute.id).length, 1, 'nothing is sent to B while the login is missing');
  assert.equal(Object.keys(await x.children()).includes('C'), false);
  // The user logs in at the operating system window: the credentials change, and B continues from where it stopped.
  fingerprint = 'login-2';
  B.transientPause.nextCheckAt = Date.now() - 1;
  await x.f.engine.tick();
  await x.f.engine.tick();
  assert.equal(x.received(B.execute.id).length, 2);
  const body = row => row.prompt.replace(/\n전달 ID: .*$/, '');
  assert.equal(body(x.received(B.execute.id)[1]), body(x.received(B.execute.id)[0]), 'the interrupted instruction is carried on, not a new one');
  assert.equal(B.status, 'active');
  await x.f.engine.tick();
  assert.equal(x.received(B.execute.id).length, 2, 'one resend for one login');
  // B is accepted, and only then does C receive its first message, once.
  await x.accept('B');
  const { C: later } = await x.children();
  assert.equal(x.received(later.execute.id).length, 1);
  await x.f.engine.tick(); await x.f.engine.tick();
  assert.equal(x.received(later.execute.id).length, 1);
});

test('AT4-02 a login that cannot be observed is retried every two minutes, one request per retry in that branch only, and the card says when', async t => {
  const x = await recovering(t);
  x.f.port.authFingerprint = async () => null;
  const { A, B } = await x.children();
  await x.fail(B.execute.id, AUTH);
  assert.equal(B.transientPause.auth.fingerprint, null);
  const wait = () => B.transientPause.nextCheckAt - Date.now();
  assert.ok(wait() > 100_000 && wait() <= 120_000, 'a fixed two-minute interval, not the backoff that reaches an hour: ' + wait());
  assert.match(B.detail, /로그인하면 다음 확인\(\d{4}-\d\d-\d\dT[\d:.]+Z\)에 이어갑니다/);
  assert.ok(B.detail.includes(new Date(B.transientPause.nextCheckAt).toISOString()), 'the card shows the time of the next check');
  const card = (await x.f.engine.list()).workflows[0].outcome;
  assert.equal(card.state, 'waiting');
  assert.ok(card.action.reason.includes('로그인하면 다음 확인(' + new Date(B.transientPause.nextCheckAt).toISOString() + ')에 이어갑니다'), 'the result card names the next check: ' + card.action.reason);
  const others = () => x.f.sent.length - x.received(B.execute.id).length + ':' + x.received(A.execute.id).length;
  const before = others();
  await x.f.engine.tick(); await x.f.engine.tick();
  assert.equal(x.received(B.execute.id).length, 1, 'nothing is repeated before the next check time');
  // Three retries while the login is still missing: each adds exactly one request to B, the interval never grows, nothing else is touched.
  for (let round = 1; round <= 3; round++) {
    B.transientPause.nextCheckAt = Date.now() - 1;
    await x.f.engine.tick(); await x.f.engine.tick();
    assert.equal(x.received(B.execute.id).length, 1 + round, 'one request per retry (round ' + round + ')');
    assert.equal(others(), before, 'no other conversation receives anything');
    await x.fail(B.execute.id, AUTH);
    assert.ok(wait() > 100_000 && wait() <= 120_000, 'the interval stays two minutes after repeated failures (round ' + round + '): ' + wait());
    assert.equal(B.status, 'paused');
  }
  assert.equal(x.received(B.execute.id).length, 4, 'one original and three retries in total');
  // Once the login works the same instruction goes on and the branch continues.
  B.transientPause.nextCheckAt = Date.now() - 1;
  await x.f.engine.tick(); await x.f.engine.tick();
  assert.equal(x.received(B.execute.id).length, 5);
  assert.equal(B.status, 'active');
});

test('AT4-02b an observable login keeps the quick poll, and the card does not promise a check time', async t => {
  const x = await recovering(t);
  x.f.port.authFingerprint = async () => 'login-1';
  const { B } = await x.children();
  await x.fail(B.execute.id, AUTH);
  assert.ok(B.transientPause.nextCheckAt - Date.now() <= 5_000);
  assert.match(B.detail, /운영체제의 인증 창에서 로그인하면/);
  assert.ok(!/다음 확인\(/.test(B.detail));
});

test('AT4-03 permission and policy refusals are not a login to wait for', async t => {
  const x = await recovering(t);
  x.f.port.authFingerprint = async () => 'login-1';
  const { B } = await x.children();
  await x.fail(B.execute.id, '403 Forbidden: permission denied for this repository');
  assert.equal(B.transientPause, null);
  assert.equal(B.status, 'paused');
  assert.ok(!/로그인이 필요합니다/.test(B.detail));
});

test('AT4-04 contract 8 keeps its behaviour: an authentication failure is a plain stop and failing checks go to review as before', async t => {
  const { authFailure } = await import('../server/quota.ts');
  assert.equal(authFailure(AUTH), true);
  assert.equal(authFailure('403 Forbidden'), false);
  assert.equal(authFailure('overloaded_error 529'), false);
  const x = await recovering(t, { contract: 8 });
  x.f.port.authFingerprint = async () => 'login-1';
  const { A, B } = await x.children();
  await x.fail(B.execute.id, AUTH);
  assert.equal(B.transientPause, null);
  assert.equal(B.status, 'paused');
  assert.ok(!/로그인이 필요합니다/.test(B.detail));
  await x.report('A', 1, 'broken');
  assert.equal(x.received(A.execute.id).length, 1, 'no repair round is sent for contract 8');
  assert.equal(x.parent.parallel.execution.branches.A.status, 'review');
  assert.equal(x.parent.parallel.execution.branches.A.repairs, undefined);
  assert.equal((await x.f.engine.list()).workflows[0].outcome, undefined);
  assert.equal(x.parent.notices, undefined, 'no notification ledger is written for contract 8');
});

test('AT4-05 failing checks are sent back to the same executor and, once fixed, the task goes on to its result without anyone nudging it', async t => {
  const x = await recovering(t);
  const { A, B } = await x.children();
  await x.report('B', 1, 'broken');
  // The failing command and its log reach the same conversation; the branch is not put in front of the planner yet.
  const sentToB = x.received(B.execute.id);
  assert.equal(sentToB.length, 2);
  assert.match(sentToB[1].prompt, /npm test → 종료 1/);
  assert.match(sentToB[1].prompt, /B-1\.log/);
  assert.equal(x.parent.parallel.execution.branches.B.status, 'running');
  assert.equal(x.parent.parallel.execution.reviewQueue.length, 0);
  assert.equal(x.parent.parallel.execution.branches.B.repairs, 1);
  // The fix passes; now it is reviewed and accepted like any branch.
  await x.report('B', 0, 'fixed');
  await x.finish(x.parent.plan.id, 'complete', { branch: 'B' });
  assert.equal(x.parent.parallel.execution.branches.B.status, 'accepted');
  await x.accept('A');
  // C follows B and now receives its first message, once.
  const { C } = await x.children();
  assert.equal(x.received(C.execute.id).length, 1);
  await x.accept('C');
  assert.match(x.f.sent.at(-1).prompt, /병렬 통합 worktree/, 'the integration and the final checks follow without a prompt from the user');
  const outcome = (await x.f.engine.list()).workflows[0].outcome;
  assert.equal(outcome.state, 'running');
  assert.equal(outcome.progress.integrating, true);
  assert.equal(outcome.progress.received, 3);
  assert.ok(A);
});

test('AT4-06 the same failure on every round ends inside the round limit: the independent work is finished, the rest is reported unfinished with its cause, and nothing is sent afterwards', async t => {
  const x = await recovering(t, { settings: { maxCycles: 3 } });
  const { B } = await x.children();
  // Round limit recorded for the case: three repair rounds.
  assert.equal((await x.f.engine.settings()).maxCycles, 3);
  const tip = await x.report('B', 1, 'still broken');
  for (let round = 2; round <= 4; round++) await x.report('B', 1);
  const state = x.parent.parallel.execution.branches.B;
  assert.equal(x.received(B.execute.id).length, 4, 'the first instruction and three repair rounds, no more');
  assert.match(x.received(B.execute.id)[2].prompt, /같은 실패가 지난 시도 뒤에도 반복됩니다/, 'the repeat is investigated again, not just resent');
  assert.equal(state.status, 'failed');
  assert.equal(state.repairs, 3);
  assert.match(state.incomplete.cause, /보완 3회 뒤에도 통과하지 않았습니다/);
  assert.ok(state.incomplete.preserved.some(row => row.includes(tip)));
  assert.match(state.incomplete.resume, /다시 시도/);
  // The independent branch is finished while B is unfinished; C follows B and never starts.
  await x.accept('A');
  assert.equal(x.parent.parallel.execution.branches.A.status, 'accepted');
  const kids = await x.children();
  assert.equal(kids.C, undefined);
  assert.equal(x.parent.status, 'needs_input');
  const { outcome } = (await x.f.engine.list()).workflows[0];
  assert.equal(outcome.state, 'incomplete');
  assert.deepEqual(outcome.progress.failed, ['B']);
  assert.match(outcome.incomplete.cause, /B: 검사 npm test/);
  assert.ok(outcome.incomplete.preserved.length >= 3);
  assert.equal(outcome.state === 'completed', false);
  // More ticks and a restart resend nothing and mark nothing passed.
  const sent = x.f.sent.length;
  for (let i = 0; i < 3; i++) await x.f.engine.tick();
  await x.f.restart();
  await x.f.engine.tick(); await x.f.engine.tick();
  assert.equal(x.f.sent.length, sent);
  assert.equal(x.f.notices.filter(e => e.kind === 'completed').length, 0);
  // (the selection wait before the start is an earlier, separate stop)
  const after = x.f.notices.filter(e => /^미완료/.test(e.body));
  assert.equal(after.length, 1, 'one report of the unfinished result: ' + JSON.stringify(x.f.notices.map(e => [e.kind, e.body.slice(0, 40)])));
  assert.equal(after[0].kind, 'stopped');
  assert.equal(x.f.notices.filter(e => e.body.includes('갈래별 담당 선택 대기')).length, 1);
  assert.equal((await x.f.live()).notices.filter(row => row.kind === 'stopped').length, 1, 'the ledger holds the one report');
  // The user's one action: try the branch again after fixing the cause.
  const live = await x.f.live();
  const view = (await x.f.engine.list()).workflows[0].branches.find(b => b.id === 'B');
  assert.equal(view.recovery, 'retry');
  const again = await x.f.engine.recoverParallel({ id: live.id, holdId: live.heldApproval?.id, action: 'confirm', branchId: 'B' });
  assert.equal(again.ok, true, again.detail);
  assert.equal(x.received(B.execute.id).length, 5);
  assert.equal((await x.f.live()).parallel.execution.branches.B.repairs, 0);
});

test('AT4-07 the result is one judgement: a finished task is announced once and approves a push, one with a failing required check is neither', async t => {
  const x = await recovering(t, { shape: { A: [], B: [], C: [] } });
  for (const id of ['A', 'B', 'C']) await x.accept(id);
  const { commit } = await x.integrate({ summary: '세 갈래를 합쳐 검사를 통과했다' });
  assert.equal(x.parent.status, 'completed');
  const view = (await x.f.engine.list()).workflows[0];
  assert.equal(view.outcome.state, 'completed');
  assert.equal(view.outcome.result.commit, commit);
  assert.equal(view.outcome.result.worktree, x.parent.worktree.path);
  assert.deepEqual(view.outcome.result.checks.map(c => [c.id, c.state, c.exitCode, c.commit]), [['unit', 'passed', 0, commit]]);
  assert.match(view.outcome.result.summary, /검사를 통과했다/);
  // The same judgement lets the push approval open, and the notification went out once.
  // (the fixture has no remote, so the preparation stops later, on the base branch, and not on the judgement)
  await assert.rejects(x.f.engine.prepareManagedPush(x.parent.id), error => !/완료 판정이 통과하지 않아/.test(error.message) && /기준 브랜치/.test(error.message));
  const done = x.f.notices.filter(e => e.kind === 'completed');
  assert.equal(done.length, 1, JSON.stringify([x.parent.cycles, x.parent.notifiedStatus, x.parent.status, x.f.notices.map(e => e.kind)]));
  assert.equal((await x.f.live()).notices.filter(row => row.kind === 'completed').length, 1);
  for (let i = 0; i < 3; i++) await x.f.engine.tick();
  await x.f.restart();
  await x.f.engine.tick();
  assert.equal(x.f.notices.filter(e => e.kind === 'completed').length, 1, 'no repeat after more ticks and a restart');
  // Even if the status marker were lost, the ledger keeps the same result from being announced a second time.
  const live = await x.f.live();
  live.notifiedStatus = 'active';
  await x.f.engine.configure({ ...(await x.f.engine.settings()) });
  await x.f.engine.tick();
  assert.equal(x.f.notices.filter(e => e.kind === 'completed').length, 1, 'the ledger stops a repeat of the same result');
  // A required check that later turns out failing takes the approval away with the same judgement, whatever else says completed.
  live.verification[0].state = 'failed';
  live.verification[0].exitCode = 1;
  assert.equal((await x.f.engine.list()).workflows[0].outcome.state, 'incomplete');
  await assert.rejects(x.f.engine.prepareManagedPush(x.parent.id), /완료 판정이 통과하지 않아/);
  // Branches never announced a result of their own.
  assert.equal(x.f.notices.filter(e => /갈래 [A-C]/.test(e.title)).length, 0);
});

test('AT4-08 a required check that did not pass is never shown or announced as a finished task', async t => {
  const x = await recovering(t, { shape: { A: [], B: [], C: [] } });
  for (const id of ['A', 'B', 'C']) await x.accept(id);
  await x.integrate({ exitCode: 1 });
  await x.finish(x.parent.plan.id, 'complete', {});
  const view = (await x.f.engine.list()).workflows[0];
  assert.notEqual(view.status, 'completed');
  assert.equal(view.outcome.state === 'completed', false);
  await assert.rejects(x.f.engine.prepareManagedPush(x.parent.id));
  assert.equal(x.f.notices.filter(e => e.kind === 'completed').length, 0);
  assert.equal(x.parent.parallel.execution.approvedTarget, undefined);
});
