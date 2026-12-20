import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { capabilities, crossLiveness, reviewNeverStalls } from "../shared/capabilities.ts";
import { BLOCKED_NOTE_REASK, HALT_TEXT, PLAN_HASH_REPAIR, planReviewSchema } from "../shared/plan-review.ts";
import { followUpSchema, followUpView, FOLLOW_UP_STEPS } from "../shared/follow-up.ts";
import { control, followUpAction, selectPlanReview, workflowViewSchema } from "../shared/contracts.ts";
import { ReviewerUnavailable } from "../server/reviewer-unavailable.ts";
import { addReviewGap, REVIEW_GAP_LIMIT, reviewGapSchema } from "../server/review-gaps.ts";
import { DELIVERY_UNCONFIRMED_REFUSAL, FAILURE_LINK_DEFERRALS, RESEND_PREFIX, STOPPED_MEMBER_RECHECK_MS } from "../server/delivery-exits.ts";
import { emptyCoordination } from "../server/executor-coordination.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { previousBuild } from "./previous-build.mjs";

// design-stage3 F0 (G-2): the predicates, the stored optional fields, the view fields, the RPC inputs and the empty
// entry points every second-round branch builds on. The base commit is the build before this stage.
const BASE_COMMIT = "4f9d217";
const H = "a".repeat(64);
const choice = method => ({ version: 12, method, build: method === "cross" ? "single" : null,
  model: method === "solo" ? null : { provider: "codex", model: "builder", thinking: "high" }, review: null, placement: "wait",
  scope: "범위", requestId: "r" });
const newViewKeys = ["reviewGaps", "resultWait", "executorQuestion", "delegatedBlocked"];
const stage3Fields = () => ({
  reviewGaps: [{ kind: "plan", text: "첫 계획 검증 없음: 사용자가 건너뜀", at: 1 }, { kind: "follow-up", text: "후속 계획 세대 2 검증 없이 전달: 한도", at: 2 }],
  followUpSkip: { generation: 2, hash: H },
  followUpRenewed: { generation: 2, hash: H },
});
const reviewFields = { halt: "format", skipped: true, regenerated: true, noteAsked: true, unverifiedReason: "검증 담당을 쓸 수 없습니다." };
// Changes the live task and saves it inside the engine's queue, after the picker card the enrollment posted in the
// background has saved: a direct save outside the queue could otherwise overlap that save, whose earlier snapshot of
// the task may be renamed over this one last.
const edit = async (f, change) => {
  await f.settle();
  await f.engine.serial(async () => {
    change(await f.live());
    await f.engine.save();
  });
};

test("S3-01 reviewNeverStalls and crossLiveness per contract and start method", () => {
  for (let contract = 1; contract <= 12; contract++) {
    for (const method of [undefined, "solo", "parallel", "cross"]) {
      const w = method ? { contract, startChoice: choice(method) } : { contract };
      const label = `${contract}/${method}`;
      assert.equal(reviewNeverStalls(w), contract === 12 && method !== "solo", label);
      assert.equal(crossLiveness(w), contract === 12 && method === "cross", label);
    }
    assert.equal(reviewNeverStalls({ contract, startChoice: null }), contract === 12, `${contract}/null`);
    assert.equal(crossLiveness({ contract, startChoice: null }), false);
  }
  assert.equal(reviewNeverStalls({}), false);
  assert.equal(crossLiveness({}), false);
  // The predicates are new: the earlier capabilities are unchanged by them.
  assert.equal(capabilities({ contract: 12, mode: "federated", startChoice: choice("parallel") }).followUpReview, false);
  assert.equal(capabilities({ contract: 12, mode: "federated", startChoice: choice("cross") }).followUpReview, true);
});

