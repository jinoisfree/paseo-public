import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRepoProbe } from '../server/git.ts';
import { fixture, choice, block } from './brainstorm-fixture.mjs';

export { choice, block };
const CHECKS = [{ id: 'unit', command: 'npm test' }];
/**
 * A contract 9 parallel parent already started without verification: branches A and B are independent, C follows B
 * (or the shape the test passes). Nothing is automated except what the engine itself does; the tests play the models by
 * ending turns and by changing what the fake port reports.
 */
export async function recovering(t, { shape = { A: [], B: [], C: ['B'] }, settings = {}, requirements = true, contract = 9 } = {}) {
  const f = await fixture(t, { contract, mode: 'undecided', probe: createRepoProbe() });
  await f.engine.configure({ ...(await f.engine.settings()), autoResumeTransient: true, ...settings });
  const repository = path.join(f.dir, 'repository');
  await mkdir(repository);
  const git = (cwd, args, env = {}) => execFileSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repository, ['init', '-b', 'main']);
  git(repository, ['config', 'user.name', 'Fixture']);
  git(repository, ['config', 'user.email', 'fixture@example.invalid']);
  git(repository, ['commit', '--allow-empty', '-m', 'base']);
  (await f.live()).cwd = repository;
  f.agents.get('A').cwd = repository;
  const create = f.port.create;
  f.port.create = async (w, role, member) => { const space = await create(w, role, member); f.agents.get(member.id).cwd = w.cwd; return space; };
  const branches = Object.entries(shape).map(([id, dependsOn]) => ({ id, title: id, files: [id.toLowerCase() + '.txt'], dependsOn, difficulty: '보통',
    ...(requirements ? { covers: ['AC' + id] } : {}) }));
  await f.say('병렬개발', 'plan', {
    requiredBaseCommit: git(repository, ['rev-parse', 'HEAD']), branches, recommendedBranches: branches.length, requiredChecks: CHECKS,
    ...(requirements ? { requirements: branches.map(b => ({ id: 'AC' + b.id, text: b.id + ' 완료' })) } : {}),
  });
  const parent = await f.live();
  const start = {
    id: f.id, holdId: parent.heldApproval.id, requiredBaseCommit: parent.parallel.plan.requiredBaseCommit, candidate: parent.parallel.displayCandidate,
    planVersion: parent.parallel.planVersion, count: branches.length, selections: Object.fromEntries(branches.map(b => [b.id, choice])), common: true, start: true,
    review: { enabled: false },
  };
  const started = await f.engine.selectParallel(start);
  if (!started.ok) throw new Error(started.detail);
  const children = async () => Object.fromEntries((await f.engine.db()).workflows.filter(w => w.parentId === parent.id).map(w => [w.branchId, w]));
  let seq = 0;
  async function finish(agent, status, extra = {}) {
    const w = (await f.engine.db()).workflows.find(w => w.plan?.id === agent || w.execute?.id === agent || w.reviewer?.id === agent);
    const key = 'response-' + ++seq, text = block(status, extra), receipt = w.pending?.id;
    f.agents.get(agent).status = 'idle';
    f.histories.set(agent, { text, key, failed: null, messageIds: receipt ? [receipt] : [] });
    await f.engine.ended(agent, key, text, null, '', false, '', false, receipt ? [receipt] : []);
    await f.settle();
  }
  /** The conversation ends its turn with a failure; the engine reads it on its next look. */
  async function fail(agent, failure, code) {
    const w = (await f.engine.db()).workflows.find(w => w.execute?.id === agent);
    const key = 'failure-' + ++seq, receipt = w.pending?.id;
    f.agents.get(agent).status = 'error';
    f.histories.set(agent, { key, text: '', failed: failure, ...(code ? { failureCode: code } : {}), messageIds: receipt ? [receipt] : [], turnId: key, messageTurns: receipt ? { [receipt]: key } : {} });
    await f.engine.tick();
    await f.settle();
  }
  /** What the engine would count as a delivered first instruction or later message, per conversation. */
  const received = id => f.sent.filter(row => row.id === id);
  /** A real commit in the branch worktree, then the branch's result and the parent's acceptance. */
  async function accept(id) {
    const child = (await children())[id];
    await writeFile(path.join(child.worktree.path, id.toLowerCase() + '.txt'), id);
    git(child.worktree.path, ['add', '.']);
    git(child.worktree.path, ['commit', '-m', id], child.execute.env);
    await finish(child.execute.id, 'result');
    await finish(parent.plan.id, 'complete', { branch: id });
  }
  /** A real commit in a branch worktree; returns its hash. */
  async function commit(id, content = id) {
    const child = (await children())[id];
    await writeFile(path.join(child.worktree.path, id.toLowerCase() + '.txt'), content);
    git(child.worktree.path, ['add', '.']);
    git(child.worktree.path, ['commit', '-m', id + ' ' + content], child.execute.env);
    return git(child.worktree.path, ['rev-parse', 'HEAD']);
  }
  /** The branch ends its turn with a result that carries its check records. */
  async function report(id, exitCode, content) {
    const child = (await children())[id], tip = content === undefined ? git(child.worktree.path, ['rev-parse', 'HEAD']) : await commit(id, content);
    const verification = [{ command: 'npm test', cwd: child.worktree.path, commit: tip, exitCode, logPath: path.join(f.dir, id + '-' + exitCode + '.log') }];
    await finish(child.execute.id, 'result', { verification });
    return tip;
  }
  /**
   * Everything is accepted; the integrating planner merges the branches and reports the final commit with the check records.
   * `exitCode` is what the required check ended with on that commit; the report is the planner's `complete`.
   */
  async function integrate({ exitCode = 0, summary = '통합 완료: 세 갈래를 합쳤고 검사를 통과했다', extra = [] } = {}) {
    const run = parent.parallel.execution, tree = parent.worktree.path;
    for (const [id, b] of Object.entries(run.branches)) git(tree, ['merge', '--no-ff', '-m', 'merge ' + id, b.acceptedSha]);
    const commit = git(tree, ['rev-parse', 'HEAD']);
    const logPath = path.join(f.dir, 'final-check.log');
    await writeFile(logPath, 'check output');
    const target = { repository: parent.cwd, remote: 'origin', branch: run.baseBranch, commit };
    const verification = [{ command: 'npm test', cwd: tree, commit, exitCode, logPath }, ...extra.map(row => ({ cwd: tree, commit, logPath, ...row }))];
    await finish(parent.plan.id, 'complete', { summary, pushTargets: [target], verification, verdict: { path: logPath, judgement: '완료', condition: '교차 모델' } });
    return { commit, logPath };
  }
  return { f, parent, start, children, finish, fail, received, accept, commit, report, integrate, git, repository, branches };
}
