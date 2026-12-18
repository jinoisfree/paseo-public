import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { BLINK_MS } from '../shared/executor-picker.ts';

// Observes the real development start form (contract 11) in a browser with fake RPCs: which row blinks next,
// the per-field status boxes and the line that says why '개발 시작' is off. Everything is in memory; no files are written.
const WARNING = 'rgb(224, 160, 32)', BORDER = 'rgb(85, 85, 85)', SUCCESS = 'rgb(34, 170, 85)';
const TOO_LONG = '요청 범위를 16,000자 이내로 줄여 주세요.';

let server, browser, url;
before(async () => {
  const bundle = await build({ stdin: { contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {DevelopmentStart} from './client/development-start';
import {AccessibilityInfo} from 'react-native';
window.motionReads=0;
const readMotion=AccessibilityInfo.isReduceMotionEnabled.bind(AccessibilityInfo);
AccessibilityInfo.isReduceMotionEnabled=()=>readMotion().then(value=>{window.motionReads++;return value;});
const q=new URLSearchParams(location.search);
// Worker and branch models offer two thinking options each, so the model row and the thinking row come one after the other.
const catalogs={
  codex:[{id:'builder',label:'Builder',thinkingOptions:[{id:'low',label:'Low'},{id:'high',label:'High'}]},{id:'other',label:'Other',thinkingOptions:[{id:'low',label:'Low'},{id:'high',label:'High'}]}],
  claude:[{id:'writer',label:'Writer',thinkingOptions:[{id:'mid',label:'Mid'},{id:'max',label:'Max'}]}],
};
window.calls=[];
window.hold=q.has('hold');
const handlers={
  'workflow.current-delegation-support':async()=>({supported:q.get('support')==='yes'}),
  'workflow.models':async({provider})=>({models:catalogs[provider],error:null}),
  // The review model has a catalog default thinking, so picking it fills the thinking too.
  'workflow.review-options':async()=>({providers:[{provider:'claude',mode:'plan',reason:null,models:[{id:'reviewer',label:'Reviewer',reason:null,thinkingOptions:[{id:'quick',label:'Quick'},{id:'deep',label:'Deep',isDefault:true}]}]}]}),
  'workflow.start-development':input=>{window.calls.push({rpc:'workflow.start-development',input});
    return window.hold?new Promise(resolve=>{window.release=()=>resolve({ok:true,detail:'시작'});}):Promise.resolve({ok:true,detail:'시작'});},
};
window.rpc=new Proxy(handlers,{get:(target,name)=>target[name]??(async input=>{window.calls.push({rpc:name,input});throw new Error('unexpected '+String(name));})});
window.w={id:'fresh',contract:11,mode:'undecided',status:'active',startScope:'',turns:0,heldApproval:null,
  plannerAgent:{provider:q.get('planner')??'claude',model:'planner',thinking:'high'}};
const theme={colors:{surface0:'#111',surface1:'#181818',surface2:'#222',border:'#555',foreground:'#eee',foregroundMuted:'#aaa',accent:'#3366ff',accentForeground:'#ffffff',statusSuccess:'#22aa55',statusWarning:'#e0a020',statusDanger:'#d33'}};
function App(){const[w]=useState(window.w);return <DevelopmentStart workflow={w} theme={theme} advice={window.advice} onChanged={()=>{}}/>;}
window.root=createRoot(document.getElementById('root'));window.root.render(<App/>);
`, resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', alias: { 'react-native': 'react-native-web' },
    plugins: [{ name: 'sdk', setup(b) { b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client(?:\/react-native)?)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ resolveDir: path.resolve(import.meta.dirname, '..'), contents: {
        '@getpaseo/plugin': 'export const defineRpc=x=>x;',
        '@getpaseo/plugin/client': 'export const useRpc=c=>window.rpc[c.name];',
        '@getpaseo/plugin/client/react-native': 'export { ScrollView, TextInput } from "react-native-web";',
      }[a.path] })); } }] });
  server = createServer((req, res) => { res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html'); res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = query => `http://127.0.0.1:${server.address().port}?${query}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); await new Promise(r => server ? server.close(r) : r()); });

const waitUntil = async (page, predicate, arg, label) => {
  for (let n = 0; n < 300; n++) {
    if (await page.evaluate(predicate, arg)) return;
    await delay(10);
  }
  assert.fail(`timed out: ${label}`);
};
// Every emphasized control as "<field box>/<name>": buttons by their text, the scope input by its label.
const focused = page => page.evaluate(() => [...document.querySelectorAll('[data-testid="picker-focus"]')].map(el => {
  const zone = el.parentElement?.closest('[data-testid="development-worker"],[data-testid="development-branch-default"],[data-testid="plan-review-picker"]');
  return `${zone ? zone.dataset.testid + '/' : ''}${el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? 'textbox:' + el.getAttribute('aria-label') : el.innerText}`;
}).sort());
const expectFocus = async (page, expected, label) => {
  const want = [...expected].sort();
  for (let n = 0; n < 300; n++) {
    if (JSON.stringify(await focused(page)) === JSON.stringify(want)) return;
    await delay(10);
  }
  assert.deepEqual(await focused(page), want, label);
};
const missingLine = page => page.evaluate(() => document.querySelector('[data-testid="start-missing"]')?.innerText ?? null);
const expectMissing = async (page, names, label) => {
  const want = names.length ? `먼저 고를 것: ${names.join(', ')}` : null;
  for (let n = 0; n < 300; n++) {
    if (await missingLine(page) === want) return;
    await delay(10);
  }
  assert.equal(await missingLine(page), want, label);
};
const open = async (query, options = {}) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 }, ...options });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  return { page, errors, form: page.getByTestId('development-start'), go: async () => { await page.goto(url(query)); await page.getByTestId('development-start').waitFor(); } };
};
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const enabled = (page, name) => waitUntil(page, name => [...document.querySelectorAll('[role="button"]')].some(el => el.innerText === name && el.getAttribute('aria-disabled') !== 'true'), name, `${name} enabled`);

test('T2 contract 11 recommendations follow delegated choices and disappear on a simple start', async () => {
  const { page, errors, form, go } = await open('support=yes', { reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.advice = [
      { group: 'start-mode', optionId: 'single', reason: '구현을 한 담당자에게 맡깁니다.' },
      { group: 'start-location', optionId: 'separate', reason: '구현 기록을 분리합니다.' },
      { group: 'start-provider', optionId: 'claude', reason: '해당 제품에서 구현합니다.' },
      { group: 'worker-model', optionId: '@only', reason: '사용할 수 있는 모델이 하나입니다.' },
    ];
  });
  await go();
  const badge = form.getByText('AI 추천', { exact: true });
  const check = async (label, reason) => {
    await form.getByText(reason, { exact: true }).waitFor();
    assert.equal(await badge.count(), 1);
    assert.equal(await button(form, label).evaluate(el => getComputedStyle(el).borderTopColor), SUCCESS);
  };
  await expectFocus(page, ['브레인스토밍', '단순 개발', '위임 개발(단일)', '위임 개발(병렬)'], 'original labels');
  await check('위임 개발(단일)', '구현을 한 담당자에게 맡깁니다.');
  await button(form, '위임 개발(단일)').click();
  const scope = form.getByRole('textbox', { name: '요청 범위' });
  assert.equal(await badge.count(), 0);
  await scope.fill('시험 범위');
  await check('별도 구현 대화', '구현 기록을 분리합니다.');
  await button(form, '별도 구현 대화').click();
  await check('Claude Code', '해당 제품에서 구현합니다.');
  await button(form, 'Claude Code').click();
  await check('Writer', '사용할 수 있는 모델이 하나입니다.');
  await button(form, '취소').click();
  await button(form, '위임 개발(병렬)').click();
  await scope.fill('시험 범위');
  await expectFocus(page, ['현재 대화', '별도 구현 대화'], 'alternate branch');
  assert.equal(await badge.count(), 0);
  await button(form, '취소').click();
  await button(form, '단순 개발').click();
  await scope.fill('시험 범위');
  assert.equal(await badge.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await button(form, '개발 시작').click();
  await page.getByTestId('development-start-saved').waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [{ rpc: 'workflow.start-development', input: { id: 'fresh', selection: {
    scope: '시험 범위', mode: 'simple', requestId: 'fresh', location: 'current', workerChoice: null,
    branchDefault: null, reviewChoice: null, placement: 'wait',
  } } }]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('SFB-01.AC-03-T1 the blinking row follows the screen order, moves on each pick and comes back when a row is reset', { timeout: 120000 }, async () => {
  const { page, errors, form, go } = await open('support=yes&planner=claude');
  await go();
  await expectFocus(page, ['브레인스토밍', '단순 개발', '위임 개발(단일)', '위임 개발(병렬)'], 'mode');
  await button(form, '위임 개발(병렬)').click();
  await expectFocus(page, ['textbox:요청 범위'], 'scope');
  await form.getByRole('textbox', { name: '요청 범위' }).fill('시험 범위');
  await enabled(page, '현재 대화');
  await expectFocus(page, ['현재 대화', '별도 구현 대화'], 'location');
  await button(form, '별도 구현 대화').click();
  await expectFocus(page, ['Codex', 'Claude Code'], 'provider');
  await button(form, 'Codex').click();
  const worker = form.getByTestId('development-worker'), branch = form.getByTestId('development-branch-default');
  const review = form.getByTestId('plan-review-picker');
  await expectFocus(page, ['development-worker/Builder', 'development-worker/Other'], 'worker model');
  await button(worker, 'Builder').click();
  await expectFocus(page, ['development-worker/Low', 'development-worker/High'], 'worker thinking');
  await button(worker, 'High').click();
  await expectFocus(page, ['development-branch-default/Builder', 'development-branch-default/Other'], 'branch model');
  await button(branch, 'Other').click();
  await expectFocus(page, ['development-branch-default/Low', 'development-branch-default/High'], 'branch thinking');
  await button(branch, 'Low').click();
  await enabled(page, '검증 받기');
  await expectFocus(page, ['plan-review-picker/검증 안 함', 'plan-review-picker/검증 받기'], 'review toggle');
  await button(review, '검증 받기').click();
  await expectFocus(page, ['plan-review-picker/Claude Code'], 'review provider');
  await button(review, 'Claude Code').click();
  await expectFocus(page, ['plan-review-picker/Reviewer'], 'review model');
  // The default thinking is filled with the model, so the review thinking row is skipped.
  await button(review, 'Reviewer').click();
  await button(review, '✓ Deep (기본)').waitFor();
  await expectFocus(page, ['별도 폴더에서 바로 시작', '앞 작업이 끝나면 시작'], 'placement');
  await button(form, '앞 작업이 끝나면 시작').click();
  await expectFocus(page, ['개발 시작'], 'primary');
  // Changing the location clears the model picks: the emphasis returns to the worker model row.
  await button(form, '현재 대화').click();
  await expectFocus(page, ['development-worker/Writer'], 'back to worker model');
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  assert.deepEqual(errors, []);
  await page.close();
});

test('SFB-01.AC-06-T1 the scope input itself is emphasized while empty or too long', { timeout: 120000 }, async () => {
  const { page, errors, form, go } = await open('support=no&planner=codex');
  await go();
  const scope = form.getByRole('textbox', { name: '요청 범위' });
  const scopeState = () => scope.evaluate(el => ({ testID: el.dataset.testid ?? null, border: getComputedStyle(el).borderTopWidth }));
  const onlyScope = async label => {
    await expectFocus(page, ['textbox:요청 범위'], label);
    assert.deepEqual(await scopeState(), { testID: 'picker-focus', border: '2px' }, label);
    assert.ok((await missingLine(page))?.includes('요청 범위'), label);
  };
  for (const delegated of [true, false]) {
    await button(form, delegated ? '위임 개발(단일)' : '단순 개발').click();
    await onlyScope('empty');
    assert.equal(await page.getByText(TOO_LONG, { exact: true }).count(), 0);
    await scope.fill('가'.repeat(16001));
    await onlyScope('16,001 characters');
    await page.getByText(TOO_LONG, { exact: true }).waitFor();
    await scope.fill('가'.repeat(16000));
    if (delegated) {
      // '현재 대화' is not available here, so only the other location button is emphasized.
      await expectFocus(page, ['별도 구현 대화'], 'delegated 16,000 characters');
      assert.ok(!(await missingLine(page)).includes('요청 범위'));
    } else {
      await expectFocus(page, ['개발 시작'], 'simple 16,000 characters');
      await expectMissing(page, [], 'simple ready');
    }
    assert.equal((await scopeState()).testID, null);
    assert.equal(await page.getByText(TOO_LONG, { exact: true }).count(), 0);
    await button(form, '취소').click();
  }
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  assert.deepEqual(errors, []);
  await page.close();
});

test('SFB-01.AC-02-T1 the emphasis blinks every BLINK_MS unless motion is reduced, and skips chosen and disabled buttons', { timeout: 120000 }, async () => {
  for (const reducedMotion of ['no-preference', 'reduce']) {
    const { page, errors, form, go } = await open('support=no&planner=codex', { reducedMotion });
    await page.clock.install({ time: new Date('2026-12-12T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-12-12T00:00:00Z'));
    await page.addInitScript(ms => {
      const register = window.setInterval, clear = window.clearInterval;
      window.blinkTimers = new Set(); window.blinkRegistrations = 0;
      window.setInterval = (fn, delay, ...args) => {
        const id = register(fn, delay, ...args);
        if (delay === ms) { window.blinkTimers.add(id); window.blinkRegistrations++; }
        return id;
      };
      window.clearInterval = id => { window.blinkTimers.delete(id); return clear(id); };
    }, BLINK_MS);
    await go();
    await waitUntil(page, () => window.motionReads >= 1, null, 'motion query');
    await button(form, '위임 개발(병렬)').click();
    await form.getByRole('textbox', { name: '요청 범위' }).fill('시험 범위');
    await page.getByText('현재 대화를 사용하려면', { exact: false }).waitFor();
    // The disabled '현재 대화' is not emphasized; only '별도 구현 대화' is.
    await expectFocus(page, ['별도 구현 대화'], 'location');
    assert.equal(await button(form, '현재 대화').isDisabled(), true);
    if (reducedMotion === 'no-preference') await waitUntil(page, () => window.blinkTimers.size === 1, null, 'one interval');
    const focus = page.getByTestId('picker-focus');
    const color = () => focus.evaluate(el => getComputedStyle(el).borderTopColor);
    assert.equal(await color(), WARNING);
    for (const expected of [reducedMotion === 'reduce' ? WARNING : BORDER, WARNING]) {
      await page.clock.runFor(BLINK_MS);
      assert.equal(await color(), expected, reducedMotion);
    }
    if (reducedMotion === 'reduce') assert.equal(await page.evaluate(() => window.blinkRegistrations), 0);
    // A chosen button is never emphasized: after picking the worker model the emphasis is on its thinking options only.
    await button(form, '별도 구현 대화').click();
    await button(form, 'Codex').click();
    const worker = form.getByTestId('development-worker');
    await button(worker, 'Builder').click();
    await expectFocus(page, ['development-worker/Low', 'development-worker/High'], 'thinking');
    assert.equal(await button(worker, '✓ Builder').getAttribute('data-testid'), null);
    assert.equal(await button(form, '✓ 별도 구현 대화').getAttribute('data-testid'), null);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('SFB-02.AC-01-T1 the worker and branch boxes say whether their model and thinking are chosen', { timeout: 120000 }, async () => {
  const { page, errors, form, go } = await open('support=no&planner=codex');
  await go();
  await button(form, '위임 개발(병렬)').click();
  await form.getByRole('textbox', { name: '요청 범위' }).fill('시험 범위');
  await button(form, '별도 구현 대화').click();
  await button(form, 'Codex').click();
  for (const id of ['development-worker', 'development-branch-default']) {
    const box = form.getByTestId(id);
    await button(box, 'Builder').waitFor();
    assert.equal(await box.getByText('선택 필요', { exact: true }).count(), 1, id);
    assert.equal(await box.evaluate(el => getComputedStyle(el).borderTopColor), WARNING, id);
    await button(box, 'Builder').click();
    assert.equal(await box.getByText('선택 필요', { exact: true }).count(), 1, `${id} model only`);
    await button(box, 'High').click();
    await box.getByText('선택됨', { exact: true }).waitFor();
    assert.equal(await box.getByText('선택 필요', { exact: true }).count(), 0, id);
    assert.equal(await box.evaluate(el => getComputedStyle(el).borderTopColor), SUCCESS, id);
  }
  assert.deepEqual(errors, []);
  await page.close();
});

test('SFB-03.AC-01-T2 the missing line shrinks with each pick, disappears when complete, and the start sends what was picked', { timeout: 120000 }, async () => {
  const { page, errors, form, go } = await open('support=no&planner=codex&hold=1');
  await go();
  await button(form, '위임 개발(병렬)').click();
  const missing = page.getByTestId('start-missing');
  await expectMissing(page, ['요청 범위', '실행 위치', '구현 담당 모델', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때'], 'start');
  assert.equal(await missing.evaluate(el => getComputedStyle(el).color), WARNING);
  await form.getByRole('textbox', { name: '요청 범위' }).fill('  시험 범위  ');
  await expectMissing(page, ['실행 위치', '구현 담당 모델', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때'], 'scope');
  await button(form, '별도 구현 대화').click();
  await expectMissing(page, ['구현 제품', '구현 담당 모델', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때'], 'location');
  await button(form, 'Codex').click();
  await expectMissing(page, ['구현 담당 모델', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때'], 'provider');
  const worker = form.getByTestId('development-worker'), branch = form.getByTestId('development-branch-default');
  const review = form.getByTestId('plan-review-picker');
  await button(worker, 'Builder').click();
  await expectMissing(page, ['구현 담당 추론', '갈래 모델', '계획 검증', '다른 작업과 겹칠 때'], 'worker model');
  await button(worker, 'High').click();
  await expectMissing(page, ['갈래 모델', '계획 검증', '다른 작업과 겹칠 때'], 'worker thinking');
  await button(branch, 'Other').click();
  await expectMissing(page, ['갈래 추론', '계획 검증', '다른 작업과 겹칠 때'], 'branch model');
  await button(branch, 'Low').click();
  await expectMissing(page, ['계획 검증', '다른 작업과 겹칠 때'], 'branch thinking');
  await enabled(page, '검증 받기');
  await button(review, '검증 받기').click();
  await button(review, 'Claude Code').click();
  await expectMissing(page, ['계획 검증', '다른 작업과 겹칠 때'], 'review half chosen');
  await button(review, 'Reviewer').click();
  await expectMissing(page, ['다른 작업과 겹칠 때'], 'review');
  const start = button(form, '개발 시작');
  assert.equal(await start.isDisabled(), true);
  await button(form, '별도 폴더에서 바로 시작').click();
  await expectMissing(page, [], 'complete');
  assert.equal(await start.isEnabled(), true);
  await start.click();
  // While the start is being sent nothing is emphasized and the missing line stays hidden.
  await button(form, '확인 중…').waitFor();
  assert.deepEqual(await focused(page), []);
  assert.equal(await missing.count(), 0);
  await page.evaluate(() => window.release());
  await page.getByTestId('development-start-saved').waitFor();
  const calls = await page.evaluate(() => window.calls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rpc, 'workflow.start-development');
  assert.deepEqual(calls[0].input, { id: 'fresh', selection: {
    scope: '시험 범위', mode: 'parallel', requestId: 'fresh', location: 'separate',
    workerChoice: { provider: 'codex', model: 'builder', thinking: 'high' },
    branchDefault: { provider: 'codex', model: 'other', thinking: 'low' },
    reviewChoice: { provider: 'claude', model: 'reviewer', thinking: 'deep' },
    placement: 'worktree',
  } });
  assert.deepEqual(errors, []);
  await page.close();
});
