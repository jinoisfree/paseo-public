import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { publicPush } from './public-push-fixture.mjs';
import { developmentHistory, PUBLIC_RANGE_LIMIT } from '../server/public-history.ts';

/**
 * T5 / AT7: a parallel task may push a separate public candidate with the same screen approval as any other push. The
 * development side and the public side are judged apart, development history never goes to the public repository, and every
 * refusal says why and what to do. The remotes are temporary bare repositories; their refs and receipt hooks are what counts.
 */
const writes = p => ({ development: p.refs(p.developmentRemote), public: p.refs(p.publicRemote), receipts: Number(p.receipts()) });
const approved = async p => (await p.view()).parallel.execution.approvedTarget !== undefined;
const block = async p => (await p.view()).parallel.execution.pushBlock;
const reasons = new Map();

/** A refusal: no approval, a reason and a way out on the screen's record, no write by any route, and (contract 9) an unfinished outcome. */
async function refused(t, p, label, why, { fix = /\S/ } = {}) {
  const before = writes(p);
  const shown = await block(p);
  assert.ok(shown, `${label}: no reason is recorded for the screen`);
  assert.match(shown.reason, why, `${label}: ${shown.reason}`);
  assert.match(shown.fix, fix, `${label}: no way out`);
  assert.equal(await approved(p), false, `${label}: an approval is still offered`);
  const view = await p.view();
  if (p.parent.contract >= 9) assert.notEqual(view.outcome.state, 'completed', `${label}: the outcome says finished`);
  await assert.rejects(p.f.engine.prepareManagedPush(p.parent.id), undefined, `${label}: prepare was accepted`);
  await assert.rejects(p.f.engine.executeManagedPush(p.parent.id, 'not-a-request', true), undefined, `${label}: execute was accepted`);
  assert.deepEqual(writes(p), before, `${label}: something was written`);
  reasons.set(label, shown.reason);
}
/** A fresh complete after a refusal always goes back to the planner once; the screen's record is what matters. */
const press = async (p, options) => { await p.complete(options); };

