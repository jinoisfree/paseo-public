import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WorkflowEngine } from "../server/engine.ts";
import { followUpSchema } from "../shared/follow-up.ts";
import { createRepoProbe, git } from "../server/git.ts";
import { ManagedPushRunner } from "../server/managed-push.ts";
import { block, choice, fixture } from "./brainstorm-fixture.mjs";
import { previousBuild } from "./previous-build.mjs";

const marker = /\[result-delivery:v1:([1-9][0-9]*):([0-9a-f]{64})\]$/;
const exactResult = block("result", { summary: "승인한 구현의 원래 결과", checks: ["original check"] });
const waiting = reason => ({ kind: "waiting", reason });
const matched = (deliveryId, text = exactResult, turnId = "original-turn", outcome = "completed") => ({
  kind: "settled", receiptId: deliveryId, turnId, outcome,
  history: { key: `${turnId}-response`, text, failed: null, messageIds: [deliveryId] },
});
const waitUntilKnown = ["receipt-missing", "turn-ambiguous", "completion-unproven", "history-incomplete", "read-failed"];
const question = {
  itemId: "format", targets: ["main"],
  payload: { kind: "question", text: "내보내기 형식을 선택해 주세요", options: [
    { id: "csv", label: "CSV", impact: "스프레드시트용" },
    { id: "json", label: "JSON", impact: "구조 보존" },
  ] },
};

async function generation(f) {
  const row = await f.state();
  const match = marker.exec(row.detail);
  assert.ok(match, row.detail);
  const file = path.join(f.dir, "result-delivery", f.id, `${match[1]}.json`);
  const bytes = await readFile(file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), match[2]);
  return { file, row, bytes, value: JSON.parse(bytes) };
}

async function start(t, { withPushTarget = false, contract = 9 } = {}) {
  let now = Date.now();
  const probe = withPushTarget ? createRepoProbe() : null;
  const f = await fixture(t, { contract, now: () => now, probe });
  let pushTarget;
  if (probe) {
    await git(f.dir, ["init", "-q", "-b", "main"]);
    await git(f.dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
    await git(f.dir, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    pushTarget = { repository: await probe.repository(f.dir), remote: "origin", branch: "main",
      commit: (await git(f.dir, ["rev-parse", "HEAD"])).trim() };
  }
  const observations = new Map();
  f.port.readDeliveryTurn = async ({ deliveryId, ended }) => {
    const observed = observations.get(deliveryId);
    if (observed?.kind === "settled" && ended && ended.turnId !== observed.turnId) return waiting("turn-ambiguous");
    return observed ?? waiting("running");
  };
  const insideSend = new Map();
  const send = f.port.send;
  f.port.send = async (...args) => {
    const protectedRecord = await generation(f);
    insideSend.set(args[2], protectedRecord.value);
    await send(...args);
  };
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  const selected = await f.engine.selectExecutor(f.id, { ...choice, holdId });
  assert.equal(selected.ok, true, selected.detail);
  await f.settle();
  const w = await f.live();
  assert.equal(w.pending.stage, "sent");
  const { id: deliveryId } = w.pending;
  const priorSend = insideSend.get(deliveryId);
  assert.equal(priorSend.phase, "awaiting");
  assert.equal(priorSend.workflow.pending.stage, "sending");
  assert.equal(priorSend.deliveryHash, createHash("sha256").update(f.sent[0].prompt).digest("hex"));
  return { f, executor: w.execute.id, deliveryId, observations, insideSend, pushTarget, later: () => { now += 24 * 60 * 60_000; } };
}

function reviews(f) {
  return f.sent.filter(row => row.id === "A");
}

async function generationFiles(f) {
  return (await readdir(path.join(f.dir, "result-delivery", f.id))).filter(name => /^[1-9][0-9]*\.json$/.test(name)).sort();
}

const runFile = promisify(execFile);
const scripts = fileURLToPath(new URL("../../../scripts/", import.meta.url));
const busyWorkflowProbe = `
import json
import os
from pathlib import Path
import sys

scripts = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(scripts))
import public_runtime
assert Path(public_runtime.__file__).resolve() == scripts / 'public_runtime.py'

stale_generation = sys.argv[2] if len(sys.argv) > 2 else None
if stale_generation:
    state = Path(os.environ['PASEO_HOME']) / 'role-workflow/state.json'
    read_text = Path.read_text

    def read_before_promotion(file, *args, **kwargs):
        text = read_text(file, *args, **kwargs)
        if file == state:
            print('state-read', flush=True)
            assert sys.stdin.readline() == 'continue\\n'
        return text

    Path.read_text = read_before_promotion

try:
    blocked = public_runtime.busy_workflows(Path.home())
except ValueError as error:
    if not stale_generation or str(error) != f'Cannot read result-delivery generation {stale_generation}; update refused':
        raise
    print(json.dumps({'refused': str(error)}))
else:
    print(json.dumps({'blocked': blocked}))
`;

async function updaterProbe(f) {
  const home = path.join(f.dir, "home");
  const paseoHome = path.join(home, ".paseo");
  await mkdir(paseoHome, { recursive: true });
  await symlink(f.dir, path.join(paseoHome, "role-workflow"), "dir");
  await symlink(path.basename(f.file), path.join(f.dir, "state.json"));
  return staleGeneration => runFile("python3", ["-I", "-B", "-c", busyWorkflowProbe, scripts,
    ...(staleGeneration === undefined ? [] : [String(staleGeneration)])], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, PASEO_HOME: paseoHome }, timeout: 15_000,
  });
}

async function assertUpdaterBlock(probe, blocked) {
  const { stdout, stderr } = await probe();
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), { blocked });
}

async function assertStalePointerRefused(probe, number, promote) {
  const observation = probe(number);
  const lines = createInterface({ input: observation.child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      observation.then(() => assert.fail("the updater exited before reading the state")),
    ]);
    assert.equal(line, "state-read");
    await promote();
  } finally {
    observation.child.stdin.end("continue\n");
    lines.close();
  }
  const { stdout, stderr } = await observation;
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout.slice("state-read\n".length)), {
    refused: `Cannot read result-delivery generation ${number}; update refused`,
  });
}

test("usage-only saves retain one generation and keep both sides readable during pointer replacement", async t => {
  const { f, executor } = await start(t);
  const initial = (await generation(f)).value;
  const during = [];
  const after = [];
  const write = f.engine.store.write.bind(f.engine.store);
  f.engine.store.write = async db => {
    const previous = await generation(f);
    const next = marker.exec(db.workflows.find(row => row.id === f.id).detail);
    const nextPath = path.join(path.dirname(previous.file), `${next[1]}.json`);
    const nextBytes = await readFile(nextPath);
    assert.equal(createHash("sha256").update(nextBytes).digest("hex"), next[2]);
    assert.notEqual(nextPath, previous.file);
    during.push((await generationFiles(f)).length);
    await write(db);
    assert.deepEqual((await generation(f)).bytes, nextBytes);
    assert.deepEqual(await readFile(previous.file), previous.bytes);
  };
  for (const usage of [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08]) {
    f.agents.get(executor).usage = usage;
    await f.engine.tick();
    const { value } = await generation(f);
    assert.equal(value.workflow.execute.usage, usage);
    assert.deepEqual({ ...value, generation: initial.generation, workflow: {
      ...value.workflow, execute: { ...value.workflow.execute, usage: initial.workflow.execute.usage },
    } }, initial);
    after.push((await generationFiles(f)).length);
  }
  assert.deepEqual(after, Array(8).fill(1));
  assert.deepEqual(during, Array(8).fill(2));
  assert.equal(f.sent.length, 1);
});

