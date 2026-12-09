import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './brainstorm-fixture.mjs';
import { example, unavailable, BASE } from './design-plans-fixture.mjs';
import { validateDesignPlans, designChoiceLabels, designChoiceOf, immediateBranches, parallelPlanBlock, generalPlanText } from '../shared/design-plans.ts';
import { parseDecision } from '../shared/decision.ts';
import { modeLabels } from '../shared/mode-request.ts';
import { composeCurrentPrompt } from '../server/roles.ts';
import { RULES } from '../server/rules-content.ts';

const brainstorm = async (t, plans = example(), contract = 9) => {
  const f = await fixture(t, { mode: 'undecided', contract });
  await f.say('브레인스토밍');
  await f.say('', 'note', plans === null ? {} : { designPlans: plans });
  return f;
};
const asked = f => f.sent.filter(s => s.id === 'A');
/** A native question like the one the planner would raise, with the labels the host currently offers. */
const ask = async (f, answer, labels) => {
  const w = await f.live();
  const q = `q-${Math.random()}`;
  await f.engine.permission('A', { id: q, kind: 'question', input: { questions: [{ question: '진행 방식을 선택하세요', header: '방식', options: (labels ?? modeLabels(w)).map(label => ({ label })) }] } });
  await f.engine.permissionResolved('A', q, { behavior: 'allow', updatedInput: { answers: { 방식: answer } } });
  await f.settle();
};

test('AT1-01 both plans are stored, complete and derived from the same requirements before any choice', async t => {
  const f = await brainstorm(t);
  const w = await f.state();
  const { plans } = w.designPlans;
  assert.equal(w.mode, 'undecided');
  assert.equal(w.brainstorm, true);
  const acceptance = plans.requirements.acceptance.map(a => a.id), checks = plans.requirements.checks.map(c => c.id);
  // General plan: sequential steps with targets, deliverables and checks that together hold every requirement.
  assert.equal(plans.general.steps.length, 3);
  for (const step of plans.general.steps) assert.ok(step.targets.length && step.deliverable && step.checks.length);
  assert.deepEqual(acceptance.filter(id => !plans.general.steps.some(s => s.covers.includes(id))), []);
  assert.deepEqual(checks.filter(id => !plans.general.steps.some(s => s.checks.includes(id))), []);
  // Parallel plan: file ownership, prerequisites, integration order and checks; the same requirements are all there.
  const { branches, integration } = plans.parallel;
  assert.equal(branches.length, 3);
  assert.deepEqual(acceptance.filter(id => !branches.some(b => b.covers.includes(id))), []);
  assert.deepEqual(checks.filter(id => !integration.checks.includes(id)), []);
  assert.deepEqual(branches.map(b => [b.id, b.dependsOn[0] ?? null]), [['A', null], ['B', null], ['C', 'B']]);
  assert.deepEqual(integration.order, ['A', 'B', 'C']);
  assert.equal(immediateBranches(plans), 2);
  const view = (await f.engine.list()).workflows[0].designPlans;
  assert.equal(view.immediate, 2);
  assert.deepEqual(view.labels, { general: '일반개발로 진행', parallel: '병렬개발로 진행 · 3갈래', single: '단일개발', discuss: '논의로 마침' });
  // Nothing was asked of the planner, nothing started, and the screen was posted once.
  assert.equal(asked(f).length, 0);
  assert.equal(f.created.length, 0);
  assert.equal(f.modeCards.length, 1);
  await f.say('', 'note', { designPlans: example() });
  assert.equal(f.modeCards.length, 1);
});

test('AT1-02 choosing general goes straight to the stored plan: no plan request, one instruction to proceed', async t => {
  const f = await brainstorm(t);
  const result = await f.engine.selectMode(f.id, 'general');
  assert.equal(result.ok, true);
  const w = await f.state();
  assert.equal(w.mode, 'general');
  assert.equal(w.brainstorm, false);
  assert.equal(f.created.length, 0);
  const sent = asked(f);
  assert.equal(sent.length, 1);
  assert.match(sent[0].prompt, /저장된 일반개발안으로 바로 진행한다\. 새 계획을 쓰지 않고/);
  assert.match(sent[0].prompt, /1\. 목록 명령 추가 — 변경 대상: tools\/docs\/list\.ts/);
  assert.doesNotMatch(sent[0].prompt, /계획을 작성하세요|갈래별 계획/);
  assert.equal((await f.state()).designPlans.plans.general.steps.length, 3);
});

