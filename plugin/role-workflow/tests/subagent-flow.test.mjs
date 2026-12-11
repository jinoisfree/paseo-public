import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRepoProbe } from '../server/git.ts';
import { modeLabels } from '../shared/mode-request.ts';
import { fixture, block, choice } from './brainstorm-fixture.mjs';
import { answerMain, received } from './follow-up-fixture.mjs';

const branches = [
  { id: 'A', title: '화면', files: ['src/a'], dependsOn: [], difficulty: '보통' },
  { id: 'B', title: '서버', files: ['src/b.ts'], dependsOn: ['A'], difficulty: '단순' },
];
/** A contract 10 task in a real Git repository; parallel development chosen on the mode card. */
async function parallelTask(t, probe = createRepoProbe()) {
  const f = await fixture(t, { contract: 10, mode: 'undecided', probe });
  const repository = path.join(f.dir, 'repository');
  await mkdir(path.join(repository, 'src/a'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(repository, 'src/a/one.ts'), 'a\n');
  await writeFile(path.join(repository, 'src/b.ts'), 'b\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  (await f.live()).cwd = repository;
  f.agents.get('A').cwd = repository;
  const picked = await f.engine.selectMode(f.id, 'parallel');
  assert.equal(picked.ok, true, picked.detail);
  return { f, repository, git, head: git('rev-parse', 'HEAD') };
}
/** The planner's plan turn, answering whatever the flow has in flight for it. */
async function plannerPlan(f, extra) {
  const w = await f.live();
  if (w.pending?.role === 'plan') return answerMain(f, 'plan', 'plan', extra);
  return f.say('', 'plan', extra);
}
async function start(f, subagents) {
  const w = await f.live();
  return f.engine.selectExecutor(f.id, { ...choice, holdId: w.heldApproval.id, start: true, review: { enabled: false }, placement: 'wait', ...(subagents ? { subagents } : {}) });
}

test('AC1 parallel development is a federated task with the sub-agent marker, offered at the start and at the brainstorm end', async t => {
  const { f } = await parallelTask(t);
  const w = await f.live();
  assert.equal(w.contract, 10);
  assert.equal(w.mode, 'federated');
  assert.equal(w.subagents.enabled, true);
  assert.equal(w.execute, null, 'no second conversation per branch: only the usual executor follows');
  assert.ok(f.sent.some(row => row.id === 'A' && /진행 방식: 병렬개발/.test(row.prompt) && /branches/.test(row.prompt)));
  assert.deepEqual(modeLabels({ contract: 10 }), ['브레인스토밍', '일반개발', '연합개발', '병렬개발']);
  assert.deepEqual(modeLabels({ contract: 10, brainstorm: true }), ['일반개발', '연합개발', '병렬개발', '개발 안 함']);
  assert.equal((await f.engine.selectMode(f.id, 'federated')).ok, false, 'the mode is fixed once chosen');
});

test('AC2 a plan without valid branches goes back to the planner with the reason; a valid one is held with its branches', async t => {
  const { f } = await parallelTask(t);
  const before = received(f, 'A').length;
  await plannerPlan(f, {});
  let w = await f.live();
  assert.equal(w.heldApproval, null);
  assert.equal(w.pending?.role, 'plan');
  assert.match(w.pending.prompt, /병렬개발 갈래 계획 오류: 병렬개발 계획에 branches가 없습니다/);
  assert.equal(received(f, 'A').length, before + 1, 'the repair request reached the planner once');
  await plannerPlan(f, { branches: [...branches, { id: 'C', title: '중복', files: ['src/a/one.ts'], dependsOn: [], difficulty: '보통' }] });
  w = await f.live();
  assert.equal(w.heldApproval, null);
  assert.equal(w.status, 'needs_input', 'after the one repair the reason waits for the user');
  assert.match(w.detail, /담당 파일 중복/);
  // A later valid plan is held with its branches.
  await f.say('', 'plan', { branches, sharedFiles: ['package.json'] });
  w = await f.live();
  assert.ok(w.heldApproval);
  assert.deepEqual(w.subagents.plan.branches.map(b => b.id), ['A', 'B']);
  assert.deepEqual(w.subagents.plan.sharedFiles, ['package.json']);
  const view = (await f.engine.list()).workflows.find(row => row.id === f.id);
  assert.deepEqual(view.subagents.plan.branches.map(b => b.id), ['A', 'B']);
  assert.equal(view.retired, false);
});

test('AC3 the per-branch models are stored, defaulted to the executor, and travel with the executor instruction and the handoff record', async t => {
  const { f, head } = await parallelTask(t);
  const models = await f.port.models();
  f.port.models = async () => [...models, { id: 'quick', label: 'Quick', thinkingOptions: [] }];
  await f.say('', 'plan', { branches });
  assert.equal((await start(f, { Z: { model: 'builder', thinking: 'high' } })).ok, false, 'a branch the plan does not have is refused');
  assert.equal((await start(f, { B: { model: 'builder', thinking: '' } })).ok, false, 'unsupported effort is refused');
  const started = await start(f, { B: { model: 'quick', thinking: '' } });
  assert.equal(started.ok, true, started.detail);
  const w = await f.live();
  assert.deepEqual(w.subagents.choices, { A: { model: 'builder', thinking: 'high' }, B: { model: 'quick', thinking: '' } });
  assert.equal(w.subagents.evidence.baseline.head, head, 'the comparison includes the executor folder HEAD when the instruction left');
  const executor = w.execute.id;
  const [instruction] = received(f, executor);
  assert.match(instruction.prompt, /진행 방식: 병렬개발/);
  assert.match(instruction.prompt, /\[병렬개발 · 하위 에이전트 배정\]/);
  assert.match(instruction.prompt, /- A 화면: 모델 builder, 추론 high/);
  assert.match(instruction.prompt, /- B 서버: 모델 quick, 추론 기본 · 선행 A 완료 뒤/);
  assert.match(instruction.prompt, /spawn_agent\(model, reasoning_effort\)/);
  const handoff = JSON.parse(await readFile(path.join(path.dirname(f.file), 'handoffs', `${f.id}.json`), 'utf8').catch(async () => {
    // The handoff record lives beside the state file under the engine's own naming; find it by content.
    const { readdir } = await import('node:fs/promises');
    for (const name of await readdir(path.dirname(f.file), { recursive: true })) {
      if (!name.endsWith('.json') || name.endsWith('fixture.json')) continue;
      const text = await readFile(path.join(path.dirname(f.file), name), 'utf8').catch(() => '');
      if (text.includes('"subagents"') && text.includes(f.id)) return text;
    }
    throw new Error('no handoff record with subagents');
  }));
  assert.deepEqual(handoff.subagents.choices.B, { model: 'quick', thinking: '' });
  assert.equal(handoff.subagents.evidence.baseline, undefined);
});

test('AC5 a result that does not match the assignment goes back to the executor; a matching one reaches the planner', async t => {
  const { f, repository } = await parallelTask(t);
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  const executor = (await f.live()).execute.id;
  const plannerBefore = received(f, 'A').length;
  // 1. No report at all.
  await answerMain(f, 'execute', 'result', {});
  let w = await f.live();
  assert.equal(w.pending.role, 'execute');
  assert.match(w.pending.prompt, /하위 에이전트 대조 실패/);
  assert.match(w.pending.prompt, /subagentRuns가 없습니다/);
  assert.equal(w.subagents.repairs, 1);
  assert.equal(received(f, 'A').length, plannerBefore, 'the planner was not handed the mismatching result');
  assert.equal(received(f, executor).length, 2, 'the reasons reached the executor');
  // 2. A report whose real changes leave the owned files.
  await writeFile(path.join(repository, 'src/a/two.ts'), 'a2\n');
  await writeFile(path.join(repository, 'README.md'), 'outside\n');
  const runs = [
    { branch: 'A', provider: 'codex', model: 'builder', effort: 'high', files: ['src/a/two.ts'] },
    { branch: 'B', provider: 'codex', model: 'builder', effort: 'high', files: [] },
  ];
  await answerMain(f, 'execute', 'result', { subagentRuns: runs });
  w = await f.live();
  assert.equal(w.pending.role, 'execute');
  assert.match(w.pending.prompt, /실제 변경 파일 README\.md/);
  assert.equal(w.subagents.repairs, 2);
  // 3. The executor reverts the stray file and reports again: the result goes to the planner.
  await rm(path.join(repository, 'README.md'));
  await answerMain(f, 'execute', 'result', { subagentRuns: runs });
  w = await f.live();
  assert.equal(w.pending.role, 'plan', 'the matching result reaches the planner');
  assert.equal(w.subagents.issue, '');
  assert.equal(w.subagents.repairs, 0);
  assert.deepEqual(w.subagents.runs.map(run => run.branch), ['A', 'B']);
  assert.ok(received(f, 'A').length > plannerBefore);
});

const branchRun = (branch, files = []) => ({ branch, files, provider: 'codex', model: 'builder', effort: 'high' });

test('V-1 stores a single report for 201 actual Git files, including a 428-character path, across restart', async t => {
  const { f, repository } = await parallelTask(t);
  const long = `src/${'a'.repeat(140)}/${'b'.repeat(140)}/${'c'.repeat(140)}/x`;
  assert.equal(long.length, 428);
  const files = [long, ...Array.from({ length: 200 }, (_, index) => `src/a/new-${index}`)];
  await f.say('', 'plan', { branches: [{ ...branches[0], files: ['src'] }] });
  assert.equal((await start(f)).ok, true);
  await mkdir(path.dirname(path.join(repository, long)), { recursive: true });
  await Promise.all(files.map(file => writeFile(path.join(repository, file), 'new')));

  const incorrect = branchRun('A', [...files.slice(1), 'src/a/not-changed']);
  await answerMain(f, 'execute', 'result', { subagentRuns: [incorrect] });
  let stored = await f.state();
  assert.equal(stored.pending.role, 'execute');
  assert.ok(stored.subagents.issue.includes(`실제 변경 파일 ${long}이 보고에서 빠졌습니다`));
  assert.ok(stored.subagents.issue.includes('src/a/not-changed'));
  assert.deepEqual(stored.subagents.runs, [], 'old engines must see a valid, empty report');
  assert.deepEqual(stored.subagents.evidence.runs, [incorrect]);
  await f.restart();
  assert.deepEqual((await f.live()).subagents.evidence.runs, [incorrect]);

  const correct = branchRun('A', files);
  await answerMain(f, 'execute', 'result', { subagentRuns: [correct] });
  stored = await f.state();
  assert.equal(stored.pending.role, 'plan');
  assert.equal(stored.subagents.evidence.comparison, 'matched');
  assert.deepEqual(stored.subagents.evidence.runs, [correct]);
  assert.deepEqual(stored.subagents.runs, []);
  await f.restart();
  const view = (await f.engine.list()).workflows.find(row => row.id === f.id);
  assert.deepEqual(view.subagents.runs, [correct]);
});

test('parallel evidence survives correction and restart, and even an identical approved plan has a fresh baseline', async t => {
  const { f, repository } = await parallelTask(t);
  const userFile = path.join(repository, 'existing-user-change');
  const owned = 'src/a/ 한글\t파일\n.ts ';
  await writeFile(userFile, 'keep');
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  const first = structuredClone((await f.live()).subagents.evidence);
  await writeFile(path.join(repository, owned), 'owned');
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A', ['src/a/old.ts']), branchRun('B')] });
  assert.match((await f.live()).subagents.issue, /갈래 A/);
  await f.restart();
  assert.deepEqual((await f.live()).subagents.evidence, first);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A', [owned])] });
  let w = await f.live();
  assert.deepEqual(w.subagents.runs.map(run => run.branch).sort(), ['A', 'B']);
  assert.equal(w.subagents.evidence.comparison, 'matched');
  assert.match(w.pending.prompt, /측정 불가/);
  assert.equal(await readFile(userFile, 'utf8'), 'keep');

  await answerMain(f, 'plan', 'plan', { branches });
  w = await f.live();
  assert.equal(w.subagents.planHash, first.planHash);
  assert.notEqual(w.subagents.evidence.approvalId, first.approvalId);
  assert.notDeepEqual(w.subagents.evidence.baseline, first.baseline);
  assert.deepEqual(w.subagents.runs, []);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A'), branchRun('B')] });
  assert.equal((await f.live()).subagents.evidence.comparison, 'matched');

  await answerMain(f, 'plan', 'plan', { branches: [branches[0]] });
  w = await f.live();
  assert.deepEqual(Object.keys(w.subagents.choices), ['A']);
  assert.deepEqual(w.subagents.runs, []);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('B')] });
  assert.match((await f.live()).subagents.issue, /갈래 A/);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A')] });
  assert.equal((await f.live()).subagents.evidence.comparison, 'matched');
});

