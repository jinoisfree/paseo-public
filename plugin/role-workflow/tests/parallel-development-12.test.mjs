// Contract 12 병렬개발 (design-stage2 C-2, F-1 P1~P8): one conversation plans, runs its sub-agents, integrates, checks and
// commits. The host only sends the start instruction, runs the optional plan review and asks for the push approval: no
// executor conversation, no delegatedExecution, no child write protection, no child record comparison and no stage refusal.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { WorkflowEngine } from "../server/engine.ts";
import { applySelectionBatch } from "../server/executor-selection.ts";
import { createRepoProbe } from "../server/git.ts";
import { PARALLEL_PLAN, SELF_RESULT_NUDGE } from "../server/start-instructions.ts";
import { capabilities } from "../shared/capabilities.ts";
import { parseDecision } from "../shared/decision.ts";
import { executorSelectionSchema } from "../shared/executor-selection.ts";
import { reviewSelectionSchema } from "../shared/plan-review.ts";
import { subagentStateSchema } from "../shared/subagent-plan.ts";
import { block, fixture, flush } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

const START = "[병렬개발 · 시작 지시]";
const SCOPE_UNKNOWN = "범위 확인 불가: 시작 지시 때의 Git 기준과 비교하지 못했습니다.";
const MISMATCH = "상태가 맞지 않습니다";
const subagent = { provider: "claude", model: "builder", thinking: "high" };
const reviewer = { provider: "codex", model: "builder", thinking: "high" };
const branches = (n, prefix = "B") => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, title: `갈래 ${i}`, files: [`${prefix}${i}.txt`], dependsOn: [], difficulty: "보통" }));

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
async function commit(f, files) {
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(f.dir, file), text);
  git(f, "add", "--", ...Object.keys(files));
  git(f, "commit", "-qm", "Implement");
  return git(f, "rev-parse", "HEAD");
}
/** Records the timeline cards the engine posts, once per id. */
function cards() {
  const posts = [];
  class Engine extends WorkflowEngine {
    constructor(file, port, ...rest) {
      port.ensureWaitCard = async (agentId, card) => {
        if (!posts.some(post => post.agentId === agentId && post.id === card.id)) posts.push(structuredClone({ agentId, ...card }));
        return true;
      };
      super(file, port, ...rest);
    }
  }
  return { Engine, push: () => posts.filter(post => post.kind === "push-approval") };
}
const settled = async f => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};

/** A contract 12 task in a Git folder whose provider record and delegation checks throw if anything calls them (P7). */
async function prepared(t) {
  const host = cards();
  const f = await fixture(t, { mode: "undecided", contract: 12, probe: createRepoProbe(), Engine: host.Engine });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!*.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const tracked = [];
  for (const name of ["observeDelegatedChildren", "currentDelegationAvailable", "delegatedWritersSettled"])
    f.port[name] = async () => { tracked.push(name); throw new Error(`${name} must not be called`); };
  f.port.reviewerModes = async provider => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
  return { f, host, tracked };
}

/**
 * What beginDevelopment (branch S, design B-3) leaves for 병렬개발: federated, no executor conversation, the start choice,
 * the reserved selection of the one sub-agent model, the optional review and the plan instruction to the same conversation.
 */
