import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

const worker = { provider: "claude", model: "builder", thinking: "high" };
const claudeWorker = worker;
const CHILD_RULE = "paseo-child-rule 파일 변경은 Write/Edit 도구로만 한다. 셸 명령(perl·python·sed·cp·mv·리다이렉션·git checkout/restore)으로 파일을 만들거나 고치거나 되돌리지 않는다.";
const CHILD_FOLLOW_UP = "자식 완료 뒤 담당 파일 보완이 필요하면 새 자식을 만들지 말고 같은 자식을 재개해 고치게 하고, 그 자식이 끝난 뒤 시험·커밋한다.";
function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
async function prepared(t, ids, worker = claudeWorker) {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  if (worker.provider !== "claude") {
    // A current-conversation delegation runs children of the planner's own product.
    const config = { ...f.config, provider: worker.provider + "/planner", modeId: "full-access" };
    (await f.live()).plan.config = config;
    f.agents.get("A").config = config;
  }
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n!B.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const base = git(f, "rev-parse", "HEAD");
  const observations = [];
  const branches = ids.map(id => ({ id, files: [id + ".txt"], title: id, dependsOn: [], difficulty: "보통" }));
  const runs = branches.map(b => ({ branch: b.id, provider: worker.provider, model: worker.model,
    effort: worker.thinking, files: b.files }));
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === worker.model);
  f.port.observeDelegatedChildren = async query => {
    observations.push(query);
    return { kind: "observed", children: runs.map(run => ({ ...run, childId: "child-" + run.branch })) };
  };
  const selection = { scope: "fixture change", workerChoice: worker, location: "current",
    mode: ids.length === 1 ? "single" : "parallel", branchDefault: ids.length === 1 ? null : worker,
    reviewChoice: null, placement: "wait", requestId: "start-1" };
  assert.equal(await f.engine.currentDelegationSupport(f.id), true);
  const reply = await f.engine.startDevelopment(f.id, selection);
  assert.equal(reply.ok, true, reply.detail);
  return { f, runs, branches, base, observations };
}
async function started(t, ids, riskLevel = "medium", commitBeforeReview = true) {
  const { f, runs, branches, base, observations } = await prepared(t, ids);
  await answerMain(f, "plan", "plan", { riskLevel, branches });
  const state = await f.live();
  assert.equal(state.phase, "execute", state.detail);
  assert.equal(state.execute, null);
  assert.deepEqual(f.created, []);
  const deliveryId = state.pending.id;
  for (const id of ids) assert.ok(f.sent.at(-1).prompt.includes("paseo-assignment " + deliveryId + " " + id));
  for (const b of branches) await writeFile(path.join(f.dir, b.files[0]), b.id);
  if (commitBeforeReview) {
    git(f, "add", "--", ...branches.map(b => b.files[0]));
    git(f, "commit", "-qm", "Implement");
  }
  return { f, runs, base, deliveryId, observations };
}
for (const ids of [["A"], ["A", "B"]]) test("current " + ids.join("+") + " pins observed children and revision after restart", async t => {
  const { f, runs, observations, deliveryId, base } = await started(t, ids);
  await f.restart();
  await f.engine.tick();
  assert.equal(f.sent.filter(row => row.messageId === deliveryId).length, 1);
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  const w = await f.live();
  assert.equal(w.phase, "review", w.detail + " " + w.subagents.issue);
  assert.equal(w.delegatedExecution.phase, "verifying");
  assert.equal(observations.length, 1);
  assert.equal(observations[0].baseCommit, base);
  assert.equal(observations[0].deliveryId, deliveryId);
  assert.deepEqual(w.delegatedExecution.assignments.map(a => a.childId), ids.map(id => "child-" + id));
  assert.equal(w.delegatedExecution.implementationCommit, git(f, "rev-parse", "HEAD"));
  assert.deepEqual(w.pushTargets, []);
  assert.deepEqual(f.created, []);
});
for (const provider of ["claude", "codex"]) test("T-E1 the first " + provider + " child assignment carries the verbatim lines and the follow-up guide", async t => {
  const { f, branches } = await prepared(t, ["A", "B"], { ...worker, provider });
  await answerMain(f, "plan", "plan", { riskLevel: "medium", branches });
  const w = await f.live();
  assert.equal(w.phase, "execute", w.detail);
  const lines = f.sent.at(-1).prompt.split("\n");
  for (const id of ["A", "B"]) assert.equal(lines.filter(line => line === `paseo-assignment ${w.pending.id} ${id}`).length, 1);
  const rules = lines.filter(line => line.startsWith("paseo-child-rule"));
  assert.deepEqual(rules, provider === "claude" ? [CHILD_RULE] : []);
  assert.match(f.sent.at(-1).prompt, provider === "claude" ? /동기 Agent 도구 호출/ : /spawn_agent/);
  assert.ok(f.sent.at(-1).prompt.includes(CHILD_FOLLOW_UP));
});
test("a parent report cannot replace provider evidence; three repair deliveries retain the original assignment", async t => {
  const { f, runs, deliveryId } = await started(t, ["A"]);
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "provider record missing" });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await answerMain(f, "plan", "result", { subagentRuns: runs });
    const w = await f.live();
    assert.equal(w.subagents.repairs, attempt);
    assert.equal(w.delegatedExecution.assignments[0].deliveryId, deliveryId);
    assert.equal(w.delegatedExecution.assignments[0].childId, undefined);
    if (attempt < 4) {
      assert.equal(w.pending.role, "plan");
      assert.equal(w.pending.instruction, false);
      assert.match(f.sent.at(-1).prompt, /다시 실행하지 마세요/);
    } else {
      assert.equal(w.delegatedExecution.phase, "blocked");
      assert.equal(w.status, "needs_input");
    }
  }
  assert.deepEqual(f.created, []);
});
for (const [risk, eligible] of [["low", true], ["high", false]]) test("self-review gates verified push targets for " + risk + " risk", async t => {
  const { f, runs } = await started(t, ["A"], risk, false);
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  assert.equal((await f.live()).phase, "review");
  assert.equal((await f.live()).delegatedExecution.implementationCommit, undefined);
  git(f, "add", "--", "A.txt");
  git(f, "commit", "-qm", "Reviewed change");
  const commit = git(f, "rev-parse", "HEAD");
  const log = path.join(f.dir, "check.log"), verdict = path.join(f.dir, "verdict.md");
  const contents = git(f, "show", "HEAD:A.txt");
  assert.equal(contents, "A");
  await writeFile(log, contents + "\n");
  await writeFile(verdict, "self review");
  await answerMain(f, "plan", "input", {
    verdict: { path: verdict, judgement: "완료", condition: "자체 점검" },
    verification: [{ command: "git show HEAD:A.txt", cwd: f.dir, commit, exitCode: 0, logPath: log, criterion: "fixture" }],
    pushTargets: [{ repository: f.dir, branch: "main", remote: "origin", commit }],
  });
  const w = await f.live();
  assert.equal(w.delegatedExecution.evidenceRefs.length > 0, eligible, w.artifactNotice);
  assert.equal(w.pushTargets.length > 0, eligible);
  assert.equal(w.status, "needs_input");
});

