// T09 release gate. Run from the repository root with:
// node --import ./plugin/role-workflow/tests/test-home.mjs --import tsx --test e2e/development-start-rollback.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { choice, fixture } from "../plugin/role-workflow/tests/brainstorm-fixture.mjs";
import { answerMain } from "../plugin/role-workflow/tests/follow-up-fixture.mjs";
import { createRepoProbe } from "../plugin/role-workflow/server/git.ts";
import { WorkflowEngine } from "../plugin/role-workflow/server/engine.ts";
import { previousBuild } from "../plugin/role-workflow/tests/previous-build.mjs";

const base = "d77fcb6a40067c25b4598044851ad9e7a84b071d";
const run = promisify(execFile);
const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));
const selection = {
  scope: "정지 시점 복제본 시험", mode: "parallel", location: "current",
  workerChoice: choice, branchDefault: choice, reviewChoice: null, placement: "wait", requestId: "rollback-start",
};
const execution = {
  phase: "verifying", generation: 1, assignments: [{ branch: "A", deliveryId: "verified-A", childId: "joined-A" }],
  evidenceRefs: [],
};

async function fingerprints(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const result = {};
  for (const entry of entries.filter(entry => entry.isFile())) {
    const file = path.join(entry.parentPath, entry.name);
    result[path.relative(directory, file)] = createHash("sha256").update(await readFile(file)).digest("hex");
  }
  return result;
}

test("T09 a mixed snapshot survives the previous build's actual updater decision and resave", async t => {
  const previous = await previousBuild(base);
  t.after(() => previous.dispose());
  const scratch = await mkdtemp(path.join(tmpdir(), "start-flow-rollback-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const f = await fixture(t, { contract: 10 });
  f.port.readDeliveryTurn = async () => ({ kind: "waiting", reason: "running" });
  const legacyBackup = await readFile(f.file);
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId })).ok, true);
  const mixed = JSON.parse(await readFile(f.file, "utf8"));
  assert.match(mixed.workflows[0].detail, /\[result-delivery:v1:/);
  const proposed = structuredClone(JSON.parse(legacyBackup).workflows[0]);
  Object.assign(proposed, {
    id: "new-11", number: 2, contract: 11, status: "active",
    plan: { ...proposed.plan, id: "planner-11" }, startSelection: selection, delegatedExecution: execution,
  });
  mixed.workflows.push(proposed);
  await f.restart(mixed);
  await f.engine.save();
  assert.deepEqual((await f.engine.db()).workflows.find(w => w.id === proposed.id)?.startSelection, selection);
  await writeFile(path.join(f.dir, "child-work.txt"), "partial child work\n");
  const original = await fingerprints(f.dir);
  const home = path.join(scratch, "updater-copy");
  const copy = path.join(home, "role-workflow");
  await cp(f.dir, copy, { recursive: true });
  await cp(path.join(copy, "fixture.json"), path.join(copy, "state.json"));

  // First demonstrate that the rollback-compatible backup loads in the actual old engine.
  const legacy = path.join(scratch, "legacy", "state.json");
  await mkdir(path.dirname(legacy));
  await writeFile(legacy, legacyBackup);
  const openCopy = file => new previous.WorkflowEngine(file, f.port, async () => {}, null);
  const unguarded = path.join(scratch, "negative", "state.json");
  await mkdir(path.dirname(unguarded));
  await writeFile(unguarded, JSON.stringify({ ...JSON.parse(legacyBackup), workflows: [proposed] }));
  const negative = openCopy(unguarded);
  try {
    await negative.list();
    await negative.save();
    const [lost] = JSON.parse(await readFile(unguarded)).workflows;
    assert.equal(lost.contract, 11);
    assert.equal(lost.startSelection, undefined, "negative control must reproduce the old field loss");
    assert.equal(lost.delegatedExecution, undefined);
  } finally { await negative.close(); }

  const old = openCopy(legacy);
  try {
    const snapshot = await old.list();
    assert.equal(snapshot.workflows.length, 1);
    assert.equal(snapshot.workflows[0].id, f.id);
    await old.save();
  } finally { await old.close(); }

  // Exercise the production update eligibility check on disposable mixed data. If it allows rollback,
  // an actual old-build save on a second disposable copy must preserve the new workflow and evidence.
  const busy = async () => JSON.parse((await run("python3", ["-I", "-B", "-c", [
    "import json, sys",
    "from pathlib import Path",
    "sys.path.insert(0, sys.argv[1])",
    "from public_runtime import busy_workflows",
    "print(json.dumps(busy_workflows(Path(sys.argv[2]))))",
  ].join("\n"), scripts, home], { env: { PATH: process.env.PATH, HOME: home, PASEO_HOME: home } })).stdout);
  const blocked = await busy();
  assert.ok(blocked.includes(mixed.workflows[0].number), "existing protected delivery must still hold the updater");
  const oldWrites = f.sent.length;
  const mixedState = path.join(copy, "state.json");
  try {
    // Even when an earlier updater permits rollback, keep both rows and exercise a real old-build write.
    const disposable = openCopy(mixedState);
    try {
      const snapshot = await disposable.list();
      assert.equal(snapshot.workflows.find(w => w.id === proposed.id).retired, true);
      const legacyPlanner = { ...f.agents.get("A"), id: "legacy-edit", workspaceId: "legacy-space" };
      await disposable.enroll(legacyPlanner, f.config, {}, "general", true, 10);
      await disposable.save();
      assert.ok(JSON.parse(await readFile(mixedState)).workflows.some(w => w.plan?.id === legacyPlanner.id));
    } finally { await disposable.close(); }
    const resumed = new WorkflowEngine(mixedState, f.port, async () => {}, null);
    try {
      const restored = (await resumed.db()).workflows;
      const recovered = restored.find(w => w.id === proposed.id);
      assert.equal(restored.find(w => w.plan?.id === "legacy-edit")?.contract, 10, "old-build enrollment was lost");
      const previousTask = restored.find(w => w.id === f.id);
      assert.equal(previousTask.pending.id, (await f.live()).pending.id);
      assert.equal(previousTask.execute.id, (await f.live()).execute.id);
      assert.deepEqual(recovered?.startSelection, selection, "rollback recovery lost the selection");
      assert.deepEqual(recovered?.delegatedExecution, execution, "rollback recovery lost the live assignment");
      assert.equal(await readFile(path.join(copy, "child-work.txt"), "utf8"), "partial child work\n");
    } finally { await resumed.close(); }
  } finally {
    assert.equal(f.sent.length, oldWrites, "rollback replayed an ambiguous delivery");
    assert.deepEqual(await fingerprints(f.dir), original, "the source or protected result generation was modified");
  }
});