async function begin(f, { id = f.id, review = false, scope = "요청 범위" } = {}) {
  await f.engine.serial(async () => {
    const w = (await f.engine.db()).workflows.find(entry => entry.id === id);
    const catalog = provider => f.engine.executorChoice.catalog(w, provider);
    const draft = executorSelectionSchema.parse({});
    await applySelectionBatch(draft, subagent, catalog);
    const reviewSelection = reviewSelectionSchema.parse({ enabled: review });
    if (review) {
      await applySelectionBatch(reviewSelection, reviewer, catalog);
      await f.engine.planReviewGate.validate(w, reviewSelection);
    }
    f.engine.newPushPhase(w);
    Object.assign(w, {
      pushTargets: [], goal: scope, brainstorm: false, singlePlan: null, wantsFederation: false, status: "active", asker: null,
      startChoice: { version: 12, method: "parallel", build: null, model: subagent, review: review ? reviewer : null,
        placement: "wait", scope, requestId: `request-${id}` },
      mode: "federated", selectionDraft: draft, reviewSelection, implementationReserved: true, reservedPlacement: "wait",
      subagents: subagentStateSchema.parse({ enabled: true }),
    });
    f.engine.queue(w, "plan", PARALLEL_PLAN(scope), "plan");
    f.engine.touch(w, "개발 시작을 접수했습니다.");
    await f.engine.save();
    await f.engine.advance(w);
  });
  await f.settle();
}
const byId = async (f, id) => (await f.engine.db()).workflows.find(w => w.id === id);
/** Answers the given task's main message from its planner (or, with no message in flight, as a turn of its own). */
async function answer(f, id, status, extra = {}) {
  const w = await byId(f, id), agent = w.plan;
  f.agents.get(agent.id).status = "idle";
  const key = `p-${id}-${f.sent.length}-${Math.random()}`, text = block(status, extra), messageId = w.pending?.stage === "sent" ? w.pending.id : undefined;
  f.histories.set(agent.id, { text, key, failed: null, messageIds: messageId ? [messageId] : [] });
  await f.engine.ended(agent.id, key, text, null, "", false, "", false, messageId ? [messageId] : []);
  await f.settle();
}
const noMismatch = w => assert.ok(!(w.status === "needs_input" && w.detail.includes(MISMATCH)), w.detail);
/** Begins 병렬개발, submits a plan of `count` branches and returns once the start instruction left. */
async function started(t, { count = 8, review = false } = {}) {
  const x = await prepared(t);
  const { f } = x;
  await begin(f, { review });
  await answerMain(f, "plan", "plan", { branches: branches(count) });
  if (review) {
    const held = await f.live();
    await answerMain(f, "reviewer", "result", { planReview: { planHash: held.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
    await answerMain(f, "plan", "note");
  }
  const w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(w.status, "active", w.detail);
  return { ...x, base: git(f, "rev-parse", "HEAD") };
}

test("P1/(a)/(c)/(l) review off: an eight-branch plan gets one start instruction in the same conversation without any tracking", async t => {
  const { f, tracked, base } = await started(t, { count: 8 });
  const w = await f.live();
  assert.equal(f.sent.length, 2, "the plan instruction and the start instruction");
  assert.ok(f.sent[0].prompt.includes("진행 방식: 병렬개발"), "the first message is the plan instruction");
  const run = f.sent[1];
  assert.equal(run.id, "A", "the start instruction goes to the planning conversation");
  assert.ok(run.prompt.includes(START), run.prompt);
  assert.ok(run.prompt.includes("구현 지시"), "the plan's next follows the start head");
  assert.ok(!run.prompt.includes("paseo-assignment"), "no contract 11 child assignment lines");
  assert.equal(w.execute, null);
  assert.deepEqual(f.created, [], "no executor or reviewer conversation");
  assert.equal(w.delegatedExecution, undefined);
  assert.equal(w.pending.role, "plan");
  assert.equal(w.pending.instruction, true);
  assert.equal(w.pending.stage, "sent");
  assert.equal(w.subagents.plan.branches.length, 8);
  assert.equal(w.subagents.evidence.baseline.head, base, "the Git baseline of the start instruction");
  assert.ok(w.baseline || w.repositoryBaselines.length, "the human evidence baseline is recorded too");
  assert.deepEqual(w.subagents.choices.B0, { model: "builder", thinking: "high" });
  assert.match(w.detail, /병렬개발 구현을 시작했습니다/);
  const disk = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(disk.childWriteDeliveries, undefined);
  assert.deepEqual(tracked, []);
});

test("P2/(b) review on: plan, reviewer approval and the note bring the start; a blocked review asks again", async t => {
  const { f, tracked } = await prepared(t);
  await begin(f, { review: true });
  await answerMain(f, "plan", "plan", { branches: branches(2) });
  let w = await f.live();
  assert.equal(w.pending.role, "reviewer");
  assert.deepEqual(f.created.map(row => row.role), ["reviewer"], "only the read-only reviewer is created");
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "BLOCKED",
    findings: [{ id: "F1", severity: "차단", text: "수락 시험 누락", evidence: "design.md" }] } });
  w = await f.live();
  assert.equal(w.pending.role, "plan");
  assert.equal(w.planReview.stage, "revising");
  await answerMain(f, "plan", "plan", { branches: branches(3), summary: "보완 계획" });
  w = await f.live();
  assert.equal(w.pending.role, "reviewer", "the revised plan is reviewed again");
  assert.equal(w.planReview.round, 2);
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  assert.equal(f.sent.at(-1).id, "A");
  assert.equal(w.subagents.plan.branches.length, 3);
  assert.equal(w.execute, null);
  assert.equal(w.delegatedExecution, undefined);
  assert.deepEqual(tracked, []);
});

test("P3/(d)/(e) input with targets after an out-of-plan commit waits for approval with one card and a scope warning", async t => {
  const { f, host, tracked } = await started(t, { count: 2 });
  const head = await commit(f, { "B0.txt": "B0", "B1.txt": "B1", "X.txt": "outside" });
  const sends = f.sent.length;
  await answerMain(f, "plan", "input", { summary: "구현 완료", next: "푸시 승인을 기다립니다.",
    pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" } });
  await settled(f);
  const w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, true);
  assert.deepEqual(w.pushTargets.map(row => row.commit), [head]);
  assert.ok(w.scopeWarning.startsWith("범위 경고:"), w.scopeWarning);
  assert.ok(w.scopeWarning.includes("X.txt"));
  assert.ok(!w.scopeWarning.includes("B0.txt"));
  assert.equal(w.subagents.issue, w.scopeWarning);
  assert.equal(f.sent.length, sends, "no host message");
  assert.equal(host.push().length, 1);
  assert.equal(host.push()[0].agentId, "A");
  const view = (await f.engine.list()).workflows[0];
  assert.equal(view.scopeWarning, w.scopeWarning);
  assert.deepEqual(tracked, []);
});

test("P7 a sub-agent change inside the plan passes without a warning or any provider record", async t => {
  const { f, tracked } = await started(t, { count: 2 });
  // A shell edit leaves only the file: the host compares Git, never a child record.
  await writeFile(path.join(f.dir, "B1.txt"), "shell edit");
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  const w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.scopeWarning, undefined);
  assert.equal(w.subagents.issue, "");
  assert.deepEqual(tracked, []);
});

