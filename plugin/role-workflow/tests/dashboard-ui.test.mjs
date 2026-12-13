import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

// REQ-69E0-10: the dashboard only offers what the server accepts. Observes the real plugin entry (index.client) in a
// browser: the registered dashboard screen and the registered /federate command, with a fake host and fake RPCs.
const MODE_LOCKED = "진행 중인 작업의 방식은 바꿀 수 없습니다. 다른 방식은 새 작업으로 시작하세요";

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
window.calls = []; window.sent = [];
const handlers = {
  'workflow.status': async () => status.output.parse(window.state),
  'workflow.control': async input => { window.calls.push(input); return { ok: true, status: 'active', detail: '재개' }; },
  'workflow.models': async () => ({ models: [{ id: 'builder', label: 'Builder', thinkingOptions: [{ id: 'high', label: 'High' }] }], error: null }),
  'workflow.review-options': async () => ({ providers: [] }),
  'workflow.current-delegation-support': async () => ({ supported: false }),
};
window.rpc = new Proxy(handlers, { get: (target, name) => target[name] ?? (async input => { window.calls.push({ rpc: name, input }); throw new Error('unexpected ' + String(name)); }) });
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff', surface1: '#eee',
  surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070' } };
const commands = new Map(), screens = new Map();
const register = (map, id) => item => { map.set(item[id], item); return () => map.delete(item[id]); };
const rpc = (contract, input) => window.rpc[contract.name](input);
const openScreen = ({ params }) => window.show?.({ params });
const client = new Proxy({ rpc, openScreen, addSlashCommand: register(commands, 'name'), addScreen: register(screens, 'id'),
  paseo: { agents: { list: async () => ({ subscription: { subscribe: () => {} } }) } } },
  { get: (target, name) => target[name] ?? (() => () => {}) });
contribute(client);
const Dashboard = screens.get('workflow').Component;
window.federate = (agent = { id: 'planner', status: 'idle' }) => commands.get('federate').onSubmit({ agent, args: '', rpc,
  paseo: { agents: { ref: () => ({ send: async text => { window.sent.push(text); } }) } } });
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
    const open = async (rows, settings) => {
      await page.evaluate(([rows, settings]) => { window.setState(rows, settings); window.show(null); }, [rows, settings]);
      await page.evaluate(() => window.show({ params: {} }));
      await page.getByText("개발 작업", { exact: true }).waitFor();
      for (const row of rows) await page.getByTestId(`workflow-${row.id}`).waitFor();
    };
    await check(page, open);
    assert.deepEqual(errors, []);
    await page.close();
  }
}
const guidance = page => page.getByText(/답변이 필요한 작업을 먼저 표시합니다/).innerText();

test("REQ-69E0-10.AC-01-T1 /federate refuses a settled general task and the guidance follows", { timeout: 60_000 }, () => each(async (page, open) => {

    // A settled general task of a current contract is not converted; nothing is sent and the
    // refusal is shown. The dashboard's '/federate 로 연합개발 전환' guidance follows the same condition.
    await open([{ id: "general", contract: 10, mode: "general", status: "active" }]);
    assert.doesNotMatch(await guidance(page), /\/federate 로 연합개발 전환/);
    await page.evaluate(() => window.federate().catch(() => {}));
    await page.getByTestId("workflow-notice").getByText(MODE_LOCKED, { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.sent), []);
    // An undecided task is still converted as before, and the guidance offers it.
    await open([{ id: "undecided", contract: 10, mode: "undecided", status: "active" }]);
    assert.match(await guidance(page), /\/federate 로 연합개발 전환/);
    await page.evaluate(() => window.federate());
    await page.waitForFunction(() => window.sent.length === 1);
    assert.match(await page.evaluate(() => window.sent[0]), /^연합개발로 전환한다/);
}));

test("REQ-69E0-10.AC-02-T1 a retired task has no resume or pause button", { timeout: 60_000 }, () => each(async (page, open) => {
    // A retired (read-only) task shows no resume or pause button in any state.
    for (const status of ["paused", "needs_input", "error", "active"]) {
      await open([{ id: "retired", contract: 9, mode: "federated", status, retired: true, automatic: true }]);
      await page.getByTestId("retired-retired").waitFor();
      const card = page.getByTestId("workflow-retired");
      assert.equal(await card.getByRole("button", { name: /^(재개|일시정지)$/ }).count(), 0, status);
    }
    // A live federated task keeps its buttons.
    await open([{ id: "live", contract: 9, mode: "federated", status: "paused", automatic: true }]);
    assert.equal(await page.getByTestId("workflow-live").getByRole("button", { name: "재개", exact: true }).count(), 1);
}));

