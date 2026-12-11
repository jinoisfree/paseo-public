import assert from "node:assert/strict";
import { copyFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import { answerCoordination, status } from "../shared/contracts.ts";
import {
  coordinationAckSchema,
  coordinationAnswerSchema,
  coordinationEventSchema,
  coordinationSchema,
  coordinationSubmitSchema,
} from "../shared/executor-coordination.ts";
import {
  authorizeCoordinationEvent,
  completeCoordinationEffect,
  createCoordinationTools,
  emptyCoordination,
  hasPendingCoordination,
  transitionCoordination,
} from "../server/executor-coordination.ts";
import { block, choice, fixture } from "./brainstorm-fixture.mjs";

const key = { workflowId: "workflow", approvalId: "approval-1", instructionId: "instruction-1", itemId: "q1" };
const scope = {
  ...key, planAgentId: "planner", executeAgentId: "executor", targets: ["A", "B", "C"],
  repositories: ["/approved"], filesByTarget: { A: ["src/a"], B: ["src/b.ts"], C: [] },
};
const user = { kind: "user" };
const host = { kind: "host" };
const executor = { kind: "agent", agentId: "executor" };
const planner = { kind: "agent", agentId: "planner" };

const question = {
  kind: "question", text: "내보내기 파일 형식을 선택하세요.",
  options: [
    { id: "csv", label: "CSV", impact: "스프레드시트로 엽니다." },
    { id: "json", label: "JSON", impact: "구조를 보존합니다." },
  ],
};

function register(payload = question, overrides = {}) {
  const isQuestion = payload.kind === "question";
  return {
    ...key, ...overrides, kind: "register", eventId: "register-q1",
    item: {
      ...key, ...overrides, payload, targets: ["A", "C"],
      sourceRole: isQuestion ? "execute" : "plan", sourceAgentId: isQuestion ? "executor" : "planner",
      stage: isQuestion ? "open" : "ready", answer: null, deliveryId: null, receiptId: null,
    },
  };
}

function answer(value = { optionId: "csv" }, overrides = {}) {
  return { ...key, kind: "answer", eventId: "answer-q1", answer: { replyId: "reply-1", value }, ...overrides };
}

function delivery(kind, deliveryId, receiptId = `receipt-${kind}`) {
  return { ...key, kind, deliveryId, receiptId, eventId: `${kind}-q1` };
}

function append(state, event) {
  return transitionCoordination(state, coordinationEventSchema.parse(event));
}

test("strict tool and RPC inputs carry choices and never accept a claimed role, approval, or permission", () => {
  const submit = { itemId: "q1", targets: ["A", "C"], payload: question };
  assert.equal(coordinationSubmitSchema.safeParse(submit).success, true);
  for (const extra of [{ sourceRole: "plan" }, { approvalId: "approval-1" }, { allowPush: true }, { answer: {} }]) {
    assert.equal(coordinationSubmitSchema.safeParse({ ...submit, ...extra }).success, false);
  }
  assert.equal(coordinationSubmitSchema.safeParse({ ...submit, files: ["src/a/../other.ts"] }).success, false);
  assert.equal(coordinationSubmitSchema.safeParse({ ...submit, targets: ["A", "A"] }).success, false);
  const options = [question.options[0], { ...question.options[1], id: "csv" }];
  assert.equal(coordinationSubmitSchema.safeParse({ ...submit, payload: { ...question, options } }).success, false);
  const rpc = { approvalId: "approval-1", instructionId: "instruction-1", itemId: "q1", replyId: "reply-1" };
  assert.equal(coordinationAnswerSchema.safeParse({ ...rpc, value: { text: "사용자 지정" } }).success, true);
  assert.equal(coordinationAnswerSchema.safeParse({ ...rpc, value: { text: "  " } }).success, false);
  assert.equal(coordinationAnswerSchema.safeParse({ ...rpc, value: { text: "JSON", optionId: "json" } }).success, false);
  const publicReply = { ...rpc, workflowId: key.workflowId, value: { optionId: "csv" } };
  assert.equal(answerCoordination.input.safeParse(publicReply).success, true);
  for (const provenance of [{ clientType: "browser" }, { source: "user" }, { caller: { kind: "user" } }]) {
    assert.equal(answerCoordination.input.safeParse({ ...publicReply, ...provenance }).success, false);
  }
  assert.equal(coordinationAckSchema.safeParse({ itemId: "q1", deliveryId: "same-id", receiptId: "claimed" }).success, false);
});

test("duplicate and replayed RPC answers without trusted provenance leave the question open and the executor idle", async t => {
  const f = await fixture(t, { contract: 9 });
  f.port.readDeliveryTurn = async () => ({ kind: "waiting", reason: "running" });
  f.port.showCoordinationCard = async () => {};
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId })).ok, true);
  await f.settle();
  const { execute: { id: executorId }, pending: { id: deliveryId } } = await f.live();
  const itemId = "format";
  const turnId = "format-question";
  const text = block("input", { coordination: { kind: "register", submit: { itemId, targets: ["main"], payload: question } } });
  f.port.readDeliveryTurn = async () => ({ kind: "settled", receiptId: deliveryId, turnId, outcome: "completed",
    history: { key: turnId, text, failed: null, messageIds: [deliveryId] } });
  f.agents.get(executorId).status = "idle";
  await f.engine.deliveryEnded(executorId, { turnId, outcome: "completed" });
  await f.settle();
  const item = (await f.engine.list()).workflows.find(row => row.id === f.id).coordination[0];
  assert.equal(item.stage, "open");
  assert.equal(item.answer, null);
  assert.equal(item.deliveryId, null);
  assert.equal(f.sent.length, 1);
  const generation = /\[result-delivery:v1:([1-9][0-9]*):[a-f0-9]{64}\]$/.exec((await f.state()).detail)?.[1];
  assert.ok(generation);
  await f.engine.close();

  const state = path.join(f.dir, "state.json");
  await copyFile(f.file, state);
  const generations = path.join(f.dir, "result-delivery", f.id);
  const record = path.join(generations, `${generation}.json`);
  const initial = await Promise.all([readFile(state), readFile(record), readdir(generations)]);
  const { workflowId, approvalId, instructionId } = item;
  const input = answerCoordination.input.parse({ workflowId, approvalId, instructionId, itemId,
    replyId: "unverified-reply", value: { optionId: "csv" } });
  const send = t.mock.fn(async () => {});
  const context = { paseo: {
    agents: { ref: id => ({
      refresh: async () => ({ agent: { ...f.agents.get(id), provider: "codex", pendingPermissions: [] } }),
      send,
    }) },
    workspaces: { ref: () => ({ refresh: async () => ({ projectId: "project" }) }) },
  } };
  const previousStateDir = process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = f.dir;
  try {
    // Repeat the same click concurrently, then replay it after the plugin reloads the journal.
    for (const attempts of [[input, input], [input]]) {
      const handlers = new Map();
      const stop = contribute({
        addHook: () => () => {},
        handle: (contract, handler) => handlers.set(contract.name, handler),
      });
      try {
        const listQuestions = async () => (await handlers.get(status.name)({}, context))
          .workflows.find(row => row.id === f.id).coordination;
        assert.deepEqual(await listQuestions(), [item]);
        const results = await Promise.all(attempts.map(reply => handlers.get(answerCoordination.name)(reply, context)));
        for (const reply of results) {
          const result = answerCoordination.output.parse(reply);
          assert.equal(result.ok, false);
          assert.match(result.detail, /사용자 출처를 확인할 수 없/);
        }
        assert.deepEqual(await listQuestions(), [item]);
      } finally {
        await stop();
      }
      assert.equal(send.mock.callCount(), 0);
      assert.deepEqual(await Promise.all([readFile(state), readFile(record), readdir(generations)]), initial);
    }
  } finally {
    if (previousStateDir === undefined) delete process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
    else process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = previousStateDir;
  }
});