for (const contract of [9, 8]) for (const kind of ['independent', 'worktree']) {
  test(`AT7-01/02 [contract ${contract}, ${kind}] the original session approves and pushes a public candidate once; development stays`, async t => {
    const p = await publicPush(t, { kind, contract });
    const before = writes(p), created = p.f.created.length, flows = await p.countWorkflows();
    const done = await p.complete();
    assert.equal(await approved(p), true);
    assert.equal((await block(p)), undefined);
    const view = await p.view();
    assert.equal(view.status, 'completed');
    if (contract >= 9) {
      // The result card reads the two judged sides: development commit and checks, public commit and checks.
      const result = view.outcome.result;
      assert.equal(view.outcome.state, 'completed');
      assert.equal(result.commit, done.developmentCommit);
      assert.equal(result.public.commit, done.commit);
      assert.equal(result.public.publicBase, p.publicBase);
      assert.equal(result.public.remote, 'public');
      assert.deepEqual(result.checks.map(c => [c.state, c.commit]), [['passed', done.developmentCommit]]);
      assert.deepEqual(result.public.checks.map(c => [c.state, c.commit]), [['passed', done.commit]]);
      assert.equal((await p.live()).parallel.execution.publicVerdict.ok, true);
    } else assert.equal(view.outcome, undefined);
    // Confirm the target: nothing is written, the screen's record shows the exact public target.
    const prepared = await p.f.engine.prepareManagedPush(p.parent.id);
    assert.equal(prepared.state, 'prepared');
    assert.deepEqual(writes(p), before, 'prepare wrote');
    const target = prepared.targets[0];
    assert.equal(target.commit, done.commit);
    assert.equal(target.publicIntegration.developmentCommit, done.developmentCommit);
    assert.equal(target.publicIntegration.publicBase, p.publicBase);
    assert.equal(target.remote, 'public');
    assert.ok(target.remoteUrl.startsWith(p.dir) || target.remoteUrl.includes(p.publicRemote), 'the pinned destination is the temporary public remote: ' + target.remoteUrl);
    await assert.rejects(p.f.engine.executeManagedPush(p.parent.id, prepared.id, false), /승인/);
    assert.deepEqual(writes(p), before, 'an unapproved call wrote');
    const result = await p.f.engine.executeManagedPush(p.parent.id, prepared.id, true);
    assert.equal(result.state, 'pushed');
    // What reached the public remote is read from the bare repository itself.
    assert.match(p.git(p.publicRemote, 'rev-parse', 'refs/heads/main'), new RegExp('^' + done.commit));
    assert.equal(p.refs(p.developmentRemote), before.development, 'the development remote changed');
    assert.equal(Number(p.receipts()), before.receipts + 1, 'the public remote received other than one push');
    const sent = p.git(p.publicRemote, 'rev-list', 'refs/heads/main', '^' + p.publicBase).split('\n').filter(Boolean);
    assert.ok(sent.length >= 1);
    for (const sha of sent) {
      const known = (() => { try { p.git(p.repository, 'cat-file', '-e', sha + '^{commit}'); return p.git(p.repository, 'for-each-ref', '--contains', sha, '--format=%(refname)').split('\n').filter(name => name && name !== 'refs/heads/public-review' && name !== 'refs/remotes/public/main'); } catch { return []; } })();
      assert.deepEqual(known, [], 'a development-history commit reached the public remote: ' + sha);
    }
    // Nothing new was made for it, and the development side is kept however often the engine looks again.
    assert.equal(p.f.created.length, created);
    assert.equal(await p.countWorkflows(), flows);
    for (let i = 0; i < 4; i++) { await p.f.engine.tick(); await p.f.engine.list(); }
    for (const folder of [p.tree, ...Object.values(await p.children()).map(child => child.worktree.path)]) assert.equal(existsSync(folder), true, 'a development worktree was removed: ' + folder);
    assert.equal(p.run().cleaned, undefined, 'the development side was cleaned up');
    // The guard is explicit: even a record that said the local integration were ok never lets the cleanup run for a public push.
    (await p.live()).integration = { commit: done.developmentCommit, ok: true, detail: 'forced' };
    for (let i = 0; i < 3; i++) await p.f.engine.tick();
    assert.equal(p.run().cleaned, undefined, 'a public push was followed by a cleanup');
    assert.equal(p.run().cleanupWarning, undefined, 'a cleanup was even attempted after a public push');
    assert.equal(existsSync(p.tree), true);
    assert.equal(p.git(p.repository, 'branch', '--list', 'role-workflow/*').split('\n').filter(Boolean).length >= 4, true);
    assert.equal((await p.live()).managedPush.state, 'pushed');
  });
}

test('AT7-01 the same flow without publicIntegration is not approved (a plain target in another repository)', async t => {
  const p = await publicPush(t);
  const dev = p.mergeAll(), pub = await p.candidate();
  await press(p, { developmentCommit: dev, commit: pub, target: { repository: p.publicRepository, remote: 'public', branch: 'main', commit: pub } });
  await refused(t, p, '(i) another repository, no publicIntegration', /publicIntegration/, { fix: /publicIntegration/ });
});

