import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { previousBuild } from './previous-build.mjs';
import { delegated, unit, planOf, choice } from './parallel-delegation-fixture.mjs';
import { recovering, block } from './parallel-recovery-fixture.mjs';
import { WorkflowEngine } from '../server/engine.ts';

/**
 * A5: every state a delegated task can be in is saved, the previous build is run on it, and the new build comes back.
 * The previous builds are the one the official updater restores (6c9f15a) and the one a manual switch goes to (0eb0456).
 */
const BUILDS = { '6c9f15a (official update rollback)': '6c9f15a38e49597f5883dc71d034e6e15dcda602', '0eb0456 (manual switch)': '0eb04562fe2de0bd6b9ff8fda7edd737a24b6378' };
const previous = {};
before(async () => { for (const [name, commit] of Object.entries(BUILDS)) previous[name] = await previousBuild(commit); });
after(() => Promise.all(Object.values(previous).map(row => row.dispose())));

/** The new build with the updater's manual-rollback marker present, as setup leaves it. */
class Upgraded extends WorkflowEngine {
  constructor(file, port, notify, probe, now) {
    super(file, port, notify, probe, now, undefined, undefined, undefined, { applying: async () => undefined, updated: async () => true, offlineBackup: async () => 'backup-1' });
  }
}

const split = (ids) => ids.map(([id, from, file]) => ({
  id, title: id, files: file ? [file] : ['src/a', 'src/b'], dependsOn: id.endsWith('2') ? [id.slice(0, -1)] : [], difficulty: '보통', from,
  covers: from.flatMap(u => unit(u).covers),
}));
const FIVE = split([['A', ['A'], 'src/a/one'], ['A2', ['A'], 'src/a/two'], ['B', ['B'], 'src/b'], ['C', ['C'], 'src/c/one'], ['C2', ['C'], 'src/c/two']]);

const STATES = {
  async verifying(t) {
    const x = await delegated(t);
    assert.equal((await x.start({ common: true })).ok, true);
    return { x, reviewer: await x.reviewer(), ready: 3 };
  },
  async resplit(t) {
    const x = await delegated(t);
    assert.equal((await x.start({ common: true })).ok, true);
    const w = await x.f.live(), reviewer = await x.reviewer();
    await x.finish(reviewer, 'result', x.verdict(w.parallel.planVersion, true));
    await x.finish('A', 'plan', planOf(x.base, FIVE));
    assert.equal(x.received(reviewer).length, 2, 'the new version is with the reviewer');
    return { x, reviewer, ready: 3 };
  },
  async canceled(t) {
    const x = await delegated(t);
    assert.equal((await x.start({ common: true })).ok, true);
    const reviewer = await x.reviewer();
    assert.equal((await x.f.engine.recoverParallel({ id: x.f.id, action: 'cancel' })).ok, true);
    return { x, reviewer, ready: 0 };
  },
  async partial(t) {
    const x = await recovering(t);
    return { x, reviewer: null, ready: 2 };
  },
};