test("S3-02 the plan review fields are optional, round-trip, and leave a record without them as it was", () => {
  const plain = planReviewSchema.parse({});
  assert.deepEqual(Object.keys(plain).toSorted(), ["error", "hash", "maxRounds", "outcome", "path", "round", "stage", "verdict"]);
  const full = planReviewSchema.parse({ ...plain, stage: "limit", ...reviewFields });
  assert.deepEqual(planReviewSchema.parse(JSON.parse(JSON.stringify(full))), full);
  for (const halt of ["violation", "hash", "format", "note", "reviewer"])
    assert.equal(planReviewSchema.safeParse({ halt }).success, true, halt);
  assert.equal(planReviewSchema.safeParse({ halt: "other" }).success, false);
  // No stage was added (H-3).
  assert.equal(planReviewSchema.safeParse({ stage: "skipped" }).success, false);
  assert.match(PLAN_HASH_REPAIR(H), new RegExp(`planHash는 ${H}입니다`));
  assert.match(BLOCKED_NOTE_REASK, /note로는 진행할 수 없습니다/);
  assert.equal(HALT_TEXT.violation, "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다.");
  assert.equal(HALT_TEXT.note, "계획 담당이 차단 판정 뒤 새 계획 없이 두 번 응답했습니다.");
  assert.match(RESEND_PREFIX("old-1"), /^\[다시 보냄\] 이전 지시\(전달 ID: old-1\)/);
  assert.match(DELIVERY_UNCONFIRMED_REFUSAL, /전달 확인 후 다시 보내기/);
  assert.equal(FAILURE_LINK_DEFERRALS, 5);
  assert.equal(STOPPED_MEMBER_RECHECK_MS, 600_000);
  const error = new ReviewerUnavailable("검증 모델을 다시 선택하세요.");
  assert.ok(error instanceof Error);
  assert.equal(error.message, "검증 모델을 다시 선택하세요.");
});

test("S3-02 the task's new fields are stored, restored, and absent bytes stay the earlier build's bytes", async t => {
  const f = await fixture(t, { contract: 10 });
  // Writes the loaded rows again (the key order of a loaded row is its schema's order, not the enrollment's).
  const rewrite = async () => {
    await f.settle();
    await f.engine.serial(async () => {
      const row = (await f.engine.db()).workflows[0];
      row.detail += " ";
      await f.engine.save();
      row.detail = row.detail.slice(0, -1);
      await f.engine.save();
    });
    return readFile(f.file, "utf8");
  };
  await f.restart();
  const before = await rewrite();
  for (const key of [...Object.keys(stage3Fields()), "autoResent"]) assert.equal(before.includes(`"${key}"`), false, key);

  await edit(f, w => {
    Object.assign(w, stage3Fields());
    Object.assign(w.planReview, reviewFields);
  });
  const stored = await f.state();
  assert.deepEqual(stored.reviewGaps, stage3Fields().reviewGaps);
  assert.deepEqual(stored.followUpSkip, stage3Fields().followUpSkip);
  assert.deepEqual(stored.followUpRenewed, stage3Fields().followUpRenewed);
  for (const [key, value] of Object.entries(reviewFields)) assert.equal(stored.planReview[key], value, key);
  await f.restart();
  const back = await f.live();
  assert.deepEqual(back.reviewGaps, stage3Fields().reviewGaps);
  assert.deepEqual(back.followUpSkip, stage3Fields().followUpSkip);
  for (const [key, value] of Object.entries(reviewFields)) assert.equal(back.planReview[key], value, key);

  await edit(f, w => {
    for (const key of Object.keys(stage3Fields())) delete w[key];
    for (const key of Object.keys(reviewFields)) delete w.planReview[key];
  });
  assert.equal(await readFile(f.file, "utf8"), before, "without the new fields the state file is byte for byte the same");

  // The earlier build writes the same bytes for the same task.
  const previous = await previousBuild(BASE_COMMIT);
  t.after(() => previous.dispose());
  await f.restart(undefined, previous.WorkflowEngine);
  assert.equal(await rewrite(), before, "the earlier build writes the same bytes");
});