test('a lost exact baseline fails closed after a previous-build projection, and a legacy task retains its original comparison', async t => {
  const { f, head, repository } = await parallelTask(t);
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  const exact = JSON.parse(await readFile(f.file, 'utf8'));
  const rollback = structuredClone(exact);
  delete rollback.workflows[0].subagents.evidence;
  const probe = createRepoProbe();
  assert.equal(await probe.changedFiles(repository, rollback.workflows[0].subagents.base), null);
  await f.restart(rollback);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A'), branchRun('B')] });
  assert.match((await f.live()).subagents.issue, /Git 변경 확인 불가/);
  assert.equal((await f.live()).pending.role, 'execute');

  rollback.workflows[0].subagents.base = head;
  await f.restart(rollback);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A'), branchRun('B')] });
  const legacy = await f.live();
  assert.equal(legacy.pending.role, 'plan');
  assert.match(legacy.pending.prompt, /구형 기준/);
  assert.equal(legacy.subagents.evidence, undefined);
});

test('first-delivery failure and explicit resend keep the stored pre-send baseline', async t => {
  const { f, repository } = await parallelTask(t);
  const send = f.port.send;
  let attempts = 0;
  f.port.send = async (id, prompt, messageId) => {
    if (id !== 'A' && ++attempts === 1) throw new Error('fixture send failed before receipt');
    return send(id, prompt, messageId);
  };
  await f.say('', 'plan', { branches });
  await start(f);
  const before = await f.state();
  assert.equal(before.pending.stage, 'sending');
  const baseline = before.subagents.evidence.baseline;
  assert.ok(baseline);
  await writeFile(path.join(repository, 'src/a/one.ts'), 'after failed send');
  await f.restart();
  await f.engine.control(f.id, 'resend');
  const retry = await f.live();
  assert.equal(retry.pending.id, before.pending.id);
  assert.deepEqual(retry.subagents.evidence.baseline, baseline);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A'), branchRun('B')] });
  assert.match((await f.live()).subagents.issue, /src\/a\/one\.ts/);
});

