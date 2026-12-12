// REQ-DS1-02 (R4): push targets are kept at any stage, a structured request opens the approval card, and a refused
// report gets its reason back once. The approval itself, re-approval and the shell push guard stay as they were.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { WorkflowEngine } from "../server/engine.ts";
import { createRepoProbe } from "../server/git.ts";
import { ManagedPushes } from "../server/managed-pushes.ts";
import { pushPending } from "../server/push-evidence.ts";
import { pushReviewKey } from "../server/push-review.ts";
import { fixture, block, flush } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

const worker = { provider: "claude", model: "builder", thinking: "high" };
const REPLY = "role-workflow-push-reply:";
const MARK = "최종 검증 기록 없음";
const NEUTRAL = "변경을 정리했습니다. 다음 지시를 기다립니다.";
const replies = (f) => f.sent.filter((row) => row.messageId?.startsWith(REPLY));

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
/** A conversation timeline that records the cards the engine posts, once per id. */
function cards() {
  const posts = [];
  const ensureWaitCard = async (agentId, card) => {
    if (!posts.some((post) => post.agentId === agentId && post.id === card.id)) posts.push(structuredClone({ agentId, ...card }));
    return true;
  };
  class Engine extends WorkflowEngine {
    constructor(file, port, ...rest) { port.ensureWaitCard = ensureWaitCard; super(file, port, ...rest); }
  }
  return { posts, Engine, push: () => posts.filter((post) => post.kind === "push-approval") };
}
const settled = async (f) => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};
/** The managed push runner without a remote: it records what it was asked to prepare and execute. */
function fakeRunner() {
  const records = new Map();
  const runner = {
    executed: 0,
    prepare: async (workflowId, epoch, targets) => {
      const record = { id: `request-${records.size + 1}`, workflowId, epoch, state: "prepared", createdAt: "2026-12-12T00:00:00Z",
        updatedAt: "2026-12-12T00:00:00Z", approvedAt: null, error: "",
        targets: targets.map((target) => ({ ...target, remoteUrl: "https://example.invalid/repo.git", exitCode: null, verified: null,
          startedAt: null, finishedAt: null, error: "" })) };
      records.set(record.id, record);
      return structuredClone(record);
    },
    read: async (id) => structuredClone(records.get(id)),
    history: async () => [],
    execute: async (id) => { runner.executed++; return structuredClone(records.get(id)); },
    recheck: async (id) => structuredClone(records.get(id)),
  };
  return runner;
}

/** A contract 11 current-conversation delegation whose children wrote and committed A.txt (and B.txt). */
async function started(t, ids, riskLevel = "medium") {
  const host = cards();
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe(), Engine: host.Engine });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n!B.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const branches = ids.map((id) => ({ id, files: [id + ".txt"], title: id, dependsOn: [], difficulty: "보통" }));
  const runs = branches.map((b) => ({ branch: b.id, provider: worker.provider, model: worker.model, effort: worker.thinking, files: b.files }));
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === worker.model);
  f.port.observeDelegatedChildren = async () => ({ kind: "observed", children: runs.map((run) => ({ ...run, childId: "child-" + run.branch })) });
  const selection = { scope: "fixture change", workerChoice: worker, location: "current", mode: ids.length === 1 ? "single" : "parallel",
    branchDefault: ids.length === 1 ? null : worker, reviewChoice: null, placement: "wait", requestId: "start-1" };
  assert.equal((await f.engine.startDevelopment(f.id, selection)).ok, true);
  await answerMain(f, "plan", "plan", { riskLevel, branches });
  assert.equal((await f.live()).delegatedExecution.phase, "executing");
  for (const b of branches) await writeFile(path.join(f.dir, b.files[0]), b.id);
  git(f, "add", "--", ...branches.map((b) => b.files[0]));
  git(f, "commit", "-qm", "Implement");
  const commit = git(f, "rev-parse", "HEAD");
  return { f, host, runs, commit, target: { repository: f.dir, remote: "origin", branch: "main", commit } };
}
/** Exhausts the evidence repairs so the delegation stops in the blocked phase. */
async function blocked(t) {
  const x = await started(t, ["A"]);
  x.f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "provider record missing" });
  for (let i = 0; i < 4; i++) await answerMain(x.f, "plan", "result", { subagentRuns: x.runs });
  const w = await x.f.live();
  assert.equal(w.delegatedExecution.phase, "blocked");
  assert.equal(w.status, "needs_input");
  return x;
}