test("four failed state writes preserve the active pointer and bound uncommitted generations", async t => {
  const { f, executor } = await start(t);
  const active = await generation(f);
  const write = f.engine.store.write.bind(f.engine.store);
  let failures = 0;
  f.engine.store.write = async db => {
    const match = marker.exec(db.workflows.find(row => row.id === f.id).detail);
    assert.ok(match);
    const proposed = `${match[1]}.json`;
    assert.notEqual(proposed, path.basename(active.file));
    assert.equal(createHash("sha256").update(await readFile(path.join(path.dirname(active.file), proposed))).digest("hex"), match[2]);
    assert.deepEqual(await generationFiles(f), [path.basename(active.file), proposed].sort());
    failures++;
    throw Object.assign(new Error("injected state write ENOSPC"), { code: "ENOSPC" });
  };
  for (const usage of [0.11, 0.12, 0.13, 0.14]) {
    f.agents.get(executor).usage = usage;
    await assert.rejects(() => f.engine.tick(), { code: "ENOSPC" });
    assert.deepEqual((await generation(f)).bytes, active.bytes);
    assert.ok((await generationFiles(f)).length <= 2);
  }
  assert.equal(failures, 4);
  assert.equal(f.sent.length, 1);

  f.engine.store.write = write;
  await f.engine.tick();
  const committed = await generation(f);
  assert.equal(committed.value.workflow.execute.usage, 0.14);
  assert.deepEqual(await generationFiles(f), [path.basename(committed.file)]);
  assert.equal(f.sent.length, 1);
});

for (const source of ["tick", "hook", "deferred failure"]) {
  test(`a successful review send stays protected until ${source} observes its receipt after restart`, async t => {
    const { f, executor, deliveryId, observations, later } = await start(t);
    const send = f.port.send;
    const history = f.port.history;
    let failRead = false;
    f.port.send = async (...args) => {
      await send(...args);
      if (args[0] === "A") f.histories.delete("A");
    };
    f.port.history = async (...args) => {
      if (args[0] === "A" && failRead) throw new Error("timeline unavailable");
      return history(...args);
    };
    observations.set(deliveryId, matched(deliveryId));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
    assert.equal(reviews(f).length, 1);
    const { messageId, prompt } = reviews(f)[0];
    const sentWithoutReceipt = (await generation(f)).value;
    assert.equal(sentWithoutReceipt.phase, "forwarding");
    assert.equal(sentWithoutReceipt.reviewDeliveryId, messageId);
    assert.equal(sentWithoutReceipt.workflow.pending.stage, "sending");
    assert.match(sentWithoutReceipt.workflow.detail, /전달 확인 대기.*receipt-missing/);

    if (source === "deferred failure") await f.engine.deferredFailure("A", "review-failed", "정확한 검토 오류");
    await f.restart();
    failRead = true;
    later();
    await f.engine.tick();
    failRead = false;
    assert.equal((await generation(f)).value.workflow.pending.stage, "sending");
    assert.equal(reviews(f).length, 1);

    if (source === "tick") {
      f.histories.set("A", { text: "", key: "", failed: null, messageIds: [messageId] });
      later();
      await f.engine.tick();
    } else if (source === "deferred failure") {
      f.histories.set("A", { text: "", key: "failed-review-response", failed: "정확한 검토 오류", messageIds: [messageId],
        turnId: "review-failed", messageTurns: { [messageId]: "review-failed" } });
      later();
      await f.engine.tick();
      assert.equal((await f.live()).status, "paused");
      assert.match((await f.live()).detail, /정확한 검토 오류/);
    } else {
      const readBack = { text: block("input"), key: "review-turn", failed: null, messageIds: ["rehydrated-id"],
        maintenanceId: "rehydrated-id", request: prompt };
      f.histories.set("A", { ...readBack, request: `${prompt}\nchanged` });
      f.agents.get("A").status = "idle";
      await f.engine.ended("A", readBack.key, readBack.text, null, "", false, readBack.request, false, readBack.messageIds);
      assert.equal((await generation(f)).value.workflow.pending.stage, "sending");
      f.histories.set("A", readBack);
      await f.engine.ended("A", readBack.key, readBack.text, null, "", false, readBack.request, false, readBack.messageIds);
    }
    assert.equal(marker.test((await f.state()).detail), false);
    await f.restart();
    await f.engine.tick();
    assert.equal(reviews(f).length, 1);
    assert.match((await f.live()).lastResult, /원래 결과/);
  });
}

test("the exact delivery stays active on each unproven read and forwards the original result once", async t => {
  const { f, executor, deliveryId, observations, insideSend, later } = await start(t);
  f.agents.get(executor).status = "idle";
  const previous = await f.live();
  const processed = [...previous.processed];
  f.histories.set(executor, { key: "unrelated", turnId: "other-turn", text: block("result", { summary: "후속 성공" }), failed: null, messageIds: [deliveryId] });
  for (const reason of waitUntilKnown) {
    observations.set(deliveryId, waiting(reason));
    later();
    await f.engine.tick();
    const row = (await f.engine.list()).workflows[0];
    assert.equal(row.status, "active");
    assert.match(row.detail, new RegExp(`구현 결과 확인 대기.*${reason}`));
    const w = await f.live();
    assert.equal(w.pending.id, deliveryId);
    assert.equal(w.pending.stage, "sent");
    assert.equal(w.asker, null);
    assert.equal(w.lastResult, "");
    assert.deepEqual(w.processed, processed);
    assert.equal(f.sent.length, 1);
  }
  observations.set(deliveryId, matched(deliveryId));
  await f.engine.deliveryEnded(executor, { turnId: "other-turn", outcome: "failed" }, { message: "unrelated error" });
  assert.equal(reviews(f).length, 0);
  await f.restart();
  await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  assert.equal(reviews(f).length, 1);
  const during = insideSend.get(reviews(f)[0].messageId);
  assert.equal(during.phase, "forwarding");
  assert.equal(during.reviewDeliveryId, reviews(f)[0].messageId);
  assert.ok(during.workflow.processed.includes("original-turn-response"));
  assert.match(during.workflow.lastResult, /원래 결과/);
  assert.doesNotMatch(during.workflow.lastResult, /후속 성공|unrelated error/);
  assert.equal(marker.test((await f.state()).detail), false);
  await f.restart();
  await f.engine.deliveryEnded(executor, { turnId: "other-turn", outcome: "completed" });
  await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  await f.engine.tick();
  assert.equal(reviews(f).length, 1);
  assert.equal(f.sent.filter(row => row.id === executor).length, 1);
});

for (const outcome of ["failed", "canceled"]) {
  test(`the original ${outcome} event is recorded, while a different event's error remains excluded`, async t => {
    const { f, executor, deliveryId, observations } = await start(t);
    f.agents.get(executor).status = "idle";
    observations.set(deliveryId, matched(deliveryId, "", "original-turn", outcome));
    await f.engine.deliveryEnded(executor, { turnId: "other-turn", outcome }, { message: "다른 턴 오류" });
    assert.equal((await f.live()).status, "active");
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome }, { message: "정확한 오류", code: "test" });
    const row = (await f.engine.list()).workflows[0];
    assert.equal(row.status, outcome === "failed" ? "paused" : "needs_input");
    if (outcome === "failed") assert.match(row.detail, /정확한 오류/);
    assert.doesNotMatch(row.detail, /다른 턴 오류/);
    assert.equal(reviews(f).length, 0);
    assert.equal(f.sent.length, 1);
  });
}

