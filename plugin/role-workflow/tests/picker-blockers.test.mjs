import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerBlockers, startWait, startChooses } from '../shared/executor-picker.ts';

const H = 'a'.repeat(64);
const LIMIT = "검증 횟수 소진 — '검증 통과 없이 구현' 또는 '검증 1회 더'";
const STAGES = [undefined, 'off', 'waiting_choice', 'reviewing', 'revising', 'passed', 'limit', 'unverified_approved', 'done'];
const LOCKED = ['reviewing', 'revising', 'passed', 'limit', 'unverified_approved', 'done'];

// The plain executor button (contracts before 7, or re-picking a stranded executor), written out by hand.
function plainDisabled(i) {
  const gated = i.firstPlan ?? i.contract >= 6;
  return (gated && i.approvalHash === null) || !i.model || i.thinking === null;
}

// Protects the plain button's disabled decision: it blocks exactly for a missing plan or a missing pick, and always says why.
test('pickerBlockers blocks the plain button exactly when a plan or a pick is missing, and always says why', () => {
  let count = 0;
  for (const contract of [5, 6, 7, 8]) for (const firstPlan of [undefined, true, false]) for (const approvalHash of [null, H])
    for (const model of ['', 'm']) for (const thinking of [null, '', 'high']) {
      const input = { contract, firstPlan, approvalHash, model, thinking };
      const { choose, wait } = pickerBlockers(input);
      const reasons = choose.length + wait.length;
      assert.equal(reasons > 0, plainDisabled(input), `${JSON.stringify(input)} -> ${JSON.stringify({ choose, wait })}`);
      assert.equal(new Set([...choose, ...wait]).size, reasons, 'no duplicate reasons');
      count++;
    }
  assert.equal(count, 4 * 3 * 2 * 2 * 3);
});

const base = { contract: 6, firstPlan: true, approvalHash: H, model: 'm', thinking: 'high' };
const cases = [
  [1, {}, [], []],
  [2, { approvalHash: null }, [], ['계획이 아직 나오지 않음']],
  [3, { contract: 5, firstPlan: false, approvalHash: null }, [], []],
  [4, { contract: 5, firstPlan: false, approvalHash: null, model: '' }, ['구현 모델'], []],
  [5, { contract: 6, firstPlan: undefined, approvalHash: null }, [], ['계획이 아직 나오지 않음']],
  [6, { contract: 5, firstPlan: undefined, approvalHash: null }, [], []],
  [7, { thinking: null }, ['구현 추론 수준'], []],
  [8, { model: '', thinking: null, approvalHash: null }, ['구현 모델'], ['계획이 아직 나오지 않음']],
  [9, { thinking: '' }, [], []],
  // A stranded executor of a later contract is re-picked after the first plan: no plan gate.
  [10, { contract: 7, firstPlan: false, approvalHash: null }, [], []],
];
// Protects the wording the card shows: each expectation is written by hand from the reason table, not from the function.
for (const [n, patch, choose, wait] of cases)
  test(`pickerBlockers reasons: case ${n} ${JSON.stringify(patch)}`, () => {
    assert.deepEqual(pickerBlockers({ ...base, ...patch }), { choose, wait });
  });

const waitBase = { retired: false, firstPlan: true, status: 'needs_input', detail: '', pendingStage: null, planIssue: false };
const waitCases = [
  [1, {}, []],
  [2, { retired: true, planIssue: true, status: 'error' }, ['지원이 끝난 예전 병렬개발 작업입니다']],
  [3, { firstPlan: false }, ['구현이 이미 시작됐습니다']],
  [4, { pendingStage: 'sending' }, ["직전 전달의 수신을 확인하는 중입니다 — '다시 확인'을 누르세요"]],
  [5, { planIssue: true }, ["계획 응답의 전달을 확인하지 못했습니다 — '다시 확인'을 누르세요"]],
  [6, { status: 'error', detail: '모델 오류' }, ["오류로 멈췄습니다: 모델 오류 — '다시 확인'을 누르세요"]],
  [7, { pendingStage: 'sending', planIssue: true }, ["직전 전달의 수신을 확인하는 중입니다 — '다시 확인'을 누르세요", "계획 응답의 전달을 확인하지 못했습니다 — '다시 확인'을 누르세요"]],
  [8, { status: 'error', detail: 'x'.repeat(300) }, [`오류로 멈췄습니다: ${'x'.repeat(200)} — '다시 확인'을 누르세요`]],
  // A running review or a plan still being written is not a reason: pressing reserves the start.
  [9, { status: 'running' }, []],
  [10, { pendingStage: 'delivered' }, []],
  [11, { status: 'paused' }, []],
];
// Protects the server's start judgement: only stalls the system must settle block the start.
for (const [n, patch, expected] of waitCases)
  test(`startWait: case ${n} ${JSON.stringify(patch)}`, () => assert.deepEqual(startWait({ ...waitBase, ...patch }), expected));

const chooseBase = { stage: 'waiting_choice', localReview: true, localReviewComplete: true, model: 'm', thinking: 'high', placement: 'worktree' };
const chooseCases = [
  [1, {}, []],
  [2, { localReview: null, placement: null }, ['계획 검증 받을지', '다른 작업과 겹칠 때 방법']],
  [3, { localReviewComplete: false }, ['검증할 AI(제품·모델·추론)']],
  [4, { localReview: false, localReviewComplete: false }, []],
  [5, { model: '' }, ['구현 모델']],
  [6, { thinking: null }, ['구현 추론 수준']],
  [7, { stage: 'limit' }, [LIMIT]],
  [8, { stage: 'limit', placement: null, localReview: null }, [LIMIT, '다른 작업과 겹칠 때 방법']],
  // Once the review ran or runs, whether and by whom to review is no longer a choice.
  [9, { stage: 'reviewing', localReview: null }, []],
  [10, { stage: 'revising', localReviewComplete: false }, []],
  [11, { stage: 'passed', localReview: null }, []],
  [12, { stage: 'done', localReview: null }, []],
  [13, { stage: 'unverified_approved', localReview: null }, []],
  [14, { stage: undefined, localReview: null }, ['계획 검증 받을지']],
  [15, { stage: 'off', localReview: null }, ['계획 검증 받을지']],
];
// Protects the picks the card names under the start button; written by hand from the reason table.
for (const [n, patch, expected] of chooseCases)
  test(`startChooses: case ${n} ${JSON.stringify(patch)}`, () => assert.deepEqual(startChooses({ ...chooseBase, ...patch }), expected));

// A running, revising, passed or finished review never blocks the start once every pick is made.
test('startChooses never names a review step once the review is locked, and names no duplicates', () => {
  for (const stage of STAGES) for (const localReview of [null, false, true]) for (const localReviewComplete of [true, false])
    for (const model of ['', 'm']) for (const thinking of [null, 'high']) for (const placement of [null, 'wait']) {
      const choose = startChooses({ stage, localReview, localReviewComplete, model, thinking, placement });
      const context = JSON.stringify({ stage, localReview, localReviewComplete, model, thinking, placement, choose });
      assert.equal(new Set(choose).size, choose.length, context);
      if (LOCKED.includes(stage ?? '')) assert.ok(!choose.includes('계획 검증 받을지') && !choose.includes('검증할 AI(제품·모델·추론)'), context);
      if (stage !== 'limit' && LOCKED.includes(stage) && model && thinking !== null && placement) assert.deepEqual(choose, [], context);
    }
});