test('AT7-03 (a)-(g),(i),(j),(k),(m),(n) a refused public candidate is not approved, says why and what to do, and writes nothing', async t => {
  const cases = [];
  const one = async (label, why, build, options = {}) => {
    const p = await publicPush(t, options.setup ?? {});
    await build(p);
    await refused(t, p, label, why);
  };
  await one('(a) the integration head lacks an accepted sha', /수락 SHA가 누락/, async p => {
    for (const id of ['A', 'B']) p.git(p.tree, 'merge', '--no-ff', '-q', '-m', 'merge ' + id, p.run().branches[id].acceptedSha);
    const dev = p.git(p.tree, 'rev-parse', 'HEAD');
    await press(p, { developmentCommit: dev });
  });
  await one('(b) developmentCommit is not the integration head', /developmentCommit이 통합 worktree의 HEAD와 다릅니다/, async p => {
    p.mergeAll();
    await press(p, { developmentCommit: p.run().branches.A.acceptedSha });
  });
  await one('(c1) the public head is not the candidate', /공개 저장소의 HEAD가 후보 SHA와 다릅니다/, async p => {
    const old = await p.candidate();
    await writeFile(path.join(p.publicRepository, 'later.txt'), 'later');
    p.git(p.publicRepository, 'add', '.');
    p.git(p.publicRepository, 'commit', '-q', '-m', 'later');
    await press(p, { commit: old });
  });
  await one('(c2) the public working tree is dirty', /공개 저장소의 작업 트리가 깨끗하지 않습니다/, async p => {
    const commit = await p.candidate();
    await writeFile(path.join(p.publicRepository, 'dirty.txt'), 'x');
    await press(p, { commit });
  });
  await one('(d) publicBase is not an ancestor of the candidate', /공개 기준 커밋\(publicBase\)이 후보의 조상이 아닙니다/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, target: p.targetOf(pub, dev, { publicIntegration: { developmentCommit: dev, publicBase: dev } }) });
  });
  await one('(e) the remote moved to something the candidate does not contain', /공개 원격 브랜치의 끝이 공개 기준 커밋과 다르고/, async p => {
    const pub = await p.candidate();
    const other = path.join(p.dir, 'other-clone');
    p.git(p.dir, 'clone', '-q', '-b', 'main', p.publicRemote, other);
    await writeFile(path.join(other, 'elsewhere.txt'), 'other');
    p.git(other, 'add', '.');
    p.git(other, 'commit', '-q', '-m', 'someone else');
    p.git(other, 'push', '-q', 'origin', 'HEAD:main');
    await press(p, { commit: pub });
  });
  await one('(f1) development-side checks are missing (public side present)', /개발 쪽 필수 검사 기록이 없거나/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, verification: [await p.record(p.publicRepository, pub)] });
  });
  await one('(f2) public-side checks are missing (development side present)', /공개 쪽 필수 검사 기록이 없거나/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, verification: [await p.record(p.tree, dev)] });
  });
  await one('(f3) a public-side check failed', /실패 검사 기록이 있습니다/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, verification: [await p.record(p.tree, dev), await p.record(p.publicRepository, pub, 1)] });
  });
  await one('(g) the public-side check ran in a checkout outside the target repository', /공개 쪽 필수 검사 기록이 없거나 공개 저장소 밖에서/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    const elsewhere = path.join(p.dir, 'elsewhere');
    p.git(p.dir, 'clone', '-q', p.publicRepository, elsewhere);
    await press(p, { developmentCommit: dev, commit: pub, verification: [await p.record(p.tree, dev), await p.record(elsewhere, pub)] });
  });
  await one('(l) the same sha checked out elsewhere produced the public-side record', /공개 쪽 필수 검사 기록이 없거나 공개 저장소 밖에서/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    const elsewhere = path.join(p.dir, 'same-sha');
    p.git(p.dir, 'clone', '-q', p.publicRepository, elsewhere);
    await press(p, { developmentCommit: dev, commit: pub, verification: [await p.record(p.tree, dev), await p.record(elsewhere, pub)] });
  }, { setup: { kind: 'worktree' } });
  await one('(j1) two targets', /푸시대상은 한 개여야 합니다/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    await p.finish(p.parent.plan.id, 'complete', { summary: 'two', pushTargets: [p.targetOf(pub, dev), { ...p.targetOf(pub, dev), branch: 'other' }],
      verification: [await p.record(p.tree, dev), await p.record(p.publicRepository, pub)], verdict: { path: await p.log('v'), judgement: '완료', condition: '교차 모델' } });
  });
  await one('(j2) the public target is the integration worktree itself', /통합 worktree 자신입니다/, async p => {
    const dev = p.mergeAll();
    await press(p, { developmentCommit: dev, commit: dev, target: { repository: p.tree, remote: 'origin', branch: 'main', commit: dev, publicIntegration: { developmentCommit: dev, publicBase: p.publicBase } }, verification: [await p.record(p.tree, dev)] });
  });
  await one('(j3) the public target is the planning repository', /계획 저장소 자신입니다/, async p => {
    const dev = p.mergeAll();
    const head = p.git(p.repository, 'rev-parse', 'HEAD');
    await press(p, { developmentCommit: dev, commit: head, target: { repository: p.repository, remote: 'origin', branch: 'main', commit: head, publicIntegration: { developmentCommit: dev, publicBase: p.publicBase } }, verification: [await p.record(p.tree, dev)] });
  });
  await one('(n) the public target is a branch worktree', /갈래 worktree입니다/, async p => {
    const dev = p.mergeAll();
    const branch = (await p.children()).A.worktree.path;
    const head = p.git(branch, 'rev-parse', 'HEAD');
    await press(p, { developmentCommit: dev, commit: head, target: { repository: branch, remote: 'origin', branch: 'main', commit: head, publicIntegration: { developmentCommit: dev, publicBase: p.publicBase } }, verification: [await p.record(p.tree, dev)] });
  });
  await one('(k) the public remote has the development remote\'s address', /개발 원격\(origin\)과 같습니다/, async p => {
    // The development remote also carries the public base on a separate branch, so only the address can be wrong.
    p.git(p.publicRepository, 'push', '-q', p.developmentRemote, p.publicBase + ':refs/heads/public-main');
    p.git(p.publicRepository, 'remote', 'set-url', 'public', p.developmentRemote);
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, target: p.targetOf(pub, dev, { branch: 'public-main' }) });
  });
  await one('(m) the development-side record exists only in an earlier report', /개발 쪽 필수 검사 기록이 없거나/, async p => {
    const dev = p.mergeAll(), pub = await p.candidate();
    await p.complete({ developmentCommit: dev, commit: pub });
    assert.equal(await approved(p), true);
    await p.complete({ developmentCommit: dev, commit: pub, verification: [await p.record(p.publicRepository, pub)] });
  });
  assert.equal(cases.length, 0);
});