for (const base of ["d2d597994b0f58059dd89c1974ddfe8d5220d78f", "8fc147b14d774a4c6e718fb5f3ecffcfd644854e"]) {
  test(`guarded generations round trip through ${base.slice(0, 7)} with other work and user files intact`, async t => {
    const previous = await previousBuild(base);
    t.after(() => previous.dispose());
    const { f, executor, deliveryId, observations, later } = await start(t);
    const userFile = path.join(f.dir, "user-owned.txt");
    await writeFile(userFile, "preserve this\n");
    const otherAgent = { ...f.agents.get("A"), id: "other", workspaceId: "other-space", cwd: path.join(f.dir, "other") };
    f.agents.set(otherAgent.id, otherAgent);
    const other = await f.engine.enroll(otherAgent, f.config, {}, "general", true, 10);

    async function throughOld(phase) {
      const before = await generation(f);
      assert.equal(before.value.phase, phase);
      const count = f.sent.length;
      await f.restart(undefined, previous.WorkflowEngine);
      await f.engine.tick();
      await f.engine.ended(executor, "old-hook", exactResult, null, "", false, "", false, [deliveryId]);
      await assert.rejects(() => f.engine.control(f.id, "resume"), /예전 병렬개발/);
      await f.engine.control(other, "pause");
      assert.equal(f.sent.length, count);
      assert.equal(await readFile(userFile, "utf8"), "preserve this\n");
      assert.deepEqual(await readFile(before.file), before.bytes);
      assert.equal((await f.state()).detail, before.row.detail);
      await f.restart();
      const rows = (await f.engine.list()).workflows;
      assert.equal(rows.find(row => row.id === f.id).executeAgentId, executor);
      assert.equal(rows.find(row => row.id === f.id).retired, false);
      assert.equal(rows.find(row => row.id === other).status, "paused");
      assert.deepEqual(await generationFiles(f), [path.basename(before.file)]);
    }

    await throughOld("awaiting");
    await f.engine.control(f.id, "pause");
    f.agents.get(executor).status = "idle";
    observations.set(deliveryId, matched(deliveryId));
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
    assert.equal((await f.live()).inbox.key, "original-turn-response");
    await throughOld("captured");
    f.agents.get("A").status = "running";
    await f.engine.control(f.id, "resume");
    await throughOld("forwarding");
    f.agents.get("A").status = "idle";
    const send = f.port.send;
    let attempted;
    f.port.send = async (agentId, prompt, messageId) => {
      attempted = messageId;
      throw new Error("transmission receipt unavailable");
    };
    await f.engine.tick();
    assert.equal((await generation(f)).value.workflow.pending.stage, "sending");
    await throughOld("forwarding");
    await assert.rejects(() => f.engine.control(f.id, "resend"), /보호 중인 전달/);
    later();
    await f.engine.tick();
    assert.equal((await f.live()).pending.id, attempted);
    assert.equal(reviews(f).length, 0);
    f.port.send = send;
    // The one attempt reached the other conversation. Rehydrate its receipt without a second send.
    f.sent.push({ id: "A", messageId: attempted, prompt: "첫 전송으로 도착한 결과 검토" });
    f.histories.set("A", { text: "", key: "", failed: null, messageIds: [attempted] });
    later();
    await f.engine.tick();
    assert.equal(reviews(f).length, 1);
    assert.equal(marker.test((await f.state()).detail), false);
    assert.match((await f.live()).lastResult, /원래 결과/);
  });

  test(`open, answered and received coordination survive ${base.slice(0, 7)} and apply once`, async t => {
    const previous = await previousBuild(base);
    t.after(() => previous.dispose());
    const { f, executor, deliveryId, observations } = await start(t);
    const cards = [];
    f.port.showCoordinationCard = async (agentId, key) => { cards.push({ agentId, ...key }); };
    f.port.steer = async () => "unsupported";
    const data = async () => (await f.engine.list()).workflows.find(row => row.id === f.id).coordination[0];
    async function throughOld(stage) {
      const count = f.sent.length;
      const original = await data();
      const { bytes, file } = await generation(f);
      assert.equal(original.stage, stage);
      await f.restart(undefined, previous.WorkflowEngine);
      await f.engine.tick();
      await f.engine.ended(executor, "legacy-answer", exactResult, null);
      assert.equal(f.sent.length, count);
      assert.deepEqual(await readFile(file), bytes);
      await f.restart();
      assert.deepEqual(await data(), original);
    }

    const rejected = await f.engine.coordinationSubmit("A", { itemId: "outside", targets: ["main"],
      repository: "/unauthorized-folder", payload: { kind: "supplement", text: "범위 밖 요청" } });
    assert.equal(rejected.ok, false);
    const register = block("input", { coordination: { kind: "register", submit: question } });
    observations.set(deliveryId, matched(deliveryId, register));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
    assert.equal(cards.length, 1);
    await throughOld("open");
    await f.engine.tick();
    assert.equal(cards.length, 1);
    assert.equal(f.sent.length, 1);

    const { approvalId, instructionId, itemId } = await data();
    const answer = { approvalId, instructionId, itemId, replyId: "owner-reply", value: { optionId: "csv" } };
    assert.equal((await f.engine.coordinationAnswer(f.id, { ...answer, approvalId: "previous-approval" })).ok, false);
    f.agents.get(executor).status = "running";
    assert.equal((await f.engine.coordinationAnswer(f.id, answer)).ok, true);
    assert.equal((await f.engine.coordinationAnswer(f.id, answer)).ok, true);
    await f.engine.tick();
    await throughOld("ready");
    assert.equal(f.sent.length, 1);

    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId: "independent-boundary", outcome: "completed" });
    const item = await data();
    assert.equal(item.stage, "sent");
    const wake = f.sent[1];
    assert.equal(wake.messageId, item.deliveryId);
    assert.match(wake.prompt, /사용자 답변: CSV/);
    assert.equal((await f.engine.coordinationAck("A", { itemId, deliveryId: item.deliveryId })).ok, false);
    assert.equal((await f.engine.coordinationAck(executor, { itemId, deliveryId: item.deliveryId })).ok, true);
    await throughOld("received");
    assert.equal((await f.engine.coordinationAck(executor, { itemId, deliveryId: item.deliveryId, applied: true })).ok, true);
    assert.equal((await f.engine.coordinationAck(executor, { itemId, deliveryId: item.deliveryId, applied: true })).ok, true);
    assert.equal(reviews(f).length, 0);
    observations.set(wake.messageId, matched(wake.messageId, exactResult, "wake-turn"));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId: "wake-turn", outcome: "completed" });
    await f.restart();
    assert.equal((await data()).stage, "applied");
    assert.deepEqual((await data()).answer.value, { optionId: "csv" });
    assert.equal(f.sent.filter(row => row.id === executor).length, 2);
    assert.equal(reviews(f).length, 1);
  });
}

test("a missing generation leaves the original marker and exposes a recovery hold to list, tick and hook", async t => {
  const { f, executor } = await start(t);
  const { file, row } = await generation(f);
  await rm(file);
  const engine = new WorkflowEngine(f.file, f.port);
  t.after(() => engine.close());
  await engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  await engine.tick();
  const view = (await engine.list()).workflows[0];
  assert.match(view.detail, /전달 복구 확인 필요/);
  assert.equal(view.status, "needs_input");
  assert.equal(view.executeAgentId, null);
  assert.equal(marker.exec((await f.state()).detail)[0], marker.exec(row.detail)[0]);
  assert.equal(f.sent.length, 1);
});

