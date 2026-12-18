import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { block, fixture } from "./brainstorm-fixture.mjs";
import { createPort } from "../server/paseo-port.ts";

const originRejection = "이 Paseo 호스트에서 답변의 사용자 출처를 확인할 수 없어 질문을 열린 상태로 유지했습니다.";
const recoveryDeliveryId = "dashboard-recovery-receipt";

async function recoverFromTimeline(t, outputs, { now = Date.now, incompleteTurn = -1 } = {}) {
  const f = await fixture(t, { contract: 1, now });
  const workflow = await f.live();
  workflow.status = "error";
  workflow.pending = { id: recoveryDeliveryId, role: "plan", phase: "plan", stage: "sent", instruction: false, prompt: "복구할 계획 지시" };
  const entries = outputs.flatMap((text, i) => [
    { turnId: `turn-${i}`, item: { type: "user_message", clientMessageId: recoveryDeliveryId, text: workflow.pending.prompt } },
    { turnId: `turn-${i}`, ...(i === incompleteTurn ? {} : { turnMetrics: [{ label: "Tokens", value: "1" }] }),
      item: { type: "assistant_message", text } },
  ]).map((row, i) => ({ provider: "claude", seqStart: i + 1, seqEnd: i + 1, ...row }));
  const agentId = workflow.plan.id;
  const timeline = {
    agentId, agent: { ...f.agents.get(agentId), activeTurn: null, pendingPermissions: [] },
    direction: "tail", projection: "projected", epoch: "test", reset: false, staleCursor: false, gap: false,
    window: { minSeq: 1, maxSeq: entries.length, nextSeq: entries.length + 1 },
    startCursor: { epoch: "test", seq: 1 }, endCursor: { epoch: "test", seq: entries.length },
    hasOlder: false, hasNewer: false, error: null, entries,
  };
  const port = createPort(() => ({ agents: { ref: () => ({ timeline: { refetch: async () => timeline } }) } }));
  let reads = 0;
  f.port.readDeliveryTurn = query => {
    reads += 1;
    return port.readDeliveryTurn(query);
  };
  const original = structuredClone({ pending: workflow.pending, processed: workflow.processed, inbox: workflow.inbox });
  await f.engine.tick();
  return Object.assign(f, { original, reads: () => reads });
}