test("a start without a comparable Git baseline warns that the scope could not be checked and still waits for approval", async t => {
  const { f } = await started(t, { count: 2 });
  (await f.live()).subagents.evidence.baseline = null;
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  const w = await f.live();
  assert.equal(w.scopeWarning, SCOPE_UNKNOWN);
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.status, "needs_input");
});

test("P4/(g) a result without targets gets one nudge, with targets waits for approval; continue goes back to itself", async t => {
  const { f, host } = await started(t, { count: 2 });
  await answerMain(f, "plan", "result", { summary: "하위 에이전트 완료" });
  let w = await f.live();
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent.at(-1).id, "A");
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE));
  assert.equal(w.pending.instruction, false, "the nudge is not a new start");
  assert.equal(w.status, "active");
  await answerMain(f, "plan", "continue", { next: "통합 시험을 이어서 실행" });
  w = await f.live();
  assert.equal(f.sent.length, 4);
  assert.equal(f.sent.at(-1).id, "A");
  assert.ok(f.sent.at(-1).prompt.includes("통합 시험을 이어서 실행"));
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "result", { summary: "커밋", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  await settled(f);
  w = await f.live();
  assert.equal(f.sent.length, 4, "no nudge while the approval waits");
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, true);
  assert.equal(host.push().length, 1);
});

test("P6/(f) complete with targets waits for approval; complete without a verdict completes without a correction", async t => {
  const { f } = await started(t, { count: 2 });
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "complete", { summary: "완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  let w = await f.live();
  assert.notEqual(w.status, "completed");
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, true);

  // 병렬개발 is told to report by push targets without a verdict and to end with complete when nothing is to push.
  const g = await started(t, { count: 2 });
  const sent = g.f.sent.length;
  await answerMain(g.f, "plan", "complete", { summary: "완료" });
  w = await g.f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.equal(w.completeRepairs, 0);
  assert.equal(g.f.sent.length, sent, "no verdict correction goes back");
  assert.equal(w.verdictIssue, "");
  assert.doesNotMatch(w.detail, /판정/);

  // A verdict it writes anyway that cannot be read is a warning only, still without a round trip.
  const h = await started(t, { count: 2 });
  const before = h.f.sent.length;
  await answerMain(h.f, "plan", "complete", { summary: "완료", verdict: { path: "missing-verdict.md", judgement: "완료", condition: "자체 점검" } });
  w = await h.f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.equal(h.f.sent.length, before);
  assert.ok(w.verdictIssue, "the unreadable verdict stays as a warning");
  assert.match(w.detail, /판정 경고/);
});

test("P5/(h) a new plan during the run is not refused: a new start instruction with a new baseline", async t => {
  const { f, base } = await started(t, { count: 2 });
  const first = (await f.live()).subagents.evidence;
  const head = await commit(f, { "B0.txt": "B0" });
  assert.notEqual(head, base);
  await answerMain(f, "plan", "plan", { branches: branches(3, "C"), next: "작업 ID: fixture\n두 번째 구현" });
  const w = await f.live();
  noMismatch(w);
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.pending.instruction, true);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  assert.ok(f.sent.at(-1).prompt.includes("두 번째 구현"));
  assert.equal(w.subagents.plan.branches[0].id, "C0");
  assert.notEqual(w.subagents.evidence.approvalId, first.approvalId);
  assert.equal(w.subagents.evidence.baseline.head, head, "the new start has its own baseline");
  assert.equal(w.execute, null);
  assert.equal(w.delegatedExecution, undefined);
});

test("(i) status blocks out of order never stop the task on a role mismatch", async t => {
  const { f, tracked } = await prepared(t);
  await begin(f);
  // A result before any start: a visible wait, and the conversation's next turn continues.
  await answer(f, f.id, "result", { summary: "벌써 구현함" });
  let w = await f.live();
  noMismatch(w);
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /시작 지시 전에 결과 보고/);
  // A plan without branches is asked for once more, then a proper plan starts the run.
  await answer(f, f.id, "plan", { summary: "갈래 없는 계획" });
  w = await f.live();
  noMismatch(w);
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.pending.role, "plan");
  await answer(f, f.id, "plan", { branches: branches(2) });
  w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  // complete before any report, a re-plan answering the verdict repair, result, continue, input without targets.
  await answer(f, f.id, "complete", { summary: "완료?" });
  noMismatch(await f.live());
  await answer(f, f.id, "plan", { branches: branches(2, "D") });
  w = await f.live();
  noMismatch(w);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  await answer(f, f.id, "result", { summary: "결과" });
  noMismatch(await f.live());
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE));
  await answer(f, f.id, "continue", { next: "이어서" });
  noMismatch(await f.live());
  await answer(f, f.id, "input", { summary: "질문", next: "어느 쪽으로 할까요?" });
  w = await f.live();
  noMismatch(w);
  assert.equal(w.status, "needs_input");
  assert.equal(w.detail, "어느 쪽으로 할까요?");
  // The user's reply in the same conversation moves the flow on.
  await answer(f, f.id, "continue", { next: "답을 반영해 이어서" });
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.ok(f.sent.at(-1).prompt.includes("답을 반영해 이어서"));
  // A duplicate complete: the first is asked again for its verdict, the second completes, a third changes nothing.
  await answer(f, f.id, "complete", { summary: "완료" });
  await answer(f, f.id, "complete", { summary: "완료" });
  w = await f.live();
  assert.equal(w.status, "completed", w.detail);
  await answer(f, f.id, "complete", { summary: "완료" });
  w = await f.live();
  noMismatch(w);
  assert.notEqual(w.status, "needs_input");
  assert.deepEqual(tracked, []);
});

