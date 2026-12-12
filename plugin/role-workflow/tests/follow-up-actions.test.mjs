// design-stage3 C-2·C-3·C-6 (F-1 C6): the user's two exits of a follow-up plan review, in every contract that has one.
// '검증 없이 전달' (skip) passes over only the reviewer's missing judgement: the version still goes through the scope
// check and the once-only delivery. '새 검증 대화로 다시' (renew) reviews the same version in a new reviewer conversation.
// Contracts 9~11 gain the buttons only: their automatic flow is unchanged (no repeated request, no automatic renewal).
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { previousBuild } from "./previous-build.mjs";
import { answerFollow, containing, document, received, world } from "./follow-up-fixture.mjs";
import { FOLLOW_UP_RENEWABLE, followUpSchema, followUpView } from "../shared/follow-up.ts";

const BASE_COMMIT = "4f9d217";
const UNVERIFIED_COPY = "검증 없이 전달하는 후속 계획 고정 사본입니다.";
const REVISE = "후속 계획 검증 결과를";

const act = (f, action, extra = {}) => f.engine.followUpAction({ id: f.id, action, ...extra });
const view = async f => (await f.engine.list()).workflows.find(row => row.id === f.id).followUp;

/** The world in one of the three user waits named by the task: the limit, the blocked reviewer, a canceled review turn. */
async function waiting(t, state, contract = 10) {
  const x = await world("general", t, { contract, ...(state === "limit" ? { maxRounds: 1 } : {}) }), { f } = x;
  const doc = await document(f, "b.md", "b-본문");
  if (state === "blocked") f.port.reviewerModes = async () => ({ enabled: true, modes: ["full-access", "bypassPermissions"] });
  await x.submit([doc], "B 지시");
  if (state === "limit") {
    await x.verdictFor(true);
    await writeFile(doc, "c-본문");
    await x.resubmit([doc], "C 지시");
  }
  if (state === "canceled") {
    const w = await f.live(), reviewer = w.reviewer.id, id = w.followUp.pending.id;
    f.agents.get(reviewer).status = "idle";
    f.histories.set(reviewer, { text: "", key: "canceled-review", failed: null, messageIds: [id] });
    await f.engine.ended(reviewer, "canceled-review", "", null, "", false, "", true, [id]);
    await f.settle();
  }
  const w = await f.live();
  assert.equal(w.status, "needs_input", `${state}: ${w.detail}`);
  assert.equal(w.followUp.stage, { limit: "limit", blocked: "blocked", canceled: "reviewing" }[state], w.detail);
  return { x, f, doc, next: state === "limit" ? "C 지시" : "B 지시" };
}

for (const contract of [9, 10]) {
  for (const state of ["limit", "blocked", "canceled"]) {
    test(`contract ${contract} ${state}: skip delivers the version once, records the gap, and a restart adds nothing`, async t => {
      const { x, f, next } = await waiting(t, state, contract), { target } = x;
      const shown = await view(f);
      assert.equal(shown.skippable, true);
      assert.equal(shown.waiting, true);
      assert.equal(shown.renewable, true);
      const before = received(f, target).length;
      const result = await act(f, "skip");
      assert.equal(result.ok, true, result.detail);
      let w = await f.live();
      assert.equal(w.followUp.stage, "delivered", w.detail);
      assert.equal(w.status, "active", w.detail);
      assert.equal(containing(f, target, next).length, 1);
      assert.equal(received(f, target).length, before + 1);
      assert.ok(received(f, target).at(-1).prompt.includes(UNVERIFIED_COPY));
      assert.equal(w.reviewGaps.length, 1);
      assert.equal(w.reviewGaps[0].kind, "follow-up");
      assert.match(w.reviewGaps[0].text, /검증 없이 전달: 사용자가 검증 없이 전달을 골랐습니다\./);
      assert.deepEqual(w.followUpSkip, { generation: w.followUp.generation, hash: w.followUp.version.hash });
      assert.equal(w.followUpRenewed, undefined, "no automatic renewal below contract 12");
      await f.restart();
      for (let i = 0; i < 3; i++) await f.engine.tick();
      assert.equal(containing(f, target, next).length, 1, "a restart never delivers it twice");
      assert.equal((await act(f, "skip")).ok, false);
      assert.equal(containing(f, target, next).length, 1);
    });
  }
}

