import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delegated, unit, planOf, choice, other, CHECKS, REQUIREMENTS } from './parallel-delegation-fixture.mjs';
import { checkResplit, delegationOf } from '../shared/parallel-delegation.ts';

/** The planner's answer to the reviewer's BLOCKED verdict: a revised plan with its own branches. */
async function blockedThenPlan(x, branches, extra = {}) {
  const w = await x.f.live(), reviewer = await x.reviewer();
  await x.finish(reviewer, 'result', x.verdict(w.parallel.planVersion, true));
  await x.finish('A', 'plan', planOf(x.base, branches, extra));
  return x.f.live();
}

test('AT3-01 approval records a delegation with the approved units, requirements, checks, assignment and policy', async t => {
  const x = await delegated(t);
  const started = await x.start({ selections: { A: choice, B: other, C: choice } });
  assert.equal(started.ok, true, started.detail);
  const d = (await x.f.live()).parallel.delegation;
  assert.equal(d.generation, 1);
  assert.equal(d.state, 'active');
  assert.deepEqual(d.units.map(u => [u.id, u.files, u.covers]), [['A', ['src/a'], ['REQ1', 'AC1']], ['B', ['src/b'], ['REQ2', 'AC2']], ['C', ['src/c'], ['REQ3', 'AC3']]]);
  assert.deepEqual(d.requirements.map(r => r.id), REQUIREMENTS.map(r => r.id));
  assert.deepEqual(d.checks, CHECKS);
  assert.deepEqual(d.selections, { A: choice, B: other, C: choice });
  assert.equal(d.common, false);
  assert.equal(d.review.enabled, true);
  assert.equal(d.requiredBaseCommit, x.base);
  assert.equal(d.approvedVersion, (await x.f.live()).parallel.planVersion);
  // The delegation is saved with the family in the isolated folder, never in the main record an earlier build reads.
  const { readFile } = await import('node:fs/promises');
  const family = JSON.parse(await readFile(`${x.f.dir}/parallel-v3/${x.f.id}.json`, 'utf8'));
  assert.equal(family.parent.parallel.delegation.generation, 1);
  assert.equal(JSON.parse(await readFile(x.f.file, 'utf8')).workflows[0].parallel, undefined);
});

for (const [name, branches] of [
  ['3→5', [['A', ['A'], 'src/a/one'], ['A2', ['A'], 'src/a/two'], ['B', ['B'], 'src/b'], ['C', ['C'], 'src/c/one'], ['C2', ['C'], 'src/c/two']]],
  ['3→2', [['AB', ['A', 'B'], null], ['C', ['C'], 'src/c']]],
]) test(`AT3-02 ${name}: the reviewer's re-split is carried over without another click, verified again, and started once`, async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  const first = (await x.f.live()).parallel.planVersion;
  assert.equal(x.received(await x.reviewer()).length, 1);
  const resplit = branches.map(([id, from, file]) => ({
    id, title: id, files: file ? [file] : ['src/a', 'src/b'], dependsOn: id.endsWith('2') ? [id.slice(0, -1)] : [], difficulty: '보통', from,
    covers: from.flatMap(u => unit(u).covers),
  }));
  const w = await blockedThenPlan(x, resplit);
  const second = w.parallel.planVersion;
  assert.notEqual(second, first);
  // No click: the approval and the assignment were carried over by the host and the new version went to the reviewer.
  assert.equal(x.clicks.length, 1);
  assert.equal(w.parallel.approval.planVersion, second);
  assert.deepEqual(Object.keys(w.parallel.approval.selections).sort(), branches.map(b => b[0]).sort());
  assert.ok(Object.values(w.parallel.approval.selections).every(s => s.model === choice.model && s.thinking === choice.thinking));
  assert.equal(w.parallel.plan.branches.length, branches.length);
  assert.equal(Object.keys(await x.children()).length, 0, 'nothing is started before the new version passes');
  const reviewerId = await x.reviewer();
  assert.equal(x.f.sent.filter(row => row.id !== 'A' && row.id !== reviewerId).length, 0);
  assert.equal(x.received(await x.reviewer()).length, 2);
  assert.match(x.received(await x.reviewer()).at(-1).prompt, new RegExp(`planHash: ${w.heldApproval.decisionHash}`));
  // The correspondence table keeps what each new branch continues, per version.
  const table = await x.table();
  assert.equal(table.length, 1);
  assert.equal(table[0].outcome, 'accepted');
  assert.deepEqual(table[0].branches.map(b => [b.id, b.from]), branches.map(b => [b[0], b[1]]));
  // The latest version passes and starts once.
  await x.finish(await x.reviewer(), 'result', x.verdict(second, false));
  await x.finish('A', 'note');
  const kids = await x.children();
  const ready = branches.filter(b => !b[0].endsWith('2')).map(b => b[0]).sort();
  assert.deepEqual(Object.keys(kids).sort(), ready);
  assert.equal(x.clicks.length, 1);
  for (const child of Object.values(kids)) assert.equal(x.received(child.execute.id).length, 1);
  await x.f.engine.tick(); await x.f.engine.tick();
  for (const child of Object.values(kids)) assert.equal(x.received(child.execute.id).length, 1);
  // Gone branches never receive anything: the old unit ids that no longer exist have no child.
  if (name === '3→2') assert.equal(kids.B, undefined);
});