for (const defect of ["model", "duplicate child", "files"]) test("observed " + defect + " mismatch cannot reach review", async t => {
  const { f, runs } = await started(t, ["A", "B"]);
  const observed = f.port.observeDelegatedChildren;
  f.port.observeDelegatedChildren = async query => {
    const record = await observed(query);
    const first = record.children[0], second = record.children[1];
    if (defect === "model") first.model = "different-model";
    if (defect === "duplicate child") second.childId = first.childId;
    if (defect === "files") first.files = second.files;
    return record;
  };
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  const w = await f.live();
  assert.equal(w.phase, "execute");
  assert.equal(w.subagents.repairs, 1);
  assert.ok(w.delegatedExecution.assignments.every(a => !a.childId));
});

test("an existing user's uncommitted file prevents child dispatch", async t => {
  const { f, branches } = await prepared(t, ["A"]);
  await writeFile(path.join(f.dir, "A.txt"), "existing user edit");
  await answerMain(f, "plan", "plan", { riskLevel: "low", branches });
  const w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.pending.stage, "queued");
  assert.equal(f.sent.length, 1);
  assert.equal(await readFile(path.join(f.dir, "A.txt"), "utf8"), "existing user edit");
});

for (const stage of ["queued", "sending"]) test("restoring child assignment before transport at " + stage, async t => {
  const { f, branches } = await prepared(t, ["A"]);
  let snapshot;
  const save = f.engine.store.write.bind(f.engine.store);
  f.engine.store.write = async db => {
    await save(db);
    const guard = db.workflows.find(w => w.id === f.id);
    const hash = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(guard.detail)?.[1];
    if (!hash || snapshot) return;
    const file = path.join(f.dir, "development-start", f.id, hash + ".json");
    const bytes = await readFile(file);
    const checkpoint = JSON.parse(bytes);
    if (checkpoint.delegatedExecution?.phase === "executing" && checkpoint.pending?.stage === stage)
      snapshot = { db: structuredClone(db), bytes, file };
  };
  await answerMain(f, "plan", "plan", { riskLevel: "low", branches });
  assert.ok(snapshot);
  assert.equal(snapshot.db.version, stage === "sending" ? 2 : 1);
  const original = f.sent.pop();
  f.histories.clear();
  f.agents.get("A").status = "idle";
  await writeFile(snapshot.file, snapshot.bytes);
  await f.restart(snapshot.db);
  await f.engine.tick();
  await f.engine.tick();
  if (stage === "queued") {
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent.at(-1).messageId, original.messageId);
    assert.equal(f.sent.at(-1).prompt, original.prompt);
  } else {
    const retry = await f.engine.control(f.id, "resend").catch(error => String(error));
    assert.equal(f.sent.length, 1, JSON.stringify(retry));
    assert.equal((await f.live()).pending.stage, "sending");
    const recovered = JSON.parse(await readFile(f.file));
    assert.equal(recovered.version, 2);
    assert.deepEqual(recovered.childWriteDeliveries, { [f.id]: original.messageId });
  }
});

