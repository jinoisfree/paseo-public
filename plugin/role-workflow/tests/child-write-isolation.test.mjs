import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

const UNVERIFIED = "자식 쓰기 보호 기록을 확인할 수 없습니다. '작업 그만두기'로 보호를 해제할 수 있습니다.";
const worker = { provider: "claude", model: "builder", thinking: "high" };
const reads = async f => JSON.parse(await readFile(f.file, "utf8"));

/** A second task in its own folder, unrelated to the protected one. */
async function unrelated(t, f) {
  const dir = await mkdtemp(path.join(tmpdir(), "child-write-other-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  f.agents.set("C", { ...f.agents.get("A"), id: "C", workspaceId: "ws-other", cwd: dir });
  return f.engine.enroll(f.agents.get("C"), f.config, {}, "federated", true, 6);
}
async function withEntry(f, entries, version = 2) {
  const state = await reads(f);
  state.version = version;
  state.childWriteDeliveries = entries;
  await f.restart(state);
}
async function silenced(t) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  t.after(() => { console.error = original; });
  return lines;
}

test("an entry that does not match its task stops only that task and keeps blocking its folder", async t => {
  const logs = await silenced(t);
  const f = await fixture(t);
  const otherId = await unrelated(t, f);
  await withEntry(f, { [f.id]: "delivery-without-assignment" });
  const { workflows } = await f.engine.list();
  const owner = workflows.find(w => w.id === f.id);
  assert.equal(owner.status, "needs_input");
  assert.ok(owner.detail.includes(UNVERIFIED), owner.detail);
  assert.ok(workflows.some(w => w.id === otherId));
  assert.ok(logs.some(line => line.includes(f.id)));
  // The other task still answers controls.
  const paused = await f.engine.control(otherId, "pause");
  assert.equal(paused.status, "paused");
  const resumed = await f.engine.control(otherId, "resume");
  assert.equal(resumed.ok, true);
  // The entry stays, so the same folder keeps waiting while another folder is free.
  const live = (await f.engine.db()).workflows.find(w => w.id === f.id);
  assert.equal((await f.engine.busyWriter({ ...live, id: "same-folder" }))?.id, f.id);
  assert.equal((await f.engine.placementBlocker({ ...live, id: "same-folder" }))?.id, f.id);
  const other = (await f.engine.db()).workflows.find(w => w.id === otherId);
  assert.equal(await f.engine.busyWriter({ ...other, id: "other-folder" }), null);
  await f.engine.save();
  const saved = await reads(f);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.childWriteDeliveries, { [f.id]: "delivery-without-assignment" });
  assert.equal(saved.workflows.find(w => w.id === f.id).status, "needs_input");
});

test("repeated saves and reloads of an isolated task write the same state", async t => {
  await silenced(t);
  const f = await fixture(t);
  await unrelated(t, f);
  await withEntry(f, { [f.id]: "delivery-without-assignment" });
  await f.engine.save();
  const first = await readFile(f.file, "utf8");
  const writes = f.writes.length;
  for (let i = 0; i < 3; i++) {
    await f.engine.save();
    await f.engine.tick();
  }
  assert.equal(f.writes.length, writes, "an isolated task must not cause new writes");
  assert.equal(await readFile(f.file, "utf8"), first);
  await f.restart();
  await f.engine.save();
  assert.equal(await readFile(f.file, "utf8"), first);
  const owner = (await f.engine.db()).workflows.find(w => w.id === f.id);
  assert.equal(owner.detail.split(UNVERIFIED).length, 2, "the reason is added once");
});

test("a resume of an isolated task leaves it waiting with the reason", async t => {
  await silenced(t);
  const f = await fixture(t);
  await withEntry(f, { [f.id]: "delivery-without-assignment" });
  await f.engine.list();
  const before = f.sent.length;
  const reply = await f.engine.control(f.id, "resume").catch(error => ({ error: String(error) }));
  const owner = (await f.engine.db()).workflows.find(w => w.id === f.id);
  assert.equal(owner.status, "needs_input", JSON.stringify(reply));
  assert.ok(owner.detail.includes(UNVERIFIED));
  assert.equal(f.sent.length, before, "nothing is sent for an isolated task");
  assert.deepEqual((await reads(f)).childWriteDeliveries, { [f.id]: "delivery-without-assignment" });
});

