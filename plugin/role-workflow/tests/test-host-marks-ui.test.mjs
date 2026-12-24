import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

test("the workspace row and the conversation are marked only while their tests run there", { timeout: 90_000 }, async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const bundle = await build({
    stdin: {
      resolveDir: root,
      loader: "tsx",
      contents: `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { registerTestHostMarks } from './client/test-host-marks';
window.reads = 0; window.runs = [];
const rpc = async contract => { window.reads++; if (window.fail) throw new Error('끊김'); return { runs: window.runs, name: contract.name }; };
const items = {}, removed = [];
const add = kind => item => { items[kind] = item; return () => removed.push(kind); };
window.removed = removed;
window.old = typeof registerTestHostMarks({ rpc });
window.stop = registerTestHostMarks({ rpc, addWorkspaceRowBadgeItem: add('badge'), addComposerPillItem: add('pill') });
function App() {
  const [shown, setShown] = useState(true), [Content, setContent] = useState(null);
  window.setShown = setShown;
  if (!shown) return null;
  const { badge: { Component: Badge }, pill: { Component: Pill } } = items;
  return <>
    {['w1', 'w2'].map(id => <div key={id} id={id}><Badge workspaceId={id} /></div>)}
    {['a1', 'a2'].map(id => <div key={id} id={id}><Pill agentId={id} openPopover={next => setContent(() => next)} /></div>)}
    <div id='popover'>{Content && <Content theme={{ colors: { foreground: '#111' } }} />}</div>
  </>;
}
createRoot(document.getElementById('root')).render(<App />);
`,
    },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    alias: { "react-native": "react-native-web" },
    plugins: [{ name: "fake-plugin-sdk", setup(builder) {
      builder.onResolve({ filter: /^@getpaseo\/plugin(?:\/client\/ui)?$/ }, ({ path }) => ({ path, namespace: "sdk" }));
      builder.onLoad({ filter: /.*/, namespace: "sdk" }, ({ path }) => ({
        resolveDir: root, loader: "jsx",
        contents: path === "@getpaseo/plugin" ? "export const defineRpc = contract => contract;" : `
export const WorkspaceRowBadge = ({ label, tone }) => <span data-tone={tone}>{label}</span>;
export const ComposerPill = ({ label, onPress }) => <button onClick={onPress}>{label}</button>;`,
      }));
    } }],
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.install();
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="root"></div>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const texts = () => page.evaluate(() => ["w1", "w2", "a1", "a2"].map((id) => document.getElementById(id).textContent));
  const poll = async (state) => {
    await page.evaluate((next) => Object.assign(window, next), state);
    await page.clock.runFor(5000);
    await page.evaluate(() => new Promise((resolve) => queueMicrotask(resolve)));
    await page.clock.runFor(100);
  };

  await page.locator("#w1").waitFor({ state: "attached" });
  assert.equal(await page.evaluate(() => window.old), "function"); // An app without these registrations loads and shows nothing.
  await poll({});
  assert.deepEqual(await texts(), ["", "", "", ""]);
  const run = (agentId, seconds) => ({ workspaceId: "w1", agentId, seconds });
  await poll({ runs: [run("a1", 30), run("a1", 192), run("other", 900)] });
  assert.deepEqual(await texts(), ["맥북 시험 중", "", "맥북에서 시험 중 · 3분 12초", ""]);
  await page.locator("#a1 button").click();
  await page.locator("#popover", { hasText: "끝나면 이 표시가 사라집니다." }).waitFor();
  const before = await page.evaluate(() => window.reads);
  await poll({});
  assert.equal(await page.evaluate(() => window.reads), before + 1, "every mark shares one read");
  await poll({ fail: true });
  assert.deepEqual(await texts(), ["", "", "", ""]);
  await poll({ fail: false });
  assert.equal((await texts())[0], "맥북 시험 중");
  await poll({ runs: [] });
  assert.deepEqual(await texts(), ["", "", "", ""]);

  await page.evaluate(() => window.setShown(false));
  await page.clock.runFor(100);
  const idle = await page.evaluate(() => window.reads);
  await page.clock.runFor(20_000);
  assert.equal(await page.evaluate(() => window.reads), idle, "nothing is read while no mark is on screen");
  await page.evaluate(() => window.stop());
  assert.deepEqual(await page.evaluate(() => window.removed), ["badge", "pill"]);
  assert.deepEqual(errors, []);
});