for (const risk of ["medium", "high"]) test(`a settled ${risk}-risk assignment starts a new generation at the last commit`, async t => {
  const { f, request, verification } = await finalApprovalFixture(t, risk);
  const previous = structuredClone((await f.live()).delegatedExecution);
  const branches = (await f.live()).subagents.plan.branches;
  await answerMain(f, "plan", "input", { ...request, verification });
  assert.equal((await f.live()).pushApprovalPending, risk === "medium");
  f.agents.get("A").activeTurn = false;
  f.port.delegatedWritersSettled = async () => true;
  await f.engine.tick();
  assert.equal(JSON.parse(await readFile(f.file)).version, 1);
  await answerMain(f, "plan", "plan", { riskLevel: "low", branches, next: "추가 검토 지적 보완" });
  const second = await f.live();
  assert.equal(second.delegatedExecution.generation, previous.generation + 1, second.detail);
  assert.equal(second.delegatedExecution.riskLevel, risk);
  assert.equal(second.subagents.evidence.baseline.head, previous.implementationCommit);
  assert.notEqual(second.pending.id, previous.assignments[0].deliveryId);
  assert.equal(JSON.parse(await readFile(f.file)).childWriteDeliveries[f.id], second.pending.id);
  assert.deepEqual(second.delegatedExecution.evidenceRefs, []);
  assert.equal(second.pushApprovalPending, false);
  const runs = branches.map(b => ({ branch: b.id, provider: worker.provider, model: worker.model, effort: worker.thinking, files: b.files }));
  f.port.observeDelegatedChildren = async query => {
    assert.equal(query.baseCommit, previous.implementationCommit);
    assert.equal(query.deliveryId, second.delegatedExecution.assignments[0].deliveryId);
    return { kind: "observed", children: runs.map(run => ({ ...run, childId: "next-child-" + run.branch })) };
  };
  for (const branch of branches) await writeFile(path.join(f.dir, branch.files[0]), branch.id + " updated");
  git(f, "commit", "-qam", "Second generation");
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  const result = await f.live();
  assert.equal(result.phase, "review", result.detail);
  assert.equal(result.delegatedExecution.implementationCommit, git(f, "rev-parse", "HEAD"));
  assert.equal(result.delegatedExecution.riskLevel, risk);
  assert.deepEqual(result.delegatedExecution.assignments.map(a => a.childId), ["next-child-A", "next-child-B"]);
});

