// design-stage3 C-4·C-5 (F-1 C1~C5): in contract 12 교차개발 a follow-up plan review never stops development by itself.
// A planner that answers a revision request without a plan is asked once more and then waits visibly with the card's
// exits; an unusable reviewer is replaced once and then the version goes on unverified, its scope still checked.
// The start is stored the way beginDevelopment stores 교차개발 (as in tests/cross-development-12.test.mjs).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { WorkflowEngine } from "../server/engine.ts";
import { applySelectionBatch } from "../server/executor-selection.ts";
import { CROSS_PLAN } from "../server/start-instructions.ts";
import { executorSelectionSchema } from "../shared/executor-selection.ts";
import { reviewSelectionSchema } from "../shared/plan-review.ts";
import { fixture, flush } from "./brainstorm-fixture.mjs";
import { answerFollow, answerMain, containing, document, received, submission, verdict } from "./follow-up-fixture.mjs";

const executorModel = { provider: "claude", model: "builder", thinking: "high" };
const reviewerModel = { provider: "codex", model: "builder", thinking: "high" };
const SCOPE = "교차개발 범위";
const REVISE = "후속 계획 검증 결과를";
const UNVERIFIED_COPY = "검증 없이 전달하는 후속 계획 고정 사본입니다.";

/** Timeline cards the engine posts, once per id. */
function timelines() {
  const posts = [];
  class Engine extends WorkflowEngine {
    constructor(file, port, ...rest) {
      port.ensureWaitCard = async (agentId, card) => {
        if (!posts.some(post => post.agentId === agentId && post.id === card.id)) posts.push(structuredClone({ agentId, ...card }));
        return true;
      };
      super(file, port, ...rest);
    }
  }
  return { posts, Engine };
}
const cardsSettled = async f => {
  for (let i = 0; i < 3; i++) { await flush(); await Promise.all([...(f.engine.waitCardInFlight?.values() ?? [])]); }
};

/** A 교차개발 task with the plan review on: first plan reviewed, implemented, and the result handed to the planner. */
async function cross(t, { maxRounds, Engine } = {}) {
  const f = await fixture(t, { mode: "undecided", contract: 12, ...(Engine ? { Engine } : {}) });
  f.port.reviewerModes = async provider => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
  await f.engine.serial(async () => {
    const w = (await f.engine.db()).workflows[0];
    const catalog = provider => f.engine.executorChoice.catalog(w, provider);
    const draft = executorSelectionSchema.parse({});
    await applySelectionBatch(draft, executorModel, catalog);
    const reviewSelection = reviewSelectionSchema.parse({ enabled: true });
    await applySelectionBatch(reviewSelection, reviewerModel, catalog);
    await f.engine.planReviewGate.validate(w, reviewSelection);
    f.engine.newPushPhase(w);
    Object.assign(w, {
      pushTargets: [], goal: SCOPE, brainstorm: false, singlePlan: null, wantsFederation: false, status: "active", asker: null,
      startChoice: { version: 12, method: "cross", build: "single", model: executorModel, review: reviewerModel, placement: "wait",
        scope: SCOPE, requestId: "cross-follow-up" },
      mode: "federated", selectionDraft: draft, reviewSelection, implementationReserved: true, reservedPlacement: "wait",
    });
    f.engine.queue(w, "plan", CROSS_PLAN("single", SCOPE), "plan");
    f.engine.touch(w, "개발 시작을 접수했습니다.");
    await f.engine.save();
    await f.engine.advance(w);
  });
  await f.settle();
  await answerMain(f, "plan", "plan", { next: "작업 ID: test\ndocs/changes/test/handoff.md 구현" });
  let w = await f.live();
  assert.equal(w.pending?.role, "reviewer", w.detail);
  await answerMain(f, "reviewer", "result", { planReview: { planHash: w.heldApproval.decisionHash, verdict: "APPROVED", findings: [] } });
  await answerMain(f, "plan", "note");
  w = await f.live();
  assert.ok(w.execute, w.detail);
  assert.equal(w.pending?.role, "execute", w.detail);
  await answerMain(f, "execute", "result", { summary: "구현 완료" });
  w = await f.live();
  assert.equal(w.pending?.role, "plan", w.detail);
  if (maxRounds) w.planReview.maxRounds = maxRounds;
  const x = {
    f, target: w.execute.id, planner: w.plan.id,
    follow: async () => (await f.live()).followUp,
    view: async () => (await f.engine.list()).workflows.find(row => row.id === f.id).followUp,
    submit: async (documents, next, scope = "within", extra = {}) => answerMain(f, "plan", "plan", submission(documents, next, scope, extra)),
    resubmit: async (documents, next, scope = "within", extra = {}) => answerFollow(f, "plan", "plan", submission(documents, next, scope, extra)),
    verdictFor: async (blocked = false, scope = "within") =>
      answerFollow(f, "reviewer", "result", { planReview: verdict((await x.follow()).version.hash, blocked, scope) }),
    act: (action, extra = {}) => f.engine.followUpAction({ id: f.id, action, ...extra }),
  };
  return x;
}

