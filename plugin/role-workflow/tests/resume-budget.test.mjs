import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkflowEngine } from "../server/engine.ts";
import { createRepoProbe } from "../server/git.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

// REQ-DS1-03: the user's resume grants fresh report repairs; automatic recovery does not.

const worker = { provider: "claude", model: "builder", thinking: "high" };
function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
async function finalApprovalFixture(t, riskLevel = "low") {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const branches = [{ id: "A", files: ["A.txt"], title: "A", dependsOn: [], difficulty: "보통" }];
  const runs = branches.map(b => ({ branch: b.id, provider: worker.provider, model: worker.model, effort: worker.thinking, files: b.files }));
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === worker.model);
  f.port.observeDelegatedChildren = async () => ({ kind: "observed", children: runs.map(run => ({ ...run, childId: "child-" + run.branch })) });
  const selection = { scope: "fixture change", workerChoice: worker, location: "current", mode: "single", branchDefault: null,
    reviewChoice: null, placement: "wait", requestId: "start-1" };
  assert.equal(await f.engine.currentDelegationSupport(f.id), true);
  const reply = await f.engine.startDevelopment(f.id, selection);
  assert.equal(reply.ok, true, reply.detail);
  await answerMain(f, "plan", "plan", { riskLevel, branches });
  assert.equal((await f.live()).phase, "execute", (await f.live()).detail);
  await writeFile(path.join(f.dir, "A.txt"), "A");
  git(f, "add", "--", "A.txt");
  git(f, "commit", "-qm", "Implement");
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  assert.equal((await f.live()).phase, "review", (await f.live()).detail);
  const commit = git(f, "rev-parse", "HEAD");
  const logPath = "final-check.log";
  await writeFile(path.join(f.dir, logPath), "A\n");
  await writeFile(path.join(f.dir, "verdict.md"), "자체 점검");
  // Missing structured verification: the host asks the planner to correct the record.
  const request = {
    next: "/push 또는 푸시 대상 확인에서 승인하세요.",
    checks: ["git show HEAD:A.txt 성공"],
    pushTargets: [{ repository: f.dir, branch: "main", remote: "origin", commit }],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" },
  };
  const verification = [{ command: "git show HEAD:A.txt", cwd: f.dir, commit, exitCode: 0, logPath, criterion: "A" }];
  return { f, request, verification };
}
/** Sends the unverified approval request until the host stops after its two corrections. */
async function stopAfterTwoCorrections(f, request) {
  const sends = f.sent.length;
  for (let i = 0; i < 3; i++) await answerMain(f, "plan", "input", request);
  const w = await f.live();
  assert.equal(f.sent.length, sends + 2);
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /최종 검증 중단/);
  assert.equal(w.delegatedExecution.reviewRepairs, 2);
}

for (const message of ["", "검증 기록을 다시 확인하세요"])
  test(`a manual resume ${message ? "with" : "without"} a message grants two final-review corrections again`, async t => {
    const { f, request } = await finalApprovalFixture(t);
    await stopAfterTwoCorrections(f, request);
    await f.engine.control(f.id, "resume", message);
    let w = await f.live();
    assert.equal(w.status, "active", w.detail);
    assert.equal(w.delegatedExecution.reviewRepairs ?? 0, 0);
    assert.equal(w.completeRepairs, 0);
    assert.equal(w.pending.role, "plan");
    if (message) assert.ok(w.pending.prompt.includes(message));
    const sends = f.sent.length;
    for (const expected of [1, 2]) {
      await answerMain(f, "plan", "input", request);
      w = await f.live();
      assert.equal(w.status, "active", w.detail);
      assert.equal(w.delegatedExecution.reviewRepairs, expected);
      assert.equal(f.sent.length, sends + expected);
      assert.equal(w.pending.role, "plan");
    }
    await answerMain(f, "plan", "input", request);
    w = await f.live();
    assert.equal(w.status, "needs_input");
    assert.match(w.detail, /최종 검증 중단/);
    assert.equal(f.sent.length, sends + 2);
    assert.equal(w.pushApprovalPending, false);
  });

test("an automatic resume keeps the final-review corrections already used", async t => {
  const { f, request } = await finalApprovalFixture(t);
  await stopAfterTwoCorrections(f, request);
  await f.engine.serial(async () => f.engine.resume(await f.live(), "", true));
  let w = await f.live();
  assert.equal(w.delegatedExecution.reviewRepairs, 2);
  const sends = f.sent.length;
  await answerMain(f, "plan", "input", request);
  w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /최종 검증 중단/);
  assert.equal(f.sent.length, sends, "no correction is requested after an automatic resume");
});

test("high risk stays blocked from push approval after a manual resume", async t => {
  const { f, request, verification } = await finalApprovalFixture(t, "high");
  await answerMain(f, "plan", "input", { ...request, verification });
  let w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, false);
  assert.match(w.detail, /독립 최종 검증/);
  await f.engine.control(f.id, "resume", "");
  const sends = f.sent.length;
  await answerMain(f, "plan", "input", { ...request, verification });
  w = await f.live();
  assert.equal(w.status, "needs_input");
  assert.equal(w.pushApprovalPending, false);
  assert.match(w.detail, /독립 최종 검증/);
  assert.equal(f.sent.length, sends, "high risk never enters a correction request");
  assert.equal(w.delegatedExecution.reviewRepairs ?? 0, 0);
});