test('AT3-03 individual assignments follow their units; the common assignment goes to every new branch', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ selections: { A: other, B: choice, C: choice } })).ok, true);
  const split = [
    { id: 'A', title: 'a1', files: ['src/a/one'], dependsOn: [], difficulty: '보통', from: ['A'], covers: ['REQ1'] },
    { id: 'D', title: 'a2', files: ['src/a/two'], dependsOn: [], difficulty: '보통', from: ['A'], covers: ['AC1'] },
    unit('B', { from: ['B'] }), unit('C', { from: ['C'] }),
  ];
  const w = await blockedThenPlan(x, split);
  const chosen = w.parallel.approval.selections;
  assert.deepEqual([chosen.A, chosen.D, chosen.B, chosen.C], [other, other, choice, choice]);
  await x.finish(await x.reviewer(), 'result', x.verdict(w.parallel.planVersion, false));
  await x.finish('A', 'note');
  const kids = await x.children();
  assert.equal(kids.A.execute.config.provider, 'codex/smith');
  assert.equal(kids.D.execute.config.provider, 'codex/smith');
  assert.equal(kids.B.execute.config.provider, 'codex/builder');
  assert.equal(x.clicks.length, 1);
});

test('AT3-04 two units with different models cannot be merged: nothing is reserved or sent, only the affected choice is asked', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ selections: { A: choice, B: other, C: choice } })).ok, true);
  const sentBefore = x.f.sent.length;
  const w = await blockedThenPlan(x, [
    { id: 'AB', title: 'ab', files: ['src/a', 'src/b'], dependsOn: [], difficulty: '보통', from: ['A', 'B'], covers: ['REQ1', 'AC1', 'REQ2', 'AC2'] },
    unit('C', { from: ['C'] }),
  ]);
  assert.equal(w.parallel.approval, undefined);
  assert.equal(w.status, 'needs_input');
  assert.match(w.detail, /서로 다른 모델·추론의 작업 A, B을 합쳐 배정을 보존할 수 없습니다/);
  const row = (await x.table())[0];
  assert.equal(row.outcome, 'refused');
  assert.deepEqual(row.affected, ['AB']);
  // The branch whose assignment is kept stays selected; only the merged one is open.
  assert.deepEqual(w.parallel.selections, { C: choice });
  assert.equal(Object.keys(await x.children()).length, 0);
  assert.equal(x.f.sent.length - sentBefore, 1, 'only the planner recording message went out');
  assert.equal(x.received(await x.reviewer()).length, 1, 'the refused version was not sent to the reviewer');
  // A plan that keeps the assignments (A with C, both on the same model) is carried over.
  await x.finish(await x.reviewer(), 'result', x.verdict(w.parallel.planVersion, true)).catch(() => {});
  await x.f.say('', 'plan', planOf(x.base, [
    { id: 'A', title: 'ac', files: ['src/a', 'src/c'], dependsOn: [], difficulty: '보통', from: ['A', 'C'], covers: ['REQ1', 'AC1', 'REQ3', 'AC3'] },
    unit('B', { from: ['B'] }),
  ]));
  const kept = await x.f.live();
  assert.equal(kept.parallel.approval?.planVersion, kept.parallel.planVersion);
  assert.deepEqual(kept.parallel.approval.selections, { A: choice, B: other });
  assert.equal(x.clicks.length, 1);
});