test('AT1-03 choosing parallel opens the settings with the fixed branches: no plan request, no count to enter', async t => {
  const f = await brainstorm(t);
  const result = await f.engine.selectMode(f.id, 'parallel');
  assert.equal(result.ok, true);
  const w = await f.live();
  assert.equal(w.mode, 'federated');
  assert.equal(w.brainstorm, false);
  assert.equal(w.parallel.firstPlanRequest, undefined);
  assert.equal(w.parallel.runtimeVersion, 3);
  assert.deepEqual(w.parallel.plan.branches.map(b => [b.id, b.files, b.dependsOn]), example().parallel.branches.map(b => [b.id, b.files, b.dependsOn]));
  assert.equal(w.parallel.plan.recommendedBranches, 3);
  assert.equal(w.parallel.plan.requiredBaseCommit, BASE);
  assert.deepEqual(w.parallel.plan.requiredChecks, example().requirements.checks);
  assert.equal(w.parallel.requestedCount ?? null, null);
  assert.equal(w.heldApproval.id, 1);
  assert.equal(w.status, 'needs_input');
  assert.equal(w.detail, '갈래별 담당 선택 대기');
  assert.equal(asked(f).length, 0);
  assert.equal(f.created.length, 0);
  // The stored plan is read exactly as a planner's own plan block would be.
  assert.equal(w.heldApproval.decisionHash, w.parallel.planVersion);
  assert.deepEqual(parseDecision(parallelPlanBlock(example()), true).branches.map(b => b.id), ['A', 'B', 'C']);
  // A second press changes nothing.
  assert.equal((await f.engine.selectMode(f.id, 'parallel')).ok, true);
  assert.equal((await f.live()).heldApproval.id, 1);
});

test('AT1-04 the question tool and typed labels reach the same stored plans', async t => {
  const g = await brainstorm(t);
  await ask(g, '일반개발로 진행');
  assert.equal((await g.state()).mode, 'general');
  assert.equal(asked(g).length, 0, 'the answer itself carries the choice');
  const p = await brainstorm(t);
  await ask(p, '병렬개발로 진행 · 3갈래');
  const w = await p.live();
  assert.equal(w.parallel.plan.branches.length, 3);
  assert.equal(w.parallel.firstPlanRequest, undefined);
  assert.equal(asked(p).length, 0);
  const typed = await brainstorm(t);
  await typed.say('일반개발로 진행');
  assert.equal((await typed.state()).mode, 'general');
  const bare = await brainstorm(t);
  await bare.say('병렬개발');
  assert.equal((await bare.live()).parallel.plan.branches.length, 3);
  // An answer that is not a current label does nothing.
  const wrong = await brainstorm(t);
  await ask(wrong, '병렬개발로 진행 · 5갈래', ['일반개발로 진행', '병렬개발로 진행 · 5갈래', '단일개발', '논의로 마침']);
  assert.equal((await wrong.state()).mode, 'undecided');
});

test('AT1-05 ending the discussion asks no verification question and sends no instruction', async t => {
  const f = await brainstorm(t);
  const before = await f.state();
  const result = await f.engine.selectMode(f.id, 'discuss');
  assert.deepEqual(result, { ok: true, detail: '논의로 마쳤습니다.' });
  const w = await f.state();
  assert.equal(w.mode, 'undecided');
  assert.equal(w.designPlans.closed, true);
  assert.equal(asked(f).length, 0);
  assert.equal(f.created.length, 0);
  assert.equal(f.pickers.length, 0);
  assert.ok(!w.parallel);
  assert.equal(w.reviewSelection.enabled, before.reviewSelection.enabled);
  const typed = await brainstorm(t);
  await ask(typed, '논의로 마침');
  assert.equal((await typed.state()).designPlans.closed, true);
  assert.equal(asked(typed).length, 0);
  // The end-of-brainstorm prompt of the new contract no longer asks to switch verification on.
  const prompt = composeCurrentPrompt('claude', '', 'undecided', null, '', '', 9);
  assert.doesNotMatch(prompt, /계획 검증을 켤까요/);
  assert.match(prompt, /designPlans/);
  assert.match(composeCurrentPrompt('claude', '', 'undecided', null, '', '', 8), /계획 검증을 켤까요/);
});

