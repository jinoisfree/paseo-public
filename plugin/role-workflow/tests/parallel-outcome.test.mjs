import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkResults, parallelOutcome } from '../shared/parallel-outcome.ts';

const COMMIT = 'a'.repeat(40);
const branch = (id, extra = {}) => ({ id, dependsOn: [], status: 'accepted', received: true, repairs: 0, login: null, childStatus: 'needs_input', tip: 'b'.repeat(40), worktree: '/w/' + id, ...extra });
const done = (extra = {}) => ({
  status: 'completed', detail: '', required: [{ id: 'unit', command: 'npm test' }], branches: [branch('A'), branch('B')],
  verification: [{ command: 'npm test', commit: COMMIT, exitCode: 0, state: 'matched', logPath: '/l' }], pushTargets: [{ commit: COMMIT }],
  verdictIssue: '', verdictCondition: '교차 모델', integrationWorktree: '/int', summary: '끝', stopped: false, ...extra,
});

test('a finished task needs its commit, a matched passing record for every required check, and no failing record of that commit', () => {
  assert.equal(parallelOutcome(done()).state, 'completed');
  // A failing record of the commit counts even when it is not a required check.
  const withExtra = done({ verification: [...done().verification, { command: 'lint', commit: COMMIT, exitCode: 2, state: 'failed', logPath: '/x' }] });
  assert.equal(parallelOutcome(withExtra).state, 'incomplete');
  assert.equal(parallelOutcome(done({ verification: [] })).state, 'incomplete');
  assert.equal(parallelOutcome(done({ verification: [{ command: 'npm test', commit: 'c'.repeat(40), exitCode: 0, state: 'matched', logPath: '/l' }] })).state, 'incomplete', 'a record of another commit is no evidence');
  assert.equal(parallelOutcome(done({ verdictIssue: '판정 불일치' })).state, 'incomplete');
  assert.equal(parallelOutcome(done({ pushTargets: [] })).state, 'incomplete');
  assert.equal(parallelOutcome(done({ status: 'needs_input', stopped: true })).state, 'waiting');
});

test('required checks are judged one by one against the commit', () => {
  const required = [{ id: 'a', command: 'one' }, { id: 'b', command: 'two' }, { id: 'c', command: 'three' }];
  const rows = checkResults(required, [
    { command: 'one', commit: COMMIT, exitCode: 0, state: 'matched' },
    { command: 'two', commit: COMMIT, exitCode: 3, state: 'failed' },
  ], COMMIT);
  assert.deepEqual(rows.map(r => [r.id, r.state]), [['a', 'passed'], ['b', 'failed'], ['c', 'failed']], 'with a failing record of the commit nothing else counts as clean');
  assert.deepEqual(checkResults(required, [], COMMIT).map(r => r.state), ['missing', 'missing', 'missing']);
});

test('progress is read from the branches: received, waiting behind a prerequisite, repairing, waiting for a login, and what a failed branch blocks', () => {
  const o = parallelOutcome({ ...done({ status: 'active' }), branches: [
    branch('A', { status: 'running', repairs: 1 }), branch('B', { status: 'running', login: 'claude' }),
    branch('C', { status: 'queued', received: false, dependsOn: ['B'] }),
  ], verification: [], pushTargets: [] });
  assert.equal(o.state, 'waiting');
  assert.deepEqual([o.progress.received, o.progress.total], [2, 3]);
  assert.deepEqual([o.progress.repairing, o.progress.login, o.progress.waiting], [['A'], ['B'], ['C']]);
  assert.match(o.action.reason, /B에 claude 로그인이 필요합니다/);
  const failed = parallelOutcome({ ...done({ status: 'active' }), branches: [
    branch('A'), branch('B', { status: 'failed', incomplete: { cause: '검사 실패', attempts: 3, preserved: ['/w/B'], resume: '다시 시도', at: 'x' } }),
    branch('C', { status: 'queued', received: false, dependsOn: ['B'] }),
  ], verification: [], pushTargets: [] });
  assert.equal(failed.state, 'incomplete');
  assert.deepEqual(failed.progress.waiting, [], 'a branch behind a failed one is not waiting for anything');
  assert.equal(failed.incomplete.attempts, 3);
  assert.ok(failed.incomplete.preserved.some(row => row.startsWith('A 수락')), 'accepted work is kept in the report');
  assert.match(failed.action.label, /갈래 B 다시 시도/);
  // Unfinished work elsewhere keeps the task running instead of settling it.
  const open = parallelOutcome({ ...done({ status: 'active' }), branches: [branch('A', { status: 'running' }), branch('B', { status: 'failed', incomplete: { cause: 'x', attempts: 1, preserved: [], resume: 'r', at: 'x' } })], verification: [], pushTargets: [] });
  assert.equal(open.state, 'running');
});
