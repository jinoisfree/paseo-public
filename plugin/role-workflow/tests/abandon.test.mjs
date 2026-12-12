// REQ-DS1-01 (server): '작업 그만두기' ends any unfinished task and releases what the plugin kept for it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { block, fixture } from "./brainstorm-fixture.mjs";
import { answerMain, document, world } from "./follow-up-fixture.mjs";
import { previousBuild } from "./previous-build.mjs";

const worker = { provider: "claude", model: "builder", thinking: "high" };
const exists = file => stat(file).then(() => true, () => false);
const stored = async f => JSON.parse(await readFile(f.file, "utf8"));
const row = async (f, id = f.id) => (await f.engine.db()).workflows.find(w => w.id === id);
const view = async (f, id = f.id) => (await f.engine.list()).workflows.find(w => w.id === id);

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
/** A contract 11 current-conversation delegation whose child assignment was sent: the folder is under child write protection. */
async function protectedTask(t) {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const branches = [{ id: "A", files: ["A.txt"], title: "A", dependsOn: [], difficulty: "보통" }];
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === worker.model);
  f.port.observeDelegatedChildren = async () => ({ kind: "observed", children: [] });
  assert.equal(await f.engine.currentDelegationSupport(f.id), true);
  const selection = { scope: "fixture change", workerChoice: worker, location: "current", mode: "single", branchDefault: null,
    reviewChoice: null, placement: "wait", requestId: "start-1" };
  assert.equal((await f.engine.startDevelopment(f.id, selection)).ok, true);
  await answerMain(f, "plan", "plan", { riskLevel: "medium", branches });
  const w = await row(f);
  assert.equal(w.phase, "execute", w.detail);
  assert.equal(w.pending.stage, "sent");
  const db = await f.engine.db();
  assert.equal(db.childWriteDeliveries?.[f.id], w.pending.id);
  assert.equal(db.version, 2);
  return f;
}
/** A second task on the same folder, enrolled from its own conversation. */
async function neighbour(f) {
  f.agents.set("B", { ...f.agents.get("A"), id: "B", workspaceId: "ws-b", status: "idle" });
  await f.engine.enroll(f.agents.get("B"), f.config, {}, "federated", true, 6);
  return (await f.engine.db()).workflows.find(w => w.plan?.id === "B");
}

test("AC-01/02/04: a protected, blocked task is abandoned and the folder no longer waits for it", async t => {
  const f = await protectedTask(t);
  const w = await row(f);
  w.delegatedExecution.phase = "blocked";
  w.status = "needs_input";
  const other = await neighbour(f);
  assert.equal((await f.engine.placementBlocker(other))?.id, f.id);
  assert.equal((await f.engine.busyWriter(other))?.id, f.id);
  const handoff = path.join(f.dir, "handoffs", `${f.id}.json`);
  const start = path.join(f.dir, "development-start", f.id);
  assert.equal(await exists(handoff), true);
  assert.equal(await exists(start), true);
  const sent = f.sent.length;

  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true);
  assert.match(reply.detail, /그만두었습니다/);
  assert.equal(await row(f), undefined);
  assert.equal(await f.engine.placementBlocker(other), null);
  assert.equal(await f.engine.busyWriter(other), null);
  const db = await f.engine.db();
  assert.equal(db.childWriteDeliveries, undefined);
  assert.equal(db.version, 1);
  const disk = await stored(f);
  assert.equal(disk.version, 1);
  assert.equal(disk.childWriteDeliveries, undefined);
  assert.equal(disk.workflows.some(entry => entry.id === f.id), false);
  const entry = disk.archives.find(a => a.id === f.id);
  assert.equal(entry.abandoned, true);
  assert.equal(entry.progress, "no_push");
  assert.ok(entry.agentIds.includes("A"));
  assert.equal(await exists(handoff), false);
  assert.equal(await exists(start), false);
  // AC-03: nothing was sent, archived or removed in Git.
  assert.equal(f.sent.length, sent);
  assert.equal(f.agents.get("A").archived, false);
  assert.equal(git(f, "rev-list", "--count", "HEAD"), "1");

  // The abandoned task never comes back: not on restart, not from a late reply of its conversation.
  await f.restart();
  assert.equal(await row(f), undefined);
  assert.equal((await f.engine.db()).childWriteDeliveries, undefined);
  assert.equal((await f.engine.list()).archives.find(a => a.id === f.id)?.abandoned, true);
  f.agents.get("A").status = "idle";
  await f.engine.ended("A", "late-turn", block("plan"), null);
  await f.engine.tick();
  assert.equal(await row(f), undefined);
  assert.equal(f.sent.length, sent);
  const survivor = await row(f, other.id);
  assert.equal(await f.engine.placementBlocker(survivor), null);
});

