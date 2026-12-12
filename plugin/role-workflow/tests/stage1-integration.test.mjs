// dev-structure-v2 stage 1: the joints between abandon (REQ-DS1-01), push targets at any stage (REQ-DS1-02),
// fresh corrections on a manual resume (REQ-DS1-03) and the per-task isolation of a mismatched child write entry.
// Each test drives two of those changes together through the engine; fixtures follow the per-change tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkflowEngine } from "../server/engine.ts";
import { createRepoProbe } from "../server/git.ts";
import { pushReviewKey } from "../server/push-review.ts";
import { block, fixture, flush } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

const worker = { provider: "claude", model: "builder", thinking: "high" };
const UNVERIFIED = "자식 쓰기 보호 기록을 확인할 수 없습니다. '작업 그만두기'로 보호를 해제할 수 있습니다.";
const NEUTRAL = "변경을 정리했습니다. 다음 지시를 기다립니다.";
const REPLY = "role-workflow-push-reply:";
const replies = f => f.sent.filter(row => row.messageId?.startsWith(REPLY));
const stored = async f => JSON.parse(await readFile(f.file, "utf8"));
const row = async (f, id = f.id) => (await f.engine.db()).workflows.find(w => w.id === id);

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
async function silenced(t) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  t.after(() => { console.error = original; });
  return lines;
}
/** A conversation timeline that records the cards the engine posts, once per id (as in push-anytime.test.mjs). */
function cards() {
  const posts = [];
  const ensureWaitCard = async (agentId, card) => {
    if (!posts.some(post => post.agentId === agentId && post.id === card.id)) posts.push(structuredClone({ agentId, ...card }));
    return true;
  };
  class Engine extends WorkflowEngine {
    constructor(file, port, ...rest) { port.ensureWaitCard = ensureWaitCard; super(file, port, ...rest); }
  }
  return { posts, Engine, push: () => posts.filter(post => post.kind === "push-approval") };
}
const settled = async f => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};
/** The managed push runner without a remote. */
function fakeRunner() {
  const records = new Map();
  const runner = {
    executed: 0,
    prepare: async (workflowId, epoch, targets) => {
      const record = { id: `request-${records.size + 1}`, workflowId, epoch, state: "prepared", createdAt: "2026-12-12T00:00:00Z",
        updatedAt: "2026-12-12T00:00:00Z", approvedAt: null, error: "",
        targets: targets.map(target => ({ ...target, remoteUrl: "https://example.invalid/repo.git", exitCode: null, verified: null,
          startedAt: null, finishedAt: null, error: "" })) };
      records.set(record.id, record);
      return structuredClone(record);
    },
    read: async id => structuredClone(records.get(id)),
    history: async () => [],
    execute: async id => { runner.executed++; return structuredClone(records.get(id)); },
    recheck: async id => structuredClone(records.get(id)),
  };
  return runner;
}
/** A contract 11 current-conversation delegation of branch A; `observed` decides what the child inspection sees. */
async function delegation(t, { observed = true, Engine, riskLevel = "medium" } = {}) {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe(), ...(Engine ? { Engine } : {}) });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const branches = [{ id: "A", files: ["A.txt"], title: "A", dependsOn: [], difficulty: "보통" }];
  const runs = branches.map(b => ({ branch: b.id, provider: worker.provider, model: worker.model, effort: worker.thinking, files: b.files }));
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === worker.model);
  f.port.observeDelegatedChildren = observed
    ? async () => ({ kind: "observed", children: runs.map(run => ({ ...run, childId: "child-" + run.branch })) })
    : async () => ({ kind: "unavailable", reason: "child still running" });
  assert.equal(await f.engine.currentDelegationSupport(f.id), true);
  const reply = await f.engine.startDevelopment(f.id, { scope: "fixture change", workerChoice: worker, location: "current",
    mode: "single", branchDefault: null, reviewChoice: null, placement: "wait", requestId: "start-1" });
  assert.equal(reply.ok, true, reply.detail);
  await answerMain(f, "plan", "plan", { riskLevel, branches });
  const w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  return { f, runs, deliveryId: w.pending.id };
}
/** A second task on the same folder, enrolled from its own conversation. */
async function neighbour(f) {
  f.agents.set("B", { ...f.agents.get("A"), id: "B", workspaceId: "ws-b", status: "idle" });
  await f.engine.enroll(f.agents.get("B"), f.config, {}, "federated", true, 6);
  return (await f.engine.db()).workflows.find(w => w.plan?.id === "B").id;
}
/** A task in its own folder, unrelated to the first one. */
async function unrelated(t, f, agentId) {
  const dir = await mkdtemp(path.join(tmpdir(), "stage1-other-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  f.agents.set(agentId, { ...f.agents.get("A"), id: agentId, workspaceId: `ws-${agentId}`, cwd: dir, status: "idle" });
  return f.engine.enroll(f.agents.get(agentId), f.config, {}, "federated", true, 6);
}

test("(a) abandoning a task isolated for a mismatched child write entry frees its folder, also after a restart", async t => {
  await silenced(t);
  const { f } = await delegation(t, { observed: false });
  const otherId = await neighbour(f);
  const state = await stored(f);
  state.childWriteDeliveries[f.id] = "replaced-delivery";
  await f.restart(state);
  const isolated = await row(f);
  assert.equal(isolated.status, "needs_input");
  assert.ok(isolated.detail.includes(UNVERIFIED), isolated.detail);
  const other = await row(f, otherId);
  assert.equal((await f.engine.placementBlocker(other))?.id, f.id, "the isolated task still holds its folder");
  assert.equal((await f.engine.busyWriter(other))?.id, f.id);
  const sent = f.sent.length;

  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true);
  assert.equal(await row(f), undefined);
  assert.equal(await f.engine.placementBlocker(await row(f, otherId)), null);
  assert.equal(await f.engine.busyWriter(await row(f, otherId)), null);
  assert.equal((await f.engine.db()).childWriteDeliveries, undefined);
  const disk = await stored(f);
  assert.equal(disk.childWriteDeliveries, undefined);
  assert.equal(disk.version, 1);
  assert.equal(disk.archives.find(a => a.id === f.id)?.abandoned, true);

  await f.restart();
  assert.equal(await row(f), undefined);
  const db = await f.engine.db();
  assert.equal(db.childWriteDeliveries, undefined);
  assert.equal(db.version, 1);
  const survivor = await row(f, otherId);
  assert.ok(survivor);
  assert.notEqual(survivor.status, "needs_input", survivor.detail);
  assert.equal(await f.engine.placementBlocker(survivor), null);
  assert.equal(await f.engine.busyWriter(survivor), null);
  await f.engine.tick();
  assert.equal(await row(f), undefined);
  assert.equal(f.sent.slice(sent).filter(entry => entry.id === "A").length, 0,
    "nothing more is sent to the abandoned task's conversation");
});

test("(b) a mismatched entry of another task does not stop abandon, resume or save of unrelated tasks", async t => {
  await silenced(t);
  const f = await fixture(t);
  const kept = await unrelated(t, f, "C");
  const dropped = await unrelated(t, f, "D");
  const state = await stored(f);
  state.version = 2;
  state.childWriteDeliveries = { [f.id]: "delivery-without-assignment" };
  await f.restart(state);
  assert.equal((await row(f)).status, "needs_input");

  assert.equal((await f.engine.control(kept, "pause")).status, "paused");
  assert.equal((await f.engine.control(kept, "resume")).ok, true);
  await f.engine.save();
  const reply = await f.engine.control(dropped, "abandon");
  assert.equal(reply.ok, true);
  assert.equal(await row(f, dropped), undefined);
  await f.engine.save();

  const disk = await stored(f);
  assert.equal(disk.version, 2);
  assert.deepEqual(disk.childWriteDeliveries, { [f.id]: "delivery-without-assignment" });
  assert.equal(disk.archives.find(a => a.id === dropped)?.abandoned, true);
  assert.ok(disk.workflows.some(w => w.id === kept));
  await f.restart();
  const owner = await row(f);
  assert.equal(owner.status, "needs_input");
  assert.equal(owner.detail.split(UNVERIFIED).length, 2, "the reason is kept once");
  assert.ok(await row(f, kept));
  assert.equal(await row(f, dropped), undefined);
});

test("(c) a blocked contract 11 delegation reporting valid targets opens the card and /push, then is abandoned", async t => {
  const host = cards();
  const { f, runs } = await delegation(t, { Engine: host.Engine });
  assert.equal((await f.live()).delegatedExecution.phase, "executing");
  await writeFile(path.join(f.dir, "A.txt"), "A");
  git(f, "add", "--", "A.txt");
  git(f, "commit", "-qm", "Implement");
  const commit = git(f, "rev-parse", "HEAD");
  const target = { repository: f.dir, remote: "origin", branch: "main", commit };
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "provider record missing" });
  for (let i = 0; i < 4; i++) await answerMain(f, "plan", "result", { subagentRuns: runs });
  let w = await f.live();
  assert.equal(w.delegatedExecution.phase, "blocked");
  assert.equal(w.status, "needs_input");

  await answerMain(f, "plan", "input", { summary: "구현 확인", next: NEUTRAL, pushTargets: [target] });
  await settled(f);
  w = await f.live();
  assert.equal(w.delegatedExecution.phase, "blocked");
  assert.deepEqual(w.pushTargets.map(entry => entry.commit), [commit]);
  assert.equal(w.pushApprovalPending, true);
  const card = host.push();
  assert.equal(card.length, 1);
  assert.deepEqual(card[0].data, { workflowId: f.id, key: pushReviewKey(w.pushTargets) });
  const runner = fakeRunner();
  f.engine.managedRunner = runner;
  const request = await f.engine.prepareManagedPush(f.id);
  assert.equal(request.state, "prepared");
  assert.deepEqual(request.targets.map(entry => entry.commit), [commit]);
  assert.equal(runner.executed, 0);

  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true);
  assert.equal(await row(f), undefined);
  assert.equal(runner.executed, 0, "abandon runs no push");
  const disk = await stored(f);
  assert.equal(disk.childWriteDeliveries, undefined);
  assert.equal(disk.version, 1);
  const entry = disk.archives.find(a => a.id === f.id);
  assert.equal(entry.abandoned, true);
  assert.equal(entry.progress, "done", "targets kept for approval are recorded as done");
  await assert.rejects(f.engine.prepareManagedPush(f.id));
  await f.restart();
  assert.equal(await row(f), undefined);
});