test("C1 a revision request answered without a plan is asked once more, then waits visibly; retry sends it again", async t => {
  const host = timelines();
  const x = await cross(t, { Engine: host.Engine }), { f } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  assert.equal((await x.follow()).stage, "reviewing");
  await x.verdictFor(true);
  let follow = await x.follow();
  assert.equal(follow.stage, "revising");
  assert.equal(follow.pending.purpose, "revise");
  assert.equal(containing(f, x.planner, REVISE).length, 1);

  await answerFollow(f, "plan", "note");
  let w = await f.live();
  assert.equal(containing(f, x.planner, REVISE).length, 2, "asked once more");
  assert.equal(w.status, "active", w.detail);
  assert.match(w.detail, /새 계획 없이 응답했습니다\. 한 번 다시 요청합니다\./);

  await answerFollow(f, "plan", "note");
  w = await f.live();
  follow = w.followUp;
  assert.equal(containing(f, x.planner, REVISE).length, 2, "not a third time by itself");
  assert.deepEqual([w.status, w.asker, follow.stage], ["needs_input", "plan", "revising"]);
  assert.ok(follow.reason && follow.action);
  assert.equal(follow.pending.stage, "queued", "the same request is kept for the retry");
  const view = await x.view();
  assert.equal(view.waiting, true);
  assert.equal(view.skippable, true);
  assert.equal(view.renewable, true);
  assert.equal(view.blockedVerdict, true);
  await cardsSettled(f);
  assert.equal(host.posts.filter(post => post.kind === "follow-up-wait" && post.data.stage === "revising").length, 1,
    "the planning conversation gets the wait card");

  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, x.planner, REVISE).length, 2, "the visible wait sends nothing by itself");
  const retried = await x.act("retry");
  assert.equal(retried.ok, true, retried.detail);
  assert.equal(containing(f, x.planner, REVISE).length, 3, "retry sends the same request again");
  w = await f.live();
  assert.equal(w.status, "active");
  assert.equal(w.followUp.stage, "revising");
});

test("C2 skip from the visible revising wait hands the version on once, records the gap, and a restart adds nothing", async t => {
  const x = await cross(t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  await x.verdictFor(true);
  await answerFollow(f, "plan", "note");
  await answerFollow(f, "plan", "note");
  assert.equal((await f.live()).status, "needs_input");
  const before = received(f, target).length;
  const result = await x.act("skip");
  assert.equal(result.ok, true, result.detail);
  let w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.equal(received(f, target).length, before + 1);
  assert.ok(received(f, target).at(-1).prompt.includes(UNVERIFIED_COPY));
  assert.deepEqual(w.reviewGaps.map(g => g.kind), ["follow-up"]);
  assert.match(w.reviewGaps[0].text, /^후속 계획 세대 \d+ 검증 없이 전달: 사용자가/);
  assert.deepEqual(w.followUpSkip, { generation: w.followUp.generation, hash: w.followUp.version.hash });
  await f.restart();
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, "B 지시").length, 1, "never twice");
  w = await f.live();
  assert.deepEqual(w.reviewGaps.map(g => g.kind), ["follow-up"]);
  assert.equal((await x.act("skip")).ok, false, "a delivered generation cannot be skipped again");
  assert.equal(containing(f, target, "B 지시").length, 1);
});

test("C3 skip of a plan that changes the executor model waits for the scope approval without the unjudged reason", async t => {
  const x = await cross(t), { f, target } = x;
  const reviewer = (await f.live()).reviewer.id;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시", "within", { executorModel: "codex/other" });
  await x.verdictFor(true);
  const before = received(f, target).length;
  assert.equal((await x.act("skip")).ok, true);
  let w = await f.live();
  assert.equal(w.followUp.stage, "scope");
  assert.match(w.followUp.reason, /구현 모델이/);
  assert.ok(!w.followUp.reason.includes("검토자가 위임 범위를 판정하지 않았습니다"), w.followUp.reason);
  assert.equal(w.status, "needs_input");
  assert.equal(received(f, target).length, before, "nothing goes out before the user approves the scope");
  assert.equal((await x.act("skip")).ok, false, "the scope wait is not skippable");
  assert.equal((await x.act("approve")).ok, true);
  w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.equal(containing(f, reviewer, "B 지시").length, 1, "the reviewer saw it once, before the skip");
});