test("AC-02: only the abandoned task's protection is released when another task still holds one", async t => {
  const f = await protectedTask(t);
  const db = await f.engine.db();
  const w = await row(f);
  // A second protected task on another folder, as validateChildWriteOwners accepts it.
  const twin = structuredClone(w);
  twin.id = "twin-task";
  twin.number = 99;
  twin.cwd = path.join(f.dir, "elsewhere");
  db.workflows.push(twin);
  db.childWriteDeliveries = { ...db.childWriteDeliveries, [twin.id]: twin.delegatedExecution.assignments[0].deliveryId };
  await f.engine.control(f.id, "abandon");
  assert.deepEqual(Object.keys((await f.engine.db()).childWriteDeliveries), [twin.id]);
  const disk = await stored(f);
  assert.equal(disk.version, 2);
  assert.deepEqual(Object.keys(disk.childWriteDeliveries), [twin.id]);
});

test("AC-05: a failed save restores the task, its protection and the archive list", async t => {
  const f = await protectedTask(t);
  const before = await stored(f);
  const write = f.engine.store.write;
  f.engine.store.write = async () => { throw new Error("disk full"); };
  await assert.rejects(f.engine.control(f.id, "abandon"), /disk full/);
  const db = await f.engine.db();
  assert.ok(await row(f));
  assert.ok(db.childWriteDeliveries?.[f.id]);
  assert.equal(db.version, 2);
  assert.equal(db.archives.some(a => a.id === f.id), false);
  assert.deepEqual(await stored(f), before);
  assert.equal(await exists(path.join(f.dir, "handoffs", `${f.id}.json`)), true);
  f.engine.store.write = write;
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
  assert.equal((await stored(f)).childWriteDeliveries, undefined);
});

test("AC-01/06: a result delivery safe wait refuses resume, says why, and can be abandoned", async t => {
  const f = await fixture(t);
  await f.engine.close();
  const snapshot = await stored(f);
  const original = snapshot.workflows[0];
  snapshot.workflows[0] = { ...original, status: "needs_input", execute: null,
    plan: { ...original.plan, id: `rollback-guard:${f.id}:plan`, workspaceId: null },
    detail: `전달 보호 [result-delivery:v1:1:${"d".repeat(64)}]` };
  const journal = path.join(f.dir, "result-delivery", f.id);
  await mkdir(journal, { recursive: true });
  await writeFile(path.join(journal, "1.json"), "{ damaged");
  await f.restart(snapshot);
  const shown = await view(f);
  assert.match(shown.resumeRefusal, /^전달 복구 확인 필요/);
  await assert.rejects(f.engine.control(f.id, "resume"), /전달 복구 확인 필요/);
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
  assert.equal(await row(f), undefined);
  assert.equal(await exists(journal), false);
  await f.restart();
  assert.equal(await row(f), undefined);
});

const ARCHIVED_REFUSAL = "연결된 대화가 보관되어 재개할 수 없습니다. 새 대화에서 다시 시작하세요.";
/** Counts the conversation reads the engine makes from now on. */
function countInspects(f) {
  const inspect = f.port.inspect;
  const calls = { count: 0 };
  f.port.inspect = async id => { calls.count++; return inspect(id); };
  return calls;
}

