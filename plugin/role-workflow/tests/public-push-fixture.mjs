import { mkdir, writeFile, realpath, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { recovering, block } from './parallel-recovery-fixture.mjs';
import { gitTestEnvironment } from './git-test-environment.mjs';

export { block };
const CHECKS = [{ id: 'unit', command: 'npm test' }];

/**
 * A contract 9 (or 8) parallel parent whose three branches are all accepted and whose integration worktree exists, plus
 * everything a public candidate needs: a temporary bare development remote, a temporary bare public remote, and a public
 * checkout (an independent repository, or a worktree of the development repository). Nothing here points outside the
 * temporary directory, and the fixture asserts that.
 */
export async function publicPush(t, { contract = 9, kind = 'independent', shape = { A: [], B: [], C: [] } } = {}) {
  const x = await recovering(t, { contract, shape });
  const dir = await realpath(x.f.dir);
  const environment = gitTestEnvironment();
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, env: { ...environment }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const repository = x.parent.cwd;
  // The development side: its own bare remote, so that "same address as a development remote" can be told apart.
  const developmentRemote = path.join(dir, 'development.git');
  git(dir, 'init', '-q', '--bare', developmentRemote);
  git(repository, 'remote', 'add', 'origin', developmentRemote);
  git(repository, 'push', '-q', '-u', 'origin', 'main');
  // The public side: a bare public remote seeded with one public base commit that shares nothing with the development history.
  const publicRemote = path.join(dir, 'public.git');
  git(dir, 'init', '-q', '--bare', publicRemote);
  let publicRepository, publicBase;
  if (kind === 'independent') {
    publicRepository = path.join(dir, 'public');
    git(dir, 'init', '-q', '-b', 'main', publicRepository);
    await writeFile(path.join(publicRepository, 'README'), 'public base\n');
    git(publicRepository, 'add', 'README');
    git(publicRepository, 'commit', '-q', '-m', 'public base');
    git(publicRepository, 'remote', 'add', 'public', publicRemote);
    git(publicRepository, 'push', '-q', 'public', 'main');
    publicBase = git(publicRepository, 'rev-parse', 'HEAD');
  } else {
    // A worktree of the development repository, rooted at a public base that development history does not contain.
    const empty = git(repository, 'hash-object', '-t', 'tree', '/dev/null');
    publicBase = git(repository, 'commit-tree', empty, '-m', 'public base');
    git(repository, 'remote', 'add', 'public', publicRemote);
    git(repository, 'push', '-q', 'public', `${publicBase}:refs/heads/main`);
    publicRepository = path.join(dir, 'public-worktree');
    git(repository, 'worktree', 'add', '-q', '-b', 'public-review', publicRepository, publicBase);
  }
  for (const folder of [developmentRemote, publicRemote, publicRepository]) if (!folder.startsWith(dir + path.sep)) throw new Error('outside the temporary directory: ' + folder);
  const refs = remote => git(remote, 'for-each-ref');
  const results = { A: null };
  for (const id of Object.keys(shape)) await x.accept(id);
  const run = () => x.parent.parallel.execution;
  const tree = x.parent.worktree.path;
  const merged = new Set();
  /** The integrating planner merges every accepted branch (once) and returns the development head. */
  function mergeAll() {
    for (const [id, b] of Object.entries(run().branches)) if (!merged.has(id)) { git(tree, 'merge', '--no-ff', '-q', '-m', 'merge ' + id, b.acceptedSha); merged.add(id); }
    return git(tree, 'rev-parse', 'HEAD');
  }
  /** The public candidate: the deliverables copied into the public checkout as one public commit, never a development commit. */
  async function candidate(message = 'public candidate') {
    for (const id of Object.keys(shape)) await writeFile(path.join(publicRepository, id.toLowerCase() + '.txt'), id);
    git(publicRepository, 'add', '.');
    git(publicRepository, 'commit', '-q', '-m', message);
    return git(publicRepository, 'rev-parse', 'HEAD');
  }
  // The bare public remote counts what it receives: every push that reaches it appends one line.
  const receiptLog = path.join(dir, 'public-receipts.log');
  await mkdir(path.join(publicRemote, 'hooks'), { recursive: true });
  await writeFile(path.join(publicRemote, 'hooks', 'pre-receive'), `#!/bin/sh\ncat >> '${receiptLog}'\n`, { mode: 0o755 });
  const receipts = () => existsSync(receiptLog) ? execFileSync('wc', ['-l', receiptLog], { encoding: 'utf8' }).trim().split(/\s+/)[0] : '0';
  const logs = path.join(dir, 'logs');
  await mkdir(logs, { recursive: true });
  let seq = 0;
  async function log(name) { const file = path.join(logs, `${name}-${++seq}.log`); await writeFile(file, 'check output'); return file; }
  const record = async (cwd, commit, exitCode = 0, command = 'npm test') => ({ command, cwd, commit, exitCode, logPath: await log('check') });
  const targetOf = (commit, developmentCommit, extra = {}) => ({ repository: publicRepository, remote: 'public', branch: 'main', commit, publicIntegration: { developmentCommit, publicBase }, ...extra });
  /** The planner's `complete`: both sides' records in one response, unless the test changes what is reported. */
  async function complete({ developmentCommit, commit, target, verification, summary = '통합 완료: 개발 쪽과 공개 쪽 검사를 통과했다', repositories } = {}) {
    const dev = developmentCommit ?? mergeAll();
    const pub = commit ?? await candidate();
    const logPath = await log('verdict');
    const records = verification ?? [await record(tree, dev), await record(publicRepository, pub)];
    await x.finish(x.parent.plan.id, 'complete', { summary, pushTargets: [target ?? targetOf(pub, dev)], verification: records,
      verdict: { path: logPath, judgement: '완료', condition: '교차 모델' }, ...(repositories ? { repositories } : {}) });
    return { developmentCommit: dev, commit: pub, logPath };
  }
  const view = async () => (await x.f.engine.list()).workflows.find(w => w.id === x.parent.id);
  const live = () => x.f.live();
  const countWorkflows = async () => (await x.f.engine.db()).workflows.length;
  return { ...x, dir, git, kind, repository, developmentRemote, publicRemote, publicRepository, publicBase, refs, tree, mergeAll, candidate, record, log, targetOf,
    complete, view, live, countWorkflows, run, receipts, tmp: tmpdir() };
}

/** What the screen is told about why a public candidate is not approved. */
export const blockOf = async p => (await p.view()).parallel.execution.pushBlock;
export { existsSync, readFile };