test("P8/(j) another task in the same folder waits for this conversation only while it really runs after its start", async t => {
  const { f } = await prepared(t);
  f.agents.set("B", { ...f.agents.get("A"), id: "B", workspaceId: "ws-b", status: "idle" });
  const other = await f.engine.enroll(f.agents.get("B"), f.config, {}, "federated", true, 12, "두 번째 요청");
  await begin(f);
  await begin(f, { id: other });
  assert.equal(f.agents.get("A").status, "running", "A is planning");
  // Before A's start it holds no folder: B's start goes out while A is still running its plan turn.
  await answer(f, other, "plan", { branches: branches(2, "E") });
  let b = await byId(f, other);
  assert.equal(b.pending.stage, "sent", b.detail);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  assert.equal(f.sent.at(-1).id, "B");
  // B now runs its start: A's start waits, visibly, without a stop.
  await answer(f, f.id, "plan", { branches: branches(2) });
  let a = await byId(f, f.id);
  assert.equal(a.status, "active");
  assert.equal(a.pending.stage, "queued");
  assert.equal(a.writerWait?.blocker, b.number, a.detail);
  assert.match(a.detail, /진행 후/);
  // Between B's turns (it waits for the user) the folder is free again.
  await answer(f, other, "input", { summary: "질문", next: "확인해 주세요" });
  b = await byId(f, other);
  assert.equal(b.status, "needs_input");
  await f.engine.tick();
  await f.settle();
  a = await byId(f, f.id);
  assert.equal(a.pending.stage, "sent", a.detail);
  assert.equal(a.writerWait, null);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  assert.equal(f.sent.at(-1).id, "A");
});

test("(k) after a restart the run continues from the same point", async t => {
  const { f } = await started(t, { count: 8 });
  const before = await f.live();
  const sends = f.sent.length;
  await f.restart();
  await f.engine.tick();
  await f.settle();
  let w = await f.live();
  assert.equal(f.sent.length, sends, "the sent start instruction is not sent again");
  assert.equal(w.pending?.id, before.pending.id);
  assert.deepEqual(w.startChoice, before.startChoice);
  assert.equal(w.subagents.plan.branches.length, 8);
  assert.deepEqual(w.subagents.evidence.baseline, before.subagents.evidence.baseline);
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.status, "needs_input");
  assert.equal(w.scopeWarning, undefined);
});

// Stage 2 fixes (independent review): nothing below may leave the task in a wait it cannot leave or drop a report.
const FOLLOW_UP_SKIPPED = "병렬개발에서는 후속 계획 검증을 하지 않습니다. 재계획은 바로 시작 지시로 이어집니다.";
const RESULT_STOP = "병렬개발 결과에 푸시 대상이 없습니다. 대화에서 커밋과 푸시 대상을 보고하게 하거나 재개하세요.";
/** Ends the planning conversation's turn with `text`, answering the sent message when there is one. */
async function reply(f, text, evidence) {
  const w = await f.live();
  f.agents.get("A").status = "idle";
  const key = `reply-${f.sent.length}-${Math.random()}`, messageId = w.pending?.stage === "sent" ? w.pending.id : undefined;
  f.histories.set("A", { text, key, failed: null, messageIds: messageId ? [messageId] : [], evidence });
  await f.engine.ended("A", key, text, null, "", false, "", false, messageId ? [messageId] : [], evidence);
  await f.settle();
}
/** A turn of the planning conversation that neither its lifecycle event nor its history links to the sent message. */
async function aside(f, status, extra = {}) {
  f.agents.get("A").status = "idle";
  const key = `aside-${f.sent.length}-${Math.random()}`, text = block(status, extra);
  f.histories.set("A", { text, key, failed: null, messageIds: [] });
  // The user typed this turn's request: an empty one would be read as the in-flight message's own turn (carries).
  await f.engine.ended("A", key, text, null, "", false, "사용자가 대화에 직접 입력한 요청", false, []);
  await f.settle();
}