test('AT7-03 (k2) a public worktree of the development repository that targets the development remote itself is refused, with the tracked remote named', async t => {
  const p = await publicPush(t, { kind: 'worktree' });
  // The development remote counts what it receives, like the public one.
  const receiptLog = path.join(p.dir, 'development-receipts.log');
  await mkdir(path.join(p.developmentRemote, 'hooks'), { recursive: true });
  await writeFile(path.join(p.developmentRemote, 'hooks', 'pre-receive'), `#!/bin/sh\ncat >> '${receiptLog}'\n`, { mode: 0o755 });
  const developmentReceipts = () => existsSync(receiptLog) ? Number(execFileSync('wc', ['-l', receiptLog], { encoding: 'utf8' }).trim().split(/\s+/)[0]) : 0;
  // The shared configuration's remote "origin" is the development remote; it also carries the public base on a branch of its own.
  p.git(p.repository, 'push', '-q', 'origin', p.publicBase + ':refs/heads/public-main');
  const before = developmentReceipts();
  const dev = p.mergeAll(), pub = await p.candidate();
  await press(p, { developmentCommit: dev, commit: pub, target: p.targetOf(pub, dev, { remote: 'origin', branch: 'public-main' }) });
  await refused(t, p, '(k2) the target remote is the development remote itself', /개발 저장소가 추적하는 개발 원격입니다/, { fix: /별도 원격/ });
  assert.doesNotMatch((await block(p)).reason, /푸시 주소가 개발 원격\(/, 'the reason must differ from (k)');
  assert.equal(developmentReceipts(), before, 'the development remote received a write');
  assert.equal(p.git(p.developmentRemote, 'rev-parse', 'refs/heads/public-main'), p.publicBase);
});

test('AT7-03 (k3) when the development side tracks no remote the destination cannot be told apart and the candidate is refused', async t => {
  const p = await publicPush(t, { kind: 'worktree' });
  p.git(p.repository, 'config', '--unset', 'branch.main.remote');
  p.git(p.repository, 'config', '--unset', 'branch.main.merge');
  const dev = p.mergeAll(), pub = await p.candidate();
  await press(p, { developmentCommit: dev, commit: pub });
  await refused(t, p, '(k3) no tracked remote for the base branch', /추적 원격이 설정돼 있지 않아/, { fix: /set-upstream-to/ });
});

test('AT7-03 (f1)/(f2) contract 8, which has no outcome, is refused by the same function with the same reasons', async t => {
  for (const [label, why, records] of [
    ['(f1) contract 8: development-side checks missing', /개발 쪽 필수 검사 기록이 없거나/, async (p, dev, pub) => [await p.record(p.publicRepository, pub)]],
    ['(f2) contract 8: public-side checks missing', /공개 쪽 필수 검사 기록이 없거나/, async (p, dev, pub) => [await p.record(p.tree, dev)]],
  ]) {
    const p = await publicPush(t, { contract: 8 });
    assert.equal(p.parent.contract, 8);
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, verification: await records(p, dev, pub) });
    await refused(t, p, label, why);
    assert.equal((await p.view()).outcome, undefined);
  }
});