test("T09 an active result generation survives a real previous-build save without replaying the assignment", async t => {
  const previous = await previousBuild(base);
  t.after(() => previous.dispose());
  const f = await fixture(t, { contract: 10 });
  f.port.readDeliveryTurn = async () => ({ kind: "waiting", reason: "running" });
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId })).ok, true);
  const workflow = await f.live();
  Object.assign(workflow, { contract: 11, startSelection: { ...selection, location: "separate" }, delegatedExecution: execution });
  await f.engine.save();
  const receipts = structuredClone(f.sent);
  const before = await f.state();
  const marker = /\[result-delivery:v1:(\d+):[0-9a-f]{64}\]$/.exec(before.detail);
  assert.ok(marker);
  const generation = path.join(f.dir, "result-delivery", f.id, marker[1] + ".json");
  const original = await readFile(generation);
  const protectedRow = JSON.parse(original).workflow;
  assert.equal(protectedRow.execute.id, workflow.execute.id, "updater lost the protected executor");
  assert.equal(protectedRow.status, workflow.status, "updater lost the actual protected status");
  await f.restart(undefined, previous.WorkflowEngine);
  assert.equal((await f.live()).status, "needs_input");
  await f.engine.tick();
  await f.engine.save();
  assert.deepEqual(await readFile(generation), original, "old build rewrote the protected generation");
  await f.restart();
  assert.deepEqual((await f.live()).startSelection, { ...selection, location: "separate" });
  assert.deepEqual((await f.live()).delegatedExecution, execution);
  assert.deepEqual(f.sent, receipts);
});

for (const issue of ["corrupt", "missing"]) test(`T09 a ${issue} checkpoint keeps its guard across restart`, async t => {
  const f = await fixture(t, { contract: 11 });
  const row = await f.live();
  Object.assign(row, { startSelection: selection, delegatedExecution: execution });
  await f.engine.save();
  const guard = await f.state();
  const hash = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(guard.detail)[1];
  const file = path.join(f.dir, "development-start", f.id, hash + ".json");
  const original = await readFile(file);
  if (issue === "missing") await rm(file);
  else await writeFile(file, JSON.stringify({ ...JSON.parse(original), detail: "changed bytes" }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.restart();
    assert.equal((await f.live()).status, "needs_input");
    assert.match((await f.live()).detail, /복구 기록을 확인/);
    await f.engine.tick();
    await f.engine.save();
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.created, []);
  }
  await writeFile(file, original);
  await f.restart();
  assert.deepEqual((await f.live()).delegatedExecution, execution);
  // Explicit workflow removal commits before reclaiming its checkpoint.
  await f.engine.archives.removeUndecided(await f.live());
  assert.deepEqual((await f.engine.db()).workflows, []);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await f.restart();
  assert.deepEqual((await f.engine.db()).workflows, []);
});