test('a failed baseline capture remains unavailable on repair, without changing user files', async t => {
  const probe = createRepoProbe();
  let captures = 0;
  probe.captureSubagentBaseline = async () => { captures++; return null; };
  const { f, repository } = await parallelTask(t, probe);
  const userFile = path.join(repository, 'user-work');
  await writeFile(userFile, 'preserve');
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A'), branchRun('B')] });
  const w = await f.live();
  assert.equal(w.pending.role, 'execute');
  assert.equal(w.subagents.evidence.baseline, null);
  assert.equal(w.subagents.evidence.comparison, 'unavailable');
  assert.match(w.subagents.issue, /Git 변경 확인 불가/);
  assert.equal(captures, 1);
  assert.equal(await readFile(userFile, 'utf8'), 'preserve');
});

test('AC5 after three returns the task stops for the user instead of looping', async t => {
  const { f } = await parallelTask(t);
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  for (let i = 1; i <= 3; i++) {
    await answerMain(f, 'execute', 'result', {});
    assert.equal((await f.live()).pending?.role, 'execute', `return ${i}`);
  }
  await answerMain(f, 'execute', 'result', {});
  let w = await f.live();
  assert.equal(w.status, 'needs_input');
  assert.match(w.detail, /3회 되돌린 뒤에도/);
  // The user's resume starts a fresh set of returns and sends the same reasons to the executor, not to the planner.
  assert.equal(w.asker, null, 'the stop is not a question anybody must answer');
  // eb4e5c1 recorded the same stop as the planner's question; such a stored task resumes plainly too.
  w.asker = 'plan';
  const executor = w.execute.id, plannerBefore = received(f, 'A').length, executorBefore = received(f, executor).length;
  await f.engine.control(f.id, 'resume');
  await f.settle();
  w = await f.live();
  assert.equal(w.subagents.repairs, 0);
  assert.equal(w.pending?.role, 'execute');
  assert.match(w.pending.prompt, /하위 에이전트 대조 실패/);
  assert.match(w.pending.prompt, /금지 대상이 아니라 의무다/);
  assert.equal(received(f, executor).length, executorBefore + 1, 'the reasons reached the executor once more');
  assert.equal(received(f, 'A').length, plannerBefore, 'the planner was not asked to continue');
  // A matching report after the resume reaches the planner.
  await answerMain(f, 'execute', 'result', { subagentRuns: branches.map(b => ({ branch: b.id, provider: 'codex', model: 'builder', effort: 'high', files: [] })) });
  assert.equal((await f.live()).pending?.role, 'plan');
});