test("AC-01/06: a task whose member conversation is archived says so and can be abandoned", async t => {
  const f = await fixture(t);
  const w = await row(f);
  assert.equal(w.status, "active");
  f.agents.get("A").archived = true;
  // The periodic check is where the archive is seen; the status read only repeats what it found.
  await f.engine.tick();
  assert.equal(w.status, "paused", w.detail);
  const calls = countInspects(f);
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  assert.equal(calls.count, 0, "a status read never inspects a conversation");
  await assert.rejects(f.engine.control(f.id, "resume"), /보관되어 재개할 수 없습니다/);
  w.status = "active";
  assert.equal((await view(f)).resumeRefusal, undefined, "a running task offers pause, not resume");
  w.status = "needs_input";
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
  assert.equal(await row(f), undefined);
  assert.equal(f.agents.get("A").archived, true);
  assert.equal(f.engine.archivedMembers.size, 0, "the remembered reason leaves with the task");
});

test("AC-06: a remembered archive is cleared once a resume finds the member back", async t => {
  const f = await fixture(t);
  const w = await row(f);
  f.agents.get("A").archived = true;
  await f.engine.tick();
  assert.equal(w.status, "paused", w.detail);
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  f.agents.get("A").archived = false;
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  w.status = "paused";
  assert.equal((await view(f)).resumeRefusal, undefined);
});

test("AC-06: the periodic check clears a remembered archive once the conversation is unarchived", async t => {
  const f = await fixture(t);
  const w = await row(f);
  f.agents.get("A").archived = true;
  await f.engine.tick();
  assert.equal(w.status, "paused", w.detail);
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  f.agents.get("A").archived = false;
  // A failed or empty read keeps the reason for the next tick.
  const inspect = f.port.inspect;
  f.port.inspect = async () => { throw new Error("read failed"); };
  await f.engine.tick();
  f.port.inspect = async () => null;
  await f.engine.tick();
  assert.equal((await view(f)).resumeRefusal, ARCHIVED_REFUSAL);
  f.port.inspect = inspect;
  const calls = countInspects(f);
  await f.engine.tick();
  assert.equal(calls.count, 1, "one read of the remembered member");
  assert.equal(w.status, "paused", "the check changes nothing but the remembered reason");
  calls.count = 0;
  assert.equal((await view(f)).resumeRefusal, undefined);
  assert.equal(calls.count, 0, "the status read still inspects nothing");
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
});

test("AC-06: a remembered member that is no longer the task's member is forgotten by the periodic check", async t => {
  const f = await fixture(t);
  const w = await row(f);
  f.agents.get("A").archived = true;
  await f.engine.tick();
  assert.equal(f.engine.archivedMembers.get(f.id), "A");
  f.engine.archivedMembers.set(f.id, "replaced-member");
  const calls = countInspects(f);
  await f.engine.tick();
  assert.equal(calls.count, 0);
  assert.equal(f.engine.archivedMembers.has(f.id), false);
  assert.equal(w.status, "paused");
});

test("AC-06: a paused task's status read does not inspect its members", async t => {
  const f = await fixture(t);
  (await row(f)).status = "paused";
  f.agents.get("A").archived = true;
  const calls = countInspects(f);
  assert.equal((await view(f)).resumeRefusal, undefined, "not known until the periodic check reads the conversation");
  assert.equal(calls.count, 0);
});

test("AC-06: a status read does not wait on a conversation read that never answers", async t => {
  const f = await fixture(t);
  (await row(f)).status = "paused";
  f.port.inspect = () => new Promise(() => {});
  const listed = await Promise.race([f.engine.list(), new Promise(resolve => setTimeout(() => resolve("timeout"), 2000))]);
  assert.notEqual(listed, "timeout");
});