test("the coordination tools delegate with the authenticated agent ID and preserve tool replies", async () => {
  const calls = [];
  const reply = (method, ...args) => {
    calls.push([method, ...args]);
    return { ok: true, method };
  };
  const tools = createCoordinationTools({
    async coordinationSubmit(...args) { return reply("submit", ...args); },
    async coordinationCheckpoint(agentId) {
      if (agentId === "unavailable") throw new Error("기록을 읽을 수 없습니다.");
      return reply("checkpoint", agentId);
    },
    async coordinationAck(...args) { return reply("ack", ...args); },
  });
  assert.deepEqual(Object.values(tools).map(tool => tool.name), [
    "coordination_submit", "coordination_checkpoint", "coordination_ack",
  ]);
  const submit = { itemId: "q1", targets: ["A"], payload: question };
  const ack = { itemId: "q1", deliveryId: "delivery-1", applied: true };
  for (const [method, input] of [["submit", submit], ["checkpoint", {}], ["ack", ack]]) {
    const tool = tools[method];
    assert.equal(tool.input.safeParse({ ...input, agentId: "claimed" }).success, false);
    const result = { ok: true, method };
    assert.deepEqual(await tool.execute(tool.input.parse(input), { agent: { id: "authenticated" } }), {
      text: JSON.stringify(result), structuredContent: result,
    });
  }
  assert.deepEqual(calls, [
    ["submit", "authenticated", submit], ["checkpoint", "authenticated"], ["ack", "authenticated", ack],
  ]);

  assert.deepEqual(await tools.checkpoint.execute({}, { agent: { id: "unavailable" } }), {
    text: "기록을 읽을 수 없습니다.", isError: true,
  });
});