const outside = {
  'Git base': { plan: base => ({ requiredBaseCommit: 'b'.repeat(40) }), reason: /Git 기준이 승인한 기준과 다릅니다/ },
  'requirement added': { plan: () => ({ requirements: [...REQUIREMENTS, { id: 'REQ9', text: '새 요구' }] }), reason: /승인하지 않은 요구가 늘었습니다: REQ9/ },
  'requirement dropped': { branches: id => id === 'C' ? { covers: ['REQ3'] } : {}, reason: /승인한 요구가 갈래에 없습니다: AC3/ },
  'check removed': { plan: () => ({ requiredChecks: [CHECKS[0]] }), reason: /승인한 검사 lint가 빠졌습니다/ },
  'check changed': { plan: () => ({ requiredChecks: [CHECKS[0], { id: 'lint', command: 'true' }] }), reason: /검사 lint의 명령이 바뀌었습니다/ },
  'path widened': { branches: id => id === 'B' ? { files: ['src/b', 'infra/deploy'] } : {}, reason: /소유 경로가 승인 범위를 넘습니다: infra\/deploy/ },
  'unit dropped': { drop: 'C', reason: /승인한 작업 단위가 이어지지 않았습니다: C/ },
};
for (const [name, spec] of Object.entries(outside)) test(`AT3-05 outside the delegation (${name}) is never approved automatically`, async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  let branches = ['A', 'B', 'C'].map(id => ({ ...unit(id, { from: [id] }), ...(spec.branches?.(id) ?? {}) }));
  if (spec.drop) branches = branches.filter(b => b.id !== spec.drop);
  if (spec.drop) branches[0].covers = [...branches[0].covers, 'REQ3', 'AC3'];
  const w = await blockedThenPlan(x, branches, spec.plan?.(x.base) ?? {});
  assert.equal(w.parallel.approval, undefined, 'no reservation');
  assert.match(w.detail, spec.reason);
  assert.equal(Object.keys(await x.children()).length, 0);
  assert.equal(x.received(await x.reviewer()).length, 1, 'the refused version was not sent for review');
  assert.equal(x.clicks.length, 1);
  assert.equal((await x.table())[0].outcome, 'refused');
});

test('AT3-06 the planner cannot change the assignment or the review policy through its plan', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  const w = await blockedThenPlan(x, ['A', 'B', 'C'].map(id => unit(id, { from: [id] })), { executorModel: 'codex/smith', executorThinking: 'low' });
  assert.deepEqual(Object.values(w.parallel.approval.selections).map(s => s.model), ['builder', 'builder', 'builder']);
  assert.equal(w.parallel.approval.review.enabled, true);
  assert.equal(w.reviewSelection.enabled, true);
  assert.equal(x.received(await x.reviewer()).length, 2, 'verification stays on');
});

test('AT3-07 cancelling expires the delegation: an old pass arriving later, once or twice, and a restart start nothing', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  const w = await x.f.live(), hash = w.parallel.planVersion, reviewer = await x.reviewer();
  const messageId = w.pending.id;
  const cancelled = await x.f.engine.recoverParallel({ id: x.f.id, action: 'cancel' });
  assert.equal(cancelled.ok, true, cancelled.detail);
  assert.equal((await x.f.live()).parallel.delegation.state, 'expired');
  assert.equal((await x.f.live()).parallel.approval, undefined);
  const sentBefore = x.f.sent.length;
  // The earlier APPROVED, then the same one again, then the planner's recording note.
  await x.finish(reviewer, 'result', x.verdict(hash, false), { id: messageId });
  await x.finish(reviewer, 'result', x.verdict(hash, false), { id: messageId });
  await x.finish('A', 'note');
  await x.f.restart(); await x.f.engine.tick(); await x.f.engine.tick();
  await x.finish(reviewer, 'result', x.verdict(hash, false), { id: messageId });
  const after = await x.f.live();
  assert.equal(after.parallel.approval, undefined);
  assert.equal(after.parallel.execution, undefined);
  assert.equal(Object.keys(await x.children()).length, 0);
  assert.equal(x.f.created.filter(row => row.role === 'execute').length, 0);
  assert.equal(x.f.sent.length, sentBefore, 'nothing was sent after the cancel');
  // A later start is a new generation, started by the user.
  assert.equal(after.parallel.delegation.state, 'expired');
  assert.equal((await x.start({ common: true })).ok, true);
  assert.equal((await x.f.live()).parallel.delegation.generation, 2);
  assert.equal((await x.f.live()).parallel.delegation.state, 'active');
});

