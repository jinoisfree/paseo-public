import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { world, document } from './follow-up-fixture.mjs';

// AT6-01 (screen): the real card renders the five steps in the order the engine actually went through them.
test('follow-up card shows the real progress at both widths, and its one action calls the RPC', { timeout: 90000 }, async t => {
  const x = await world('general', t), { f } = x;
  const doc = await document(f, 'b.md', 'b-본문');
  const views = [];
  const snap = async label => {
    const row = (await f.engine.list()).workflows.find(w => w.id === f.id);
    views.push({ label, view: structuredClone(row.followUp) });
  };
  await x.submit([doc], 'B 지시'); await snap('request saved + reviewer received');
  await x.verdictFor(true); await snap('revising');
  await writeFile(doc, 'c-본문');
  await x.resubmit([doc], 'C 지시'); await snap('second version to reviewer');
  await x.verdictFor(false); await snap('approved, planner records');
  await x.record(); await f.engine.tick(); await snap('delivered');
  const steps = views.map(row => row.view.step);
  assert.deepEqual(steps, [1, 2, 1, 2, 4], 'the engine reports the steps it really passed');

  const bundle = await build({ stdin: { contents: `
import React from 'react';import {createRoot} from 'react-dom/client';import {FollowUpCard} from './client/follow-up-card';
window.calls=[];
function App(){const [view,setView]=React.useState(window.view);window.show=v=>setView(v);return <FollowUpCard id="job" view={view} onChanged={()=>{}}/>;}
createRoot(document.getElementById('root')).render(<App/>);
`, resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: { 'react-native': 'react-native-web' }, plugins: [{ name: 'sdk', setup(b) {
      b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ contents: a.path.endsWith('/client') ? 'export const useRpc=()=>async input=>{window.calls.push(input);return {ok:true,detail:""};};' : 'export const defineRpc=x=>x;' }));
    } }] });
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(view => { window.view = view; }, views[0].view);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const shown = [];
    for (const row of views) {
      await page.evaluate(view => window.show(view), row.view);
      await page.getByTestId('follow-up-card').waitFor();
      const lit = await page.evaluate(() => [0, 1, 2, 3, 4].filter(i => document.querySelector(`[data-testid="follow-up-step-${i}"]`).textContent.startsWith('●')).length - 1);
      shown.push(lit);
      const title = await page.getByTestId('follow-up-title').textContent();
      assert.ok(title.includes(`세대 ${row.view.generation}`) && title.includes(`${row.view.round}/${row.view.maxRounds}회`));
    }
    assert.deepEqual(shown, steps, `the card at ${width}px lights exactly the steps the engine reported`);
    const labels = await page.evaluate(() => [0, 1, 2, 3, 4].map(i => document.querySelector(`[data-testid="follow-up-step-${i}"]`).textContent.replace(/^[●○] /, '')));
    assert.deepEqual(labels, ['재검토 요청 저장', '검토자 수신', '계획 보완 중', '통과 기록', '구현 담당 수신']);
    // A waiting generation shows its reason and exactly the offered action.
    await page.evaluate(view => window.show(view), { ...views[0].view, stage: 'scope', reason: '범위 밖입니다', action: '이 변경을 승인하거나 거절하세요.', step: 3 });
    await page.getByTestId('follow-up-reason').waitFor();
    await page.getByRole('button', { name: '이 변경 승인' }).click();
    assert.deepEqual(await page.evaluate(() => window.calls), [{ id: 'job', action: 'approve', expect: { generation: views[0].view.generation, stage: 'scope', hash: views[0].view.hash } }]);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

/** Reads the follow-up card's buttons in document order: name, computed box, text weight and the boxes overlapping. */
const followUpButtons = page => page.evaluate(() => {
  const card = document.querySelector('[data-testid="follow-up-card"]');
  const buttons = [...card.querySelectorAll('[role="button"]')].map(element => {
    const style = getComputedStyle(element);
    const text = [...element.querySelectorAll('*')].find(child => child.children.length === 0) ?? element;
    const rect = element.getBoundingClientRect();
    return { name: element.textContent, element, rect,
      border: Math.min(...['Top', 'Right', 'Bottom', 'Left'].map(side => parseFloat(style[`border${side}Width`]))),
      padding: Math.min(...['Top', 'Right', 'Bottom', 'Left'].map(side => parseFloat(style[`padding${side}`]))),
      weight: getComputedStyle(text).fontWeight,
      shape: { padding: ['Top', 'Right', 'Bottom', 'Left'].map(side => style[`padding${side}`]).join(' '),
        radius: style.borderTopLeftRadius, background: style.backgroundColor } };
  });
  const overlaps = [];
  for (const [i, a] of buttons.entries()) for (const b of buttons.slice(i + 1)) {
    const x = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
    const y = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
    if (x > 0 && y > 0) overlaps.push(`${a.name} / ${b.name}`);
  }
  return { overlaps, buttons: buttons.map(({ element, rect, ...rest }) => ({ ...rest, width: rect.width, height: rect.height })) };
});

