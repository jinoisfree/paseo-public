import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observeSubagentTiming } from '../server/subagent-timing.ts';

const branch = (id, predecessor) => ({ id, dependsOn: predecessor ? [predecessor] : [] });
const link = (branch, runId) => ({ branch, runId });
const start = (runId, atMs) => ({ runId, kind: 'started', atMs });
const end = (runId, atMs) => ({ runId, kind: 'ended', atMs });
// Synthetic normalized evidence. These fixtures do not exercise a provider or daemon.
const source = 'test lifecycle';
const evidence = (links, events) => ({ source, links, events });

test('AC5 independent intervals can overlap even when the event stream arrives out of order', () => {
  const result = observeSubagentTiming([branch('A'), branch('B')], evidence(
    [link('A', 'r1'), link('B', 'r2')],
    [end('r1', 18), start('r2', 14), end('r2', 24), start('r1', 11), start('r1', 11)],
  ));
  assert.deepEqual(result.branches, [
    { branch: 'A', status: 'measured', source, runId: 'r1', startedAtMs: 11, endedAtMs: 18 },
    { branch: 'B', status: 'measured', source, runId: 'r2', startedAtMs: 14, endedAtMs: 24 },
  ]);
  assert.deepEqual(result.comparisons, [{ branches: ['A', 'B'], relation: 'independent', status: 'overlap' }]);
});

test('AC5 complete disjoint intervals are serial, including a shared endpoint', () => {
  const result = observeSubagentTiming([branch('A'), branch('B')], evidence(
    [link('A', 'r1'), link('B', 'r2')],
    [start('r1', 20), end('r1', 31), start('r2', 11), end('r2', 20)],
  ));
  assert.deepEqual(result.comparisons, [{ branches: ['A', 'B'], relation: 'independent', status: 'serial' }]);
});

test('AC5 dependencies use the predecessor end and successor start, including a transitive predecessor', () => {
  const result = observeSubagentTiming([branch('C', 'B'), branch('B', 'A'), branch('A')], evidence(
    [link('A', 'r1'), link('B', 'r2'), link('C', 'r3')],
    [start('r1', 11), end('r1', 19), start('r2', 22), end('r2', 29), start('r3', 24), end('r3', 39)],
  ));
  assert.deepEqual(result.comparisons, [
    { branches: ['B', 'C'], relation: 'dependency', status: 'early-start' },
    { branches: ['A', 'C'], relation: 'dependency', status: 'ordered' },
    { branches: ['A', 'B'], relation: 'dependency', status: 'ordered' },
  ]);
});

test('AC5 missing evidence is unavailable, with no effect on pairs that have both complete intervals', () => {
  const result = observeSubagentTiming([branch('A'), branch('B'), branch('C', 'A')], evidence(
    [link('A', 'r1'), link('B', 'r2'), link('C', 'r3')],
    [start('r1', 11), end('r1', 21), start('r2', 19), end('r2', 28), start('r3', 25), end('r4', 36)],
  ));
  assert.deepEqual(result.branches[2], { branch: 'C', status: 'unavailable', reason: 'missing-event' });
  assert.deepEqual(result.comparisons, [
    { branches: ['A', 'B'], relation: 'independent', status: 'overlap' },
    { branches: ['A', 'C'], relation: 'dependency', status: 'unavailable' },
    { branches: ['B', 'C'], relation: 'independent', status: 'unavailable' },
  ]);
});

test('AC5 timestamps alone cannot identify an approved branch, and model or parent tool timestamps do not supply lifecycle evidence', () => {
  const branches = [branch('A'), branch('B', 'A')];
  for (const input of [undefined, {
    ...evidence([], [start('A', 11), end('A', 21)]),
    reports: [{ branch: 'A', runId: 'A', startedAtMs: 11, endedAtMs: 21 }],
  }]) {
    const result = observeSubagentTiming(branches, input);
    assert.deepEqual(result.branches, [
      { branch: 'A', status: 'unavailable', reason: 'missing-link' },
      { branch: 'B', status: 'unavailable', reason: 'missing-link' },
    ]);
    assert.deepEqual(result.comparisons, [{ branches: ['A', 'B'], relation: 'dependency', status: 'unavailable' }]);
  }
  const result = observeSubagentTiming(branches, evidence([link('A', 'r1')], [
    { runId: 'r1', kind: 'tool-requested', atMs: 11 }, end('r1', 21),
  ]));
  assert.deepEqual(result.branches[0], { branch: 'A', status: 'unavailable', reason: 'missing-event' });
});

test('AC5 ambiguous links or conflicting execution times cannot be classified', () => {
  const branches = [branch('A'), branch('B')];
  const result = observeSubagentTiming(branches, evidence(
    [link('A', 'r1'), link('B', 'r1')], [start('r1', 11), end('r1', 21)],
  ));
  assert.deepEqual(result.branches, [
    { branch: 'A', status: 'unavailable', reason: 'ambiguous-link' },
    { branch: 'B', status: 'unavailable', reason: 'ambiguous-link' },
  ]);
  for (const events of [
    [start('r1', 11), start('r1', 12), end('r1', 21)],
    [start('r1', 11), end('r1', 11)],
    [start('r1', 11), end('r1', 10)],
    [start('r1', 11), end('r1', Infinity)],
  ]) {
    assert.deepEqual(observeSubagentTiming([branch('A')], evidence([link('A', 'r1')], events)).branches, [
      { branch: 'A', status: 'unavailable', reason: 'invalid-events' },
    ]);
  }
});