for (const [name, options] of [
  ["an undecided contract 11 task", { mode: "undecided", contract: 11 }],
  ["a single-conversation general task", { mode: "general", contract: 6 }],
]) test(`AC-01: ${name} can be abandoned`, async t => {
  const f = await fixture(t, options);
  assert.ok(await row(f));
  assert.equal((await view(f)).resumeRefusal, undefined);
  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true);
  assert.equal(await row(f), undefined);
  assert.equal((await stored(f)).archives.find(a => a.id === f.id)?.abandoned, true);
});

test("AC-01/06: a retired parallel task says it is retired and can be abandoned", async t => {
  const f = await fixture(t);
  await f.engine.close();
  const snapshot = await stored(f);
  snapshot.workflows.push({ ...structuredClone(snapshot.workflows[0]), id: "parallel-task", number: 90, parallel: { enabled: true } });
  await f.restart(snapshot);
  assert.match((await view(f, "parallel-task")).resumeRefusal, /지원이 끝난 예전 병렬개발/);
  await assert.rejects(f.engine.control("parallel-task", "resume"), /지원이 끝난 예전 병렬개발/);
  assert.equal((await f.engine.control("parallel-task", "abandon")).ok, true);
  assert.equal(await row(f, "parallel-task"), undefined);
  assert.ok(await row(f), "the other task stays");
});

test("AC-01: a task whose follow-up review is running is abandoned with its authority file", async t => {
  const x = await world("general", t), { f } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  assert.ok((await x.follow()).stage);
  const authority = path.join(f.dir, "follow-up", `${f.id}.json`);
  assert.equal(await exists(authority), true);
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
  assert.equal(await exists(authority), false);
  await f.restart();
  assert.equal(await row(f), undefined);
});

test("the state an abandon writes is read by the previous build", async t => {
  const f = await fixture(t);
  const other = await neighbour(f);
  await f.engine.control(f.id, "abandon");
  const previous = await previousBuild("ed6d0d45ac31b837ec50cc6cf674e3558634ab29");
  t.after(() => previous.dispose());
  await f.restart(undefined, previous.WorkflowEngine);
  const listed = await f.engine.list();
  assert.deepEqual(listed.workflows.map(w => w.id), [other.id]);
  assert.equal(listed.archives.find(a => a.id === f.id)?.progress, "no_push");
});

test("AC-01: a completed task is refused", async t => {
  const f = await fixture(t);
  (await row(f)).status = "completed";
  await assert.rejects(f.engine.control(f.id, "abandon"), /완료된 작업은 그만둘 수 없습니다/);
  assert.ok(await row(f));
});

test("fix 9: a completed task still waiting for its push approval can be abandoned, on any contract; once pushed it cannot", async t => {
  for (const contract of [9, 12]) {
    const f = await fixture(t, { contract });
    Object.assign(await row(f), { status: "completed", progress: "done", pushApprovalPending: true });
    await f.engine.save();
    assert.equal((await view(f)).pushApprovalPending, true, "the view tells the screen to offer it");
    const reply = await f.engine.control(f.id, "abandon");
    assert.equal(reply.ok, true, reply.detail);
    assert.equal(await row(f), undefined);
    assert.ok((await stored(f)).archives.some(a => a.id === f.id));
  }
  for (const progress of ["pushed", "no_push"]) {
    const g = await fixture(t, { contract: 9 });
    Object.assign(await row(g), { status: "completed", progress, pushApprovalPending: true });
    await assert.rejects(g.engine.control(g.id, "abandon"), /완료된 작업은 그만둘 수 없습니다/);
    assert.ok(await row(g));
  }
  const h = await fixture(t, { contract: 9 });
  Object.assign(await row(h), { status: "completed", progress: "done", pushApprovalPending: false });
  assert.equal((await view(h)).pushApprovalPending, undefined);
  await assert.rejects(h.engine.control(h.id, "abandon"), /완료된 작업은 그만둘 수 없습니다/);
});