test("C4 skip is refused in replace and stopped, and nothing changes", async t => {
  const x = await cross(t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  const before = received(f, target).length, sent = f.sent.length;
  for (const [stage, pattern] of [["replace", /지정 문서가 바뀌어/], ["stopped", /기록이 맞지 않음/]]) {
    const w = await f.live();
    w.followUp.stage = stage;
    w.followUp.reason = stage === "stopped" ? "기록이 맞지 않음" : "문서 바뀜";
    const result = await x.act("skip");
    assert.equal(result.ok, false, stage);
    assert.match(result.detail, pattern);
    assert.equal((await f.live()).followUp.stage, stage);
    assert.equal((await f.live()).followUpSkip, undefined);
  }
  assert.equal(received(f, target).length, before);
  assert.equal(f.sent.length, sent);
});

test("C5 a reviewer that is no longer read-only is replaced once, then the version goes on unverified with its scope checked", async t => {
  const x = await cross(t), { f, target } = x;
  const old = (await f.live()).reviewer.id;
  const created = f.created.filter(row => row.role === "reviewer").length;
  f.port.reviewerModes = async () => ({ enabled: true, modes: ["full-access", "bypassPermissions"] });
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  await f.engine.tick();
  const w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.deepEqual(w.followUpRenewed, { generation: w.followUp.generation, hash: w.followUp.version.hash });
  assert.ok(w.history.includes(old), "the old reviewer was set aside");
  assert.equal(f.created.filter(row => row.role === "reviewer").length, created, "a reviewer that cannot be used is never created");
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.ok(received(f, target).at(-1).prompt.includes(UNVERIFIED_COPY));
  assert.equal(w.reviewGaps.length, 1);
  assert.match(w.reviewGaps[0].text, /검증 담당을 쓸 수 없어 검증 없이 전달합니다: /);
  assert.equal(w.status, "active");
  await f.restart();
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, "B 지시").length, 1);
});

test("C5 an archived reviewer is recreated once; when the new one cannot be created the version goes on unverified", async t => {
  const x = await cross(t), { f, target } = x;
  const old = (await f.live()).reviewer.id;
  f.agents.get(old).archived = true;
  const create = f.port.create;
  let failing = true;
  f.port.create = async (w, role, m, ...rest) => {
    if (role === "reviewer" && failing) throw new Error("검증 대화를 만들지 못했습니다.");
    return create(w, role, m, ...rest);
  };
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  let w = await f.live();
  assert.equal(w.followUp.stage, "saved", w.detail);
  assert.equal(w.reviewer, null, "the archived reviewer is set aside; the next delivery creates a new one");
  assert.ok(w.history.includes(old));
  assert.equal(w.status, "active");
  assert.equal(w.followUp.round, 0, "the round is kept");
  await f.engine.tick();
  w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.match(w.reviewGaps.at(-1).text, /검증 대화를 만들지 못했습니다/);
  failing = false;
});

test("C5 an archived reviewer is recreated once and the new conversation reviews the same version", async t => {
  const x = await cross(t), { f, target } = x;
  const old = (await f.live()).reviewer.id;
  f.agents.get(old).archived = true;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  await f.engine.tick();
  let w = await f.live();
  const fresh = w.reviewer.id;
  assert.notEqual(fresh, old);
  assert.ok(w.reviewer.workspaceId);
  assert.equal(w.followUp.stage, "reviewing", w.detail);
  assert.equal(w.followUp.round, 1);
  assert.equal(containing(f, fresh, w.followUp.version.hash).length, 1);
  assert.equal(containing(f, old, w.followUp.version.hash).length, 0);
  await x.verdictFor(false);
  await answerFollow(f, "plan", "note");
  await f.engine.tick();
  w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.ok(!received(f, target).at(-1).prompt.includes(UNVERIFIED_COPY));
  assert.equal(w.reviewGaps ?? undefined, undefined, "a reviewed version leaves no gap");
});