/** REQ-20.AC-01-T1 / AC-03-T1 on what `followUpButtons` read: bordered, padded, apart; cancel last and light, primary bold. */
function assertFollowUpButtons({ overlaps, buttons }, { stage, primary, width }) {
  const where = `${stage} at ${width}px`;
  const names = buttons.map(b => b.name);
  assert.deepEqual(names, [primary, ...(stage === 'scope' ? ['거절'] : []), '검토 취소'], `${where}: cancel is the last button`);
  for (const b of buttons) {
    assert.ok(b.border > 0, `${where}: ${b.name} has a border (${b.border})`);
    assert.ok(b.padding > 0, `${where}: ${b.name} has padding (${b.padding})`);
    assert.ok(b.width > 0 && b.height > 0, `${where}: ${b.name} is drawn`);
  }
  assert.deepEqual(overlaps, [], `${where}: no two buttons overlap`);
  assert.equal(buttons[0].weight, '700', `${where}: the primary action is bold`);
  assert.equal(buttons.at(-1).weight, '400', `${where}: cancel is not emphasised`);
}

// REQ-20 (screen): on the workflow dashboard the follow-up actions are drawn as the dashboard's own buttons.
test('REQ-20.AC-01-T1 / AC-03-T1: dashboard follow-up actions are bordered dashboard buttons, cancel last and light', { timeout: 90000 }, async t => {
  const root = path.resolve(import.meta.dirname, '..');
  const bundle = await build({ stdin: { contents: `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import contribute from './index.client';
import { settingsSchema, status, workflowViewSchema } from './shared/contracts';
const steps = ['재검토 요청 저장', '검토자 수신', '계획 보완 중', '통과 기록', '구현 담당 수신'];
window.calls = [];
window.setStage = stage => {
  window.state = { settings: settingsSchema.parse({}), settingsRevision: 0, federation: { available: true, reason: null }, error: null, devices: 0,
    runtimeCopy: { state: 'ok', root: null, branch: null, dirty: 0, ahead: 0, worktrees: 0, reasons: [] },
    workflows: [workflowViewSchema.parse({ id: 'job', number: 1, title: '작업', cwd: '/example/repo', mode: 'federated', contract: 10,
      status: 'active', phase: 'execute', cycles: 0, turns: 0, detail: '진행', updatedAt: '2026-12-11', planAgentId: 'planner',
      executeAgentId: 'executor', planGeneration: 1, executeGeneration: 1, planCompactions: 0, executeCompactions: 0, planUsage: null,
      executeUsage: null, automatic: true,
      followUp: { generation: 2, stage, round: 1, maxRounds: 3, hash: 'f'.repeat(64), path: '/example/follow-up.md', reason: stage + ' 사유', action: '', step: 3, steps } })] };
};
const handlers = {
  'workflow.status': async () => status.output.parse(window.state),
  'workflow.follow-up-action': async input => { window.calls.push(input); return { ok: true, detail: '' }; },
  'workflow.models': async () => ({ models: [], error: null }),
  'workflow.review-options': async () => ({ providers: [] }),
};
window.rpc = new Proxy(handlers, { get: (target, name) => target[name] ?? (async () => { throw new Error('unexpected ' + String(name)); }) });
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff', surface1: '#eee',
  surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070' } };
const screens = new Map();
const rpc = (contract, input) => window.rpc[contract.name](input);
const client = new Proxy({ rpc, openScreen: () => {}, addScreen: item => { screens.set(item.id, item); return () => screens.delete(item.id); },
  paseo: { agents: { list: async () => ({ subscription: { subscribe: () => {} } }) } } },
  { get: (target, name) => target[name] ?? (() => () => {}) });
contribute(client);
const Dashboard = screens.get('workflow').Component;
function App() {
  const [n, setN] = useState(0);
  window.show = () => setN(x => x + 1);
  return n ? <Dashboard key={n} params={{}} theme={theme} host={{ id: 'test', label: 'test' }} layout={{ compact: true, platform: 'web' }} navigation={{ openAgent: () => {} }} /> : null;
}
createRoot(document.getElementById('root')).render(<App />);
`, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: { 'react-native': 'react-native-web' }, plugins: [{ name: 'sdk', setup(b) {
      b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client(?:\/react-native|\/ui)?)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ resolveDir: root, contents: {
        '@getpaseo/plugin': 'export const defineRpc = contract => contract;',
        '@getpaseo/plugin/client': 'export const useRpc = contract => window.rpc[contract.name];',
        '@getpaseo/plugin/client/react-native': 'export { ScrollView, TextInput } from "react-native-web";',
        '@getpaseo/plugin/client/ui': 'export const SidebarRow = () => null;',
      }[a.path] }));
    } }] });
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(10_000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    for (const [stage, primary] of [['scope', '이 변경 승인'], ['limit', '검증 1회 더'], ['blocked', '다시 시도']]) {
      await page.evaluate(stage => { window.setStage(stage); window.show(); }, stage);
      await page.getByText(`${stage} 사유`, { exact: true }).waitFor();
      await page.getByRole('button', { name: primary, exact: true }).waitFor();
      const read = await followUpButtons(page);
      assertFollowUpButtons(read, { stage, primary, width });
      const borders = await page.getByTestId('follow-up-card').getByRole('button')
        .evaluateAll(buttons => buttons.map(button => getComputedStyle(button).borderTop));
      assert.deepEqual(borders, read.buttons.map(() => '1px solid rgb(170, 170, 170)'), 'dashboard keeps its own unaccented border');
      // Same shape as the dashboard's other buttons: the plan conversation button beside the card.
      const other = await page.evaluate(() => {
        const element = [...document.querySelectorAll('[data-testid="workflow-job"] [role="button"]')].find(b => b.textContent.startsWith('기획·설계·검증'));
        const style = getComputedStyle(element);
        return { padding: ['Top', 'Right', 'Bottom', 'Left'].map(side => style[`padding${side}`]).join(' '), radius: style.borderTopLeftRadius, background: style.backgroundColor };
      });
      for (const b of read.buttons) assert.deepEqual(b.shape, other, `${stage} at ${width}px: ${b.name} uses the dashboard button shape`);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
});