test("fix 1: a re-plan with followUpReview is an ordinary new start that says so, never a follow-up review wait", async t => {
  for (const review of [true, false]) {
    const { f } = await started(t, { count: 2, review });
    const before = f.sent.length;
    await answerMain(f, "plan", "plan", { branches: branches(3, "C"), next: "작업 ID: fixture\n재계획 구현",
      followUpReview: { documents: [], scope: "within" } });
    const w = await f.live();
    assert.equal(capabilities(w).followUpReview, false);
    assert.equal(w.followUp ?? null, null, "no follow-up generation");
    noMismatch(w);
    assert.equal(w.status, "active", w.detail);
    assert.equal(f.sent.length, before + 1, "one new start instruction");
    assert.equal(f.sent.at(-1).id, "A");
    assert.ok(f.sent.at(-1).prompt.includes(START));
    assert.ok(f.sent.at(-1).prompt.includes("재계획 구현"));
    assert.equal(w.pending.instruction, true);
    assert.equal(w.subagents.plan.branches[0].id, "C0");
    assert.ok(w.detail.includes(FOLLOW_UP_SKIPPED), w.detail);
    await f.engine.tick();
    await f.settle();
    assert.equal(f.sent.length, before + 1, "the start is not repeated");
  }
  // Earlier contracts and 교차개발 keep the follow-up review.
  assert.equal(capabilities({ contract: 11, mode: "federated" }).followUpReview, true);
  assert.equal(capabilities({ contract: 12, mode: "federated", startChoice: { method: "cross" } }).followUpReview, true);
  assert.equal(capabilities({ contract: 12, mode: "federated", startChoice: null }).followUpReview, true);
});

test("fix 2: a new plan while the start instruction is still queued replaces it; a question parks it until the answer", async t => {
  const { f } = await prepared(t);
  f.agents.set("B", { ...f.agents.get("A"), id: "B", workspaceId: "ws-b", status: "idle" });
  const other = await f.engine.enroll(f.agents.get("B"), f.config, {}, "federated", true, 12, "두 번째 요청");
  await begin(f);
  await begin(f, { id: other });
  await answer(f, other, "plan", { branches: branches(2, "E") });
  await answer(f, f.id, "plan", { branches: branches(2) });
  let a = await byId(f, f.id);
  assert.equal(a.pending.stage, "queued", "B holds the folder");
  // A new plan from A's own conversation while its start waits: the waiting start becomes the new plan's.
  await answer(f, f.id, "plan", { branches: branches(3, "C"), next: "작업 ID: fixture\n대기 중 새 계획" });
  a = await byId(f, f.id);
  noMismatch(a);
  assert.equal(a.pending?.stage, "queued", a.detail);
  assert.equal(a.pending.instruction, true);
  assert.ok(a.pending.prompt.includes("대기 중 새 계획"), a.pending.prompt);
  assert.equal(a.subagents.plan.branches[0].id, "C0");
  // A question while the start waits stops for the user; the start is parked, not sent, until the answer.
  await answer(f, f.id, "input", { summary: "질문", next: "범위를 확인해 주세요" });
  a = await byId(f, f.id);
  assert.equal(a.status, "needs_input");
  assert.equal(a.pending, null);
  assert.equal(a.held?.instruction, true, "the start is held for the answer");
  assert.ok(a.detail.startsWith("범위를 확인해 주세요"), a.detail);
  await answer(f, other, "input", { summary: "질문", next: "확인해 주세요" });
  await f.engine.tick();
  await f.settle();
  assert.ok(!f.sent.some(row => row.id === "A" && row.prompt.includes(START)), "no start went to A while it waits for the answer");
});

test("fix 2: a decision whose turn does not carry the sent message is the current decision, never a preserved plan issue", async t => {
  const { f } = await started(t, { count: 2 });
  await aside(f, "plan", { branches: branches(3, "C"), next: "작업 ID: fixture\n수신 기록 없는 새 계획" });
  let w = await f.live();
  assert.equal(w.planIssue, null);
  assert.equal(w.status, "active", w.detail);
  assert.ok(f.sent.at(-1).prompt.includes(START));
  assert.ok(f.sent.at(-1).prompt.includes("수신 기록 없는 새 계획"));
  assert.equal(w.subagents.plan.branches[0].id, "C0");
  const sends = f.sent.length;
  await aside(f, "result", { summary: "결과" });
  w = await f.live();
  assert.equal(f.sent.length, sends + 1);
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE));
  assert.equal(w.planIssue, null);
});

