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

test("P6/(f) complete with targets waits for approval; complete without a verdict is asked once and then completes with a warning", async t => {
  const { f } = await started(t, { count: 2 });
  const head = await commit(f, { "B0.txt": "B0" });
  await answerMain(f, "plan", "complete", { summary: "완료", pushTargets: [{ repository: f.dir, remote: "origin", branch: "main", commit: head }] });
  let w = await f.live();
  assert.notEqual(w.status, "completed");
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, true);

  const g = await started(t, { count: 2 });
  await answerMain(g.f, "plan", "complete", { summary: "완료" });
  w = await g.f.live();
  assert.equal(w.status, "active");
  assert.equal(w.completeRepairs, 1);
  assert.equal(g.f.sent.at(-1).id, "A");
  await answerMain(g.f, "plan", "complete", { summary: "완료" });
  w = await g.f.live();
  assert.equal(w.status, "completed", w.detail);
  assert.ok(w.verdictIssue, "the missing verdict stays as a warning");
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
