// Contract 12 end to end (design-stage2 B-3, C-1~C-4, E): every flow starts from the real beginDevelopment submission
// the start screen sends and runs on the fake port up to the push approval. Nothing below writes the task record by
// hand; the only user inputs are the submission and the push approval (prepare + execute of the shown targets).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { WorkflowEngine } from "../server/engine.ts";
import { createRepoProbe } from "../server/git.ts";
import { turnEvidence } from "../server/push-evidence.ts";
import { CROSS_PLAN, PARALLEL_PLAN, SELF_RESULT_NUDGE, SOLO_START } from "../server/start-instructions.ts";
import { workflowViewSchema } from "../shared/contracts.ts";
import { block, fixture, flush } from "./brainstorm-fixture.mjs";
import { answerMain, received } from "./follow-up-fixture.mjs";

const START = "[병렬개발 · 시작 지시]";
/** 교차개발's implementer gets the assignment under its build's name; '병렬개발' names the one-conversation method. */
const ASSIGNMENT = "[병렬모델구현 · 하위 에이전트 배정]";
const CROSS_WARNING = "병렬모델구현 대조 경고";
const scope = "계약12 통합 범위";
const claude = { provider: "claude", model: "builder", thinking: "high" };
const codex = { provider: "codex", model: "builder", thinking: "high" };
const choiceOf = (extra = {}) => ({ version: 12, method: "solo", build: null, model: null, review: null, placement: "wait",
  scope, requestId: "flow-1", ...extra });