/** Bundles a page around `contents` with a fake SDK whose RPCs are `window.rpc[name]`, serves it and opens a browser. */
async function fakeRpcPage(t, contents) {
  const root = path.resolve(import.meta.dirname, '..');
  const bundle = await build({ stdin: { contents, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: { 'react-native': 'react-native-web' }, plugins: [{ name: 'sdk', setup(b) {
      b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ resolveDir: root, contents: a.path.endsWith('/client')
        ? 'export const useRpc = contract => window.rpc[contract.name];' : 'export const defineRpc = contract => contract;' }));
    } }] });
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  return { browser, url: `http://127.0.0.1:${server.address().port}` };
}

// The follow-up actions' calls are recorded; `window.reply` is what the server answers (it may be a promise to hold the card busy).
const FOLLOW_UP_RPC = `
window.calls = [];
window.reply = { ok: true, detail: '' };
window.rpc = { 'workflow.follow-up-action': async input => { window.calls.push(input); return await window.reply; } };
`;
const STEPS = ['재검토 요청 저장', '검토자 수신', '계획 보완 중', '통과 기록', '구현 담당 수신'];
const HASH = 'e'.repeat(64);
const baseView = (stage, extra = {}) => ({ generation: 3, stage, round: 2, maxRounds: 2, hash: HASH, path: '/example/follow-up.md',
  reason: `${stage} 사유`, action: '', step: 2, steps: STEPS, ...extra });
const cardButtons = page => page.evaluate(() => [...document.querySelector('[data-testid="follow-up-card"]').querySelectorAll('[role="button"]')].map(b => b.textContent));
const SKIP_WARNING = '검증하지 않은 계획을 구현 담당에게 전달합니다. 미검증으로 기록됩니다. 범위가 바뀌었으면 승인을 한 번 더 묻습니다.';