test("REQ-69E0-10.AC-03-T1 the dashboard executor card applies the placement setting", { timeout: 60_000 }, () => each(async (page, open) => {
    // The dashboard's executor card applies the executorPlacement setting like the timeline card.
    const held = { id: "held", contract: 7, mode: "federated", status: "needs_input", firstPlan: true, heldPlan: true,
      heldApproval: { id: 1, summary: "계획", handoff: "handoff.md", decisionHash: "a".repeat(64) },
      selection: { provider: "codex", model: "builder", thinking: "high", stage: "ready" }, reviewSelection: { enabled: false },
      planReview: { stage: "off", round: 0, maxRounds: 5, path: "docs/changes/x/plan-review.md", verdict: null, outcome: null } };
    for (const [placement, chosen] of [["worktree", "별도 폴더에서 바로 시작"], ["wait", "앞 작업이 끝나면 시작"]]) {
      await open([held], { executorPlacement: placement });
      const picker = page.getByTestId("workflow-held").getByTestId("executor-picker");
      await picker.getByRole("button", { name: "✓ High", exact: true }).waitFor();
      await picker.getByRole("button", { name: `✓ ${chosen}`, exact: true }).waitFor();
      assert.equal(await picker.getByText(/다른 작업과 겹칠 때 방법/).count(), 0, placement);
    }
    await open([held], { executorPlacement: "ask" });
    const picker = page.getByTestId("workflow-held").getByTestId("executor-picker");
    await picker.getByRole("button", { name: "✓ High", exact: true }).waitFor();
    await picker.getByText(/먼저 고를 것: .*다른 작업과 겹칠 때 방법/).waitFor();
}));

test("T06-1 the settings list the follow-up scope auto-approval, off by default, and save it through the existing path", { timeout: 60_000 }, () => each(async (page, open) => {
    const label = "검증 통과한 범위 밖 후속 계획 자동 승인";
    // A stored choice is shown as it is.
    await open([], { autoApproveFollowUpScope: true });
    await page.getByTestId("workflow-settings-toggle").click();
    await page.getByRole("button", { name: `${label}: 켜짐`, exact: true }).waitFor();
    // A fresh page with the recommended settings shows it off; turning it on saves it through workflow.configure.
    await page.reload();
    await page.evaluate(() => {
      window.rpc["workflow.configure"] = async input => {
        window.calls.push({ rpc: "workflow.configure", input });
        return { settings: input.settings, revision: input.expectedRevision + 1 };
      };
    });
    await open([]);
    await page.getByTestId("workflow-settings-toggle").click();
    const off = page.getByRole("button", { name: `${label}: 꺼짐`, exact: true });
    await off.waitFor();
    await off.click();
    await page.getByRole("button", { name: `${label}: 켜짐`, exact: true }).waitFor();
    await page.getByTestId("workflow-save").click();
    await page.waitForFunction(() => window.calls.some(call => call.rpc === "workflow.configure"));
    const saved = await page.evaluate(() => window.calls.find(call => call.rpc === "workflow.configure").input);
    assert.equal(saved.settings.autoApproveFollowUpScope, true);
    assert.equal(saved.expectedRevision, 0);
}));

test("SC-05 the settings offer the new work start choice (current by default, no contract 11) and save it through the existing path", { timeout: 60_000 }, () => each(async (page, open) => {
    const current = "기존 방식(진행 방식 질문)";
    const screen = "새 시작 화면(단독·병렬·교차개발)";
    await open([], { startContract: "12" });
    await page.getByTestId("workflow-settings-toggle").click();
    await page.getByText("새 작업 시작 방식", { exact: false }).waitFor();
    await page.getByRole("button", { name: `✓ ${screen}`, exact: true }).waitFor();
    await page.getByRole("button", { name: current, exact: true }).waitFor();
    assert.equal(await page.getByTestId("workflow-start-contract-11").count(), 0);
    await page.reload();
    await page.evaluate(() => {
      window.rpc["workflow.configure"] = async input => {
        window.calls.push({ rpc: "workflow.configure", input });
        return { settings: input.settings, revision: input.expectedRevision + 1 };
      };
    });
    await open([]);
    await page.getByTestId("workflow-settings-toggle").click();
    await page.getByRole("button", { name: `✓ ${current}`, exact: true }).waitFor();
    await page.getByTestId("workflow-start-contract-12").click();
    await page.getByRole("button", { name: `✓ ${screen}`, exact: true }).waitFor();
    await page.getByTestId("workflow-save").click();
    await page.waitForFunction(() => window.calls.some(call => call.rpc === "workflow.configure"));
    const saved = await page.evaluate(() => window.calls.find(call => call.rpc === "workflow.configure").input);
    assert.equal(saved.settings.startContract, "12");
    assert.equal(saved.expectedRevision, 0);
}));