const SOLO = choiceOf();
const PARALLEL = choiceOf({ method: "parallel", model: claude });
const PARALLEL_REVIEW = choiceOf({ method: "parallel", model: claude, review: codex });
const CROSS_SINGLE = choiceOf({ method: "cross", build: "single", model: codex });
const CROSS_PARALLEL = choiceOf({ method: "cross", build: "parallel", model: codex });
const branches = (n, prefix = "B") => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}${i}`, title: `갈래 ${i}`, files: [`${prefix}${i}.txt`], dependsOn: [], difficulty: "보통" }));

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
const targetOf = (f, commitHash) => ({ repository: f.dir, remote: "origin", branch: "main", commit: commitHash });

/** The managed push runner without a remote: prepare shows the targets, execute reports them pushed. */
function fakeRunner() {
  const records = new Map();
  const runner = {
    executed: 0,
    prepare: async (workflowId, epoch, targets) => {
      const record = { id: `request-${records.size + 1}`, workflowId, epoch, state: "prepared", createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z", approvedAt: null, error: "",
        targets: targets.map(target => ({ ...target, remoteUrl: "https://example.invalid/repo.git", exitCode: null, verified: null,
          startedAt: null, finishedAt: null, error: "" })) };
      records.set(record.id, record);
      return structuredClone(record);
    },
    read: async id => structuredClone(records.get(id)),
    history: async id => [...records.values()].filter(r => r.workflowId === id).map(r => structuredClone(r)),
    execute: async id => {
      const record = records.get(id);
      if (record.state !== "prepared") return structuredClone(record);
      runner.executed++;
      record.state = "pushed";
      record.approvedAt = record.updatedAt;
      for (const target of record.targets) { target.exitCode = 0; target.verified = true; }
      return structuredClone(record);
    },
    recheck: async id => structuredClone(records.get(id)),
  };
  return runner;
}

/**
 * A contract 12 task in a Git folder. The engine records its timeline cards, every provider child record call throws
 * (contract 12 tracks no sub-agent), and every user RPC this file makes goes through `user` so it can be counted.
 */
async function prepared(t) {
  const posts = [];
  const runner = fakeRunner();
  class Engine extends WorkflowEngine {
    constructor(file, port, notify, probe, now) {
      port.ensureWaitCard = async (agentId, card) => {
        if (!posts.some(post => post.agentId === agentId && post.id === card.id)) posts.push(structuredClone({ agentId, ...card }));
        return true;
      };
      super(file, port, notify, probe, now, runner);
    }
  }
  const f = await fixture(t, { mode: "undecided", contract: 12, probe: createRepoProbe(), Engine });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!*.txt\n!*.md\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const tracked = [];
  for (const name of ["observeDelegatedChildren", "currentDelegationAvailable", "delegatedWritersSettled"])
    f.port[name] = async () => { tracked.push(name); throw new Error(`${name} must not be called`); };
  f.port.reviewerModes = async provider => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
  const calls = [];
  const user = {
    begin: async choice => { calls.push("beginDevelopment"); const reply = await f.engine.beginDevelopment(f.id, choice); await f.settle(); return reply; },
    /** The approval card's one decision: the shown targets are prepared, then executed with the explicit approval. */
    approve: async () => {
      calls.push("pushApproval");
      const request = await f.engine.prepareManagedPush(f.id);
      return f.engine.executeManagedPush(f.id, request.id, true);
    },
  };
  return { f, runner, tracked, calls, user, cards: () => posts.filter(post => post.kind === "push-approval") };
}
const settled = async f => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};
/** Ends the solo conversation's turn with free text (단독개발 reads no state block for its flow). */
async function soloTurn(f, text) {
  const w = await f.live();
  f.agents.get("A").status = "idle";
  const key = `solo-${f.sent.length}-${Math.random()}`, messageId = w.pending?.id;
  f.histories.set("A", { text, key, failed: null, messageIds: messageId ? [messageId] : [] });
  await f.engine.ended("A", key, text, null, "", false, "", false, messageId ? [messageId] : []);
  await settled(f);
}
const view = async f => workflowViewSchema.parse((await f.engine.list()).workflows.find(row => row.id === f.id));
/** The task waits for the user's push approval of exactly these targets, with one card in the reporting conversation. */
async function awaitingApproval(x, commitHash, agentId = "A") {
  const { f } = x;
  await settled(f);
  const w = await f.live();
  assert.equal(w.pushApprovalPending, true, w.detail);
  assert.deepEqual(w.pushTargets.map(row => row.commit), [commitHash], w.artifactNotice);
  assert.notEqual(w.progress, "pushed");
  assert.equal(x.cards().length, 1, "one push approval card");
  assert.equal(x.cards()[0].agentId, agentId);
  return w;
}
async function approved(x) {
  const { f, runner } = x;
  const result = await x.user.approve();
  assert.equal(result.state, "pushed");
  assert.equal(runner.executed, 1);
  const w = await f.live();
  assert.equal(w.progress, "pushed", w.detail);
  assert.equal(w.managedPush.state, "pushed");
  return w;
}

/** 병렬개발: submission → plan instruction → plan → (review) → start instruction to the same conversation. */
async function parallelStarted(t, { count = 3, review = false } = {}) {
  const x = await prepared(t);
  const { f } = x;
  const reply = await x.user.begin(review ? PARALLEL_REVIEW : PARALLEL);
  assert.equal(reply.ok, true, reply.detail);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].prompt.includes(PARALLEL_PLAN(scope)), f.sent[0].prompt);
  await answerMain(f, "plan", "plan", { branches: branches(count) });
  return x;
}
function noChildTracking(w, x) {
  assert.equal(w.execute, null);
  assert.equal(w.delegatedExecution, undefined);
  assert.deepEqual(x.f.created.filter(row => row.role === "execute"), [], "no implementation conversation");
  assert.deepEqual(x.tracked, []);
}

test("(a) 단독개발: submission, one start message, a state block report, approval and the push", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(SOLO)).ok, true);
  assert.equal(f.sent.length, 1, "one start instruction");
  assert.equal(f.sent[0].id, "A");
  assert.equal(f.sent[0].prompt, SOLO_START(scope), "sent as is, without the host header");
  let w = await f.live();
  assert.equal(w.mode, "general");
  assert.match(w.detail, /단독개발을 시작했습니다/);
  const head = await commit(f, { "solo.txt": "solo" });
  await soloTurn(f, "구현과 자체 점검을 마쳤습니다.\n" + block("input", { summary: "완료", next: "푸시 승인을 기다립니다.", pushTargets: [targetOf(f, head)] }));
  w = await awaitingApproval(x, head);
  assert.equal(f.sent.length, 1, "the host sends nothing more");
  assert.equal((await view(f)).scopeWarning, undefined);
  await approved(x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"]);
  assert.deepEqual(f.created, []);
});

test("(a) 단독개발: a '푸시대상:' line in prose opens the same approval", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(SOLO)).ok, true);
  const head = await commit(f, { "solo.txt": "solo" });
  // SOLO_START asks for the line and a wait for the screen approval; the wording opens the wait (pushPending).
  await soloTurn(f, `구현을 마쳤습니다.\n푸시대상: ${JSON.stringify([targetOf(f, head)])}\n푸시 승인을 기다립니다.`);
  const w = await awaitingApproval(x, head);
  assert.equal(w.progress, "done");
  assert.equal(f.sent.length, 1);
  await approved(x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"]);
});

test("(b)(g) 병렬개발 without review: one start instruction in the same conversation, restarts, approval with two user inputs", async t => {
  const x = await parallelStarted(t, { count: 3 });
  const { f } = x;
  let w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(w.status, "active", w.detail);
  assert.equal(f.sent.length, 2, "plan instruction and start instruction only");
  assert.equal(f.sent[1].id, "A");
  assert.ok(f.sent[1].prompt.includes(START));
  assert.ok(f.sent[1].prompt.includes("상태 블록 next는 이 대화 자신의 다음 행동입니다"));
  noChildTracking(w, x);
  assert.equal(w.subagents.plan.branches.length, 3);
  assert.ok(w.subagents.evidence.baseline, "the Git baseline of the start instruction");
  const disk = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(disk.childWriteDeliveries, undefined);

  // (g) right after the start instruction.
  const pending = w.pending.id;
  await f.restart();
  await f.engine.tick();
  await f.settle();
  w = await f.live();
  assert.equal(w.pending?.id, pending);
  assert.equal(f.sent.length, 2, "the sent start is not sent again");

  const head = await commit(f, { "B0.txt": "0", "B1.txt": "1", "B2.txt": "2" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", next: "푸시 승인을 기다립니다.", pushTargets: [targetOf(f, head)],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" } });
  w = await awaitingApproval(x, head);
  assert.equal(w.status, "needs_input");
  assert.equal(w.scopeWarning, undefined);
  assert.equal(f.sent.length, 2);

  // (g) while the approval waits.
  await f.restart();
  await f.engine.tick();
  await f.settle();
  w = await f.live();
  assert.equal(w.pushApprovalPending, true);
  assert.equal(f.sent.length, 2);
  await approved(x);
  noChildTracking(await f.live(), x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"], "the submission and the push approval are the only user inputs");
  assert.deepEqual(f.pickers, []);
  assert.deepEqual(f.modeCards, []);
});

test("(c) 병렬개발 with review: blocked once, revised, approved, then the same ending", async t => {
  const x = await parallelStarted(t, { count: 2, review: true });
  const { f } = x;
  let w = await f.live();
  assert.equal(w.pending.role, "reviewer");
  assert.deepEqual(f.created.map(row => row.role), ["reviewer"]);
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "BLOCKED",
    findings: [{ id: "F1", severity: "차단", text: "수락 시험 누락", evidence: "design.md" }] } });
  w = await f.live();
  assert.equal(w.pending.role, "plan");
  assert.equal(w.planReview.stage, "revising");
  await answerMain(f, "plan", "plan", { branches: branches(3), summary: "보완 계획" });
  w = await f.live();
  assert.equal(w.pending.role, "reviewer");
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(f.sent.at(-1).id, "A");
  assert.ok(f.sent.at(-1).prompt.includes(START));
  noChildTracking(w, x);
  const head = await commit(f, { "B0.txt": "0", "B1.txt": "1", "B2.txt": "2" });
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [targetOf(f, head)] });
  await awaitingApproval(x, head);
  await approved(x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"]);
});

test("(d) 병렬개발: out-of-plan commits and shell edits become a scope warning on the view and still reach the card", async t => {
  const x = await parallelStarted(t, { count: 2 });
  const { f } = x;
  const head = await commit(f, { "B0.txt": "0", "B1.txt": "1", "X.txt": "outside" });
  // A sub-agent's shell edit leaves only the file: no provider record names it.
  await writeFile(path.join(f.dir, "Y.txt"), "shell edit");
  await answerMain(f, "plan", "input", { summary: "구현 완료", pushTargets: [targetOf(f, head)] });
  const w = await awaitingApproval(x, head);
  assert.equal(w.status, "needs_input");
  assert.ok(w.scopeWarning.startsWith("범위 경고: "), w.scopeWarning);
  assert.ok(!w.scopeWarning.startsWith("범위 경고: 범위 경고"), "the prefix appears once");
  assert.match(w.scopeWarning, /X\.txt/);
  assert.match(w.scopeWarning, /Y\.txt/);
  assert.doesNotMatch(w.scopeWarning, /B0\.txt/);
  const row = await view(f);
  assert.equal(row.scopeWarning, w.scopeWarning);
  assert.equal(f.sent.length, 2, "no host message for the warning");
  noChildTracking(w, x);
});

test("(e) 교차개발 · 단일모델구현: plan, the chosen implementer, result, final review and the approval card", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(CROSS_SINGLE)).ok, true);
  assert.ok(f.sent[0].prompt.includes(CROSS_PLAN("single", scope)));
  await answerMain(f, "plan", "plan");
  let w = await f.live();
  assert.ok(w.execute, w.detail);
  assert.deepEqual(f.created.map(row => row.role), ["execute"]);
  assert.equal(w.execute.config.provider, "codex/builder");
  assert.equal(w.execute.config.thinkingOptionId, "high");
  assert.equal(w.delegatedExecution, undefined);
  const instruction = received(f, w.execute.id);
  assert.equal(instruction.length, 1);
  assert.ok(instruction[0].prompt.includes("진행 방식: 교차개발 · 단일모델구현"), instruction[0].prompt);
  assert.ok(!instruction[0].prompt.includes(ASSIGNMENT));
  assert.ok(!instruction[0].prompt.includes("하위 에이전트 배정]"));
  const head = await commit(f, { "impl.txt": "impl" });
  await answerMain(f, "execute", "result", { summary: "구현 완료" });
  w = await f.live();
  assert.equal(w.pending?.role, "plan");
  assert.equal(w.pending.phase, "review");
  await writeFile(path.join(f.dir, "verdict.md"), "완료\n");
  await answerMain(f, "plan", "complete", { summary: "완료", pushTargets: [targetOf(f, head)],
    verdict: { path: "verdict.md", judgement: "완료", condition: "교차 모델" } });
  w = await awaitingApproval(x, head);
  await approved(x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"]);
  assert.deepEqual(x.tracked, []);
});

test("(f)(g) 교차개발 · 병렬모델구현: eight branches, the advisory assignment, a mismatching report goes to review with a warning", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(CROSS_PARALLEL)).ok, true);
  await answerMain(f, "plan", "plan", { branches: branches(8) });
  let w = await f.live();
  const executor = w.execute.id;
  assert.equal(w.subagents.plan.branches.length, 8);
  for (const branch of w.subagents.plan.branches) assert.deepEqual(w.subagents.choices[branch.id], { model: "builder", thinking: "high" });
  const instruction = received(f, executor)[0].prompt;
  assert.ok(instruction.includes("진행 방식: 교차개발 · 병렬모델구현"), instruction);
  assert.ok(instruction.includes(ASSIGNMENT));
  assert.ok(instruction.includes("모든 갈래는 구현 담당 자신과 같은 모델·추론을 쓴다."));

  // (g) during the implementation.
  await f.restart();
  w = await f.live();
  assert.equal(w.pending?.role, "execute");

  const head = await commit(f, { "B0.txt": "0", "README.md": "outside" });
  await answerMain(f, "execute", "result", { subagentRuns: [{ branch: "B0", provider: "codex", model: "other", effort: "high", files: ["B0.txt"] }] });
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.pending?.role, "plan");
  assert.equal(w.pending.phase, "review");
  assert.equal(received(f, executor).length, 1, "nothing went back to the implementer");
  assert.ok(w.pending.prompt.includes(CROSS_WARNING));
  assert.ok(w.scopeWarning.startsWith("범위 경고: "));
  assert.match(w.scopeWarning, /README\.md/);
  assert.equal((await view(f)).scopeWarning, w.scopeWarning);

  await writeFile(path.join(f.dir, "verdict.md"), "완료\n");
  await answerMain(f, "plan", "complete", { summary: "경고 확인 후 완료", pushTargets: [targetOf(f, head)],
    verdict: { path: "verdict.md", judgement: "완료", condition: "교차 모델" } });
  await awaitingApproval(x, head);
  await approved(x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"]);
  assert.deepEqual(x.tracked, []);
});

test("(h) abandon succeeds at every unfinished contract 12 stage", async t => {
  const stages = {
    undecided: async () => {},
    soloRunning: async x => { await x.user.begin(SOLO); },
    parallelPlanning: async x => { await x.user.begin(PARALLEL); },
    parallelReviewing: async x => { await x.user.begin(PARALLEL_REVIEW); await answerMain(x.f, "plan", "plan", { branches: branches(2) }); },
    parallelRunning: async x => { await x.user.begin(PARALLEL); await answerMain(x.f, "plan", "plan", { branches: branches(2) }); },
    parallelAwaitingApproval: async x => {
      await x.user.begin(PARALLEL);
      await answerMain(x.f, "plan", "plan", { branches: branches(2) });
      const head = await commit(x.f, { "B0.txt": "0" });
      await answerMain(x.f, "plan", "input", { summary: "완료", pushTargets: [targetOf(x.f, head)] });
      assert.equal((await x.f.live()).pushApprovalPending, true);
    },
    crossImplementing: async x => { await x.user.begin(CROSS_PARALLEL); await answerMain(x.f, "plan", "plan", { branches: branches(2) }); },
    crossReviewing: async x => {
      await x.user.begin(CROSS_SINGLE);
      await answerMain(x.f, "plan", "plan");
      await answerMain(x.f, "execute", "result", { summary: "구현" });
      assert.equal((await x.f.live()).pending?.phase, "review");
    },
    // The planner completed and the push approval still waits: the task is finished but not over (fix 9).
    crossCompletedAwaitingApproval: async x => {
      await x.user.begin(CROSS_SINGLE);
      await answerMain(x.f, "plan", "plan");
      const head = await commit(x.f, { "impl.txt": "impl" });
      await answerMain(x.f, "execute", "result", { summary: "구현" });
      await writeFile(path.join(x.f.dir, "verdict.md"), "완료\n");
      await answerMain(x.f, "plan", "complete", { summary: "완료", pushTargets: [targetOf(x.f, head)],
        verdict: { path: "verdict.md", judgement: "완료", condition: "교차 모델" } });
      const w = await x.f.live();
      assert.equal(w.status, "completed", w.detail);
      assert.equal(w.pushApprovalPending, true);
      assert.equal((await view(x.f)).pushApprovalPending, true);
    },
  };
  for (const [name, reach] of Object.entries(stages)) {
    const x = await prepared(t);
    await reach(x);
    const reply = await x.f.engine.control(x.f.id, "abandon");
    assert.equal(reply.ok, true, `${name}: ${reply.detail}`);
    assert.equal((await x.f.engine.db()).workflows.some(w => w.id === x.f.id), false, name);
  }
});

test("(i) the view of an undecided contract 12 row carries every field the start screen reads", async t => {
  const x = await prepared(t);
  const { f } = x;
  let row = await view(f);
  assert.equal(row.contract, 12);
  assert.equal(row.startChoice, null);
  assert.equal(row.mode, "undecided");
  assert.equal(row.status, "active");
  assert.ok(Object.hasOwn(row, "startScope"));
  // The parallel box names the planner's product; an empty plannerAgent would leave it at "이 대화의 제품을 확인하는 중…".
  assert.equal(row.plannerAgent?.provider, "claude");
  assert.ok(row.planReview?.stage, "planReview.stage");
  assert.ok(Object.hasOwn(row, "heldApproval"));
  assert.ok(row.reviewSelection, "reviewSelection");
  assert.equal(row.scopeWarning, undefined);

  // With review on, the held plan and review stage the start summary reads.
  assert.equal((await x.user.begin(PARALLEL_REVIEW)).ok, true);
  row = await view(f);
  assert.equal(row.startChoice.method, "parallel");
  assert.equal(row.startScope, scope);
  assert.equal(row.plannerAgent?.provider, "claude");
  await answerMain(f, "plan", "plan", { branches: branches(2) });
  row = await view(f);
  assert.equal(row.planReview.stage, "reviewing");
  assert.equal(typeof row.heldApproval?.id, "number");
  assert.equal(row.reviewSelection.enabled, true);
});

test("(b) 병렬개발: a result without targets is nudged once in the same conversation, never a stop", async t => {
  const x = await parallelStarted(t, { count: 2 });
  const { f } = x;
  await answerMain(f, "plan", "result", { summary: "하위 에이전트 완료" });
  const w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(f.sent.at(-1).id, "A");
  assert.ok(f.sent.at(-1).prompt.includes(SELF_RESULT_NUDGE));
  noChildTracking(w, x);
});

test("fix 10: 단독개발's last response with a valid '푸시대상:' line opens the approval whatever its wording", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(SOLO)).ok, true);
  const head = await commit(f, { "solo.txt": "solo" });
  await soloTurn(f, `구현과 자체 점검을 마쳤습니다.\n푸시대상: ${JSON.stringify([targetOf(f, head)])}`);
  const w = await awaitingApproval(x, head);
  assert.equal(w.progress, "done");
  assert.equal(f.sent.length, 1, "the host sends nothing more");
  await approved(x);
  assert.deepEqual(x.calls, ["beginDevelopment", "pushApproval"]);
});

test("fix 10: a file change after that response in the same turn keeps the targets without opening the approval", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(SOLO)).ok, true);
  const head = await commit(f, { "solo.txt": "solo" });
  const text = `구현을 마쳤습니다.\n푸시대상: ${JSON.stringify([targetOf(f, head)])}`;
  f.agents.get("A").status = "idle";
  const evidence = { report: text, changed: true, pushes: [], changedAfterReport: true };
  f.histories.set("A", { text, key: "solo-late-edit", failed: null, messageIds: [], evidence });
  await f.engine.ended("A", "solo-late-edit", text, null, "", false, "", false, [], evidence);
  await settled(f);
  const w = await f.live();
  assert.equal(w.pushApprovalPending, false);
  assert.deepEqual(x.cards(), []);
  // The evidence reader marks exactly that order.
  const edit = { type: "tool_call", callId: "e", name: "edit", status: "completed", error: null, detail: { type: "edit" } };
  const said = { type: "assistant_message", text };
  assert.equal(turnEvidence([edit, said]).changedAfterReport, undefined);
  assert.equal(turnEvidence([said, edit]).changedAfterReport, true);
});

test("fix 3: 단독개발 push targets the host could not take are said on the screen with the reason", async t => {
  const x = await prepared(t);
  const { f } = x;
  assert.equal((await x.user.begin(SOLO)).ok, true);
  await soloTurn(f, "구현을 마쳤습니다.\n푸시대상: [잘못된 형식]");
  const w = await f.live();
  assert.equal(w.invalidTargets, true);
  assert.equal(w.pushApprovalPending, false);
  // The screen tells the user what to have the conversation do; nothing is addressed to a model that never reads it.
  assert.equal(w.detail, "푸시 대상을 받지 못했습니다: 푸시대상 형식이 올바르지 않습니다. 대화에서 푸시 대상을 고쳐 다시 보고하게 하세요.");
  assert.equal(f.sent.length, 1, "단독개발 gets no host message");
});
