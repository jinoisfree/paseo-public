import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  subagentPlanProblem, subagentRunProblems, subagentAssignment, subagentReturn, claudeAlias, defaultChoices, within,
  replaceSubagentRuns, subagentRunReportSchema, subagentStateSchema,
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

test('new plans reject NUL in either path list while existing state remains readable', () => {
  const owned = { branches: [branch('A', ['src/a\0b'])], sharedFiles: [] };
  const shared = { branches: [branch('A', ['src'])], sharedFiles: ['a\0b'] };
  for (const max of [undefined, null, 3]) {
    assert.match(subagentPlanProblem(owned, max).problem, /branches\.0\.files\.0.*NUL/);
    assert.match(subagentPlanProblem(shared, max).problem, /sharedFiles\.0.*NUL/);
    const valid = { branches: [branch('A', ['src/ 한글\t\n '])], sharedFiles: [' index.ts '] };
    assert.deepEqual(subagentPlanProblem(valid, max).plan, valid);
  }
  for (const plan of [owned, shared])
    assert.deepEqual(subagentStateSchema.parse({ enabled: true, plan }).plan, plan);
});

test('new plans enforce the contract branch limit and the contract 12 storage bound', () => {
  const block = length => ({ branches: Array.from({ length }, (_, i) => branch('A' + i, ['f' + i])) });
  assert.equal(subagentPlanProblem(block(6)).plan.branches.length, 6);
  assert.match(subagentPlanProblem(block(7)).problem, /branches/);
  for (const count of [7, 60])
    assert.equal(subagentPlanProblem(block(count), null).plan.branches.length, count);
  assert.match(subagentPlanProblem(block(61), null).problem, /branches/);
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

test('approval-scoped comparison names omitted changes and report paths without a final change', () => {
  const input = { plan: p2(), choices, provider: 'codex', runs, changed: ['src/a/y.ts', 'src/b.ts', 'outside.ts'] };
  assert.deepEqual(subagentRunProblems({ ...input, exact: true }), [
    '갈래 A가 보고한 src/a/x.ts의 최종 변경이 없습니다. files를 정정하세요.',
    '갈래 A의 실제 변경 파일 src/a/y.ts이 보고에서 빠졌습니다.',
    '실제 변경 파일 outside.ts이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다. 변경 원인과 소유 범위를 확인하세요.',
  ]);
  assert.equal(subagentRunProblems(input).length, 1);
  assert.deepEqual(subagentRunProblems({ ...input, exact: true, changed: null }), []);
  assert.match(subagentRunProblems({ ...input, exact: true, runs: [runs[1]] }).join('\n'), /갈래 A의 실제 변경 파일 src\/a\/y\.ts/);
});

test('approval-scoped reports must leave effort empty when the approved model has no reasoning options', () => {
  const reported = { ...runs[0], files: [] };
  const input = { plan: plan([branch('A', ['src/a'])]), choices: { A: { model: reported.model, thinking: '' } },
    provider: 'codex', runs: [reported], changed: [] };
  assert.deepEqual(subagentRunProblems(input), []);
  assert.match(subagentRunProblems({ ...input, exact: true })[0], /갈래 A의 추론\(low\).*추론 없음/);
  assert.deepEqual(subagentRunProblems({ ...input, exact: true, runs: [{ ...reported, effort: '' }] }), []);
});

test('comparison preserves path whitespace, control characters, Korean names, and both sides of a move', () => {
  const files = ['src/a/ 한글.ts ', 'src/a/이동\t전\n.ts', 'src/a/이동\t후\n.ts'];
  const reported = [{ ...runs[0], files }, runs[1]];
  const input = { plan: p2(), choices, provider: 'codex', runs: subagentRunReportSchema.parse(reported), exact: true };
  assert.deepEqual(input.runs, reported);
  assert.deepEqual(subagentRunProblems({ ...input, changed: [...files, 'src/b.ts'] }), []);
  const [overReport, omission] = subagentRunProblems({ ...input, changed: [files[0], `${files[1]} `, files[2], 'src/b.ts'] });
  assert.ok(overReport.includes(JSON.stringify(files[1])));
  assert.ok(omission.includes(JSON.stringify(`${files[1]} `)));
  assert.equal(overReport.includes('\n'), false);
});

test('an approved directory accepts a full Git path longer than the plan input allows', () => {
  const file = ['src', 'a'.repeat(140), 'b'.repeat(140), 'c'.repeat(140), 'x'].join('/');
  const extra = `${file.slice(0, -1)}y`;
  assert.equal(file.length, 428);
  assert.match(subagentPlanProblem({ branches: [branch('A', [file])] }).problem, /branches\.0\.files\.0/);
  assert.match(subagentPlanProblem({ branches: [branch('A', ['docs'])], sharedFiles: [file] }).problem, /sharedFiles\.0/);
  const input = { plan: plan([branch('A', ['src'])]), choices, provider: 'codex', exact: true, changed: [file] };
  const report = files => subagentRunProblems({ ...input, runs: [{ ...runs[0], files }] });
  assert.deepEqual(report([file]), []);
  assert.deepEqual(report([]), [`갈래 A의 실제 변경 파일 ${file}이 보고에서 빠졌습니다.`]);
  assert.deepEqual(report([file, extra]), [`갈래 A가 보고한 ${extra}의 최종 변경이 없습니다. files를 정정하세요.`]);
  assert.match(subagentRunProblems({ ...input, exact: false, runs: [{ ...runs[0], files: [file] }] })[0], /형식 오류/);
});

test('a single sub-agent run accepts 201 changed files and detects a missing or extra file', () => {
  const files = Array.from({ length: 201 }, (_, i) => `src/f${i}`);
  const input = { plan: plan([branch('A', ['src'])]), choices, provider: 'codex', exact: true, changed: files };
  const report = files => subagentRunProblems({ ...input, runs: [{ ...runs[0], files }] });
  assert.deepEqual(report(files), []);
  assert.deepEqual(report(files.slice(0, -1)), ['갈래 A의 실제 변경 파일 src/f200이 보고에서 빠졌습니다.']);
  assert.deepEqual(report([...files, 'src/f201']), ['갈래 A가 보고한 src/f201의 최종 변경이 없습니다. files를 정정하세요.']);
  assert.match(subagentRunProblems({ ...input, exact: false, runs: [{ ...runs[0], files }] })[0], /형식 오류/);
});

test('exact reports preserve literal POSIX Git paths and reject unsafe path components', () => {
  const file = 'src/a/x\\y.ts';
  const reported = [{ ...runs[0], files: [file] }];
  const input = { plan: plan([branch('A', ['src/a'])]), choices, provider: 'codex', exact: true, changed: [file] };
  assert.deepEqual(subagentRunReportSchema.parse(reported), reported);
  assert.deepEqual(subagentRunProblems({ ...input, runs: reported }), []);
  assert.equal(subagentRunProblems({ ...input, changed: ['src/a/x/y.ts'], runs: reported }).length, 2);
  assert.match(subagentRunProblems({ ...input, exact: false, runs: reported })[0], /형식 오류/);
  assert.match(subagentPlanProblem({ branches: [branch('A', [file])] }).problem, /상대 경로/);
  for (const file of ['', '/src/a/x.ts', 'src/a//x.ts', 'src/a/./x.ts', 'src/a/../x.ts', 'src/a/x.ts/', 'src/a/x\0y.ts']) {
    const problems = subagentRunProblems({ ...input, runs: [{ ...runs[0], files: [file] }] });
    assert.match(problems[0], /형식 오류/, JSON.stringify(file));
  }
});

test('single-run reports support the entire Git path collection range', () => {
  const files = Array.from({ length: 400 }, (_, i) => `src/f${i}`);
  assert.equal(subagentRunReportSchema.safeParse([{ ...runs[0], files }]).success, true);
  assert.equal(subagentRunReportSchema.safeParse([{ ...runs[0], files: [...files, 'src/f400'] }]).success, false);
});

test('an empty branch report and the parent’s permitted paths need no reported files', () => {
  const input = { plan: plan([branch('A', ['docs']), branch('B', ['src/b.ts'])], ['index.ts']), choices, provider: 'codex', exact: true,
    runs: [{ ...runs[0], files: [] }, runs[1]], changed: ['index.ts', 'docs/changes/t/impl-report.md', 'src/b.ts'], allowed: ['docs/changes/t'] };
  assert.deepEqual(subagentRunProblems(input), []);
  assert.match(subagentRunProblems({ ...input, changed: [...input.changed, 'docs/changes/other/verdict.md'] })[0], /갈래 A의 실제 변경 파일 docs\/changes\/other\/verdict\.md/);
  assert.match(subagentRunProblems({ ...input, runs: [{ ...runs[0], files: ['index.ts'] }, runs[1]] })[0], /담당 밖 파일 index\.ts/);
});

test('a correction replaces all records for the resubmitted branch and preserves other branches', () => {
  const first = [runs[0], { ...runs[0], files: ['src/a/z.ts'] }, runs[1]];
  const corrected = [{ ...runs[0], files: ['src/a/y.ts'] }, { ...runs[0], files: [] }];
  const current = replaceSubagentRuns(first, corrected);
  assert.deepEqual(current, [runs[1], ...corrected]);
  assert.deepEqual(replaceSubagentRuns(current, corrected), current);
  assert.deepEqual(subagentRunProblems({ plan: p2(), choices, provider: 'codex', runs: current, exact: true, changed: ['src/a/y.ts', 'src/b.ts'] }), []);
});

test('state preserves the approval identity, original paths, and distinct Git capture states', () => {
  const stored = { enabled: true, plan: p2(), planHash: 'plan-hash', choices, base: 'legacy-head',
    runs: [{ ...runs[0], files: ['src/a/ 한글\t\n.ts '] }] };
  const roundTrip = value => subagentStateSchema.parse(JSON.parse(JSON.stringify(value)));
  assert.equal(roundTrip(stored).evidence, undefined);
  const evidence = { approvalId: 'approved-plan-1', planHash: stored.planHash, documentFolder: 'docs/changes/t' };
  const snapshots = [undefined, null, { paths: ['src/a/ 한글\t\n.ts '] }];
  for (const baseline of snapshots) {
    const state = roundTrip({ ...stored, evidence: { ...evidence, baseline } });
    assert.deepEqual(state.evidence, baseline === undefined ? evidence : { ...evidence, baseline });
    assert.deepEqual(state.runs, stored.runs);
    assert.deepEqual(state.choices, choices);
  }
  assert.equal(roundTrip({ ...stored, evidence: { ...evidence, approvalId: 'approved-plan-2' } }).evidence.approvalId, 'approved-plan-2');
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

test('AC3 defaults follow the executor and Claude aliases resolve', () => {
  const p = p2();
  assert.deepEqual(defaultChoices(p, { model: 'm', thinking: 't' }), { A: { model: 'm', thinking: 't' }, B: { model: 'm', thinking: 't' } });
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