test("start settings distinguish saved values, unsaved choices and daemon precedence", { timeout: 60_000 }, () => each(async (page, open) => {
  await open([], { autoStart: true, startContract: "current" });
  await page.getByTestId("workflow-settings-toggle").click();
  const see = text => page.getByText(text, { exact: true }).waitFor();
  await see("데몬 우선 설정을 확인할 수 없습니다.");
  const reload = async (override, autoStart) => {
    await page.evaluate(([override, autoStart]) => {
      window.state.startContractOverride = override;
      window.state.settings.autoStart = autoStart;
    }, [override, autoStart]);
    await page.getByTestId("workflow-reload-settings").click();
  };
  await reload(null, true);
  await see("데몬 우선 설정이 없습니다.");
  await page.getByTestId("workflow-start-contract-12").click();
  await see("위 선택은 저장된 설정과 다릅니다.");
  await see("저장된 설정 · 자동 연결 켜짐 · 기존 방식(진행 방식 질문)");
  await reload(12, true);
  await see("자동 연결 시 데몬 설정(계약 12)이 저장된 시작 방식보다 우선합니다.");
  assert.equal(await page.getByText("위 선택은 저장된 설정과 다릅니다.").count(), 0);
  await reload(11, false);
  await see("자동 연결 시 데몬 설정(계약 11)이 저장된 시작 방식보다 우선합니다.");
  await page.getByTestId("workflow-auto-start").click();
  await see("위 선택은 저장된 설정과 다릅니다.");
  await see("저장된 설정 · 자동 연결 꺼짐 · 기존 방식(진행 방식 질문)");
}));

test("T01/T03 a contract 11 start can be cancelled, then submitted once and restored", { timeout: 60_000 }, () => each(async (page, open) => {
  const row = { id: "fresh11", contract: 11, mode: "undecided", status: "active", startScope: "정해둔 범위" };
  await page.evaluate(() => {
    window.rpc["workflow.start-development"] = async input => {
      window.calls.push(input);
      return { ok: true, detail: "시작" };
    };
  });
  await open([row]);
  const form = page.getByTestId("development-start");
  const button = (scope, name) => scope.getByRole("button", { name, exact: true });
  await button(form, "단순 개발").click();
  await form.getByRole("textbox", { name: "요청 범위" }).fill("취소할 범위");
  await button(form, "취소").click();
  assert.deepEqual(await page.evaluate(() => window.calls), []);

  await button(form, "위임 개발(병렬)").click();
  await form.getByRole("textbox", { name: "요청 범위" }).fill("시험 범위");
  await button(form, "별도 구현 대화").click();
  await button(form, "Codex").click();
  for (const id of ["development-worker", "development-branch-default"]) {
    const field = form.getByTestId(id);
    await button(field, "Builder").click();
    await button(field, "High").click();
  }
  await button(form, "검증 안 함").click();
  await button(form, "앞 작업이 끝나면 시작").click();
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await button(form, "개발 시작").click();
  await page.getByTestId("development-start-saved").waitFor();
  const calls = await page.evaluate(() => window.calls);
  assert.equal(calls.length, 1);
  const { requestId, ...chosen } = calls[0].selection;
  assert.ok(requestId);
  assert.equal(calls[0].id, row.id);
  const workerChoice = { provider: "codex", model: "builder", thinking: "high" };
  assert.deepEqual(chosen, {
    scope: "시험 범위", mode: "parallel", location: "separate",
    workerChoice, branchDefault: workerChoice, reviewChoice: null, placement: "wait",
  });
  await open([{ ...row, mode: "federated", startSelection: calls[0].selection }]);
  const saved = page.getByTestId("development-start-saved");
  await saved.getByText("시험 범위", { exact: true }).waitFor();
  assert.equal(await saved.getByRole("button").count(), 0);
  assert.equal(await page.getByTestId("development-start").count(), 0);
  assert.equal(await page.evaluate(() => window.calls.length), 1);
}));

test("current conversation can start only when that host can observe its children", { timeout: 60_000 }, () => each(async (page, open) => {
  const row = { id: "host-capability", contract: 11, mode: "undecided", status: "active",
    plannerAgent: { provider: "codex", model: "builder", thinking: "high" }, startScope: "시험" };
  for (const supported of [false, true]) {
    await page.evaluate(value => {
      window.rpc["workflow.current-delegation-support"] = async () => ({ supported: value });
    }, supported);
    await open([{ ...row, id: row.id + "-" + supported }]);
    const form = page.getByTestId("development-start");
    await form.getByRole("button", { name: "위임 개발(병렬)", exact: true }).click();
    const location = form.getByRole("button", { name: "현재 대화", exact: true });
    assert.equal(await location.isEnabled(), supported);
    if (supported) {
      await location.click();
      await form.getByText("고위험 작업은", { exact: false }).waitFor();
      await form.getByText("모든 갈래의 하위 에이전트", { exact: true }).waitFor();
    }
  }
}));
