// REQ-DS1-02 (R4): push targets are kept at any stage, a structured request opens the approval card, and a refused
// report's reason is shown on screen and noted once on the host's next ordinary message to the reporter. The host never
// sends a message for the reason alone. The approval itself, re-approval and the shell push guard stay as they were.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { WorkflowEngine } from "../server/engine.ts";
import { reviewCanProceed } from "../server/follow-up.ts";
import { createRepoProbe } from "../server/git.ts";
import { ManagedPushes } from "../server/managed-pushes.ts";
import { pushPending } from "../server/push-evidence.ts";
import { pushReviewKey } from "../server/push-review.ts";
import { fixture, block, flush } from "./brainstorm-fixture.mjs";
import { answerMain, general as federated } from "./follow-up-fixture.mjs";

const worker = { provider: "claude", model: "builder", thinking: "high" };
const MARK = "최종 검증 기록 없음";
const NOTE = "참고(푸시 대상): ";
const FORMAT = "푸시대상 형식이 올바르지 않습니다.";
const NEUTRAL = "변경을 정리했습니다. 다음 지시를 기다립니다.";
/** An unreadable prose target line; the status block still has to end the turn. */
const BAD = "푸시대상: [잘못된\n";
/** Answers the main flow's message in flight with raw text (a block followed by prose). */
async function answerText(f, role, text) {
  const w = await f.live(), agent = w[role];
  f.agents.get(agent.id).status = "idle";
  const key = `raw-${f.sent.length}-${role}-${Math.random()}`, messageId = w.pending?.id;
  f.histories.set(agent.id, { text, key, failed: null, messageIds: messageId ? [messageId] : [] });
  await f.engine.ended(agent.id, key, text, null, "", false, "", false, messageId ? [messageId] : []);
  await f.settle();
}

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
  assert.equal(w.pushReplies?.queued ?? null, null, "a kept target has no reason to note");
  assert.ok(w.pushApprovalRequested, "the structured report alone opened this wait");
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

test("AC-02/AC-05: a high-risk delegation still refuses targets before its independent review and keeps why once, unsent", async (t) => {
  const { f, host, target } = await started(t, ["A"], "high");
  const sends = f.sent.length;
  for (let i = 0; i < 2; i++) {
    await answerMain(f, "plan", "input", { summary: "구현 확인", next: NEUTRAL, pushTargets: [target] });
    await settled(f);
    await f.engine.tick();
  }
  const w = await f.live();
  assert.deepEqual(w.pushTargets, []);
  assert.equal(w.pushApprovalPending, false);
  assert.equal(host.push().length, 0);
  assert.ok(!w.artifactNotice.startsWith(MARK));
  assert.equal(w.status, "needs_input");
  assert.equal(f.sent.length, sends, "the host sends nothing for the reason alone");
  assert.equal(w.pushReplies.queued.agentId, w.plan.id);
  assert.equal(w.pushReplies.queued.reasons.length, 1);
  assert.match(w.pushReplies.queued.reasons[0], /고위험 구현은 독립 최종 검증 전까지/);
  await assert.rejects(f.engine.prepareManagedPush(f.id), /먼저 보고하세요/);
});

test("AC-05: a refusal while the task waits, is paused or is finished sends nothing and leaves the status alone", async (t) => {
  const f = await federated(t, { review: false });
  await answerText(f, "plan", BAD + block("input", { summary: "확인", next: NEUTRAL }));
  let w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.invalidTargets, true);
  assert.equal(w.artifactNotice, FORMAT, "the reason stays on screen");
  assert.deepEqual(w.pushReplies.queued.reasons, [FORMAT]);
  const sends = f.sent.length;
  for (const status of ["needs_input", "paused", "completed"]) {
    w = await f.live();
    w.status = status;
    for (const id of [w.plan.id, w.execute.id]) f.agents.get(id).status = "idle";
    await f.engine.tick();
    await f.engine.tick();
    w = await f.live();
    assert.equal(f.sent.length, sends, `nothing goes to a ${status} task's conversations`);
    assert.equal(w.status, status);
    assert.equal(w.pending, null);
  }
  await f.restart();
  await f.engine.tick();
  assert.equal(f.sent.length, sends);
  assert.equal((await f.live()).status, "completed");
});

