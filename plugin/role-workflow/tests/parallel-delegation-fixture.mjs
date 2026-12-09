import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRepoProbe } from '../server/git.ts';
import { fixture, block, choice } from './brainstorm-fixture.mjs';
import { example } from './design-plans-fixture.mjs';

export { choice, block };
/** A second assignment, so that "individual exception" and "units that cannot be merged" can be told apart. */
export const other = { provider: 'codex', model: 'smith', thinking: 'low' };
export const REQUIREMENTS = [
  { id: 'REQ1', text: '목록 명령' }, { id: 'AC1', text: '정렬 출력' }, { id: 'REQ2', text: '이름 바꾸기' },
  { id: 'AC2', text: '대상 없음 오류' }, { id: 'REQ3', text: '사용 안내' }, { id: 'AC3', text: '예시 포함' },
];
export const CHECKS = [{ id: 'unit', command: 'npm test' }, { id: 'lint', command: 'git diff --check' }];
/** The approved three-way split: units A, B and C own different folders and carry two requirements each. */
export const unit = (id, extra = {}) => ({
  id, title: `작업 ${id}`, files: [`src/${id.toLowerCase()}`], dependsOn: [], difficulty: '보통',
  covers: id === 'A' ? ['REQ1', 'AC1'] : id === 'B' ? ['REQ2', 'AC2'] : ['REQ3', 'AC3'], ...extra,
});
export const planOf = (base, branches, extra = {}) => ({
  requiredBaseCommit: base, branches, recommendedBranches: branches.length, requirements: REQUIREMENTS, requiredChecks: CHECKS,
  summary: '병렬 계획', next: '갈래별 실행', handoff: 'docs/changes/t2/handoff.md', ...extra,
});

/**
 * A contract 9 parallel parent whose first plan (three units) is held for approval. Nothing is started; the
 * assignments, the review policy and the replies of the fake conversations are driven by the tests.
 */
export async function delegated(t, { Engine, contract = 9, brainstormed = false, firstExtra = {} } = {}) {
  const f = await fixture(t, { contract, mode: 'undecided', probe: createRepoProbe(), ...(Engine ? { Engine } : {}) });
  const repository = path.join(f.dir, 'repository');
  await mkdir(repository);
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repository, ['init', '-b', 'main']);
  git(repository, ['config', 'user.name', 'Fixture']);
  git(repository, ['config', 'user.email', 'fixture@example.invalid']);
  git(repository, ['commit', '--allow-empty', '-m', 'base']);
  (await f.live()).cwd = repository;
  f.agents.get('A').cwd = repository;
  const create = f.port.create;
  f.port.create = async (w, role, member) => { const space = await create(w, role, member); f.agents.get(member.id).cwd = w.cwd; return space; };
  f.port.models = async () => [
    { id: 'builder', label: 'Builder', thinkingOptions: [{ id: 'high', label: 'High' }] },
    { id: 'smith', label: 'Smith', thinkingOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
  ];
  f.port.reviewerModes = async () => ({ enabled: true, modes: ['auto'] });
  const base = git(repository, ['rev-parse', 'HEAD']);
  if (brainstormed) {
    // The main flow: the planner finished both plans in the brainstorm, and the user chose the parallel one.
    await f.say('브레인스토밍');
    const plans = example();
    plans.requirements.requiredBaseCommit = base;
    await f.say('', 'note', { designPlans: plans });
    const chosen = await f.engine.selectMode(f.id, 'parallel');
    if (!chosen.ok) throw new Error(chosen.detail);
  } else await f.say('병렬개발', 'plan', planOf(base, ['A', 'B', 'C'].map(id => unit(id)), firstExtra));
  const parent = await f.live();
  const clicks = [];
  const start = async ({ selections, common = false, review = { enabled: true, ...choice } } = {}) => {
    const live = await f.live();
    const input = {
      id: f.id, holdId: live.heldApproval.id, requiredBaseCommit: base, candidate: live.parallel.displayCandidate,
      planVersion: live.parallel.planVersion, count: live.parallel.plan.branches.length,
      selections: selections ?? Object.fromEntries(live.parallel.plan.branches.map(b => [b.id, choice])), common, start: true, review,
    };
    clicks.push(input);
    return f.engine.selectParallel(input);
  };
  /** Answers the message the conversation has in flight, the way the other tests do. */
  const finish = async (agent, status, extra = {}, { id } = {}) => {
    const w = (await f.engine.db()).workflows.find(row => row.plan?.id === agent || row.execute?.id === agent || row.reviewer?.id === agent);
    const key = `delegation-${f.sent.length}-${Math.random()}`, text = block(status, extra), receipt = id ?? w.pending?.id;
    f.agents.get(agent).status = 'idle';
    f.histories.set(agent, { text, key, failed: null, messageIds: receipt ? [receipt] : [], evidence: undefined });
    await f.engine.ended(agent, key, text, null, '', false, '', false, receipt ? [receipt] : []);
    await f.settle();
  };
  const verdict = (planHash, blocked) => ({ planReview: { planHash, verdict: blocked ? 'BLOCKED' : 'APPROVED', findings: blocked ? [{ id: 'F1', severity: '차단', text: '갈래 구성', evidence: '계획 3절' }] : [] } });
  const reviewer = async () => (await f.live()).reviewer.id;
  const children = async () => Object.fromEntries((await f.engine.db()).workflows.filter(row => row.parentId === parent.id).map(row => [row.branchId, row]));
  const table = async () => (await f.live()).parallel.delegation.versions;
  const received = id => f.sent.filter(row => row.id === id);
  return { f, parent, base, git, repository, start, finish, verdict, reviewer, children, table, received, clicks };
}
