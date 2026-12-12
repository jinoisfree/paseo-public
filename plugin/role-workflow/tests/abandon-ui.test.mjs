import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

// REQ-DS1-01.AC-07/AC-08: every unfinished task row offers '작업 그만두기' behind one confirmation, and a resume the
// server is certain to refuse is replaced by its reason. Observes the real dashboard screen with fake RPCs.
const WARNING =
  "파일과 커밋은 그대로 남습니다. 이 작업 기록은 보관되고 되살릴 수 없습니다. 이 작업의 대화나 하위 에이전트가 아직 실행 중이면 먼저 멈춘 뒤 그만두세요.";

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
import { settingsSchema, workflowViewSchema } from './shared/contracts';

const base = { number: 1, title: '작업', cwd: '/example/repo', status: 'paused', phase: 'plan', cycles: 0, turns: 0,
  detail: '멈춤', updatedAt: '2026-12-11', planAgentId: 'planner', executeAgentId: null, planGeneration: 1,
  executeGeneration: 1, planCompactions: 0, executeCompactions: 0, planUsage: null, executeUsage: null };
window.setState = rows => {
  window.state = { settings: settingsSchema.parse({}), settingsRevision: 0, federation: { available: true, reason: null },
    workflows: rows.map(row => workflowViewSchema.parse({ ...base, ...row })),
    error: null, devices: 0,
    runtimeCopy: { state: 'ok', root: null, branch: null, dirty: 0, ahead: 0, worktrees: 0, reasons: [] } };
};
window.setState([]);
window.calls = []; window.reads = 0;
window.controlAnswer = async input => ({ ok: true, status: 'completed', detail: '작업을 그만두고 보관했습니다.' });
const handlers = {
  'workflow.status': async () => { window.reads += 1; return window.state; },
  'workflow.control': async input => { window.calls.push(input); return window.controlAnswer(input); },
  'workflow.models': async () => ({ models: [], error: null }),
  'workflow.review-options': async () => ({ providers: [] }),
  'workflow.current-delegation-support': async () => ({ supported: false }),
};
window.rpc = new Proxy(handlers, { get: (target, name) => target[name] ?? (async input => { throw new Error('unexpected ' + String(name)); }) });
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff', surface1: '#eee',
  surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070' } };
