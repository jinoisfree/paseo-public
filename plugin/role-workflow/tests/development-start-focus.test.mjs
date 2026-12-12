import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFocus, startMissing } from '../shared/development-start-focus.ts';

const pick = (patch = {}) => ({ model: 'm', thinking: 'high', modelListed: true, thinkingListed: true, ...patch });
const reviewDone = { enabled: true, provider: 'claude', model: 'r', thinking: 'high', complete: true };
// Everything filled for a parallel task in a separate conversation.
const full = { busy: false, mode: 'parallel', scopeOk: true, location: 'separate', support: 'yes', provider: 'codex',
  catalog: 'ready', worker: pick(), branch: pick(), review: reviewDone, placement: 'wait' };
const at = (patch) => ({ ...full, ...patch });

test('SFB-01.AC-01-T1 startFocus walks every row in screen order (parallel, separate)', () => {
  const steps = [
    [{ mode: null, scopeOk: false, location: null, provider: null, catalog: 'idle', worker: null, branch: null,
      review: { enabled: null, provider: null, model: '', thinking: null, complete: false }, placement: null }, 'start-mode'],
    [{ mode: 'parallel' }, 'start-scope'],
    [{ scopeOk: true }, 'start-location'],
    [{ location: 'separate' }, 'start-provider'],
    [{ provider: 'codex', catalog: 'ready' }, 'worker-model'],
    [{ worker: pick({ thinking: null }) }, 'worker-thinking'],
    [{ worker: pick() }, 'branch-model'],
    [{ branch: pick({ thinking: null }) }, 'branch-thinking'],
    [{ branch: pick() }, 'review-toggle'],
    [{ review: { enabled: true, provider: null, model: '', thinking: null, complete: false } }, 'review-provider'],
    [{ review: { enabled: true, provider: 'claude', model: '', thinking: null, complete: false } }, 'review-model'],
    [{ review: { enabled: true, provider: 'claude', model: 'r', thinking: null, complete: false } }, 'review-thinking'],
    [{ review: reviewDone }, 'placement'],
    [{ placement: 'wait' }, 'primary'],
  ];
  let state = { ...full };
  for (const [patch, expected] of steps) {
    state = { ...state, ...patch };
    assert.equal(startFocus(state), expected, JSON.stringify(state));
  }
  // Single skips the branch rows; the current conversation skips the provider row.
  assert.equal(startFocus(at({ mode: 'single', branch: null, review: { ...reviewDone, enabled: null } })), 'review-toggle');
  assert.equal(startFocus(at({ mode: 'single', branch: null })), 'primary');
  assert.equal(startFocus(at({ location: 'current', provider: null, worker: null })), 'worker-model');
  assert.equal(startFocus(at({ location: 'current', provider: null })), 'primary');
});

test('SFB-01.AC-04-T1 simple development goes from the scope straight to the start button', () => {
  const simple = at({ mode: 'simple', location: null, provider: null, catalog: 'idle', worker: null, branch: null,
    review: { enabled: null, provider: null, model: '', thinking: null, complete: false }, placement: null });
  assert.equal(startFocus({ ...simple, scopeOk: false }), 'start-scope');
  assert.equal(startFocus(simple), 'primary');
  assert.deepEqual(startMissing({ ...simple, scopeOk: false }), ['요청 범위']);
  assert.deepEqual(startMissing(simple), []);
});

test('SFB-01.AC-05-T1 nothing is emphasized while busy or waiting; a failed list points at the retry', () => {
  assert.equal(startFocus(at({ busy: true })), null);
  assert.equal(startFocus(at({ busy: true, mode: null })), null);
  assert.equal(startFocus(at({ location: 'current', support: 'checking', catalog: 'idle', worker: null })), null);
  assert.equal(startFocus(at({ catalog: 'loading', worker: null })), null);
  assert.equal(startFocus(at({ catalog: 'idle', worker: null })), null);
  assert.equal(startFocus(at({ catalog: 'error', worker: null })), 'start-catalog-retry');
  // An unusable current conversation sends the user back to the location row.
  assert.equal(startFocus(at({ location: 'current', support: 'no', catalog: 'idle', worker: null })), 'start-location');
  assert.ok(startMissing(at({ location: 'current', support: 'no' })).includes('실행 위치'));
});