test("skip of a plan outside the approved scope waits for the scope approval, then delivers once", async t => {
  const x = await world("general", t), { f, target } = x;
  f.port.reviewerModes = async () => ({ enabled: true, modes: ["full-access", "bypassPermissions"] });
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시", "within", { executorModel: "codex/other" });
  assert.equal((await x.follow()).stage, "blocked");
  const before = received(f, target).length;
  assert.equal((await act(f, "skip")).ok, true);
  let w = await f.live();
  assert.equal(w.followUp.stage, "scope");
  assert.match(w.followUp.reason, /구현 모델이/);
  assert.ok(!w.followUp.reason.includes("판정하지 않았습니다"), "the reviewer's missing judgement is the only reason passed over");
  assert.deepEqual([w.status, w.asker], ["needs_input", "plan"]);
  assert.equal(received(f, target).length, before, "not delivered before the approval");
  await f.restart();
  await f.engine.tick();
  assert.equal(received(f, target).length, before);
  assert.equal((await act(f, "approve")).ok, true);
  w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
});

test("skip keeps a reviewer's 'outside' judgement of the same version as a scope reason", async t => {
  const x = await world("general", t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  await x.verdictFor(true, "outside");
  assert.equal((await x.follow()).stage, "revising");
  assert.equal((await act(f, "skip")).ok, true);
  const w = await f.live();
  assert.equal(w.followUp.stage, "scope");
  assert.match(w.followUp.reason, /검토자가 위임 범위 밖이라고 판정했습니다/);
  assert.equal(containing(f, target, "B 지시").length, 0);
});

test("skip and renew are refused where they cannot apply, changing nothing", async t => {
  const x = await world("general", t), { f, target } = x;
  assert.equal((await act(f, "skip")).ok, false, "no generation");
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  const sent = f.sent.length;
  for (const [stage, action, pattern] of [
    ["replace", "skip", /지정 문서가 바뀌어/], ["stopped", "skip", /기록 불일치/], ["stopped", "renew", /기록 불일치/],
    ["scope", "skip", /단계가 아닙니다/], ["passed", "renew", /단계가 아닙니다/], ["replace", "renew", /단계가 아닙니다/],
  ]) {
    const w = await f.live(), saved = structuredClone(w.followUp);
    w.followUp.stage = stage;
    w.followUp.reason = "기록 불일치";
    const result = await act(f, action);
    assert.equal(result.ok, false, `${stage} ${action}`);
    assert.match(result.detail, pattern, `${stage} ${action}`);
    assert.equal((await f.live()).followUpSkip, undefined);
    (await f.live()).followUp = saved;
  }
  // The card's wait has moved on: the expectation check refuses before anything changes.
  const follow = await x.follow();
  const stale = await act(f, "skip", { expect: { generation: follow.generation, stage: "limit", hash: follow.version.hash } });
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /카드가 가리키는/);
  assert.equal(f.sent.length, sent);
  assert.equal(received(f, target).filter(row => row.prompt.includes("B 지시")).length, 0);
});

test("renew while reviewing, after the reviewer conversation was archived, reviews the same version in a new one", async t => {
  const x = await world("general", t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  let w = await f.live();
  const old = w.reviewer.id, hash = w.followUp.version.hash;
  assert.equal(w.followUp.round, 1);
  assert.equal(containing(f, old, hash).length, 1);
  f.agents.get(old).archived = true;
  const created = f.created.filter(row => row.role === "reviewer").length;
  const result = await act(f, "renew");
  assert.equal(result.ok, true, result.detail);
  w = await f.live();
  assert.notEqual(w.reviewer.id, old);
  assert.ok(w.history.includes(old));
  assert.equal(f.created.filter(row => row.role === "reviewer").length, created + 1, "one new reviewer conversation");
  assert.equal(w.followUp.stage, "reviewing", w.detail);
  assert.equal(w.followUp.round, 1, "the unanswered round was given back");
  assert.equal(w.followUp.version.hash, hash, "the same version");
  assert.equal(containing(f, w.reviewer.id, hash).length, 1);
  assert.equal(containing(f, old, hash).length, 1, "nothing more to the archived conversation");
  await x.verdictFor(false);
  await x.record();
  await f.engine.tick();
  w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
  assert.ok(!received(f, target).at(-1).prompt.includes(UNVERIFIED_COPY));
  assert.equal(w.reviewGaps, undefined);
});

for (const state of ["limit", "blocked", "canceled"]) {
  test(`renew from ${state} reviews again in a new reviewer conversation`, async t => {
    const { x, f } = await waiting(t, state);
    const w0 = await f.live(), old = w0.reviewer.id, rounds = w0.followUp.maxRounds;
    if (state === "blocked") f.port.reviewerModes = async provider => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
    const result = await act(f, "renew");
    assert.equal(result.ok, true, result.detail);
    const w = await f.live();
    assert.notEqual(w.reviewer.id, old);
    assert.equal(w.followUp.stage, "reviewing", w.detail);
    assert.equal(w.followUp.maxRounds, state === "limit" ? rounds + 1 : rounds);
    assert.equal(containing(f, w.reviewer.id, w.followUp.version.hash).length, 1);
    assert.equal(w.status, "active");
  });
}

test("renew without a chosen reviewer is refused; skip remains", async t => {
  const x = await world("general", t, { review: false }), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  assert.equal((await x.follow()).stage, "blocked");
  const shown = await view(f);
  assert.equal(shown.renewable, undefined);
  assert.equal(shown.skippable, true);
  const refused = await act(f, "renew");
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /검증 없이 전달/);
  assert.equal((await act(f, "skip")).ok, true);
  assert.equal(containing(f, target, "B 지시").length, 1);
});

