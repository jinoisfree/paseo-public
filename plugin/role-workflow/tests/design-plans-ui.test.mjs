import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { example, unavailable } from './design-plans-fixture.mjs';

/** The shipped selection screen at a wide and a narrow width, with the choices routed to a recording stub. */
test('AT1-12 the last screen shows both plans, the immediate count and one button per way forward', { timeout: 90000 }, async t => {
  const root = path.resolve(import.meta.dirname, '..');
  const bundle = await build({ stdin: { contents: `
import React from 'react';import {createRoot} from 'react-dom/client';
import {ModePickerCard} from './client/mode-picker';
import {designPlansView,validateDesignPlans} from './shared/design-plans';
const scenario=window.__scenario;
const checked=scenario.plans?validateDesignPlans(scenario.plans):null;
const state={version:'a'.repeat(64),key:'k',plans:checked?.ok?checked.plans:null,issue:scenario.issue||'',repairAsked:!!scenario.issue,posted:true,closed:!!scenario.closed,stale:!!scenario.stale,outbox:scenario.outbox||null};
window.__workflow={id:'task',contract:9,mode:scenario.mode||'undecided',brainstorm:true,status:'active',detail:'',parallel:null,planAgentId:'A',designPlans:designPlansView(state)};
window.__calls=[];window.__read=async()=>({workflows:[window.__workflow]});
window.__mode=async input=>{window.__calls.push(input);return {ok:true,detail:'선택했습니다'};};
const theme={colors:{foreground:'#eee',foregroundMuted:'#aaa',border:'#555'}};
createRoot(document.getElementById('root')).render(<ModePickerCard item={{data:{workflowId:'task'}}} theme={theme}/>);
`, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', alias: { 'react-native': 'react-native-web' },
    plugins: [{ name: 'sdk', setup(b) {
      b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, args => ({ path: args.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, args => ({ contents: args.path.endsWith('/client')
        ? "export const useRpc=c=>c.name==='workflow.status'?window.__read:window.__mode;" : 'export const defineRpc=x=>x;' }));
    } }] });
  const server = createServer((request, response) => {
    const js = request.url.startsWith('/bundle.js');
    response.setHeader('Content-Type', js ? 'application/javascript' : 'text/html');
    response.end(js ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const open = async (viewport, scenario) => {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(value => { window.__scenario = value; }, scenario);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    return { page, errors };
  };
  const box = async (page, text) => (await page.getByText(text, { exact: false }).first().boundingBox());
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const wide = viewport.width > 800;
    const { page, errors } = await open(viewport, { plans: example() });
    await page.getByText('두 실행안이 준비됐습니다. 진행 방식을 선택하세요', { exact: true }).waitFor();
    // Both plans carry what the plan promised: sequence, files, prerequisites, integration and the immediate count.
    for (const text of ['공통 요구', '일반개발안', '병렬개발안 · 3갈래', '즉시 실행 2개', '1. 목록 명령 추가', '변경 대상: tools/docs/list.ts, tools/docs/list.test.ts',
      '결과물: 정렬된 목록 출력', '검사: C1 · 수락 기준: AC1', '파일 소유: tools/docs/rename.ts, tools/docs/rename.test.ts', '선행: B', '선행: 없음', '통합 순서: A → B → C', '통합 검사: C1, C2',
      '갈래 수 이유:', 'AC1 목록 명령이 문서 이름을 정렬해 보여 준다', '검사 C2: npm run typecheck'])
      assert.ok(await page.getByText(text, { exact: false }).first().isVisible(), `${viewport.width}: ${text}`);
    const general = await box(page, '일반개발안'), parallel = await box(page, '병렬개발안 · 3갈래');
    if (wide) assert.ok(Math.abs(general.y - parallel.y) < 4 && parallel.x > general.x + 100, 'wide: the plans sit side by side');
    else assert.ok(parallel.y > general.y + 60 && Math.abs(parallel.x - general.x) < 40, 'narrow: the plans are stacked');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${viewport.width}: no horizontal overflow`);
    const names = await page.getByRole('button').allInnerTexts();
    assert.deepEqual(names, ['일반개발로 진행', '병렬개발로 진행 · 3갈래', '단일개발', '논의로 마침']);
    for (const [name, mode] of [['일반개발로 진행', 'general'], ['병렬개발로 진행 · 3갈래', 'parallel'], ['단일개발', 'single'], ['논의로 마침', 'discuss']]) {
      await page.getByRole('button', { name, exact: true }).click();
      assert.equal((await page.evaluate(() => window.__calls.at(-1))).mode, mode);
    }
    assert.deepEqual(await page.evaluate(() => window.__calls.map(c => c.mode)), ['general', 'parallel', 'single', 'discuss']);
    assert.deepEqual(errors, []);
    await page.close();

    // A split that is not possible: the reason, and no parallel button.
    const split = await open(viewport, { plans: unavailable() });
    await split.page.getByText('나눌 수 없습니다: 명령이 한 파일을 함께 고쳐야 해 갈래로 나눌 수 없다', { exact: true }).waitFor();
    assert.deepEqual(await split.page.getByRole('button').allInnerTexts(), ['일반개발로 진행', '단일개발', '논의로 마침']);
    assert.equal(await split.page.getByText('즉시 실행', { exact: false }).count(), 0);
    await split.page.close();

    // An incomplete plan: only the reason and the paths that need no finished plan.
    const incomplete = await open(viewport, { issue: '실행안이 완성되지 않아 개발 선택지를 내지 않습니다: 일반안이 수락 기준을 빠뜨렸습니다: AC3' });
    await incomplete.page.getByText('일반안이 수락 기준을 빠뜨렸습니다: AC3', { exact: false }).waitFor();
    assert.deepEqual(await incomplete.page.getByRole('button').allInnerTexts(), ['단일개발', '논의로 마침']);
    await incomplete.page.close();

    // The discussion went on: the plans stay readable, only the ways that need them are gone, and the reason is shown.
    const stale = await open(viewport, { plans: example(), stale: true });
    await stale.page.getByText('논의가 이어져 실행안을 다시 받아야 합니다. 아래 안은 이전 논의 기준입니다.', { exact: true }).waitFor();
    assert.deepEqual(await stale.page.getByRole('button').allInnerTexts(), ['단일개발', '논의로 마침']);
    assert.ok(await stale.page.getByText('병렬개발안 · 3갈래', { exact: false }).first().isVisible());
    await stale.page.close();
    // A message the planner still owes is announced instead of dropped.
    const owed = await open(viewport, { plans: example(), outbox: { id: 'x', prompt: 'p', stage: 'queued', attempts: 0 } });
    await owed.page.getByText('계획 담당이 응답을 마치면 안내를 한 번 보냅니다.', { exact: true }).waitFor();
    await owed.page.close();
    const unknown = await open(viewport, { plans: example(), outbox: { id: 'x', prompt: 'p', stage: 'uncertain', attempts: 2 } });
    await unknown.page.getByText('계획 담당에게 보낸 안내의 수신을 확인하지 못했습니다. 계획 담당 대화에서 확인하고 직접 이어가세요.', { exact: true }).waitFor();
    await unknown.page.close();

    // After the discussion was ended or a way was chosen the screen keeps the plans and offers nothing.
    for (const [scenario, text] of [[{ plans: example(), closed: true }, '논의로 마쳤습니다.'], [{ plans: example(), mode: 'general' }, '진행 방식을 정했습니다.']]) {
      const done = await open(viewport, scenario);
      await done.page.getByText(text, { exact: true }).waitFor();
      assert.equal(await done.page.getByRole('button').count(), 0);
      await done.page.close();
    }
  }
});
