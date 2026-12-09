import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { recovering } from './parallel-recovery-fixture.mjs';

const AUTH = 'authentication_error: 401 Invalid authentication credentials. Please run /login';

// V-15: the next login check is saved as milliseconds and shown as a time of day in the viewer's own time zone, never as a UTC string.
test('the next login check is shown in the viewer time zone on the result card and the branch row, while the record keeps milliseconds', { timeout: 90000 }, async t => {
  const x = await recovering(t);
  x.f.port.authFingerprint = async () => null;
  const { B } = await x.children();
  await x.fail(B.execute.id, AUTH);
  const view = (await x.f.engine.list()).workflows[0];
  const at = B.transientPause.nextCheckAt;
  assert.equal(view.outcome.action.at, at, 'the card carries the saved millisecond value');
  assert.equal(view.branches.find(b => b.id === 'B').loginAt, at, 'the branch row carries the saved millisecond value');
  assert.ok(!/\d{4}-\d\d-\d\dT/.test(JSON.stringify([view.outcome.action.reason, B.detail])), 'no UTC string is written for the screen');

  const bundle = await build({ stdin: { contents: `
import React from 'react';import {createRoot} from 'react-dom/client';import {BranchRows} from './client/executor-picker';
const theme = { colors:{foreground:"#ddd",foregroundMuted:"#aaa",border:"#555",accent:"#638cff",accentForeground:"#111"} };
createRoot(document.getElementById('root')).render(<BranchRows workflow={window.view} theme={theme} onChanged={()=>{}} openAgent={()=>{}}/>);
`, resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    alias: { 'react-native': 'react-native-web' }, plugins: [{ name: 'sdk', setup(b) {
      b.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, a => ({ path: a.path, namespace: 'sdk' }));
      b.onLoad({ filter: /.*/, namespace: 'sdk' }, a => ({ contents: a.path.endsWith('/client') ? 'export const useRpc=()=>async()=>({ok:true,detail:""});' : 'export const defineRpc=x=>x;' }));
    } }] });
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/bundle.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const times = [];
  for (const timezoneId of ['Asia/Seoul', 'America/Los_Angeles', 'UTC']) {
    const context = await browser.newContext({ timezoneId, viewport: { width: 390, height: 800 } });
    const page = await context.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(value => { window.view = value; }, view);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByTestId('parallel-action').waitFor();
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezoneId, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
    const action = await page.getByTestId('parallel-action').innerText();
    const rows = await page.evaluate(() => document.body.innerText);
    assert.ok(action.includes(`로그인하면 다음 확인(${clock})에 이어갑니다`), `${timezoneId}: the card shows ${clock}: ${action}`);
    assert.ok(rows.includes(`로그인 대기(claude) · 다음 확인 ${clock}`) || rows.includes(`로그인 대기(codex) · 다음 확인 ${clock}`), `${timezoneId}: the branch row shows ${clock}: ${rows.slice(0, 400)}`);
    assert.ok(!/\d{4}-\d\d-\d\dT/.test(rows), `${timezoneId}: a UTC string is on screen`);
    assert.deepEqual(errors, []);
    times.push(clock);
    await context.close();
  }
  assert.equal(new Set(times).size >= 2, true, 'the shown time follows the time zone: ' + times);
});