test("the current approval, instruction, actor, targets, and owned files limit all caller mutations", () => {
  const supplement = register({ kind: "supplement", text: "A의 CSV 헤더를 바로잡으세요." });
  assert.equal(authorizeCoordinationEvent(scope, planner, supplement, { repository: "/approved", files: ["src/a/headers.ts"] }), true);
  assert.equal(authorizeCoordinationEvent(scope, planner, supplement, { repository: "/another" }), false);
  assert.equal(authorizeCoordinationEvent(scope, planner, supplement, { files: ["src/b.ts"] }), false);
  assert.equal(authorizeCoordinationEvent(scope, planner, supplement, { files: ["src/abc/file.ts"] }), false);
  assert.equal(authorizeCoordinationEvent(scope, planner, { ...supplement, item: { ...supplement.item, targets: ["D"] } }), false);
  assert.equal(authorizeCoordinationEvent(scope, planner, { ...supplement, item: { ...supplement.item, sourceAgentId: "other" } }), false);
  assert.equal(authorizeCoordinationEvent(scope, executor, supplement), false);
  assert.equal(authorizeCoordinationEvent(scope, planner, register()), false);
  assert.equal(authorizeCoordinationEvent(scope, { kind: "agent", agentId: "subagent" }, register()), false);
  assert.equal(authorizeCoordinationEvent(scope, executor, register()), true);
  for (const actor of [executor, planner, host]) {
    assert.equal(authorizeCoordinationEvent(scope, actor, answer()), false);
  }
  assert.equal(authorizeCoordinationEvent(scope, user, answer()), true);
  assert.equal(authorizeCoordinationEvent(scope, user, answer(undefined, { approvalId: "retired" })), false);
  assert.equal(authorizeCoordinationEvent(scope, user, answer(undefined, { instructionId: "previous" })), false);
  assert.equal(authorizeCoordinationEvent(scope, host, delivery("sent", "stable-id")), true);
  assert.equal(authorizeCoordinationEvent(scope, executor, delivery("sent", "stable-id")), false);
  assert.equal(authorizeCoordinationEvent(scope, planner, delivery("received", "stable-id")), false);
  assert.equal(authorizeCoordinationEvent(scope, executor, delivery("received", "stable-id")), true);
});

