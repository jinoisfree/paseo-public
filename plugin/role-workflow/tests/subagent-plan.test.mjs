import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  subagentPlanProblem, subagentRunProblems, subagentAssignment, subagentReturn, claudeAlias, defaultChoices, missingChoices, within,
} from '../shared/subagent-plan.ts';
import { automationBlock } from '../server/protocol.ts';

const branch = (id, files, dependsOn = []) => ({ id, title: `${id} 작업`, files, dependsOn, difficulty: '보통' });
const plan = (branches, sharedFiles) => {
  const checked = subagentPlanProblem({ branches, sharedFiles });
  assert.ok('plan' in checked, JSON.stringify(checked));
  return checked.plan;
};

// AC2: one function judges the branches of a parallel plan.
test('AC2 a plan with 1-6 branches, disjoint files and at most one predecessor is accepted', () => {
  const p = plan([branch('A', ['src/a.ts']), branch('B', ['src/b']), branch('C', ['docs/c.md'], ['A'])], ['package.json']);
  assert.deepEqual(p.branches.map(b => b.id), ['A', 'B', 'C']);
  assert.deepEqual(p.sharedFiles, ['package.json']);
  // dependsOn may be omitted and defaults to none.
  const q = subagentPlanProblem({ branches: [{ id: 'A', title: 'a', files: ['a'], difficulty: '단순' }, { id: 'B', title: 'b', files: ['b'], difficulty: '단순' }] });
  assert.ok('plan' in q);
  assert.deepEqual(q.plan.branches[0].dependsOn, []);
});

test('AC2 a missing or invalid branch list is refused with a reason that names the problem', () => {
  const cases = [
    [{}, /branches가 없습니다/],
    [{ branches: [] }, /branches/],
    [{ branches: Array.from({ length: 7 }, (_, i) => branch(String.fromCharCode(65 + i), [`f${i}`])) }, /branches/],
    [{ branches: [branch('A', ['src']), branch('B', ['src/b.ts'])] }, /담당 파일 중복: B의 src\/b\.ts와 A의 src/],
    [{ branches: [branch('A', ['a.ts']), branch('B', ['a.ts'])] }, /담당 파일 중복/],
    [{ branches: [branch('A', ['a.ts']), branch('B', ['b.ts'])], sharedFiles: ['b.ts'] }, /담당 파일 중복: B의 b\.ts와 sharedFiles/],
    [{ branches: [branch('A', ['a'], ['B']), branch('B', ['b'], ['A'])] }, /선행 갈래 오류/],
    [{ branches: [branch('A', ['a'], ['Z']), branch('B', ['b'])] }, /선행 갈래 오류: A → Z/],
    [{ branches: [branch('A', ['a'], ['B', 'C']), branch('B', ['b']), branch('C', ['c'])] }, /dependsOn/],
    [{ branches: [branch('a', ['a']), branch('B', ['b'])] }, /id/],
    [{ branches: [branch('A', ['../a']), branch('B', ['b'])] }, /상대 경로/],
    [{ branches: [branch('A', ['/abs/a']), branch('B', ['b'])] }, /상대 경로/],
    [{ branches: [branch('A', ['a']), branch('A', ['b'])] }, /갈래 ID가 중복/],
  ];
  for (const [block, reason] of cases) {
    const checked = subagentPlanProblem(block);
    assert.ok('problem' in checked, `refused: ${JSON.stringify(block)}`);
    assert.match(checked.problem, reason);
  }
});

test('within treats a directory entry as owning everything below it, never a sibling prefix', () => {
  assert.equal(within('src', 'src/a.ts'), true);
  assert.equal(within('src/', 'src/a/b.ts'), true);
  assert.equal(within('src', 'src'), true);
  assert.equal(within('src', 'srcx/a.ts'), false);
});