test("first child dispatch waits for the old-writer fence to be durable", async t => {
  const { f, branches } = await prepared(t, ["A"]);
  const save = f.engine.store.write.bind(f.engine.store);
  let attempts = 0;
  f.engine.store.write = async db => {
    if (db.version === 2) {
      attempts++;
      throw new Error("interrupted before committing the child write fence");
    }
    await save(db);
  };
  await assert.rejects(answerMain(f, "plan", "plan", { riskLevel: "low", branches }), /child write fence/);
  assert.ok(attempts > 0);
  assert.equal(f.sent.length, 1, "a child prompt reached transport despite a failed fence");
  const durable = JSON.parse(await readFile(f.file));
  assert.equal(durable.version, 1);
  assert.equal(durable.childWriteDeliveries, undefined);
  await f.restart();
  await f.engine.tick();
  const active = JSON.parse(await readFile(f.file));
  assert.equal(f.sent.length, 2);
  assert.deepEqual(active.childWriteDeliveries, { [f.id]: f.sent.at(-1).messageId });
  assert.equal(active.version, 2);
});

async function finalApprovalFixture(t, riskLevel = "low") {
  const { f, runs } = await started(t, ["A", "B"], riskLevel);
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  const commit = git(f, "rev-parse", "HEAD");
  const logPath = "final-check.log";
  await writeFile(path.join(f.dir, logPath), git(f, "show", "HEAD:A.txt") + "\n");
  await writeFile(path.join(f.dir, "verdict.md"), "자체 점검");
  const request = {
    next: "/push 또는 푸시 대상 확인에서 승인하세요.",
    checks: ["git show HEAD:A.txt 성공"],
    pushTargets: [{ repository: f.dir, branch: "main", remote: "origin", commit }],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" },
  };
  const verification = [{ command: "git show HEAD:A.txt", cwd: f.dir, commit, exitCode: 0, logPath, criterion: "A" }];
  return { f, request, verification };
}

test("missing structured checks return to the same planner and a corrected report enables push approval", async t => {
  const { f, request, verification } = await finalApprovalFixture(t);
  assert.match(f.sent.at(-1).prompt, /"verification":\[/);
  const initial = git(f, "rev-parse", "HEAD");
  await answerMain(f, "plan", "input", request);
  let w = await f.live();
  assert.equal(w.status, "active", w.detail);
  assert.equal(w.pending.role, "plan");
  assert.equal(w.phase, "review");
  assert.equal(w.pushApprovalPending, false);
  assert.deepEqual(w.pushTargets, []);
  assert.match(w.pending.prompt, /logPath/);
  assert.match(w.artifactNotice, /verification/);
  await f.restart();
  await answerMain(f, "plan", "input", { ...request, verification });
  w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.pushTargets[0].commit, initial);
  assert.equal(w.verification[0].state, "matched");
  assert.equal(git(f, "rev-parse", "HEAD"), initial);
});

test("unverified approval requests stop after two planner corrections without advertising a push", async t => {
  const { f, request } = await finalApprovalFixture(t);
  const sends = f.sent.length;
  let settled = false;
  f.agents.get("A").activeTurn = false;
  f.port.delegatedWritersSettled = async () => settled;
  for (let i = 0; i < 3; i++) {
    await answerMain(f, "plan", "input", request);
    await f.engine.tick();
    assert.equal(JSON.parse(await readFile(f.file)).version, 2);
  }
  const w = await f.live();
  assert.equal(f.sent.length, sends + 2);
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, false);
  assert.deepEqual(w.pushTargets, []);
  assert.ok(!w.detail.includes("/push"));
  assert.match(w.detail, /최종 검증 중단/);
  settled = true;
  await f.engine.tick();
  assert.equal(JSON.parse(await readFile(f.file)).version, 1);
  assert.equal((await f.live()).pushApprovalPending, false);
  assert.deepEqual((await f.live()).delegatedExecution.evidenceRefs, []);
  assert.deepEqual((await f.live()).pushTargets, []);
});