/** A contract 10 single-conversation general task whose repository probe accepts any folder. */
async function general(t) {
  const host = cards();
  const f = await fixture(t, { mode: "general", contract: 10, Engine: host.Engine });
  f.engine.probe = { repository: async (dir) => dir };
  let seq = 0;
  const report = async (text, { running = false, evidence } = {}) => {
    const key = `general-${++seq}`;
    f.agents.get("A").status = running ? "running" : "idle";
    f.histories.set("A", { text, key, failed: null, messageIds: [], evidence });
    await f.engine.ended("A", key, text, null, "goal", false, "goal", false, [], evidence);
    await f.settle();
    await settled(f);
  };
  return { f, host, report, target: { repository: f.dir, remote: "origin", branch: "main", commit: "a".repeat(40) } };
}

for (const phase of ["blocked", "executing"]) test(`AC-01/AC-03/AC-04: a valid target reported in the ${phase} phase is kept, carded and warned`, async (t) => {
  const x = phase === "blocked" ? await blocked(t) : await started(t, ["A"]);
  const { f, host, target } = x;
  const text = block("input", { summary: "구현 확인", next: NEUTRAL, pushTargets: [target] });
  assert.equal(pushPending(text), false, "the wording alone would not open the approval wait");
  await answerMain(f, "plan", "input", { summary: "구현 확인", next: NEUTRAL, pushTargets: [target] });
  await settled(f);
  const w = await f.live();
  assert.equal(w.delegatedExecution.phase, phase, "the stage itself is not changed by keeping the target");
  assert.deepEqual(w.pushTargets.map((row) => row.commit), [x.commit]);
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.progress, "done");
  assert.ok(w.artifactNotice.startsWith(MARK), w.artifactNotice);
  const card = host.push();
  assert.equal(card.length, 1);
  assert.equal(card[0].agentId, w.plan.id);
  assert.deepEqual(card[0].data, { workflowId: f.id, key: pushReviewKey(w.pushTargets) });
  assert.equal(replies(f).length, 0, "a kept target has no reason to return");
  // AC-04 + AC-06: preparing shows the exact target; nothing runs without the explicit approval.
  const runner = fakeRunner();
  f.engine.managedRunner = runner;
  const request = await f.engine.prepareManagedPush(f.id);
  assert.equal(request.state, "prepared");
  assert.deepEqual(request.targets.map((row) => row.commit), [x.commit]);
  await assert.rejects(f.engine.executeManagedPush(f.id, request.id, false), /승인/);
  assert.equal(runner.executed, 0);
  assert.equal((await f.live()).managedPush.state, "prepared");
});

test("AC-02/AC-05: a high-risk delegation still refuses targets before its independent review and says why once", async (t) => {
  const { f, host, target } = await started(t, ["A"], "high");
  for (let i = 0; i < 2; i++) {
    await answerMain(f, "plan", "input", { summary: "구현 확인", next: NEUTRAL, pushTargets: [target] });
    await settled(f);
    f.agents.get("A").status = "idle";
  }
  const w = await f.live();
  assert.deepEqual(w.pushTargets, []);
  assert.equal(w.pushApprovalPending, false);
  assert.equal(host.push().length, 0);
  assert.ok(!w.artifactNotice.startsWith(MARK));
  assert.equal(replies(f).length, 1);
  assert.match(replies(f)[0].prompt, /고위험 구현은 독립 최종 검증 전까지/);
  assert.match(replies(f)[0].prompt, new RegExp(`^작업 ID: ${f.id}\\n`));
  await assert.rejects(f.engine.prepareManagedPush(f.id), /먼저 보고하세요/);
});

test("AC-03: a structured input with targets opens the card although its wording asks for nothing", async (t) => {
  const { f, host, report, target } = await general(t);
  const text = block("input", { summary: "구현 완료", next: NEUTRAL, pushTargets: [target] });
  assert.equal(pushPending(text), false);
  await report(text);
  const w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  assert.equal(host.push().length, 1);
  assert.equal(host.push()[0].data.key, pushReviewKey(w.pushTargets));
  assert.ok(!w.artifactNotice.startsWith(MARK), "outside contract 11 development there is no final review to miss");
});

test("AC-03: a note with targets keeps them but does not open the wait", async (t) => {
  const { f, host, report, target } = await general(t);
  await report(block("note", { summary: "메모", next: NEUTRAL, pushTargets: [target] }));
  assert.equal((await f.live()).pushTargets.length, 1);
  assert.equal((await f.live()).pushApprovalPending, false);
  assert.equal(host.push().length, 0);
});