test("high risk gets no fresh complete-verdict correction on a manual resume", async t => {
  const { f, request } = await finalApprovalFixture(t, "high");
  const repairs = () => f.sent.filter(row => row.prompt.includes("완료 판정 정보가 없거나 맞지 않습니다(")).length;
  const complete = { verdict: request.verdict };
  await answerMain(f, "plan", "complete", complete);
  assert.equal((await f.live()).completeRepairs, 1);
  assert.equal(repairs(), 1);
  await answerMain(f, "plan", "complete", complete);
  let w = await f.live();
  assert.equal(w.status, "needs_input", w.detail);
  assert.match(w.detail, /독립 최종 검증/);
  await f.engine.control(f.id, "resume", "독립 검증을 기다립니다");
  w = await f.live();
  assert.equal(w.completeRepairs, 1, "a correction high risk can never pass is not granted again");
  await answerMain(f, "plan", "complete", complete);
  w = await f.live();
  assert.equal(w.status, "needs_input", w.detail);
  assert.equal(repairs(), 1, "no second correction request");
});

const completeBlock = d => `<paseo-workflow>${JSON.stringify({ status: "complete", summary: "검토 결과", handoff: "인계", next: "다음", ...d })}</paseo-workflow>`;
async function verdictFixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "resume-budget-"));
  const previous = Object.fromEntries(
    ["HOME", "PASEO_HOME", "XDG_CONFIG_HOME", "PASEO_ROLE_WORKFLOW_STATE_DIR"].map(key => [key, process.env[key]]));
  process.env.HOME = process.env.PASEO_HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  delete process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
  const file = path.join(home, "state.json");
  const agents = new Map([["planner", { id: "planner", workspaceId: "workspace", projectId: "project", cwd: home,
    title: "Task", status: "idle", permission: false, archived: false, usage: 0 }]]);
  const sent = [];
  const port = {
    inspect: async id => agents.get(id),
    projectName: async () => "Project",
    workspaceName: async () => "Task",
    rename: async () => {},
    history: async () => ({ text: "", key: "", messageIds: [], failed: null }),
    send: async (id, prompt, messageId) => { sent.push({ id, prompt, messageId }); agents.get(id).status = "running"; },
  };
  const engine = new WorkflowEngine(file, port);
  await engine.configure({ ...await engine.settings(), autoResumeQuota: false, autoResumeTransient: false });
  await engine.enroll(agents.get("planner"), { provider: "claude" }, {}, "federated", true, 3);
  t.after(async () => {
    await engine.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  let turn = 0;
  return {
    engine, sent,
    id: (await engine.list()).workflows[0].id,
    live: async () => (await engine.db()).workflows[0],
    state: async () => JSON.parse(await readFile(file, "utf8")).workflows[0],
    report: async text => {
      agents.get("planner").status = "idle";
      await engine.ended("planner", `turn-${++turn}`, text, null, "Original goal");
    },
  };
}
const verdictRequests = f => f.sent.filter(row => row.prompt.includes("완료 판정 정보가 없거나 맞지 않습니다(")).length;
async function stopOnVerdict(f) {
  await f.report(completeBlock({}));
  await f.report(completeBlock({}));
  const w = await f.state();
  assert.equal(w.status, "needs_input");
  assert.equal(w.completeRepairs, 1);
  assert.match(w.detail, /판정 없음/);
  assert.equal(verdictRequests(f), 1);
}

test("a manual resume grants one more complete-verdict correction", async t => {
  const f = await verdictFixture(t);
  await stopOnVerdict(f);
  // The planner asked; a plain resume is refused as before, so the user's message resumes it.
  await assert.rejects(f.engine.control(f.id, "resume", ""), /답변을 기다리는 질문/);
  assert.equal((await f.state()).completeRepairs, 1);
  await f.engine.control(f.id, "resume", "판정 보고서를 만들어 주세요");
  assert.equal((await f.state()).completeRepairs, 0);
  await f.report(completeBlock({}));
  assert.equal((await f.state()).status, "active");
  assert.equal((await f.state()).completeRepairs, 1);
  assert.equal(verdictRequests(f), 2);
  await f.report(completeBlock({}));
  assert.equal((await f.state()).status, "needs_input");
  assert.equal(verdictRequests(f), 2);
});

test("an automatic resume keeps the complete-verdict correction already used", async t => {
  const f = await verdictFixture(t);
  // A stopped verdict waits on the planner's question, which an automatic resume cannot pass,
  // so the recovery runs while the one correction request is still outstanding.
  await f.report(completeBlock({}));
  assert.equal((await f.state()).completeRepairs, 1);
  await f.engine.serial(async () => f.engine.resume(await f.live(), "", true));
  assert.equal((await f.live()).completeRepairs, 1);
  await f.report(completeBlock({}));
  assert.equal((await f.state()).status, "needs_input");
  assert.equal(verdictRequests(f), 1, "no second correction after an automatic resume");
});