test("(d) abandoning a task with a queued push refusal reply sends nothing afterwards", async t => {
  const host = cards();
  const f = await fixture(t, { mode: "general", contract: 10, Engine: host.Engine });
  f.engine.probe = { repository: async dir => dir };
  f.agents.get("A").status = "running";
  const text = "구현 완료\n푸시대상: [잘못된";
  f.histories.set("A", { text, key: "general-1", failed: null, messageIds: [] });
  await f.engine.ended("A", "general-1", text, null, "goal", false, "goal", false, []);
  await f.settle();
  await settled(f);
  assert.deepEqual((await f.live()).pushReplies?.queued?.reasons, ["푸시대상 형식이 올바르지 않습니다."]);
  assert.equal(replies(f).length, 0);

  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true);
  assert.equal(await row(f), undefined);
  f.agents.get("A").status = "idle";
  await f.engine.tick();
  await f.engine.tick();
  assert.equal(replies(f).length, 0, "the queued reply left with its task");
  await f.restart();
  f.agents.get("A").status = "idle";
  await f.engine.tick();
  assert.equal(replies(f).length, 0);
  assert.equal(await row(f), undefined);
});

test("(e) a task resumed by hand after two final-review corrections can still be abandoned", async t => {
  const { f, runs } = await delegation(t);
  await writeFile(path.join(f.dir, "A.txt"), "A");
  git(f, "add", "--", "A.txt");
  git(f, "commit", "-qm", "Implement");
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  assert.equal((await f.live()).phase, "review", (await f.live()).detail);
  const commit = git(f, "rev-parse", "HEAD");
  await writeFile(path.join(f.dir, "verdict.md"), "자체 점검");
  const request = {
    next: "/push 또는 푸시 대상 확인에서 승인하세요.",
    checks: ["git show HEAD:A.txt 성공"],
    pushTargets: [{ repository: f.dir, branch: "main", remote: "origin", commit }],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" },
  };
  for (let i = 0; i < 3; i++) await answerMain(f, "plan", "input", request);
  let w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /최종 검증 중단/);
  assert.equal(w.delegatedExecution.reviewRepairs, 2);

  await f.engine.control(f.id, "resume", "");
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.delegatedExecution.reviewRepairs ?? 0, 0);
  const sent = f.sent.length;

  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true);
  assert.equal(await row(f), undefined);
  const disk = await stored(f);
  assert.equal(disk.childWriteDeliveries, undefined);
  assert.equal(disk.archives.find(a => a.id === f.id)?.abandoned, true);
  // The resumed request's late answer does not bring the task back.
  f.agents.get("A").status = "idle";
  await f.engine.ended("A", "late-turn", block("input", request), null);
  await f.engine.tick();
  assert.equal(await row(f), undefined);
  assert.equal(f.sent.length, sent);
  await f.restart();
  assert.equal(await row(f), undefined);
});