test("AC-05: the reason rides once on the host's next message to the reporter and not on the one after", async (t) => {
  const f = await federated(t, { review: false });
  const planner = (await f.live()).plan.id;
  const toPlanner = () => f.sent.filter((row) => row.id === planner);
  const before = toPlanner().length;
  await answerText(f, "plan", BAD + block("continue", { summary: "계속", next: "작업 ID: x\n시험을 더 확인하세요." }));
  let w = await f.live();
  assert.equal(toPlanner().length, before + 1, "only the ordinary instruction went out");
  const first = toPlanner().at(-1);
  assert.equal(first.messageId, w.pending.id, "the note rides on the host's own delivery, not a message of its own");
  assert.ok(first.prompt.endsWith(`\n\n${NOTE}${FORMAT}`), first.prompt.slice(-200));
  assert.equal(first.prompt.split(NOTE).length, 2);
  assert.equal(w.pushReplies.queued, null);
  assert.deepEqual(w.pushReplies.sent, [FORMAT]);
  // The same reason in the same push phase is not noted again, and a turn without one adds nothing.
  await answerText(f, "plan", BAD + block("continue", { summary: "계속", next: "작업 ID: x\n다시 확인하세요." }));
  assert.ok(!toPlanner().at(-1).prompt.includes(NOTE));
  await answerMain(f, "plan", "continue", { summary: "계속", next: "작업 ID: x\n마무리하세요." });
  assert.equal(toPlanner().length, before + 3);
  assert.ok(!toPlanner().at(-1).prompt.includes(NOTE));
  w = await f.live();
  assert.equal(w.status, "active");
});

test("AC-05: a note whose send failed rides on the next attempt, and once sent it is not noted again, not even after a restart", async (t) => {
  const f = await federated(t, { review: false });
  const planner = (await f.live()).plan.id;
  const toPlanner = () => f.sent.filter((row) => row.id === planner);
  const send = f.port.send;
  let failures = 1;
  f.port.send = async (...args) => {
    if (failures-- > 0) throw new Error("transport down");
    return send(...args);
  };
  const before = toPlanner().length;
  await answerText(f, "plan", BAD + block("continue", { summary: "계속", next: "작업 ID: x\n시험을 더 확인하세요." }));
  let w = await f.live();
  assert.equal(toPlanner().length, before, "the failed send delivered nothing");
  assert.equal(w.pending?.stage, "sending", w.detail);
  assert.deepEqual(w.pushReplies.queued?.reasons, [FORMAT], "the note stays queued after the failed send");
  assert.deepEqual(w.pushReplies.sent, []);
  const disk = JSON.parse(await readFile(f.file, "utf8")).workflows.find((row) => row.id === f.id);
  assert.deepEqual(disk.pushReplies.queued?.reasons, [FORMAT], "the save before the send keeps it queued on disk");
  assert.deepEqual(disk.pushReplies.sent, []);
  // The next attempt of the same message carries it.
  await f.engine.control(f.id, "resend");
  w = await f.live();
  assert.equal(toPlanner().length, before + 1, w.detail);
  assert.ok(toPlanner().at(-1).prompt.endsWith(`\n\n${NOTE}${FORMAT}`), toPlanner().at(-1).prompt.slice(-200));
  assert.equal(w.pushReplies.queued, null);
  assert.deepEqual(w.pushReplies.sent, [FORMAT]);
  const saved = JSON.parse(await readFile(f.file, "utf8")).workflows.find((row) => row.id === f.id);
  assert.equal(saved.pushReplies.queued, null, "the save after the send records the note as sent");
  assert.deepEqual(saved.pushReplies.sent, [FORMAT]);
  await f.restart();
  await answerMain(f, "plan", "continue", { summary: "계속", next: "작업 ID: x\n마무리하세요." });
  assert.equal(toPlanner().length, before + 2);
  assert.ok(!toPlanner().at(-1).prompt.includes(NOTE), "a sent note does not ride again after a restart");
});

test("B: a complete with targets before the final check gives way to the correction that follows it", async (t) => {
  const f = await federated(t, { review: false });
  f.engine.probe = { repository: async (dir) => dir };
  const target = { repository: f.dir, remote: "origin", branch: "main", commit: "a".repeat(40) };
  const sends = f.sent.length;
  // No verdict: the host queues its one completion correction to the same planner in the same response.
  await answerMain(f, "plan", "complete", { summary: "완료", next: NEUTRAL, pushTargets: [target] });
  const w = await f.live();
  assert.deepEqual(w.pushTargets, [target], "the targets stay stored");
  assert.equal(w.pending?.role, "plan", w.detail);
  assert.match(w.pending.prompt, /판정/);
  assert.equal(f.sent.length, sends + 1, "only the correction went out");
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.pushApprovalPending, false, "the wait does not stay beside the correction");
  assert.equal(w.pushApprovalRequested, undefined);
  assert.notEqual(w.progress, "done", "the task is not marked done while it continues");
  assert.ok(!w.artifactNotice.includes("푸시 승인 또는 실행을 기다립니다"), w.artifactNotice);
  assert.equal(reviewCanProceed(w), true, "a follow-up plan review may proceed");
  assert.equal(f.engine.recovery.quotaBlocked(w, "plan"), false, "an automatic recovery is not blocked");
  // When the corrected answer stops the flow with the same targets, the card opens again.
  await answerMain(f, "plan", "input", { summary: "확인", next: NEUTRAL, pushTargets: [target] });
  assert.equal((await f.live()).pushApprovalPending, true);
  assert.equal((await f.live()).status, "needs_input");
});

