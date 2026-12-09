import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fixture, block, choice } from './brainstorm-fixture.mjs';

export { block, choice };
export const verdict = (hash, blocked = false, scope = 'within') => ({
  planHash: hash, verdict: blocked ? 'BLOCKED' : 'APPROVED', scope,
  findings: blocked ? [{ id: 'F1', severity: '차단', text: '수락 시험 누락', evidence: 'design.md 7절' }] : [],
});
/** Receipts are counted from the messages a fake conversation actually received. */
export const received = (f, agentId) => f.sent.filter(row => row.id === agentId);
export const containing = (f, agentId, text) => received(f, agentId).filter(row => row.prompt.includes(text));

/** Answers the instruction the main flow has in flight. */
export async function answerMain(f, role, status, extra = {}, evidence) {
  const w = await f.live(), agent = w[role];
  f.agents.get(agent.id).status = 'idle';
  const key = `main-${f.sent.length}-${role}-${Math.random()}`, text = block(status, extra), messageId = w.pending?.id;
  f.histories.set(agent.id, { text, key, failed: null, messageIds: messageId ? [messageId] : [], evidence });
  await f.engine.ended(agent.id, key, text, null, '', false, '', false, messageId ? [messageId] : [], evidence);
  await f.settle();
}
/** Answers the follow-up channel's message in flight; `id` overrides which delivery the turn answers. */
export async function answerFollow(f, role, status, extra = {}, { evidence, id, key } = {}) {
  const w = await f.live(), agent = w[role];
  f.agents.get(agent.id).status = 'idle';
  const messageId = id ?? w.followUp?.pending?.id, turn = key ?? `follow-${f.sent.length}-${role}-${Math.random()}`, text = block(status, extra);
  f.histories.set(agent.id, { text, key: turn, failed: null, messageIds: messageId ? [messageId] : [], evidence });
  await f.engine.ended(agent.id, turn, text, null, '', false, '', false, messageId ? [messageId] : [], evidence);
  await f.settle();
}
export async function document(f, name, content) {
  const file = path.join(f.dir, 'docs', name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}
export const submission = (documents, next, scope = 'within', extra = {}) => ({
  status: 'plan', summary: `후속 ${next}`, next, handoff: '후속 인계', followUpReview: { documents, scope }, ...extra,
});

/** A contract 9 job that has finished its first plan review, run one implementation, and had it reviewed. */
export async function general(t, { contract = 9, maxRounds, review = true, running = false, Engine, now } = {}) {
  const f = await fixture(t, { contract, ...(Engine ? { Engine } : {}), ...(now ? { now } : {}) });
  f.port.reviewerModes = async provider => ({ enabled: true, modes: provider === 'codex' ? ['auto', 'full-access'] : ['plan', 'bypassPermissions'] });
  await f.say('', 'plan', { next: '작업 ID: test\ndocs/changes/test/handoff.md 구현' });
  await f.engine.selectPlanReview(f.id, review ? { ...choice, enabled: true, holdId: (await f.live()).heldApproval.id } : { enabled: false, holdId: (await f.live()).heldApproval.id });
  let w = await f.live();
  if (review) {
    await answerMain(f, 'reviewer', 'result', { planReview: { planHash: w.heldApproval.decisionHash, verdict: 'APPROVED', findings: [] } });
    await answerMain(f, 'plan', 'note');
  }
  await f.engine.selectExecutor(f.id, { ...choice, holdId: (await f.live()).heldApproval.id });
  await answerMain(f, 'execute', 'result', { summary: '구현 완료' });
  // The planner's review of the result is the turn that carries a follow-up request.
  if (running) await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n두 번째 구현' });
  w = await f.live();
  if (maxRounds) w.planReview.maxRounds = maxRounds;
  return f;
}

import { mkdir as mkdirp } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRepoProbe } from '../server/git.ts';