test('AT1-06 an incomplete plan is never offered: one repair request, then the reason is shown', async t => {
  const broken = example();
  broken.parallel.branches[2].covers = [];
  broken.parallel.branches[2].covers.push('AC9');
  const f = await brainstorm(t, broken);
  let w = await f.state();
  assert.equal(w.designPlans.plans, null);
  assert.match(w.designPlans.issue, /요구에 없는 ID AC9/);
  assert.equal(asked(f).length, 1);
  assert.match(asked(f)[0].prompt, /두 실행안을 저장하지 못했습니다/);
  assert.deepEqual(modeLabels({ ...w, brainstorm: true, contract: 9 }), ['단일개발', '논의로 마침']);
  for (const mode of ['general', 'parallel']) assert.equal((await f.engine.selectMode(f.id, mode)).ok, false);
  await f.say('일반개발로 진행');
  assert.equal((await f.state()).mode, 'undecided');
  await f.say('', 'note', { designPlans: broken });
  assert.equal(asked(f).length, 1, 'the second incomplete submission is not repaired again');
  assert.equal(f.modeCards.length, 1);
  // A repaired submission offers both again.
  await f.say('', 'note', { designPlans: example() });
  w = await f.state();
  assert.equal(w.designPlans.issue, '');
  assert.equal((await f.engine.selectMode(f.id, 'general')).ok, true);
});

test('AT1-06b a later incomplete submission withdraws the earlier offer instead of keeping a stale one', async t => {
  const f = await brainstorm(t);
  assert.equal((await f.engine.list()).workflows[0].designPlans.labels.general, '일반개발로 진행');
  const broken = example();
  broken.general.steps[2].covers = ['AC2'];
  await f.say('', 'note', { designPlans: broken });
  const w = await f.state();
  assert.equal(w.designPlans.plans, null);
  assert.match(w.designPlans.issue, /일반안이 수락 기준을 빠뜨렸습니다: AC3/);
  assert.equal((await f.engine.list()).workflows[0].designPlans.labels.general, null);
  for (const mode of ['general', 'parallel']) assert.equal((await f.engine.selectMode(f.id, mode)).ok, false);
  assert.equal((await f.state()).mode, 'undecided');
});

test('AT1-07 a split that is not possible is stored with its reason and is not offered', async t => {
  const f = await brainstorm(t, unavailable());
  const w = await f.state();
  assert.equal(w.designPlans.plans.parallel, null);
  assert.match(w.designPlans.plans.parallelUnavailable, /한 파일을 함께 고쳐야/);
  const view = (await f.engine.list()).workflows[0].designPlans;
  assert.equal(view.labels.parallel, null);
  assert.equal(view.labels.general, '일반개발로 진행');
  assert.equal((await f.engine.selectMode(f.id, 'parallel')).ok, false);
  assert.ok(!(await f.live()).parallel);
  assert.equal(asked(f).length, 0);
  assert.equal((await f.engine.selectMode(f.id, 'general')).ok, true);
});

test('AT1-08 the stored plans and the posted screen survive a restart, and a late second choice changes nothing', async t => {
  const f = await brainstorm(t);
  await f.restart();
  await f.engine.tick();
  let w = await f.state();
  assert.equal(w.designPlans.plans.parallel.branches.length, 3);
  assert.equal(f.modeCards.length, 1);
  assert.equal((await f.engine.selectMode(f.id, 'parallel')).ok, true);
  await f.restart();
  await f.engine.tick();
  assert.equal((await f.live()).heldApproval.id, 1);
  const again = await f.engine.selectMode(f.id, 'general');
  assert.equal(again.ok, false);
  assert.equal((await f.live()).mode, 'federated');
  assert.equal(asked(f).length, 0);
});