test('SFB-01.AC-07-T1 model and thinking are judged separately for the worker and the branches', () => {
  for (const [key, model, thinking, modelName, thinkingName, base] of [
    ['worker', 'worker-model', 'worker-thinking', '구현 담당 모델', '구현 담당 추론', full],
    ['branch', 'branch-model', 'branch-thinking', '갈래 모델', '갈래 추론', full],
  ]) {
    const names = [modelName, thinkingName];
    const check = (value, target, name) => {
      const input = { ...base, [key]: value };
      assert.equal(startFocus(input), target, `${key} ${JSON.stringify(value)}`);
      const missing = startMissing(input);
      assert.deepEqual(missing.filter(n => names.includes(n)), name ? [name] : [], `${key} ${JSON.stringify(value)}`);
    };
    check(null, model, modelName);
    check(pick({ model: '', thinking: null }), model, modelName);
    check(pick({ modelListed: false }), model, modelName);
    check(pick({ modelListed: false, thinking: null, thinkingListed: false }), model, modelName);
    check(pick({ thinking: null }), thinking, thinkingName);
    check(pick({ thinking: 'x', thinkingListed: false }), thinking, thinkingName);
    check(pick({ thinking: '', thinkingListed: true }), 'primary', null);
  }
});

test('SFB-01.AC-08-T1 plan review row order', () => {
  const review = (patch) => at({ placement: null, review: { ...reviewDone, complete: false, ...patch } });
  assert.equal(startFocus(review({ enabled: null, provider: null, model: '', thinking: null })), 'review-toggle');
  assert.equal(startFocus(review({ provider: null, model: '', thinking: null })), 'review-provider');
  assert.equal(startFocus(review({ model: '', thinking: null })), 'review-model');
  assert.equal(startFocus(review({ thinking: null })), 'review-thinking');
  assert.equal(startFocus(review({})), 'review-model');
  assert.equal(startFocus(review({ complete: true })), 'placement');
  assert.equal(startFocus(review({ enabled: false, provider: null, model: '', thinking: null })), 'placement');
  assert.equal(startFocus(review({ enabled: false, provider: null, model: '', thinking: null, complete: true })), 'placement');
  assert.deepEqual(startMissing(review({ thinking: null })), ['계획 검증', '다른 작업과 겹칠 때']);
  assert.deepEqual(startMissing(review({ complete: true })), ['다른 작업과 겹칠 때']);
});