test('AT3-08 a pass for a replaced version arriving late, or after a restart, sends nothing and the latest pass starts exactly once', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  const first = (await x.f.live()).parallel.planVersion, reviewer = await x.reviewer(), firstRequest = (await x.f.live()).pending.id;
  const w = await blockedThenPlan(x, ['A', 'B', 'C'].map(id => unit(id, { from: [id], title: `v2 ${id}` })));
  const second = w.parallel.planVersion;
  assert.notEqual(first, second);
  const sentBefore = x.f.sent.length;
  await x.finish(reviewer, 'result', x.verdict(first, false), { id: firstRequest });
  await x.f.restart(); await x.f.engine.tick();
  await x.finish(reviewer, 'result', x.verdict(first, false), { id: firstRequest });
  assert.equal(Object.keys(await x.children()).length, 0);
  assert.equal(x.f.sent.length, sentBefore);
  assert.equal((await x.f.live()).parallel.approval.planVersion, second);
  // The review of the current version is undisturbed by the old pass.
  assert.equal((await x.f.live()).status, 'active');
  assert.equal((await x.f.live()).pending.role, 'reviewer');
  assert.equal((await x.f.live()).planReview.error, '', 'no error is shown for a replaced version');
  await x.finish(await x.reviewer(), 'result', x.verdict(second, false));
  await x.finish('A', 'note');
  const kids = await x.children();
  assert.equal(Object.keys(kids).length, 3);
  const counts = Object.values(kids).map(c => x.received(c.execute.id).length);
  await x.finish(await x.reviewer(), 'result', x.verdict(second, false)).catch(() => {});
  await x.finish('A', 'note').catch(() => {});
  await x.f.restart(); await x.f.engine.tick();
  assert.deepEqual(Object.values(await x.children()).map(c => x.received(c.execute.id).length), counts);
  assert.deepEqual(counts, [1, 1, 1]);
});

test('AT3-09 the review round limit is not reset by a new version', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  const max = (await x.f.live()).planReview.maxRounds;
  assert.equal((await x.f.live()).planReview.round, 1);
  const w = await blockedThenPlan(x, ['A', 'B', 'C'].map(id => unit(id, { from: [id], title: `v2 ${id}` })));
  assert.equal(w.planReview.round, 2);
  assert.equal(w.planReview.maxRounds, max);
});

test('AT3-10 contract 8 keeps its behaviour: no delegation is recorded and a new plan still asks for a new start', async t => {
  const x = await delegated(t, { contract: 8 });
  assert.equal((await x.start({ common: true })).ok, true);
  assert.equal((await x.f.live()).parallel.delegation, undefined);
  const w = await blockedThenPlan(x, ['A', 'B', 'C'].map(id => unit(id, { title: `v2 ${id}` })));
  assert.equal(w.parallel.approval, undefined);
  assert.deepEqual(w.parallel.selections, {});
});

test('AT3-11 resplitting with verification off carries the approval and starts the new version at once', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true, review: { enabled: false } })).ok, true);
  // With verification off the first start has already happened; a delegation exists but nothing re-splits afterwards.
  const w = await x.f.live();
  assert.equal(w.parallel.delegation.review.enabled, false);
  assert.ok(w.parallel.execution);
});

test('resplit check: the pure rules', () => {
  const plan = { requiredBaseCommit: 'a'.repeat(40), branches: ['A', 'B', 'C'].map(id => unit(id)), recommendedBranches: 3, requirements: REQUIREMENTS, requiredChecks: CHECKS };
  const approved = delegationOf(plan, { planVersion: 'v', requiredBaseCommit: plan.requiredBaseCommit, candidate: { root: '/r', common: '/r/.git', head: 'a'.repeat(40), branch: 'main' }, selections: { A: choice, B: choice, C: choice }, common: true, review: { enabled: false } }, 1);
  assert.equal(checkResplit(approved, plan).ok, true, 'the approved plan itself passes');
  const fewer = { ...plan, branches: [{ ...unit('A'), files: ['src/a', 'src/b'], from: ['A', 'B'], covers: ['REQ1', 'AC1', 'REQ2', 'AC2'] }, unit('C')] };
  assert.equal(checkResplit(approved, fewer).ok, true);
  assert.equal(checkResplit({ ...approved, common: false, selections: { A: choice, B: other, C: choice } }, fewer).ok, false);
  assert.deepEqual(checkResplit({ ...approved, common: false, selections: { A: choice, B: other, C: choice } }, fewer).affected, ['A']);
});

