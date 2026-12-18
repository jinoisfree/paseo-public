import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";

test("AC-02/AC-03/AC-04/AC-15: placement choices and RPC, T01: placement and mode card emphasis", { timeout: 60000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    stdin: { contents: `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { PlacementPickerCard } from './client/placement-picker';
import { ModePickerCard } from './client/mode-picker';
window.__workflow={id:'task',contract:5,mode:'undecided',status:'needs_input'};
window.__status=async()=>({workflows:[structuredClone(window.__workflow)]});
window.__calls=[];window.__fail=false;
window.__choose=async input=>{
  window.__calls.push(structuredClone(input));
  if(window.__hold) await new Promise(resolve=>{window.__release=resolve});
  return {ok:!window.__fail,detail:window.__fail?'이미 정해졌습니다.':input.mode?'방식 선택 완료':input.placement==='wait'?'앞 작업이 끝나면 자동으로 시작합니다.':'따로 작업 공간에서 시작합니다.'};
};
const Card=location.search==='?mode'?ModePickerCard:PlacementPickerCard;
const advice=Card===PlacementPickerCard?[{group:'placement',optionId:'wait',reason:'이전 시작 화면 추천'}]:undefined;
createRoot(document.getElementById('root')).render(<Card item={{data:{workflowId:'task',number:7,title:'기존 작업',advice}}} theme={{colors:{foreground:'#111',foregroundMuted:'#555',border:'#bbb',statusWarning:'#e0a020'}}}/>);
`, resolveDir: root, loader: "tsx" },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    alias: { "react-native": "react-native-web", "@getpaseo/plugin/client/react-native": "react-native-web" },
    plugins: [{ name: "sdk", setup(builder) {
      builder.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, args => ({ path: args.path, namespace: "sdk" }));
      builder.onLoad({ filter: /.*/, namespace: "sdk" }, args => ({ contents: args.path.endsWith("/client") ? "export const useRpc=c=>c.name==='workflow.status'?window.__status:window.__choose;" : "export const defineRpc=x=>x;" }));
    } }],
  });
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", request.url === "/bundle.js" ? "application/javascript" : "text/html");
    response.end(request.url === "/bundle.js" ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const [placement, label, confirmation] of [
    ["worktree", "따로 작업 공간 만들어 바로 시작", "따로 작업 공간에서 시작합니다."],
    ["wait", "앞 작업이 끝나면 시작", "앞 작업이 끝나면 자동으로 시작합니다."],
  ]) {
    await page.goto(url);
    await page.getByText("같은 폴더에서 다른 작업이 아직 진행 중이에요", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button").count(), 2);
    assert.equal(await page.getByText(/AI 추천|이전 시작 화면 추천/).count(), 0);
    await page.getByText("#7 기존 작업 작업이 이 폴더의 파일을 고치고 있어요. 두 작업이 같은 파일을 동시에 고치면 서로의 변경이 섞일 수 있어서, 어떻게 진행할지 골라 주세요.", { exact: true }).waitFor();
    await page.getByText("이 폴더의 복사본(Git worktree)을 따로 만들어 지금 바로 구현을 시작해요. 서로 섞이지 않지만, 사이드바에 줄이 하나 더 생기고, 끝나면 원래 폴더로 합치는 단계가 있어요. 그사이 앞 작업이 먼저 끝났다면 구현 담당이 그 변경까지 합쳐 겹친 곳을 정리하고, 다시 검증한 뒤 푸시해요. 어느 쪽 의도를 살릴지 판단이 필요할 때만 물어봐요.", { exact: true }).waitFor();
    await page.getByText("지금 화면(같은 작업 공간)에서 그대로 진행해요. #7 작업이 끝나면 자동으로 시작해요. 섞일 걱정은 없지만 그동안 기다려야 해요.", { exact: true }).waitFor();
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.getByText(confirmation, { exact: true }).waitFor();
    assert.equal(await page.getByRole("button").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__calls), [{ id: "task", placement }]);
  }
  await page.goto(url);
  await page.getByRole("button", { name: "앞 작업이 끝나면 시작", exact: true }).waitFor();
  await page.evaluate(() => { window.__fail = true; });
  await page.getByRole("button", { name: "앞 작업이 끝나면 시작", exact: true }).click();
  await page.getByText("이미 정해졌습니다.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button").count(), 2);
  const start = new Date("2026-12-18T00:00:00Z");
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 1000));
  const buttons = page.getByRole("button");
  const borders = () => buttons.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).borderTopColor));
  const on = Array(2).fill("rgb(224, 160, 32)");
  const off = Array(2).fill("rgb(187, 187, 187)");
  for (const query of ["", "?mode"]) {
    await page.goto(url + query);
    await buttons.first().waitFor();
    assert.deepEqual(await borders(), on);
    await page.clock.runFor(600);
    assert.deepEqual(await borders(), off);
    await page.clock.runFor(600);
    assert.deepEqual(await borders(), on);
    await page.evaluate(() => { window.__hold = window.__fail = true; });
    await buttons.first().click();
    assert.equal(await buttons.last().isDisabled(), true);
    assert.deepEqual(await borders(), off);
    await page.clock.runFor(600);
    assert.deepEqual(await borders(), off);
    await page.evaluate(() => window.__release());
    await page.getByText("이미 정해졌습니다.", { exact: true }).waitFor();
    assert.deepEqual(await borders(), on);
    await page.evaluate(() => { window.__hold = window.__fail = false; });
    await buttons.last().click();
    await buttons.first().waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.__calls), query
      ? [{ id: "task", mode: "federated" }, { id: "task", mode: "general" }]
      : [{ id: "task", placement: "worktree" }, { id: "task", placement: "wait" }]);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url + "?mode");
  await buttons.first().waitFor();
  await page.clock.runFor(600);
  assert.deepEqual(await borders(), on);
  await page.evaluate(() => { window.__workflow.mode = "general"; });
  await page.clock.runFor(3000);
  assert.deepEqual(await borders(), off);
  assert.deepEqual(errors, []);
});