const screens = new Map();
const register = (map, id) => item => { map.set(item[id], item); return () => map.delete(item[id]); };
const rpc = (contract, input) => window.rpc[contract.name](input);
const openScreen = ({ params }) => window.show?.({ params });
const client = new Proxy({ rpc, openScreen, addSlashCommand: () => () => {}, addScreen: register(screens, 'id'),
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

const rows = [
  { id: "federated", contract: 9, mode: "federated", status: "active", automatic: true },
  { id: "waiting", contract: 9, mode: "federated", status: "needs_input", automatic: true },
  { id: "failed", contract: 9, mode: "federated", status: "error", automatic: true },
  { id: "standalone", contract: 10, mode: "general", status: "active" },
  { id: "undecided11", contract: 11, mode: "undecided", status: "active" },
  { id: "retired", contract: 9, mode: "federated", status: "paused", retired: true, automatic: true },
  { id: "done", contract: 9, mode: "federated", status: "completed", automatic: true },
  // Finished but its push approval still waits (교차개발's planner completes first): still a way out (fix 9).
  { id: "awaitingPush", contract: 12, mode: "federated", status: "completed", progress: "done", pushApprovalPending: true, automatic: true },
  { id: "pushed", contract: 12, mode: "federated", status: "completed", progress: "pushed", pushApprovalPending: true, automatic: true },
];

test("REQ-DS1-01.AC-07-T1 every unfinished row offers abandon, a completed one does not", { timeout: 60_000 }, () => each(async (page, open) => {
  await open(rows);
  for (const row of rows) {
    const count = await page.getByTestId(`workflow-${row.id}`).getByTestId("workflow-abandon").count();
    assert.equal(count, row.status === "completed" && row.id !== "awaitingPush" ? 0 : 1, row.id);
  }
  const abandon = page.getByTestId("workflow-retired").getByTestId("workflow-abandon");
  assert.equal(await abandon.innerText(), "작업 그만두기");
}));

test("REQ-DS1-01.AC-07-T2 abandon calls the server only after confirmation", { timeout: 60_000 }, () => each(async (page, open) => {
  const row = rows[1];
  await open([row]);
  const card = page.getByTestId(`workflow-${row.id}`);
  // Cancelling the confirmation sends nothing and brings the button back.
  await card.getByTestId("workflow-abandon").click();
  await card.getByText(WARNING, { exact: true }).waitFor();
  await card.getByTestId("workflow-abandon-cancel").click();
  await card.getByTestId("workflow-abandon").waitFor();
  assert.equal(await card.getByText(WARNING, { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  // Confirming sends exactly one abandon, shows the answer and reads the list again.
  const reads = await page.evaluate(() => window.reads);
  await card.getByTestId("workflow-abandon").click();
  assert.equal(await card.getByTestId("workflow-abandon-confirm").innerText(), "그만두기 확인");
  await card.getByTestId("workflow-abandon-confirm").click();
  await card.getByTestId("workflow-abandon-result").getByText("작업을 그만두고 보관했습니다.").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [{ id: row.id, action: "abandon", message: "" }]);
  assert.ok(await page.evaluate(() => window.reads) > reads);
}));

test("REQ-DS1-01.AC-07-T3 the buttons stay disabled while abandon is in flight", { timeout: 60_000 }, () => each(async (page, open) => {
  await page.evaluate(() => {
    window.controlAnswer = () => new Promise(resolve => { window.finish = () => resolve({ ok: true, status: 'completed', detail: '보관' }); });
  });
  await open([rows[3]]);
  const card = page.getByTestId("workflow-standalone");
  await card.getByTestId("workflow-abandon").click();
  await card.getByTestId("workflow-abandon-confirm").click();
  await page.waitForFunction(() => typeof window.finish === "function");
  assert.equal(await card.getByTestId("workflow-abandon-confirm").isDisabled(), true);
  assert.equal(await card.getByTestId("workflow-abandon-cancel").isDisabled(), true);
  await page.evaluate(() => window.finish());
  await card.getByTestId("workflow-abandon-result").getByText("보관").waitFor();
  assert.equal(await page.evaluate(() => window.calls.length), 1);
}));

test("REQ-DS1-01.AC-07-T4 a refused abandon shows the error and keeps the row", { timeout: 60_000 }, () => each(async (page, open) => {
  await page.evaluate(() => {
    window.controlAnswer = async () => { throw new Error("관리형 푸시가 실행 중이라 그만둘 수 없습니다."); };
  });
  await open([rows[2]]);
  const card = page.getByTestId("workflow-failed");
  await card.getByTestId("workflow-abandon").click();
  await card.getByTestId("workflow-abandon-confirm").click();
  await card.getByTestId("workflow-abandon-result").getByText("관리형 푸시가 실행 중이라 그만둘 수 없습니다.").waitFor();
  assert.equal(await page.getByTestId("workflow-failed").count(), 1);
  await card.getByTestId("workflow-abandon").waitFor();
}));

test("REQ-DS1-01.AC-08-T1 a certain resume refusal replaces resume and the extra instruction", { timeout: 60_000 }, () => each(async (page, open) => {
  const reason = "결과 전달을 확인하는 중이라 지금은 재개할 수 없습니다.";
  await open([
    { id: "refused", contract: 9, mode: "federated", status: "paused", automatic: true, resumeRefusal: reason },
    { id: "open", contract: 9, mode: "federated", status: "paused", automatic: true },
  ]);
  const refused = page.getByTestId("workflow-refused");
  assert.equal(await refused.getByTestId("workflow-resume-refusal").innerText(), reason);
  assert.equal(await refused.getByRole("button", { name: "재개", exact: true }).count(), 0);
  assert.equal(await refused.getByRole("textbox", { name: "작업 추가 지시" }).count(), 0);
  assert.equal(await refused.getByTestId("workflow-abandon").count(), 1);
  // Without a refusal the row keeps resume and the instruction field as before.
  const live = page.getByTestId("workflow-open");
  assert.equal(await live.getByTestId("workflow-resume-refusal").count(), 0);
  assert.equal(await live.getByRole("button", { name: "재개", exact: true }).count(), 1);
  assert.equal(await live.getByRole("textbox", { name: "작업 추가 지시" }).count(), 1);
}));
