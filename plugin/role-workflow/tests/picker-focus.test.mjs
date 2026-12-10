import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerFocus, pickerBlockers, startChooses } from '../shared/executor-picker.ts';

const base = { busy: false, stage: 'waiting_choice', reviewRequired: true,
  localReview: true, reviewProvider: 'claude', reviewModel: 'reviewer', reviewThinking: 'high', model: 'builder', thinking: 'high',
  placement: 'worktree', placementShown: true, primaryEnabled: false, limitEnabled: false };
const cases = [
  [1, {busy:true,primaryEnabled:true}, null],
  [2, {localReview:null,placement:null}, 'review-toggle'],
  [3, {reviewProvider:null}, 'review-provider'],
  [4, {reviewModel:''}, 'review-model'],
  [5, {model:''}, 'executor-model'],
  [6, {thinking:null}, 'executor-thinking'],
  [7, {placement:null}, 'placement'],
  [8, {primaryEnabled:true}, 'primary'],
  [9, {placementShown:false,placement:null,primaryEnabled:true}, 'primary'],
  [10, {localReview:false,reviewProvider:null,primaryEnabled:true}, 'primary'],
  [11, {stage:'passed',primaryEnabled:true}, 'primary'],
  // A running review locks the review choices but the start can still be pressed.
  [13, {stage:'reviewing',localReview:null,reviewProvider:null,primaryEnabled:true}, 'primary'],
  [14, {stage:'reviewing',model:''}, 'executor-model'],
  [15, {stage:'limit',limitEnabled:true}, 'review-limit'],
  [16, {stage:'limit',model:''}, 'executor-model'],
  [17, {reviewRequired:false,stage:undefined,localReview:null}, null],
  [18, {reviewThinking:null,model:''}, 'review-thinking'],
  [19, {reviewThinking:'',model:''}, 'executor-model'],
  [20, {stage:'unverified_approved',reviewProvider:null}, null],
  [21, {stage:'revising',localReview:null,placement:null}, 'placement'],
];
for (const [n, patch, expected] of cases) test(`pickerFocus F${n}`, () => assert.equal(pickerFocus({...base,...patch}), expected));

// Actual card combinations; expectations are invariants, never a copy of the focus ordering.
test('pickerFocus exhaustive invariants a-d across card states', () => {
  let count = 0;
  for (const contract of [5,6,7]) for (const firstPlan of [true,false]) for (const approval of [true,false])
  for (const stage of ['off','waiting_choice','reviewing','revising','passed','limit','unverified_approved','done'])
  for (const localReview of [null,false,true]) for (const wait of [[],['오류']])
  for (const reviewProvider of [null,'claude']) for (const reviewModel of ['','r']) for (const reviewThinking of [null,'','high'])
  for (const model of ['','m']) for (const thinking of [null,'high']) for (const placement of [null,'wait']) for (const busy of [true,false]) {
    // Mirrors the card: contract 7 and later in the first-plan stage show the start button, others the plain one.
    const startCard = contract >= 7 && firstPlan;
    const localReviewComplete = localReview === false || !!(localReview && reviewProvider && reviewModel && reviewThinking !== null);
    const plain = pickerBlockers({contract,firstPlan,approvalHash:approval?'h':null,model,thinking});
    const choose = startCard ? startChooses({stage,localReview,localReviewComplete,model,thinking,placement}) : plain.choose;
    const waiting = startCard ? wait : plain.wait;
    const limitEnabled = startCard && stage === 'limit' && approval && !!model && thinking !== null;
    const i = {busy,stage,reviewRequired:startCard,localReview,reviewProvider,reviewModel,reviewThinking,model,thinking,placement,
      placementShown:startCard,primaryEnabled:!busy&&!choose.length&&!waiting.length,limitEnabled};
    const target = pickerFocus(i), context = JSON.stringify({...i,choose,waiting});
    if (busy) assert.equal(target,null,context);
    if (target === 'primary') assert.ok(i.primaryEnabled,context);
    if (target === 'review-limit') assert.ok(i.limitEnabled,context);
    if (['review-toggle','review-provider','review-model','review-thinking'].includes(target))
      assert.ok(startCard && !['reviewing','revising','passed','limit','unverified_approved','done'].includes(stage),context);
    if (target === 'placement') assert.ok(startCard,context);
    const reason = {'executor-model':'구현 모델','executor-thinking':'구현 추론 수준',placement:'다른 작업과 겹칠 때 방법'}[target];
    if (reason) assert.ok(choose.includes(reason),context);
    if (!target&&!busy) {
      assert.equal(i.primaryEnabled,false,context);
      for (const choice of choose) {
        // A limit with no active limit action has no available target; every other pick is always pointed at.
        assert.ok(choice.startsWith('검증 횟수 소진')&&!limitEnabled, context);
      }
    }
    count++;
  }
  assert.ok(count>100000);
});
