import { test } from "node:test";
import assert from "node:assert/strict";
import { block, choice, fixture } from "./brainstorm-fixture.mjs";

const continued = block("continue", { next: "finish remaining work" });
const result = block("result", { summary: "final implementation" });
const question = { itemId: "format", targets: ["main"], payload: { kind: "question", text: "Choose format",
  options: [{ id: "csv", label: "CSV", impact: "Tabular" }, { id: "json", label: "JSON", impact: "Nested" }] } };

async function start(t, probe = null) {
  let now = Date.UTC(2026, 11, 12);
  const f = await fixture(t, { contract: 9, probe, now: () => now });
  const reads = [], observations = new Map();
  f.port.readDeliveryTurn = async ({ deliveryId }) => {
    reads.push(deliveryId);
    return observations.get(deliveryId) ?? { kind: "waiting", reason: "running" };
  };
  f.port.steer = async () => "submitted";
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId })).ok, true);
  await f.settle();
  const { execute, pending } = await f.live();
  const executor = execute.id, original = pending.id;
  const delivery = () => f.engine.resultDeliveries.get(f.id);
  const items = async () => (await f.engine.list()).workflows.find(w => w.id === f.id).coordination;
  const item = async id => (await items()).find(i => i.itemId === id);
  const sends = () => f.sent.filter(s => s.id === executor);
  const reviews = () => f.sent.filter(s => s.id === "A");
  const drain = () => f.engine.coordinationCheckpoint(executor);
  const submit = async (id = "supplement") => {
    const request = id === question.itemId ? question : { itemId: id, targets: ["main"], payload: { kind: "supplement", text: id } };
    assert.equal((await f.engine.coordinationSubmit(request === question ? executor : "A", request)).ok, true);
    await drain();
    return item(id);
  };
  const finish = async (messageId, text, turnId, outcome = "completed", evidence) => {
    observations.set(messageId, { kind: "settled", receiptId: messageId, turnId, outcome,
      history: { key: turnId, text, failed: null, messageIds: [messageId], evidence } });
    f.agents.get(executor).status = "idle";
    const count = reads.length;
    await f.engine.deliveryEnded(executor, { turnId, outcome });
    assert.ok(reads.slice(count).includes(messageId), "the response was read against its delivery ID");
  };
  const ack = async (i, applied = false) => {
    const response = await f.engine.coordinationAck(executor, { itemId: i.itemId, deliveryId: i.deliveryId, applied });
    await drain();
    return response.ok;
  };
  const answer = async () => {
    const { approvalId, instructionId, itemId } = await item(question.itemId);
    assert.equal((await f.engine.coordinationAnswer(f.id, { approvalId, instructionId, itemId,
      replyId: "reply", value: { optionId: "csv" } })).ok, true);
    await drain();
  };
  const receive = async () => {
    const i = await submit();
    await finish(original, block("continue", { coordination: { kind: "ack", ack: {
      itemId: i.itemId, deliveryId: i.deliveryId, applied: false } } }), "received");
    assert.equal((await item(i.itemId)).stage, "received");
    assert.equal(sends().length, 2);
    return sends()[1].messageId;
  };
  const due = async () => {
    const check = (await f.live()).recoveryCheck;
    if (check) now = Math.max(now, check.nextCheckAt);
    await f.engine.tick();
  };
  return { f, executor, original, reads, observations, delivery, items, item, finish, submit, ack, answer, receive, due, sends, reviews };
}

for (const restart of [false, true]) {
  test(`${restart ? "T01-2" : "T01-1"} a later result answers the same continuation after a pending continue`, async t => {
    const x = await start(t);
    const id = await x.receive();
    await x.finish(id, continued, "waiting");
    assert.equal(x.delivery().phase, "awaiting");
    const w = await x.f.live();
    assert.equal(w.status, "active");
    assert.equal(w.inbox, null);
    assert.equal(w.processed.includes("waiting"), false);
    assert.match(w.detail, /미결 조정/);
    assert.equal(x.sends().length, 2);
    assert.equal(x.reviews().length, 0);
    if (restart) await x.f.restart();
    await x.finish(id, result, "final");
    await x.f.engine.tick();
    assert.equal((await x.item("supplement")).stage, "applied");
    assert.equal(x.reviews().length, 1);
    assert.match(x.reviews()[0].prompt, /final implementation/);
    assert.equal(x.sends().length, 2);
  });
}