test("fix 3: a complete whose push targets were not taken is corrected once, then waits with the reason; it never completes", async t => {
  const { f } = await started(t, { count: 2 });
  const invalid = `구현을 마쳤습니다.\n푸시대상: [잘못된 형식]\n${block("complete", { summary: "완료" })}`;
  await reply(f, invalid);
  let w = await f.live();
  assert.equal(w.status, "active", w.detail);
  const correction = f.sent.at(-1);
  assert.equal(correction.id, "A");
  // The correction speaks the push request guidance: status input with pushTargets, complete without them for no push.
  assert.ok(correction.prompt.includes("푸시 대상을 받지 못했습니다: 푸시대상 형식이 올바르지 않습니다. status input 상태 블록에 " +
    "pushTargets([{repository, remote, branch, commit}] — commit은 전체 해시)를 고쳐 넣어 다시 보고하세요. " +
    "푸시할 변경이 없으면 pushTargets 없이 complete로 끝내세요."), correction.prompt);
  assert.doesNotMatch(correction.prompt, /verdict/);
  assert.ok(!correction.prompt.includes("참고(푸시 대상)"), "the correction carries the reason; no second note");
  const sends = f.sent.length;
  await reply(f, invalid);
  w = await f.live();
  assert.notEqual(w.status, "completed");
  assert.equal(w.status, "needs_input");
  assert.equal(w.asker, null, "a plain resume is a way out");
  assert.match(w.detail, /푸시 대상을 받지 못했습니다: 푸시대상 형식이 올바르지 않습니다/);
  assert.equal(f.sent.length, sends, "no second correction");
  // The ways out: a resume asks the conversation again, and a valid report then waits for the approval.
  await f.engine.control(f.id, "resume");
  await f.settle();
  w = await f.live();
  assert.equal(w.selfRepair, undefined);
  assert.equal(f.sent.length, sends + 1);
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "complete", { summary: "완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.status, "needs_input");
});

test("fix 3: after the correction a complete without push targets ends the run with nothing to push", async t => {
  const { f } = await started(t, { count: 2 });
  await reply(f, `구현을 마쳤습니다.\n푸시대상: [잘못된 형식]\n${block("complete", { summary: "완료" })}`);
  let w = await f.live();
  assert.equal(w.selfRepair?.kind, "targets");
  const sends = f.sent.length;
  await reply(f, `푸시할 변경이 없습니다.\n작업상태: 푸시 불필요\n${block("complete", { summary: "변경 없음" })}`);
  w = await f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.equal(w.selfRepair, undefined);
  assert.equal(f.sent.length, sends, "neither a second correction nor a verdict request");
});

test("fix 3: valid targets kept from a lowered wait reopen the approval instead of completing without the push", async t => {
  const { f } = await started(t, { count: 2 });
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "result", { summary: "커밋", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  let w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  // The user carries on in the conversation: the structured wait gives way to the queued message, the targets stay.
  await f.engine.control(f.id, "resume", "통합 시험을 한 번 더 돌리세요");
  await f.settle();
  w = await f.live();
  assert.equal(w.pushApprovalPending, false, w.detail);
  assert.deepEqual(w.pushTargets.map(row => row.commit), [head]);
  await answerMain(f, "plan", "complete", { summary: "완료" });
  w = await f.live();
  assert.notEqual(w.status, "completed");
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.status, "needs_input");
});

test("fix 4: a second result in a row without targets stops for the user; another decision and a resume reset the count", async t => {
  const { f } = await started(t, { count: 2 });
  await answerMain(f, "plan", "result", { summary: "1" });
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE));
  let sends = f.sent.length;
  await answerMain(f, "plan", "result", { summary: "2" });
  let w = await f.live();
  assert.equal(f.sent.length, sends, "no second nudge");
  assert.equal(w.status, "needs_input");
  assert.equal(w.asker, null);
  assert.ok(w.detail.startsWith(RESULT_STOP), w.detail);
  await f.engine.control(f.id, "resume");
  await f.settle();
  sends = f.sent.length;
  await answerMain(f, "plan", "result", { summary: "3" });
  assert.equal(f.sent.length, sends + 1);
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE), "the resume reset the count");
  await answerMain(f, "plan", "continue", { next: "이어서" });
  sends = f.sent.length;
  await answerMain(f, "plan", "result", { summary: "4" });
  w = await f.live();
  assert.equal(f.sent.length, sends + 1);
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE), "the continue reset the count");
  assert.equal(w.status, "active");
});

test("fix 5: thirteen and sixty branches start; sixty-one is a plan error the planner is asked once to correct", async t => {
  assert.equal(parseDecision(block("plan", { branches: branches(61) })).branches.length, 61, "the parser never refuses a count");
  for (const count of [13, 60]) {
    const { f } = await started(t, { count });
    const { plan, choices } = (await f.live()).subagents;
    assert.equal(plan.branches.length, count);
    for (const { id } of plan.branches) assert.deepEqual(choices[id], { model: "builder", thinking: "high" }, id);
  }
  const { f } = await prepared(t);
  await begin(f);
  await answerMain(f, "plan", "plan", { branches: branches(61) });
  let w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.pending?.role, "plan");
  assert.match(w.pending.prompt, /병렬개발 갈래 계획 오류/);
  assert.doesNotMatch(w.pending.prompt, /필드 오류/);
  await answerMain(f, "plan", "plan", { branches: branches(61) });
  w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /병렬개발 갈래 계획 오류/);
});