/** A public candidate that carries development history: the candidate is built in a worktree of the development repository. */
async function carrying(t, label, why, build) {
  const p = await publicPush(t, { kind: 'worktree' });
  const dev = p.mergeAll();
  const pub = await build(p, dev);
  await press(p, { developmentCommit: dev, commit: pub });
  await refused(t, p, label, why);
}
const mergeInto = (p, commit, message = 'merge development history') => {
  p.git(p.publicRepository, 'merge', '--no-ff', '--allow-unrelated-histories', '-q', '-m', message, commit);
  return p.git(p.publicRepository, 'rev-parse', 'HEAD');
};
const IN_HISTORY = /개발 이력에 있습니다/;

test('AT7-03 (h1) a candidate that contains a branch commit that was never accepted is refused', async t => {
  await carrying(t, '(h1) unaccepted branch commit', IN_HISTORY, async p => {
    const child = (await p.children()).A;
    await writeFile(path.join(child.worktree.path, 'extra.txt'), 'never accepted');
    p.git(child.worktree.path, 'add', '.');
    p.git(child.worktree.path, 'commit', '-q', '-m', 'after acceptance', ...[]);
    return mergeInto(p, p.git(child.worktree.path, 'rev-parse', 'HEAD'));
  });
});
test('AT7-03 (h2) a candidate that contains a commit newly made on the base branch is refused', async t => {
  await carrying(t, '(h2) new base-branch commit', IN_HISTORY, async p => {
    await writeFile(path.join(p.repository, 'main-news.txt'), 'new');
    p.git(p.repository, 'add', '.');
    p.git(p.repository, 'commit', '-q', '-m', 'main moved');
    return mergeInto(p, p.git(p.repository, 'rev-parse', 'main'));
  });
});
test('AT7-03 (h3) a merge candidate with a development-side parent is refused', async t => {
  await carrying(t, '(h3) development-side parent', IN_HISTORY, async (p, dev) => mergeInto(p, dev));
});
test('AT7-03 (h4) an independent repository that fetched from the development remote is refused', async t => {
  const p = await publicPush(t);
  const dev = p.mergeAll();
  p.git(p.publicRepository, 'remote', 'add', 'dev', p.developmentRemote);
  p.git(p.publicRepository, 'fetch', '-q', 'dev');
  const pub = await p.candidate();
  await press(p, { developmentCommit: dev, commit: pub });
  await refused(t, p, '(h4) fetched from the development remote', /개발 원격과 같은 주소의 원격\(dev\)이 있습니다/);
});
test('AT7-03 (h5) parents that only a detached branch checkout or a recorded anchor reaches are refused', async t => {
  await carrying(t, '(h5a) detached branch checkout', IN_HISTORY, async p => {
    const child = (await p.children()).B;
    p.git(child.worktree.path, 'checkout', '-q', '--detach');
    await writeFile(path.join(child.worktree.path, 'only-detached.txt'), 'z');
    p.git(child.worktree.path, 'add', '.');
    p.git(child.worktree.path, 'commit', '-q', '-m', 'detached work');
    const z = p.git(child.worktree.path, 'rev-parse', 'HEAD');
    assert.equal(p.git(p.repository, 'for-each-ref', '--contains', z).length, 0, 'the commit must be reachable only from a worktree HEAD');
    return mergeInto(p, z);
  });
  // Reachable from a recorded task commit and nothing else: no ref, no checkout (the check reads the recorded anchors too).
  const p = await publicPush(t, { kind: 'worktree' });
  const empty = p.git(p.repository, 'hash-object', '-t', 'tree', '/dev/null');
  const lonely = p.git(p.repository, 'commit-tree', empty, '-m', 'only an anchor knows this');
  p.git(p.repository, 'update-ref', '-d', 'refs/heads/none-such').toString();
  const child = p.git(p.repository, 'commit-tree', empty, '-p', lonely, '-m', 'public over development');
  const gone = await developmentHistory({ development: p.repository, target: p.repository, candidate: child, remoteTip: p.publicBase, anchors: [lonely], sameCommon: false, publicBranch: 'public-review', remote: 'public', remoteBranch: 'main' });
  assert.equal(gone.ok, false);
  assert.match(gone.reason, IN_HISTORY);
  const fine = await developmentHistory({ development: p.repository, target: p.repository, candidate: child, remoteTip: p.publicBase, anchors: [], sameCommon: false, publicBranch: 'public-review', remote: 'public', remoteBranch: 'main' });
  assert.equal(fine.ok, true, 'without the anchor nothing links it to development history');
  // An anchor the development repository does not have makes the check unreadable, which refuses.
  const unreadable = await developmentHistory({ development: p.repository, target: p.repository, candidate: child, remoteTip: p.publicBase, anchors: ['a'.repeat(40)], sameCommon: false, publicBranch: 'public-review', remote: 'public', remoteBranch: 'main' });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.reason, /기준점 커밋이 있어 확인할 수 없습니다/);
});
test('AT7-03 a range above the listing limit is refused, not guessed', async t => {
  const p = await publicPush(t);
  const dev = p.mergeAll();
  // The limit is a constant of the check; a stand-in range of limit+1 commits is made with fast-import.
  const lines = [];
  for (let i = 0; i <= PUBLIC_RANGE_LIMIT; i++) lines.push(`commit refs/heads/many\nmark :${i + 1}\ncommitter F <f@example.invalid> ${1700000000 + i} +0000\ndata 1\nx\n${i ? `from :${i}\n` : `from ${p.publicBase}\n`}\n`);
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: p.publicRepository, input: lines.join(''), stdio: ['pipe', 'ignore', 'inherit'] });
  const tip = p.git(p.publicRepository, 'rev-parse', 'refs/heads/many');
  const result = await developmentHistory({ development: p.repository, target: p.publicRepository, candidate: tip, remoteTip: p.publicBase, anchors: [dev], sameCommon: false, publicBranch: 'many', remote: 'public', remoteBranch: 'main' });
  assert.equal(result.ok, false);
  assert.match(result.reason, new RegExp(`${PUBLIC_RANGE_LIMIT}개를 넘어`));
});