// design-stage3 U2 (C-6, E-4): the new exits appear only when the view offers them; skip is sent only after its confirmation.
test('U2: follow-up card offers skip (after confirmation), renew, waiting retry and the blocked verdict only when the view says so', { timeout: 90000 }, async t => {
  const { browser, url } = await fakeRpcPage(t, `
import React from 'react';import {createRoot} from 'react-dom/client';import {FollowUpCard} from './client/follow-up-card';
${FOLLOW_UP_RPC}
function App(){const [view,setView]=React.useState(null);window.show=v=>setView(v);return view ? <FollowUpCard id="job" view={view} onChanged={()=>{}}/> : null;}
createRoot(document.getElementById('root')).render(<App/>);
`);
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(10_000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => typeof window.show === 'function');
    // Waits two frames so the card has drawn the view before it is read.
    const show = view => page.evaluate(view => { window.calls = []; window.reply = { ok: true, detail: '' }; window.show(view);
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); }, view);
    const expectOf = stage => ({ generation: 3, stage, hash: HASH });
    const calls = () => page.evaluate(() => window.calls);
    const absent = async (...ids) => { for (const id of ids) assert.equal(await page.getByTestId(id).count(), 0, `${id} is not shown at ${width}px`); };

    // Without the new fields the card is the earlier one.
    for (const [stage, names] of [['limit', ['검증 1회 더', '검토 취소']], ['blocked', ['다시 시도', '검토 취소']], ['scope', ['이 변경 승인', '거절', '검토 취소']], ['revising', ['검토 취소']]]) {
      await show(baseView(stage));
      await page.getByText(`${stage} 사유`, { exact: true }).waitFor();
      assert.deepEqual(await cardButtons(page), names, `${stage} at ${width}px without new fields`);
      await absent('follow-up-button-skip', 'follow-up-button-renew', 'follow-up-waiting', 'follow-up-blocked-verdict', 'follow-up-skip-confirmation');
    }
    // The existing buttons carry their design testIDs.
    await show(baseView('scope'));
    for (const id of ['approve', 'reject', 'cancel']) await page.getByTestId(`follow-up-button-${id}`).waitFor();
    await show(baseView('limit'));
    await page.getByTestId('follow-up-button-extra').waitFor();
    await show(baseView('blocked'));
    await page.getByTestId('follow-up-button-retry').waitFor();

    // skippable + blockedVerdict: the verdict is named, skip asks first, cancelling sends nothing.
    await show(baseView('blocked', { skippable: true, blockedVerdict: true }));
    await page.getByTestId('follow-up-blocked-verdict').waitFor();
    assert.match(await page.getByTestId('follow-up-blocked-verdict').textContent(), /^검토자가 차단한 계획입니다\./);
    assert.deepEqual(await cardButtons(page), ['다시 시도', '검증 없이 전달', '검토 취소']);
    await page.getByTestId('follow-up-button-skip').click();
    await page.getByTestId('follow-up-skip-confirmation').waitFor();
    assert.equal(await page.getByTestId('follow-up-skip-warning').textContent(), `검토자가 차단한 계획입니다. ${SKIP_WARNING}`);
    assert.deepEqual(await calls(), [], 'pressing skip alone sends nothing');
    await page.getByTestId('follow-up-skip-cancel').click();
    await page.getByTestId('follow-up-button-skip').waitFor();
    await absent('follow-up-skip-confirmation');
    assert.deepEqual(await calls(), [], 'cancelling the confirmation sends nothing');
    await page.getByTestId('follow-up-button-skip').click();
    await page.getByTestId('follow-up-skip-confirm').click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual(await calls(), [{ id: 'job', action: 'skip', expect: expectOf('blocked') }]);
    await page.getByTestId('follow-up-button-skip').waitFor();

    // Without a BLOCKED verdict the warning has no prefix.
    await show(baseView('limit', { skippable: true }));
    await page.getByTestId('follow-up-button-skip').click();
    assert.equal(await page.getByTestId('follow-up-skip-warning').textContent(), SKIP_WARNING);
    await absent('follow-up-blocked-verdict');
    await page.getByTestId('follow-up-skip-cancel').click();

    // A refusal is shown and the choice can be made again.
    await show(baseView('limit', { skippable: true }));
    await page.evaluate(() => { window.reply = { ok: false, detail: '준비 중' }; });
    await page.getByTestId('follow-up-button-skip').click();
    await page.getByTestId('follow-up-skip-confirm').click();
    await page.getByText('준비 중', { exact: true }).waitFor();
    await page.getByTestId('follow-up-button-skip').click();
    await page.getByTestId('follow-up-skip-confirm').click();
    await page.waitForFunction(() => window.calls.length === 2);
    assert.deepEqual(await calls(), [1, 2].map(() => ({ id: 'job', action: 'skip', expect: expectOf('limit') })));

    // renewable: the button sends renew at once; while the answer is pending every button is disabled and a second press sends nothing.
    await show(baseView('limit', { renewable: true }));
    assert.deepEqual(await cardButtons(page), ['검증 1회 더', '새 검증 대화로 다시', '검토 취소']);
    await page.evaluate(() => { window.reply = new Promise(resolve => { window.release = () => resolve({ ok: false, detail: '준비 중' }); }); });
    await page.getByTestId('follow-up-button-renew').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="follow-up-button-renew"]').getAttribute('aria-disabled') === 'true');
    await page.getByTestId('follow-up-button-renew').click({ force: true });
    await page.getByTestId('follow-up-button-cancel').click({ force: true });
    assert.deepEqual(await calls(), [{ id: 'job', action: 'renew', expect: expectOf('limit') }]);
    await page.evaluate(() => window.release());
    await page.getByText('준비 중', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="follow-up-button-renew"]').getAttribute('aria-disabled') !== 'true');

    // waiting: the planner owes a plan; the text and retry are shown in a stage that otherwise offers neither.
    await show(baseView('revising', { waiting: true, skippable: true, renewable: true }));
    assert.equal(await page.getByTestId('follow-up-waiting').textContent(), '계획 담당의 새 계획을 기다리는 중입니다. 계획 담당 대화에서 보완 계획을 내게 하거나 아래에서 고르세요.');
    assert.deepEqual(await cardButtons(page), ['다시 시도', '검증 없이 전달', '새 검증 대화로 다시', '검토 취소']);
    await page.getByTestId('follow-up-button-retry').click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual(await calls(), [{ id: 'job', action: 'retry', expect: expectOf('revising') }]);
    // blocked + waiting keeps one retry.
    await show(baseView('blocked', { waiting: true }));
    assert.deepEqual(await cardButtons(page), ['다시 시도', '검토 취소']);

    assert.deepEqual(errors, []);
    await page.close();
  }
});