for (const continuation of [true, false]) {
  test(`T01-6${continuation ? "a" : "b"} an idle executor receives one answer and its message becomes the result lookup`, async t => {
    const x = await start(t);
    await x.submit(question.itemId);
    const id = continuation ? await x.receive() : x.original;
    await x.finish(id, continued, "waiting");
    const count = x.sends().length;
    await x.answer();
    const format = await x.item(question.itemId);
    assert.equal(x.sends().length, count + 1, "one answer delivered to the idle executor");
    assert.equal(x.sends().at(-1).messageId, format.deliveryId);
    assert.match(x.sends().at(-1).prompt, /사용자 답변: CSV/);
    assert.equal((await x.f.live()).recoveryCheck, null, "the new message starts a fresh observation");
    await x.f.restart();
    await x.f.engine.tick();
    assert.equal(x.reads.at(-1), format.deliveryId);
    assert.equal(await x.ack(format), true);
    await x.finish(format.deliveryId, result, "final");
    await x.f.engine.tick();
    assert.equal(x.reviews().length, 1);
    assert.equal(x.sends().length, count + 1);
  });
}

for (const previouslyPending of [false, true]) {
  test(`T01-3 continue dispatches next once when pending coordination has cleared (${previouslyPending})`, async t => {
    const x = await start(t);
    const id = previouslyPending ? await x.receive() : x.original;
    if (previouslyPending) {
      await x.finish(id, continued, "continue");
      assert.equal(await x.ack(await x.item("supplement"), true), true);
    }
    const sent = x.sends().length;
    await x.finish(id, continued, "continue");
    await x.f.engine.tick();
    assert.equal(x.sends().length, sent + 1);
    assert.match(x.sends().at(-1).prompt, /finish remaining work/);
    assert.equal(x.reviews().length, 0);
  });
}

test("T01-4 running clears the wait, five continue deferrals stop once, and a later result forwards", async t => {
  const x = await start(t);
  const id = await x.receive();
  const stopped = () => x.f.notices.filter(n => n.kind === "stopped").length;
  const before = stopped();
  await x.finish(id, continued, "continue");
  x.observations.delete(id);
  await x.due();
  assert.equal((await x.f.live()).recoveryCheck, null);
  await x.finish(id, continued, "continue");
  const first = structuredClone((await x.f.live()).recoveryCheck);
  assert.equal(first.attempts, 1);
  await x.finish(id, continued, "continue");
  assert.deepEqual((await x.f.live()).recoveryCheck, first);
  for (let i = 2; i <= 5; i++) {
    await x.due();
    const w = await x.f.live();
    assert.deepEqual([w.status, w.recoveryCheck.attempts], ["active", i]);
  }
  await x.due();
  await x.finish(id, continued, "continue");
  const w = await x.f.live();
  assert.deepEqual([w.status, w.asker, w.recoveryCheck.attempts], ["needs_input", null, 6]);
  assert.match(w.detail, /구현 결과 확인 대기 \(continue\).*마지막 응답을 확인한 뒤 재개/);
  assert.deepEqual([w.pending.id, x.delivery().phase], [x.original, "awaiting"]);
  assert.equal(stopped(), before + 1);
  await x.finish(id, result, "final");
  await x.f.engine.tick();
  assert.equal((await x.f.live()).status, "active");
  assert.equal(x.reviews().length, 1);
  assert.equal(x.sends().length, 2);
  assert.equal(stopped(), before + 1);
});

for (const [name, text, outcome] of [
  ["failure", result, "failed"], ["cancellation", result, "canceled"], ["prose", "still working", "completed"],
  ["note", block("note"), "completed"], ["input", block("input", { next: "which format?" }), "completed"],
]) {
  test(`T01-5/T02-2 ${name} preserves the received item`, async t => {
    const x = await start(t);
    const id = await x.receive();
    await x.finish(id, text, "other", outcome);
    const w = await x.f.live();
    if (name === "input") {
      assert.equal(x.delivery().phase, "awaiting");
      assert.ok(w.processed.includes("other"));
      assert.match(x.sends().at(-1).prompt, /질문.*구조화/);
    } else {
      assert.equal(x.delivery().phase, "captured");
      assert.equal(x.delivery().outcome, outcome);
      assert.equal(w.inbox.text, text);
    }
    assert.equal((await x.item("supplement")).stage, "received");
    assert.equal(x.reviews().length, 0);
  });
}