// AC5: the host's comparison of the executor's report with the plan, the user's choices and the real changes.
const p2 = () => plan([branch('A', ['src/a']), branch('B', ['src/b.ts'])], ['index.ts']);
const choices = { A: { model: 'gpt-5.6-luna', thinking: 'low' }, B: { model: 'gpt-6.2-sol', thinking: 'high' } };
const runs = [
  { branch: 'A', provider: 'codex', model: 'gpt-5.6-luna', effort: 'low', files: ['src/a/x.ts'] },
  { branch: 'B', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', files: ['src/b.ts'] },
];
test('AC5 a report that matches the plan, the choices and the changed files has no problems', () => {
  assert.deepEqual(subagentRunProblems({ plan: p2(), choices, provider: 'codex', runs, changed: ['src/a/x.ts', 'src/b.ts', 'index.ts', 'docs/changes/t/impl-report.md'], allowed: ['docs/changes/t'] }), []);
});

test('AC5 every mismatch is named so the executor can act on it', () => {
  const base = { plan: p2(), choices, provider: 'codex', changed: [] };
  assert.match(subagentRunProblems({ ...base, runs: undefined })[0], /subagentRuns가 없습니다/);
  assert.match(subagentRunProblems({ ...base, runs: [{ branch: 'A' }] })[0], /형식 오류/);
  const cases = [
    [[runs[0]], /갈래 B를 하위 에이전트로 실행한 기록이 없습니다/],
    [[runs[0], { ...runs[1], provider: 'claude' }], /제품\(claude\)이 구현 담당 제품\(codex\)과 다릅니다/],
    [[runs[0], { ...runs[1], model: 'gpt-5.6-luna' }], /모델\(gpt-5\.6-luna\)이 사용자가 고른 gpt-6\.2-sol과 다릅니다/],
    [[runs[0], { ...runs[1], effort: 'low' }], /추론\(low\)이 사용자가 고른 high과 다릅니다/],
    [[runs[0], { ...runs[1], files: ['src/a/x.ts'] }], /담당 밖 파일 src\/a\/x\.ts/],
    [[...runs, { ...runs[0], branch: 'Z' }], /계획에 없는 갈래 Z/],
  ];
  for (const [reported, reason] of cases)
    assert.ok(subagentRunProblems({ ...base, runs: reported }).some(problem => reason.test(problem)), String(reason));
  assert.match(subagentRunProblems({ ...base, runs, changed: ['README.md'] })[0], /실제 변경 파일 README\.md/);
});

test('AC5 a Claude report may name the Agent tool family alias of the chosen full model ID', () => {
  const claude = { A: { model: 'claude-sonnet-5-5', thinking: 'medium' }, B: { model: 'claude-opus-5-5', thinking: '' } };
  const reported = [
    { branch: 'A', provider: 'claude', model: 'sonnet', effort: 'medium', files: [] },
    { branch: 'B', provider: 'claude', model: 'claude-opus-5-5', effort: 'max', files: [] },
  ];
  // An empty chosen thinking means "the model's default", so any reported effort is accepted.
  assert.deepEqual(subagentRunProblems({ plan: p2(), choices: claude, provider: 'claude', runs: reported, changed: [] }), []);
  const wrong = [{ ...reported[0], model: 'haiku' }, reported[1]];
  assert.match(subagentRunProblems({ plan: p2(), choices: claude, provider: 'claude', runs: wrong, changed: [] })[0], /모델\(haiku\)/);
  // A Codex model never matches by family.
  assert.match(subagentRunProblems({ plan: p2(), choices, provider: 'codex', runs: [{ ...runs[0], model: 'gpt-5.6' }, runs[1]], changed: [] })[0], /모델/);
});

test('AC3 the assignment names every branch, its model and reasoning, the Claude alias and the reporting duty', () => {
  const text = subagentAssignment(p2(), { A: { model: 'claude-opus-5-5', thinking: 'high' } }, 'claude');
  assert.match(text, /\[병렬개발 · 하위 에이전트 배정\]/);
  assert.match(text, /Agent 도구/);
  assert.match(text, /- A A 작업: 모델 claude-opus-5-5 \(Agent model: opus\), 추론 high/);
  assert.match(text, /- B B 작업: 모델 구현 담당과 같은 모델, 추론 기본/);
  assert.match(text, /담당 파일: src\/b\.ts/);
  assert.match(text, /공유 파일: index\.ts/);
  assert.match(text, /subagentRuns/);
  assert.match(text, /직접 구현으로 대신하지 않는다/);
  assert.match(subagentAssignment(p2(), choices, 'codex'), /spawn_agent\(model, reasoning_effort\)/);
});

test('AC3 defaults follow the executor and every branch must end up with a model', () => {
  const p = p2();
  assert.deepEqual(defaultChoices(p, { model: 'm', thinking: 't' }), { A: { model: 'm', thinking: 't' }, B: { model: 'm', thinking: 't' } });
  assert.deepEqual(missingChoices(p, { A: { model: 'm', thinking: '' } }), ['B']);
  assert.deepEqual(missingChoices(null, {}), []);
  assert.equal(claudeAlias('claude-fable-5-2'), 'fable');
  assert.equal(claudeAlias('gpt-6.2-sol'), null);
});

test('the ban on running other agents names only the other host-managed conversations; branch sub-agents are a duty', () => {
  // Contracts before 8 keep their exact bytes; they have no parallel development.
  assert.match(automationBlock(true, 7), /너는 다른 에이전트를 직접 실행하거나 메시지를 보내지 않는다/);
  for (const contract of [8, 10]) {
    const block = automationBlock(true, contract);
    assert.doesNotMatch(block, /너는 다른 에이전트를 직접 실행하거나 메시지를 보내지 않는다/);
    assert.match(block, /호스트가 관리하는 다른 담당 대화\(계획·구현·검증 담당\)를 직접 실행하거나/);
    assert.match(block, /갈래용 하위 에이전트는 이 금지에 해당하지 않으며 구현 담당의 의무다/);
  }
  const p = plan([branch('A', ['a']), branch('B', ['b'])]);
  assert.match(subagentAssignment(p, {}, 'codex'), /금지에 해당하지 않는다/);
  const back = subagentReturn(['갈래 A를 하위 에이전트로 실행한 기록이 없습니다.']);
  assert.match(back, /- 갈래 A를 하위 에이전트로 실행한 기록이 없습니다\./);
  assert.match(back, /금지 대상이 아니라 의무다/);
});

test('parallel development aims at time: one branch is allowed rather than a forced split, and free branches start together', () => {
  // Work that cannot be split without overlap stays one branch instead of being cut to fill a count.
  const one = subagentPlanProblem({ branches: [branch('A', ['src'])] });
  assert.ok('plan' in one);
  const text = subagentAssignment(plan([branch('A', ['a']), branch('B', ['b']), branch('C', ['c'], ['A'])]), {}, 'claude');
  assert.match(text, /선행 갈래가 없는 갈래들은 하위 에이전트를 한꺼번에 띄워 동시에 진행한다/);
  assert.match(text, /하나씩 차례로 실행하지 않는다/);
  for (const contract of [8, 10]) {
    const block = automationBlock(true, contract);
    assert.match(block, /겹치지 않는 부분을 하위 에이전트가 동시에 개발해 전체 걸리는 시간을 줄이는 것이다/);
    assert.match(block, /나눈 탓에 겹치는 수정·통합·검토가 늘어 오히려 오래 걸리면 목적에 어긋나므로 나누지 않는다/);
    assert.match(block, /얽힌 작업은 한 갈래로 묶는다/);
    assert.match(block, /갈래는 1~6개/);
  }
  assert.doesNotMatch(automationBlock(true, 7), /하위 에이전트가 동시에 개발/);
});