// design-stage3 C-6: the plan conversation's wait card is the same card, so it offers the same exits with its pinned wait.
test('U2: the timeline wait card shows skip and renew and sends them for the wait it was posted for', { timeout: 90000 }, async t => {
  const { browser, url } = await fakeRpcPage(t, `
import React from 'react';import {createRoot} from 'react-dom/client';import {FollowUpWaitCard} from './client/wait-cards';
${FOLLOW_UP_RPC}
window.rpc['workflow.status'] = async () => ({ workflows: [{ id: 'job', followUp: window.followUp }] });
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa' } };
createRoot(document.getElementById('root')).render(<FollowUpWaitCard item={{ data: { workflowId: 'job', generation: 3, stage: 'limit', hash: '${HASH}' } }} theme={theme} />);
`);
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(view => { window.followUp = view; }, baseView('limit', { skippable: true, renewable: true, blockedVerdict: true }));
  await page.goto(url);
  await page.getByTestId('follow-up-wait-card').waitFor();
  await page.getByTestId('follow-up-button-skip').waitFor();
  assert.deepEqual(await cardButtons(page), ['검증 1회 더', '검증 없이 전달', '새 검증 대화로 다시', '검토 취소']);
  await page.getByTestId('follow-up-blocked-verdict').waitFor();
  await page.getByTestId('follow-up-button-skip').click();
  assert.equal(await page.getByTestId('follow-up-skip-warning').textContent(), `검토자가 차단한 계획입니다. ${SKIP_WARNING}`);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.getByTestId('follow-up-skip-confirm').click();
  await page.waitForFunction(() => window.calls.length === 1);
  await page.getByTestId('follow-up-button-renew').click();
  await page.waitForFunction(() => window.calls.length === 2);
  const pinned = { generation: 3, stage: 'limit', hash: HASH };
  assert.deepEqual(await page.evaluate(() => window.calls), [{ id: 'job', action: 'skip', expect: pinned }, { id: 'job', action: 'renew', expect: pinned }]);
  assert.deepEqual(errors, []);
  await page.close();
});
