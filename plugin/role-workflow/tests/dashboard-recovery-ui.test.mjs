import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

// design-stage3 E-3·U3: a task row's exits from a stopped delivery. Observes the real plugin entry (index.client) in a
// browser with a fake host and a fake workflow.control whose answer each test chooses.
let server, browser;
before(async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const bundle = await build({
    stdin: {
      resolveDir: root,
      loader: "tsx",
      contents: `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import contribute from './index.client';
import { settingsSchema, status, workflowViewSchema } from './shared/contracts';

const base = { number: 1, title: '작업', cwd: '/example/repo', status: 'needs_input', phase: 'execute', cycles: 0, turns: 0,
  detail: '멈춤', updatedAt: '2026-12-13', planAgentId: 'planner', executeAgentId: 'executor', planGeneration: 1,
  executeGeneration: 1, planCompactions: 0, executeCompactions: 0, planUsage: null, executeUsage: null,
  contract: 10, mode: 'federated', automatic: true };
window.setState = rows => {
  window.state = { settings: settingsSchema.parse({}), settingsRevision: 0, federation: { available: true, reason: null },
    workflows: rows.map(row => workflowViewSchema.parse({ ...base, ...row })), error: null, devices: 0,
    runtimeCopy: { state: 'ok', root: null, branch: null, dirty: 0, ahead: 0, worktrees: 0, reasons: [] } };
};
window.setState([]);
window.calls = [];
// Each test sets the answer: a value, a thrown error, or a promise it settles later.
window.reply = async () => ({ ok: true, status: 'active', detail: '이어갑니다' });
const handlers = {
  'workflow.status': async () => status.output.parse(window.state),
  'workflow.control': async input => { window.calls.push(input); return window.reply(input); },
  'workflow.review-options': async () => ({ providers: [] }),
  'workflow.current-delegation-support': async () => ({ supported: false }),
};
window.rpc = new Proxy(handlers, { get: (target, name) => target[name] ?? (async input => { window.calls.push({ rpc: name, input }); throw new Error('unexpected ' + String(name)); }) });
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff', surface1: '#eee',
  surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070' } };
const screens = new Map();
const register = (map, id) => item => { map.set(item[id], item); return () => map.delete(item[id]); };
const rpc = (contract, input) => window.rpc[contract.name](input);
const openScreen = ({ params }) => window.show?.({ params });
const client = new Proxy({ rpc, openScreen, addScreen: register(screens, 'id'),
  paseo: { agents: { list: async () => ({ subscription: { subscribe: () => {} } }) } } },
  { get: (target, name) => target[name] ?? (() => () => {}) });
contribute(client);
const Dashboard = screens.get('workflow').Component;
function App() {
  const [surface, setSurface] = useState(null);
  window.show = setSurface;
  return surface ? <Dashboard key={JSON.stringify(surface)} params={surface.params} theme={theme} host={{ id: 'test', label: 'test' }}
    layout={{ compact: true, platform: 'web' }} navigation={{ openAgent: () => {} }} /> : null;
}
createRoot(document.getElementById('root')).render(<App />);
`,
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    alias: { "react-native": "react-native-web" },
    plugins: [{ name: "fake-plugin-sdk", setup(builder) {
      builder.onResolve({ filter: /^@getpaseo\/plugin(?:\/client(?:\/react-native|\/ui)?)?$/ }, ({ path }) => ({ path, namespace: "sdk" }));
      builder.onLoad({ filter: /.*/, namespace: "sdk" }, ({ path }) => ({
        resolveDir: root,
        contents: {
          "@getpaseo/plugin": "export const defineRpc = contract => contract;",
          "@getpaseo/plugin/client": "export const useRpc = contract => window.rpc[contract.name];",
          "@getpaseo/plugin/client/react-native": 'export { ScrollView, TextInput } from "react-native-web";',
          "@getpaseo/plugin/client/ui": "export const SidebarRow = () => null;",
        }[path],
      }));
    } }],
  });
  server = createServer((request, response) => {
    const script = request.url === "/bundle.js";
    response.setHeader("Content-Type", script ? "application/javascript" : "text/html");
    response.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); await new Promise(resolve => server ? server.close(resolve) : resolve()); });

/** Runs one check at a compact and a desktop width against a freshly loaded page. */
async function each(check) {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const open = async rows => {
      await page.evaluate(rows => { window.setState(rows); window.calls = []; window.show(null); }, rows);
      await page.evaluate(() => window.show({ params: {} }));
      await page.getByText("개발 작업", { exact: true }).waitFor();
      for (const row of rows) await page.getByTestId(`workflow-${row.id}`).waitFor();
    };
    await check(page, open);
    assert.deepEqual(errors, []);
    await page.close();
  }
}
const calls = page => page.evaluate(() => window.calls);
const EXIT_IDS = ["workflow-result-wait", "workflow-resend-anyway", "workflow-accept-result", "workflow-executor-question",
  "workflow-executor-answer-input", "workflow-executor-answer", "workflow-plan-issue", "workflow-accept-plan-response",
  "workflow-replan", "workflow-delegated-blocked", "workflow-resend-anyway-reason"];