test('AT1-09 a new plan replaces the old one and reopens a closed discussion', async t => {
  const f = await brainstorm(t);
  await f.engine.selectMode(f.id, 'discuss');
  const first = (await f.state()).designPlans.version;
  const revised = example();
  revised.requirements.goal = '다듬은 목표';
  await f.say('', 'note', { designPlans: revised });
  const w = await f.state();
  assert.notEqual(w.designPlans.version, first);
  assert.equal(w.designPlans.closed, false);
  assert.equal(w.designPlans.plans.requirements.goal, '다듬은 목표');
  assert.equal(f.modeCards.length, 1);
});

test('AT1-10 contract 8 keeps the old brainstorm end: plans are ignored and the labels are the old ones', async t => {
  const f = await brainstorm(t, example(), 8);
  const w = await f.state();
  assert.equal(w.designPlans, undefined);
  assert.equal(f.modeCards.length, 0);
  assert.deepEqual(modeLabels({ brainstorm: true, contract: 8 }), ['단일개발', '병렬개발', '개발 안 함']);
  assert.equal(asked(f).length, 0);
});

test('AT1-11 single development stays an explicit path and asks only general or federated afterwards', async t => {
  const f = await brainstorm(t);
  assert.equal((await f.engine.selectMode(f.id, 'single')).ok, true);
  const w = await f.state();
  assert.equal(w.singlePlan.stage, 'planning');
  assert.equal(w.brainstorm, false);
  assert.equal(w.mode, 'undecided');
  assert.equal(asked(f).length, 1);
  assert.match(asked(f)[0].prompt, /단일 계획을 작성한 뒤/);
  assert.deepEqual(modeLabels(await f.live()), ['일반개발', '연합개발']);
  await f.say('연합개발');
  assert.equal((await f.state()).mode, 'federated');
});

test('plan validation: every required id must appear in both plans and the split must be sound', () => {
  assert.equal(validateDesignPlans(example()).ok, true);
  const reasons = mutate => { const plans = example(); mutate(plans); const r = validateDesignPlans(plans); assert.equal(r.ok, false); return r.reasons.join('\n'); };
  assert.match(reasons(p => { p.general.steps[2].covers = ['AC2']; }), /일반안이 수락 기준을 빠뜨렸습니다: AC3/);
  assert.match(reasons(p => { p.general.steps[2].checks = ['C1']; p.general.steps[1].checks = ['C1']; }), /일반안이 검사를 빠뜨렸습니다: C2/);
  assert.match(reasons(p => { p.parallel.branches[2].covers = ['AC2']; }), /병렬안이 수락 기준을 빠뜨렸습니다: AC3/);
  assert.match(reasons(p => { p.parallel.integration.checks = ['C1']; }), /통합 검사가 검사를 빠뜨렸습니다: C2/);
  assert.match(reasons(p => { p.parallel.integration.order = ['C', 'B', 'A']; }), /선행 B보다 앞섭니다/);
  assert.match(reasons(p => { p.parallel.integration.order = ['A', 'B']; }), /모든 갈래를 한 번씩/);
  assert.match(reasons(p => { p.parallel.branches[1].files = ['tools/docs/list.ts']; }), /담당 파일 중복/);
  assert.match(reasons(p => { p.parallel.branches[1].dependsOn = ['C']; }), /선행 갈래 오류/);
  assert.match(reasons(p => { p.parallelUnavailable = '사유'; }), /정확히 하나만/);
  assert.match(reasons(p => { delete p.parallel; }), /정확히 하나만/);
  assert.match(reasons(p => { p.parallel.branches = p.parallel.branches.slice(0, 1); }), /branches/);
  assert.match(reasons(p => { p.requirements.acceptance.push({ id: 'AC1', text: '중복' }); }), /수락 기준 ID가 중복/);
  assert.match(reasons(p => { p.extra = 1; }), /designPlans/);
});