test("S3-05 the earlier build loads state files that hold every new field", async t => {
  const previous = await previousBuild(BASE_COMMIT);
  t.after(() => previous.dispose());
  // Contract 10: the fields are on the stored row itself. Contract 12: on its guard row and in its checkpoint.
  for (const [contract, mode] of [[10, "federated"], [12, "undecided"]]) {
    const f = await fixture(t, { contract, mode });
    await edit(f, w => {
      Object.assign(w, stage3Fields());
      Object.assign(w.planReview, { stage: "limit", ...reviewFields });
    });
    const raw = await readFile(f.file, "utf8");
    assert.ok(raw.includes('"reviewGaps"') && raw.includes('"unverifiedReason"'), `contract ${contract} stores the fields`);
    await f.restart(undefined, previous.WorkflowEngine);
    const listed = await f.engine.list();
    assert.equal(listed.error ?? null, null, `contract ${contract}`);
    assert.deepEqual(listed.workflows.map(row => row.id), [f.id]);
    if (contract === 10) assert.equal(listed.workflows[0].planReview.stage, "limit");
    // Back on this build the fields are still there (the earlier build did not rewrite them away from the checkpoint).
    await f.restart();
    if (contract === 12) assert.deepEqual((await f.live()).reviewGaps, stage3Fields().reviewGaps);
  }
});

test("S3-03 the view fields follow the stored state", async t => {
  const f = await fixture(t, { contract: 10 });
  const view = async () => {
    const row = (await f.engine.list()).workflows[0];
    assert.equal(workflowViewSchema.safeParse(row).success, true);
    return row;
  };
  let row = await view();
  for (const key of newViewKeys) assert.equal(Object.hasOwn(row, key), false, key);

  const w = await f.live();
  w.reviewGaps = [];
  assert.equal(Object.hasOwn(await view(), "reviewGaps"), false, "an empty record is not shown");
  w.reviewGaps = stage3Fields().reviewGaps;
  assert.deepEqual((await view()).reviewGaps, stage3Fields().reviewGaps.map(g => g.text));

  // The result wait: shown only once deferResultWait stopped it (attempts above five), with the reason in its parentheses.
  const duplicate = t.mock.method(f.engine.recovery, "pendingDuplicate");
  w.status = "needs_input";
  w.recoveryCheck = { attempts: 3, lastCheckedAt: 0, nextCheckAt: 0, reason: "구현 결과 확인 대기 (receipt-missing)" };
  assert.equal(Object.hasOwn(await view(), "resultWait"), false);
  w.recoveryCheck.attempts = 5;
  assert.equal(Object.hasOwn(await view(), "resultWait"), false);
  assert.equal(duplicate.mock.callCount(), 0);
  w.recoveryCheck.attempts = 6;
  assert.deepEqual((await view()).resultWait, { reason: "receipt-missing", duplicate: false });
  assert.equal(duplicate.mock.callCount(), 1);
  w.recoveryCheck.reason = "다른 확인 대기";
  assert.equal(Object.hasOwn(await view(), "resultWait"), false);
  assert.equal(duplicate.mock.callCount(), 1);
  duplicate.mock.restore();
  w.recoveryCheck = null;

  // The executor's question: the protected delivery record in this process asks for the user's answer.
  f.engine.resultDeliveries.set(w.id, { coordination: emptyCoordination(), failedCards: [], coordinationRepairRequested: true });
  try {
    row = await view();
    assert.equal(row.executorQuestion, true);
  } finally { f.engine.resultDeliveries.delete(w.id); }
  assert.equal(Object.hasOwn(await view(), "executorQuestion"), false);

  // deliveryUnconfirmed: an unprotected sending delivery while stopped, never a protected one (D-5).
  w.pending = { id: "p1", role: "plan", prompt: "x", phase: "plan", stage: "sending", instruction: false };
  w.status = "error";
  assert.equal((await view()).deliveryUnconfirmed, true);
  w.status = "active";
  assert.equal((await view()).deliveryUnconfirmed, false);
  w.status = "error";
  f.engine.resultDeliveries.set(w.id, { coordination: emptyCoordination(), failedCards: [] });
  try { assert.equal((await view()).deliveryUnconfirmed, false); } finally { f.engine.resultDeliveries.delete(w.id); }
  w.pending = null;
  w.status = "active";

  // The contract 11 delegation stop.
  assert.equal(Object.hasOwn(await view(), "delegatedBlocked"), false);
  w.delegatedExecution = { phase: "blocked", generation: 1, assignments: [], evidenceRefs: [] };
  assert.equal(Object.hasOwn(await view(), "delegatedBlocked"), false, "contract 10 has no delegation");
  w.contract = 11;
  assert.equal((await view()).delegatedBlocked, true);
  w.delegatedExecution.phase = "executing";
  assert.equal(Object.hasOwn(await view(), "delegatedBlocked"), false);
  delete w.delegatedExecution;
  w.contract = 10;

  // The follow-up card's new fields come from the record and the task's status and review choice.
  w.followUp = followUpSchema.parse({ generation: 2, stage: "revising", maxRounds: 3, round: 1, reason: "계획 담당 응답 없음",
    version: { hash: H, text: "plan", instruction: "do", documents: [], folder: "v1", planScope: "within", decision: {}, inboxKey: "k" },
    verdict: { planHash: H, verdict: "BLOCKED", findings: [{ id: "1", severity: "차단", text: "t", evidence: "e" }] } });
  w.reviewSelection.enabled = true;
  w.status = "needs_input";
  row = await view();
  assert.equal(row.followUp.waiting, true);
  assert.equal(row.followUp.skippable, true);
  assert.equal(row.followUp.renewable, true);
  assert.equal(row.followUp.blockedVerdict, true);
  w.status = "active";
  w.reviewSelection.enabled = false;
  row = await view();
  assert.equal(Object.hasOwn(row.followUp, "waiting"), false);
  assert.equal(Object.hasOwn(row.followUp, "renewable"), false);
  w.followUp = null;
  w.status = "active";
});

