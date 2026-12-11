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