// REQ-69E0-05: a delivery whose protected record cannot be restored is a recovery hold, not a retired parallel task.
for (const contract of [9, 10])
  test(`REQ-05.AC-01-T1: contract ${contract} with a damaged delivery journal asks for delivery recovery, not retirement`, async t => {
    const { f } = await start(t, { contract });
    const { file, row } = await generation(f);
    await writeFile(file, "{ damaged");
    const engine = new WorkflowEngine(f.file, f.port);
    t.after(() => engine.close());
    const view = (await engine.list()).workflows.find(entry => entry.id === f.id);
    assert.equal(view.retired, false);
    assert.match(view.detail, /^전달 복구 확인 필요/);
    const notRetired = error => /전달 복구 확인 필요/.test(error.message) && !/예전 병렬개발/.test(error.message);
    await assert.rejects(() => engine.control(f.id, "resume"), notRetired);
    await assert.rejects(() => engine.control(f.id, "pause"), notRetired);
    for (const refused of [await engine.selectExecutor(f.id, { ...choice, start: true }), await engine.selectMode(f.id, "general")]) {
      assert.equal(refused.ok, false);
      assert.doesNotMatch(refused.detail, /예전 병렬개발/);
    }
    await engine.tick();
    assert.equal(f.sent.length, 1, "nothing is driven while the delivery waits for recovery");
    // An earlier build still reads the same safe wait: the guard planner and the original marker stay on disk.
    const stored = await f.state();
    assert.equal(stored.plan.id, `rollback-guard:${f.id}:plan`);
    assert.equal(marker.exec(stored.detail)[0], marker.exec(row.detail)[0]);
  });

test("REQ-05.AC-02-T1: a recorded contract 8·9 parallel task is still retired", async t => {
  const { f } = await start(t);
  await f.engine.close();
  const snapshot = JSON.parse(await readFile(f.file, "utf8"));
  const parallel = { ...structuredClone(snapshot.workflows[0]), id: "parallel-task", detail: "예전 병렬개발", parallel: { enabled: true } };
  snapshot.workflows.push(parallel);
  await writeFile(f.file, JSON.stringify(snapshot));
  const engine = new WorkflowEngine(f.file, f.port);
  t.after(() => engine.close());
  const view = (await engine.list()).workflows.find(entry => entry.id === parallel.id);
  assert.equal(view.retired, true);
  await assert.rejects(() => engine.control(parallel.id, "resume"), /예전 병렬개발/);
});

test("an unreferenced captured generation cannot advance the workflow after a failed pointer write", async t => {
  const { f, executor, deliveryId, observations, later } = await start(t);
  const write = f.engine.store.write.bind(f.engine.store);
  let orphan;
  let previous;
  f.engine.store.write = async db => {
    const mark = marker.exec(db.workflows[0].detail);
    const file = path.join(f.dir, "result-delivery", f.id, `${mark[1]}.json`);
    const candidate = JSON.parse(await readFile(file, "utf8"));
    if (candidate.phase === "captured") {
      orphan = file;
      previous = await generation(f);
      throw new Error("interrupted state pointer change");
    }
    await write(db);
  };
  f.agents.get(executor).status = "idle";
  observations.set(deliveryId, matched(deliveryId));
  await assert.rejects(() => f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" }), /interrupted state pointer change/);
  assert.ok(orphan);
  assert.equal(previous.value.phase, "awaiting");
  assert.deepEqual((await generation(f)).bytes, previous.bytes);
  assert.deepEqual(await generationFiles(f), [previous.file, orphan].map(file => path.basename(file)).sort());
  assert.equal(reviews(f).length, 0);
  observations.set(deliveryId, waiting("completion-unproven"));
  await f.restart();
  assert.deepEqual((await generation(f)).bytes, previous.bytes);
  assert.deepEqual(await generationFiles(f), [path.basename(previous.file)]);
  await f.engine.tick();
  assert.equal((await f.live()).lastResult, "");
  assert.equal(reviews(f).length, 0);
  observations.set(deliveryId, matched(deliveryId));
  later();
  await f.engine.tick();
  assert.equal(reviews(f).length, 1);
  assert.equal(marker.test((await f.state()).detail), false);
});

test("restart after pointer promotion restores the new generation and removes the old one", async t => {
  const { f, executor, deliveryId, observations } = await start(t);
  const initial = await generation(f);
  f.engine.resultJournal.prune = async () => { throw new Error("interrupted cleanup after active pointer promotion"); };
  f.agents.get(executor).usage = 0.04;
  await f.engine.tick();
  const promoted = await generation(f);
  assert.notEqual(promoted.file, initial.file);
  assert.equal(promoted.value.workflow.execute.usage, 0.04);
  assert.deepEqual(await readFile(initial.file), initial.bytes);
  assert.deepEqual(await generationFiles(f), [initial.file, promoted.file].map(file => path.basename(file)).sort());
  await f.restart();
  assert.deepEqual((await generation(f)).bytes, promoted.bytes);
  assert.deepEqual(await generationFiles(f), [path.basename(promoted.file)]);
  assert.equal(reviews(f).length, 0);

  observations.set(deliveryId, matched(deliveryId));
  f.agents.get(executor).status = "idle";
  await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  await f.restart();
  await f.engine.tick();
  assert.equal(reviews(f).length, 1);
  assert.match(reviews(f)[0].prompt, /승인한 구현의 원래 결과/);
  assert.equal(marker.test((await f.state()).detail), false);
  assert.deepEqual(await generationFiles(f), []);
});

test("the first turn hook after restart restores the delivery and no cleanup gap can replay it", async t => {
  const { f, executor, deliveryId, observations } = await start(t);
  await f.engine.close();
  const fromHook = new WorkflowEngine(f.file, f.port);
  t.after(() => fromHook.close());
  const prune = fromHook.resultJournal.prune.bind(fromHook.resultJournal);
  let beforeRelease;
  fromHook.resultJournal.prune = async (id, active) => {
    if (active) {
      beforeRelease = await generation(f);
      await prune(id, active);
      return;
    }
    throw new Error("interrupted generation cleanup after release");
  };
  observations.set(deliveryId, matched(deliveryId));
  f.agents.get(executor).status = "idle";
  await fromHook.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  assert.equal(marker.test((await f.state()).detail), false);
  assert.deepEqual(await readFile(beforeRelease.file), beforeRelease.bytes);
  await fromHook.close();
  const fromTick = new WorkflowEngine(f.file, f.port);
  t.after(() => fromTick.close());
  await fromTick.tick();
  assert.equal(reviews(f).length, 1);
  assert.equal((await fromTick.db()).workflows[0].processed.filter(key => key === "original-turn-response").length, 1);
  assert.deepEqual(await generationFiles(f), []);
});

test("restoration opens the protected workflow before its existing follow-up and leaves a true retired guard untouched", async t => {
  const { f, executor } = await start(t);
  const doc = path.join(f.dir, "follow-up.md");
  await writeFile(doc, "다음 범위 검토\n");
  await f.say("", "plan", { next: "별도 후속 작업", followUpReview: { documents: [doc], scope: "within" } });
  const shadow = await generation(f);
  assert.equal(shadow.value.workflow.followUp.stage, "blocked");
  const snapshot = JSON.parse(await readFile(f.file, "utf8"));
  const retired = { ...shadow.row, id: "retired-test", detail: "기존 은퇴 기록", plan: { ...shadow.row.plan, id: "rollback-guard:retired-test:plan" } };
  snapshot.workflows.push(retired);
  await f.restart(snapshot);
  const rows = (await f.engine.list()).workflows;
  const restored = rows.find(row => row.id === f.id);
  assert.equal(restored.executeAgentId, executor);
  assert.equal(restored.retired, false);
  assert.equal(restored.followUp.stage, "blocked");
  assert.equal(rows.find(row => row.id === retired.id).retired, true);
  await f.engine.tick();
  assert.equal(f.sent.length, 1);
  assert.equal((await generation(f)).value.workflow.followUp.version.hash, shadow.value.workflow.followUp.version.hash);
});

test("timeline card publication failure and retry refer to the same durable question", async t => {
  const { f, executor } = await start(t);
  let fails = true;
  const cards = [];
  f.port.showCoordinationCard = async (agentId, key) => {
    cards.push({ agentId, key });
    if (fails) throw new Error("timeline unavailable");
  };
  assert.equal((await f.engine.coordinationSubmit(executor, question)).ok, true);
  await f.engine.tick();
  const view = async () => (await f.engine.list()).workflows[0];
  const before = await view();
  assert.equal(before.coordination[0].stage, "open");
  assert.deepEqual(before.coordinationCardPending, before.coordinationCardFailed);
  assert.equal(before.coordinationCardPending.length, 1);
  assert.equal(f.sent.length, 1);
  await f.restart();
  assert.deepEqual((await view()).coordinationCardFailed, before.coordinationCardFailed);
  fails = false;
  await f.engine.tick();
  assert.deepEqual((await view()).coordinationCardPending, []);
  assert.deepEqual((await view()).coordinationCardFailed, []);
  for (const card of cards) assert.deepEqual(card, { agentId: "A", key: before.coordinationCardPending[0] });
});

test("plain product input receives one structured repair and waits across restart", async t => {
  const { f, executor, deliveryId, observations, later } = await start(t);
  const body = "書き出し形式は CSV と JSON のどちらにしますか？";
  const input = `${body}\n${block("input", { summary: "input", next: "" })}`;
  observations.set(deliveryId, matched(deliveryId, input, "language-independent-input"));
  f.agents.get(executor).status = "idle";
  await f.engine.deliveryEnded(executor, { turnId: "language-independent-input", outcome: "completed" });
  assert.equal(f.sent.length, 2);
  const repair = f.sent[1];
  assert.match(repair.prompt, /구조화.*coordination_submit/);
  const first = await f.live();
  assert.equal(first.status, "active");
  assert.equal(first.asker, null);
  assert.equal(first.pending.id, deliveryId);

  const previous = await previousBuild("c19f6275868e99c12a620171895b68378c163dc3");
  t.after(() => previous.dispose());
  const { file, bytes } = await generation(f);
  await f.restart(undefined, previous.WorkflowEngine);
  await f.engine.tick();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(await readFile(file), bytes);

  await f.restart();
  observations.set(repair.messageId, matched(repair.messageId, input, "still-plain-input"));
  f.agents.get(executor).status = "idle";
  await f.engine.deliveryEnded(executor, { turnId: "still-plain-input", outcome: "completed" });
  await f.restart();
  later();
  await f.engine.tick();
  const waiting = await f.live();
  assert.equal(waiting.status, "active");
  assert.equal(waiting.asker, null);
  assert.match(waiting.detail, /구조화된.*등록을 기다립니다/);
  assert.equal(f.sent.length, 2);
});

test("a new tool-registered question resolves the repair budget while a duplicate does not", async t => {
  const { f, executor, deliveryId, observations } = await start(t);
  f.port.showCoordinationCard = async () => {};
  const plain = text => block("input", { summary: "input", next: text });
  const finish = async (id, text, turnId) => {
    observations.set(id, matched(id, text, turnId));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId, outcome: "completed" });
  };
  await finish(deliveryId, plain("CSV or JSON?"), "unstructured-format");
  assert.equal(f.sent.length, 2);
  const repair = f.sent[1];
  assert.equal((await f.engine.coordinationSubmit(executor, question)).ok, true);
  await finish(repair.messageId, block("input", { coordination: { kind: "checkpoint" } }), "registered-format");

  const item = (await f.engine.list()).workflows[0].coordination[0];
  const { approvalId, instructionId, itemId } = item;
  assert.equal((await f.engine.coordinationAnswer(f.id, {
    approvalId, instructionId, itemId, replyId: "format-answer", value: { optionId: "csv" },
  })).ok, true);
  await f.engine.tick();
  assert.equal(f.sent.length, 3);
  const ack = { itemId, deliveryId: f.sent[2].messageId };
  assert.equal((await f.engine.coordinationAck(executor, ack)).ok, true);
  assert.equal((await f.engine.coordinationAck(executor, { ...ack, applied: true })).ok, true);
  const layout = plain("Wide or compact?");
  await finish(ack.deliveryId, layout, "unstructured-layout");
  assert.equal(f.sent.length, 4);
  assert.match(f.sent[3].prompt, /구조화/);

  assert.equal((await f.engine.coordinationSubmit(executor, question)).ok, true);
  await finish(f.sent[3].messageId, layout, "still-unstructured-layout");
  await f.engine.tick();
  assert.equal(f.sent.length, 4);
  assert.match((await f.live()).detail, /구조화된.*등록을 기다립니다/);
});

