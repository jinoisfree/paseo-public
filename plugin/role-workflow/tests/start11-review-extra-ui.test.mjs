import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// design-stage3 E-2 (U5): the contract 11 saved summary offers '검증 1회 더' at the plan review limit and is otherwise unchanged.
// Observed in a browser with fake RPCs; everything is in memory and no files are written.
let server, browser, url;
before(async () => {
  const bundle = await build({ stdin: { contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {DevelopmentStart} from './client/development-start';
const q=new URLSearchParams(location.search);
window.calls=[];
window.reviewHold=q.has('reviewHold');
window.reviewResult={ok:q.get('review')!=='fail',detail:q.get('review')==='fail'?'준비 중':'요청함'};
const handlers={
  'workflow.select-plan-review':input=>{window.calls.push({rpc:'workflow.select-plan-review',input});
    return window.reviewHold?new Promise(resolve=>{window.releaseReview=()=>resolve(window.reviewResult);}):Promise.resolve(window.reviewResult);},
};
window.rpc=new Proxy(handlers,{get:(target,name)=>target[name]??(async input=>{window.calls.push({rpc:name,input});throw new Error('unexpected '+String(name));})});
const selection={scope:'시험 범위',mode:'single',requestId:'eleven',location:'separate',workerChoice:{provider:'codex',model:'builder',thinking:'high'},
  branchDefault:null,reviewChoice:q.get('review')==='off'?null:{provider:'claude',model:'reviewer',thinking:'deep'},placement:'wait'};
const held={id:7,decisionHash:'h',summary:'요약',handoff:'인계'};
const scenarios={
  limit:{status:'needs_input',planReview:{stage:'limit',round:2,maxRounds:2},heldApproval:held},
  'limit-unheld':{status:'needs_input',planReview:{stage:'limit',round:2,maxRounds:2},heldApproval:null},
  reviewing:{status:'active',planReview:{stage:'reviewing',round:1,maxRounds:2},heldApproval:held},
  completed:{status:'completed',planReview:{stage:'limit',round:2,maxRounds:2},heldApproval:held},
  retired:{status:'needs_input',retired:true,planReview:{stage:'limit',round:2,maxRounds:2},heldApproval:held},
};
window.w={id:'eleven',contract:11,mode:'federated',turns:0,startSelection:selection,
  plannerAgent:{provider:'claude',model:'planner',thinking:'high'},...scenarios[q.get('scenario')??'limit']};
const theme={colors:{surface0:'#111',surface1:'#181818',surface2:'#222',border:'#555',foreground:'#eee',foregroundMuted:'#aaa',accent:'#3366ff',accentForeground:'#ffffff',statusSuccess:'#22aa55',statusWarning:'#e0a020',statusDanger:'#d33'}};
function App(){const[w]=useState(window.w);return <DevelopmentStart workflow={w} theme={theme} onChanged={()=>{window.changed=(window.changed??0)+1;}}/>;}
createRoot(document.getElementById('root')).render(<App/>);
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
const open = async query => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(url(query));
  const saved = page.getByTestId('development-start-saved');
  await saved.waitFor();
  return { page, errors, saved };
};
const calls = page => page.evaluate(() => window.calls);
// The earlier summary lines, in screen order.
const SUMMARY = ['위임 개발(단일) · 시작 설정', '시험 범위', '별도 구현 대화', '구현 담당 · Codex · builder · high',
  '계획 검증 · Claude Code · reviewer · deep', '다른 작업과 겹칠 때 · 앞 작업이 끝나면 시작'];
const summary = saved => saved.evaluate(el => [...el.children].slice(0, 6).map(child => child.innerText));

test('U5-a at the limit with a held plan the contract 11 summary offers "검증 1회 더" and sends extra with the holdId', { timeout: 120000 }, async () => {
  const { page, errors, saved } = await open('scenario=limit');
  assert.deepEqual(await summary(saved), SUMMARY);
  const extra = page.getByTestId('start11-review-extra');
  assert.equal(await extra.innerText(), '검증 1회 더');
  assert.equal(await saved.getByText('계획 검증 횟수를 모두 썼습니다. 검증을 한 번 더 받을 수 있습니다.', { exact: true }).count(), 1);
  // No contract 12 exit appears on the contract 11 summary.
  for (const name of ['검증 없이 계속', '새 검증 대화로 다시', '검증 건너뛰기'])
    assert.equal(await saved.getByRole('button', { name, exact: true }).count(), 0, name);
  assert.deepEqual(await saved.getByRole('button').allInnerTexts(), ['검증 1회 더']);
  await extra.click();
  await saved.getByText('요청함', { exact: true }).waitFor();
  assert.deepEqual(await calls(page), [{ rpc: 'workflow.select-plan-review', input: { id: 'eleven', holdId: 7, enabled: true, extra: true } }]);
  assert.equal(await page.evaluate(() => window.changed), 1);
  assert.deepEqual(errors, []);
  await page.close();
});

test('U5-b a refusal shows its text and the button can be pressed again; a double press sends once', { timeout: 120000 }, async () => {
  const { page, errors, saved } = await open('scenario=limit&review=fail&reviewHold=1');
  const extra = page.getByTestId('start11-review-extra');
  await extra.evaluate(el => { el.click(); el.click(); });
  await saved.getByText('요청을 처리하는 중…', { exact: true }).waitFor();
  assert.equal(await extra.isDisabled(), true, 'disabled while sending');
  await page.evaluate(() => { window.releaseReview(); });
  await saved.getByText('준비 중', { exact: true }).waitFor();
  assert.equal((await calls(page)).length, 1, 'one call for a double press');
  assert.equal(await extra.isDisabled(), false, 'can press again');
  await extra.click();
  await page.evaluate(() => { window.releaseReview(); });
  await until(() => calls(page).then(rows => rows.length), 2, 'second try');
  assert.deepEqual(errors, []);
  await page.close();
});

test('U5-c without the limit, a held plan, an open task or plan review the summary is the earlier one with no button', { timeout: 120000 }, async () => {
  for (const scenario of ['limit-unheld', 'reviewing', 'completed', 'retired']) {
    const { page, errors, saved } = await open(`scenario=${scenario}`);
    assert.deepEqual(await summary(saved), SUMMARY, scenario);
    assert.equal(await saved.evaluate(el => el.children.length), 6, scenario);
    assert.equal(await page.getByTestId('start11-review-extra').count(), 0, scenario);
    assert.equal(await saved.getByRole('button').count(), 0, scenario);
    assert.deepEqual(errors, []);
    await page.close();
  }
  const { page, errors, saved } = await open('scenario=reviewing&review=off');
  await saved.getByText('계획 검증 · 검증 안 함', { exact: true }).waitFor();
  assert.equal(await saved.getByRole('button').count(), 0);
  assert.deepEqual(await calls(page), []);
  assert.deepEqual(errors, []);
  await page.close();
});