test("an entry whose task is gone is dropped at load with one error line", async t => {
  const logs = await silenced(t);
  const f = await fixture(t);
  await withEntry(f, { "missing-task": "delivery-1" });
  const [w] = (await f.engine.list()).workflows;
  assert.notEqual(w.status, "needs_input");
  assert.equal(logs.filter(line => line.includes("missing-task")).length, 1);
  await f.engine.save();
  const saved = await reads(f);
  assert.equal(saved.childWriteDeliveries, undefined);
  assert.equal(saved.version, 1);
});

test("an orphan entry is dropped while an existing task's entry stays", async t => {
  await silenced(t);
  const f = await fixture(t);
  await withEntry(f, { "missing-task": "delivery-1", [f.id]: "delivery-2" });
  await f.engine.list();
  await f.engine.save();
  const saved = await reads(f);
  assert.deepEqual(saved.childWriteDeliveries, { [f.id]: "delivery-2" });
  assert.equal(saved.version, 2);
});

test("a state version that disagrees with its entries is aligned instead of refusing the load", async t => {
  await silenced(t);
  const f = await fixture(t);
  await withEntry(f, {}, 2);
  await f.engine.list();
  await f.engine.save();
  assert.equal((await reads(f)).version, 1);
  await withEntry(f, { [f.id]: "delivery-3" }, 1);
  await f.engine.list();
  await f.engine.save();
  const saved = await reads(f);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.childWriteDeliveries, { [f.id]: "delivery-3" });
});

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
/** A current-conversation delegation whose first child assignment was sent, as in directed-development.test.mjs. */
async function delegated(t) {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const branches = [{ id: "A", files: ["A.txt"], title: "A", dependsOn: [], difficulty: "보통" }];
  f.port.currentDelegationAvailable = async () => true;
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "child still running" });
  const reply = await f.engine.startDevelopment(f.id, { scope: "fixture change", workerChoice: worker, location: "current",
    mode: "single", branchDefault: null, reviewChoice: null, placement: "wait", requestId: "start-1" });
  assert.equal(reply.ok, true, reply.detail);
  await answerMain(f, "plan", "plan", { riskLevel: "medium", branches });
  const w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  return { f, deliveryId: w.pending.id };
}

test("a matching delegated entry loads and saves as before", async t => {
  const logs = await silenced(t);
  const { f, deliveryId } = await delegated(t);
  const before = await f.live();
  const state = await reads(f);
  assert.deepEqual(state.childWriteDeliveries, { [f.id]: deliveryId });
  await f.restart();
  const after = await f.live();
  assert.equal(after.status, before.status);
  assert.equal(after.detail, before.detail);
  assert.ok(!after.detail.includes(UNVERIFIED));
  await f.engine.save();
  const saved = await reads(f);
  assert.deepEqual(saved.childWriteDeliveries, { [f.id]: deliveryId });
  assert.equal(saved.version, 2);
  assert.equal(logs.length, 0, logs.join("\n"));
});

test("a delegated entry naming another delivery isolates the task across its development-start checkpoint", async t => {
  await silenced(t);
  const { f, deliveryId } = await delegated(t);
  const state = await reads(f);
  state.childWriteDeliveries[f.id] = "replaced-delivery";
  await f.restart(state);
  const w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.ok(w.detail.includes(UNVERIFIED), w.detail);
  assert.equal(w.delegatedExecution.assignments[0].deliveryId, deliveryId);
  assert.equal((await f.engine.busyWriter({ ...w, id: "same-folder" }))?.id, f.id);
  await f.engine.save();
  const first = await readFile(f.file, "utf8");
  assert.deepEqual(JSON.parse(first).childWriteDeliveries, { [f.id]: "replaced-delivery" });
  assert.equal(JSON.parse(first).version, 2);
  await f.restart();
  await f.engine.save();
  assert.equal(await readFile(f.file, "utf8"), first);
  assert.equal((await f.live()).status, "needs_input");
});
