import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { startChoiceSchema } from '../shared/development-start.ts';

// Observes the contract 12 development start screen in a browser with fake RPCs: the numbered boxes per method, their
// status and border, the blinking order, the reset on a method change and the exact `workflow.begin-development` input.
// Everything is in memory; no files are written.
const WARNING = 'rgb(224, 160, 32)', SUCCESS = 'rgb(34, 170, 85)';

let server, browser, url;
before(async () => {
  const bundle = await build({ stdin: { contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {DevelopmentStart} from './client/development-start';
import {ModePickerCard,modePickerCardSchema} from './client/mode-picker';
import {AccessibilityInfo} from 'react-native';
window.motionReads=0;
const readMotion=AccessibilityInfo.isReduceMotionEnabled.bind(AccessibilityInfo);
AccessibilityInfo.isReduceMotionEnabled=()=>readMotion().then(value=>{window.motionReads++;return value;});
const q=new URLSearchParams(location.search);
// Every model offers two thinking options without a default, so the model row and the thinking row come one after the other.
const catalogs={
  codex:[{id:'builder',label:'Builder',isDefault:true,thinkingOptions:[{id:'low',label:'Low',isDefault:false},{id:'high',label:'High',isDefault:false}]},{id:'other',label:'Other',isDefault:false,thinkingOptions:[{id:'low',label:'Low',isDefault:false},{id:'high',label:'High',isDefault:false}]}],
  claude:[{id:'writer',label:'Writer',isDefault:true,thinkingOptions:[{id:'mid',label:'Mid',isDefault:false},{id:'max',label:'Max',isDefault:false}]}],
};
window.calls=[];
window.hold=q.has('hold');
window.beginResult={ok:q.get('begin')!=='fail',detail:q.get('begin')==='fail'?'준비 중':'시작'};
window.reviewHold=q.has('reviewHold');
window.reviewResult={ok:q.get('review')!=='fail',detail:q.get('review')==='fail'?'준비 중':'요청함'};
let catalogFailures=Number(q.get('catalogFail')??0);
const handlers={
  'workflow.status':async()=>({workflows:[window.w]}),
  'workflow.models':async({provider})=>{window.calls.push({rpc:'workflow.models',input:{provider}});
    if(catalogFailures>0){catalogFailures--;throw new Error('목록 읽기 실패');}return {models:catalogs[provider],error:null};},
  // The review model has a catalog default thinking, so picking it fills the thinking too.
  'workflow.review-options':async()=>({providers:[{provider:'claude',mode:'plan',reason:null,models:[{id:'reviewer',label:'Reviewer',reason:null,thinkingOptions:[{id:'quick',label:'Quick'},{id:'deep',label:'Deep',isDefault:true}]}]}]}),
  'workflow.begin-development':input=>{window.calls.push({rpc:'workflow.begin-development',input});
    return window.hold?new Promise(resolve=>{window.release=()=>resolve(window.beginResult);}):Promise.resolve(window.beginResult);},
  'workflow.select-mode':async input=>{window.calls.push({rpc:'workflow.select-mode',input});return {ok:true,detail:'브레인스토밍'};},
  'workflow.select-plan-review':async input=>{window.calls.push({rpc:'workflow.select-plan-review',input});
    return window.reviewHold?new Promise(resolve=>{window.releaseReview=()=>resolve(window.reviewResult);}):window.reviewResult;},
  'workflow.start-development':async input=>{window.calls.push({rpc:'workflow.start-development',input});return {ok:true,detail:'시작'};},
};
window.rpc=new Proxy(handlers,{get:(target,name)=>target[name]??(async input=>{window.calls.push({rpc:name,input});throw new Error('unexpected '+String(name));})});
const contract=Number(q.get('contract')??12);
window.w={id:'fresh',contract,mode:'undecided',status:'active',startScope:'',turns:0,heldApproval:null,
  plannerAgent:q.get('planner')==='none'?null:{provider:q.get('planner')??'claude',model:'planner',thinking:'high'}};
const started={version:12,method:'parallel',build:null,model:{provider:'claude',model:'writer',thinking:'max'},review:{provider:'codex',model:'checker',thinking:'high'},placement:'wait',scope:'시험 범위',requestId:'fresh'};
if(q.get('scenario')==='limit')Object.assign(window.w,{mode:'federated',status:'needs_input',startChoice:started,
  planReview:{stage:'limit',round:2,maxRounds:2},heldApproval:{id:3,decisionHash:'h',summary:'요약',handoff:'인계'}});
// The limit is reached but the held plan has not been read yet.
if(q.get('scenario')==='limit-unheld')Object.assign(window.w,{mode:'federated',status:'needs_input',startChoice:started,
  planReview:{stage:'limit',round:2,maxRounds:2},heldApproval:null});
if(q.get('scenario')==='reviewing')Object.assign(window.w,{mode:'federated',status:'active',startChoice:started,
  reviewSelection:{enabled:true,stage:'ready'},planReview:{stage:'reviewing',round:1,maxRounds:20,path:'docs/plan-review.md',error:'검증 대화를 만들지 못했습니다.'},
  heldApproval:{id:4,decisionHash:'h',summary:'요약',handoff:'인계'}});
if(q.get('scenario')==='unreviewed')Object.assign(window.w,{mode:'federated',status:'active',startChoice:{...started,review:null},
  planReview:{stage:'off',round:0,maxRounds:20,error:''}});
// design-stage3 E-1: the first plan is still being written, a stop before the limit, a plan already handed on, a solo task.
if(q.get('scenario')==='first-plan')Object.assign(window.w,{mode:'federated',status:'active',startChoice:{...started,method:'cross',build:'single'},
  reviewSelection:{enabled:true,stage:'ready'},planReview:{stage:'waiting_choice',round:0,maxRounds:20,error:''},heldApproval:null});
if(q.get('scenario')==='halt')Object.assign(window.w,{mode:'federated',status:'needs_input',startChoice:started,
  planReview:{stage:'limit',round:1,maxRounds:20,halt:q.get('halt')??'violation',error:q.get('error')??'검증 턴에서 파일 변경 또는 푸시가 관측됐습니다.'},
  heldApproval:{id:5,decisionHash:'h',summary:'요약',handoff:'인계'}});
if(q.get('scenario')==='handed')Object.assign(window.w,{mode:'federated',status:'active',startChoice:started,
  planReview:{stage:q.get('stage')??'done',round:2,maxRounds:20,outcome:'unverified_approved',error:''},heldApproval:null,
  reviewGaps:q.has('gaps')?['첫 계획 검증 없음: 사용자가 검증 건너뛰기를 골랐습니다.','후속 계획 세대 2 검증 없이 전달: 사용자 선택']:undefined});
// A plan review that passed: for the held plan (hash=h), for an earlier plan (hash=old), or with no hash in the view (hash=none).
if(q.get('scenario')==='passed')Object.assign(window.w,{mode:'federated',status:'active',startChoice:started,
  reviewSelection:{enabled:true,stage:'ready'},planReview:{stage:'passed',round:1,maxRounds:20,error:'',...(q.get('hash')==='none'?{}:{hash:q.get('hash')??'h'})},
  heldApproval:{id:6,decisionHash:'h',summary:'요약',handoff:'인계'}});
if(q.get('scenario')==='solo')Object.assign(window.w,{mode:'federated',status:'active',startChoice:{...started,method:'solo',model:null,review:null},
  planReview:{stage:'off',round:0,maxRounds:20,error:''}});
const theme={colors:{surface0:'#111',surface1:'#181818',surface2:'#222',border:'#555',foreground:'#eee',foregroundMuted:'#aaa',accent:'#3366ff',accentForeground:'#ffffff',statusSuccess:'#22aa55',statusWarning:'#e0a020',statusDanger:'#d33'}};
function App(){
  const[w]=useState(window.w);
  if(q.has('advice')){
    const data=modePickerCardSchema.parse({workflowId:w.id,advice:JSON.parse(q.get('advice'))});
    return <ModePickerCard item={{data}} theme={theme}/>;
  }
  return <DevelopmentStart workflow={w} theme={theme} onChanged={()=>{}}/>;
}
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

const until = async (read, expected, label) => {
  let last;
  for (let n = 0; n < 300; n++) {
    last = await read();
    if (JSON.stringify(last) === JSON.stringify(expected)) return;
    await delay(10);
  }
  assert.deepEqual(last, expected, label);
};
// Every box as "<title>|<status>|<border color>" in screen order.
const boxes = page => page.evaluate(() => [...document.querySelectorAll('[data-testid^="start12-box-"]')].map(el => {
  const head = el.firstElementChild;
  return `${head.children[0].innerText}|${head.children[1].innerText}|${getComputedStyle(el).borderTopColor}`;
}));
const titles = page => page.evaluate(() => [...document.querySelectorAll('[data-testid^="start12-box-"]')].map(el => el.firstElementChild.children[0].innerText));
const expectTitles = (page, expected, label) => until(() => titles(page), expected, label);
// Every emphasized control as "<box testID>/<name>": buttons by their text, the scope input by its label.
const focused = page => page.evaluate(() => [...document.querySelectorAll('[data-testid="picker-focus"]')].map(el => {
  const zone = el.parentElement?.closest('[data-testid^="start12-box-"]');
  return `${zone ? zone.dataset.testid.replace('start12-box-', '') + '/' : ''}${el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? 'textbox:' + el.getAttribute('aria-label') : el.innerText}`;
}).sort());
const expectFocus = (page, expected, label) => until(() => focused(page), [...expected].sort(), label);
const missingLine = page => page.evaluate(() => document.querySelector('[data-testid="start-missing"]')?.innerText ?? null);
const expectMissing = (page, names, label) => until(() => missingLine(page), names.length ? `먼저 고를 것: ${names.join(', ')}` : null, label);
const open = async query => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1600 }, reducedMotion: 'reduce' });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(url(query));
  return { page, errors, box: id => page.getByTestId(`start12-box-${id}`) };
};
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const calls = page => page.evaluate(() => window.calls.filter(call => call.rpc !== 'workflow.models'));
const fillScope = (page, text = '  시험 범위  ') => page.getByTestId('start12-box-method').getByRole('textbox', { name: '요청 범위' }).fill(text);

test('T2 contract 12 shows a single active recommendation, resolves unique models and respects alternate picks', async () => {
  const advice = [
    ['start-method', 'cross'], ['start-build', 'single'], ['model-provider', 'claude'],
    ['model-model', '@only'], ['model-thinking', 'max'], ['review-toggle', 'on'],
    ['review-provider', 'claude'], ['review-model', '@only'], ['placement', 'wait'],
  ].map(([group, optionId]) => ({ group, optionId, reason: group + ' 이유' }));
  const { page, box, errors } = await open(new URLSearchParams({ advice: JSON.stringify(advice) }));
  const badge = page.getByText('AI 추천', { exact: true });
  const pick = async (section, label, group) => {
    await box(section).getByText(group + ' 이유', { exact: true }).waitFor();
    assert.equal(await badge.count(), 1);
    const choice = button(box(section), label);
    assert.equal(await choice.evaluate(el => getComputedStyle(el).borderTopColor), SUCCESS);
    await choice.click();
  };
  await pick('method', '교차개발', 'start-method');
  assert.equal(await badge.count(), 0);
  await fillScope(page);
  await pick('build', '단일모델구현', 'start-build');
  await pick('model', 'Claude Code', 'model-provider');
  await pick('model', 'Writer', 'model-model');
  await pick('model', 'Max', 'model-thinking');
  await pick('review', '검증 받기', 'review-toggle');
  await pick('review-model', 'Claude Code', 'review-provider');
  await pick('review-model', 'Reviewer', 'review-model');
  await pick('start', '앞 작업이 끝나면 시작', 'placement');
  assert.equal(await badge.count(), 0);
  await button(box('method'), '병렬개발').click();
  await expectFocus(page, ['model/Writer'], 'same model on another method');
  assert.equal(await badge.count(), 0);
  assert.deepEqual(await calls(page), []);
  assert.deepEqual(errors, []);
  await page.close();
});

test('T2 contract 12 transition recommendation is confined to the brainstorming screen', async () => {
  const advice = [{ group: 'start-transition', optionId: 'develop', reason: '논의를 마쳤습니다.' }];
  const { page, box, errors } = await open(new URLSearchParams({ advice: JSON.stringify(advice) }));
  await button(box('method'), '브레인스토밍').click();
  await page.getByText('논의를 마쳤습니다.', { exact: true }).waitFor();
  const develop = button(page, '개발로 전환');
  assert.equal(await develop.evaluate(el => getComputedStyle(el).borderTopColor), SUCCESS);
  await develop.click();
  await button(box('method'), '단독개발').waitFor();
  assert.equal(await page.getByText('AI 추천').count(), 0);
  assert.deepEqual(await calls(page), [{ rpc: 'workflow.select-mode', input: { id: 'fresh', mode: 'brainstorm' } }]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('T2 contract 12 ignores ambiguous and unknown models and their dependent thinking', async () => {
  for (const optionId of ['@only', 'missing']) {
    const advice = [
      { group: 'start-method', optionId: 'parallel', reason: '병렬 구현' },
      { group: 'model-model', optionId, reason: '모델 추천' },
      { group: 'model-thinking', optionId: 'high', reason: '추론 추천' },
    ];
    const { page, box, errors } = await open(new URLSearchParams({ planner: 'codex', advice: JSON.stringify(advice) }));
    await button(box('method'), '병렬개발').click();
    await fillScope(page);
    await expectFocus(page, ['model/Builder', 'model/Other'], 'ambiguous or absent');
    assert.equal(await page.getByText('AI 추천').count(), 0);
    await button(box('model'), 'Builder').click();
    await expectFocus(page, ['model/Low', 'model/High'], 'unresolved parent');
    assert.equal(await page.getByText('AI 추천').count(), 0);
    assert.deepEqual(await calls(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('U1-a the visible boxes and their numbers follow the method, hidden boxes take no number', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=claude');
  await page.getByTestId('start12-box-method').waitFor();
  await expectTitles(page, ['1. 진행 방식', '2. 시작'], 'no method');
  // The number is a separate, larger text in front of the title.
  const number = await box('method').evaluate(el => {
    // The box's title text holds the heading, whose two inner texts are the number and the title.
    let heading = el.firstElementChild.children[0];
    while (heading.children.length === 1) heading = heading.children[0];
    const [n, title] = heading.children;
    return { n: n.innerText, title: title.innerText, larger: parseFloat(getComputedStyle(n).fontSize) > parseFloat(getComputedStyle(title).fontSize) };
  });
  assert.deepEqual(number, { n: '1. ', title: '진행 방식', larger: true });
  await button(box('method'), '단독개발').click();
  await expectTitles(page, ['1. 진행 방식', '2. 시작'], 'solo: no review box');
  assert.equal(await page.getByTestId('start12-box-review').count(), 0);
  assert.equal(await page.getByText('같은 폴더에서 다른 대화가 쓰는 중이면 끝난 뒤 시작합니다.', { exact: true }).count(), 1);
  await button(box('method'), '병렬개발').click();
  await expectTitles(page, ['1. 진행 방식', '2. 구현 모델', '3. 검증', '4. 시작'], 'parallel, review off');
  await button(box('review'), '검증 받기').click();
  await expectTitles(page, ['1. 진행 방식', '2. 구현 모델', '3. 검증', '4. 검증 모델', '5. 시작'], 'parallel, review on');
  await button(box('method'), '교차개발').click();
  await expectTitles(page, ['1. 진행 방식', '2. 구현 방식', '3. 구현 모델', '4. 검증', '5. 시작'], 'cross, review off');
  await button(box('review'), '검증 받기').click();
  await expectTitles(page, ['1. 진행 방식', '2. 구현 방식', '3. 구현 모델', '4. 검증', '5. 검증 모델', '6. 시작'], 'cross, review on');
  // The one-line notes under each method and build button.
  for (const note of ['이 대화가 한 모델로 끝까지 합니다', '이 대화가 계획하고, 고른 모델의 하위 에이전트들이 동시에 구현합니다', '계획 대화와 구현 대화가 주고받습니다',
    '구현 대화가 직접 구현합니다', '구현 대화가 자기와 같은 모델의 하위 에이전트로 동시에 구현합니다'])
    assert.equal(await page.getByText(note, { exact: true }).count(), 1, note);
  assert.deepEqual(await calls(page), []);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-b,c each box turns from "선택 필요" to "선택됨" and the blink walks the boxes in order, ending on "개발 시작" only', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=claude');
  await page.getByTestId('start12-box-method').waitFor();
  await until(() => boxes(page), [`1. 진행 방식|선택 필요|${WARNING}`, `2. 시작|앞 상자를 먼저 고르세요|${WARNING}`], 'fresh');
  await expectFocus(page, ['method/브레인스토밍', 'method/단독개발', 'method/병렬개발', 'method/교차개발'], 'method');
  await button(box('method'), '교차개발').click();
  await expectFocus(page, ['method/textbox:요청 범위'], 'scope');
  await fillScope(page);
  await until(() => boxes(page), [`1. 진행 방식|선택됨|${SUCCESS}`, `2. 구현 방식|선택 필요|${WARNING}`, `3. 구현 모델|선택 필요|${WARNING}`,
    `4. 검증|선택 필요|${WARNING}`, `5. 시작|선택 필요|${WARNING}`], 'method chosen');
  await expectFocus(page, ['build/단일모델구현', 'build/병렬모델구현'], 'build');
  await button(box('build'), '병렬모델구현').click();
  await expectFocus(page, ['model/Codex', 'model/Claude Code'], 'provider');
  await button(box('model'), 'Codex').click();
  await expectFocus(page, ['model/Builder', 'model/Other'], 'model');
  await button(box('model'), 'Other').click();
  await expectFocus(page, ['model/Low', 'model/High'], 'thinking');
  assert.ok((await boxes(page))[2].startsWith('3. 구현 모델|선택 필요'), 'model only is not enough');
  await button(box('model'), 'High').click();
  await expectFocus(page, ['review/검증 안 함', 'review/검증 받기'], 'review toggle');
  await button(box('review'), '검증 받기').click();
  await expectFocus(page, ['review-model/Claude Code'], 'review provider');
  await until(() => boxes(page), [`1. 진행 방식|선택됨|${SUCCESS}`, `2. 구현 방식|선택됨|${SUCCESS}`, `3. 구현 모델|선택됨|${SUCCESS}`,
    `4. 검증|선택됨|${SUCCESS}`, `5. 검증 모델|선택 필요|${WARNING}`, `6. 시작|선택 필요|${WARNING}`], 'review on');
  await button(box('review-model'), 'Claude Code').click();
  await expectFocus(page, ['review-model/Reviewer'], 'review model');
  await button(box('review-model'), 'Reviewer').click();
  await button(box('review-model'), '✓ Deep (기본)').waitFor();
  await expectFocus(page, ['start/별도 폴더에서 바로 시작', 'start/앞 작업이 끝나면 시작'], 'placement');
  await expectMissing(page, ['다른 작업과 겹칠 때'], 'placement missing');
  await button(box('start'), '앞 작업이 끝나면 시작').click();
  await expectFocus(page, ['start/개발 시작'], 'primary only');
  await expectMissing(page, [], 'nothing missing');
  await until(() => boxes(page), [`1. 진행 방식|선택됨|${SUCCESS}`, `2. 구현 방식|선택됨|${SUCCESS}`, `3. 구현 모델|선택됨|${SUCCESS}`,
    `4. 검증|선택됨|${SUCCESS}`, `5. 검증 모델|선택됨|${SUCCESS}`, `6. 시작|준비됨|${SUCCESS}`], 'all chosen');
  assert.deepEqual(await calls(page), []);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-d changing the method clears every choice below it; the scope stays', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=claude');
  await page.getByTestId('start12-box-method').waitFor();
  await button(box('method'), '병렬개발').click();
  await fillScope(page, '유지할 범위');
  await button(box('model'), 'Writer').click();
  await button(box('model'), 'Max').click();
  await button(box('review'), '검증 안 함').click();
  await expectFocus(page, ['start/개발 시작'], 'parallel complete');
  await button(box('method'), '교차개발').click();
  await expectFocus(page, ['build/단일모델구현', 'build/병렬모델구현'], 'cross starts at build');
  await expectMissing(page, ['구현 방식', '구현 모델', '검증', '다른 작업과 겹칠 때'], 'cross reset');
  await button(box('method'), '병렬개발').click();
  await expectFocus(page, ['model/Writer'], 'parallel model again');
  assert.equal(await button(box('model'), '✓ Writer').count(), 0);
  assert.equal(await button(box('review'), '✓ 검증 안 함').count(), 0);
  assert.equal(await box('method').getByRole('textbox', { name: '요청 범위' }).inputValue(), '유지할 범위');
  // Pressing the chosen method again keeps the choices.
  await button(box('model'), 'Writer').click();
  await button(box('method'), '✓ 병렬개발').click();
  assert.equal(await button(box('model'), '✓ Writer').count(), 1);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-e each method submits exactly the StartChoice shape', { timeout: 120000 }, async () => {
  const cases = [
    ['solo', async (page, box) => {
      await button(box('method'), '단독개발').click(); await fillScope(page);
    }, { version: 12, method: 'solo', build: null, model: null, review: null, placement: 'wait', scope: '시험 범위', requestId: 'fresh' }],
    ['parallel', async (page, box) => {
      await button(box('method'), '병렬개발').click(); await fillScope(page);
      // The product is the conversation's own and cannot be picked.
      await box('model').getByText('제품: Claude Code(이 대화와 같은 제품)', { exact: true }).waitFor();
      assert.equal(await button(box('model'), 'Codex').count(), 0);
      await button(box('model'), 'Writer').click(); await button(box('model'), 'Mid').click();
      await button(box('review'), '검증 받기').click();
      await button(box('review-model'), 'Claude Code').click(); await button(box('review-model'), 'Reviewer').click();
    }, { version: 12, method: 'parallel', build: null, model: { provider: 'claude', model: 'writer', thinking: 'mid' },
      review: { provider: 'claude', model: 'reviewer', thinking: 'deep' }, placement: 'wait', scope: '시험 범위', requestId: 'fresh' }],
    ['cross', async (page, box) => {
      await button(box('method'), '교차개발').click(); await fillScope(page);
      await button(box('build'), '단일모델구현').click();
      await button(box('model'), 'Codex').click(); await button(box('model'), 'Builder').click(); await button(box('model'), 'Low').click();
      await button(box('review'), '검증 안 함').click();
      await button(box('start'), '별도 폴더에서 바로 시작').click();
    }, { version: 12, method: 'cross', build: 'single', model: { provider: 'codex', model: 'builder', thinking: 'low' },
      review: null, placement: 'worktree', scope: '시험 범위', requestId: 'fresh' }],
  ];
  for (const [label, pick, choice] of cases) {
    const { page, errors, box } = await open('planner=claude');
    await page.getByTestId('start12-box-method').waitFor();
    await pick(page, box);
    await expectFocus(page, ['start/개발 시작'], `${label} ready`);
    await button(box('start'), '개발 시작').click();
    await page.getByTestId('development-start-saved').waitFor();
    const sent = await calls(page);
    assert.deepEqual(sent, [{ rpc: 'workflow.begin-development', input: { id: 'fresh', choice } }], label);
    assert.equal(startChoiceSchema.safeParse(sent[0].input.choice).success, true, `${label} passes the schema`);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('U1-f,g the start is sent once; a refusal shows its text and allows another try', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=claude&hold=1&begin=fail');
  await page.getByTestId('start12-box-method').waitFor();
  await button(box('method'), '단독개발').click();
  await fillScope(page);
  await button(box('start'), '개발 시작').evaluate(el => { el.click(); el.click(); });
  await button(box('start'), '확인 중…').waitFor();
  assert.deepEqual(await focused(page), [], 'nothing blinks while sending');
  assert.equal(await page.getByTestId('start-missing').count(), 0);
  await page.evaluate(() => { window.release(); });
  await box('start').getByText('준비 중', { exact: true }).waitFor();
  assert.equal((await calls(page)).length, 1, 'one call for a double click');
  assert.equal(await page.getByTestId('development-start-saved').count(), 0);
  await expectFocus(page, ['start/개발 시작'], 'can try again');
  await page.evaluate(() => { window.beginResult = { ok: true, detail: '시작' }; });
  await button(box('start'), '개발 시작').click();
  await page.evaluate(() => { window.release(); });
  await page.getByTestId('development-start-saved').waitFor();
  assert.equal((await calls(page)).length, 2);
  await page.getByText('단독개발 · 시작 설정', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-h 병렬모델구현 has one model pick for the implementer and its sub-agents; a failed list offers a reread', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=codex&catalogFail=1');
  await page.getByTestId('start12-box-method').waitFor();
  await button(box('method'), '교차개발').click();
  await fillScope(page);
  await button(box('build'), '병렬모델구현').click();
  await button(box('model'), 'Codex').click();
  await expectFocus(page, ['model/목록 다시 읽기'], 'retry');
  await expectMissing(page, ['구현 모델', '검증', '다른 작업과 겹칠 때'], 'model missing while the list failed');
  await button(box('model'), '목록 다시 읽기').click();
  await expectFocus(page, ['model/Builder', 'model/Other'], 'list read again');
  await box('model').getByText('구현 대화의 하위 에이전트도 같은 모델·추론을 씁니다.', { exact: true }).waitFor();
  // One product row and one model row in the whole screen outside the review boxes; no per-branch or sub-agent pick.
  const rows = await page.evaluate(() => [...document.querySelectorAll('[data-testid="development-start"] div')]
    .filter(el => !el.closest('[data-testid^="start12-box-review"]') && el.children.length === 0 && ['모델', '제품'].includes(el.innerText)).map(el => el.innerText));
  assert.deepEqual(rows.sort(), ['모델', '제품']);
  assert.equal(await page.getByTestId('development-branch-default').count(), 0);
  assert.equal(await page.getByText('하위 에이전트 모델', { exact: false }).count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-brainstorm uses the select-mode RPC and then offers a switch to development', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=claude');
  await page.getByTestId('start12-box-method').waitFor();
  await button(box('method'), '브레인스토밍').click();
  await page.getByText('브레인스토밍 중', { exact: true }).waitFor();
  assert.deepEqual(await calls(page), [{ rpc: 'workflow.select-mode', input: { id: 'fresh', mode: 'brainstorm' } }]);
  await button(page, '개발로 전환').click();
  await page.getByTestId('start12-box-method').waitFor();
  assert.equal(await button(box('method'), '브레인스토밍').count(), 0);
  await expectTitles(page, ['1. 진행 방식', '2. 시작'], 'after the switch');
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-j at the plan review limit the saved summary offers one more review or going on without it', { timeout: 120000 }, async () => {
  const { page, errors } = await open('planner=claude&scenario=limit');
  const saved = page.getByTestId('development-start-saved');
  await saved.waitFor();
  await saved.getByText('병렬개발 · 시작 설정', { exact: true }).waitFor();
  await saved.getByText('하위 에이전트 · Claude Code · writer · max', { exact: true }).waitFor();
  await saved.getByText('계획 검증 · Codex · checker · high', { exact: true }).waitFor();
  assert.equal(await page.getByTestId('start12-box-method').count(), 0);
  await button(saved, '검증 1회 더').click();
  await saved.getByText('요청함', { exact: true }).waitFor();
  await button(saved, '검증 없이 계속').click();
  await until(() => calls(page).then(rows => rows.length), 2, 'two calls');
  assert.deepEqual(await calls(page), [
    { rpc: 'workflow.select-plan-review', input: { id: 'fresh', holdId: 3, enabled: true, extra: true } },
    { rpc: 'workflow.select-plan-review', input: { id: 'fresh', holdId: 3, enabled: true, unverified: true } },
  ]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U2-a the start box with nothing left to pick waits on the boxes above, then reads "준비됨"', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=claude');
  await page.getByTestId('start12-box-method').waitFor();
  const start = async () => (await boxes(page)).at(-1).replace(/^\d+\. /, '');
  const expectStart = (expected, label) => until(start, expected, label);
  await expectStart(`시작|앞 상자를 먼저 고르세요|${WARNING}`, 'no method');
  await button(box('method'), '단독개발').click();
  await expectStart(`시작|앞 상자를 먼저 고르세요|${WARNING}`, 'solo without scope');
  await fillScope(page);
  await expectStart(`시작|준비됨|${SUCCESS}`, 'solo ready');
  await button(box('method'), '병렬개발').click();
  await expectStart(`시작|앞 상자를 먼저 고르세요|${WARNING}`, 'parallel without model');
  await button(box('model'), 'Writer').click();
  await button(box('model'), 'Mid').click();
  await expectStart(`시작|앞 상자를 먼저 고르세요|${WARNING}`, 'parallel without review');
  await button(box('review'), '검증 안 함').click();
  await expectStart(`시작|준비됨|${SUCCESS}`, 'parallel ready');
  // 교차개발's start box has its own pick; once picked it still waits on the boxes above.
  await button(box('method'), '교차개발').click();
  await expectStart(`시작|선택 필요|${WARNING}`, 'cross placement to pick');
  await button(box('start'), '앞 작업이 끝나면 시작').click();
  await expectStart(`시작|앞 상자를 먼저 고르세요|${WARNING}`, 'cross placement before the rest');
  assert.deepEqual(errors, []);
  await page.close();
});

test('U2-b 병렬개발 without the conversation\'s product says so and points back at the other methods', { timeout: 120000 }, async () => {
  const { page, errors, box } = await open('planner=none');
  await page.getByTestId('start12-box-method').waitFor();
  await button(box('method'), '병렬개발').click();
  await fillScope(page);
  await box('model').getByText('이 대화의 제품을 확인하지 못했습니다. 잠시 뒤 다시 열거나 단독개발·교차개발을 고르세요.', { exact: true }).waitFor();
  assert.equal(await page.getByText('이 대화의 제품을 확인하는 중…', { exact: true }).count(), 0);
  await expectFocus(page, ['method/브레인스토밍', 'method/단독개발', 'method/교차개발'], 'another method blinks');
  await expectMissing(page, ['다른 진행 방식(병렬개발은 이 대화의 제품을 확인하지 못해 고를 수 없음)'], 'missing names the way out');
  assert.equal(await button(box('start'), '개발 시작').isDisabled(), true);
  assert.deepEqual((await calls(page)).filter(call => call.rpc === 'workflow.models'), []);
  await button(box('method'), '단독개발').click();
  await expectFocus(page, ['start/개발 시작'], 'solo can start');
  assert.deepEqual(errors, []);
  await page.close();
});

test('U2-c the saved summary shows the plan review progress, its error and why the limit buttons wait', { timeout: 120000 }, async () => {
  const { reviewProgress } = await import('../shared/plan-review.ts');
  {
    const { page, errors } = await open('planner=claude&scenario=reviewing');
    const saved = page.getByTestId('development-start-saved');
    await saved.waitFor();
    const expected = reviewProgress({ stage: 'reviewing', round: 1, maxRounds: 20, path: 'docs/plan-review.md', error: '검증 대화를 만들지 못했습니다.' },
      { selection: { enabled: true, stage: 'ready' }, hasPlan: true });
    assert.equal(await saved.getByTestId('start12-review-progress').innerText(), expected);
    assert.match(expected, /^검증 1\/20회 · 검증 중/);
    assert.equal(await saved.getByTestId('start12-review-error').innerText(), '검증 대화를 만들지 못했습니다.');
    assert.equal(await page.getByTestId('start12-review-limit').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
  {
    const { page, errors } = await open('planner=claude&scenario=limit-unheld');
    const limit = page.getByTestId('start12-review-limit');
    await limit.waitFor();
    await limit.getByText('보관된 계획을 확인하는 중…', { exact: true }).waitFor();
    assert.equal(await button(limit, '검증 1회 더').isDisabled(), true);
    assert.equal(await button(limit, '검증 없이 계속').isDisabled(), true);
    assert.equal(await page.getByTestId('start12-review-error').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
  {
    const { page, errors } = await open('planner=claude&scenario=limit');
    const limit = page.getByTestId('start12-review-limit');
    await limit.waitFor();
    assert.equal(await limit.getByText('보관된 계획을 확인하는 중…', { exact: true }).count(), 0);
    assert.match(await page.getByTestId('start12-review-progress').innerText(), /^검증 2\/2회 · 횟수 소진/);
    assert.deepEqual(errors, []);
    await page.close();
  }
  {
    const { page, errors } = await open('planner=claude&scenario=unreviewed');
    await page.getByTestId('development-start-saved').getByText('계획 검증 · 검증 안 함', { exact: true }).waitFor();
    assert.equal(await page.getByTestId('start12-review-progress').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('U1-k a contract 11 task keeps the earlier start screen', { timeout: 120000 }, async () => {
  const { page, errors } = await open('contract=11&planner=claude');
  await page.getByTestId('development-start').waitFor();
  await button(page, '위임 개발(병렬)').waitFor();
  assert.equal(await page.locator('[data-testid^="start12-box-"]').count(), 0);
  assert.equal(await button(page, '병렬개발').count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
});

// design-stage3 E-1 (U1): the user's exits from plan review on the saved summary.
const SKIP_WARNING = "검증 없이 진행합니다. 푸시 승인 화면에 '검증 기록 없음'이 표시됩니다.";
const reviewCalls = page => page.evaluate(() => window.calls.filter(call => call.rpc === 'workflow.select-plan-review').map(call => call.input));
const REVIEW_AREA = ['start12-review-progress', 'start12-review-error', 'start12-review-skip', 'start12-review-skip-confirm',
  'start12-review-skip-cancel', 'start12-review-gaps', 'start12-review-limit', 'start12-review-halt'];
// The review area's testIDs in screen order.
const shownIds = page => page.evaluate(ids => [...document.querySelectorAll('[data-testid]')].map(el => el.dataset.testid).filter(id => ids.includes(id)), REVIEW_AREA);

test('U1-l while the plan is reviewed the summary offers "검증 건너뛰기", which calls the RPC only after its confirmation', { timeout: 120000 }, async () => {
  const { page, errors } = await open('planner=claude&scenario=reviewing');
  const saved = page.getByTestId('development-start-saved');
  await saved.waitFor();
  assert.match(await saved.getByTestId('start12-review-progress').innerText(), /^검증 1\/20회 · 검증 중/);
  const skip = page.getByTestId('start12-review-skip');
  assert.equal(await skip.innerText(), '검증 건너뛰기');
  // The skip sits right under the progress line.
  assert.deepEqual(await shownIds(page), ['start12-review-progress', 'start12-review-skip', 'start12-review-error']);
  assert.equal(await page.getByTestId('start12-review-limit').count(), 0);
  await skip.click();
  await saved.getByText(SKIP_WARNING, { exact: true }).waitFor();
  assert.equal(await page.getByTestId('start12-review-skip').count(), 0);
  assert.equal(await page.getByTestId('start12-review-skip-confirm').innerText(), '건너뛰기 확인');
  assert.equal(await page.getByTestId('start12-review-skip-cancel').innerText(), '취소');
  assert.deepEqual(await reviewCalls(page), [], 'the first press only asks');
  await page.getByTestId('start12-review-skip-cancel').click();
  await skip.waitFor();
  assert.equal(await saved.getByText(SKIP_WARNING, { exact: true }).count(), 0);
  assert.deepEqual(await reviewCalls(page), [], 'cancel sends nothing');
  await skip.click();
  await page.getByTestId('start12-review-skip-confirm').click();
  await saved.getByText('요청함', { exact: true }).waitFor();
  assert.deepEqual(await reviewCalls(page), [{ id: 'fresh', holdId: 4, enabled: true, skip: true }]);
  // The confirmation closes after the answer.
  await skip.waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-m before the first plan is held the skip is sent without a holdId', { timeout: 120000 }, async () => {
  const { page, errors } = await open('planner=claude&scenario=first-plan');
  await page.getByTestId('development-start-saved').waitFor();
  assert.match(await page.getByTestId('start12-review-progress').innerText(), /첫 계획 기다리는 중/);
  await page.getByTestId('start12-review-skip').click();
  await page.getByTestId('start12-review-skip-confirm').click();
  await page.getByTestId('development-start-saved').getByText('요청함', { exact: true }).waitFor();
  assert.deepEqual(await reviewCalls(page), [{ id: 'fresh', enabled: true, skip: true }]);
  assert.equal(await page.getByTestId('start12-review-limit').count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-n a stop shows its reason and the three exits, each sending its own input', { timeout: 120000 }, async () => {
  const { HALT_TEXT } = await import('../shared/plan-review.ts');
  for (const [label, query, reason] of [
    ['violation', 'halt=violation', HALT_TEXT.violation],
    ['format with its problem', `halt=format&error=${encodeURIComponent('판정 블록을 읽지 못했습니다.')}`, '판정 블록을 읽지 못했습니다.'],
    ['note without an error falls back to its sentence', 'halt=note&error=', HALT_TEXT.note],
  ]) {
    const { page, errors } = await open(`planner=claude&scenario=halt&${query}`);
    const limit = page.getByTestId('start12-review-limit');
    await limit.waitFor();
    assert.equal(await page.getByTestId('start12-review-halt').innerText(), `계획 검증을 확정하지 못했습니다: ${reason}`, label);
    assert.equal(await limit.getByText('계획 검증 횟수를 모두 썼습니다.', { exact: false }).count(), 0, label);
    // The stop reason is not repeated as a separate error line.
    assert.equal(await page.getByTestId('start12-review-error').count(), 0, label);
    for (const name of ['검증 1회 더', '새 검증 대화로 다시', '검증 없이 계속']) assert.equal(await button(limit, name).isDisabled(), false, `${label}: ${name}`);
    assert.equal(await page.getByTestId('start12-review-skip').count(), 1, `${label}: the skip stays`);
    assert.deepEqual(errors, []);
    await page.close();
  }
  const { page, errors } = await open('planner=claude&scenario=halt');
  const limit = page.getByTestId('start12-review-limit');
  await limit.waitFor();
  for (const [n, name] of ['검증 1회 더', '새 검증 대화로 다시', '검증 없이 계속'].entries()) {
    await button(limit, name).click();
    await until(() => reviewCalls(page).then(rows => rows.length), n + 1, name);
  }
  assert.deepEqual(await reviewCalls(page), [
    { id: 'fresh', holdId: 5, enabled: true, extra: true },
    { id: 'fresh', holdId: 5, enabled: true, renew: true },
    { id: 'fresh', holdId: 5, enabled: true, unverified: true },
  ]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-o the round limit keeps its two buttons and adds "새 검증 대화로 다시"', { timeout: 120000 }, async () => {
  const { page, errors } = await open('planner=claude&scenario=limit');
  const limit = page.getByTestId('start12-review-limit');
  await limit.waitFor();
  await limit.getByText('계획 검증 횟수를 모두 썼습니다. 검증을 한 번 더 받거나, 새 검증 대화로 다시 받거나, 검증 없이 계속할 수 있습니다.', { exact: true }).waitFor();
  assert.equal(await page.getByTestId('start12-review-halt').count(), 0);
  const names = await limit.getByRole('button').allInnerTexts();
  assert.deepEqual(names, ['검증 1회 더', '새 검증 대화로 다시', '검증 없이 계속']);
  await button(limit, '새 검증 대화로 다시').click();
  await page.getByTestId('development-start-saved').getByText('요청함', { exact: true }).waitFor();
  assert.deepEqual(await reviewCalls(page), [{ id: 'fresh', holdId: 3, enabled: true, renew: true }]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-p unverified records are listed; once the plan is handed on there is nothing to skip', { timeout: 120000 }, async () => {
  for (const stage of ['done', 'unverified_approved', 'off']) {
    const { page, errors } = await open(`planner=claude&scenario=handed&stage=${stage}&gaps=1`);
    await page.getByTestId('development-start-saved').waitFor();
    assert.equal(await page.getByTestId('start12-review-gaps').innerText(),
      '검증 기록 없음: 첫 계획 검증 없음: 사용자가 검증 건너뛰기를 골랐습니다. / 후속 계획 세대 2 검증 없이 전달: 사용자 선택', stage);
    assert.equal(await page.getByTestId('start12-review-skip').count(), 0, stage);
    assert.equal(await page.getByTestId('start12-review-limit').count(), 0, stage);
    assert.deepEqual(errors, []);
    await page.close();
  }
  const { page, errors } = await open('planner=claude&scenario=handed&stage=done');
  await page.getByTestId('start12-review-progress').waitFor();
  assert.equal(await page.getByTestId('start12-review-gaps').count(), 0, 'no records, no line');
  assert.deepEqual(errors, []);
  await page.close();
});

test('U1-p2 a review passed for the held plan has nothing to skip, as the server refuses it; an earlier plan\'s pass still offers it', { timeout: 120000 }, async () => {
  for (const [hash, shown] of [['h', 0], ['none', 0], ['old', 1]]) {
    const { page, errors } = await open(`planner=claude&scenario=passed&hash=${hash}`);
    await page.getByTestId('start12-review-progress').waitFor();
    assert.equal(await page.getByTestId('start12-review-skip').count(), shown, hash);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('U1-q a task without plan review and a solo task have no review area', { timeout: 120000 }, async () => {
  for (const [scenario, title] of [['unreviewed', '병렬개발 · 시작 설정'], ['solo', '단독개발 · 시작 설정']]) {
    const { page, errors } = await open(`planner=claude&scenario=${scenario}`);
    const saved = page.getByTestId('development-start-saved');
    await saved.getByText(title, { exact: true }).waitFor();
    assert.deepEqual(await shownIds(page), [], scenario);
    assert.equal(await saved.getByRole('button').count(), 0, scenario);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('U1-r a refused choice shows its text and can be pressed again; a double press sends once', { timeout: 120000 }, async () => {
  const { page, errors } = await open('planner=claude&scenario=reviewing&review=fail&reviewHold=1');
  const saved = page.getByTestId('development-start-saved');
  await saved.waitFor();
  await page.getByTestId('start12-review-skip').click();
  await page.getByTestId('start12-review-skip-confirm').evaluate(el => { el.click(); el.click(); });
  await page.getByTestId('start12-review-busy').waitFor();
  assert.equal(await page.getByTestId('start12-review-busy').innerText(), '요청을 처리하는 중…');
  assert.equal(await page.getByTestId('start12-review-skip-confirm').isDisabled(), true, 'disabled while sending');
  assert.equal(await page.getByTestId('start12-review-skip-cancel').isDisabled(), true);
  await page.evaluate(() => { window.releaseReview(); });
  await saved.getByText('준비 중', { exact: true }).waitFor();
  assert.equal((await reviewCalls(page)).length, 1, 'one call for a double press');
  assert.equal(await page.getByTestId('start12-review-busy').count(), 0);
  const skip = page.getByTestId('start12-review-skip');
  assert.equal(await skip.isDisabled(), false, 'can press again');
  await skip.click();
  await page.getByTestId('start12-review-skip-confirm').click();
  await page.evaluate(() => { window.releaseReview(); });
  await until(() => reviewCalls(page).then(rows => rows.length), 2, 'second try');
  assert.deepEqual(errors, []);
  await page.close();
  // The limit buttons recover the same way.
  {
    const { page, errors } = await open('planner=claude&scenario=limit&review=fail');
    const limit = page.getByTestId('start12-review-limit');
    await limit.waitFor();
    await button(limit, '검증 1회 더').click();
    await page.getByTestId('development-start-saved').getByText('준비 중', { exact: true }).waitFor();
    assert.equal(await button(limit, '검증 1회 더').isDisabled(), false);
    await button(limit, '검증 1회 더').click();
    await until(() => reviewCalls(page).then(rows => rows.length), 2, 'limit retry');
    assert.deepEqual(errors, []);
    await page.close();
  }
});