// REQ-E14C-05.AC-01 (T05-1): the stop explains how an approved change outside every branch is resolved; the rule stays.
const SHARED_FILES_ADVICE = '그 변경이 승인된 것이면 계획 담당에게 그 파일을 sharedFiles에 넣은 새 계획을 요청하세요(새 계획이 승인되면 기준을 다시 잡습니다).';
test('T05-1 a stop with a file outside every branch tells how to add it to sharedFiles; other stops keep their text', async t => {
  const { f, repository } = await parallelTask(t);
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  await writeFile(path.join(repository, 'README.md'), 'outside\n');
  for (let i = 1; i <= 4; i++) await answerMain(f, 'execute', 'result', { subagentRuns: [branchRun('A'), branchRun('B')] });
  const w = await f.live();
  assert.deepEqual([w.status, w.asker], ['needs_input', null]);
  assert.match(w.detail, /3회 되돌린 뒤에도 배정과 맞지 않습니다\. 확인 후 재개하세요\./);
  assert.ok(w.detail.includes(SHARED_FILES_ADVICE), w.detail);
  assert.match(w.detail, /실제 변경 파일 README\.md이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다/);
  // The check itself is unchanged: the stray file is still a reason and the return count is still three.
  assert.equal(w.subagents.repairs, 4);
  assert.equal(w.pending, null);
});
test('T05-1 a stop without a file outside every branch has the same text as before', async t => {
  const { f } = await parallelTask(t);
  await f.say('', 'plan', { branches });
  assert.equal((await start(f)).ok, true);
  for (let i = 1; i <= 4; i++) await answerMain(f, 'execute', 'result', {});
  const w = await f.live();
  assert.equal(w.status, 'needs_input');
  assert.equal(w.detail, `하위 에이전트 실행 기록이 3회 되돌린 뒤에도 배정과 맞지 않습니다. 확인 후 재개하세요.\n${w.subagents.issue}`);
  assert.ok(!w.detail.includes('sharedFiles에 넣은 새 계획'));
});