for (const legacy of [
  { name: "empty legacy input", text: () => block("input", { summary: "input", next: "" }) },
  { name: "plugin push approval", withPushTarget: true, text: target => block("input", {
    summary: "Review the approved target", next: "/push", pushTargets: [target],
  }) },
  { name: "standalone push target metadata", withPushTarget: true, text: target =>
    `푸시대상: ${JSON.stringify([target])}\n${block("input", { next: "/push" })}` },
  { name: "provider permission", permission: true, text: () => block("input", { next: "Allow this operation?" }) },
]) {
  test(`a structured repair leaves ${legacy.name} on its original input path`, async t => {
    const { f, executor, deliveryId, observations, pushTarget } = await start(t, legacy);
    observations.set(deliveryId, matched(deliveryId, legacy.text(pushTarget)));
    f.agents.get(executor).status = "idle";
    f.agents.get(executor).permission = !!legacy.permission;
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
    const w = await f.live();
    assert.equal(w.asker, "execute");
    assert.equal(w.status, "needs_input");
    assert.equal(f.sent.length, 1);
    if (pushTarget) assert.deepEqual(w.pushTargets, [pushTarget]);
  });
}

for (const [name, reported] of [
  ["notification channel", () => ({ next: "알림은 모바일 푸시로 할까요, 이메일로 할까요?" })],
  ["missing commit", target => ({ pushTargets: [{ ...target, commit: "a".repeat(40) }] })],
  ["unknown repository", target => ({ pushTargets: [{ ...target, repository: path.join(target.repository, "missing") }] })],
]) {
  test(`a product question needs repair with ${name} and no valid Git approval target`, async t => {
    const { f, executor, deliveryId, observations, pushTarget } = await start(t, { withPushTarget: true });
    const input = block("input", { next: "Should the app request push permission or deliver notifications by email?", ...reported(pushTarget) });
    observations.set(deliveryId, matched(deliveryId, input));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
    const w = await f.live();
    assert.equal(w.asker, null);
    assert.equal(w.status, "active");
    assert.deepEqual(w.pushTargets, []);
    assert.equal(w.pushApprovalPending, false);
    assert.equal(f.sent.length, 2);
    assert.match(f.sent[1].prompt, /구조화.*coordination_submit/);
  });
}