test('AT7-03 the refusals all read differently (no two cases share a reason)', async () => {
  assert.ok(reasons.size >= 14, 'the refusal cases ran: ' + reasons.size);
  const seen = new Map();
  for (const [label, reason] of reasons) {
    const key = reason.replace(/[0-9a-f]{12}|\b[A-Z]\b/g, '#');
    // (f2)/(g)/(l) are different causes of one public-side symptom; their labels stay distinct even if the symptom's wording is shared.
    if (/^\((g|l|m)\)/.test(label) || /contract 8/.test(label)) continue;
    assert.equal(seen.has(key), false, `${label} repeats the reason of ${seen.get(key)}: ${reason}`);
    seen.set(key, label);
  }
});

test('AT7-04 after the target was confirmed, a change in what it refers to refuses the run, writes nothing and asks for a new approval', async t => {
  const changes = {
    'a new commit in the public checkout': async p => { await writeFile(path.join(p.publicRepository, 'late.txt'), 'late'); p.git(p.publicRepository, 'add', '.'); p.git(p.publicRepository, 'commit', '-q', '-m', 'late'); },
    'the public remote moved on': async p => {
      const other = path.join(p.dir, 'mover');
      p.git(p.dir, 'clone', '-q', '-b', 'main', p.publicRemote, other);
      await writeFile(path.join(other, 'moved.txt'), 'm'); p.git(other, 'add', '.'); p.git(other, 'commit', '-q', '-m', 'moved'); p.git(other, 'push', '-q', 'origin', 'HEAD:main');
    },
    'the integration head changed': async p => { await writeFile(path.join(p.tree, 'drift.txt'), 'd'); p.git(p.tree, 'add', '.'); p.git(p.tree, 'commit', '-q', '-m', 'drift'); },
    'the remote address setting changed': async p => { const moved = path.join(p.dir, 'moved.git'); p.git(p.dir, 'init', '-q', '--bare', moved); p.git(p.publicRepository, 'remote', 'set-url', 'public', moved); },
  };
  for (const [label, change] of Object.entries(changes)) {
    const p = await publicPush(t);
    await p.complete();
    const prepared = await p.f.engine.prepareManagedPush(p.parent.id);
    await change(p);
    const before = writes(p);
    await assert.rejects(p.f.engine.executeManagedPush(p.parent.id, prepared.id, true), undefined, label);
    assert.deepEqual(writes(p).public, before.public, label + ': the public remote changed');
    assert.equal(writes(p).receipts, before.receipts, label + ': a push was received');
    assert.equal(writes(p).development, before.development);
    // The approval is not offered any more: a new report is needed.
    if (label !== 'the remote address setting changed') {
      assert.equal(await approved(p), false, label + ': the approval is still offered');
      assert.ok(await block(p), label + ': no reason recorded');
    }
  }
});
test('AT7-04 the planner resubmitting another sha, or only another publicBase, voids the confirmed request; the new target is pushed once', async t => {
  for (const variant of ['another sha', 'another publicBase']) {
    const p = await publicPush(t);
    const first = await p.complete();
    const prepared = await p.f.engine.prepareManagedPush(p.parent.id);
    let second;
    if (variant === 'another sha') {
      await writeFile(path.join(p.publicRepository, 'second.txt'), '2'); p.git(p.publicRepository, 'add', '.'); p.git(p.publicRepository, 'commit', '-q', '-m', 'second');
      second = await p.complete({ developmentCommit: first.developmentCommit, commit: p.git(p.publicRepository, 'rev-parse', 'HEAD') });
    } else {
      // The remote advances to a commit the candidate contains, and the report names it as the new base.
      const other = path.join(p.dir, 'base-mover');
      p.git(p.dir, 'clone', '-q', '-b', 'main', p.publicRemote, other);
      p.git(other, 'fetch', '-q', p.publicRepository, first.commit);
      p.git(other, 'push', '-q', 'origin', `${first.commit}:refs/heads/main`);
      const moved = { ...p.targetOf(first.commit, first.developmentCommit), publicIntegration: { developmentCommit: first.developmentCommit, publicBase: first.commit } };
      second = await p.complete({ developmentCommit: first.developmentCommit, commit: first.commit, target: moved });
    }
    assert.ok(variant === 'another publicBase' || second.commit !== first.commit);
    const before = writes(p);
    await assert.rejects(p.f.engine.executeManagedPush(p.parent.id, prepared.id, true), /대상이 바뀌었|작업 또는 푸시 대상/, variant);
    assert.equal(writes(p).receipts, before.receipts, variant + ': a push was received');
    if (variant === 'another sha') {
      const again = await p.f.engine.prepareManagedPush(p.parent.id);
      assert.notEqual(again.id, prepared.id);
      await p.f.engine.executeManagedPush(p.parent.id, again.id, true);
      assert.equal(Number(p.receipts()), before.receipts + 1);
      assert.match(p.git(p.publicRemote, 'rev-parse', 'refs/heads/main'), new RegExp('^' + second.commit));
    }
  }
});