const UNCONFIRMED_PUSH = "확인되지 않은 푸시 기록이 있었습니다. 원격 상태는 직접 확인하세요.";
const managedPush = (f, state) =>
  ({ id: randomUUID(), workflowId: f.id, epoch: 0, state, createdAt: "", updatedAt: "", approvedAt: null, targets: [], error: "" });

test("AC-03: a managed push this process is running refuses abandon until it settles", async t => {
  const f = await fixture(t);
  const w = await row(f);
  w.managedPush = managedPush(f, "running");
  f.engine.managedExecutions.set(w.managedPush.id, w.managedPush);
  await assert.rejects(f.engine.control(f.id, "abandon"), /관리형 푸시가 실행 중/);
  assert.ok(await row(f));
  f.engine.managedExecutions.delete(w.managedPush.id);
  w.managedPush = { ...w.managedPush, state: "prepared" };
  const reply = await f.engine.control(f.id, "abandon");
  assert.equal(reply.ok, true, "a prepared push does not hold the task");
  assert.ok(!reply.detail.includes(UNCONFIRMED_PUSH));
});

test("AC-03: a managed push this process is checking refuses abandon", async t => {
  const f = await fixture(t);
  const w = await row(f);
  w.managedPush = managedPush(f, "checking");
  w.managedRetry = { requestId: "retry-1" };
  f.engine.managedChecking.add("retry-1");
  await assert.rejects(f.engine.control(f.id, "abandon"), /관리형 푸시가 실행 중/);
  assert.ok(await row(f));
  f.engine.managedChecking.delete("retry-1");
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
});

/** A runner whose recheck answers only when the test releases it. */
function heldRecheck(f, record) {
  const held = { release: null };
  f.engine.managedRunner = {
    read: async () => structuredClone(record),
    history: async () => [],
    recheck: () => new Promise(resolve => { held.release = () => resolve({ ...structuredClone(record), state: "failed", error: "rejected" }); }),
  };
  return held;
}
async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check());
}

test("AC-03: the user's push recheck refuses abandon until it settles", async t => {
  const f = await fixture(t);
  const w = await row(f);
  w.managedPush = { ...managedPush(f, "checking"), epoch: w.pushEpoch };
  assert.equal(w.managedRetry ?? null, null, "no automatic retry holds the request");
  const held = heldRecheck(f, w.managedPush);
  const recheck = f.engine.recheckManagedPush(f.id, w.managedPush.id);
  await until(() => held.release);
  assert.equal(f.engine.managedChecking.has(w.managedPush.id), true);
  await assert.rejects(f.engine.control(f.id, "abandon"), /관리형 푸시가 실행 중/);
  assert.ok(await row(f));
  held.release();
  assert.equal((await recheck).state, "failed");
  assert.equal(f.engine.managedChecking.size, 0, "a settled recheck leaves the checking set");
  assert.equal((await row(f)).managedPush.state, "failed");
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
});

test("AC-03: a failed user recheck leaves the checking set, and a result for a task gone meanwhile ends quietly", async t => {
  const f = await fixture(t);
  const w = await row(f);
  w.managedPush = { ...managedPush(f, "checking"), epoch: w.pushEpoch };
  f.engine.managedRunner = { read: async () => structuredClone(w.managedPush), history: async () => [],
    recheck: async () => { throw new Error("remote unreachable"); } };
  await assert.rejects(f.engine.recheckManagedPush(f.id, w.managedPush.id), /remote unreachable/);
  assert.equal(f.engine.managedChecking.size, 0);
  const held = heldRecheck(f, w.managedPush);
  const recheck = f.engine.recheckManagedPush(f.id, w.managedPush.id);
  await until(() => held.release);
  // The task leaves the list by another way than abandon (which this recheck refuses).
  const db = await f.engine.db();
  db.workflows = db.workflows.filter(entry => entry.id !== f.id);
  held.release();
  assert.equal((await recheck).state, "failed");
  assert.equal(f.engine.managedChecking.size, 0);
});

