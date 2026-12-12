import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFocus12, startMissing12 } from '../shared/development-start-focus.ts';

// Contract 12 start screen: the control to emphasize next follows the box order and the missing names are box titles.
const pick = { model: 'm', thinking: 'high', modelListed: true, thinkingListed: true };
const reviewOff = { enabled: false, provider: null, model: '', thinking: null, complete: true };
const reviewNone = { enabled: null, provider: null, model: '', thinking: null, complete: false };
const base = { busy: false, method: null, scopeOk: false, build: null, provider: null, catalog: 'idle', model: null, review: reviewNone, placement: null };
const cross = { ...base, method: 'cross', scopeOk: true, build: 'single', provider: 'codex', catalog: 'ready', model: pick, review: reviewOff, placement: 'wait' };
const parallel = { ...base, method: 'parallel', scopeOk: true, provider: 'claude', catalog: 'ready', model: pick, review: reviewOff };

test('startFocus12 walks the boxes in order and ends on the start button', () => {
  const rows = [
    [{ ...base }, 'start-method'],
    [{ ...base, busy: true }, null],
    [{ ...base, method: 'solo' }, 'start-scope'],
    [{ ...base, method: 'solo', scopeOk: true }, 'primary'],
    [{ ...cross, build: null }, 'start-build'],
    [{ ...cross, provider: null }, 'model-provider'],
    // Without the conversation's product 병렬개발 cannot go on: another method is what to pick.
    [{ ...parallel, provider: null }, 'start-method'],
    [{ ...cross, catalog: 'loading' }, null],
    [{ ...cross, catalog: 'error' }, 'start-catalog-retry'],
    [{ ...cross, model: null }, 'model-model'],
    [{ ...cross, model: { ...pick, modelListed: false } }, 'model-model'],
    [{ ...cross, model: { ...pick, thinking: null } }, 'model-thinking'],
    [{ ...parallel, model: { ...pick, thinking: null } }, 'model-thinking'],
    [{ ...cross, review: reviewNone }, 'review-toggle'],
    [{ ...cross, review: { enabled: true, provider: null, model: '', thinking: null, complete: false } }, 'review-provider'],
    [{ ...cross, review: { enabled: true, provider: 'claude', model: '', thinking: null, complete: false } }, 'review-model'],
    [{ ...cross, review: { enabled: true, provider: 'claude', model: 'r', thinking: null, complete: false } }, 'review-thinking'],
    [{ ...cross, placement: null }, 'placement'],
    [{ ...cross }, 'primary'],
    // 병렬개발 has no placement choice: the start button follows the review.
    [{ ...parallel, placement: null }, 'primary'],
  ];
  for (const [input, expected] of rows) assert.equal(startFocus12(input), expected, JSON.stringify(input));
});

test('startMissing12 names the unfilled boxes by their titles, in box order', () => {
  const rows = [
    [{ ...base }, ['진행 방식', '요청 범위']],
    [{ ...base, busy: true }, ['진행 방식', '요청 범위']],
    [{ ...base, method: 'solo' }, ['요청 범위']],
    [{ ...base, method: 'solo', scopeOk: true }, []],
    [{ ...base, method: 'parallel', scopeOk: true, provider: 'claude' }, ['구현 모델', '검증']],
    [{ ...base, method: 'cross' }, ['요청 범위', '구현 방식', '구현 모델', '검증', '다른 작업과 겹칠 때']],
    [{ ...parallel, catalog: 'loading' }, ['구현 모델']],
    [{ ...parallel, provider: null }, ['다른 진행 방식(병렬개발은 이 대화의 제품을 확인하지 못해 고를 수 없음)']],
    [{ ...base, method: 'parallel' }, ['요청 범위', '다른 진행 방식(병렬개발은 이 대화의 제품을 확인하지 못해 고를 수 없음)']],
    [{ ...parallel, model: { ...pick, thinking: null } }, ['구현 모델']],
    [{ ...parallel, review: { enabled: true, provider: 'claude', model: '', thinking: null, complete: false } }, ['검증 모델']],
    [{ ...parallel, review: { enabled: true, provider: 'claude', model: 'r', thinking: 'deep', complete: true } }, []],
    [{ ...cross, placement: null }, ['다른 작업과 겹칠 때']],
    [{ ...cross }, []],
  ];
  for (const [input, expected] of rows) assert.deepEqual(startMissing12(input), expected, JSON.stringify(input));
});