test("T09 a failed pointer write leaves the previously committed assignment authoritative", async t => {
  const f = await fixture(t, { contract: 11 });
  const row = await f.live();
  Object.assign(row, { startSelection: selection, delegatedExecution: structuredClone(execution) });
  await f.engine.save();
  const before = await readFile(f.file);
  row.delegatedExecution.generation++;
  f.engine.store.write = async () => { throw new Error("interrupted state commit"); };
  await assert.rejects(f.engine.save(), /interrupted state commit/);
  assert.deepEqual(await readFile(f.file), before);
  await f.restart();
  assert.deepEqual((await f.live()).delegatedExecution, execution);
  assert.deepEqual(f.sent, []);
  await f.engine.save();
  assert.equal((await readdir(path.join(f.dir, "development-start", f.id))).length, 1);
});

for (const scenario of ["low", "high", "verified partial"]) test(`T09 an actual old writer can resave only after a ${scenario} assignment settles`, async t => {
  const riskLevel = scenario === "low" ? "low" : "high";
  const previous = await previousBuild(base);
  t.after(() => previous.dispose());
  const f = await fixture(t, { contract: 11, mode: "undecided", probe: createRepoProbe() });
  const git = (...args) => run("git", ["-C", f.dir, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args]);
  await git("init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n");
  await git("commit", "--allow-empty", "-qm", "Initial");
  const worker = { ...choice, provider: "claude" };
  const branch = { id: "A", title: "A", files: ["A.txt"], dependsOn: [], difficulty: "보통" };
  const reported = { branch: "A", provider: worker.provider, model: worker.model, effort: worker.thinking, files: branch.files };
  f.port.currentDelegationAvailable = async () => true;
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "child still running" });
  const accepted = await f.engine.startDevelopment(f.id, { ...selection, mode: "single", workerChoice: worker, branchDefault: null });
  assert.equal(accepted.ok, true, accepted.detail);
  const reads = async () => JSON.parse(await readFile(f.file));
  assert.equal((await reads()).version, 1, "a reservation cannot block a quiescent downgrade");
  const send = f.port.send;
  let dispatch;
  f.port.send = async (id, text, messageId) => {
    if (text.includes("paseo-assignment " + messageId + " A")) {
      const beforeTransport = await reads();
      assert.equal(beforeTransport.version, 2);
      assert.deepEqual(beforeTransport.childWriteDeliveries, { [f.id]: messageId });
      dispatch = messageId;
    }
    await send(id, text, messageId);
  };
  await answerMain(f, "plan", "plan", { riskLevel, branches: [branch] });
  assert.ok(dispatch, "first child dispatch did not run");
  const competing = { ...f.agents.get("A"), id: "old-competing-writer", workspaceId: "legacy-writer-space" };
  const refuseOldWriter = async () => {
    const old = new previous.WorkflowEngine(f.file, f.port);
    const original = await readFile(f.file);
    try {
      await assert.rejects(old.enroll(competing, f.config, {}, "general", true, 10), error =>
        error.issues?.some(issue => issue.path.join(".") === "version"));
      await assert.rejects(old.save());
      assert.deepEqual(await readFile(f.file), original);
      assert.equal(f.sent.some(item => item.id === competing.id), false);
    } finally { await old.close(); }
  };
  await refuseOldWriter();
  const state = await reads(), [guard] = state.workflows;
  const hash = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(guard.detail)[1];
  const checkpoint = path.join(f.dir, "development-start", f.id, hash + ".json");
  const original = await readFile(checkpoint);
  await writeFile(checkpoint, "{}");
  const damaged = new WorkflowEngine(f.file, f.port);
  try {
    const [waiting] = (await damaged.list()).workflows;
    assert.equal(waiting.status, "needs_input");
    assert.match(waiting.detail, /복구 기록을 확인/);
    const owner = (await damaged.db()).workflows[0];
    assert.equal((await damaged.busyWriter({ ...owner, id: "same-folder" }))?.id, f.id);
    const other = { ...competing, id: "unrelated", cwd: f.dir + "-other", workspaceId: "unrelated-space" };
    assert.equal(await damaged.busyWriter({ ...owner, cwd: other.cwd, repositories: [], id: other.id }), null);
    await assert.rejects(damaged.archives.removeUndecided(owner), /보호 중/);
    const otherId = await damaged.enroll(other, f.config, {}, "general", true, 10);
    await damaged.save();
    const saved = await reads();
    assert.equal(saved.version, 2);
    assert.deepEqual(saved.childWriteDeliveries, state.childWriteDeliveries);
    assert.ok(saved.workflows.some(w => w.id === otherId && w.plan?.id === other.id));
    assert.equal(await readFile(checkpoint, "utf8"), "{}");
    assert.ok(saved.workflows.find(w => w.id === owner.id).detail.endsWith(hash + "]"));
    await refuseOldWriter();
  } finally {
    await damaged.close();
    await writeFile(checkpoint, original);
  }
  await f.restart();
  f.agents.get("A").status = "idle";
  const competitor = { ...await f.live(), id: competing.id };
  assert.equal((await f.engine.busyWriter(competitor))?.id, f.id, "idle parent must reserve its writing child's folder");
  await writeFile(path.join(f.dir, "A.txt"), "A");
  await git("add", "--", "A.txt");
  await git("commit", "-qm", "Child changes");
  await answerMain(f, "plan", "result", { subagentRuns: [reported] });
  assert.equal((await reads()).version, 2, "a self-report must not release the write fence");
  await refuseOldWriter();
  f.port.observeDelegatedChildren = async () => ({ kind: "observed", children: [{ ...reported, childId: "actual-child-A" }] });
  await answerMain(f, "plan", "result", { subagentRuns: [reported] });
  assert.equal((await f.live()).delegatedExecution.assignments[0].childId, "actual-child-A");
  assert.equal((await reads()).version, 2, "parent still owns the folder for its final checks");
  f.port.delegatedWritersSettled = async () => true;
  await f.engine.tick();
  assert.equal((await reads()).version, 2);
  const commit = (await git("rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(f.dir, "final.log"), "A\n");
  await writeFile(path.join(f.dir, "verdict.md"), "self review");
  const verification = [{ command: "git show HEAD:A.txt", cwd: f.dir, commit, exitCode: 0,
    logPath: path.join(f.dir, "final.log"), criterion: "A" }];
  await answerMain(f, "plan", "input", riskLevel === "high" ? {
    ...(scenario === "verified partial" ? { verification } : {}),
    next: "고위험 변경은 독립 최종 검증을 기다립니다.",
    verdict: { path: "verdict.md", judgement: "부분 완료", condition: "자체 점검" },
  } : {
    next: "검증한 커밋의 푸시 승인을 기다립니다.",
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" },
    verification,
    pushTargets: [{ repository: f.dir, branch: "main", remote: "origin", commit }],
  });
  assert.equal((await f.live()).pushApprovalPending, riskLevel === "low", (await f.live()).detail);
  f.port.delegatedWritersSettled = async () => false;
  if (riskLevel === "high") {
    const stopped = await f.live();
    assert.equal(stopped.status, "needs_input");
    if (scenario === "high") assert.equal(stopped.delegatedExecution.reviewIssue, undefined);
    assert.equal(stopped.verdict.judgement, "부분 완료");
    assert.deepEqual(stopped.pushTargets, []);
    if (scenario === "high") {
      await f.engine.tick();
      assert.equal((await reads()).version, 2, "idle alone is insufficient for an unaccepted assignment");
      f.port.delegatedWritersSettled = async query => query.deliveryId === dispatch && query.branches[0].childId === "actual-child-A";
    }
    const history = f.histories.get("A");
    f.histories.set("A", { ...history, key: "unprocessed-later-turn" });
    await f.engine.tick();
    assert.equal((await reads()).version, 2);
    f.histories.set("A", history);
  }
  f.agents.get("A").activeTurn = true;
  await f.engine.tick();
  assert.equal((await reads()).version, 2);
  f.agents.get("A").activeTurn = false;
  await f.engine.tick();
  assert.equal((await reads()).version, 1);
  assert.equal((await reads()).childWriteDeliveries, undefined);
  await f.restart(undefined, previous.WorkflowEngine);
  await f.engine.enroll(competing, f.config, {}, "general", true, 10);
  await f.engine.save();
  await f.restart();
  assert.ok((await f.engine.db()).workflows.some(w => w.plan?.id === competing.id));
  const restored = await f.live();
  assert.equal(restored.delegatedExecution.assignments[0].childId, "actual-child-A");
  if (riskLevel === "high") {
    assert.equal(restored.verdict.judgement, "부분 완료");
    assert.equal(restored.pushApprovalPending, false);
    assert.deepEqual(restored.delegatedExecution.evidenceRefs, []);
    assert.deepEqual(restored.pushTargets, []);
  }
  assert.equal(f.sent.filter(item => item.messageId === dispatch).length, 1);
});

test("T09 quoted checkpoint markers on a real planner never turn it into a rollback guard", async t => {
  const f = await fixture(t, { mode: "undecided", contract: 11 });
  const m = "[development-start:v1:" + "a".repeat(64) + "]";
  for (const detail of ["[development-start: invalid example", "Please review " + m]) {
    (await f.live()).detail = detail;
    await f.engine.save();
    await f.restart();
    assert.equal((await f.live()).plan.id, "A");
    assert.equal((await f.live()).detail, detail);
  }
});