for (const [name, completion, stale, repair] of [
  ["the current preview", true, false, false],
  ["an unrelated question while a preview exists", false, false, true],
  ["an obsolete preview", true, true, true],
]) {
  test(`protected input distinguishes ${name}`, async t => {
    const { f, executor, deliveryId, observations, pushTarget } = await start(t, { withPushTarget: true });
    const runner = new ManagedPushRunner(path.join(f.dir, "pushes"));
    const w = await f.live();
    w.pushTargets = [pushTarget];
    w.progress = "done";
    w.managedPush = await runner.prepare(f.id, w.pushEpoch, [pushTarget]);
    if (stale) w.pushEpoch++;
    const text = completion
      ? `작업상태: 완료\n${block("input", { next: "/push" })}`
      : block("input", { next: "Should the app request push permission or deliver notifications by email?" });
    observations.set(deliveryId, matched(deliveryId, text));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
    assert.equal(w.asker, repair ? null : "execute");
    assert.equal(w.status, repair ? "active" : "needs_input");
    assert.equal(f.sent.length, repair ? 2 : 1);
    if (repair) assert.match(f.sent[1].prompt, /구조화.*coordination_submit/);
    assert.deepEqual(w.pushTargets, [pushTarget]);
    assert.equal(w.managedPush.state, "prepared");
  });
}

test("distinct question continuations, their replies, and the original result survive restart independently", async t => {
  const { f, executor, deliveryId, observations, later } = await start(t);
  const cards = [];
  f.port.showCoordinationCard = async (_agentId, key) => cards.push(key.itemId);
  const second = { ...question, itemId: "layout", payload: { ...question.payload, text: "레이아웃 선택" } };
  const register = submit => block("input", { coordination: { kind: "register", submit, continueIndependent: true } });
  const list = async () => (await f.engine.list()).workflows.find(row => row.id === f.id).coordination;
  const answer = async id => {
    const { approvalId, instructionId, itemId } = (await list()).find(item => item.itemId === id);
    const reply = { approvalId, instructionId, itemId, replyId: `answer-${id}`, value: { optionId: "csv" } };
    assert.equal((await f.engine.coordinationAnswer(f.id, reply)).ok, true);
    assert.equal((await f.engine.coordinationAnswer(f.id, reply)).ok, true);
    await f.settle();
  };
  const finish = async (id, text, turnId) => {
    observations.set(id, matched(id, text, turnId));
    f.agents.get(executor).status = "idle";
    await f.engine.deliveryEnded(executor, { turnId, outcome: "completed" });
    await f.settle();
  };

  await finish(deliveryId, register(question), "ask-format");
  assert.equal(f.sent.length, 2);
  const firstContinue = f.sent[1].messageId;
  await f.restart();
  await f.engine.deliveryEnded(executor, { turnId: "ask-format", outcome: "completed" });
  assert.equal(f.sent.length, 2);
  await finish(firstContinue, register(second), "ask-layout");
  assert.equal(f.sent.length, 3);
  assert.deepEqual(cards, ["format", "layout"]);
  const secondContinue = f.sent[2].messageId;

  await answer("format");
  assert.equal(f.sent.length, 3);
  // A replay of the same question in a different lifecycle turn does not queue more work.
  await finish(secondContinue, register(question), "repeat-format");
  const [format, layout] = await list();
  assert.equal(f.sent.length, 4);
  assert.equal(f.sent[3].messageId, format.deliveryId);
  assert.deepEqual(cards, ["format", "layout"]);
  const formatAck = { kind: "ack", ack: { itemId: format.itemId, deliveryId: format.deliveryId, applied: true } };
  await finish(format.deliveryId, block("input", { coordination: formatAck }), "apply-format");

  await f.restart();
  later();
  // WAIT and duplicate lifecycle notifications preserve the open second question.
  await f.engine.deliveryEnded(executor, { turnId: "apply-format", outcome: "completed" });
  await f.engine.tick();
  assert.equal(f.sent.length, 4);
  assert.deepEqual((await list()).map(item => item.stage), ["applied", "open"]);
  assert.equal((await f.live()).pending.id, deliveryId);
  assert.equal((await f.live()).asker, null);

  await answer(layout.itemId);
  const reply = f.sent[4];
  assert.equal(reply.messageId, (await list())[1].deliveryId);
  const layoutAck = { kind: "ack", ack: { itemId: layout.itemId, deliveryId: reply.messageId, applied: true } };
  await finish(reply.messageId, block("result", { summary: "검증된 실제 구현", coordination: layoutAck }), "actual-result");
  await f.restart();
  await f.engine.tick();
  assert.equal(f.sent.filter(row => row.id === executor).length, 5);
  assert.equal(reviews(f).length, 1);
  assert.match((await f.live()).lastResult, /검증된 실제 구현/);
  const finished = await list();
  assert.deepEqual(finished.map(item => item.stage), ["applied", "applied"]);
  const locker = path.join(f.dir, "result-delivery", f.id);
  const history = await generationFiles(f);
  assert.equal(history.length, 1);
  const historyPath = path.join(locker, history[0]);
  const historyBytes = await readFile(historyPath);
  const historyRecord = JSON.parse(historyBytes);
  assert.equal(historyRecord.ended, true);
  const previous = await previousBuild("c19f6275868e99c12a620171895b68378c163dc3");
  t.after(() => previous.dispose());
  await f.restart(undefined, previous.WorkflowEngine);
  assert.deepEqual(await list(), finished);

  await f.restart();
  await f.say("", "plan", { next: "후속 구현" });
  const active = await generation(f);
  assert.ok(active.value.generation > historyRecord.generation);
  assert.notEqual(active.value.deliveryId, historyRecord.deliveryId);
  assert.deepEqual(await readFile(historyPath), historyBytes);
  const baseline = await previousBuild("594b5482ae39636fa57074777669cd3cc9af64a2");
  t.after(() => baseline.dispose());
  await f.restart(undefined, baseline.WorkflowEngine);
  assert.deepEqual(await list(), finished);
  assert.deepEqual((await generation(f)).bytes, active.bytes);

  // Seed the independently reproduced legacy ordering and an uncommitted end of the active delivery.
  const legacyHistory = { ...historyRecord, generation: 37 };
  const legacyActive = { ...active.value, generation: 33 };
  const orphanEnd = { ...legacyHistory, generation: 38, deliveryId: active.value.deliveryId };
  const legacyFile = path.join(locker, "37.json");
  const legacyActiveFile = path.join(locker, "33.json");
  const legacyHistoryBytes = Buffer.from(JSON.stringify(legacyHistory));
  const legacyActiveBytes = Buffer.from(JSON.stringify(legacyActive));
  await rm(historyPath);
  await rm(active.file);
  await writeFile(legacyFile, legacyHistoryBytes);
  await writeFile(legacyActiveFile, legacyActiveBytes);
  await writeFile(path.join(locker, "38.json"), JSON.stringify(orphanEnd));
  const legacyState = JSON.parse(await readFile(f.file, "utf8"));
  legacyState.workflows.find(row => row.id === f.id).detail = active.row.detail.replace(marker,
    `[result-delivery:v1:33:${createHash("sha256").update(legacyActiveBytes).digest("hex")}]`);
  await f.restart(legacyState);
  assert.deepEqual(await list(), finished);
  assert.deepEqual(await generationFiles(f), ["33.json", "37.json"]);

  const probe = await updaterProbe(f);
  const blocked = [active.row.number];
  await assertUpdaterBlock(probe, blocked);
  const write = f.engine.store.write.bind(f.engine.store);
  let replacements = 0;
  f.engine.store.write = async db => {
    const previous = await generation(f);
    const proposed = marker.exec(db.workflows.find(row => row.id === f.id).detail);
    assert.ok(proposed);
    assert.ok(Number(proposed[1]) > 37);
    assert.notEqual(proposed[1], String(previous.value.generation));
    assert.deepEqual(await generationFiles(f), ["37.json", path.basename(previous.file), `${proposed[1]}.json`].sort());
    await assertUpdaterBlock(probe, blocked);
    await write(db);
    assert.deepEqual(await readFile(previous.file), previous.bytes);
    assert.equal((await generation(f)).value.generation, Number(proposed[1]));
    await assertUpdaterBlock(probe, blocked);
    replacements++;
  };
  const saveDiagnostic = async n => {
    const recoveryDiagnostics = { current: null, recent: [{
      eventKey: "fixture-delivery:fixture-failure", category: "ordinary", observedAt: 1_700_000_000_000,
      decision: "recover", reason: "matched-receipt", receivedAt: 1_700_000_000_000 + n,
      closed: true, unattended: false, duplicate: false, manuallyRedelivered: false,
    }] };
    await f.engine.serial(async () => {
      (await f.live()).recoveryDiagnostics = recoveryDiagnostics;
      await f.engine.save();
    });
    const saved = await generation(f);
    assert.deepEqual(saved.value, { ...legacyActive, generation: saved.value.generation,
      workflow: { ...legacyActive.workflow, recoveryDiagnostics } });
    assert.deepEqual(await generationFiles(f), ["37.json", path.basename(saved.file)].sort());
    assert.deepEqual(await readFile(legacyFile), legacyHistoryBytes);
    await assertUpdaterBlock(probe, blocked);
  };
  await assertStalePointerRefused(probe, 33, () => saveDiagnostic(1));
  await assertUpdaterBlock(probe, blocked);
  for (const n of [2, 3, 4]) await saveDiagnostic(n);
  assert.equal(replacements, 4);

  const sentBeforeRollback = structuredClone(f.sent);
  const rollback = await previousBuild("98816af4e7bc5317ecba0a6fda72693c8db4177b");
  t.after(() => rollback.dispose());
  for (const [name, build] of [["594b548", baseline], ["98816af", rollback]]) {
    await f.restart(undefined, build.WorkflowEngine);
    assert.deepEqual(await list(), finished);
    await assertUpdaterBlock(probe, blocked);
    const count = f.writes.length;
    const other = { ...f.agents.get("A"), id: `old-${name}`, workspaceId: `old-space-${name}`, cwd: path.join(f.dir, name) };
    f.agents.set(other.id, other);
    await f.engine.enroll(other, f.config, {}, "general", true, 10);
    assert.ok(f.writes.length > count, `${name} re-saved the state`);
    assert.deepEqual(await list(), finished);
    assert.deepEqual(await f.sent, sentBeforeRollback);
    await f.restart();
    assert.deepEqual(await list(), finished);
    const restored = await generation(f);
    assert.equal(restored.value.deliveryId, legacyActive.deliveryId);
    assert.deepEqual(await generationFiles(f), ["37.json", path.basename(restored.file)].sort());
    assert.deepEqual(await readFile(legacyFile), legacyHistoryBytes);
    await assertUpdaterBlock(probe, blocked);
  }

  await finish(legacyActive.deliveryId, exactResult, "next-result");
  await f.restart();
  await f.engine.deliveryEnded(executor, { turnId: "next-result", outcome: "completed" });
  await f.engine.tick();
  assert.deepEqual(await list(), finished);
  assert.deepEqual(f.sent.slice(0, -1), sentBeforeRollback);
  assert.equal(f.sent.at(-1).id, "A");
  assert.equal(reviews(f).length, 2);
  assert.equal((await f.live()).processed.filter(key => key === "next-result-response").length, 1);
  assert.equal(marker.test((await f.state()).detail), false);
  assert.deepEqual(await generationFiles(f), ["37.json"]);
  await assertUpdaterBlock(probe, []);
});