test("C5 a reviewer archived after it received the request never pauses: recreated once, then the version goes on unverified", async t => {
  const x = await cross(t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  let w = await f.live();
  assert.equal(w.followUp.stage, "reviewing", w.detail);
  assert.deepEqual([w.followUp.pending?.role, w.followUp.pending?.stage], ["reviewer", "sent"]);
  const old = w.reviewer.id, hash = w.followUp.version.hash;
  // The request went to a conversation that is now archived: no answer will come.
  f.agents.get(old).archived = true;
  await f.engine.tick();
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.doesNotMatch(w.detail, /자동 진행을 멈췄습니다/);
  assert.ok(w.history.includes(old), "the archived reviewer is set aside");
  assert.deepEqual(w.followUpRenewed, { generation: w.followUp.generation, hash });
  assert.equal(f.engine.archivedMembers.has(f.id), false);
  assert.equal((await f.engine.list()).workflows.find(row => row.id === f.id).resumeRefusal, undefined);
  await f.engine.tick();
  w = await f.live();
  const fresh = w.reviewer.id;
  assert.notEqual(fresh, old);
  assert.equal(w.followUp.stage, "reviewing", w.detail);
  assert.equal(containing(f, fresh, hash).length, 1, "the same version goes to the new conversation");

  // The new conversation is archived too: no second recreation, the version goes on unverified with its scope checked.
  f.agents.get(fresh).archived = true;
  await f.engine.tick();
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.followUp.stage, "delivered", w.detail);
  // The step that saw the archive ends there; the next one sends the executor's instruction.
  await f.engine.tick();
  w = await f.live();
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.ok(received(f, target).at(-1).prompt.includes(UNVERIFIED_COPY));
  assert.match(w.reviewGaps.at(-1).text, /검증 담당을 쓸 수 없어 검증 없이 전달합니다: 검증 대화가 보관되었거나 없습니다/);
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(containing(f, target, "B 지시").length, 1, "delivered once");
  assert.equal((await f.live()).status, "active");
});

test("C5 a follow-up reviewer archived while the task is paused does not refuse the resume; the next step recovers it", async t => {
  const x = await cross(t), { f } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  let w = await f.live();
  const old = w.reviewer.id;
  assert.equal((await f.engine.control(f.id, "pause")).ok, true);
  f.agents.get(old).archived = true;
  assert.equal((await f.engine.list()).workflows.find(row => row.id === f.id).resumeRefusal, undefined);
  assert.equal((await f.engine.control(f.id, "resume")).ok, true);
  await f.engine.tick();
  w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.ok(w.history.includes(old));
  assert.equal(w.followUp.stage === "saved" || w.followUp.stage === "reviewing", true, w.followUp.stage);
});

test("C5 contract 11 (same record): an archived follow-up reviewer still pauses and refuses the resume", async t => {
  const x = await cross(t), { f } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  const w = await f.live();
  w.contract = 11;
  f.agents.get(w.reviewer.id).archived = true;
  await f.engine.tick();
  assert.equal(w.status, "paused", w.detail);
  assert.equal(w.followUpRenewed, undefined);
  await assert.rejects(f.engine.control(f.id, "resume"), /보관되어 재개할 수 없습니다/);
});

test("C2 skip at the limit and while blocked delivers once; renew at the limit reviews again in a new conversation", async t => {
  // Limit: one round, blocked, a changed version.
  const limit = await cross(t, { maxRounds: 1 });
  const doc = await document(limit.f, "b.md", "b-본문");
  await limit.submit([doc], "B 지시");
  await limit.verdictFor(true);
  await writeFile(doc, "c-본문");
  await limit.resubmit([doc], "C 지시");
  assert.equal((await limit.follow()).stage, "limit");
  assert.equal((await limit.act("skip")).ok, true);
  assert.equal((await limit.follow()).stage, "delivered");
  assert.equal(containing(limit.f, limit.target, "C 지시").length, 1);
  assert.equal(containing(limit.f, limit.target, "B 지시").length, 0);

  const again = await cross(t, { maxRounds: 1 });
  const doc2 = await document(again.f, "b.md", "b-본문");
  await again.submit([doc2], "B 지시");
  const old = (await again.f.live()).reviewer.id;
  await again.verdictFor(true);
  await writeFile(doc2, "c-본문");
  await again.resubmit([doc2], "C 지시");
  assert.equal((await again.follow()).stage, "limit");
  assert.equal((await again.act("renew")).ok, true);
  const w = await again.f.live();
  assert.notEqual(w.reviewer.id, old);
  assert.equal(w.followUp.stage, "reviewing", w.detail);
  assert.equal(w.followUp.maxRounds, 2);
  assert.equal(containing(again.f, w.reviewer.id, w.followUp.version.hash).length, 1);
  assert.equal(w.followUpRenewed, undefined, "a user's renew is not the automatic one");
});