test('SFB-03.AC-01-T1 startMissing names and order', () => {
  assert.deepEqual(startMissing(full), []);
  assert.deepEqual(startMissing(at({ busy: true })), []);
  const empty = at({ scopeOk: false, location: 'separate', provider: null, catalog: 'idle', worker: null, branch: null,
    review: { enabled: null, provider: null, model: '', thinking: null, complete: false }, placement: null });
  assert.deepEqual(startMissing(empty),
    ['요청 범위', '구현 제품', '구현 담당 모델', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때']);
  assert.deepEqual(startMissing({ ...empty, location: null }),
    ['요청 범위', '실행 위치', '구현 담당 모델', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때']);
  assert.deepEqual(startMissing(at({ worker: pick({ thinking: null }), branch: pick({ thinking: null }) })),
    ['구현 담당 추론', '갈래 추론']);
  assert.deepEqual(startMissing(at({ mode: 'single', branch: null })), []);
  // scopeOk is false for both an empty scope and one over 16,000 characters.
  assert.deepEqual(startMissing(at({ scopeOk: false })), ['요청 범위']);
  assert.equal(startFocus(at({ scopeOk: false })), 'start-scope');
});

// Mirrors StartForm's `ready`; expectations are invariants, never a copy of the focus ordering.
const ready = (i) => i.scopeOk && (i.mode === 'simple' || (
  i.mode !== null && i.location !== null && (i.location !== 'current' || i.support === 'yes') &&
  (i.location !== 'separate' || !!i.provider) && i.catalog === 'ready' &&
  valid(i.worker) && (i.mode !== 'parallel' || valid(i.branch)) && !!i.placement && i.review.complete));
const valid = (p) => !!p && p.model !== '' && p.modelListed && p.thinking !== null && p.thinkingListed;

test('SFB-01.AC-01-T2 exhaustive invariants across start screen states', () => {
  const picks = [null];
  for (const model of ['', 'm']) for (const thinking of [null, '', 'high']) for (const modelListed of [true, false])
  for (const thinkingListed of [true, false]) picks.push({ model, thinking, modelListed, thinkingListed });
  const reviews = [];
  for (const enabled of [null, false, true]) for (const provider of [null, 'claude']) for (const model of ['', 'r'])
  for (const thinking of [null, 'high']) for (const complete of [false, true]) {
    // PlanReviewPicker never reports a choice complete before it is switched on; off is always complete.
    if (enabled === null && complete) continue;
    if (enabled === false && !complete) continue;
    reviews.push({ enabled, provider, model, thinking, complete });
  }
  let count = 0;
  for (const busy of [false, true]) for (const mode of [null, 'simple', 'single', 'parallel']) for (const scopeOk of [false, true])
  for (const location of [null, 'current', 'separate']) for (const support of ['checking', 'yes', 'no'])
  for (const provider of [null, 'codex']) for (const catalog of ['idle', 'loading', 'error', 'ready'])
  for (const worker of picks) for (const branch of mode === 'parallel' ? picks : [null])
  for (const review of reviews) for (const placement of [null, 'wait']) {
    const i = { busy, mode, scopeOk, location, support, provider, catalog, worker, branch, review, placement };
    const target = startFocus(i), missing = startMissing(i), context = JSON.stringify({ ...i, target, missing });
    // ② busy never emphasizes.
    if (busy) assert.equal(target, null, context);
    // ① the start button is pointed at only when nothing is missing; missing is empty exactly when ready.
    if (target === 'primary') assert.deepEqual(missing, [], context);
    if (ready(i)) assert.deepEqual(missing, [], context);
    // The one waiting exception (handoff 4): while the current conversation is checked nothing is left to pick.
    if (!missing.length && !ready(i)) assert.ok(location === 'current' && support === 'checking', context);
    if (!busy && ready(i)) assert.equal(target, 'primary', context);
    // ③ the target names a row that is really unfilled.
    const unfilled = {
      'start-mode': mode === null,
      'start-scope': !scopeOk && missing.includes('요청 범위'),
      'start-location': missing.includes('실행 위치'),
      'start-provider': missing.includes('구현 제품'),
      'start-catalog-retry': catalog === 'error',
      'worker-model': missing.includes('구현 담당 모델'),
      'worker-thinking': missing.includes('구현 담당 추론'),
      'branch-model': missing.includes('갈래 모델'),
      'branch-thinking': missing.includes('갈래 추론'),
      'review-toggle': review.enabled === null && missing.includes('계획 검증'),
      'review-provider': review.enabled === true && !review.provider && missing.includes('계획 검증'),
      'review-model': review.enabled === true && missing.includes('계획 검증'),
      'review-thinking': review.enabled === true && review.thinking === null && missing.includes('계획 검증'),
      placement: !placement && missing.includes('다른 작업과 겹칠 때'),
      primary: true,
    };
    if (target !== null) assert.ok(unfilled[target], context);
    // Nothing is emphasized only while busy or waiting on the current conversation check or the model list.
    if (target === null && !busy) assert.ok(support === 'checking' || catalog === 'idle' || catalog === 'loading', context);
    count++;
  }
  assert.ok(count > 100000, String(count));
});