test('labels: only finished plans are offered, and the branch count in a typed label is not trusted', () => {
  const plans = example();
  assert.deepEqual(designChoiceLabels(plans), { general: '일반개발로 진행', parallel: '병렬개발로 진행 · 3갈래', single: '단일개발', discuss: '논의로 마침' });
  assert.deepEqual(designChoiceLabels(null), { general: null, parallel: null, single: '단일개발', discuss: '논의로 마침' });
  assert.equal(designChoiceOf('병렬개발로 진행 · 9갈래', plans), 'parallel');
  assert.equal(designChoiceOf('병렬개발', unavailable() && validateDesignPlans(unavailable()).plans), null);
  assert.equal(designChoiceOf('일반개발', null), null);
  assert.equal(designChoiceOf('개발 안 함', null), 'discuss');
  assert.match(generalPlanText(plans), /수락 기준: AC1 .*\n.*1\. 목록 명령 추가/s);
});

test('the rules the planner reads describe the contract-9 end of brainstorming', () => {
  const guide = RULES['15-design-guide.md'];
  assert.ok(guide.trimEnd().split('\n').length <= 90);
  for (const text of ['계약9 끝내기', 'designPlans', 'parallelUnavailable', '병렬개발로 진행 · N갈래', '논의로 마침', '새 계획을 쓰지 않는다', '계획 검증 질문은 하지 않으며'])
    assert.ok(guide.includes(text), text);
});

const sentTo = f => f.sent.filter(s => s.id === 'A');
const view = async f => (await f.engine.list()).workflows[0].designPlans;

test('AT1-14 discussion after the plans withdraws both development choices until new plans arrive', async t => {
  const f = await brainstorm(t);
  const stored = (await f.state()).designPlans.plans;
  await f.say('요구를 조금 바꾸자', 'note');
  let v = await view(f);
  assert.equal(v.stale, true);
  assert.equal(v.issue, '논의가 이어져 실행안을 다시 받아야 합니다');
  assert.deepEqual(v.labels, { general: null, parallel: null, single: '단일개발', discuss: '논의로 마침' });
  assert.deepEqual((await f.state()).designPlans.plans, stored, 'the stored plans are kept, only marked');
  assert.match((await f.state()).detail, /논의가 이어져 실행안을 다시 받아야 합니다/);
  assert.equal(f.modeCards.length, 1);
  // RPC, question tool and typed labels are all refused.
  for (const mode of ['general', 'parallel']) assert.equal((await f.engine.selectMode(f.id, mode)).ok, false);
  await ask(f, '일반개발로 진행');
  await ask(f, '병렬개발로 진행 · 3갈래', ['병렬개발로 진행 · 3갈래', '단일개발', '논의로 마침']);
  await f.say('일반개발로 진행');
  await f.say('병렬개발');
  let w = await f.live();
  assert.equal(w.mode, 'undecided');
  assert.ok(!w.parallel);
  assert.equal(asked(f).length, 0);
  // Single and ending the discussion stay.
  assert.deepEqual(modeLabels(w), ['단일개발', '논의로 마침']);
  // New plans restore the choices; so does the same plans resubmitted.
  const revised = example();
  revised.requirements.goal = '바뀐 요구';
  await f.say('', 'note', { designPlans: revised });
  v = await view(f);
  assert.equal(v.stale, false);
  assert.equal(v.labels.general, '일반개발로 진행');
  assert.equal(v.plans.requirements.goal, '바뀐 요구');
  await f.say('또 바꾸자', 'note');
  assert.equal((await view(f)).stale, true);
  await f.say('', 'note', { designPlans: revised });
  assert.equal((await view(f)).stale, false);
  assert.equal((await f.engine.selectMode(f.id, 'parallel')).ok, true);
});

test('AT1-14 what is not discussion never withdraws the choices: host messages, a typed choice and the plan turn itself', async t => {
  const f = await brainstorm(t);
  await f.say('작업 ID: x\n안내', 'note');
  assert.equal((await view(f)).stale, false);
  await f.say('', 'note');
  assert.equal((await view(f)).stale, false);
  await f.say('논의로 마침', 'note');
  const v = await view(f);
  assert.equal(v.stale, false);
  assert.equal(v.closed, true);
  const g = await brainstorm(t);
  await g.say('일반개발로 진행', 'note');
  assert.equal((await g.state()).mode, 'general');
});

