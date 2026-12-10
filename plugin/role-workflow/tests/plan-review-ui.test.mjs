import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// AC-11/12/17: observe the real picker and its submitted RPC at two viewport sizes.
test('review picker shows eligibility and progress, and one start button saves the card and starts or reserves',{timeout:60000},async t=>{
 const bundle=await build({stdin:{contents:`
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {ExecutorPicker} from './client/executor-picker';
window.calls=[];window.w={id:'task',contract:7,mode:'federated',status:'needs_input',executeAgentId:null,firstPlan:true,heldPlan:true,heldApproval:{id:1,summary:'계획',handoff:'handoff.md',decisionHash:'a'.repeat(64)},selection:{provider:'codex',model:'builder',thinking:'high'},reviewSelection:{enabled:null},planReview:{stage:'waiting_choice',round:0,maxRounds:2,path:'docs/changes/test/plan-review.md',verdict:null,outcome:null}};
if(location.search.includes('subagents'))Object.assign(window.w,{contract:10,startWait:[],subagents:{plan:location.search.includes('noplan')?null:{branches:['A','B','C'].map((id,n)=>({id,title:'갈래 '+id,files:[id+'.ts'],dependsOn:n===2?['A']:[],difficulty:'보통'})),sharedFiles:[]},choices:{},runs:[],issue:''}});
if(location.search.includes('retired'))Object.assign(window.w,{retired:true});
window.options=async()=>({providers:[{provider:'codex',mode:'read-only',reason:'읽기 전용 모드 없음',models:[]},{provider:'claude',mode:'plan',reason:null,models:[{id:'same',label:'Same planner',reason:'계획담당과 같은 모델',thinkingOptions:[]},{id:'other',label:'Other reviewer',reason:null,thinkingOptions:[{id:'high',label:'Review high',isDefault:true}]}]}]});
if(location.search.includes('none'))window.options=async()=>({providers:[{provider:'codex',mode:'read-only',reason:'읽기 전용 모드 없음',models:[]},{provider:'claude',mode:'plan',reason:'꺼진 제품',models:[]}]});
if(location.search.includes('early'))Object.assign(window.w,{brainstorm:true,heldApproval:null,heldPlan:false,reviewSelection:{enabled:true}});
if(location.search.includes('off'))window.w.reviewSelection={enabled:false};
if(location.search.includes('unanswered'))window.w.reviewSelection={enabled:null};
if(location.search.includes('reserve'))Object.assign(window.w,{reviewSelection:{enabled:true},planReview:{...window.w.planReview,stage:'reviewing',round:1}});
window.models=async()=>({models:[{id:'builder',label:'Builder',thinkingOptions:[{id:'high',label:'High'}]}],error:null});
window.choose=async input=>{window.calls.push(input);if(window.failSave)throw new Error('저장 실패');if(window.delaySave)await new Promise(r=>window.resolveSave=r);if(input.start)window.w={...window.w,implementationReserved:true,reservedPlacement:input.placement,...(input.review?{reviewSelection:{...input.review,stage:'ready'}}:{}),...(input.review?.enabled&&window.w.heldApproval?{planReview:{...window.w.planReview,stage:'reviewing',round:1}}:{})};return {ok:true,detail:'구현 승인'};};
window.review=async input=>{window.calls.push(input);window.w={...window.w,reviewSelection:{...input,stage:'ready'},planReview:{...window.w.planReview,stage:input.enabled?'reviewing':'off',round:input.enabled?1:0}};return {ok:true,detail:'확인'};};
window.cancel=async input=>{window.calls.push(input);window.w={...window.w,implementationReserved:false};return {ok:true,detail:'예약 취소'};};
const theme={colors:{foreground:'#ddd',foregroundMuted:'#aaa',border:'#555'}};
function App(){const[w,setW]=useState(window.w);const[key,setKey]=useState(0);window.remount=()=>setKey(k=>k+1);window.update=()=>setW({...window.w});return <ExecutorPicker key={key} workflow={w} theme={theme} onChanged={window.update} placementDefault={new URLSearchParams(location.search).get('default')??'ask'}/>;}
createRoot(document.getElementById('root')).render(<App/>);
`,resolveDir:path.resolve(import.meta.dirname,'..'),loader:'tsx'},bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',alias:{'react-native':'react-native-web'},plugins:[{name:'sdk',setup(b){b.onResolve({filter:/^@getpaseo\/plugin(?:\/client)?$/},a=>({path:a.path,namespace:'sdk'}));b.onLoad({filter:/.*/,namespace:'sdk'},a=>({contents:a.path.endsWith('/client')?"export const useRpc=c=>c.name==='workflow.models'?window.models:c.name==='workflow.review-options'?window.options:c.name==='workflow.select-plan-review'?window.review:c.name==='workflow.cancel-implementation-reservation'?window.cancel:window.choose;":"export const defineRpc=x=>x;"}));}}]});
 const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/bundle.js'?'application/javascript':'text/html');res.end(req.url==='/bundle.js'?bundle.outputFiles[0].text:'<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
 for(const width of [390,1280]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  const url=q=>`http://127.0.0.1:${server.address().port}${q?'?'+q:''}`;
  const calls=()=>page.evaluate(()=>window.calls);
  const review=page.getByTestId('plan-review-picker');
  const start=page.getByRole('button',{name:'검증 통과 시 구현 시작',exact:true}),startOff=page.getByRole('button',{name:'구현 시작',exact:true});
  // A parallel task (contract 10) offers one row per branch; a chosen branch is sent, unchosen branches use the executor's model.
  await page.goto(url('subagents=1'));
  await page.getByRole('button',{name:'✓ High',exact:true}).waitFor();
  const zone=page.getByTestId('subagent-zone');
  await zone.waitFor();
  assert.equal(await page.getByRole('button',{name:'병렬 구현 시작'}).count(),0);
  assert.equal(await page.locator('[data-testid^="parallel-branch-"]').count(),0);
  assert.equal(await page.getByText(/요구 기준/).count(),0);
  assert.deepEqual(await zone.locator('[data-testid^="subagent-branch-"]').evaluateAll(els=>els.map(el=>el.dataset.testid)),['subagent-branch-A','subagent-branch-B','subagent-branch-C']);
  for(const id of ['A','B','C'])assert.equal(await page.getByTestId(`subagent-branch-${id}`).getByRole('button',{name:'✓ 구현 담당과 같음',exact:true}).count(),1);
  await page.getByTestId('subagent-branch-C').getByText('C · 갈래 C (선행 A)',{exact:true}).waitFor();
  const branchB=page.getByTestId('subagent-branch-B');
  await branchB.getByRole('button',{name:'Builder',exact:true}).click();
  await branchB.getByRole('button',{name:'✓ High',exact:true}).waitFor();
  assert.equal(await branchB.getByRole('button',{name:'구현 담당과 같음',exact:true}).count(),1);
  await review.getByRole('button',{name:'검증 안 함',exact:true}).click();
  await page.getByRole('button',{name:'별도 폴더에서 바로 시작',exact:true}).click();
  await startOff.click();
  await page.waitForFunction(()=>window.calls.length===1);
  assert.deepEqual(await calls(),[{id:'task',provider:'codex',model:'builder',thinking:'high',holdId:1,start:true,placement:'worktree',review:{enabled:false},subagents:{B:{model:'builder',thinking:'high'}}}]);
  // Before the branch plan arrives the zone says so and no branch is chosen.
  await page.goto(url('subagents=1&noplan=1'));
  await page.getByRole('button',{name:'✓ High',exact:true}).waitFor();
  await page.getByText('갈래 계획이 나오면 갈래별로 고를 수 있습니다.',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-testid^="subagent-branch-"]').count(),0);
  // A retired task shows no card at all.
  await page.goto(url('subagents=1&retired=1'));
  await page.waitForFunction(()=>document.getElementById('root').childElementCount===0);
  assert.equal(await page.getByTestId('executor-picker').count(),0);

  // Held plan: the review choice gates the start; a running or passed review does not.
  await page.goto(url(''));
  await page.getByRole('button',{name:'✓ High',exact:true}).waitFor();assert.equal(await start.isDisabled(),true);
  assert.equal(await page.getByRole('button',{name:'이 담당에게 구현 맡기기',exact:true}).count(),0);
  assert.equal(await page.getByTestId('subagent-zone').count(),0);
  await page.getByTestId('start-blockers').getByText('먼저 고를 것: 계획 검증 받을지, 다른 작업과 겹칠 때 방법',{exact:true}).waitFor();
  await page.getByRole('button',{name:'검증 받기',exact:true}).click();
  assert.equal(await review.getByRole('button',{name:/Codex ·/}).isDisabled(),true);
  await review.getByRole('button',{name:'Claude Code',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:/Same planner/}).isDisabled(),true);
  await page.getByRole('button',{name:'Other reviewer',exact:true}).click();
  await page.getByRole('button',{name:'✓ Review high (기본)',exact:true}).waitFor();
  await page.getByRole('button',{name:/Review high/}).click();
  // AC-6: all four selection groups share wrapping rows and selected button styles.
  const groups=[review.getByRole('button',{name:'✓ 검증 받기',exact:true}),review.getByRole('button',{name:'✓ Claude Code',exact:true}),review.getByRole('button',{name:'✓ Other reviewer',exact:true}),review.getByRole('button',{name:'✓ Review high (기본)',exact:true})];
  for(const group of groups)assert.deepEqual(await group.evaluate(el=>{const s=getComputedStyle(el.parentElement);return [s.flexDirection,s.flexWrap];}),['row','wrap']);
  const style=el=>{const s=getComputedStyle(el);return [s.paddingTop,s.paddingLeft,s.borderColor,s.borderWidth,s.borderRadius];};
  assert.deepEqual(await groups[3].evaluate(style),await page.getByRole('button',{name:'✓ High',exact:true}).evaluate(style));
  for(const gone of ['이 AI로 검증 시작','검증 없이 진행','이 설정으로 자동 진행'])assert.equal(await page.getByRole('button',{name:gone,exact:true}).count(),0,gone);
  assert.equal(await start.isDisabled(),true);
  await page.getByRole('button',{name:'별도 폴더에서 바로 시작',exact:true}).click();
  assert.equal(await start.isEnabled(),true);await start.click();
  await page.waitForFunction(()=>window.calls.length===1);
  assert.deepEqual(await calls(),[{id:'task',provider:'codex',model:'builder',thinking:'high',holdId:1,start:true,placement:'worktree',review:{enabled:true,provider:'claude',model:'other',thinking:'high'}}]);
  await page.getByText(/검증 1\/2회 · 검증 중/).waitFor();
  await page.getByText(/구현 시작 예약됨 — 검증을 통과하면 자동으로 시작합니다/).waitFor();
  // The review ran, so its choices are locked and the start stays pressable.
  await review.getByText('진행 중·완료',{exact:true}).waitFor();
  assert.equal(await review.getByRole('button',{name:/검증 받기|검증 안 함/}).count(),0);
  assert.equal(await start.isEnabled(),true);
  await page.evaluate(()=>{window.w.planReview={...window.w.planReview,stage:'passed',hash:'a'.repeat(64),verdict:{verdict:'APPROVED',findings:[]}};window.update();});
  await page.getByText(/검증 1\/2회 · 통과/).waitFor();assert.equal(await start.isEnabled(),true);await start.click();
  await page.waitForFunction(()=>window.calls.length===2);
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),{id:'task',provider:'codex',model:'builder',thinking:'high',holdId:1,start:true,placement:'worktree'});
  await page.evaluate(()=>{window.w.planReview={...window.w.planReview,stage:'limit',verdict:{verdict:'BLOCKED',findings:[{severity:'차단'}]},round:2};window.update();});
  await page.getByRole('button',{name:'검증 1회 더',exact:true}).waitFor();
  assert.equal(await start.isDisabled(),true);
  await page.getByRole('button',{name:'검증 통과 없이 구현',exact:true}).click();
  await page.waitForFunction(()=>window.calls.length===3);
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),{id:'task',provider:'codex',model:'builder',thinking:'high',holdId:1,unverified:true});
  assert.equal(await page.getByText(/꼭 고칠 점 1개/).count(),1);assert.deepEqual(errors,[]);
  await page.goto(url('none=1'));
  await page.getByText('검증할 수 있는 AI가 없습니다. 계획 담당과 다른 모델을 켜고 읽기 전용 모드를 확인하세요.',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'검증 받기',exact:true}).isDisabled(),true);assert.deepEqual(await calls(),[]);

  // Early draft: the card is saved only by the start button, which reserves the start until the first plan passes.
  await page.goto(url('early=1'));
  await review.getByRole('button',{name:'Claude Code',exact:true}).click();
  await page.getByRole('button',{name:'Other reviewer',exact:true}).click();
  await page.getByRole('button',{name:/Review high/}).click();
  assert.equal(await start.isDisabled(),true);
  await page.getByTestId('start-blockers').getByText('먼저 고를 것: 다른 작업과 겹칠 때 방법',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'검증 담당 초안 저장',exact:true}).count(),0);
  await review.getByText('선택됨',{exact:true}).waitFor();
  assert.deepEqual(await calls(),[]);
  assert.equal(await page.evaluate(()=>window.w.reviewSelection.stage),undefined);
  await page.getByRole('button',{name:'별도 폴더에서 바로 시작',exact:true}).click();
  await page.evaluate(()=>window.failSave=true);await start.click();
  await page.getByText('저장 실패',{exact:true}).waitFor();
  assert.equal(await page.getByText(/구현 시작 예약됨/).count(),0);
  await page.evaluate(()=>{window.failSave=false;window.calls=[];window.delaySave=true;});await start.click();
  await page.getByText('확인 중…',{exact:true}).waitFor();
  assert.equal(await page.getByText(/구현 시작 예약됨/).count(),0);
  await page.evaluate(()=>window.resolveSave());
  await page.getByText(/구현 시작 예약됨 — 검증을 통과하면 자동으로 시작합니다/).waitFor();
  await page.getByText(/첫 계획 기다리는 중/).waitFor();
  await page.getByText(/검증 설정이 저장되었습니다. 계획 담당이 첫 계획을 제출하면 자동으로 검증합니다./).waitFor();
  await page.evaluate(()=>{window.update();window.remount();});
  await review.getByRole('button',{name:'✓ Other reviewer',exact:true}).waitFor();
  await page.getByRole('button',{name:'✓ 별도 폴더에서 바로 시작',exact:true}).waitFor();
  // A local change after saving is not sent until the button is pressed again.
  await review.getByRole('button',{name:'검증 안 함',exact:true}).click();
  await startOff.waitFor();
  await page.getByText(/첫 계획 기다리는 중/).waitFor();
  assert.equal(await page.evaluate(()=>window.w.reviewSelection.enabled),true);
  assert.deepEqual(await calls(),[{id:'task',provider:'codex',model:'builder',thinking:'high',start:true,review:{enabled:true,provider:'claude',model:'other',thinking:'high'},placement:'worktree'}]);
  await page.getByRole('button',{name:'예약 취소',exact:true}).click();
  await page.waitForFunction(()=>window.calls.length===2);
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),{id:'task'});
  await page.waitForFunction(()=>!document.body.innerText.includes('구현 시작 예약됨'));
  await page.goto(url('early=off&default=wait'));
  await page.getByRole('button',{name:'✓ 앞 작업이 끝나면 시작',exact:true}).waitFor();
  await startOff.click();
  await page.waitForFunction(()=>window.calls.length===1);
  assert.deepEqual(await calls(),[{id:'task',provider:'codex',model:'builder',thinking:'high',start:true,review:{enabled:false},placement:'wait'}]);
  await page.getByText(/구현 시작 예약됨 — 계획이 나오면 바로 구현을 시작합니다/).waitFor();
  await page.goto(url('early=unanswered'));
  await page.getByRole('button',{name:'✓ High',exact:true}).waitFor();
  await page.getByRole('button',{name:'별도 폴더에서 바로 시작',exact:true}).click();
  assert.equal(await start.isDisabled(),true);
  await page.getByRole('button',{name:'검증 안 함',exact:true}).click();
  await startOff.click();
  await page.waitForFunction(()=>window.calls.length===1);
  assert.equal(await page.evaluate(()=>window.calls.at(-1).review.enabled),false);
  assert.equal(await page.evaluate(()=>window.calls.at(-1).start),true);
  // AC-P3: a held plan submits the same combined configuration in one RPC.
  for(const enabled of [false,true]){
   await page.goto(url(`held=${enabled?'on':'off'}`));
   await page.getByRole('button',{name:'✓ High',exact:true}).waitFor();
   if(enabled){await page.getByRole('button',{name:'검증 받기',exact:true}).click();await review.getByRole('button',{name:'Claude Code',exact:true}).click();await page.getByRole('button',{name:'Other reviewer',exact:true}).click();}
   else await review.getByRole('button',{name:'✓ 검증 안 함',exact:true}).waitFor();
   await page.getByRole('button',{name:'별도 폴더에서 바로 시작',exact:true}).click();
   assert.equal(await page.getByRole('button',{name:'이 담당에게 구현 맡기기',exact:true}).count(),0);
   assert.equal(await page.getByRole('button',{name:enabled?'이 AI로 검증 시작':'검증 없이 진행',exact:true}).count(),0);
   await (enabled?start:startOff).click();
   await page.waitForFunction(()=>window.calls.length===1);
   assert.deepEqual(await calls(),[{id:'task',provider:'codex',model:'builder',thinking:'high',holdId:1,start:true,review:enabled?{enabled:true,provider:'claude',model:'other',thinking:'high'}:{enabled:false},placement:'worktree'}]);
  }
  // A review already running locks the review step; the start is pressable and reserves without resending the review.
  await page.goto(url('reserve=1'));
  await page.getByRole('button',{name:'✓ High',exact:true}).waitFor();
  await review.getByText('진행 중·완료',{exact:true}).waitFor();
  await page.getByRole('button',{name:'별도 폴더에서 바로 시작',exact:true}).click();
  assert.equal(await start.isEnabled(),true);
  await start.click();
  await page.waitForFunction(()=>window.calls.length===1);
  assert.deepEqual(await calls(),[{id:'task',provider:'codex',model:'builder',thinking:'high',holdId:1,start:true,placement:'worktree'}]);
  await page.getByText(/구현 시작 예약됨/).waitFor();
  assert.deepEqual(errors,[]);
  await page.close();
 }
});