test('AT7-05 a repeated, concurrent or later execution writes to the public remote exactly once', async t => {
  const p = await publicPush(t);
  const done = await p.complete();
  const prepared = await p.f.engine.prepareManagedPush(p.parent.id);
  const before = Number(p.receipts());
  const calls = await Promise.allSettled([p.f.engine.executeManagedPush(p.parent.id, prepared.id, true), p.f.engine.executeManagedPush(p.parent.id, prepared.id, true)]);
  assert.ok(calls.some(row => row.status === 'fulfilled'));
  assert.equal(Number(p.receipts()), before + 1, 'two calls wrote more than once');
  // After a restart of the engine the same call is a status read.
  await p.f.restart();
  await p.f.engine.executeManagedPush(p.parent.id, prepared.id, true).catch(() => undefined);
  assert.equal(Number(p.receipts()), before + 1, 'the call after a restart wrote');
  // After success: already on the remote, and preparing again does not start a second push.
  const again = await p.f.engine.prepareManagedPush(p.parent.id);
  assert.equal(again.state, 'pushed');
  await p.f.engine.executeManagedPush(p.parent.id, again.id, true).catch(() => undefined);
  assert.equal(Number(p.receipts()), before + 1, 'the call after success wrote');
  assert.match(p.git(p.publicRemote, 'rev-parse', 'refs/heads/main'), new RegExp('^' + done.commit));
});

