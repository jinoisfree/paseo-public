import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { previousBuild } from './previous-build.mjs';
import { delegated, choice } from './parallel-delegation-fixture.mjs';

let previous, Previous;
before(async () => { previous = await previousBuild('0eb04562fe2de0bd6b9ff8fda7edd737a24b6378'); Previous = previous.WorkflowEngine; });
after(() => previous.dispose());

test('AT3-12 a previous build sees only the protective parent of a delegated family and leaves the delegation untouched', async t => {
  const x = await delegated(t);
  assert.equal((await x.start({ common: true })).ok, true);
  const family = `${x.f.dir}/parallel-v3/${x.f.id}.json`;
  const digest = async () => createHash('sha256').update(await readFile(family)).digest('hex');
  const bytes = await digest(), sent = x.f.sent.length, created = x.f.created.length;
  await x.f.restart(undefined, Previous);
  for (let i = 0; i < 2; i++) { await x.f.engine.tick(); await x.f.restart(undefined, Previous); }
  const seen = JSON.parse(await readFile(x.f.file, 'utf8')).workflows[0];
  assert.equal(seen.status, 'needs_input');
  assert.ok(!seen.parallel && !seen.pending);
  assert.equal(x.f.sent.length, sent);
  assert.equal(x.f.created.length, created);
  assert.equal(await digest(), bytes, 'the family file, with its delegation, is byte-identical');
  await x.f.restart();
  assert.equal((await x.f.live()).parallel.delegation.state, 'active');
  assert.ok(choice);
});
