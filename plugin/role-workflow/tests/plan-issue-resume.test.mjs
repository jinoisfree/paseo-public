import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkflowEngine } from '../server/engine.ts';

// REQ-69E0-01: a preserved plan response (planIssue) must never leave the task without a way forward.
// Observations are taken after the resume call returns: port deliveries, pending id/role/prompt, inbox handling.
const NEW = 'REPRO: 보존된 계획의 구현 지시';
const OLD = 'REPRO: 이전 구현 지시';
const DROPPED = '보존했던 계획 응답을 버렸습니다. 진행 중인 요청이 끝나면 계획 담당에게 계획을 다시 요청하세요';
const block = (status, next = NEW) => `<paseo-workflow>${JSON.stringify({
  status, summary: status, next, handoff: '격리 재현', checks: [],
})}</paseo-workflow>`;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'plan-issue-resume-'));
  const file = path.join(dir, 'fixture-db.json');
  const agents = new Map([['A', { id: 'A', workspaceId: 'ws', projectId: 'project', cwd: dir,
    title: 'Plan issue', status: 'idle', archived: false, permission: false, usage: 0,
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
  const finish = async (agentId, status, next = NEW, key = `${status}-${sent.length}`) => {
    const delivery = sent.findLast(row => row.id === agentId);
    const text = block(status, next);
    agents.get(agentId).status = 'idle';
    const h = { text, key, failed: null, messageIds: delivery ? [delivery.messageId] : [] };
    histories.set(agentId, h);
    await engine.ended(agentId, key, text, null, 'fixture goal', false, delivery?.prompt ?? '', false, h.messageIds);
  };
  t.after(async () => { await engine.close(); await rm(dir, { recursive: true, force: true }); });
  const f = {
    id, agents, sent, histories, state, finish, port, get engine() { return engine; },
    /** Replaces the stored task between engine runs, as a restart would load it. */
    rewrite: async (change) => {
      await engine.close();
      const db = JSON.parse(await readFile(file, 'utf8'));
      change(db.workflows[0]);
      await writeFile(file, JSON.stringify(db));
      install();
    },
    /**
     * Reaches a planIssue through the real lifecycle: the planner's continuation is `sent`, then a plan
     * arrives whose delivery cannot be correlated. `phase` "review" first runs one executor turn.
     */
    issue: async (phase = 'plan') => {
      if (phase === 'plan') await finish('A', 'note');
      else {
        await finish('A', 'plan', OLD);
        await engine.control(id, 'pause');
        await finish((await state()).execute.id, 'result');
      }
      await engine.control(id, 'pause');
      await engine.control(id, 'resume');
      const pending = (await state()).pending;
      assert.equal(pending.role, 'plan');
      assert.equal(pending.stage, 'sent');
      const key = 'preserved', text = block('plan');
      agents.get('A').status = 'idle';
      histories.set('A', { key, text, failed: null, messageIds: [] });
      await engine.ended('A', key, text, null, '', false, '추가 지시', false, ['steer']);
      const w = await state();
      assert.equal(w.status, 'needs_input');
      assert.equal(w.planIssue.response.key, key);
      assert.equal(w.planIssue.pendingId, pending.id);
      return { pending, key, text, w };
    },
  };
  return f;
}
const toPlanner = (f, from) => f.sent.slice(from).filter(row => row.id === 'A');
const toExecutor = (f, from, executor) => f.sent.slice(from).filter(row => row.id === executor);
const replan = row => /계획을 다시/.test(row.prompt);

test('REQ-01.AC-01-T1: an unmatched resume keeps the sent pending and the preserved plan', async t => {
  const f = await fixture(t);
  const { pending, key, text } = await f.issue();
  // The latest planner turn is the preserved one and was already handled; its page lacks the pending delivery text.
  await f.rewrite(w => { w.processed.push(key); });
  f.histories.set('A', { key, text: 'older text', failed: null, messageIds: [pending.id] });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  const w = await f.state();
  assert.equal(w.status, 'needs_input');
  assert.equal(w.pending?.id, pending.id);
  assert.equal(w.planIssue?.response.key, key);
  assert.equal(f.sent.length, before);
  // A second resume is still not a dead end: the pending survives again.
  await f.engine.control(f.id, 'resume');
  assert.equal((await f.state()).pending?.id, pending.id);
  assert.equal((await f.state()).planIssue?.response.key, key);
});

test('REQ-01.AC-02-T1: without pending or inbox a resume asks the planner for the plan again, once, with the message', async t => {
  const f = await fixture(t);
  const { key } = await f.issue('review');
  const executor = (await f.state()).execute.id;
  await f.rewrite(w => { w.pending = null; w.inbox = null; });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume', '다시 내줘');
  const w = await f.state();
  assert.equal(w.planIssue, null);
  assert.equal(w.status, 'active');
  const planner = toPlanner(f, before);
  assert.equal(planner.length, 1);
  assert.equal(replan(planner[0]), true);
  assert.match(planner[0].prompt, /다시 내줘/);
  assert.equal(planner[0].messageId, w.pending.id);
  assert.equal(w.pending.role, 'plan');
  assert.equal(toExecutor(f, before, executor).length, 0);
  assert.equal(f.sent.slice(before).some(row => row.prompt.includes(NEW)), false);
  assert.equal(w.processed.includes(key), true, 'the preserved response is never admitted later');
});

test('REQ-01.AC-02b-T1: a same-id pending whose planner moved on is replaced by one re-request', async t => {
  const f = await fixture(t);
  const { pending } = await f.issue('review');
  const executor = (await f.state()).execute.id;
  // The planner's latest turn is a later one that the engine already handled.
  await f.rewrite(w => { w.processed.push('newer'); });
  f.histories.set('A', { key: 'newer', text: block('note'), failed: null, messageIds: [pending.id] });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  const w = await f.state();
  assert.equal(w.planIssue, null);
  assert.notEqual(w.pending.id, pending.id);
  assert.equal(w.pending.role, 'plan');
  const planner = toPlanner(f, before);
  assert.equal(planner.length, 1);
  assert.equal(replan(planner[0]), true);
  assert.equal(planner[0].messageId, w.pending.id);
  assert.equal(toExecutor(f, before, executor).length, 0);
});

test('REQ-01.AC-02c-T1: another executor pending is kept and handled as before', async t => {
  const f = await fixture(t);
  await f.issue('review');
  const executor = (await f.state()).execute.id;
  const running = { id: 'exec-pending', role: 'execute', prompt: '진행 중인 구현 지시', phase: 'execute', stage: 'sent', instruction: true };
  await f.rewrite(w => { w.pending = { ...running }; w.phase = 'execute'; });
  f.agents.get(executor).status = 'running';
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  let w = await f.state();
  assert.equal(w.planIssue, null);
  assert.deepEqual([w.pending?.id, w.pending?.role, w.pending?.prompt], [running.id, running.role, running.prompt]);
  assert.equal(toPlanner(f, before).length, 0);
  assert.equal(toExecutor(f, before, executor).length, 0);
  assert.match(w.detail, new RegExp(DROPPED));
  // The kept instruction's result still leads to the planner's review.
  const text = block('result');
  f.agents.get(executor).status = 'idle';
  f.histories.set(executor, { key: 'exec-result', text, failed: null, messageIds: [running.id] });
  await f.engine.ended(executor, 'exec-result', text, null, '', false, running.prompt, false, [running.id]);
  w = await f.state();
  assert.equal(w.phase, 'review');
  const planner = toPlanner(f, before);
  assert.equal(planner.length, 1);
  assert.equal(replan(planner[0]), false);
  assert.equal(planner[0].prompt.includes(NEW), false);
});

test('REQ-01.AC-02c-T2: another queued planner pending is delivered unchanged, without a second request', async t => {
  const f = await fixture(t);
  await f.issue();
  const queued = { id: 'plan-queued', role: 'plan', prompt: '대기 중인 계획 담당 요청', phase: 'plan', stage: 'queued', instruction: false };
  await f.rewrite(w => { w.pending = { ...queued }; });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  const w = await f.state();
  assert.equal(w.planIssue, null);
  const planner = toPlanner(f, before);
  assert.equal(planner.length, 1);
  assert.equal(planner[0].messageId, queued.id);
  assert.equal(planner[0].prompt.includes(queued.prompt), true);
  assert.equal(planner.filter(replan).length, 0);
  if (w.pending) assert.deepEqual([w.pending.id, w.pending.role, w.pending.prompt], [queued.id, queued.role, queued.prompt]);
});

for (const pendingKind of ['same-id', 'none'])
  test(`REQ-01.AC-02c-${pendingKind === 'same-id' ? 'T3' : 'T4'}: an arrived inbox (${pendingKind} pending) is processed once and never re-requested over`, async t => {
    const f = await fixture(t);
    const { pending } = await f.issue('review');
    const executor = (await f.state()).execute.id;
    const result = { key: 'exec-arrived', agentId: executor, text: block('result'), failed: null, compacted: false,
      canceled: false, reviewerViolation: '', resumed: false, answers: true };
    await f.rewrite(w => {
      w.inbox = { ...result };
      if (pendingKind === 'none') w.pending = null;
      else w.processed.push('newer');
    });
    if (pendingKind === 'same-id') f.histories.set('A', { key: 'newer', text: block('note'), failed: null, messageIds: [pending.id] });
    const before = f.sent.length;
    await f.engine.control(f.id, 'resume');
    const w = await f.state();
    assert.equal(w.planIssue, null);
    assert.equal(w.processed.filter(key => key === result.key).length, 1);
    const planner = toPlanner(f, before);
    assert.equal(planner.filter(replan).length, 0);
    assert.equal(planner.length, 1, 'the result goes on to the planner review exactly once');
    assert.equal(toExecutor(f, before, executor).filter(row => row.prompt.includes(NEW)).length, 0);
  });

test('REQ-01.AC-02d-T1: resuming again keeps the queued re-request and delivers it once', async t => {
  const f = await fixture(t);
  await f.issue();
  await f.rewrite(w => { w.pending = null; w.inbox = null; });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  const first = (await f.state()).pending.id;
  await f.engine.control(f.id, 'resume');
  assert.equal((await f.state()).pending.id, first);
  assert.equal(toPlanner(f, before).length, 1);
});

test('REQ-01.AC-03-T1: a matching history still restores the preserved response', async t => {
  const f = await fixture(t);
  const { pending, key, text } = await f.issue();
  f.histories.set('A', { key, text, failed: null, messageIds: [pending.id] });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  const w = await f.state();
  assert.equal(w.planIssue, null);
  assert.equal(w.lastInstruction, NEW);
  assert.equal(f.sent.slice(before).filter(row => row.prompt.endsWith(`이번 지시:\n${NEW}`)).length, 1);
  assert.equal(toPlanner(f, before).filter(replan).length, 0);
});

test('REQ-01.AC-04-T1: automatic recovery does not release the preserved plan', async t => {
  const f = await fixture(t);
  const { key } = await f.issue();
  await f.engine.configure({ ...await f.engine.settings(), autoResumeTransient: true });
  await f.rewrite(w => {
    w.status = 'paused'; w.pending = null;
    w.transientPause = { role: 'plan', failure: 'temporary', attempts: 0, checksFailed: 0,
      lastCheckedAt: 0, nextCheckAt: 0, firstAt: 0, kind: 'turn', prompt: 'CONTINUE', instruction: false, phase: 'plan' };
  });
  const before = f.sent.length;
  await f.engine.tick();
  const w = await f.state();
  assert.equal(w.planIssue?.response.key, key);
  assert.equal(toPlanner(f, before).filter(replan).length, 0);
});

test('REQ-01.AC-05-T1: a second plan while the first is preserved replaces the preserved response', async t => {
  const f = await fixture(t);
  const { pending, key } = await f.issue();
  const second = 'second', text = block('plan', '두 번째 계획');
  f.agents.get('A').status = 'idle';
  f.histories.set('A', { key: second, text, failed: null, messageIds: [] });
  await f.engine.ended('A', second, text, null, '', false, '또 다른 지시', false, ['steer-2']);
  const w = await f.state();
  assert.equal(w.planIssue.response.key, second);
  assert.equal(w.planIssue.pendingId, pending.id);
  assert.equal(w.processed.includes(key), true, 'the replaced response is never admitted later');
  // The latest response is the one a matching history now restores.
  f.histories.set('A', { key: second, text, failed: null, messageIds: [pending.id] });
  await f.engine.control(f.id, 'resume');
  assert.equal((await f.state()).lastInstruction, '두 번째 계획');
});

// REQ-69E0-14: in the keep state (④: same-id pending, no inbox, the planner's latest turn is the preserved response) a
// resume with a message is the explicit way out; without one the task keeps waiting and says how to get out.
const ESCAPE = '메시지를 붙여 재개하면 보존한 계획 응답을 버리고 계획을 다시 요청합니다';
const NOTE = '사용자의 추가 지시/답변:';
/** The keep state: the planner's latest turn is the preserved response, but its page does not prove the delivery. */
async function keepState(f, phase = 'review') {
  const issued = await f.issue(phase);
  f.histories.set('A', { key: issued.key, text: 'older text', failed: null, messageIds: [issued.pending.id] });
  return issued;
}

for (const unreadable of [false, true])
  test(`REQ-14.AC-01-T${unreadable ? 2 : 1}: a message releases the kept plan and replaces the pending with one re-request${unreadable ? ' (history unreadable)' : ''}`, async t => {
    const f = await fixture(t);
    const { pending, key } = await keepState(f);
    const executor = (await f.state()).execute.id;
    if (unreadable) f.port.history = async () => null;
    const before = f.sent.length;
    await f.engine.control(f.id, 'resume', '계획 다시 내줘');
    const w = await f.state();
    assert.equal(w.planIssue, null);
    assert.equal(w.status, 'active');
    const planner = toPlanner(f, before);
    assert.equal(planner.length, 1);
    assert.equal(replan(planner[0]), true);
    assert.match(planner[0].prompt, /계획 다시 내줘/);
    assert.notEqual(w.pending.id, pending.id, 'the old pending and the re-request never both remain');
    assert.equal(w.pending.role, 'plan');
    assert.equal(planner[0].messageId, w.pending.id);
    assert.equal(toExecutor(f, before, executor).length, 0);
    assert.equal(f.sent.slice(before).some(row => row.prompt.includes(NEW)), false);
    assert.equal(w.processed.includes(key), true, 'the preserved response is marked handled');
  });

test('REQ-14.AC-02-T1: without a message the kept plan stays, and the detail names the way out', async t => {
  const f = await fixture(t);
  const { pending, key } = await keepState(f);
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume');
  const w = await f.state();
  assert.equal(w.status, 'needs_input');
  assert.equal(w.pending?.id, pending.id);
  assert.equal(w.planIssue?.response.key, key);
  assert.ok(w.detail.includes(ESCAPE), w.detail);
  assert.equal(f.sent.length, before);
});

test('REQ-14.AC-03-T1: a matching history with a message keeps the base behaviour (note to the planner, no re-request)', async t => {
  const f = await fixture(t);
  const { pending, key, text } = await f.issue();
  f.histories.set('A', { key, text, failed: null, messageIds: [pending.id] });
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume', '범위를 줄여줘');
  const w = await f.state();
  const executor = w.execute?.id;
  assert.equal(f.sent.slice(before).filter(row => row.prompt.includes(NEW)).length, 0);
  if (executor) assert.equal(toExecutor(f, before, executor).length, 0);
  const planner = toPlanner(f, before);
  assert.equal(planner.length, 1);
  assert.ok(planner[0].prompt.includes(NOTE));
  assert.ok(planner[0].prompt.includes('범위를 줄여줘'));
  assert.equal(f.sent.slice(before).filter(replan).length, 0);
  assert.equal(w.planIssue, null);
  assert.equal(w.processed.filter(item => item === key).length, 1);
});

test('REQ-14.AC-04-T1: automatic recovery does not release the kept plan', async t => {
  const f = await fixture(t);
  const { pending, key } = await keepState(f, 'plan');
  await f.engine.configure({ ...await f.engine.settings(), autoResumeTransient: true });
  await f.rewrite(w => {
    w.status = 'paused';
    w.transientPause = { role: 'plan', failure: 'temporary', attempts: 0, checksFailed: 0,
      lastCheckedAt: 0, nextCheckAt: 0, firstAt: 0, kind: 'turn', prompt: 'CONTINUE', instruction: false, phase: 'plan' };
  });
  const before = f.sent.length;
  await f.engine.tick();
  const w = await f.state();
  assert.equal(w.planIssue?.response.key, key);
  assert.equal(w.pending?.id, pending.id);
  assert.equal(toPlanner(f, before).filter(replan).length, 0);
});

test('REQ-14.AC-05-T1: resuming again after the release keeps the one re-request', async t => {
  const f = await fixture(t);
  await keepState(f);
  const before = f.sent.length;
  await f.engine.control(f.id, 'resume', '계획 다시 내줘');
  const first = (await f.state()).pending.id;
  await f.engine.control(f.id, 'resume');
  assert.equal((await f.state()).pending.id, first);
  assert.equal(toPlanner(f, before).length, 1);
});