test("a question persists its card and opens delivery only for one valid user answer", () => {
  const initial = emptyCoordination();
  const open = append(initial, register());
  assert.deepEqual(initial, { version: 1, items: [], outbox: [], consumed: [] });
  assert.equal(open.items[0].stage, "open");
  assert.equal(open.items[0].deliveryId, null);
  assert.deepEqual(open.outbox.map(effect => effect.kind), ["show_card"]);
  assert.equal(hasPendingCoordination(open), true);
  assert.equal(append(open, register()), open);
  assert.equal(append(open, answer({ optionId: "unknown" })), open);

  const displayed = completeCoordinationEffect(open, open.outbox[0].id);
  assert.deepEqual(displayed.outbox, []);
  assert.equal(hasPendingCoordination(displayed), true);
  assert.equal(completeCoordinationEffect(displayed, open.outbox[0].id), displayed);
  const restored = coordinationSchema.parse(JSON.parse(JSON.stringify(displayed)));
  const answered = append(restored, answer());
  assert.equal(answered.items[0].stage, "ready");
  assert.deepEqual(answered.items[0].answer, { replyId: "reply-1", value: { optionId: "csv" } });
  assert.deepEqual(answered.outbox.map(effect => [effect.kind, effect.id]), [["deliver", answered.items[0].deliveryId]]);
  assert.equal(append(answered, answer()), answered);
  assert.equal(append(answered, answer({ optionId: "json" }, { eventId: "different-click" })), answered);
  assert.equal(completeCoordinationEffect(answered, answered.items[0].deliveryId), answered);
});

test("choosing mobile push notifications only publishes a product question and delivers its answer", () => {
  const payload = {
    kind: "question", text: "알림은 모바일 푸시로 할까요, 이메일로 할까요?",
    options: [
      { id: "mobile-push", label: "모바일 푸시", impact: "앱에서 알림을 받습니다." },
      { id: "email", label: "이메일", impact: "메일함에서 알림을 받습니다." },
    ],
  };
  const submit = coordinationSubmitSchema.parse({ itemId: key.itemId, targets: ["A", "C"], payload });
  const registration = register(submit.payload);
  assert.equal(authorizeCoordinationEvent(scope, executor, registration), true);
  assert.equal(authorizeCoordinationEvent(scope, planner, registration), false);

  const open = append(emptyCoordination(), registration);
  assert.deepEqual(open.outbox.map(effect => effect.kind), ["show_card"]);
  const reply = { approvalId: key.approvalId, instructionId: key.instructionId, itemId: key.itemId,
    replyId: "notification-choice", value: { optionId: "mobile-push" } };
  for (const approval of [{ pushTargets: [] }, { requestId: "git-approval", approved: true },
    { requestId: "permission-1", behavior: "allow" }]) {
    assert.equal(coordinationSubmitSchema.safeParse({ ...submit, ...approval }).success, false);
    assert.equal(coordinationAnswerSchema.safeParse({ ...reply, ...approval }).success, false);
  }
  const { replyId, value } = coordinationAnswerSchema.parse(reply);
  const response = { ...key, kind: "answer", eventId: `answer:${replyId}`, answer: { replyId, value } };
  assert.equal(authorizeCoordinationEvent(scope, executor, response), false);
  assert.equal(authorizeCoordinationEvent(scope, host, response), false);
  assert.equal(authorizeCoordinationEvent(scope, user, response), true);

  const answered = append(open, response);
  assert.deepEqual(answered.items[0].answer, { replyId, value });
  assert.deepEqual(answered.outbox.map(effect => [effect.kind, effect.id]), [["deliver", answered.items[0].deliveryId]]);
  assert.equal(append(answered, response), answered);
});

test("two independent questions retain their individual choices and reject a replayed reply ID", () => {
  const first = append(emptyCoordination(), register());
  const itemId = "q2";
  const second = append(first, { ...register(question, { itemId }), eventId: "register-q2" });
  assert.equal(second.items.length, 2);
  const answered = append(second, answer());
  assert.equal(append(answered, answer({ optionId: "json" }, { itemId, eventId: "answer-q2" })), answered);
  const both = append(answered, answer({ text: "TSV" }, {
    itemId, eventId: "answer-q2", answer: { replyId: "reply-2", value: { text: "TSV" } },
  }));
  assert.deepEqual(both.items.map(item => item.answer.value), [{ optionId: "csv" }, { text: "TSV" }]);
  assert.notEqual(both.items[0].deliveryId, both.items[1].deliveryId);
  assert.deepEqual(both.outbox.map(effect => effect.kind), ["deliver", "deliver"]);
});

