import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { WorkflowEngine } from "../server/engine.ts";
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

async function start(t) {
  let now = Date.now();
  const f = await fixture(t, { contract: 9, now: () => now });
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
  return { f, executor: w.execute.id, deliveryId, observations, insideSend, later: () => { now += 24 * 60 * 60_000; } };
}

function reviews(f) {
  return f.sent.filter(row => row.id === "A");
}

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

test("an unreferenced captured generation cannot advance the workflow after a failed pointer write", async t => {
  const { f, executor, deliveryId, observations, later } = await start(t);
  const write = f.engine.store.write.bind(f.engine.store);
  let orphan;
  f.engine.store.write = async db => {
    const mark = marker.exec(db.workflows[0].detail);
    const file = path.join(f.dir, "result-delivery", f.id, `${mark[1]}.json`);
    const candidate = JSON.parse(await readFile(file, "utf8"));
    if (candidate.phase === "captured") { orphan = file; throw new Error("interrupted state pointer change"); }
    await write(db);
  };
  f.agents.get(executor).status = "idle";
  observations.set(deliveryId, matched(deliveryId));
  await assert.rejects(() => f.engine.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" }), /interrupted state pointer change/);
  assert.ok(orphan);
  assert.equal((await generation(f)).value.phase, "awaiting");
  assert.equal(reviews(f).length, 0);
  observations.set(deliveryId, waiting("completion-unproven"));
  await f.restart();
  await f.engine.tick();
  assert.equal((await f.live()).lastResult, "");
  assert.equal(reviews(f).length, 0);
  observations.set(deliveryId, matched(deliveryId));
  later();
  await f.engine.tick();
  assert.equal(reviews(f).length, 1);
  assert.equal(marker.test((await f.state()).detail), false);
});

test("the first turn hook after restart restores the delivery and no cleanup gap can replay it", async t => {
  const { f, executor, deliveryId, observations } = await start(t);
  await f.engine.close();
  const initial = await generation(f);
  const fromHook = new WorkflowEngine(f.file, f.port);
  t.after(() => fromHook.close());
  let rejectedCleanup = false;
  fromHook.resultJournal.prune = async () => { rejectedCleanup = true; throw new Error("interrupted generation cleanup"); };
  observations.set(deliveryId, matched(deliveryId));
  f.agents.get(executor).status = "idle";
  await fromHook.deliveryEnded(executor, { turnId: "original-turn", outcome: "completed" });
  assert.equal(rejectedCleanup, true);
  assert.equal(marker.test((await f.state()).detail), false);
  assert.deepEqual(await readFile(initial.file), initial.bytes);
  await fromHook.close();
  const fromTick = new WorkflowEngine(f.file, f.port);
  t.after(() => fromTick.close());
  await fromTick.tick();
  assert.equal(reviews(f).length, 1);
  assert.equal((await fromTick.db()).workflows[0].processed.filter(key => key === "original-turn-response").length, 1);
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
