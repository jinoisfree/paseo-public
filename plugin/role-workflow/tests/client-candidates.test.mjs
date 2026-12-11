import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

// REQ-69E0-11 screen candidates (A-13c·d·e·f·g). Each test reproduces one reported fault through the real plugin entry
// (index.client) in a browser: the registered dashboard screen, timeline cards and slash commands, with fake RPCs.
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

const base = { number: 1, title: '작업', cwd: '/example/repo', status: 'paused', phase: 'plan', cycles: 0, turns: 0,
  detail: '멈춤', updatedAt: '2026-12-11', planAgentId: 'planner', executeAgentId: null, planGeneration: 1,
  executeGeneration: 1, planCompactions: 0, executeCompactions: 0, planUsage: null, executeUsage: null };
window.setState = (rows, settings = {}) => {
  window.state = { settings: settingsSchema.parse(settings), settingsRevision: 0, federation: { available: true, reason: null },
    workflows: rows.map(row => workflowViewSchema.parse({ ...base, ...row })), error: null, devices: 0,
    runtimeCopy: { state: 'ok', root: null, branch: null, dirty: 0, ahead: 0, worktrees: 0, reasons: [] } };
};
window.setState([]);
window.calls = []; window.statusReads = 0; window.statusFail = 0; window.optionsReads = 0; window.optionsFail = 0;
window.controlResult = { ok: true, status: 'active', detail: '재개' };
const handlers = {
  'workflow.status': async () => {
    window.statusReads++;
    if (window.statusGate) await window.statusGate;
    if (window.statusFail > 0) { window.statusFail--; throw new Error('연결 끊김'); }
    return status.output.parse(window.state);
  },
  'workflow.configure': async input => { window.calls.push({ rpc: 'configure', input }); return { settings: input.settings, revision: 1 }; },
  'workflow.control': async input => { window.calls.push({ rpc: 'control', input }); return window.controlResult; },
  'workflow.models': async () => ({ models: [{ id: 'builder', label: 'Builder', thinkingOptions: [{ id: 'high', label: 'High' }] }], error: null }),
  'workflow.review-options': async () => {
    window.optionsReads++;
    if (window.optionsFail > 0) { window.optionsFail--; throw new Error('후보 읽기 실패'); }
    return { providers: [{ provider: 'claude', mode: 'plan', reason: null, models: [{ id: 'other', label: 'Other reviewer', reason: null,
      thinkingOptions: [{ id: 'high', label: 'Review high', isDefault: true }] }] }] };
  },
};
window.rpc = new Proxy(handlers, { get: (target, name) => target[name] ?? (async input => { window.calls.push({ rpc: String(name), input }); return { ok: true, detail: '확인' }; }) });
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff', surface1: '#eee',
  surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070' } };
const commands = new Map(), screens = new Map(), renderers = new Map();
const register = (map, id) => item => { map.set(item[id], item); return () => map.delete(item[id]); };
const rpc = (contract, input) => window.rpc[contract.name](input);
const openScreen = ({ params }) => window.show?.({ params });
const client = new Proxy({ rpc, openScreen, addSlashCommand: register(commands, 'name'), addScreen: register(screens, 'id'),
  addTimelineRenderer: register(renderers, 'kind'),
  paseo: { agents: { list: async () => ({ subscription: { subscribe: () => {} } }) } } },
  { get: (target, name) => target[name] ?? (() => () => {}) });
contribute(client);
const Dashboard = screens.get('workflow').Component;
window.command = (name, args = '') => commands.get(name).onSubmit({ agent: { id: 'planner', status: 'idle' }, args, rpc,
  paseo: { agents: { ref: () => ({ send: async () => {} }) } } });
