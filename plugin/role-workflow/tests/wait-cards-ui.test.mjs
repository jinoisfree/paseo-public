import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pushReviewKey } from "../server/push-review.ts";

// REQ-16 (screen): the two wait cards a conversation receives, rendered through the real plugin entry.
const hash = "f".repeat(64);
const targets = [
  { repository: "/example/repo", remote: "origin", branch: "main", commit: "a1b2c3d4e5f6".padEnd(40, "0") },
  { repository: "/example/public", remote: "public", branch: "release", commit: "0123456789ab".padEnd(40, "9") },
];
const changed = [{ ...targets[0], commit: "bbbbbbbbbbbb".padEnd(40, "1") }, targets[1]];
const rejection = "카드가 가리키는 후속 검토가 바뀌었습니다. 최신 카드에서 다시 선택하세요.";

/** Reads the follow-up card's buttons in document order: name, computed border/padding, text weight, and overlapping pairs. */
const followUpButtons = page => page.evaluate(() => {
  const card = document.querySelector('[data-testid="follow-up-wait-card"] [data-testid="follow-up-card"]');
  const buttons = [...card.querySelectorAll('[role="button"]')].map(element => {
    const style = getComputedStyle(element);
    const text = [...element.querySelectorAll("*")].find(child => child.children.length === 0) ?? element;
    const rect = element.getBoundingClientRect();
    return { name: element.textContent, rect,
      border: Math.min(...["Top", "Right", "Bottom", "Left"].map(side => parseFloat(style[`border${side}Width`]))),
      padding: Math.min(...["Top", "Right", "Bottom", "Left"].map(side => parseFloat(style[`padding${side}`]))),
      weight: getComputedStyle(text).fontWeight };
  });
  const overlaps = [];
  for (const [i, a] of buttons.entries()) for (const b of buttons.slice(i + 1)) {
    const x = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
    const y = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
    if (x > 0 && y > 0) overlaps.push(`${a.name} / ${b.name}`);
  }
  return { overlaps, buttons: buttons.map(({ rect, ...rest }) => ({ ...rest, width: rect.width, height: rect.height })) };
});