test("restored registration is idempotent by item but a distinct item publishes its own card", () => {
  const initial = append(emptyCoordination(), register());
  const published = completeCoordinationEffect(initial, initial.outbox[0].id);
  const restored = coordinationSchema.parse(JSON.parse(JSON.stringify(published)));
  assert.equal(append(restored, register()), restored);
  assert.equal(append(restored, { ...register(), eventId: "register-q1-from-other-turn" }), restored);
  const changed = { ...question, text: "다른 형식을 선택하세요." };
  assert.equal(append(restored, { ...register(changed), eventId: "conflicting-register-q1" }), restored);

  const second = { ...register(changed, { itemId: "q2" }), eventId: "register-q2" };
  const both = append(restored, second);
  assert.deepEqual(both.items.map(({ itemId, payload }) => [itemId, payload.text]), [
    ["q1", question.text], ["q2", changed.text],
  ]);
  assert.deepEqual(both.outbox.map(({ kind, itemId }) => [kind, itemId]), [["show_card", "q2"]]);
  assert.notEqual(both.outbox[0].id, initial.outbox[0].id);
  assert.equal(append(both, { ...second, eventId: "register-q2-from-other-turn" }), both);
});

test("send, receipt, and application advance independently and require the original delivery ID", () => {
  const event = register({ kind: "report_request", text: "현재 결과를 보고하세요." });
  const ready = append(emptyCoordination(), event);
  const id = ready.items[0].deliveryId;
  assert.equal(id, append(emptyCoordination(), event).items[0].deliveryId);
  assert.equal(append(ready, delivery("sent", "unrelated")), ready);
  assert.equal(append(ready, delivery("applied", id)), ready);

  const sent = append(ready, delivery("sent", id));
  assert.equal(sent.items[0].stage, "sent");
  assert.equal(sent.items[0].receiptId, "receipt-sent");
  assert.deepEqual(sent.outbox, []);
  assert.equal(hasPendingCoordination(sent), true);
  assert.equal(append(sent, delivery("applied", id)), sent);

  const received = append(sent, delivery("received", id));
  assert.equal(received.items[0].stage, "received");
  assert.equal(received.items[0].receiptId, "receipt-received");
  assert.equal(hasPendingCoordination(received), true);
  assert.equal(append(received, delivery("applied", "another")), received);

  const applied = append(received, delivery("applied", id));
  assert.equal(applied.items[0].stage, "applied");
  assert.equal(applied.items[0].receiptId, "receipt-applied");
  assert.equal(hasPendingCoordination(applied), false);
  assert.equal(append(applied, delivery("applied", id)), applied);
});

test("checkpoint acknowledgment can resolve an uncertain send without a second delivery", () => {
  const ready = append(append(emptyCoordination(), register()), answer());
  const replayed = coordinationSchema.parse(JSON.parse(JSON.stringify(ready)));
  const id = ready.items[0].deliveryId;
  assert.equal(replayed.outbox[0].id, id);
  const received = append(replayed, delivery("received", id));
  assert.equal(received.items[0].stage, "received");
  assert.deepEqual(received.outbox, []);
  assert.equal(append(received, delivery("sent", id)), received);
});

test("cancelled items ignore late answers and a new approved instruction gets its own IDs", () => {
  const open = append(emptyCoordination(), register());
  const cancelled = append(open, { ...key, kind: "cancel", eventId: "cancel-q1" });
  assert.equal(cancelled.items[0].stage, "cancelled");
  assert.equal(hasPendingCoordination(cancelled), false);
  assert.equal(append(cancelled, answer()), cancelled);

  const newScope = { approvalId: "approval-2", instructionId: "instruction-2" };
  const renewed = append(cancelled, register(question, newScope));
  assert.deepEqual(renewed.items.map(item => item.stage), ["cancelled", "open"]);
  assert.notEqual(renewed.outbox[0].id, open.outbox[0].id);
  assert.equal(authorizeCoordinationEvent({ ...scope, ...newScope }, user, answer()), false);
});