test("S3-03 followUpView: the new fields per stage, and the earlier view without the task's state", () => {
  const version = { hash: H, text: "plan", instruction: "do", documents: [], folder: "v1", planScope: "within", decision: {}, inboxKey: "k" };
  const base = { generation: 1, maxRounds: 3, reason: "사유", version };
  const plainKeys = ["action", "generation", "hash", "maxRounds", "path", "reason", "round", "stage", "step", "steps"];
  const stages = ["saved", "reviewing", "revising", "passed", "replace", "scope", "limit", "blocked", "stopped", "delivered", "canceled", "expired"];
  for (const stage of stages) {
    const f = followUpSchema.parse({ ...base, stage });
    assert.deepEqual(Object.keys(followUpView(f)).toSorted(), plainKeys, stage);
    assert.deepEqual(followUpView(f).steps, [...FOLLOW_UP_STEPS]);
    const v = followUpView(f, { status: "needs_input", reviewEnabled: true });
    assert.equal(v.waiting === true, ["saved", "reviewing", "revising", "passed", "replace", "scope", "limit", "blocked"].includes(stage), `waiting ${stage}`);
    assert.equal(v.skippable === true, ["limit", "blocked", "revising", "saved", "reviewing"].includes(stage), `skippable ${stage}`);
    assert.equal(v.renewable === true, ["blocked", "revising", "saved", "reviewing", "limit"].includes(stage), `renewable ${stage}`);
    assert.equal(Object.hasOwn(v, "blockedVerdict"), false);
    const off = followUpView(f, { status: "active", reviewEnabled: false });
    assert.equal(Object.hasOwn(off, "waiting"), false);
    assert.equal(Object.hasOwn(off, "renewable"), false);
  }
  // Without a submitted version nothing can be handed on; without a reason the task is not waiting on this record.
  assert.equal(Object.hasOwn(followUpView(followUpSchema.parse({ ...base, version: null, stage: "limit" }), { status: "needs_input", reviewEnabled: true }), "skippable"), false);
  assert.equal(Object.hasOwn(followUpView(followUpSchema.parse({ ...base, reason: "", stage: "limit" }), { status: "needs_input", reviewEnabled: true }), "waiting"), false);
  assert.equal(followUpView(null, { status: "active", reviewEnabled: true }), null);
});