test("REQ-16 wait cards: follow-up choices pin their wait, push card prepares once and never executes", { timeout: 90_000 }, async t => {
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

const base = workflowViewSchema.parse({ id: 'job', number: 7, title: '대기 작업', cwd: '/example/repo', mode: 'federated',
  status: 'needs_input', phase: 'plan', cycles: 0, turns: 0, detail: '사용자 결정 대기', updatedAt: '2026-12-11',
  planAgentId: 'planner', executeAgentId: 'executor', planGeneration: 1, executeGeneration: 1,
  planCompactions: 0, executeCompactions: 0, planUsage: null, executeUsage: null });
const steps = ['재검토 요청 저장', '검토자 수신', '계획 보완 중', '통과 기록', '구현 담당 수신'];
window.followUp = null;
window.pushTargets = [];
window.managedPush = null;
window.calls = [];
window.opened = [];
window.reply = { ok: true, detail: '' };
window.waitView = (generation, stage, hash, reason = '') => ({ generation, stage, round: 1, maxRounds: 3, hash,
  path: '/example/follow-up.md', reason, action: '', step: 3, steps });
window.rpc = {
  'workflow.status': async () => status.output.parse({ settings: settingsSchema.parse({}), settingsRevision: 0,
    federation: { available: true, reason: null }, error: null, devices: 0,
    runtimeCopy: { state: 'ok', root: null, branch: null, dirty: 0, ahead: 0, worktrees: 1, reasons: [] },
    workflows: [{ ...base, followUp: window.followUp, pushTargets: window.pushTargets, managedPush: window.managedPush }] }),
  'workflow.follow-up-action': async input => {
    window.calls.push({ name: 'followUpAction', input: structuredClone(input) });
    if (window.afterAction) window.afterAction();
    return window.reply;
  },
  'workflow.push-prepare': async input => {
    window.calls.push({ name: 'preparePush', input: structuredClone(input) });
    return { id: crypto.randomUUID(), workflowId: 'job', epoch: 0, state: 'prepared', createdAt: '2026-12-11', updatedAt: '2026-12-11',
      approvedAt: null, error: '', targets: window.pushTargets.map(t => ({ ...t, remoteUrl: 'https://example.com/r.git' })) };
  },
  'workflow.push-execute': async input => { window.calls.push({ name: 'executePush', input: structuredClone(input) }); throw new Error('never'); },
};
const theme = { colors: { foreground: '#111', foregroundMuted: '#555', border: '#aaa', surface0: '#fff',
  surface1: '#eee', surface2: '#ddd', statusDanger: '#b00', statusSuccess: '#070' } };
const timeline = new Map();
const noop = () => () => {};
const rpc = (contract, input) => window.rpc[contract.name](input);
contribute({ rpc, openScreen: input => { window.opened.push(input.screenId); },
  addTimelineTransformer: noop, addTimelineRenderer: item => { timeline.set(item.kind, item); return () => timeline.delete(item.kind); },
  addSlashCommand: noop, addScreen: noop, addSidebarHeaderItem: noop, addCommandCenterItem: noop,
  paseo: { agents: { list: async () => ({ subscription: { subscribe: noop } }) } } });
window.kinds = [...timeline.keys()];
function App() {
  const [card, setCard] = useState(null);
  window.show = (kind, data) => setCard(data ? { kind, data, n: Math.random() } : null);
  if (!card) return null;
  const renderer = timeline.get(card.kind);
  if (!renderer) return <p>renderer missing: {card.kind}</p>;
  return <renderer.Component key={card.n} item={{ type: 'plugin', kind: renderer.kind, version: renderer.version, data: renderer.schema.parse(card.data) }}
    agentId='planner' theme={theme} host={{ id: 'test', label: 'test' }} layout={{ compact: true, platform: 'web' }} timestamp={new Date()} />;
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
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const calls = () => page.evaluate(() => window.calls);
  const reset = () => page.evaluate(() => { window.calls = []; window.opened = []; window.reply = { ok: true, detail: "" }; window.afterAction = null; });
  const button = name => page.getByRole("button", { name, exact: true });

  await t.test("both kinds are registered by the plugin entry", async () => {
    const kinds = await page.evaluate(() => window.kinds);
    assert.ok(kinds.includes("follow-up-wait"), "follow-up-wait renderer");
    assert.ok(kinds.includes("push-approval"), "push-approval renderer");
  });

  await t.test("REQ-16.AC-01-T2 / AC-09-T3: each waiting stage offers the dashboard choices and sends the card's wait as expect", async () => {
    for (const [stage, label, action] of [["scope", "이 변경 승인", "approve"], ["limit", "검증 1회 더", "extra"], ["blocked", "다시 시도", "retry"]]) {
      await reset();
      const reason = `${stage} 사유입니다`;
      await page.evaluate(([stage, hash, reason]) => {
        window.followUp = window.waitView(2, stage, hash, reason);
        window.show(null);
        window.show("follow-up-wait", { workflowId: "job", generation: 2, stage, hash });
      }, [stage, hash, reason]);
      await page.getByText(reason, { exact: true }).waitFor();
      await button(label).waitFor();
      assert.equal(await button("검토 취소").count(), 1);
      assert.equal(await button("거절").count(), stage === "scope" ? 1 : 0);
      await button(label).click();
      await page.waitForFunction(() => window.calls.length === 1);
      assert.deepEqual(await calls(), [{ name: "followUpAction", input: { id: "job", action, expect: { generation: 2, stage, hash } } }]);
    }
  });

  await t.test("REQ-20.AC-01-T1 / AC-03-T1: the card's actions are bordered, padded buttons that do not overlap; cancel is last and light", async () => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [stage, primary] of [["scope", "이 변경 승인"], ["limit", "검증 1회 더"], ["blocked", "다시 시도"]]) {
        await reset();
        const where = `${stage} at ${width}px`;
        await page.evaluate(([stage, hash]) => {
          window.followUp = window.waitView(2, stage, hash, `${stage} 모양`);
          window.show(null);
          window.show("follow-up-wait", { workflowId: "job", generation: 2, stage, hash });
        }, [stage, hash]);
        await page.getByText(`${stage} 모양`, { exact: true }).waitFor();
        await button(primary).waitFor();
        const { overlaps, buttons } = await followUpButtons(page);
        assert.deepEqual(buttons.map(b => b.name), [primary, ...(stage === "scope" ? ["거절"] : []), "검토 취소"], `${where}: cancel is the last button`);
        for (const b of buttons) {
          assert.ok(b.border > 0, `${where}: ${b.name} has a border (${b.border})`);
          assert.ok(b.padding > 0, `${where}: ${b.name} has padding (${b.padding})`);
          assert.ok(b.width > 0 && b.height > 0, `${where}: ${b.name} is drawn`);
        }
        assert.deepEqual(overlaps, [], `${where}: no two buttons overlap`);
        assert.equal(buttons[0].weight, "700", `${where}: the primary action is bold`);
        assert.equal(buttons.at(-1).weight, "400", `${where}: cancel is not emphasised`);
      }
    }
    await page.setViewportSize({ width: 390, height: 900 });
    assert.deepEqual(await calls(), []);
  });

  await t.test("REQ-16.AC-09-T3: a click after the server moved on still sends the card's own wait", async () => {
    await reset();
    await page.evaluate(hash => {
      window.followUp = window.waitView(4, "scope", hash, "범위 밖 변경");
      window.show(null);
      window.show("follow-up-wait", { workflowId: "job", generation: 4, stage: "scope", hash });
    }, hash);
    await button("이 변경 승인").waitFor();
    // The server is now on a newer generation; the card has not re-read it yet.
    await page.evaluate(() => { window.followUp = window.waitView(5, "scope", "e".repeat(64), "새 세대"); });
    await button("이 변경 승인").click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual((await calls())[0].input.expect, { generation: 4, stage: "scope", hash });
  });

  await t.test("REQ-16.AC-06-T1: an ended wait shows its result instead of choices; a server refusal shows its reason", async () => {
    await reset();
    await page.evaluate(hash => {
      window.followUp = window.waitView(2, "delivered", hash);
      window.show(null);
      window.show("follow-up-wait", { workflowId: "job", generation: 2, stage: "scope", hash });
    }, hash);
    await page.getByTestId("follow-up-wait-result").waitFor();
    for (const label of ["이 변경 승인", "거절", "검토 취소", "검증 1회 더", "다시 시도"]) assert.equal(await button(label).count(), 0, label);

    await page.evaluate(hash => {
      window.followUp = window.waitView(3, "scope", hash, "범위 밖 변경");
      window.show(null);
      window.show("follow-up-wait", { workflowId: "job", generation: 3, stage: "scope", hash });
    }, hash);
    await button("이 변경 승인").waitFor();
    await page.evaluate(detail => {
      window.reply = { ok: false, detail };
      // Approved elsewhere meanwhile: the next read shows a newer generation.
      window.afterAction = () => { window.followUp = window.waitView(4, "scope", "d".repeat(64), "다른 대기"); };
    }, rejection);
    await button("이 변경 승인").click();
    await page.getByText(rejection, { exact: true }).waitFor();
    await page.getByTestId("follow-up-wait-result").waitFor();
    assert.equal(await button("이 변경 승인").count(), 0);
    assert.equal(await page.getByText(rejection, { exact: true }).isVisible(), true);
  });

  const key = pushReviewKey(targets);
  await t.test("REQ-16.AC-02-T2: the push card lists each target and prepares once, opens the screen once, never executes", async () => {
    await reset();
    await page.evaluate(([targets, key]) => {
      window.pushTargets = targets;
      window.managedPush = null;
      window.show(null);
      window.show("push-approval", { workflowId: "job", key });
    }, [targets, key]);
    await button("푸시 대상 확인").waitFor();
    for (const target of targets) {
      await page.getByText(`저장소: ${target.repository}`, { exact: true }).waitFor();
      await page.getByText(`원격: ${target.remote}`, { exact: true }).waitFor();
      await page.getByText(`브랜치: ${target.branch}`, { exact: true }).waitFor();
      await page.getByText(`커밋: ${target.commit.slice(0, 12)}`, { exact: true }).waitFor();
    }
    await button("푸시 대상 확인").click();
    await page.waitForFunction(() => window.opened.length === 1);
    assert.deepEqual(await calls(), [{ name: "preparePush", input: { id: "job" } }]);
    assert.deepEqual(await page.evaluate(() => window.opened), ["workflow"]);
  });

  await t.test("REQ-16.AC-10-T1: a card whose target changed offers nothing and prepares nothing", async () => {
    await reset();
    await page.evaluate(([changed, key]) => {
      window.pushTargets = changed;
      window.show(null);
      window.show("push-approval", { workflowId: "job", key });
    }, [changed, key]);
    await page.getByText("푸시 대상이 바뀌었습니다. 새 카드에서 확인하세요", { exact: true }).waitFor();
    assert.equal(await button("푸시 대상 확인").count(), 0);
    await page.waitForTimeout(500);
    assert.deepEqual(await calls(), []);
    assert.deepEqual(await page.evaluate(() => window.opened), []);
  });

  await t.test("REQ-16.AC-06-T1: a finished push shows its result instead of the choice", async () => {
    await reset();
    await page.evaluate(([targets, key]) => {
      window.pushTargets = targets;
      window.managedPush = { id: crypto.randomUUID(), workflowId: "job", epoch: 0, state: "pushed", createdAt: "2026-12-11",
        updatedAt: "2026-12-11", approvedAt: "2026-12-11", error: "",
        targets: targets.map(t => ({ ...t, remoteUrl: "https://example.com/r.git", exitCode: 0, verified: true })) };
      window.show(null);
      window.show("push-approval", { workflowId: "job", key });
    }, [targets, key]);
    await page.getByTestId("push-approval-result").waitFor();
    assert.equal(await button("푸시 대상 확인").count(), 0);
    assert.deepEqual(await calls(), []);
  });

  await t.test("REQ-7B2048DC-01: only actionable chat waits blink, stopping while busy and after success", async () => {
    const start = new Date("2026-11-14T00:00:00Z");
    await page.clock.install({ time: start });
    await page.clock.pauseAt(new Date(start.getTime() + 1000));
    await page.reload();
    const warning = "rgb(224, 160, 32)", plain = "rgb(170, 170, 170)";
    const borders = () => page.getByRole("button").evaluateAll(nodes => nodes.map(node => getComputedStyle(node).borderColor));
    const checkBlink = async count => {
      for (const [elapsed, color] of [[0, warning], [600, plain], [1200, warning]]) {
        if (elapsed) await page.clock.runFor(600);
        assert.deepEqual(await borders(), Array(count).fill(color), `at ${elapsed}ms`);
      }
    };
    for (const [stage, label] of [["scope", "이 변경 승인"], ["limit", "검증 1회 더"], ["blocked", "다시 시도"]]) {
      await page.evaluate(([stage, hash]) => {
        window.followUp = window.waitView(3, stage, hash);
        window.show("follow-up-wait", { workflowId: "job", generation: 3, stage, hash });
        window.reply = new Promise(resolve => { window.refuse = () => resolve({ ok: false, detail: "다시 선택하세요" }); });
      }, [stage, hash]);
      await button(label).waitFor();
      const count = stage === "scope" ? 3 : 2;
      await checkBlink(count);
      await button(label).click();
      assert.deepEqual(await borders(), Array(count).fill(plain));
      await page.evaluate(() => window.refuse());
      await page.getByText("다시 선택하세요", { exact: true }).waitFor();
      await checkBlink(count);
      await page.evaluate(() => { window.reply = { ok: true, detail: "" }; });
      await button(label).click();
      await page.getByText("다시 선택하세요", { exact: true }).waitFor({ state: "hidden" });
      await page.clock.runFor(1200);
      assert.deepEqual(await borders(), Array(count).fill(plain));
    }
    await page.evaluate(([targets, key]) => {
      window.pushTargets = targets;
      window.show("push-approval", { workflowId: "job", key });
    }, [targets, key]);
    await button("푸시 대상 확인").waitFor();
    await checkBlink(1);
    await button("푸시 대상 확인").click();
    await page.getByText("자동 작업 화면에서 표시된 대상을 확인한 뒤 승인하세요.", { exact: true }).waitFor();
    await page.clock.runFor(3000);
    assert.deepEqual(await borders(), [plain], "refreshing the same targets does not restart emphasis");
  });

  assert.deepEqual(errors, []);
});