test("AC-05: format and scope refusals return their reason to the reporter once, without changing the task status", async (t) => {
  const { f, report, target } = await general(t);
  const before = (await f.live()).status;
  await report("구현 완료\n푸시대상: [잘못된");
  assert.equal((await f.live()).invalidTargets, true);
  assert.equal(replies(f).length, 1);
  assert.match(replies(f)[0].prompt, /푸시대상 형식이 올바르지 않습니다/);
  await report("구현 완료\n푸시대상: [잘못된");
  assert.equal(replies(f).length, 1, "the same reason is not returned again in this task");
  const other = await mkdtemp(path.join(tmpdir(), "push-anytime-scope-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await report(block("input", { summary: "구현 완료", next: NEUTRAL, repositories: [other], pushTargets: [target] }));
  const w = await f.live();
  assert.equal(w.invalidTargets, true);
  assert.equal(w.pushApprovalPending, false);
  assert.equal(replies(f).length, 2);
  assert.match(replies(f)[1].prompt, /작업 저장소에 포함되지 않으며/);
  assert.ok(replies(f)[1].prompt.includes("작업 상태는 바뀌지 않았습니다"));
  assert.equal(w.artifactNotice, replies(f)[1].prompt.split("\n")[2].slice(2), "the screen notice stays as it was");
  assert.equal(before, "active");
  assert.notEqual(w.status, "paused");
  assert.equal(w.pending, null, "the reply is not a delivery");
});

test("AC-05: a reply waits while the reporter is still answering and goes out once on a later tick", async (t) => {
  const { f, report } = await general(t);
  await report("구현 완료\n푸시대상: [잘못된", { running: true });
  assert.equal(replies(f).length, 0);
  const stored = (await f.live()).pushReplies;
  assert.equal(stored.queued.agentId, "A");
  assert.deepEqual(stored.queued.reasons, ["푸시대상 형식이 올바르지 않습니다."]);
  await f.engine.tick();
  assert.equal(replies(f).length, 0);
  f.agents.get("A").status = "idle";
  await f.engine.tick();
  assert.equal(replies(f).length, 1);
  f.agents.get("A").status = "idle";
  await f.engine.tick();
  assert.equal(replies(f).length, 1);
  assert.equal((await f.live()).pushReplies.queued, null);
});

test("AC-06: a change in a later turn invalidates the earlier targets and their wait", async (t) => {
  const { f, report, target } = await general(t);
  await report(block("input", { summary: "구현 완료", next: NEUTRAL, pushTargets: [target] }));
  assert.equal((await f.live()).pushApprovalPending, true);
  await report(block("note", { summary: "추가 수정", next: NEUTRAL }), { evidence: { report: "추가 수정", changed: true, pushes: [] } });
  const w = await f.live();
  assert.deepEqual(w.pushTargets, []);
  assert.equal(w.pushApprovalPending, false);
  assert.equal(w.progress, "active");
  await assert.rejects(f.engine.prepareManagedPush(f.id), /먼저 보고하세요/);
});

test("AC-06: changed targets need a new approval of the new key", async (t) => {
  const { f, host, report, target } = await general(t);
  await report(block("input", { summary: "구현 완료", next: NEUTRAL, pushTargets: [target] }));
  const runner = fakeRunner();
  f.engine.managedRunner = runner;
  const first = await f.engine.prepareManagedPush(f.id);
  await report(block("input", { summary: "구현 완료", next: NEUTRAL, pushTargets: [{ ...target, commit: "b".repeat(40) }] }));
  const w = await f.live();
  assert.equal(w.managedPush, null, "the earlier preview is superseded");
  assert.equal(host.push().length, 2);
  await assert.rejects(f.engine.executeManagedPush(f.id, first.id, true), /바뀌었습니다/);
  assert.equal(runner.executed, 0);
});

// AC-04: what a stopped task may keep from its last repair, read without the engine.
function readyHost(w) {
  return new ManagedPushes({
    runner: () => fakeRunner(), executions: () => new Map(), checking: () => new Set(),
    port: () => ({ inspect: async () => ({ status: "idle" }), send: async () => {} }), probe: () => null,
    stopped: () => false, serial: (work) => work(), db: async () => ({ workflows: [w] }), save: async () => {},
    now: () => Date.now(), touch: (flow, detail) => { flow.detail = detail; },
    settings: async () => ({ titleMarker: false }), invalidatePush: () => {}, setPushUnverified: () => {},
    renameWorkspaces: async () => {}, queuePushReview: async () => {}, cleanupWorktree: async () => {},
    quiet: () => true, retiredPreview: async () => false, busyWriter: async () => null,
  });
}
test("AC-04: a stopped approval wait is not refused for an unsent repair or an unread side turn; real work still refuses", async () => {
  const target = { repository: "/repo", remote: "origin", branch: "main", commit: "c".repeat(40) };
  const w = { id: "flow", mode: "federated", status: "needs_input", progress: "done", pushApprovalPending: true, pushTargets: [target],
    pending: { id: "repair", role: "plan", phase: "execute", stage: "queued", prompt: "되돌림", instruction: false }, inbox: null,
    plan: { id: "planner" }, execute: null, reviewer: null, managedPush: null, generalTransition: false };
  const host = readyHost(w);
  await host.pushReady(w);
  w.pending = { ...w.pending, role: "execute" };
  await host.pushReady(w);
  for (const change of [{ stage: "sent" }, { retry: true }]) {
    w.pending = { id: "repair", role: "execute", phase: "execute", stage: "queued", prompt: "되돌림", instruction: false, ...change };
    await assert.rejects(host.pushReady(w), /구현 결과를 아직 받지 못한 전달/);
  }
  w.pending = { id: "repair", role: "plan", phase: "execute", stage: "queued", prompt: "되돌림", instruction: false };
  w.status = "active";
  await assert.rejects(host.pushReady(w), /현재 작업 전달이 끝난 뒤/, "an active task's queued message is about to run");
  w.status = "needs_input";
  w.pushApprovalPending = false;
  await assert.rejects(host.pushReady(w), /현재 작업 전달이 끝난 뒤/, "without an approval wait nothing is relaxed");
  w.pushApprovalPending = true;
  w.pending = null;
  w.inbox = { agentId: "planner", key: "side", text: "메모", failed: null, canceled: false, compacted: false, answers: false };
  await host.pushReady(w);
  w.inbox.answers = true;
  await assert.rejects(host.pushReady(w), /현재 작업 전달이 끝난 뒤/, "an unread answer to a delivery is still pending work");
  w.inbox = { agentId: "planner", key: "done", failed: null, canceled: false, compacted: false, answers: false,
    text: block("complete", { pushTargets: [target] }) };
  w.pushApprovalPending = false;
  w.status = "active";
  await host.pushReady(w);
});

test("AC-01: the approval panel warns about targets without a final check, from the notice or the checks", async (t) => {
  const root = path.resolve(import.meta.dirname, "..");
  const out = await mkdtemp(path.join(tmpdir(), "push-anytime-panel-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const bundle = await build({
    stdin: {
      contents: `import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ManagedPushPanel, unverifiedTargets } from './client/managed-push-panel';
import { workflowViewSchema } from './shared/contracts';
export const parse = flow => workflowViewSchema.parse(flow);
export { unverifiedTargets };
export const render = flow => renderToStaticMarkup(React.createElement(ManagedPushPanel, { workflow: parse(flow), refresh: async () => {}, styles: {} }));`,
      resolveDir: root, loader: "tsx",
    },
    bundle: true, write: false, platform: "node", format: "esm", jsx: "automatic",
    alias: { "react-native": "react-native-web" },
    plugins: [{ name: "fake-plugin-sdk", setup(builder) {
      builder.onResolve({ filter: /^@getpaseo\/plugin(?:\/client)?$/ }, ({ path: modulePath }) => ({ path: modulePath, namespace: "sdk" }));
      builder.onLoad({ filter: /.*/, namespace: "sdk" }, ({ path: modulePath }) => ({ loader: "js", resolveDir: root,
        contents: modulePath === "@getpaseo/plugin" ? "export const defineRpc=x=>x;" : "export const useRpc=()=>async()=>({});" }));
    } }],
  });
  const file = path.join(out, "panel.mjs");
  await writeFile(file, `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(pathToFileURL(path.join(root, "package.json")).href)});\n` + bundle.outputFiles[0].text);
  const panel = await import(pathToFileURL(file).href);
  const commit = "d".repeat(40);
  const base = { id: "task", number: 1, title: "작업", cwd: "/repo", mode: "federated", contract: 11, status: "needs_input", phase: "execute",
    cycles: 0, turns: 0, detail: "", updatedAt: "2026-12-12", progress: "done", planAgentId: "planner", executeAgentId: null, planGeneration: 1,
    executeGeneration: 0, planCompactions: 0, executeCompactions: 0, planUsage: null, executeUsage: null,
    pushTargets: [{ repository: "/repo", remote: "origin", branch: "main", commit }] };
  const check = { command: "npm test", cwd: "/repo", commit, exitCode: 0, logPath: "check.log", criterion: "", checkedAt: "2026-12-12", state: "matched", detail: "" };
  assert.equal(panel.unverifiedTargets(panel.parse(base)), true);
  assert.equal(panel.unverifiedTargets(panel.parse({ ...base, verification: [check] })), false);
  assert.equal(panel.unverifiedTargets(panel.parse({ ...base, verification: [{ ...check, commit: "e".repeat(40) }] })), true);
  assert.equal(panel.unverifiedTargets(panel.parse({ ...base, contract: 10 })), false);
  assert.equal(panel.unverifiedTargets(panel.parse({ ...base, contract: 10, artifactNotice: `${MARK}: 서버 알림` })), true);
  assert.ok(panel.render(base).includes(MARK));
  assert.ok(!panel.render({ ...base, verification: [check] }).includes(MARK));
});