async function shown(card) {
  const present = [];
  for (const id of EXIT_IDS) if (await card.getByTestId(id).count()) present.push(id);
  return present;
}
const RESEND = "전달 확인 후 다시 보내기";
const RESEND_WARNING = "구현 대화가 그 지시를 이미 받아 실행했다면 같은 작업이 두 번 실행될 수 있습니다. 구현 대화의 마지막 응답을 먼저 확인하세요.";

test("U3 each exit shows only while its view field holds, and a row without them looks as before", { timeout: 120_000 }, () => each(async (page, open) => {
  // No new field: none of the exits, and the old resend button is gone while deliveryUnconfirmed is false.
  await open([{ id: "plain" }]);
  let card = page.getByTestId("workflow-plain");
  await card.getByRole("button", { name: "재개", exact: true }).waitFor();
  await card.getByTestId("workflow-abandon").waitFor();
  assert.deepEqual(await shown(card), []);
  assert.equal(await card.getByRole("button", { name: RESEND, exact: true }).count(), 0);
  // The old button still shows when the server says the unprotected delivery is unconfirmed.
  await open([{ id: "unconfirmed", status: "error", deliveryUnconfirmed: true }]);
  card = page.getByTestId("workflow-unconfirmed");
  await card.getByRole("button", { name: RESEND, exact: true }).waitFor();
  assert.deepEqual(await shown(card), []);

  await open([{ id: "wait", resultWait: { reason: "history-incomplete", duplicate: false } }]);
  card = page.getByTestId("workflow-wait");
  assert.equal(await card.getByTestId("workflow-result-wait").innerText(),
    "구현 결과를 확인하지 못했습니다 (기록을 끝까지 읽지 못함). 재개하면 한 번 더 확인합니다. 다시 보내려면 '다시 보내기(중복될 수 있음)'를 누르세요.");
  assert.deepEqual(await shown(card), ["workflow-result-wait", "workflow-resend-anyway", "workflow-accept-result"]);
  assert.equal(await card.getByTestId("workflow-resend-anyway").innerText(), "다시 보내기(중복될 수 있음)");
  assert.equal(await card.getByRole("button", { name: RESEND, exact: true }).count(), 0);
  // An unknown reason is shown as it is.
  await open([{ id: "odd", resultWait: { reason: "later-turn", duplicate: false } }]);
  await page.getByTestId("workflow-odd").getByText("구현 결과를 확인하지 못했습니다 (later-turn).", { exact: false }).waitFor();

  await open([{ id: "question", status: "active", executorQuestion: true }]);
  card = page.getByTestId("workflow-question");
  assert.deepEqual(await shown(card), ["workflow-accept-result", "workflow-executor-question", "workflow-executor-answer-input", "workflow-executor-answer"]);

  await open([{ id: "issue", planIssue: { key: "k1", reason: "계획 응답의 전달 연관성을 확인하지 못했습니다." } }]);
  card = page.getByTestId("workflow-issue");
  assert.deepEqual(await shown(card), ["workflow-plan-issue", "workflow-accept-plan-response", "workflow-replan"]);
  assert.equal(await card.getByTestId("workflow-accept-plan-response").innerText(), "보존한 계획 응답으로 계속");
  assert.equal(await card.getByTestId("workflow-replan").innerText(), "계획 다시 요청");

  await open([{ id: "blocked", contract: 11, delegatedBlocked: true }]);
  card = page.getByTestId("workflow-blocked");
  assert.deepEqual(await shown(card), ["workflow-delegated-blocked"]);
  assert.match(await card.getByTestId("workflow-delegated-blocked").innerText(), /계획 대화에 푸시 대상을 보고하게 하면 승인 카드가 뜹니다/);
  // The resume and abandon buttons of stage 1 stay.
  await card.getByRole("button", { name: "재개", exact: true }).waitFor();
  await card.getByTestId("workflow-abandon").waitFor();

  // The server refuses every exit of a completed task, so none is offered.
  await open([{ id: "done", status: "completed", resultWait: { reason: "read-failed", duplicate: false }, planIssue: { key: "k", reason: "r" } }]);
  assert.deepEqual(await shown(page.getByTestId("workflow-done")), []);
  assert.deepEqual(await calls(page), []);
}));