/** A contract 9 parallel family (branches A and B) whose first plan review passed and whose branches run. */
export async function family(t, { contract = 9, review = true, Engine } = {}) {
  const f = await fixture(t, { contract, mode: 'undecided', probe: createRepoProbe(), ...(Engine ? { Engine } : {}) });
  const repository = path.join(f.dir, 'repository');
  await mkdirp(repository);
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repository, ['init', '-b', 'main']);
  git(repository, ['config', 'user.name', 'Fixture']);
  git(repository, ['config', 'user.email', 'fixture@example.invalid']);
  git(repository, ['commit', '--allow-empty', '-m', 'base']);
  (await f.live()).cwd = repository;
  f.agents.get('A').cwd = repository;
  f.port.reviewerModes = async () => ({ enabled: true, modes: ['auto'] });
  const branches = ['A', 'B'].map(id => ({ id, title: id, files: [`${id}.txt`], dependsOn: [], difficulty: '보통' }));
  const base = git(repository, ['rev-parse', 'HEAD']);
  await f.say('병렬개발', 'plan', { requiredBaseCommit: base, branches, recommendedBranches: 2, requiredChecks: [{ id: 'unit', command: 'npm test' }] });
  const parent = await f.live();
  const start = {
    id: f.id, holdId: parent.heldApproval.id, requiredBaseCommit: parent.parallel.plan.requiredBaseCommit,
    candidate: parent.parallel.displayCandidate, planVersion: parent.parallel.planVersion, count: 2,
    selections: Object.fromEntries(branches.map(b => [b.id, choice])), common: true, start: true, review: review ? { enabled: true, ...choice } : { enabled: false },
  };
  const started = await f.engine.selectParallel(start);
  if (!started.ok) throw new Error(started.detail);
  const finish = async (agent, status, extra = {}) => {
    const w = (await f.engine.db()).workflows.find(row => row.plan?.id === agent || row.execute?.id === agent || row.reviewer?.id === agent);
    const key = `family-${f.sent.length}-${Math.random()}`, text = block(status, extra), receipt = w.pending?.id;
    f.agents.get(agent).status = 'idle';
    f.histories.set(agent, { text, key, failed: null, messageIds: receipt ? [receipt] : [], evidence: undefined });
    await f.engine.ended(agent, key, text, null, '', false, '', false, receipt ? [receipt] : []);
    await f.settle();
  };
  if (review) {
    const reviewer = (await f.live()).reviewer.id;
    await finish(reviewer, 'result', { planReview: { verdict: 'APPROVED', planHash: parent.parallel.planVersion, findings: [] } });
    await finish('A', 'note');
  }
  const children = async () => Object.fromEntries((await f.engine.db()).workflows.filter(row => row.parentId === parent.id).map(row => [row.branchId, row]));
  return { f, parent, base, children, finish, git, repository, branches };
}

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const sha256 = value => createHash('sha256').update(value).digest('hex');

/**
 * One scenario world per entry path: a general (federated) job, or a parallel parent whose branch A is the
 * follow-up target. The assertions in the acceptance tests read only what the fake conversations received.
 */
export async function world(kind, t, options = {}) {
  if (kind === 'general') {
    const f = await general(t, options);
    const w = await f.live();
    return base(kind, f, { target: w.execute.id, others: [], extra: {}, planner: w.plan.id,
      finishBusy: async () => { await answerMain(f, 'execute', 'result', { summary: '두 번째 구현 완료' }); await answerMain(f, 'plan', 'plan', { next: '작업 ID: x\n두 번째 구현' }); },
    });
  }
  const fam = await family(t, options);
  const kids = await fam.children();
  const { f } = fam;
  const a = kids.A.execute.id, b = kids.B.execute.id;
  const out = base(kind, f, { target: a, others: [b], extra: { branch: 'A' }, planner: 'A', fam,
    finishBusy: async () => { await fam.finish(a, 'result'); await answerMain(f, 'plan', 'plan', { branch: 'A', next: '원래 지시' }); },
  });
  // The planner's review of branch A's first result is the turn that carries the request.
  if (!options.running) await fam.finish(a, 'result');
  if (options.maxRounds) (await f.live()).planReview.maxRounds = options.maxRounds;
  return out;
}
function base(kind, f, fields) {
  const self = {
    kind, f, ...fields,
    parent: () => f.live(),
    follow: async () => (await f.live()).followUp,
    reviewer: async () => (await f.live()).reviewer?.id,
    /** The planner answers the main flow's review turn with a follow-up request. */
    submit: async (documents, next, scope = 'within', extra = {}) =>
      answerMain(f, 'plan', 'plan', { ...submission(documents, next, scope), ...fields.extra, ...extra }),
    /** The planner speaks on its own while the executor works. */
    unsolicited: async (documents, next, scope = 'within', extra = {}) => {
      await f.say('', 'plan', { ...submission(documents, next, scope), ...fields.extra, ...extra });
      await f.settle();
    },
    /** The planner's reply to the follow-up channel's own message. */
    resubmit: async (documents, next, scope = 'within', extra = {}) =>
      answerFollow(f, 'plan', 'plan', { ...submission(documents, next, scope), ...fields.extra, ...extra }),
    verdictFor: async (blocked = false, scope = 'within', hash) =>
      answerFollow(f, 'reviewer', 'result', { planReview: verdict(hash ?? (await self.follow()).version.hash, blocked, scope) }),
    record: () => answerFollow(f, 'plan', 'note'),
    count: async (agent, text) => text === undefined ? received(f, agent).length : containing(f, agent, text).length,
  };
  return self;
}