test("a real product decision during review remains addressed to the user", async t => {
  const { f } = await finalApprovalFixture(t);
  const sends = f.sent.length;
  await answerMain(f, "plan", "input", { next: "어떤 문구를 최종본에 쓸까요?" });
  const w = await f.live();
  assert.equal(f.sent.length, sends);
  assert.equal(w.status, "needs_input");
  assert.equal(w.detail, "어떤 문구를 최종본에 쓸까요?");
});

test("high risk cannot enter metadata correction or push approval on a self review", async t => {
  const { f, request, verification } = await finalApprovalFixture(t, "high");
  const sends = f.sent.length;
  await answerMain(f, "plan", "input", { ...request, verification });
  const w = await f.live();
  assert.equal(f.sent.length, sends);
  assert.equal(w.pushApprovalPending, false);
  assert.equal(w.verdict.judgement, "부분 완료");
  assert.match(w.detail, /독립 최종 검증/);
});

test("restart repairs the exact old held input once without asking for push approval", async t => {
  const { f, request } = await finalApprovalFixture(t);
  // Reproduce the old persisted wait using the same planner and its last delivered response.
  const NewEngine = f.engine.constructor;
  class PreviousInput extends NewEngine {
    repairFinalApproval(w) {
      delete w.delegatedExecution.reviewIssue;
      w.status = "needs_input";
      w.asker = "plan";
      w.detail = request.next;
      w.artifactNotice = "최초 계획 담당이 구현 결과, 변경본, 시험 로그, 판정 보고서를 검증한 뒤 푸시를 요청하세요.";
    }
  }
  await f.restart(undefined, PreviousInput);
  await answerMain(f, "plan", "input", request);
  const before = f.sent.length;
  await f.restart();
  await f.engine.tick();
  await f.engine.tick();
  const w = await f.live();
  assert.equal(f.sent.length, before + 1, w.detail);
  assert.equal(w.pending.role, "plan");
  assert.equal(w.delegatedExecution.reviewRepairs, 1);
  assert.equal(w.pushApprovalPending, false);
});

test("a verified commit reported as complete still waits for its actual push approval", async t => {
  const { f, request, verification } = await finalApprovalFixture(t);
  await answerMain(f, "plan", "complete", { ...request, verification });
  const w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, true);
  assert.equal(w.pushTargets[0].commit, git(f, "rev-parse", "HEAD"));
});

test("a failed implementation releases its folder only on a separate provider observation of all writers settling", async t => {
  const { f, runs, deliveryId } = await started(t, ["A", "B"]);
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "unattributed parent tool" });
  const competing = { ...await f.live(), id: "competing-writer" };
  let settled = false;
  f.port.delegatedWritersSettled = async query => {
    assert.equal(query.deliveryId, deliveryId);
    assert.match(query.deliveryHash, /^[0-9a-f]{64}$/);
    return settled;
  };
  for (let i = 0; i < 4; i++) await answerMain(f, "plan", "result", { subagentRuns: runs });
  const previous = (await f.live()).subagents.issue;
  assert.equal((await f.live()).delegatedExecution.phase, "blocked");
  await f.engine.tick();
  assert.equal(JSON.parse(await readFile(f.file)).version, 2);
  assert.equal((await f.engine.busyWriter(competing))?.id, f.id);
  await assert.rejects(f.engine.archives.removeUndecided(await f.live()), /보호 중/);
  settled = true;
  await f.engine.tick();
  assert.equal(JSON.parse(await readFile(f.file)).version, 1);
  await f.restart();
  assert.equal((await f.live()).delegatedExecution.settledWriteDelivery, deliveryId);
  assert.equal((await f.live()).delegatedExecution.phase, "blocked");
  assert.equal((await f.live()).subagents.issue, previous);
  assert.deepEqual((await f.live()).delegatedExecution.evidenceRefs, []);
  assert.deepEqual((await f.live()).pushTargets, []);
  assert.equal((await f.live()).pushApprovalPending, false);
  assert.equal(await f.engine.busyWriter(competing), null);
  assert.equal(await f.engine.placementBlocker(competing), null);
});