test("U3 다시 보내기 sends only after its confirmation; 취소 sends nothing", { timeout: 120_000 }, () => each(async (page, open) => {
  await open([{ id: "wait", resultWait: { reason: "receipt-missing", duplicate: false } }]);
  const card = page.getByTestId("workflow-wait");
  await card.getByTestId("workflow-resend-anyway").click();
  await card.getByText(RESEND_WARNING, { exact: true }).waitFor();
  assert.deepEqual(await calls(page), []);
  await card.getByTestId("workflow-resend-anyway-cancel").click();
  await card.getByTestId("workflow-resend-anyway").waitFor();
  assert.equal(await card.getByText(RESEND_WARNING, { exact: true }).count(), 0);
  assert.deepEqual(await calls(page), []);

  await card.getByTestId("workflow-resend-anyway").click();
  await card.getByTestId("workflow-resend-anyway-confirm").click();
  await card.getByTestId("workflow-exit-result").getByText("이어갑니다", { exact: true }).waitFor();
  assert.deepEqual(await calls(page), [{ id: "wait", action: "resend_anyway", message: "" }]);

  // 받은 것으로 보고 계속 also asks once more.
  await card.getByTestId("workflow-accept-result").click();
  await card.getByText(/구현 대화의 마지막 응답을 이 지시의 결과로 계획 담당에게 넘깁니다/).waitFor();
  assert.equal((await calls(page)).length, 1);
  await card.getByTestId("workflow-accept-result-confirm").click();
  await page.waitForFunction(() => window.calls.length === 2);
  assert.deepEqual((await calls(page))[1], { id: "wait", action: "accept_result", message: "" });
}));

test("U3 a proven duplicate turns 다시 보내기 off with its reason and keeps 받은 것으로 보고 계속", { timeout: 120_000 }, () => each(async (page, open) => {
  await open([{ id: "dup", resultWait: { reason: "turn-ambiguous", duplicate: true } }]);
  const card = page.getByTestId("workflow-dup");
  assert.equal(await card.getByTestId("workflow-resend-anyway").isEnabled(), false);
  await card.getByTestId("workflow-resend-anyway-reason").getByText(/이미 두 번 실행된 것이 확인되어 다시 보낼 수 없습니다/).waitFor();
  assert.doesNotMatch(await card.getByTestId("workflow-result-wait").innerText(), /다시 보내려면/);
  assert.equal(await card.getByTestId("workflow-accept-result").isEnabled(), true);
  await card.getByTestId("workflow-accept-result").click();
  await card.getByTestId("workflow-accept-result-confirm").click();
  await page.waitForFunction(() => window.calls.length === 1);
  assert.deepEqual(await calls(page), [{ id: "dup", action: "accept_result", message: "" }]);
}));

