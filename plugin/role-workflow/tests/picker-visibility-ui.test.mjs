import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { BLINK_MS } from '../shared/executor-picker.ts';
import { setTimeout as delay } from 'node:timers/promises';

const H = 'a'.repeat(64);
const LIMIT = "검증 횟수 소진 — '검증 통과 없이 구현' 또는 '검증 1회 더'";
const SENDING = "직전 전달의 수신을 확인하는 중입니다 — '다시 확인'을 누르세요";
const OLD = '계획 검증 선택·판정·기록이 끝날 때까지 구현 승인은 비활성입니다.';
const ACCENT = 'rgb(51, 102, 255)';

// Observes the real picker card in a browser: step boxes, the reasons under the one start button, selection and button emphasis.
// The executor selection is complete from the start so each case isolates the verification and placement steps.
test('picker card shows numbered steps, why the start button is off, and filled selections', { timeout: 120000 }, async t => {
  const bundle = await build({ stdin: { contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {ExecutorPicker} from './client/executor-picker';
import {AccessibilityInfo} from 'react-native';
import {PlanReviewPicker,usePickerOptions} from './client/executor-picker';
import {pickerFocus} from './shared/executor-picker';
window.motionReads=0;
const readMotion=AccessibilityInfo.isReduceMotionEnabled.bind(AccessibilityInfo);
AccessibilityInfo.isReduceMotionEnabled=()=>readMotion().then(value=>{window.motionReads++;return value;});
const q=new URLSearchParams(location.search);
window.calls=[];window.w={id:'task',contract:7,mode:'federated',status:'needs_input',executeAgentId:null,firstPlan:true,heldPlan:true,heldApproval:{id:1,summary:'계획',handoff:'handoff.md',decisionHash:'${H}'},selection:{provider:'codex',model:'builder',thinking:'high'},reviewSelection:{enabled:null},planReview:{stage:'waiting_choice',round:0,maxRounds:2,path:'docs/changes/test/plan-review.md',verdict:null,outcome:null},startWait:[]};
window.options=async()=>({providers:[{provider:'claude',mode:'plan',reason:null,models:[{id:'other',label:'Other reviewer',reason:null,thinkingOptions:[{id:'high',label:'Review high',isDefault:true}]}]}]});
window.models=async()=>({models:[{id:'builder',label:'Builder',thinkingOptions:[{id:'high',label:'High'}]}],error:null});
if(q.has('early'))Object.assign(window.w,{heldApproval:null,heldPlan:false});
if(q.has('c5'))Object.assign(window.w,{contract:5,firstPlan:false,heldApproval:null,heldPlan:false,reviewSelection:undefined,planReview:undefined,startWait:undefined});
if(q.has('limit'))Object.assign(window.w,{reviewSelection:{enabled:true},planReview:{...window.w.planReview,stage:'limit',round:2,verdict:{verdict:'BLOCKED',findings:[]}}});
window.choose=async input=>{window.calls.push(input);return {ok:true,detail:'구현 승인'};};
window.recheck=async input=>{window.calls.push(input);return {ok:true,detail:'다시 확인함'};};
window.review=async input=>{window.calls.push(input);window.w={...window.w,reviewSelection:{...input},planReview:{...window.w.planReview,stage:input.enabled?'reviewing':'off',round:input.enabled?1:0}};return {ok:true,detail:'확인'};};
window.cancel=async()=>({ok:true,detail:'취소'});
const theme=q.has('plain')?{colors:{foreground:'#ddd',foregroundMuted:'#aaa',border:'#555'}}:{colors:{surface0:'#111',surface1:'#181818',surface2:'#222',border:'#555',foreground:'#eee',foregroundMuted:'#aaa',accent:'#3366ff',accentForeground:'#ffffff',statusSuccess:'#22aa55',statusWarning:'#e0a020',statusDanger:'#d33'}};
function App(){const[w,setW]=useState(window.w);window.update=()=>setW({...window.w});document.body.style.background=theme.colors.surface0??'#fff';return <ExecutorPicker workflow={w} theme={theme} onChanged={window.update} placementDefault="ask"/>;}
function Review(){
  const [choice,setChoice]=useState({enabled:null,provider:null,model:'',thinking:null});
  const focus=pickerFocus({reviewRequired:true,localReview:choice.enabled,reviewProvider:choice.provider,reviewModel:choice.model,reviewThinking:choice.thinking});
  const {emphasize}=usePickerOptions(theme,false,focus);
  const advice=[{group:'review-toggle',optionId:'on',reason:'독립 검토 필요'},
    {group:'review-provider',optionId:'claude',reason:'다른 제품으로 검토'},
    {group:'review-model',optionId:'@only',reason:'유일한 검증 후보'},
    {group:'review-thinking',optionId:'high',reason:'변경 범위 확인'}];
  window.clearThinking=()=>setChoice({...choice,thinking:null});
  return <PlanReviewPicker workflow={window.w} theme={theme} choice={choice} onChoice={setChoice}
    onComplete={()=>{}} title="검증" emphasize={emphasize} locked={false} advice={advice}/>;
}
if(q.has('advice')){
  const options=window.options;
  window.options=async()=>{const result=await options();result.providers[0].models.push({id:'second',label:'Second',reason:q.has('many')?null:'사용 불가'});return result;};
}
window.root=createRoot(document.getElementById('root'));window.root.render(q.has('advice')?<Review/>:<App/>);
`, resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', alias: { 'react-native': 'react-native-web' },
    plugins: [{ name: 'sdk', setup(b) { b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ contents: a.path.endsWith('/client') ? "export const useRpc=c=>c.name==='workflow.models'?window.models:c.name==='workflow.review-options'?window.options:c.name==='workflow.select-plan-review'?window.review:c.name==='workflow.cancel-implementation-reservation'?window.cancel:c.name==='workflow.control'?window.recheck:window.choose;" : "export const defineRpc=x=>x;" })); } }] });
  const server = createServer((req, res) => { res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html'); res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const shots = process.env.PICKER_SHOTS_DIR; if (shots) mkdirSync(shots, { recursive: true });
  const bg = locator => locator.evaluate(el => getComputedStyle(el).backgroundColor);
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } }), errors = []; page.on('pageerror', e => errors.push(e.message));
    const open = async query => { await page.goto(`http://127.0.0.1:${server.address().port}?${query}`); await page.getByRole('button', { name: '✓ High', exact: true }).waitFor();
      // Old labels must not survive in accessible button names (strip only the selected prefix).
      const old = ['끄기','켜기','검증 선택·시작','검증 끄기 확정','검토 1회 더','미통과로 승인','이 담당으로 확정','워크트리','앞 작업 대기',
        '이 AI로 검증 시작','검증 없이 진행','이 설정으로 자동 진행','병렬 구현 시작'];
      for (const name of await page.getByRole('button').allTextContents()) assert.ok(!old.includes(name.replace(/^✓ /, '')), name);
      assert.doesNotMatch(await page.locator('body').innerText(), /남은 선택:|대기:|waiting_choice|reviewing|unverified_approved/);
    };
    const start = page.getByRole('button', { name: /^검증 통과 시 구현 시작$|^구현 시작$|^이 담당에게 구현 맡기기$/ });
    const hint = page.getByTestId('start-blockers');
    const review = page.getByTestId('plan-review-picker');
    const setStage = stage => page.evaluate(stage => { window.w.planReview = { ...window.w.planReview, stage }; window.update(); }, stage);

    // a) early draft with nothing chosen: steps are numbered, the missing choices are listed, and finishing them clears the hint.
    await open('early=1');
    for (const title of ['1. 계획 검증', '2. 구현 담당', '3. 다른 작업과 겹칠 때']) await page.getByText(title, { exact: true }).waitFor();
    await page.getByTestId('executor-zone').getByText('선택 완료', { exact: true }).waitFor();
    await review.getByText('선택 필요', { exact: true }).waitFor();
    await page.getByTestId('placement-zone').getByText('선택 필요', { exact: true }).waitFor();
    assert.equal(await start.count(), 1);
    assert.equal(await start.innerText(), '검증 통과 시 구현 시작');
    assert.equal(await start.isDisabled(), true);
    assert.equal(await hint.innerText(), '먼저 고를 것: 계획 검증 받을지, 다른 작업과 겹칠 때 방법');
    assert.equal(await hint.getByText(/기다리는 중:/).count(), 0);
    assert.equal(await page.getByText(OLD).count(), 0);
    assert.notEqual(await bg(start), ACCENT);
    assert.equal(await bg(page.getByRole('button', { name: '✓ High', exact: true })), ACCENT);
    assert.notEqual(await bg(review.getByRole('button', { name: '검증 안 함', exact: true })), ACCENT);
    if (shots) await page.screenshot({ path: path.join(shots, `picker-${width}-unselected.png`), fullPage: true });
    await review.getByRole('button', { name: '검증 안 함', exact: true }).click();
    await review.getByText('선택됨', { exact: true }).waitFor();
    assert.equal(await bg(review.getByRole('button', { name: '✓ 검증 안 함', exact: true })), ACCENT);
    assert.equal(await hint.innerText(), '먼저 고를 것: 다른 작업과 겹칠 때 방법');
    // With the review off the one button only starts the implementation.
    assert.equal(await start.innerText(), '구현 시작');
    await page.getByRole('button', { name: '앞 작업이 끝나면 시작', exact: true }).click();
    await page.getByTestId('placement-zone').getByText('선택 완료', { exact: true }).waitFor();
    assert.equal(await hint.count(), 0);
    assert.equal(await start.isEnabled(), true);
    assert.equal(await bg(start), ACCENT);
    assert.equal(await page.getByText(/먼저 고를 것:|기다리는 중:/).count(), 0);
    if (shots) await page.screenshot({ path: path.join(shots, `picker-${width}-ready.png`), fullPage: true });
    await start.click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual(await page.evaluate(() => window.calls), [{ id: 'task', provider: 'codex', model: 'builder', thinking: 'high', start: true, placement: 'wait', review: { enabled: false } }]);

    // b) a review that runs, is revised, passed or done locks the review step and never blocks the start once the picks are made.
    await open('early=1');
    await review.getByRole('button', { name: '검증 받기', exact: true }).click();
    await review.getByRole('button', { name: 'Claude Code', exact: true }).click();
    await review.getByRole('button', { name: 'Other reviewer', exact: true }).click();
    await page.getByRole('button', { name: '별도 폴더에서 바로 시작', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="start-blockers"]') === null);
    for (const stage of ['reviewing', 'revising', 'passed', 'done']) {
      await setStage(stage);
      await review.getByText('진행 중·완료', { exact: true }).waitFor();
      assert.equal(await review.getByRole('button', { name: /검증 받기|검증 안 함|Claude Code|Other reviewer/ }).count(), 0, stage);
      assert.equal(await hint.count(), 0, stage);
      assert.equal(await start.innerText(), '검증 통과 시 구현 시작', stage);
      assert.equal(await start.isEnabled(), true, stage);
      assert.equal(await bg(start), ACCENT, stage);
    }
    await setStage('reviewing');
    await start.click();
    await page.waitForFunction(() => window.calls.length === 1);
    // The locked review is not sent again; the start itself is.
    assert.deepEqual(await page.evaluate(() => window.calls), [{ id: 'task', provider: 'codex', model: 'builder', thinking: 'high', start: true, placement: 'worktree' }]);

    // c) a reason only the server can settle (startWait) disables the start and is shown as a wait, not as a pick.
    await open('held=1');
    await review.getByRole('button', { name: '검증 안 함', exact: true }).click();
    await page.getByRole('button', { name: '별도 폴더에서 바로 시작', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="start-blockers"]') === null);
    assert.equal(await start.isEnabled(), true);
    await page.evaluate(s => { window.w.startWait = [s]; window.update(); }, SENDING);
    await hint.getByText(`기다리는 중: ${SENDING}`, { exact: true }).waitFor();
    assert.equal(await hint.getByText(/먼저 고를 것:/).count(), 0);
    assert.equal(await start.isDisabled(), true);
    await page.evaluate(() => { window.w.startWait = []; window.update(); });
    await page.waitForFunction(() => document.querySelector('[data-testid="start-blockers"]') === null);
    assert.equal(await start.isEnabled(), true);
    await start.click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual(await page.evaluate(() => window.calls), [{ id: 'task', provider: 'codex', model: 'builder', thinking: 'high', holdId: 1, start: true, placement: 'worktree', review: { enabled: false } }]);
    // A reserved start that stalls offers '다시 확인', which asks the server to resume.
    await page.evaluate(s => { window.calls = []; Object.assign(window.w, { implementationReserved: true, reservedPlacement: 'worktree', startWait: [s] }); window.update(); }, SENDING);
    const reserved = page.getByTestId('start-reserved');
    await reserved.getByText(`진행이 멈췄습니다: ${SENDING}`, { exact: true }).waitFor();
    assert.equal(await reserved.getByRole('button', { name: '예약 취소', exact: true }).count(), 1);
    await reserved.getByRole('button', { name: '다시 확인', exact: true }).click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual(await page.evaluate(() => window.calls), [{ id: 'task', action: 'resume', message: '' }]);
    // A running task with nothing to wait for is not stalled: only '예약 취소' remains.
    await page.evaluate(() => { Object.assign(window.w, { status: 'running', startWait: [] }); window.update(); });
    await page.waitForFunction(() => document.querySelector('[data-testid="start-reserved"]')?.innerText.includes('진행이 멈췄습니다') === false);
    assert.equal(await reserved.getByRole('button', { name: '다시 확인', exact: true }).count(), 0);

    // d) held plan at the review limit: the limit decision is the remaining choice, besides the placement.
    await open('limit=1');
    assert.equal(await hint.innerText(), `먼저 고를 것: ${LIMIT}, 다른 작업과 겹칠 때 방법`);
    assert.equal(await start.isDisabled(), true);
    await page.getByRole('button', { name: '별도 폴더에서 바로 시작', exact: true }).click();
    await hint.getByText(`먼저 고를 것: ${LIMIT}`, { exact: true }).waitFor();
    assert.equal(await start.isDisabled(), true);

    // Contract 5 has no verification or placement step; only the executor step, numbered 1, and the plain button.
    await open('c5=1');
    await page.getByText('1. 구현 담당', { exact: true }).waitFor();
    assert.equal(await page.getByText(/^[2-3]\. |계획 검증|다른 작업과 겹칠 때 방법/).count(), 0);
    assert.equal(await start.innerText(), '이 담당에게 구현 맡기기');
    assert.equal(await start.isEnabled(), true);
    assert.equal(await page.getByText(/먼저 고를 것:|기다리는 중:/).count(), 0);

    // F20: once the unverified start was asked for, the review step is locked and its choices are gone.
    await open('held=1');
    await review.getByRole('button', { name: '검증 받기', exact: true }).click();
    await page.getByRole('button', { name: '앞 작업이 끝나면 시작', exact: true }).click();
    await hint.getByText('먼저 고를 것: 검증할 AI(제품·모델·추론)', { exact: true }).waitFor();
    await setStage('unverified_approved');
    await review.getByText('진행 중·완료', { exact: true }).waitFor();
    assert.equal(await review.getByRole('button', { name: 'Claude Code', exact: true }).count(), 0);
    assert.equal(await page.getByText(/먼저 고를 것:/).count(), 0);

    // A theme without accent colors still renders.
    await open('early=1&plain=1');
    assert.equal(await hint.innerText(), '먼저 고를 것: 계획 검증 받을지, 다른 작업과 겹칠 때 방법');
    assert.deepEqual(errors, []);
    await page.close();
  }
  const warning = 'rgb(224, 160, 32)', border = 'rgb(85, 85, 85)';
  const waitUntil = async (page, predicate, label) => {
    for (let n = 0; n < 300; n++) {
      if (await page.evaluate(predicate)) return;
      await delay(10);
    }
    assert.fail(`timed out: ${label}`);
  };
  const colors = locator => locator.evaluateAll(elements => elements.map(el => getComputedStyle(el).borderColor));
  const names = locator => locator.allTextContents();
  for (const many of [true, false]) {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    await page.goto(`http://127.0.0.1:${server.address().port}?advice${many ? '&many' : ''}`);
    const badge = page.getByText('AI 추천', { exact: true });
    const button = name => page.getByRole('button', { name, exact: true });
    const check = async (name, reason) => {
      await page.getByText(reason, { exact: true }).waitFor();
      assert.equal(await badge.count(), 1);
      assert.deepEqual(await colors(button(name)), ['rgb(34, 170, 85)']);
    };
    await check('검증 받기', '독립 검토 필요');
    assert.deepEqual(await colors(button('검증 안 함')), [warning]);
    await button('검증 받기').click();
    await check('Claude Code', '다른 제품으로 검토');
    await button('Claude Code').click();
    if (many) {
      assert.equal(await badge.count(), 0);
      assert.deepEqual(await colors(page.getByTestId('picker-focus')), [warning, warning]);
    } else {
      await check('Other reviewer', '유일한 검증 후보');
      assert.equal(await button('Second · 사용 불가').isDisabled(), true);
      await button('Other reviewer').click();
      assert.equal(await badge.count(), 0);
      await page.evaluate(() => window.clearThinking());
      await check('Review high (기본)', '변경 범위 확인');
    }
    await button('검증 안 함').click();
    assert.equal(await badge.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    await page.close();
  }
  for (const width of [390, 1280]) for (const reducedMotion of ['no-preference', 'reduce']) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.clock.install({ time: new Date('2026-11-14T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-11-14T00:00:00Z'));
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
    await page.goto(`http://127.0.0.1:${server.address().port}?early=1`);
    await page.getByRole('button', { name: '✓ High', exact: true }).waitFor();
    await waitUntil(page, () => window.motionReads === 1 && document.querySelectorAll('[data-testid="picker-focus"]').length === 2, 'one shared motion query and focus');
    if (reducedMotion === 'no-preference') await waitUntil(page, () => window.blinkTimers.size === 1, 'one interval');
    const focus = page.getByTestId('picker-focus');
    assert.deepEqual(await names(focus), ['검증 안 함', '검증 받기']);
    assert.deepEqual(await colors(focus), [warning, warning]);
    const high = page.getByRole('button', { name: '✓ High', exact: true });
    const unrelated = page.getByRole('button', { name: '앞 작업이 끝나면 시작', exact: true });
    const fixedColors = [await colors(high), await colors(unrelated)];
    for (const expected of [reducedMotion === 'reduce' ? warning : border, warning]) {
      await page.clock.runFor(BLINK_MS);
      assert.deepEqual(await colors(focus), [expected, expected]);
      assert.deepEqual([await colors(high), await colors(unrelated)], fixedColors);
    }
    if (reducedMotion === 'reduce') {
      assert.equal(await page.evaluate(() => window.blinkRegistrations), 0);
      assert.equal(await page.evaluate(() => window.blinkTimers.size), 0);
    }
    await page.getByRole('button', { name: '검증 안 함', exact: true }).click();
    assert.deepEqual(await names(focus), ['별도 폴더에서 바로 시작', '앞 작업이 끝나면 시작']);
    await unrelated.click();
    assert.deepEqual(await names(focus), ['구현 시작']);
    // A running review does not take the focus from the start button.
    await page.evaluate(() => { window.w.planReview.stage = 'reviewing'; window.update(); });
    await waitUntil(page, () => document.querySelector('[data-testid="picker-focus"]')?.innerText === '검증 통과 시 구현 시작', 'reviewing keeps the start focused');
    // Focus disappears while the server holds the start, returns after it, and is removed on unmount.
    await page.evaluate(() => { window.w.startWait = ['대기']; window.update(); });
    await waitUntil(page, () => document.querySelectorAll('[data-testid="picker-focus"]').length === 0, 'startWait has no focus');
    assert.equal(await page.evaluate(() => window.blinkTimers.size), 0, 'AC-3.5 clear interval when target becomes null');
    await page.evaluate(() => { window.w.startWait = []; window.update(); });
    await waitUntil(page, () => document.querySelectorAll('[data-testid="picker-focus"]').length === 1, 'focus returns');
    if (reducedMotion === 'no-preference') await waitUntil(page, () => window.blinkTimers.size === 1, 'interval returns');
    else assert.equal(await page.evaluate(() => window.blinkTimers.size), 0);
    await page.evaluate(() => window.root.unmount());
    assert.equal(await page.evaluate(() => window.blinkTimers.size), 0, 'AC-3.5 clear interval on unmount');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // The limit actions receive focus only while '검증 통과 없이 구현' can be pressed; otherwise the missing pick does.
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}?limit=1`);
  await page.getByRole('button', { name: '✓ High', exact: true }).waitFor();
  assert.deepEqual((await names(page.getByTestId('picker-focus'))).sort(), ['검증 1회 더', '검증 통과 없이 구현'].sort());
  await page.getByTestId('executor-zone').getByRole('button', { name: 'Claude Code', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '검증 통과 없이 구현', exact: true }).isDisabled(), true);
  await page.getByTestId('executor-zone').getByRole('button', { name: 'Builder', exact: true }).waitFor();
  assert.deepEqual(await names(page.getByTestId('picker-focus')), ['Builder']);
  await page.close();

});

// REQ-69E0-04: the card sends exactly the branches the user picked, and the server replaces its choices with them.
// The fake server applies the agreed semantics (a present `subagents` replaces the stored choices) and refuses a stored
// branch model that the chosen product does not offer, like the real start check.
test('branch model picks are sent whole: reverted branches drop out and a product change leaves no stale pick', { timeout: 120000 }, async t => {
  const bundle = await build({ stdin: { contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {ExecutorPicker} from './client/executor-picker';
const q=new URLSearchParams(location.search);
const catalogs={codex:[{id:'builder',label:'Builder',thinkingOptions:[{id:'high',label:'High'}]}],claude:[{id:'writer',label:'Writer',thinkingOptions:[{id:'max',label:'Max',isDefault:true}]}]};
window.server={choices:q.has('saved')?{A:{model:'builder',thinking:'high'}}:{}};
window.calls=[];window.w={id:'task',contract:10,mode:'federated',status:'needs_input',executeAgentId:null,firstPlan:true,heldPlan:true,
 heldApproval:{id:1,summary:'계획',handoff:'handoff.md',decisionHash:'${H}'},selection:{provider:'codex',model:'builder',thinking:'high'},
 reviewSelection:{enabled:false},planReview:{stage:'off',round:0,maxRounds:5,path:'',verdict:null,outcome:null},startWait:[],
 subagents:{plan:{branches:['A','B'].map(id=>({id,title:'갈래 '+id,files:[id+'.ts'],dependsOn:[],difficulty:'보통'})),sharedFiles:[]},choices:window.server.choices,runs:[],issue:''}};
window.models=async({provider})=>({models:catalogs[provider],error:null});
window.choose=async input=>{window.calls.push(structuredClone(input));
 const choices=input.subagents??window.server.choices;
 for(const [id,pick] of Object.entries(choices))if(!catalogs[input.provider].some(m=>m.id===pick.model))return {ok:false,detail:'갈래 '+id+'의 모델·추론 선택을 확인하세요.'};
 window.server.choices=choices;return {ok:true,detail:'구현 시작 예약'};};
window.options=async()=>({providers:[]});
const theme={colors:{foreground:'#ddd',foregroundMuted:'#aaa',border:'#555'}};
function App(){const[w]=useState(window.w);return <ExecutorPicker workflow={w} theme={theme} placementDefault="worktree"/>;}
createRoot(document.getElementById('root')).render(<App/>);
`, resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', alias: { 'react-native': 'react-native-web' },
    plugins: [{ name: 'sdk', setup(b) { b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ contents: a.path.endsWith('/client') ? "export const useRpc=c=>c.name==='workflow.models'?window.models:c.name==='workflow.review-options'?window.options:window.choose;" : "export const defineRpc=x=>x;" })); } }] });
  const server = createServer((req, res) => { res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html'); res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const STALE = /갈래 [AB]의 모델·추론 선택을 확인하세요/;
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } }), errors = []; page.on('pageerror', e => errors.push(e.message));
    const open = async query => { await page.goto(`http://127.0.0.1:${server.address().port}?${query}`); await page.getByTestId('subagent-zone').waitFor(); };
    const start = page.getByRole('button', { name: '구현 시작', exact: true });
    const branch = id => page.getByTestId(`subagent-branch-${id}`);
    const calls = () => page.evaluate(() => window.calls);

    // REQ-69E0-04.AC-03-T1 (a): a branch picked and then set back to '구현 담당과 같음' is not sent.
    await open('');
    await page.getByRole('button', { name: '✓ High', exact: true }).waitFor();
    await branch('A').getByRole('button', { name: 'Builder', exact: true }).click();
    await branch('A').getByRole('button', { name: '✓ Builder', exact: true }).waitFor();
    await branch('A').getByRole('button', { name: '구현 담당과 같음', exact: true }).click();
    await branch('A').getByRole('button', { name: '✓ 구현 담당과 같음', exact: true }).waitFor();
    await start.click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual((await calls())[0].subagents, {});
    await page.getByText('구현 시작 예약', { exact: true }).waitFor();

    // REQ-69E0-04.AC-03-T1 (b): with a stored branch pick, changing the product and starting without new branch picks
    // sends no stale pick, and the start is not refused for that branch.
    await open('saved=1');
    await branch('A').getByRole('button', { name: '✓ Builder', exact: true }).waitFor();
    await page.getByTestId('executor-zone').getByRole('button', { name: 'Claude Code', exact: true }).click();
    await page.getByTestId('executor-zone').getByRole('button', { name: 'Writer', exact: true }).click();
    await page.getByRole('button', { name: '✓ Max (기본)', exact: true }).first().waitFor();
    await start.click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual((await calls())[0], { id: 'task', provider: 'claude', model: 'writer', thinking: 'max', holdId: 1, start: true, placement: 'worktree', review: { enabled: false }, subagents: {} });
    await page.getByText('구현 시작 예약', { exact: true }).waitFor();
    assert.equal(await page.getByText(STALE).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.server.choices), {});

    // REQ-69E0-04.AC-04-T1: a freshly mounted card shows the stored branch pick, and starting as is keeps it.
    await open('saved=1');
    await branch('A').getByRole('button', { name: '✓ Builder', exact: true }).waitFor();
    await branch('A').getByRole('button', { name: '✓ High', exact: true }).waitFor();
    await branch('B').getByRole('button', { name: '✓ 구현 담당과 같음', exact: true }).waitFor();
    await start.click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual((await calls())[0].subagents, { A: { model: 'builder', thinking: 'high' } });
    assert.deepEqual(await page.evaluate(() => window.server.choices), { A: { model: 'builder', thinking: 'high' } });
    assert.deepEqual(errors, []);
    await page.close();
  }
});
