// Shared scenarios for REQ-69E0-16 (wait cards). The same code captured the stored key sets at
// f79a8fa (wait-card-keys-base.json) and drives the changed build in AC-07-T1, so both runs reach
// the same waiting state.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { world, document, answerMain } from '../follow-up-fixture.mjs';
import { block } from '../brainstorm-fixture.mjs';

export const PUSH_TARGET = { repository: '', remote: 'origin', branch: 'main', commit: 'a'.repeat(40) };

/** A contract 9 federated job whose planner declared a follow-up outside the delegation: the follow-up waits at `scope`. */
export async function followUpScopeWait(t, options = {}) {
  const x = await world('general', t, options);
  const doc = await document(x.f, 'b.md', 'b-본문');
  await x.submit([doc], 'B 지시', 'outside');
  await x.verdictFor(false, 'within');
  await x.record();
  await x.f.engine.tick();
  return x;
}

/** A contract 9 federated job whose planner reports push targets and waits for the push approval. */
export async function pushApprovalWait(t, options = {}) {
  const x = await world('general', t, options);
  const { f } = x;
  // Push targets resolve through the repository probe; the fixture world has none, so the scenario names its own checkout.
  f.engine.probe = { repository: async dir => dir };
  const w = await f.live(), agent = w.plan;
  f.agents.get(agent.id).status = 'idle';
  const key = `push-wait-${f.sent.length}`;
  const text = `푸시 승인을 기다립니다.\n${block('input', { summary: '푸시 승인 대기', next: '푸시 승인 대기', repositories: [f.dir], pushTargets: [{ ...PUSH_TARGET, repository: f.dir }] })}`;
  const messageId = w.pending?.id;
  f.histories.set(agent.id, { text, key, failed: null, messageIds: messageId ? [messageId] : [] });
  await f.engine.ended(agent.id, key, text, null, '', false, '', false, messageId ? [messageId] : []);
  await f.settle();
  return x;
}

/** Every key path of a JSON value (nested, values dropped). Array items share the `[]` segment. */
export function keySet(value, prefix = '') {
  const keys = new Set();
  const walk = (node, at) => {
    if (Array.isArray(node)) { for (const item of node) walk(item, `${at}[]`); return; }
    if (node && typeof node === 'object') {
      for (const [name, child] of Object.entries(node)) {
        const next = at ? `${at}.${name}` : name;
        keys.add(next);
        walk(child, next);
      }
    }
  };
  walk(value, prefix);
  return [...keys].sort();
}

/** The stored shape of a scenario: the workflow row of state.json and every follow-up authority file. */
export async function storedShape(x) {
  const { f } = x;
  const row = JSON.parse(await readFile(f.file, 'utf8')).workflows.find(w => w.id === f.id);
  const vault = path.join(path.dirname(f.file), 'follow-up');
  const files = [];
  const visit = async dir => {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.name.endsWith('.json')) files.push(JSON.parse(await readFile(full, 'utf8')));
    }
  };
  await visit(vault);
  const authority = new Set();
  for (const file of files) for (const key of keySet(file)) authority.add(key);
  return { workflow: keySet(row), followUpAuthority: [...authority].sort() };
}