test('AT1-15 a choice made while the planner is answering sends its instruction exactly once when the conversation is free', async t => {
  const f = await brainstorm(t);
  f.agents.get('A').status = 'running';
  assert.equal((await f.engine.selectMode(f.id, 'general')).ok, true);
  assert.equal((await f.state()).mode, 'general');
  assert.equal(asked(f).length, 0, 'nothing is sent into a running answer');
  assert.equal((await f.state()).designPlans.outbox.stage, 'queued');
  assert.match((await view(f)).notice, /응답을 마치면 안내를 한 번 보냅니다/);
  await f.engine.tick();
  assert.equal(asked(f).length, 0);
  // The queued instruction survives a restart and still goes out once.
  await f.restart();
  f.agents.get('A').status = 'idle';
  await f.engine.tick(); await f.engine.tick(); await f.engine.tick();
  assert.equal(asked(f).length, 1);
  assert.match(asked(f)[0].prompt, /저장된 일반개발안으로 바로 진행한다/);
  assert.equal((await f.state()).designPlans.outbox.stage, 'sent');
  f.agents.get('A').status = 'idle';
  await f.engine.tick(); await f.restart(); await f.engine.tick();
  assert.equal(asked(f).length, 1);
  assert.equal((await view(f)).notice, '');
});

test('AT1-15 a repair request waits for a busy planner and is sent once', async t => {
  const broken = example();
  broken.parallel.branches[2].covers = ['AC9'];
  const f = await fixture(t, { mode: 'undecided', contract: 9 });
  await f.say('브레인스토밍');
  f.agents.get('A').status = 'idle';
  // The planner has started its next answer by the time the host looks.
  const original = f.port.inspect;
  f.port.inspect = async id => ({ ...(await original(id)), status: 'running' });
  await f.say('', 'note', { designPlans: broken });
  assert.equal(asked(f).length, 0);
  assert.equal((await f.state()).designPlans.outbox.stage, 'queued');
  f.port.inspect = original;
  await f.engine.tick(); await f.engine.tick();
  assert.equal(asked(f).length, 1);
  assert.match(asked(f)[0].prompt, /두 실행안을 저장하지 못했습니다/);
});

test('AT1-15 a failed send is looked up before it is repeated: once more, then the card says the receipt is unknown', async t => {
  const f = await brainstorm(t);
  let failures = 2;
  const send = f.port.send;
  f.port.send = async (id, prompt, messageId) => { if (failures-- > 0) throw new Error('daemon unreachable'); return send(id, prompt, messageId); };
  await f.engine.selectMode(f.id, 'general');
  assert.equal((await f.state()).designPlans.outbox.stage, 'sending');
  assert.match((await f.state()).detail, /안내를 보내지 못했습니다/);
  await f.engine.tick();
  let box = (await f.state()).designPlans.outbox;
  assert.equal(box.attempts, 2);
  assert.equal(box.stage, 'sending');
  await f.engine.tick();
  box = (await f.state()).designPlans.outbox;
  assert.equal(box.stage, 'uncertain');
  assert.equal(asked(f).length, 0);
  assert.match((await view(f)).notice, /수신을 확인하지 못했습니다/);
  await f.engine.tick(); await f.engine.tick();
  assert.equal(asked(f).length, 0, 'nothing is sent a third time');
  // One failure only: the second attempt arrives, exactly once.
  const g = await brainstorm(t);
  let once = 1;
  const original = g.port.send;
  g.port.send = async (id, prompt, messageId) => { if (once-- > 0) throw new Error('daemon unreachable'); return original(id, prompt, messageId); };
  await g.engine.selectMode(g.id, 'general');
  g.agents.get('A').status = 'idle';
  await g.engine.tick(); await g.engine.tick(); await g.engine.tick();
  assert.equal(asked(g).length, 1);
  assert.equal((await g.state()).designPlans.outbox.stage, 'sent');
});

test('AT1-15 a send that did arrive but threw is not sent again', async t => {
  const f = await brainstorm(t);
  const send = f.port.send;
  f.port.send = async (id, prompt, messageId) => { await send(id, prompt, messageId); throw new Error('lost acknowledgement'); };
  await f.engine.selectMode(f.id, 'general');
  f.agents.get('A').status = 'idle';
  await f.engine.tick(); await f.engine.tick();
  assert.equal(asked(f).length, 1);
  assert.equal((await f.state()).designPlans.outbox.stage, 'sent');
});