test("a reply's pending receipt can settle while another question continuation is running", async t => {
  const { f, executor, deliveryId, observations } = await start(t);
  const steered = [];
  f.port.steer = async (_agentId, _prompt, id) => { steered.push(id); return "uncertain"; };
  assert.equal((await f.engine.coordinationSubmit(executor, question)).ok, true);
  const list = async () => (await f.engine.list()).workflows.find(row => row.id === f.id).coordination;
  const { approvalId, instructionId, itemId } = (await list())[0];
  const answer = { approvalId, instructionId, itemId, replyId: "first-answer", value: { optionId: "csv" } };
  assert.equal((await f.engine.coordinationAnswer(f.id, answer)).ok, true);
  await f.engine.tick();
  const [replyId] = steered;
  assert.ok(replyId);
  assert.equal((await list())[0].stage, "ready");

  const next = block("input", { coordination: { kind: "register", continueIndependent: true,
    submit: { ...question, itemId: "layout" } } });
  observations.set(deliveryId, matched(deliveryId, next, "independent-question"));
  f.agents.get(executor).status = "idle";
  await f.engine.deliveryEnded(executor, { turnId: "independent-question", outcome: "completed" });
  assert.equal(f.sent.length, 2);
  assert.equal(f.agents.get(executor).status, "running");
  const history = f.port.history;
  f.port.history = async (agentId, id) => id === replyId
    ? { text: "", key: "", failed: null, messageIds: [replyId] } : history(agentId, id);
  await f.restart();
  await f.engine.tick();
  const [resolved] = await list();
  assert.equal(resolved.stage, "sent");
  assert.equal(resolved.receiptId, replyId);
  assert.deepEqual(steered, [replyId]);
  assert.equal(f.sent.length, 2);
});