for (const [contract, runtimeVersion] of [[8, 2], [9, 3]]) test(`AC8 a retired contract ${contract} parallel task loads read-only: nothing runs, nothing is offered, its files stay byte for byte`, async t => {
  const f = await fixture(t, { contract: 10, mode: 'federated' });
  const snapshot = JSON.parse(await readFile(f.file, 'utf8'));
  const id = 'retired-family';
  const guard = role => ({ ...snapshot.workflows[0].plan, id: `rollback-guard:${id}:${role}` });
  const retired = { ...structuredClone(snapshot.workflows[0]), id, number: 77, contract, title: '예전 병렬', plan: guard('plan'), execute: null,
    status: 'needs_input', pending: null, inbox: null, detail: '병렬개발 작업은 새 버전에서만 이어집니다', notifiedStatus: 'needs_input' };
  // A projected parent written by the retired build carries no runtime projection of its own.
  delete retired.planReviewRuntime;
  snapshot.workflows.push(retired);
  const vault = path.join(path.dirname(f.file), `parallel-v${runtimeVersion}`);
  await mkdir(vault, { recursive: true });
  const familyFile = path.join(vault, `${id}.json`);
  const familyBytes = JSON.stringify({ parent: { id, parallel: { enabled: true, runtimeVersion } }, children: [{ id: 'child', parentId: id, status: 'active', pending: { stage: 'sending' } }] });
  await writeFile(familyFile, familyBytes);
  await f.restart(snapshot);
  const view = (await f.engine.list()).workflows.find(row => row.id === id);
  assert.equal(view.retired, true);
  assert.deepEqual(view.startWait, ['지원이 끝난 예전 병렬개발 작업입니다']);
  const sentBefore = f.sent.length;
  await f.engine.tick();
  await f.settle();
  assert.equal(f.sent.length, sentBefore, 'the retired task sends nothing');
  assert.equal((await f.engine.selectMode(id, 'parallel')).ok, false);
  assert.equal((await f.engine.selectExecutor(id, { ...choice, start: true })).ok, false);
  await assert.rejects(f.engine.control(id, 'resume'), /지원이 끝난 예전 병렬개발/);
  // Another task's save writes the retired record back unchanged and never touches the family file.
  await f.engine.configure({ ...await f.engine.settings(), maxCycles: 7 });
  const stored = JSON.parse(await readFile(f.file, 'utf8')).workflows.find(row => row.id === id);
  assert.equal(stored.plan.id, `rollback-guard:${id}:plan`);
  assert.equal(stored.detail, retired.detail);
  assert.equal(stored.status, 'needs_input');
  assert.equal(await readFile(familyFile, 'utf8'), familyBytes);
});