test("AC-05: a refusal kept from the executing phase does not hold the final wait's writer release", async (t) => {
  const { f, runs, target, commit } = await started(t, ["A"]);
  const other = await mkdtemp(path.join(tmpdir(), "push-anytime-outside-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await answerMain(f, "plan", "result", { subagentRuns: runs, pushTargets: [{ ...target, repository: other }] });
  let w = await f.live();
  assert.equal(w.delegatedExecution.phase, "verifying", w.detail);
  assert.equal(w.pushReplies?.queued?.agentId, w.plan.id, "the refusal is kept for the planner");
  const reason = w.pushReplies.queued.reasons[0];
  assert.ok(reason);
  assert.equal(w.pending?.stage, "sent", "the final review instruction went out");
  const review = f.sent.at(-1);
  assert.equal(review.id, w.plan.id);
  assert.equal(review.messageId, w.pending.id);
  assert.ok(!review.prompt.includes(NOTE), "a fingerprinted review delivery carries no note");
  const logPath = "final-check.log";
  await writeFile(path.join(f.dir, logPath), git(f, "show", "HEAD:A.txt") + "\n");
  await writeFile(path.join(f.dir, "verdict.md"), "자체 점검");
  f.agents.get("A").activeTurn = false;
  await answerMain(f, "plan", "input", {
    next: "/push 또는 푸시 대상 확인에서 승인하세요.", checks: ["git show HEAD:A.txt 성공"], pushTargets: [target],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" },
    verification: [{ command: "git show HEAD:A.txt", cwd: f.dir, commit, exitCode: 0, logPath, criterion: "A" }],
  });
  w = await f.live();
  assert.equal(w.pushApprovalPending, true, w.detail);
  assert.equal(w.pushApprovalRequested, undefined, "a final-review wait is not a structured early request");
  const sends = f.sent.length;
  await f.engine.tick();
  await f.engine.tick();
  assert.equal(f.sent.length, sends, "no message for the kept reason");
  w = await f.live();
  assert.deepEqual(w.pushReplies.queued, { agentId: w.plan.id, reasons: [reason] }, "the reason is still kept at the final wait");
  const disk = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(disk.childWriteDeliveries, undefined, "the writer protection is released");
  assert.ok(w.delegatedExecution.settledWriteDelivery);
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

test("AC-05: a single conversation shows format and scope refusals on screen only, once each, without a message", async (t) => {
  const { f, report, target } = await general(t);
  const before = (await f.live()).status;
  const sends = f.sent.length;
  await report("구현 완료\n" + BAD);
  assert.equal((await f.live()).invalidTargets, true);
  assert.equal((await f.live()).artifactNotice, FORMAT);
  assert.deepEqual((await f.live()).pushReplies.queued.reasons, [FORMAT]);
  await report("구현 완료\n" + BAD);
  assert.deepEqual((await f.live()).pushReplies.queued.reasons, [FORMAT], "the same reason is kept once");
  const other = await mkdtemp(path.join(tmpdir(), "push-anytime-scope-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await report(block("input", { summary: "구현 완료", next: NEUTRAL, repositories: [other], pushTargets: [target] }));
  f.agents.get("A").status = "idle";
  await f.engine.tick();
  const w = await f.live();
  assert.equal(w.invalidTargets, true);
  assert.equal(w.pushApprovalPending, false);
  assert.equal(w.pushReplies.queued.reasons.length, 2);
  assert.match(w.pushReplies.queued.reasons[1], /작업 저장소에 포함되지 않으며/);
  assert.equal(w.artifactNotice, w.pushReplies.queued.reasons[1], "the screen notice carries the reason");
  assert.equal(f.sent.length, sends, "a single conversation gets no host message for a reason");
  assert.equal(before, "active");
  assert.equal(w.status, before);
  assert.equal(w.pending, null);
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