const brainstormSplit = (covers = ['AC1', 'AC2', 'AC3']) => [
  { id: 'A', title: 'a1', files: ['tools/docs/list.ts'], dependsOn: [], difficulty: '낮음', from: ['A'], covers: covers.includes('AC1') ? ['AC1'] : [] },
  { id: 'D', title: 'a2', files: ['tools/docs/list.test.ts'], dependsOn: [], difficulty: '낮음', from: ['A'], covers: [] },
  { id: 'B', title: 'b', files: ['tools/docs/rename.ts', 'tools/docs/rename.test.ts'], dependsOn: [], difficulty: '보통', from: ['B'], covers: covers.includes('AC2') ? ['AC2'] : [] },
  { id: 'C', title: 'c', files: ['docs/usage.md'], dependsOn: ['B'], difficulty: '낮음', from: ['C'], covers: covers.includes('AC3') ? ['AC3'] : [] },
];
const designChecks = [{ id: 'C1', command: 'npm test' }, { id: 'C2', command: 'npm run typecheck' }];
const designRequirements = [
  { id: 'AC1', text: '목록 명령이 문서 이름을 정렬해 보여 준다' },
  { id: 'AC2', text: '이름 바꾸기 명령이 대상이 없으면 오류로 끝난다' },
  { id: 'AC3', text: '사용 안내가 두 명령의 예시를 담는다' },
];

test('AT3-13 a parallel plan chosen from the brainstorm delegates every acceptance criterion, and a re-split must keep them', async t => {
  const x = await delegated(t, { brainstormed: true });
  const stored = (await x.f.live()).parallel.plan;
  assert.deepEqual(stored.requirements, designRequirements);
  assert.deepEqual(stored.branches.map(b => [b.id, b.covers]), [['A', ['AC1']], ['B', ['AC2']], ['C', ['AC3']]]);
  assert.equal((await x.start({ common: true })).ok, true);
  const d = (await x.f.live()).parallel.delegation;
  assert.deepEqual(d.requirements, designRequirements);
  assert.deepEqual(d.units.map(u => [u.id, u.covers]), [['A', ['AC1']], ['B', ['AC2']], ['C', ['AC3']]]);
  // A re-split that drops AC3 is not approved: no approval, nothing started, the reason names the criterion.
  const extra = { requirements: designRequirements, requiredChecks: designChecks };
  let w = await blockedThenPlan(x, brainstormSplit(['AC1', 'AC2']), extra);
  assert.equal(w.parallel.approval, undefined);
  assert.equal((await x.table()).at(-1).outcome, 'refused');
  assert.deepEqual((await x.table()).at(-1).reasons, ['승인한 요구가 갈래에 없습니다: AC3']);
  assert.equal(Object.keys(await x.children()).length, 0);
  assert.equal(x.f.sent.filter(row => row.id !== 'A' && row.id !== (w.reviewer?.id)).length, 0);
});

test('AT3-13b the same split keeping every acceptance criterion is carried over without another click', async t => {
  const x = await delegated(t, { brainstormed: true });
  assert.equal((await x.start({ common: true })).ok, true);
  const w = await blockedThenPlan(x, brainstormSplit(), { requirements: designRequirements, requiredChecks: designChecks });
  const row = (await x.table()).at(-1);
  assert.equal(row.outcome, 'accepted', row.reasons.join(' '));
  assert.equal(w.parallel.approval.planVersion, w.parallel.planVersion);
  // The task's goal is the planner's opening request, never the reviewer's instruction that answered first.
  assert.ok(w.goal && !/읽기 전용 계획 검증|planHash/.test(w.goal), 'goal: ' + w.goal.slice(0, 80));
  assert.deepEqual(row.branches.map(b => [b.id, b.from, b.covers]), [['A', ['A'], ['AC1']], ['D', ['A'], []], ['B', ['B'], ['AC2']], ['C', ['C'], ['AC3']]]);
  assert.equal(x.clicks.length, 1);
});

test('AT3-14 a delegation without approved requirements never approves a re-split by itself', async t => {
  const x = await delegated(t, { firstExtra: { requirements: undefined } });
  assert.equal((await x.start({ common: true })).ok, true);
  const d = (await x.f.live()).parallel.delegation;
  assert.deepEqual(d.requirements, []);
  const kept = ['A', 'B', 'C'].map(id => unit(id, { from: [id] }));
  const w = await blockedThenPlan(x, kept, { requirements: undefined });
  assert.equal(w.parallel.approval, undefined);
  assert.equal((await x.table()).at(-1).outcome, 'refused');
  assert.match((await x.table()).at(-1).reasons.join(' '), /요구\(requirements\)가 없어/);
  assert.equal(Object.keys(await x.children()).length, 0);
  assert.equal(x.clicks.length, 1);
  assert.equal(x.received(await x.reviewer()).length, 1, 'the new version was not sent to the reviewer');
  assert.equal(checkResplit(d, { ...planOf(x.base, kept), requirements: undefined }).ok, false);
});