async function reviewedCapturedDelivery(t) {
  const { f, executor, deliveryId, observations } = await start(t, { contract: 10, withPushTarget: true });
  const remote = path.join(f.dir, "fixture-origin.git");
  await git(f.dir, ["clone", "--bare", "--quiet", ".", remote]);
  await git(f.dir, ["remote", "set-url", "origin", remote]);
  await git(f.dir, ["fetch", "--quiet", "origin"]);
  const tree = path.join(f.dir, "implementation");
  await git(f.dir, ["worktree", "add", "-q", "-b", "delegated", tree]);
  const repository = await f.engine.probe.repository(tree);
  const base = (await git(tree, ["rev-parse", "HEAD"])).trim();
  const commit = async message => {
    await git(tree, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", message]);
    return (await git(tree, ["rev-parse", "HEAD"])).trim();
  };
  const prior = await commit("Reviewed implementation");
  const expectedTarget = { repository, remote: "origin", branch: "main", commit: prior };
  const w = await f.live();
  w.isolation = "worktree";
  w.worktree = { path: repository, branch: "delegated", base, baseBranch: "main", workspaceId: "executor-space" };
  w.execute.workspaceId = w.worktree.workspaceId;
  w.repositories = [repository];
  Object.assign(f.agents.get(executor), { cwd: repository, workspaceId: w.worktree.workspaceId, activeTurn: false });
  f.agents.get("A").activeTurn = false;
  f.port.showCoordinationCard = async () => {};
  assert.equal((await f.engine.coordinationSubmit(executor, question)).ok, true);
  await f.engine.coordinationCheckpoint(executor);
  observations.set(deliveryId, matched(deliveryId, exactResult));
  f.agents.get(executor).status = "idle";
  await f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  assert.equal(f.engine.resultDeliveries.get(f.id).phase, "captured");

  const verdict = { path: path.join(f.dir, "verdict.md"), judgement: "완료", condition: "교차 모델" };
  await writeFile(verdict.path, "Independent review complete\n");
  const check = async hash => {
    const logPath = path.join(f.dir, hash + ".log");
    await writeFile(logPath, await git(repository, ["rev-parse", "HEAD"]));
    return { command: "git rev-parse HEAD", cwd: repository, commit: hash, exitCode: 0, logPath, criterion: "검토 변경본" };
  };
  const priorCheck = await check(prior);
  await f.engine.captureArtifacts(w, "푸시 승인을 기다립니다.\n작업상태: 완료\n" + block("input", {
    next: "푸시 대상 확인", pushTargets: [expectedTarget], verification: [priorCheck], verdict,
  }), undefined, "A", "planner-final");
  assert.equal(w.verification[0].state, "matched");
  assert.equal(w.pushApprovalPending, true);
  await f.engine.save();
  const target = { ...expectedTarget, commit: await commit("Reviewed recovery") };
  const { value } = await generation(f);
  const input = { id: f.id, deliveryId, deliveryHash: value.deliveryHash, turnKey: value.turnKey,
    expectedTarget, target, verification: [await check(target.commit)], verdict };
  return { f, input, executor, base, remote, oldItem: value.coordination.items[0], priorCheck };
}

test("retiring a verified captured delivery preserves its question and readies only the new reviewed commit", async t => {
  const { f, input, executor, oldItem, base, remote } = await reviewedCapturedDelivery(t);
  const original = (await generation(f)).value;
  await assert.rejects(f.engine.prepareManagedPush(f.id), /전달/);
  const owner = path.join(f.dir, "owner");
  await mkdir(owner, { recursive: true });
  const authorize = candidate => writeFile(path.join(owner, "retire-implementation.json"),
    JSON.stringify({ version: 1, ...candidate }), { mode: 0o600 });
  await writeFile(input.verdict.path, `독립 검증 완료 ${input.target.commit}\n`);
  await assert.rejects(f.engine.retireImplementation(input));
  const calls = f.sent.length;
  const beforeRemote = await git(f.dir, ["ls-remote", remote, "refs/heads/main"]);
  assert.ok(beforeRemote.startsWith(base));
  for (const changes of [
    { turnKey: "0".repeat(64) },
    { expectedTarget: { ...input.expectedTarget, commit: base } },
    { deliveryHash: "0".repeat(64) },
    { target: { ...input.target, branch: "another-branch" } },
    { target: { ...input.target, commit: base } },
    { verification: [{ ...input.verification[0], exitCode: 1 }] },
    { verification: [{ ...input.verification[0], logPath: path.join(f.dir, "missing.log") }] },
  ]) {
    const invalid = { ...input, ...changes };
    await authorize(invalid);
    await assert.rejects(f.engine.retireImplementation(invalid));
    const { value } = await generation(f);
    assert.equal(value.phase, "captured");
    assert.deepEqual(value.coordination.items[0], oldItem);
    assert.deepEqual(value.workflow.pushTargets, [input.expectedTarget]);
  }
  await authorize(input);
  Object.assign(f.agents.get(executor), { status: "running", activeTurn: true });
  await assert.rejects(f.engine.retireImplementation(input));
  Object.assign(f.agents.get(executor), { status: "idle", activeTurn: false });
  const write = f.engine.store.write.bind(f.engine.store);
  f.engine.store.write = async () => { throw new Error("interrupted fixture write"); };
  await assert.rejects(f.engine.retireImplementation(input), /interrupted fixture write/);
  f.engine.store.write = write;
  await f.restart();
  assert.deepEqual((await generation(f)).value.coordination, original.coordination);
  const response = await f.engine.retireImplementation(input);
  assert.equal(response.ok, true, response.detail);
  await f.restart();
  const view = (await f.engine.list()).workflows.find(row => row.id === f.id);
  assert.deepEqual(view.pushTargets, [input.target]);
  assert.deepEqual(view.coordination.map(item => [item.itemId, item.stage, item.answer]),
    [[oldItem.itemId, "cancelled", null]]);
  assert.deepEqual(view.coordination[0].payload, oldItem.payload);
  assert.equal((await f.live()).pending, null);
  assert.equal((await f.live()).inbox, null);
  assert.equal(f.sent.length, calls);
  const records = await f.engine.resultJournal.history(f.id);
  assert.equal(records.length, 1);
  const [ended] = records;
  assert.equal(ended.deliveryId, input.deliveryId);
  assert.equal(ended.receiptId, original.receiptId);
  assert.equal(ended.turnKey, original.turnKey);
  const archive = ended.workflow.retirement;
  for (const key of ["Pending", "Inbox", "Verification", "Verdict"]) {
    assert.deepEqual(archive["previous" + key], original.workflow[key[0].toLowerCase() + key.slice(1)]);
  }
  assert.deepEqual(archive.previousCoordination, original.coordination);
  assert.deepEqual(archive.previousTarget, input.expectedTarget);
  assert.deepEqual(await f.engine.retireImplementation(input), response);
  assert.deepEqual(await f.engine.resultJournal.history(f.id), records);
  Object.assign(f.agents.get("A"), { status: "running", activeTurn: true });
  const prepared = await f.engine.prepareManagedPush(f.id);
  assert.equal(prepared.state, "prepared");
  assert.equal(prepared.approvedAt, null);
  assert.equal(prepared.targets[0].commit, input.target.commit);
  await assert.rejects(f.engine.executeManagedPush(f.id, prepared.id, true), /실행 중인 대화/);
  Object.assign(f.agents.get("A"), { status: "idle", activeTurn: false });
  await assert.rejects(f.engine.executeManagedPush(f.id, prepared.id, false), /명시적 푸시 승인/);
  const w = await f.live();
  w.pushTargets = [input.expectedTarget];
  await assert.rejects(f.engine.executeManagedPush(f.id, prepared.id, true), /푸시 대상이 바뀌었습니다/);
  assert.equal(w.managedPush.state, "prepared");
  assert.equal(w.managedPush.approvedAt, null);
  assert.equal(await git(f.dir, ["ls-remote", remote, "refs/heads/main"]), beforeRemote);
});

test("a passed but undelivered follow-up stays in history and requires its own exact recovery authorization", async t => {
  const { f, input } = await reviewedCapturedDelivery(t);
  const instruction = "Use the original start selection";
  const hash = createHash("sha256").update(instruction).digest("hex");
  const approval = { generation: 1, planHash: hash };
  const w = await f.live();
  w.followUp = followUpSchema.parse({
    generation: 1, stage: "passed", step: 3, maxRounds: 20, round: 1, reviewed: [hash],
    version: { hash, text: instruction, instruction, documents: [], folder: "g1-" + hash.slice(0, 12),
      planScope: "within", decision: {}, inboxKey: "accepted-plan" },
    verdict: { planHash: hash, verdict: "APPROVED", scope: "within", findings: [] },
  });
  await f.engine.save();
  const original = structuredClone(w.followUp);
  const owner = path.join(f.dir, "owner");
  await mkdir(owner, { recursive: true });
  await writeFile(input.verdict.path, `검토 완료 ${input.target.commit}\n`);
  const retire = async (candidate) => {
    await writeFile(path.join(owner, "retire-implementation.json"),
      JSON.stringify({ version: 1, ...candidate }), { mode: 0o600 });
    return f.engine.retireImplementation(candidate);
  };
  for (const binding of [null, { ...approval, generation: 2 }, { ...approval, planHash: "0".repeat(64) }]) {
    await assert.rejects(retire(binding ? { ...input, followUp: binding } : input));
    assert.deepEqual((await f.live()).followUp, original);
  }
  const bound = { ...input, followUp: approval };
  w.followUp.queued = structuredClone(w.followUp.version);
  await assert.rejects(retire(bound));
  w.followUp.queued = null;
  assert.equal((await retire(bound)).ok, true);
  await f.restart();
  const historical = (await f.engine.resultJournal.history(f.id))[0].workflow.retirement;
  assert.deepEqual(historical.previousFollowUp, original);
  const ended = (await f.live()).followUp;
  assert.equal(ended.stage, "expired");
  assert.deepEqual(ended.reviewed, original.reviewed);
  assert.deepEqual(ended.verdict, original.verdict);
  assert.equal((await f.engine.prepareManagedPush(f.id)).targets[0].commit, input.target.commit);
});