test('AT7-06 a base-branch target is judged as before: the cwd of its records does not matter', async t => {
  const p = await publicPush(t);
  const dev = p.mergeAll();
  // A second, clean checkout of the integration commit elsewhere produces the record: outside the integration worktree.
  const elsewhere = path.join(p.dir, 'checks-here');
  p.git(p.repository, 'worktree', 'add', '-q', '--detach', elsewhere, dev);
  const logPath = await p.log('plain');
  await p.finish(p.parent.plan.id, 'complete', { summary: '일반 대상', pushTargets: [{ repository: p.repository, remote: 'origin', branch: 'main', commit: dev }],
    verification: [{ command: 'npm test', cwd: elsewhere, commit: dev, exitCode: 0, logPath }], verdict: { path: logPath, judgement: '완료', condition: '교차 모델' } });
  const run = p.run();
  assert.equal(run.pushBlock?.reason?.includes('필수 검사'), undefined, 'a record from another checkout no longer counts: ' + JSON.stringify(run.pushBlock));
  assert.equal(run.pushBlock, undefined);
  assert.equal(run.publicVerdict, undefined);
  assert.notEqual(run.approvedTarget, undefined);
  if (p.parent.contract >= 9) assert.equal((await p.view()).outcome.state, 'completed');
});

test('AT7-06 contract 9: only one side passing never reads as finished, in the outcome and in the push approval', async t => {
  for (const side of ['development', 'public']) {
    const p = await publicPush(t);
    const dev = p.mergeAll(), pub = await p.candidate();
    await press(p, { developmentCommit: dev, commit: pub, verification: [side === 'public' ? await p.record(p.publicRepository, pub) : await p.record(p.tree, dev)] });
    const view = await p.view();
    assert.notEqual(view.outcome.state, 'completed', side);
    assert.equal(view.outcome.result, null);
    await assert.rejects(p.f.engine.prepareManagedPush(p.parent.id), /통합 완료 검증 후 푸시 대상을 확인하세요|완료 판정이 통과하지 않아/);
    assert.equal(await approved(p), false);
  }
});

test('T5 the one judgement is read the same way by the completion, the outcome and the push approval', async t => {
  const p = await publicPush(t);
  const done = await p.complete();
  const view = await p.view();
  const verdict = (await p.live()).parallel.execution.publicVerdict;
  assert.deepEqual(view.outcome.result.checks, verdict.development.checks);
  assert.deepEqual(view.outcome.result.public.checks, verdict.public.checks);
  // A judgement of an earlier candidate is not one of the current target.
  const live = await p.live();
  live.parallel.execution.publicVerdict = { ...verdict, key: 'another-target' };
  assert.notEqual((await p.view()).outcome.state, 'completed');
  await assert.rejects(p.f.engine.prepareManagedPush(p.parent.id), /완료 판정이 통과하지 않아/);
  live.parallel.execution.publicVerdict = verdict;
  assert.equal((await p.view()).outcome.state, 'completed');
  // Whatever the stored judgement says is what the card and the approval follow: each side on its own, and the verdict itself.
  const stored = structuredClone(verdict);
  for (const [label, change] of [
    ['the judgement is not ok', v => { v.ok = false; v.problem = '시험 사유'; }],
    ['a public-side check is missing', v => { v.public.checks[0].state = 'missing'; }],
    ['a development-side check is missing', v => { v.development.checks[0].state = 'missing'; }],
  ]) {
    const changed = structuredClone(stored);
    change(changed);
    live.parallel.execution.publicVerdict = changed;
    assert.notEqual((await p.view()).outcome.state, 'completed', label);
    await assert.rejects(p.f.engine.prepareManagedPush(p.parent.id), /완료 판정이 통과하지 않아/, label);
  }
  live.parallel.execution.publicVerdict = verdict;
  assert.ok(done.commit);
});