window.card = (kind, workflowId) => window.show({ kind, workflowId });
function App() {
  const [surface, setSurface] = useState(null);
  window.show = setSurface;
  if (!surface) return null;
  if (surface.kind) {
    const Card = renderers.get(surface.kind).Component;
    return <Card item={{ data: { workflowId: surface.workflowId } }} agentId='planner' theme={theme} />;
  }
  return <Dashboard key={JSON.stringify(surface)} params={surface.params} theme={theme} host={{ id: 'test', label: 'test' }}
    layout={{ compact: true, platform: 'web' }} navigation={{ openAgent: () => {} }} />;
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

/** A fresh page with a fake clock, so the screens' 3-second polls run on demand. */
async function page(t, rows = [], settings = {}) {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.clock.install();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(([rows, settings]) => window.setState(rows, settings), [rows, settings]);
  return page;
}
const openDashboard = async page => {
  await page.evaluate(() => window.show({ params: {} }));
  await page.getByText("개발 작업", { exact: true }).waitFor();
};
const openSettings = async page => {
  await openDashboard(page);
  await page.getByTestId("workflow-settings-toggle").click();
  await page.getByTestId("workflow-save").waitFor();
};
const configureCalls = page => page.evaluate(() => window.calls.filter(call => call.rpc === "configure").map(call => call.input.settings));

test("A-13c numeric settings keep the typed text and an invalid number is not saved", async t => {
  const p = await page(t);
  await openSettings(p);
  const cycles = p.getByLabel("최대 반복 횟수", { exact: true });
  await cycles.fill("abc");
  assert.equal(await cycles.inputValue(), "abc");
  await p.getByTestId("workflow-save").click();
  await p.getByTestId("workflow-error").waitFor();
  assert.deepEqual(await configureCalls(p), []);
  await cycles.fill("12");
  await p.getByTestId("workflow-save").click();
  await p.getByTestId("workflow-notice").getByText("설정을 저장했습니다.", { exact: true }).waitFor();
  assert.equal((await configureCalls(p))[0].maxCycles, 12);
});

test("A-13c blank lines in the folder roots do not fail the save", async t => {
  const p = await page(t);
  await openSettings(p);
  const roots = p.getByLabel("폴더 열기 루트 (한 줄에 하나)", { exact: true });
  await roots.fill("~/a\n\n~/b\n");
  assert.equal(await roots.inputValue(), "~/a\n\n~/b\n");
  await p.getByTestId("workflow-save").click();
  await p.getByTestId("workflow-notice").getByText("설정을 저장했습니다.", { exact: true }).waitFor();
  assert.deepEqual((await configureCalls(p))[0].folderRoots, ["~/a", "~/b"]);
});

test("A-13c the archive grace field shows the settings read again", async t => {
  const p = await page(t, [], { archiveAfterDays: 7 });
  await openSettings(p);
  const days = p.getByTestId("workflow-archive-days");
  assert.equal(await days.inputValue(), "7");
  await days.fill("5");
  await p.evaluate(() => { window.state.settings = { ...window.state.settings, archiveAfterDays: 9 }; });
  await p.getByTestId("workflow-reload-settings").click();
  await p.getByTestId("workflow-notice").getByText("설정을 다시 읽었습니다.", { exact: true }).waitFor();
  assert.equal(await days.inputValue(), "9");
});

test("A-13d resuming a single-conversation compaction reports a resume that did not happen", async t => {
  const p = await page(t, [{ id: "single", contract: 10, mode: "general", status: "paused", progress: "active" }]);
  await p.evaluate(() => { window.controlResult = { ok: true, status: "paused", detail: "압축 대상 대화를 찾지 못했습니다." }; });
  await openDashboard(p);
  await p.getByRole("button", { name: "압축 유지보수 재개", exact: true }).click();
  await p.getByTestId("workflow-error").getByText("압축 대상 대화를 찾지 못했습니다.", { exact: true }).waitFor();
  assert.equal(await p.getByText("압축 유지보수를 재개했습니다.", { exact: true }).count(), 0);
});

const held = { id: "held", contract: 7, mode: "federated", status: "needs_input", firstPlan: true, heldPlan: true,
  heldApproval: { id: 1, summary: "계획", handoff: "handoff.md", decisionHash: "a".repeat(64) },
  selection: { provider: "codex", model: "builder", thinking: "high", stage: "ready" }, reviewSelection: { enabled: null },
  planReview: { stage: "waiting_choice" } };

test("A-13e one failed status read does not drop the choices made on the executor card", async t => {
  const p = await page(t, [held]);
  await p.evaluate(() => window.card("executor-picker", "held"));
  await p.getByRole("button", { name: "✓ High", exact: true }).waitFor();
  await p.getByRole("button", { name: "별도 폴더에서 바로 시작", exact: true }).click();
  await p.getByRole("button", { name: "✓ 별도 폴더에서 바로 시작", exact: true }).waitFor();
  const reads = await p.evaluate(() => { window.statusFail = 1; return window.statusReads; });
  await p.clock.runFor(3_000);
  await p.waitForFunction(n => window.statusReads > n && window.statusFail === 0, reads);
  await p.clock.runFor(3_000);
  await p.waitForFunction(n => window.statusReads > n + 1, reads);
  await p.getByTestId("executor-picker").waitFor();
  assert.equal(await p.getByRole("button", { name: "✓ 별도 폴더에서 바로 시작", exact: true }).count(), 1);
});

test("A-13e a failed review candidate read is tried again", async t => {
  const p = await page(t, [held]);
  await p.evaluate(() => { window.optionsFail = 1; });
  await p.evaluate(() => window.card("executor-picker", "held"));
  const review = p.getByTestId("plan-review-picker");
  await review.getByText(/후보 읽기 실패/).waitFor();
  assert.equal(await review.getByRole("button", { name: "검증 받기", exact: true }).isDisabled(), true);
  await p.clock.runFor(3_000);
  await p.waitForFunction(() => window.optionsReads >= 2);
  await p.waitForFunction(() => [...document.querySelectorAll('[data-testid="plan-review-picker"] [role="button"]')]
    .some(button => button.innerText === "검증 받기" && button.getAttribute("aria-disabled") !== "true"));
  assert.equal(await review.getByText(/후보 읽기 실패/).count(), 0);
});

test("A-13f a slash command result is shown once, not each time the screen opens", async t => {
  const p = await page(t, [{ id: "live", contract: 9, mode: "federated", status: "paused", automatic: true }]);
  await p.evaluate(() => window.command("resume"));
  await p.getByTestId("workflow-notice").getByText("재개했습니다. 재개", { exact: true }).waitFor();
  await p.evaluate(() => window.show(null));
  await openDashboard(p);
  await p.getByTestId("workflow-live").waitFor();
  assert.equal(await p.getByTestId("workflow-notice").count(), 0);
});

test("A-13g the mode card offers no choice before it knows the task's contract", async t => {
  const p = await page(t, [{ id: "new", contract: 10, mode: "undecided", status: "needs_input" }]);
  await p.evaluate(() => { window.statusGate = new Promise(resolve => { window.releaseStatus = resolve; }); });
  await p.evaluate(() => window.card("mode-picker", "new"));
  await p.waitForFunction(() => window.statusReads >= 1);
  assert.equal(await p.getByRole("button").count(), 0);
  await p.evaluate(() => { window.statusGate = null; window.releaseStatus(); });
  await p.getByRole("button", { name: "병렬개발", exact: true }).waitFor();
  assert.deepEqual(await p.getByRole("button").allInnerTexts(), ["브레인스토밍", "연합개발", "일반개발", "병렬개발"]);
});