test("renewable is shown only under the server's renew condition: a submitted version is required", () => {
  for (const stage of FOLLOW_UP_RENEWABLE) {
    const bare = followUpSchema.parse({ generation: 1, stage, maxRounds: 3 });
    assert.equal(followUpView(bare, { status: "needs_input", reviewEnabled: true }).renewable, undefined, `${stage} without a version`);
  }
});

test("contract 10: a revision request answered without a plan is not asked again and shows the buttons only", async t => {
  const x = await world("general", t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  await x.verdictFor(true);
  assert.equal(containing(f, x.planner, REVISE).length, 1);
  await answerFollow(f, "plan", "note");
  for (let i = 0; i < 2; i++) await f.engine.tick();
  let w = await f.live();
  assert.equal(containing(f, x.planner, REVISE).length, 1, "no repeated request (as before)");
  assert.equal(w.status, "active");
  assert.equal(w.followUp.stage, "revising");
  const shown = await view(f);
  assert.equal(shown.waiting, undefined);
  assert.equal(shown.skippable, true);
  assert.equal(shown.renewable, true);
  assert.equal(shown.blockedVerdict, true);
  assert.equal((await act(f, "skip")).ok, true);
  w = await f.live();
  assert.equal(w.followUp.stage, "delivered", w.detail);
  assert.equal(containing(f, target, "B 지시").length, 1);
});

test("contract 10: a reviewer that is no longer read-only is not replaced by itself", async t => {
  const x = await world("general", t), { f, target } = x;
  const old = (await f.live()).reviewer.id;
  f.port.reviewerModes = async () => ({ enabled: true, modes: ["full-access", "bypassPermissions"] });
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  for (let i = 0; i < 2; i++) await f.engine.tick();
  const w = await f.live();
  assert.equal(w.followUp.stage, "blocked");
  assert.equal(w.reviewer.id, old);
  assert.equal(w.followUpRenewed, undefined);
  assert.equal(w.reviewGaps, undefined);
  assert.equal(containing(f, target, "B 지시").length, 0);
});

test("the earlier build reads state written after a renew and after a skip; the authority file keeps its format", async t => {
  const previous = await previousBuild(BASE_COMMIT);
  t.after(() => previous.dispose());
  const x = await world("general", t), { f, target } = x;
  await x.submit([await document(f, "b.md", "b-본문")], "B 지시");
  assert.equal((await act(f, "renew")).ok, true);
  const w = await f.live();
  // The automatic renewal record of contract 12 lives on the task too; it is written here to prove the earlier build drops it.
  w.followUpRenewed = { generation: w.followUp.generation, hash: w.followUp.version.hash };
  await f.engine.save();
  const authority = path.join(f.dir, "follow-up", `${f.id}.json`);
  const record = JSON.parse(await readFile(authority, "utf8"));
  assert.deepEqual(Object.keys(record.runtime.followUp).filter(key => /skip|renew/i.test(key)), [], "nothing new in the strict authority file");
  assert.ok((await readFile(f.file, "utf8")).includes('"followUpRenewed"'));
  const bytes = await readFile(authority, "utf8"), counts = f.sent.length;
  await f.restart(undefined, previous.WorkflowEngine);
  const listed = await f.engine.list();
  assert.equal(listed.error ?? null, null);
  await f.engine.tick();
  assert.equal(f.sent.length, counts, "the earlier build sends nothing");
  assert.deepEqual(JSON.parse(await readFile(authority, "utf8")), JSON.parse(bytes), "the earlier build reads the authority file and keeps its content");
  await f.restart();
  await f.engine.tick();
  assert.equal((await x.follow()).stage, "reviewing", "this build resumes the review");
  assert.equal(f.sent.length, counts);

  assert.equal((await act(f, "skip")).ok, true);
  assert.equal(containing(f, target, "B 지시").length, 1);
  const raw = await readFile(f.file, "utf8");
  assert.ok(raw.includes('"followUpSkip"') && raw.includes('"reviewGaps"'));
  await f.restart(undefined, previous.WorkflowEngine);
  const old = await f.engine.list();
  assert.equal(old.error ?? null, null);
  assert.equal(old.workflows[0].followUp?.stage, "delivered");
  await f.engine.tick();
  await f.restart();
  for (let i = 0; i < 2; i++) await f.engine.tick();
  assert.equal(containing(f, target, "B 지시").length, 1, "never delivered twice across the round trip");
});
