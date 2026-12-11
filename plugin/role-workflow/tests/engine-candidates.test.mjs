import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkflowEngine } from '../server/engine.ts';

// REQ-69E0-11: reproduction tests for the engine candidates that reproduced (A-15; A-14 and A-16 did not reproduce).
const block = (status, next = 'REPRO: 구현 지시') => `<paseo-workflow>${JSON.stringify({
  status, summary: status, next, handoff: '격리 재현', checks: [],
})}</paseo-workflow>`;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'engine-candidates-'));
  const file = path.join(dir, 'fixture-db.json');
  const agents = new Map([['A', { id: 'A', workspaceId: 'ws', projectId: 'project', cwd: dir,
    title: 'Candidate', status: 'idle', archived: false, permission: false, usage: 0,
    config: { provider: 'codex/planner', thinkingOptionId: 'medium' } }]]);
  const sent = [], histories = new Map();
  const port = {
    inspect: async id => agents.get(id) ?? null,
    projectName: async () => 'Fixture', workspaceName: async () => 'Fixture', rename: async () => {},
    quotaAccount: async () => null, quotaAvailable: async () => null,
    history: async id => histories.get(id) ?? { text: '', key: '', messageIds: [], failed: null },
    create: async (w, role, member) => {
      agents.set(member.id, { ...agents.get('A'), id: member.id, config: member.config, status: 'idle' });
      return 'ws';
    },
    send: async (id, prompt, messageId) => {
      sent.push(structuredClone({ id, prompt, messageId }));
      agents.get(id).status = 'running';
    },
  };
  let engine;
  const install = () => { engine = new WorkflowEngine(file, port); };
  install();
  await engine.configure({ ...await engine.settings(), autoPinStarted: false, autoArchivePushed: false,
    autoResumeTransient: false, autoResumeQuota: false, titleMarker: false, maxCycles: 20, maxTurns: 50 });
  const id = await engine.enroll(agents.get('A'), agents.get('A').config, {}, 'federated', true, 2);
  const state = async () => JSON.parse(await readFile(file, 'utf8')).workflows[0];
  const finish = async (agentId, status, next, key = `${status}-${sent.length}`) => {
    const delivery = sent.findLast(row => row.id === agentId);
    const text = block(status, next);
    agents.get(agentId).status = 'idle';
    const h = { text, key, failed: null, messageIds: delivery ? [delivery.messageId] : [] };
    histories.set(agentId, h);
    await engine.ended(agentId, key, text, null, 'fixture goal', false, delivery?.prompt ?? '', false, h.messageIds);
  };
  t.after(async () => { await engine.close(); await rm(dir, { recursive: true, force: true }); });
  return {
    id, agents, sent, histories, state, finish, get engine() { return engine; },
    rewrite: async (change) => {
      await engine.close();
      const db = JSON.parse(await readFile(file, 'utf8'));
      change(db.workflows[0]);
      await writeFile(file, JSON.stringify(db));
      install();
    },
  };
}

test('A-15: an archived conversation stops the tick; the rest of the step does not overwrite the pause', async t => {
  const f = await fixture(t);
  await f.finish('A', 'plan');
  const w = await f.state();
  assert.equal(w.pending.role, 'execute');
  assert.equal(w.pending.stage, 'sent');
  // The executor's turn for that instruction already ended and was seen, so recovery would stop the flow on its own.
  await f.rewrite(row => { row.processed.push('executor-done'); });
  f.agents.get(w.execute.id).status = 'idle';
  f.histories.set(w.execute.id, { key: 'executor-done', text: block('result'), failed: null, messageIds: [w.pending.id] });
  f.agents.get('A').archived = true;
  await f.engine.tick();
  const after = await f.state();
  assert.equal(after.status, 'paused');
  assert.equal(after.detail, '연결된 대화가 보관되었거나 없어 자동 진행을 멈췄습니다.');
  assert.equal(after.pending?.id, w.pending.id, 'the archived pause leaves the outstanding instruction as it was');
});