for (const state of ["running", "checking", "unknown"])
  test(`AC-03: a stored ${state} push with nothing running in this process is abandoned with a warning`, async t => {
    const f = await fixture(t);
    const w = await row(f);
    // As loaded after the process that ran the push died: the record says so, nothing in this process runs it.
    w.managedPush = { ...managedPush(f, state),
      targets: [{ repository: f.dir, remote: "origin", branch: "main", commit: "a".repeat(40), remoteUrl: "" }] };
    assert.equal(f.engine.managedExecutions.size, 0);
    const reply = await f.engine.control(f.id, "abandon");
    assert.equal(reply.ok, true);
    assert.ok(reply.detail.endsWith(UNCONFIRMED_PUSH), reply.detail);
    await f.restart();
    assert.equal(await row(f), undefined);
  });

test("AC-05: a cleanup failure after the state write keeps the abandon on disk and in memory", async t => {
  const f = await protectedTask(t);
  const other = await neighbour(f);
  const original = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.join(" "));
  t.after(() => { console.error = original; });
  const saveHandoff = f.engine.saveHandoff;
  f.engine.saveHandoff = async () => { throw new Error("handoff disk full"); };
  const reply = await f.engine.control(f.id, "abandon");
  f.engine.saveHandoff = saveHandoff;
  assert.equal(reply.ok, true);
  assert.ok(logs.some(line => line.includes("handoff disk full")));
  assert.equal(await row(f), undefined);
  assert.equal((await f.engine.db()).childWriteDeliveries, undefined);
  assert.equal((await stored(f)).workflows.some(entry => entry.id === f.id), false);
  await f.restart();
  assert.equal(await row(f), undefined);
  assert.ok(await row(f, other.id));
  assert.equal((await f.engine.db()).childWriteDeliveries, undefined);
});

test("AC-05: a write that replaced the state file and then failed is not rolled back", async t => {
  const f = await protectedTask(t);
  const original = console.error;
  console.error = () => {};
  t.after(() => { console.error = original; });
  const write = f.engine.store.write;
  // As a directory sync failure after the rename: the new content is already in place.
  f.engine.store.write = async db => { await write(db); throw new Error("directory sync failed"); };
  assert.equal((await f.engine.control(f.id, "abandon")).ok, true);
  f.engine.store.write = write;
  assert.equal(await row(f), undefined);
  await f.restart();
  assert.equal(await row(f), undefined);
  assert.equal((await f.engine.db()).childWriteDeliveries, undefined);
});

test("a retired parallel parent is abandoned with its branch rows' protections and handoff files", async t => {
  const f = await fixture(t);
  await f.engine.close();
  const snapshot = await stored(f);
  const parent = { ...structuredClone(snapshot.workflows[0]), id: "parallel-parent", number: 90, parallel: { enabled: true } };
  const branch = { ...structuredClone(snapshot.workflows[0]), id: "parallel-branch", number: 91, parentId: parent.id };
  snapshot.workflows.push(parent, branch);
  snapshot.version = 2;
  snapshot.childWriteDeliveries = { [branch.id]: "old-branch-delivery" };
  await f.restart(snapshot);
  const branchHandoff = path.join(f.dir, "handoffs", `${branch.id}.json`);
  await f.engine.save();
  assert.equal(await exists(branchHandoff), true);
  assert.deepEqual((await f.engine.db()).childWriteDeliveries, { [branch.id]: "old-branch-delivery" });
  assert.equal((await f.engine.control(parent.id, "abandon")).ok, true);
  const db = await f.engine.db();
  assert.equal(db.workflows.some(w => w.id === parent.id || w.id === branch.id), false);
  assert.equal(db.childWriteDeliveries, undefined);
  assert.equal(db.version, 1);
  assert.equal(await exists(branchHandoff), false);
  const disk = await stored(f);
  assert.equal(disk.childWriteDeliveries, undefined);
  assert.equal(disk.version, 1);
  await f.restart();
  assert.equal((await f.engine.db()).childWriteDeliveries, undefined);
  assert.ok(await row(f), "the other task stays");
});