test('a plan block may carry branches and sub-agent runs without breaking an ordinary federated task', async t => {
  const f = await fixture(t, { contract: 10, mode: 'federated' });
  await f.say('', 'plan', { branches });
  const w = await f.live();
  assert.ok(w.heldApproval, 'an ordinary federated plan is held as before');
  assert.equal(w.subagents ?? null, null, 'branches in an ordinary task do not turn it into parallel development');
  assert.match(block('result', { subagentRuns: [] }), /subagentRuns/);
});

// REQ-69E0-04: the card sends its whole branch selection; a branch it leaves out runs like the executor.
async function reserve(f, subagents) {
  return f.engine.selectExecutor(f.id, { ...choice, start: true, review: { enabled: false }, placement: 'wait', ...(subagents ? { subagents } : {}) });
}
const pickA = { model: 'builder', thinking: 'high' }, pickB = { model: 'builder', thinking: '' };
test('REQ-04.AC-01-T1: a sent branch selection replaces the stored one instead of merging', async t => {
  const { f } = await parallelTask(t);
  assert.equal((await reserve(f, { A: pickA, B: pickB })).ok, true);
  assert.deepEqual((await f.live()).subagents.choices, { A: pickA, B: pickB });
  const again = await reserve(f, { A: pickA });
  assert.equal(again.ok, true, again.detail);
  assert.deepEqual((await f.live()).subagents.choices, { A: pickA });
  assert.equal((await reserve(f, {})).ok, true);
  assert.deepEqual((await f.live()).subagents.choices, {});
});

test('REQ-04.AC-02-T1: a start without a branch selection keeps the stored one', async t => {
  const { f } = await parallelTask(t);
  assert.equal((await reserve(f, { A: pickA, B: pickB })).ok, true);
  const again = await reserve(f);
  assert.equal(again.ok, true, again.detail);
  assert.deepEqual((await f.live()).subagents.choices, { A: pickA, B: pickB });
});