test("coordination renderer and dashboard read the same question and submit a scoped reply", { timeout: 60_000 }, async t => {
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

const key = { workflowId: 'job', approvalId: 'approval-2', instructionId: 'instruction-2', itemId: 'format' };
const current = {
  ...key, sourceRole: 'execute', sourceAgentId: 'executor', targets: ['EXPORT'], stage: 'open',
  answer: null, deliveryId: null, receiptId: null,
  payload: { kind: 'question', text: '내보내기 형식을 선택하세요.', options: window.questionOptions ?? [
    { id: 'csv', label: 'CSV', impact: '스프레드시트에서 열 수 있습니다.' },
    { id: 'json', label: 'JSON', impact: '데이터의 중첩 구조가 유지됩니다.' },
  ] },
};
const filterQuestion = { ...current, itemId: 'filter-format', targets: ['FILTER'],
  payload: { ...current.payload, text: '필터 형식을 선택하세요.' } };
const notificationQuestion = { ...current, itemId: 'notification-channel', targets: ['NOTIFICATIONS'],
  payload: { kind: 'question', text: '알림은 모바일 푸시로 할까요, 이메일로 할까요?', options: [
    { id: 'mobile-push', label: '모바일 푸시', impact: '앱에서 알림을 받습니다.' },
    { id: 'email', label: '이메일', impact: '메일함에서 알림을 받습니다.' },
  ] } };
const old = { ...current, approvalId: 'approval-1', instructionId: 'instruction-1', stage: 'cancelled',
  payload: { ...current.payload, text: '이전 승인 질문' } };
const supplement = { ...current, itemId: 'keep-order', stage: 'ready', sourceRole: 'plan', sourceAgentId: 'planner',
  payload: { kind: 'supplement', text: '열 순서를 유지하세요.' }, deliveryId: 'supplement-delivery' };
const workflow = workflowViewSchema.parse({ id: 'job', number: 50, title: '내보내기', cwd: '/example/repo', mode: 'federated',
  status: 'active', phase: 'execute', cycles: 0, turns: 0, detail: '독립 작업 진행 중', updatedAt: '2026-12-11',
  planAgentId: 'planner', executeAgentId: 'executor', planGeneration: 1, executeGeneration: 1,
  planCompactions: 0, executeCompactions: 0, planUsage: null, executeUsage: null,
});
const observedAt = Date.now() - 120_000;
const recoveryDiagnostics = {
  current: { eventKey: 'export-awaiting-receipt', category: 'delivery', observedAt, decision: 'wait',
    reason: 'receipt-missing', receivedAt: null, closed: false, unattended: true, duplicate: false, manuallyRedelivered: false },
  recent: [{ eventKey: 'export-recovered', category: 'delivery', observedAt, decision: 'recover',
    reason: 'receipt-found', receivedAt: observedAt + 11_000, closed: true, unattended: false, duplicate: true, manuallyRedelivered: true }],
};
const state = { settings: settingsSchema.parse({}), settingsRevision: 0, federation: { available: true, reason: null },
  workflows: [workflow, { ...workflow, id: 'other', title: '다른 작업', executeAgentId: 'other-executor' }], error: null,
  devices: 0, runtimeCopy: { state: 'ok', root: null, branch: null, dirty: 0, ahead: 0, worktrees: 1, reasons: [] },
};
const unmatched = [{ ...key, workflowId: 'other' }, { ...key, approvalId: 'other-approval' },
  { ...key, instructionId: 'other-instruction' }, { ...key, itemId: 'other-item' }];
window.calls = [];
window.openedAgents = [];
window.publication = 'pending';
window.coordinationClick = { supported: true, reason: null };
const questions = () => [
  ...(window.includeFilterQuestion ? [filterQuestion] : []),
  ...(window.includeNotificationQuestion ? [notificationQuestion] : []),
  current,
];
window.rpc = {
  'workflow.status': async () => status.output.parse(window.engineStatus ? { ...state, ...window.engineStatus } : {
    ...state, error: window.readError || null,
    workflows: [{ ...workflow, coordination: [old, ...questions(), supplement],
      detail: window.independentProgress || workflow.detail,
      recoveryDiagnostics,
      ...(window.coordinationClick === undefined ? {} : { coordinationClick: window.coordinationClick }),
      coordinationCardPending: [...unmatched, ...(window.publication ? [key] : [])],
      coordinationCardFailed: [...unmatched, ...(window.publication === 'failed' ? [key] : [])],
    }, state.workflows[1]],
  }),
  'workflow.answer-coordination': async input => {
    window.calls.push(structuredClone(input));
    const question = questions().find(item => Object.keys(key).every(field => item[field] === input[field]));
    if (!question) throw new Error('답변과 일치하는 질문이 없습니다.');
    if (window.replyMode === 'rejected') return { ok: false, detail: '현재 승인 회차를 확인하세요.' };
    if (window.replyMode === 'unverified-origin') return { ok: false, detail: ${JSON.stringify(originRejection)} };
    if (window.replyMode === 'uncertain') throw new Error('연결 끊김');
    if (window.replyMode === 'delayed' && question === current) await new Promise(resolve => { window.release = resolve; });
    question.answer = { replyId: input.replyId, value: input.value };
    question.stage = 'ready';
    question.deliveryId = 'delivery-' + question.itemId;
    return { ok: true, detail: '답변을 기록했습니다.' };
  },
};
window.setStage = stage => { current.stage = stage; };
window.resetQuestion = () => { current.stage = 'open'; current.answer = null; current.deliveryId = null; };

const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff',
  surface1: '#eee', surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070', statusWarning: '#b50' } };
const host = { id: 'test', label: 'test' };
const layout = { compact: window.innerWidth < 600, platform: 'web' };
const timeline = new Map(), commands = new Map(), screens = new Map();
const register = (map, id) => item => { map.set(item[id], item); return () => map.delete(item[id]); };
const noop = () => () => {};
const rpc = (contract, input) => window.rpc[contract.name](input);
const openScreen = ({ params }) => window.show({ params });
const navigation = { openAgent: ({ agentId }) => window.openedAgents.push(agentId) };
contribute({ rpc, openScreen, addTimelineTransformer: noop, addTimelineRenderer: register(timeline, 'kind'),
  addSlashCommand: noop, addScreen: register(screens, 'id'), addSidebarHeaderItem: noop,
  addCommandCenterItem: register(commands, 'id'),
  paseo: { agents: { list: async () => ({ subscription: { subscribe: noop } }) } },
});
const renderer = timeline.get('executor-coordination');
const Card = renderer.Component;
const Dashboard = screens.get('workflow').Component;
window.showCurrent = () => window.show({ key });
window.showNotification = () => window.show({ key: { ...key, itemId: notificationQuestion.itemId } });
window.showOld = () => window.show({ key: { ...key, approvalId: old.approvalId, instructionId: old.instructionId } });
window.showMissing = () => window.show({ key: { ...key, instructionId: 'missing' } });
window.openDashboard = () => openScreen({ params: {} });
window.openExecutor = (id = 'executor') => commands.get('executor-coordination').onSelect({ agent: { id }, openScreen });
function App() {
  const [surface, setSurface] = useState({ key });
  window.show = setSurface;
  return surface.key
    ? <Card item={{ type: 'plugin', kind: renderer.kind, version: renderer.version, data: renderer.schema.parse(surface.key) }}
        agentId='planner' theme={theme} host={host} layout={layout} timestamp={new Date()} />
    : <Dashboard params={surface.params} theme={theme} host={host} layout={layout} navigation={navigation} />;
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
      builder.onResolve({ filter: /^@getpaseo\/plugin(?:\/client(?:\/react-native|\/ui)?)?$/ },
        ({ path }) => ({ path, namespace: "sdk" }));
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
  const server = createServer((request, response) => {
    const script = request.url === "/bundle.js";
    response.setHeader("Content-Type", script ? "application/javascript" : "text/html");
    response.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const borderWidth = locator => locator.evaluate(el => getComputedStyle(el).borderWidth);
  await t.test("only timeline answers pulse and explicit label markers retain their color, text and ID", async t => {
    const chat = await browser.newPage();
    t.after(() => chat.close());
    const labels = ["CSV (추천)", "[추천] JSON", "추천 XML", "TXT 추천", "(Recommended) PDF", "ZIP (Recommended)",
      "비추천", "추천하지 않음", "추천 안 함", "HTML"];
    await chat.addInitScript(labels => {
      window.questionOptions = labels.map((label, i) => ({ id: "format-" + i, label, impact: "설명 (추천)" }));
    }, labels);
    await chat.clock.install({ time: new Date("2026-11-14T00:00:00Z") });
    await chat.clock.pauseAt(new Date("2026-11-14T00:00:01Z"));
    await chat.goto(`http://127.0.0.1:${server.address().port}`);
    const buttons = chat.getByTestId("executor-coordination-card").getByRole("button");
    const colors = () => buttons.evaluateAll(elements => elements.map(el => getComputedStyle(el).borderColor));
    const on = [...Array(6).fill("rgb(0, 119, 0)"), ...Array(4).fill("rgb(187, 85, 0)"), "rgb(170, 170, 170)"];
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.evaluateAll(elements => elements.slice(0, -1).map(el => el.getAttribute("aria-label"))), labels);
    assert.deepEqual(await colors(), on);
    await chat.clock.runFor(600);
    assert.deepEqual(await colors(), on.map(() => "rgb(170, 170, 170)"));
    await chat.clock.runFor(600);
    assert.deepEqual(await colors(), on);
    await chat.getByRole("button", { name: labels[4], exact: true }).click();
    await chat.getByText("기록된 답변 · (Recommended) PDF", { exact: true }).waitFor();
    assert.deepEqual(await chat.evaluate(() => window.calls.map(call => call.value)), [{ optionId: "format-4" }]);
    assert.equal(await buttons.count(), 0);
  });
  await t.test("AI advice belongs to one open choice and never selects an answer", async t => {
    const options = [
      { id: "csv", label: "CSV (추천)", impact: "표로 저장됩니다.\n추천 이유: 스프레드시트에서 바로 열 수 있습니다." },
      { id: "json", label: "JSON", impact: "계층을 보존합니다." },
    ];
    const chat = await browser.newPage({ viewport: { width: 390, height: 800 } });
    t.after(() => chat.close());
    await chat.addInitScript(options => {
      if (location.search === "?duplicate") {
        options[1] = { id: "json", label: "JSON (추천)", impact: "계층을 보존합니다.\n추천 이유: 유연합니다." };
      }
      window.questionOptions = options;
    }, options);
    await chat.clock.install({ time: new Date("2026-11-14T00:00:00Z") });
    await chat.clock.pauseAt(new Date("2026-11-14T00:00:01Z"));
    await chat.goto(`http://127.0.0.1:${server.address().port}`);
    const csv = chat.getByRole("button", { name: "CSV (추천)", exact: true });
    const badge = chat.getByText("AI 추천", { exact: true });
    const color = () => csv.evaluate(el => getComputedStyle(el).borderColor);
    await csv.waitFor();
    assert.equal(await badge.count(), 1);
    assert.ok(await csv.getByText("표로 저장됩니다.", { exact: true }).isVisible());
    assert.ok(await csv.getByText("추천 이유: 스프레드시트에서 바로 열 수 있습니다.", { exact: true }).isVisible());
    assert.equal(await color(), "rgb(0, 119, 0)");
    await chat.clock.runFor(600);
    assert.equal(await color(), "rgb(170, 170, 170)");
    await chat.clock.runFor(600);
    assert.equal(await color(), "rgb(0, 119, 0)");
    assert.deepEqual(await chat.evaluate(() => window.calls), []);
    await chat.getByRole("button", { name: "JSON", exact: true }).click();
    await chat.getByText("기록된 답변 · JSON").waitFor();
    assert.equal(await badge.count(), 0);
    assert.deepEqual(await chat.evaluate(() => window.calls.map(call => call.value)), [{ optionId: "json" }]);
    await chat.reload();
    await csv.waitFor();
    await chat.evaluate(() => window.showOld());
    await chat.getByText("이전 승인 질문").waitFor();
    assert.equal(await badge.count(), 0);
    await chat.evaluate(() => window.showCurrent());
    await csv.waitFor();
    await chat.getByRole("textbox").fill("다른 형식");
    await chat.getByRole("button", { name: "직접 입력 답변 보내기" }).click();
    await chat.getByText("기록된 답변 · 다른 형식").waitFor();
    assert.deepEqual(await chat.evaluate(() => window.calls.map(call => call.value)), [{ text: "다른 형식" }]);
    await chat.goto(`http://127.0.0.1:${server.address().port}/?duplicate`);
    await csv.waitFor();
    assert.equal(await badge.count(), 0);
    assert.equal(await color(), "rgb(187, 85, 0)");
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);

  const stage = page.getByTestId("executor-coordination-stage");
  const publication = page.getByTestId("executor-coordination-publication");
  const updateGuidance = page.getByTestId("executor-coordination-update-guidance");
  const option = page.getByRole("button", { name: "CSV", exact: true });
  const sendText = page.getByRole("button", { name: "직접 입력 답변 보내기" });
  const recorded = page.getByText("기록된 답변 · CSV", { exact: true });
  const calls = () => page.evaluate(() => window.calls);
  await page.getByText("사용자 답변 대기", { exact: true }).waitFor();
  assert.equal(await publication.textContent(), "질문 카드 표시 대기");
  assert.equal(await stage.count(), 1);
  assert.match(await updateGuidance.textContent(), /업데이트가 보류됩니다.*이 카드에서 답변을 제출하세요/);
  assert.ok(await page.getByText("스프레드시트에서 열 수 있습니다.").isVisible());
  assert.ok(await page.getByText("데이터의 중첩 구조가 유지됩니다.").isVisible());

  const dashboard = page.getByTestId("workflow-job");
  await page.evaluate(() => { window.publication = "failed"; window.openDashboard(); });
  await dashboard.getByText("질문 카드 게시 실패 · 재시도 대기", { exact: true }).waitFor();
  assert.equal(await dashboard.getByTestId("executor-coordination-publication").count(), 1);
  assert.ok(await dashboard.getByText("사용자 답변 대기", { exact: true }).isVisible());
  assert.ok(await option.isEnabled());
  assert.equal(await borderWidth(option), "1px", "dashboard has no emphasis");
  await page.evaluate(() => window.showCurrent());
  await dashboard.waitFor({ state: "detached" });
  await publication.waitFor();
  assert.equal(await publication.textContent(), "질문 카드 게시 실패 · 재시도 대기");

  // Uncertain transport retries keep the exact identity and value. In-flight clicks cannot submit twice.
  await page.evaluate(() => { window.replyMode = "uncertain"; });
  await option.click();
  await page.getByRole("alert").filter({ hasText: "답변 저장을 확인하지 못했습니다" }).waitFor();
  assert.equal(await stage.textContent(), "사용자 답변 대기");
  assert.equal(await option.isEnabled(), false);
  const retry = page.getByRole("button", { name: "같은 답변 다시 보내기" });
  assert.equal(await borderWidth(option), "1px");
  assert.equal(await borderWidth(sendText), "1px");
  assert.equal(await borderWidth(retry), "2px");
  await page.evaluate(() => { window.replyMode = "delayed"; });
  await retry.click();
  await page.getByText("답변 저장 중…").waitFor();
  assert.equal(await retry.isEnabled(), false);
  assert.equal(await borderWidth(retry), "1px");
  const [first, second] = await calls();
  assert.deepEqual(first, { workflowId: "job", approvalId: "approval-2", instructionId: "instruction-2", itemId: "format", replyId: first.replyId, value: { optionId: "csv" } });
  assert.ok(first.replyId);
  assert.deepEqual(second, first);
  await page.evaluate(() => window.release());
  await recorded.waitFor();
  assert.equal((await calls()).length, 2);
  assert.equal(await option.count(), 0);
  assert.equal(await stage.textContent(), "전달 대기");
  assert.equal(await publication.textContent(), "질문 카드 게시 실패 · 재시도 대기");
  await page.evaluate(() => { window.publication = null; });
  await publication.waitFor({ state: "detached" });

  // The same timeline record reflects changes made by the host after the reply RPC.
  for (const [value, label] of [["ready", "전달 대기"], ["sent", "전송됨"], ["received", "담당 수신"], ["applied", "반영됨"]]) {
    await page.evaluate(value => window.setStage(value), value);
    await page.getByText(label, { exact: true }).waitFor();
    assert.equal(await option.count(), 0);
    if (value === "applied") assert.equal(await updateGuidance.count(), 0);
    else assert.match(await updateGuidance.textContent(), /답변 처리 중에는 업데이트가 보류됩니다.*다시 시도하세요/);
  }
  await page.evaluate(() => window.showOld());
  await page.getByText("이전 승인 질문", { exact: true }).waitFor();
  assert.equal(await stage.textContent(), "취소됨");
  assert.equal(await option.count(), 0);
  assert.equal(await updateGuidance.count(), 0);
  await page.evaluate(() => window.showMissing());
  await page.getByText("이 조율 항목을 찾을 수 없습니다.").waitFor();
  assert.equal(await stage.count(), 0);

  // Status load errors expose an explicit recovery action without exposing a stale question's controls.
  await page.evaluate(() => { window.readError = "상태 조회 실패"; window.showCurrent(); });
  await page.getByText("조율 상태를 불러오지 못했습니다. 상태 조회 실패").waitFor();
  await page.evaluate(() => { window.readError = null; });
  await page.getByRole("button", { name: "조율 상태 다시 확인" }).click();
  await recorded.waitFor();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => window.openDashboard());
  await dashboard.getByText("기록된 답변 · CSV", { exact: true }).waitFor();
  assert.equal(await dashboard.getByTestId("executor-coordination-card").count(), 3);
  assert.ok(await dashboard.getByText("계획 담당 보완 지시", { exact: true }).isVisible());
  assert.ok(await page.getByTestId("workflow-other").isVisible());

  const recoverySummary = page.getByTestId("workflow-recovery-summary");
  await recoverySummary.getByText("표시 중인 작업 2개 중 기록 범위 1개 · 사건 2건", { exact: true }).waitFor();
  for (const name of ["방치", "중복 실행", "수동 재전달"]) {
    assert.ok(await recoverySummary.getByText(`${name} 1건 (측정 1건 · 미확인 1건)`, { exact: true }).isVisible());
  }
  assert.ok(await recoverySummary.getByText("귀속 미확인 1건 · 평균 수신 시간 11초 (1건)", { exact: true }).isVisible());
  await page.evaluate(() => window.openExecutor("other-executor"));
  await dashboard.waitFor({ state: "detached" });
  await recoverySummary.getByText("표시 중인 작업 1개 중 기록 범위 0개 · 사건 0건", { exact: true }).waitFor();
  assert.ok(await recoverySummary.getByText("복구 기록 없음 · 미측정", { exact: true }).isVisible());
  assert.equal(await recoverySummary.getByText(/방치/).count(), 0);

  await page.evaluate(() => window.openExecutor());
  await page.getByTestId("workflow-other").waitFor({ state: "detached" });
  await recoverySummary.getByText("표시 중인 작업 1개 중 기록 범위 1개 · 사건 2건", { exact: true }).waitFor();
  assert.ok(await recorded.isVisible());

  // Direct input is validated by the same schema and backend rejections leave the question open.
  await page.evaluate(() => { window.resetQuestion(); window.showCurrent(); });
  const input = page.getByRole("textbox", { name: "직접 입력 답변" });
  await input.fill("   ");
  assert.equal(await borderWidth(sendText), "1px");
  await sendText.click();
  await page.getByText("직접 입력 답변을 1~4,000자로 작성하세요.").waitFor();
  await input.fill("x".repeat(4001));
  assert.equal(await borderWidth(sendText), "1px");
  await sendText.click();
  assert.equal((await calls()).length, 2);
  await input.fill("  TSV  ");
  assert.equal(await borderWidth(sendText), "2px");
  await page.evaluate(() => { window.replyMode = "rejected"; });
  await sendText.click();
  await page.getByText("현재 승인 회차를 확인하세요.").waitFor();
  assert.equal(await stage.textContent(), "사용자 답변 대기");
  assert.equal(await input.inputValue(), "  TSV  ");
  await page.evaluate(() => { window.replyMode = null; });
  await sendText.click();
  await page.getByText("기록된 답변 · TSV", { exact: true }).waitFor();
  assert.deepEqual((await calls()).slice(2).map(call => call.value), [{ text: "TSV" }, { text: "TSV" }]);

  await t.test("simultaneous questions keep each choice, reply and card stage independent", async () => {
    const previousCallCount = (await calls()).length;
    await page.evaluate(() => {
      window.resetQuestion();
      window.includeFilterQuestion = true;
      window.replyMode = "delayed";
      window.openDashboard();
    });
    const cards = dashboard.getByTestId("executor-coordination-card");
    const exportCard = cards.filter({ hasText: "내보내기 형식을 선택하세요." });
    const filterCard = cards.filter({ hasText: "필터 형식을 선택하세요." });
    const exportChoice = exportCard.getByRole("button", { name: "CSV", exact: true });
    const filterChoice = filterCard.getByRole("button", { name: "JSON", exact: true });
    const draft = card => card.getByRole("textbox", { name: "직접 입력 답변" });
    await exportCard.getByText("사용자 답변 대기", { exact: true }).waitFor();
    await filterCard.getByText("사용자 답변 대기", { exact: true }).waitFor();
    assert.equal(await dashboard.getByTestId("executor-coordination-update-guidance").count(), 2);
    await draft(exportCard).fill("내보내기 답변 초안");
    await draft(filterCard).fill("필터 답변 초안");
    assert.equal(await draft(exportCard).inputValue(), "내보내기 답변 초안");
    assert.equal(await draft(filterCard).inputValue(), "필터 답변 초안");

    await exportChoice.click();
    await exportCard.getByText("답변 저장 중…").waitFor();
    assert.equal(await exportChoice.isEnabled(), false);
    assert.equal(await filterChoice.isEnabled(), true);
    await filterChoice.click();
    await filterCard.getByText("기록된 답변 · JSON", { exact: true }).waitFor();
    assert.equal(await filterChoice.count(), 0);
    assert.equal(await filterCard.getByTestId("executor-coordination-stage").textContent(), "전달 대기");
    assert.match(await filterCard.getByTestId("executor-coordination-update-guidance").textContent(), /답변 처리 중/);
    assert.equal(await exportCard.getByTestId("executor-coordination-stage").textContent(), "사용자 답변 대기");
    assert.equal(await draft(exportCard).inputValue(), "내보내기 답변 초안");

    const submitted = (await calls()).slice(previousCallCount);
    assert.deepEqual(submitted.map(({ replyId, ...request }) => request), [
      { workflowId: "job", approvalId: "approval-2", instructionId: "instruction-2", itemId: "format", value: { optionId: "csv" } },
      { workflowId: "job", approvalId: "approval-2", instructionId: "instruction-2", itemId: "filter-format", value: { optionId: "json" } },
    ]);
    assert.ok(submitted.every(({ replyId }) => replyId));
    assert.notEqual(submitted[0].replyId, submitted[1].replyId);

    await page.evaluate(() => window.release());
    await exportCard.getByText("기록된 답변 · CSV", { exact: true }).waitFor();
    await page.evaluate(() => window.setStage("applied"));
    await exportCard.getByText("반영됨", { exact: true }).waitFor();
    assert.equal(await exportChoice.count(), 0);
    assert.equal(await exportCard.getByTestId("executor-coordination-update-guidance").count(), 0);
    assert.equal(await filterCard.getByTestId("executor-coordination-stage").textContent(), "전달 대기");
    assert.equal(await filterChoice.count(), 0);
    assert.equal((await calls()).length, previousCallCount + 2);
  });

  await t.test("host refusal keeps the notification question open after remount and status recovery", async () => {
    const previousCallCount = (await calls()).length;
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => {
      window.includeFilterQuestion = false;
      window.includeNotificationQuestion = true;
      window.replyMode = "unverified-origin";
      window.showNotification();
    });
    const questionText = "알림은 모바일 푸시로 할까요, 이메일로 할까요?";
    const notificationCard = surface => surface.getByTestId("executor-coordination-card").filter({ hasText: questionText });
    const choice = (card, name) => card.getByRole("button", { name, exact: true });
    const pending = card => card.getByText("사용자 답변 대기", { exact: true });
    const timelineCard = notificationCard(page);
    await pending(timelineCard).waitFor();
    await choice(timelineCard, "모바일 푸시").click();
    await timelineCard.getByRole("alert").filter({ hasText: originRejection }).waitFor();
    assert.ok(await pending(timelineCard).isVisible());
    assert.ok(await choice(timelineCard, "이메일").isEnabled());
    assert.equal(await timelineCard.getByText(/기록된 답변/).count(), 0);

    await page.evaluate(() => { window.readError = "연결 끊김"; window.openDashboard(); });
    const card = notificationCard(dashboard);
    await page.getByTestId("workflow-error").filter({ hasText: "연결 끊김" }).waitFor();
    await pending(card).waitFor();
    assert.equal(await choice(card, "이메일").count(), 0);
    await page.evaluate(() => {
      window.readError = null;
      window.independentProgress = "독립 작업 산출물 저장 완료";
    });
    await page.getByRole("button", { name: "다시 확인", exact: true }).click();
    await dashboard.getByText("독립 작업 산출물 저장 완료", { exact: true }).waitFor();
    assert.ok(await dashboard.getByText(/내보내기 ·\s*연합개발 · 진행 중/).isVisible());
    assert.ok(await pending(card).isVisible());
    await choice(card, "이메일").click();
    await card.getByRole("alert").filter({ hasText: originRejection }).waitFor();
    assert.ok(await pending(card).isVisible());
    assert.equal(await card.getByText(/기록된 답변/).count(), 0);

    await page.evaluate(() => { window.independentProgress = null; window.showNotification(); });
    await dashboard.waitFor({ state: "detached" });
    await pending(timelineCard).waitFor();
    assert.ok(await choice(timelineCard, "모바일 푸시").isEnabled());
    assert.ok(await choice(timelineCard, "이메일").isEnabled());
    assert.equal(await timelineCard.getByText(/기록된 답변/).count(), 0);
    assert.deepEqual((await calls()).slice(previousCallCount).map(({ replyId, ...request }) => request), [
      { workflowId: "job", approvalId: "approval-2", instructionId: "instruction-2", itemId: "notification-channel", value: { optionId: "mobile-push" } },
      { workflowId: "job", approvalId: "approval-2", instructionId: "instruction-2", itemId: "notification-channel", value: { optionId: "email" } },
    ]);
  });

  await t.test("missing or unsupported click provenance keeps both surfaces read-only across reconnect", async () => {
    const previousCallCount = (await calls()).length;
    const notificationCard = surface => surface.getByTestId("executor-coordination-card")
      .filter({ hasText: "알림은 모바일 푸시로 할까요, 이메일로 할까요?" });
    const checkReadOnly = async (card, supported) => {
      const reason = card.getByTestId("executor-coordination-click-unavailable");
      await reason.waitFor();
      assert.match(await reason.textContent(), supported === false
        ? /사용자가 직접 제출한 답변인지 확인할 수 없습니다/
        : /질문 응답 지원 여부를 확인할 수 없습니다/);
      assert.equal(await card.getByTestId("executor-coordination-stage").textContent(), "사용자 답변 대기");
      assert.match(await card.getByTestId("executor-coordination-update-guidance").textContent(),
        /업데이트와 답변이 필요한 작업은 대기합니다.*답변이 필요 없는 작업은 계속할 수 있습니다/);
      assert.ok(await card.getByText("대상 NOTIFICATIONS", { exact: false }).isVisible());
      for (const label of ["모바일 푸시", "앱에서 알림을 받습니다.", "이메일", "메일함에서 알림을 받습니다."]) {
        assert.ok(await card.getByText(label, { exact: true }).isVisible());
      }
      assert.equal(await card.getByRole("button", { includeHidden: true }).count(), 0);
      assert.equal(await card.getByRole("textbox", { includeHidden: true }).count(), 0);
      // Read-only option labels must not trigger submissions, even when tapped.
      await card.getByText("모바일 푸시", { exact: true }).click();
      assert.equal(await card.getByText(/기록된 답변/).count(), 0);
      assert.equal((await calls()).length, previousCallCount);
    };
    for (const supported of [false, null]) {
      await page.evaluate(supported => {
        window.coordinationClick = supported === false
          ? { supported: false, reason: "user-provenance-unavailable" }
          : undefined;
        window.includeFilterQuestion = false;
        window.includeNotificationQuestion = true;
        window.independentProgress = "독립 작업 진행 중";
        window.openDashboard();
      }, supported);
      await dashboard.getByText("독립 작업 진행 중", { exact: true }).waitFor();
      await checkReadOnly(notificationCard(dashboard), supported);

      await page.evaluate(() => { window.readError = "연결 끊김"; window.showNotification(); });
      await page.getByText("조율 상태를 불러오지 못했습니다. 연결 끊김").waitFor();
      await page.evaluate(() => { window.readError = null; window.independentProgress = "독립 작업 산출물 저장 완료"; });
      await page.getByRole("button", { name: "조율 상태 다시 확인" }).click();
      await checkReadOnly(notificationCard(page), supported);

      await page.evaluate(() => window.openDashboard());
      await dashboard.getByText("독립 작업 산출물 저장 완료", { exact: true }).waitFor();
      await checkReadOnly(notificationCard(dashboard), supported);
      await page.evaluate(() => window.showOld());
      await dashboard.waitFor({ state: "detached" });
      await page.getByText("이전 승인 질문", { exact: true }).waitFor();
    }
    await page.evaluate(() => {
      window.coordinationClick = { supported: true, reason: null };
      window.independentProgress = null;
    });
  });

  await t.test("mobile push and email render and display a reply accepted by the RPC fixture", async () => {
    const previousCallCount = (await calls()).length;
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => {
      window.resetQuestion();
      window.includeFilterQuestion = false;
      window.includeNotificationQuestion = true;
      window.replyMode = null;
      window.showNotification();
    });
    const question = page.getByText("알림은 모바일 푸시로 할까요, 이메일로 할까요?", { exact: true });
    const notificationCard = surface => surface.getByTestId("executor-coordination-card").filter({ has: question });
    const pushChoice = card => card.getByRole("button", { name: "모바일 푸시", exact: true });
    const emailChoice = card => card.getByRole("button", { name: "이메일", exact: true });
    const timelineCard = notificationCard(page);
    await timelineCard.waitFor();
    assert.ok(await pushChoice(timelineCard).isEnabled());
    assert.ok(await emailChoice(timelineCard).isEnabled());

    await page.evaluate(() => window.openDashboard());
    const card = notificationCard(dashboard);
    await card.getByText("사용자 답변 대기", { exact: true }).waitFor();
    assert.equal(await card.count(), 1);
    assert.ok(await emailChoice(card).isEnabled());
    const active = dashboard.getByText(/내보내기 ·\s*연합개발 · 진행 중/);
    const independentWork = dashboard.getByText("독립 작업 진행 중", { exact: true });
    assert.ok(await active.isVisible());
    assert.ok(await independentWork.isVisible());

    const exportCard = dashboard.getByTestId("executor-coordination-card").filter({ hasText: "내보내기 형식을 선택하세요." });
    const exportDraft = exportCard.getByRole("textbox", { name: "직접 입력 답변" });
    await exportDraft.fill("내보내기 답변 초안");
    await pushChoice(card).click();
    await card.getByText("기록된 답변 · 모바일 푸시", { exact: true }).waitFor();
    assert.equal(await card.getByTestId("executor-coordination-stage").textContent(), "전달 대기");
    assert.equal(await pushChoice(card).count(), 0);
    assert.equal(await emailChoice(card).count(), 0);
    assert.equal(await exportCard.getByTestId("executor-coordination-stage").textContent(), "사용자 답변 대기");
    assert.ok(await exportCard.getByRole("button", { name: "CSV", exact: true }).isEnabled());
    assert.equal(await exportDraft.inputValue(), "내보내기 답변 초안");
    assert.ok(await active.isVisible());
    assert.ok(await independentWork.isVisible());

    const submitted = (await calls()).slice(previousCallCount);
    assert.equal(submitted.length, 1);
    const [{ replyId, ...request }] = submitted;
    assert.ok(replyId);
    assert.deepEqual(request, {
      workflowId: "job", approvalId: "approval-2", instructionId: "instruction-2", itemId: "notification-channel",
      value: { optionId: "mobile-push" },
    });
  });

  await t.test("the dashboard measures only what the workflow engine can establish", async t => {
    const showEngineStatus = async f => {
      await page.evaluate(() => window.showMissing());
      await recoverySummary.waitFor({ state: "detached" });
      await page.evaluate(engineStatus => {
        window.engineStatus = engineStatus;
        window.openDashboard();
      }, await f.engine.list());
      const card = page.getByTestId(`workflow-${f.id}`);
      await card.waitFor();
      return card;
    };

    const assertNothingConsumed = async f => {
      const { pending, processed, inbox } = await f.live();
      assert.deepEqual({ pending, processed, inbox }, f.original);
      assert.equal(f.sent.length, 0);
    };
    let duplicateNow = Date.UTC(2026, 10, 26, 10);
    const outputs = ["첫 번째 실행 결과", "두 번째 실행 결과"];
    const duplicate = await recoverFromTimeline(t, outputs, { now: () => duplicateNow });
    const planAgentId = (await duplicate.live()).plan.id;
    const showDuplicate = async decision => {
      const card = await showEngineStatus(duplicate);
      const [{ recoveryDiagnostics: { current } }] = (await duplicate.engine.list()).workflows;
      assert.equal(current.decision, decision);
      assert.equal(current.duplicate, true);
      assert.equal(current.receivedAt, null);
      assert.match(current.duplicateNotice, /중복/);
      assert.match(current.duplicateNotice, /원본.*(보류|대기)/);
      assert.ok(current.duplicateNotice.includes(recoveryDeliveryId));
      assert.match(current.duplicateNotice, new RegExp(`\\b${planAgentId}\\b`));
      await card.getByText(current.duplicateNotice).waitFor();
      assert.equal(await card.getByText(current.duplicateNotice).count(), 1);
      assert.ok(await recoverySummary.getByText("표시 중인 작업 1개 중 기록 범위 1개 · 사건 1건", { exact: true }).isVisible());
      assert.ok(await recoverySummary.getByText("중복 실행 1건 (측정 1건 · 미확인 0건)", { exact: true }).isVisible());
      assert.ok(await recoverySummary.getByText("수동 재전달 미측정 (측정 0건 · 미확인 1건)", { exact: true }).isVisible());
      await assertNothingConsumed(duplicate);
      return { card, notice: current.duplicateNotice };
    };
    const scheduled = await showDuplicate("wait");
    assert.equal(duplicate.reads(), 1);
    assert.match(scheduled.notice, /다음.*확인/);
    assert.ok(scheduled.notice.includes(new Date(duplicateNow + 60_000).toISOString()));

    for (const minutes of [1, 3, 10, 30, 60]) {
      duplicateNow += minutes * 60_000;
      await duplicate.engine.tick();
    }
    const exhausted = await showDuplicate("decision");
    assert.match(exhausted.notice, /자동.*(한도.*(사용|소진)|중단|멈|종료|중지)/);
    assert.match(exhausted.notice, /대화.*확인/);
    assert.doesNotMatch(exhausted.notice, /\d{4}-\d{2}-\d{2}T/);
    assert.equal(duplicate.reads(), 6);
    const opened = await page.evaluate(() => window.openedAgents.length);
    await exhausted.card.getByRole("button", { name: /기획·설계·검증 열기/ }).click();
    assert.deepEqual(await page.evaluate(offset => window.openedAgents.slice(offset), opened), [planAgentId]);
    duplicateNow += 60 * 60_000;
    await duplicate.engine.tick();
    assert.equal(duplicate.reads(), 6);
    await assertNothingConsumed(duplicate);

    const ambiguous = await recoverFromTimeline(t, outputs, { incompleteTurn: 1 });
    const ambiguousCard = await showEngineStatus(ambiguous);
    await ambiguousCard.getByTestId(`recovery-diagnostic-${ambiguous.id}`).filter({ hasText: "turn-ambiguous" }).waitFor();
    assert.equal(await ambiguousCard.getByText(/중복/).count(), 0);
    assert.ok(await recoverySummary.getByText("중복 실행 미측정 (측정 0건 · 미확인 1건)", { exact: true }).isVisible());
    await assertNothingConsumed(ambiguous);

    let now = Date.UTC(2026, 10, 26, 10);
    const quota = await fixture(t, { contract: 1, now: () => now });
    await quota.engine.configure({ ...await quota.engine.settings(), autoResumeQuota: true });
    const job = await quota.live();
    job.status = "active";
    job.pending = { id: "quota-receipt", role: "plan", phase: "plan", stage: "sent", instruction: false, prompt: "한도 회복 후 작성할 계획" };
    await quota.engine.ended(job.plan.id, "quota-turn", "", "You've hit your session limit · resets 11am (UTC)");
    now = job.quotaPause.nextCheckAt;
    await quota.engine.tick();
    quota.agents.get(job.plan.id).status = "idle";
    quota.port.history = async () => { throw new Error("network error during history"); };
    for (let i = 0; i < 4; i++) {
      now = job.recoveryCheck?.nextCheckAt ?? now;
      await quota.engine.tick();
    }
    assert.ok(job.quotaPause.nextCheckAt > now);
    const reserved = await showEngineStatus(quota);
    await reserved.getByTestId(`recovery-diagnostic-${quota.id}`).filter({ hasText: "quota-reserved" }).waitFor();
    assert.ok(await recoverySummary.getByText("방치 0건 (측정 1건 · 미확인 0건)", { exact: true }).isVisible());
    assert.equal(quota.sent.length, 1);

    const asker = await recoverFromTimeline(t, [block("input", { next: "확인 항목을 선택하세요." })]);
    const awaitingUser = await showEngineStatus(asker);
    assert.equal((await asker.live()).asker, "plan");
    await awaitingUser.getByText("확인 항목을 선택하세요.", { exact: true }).waitFor();
    assert.ok(await recoverySummary.getByText("방치 0건 (측정 1건 · 미확인 0건)", { exact: true }).isVisible());
    assert.ok(await recoverySummary.getByText("중복 실행 0건 (측정 1건 · 미확인 0건)", { exact: true }).isVisible());
    assert.equal(asker.sent.length, 0);
  });
  assert.deepEqual(errors, []);
});