for (const supported of [true, false]) {
  test(`T01-6${supported ? "c" : "e"} while running, steer once or wake once on idle`, async t => {
    const x = await start(t);
    const id = await x.receive();
    await x.finish(id, continued, "continue");
    const before = structuredClone((await x.f.live()).recoveryCheck);
    x.f.agents.get(x.executor).status = "running";
    const steers = [];
    x.f.port.steer = async (_agent, _prompt, messageId) => {
      steers.push(messageId);
      return supported ? "submitted" : "unsupported";
    };
    const i = await x.submit("second");
    assert.deepEqual(steers, [i.deliveryId]);
    assert.equal(x.sends().length, 2);
    assert.deepEqual((await x.f.live()).recoveryCheck, before);
    x.f.agents.get(x.executor).status = "idle";
    await x.due();
    const lookup = supported ? id : i.deliveryId;
    assert.equal(x.delivery().continuation.id, lookup);
    if (!supported) assert.equal(x.sends().at(-1).messageId, i.deliveryId);
    assert.equal(await x.ack(i), true);
    await x.finish(lookup, result, "final");
    await x.f.engine.tick();
    assert.equal(x.reviews().length, 1);
    assert.equal(x.sends().length, supported ? 2 : 3);
    assert.deepEqual(steers, [i.deliveryId]);
  });
}

test("T01-6d an unanswered continuation prevents a new delivery", async t => {
  const x = await start(t);
  const id = await x.receive();
  const steers = [];
  x.f.port.steer = async (...args) => { steers.push(args); return "submitted"; };
  await x.submit("second");
  x.f.agents.get(x.executor).status = "idle";
  x.observations.set(id, { kind: "waiting", reason: "completion-unproven" });
  await x.f.engine.tick();
  assert.equal(x.sends().length, 2);
  assert.equal(steers.length, 0);
  assert.equal((await x.item("second")).stage, "ready");
  assert.equal(x.delivery().continuation.id, id);
});

test("T02-1 a result after capture applies the received item and forwards the original evidence", async t => {
  const x = await start(t, { snapshot: async () => null, repository: async cwd => cwd });
  await x.submit(question.itemId);
  const originalText = block("result", { summary: "original report" });
  const push = { callId: "first-push", cwd: x.f.dir, remote: "origin", branch: "main", commit: "a".repeat(40) };
  const evidence = { report: originalText, changed: true, pushes: [push] };
  await x.finish(x.original, originalText, "original-result", "completed", evidence);
  assert.equal(x.delivery().phase, "captured");
  await x.answer();
  const i = await x.item(question.itemId);
  assert.equal(await x.ack(i), true);
  await x.finish(i.deliveryId, result, "another-result", "completed", { report: result, changed: false, pushes: [] });
  await x.f.engine.tick();
  assert.equal((await x.item(question.itemId)).stage, "applied");
  assert.equal(x.reviews().length, 1);
  assert.match(x.reviews()[0].prompt, /original report/);
  assert.doesNotMatch(x.reviews()[0].prompt, /final implementation/);
  const w = await x.f.live();
  assert.equal(w.progress, "active");
  assert.deepEqual(w.pushReceipt.calls, ["first-push"]);
  assert.equal(w.pushReceipt.turnKey, "original-result");
  assert.equal(w.pushTargets[0].commit, push.commit);
});

test("T02-2 result leaves open, unattempted and unacknowledged items pending", async t => {
  const x = await start(t);
  await x.submit(question.itemId);
  await x.submit("sent-item");
  x.f.port.steer = async () => "unsupported";
  await x.submit("ready-item");
  // Keep the ready item from being dispatched independently of reading the result.
  x.f.agents.get(x.executor).permission = true;
  await x.finish(x.original, result, "final");
  assert.deepEqual((await x.items()).map(i => i.stage), ["open", "sent", "ready"]);
  assert.equal(x.delivery().phase, "captured");
  assert.equal(x.reviews().length, 0);
});

for (const pending of [false, true]) {
  test(`T02-3 result applies after its explicit ack; late application respects delivery lifetime (${pending})`, async t => {
    const x = await start(t);
    if (pending) await x.submit(question.itemId);
    const a = await x.submit("A");
    const b = await x.submit("B");
    assert.equal(await x.ack(b), true);
    await x.finish(x.original, block("result", { coordination: { kind: "ack", ack: {
      itemId: a.itemId, deliveryId: a.deliveryId, applied: true } } }), "final");
    await x.f.engine.tick();
    const stages = (await x.items()).map(i => i.stage);
    assert.deepEqual(stages, pending ? ["open", "applied", "applied"] : ["applied", "applied"]);
    const before = structuredClone(await x.f.live());
    assert.equal(await x.ack(b, true), pending);
    assert.deepEqual((await x.items()).map(i => i.stage), stages);
    assert.deepEqual(await x.f.live(), before);
    assert.equal(x.reviews().length, pending ? 0 : 1);
  });
}
