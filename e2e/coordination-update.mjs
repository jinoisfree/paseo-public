import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { block, choice, fixture } from "../plugin/role-workflow/tests/brainstorm-fixture.mjs";
import { createPort } from "../plugin/role-workflow/server/paseo-port.ts";

const scripts = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts");

test("U1 the actual Python updater sees each engine generation through its committed pointer", async t => {
  const f = await fixture(t, { contract: 10 });
  const home = join(f.dir, "python-home");
  await mkdir(home);
  await symlink(f.dir, join(home, "role-workflow"), "dir");
  await symlink(f.file, join(f.dir, "state.json"));
  const phases = new Set();
  const originalWrite = f.engine.store.write.bind(f.engine.store);
  f.engine.store.write = async value => {
    await originalWrite(value);
    const row = value.workflows.find(w => w.id === f.id);
    const marker = /\[result-delivery:v1:(\d+):[a-f0-9]{64}\]$/.exec(row?.detail ?? "");
    if (!marker) return;
    const record = JSON.parse(await readFile(join(f.dir, "result-delivery", f.id, `${marker[1]}.json`), "utf8"));
    const env = { ...process.env, PYTHONPATH: scripts, PYTHONDONTWRITEBYTECODE: "1", PASEO_HOME: home };
    const result = execFileSync("python3", ["-c", "import json,public_runtime; print(json.dumps(public_runtime.busy_workflows(None)))"], { env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), [row.number]);
    phases.add(record.phase);
  };
  f.port.readDeliveryTurn = async query => ({
    kind: "settled", receiptId: query.deliveryId, turnId: "exact-turn", outcome: "completed",
    history: { key: "exact-reply", text: block("result"), messageIds: [query.deliveryId], failed: null },
  });
  await f.say("", "plan", {});
  const first = await f.live();
  const approved = await f.engine.selectExecutor(f.id, { ...choice, holdId: first.heldApproval.id, start: true, review: { enabled: false } });
  assert.equal(approved.ok, true);
  const running = await f.live();
  f.agents.get(running.execute.id).status = "idle";
  assert.equal(await f.engine.deliveryEnded(running.execute.id, { turnId: "exact-turn", outcome: "completed" }), true);
  assert.deepEqual([...phases], ["awaiting", "captured", "forwarding"]);
});

test("a planner supplement is received at an independent checkpoint and leaves one original result", async t => {
  const f = await fixture(t, { contract: 10 });
  let completed = false;
  f.port.steer = async () => "unsupported";
  f.port.readDeliveryTurn = async query => completed ? {
    kind: "settled", receiptId: query.deliveryId, turnId: "result-turn", outcome: "completed",
    history: { key: "original-result", text: block("result", { summary: "supplement applied" }), messageIds: [query.deliveryId], failed: null },
  } : { kind: "waiting", reason: "running" };
  await f.say("", "plan", {});
  const approved = await f.engine.selectExecutor(f.id, { ...choice, holdId: (await f.live()).heldApproval.id, start: true, review: { enabled: false } });
  assert.equal(approved.ok, true);
  const executor = (await f.live()).execute.id;
  const firstDelivery = f.sent.filter(message => message.id === executor);
  assert.equal(firstDelivery.length, 1);
  const supplement = { itemId: "adjust", targets: ["main"], payload: { kind: "supplement", text: "승인된 범위에서 검증을 보완하세요." } };
  assert.equal((await f.engine.coordinationSubmit("A", supplement)).ok, true);
  assert.equal((await f.engine.coordinationSubmit("A", supplement)).ok, true);
  assert.equal((await f.engine.coordinationSubmit("A", { ...supplement, itemId: "outside", targets: ["another-branch"] })).ok, false);
  const checkpoint = await f.engine.coordinationCheckpoint(executor);
  assert.equal(checkpoint.items.length, 1);
  const { itemId, deliveryId } = checkpoint.items[0];
  assert.deepEqual(f.sent.filter(message => message.id === executor), firstDelivery);
  assert.equal((await f.engine.coordinationAck(executor, { itemId, deliveryId, applied: true })).ok, false);
  assert.equal((await f.engine.coordinationAck(executor, { itemId, deliveryId })).ok, true);
  assert.equal((await f.engine.coordinationAck(executor, { itemId, deliveryId, applied: true })).ok, true);
  const beforeReview = f.sent.filter(message => message.id === "A").length;
  completed = true;
  f.agents.get(executor).status = "idle";
  const ending = { turnId: "result-turn", outcome: "completed" };
  await f.engine.deliveryEnded(executor, ending);
  await f.engine.deliveryEnded(executor, ending);
  const final = await f.live();
  assert.match(final.lastResult, /supplement applied/);
  assert.equal(f.sent.filter(message => message.id === "A").length, beforeReview + 1);
  assert.deepEqual(f.sent.filter(message => message.id === executor), firstDelivery);
});

for (const evidence of ["hook", "turnMetrics"]) {
  test(`the protected instruction waits without either completion signal and accepts only its ${evidence}`, async t => {
    let now = 1_800_000_000_000;
    const f = await fixture(t, { contract: 10, now: () => now });
    const entries = [];
    const realPort = createPort(() => ({ agents: { ref: agentId => ({ timeline: { refetch: async () => ({
      agentId, agent: { id: agentId, cwd: f.dir, status: "idle", activeTurn: null, pendingPermissions: [] },
      direction: "tail", projection: "projected", epoch: "fixture", reset: false, staleCursor: false, gap: false,
      window: { minSeq: 1, maxSeq: entries.length, nextSeq: entries.length + 1 },
      startCursor: { epoch: "fixture", seq: 1 }, endCursor: { epoch: "fixture", seq: entries.length },
      hasOlder: false, hasNewer: false, error: null, entries,
    }) } }) } }));
    f.port.readDeliveryTurn = realPort.readDeliveryTurn;
    await f.say("", "plan", {});
    const holdId = (await f.live()).heldApproval.id;
    assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId, start: true, review: { enabled: false } })).ok, true);
    const running = await f.live();
    const executor = running.execute.id;
    const deliveryId = running.pending.id;
    const original = `original completion for ${evidence}`;
    for (const [turnId, item] of [
      ["original", { type: "user_message", text: "implementation instruction", messageId: deliveryId }],
      ["original", { type: "assistant_message", text: block("result", {summary: original}) }],
      ["unrelated", { type: "assistant_message", text: block("result", {summary: "wrong turn"}) }],
    ]) entries.push({ provider: "codex", turnId, item, seqStart: entries.length + 1, seqEnd: entries.length + 1 });
    entries[2].turnMetrics = [{ label: "Model", value: "unrelated" }];
    f.agents.get(executor).status = "idle";
    const reviews = () => f.sent.filter(row => row.id === "A" && row.prompt.includes(original));
    now += 60_000;
    await f.engine.tick();
    assert.equal((await f.live()).pending.id, deliveryId);
    assert.match((await f.live()).detail, /completion-unproven/);
    assert.equal(reviews().length, 0);
    assert.equal(f.sent.filter(row => row.id === executor).length, 1);

    const ended = { turnId: "original", outcome: "completed" };
    if (evidence === "hook") await f.engine.deliveryEnded(executor, ended);
    else entries[1].turnMetrics = [{ label: "Model", value: "original" }];
    now += 600_000;
    await f.engine.tick();
    await f.engine.deliveryEnded(executor, ended);
    await f.restart();
    await f.engine.tick();
    assert.match((await f.live()).lastResult, new RegExp(original));
    assert.equal(reviews().length, 1);
    assert.equal(f.sent.filter(row => row.id === executor).length, 1);
  });
}