test("fix 6: the catalog warning written while the start is prepared stays with the start and its scope comparison", async t => {
  const { f } = await prepared(t);
  await begin(f);
  const models = f.port.models;
  let broken = false;
  f.port.models = async (...args) => { if (broken) throw new Error("catalog down"); return models(...args); };
  const check = f.engine.checkedSubagentChoices.bind(f.engine);
  f.engine.checkedSubagentChoices = async (...args) => {
    broken = true;
    try { return await check(...args); } finally { broken = false; }
  };
  await answerMain(f, "plan", "plan", { branches: branches(2) });
  let w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.match(w.scopeWarning ?? "", /^범위 경고: 갈래 B0, B1의 모델·추론을 카탈로그에서 확인하지 못해/);
  assert.equal((await f.engine.list()).workflows[0].scopeWarning, w.scopeWarning);
  const head = await commit(f, { "B0.txt": "B0", "X.txt": "outside" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  w = await f.live();
  assert.match(w.scopeWarning, /^범위 경고: 갈래 B0, B1의 모델·추론/);
  assert.match(w.scopeWarning, /X\.txt/);
  assert.equal(w.pushApprovalPending, true);
});

// Re-review fixes: a start waiting for the folder is never lost, and a report never closes or loops silently.
const UNPUSHED_ASK = "커밋이 있는데 푸시 대상이 없습니다. 푸시할 것이면 status input 상태 블록에 pushTargets를 넣어 보고하고, " +
  "푸시하지 않을 것이면 본문에 '작업상태: 푸시 불필요'와 사유를 적어 complete로 끝내세요.";
/** A's start instruction queued behind B's running start in the same folder. */
async function queuedStart(t) {
  const x = await prepared(t);
  const { f } = x;
  f.agents.set("B", { ...f.agents.get("A"), id: "B", workspaceId: "ws-b", status: "idle" });
  const other = await f.engine.enroll(f.agents.get("B"), f.config, {}, "federated", true, 12, "두 번째 요청");
  await begin(f);
  await begin(f, { id: other });
  await answer(f, other, "plan", { branches: branches(2, "E") });
  await answer(f, f.id, "plan", { branches: branches(2) });
  const a = await byId(f, f.id);
  assert.equal(a.pending.stage, "queued", "B holds the folder");
  assert.equal(a.subagents.evidence.baseline, undefined, "no baseline before the start goes out");
  /** B waits for its user: the folder is free and the next tick sends what A has queued. */
  const free = async () => {
    await answer(f, other, "input", { summary: "질문", next: "확인해 주세요" });
    await f.engine.tick();
    await f.settle();
  };
  return { ...x, other, free };
}
/** The start went to A with its sub-agent model and Write/Edit rule, and recorded the Git baseline of that moment. */
async function startWentOut(f, text = "구현 지시") {
  const starts = f.sent.filter(row => row.id === "A" && row.prompt.includes(START));
  assert.equal(starts.length, 1, "exactly one start instruction to A");
  assert.ok(starts[0].prompt.includes("하위 에이전트 모델·추론(모든 갈래 공통, 사용자가 시작 화면에서 고름): builder"), starts[0].prompt);
  assert.ok(starts[0].prompt.includes("Write/Edit"), "the Write/Edit rule rides with the start");
  assert.ok(starts[0].prompt.includes(text), starts[0].prompt);
  const a = await f.live();
  assert.equal(a.pending.stage, "sent", a.detail);
  assert.equal(a.subagents.evidence.baseline?.head, git(f, "rev-parse", "HEAD"), "the start's Git baseline");
  assert.match(a.detail, /병렬개발 구현을 시작했습니다/);
  // The scope is compared with that baseline, never "could not be checked".
  const head = await commit(f, { "B0.txt": "B0", "X.txt": "outside" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  const w = await f.live();
  assert.notEqual(w.scopeWarning, SCOPE_UNKNOWN);
  assert.match(w.scopeWarning ?? "", /X\.txt/);
  assert.equal(w.pushApprovalPending, true);
}

test("re-review 1: continue while the start waits for the folder keeps it; it goes out once the folder is free", async t => {
  const { f, free } = await queuedStart(t);
  await answer(f, f.id, "continue", { next: "자기 왕복 메시지" });
  let a = await f.live();
  noMismatch(a);
  assert.equal(a.pending?.stage, "queued", a.detail);
  assert.equal(a.pending.instruction, true);
  assert.ok(a.pending.prompt.includes(START), "the queued message is still the start");
  assert.ok(!f.sent.some(row => row.id === "A" && row.prompt.includes("자기 왕복 메시지")), "the round trip did not replace it");
  await free();
  await startWentOut(f);
});

test("re-review 1: a question while the start waits for the folder holds it; the start goes out after the answer", async t => {
  const { f, free } = await queuedStart(t);
  await answer(f, f.id, "input", { summary: "질문", next: "범위를 확인해 주세요" });
  let a = await f.live();
  assert.equal(a.status, "needs_input");
  assert.equal(a.held?.instruction, true);
  await free();
  assert.ok(!f.sent.some(row => row.id === "A" && row.prompt.includes(START)), "held while the user answers");
  // The user answers in the conversation and it carries on: the held start goes out, not the conversation's own next.
  await answer(f, f.id, "continue", { next: "답을 반영해 이어서" });
  a = await f.live();
  assert.equal(a.held, null);
  await startWentOut(f);
});

test("re-review 1: a question answered through resume with a message also lets the held start out", async t => {
  const { f, free } = await queuedStart(t);
  await answer(f, f.id, "input", { summary: "질문", next: "범위를 확인해 주세요" });
  await free();
  await f.engine.control(f.id, "resume", "그 범위로 진행하세요");
  await f.settle();
  // The answer goes to the conversation first; its continue then releases the start.
  assert.ok(f.sent.at(-1).prompt.includes("그 범위로 진행하세요"));
  await answerMain(f, "plan", "continue", { next: "답을 반영" });
  await startWentOut(f);
});

test("re-review 1: an early result while the start waits keeps it; a new plan replaces it with its own start only", async t => {
  const { f, free } = await queuedStart(t);
  await answer(f, f.id, "result", { summary: "벌써 결과" });
  let a = await f.live();
  noMismatch(a);
  assert.equal(a.status, "active", a.detail);
  assert.equal(a.pending?.instruction, true);
  assert.ok(!f.sent.some(row => row.id === "A" && row.prompt.includes(SELF_RESULT_NUDGE)), "no nudge before the start");
  await answer(f, f.id, "plan", { branches: branches(3, "C"), next: "작업 ID: fixture\n대기 중 새 계획" });
  a = await f.live();
  assert.equal(a.pending?.stage, "queued");
  assert.equal(a.subagents.plan.branches[0].id, "C0");
  await free();
  await startWentOut(f, "대기 중 새 계획");
  assert.ok(!f.sent.some(row => row.id === "A" && row.prompt.includes(START) && !row.prompt.includes("대기 중 새 계획")),
    "the replaced plan's start never went out");
});

test("re-review 2: a complete without targets after a commit asks once, then completes with a warning", async t => {
  const { f } = await started(t, { count: 2 });
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "complete", { summary: "완료" });
  let w = await f.live();
  assert.notEqual(w.status, "completed", w.detail);
  assert.equal(w.status, "active");
  assert.equal(f.sent.at(-1).id, "A");
  assert.ok(f.sent.at(-1).prompt.includes(UNPUSHED_ASK), f.sent.at(-1).prompt);
  const sends = f.sent.length;
  await answerMain(f, "plan", "complete", { summary: "완료" });
  w = await f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.equal(f.sent.length, sends, "asked only once");
  assert.ok(w.detail.startsWith("병렬개발 작업을 완료했습니다."), w.detail);
  assert.ok(w.detail.includes(`푸시되지 않은 커밋이 있습니다(시작 기준 `) && w.detail.includes(head.slice(0, 12)), w.detail);

  // Saying there is nothing to push ends it at once, and without commits there is nothing to ask.
  const g = await started(t, { count: 2 });
  await commit(g.f, { "B0.txt": "B0" });
  await reply(g.f, `푸시하지 않습니다: 로컬 실험.\n작업상태: 푸시 불필요\n${block("complete", { summary: "완료" })}`);
  w = await g.f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.doesNotMatch(w.detail, /푸시되지 않은 커밋/);
  const h = await started(t, { count: 2 });
  await answerMain(h.f, "plan", "complete", { summary: "변경 없음" });
  w = await h.f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.equal(w.detail, "병렬개발 작업을 완료했습니다.", "the screen no longer shows the last step");
});

test("re-review 3: a second result whose targets were refused shows the refusal, not 'no targets'", async t => {
  const { f } = await started(t, { count: 2 });
  const invalid = `결과입니다.\n푸시대상: [잘못된 형식]\n${block("result", { summary: "결과" })}`;
  await reply(f, invalid);
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE));
  await reply(f, invalid);
  const w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.ok(!w.detail.startsWith(RESULT_STOP), w.detail);
  assert.match(w.detail, /푸시 대상을 받지 못했습니다: 푸시대상 형식이 올바르지 않습니다/);
});

test("re-review 4: target corrections stop after two in a row even when the reason changes each time", async t => {
  const { f } = await started(t, { count: 2 });
  const sends = f.sent.length;
  const target = { repository: f.dir, remote: "origin", branch: "main", commit: "0".repeat(40) };
  const reports = [
    `완료.\n푸시대상: [잘못된 형식]\n${block("complete", { summary: "완료" })}`,
    block("complete", { summary: "완료", pushTargets: [target, { ...target, commit: "1".repeat(40) }] }),
    block("complete", { summary: "완료", pushTargets: [{ ...target, repository: path.join(f.dir, "missing-repository") }] }),
  ];
  const reasons = [];
  for (const report of reports) {
    await reply(f, report);
    reasons.push((await f.live()).artifactNotice);
  }
  assert.equal(new Set(reasons).size, 3, `three different reasons: ${reasons.join(" | ")}`);
  const w = await f.live();
  assert.equal(f.sent.length, sends + 2, "two corrections, no third");
  assert.equal(w.status, "needs_input");
  assert.notEqual(w.status, "completed");
  assert.match(w.detail, /푸시 대상을 받지 못했습니다/);
  // A manual resume grants the corrections again.
  await f.engine.control(f.id, "resume");
  await f.settle();
  await reply(f, reports[0]);
  assert.equal((await f.live()).status, "active", "a correction again after the resume");
});

test("re-review 5: a confirmed contract 12 catalog check clears the earlier error and its catalog warning", async t => {
  const { f } = await started(t, { count: 2 });
  const w = await f.live();
  assert.equal(w.selection.stage, "ready");
  const warning = "범위 경고: 시작 화면에서 고른 구현 모델·추론을 카탈로그에서 확인하지 못해 그대로 진행합니다(claude/builder · 추론 high). catalog down";
  w.selection.error = "모델 카탈로그를 읽을 수 없습니다.";
  w.catalogWarning = warning;
  w.scopeWarning = `${warning}\n범위 경고: X.txt`;
  assert.equal(await f.engine.executorChoice.selectionReady(w), true);
  assert.equal(w.selection.error, "");
  assert.equal(w.catalogWarning, undefined);
  assert.equal(w.scopeWarning, "범위 경고: X.txt", "the comparison's part stays");
});