test("S3-04 the RPC inputs take the new actions and the empty entry points answer 준비 중 without changing the task", async t => {
  for (const action of ["resend_anyway", "accept_result", "answer_executor", "accept_plan_response", "replan"])
    assert.equal(control.input.safeParse({ id: "w", action, message: "" }).success, true, action);
  assert.equal(control.input.safeParse({ id: "w", action: "other" }).success, false);
  for (const action of ["skip", "renew"])
    assert.equal(followUpAction.input.safeParse({ id: "w", action }).success, true, action);
  assert.equal(selectPlanReview.input.safeParse({ id: "w", enabled: true, skip: true, holdId: 1 }).success, true);
  assert.equal(selectPlanReview.input.safeParse({ id: "w", enabled: true, renew: true }).success, true);

  const f = await fixture(t, { contract: 10 });
  await edit(f, w => { w.status = "needs_input"; });
  const w = await f.live();
  const bytes = await readFile(f.file, "utf8");
  const snapshot = JSON.stringify(await f.live());
  const unchanged = async label => {
    assert.equal(JSON.stringify(await f.live()), snapshot, label);
    assert.equal(await readFile(f.file, "utf8"), bytes, label);
  };
  for (const action of ["resend_anyway", "accept_result", "answer_executor", "accept_plan_response", "replan"]) {
    // The cross delivery branch implemented these: with nothing to act on they refuse, still without any change.
    await assert.rejects(f.engine.control(f.id, action, action === "answer_executor" ? "A로" : ""),
      /다시 보낼 구현 지시가 없습니다|결과로 받을 구현 지시가 없습니다|기다리는 질문이 없습니다|보존한 계획 응답이 없습니다/, action);
    await unchanged(action);
  }
  for (const action of ["skip", "renew"]) {
    assert.deepEqual(await f.engine.followUpAction({ id: f.id, action }), { ok: false, detail: "진행 중인 후속 검토가 없습니다." }, action);
    await unchanged(action);
  }
  // The plan review branch (PR) implemented skip/renew and the gate entry points: outside contract 12 병렬·교차 they
  // refuse or do nothing (tests/plan-review-12-liveness.test.mjs covers what they do there).
  for (const extra of [{ skip: true }, { renew: true }]) {
    assert.deepEqual(await f.engine.selectPlanReview(f.id, { enabled: true, ...extra }),
      { ok: false, detail: "검증 건너뛰기와 새 검증 대화는 병렬개발·교차개발에서만 고를 수 있습니다." });
    await unchanged(JSON.stringify(extra));
  }
  await f.engine.planReviewGate.recoverReviewer(w, "사유");
  await unchanged("gate");
});

test("S3-06 addReviewGap keeps the newest twenty and drops a repeat of the last text", () => {
  const w = {};
  addReviewGap(w, "plan", "첫 계획 검증 없음", 1);
  addReviewGap(w, "plan", "첫 계획 검증 없음", 2);
  assert.deepEqual(w.reviewGaps, [{ kind: "plan", text: "첫 계획 검증 없음", at: 1 }]);
  addReviewGap(w, "follow-up", "세대 2", 3);
  addReviewGap(w, "plan", "첫 계획 검증 없음", 4);
  assert.deepEqual(w.reviewGaps.map(g => g.at), [1, 3, 4], "the same text after another one is a new record");
  const many = {};
  for (let i = 1; i <= 25; i++) addReviewGap(many, i % 2 ? "plan" : "follow-up", `기록 ${i}`, i);
  assert.equal(REVIEW_GAP_LIMIT, 20);
  assert.equal(many.reviewGaps.length, 20);
  assert.equal(many.reviewGaps[0].text, "기록 6");
  assert.equal(many.reviewGaps.at(-1).text, "기록 25");
  for (const gap of many.reviewGaps) assert.equal(reviewGapSchema.safeParse(gap).success, true);
  addReviewGap(many, "plan", "기록 25", 26);
  assert.equal(many.reviewGaps.length, 20);
  assert.equal(reviewGapSchema.safeParse({ kind: "other", text: "x", at: 1 }).success, false);
  const before = Date.now();
  const timed = {};
  addReviewGap(timed, "plan", "시각");
  assert.ok(timed.reviewGaps[0].at >= before);
});