test("U3 the executor answer is off while empty and goes out in message", { timeout: 120_000 }, () => each(async (page, open) => {
  await open([{ id: "question", executorQuestion: true }]);
  const card = page.getByTestId("workflow-question");
  const send = card.getByTestId("workflow-executor-answer");
  const input = card.getByTestId("workflow-executor-answer-input");
  assert.equal(await send.isEnabled(), false);
  await input.fill("   ");
  assert.equal(await send.isEnabled(), false);
  await input.fill("A로 진행하세요");
  assert.equal(await send.isEnabled(), true);
  await send.click();
  await card.getByTestId("workflow-exit-result").getByText("이어갑니다", { exact: true }).waitFor();
  // No confirmation step for the answer; the field is cleared once the server took it.
  assert.deepEqual(await calls(page), [{ id: "question", action: "answer_executor", message: "A로 진행하세요" }]);
  assert.equal(await input.inputValue(), "");
  assert.equal(await send.isEnabled(), false);
}));

test("U3 an error or ok false shows on the row and the exit can be pressed again", { timeout: 120_000 }, () => each(async (page, open) => {
  await page.evaluate(() => { window.reply = async () => { throw new Error("준비 중"); }; });
  await open([{ id: "issue", planIssue: { key: "k1", reason: "확인 못 함" } }]);
  const card = page.getByTestId("workflow-issue");
  await card.getByTestId("workflow-replan").click();
  await card.getByText("보존한 계획 응답을 버리고 계획 담당에게 계획을 다시 요청합니다.", { exact: true }).waitFor();
  await card.getByTestId("workflow-replan-confirm").click();
  await card.getByTestId("workflow-exit-result").getByText("준비 중", { exact: true }).waitFor();
  assert.deepEqual(await calls(page), [{ id: "issue", action: "replan", message: "" }]);
  assert.equal(await card.getByTestId("workflow-replan").isEnabled(), true);

  await page.evaluate(() => { window.reply = async () => ({ ok: false, status: "needs_input", detail: "보존한 응답이 없습니다." }); });
  await card.getByTestId("workflow-accept-plan-response").click();
  await card.getByText("보존한 응답이 마지막 지시에 대한 계획 담당의 답이 맞을 때만 고르세요.", { exact: true }).waitFor();
  await card.getByTestId("workflow-accept-plan-response-confirm").click();
  await card.getByTestId("workflow-exit-result").getByText("보존한 응답이 없습니다.", { exact: true }).waitFor();
  assert.equal(await card.getByTestId("workflow-accept-plan-response").isEnabled(), true);
  assert.deepEqual((await calls(page)).slice(1), [{ id: "issue", action: "accept_plan_response", message: "" }]);

  // Pressed again, it goes out again.
  await page.evaluate(() => { window.reply = async () => ({ ok: true, status: "active", detail: "보존한 계획 응답을 받았습니다." }); });
  await card.getByTestId("workflow-accept-plan-response").click();
  await card.getByTestId("workflow-accept-plan-response-confirm").click();
  await card.getByTestId("workflow-exit-result").getByText("보존한 계획 응답을 받았습니다.", { exact: true }).waitFor();
  assert.equal((await calls(page)).length, 3);
}));

test("U3 an exit is off while its request runs, so it cannot go out twice", { timeout: 120_000 }, () => each(async (page, open) => {
  await page.evaluate(() => {
    window.reply = () => new Promise(resolve => { window.release = () => resolve({ ok: true, status: "active", detail: "보냈습니다" }); });
  });
  await open([{ id: "question", executorQuestion: true }]);
  const card = page.getByTestId("workflow-question");
  await card.getByTestId("workflow-executor-answer-input").fill("답");
  await card.getByTestId("workflow-executor-answer").click();
  await page.waitForFunction(() => typeof window.release === "function");
  await page.getByText("처리 중…", { exact: true }).waitFor();
  assert.equal(await card.getByTestId("workflow-executor-answer").isEnabled(), false);
  assert.equal(await card.getByTestId("workflow-accept-result").isEnabled(), false);
  await card.getByTestId("workflow-executor-answer").click({ force: true });
  await page.evaluate(() => window.release());
  await card.getByTestId("workflow-exit-result").getByText("보냈습니다", { exact: true }).waitFor();
  assert.deepEqual(await calls(page), [{ id: "question", action: "answer_executor", message: "답" }]);
}));
