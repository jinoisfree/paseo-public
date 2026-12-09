import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture } from './brainstorm-fixture.mjs';
import { previousBuild } from './previous-build.mjs';
import { example } from './design-plans-fixture.mjs';

const BASE = '0eb04562fe2de0bd6b9ff8fda7edd737a24b6378';
let previous, Previous;
before(async () => { previous = await previousBuild(BASE); Previous = previous.WorkflowEngine; });
after(() => previous.dispose());

const asked = f => f.sent.filter(s => s.id === 'A');
const brainstorm = async t => {
  const f = await fixture(t, { mode: 'undecided', contract: 9 });
  await f.say('브레인스토밍');
  await f.say('', 'note', { designPlans: example() });
  return f;
};

test('AT1-13 a previous build reads a brainstorm with stored plans without sending, creating or keeping the plans', async t => {
  const f = await brainstorm(t);
  assert.equal((await f.state()).designPlans.plans.parallel.branches.length, 3);
  const sentBefore = f.sent.length;
  await f.restart(undefined, Previous);
  for (let i = 0; i < 2; i++) { await f.engine.tick(); await f.restart(undefined, Previous); }
  await f.engine.tick();
  const old = (await f.state());
  // The stored plans are not state the previous build can act on: it drops the key and starts nothing.
  assert.equal(old.designPlans, undefined);
  assert.equal(old.mode, 'undecided');
  assert.equal(old.brainstorm, true);
  assert.equal(f.sent.length, sentBefore);
  assert.equal(f.created.length, 0);
  // Back on the new build nothing is chosen for the user and nothing is offered that does not exist.
  await f.restart(); await f.engine.tick();
  const view = (await f.engine.list()).workflows[0];
  assert.equal(view.mode, 'undecided');
  assert.equal((await f.engine.selectMode(f.id, 'general')).ok, false);
  assert.equal(asked(f).length, 0);
  // The planner can submit its plans again and the screen follows.
  await f.say('', 'note', { designPlans: example() });
  assert.equal((await f.engine.selectMode(f.id, 'general')).ok, true);
});

test('AT1-13 after the parallel choice a previous build sees only the protective parent and sends nothing', async t => {
  const f = await brainstorm(t);
  assert.equal((await f.engine.selectMode(f.id, 'parallel')).ok, true);
  const sentBefore = f.sent.length;
  await f.restart(undefined, Previous);
  await f.engine.tick();
  await f.restart(undefined, Previous);
  await f.engine.tick();
  const old = JSON.parse(await readFile(f.file, 'utf8')).workflows[0];
  assert.equal(old.status, 'needs_input');
  assert.ok(!old.pending && !old.parallel && !old.execute);
  assert.equal(f.sent.length, sentBefore);
  assert.equal(f.created.length, 0);
});