for (const [name, commit] of Object.entries(BUILDS)) for (const state of Object.keys(STATES)) {
  test(`AT5 ${state}: new build → ${name} → new build keeps the saved state, sends nothing while rolled back and delivers only what was unprocessed, once`, async t => {
    const { x, reviewer, ready } = await STATES[state](t);
    const { f } = x;
    // A stand-in for the remote: pushing is the user's approval, so its refs must never move.
    const bare = path.join(f.dir, 'origin.git');
    execFileSync('git', ['clone', '--bare', x.repository, bare], { stdio: 'pipe' });
    x.git(x.repository, ['remote', 'add', 'origin', bare]);
    const refs = () => execFileSync('git', ['--git-dir', bare, 'for-each-ref'], { encoding: 'utf8' });
    const familyFile = `${f.dir}/parallel-v3/${f.id}.json`;
    const snap = async () => {
      const raw = await readFile(familyFile);
      const record = JSON.parse(raw);
      return { bytes: createHash('sha256').update(raw).digest('hex'), sent: f.sent.length, created: f.created.length, refs: refs(),
        children: record.children.map(child => child.id).sort(), models: Object.fromEntries(record.children.map(child => [child.branchId, child.execute.config.provider])),
        delegation: JSON.stringify(record.parent.parallel.delegation), generation: record.parent.parallel.delegation.generation };
    };
    const before = await snap();
    // The previous build, restarted twice with ticks, and a late verification answer reaching it.
    const Previous = previous[name].WorkflowEngine;
    await f.restart(undefined, Previous);
    for (let i = 0; i < 2; i++) { await f.engine.tick(); await f.restart(undefined, Previous); }
    if (reviewer) {
      const key = 'late-' + Math.random(), text = block('result', { planReview: { planHash: (await x.f.live())?.parallel?.planVersion ?? 'x'.repeat(64), verdict: 'APPROVED', findings: [] } });
      f.agents.get(reviewer).status = 'idle';
      f.histories.set(reviewer, { text, key, failed: null, messageIds: [] });
      await f.engine.ended(reviewer, key, text, null, '', false, '', false, []);
      await f.settle();
    }
    await f.engine.tick();
    const seen = JSON.parse(await readFile(f.file, 'utf8')).workflows[0];
    assert.equal(seen.status, 'needs_input');
    assert.ok(!seen.parallel && !seen.pending, 'the previous build holds only the protective parent');
    assert.deepEqual(await snap(), before, 'the previous build changed the saved family, sent, created or moved a remote ref');
    // The new build again: the recovery wait is shown, the state is the saved one, and nothing moves before the confirmation.
    await f.restart(undefined, Upgraded);
    const waiting = await f.live();
    assert.equal(waiting.parallel.rollbackRecovery, true);
    assert.deepEqual(JSON.parse(JSON.stringify(waiting.parallel.delegation)), JSON.parse(before.delegation), 'the delegation is the saved one');
    assert.equal(waiting.parallel.delegation.state, state === 'canceled' ? 'expired' : 'active');
    for (let i = 0; i < 2; i++) await f.engine.tick();
    assert.equal(f.sent.length, before.sent);
    assert.equal(f.created.length, before.created);
    const confirmed = await f.engine.recoverParallel({ id: f.id, action: 'confirm' });
    assert.equal(confirmed.ok, true, confirmed.detail);
    assert.equal((await f.live()).parallel.rollbackRecovery, undefined);
    for (let i = 0; i < 2; i++) await f.engine.tick();
    assert.equal(f.sent.length, before.sent, 'the confirmation delivers nothing that was already delivered');
    assert.equal((await snap()).children.join(), before.children.join(), 'the child ids are the same');
    // The unprocessed part, once.
    if (state === 'partial') {
      await x.accept('A');
      await x.accept('B');
      const { C } = await x.children();
      assert.equal(x.received(C.execute.id).length, 1);
    } else if (state === 'canceled') {
      for (const hash of [before.generation, 'late']) {
        const key = 'stale-' + hash, text = block('result', { planReview: { planHash: (await f.live()).parallel.planVersion, verdict: 'APPROVED', findings: [] } });
        f.agents.get(reviewer).status = 'idle';
        f.histories.set(reviewer, { text, key, failed: null, messageIds: [] });
        await f.engine.ended(reviewer, key, text, null, '', false, '', false, []);
        await f.settle();
      }
      assert.equal(Object.keys(await x.children()).length, 0);
      assert.equal(f.sent.length, before.sent);
      assert.equal((await f.live()).parallel.delegation.state, 'expired', 'a cancelled task stays inactive');
    } else {
      const w = await f.live();
      await x.finish(reviewer, 'result', x.verdict(w.parallel.planVersion, false));
      await x.finish('A', 'note');
      const kids = await x.children();
      assert.equal(Object.keys(kids).length, ready);
      for (const child of Object.values(kids)) assert.equal(x.received(child.execute.id).length, 1);
      for (let i = 0; i < 3; i++) await f.engine.tick();
      for (const child of Object.values(kids)) assert.equal(x.received(child.execute.id).length, 1, 'no second delivery');
    }
    assert.equal(refs(), before.refs, 'nothing reached the remote');
    assert.equal(f.notices.filter(e => e.kind === 'completed').length, 0, 'no result was announced');
    assert.ok(choice);
  });
}
