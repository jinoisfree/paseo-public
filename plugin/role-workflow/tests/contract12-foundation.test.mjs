import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { contract11, screenStart } from "../shared/capabilities.ts";
import { BUILD_NAMES, METHOD_NAMES, startChoiceLabel, startChoiceSchema } from "../shared/development-start.ts";
import { MAX_BRANCHES, MAX_STORED_BRANCHES, scopeWarnings, storedSubagentPlanSchema, subagentAssignment, subagentPlanProblem, subagentPlanSchema, subagentStateSchema } from "../shared/subagent-plan.ts";
import { beginDevelopment } from "../shared/contracts.ts";
import { branchLimit, fixedBranchChoice, selfBuilds, soloStart, startMethod, started } from "../server/engine.ts";
import { CROSS_PLAN, PARALLEL_PLAN, SELF_RESULT_NUDGE, SOLO_START, parallelRun } from "../server/start-instructions.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";
import { isolateOwnerHome } from "./owner-fixture.mjs";
import { previousBuild } from "./previous-build.mjs";

// Contract 12 foundation (design-stage2 A·B·D-6·G-2): the predicates, the start choice format, the enrollment, the
// start guard row and its checkpoint, the stored branch bound and an earlier build reading the state.
const BASE_COMMIT = "d64fd54515d4210089c0a15d108fcf3bc9fb964a";
const claude = { provider: "claude", model: "builder", thinking: "high" };
const codex = { provider: "codex", model: "builder", thinking: "high" };
const choice = (extra = {}) => ({ version: 12, method: "solo", build: null, model: null, review: null, placement: "wait",
  scope: "요청 범위", requestId: "request-1", ...extra });
const selection = { scope: "범위", mode: "simple", location: "current", workerChoice: null, branchDefault: null,
  reviewChoice: null, placement: "wait", requestId: "r" };
const branches = n => Array.from({ length: n }, (_, i) => ({ id: `B${i}`, title: `갈래 ${i}`, files: [`src/f${i}.ts`], dependsOn: [], difficulty: "보통" }));

test("C12-01 the predicates per contract and start choice", () => {
  for (let contract = 1; contract <= 12; contract++) {
    assert.equal(screenStart({ contract }), contract >= 11, `screenStart ${contract}`);
    assert.equal(contract11({ contract }), contract === 11, `contract11 ${contract}`);
    const w = { contract };
    assert.equal(started(w), null);
    assert.equal(startMethod(w), null);
    assert.equal(selfBuilds(w), false);
    assert.equal(soloStart(w), false);
    assert.equal(fixedBranchChoice(w), null);
    assert.equal(branchLimit(w), contract === 12 ? null : MAX_BRANCHES);
  }
  assert.equal(screenStart({}), false);
  assert.equal(contract11({}), false);
  const rows = [
    // [workflow, started, method, selfBuilds, soloStart, fixed]
    [{ contract: 11, startSelection: selection }, selection, null, false, true, null],
    [{ contract: 11, startSelection: { ...selection, mode: "parallel", location: "separate", workerChoice: codex, branchDefault: codex } },
      "selection", null, false, false, { model: "builder", thinking: "high" }],
    [{ contract: 11, startSelection: { ...selection, mode: "parallel", location: "separate", workerChoice: codex,
      branchDefault: { ...codex, model: "branch", thinking: "medium" } } },
      "selection", null, false, false, { model: "branch", thinking: "medium" }],
    [{ contract: 12, startChoice: choice() }, "choice", "solo", false, true, null],
    [{ contract: 12, startChoice: choice({ method: "parallel", model: claude }) }, "choice", "parallel", true, false, { model: "builder", thinking: "high" }],
    [{ contract: 12, startChoice: choice({ method: "cross", build: "parallel", model: codex, placement: "worktree" }) },
      "choice", "cross", false, false, { model: "builder", thinking: "high" }],
    [{ contract: 12, startChoice: choice({ method: "cross", build: "single", model: codex }) },
      "choice", "cross", false, false, { model: "builder", thinking: "high" }],
    // A start choice on another contract is not a contract 12 method.
    [{ contract: 11, startChoice: choice({ method: "parallel", model: claude }) }, "choice", null, false, false, null],
  ];
  for (const [w, start, method, self, solo, fixed] of rows) {
    const expected = start === "selection" ? w.startSelection : start === "choice" ? w.startChoice : start;
    assert.equal(started(w), expected);
    assert.equal(startMethod(w), method);
    assert.equal(selfBuilds(w), self);
    assert.equal(soloStart(w), solo);
    assert.deepEqual(fixedBranchChoice(w), fixed);
  }
});

test("C12-02 the start choice schema accepts each method's shape and refuses the rest", () => {
  const valid = [
    choice(),
    choice({ method: "parallel", model: claude }),
    choice({ method: "parallel", model: claude, review: codex }),
    choice({ method: "cross", build: "single", model: codex }),
    choice({ method: "cross", build: "parallel", model: codex, review: claude, placement: "worktree" }),
  ];
  for (const input of valid) assert.equal(startChoiceSchema.safeParse(input).success, true, JSON.stringify(input));
  const invalid = [
    ["solo with a model", choice({ model: claude })],
    ["solo with review", choice({ review: codex })],
    ["solo with a build", choice({ build: "single" })],
    ["parallel without a model", choice({ method: "parallel" })],
    ["parallel with a build", choice({ method: "parallel", build: "parallel", model: claude })],
    ["parallel in a worktree", choice({ method: "parallel", model: claude, placement: "worktree" })],
    ["solo in a worktree", choice({ placement: "worktree" })],
    ["cross without a build", choice({ method: "cross", model: codex })],
    ["cross without a model", choice({ method: "cross", build: "single" })],
    ["another version", choice({ version: 11 })],
    ["empty scope", choice({ scope: "  " })],
    ["unknown key", { ...choice(), extra: true }],
    ["model without a provider", choice({ method: "parallel", model: { model: "builder", thinking: "high" } })],
    ["unknown provider", choice({ method: "parallel", model: { ...claude, provider: "other" } })],
  ];
  for (const [name, input] of invalid) assert.equal(startChoiceSchema.safeParse(input).success, false, name);
  assert.equal(startChoiceLabel(choice()), METHOD_NAMES.solo);
  assert.equal(startChoiceLabel(choice({ method: "parallel", model: claude })), "병렬개발");
  assert.equal(startChoiceLabel(choice({ method: "cross", build: "parallel", model: codex })), `교차개발 · ${BUILD_NAMES.parallel}`);
  assert.equal(beginDevelopment.name, "workflow.begin-development");
  assert.equal(beginDevelopment.input.safeParse({ id: "w", choice: choice() }).success, true);
  assert.equal(beginDevelopment.input.safeParse({ id: "w", choice: choice(), extra: 1 }).success, false);
});

test("C12-03 a contract 12 enrollment starts undecided with the first request as its scope", async t => {
  const f = await fixture(t, { mode: "federated", contract: 12, deferEnrollment: true });
  await f.enroll("첫 요청");
  const w = await f.live();
  assert.equal(w.contract, 12);
  assert.equal(w.mode, "undecided");
  assert.equal(w.goal, "첫 요청");
  const view = (await f.engine.list()).workflows[0];
  assert.equal(view.startChoice, null);
  assert.equal(view.startSelection, null);
  assert.equal(view.startScope, "첫 요청");
  assert.equal(view.plannerAgent?.provider, "claude");
  // Contract 11 rows keep their view: no contract 12 field appears.
  const g = await fixture(t, { mode: "federated", contract: 11 });
  assert.equal(Object.hasOwn((await g.engine.list()).workflows[0], "startChoice"), false);
});

/** A contract 12 parallel task as beginDevelopment will leave it, with a plan of `count` branches. */
async function startedParallel(t, count = 8) {
  const f = await fixture(t, { mode: "undecided", contract: 12 });
  const w = await f.live();
  const plan = subagentPlanProblem({ branches: branches(count) }, null).plan;
  assert.ok(plan, "the stored bound accepts the plan");
  Object.assign(w, {
    mode: "federated", status: "needs_input", asker: "plan", goal: "요청 범위",
    startChoice: choice({ method: "parallel", model: claude }),
    scopeWarning: "실제 변경 파일 a.txt이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다.",
    subagents: subagentStateSchema.parse({ enabled: true, plan, planHash: "hash" }),
  });
  await f.engine.save();
  return f;
}

test("C12-04/05 a started contract 12 task is stored as a guard row with a checkpoint and restored after restart", async t => {
  const f = await startedParallel(t, 8);
  const before = structuredClone(await f.live());
  const state = JSON.parse(await readFile(f.file, "utf8"));
  const guard = state.workflows.find(w => w.id === f.id);
  assert.equal(guard.plan.id, `rollback-guard:${f.id}:plan`, "the stored row is the guard, not the planner");
  assert.equal(guard.status, "needs_input");
  const hash = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(guard.detail)?.[1];
  assert.ok(hash, guard.detail);
  for (const key of ["startChoice", "subagents", "scopeWarning", "startSelection", "delegatedExecution"])
    assert.equal(Object.hasOwn(guard, key), false, key);
  const checkpoint = JSON.parse(await readFile(path.join(f.dir, "development-start", f.id, hash + ".json"), "utf8"));
  assert.deepEqual(checkpoint.startChoice, before.startChoice);
  assert.equal(checkpoint.subagents.plan.branches.length, 8);

  await f.restart();
  const after = await f.live();
  assert.equal(after.plan.id, "A");
  assert.equal(after.mode, "federated");
  assert.equal(after.status, "needs_input");
  assert.equal(after.goal, "요청 범위");
  assert.deepEqual(after.startChoice, before.startChoice);
  assert.equal(after.scopeWarning, before.scopeWarning);
  assert.deepEqual(after.subagents, before.subagents);
  const view = (await f.engine.list()).workflows[0];
  assert.deepEqual(view.startChoice, before.startChoice);
  assert.equal(view.scopeWarning, before.scopeWarning);
  assert.equal(view.subagents.plan.branches.length, 8);
  assert.equal(view.retired, false);
});

test("C12-05 the stored branch bound is sixty and the check limit stays six for earlier contracts", () => {
  assert.equal(MAX_STORED_BRANCHES, 60);
  assert.equal(subagentPlanSchema.safeParse({ branches: branches(7) }).success, false);
  assert.equal(storedSubagentPlanSchema.safeParse({ branches: branches(60) }).success, true);
  assert.equal(storedSubagentPlanSchema.safeParse({ branches: branches(61) }).success, false);
  assert.ok("problem" in subagentPlanProblem({ branches: branches(7) }));
  assert.ok("plan" in subagentPlanProblem({ branches: branches(6) }));
  assert.ok("plan" in subagentPlanProblem({ branches: branches(8) }, null));
  assert.ok("problem" in subagentPlanProblem({ branches: branches(61) }, null));
  assert.equal(subagentStateSchema.safeParse({ enabled: true, plan: { branches: branches(8) } }).success, true);
  assert.equal(subagentStateSchema.safeParse({ enabled: true, plan: { branches: branches(61) } }).success, false);
  const plan = subagentPlanSchema.parse({ branches: branches(2), sharedFiles: ["index.ts"] });
  assert.deepEqual(scopeWarnings(plan, ["src/f0.ts", "index.ts", "docs/a.md", "other.ts"], ["docs"]),
    ["실제 변경 파일 other.ts이 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다. 변경 원인과 소유 범위를 확인하세요."]);
  assert.equal(subagentAssignment(plan, {}, "codex"), subagentAssignment(plan, {}, "codex", "strict"));
});

test("C12-06 the previous build reads a state file holding a started contract 12 task with eight branches", async t => {
  const f = await startedParallel(t, 8);
  f.agents.set("B", { ...f.agents.get("A"), id: "B", workspaceId: "ws-b", status: "idle" });
  await f.engine.enroll(f.agents.get("B"), f.config, {}, "federated", true, 10);
  const other = (await f.engine.db()).workflows.find(w => w.plan?.id === "B");
  const previous = await previousBuild(BASE_COMMIT);
  t.after(() => previous.dispose());
  await f.restart(undefined, previous.WorkflowEngine);
  const listed = await f.engine.list();
  assert.equal(listed.error ?? null, null);
  assert.deepEqual(listed.workflows.map(w => w.id).toSorted(), [f.id, other.id].toSorted());
  assert.equal(listed.workflows.find(w => w.id === f.id).retired, true, "read-only in the earlier build");
  assert.equal(listed.workflows.find(w => w.id === other.id).retired, false);
  // Back on this build the task continues from its checkpoint.
  await f.restart();
  const back = await f.live();
  assert.equal(back.plan.id, "A");
  assert.equal(back.subagents.plan.branches.length, 8);
});

test("fix 8: an undecided contract 12 row is stored as a guard with a checkpoint, restored as it was, and never driven by the previous build", async t => {
  const f = await fixture(t, { mode: "federated", contract: 12, deferEnrollment: true });
  const id = await f.enroll("첫 요청");
  const before = structuredClone(await f.live());
  assert.equal(before.mode, "undecided");
  const guard = JSON.parse(await readFile(f.file, "utf8")).workflows.find(w => w.id === id);
  assert.equal(guard.plan.id, `rollback-guard:${id}:plan`, "the stored row is the guard, not the planner");
  assert.equal(guard.status, "needs_input");
  assert.equal(guard.pending, null);
  const hash = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(guard.detail)?.[1];
  assert.ok(hash, guard.detail);
  const checkpoint = JSON.parse(await readFile(path.join(f.dir, "development-start", id, hash + ".json"), "utf8"));
  assert.equal(checkpoint.plan.id, "A");
  assert.equal(checkpoint.mode, "undecided");

  // This build restores it exactly, with every field the start screen reads.
  await f.restart();
  let w = await f.live();
  assert.equal(w.plan.id, "A");
  assert.equal(w.mode, "undecided");
  assert.equal(w.status, before.status);
  assert.equal(w.goal, "첫 요청");
  assert.equal(w.startChoice, undefined);
  let view = (await f.engine.list()).workflows[0];
  assert.equal(view.startChoice, null);
  assert.equal(view.startScope, "첫 요청");
  assert.equal(view.plannerAgent?.provider, "claude");
  assert.equal(view.retired, false);
  assert.equal(view.resumeRefusal, undefined);

  // The previous build sees a read-only row: no method card, no message, no flow.
  const sent = f.sent.length, cards = f.modeCards.length, pickers = f.pickers.length;
  const previous = await previousBuild(BASE_COMMIT);
  t.after(() => previous.dispose());
  await f.restart(undefined, previous.WorkflowEngine);
  const listed = await f.engine.list();
  assert.equal(listed.error ?? null, null);
  assert.equal(listed.workflows.find(row => row.id === id).retired, true, "read-only in the earlier build");
  f.agents.get("A").status = "idle";
  f.histories.set("A", { text: "안녕하세요", key: "old-build-turn", failed: null, messageIds: [] });
  await f.engine.ended("A", "old-build-turn", "안녕하세요", null, "새 요청", false, "새 요청");
  await f.engine.tick();
  await f.settle();
  assert.equal(f.sent.length, sent);
  assert.equal(f.modeCards.length, cards);
  assert.equal(f.pickers.length, pickers);

  // Back on this build the row is still undecided and the start screen's submission begins it.
  await f.restart();
  w = await f.live();
  assert.equal(w.plan.id, "A");
  assert.equal(w.mode, "undecided");
  const reply = await f.engine.beginDevelopment(id, choice());
  assert.equal(reply.ok, true, reply.detail);
  await f.settle();
  view = (await f.engine.list()).workflows[0];
  assert.equal(view.startChoice.method, "solo");
});

test("fix 5: before contract 12 thirteen branches are a plan error the planner is asked once to correct, not an unreadable block", async t => {
  const f = await fixture(t, { contract: 10, mode: "undecided" });
  assert.equal((await f.engine.selectMode(f.id, "parallel")).ok, true);
  const w0 = await f.live();
  if (w0.pending?.role === "plan") await answerMain(f, "plan", "plan", { branches: branches(13) });
  else await f.say("", "plan", { branches: branches(13) });
  const w = await f.live();
  assert.equal(w.pending?.role, "plan", w.detail);
  // The wording moved from the block reader ("필드 오류: branches …") to the plan check; both are one repair request.
  assert.match(w.pending.prompt, /직전 응답 끝에서 작업 상태 블록을 읽지 못했습니다\(병렬개발 갈래 계획 오류: /);
  assert.doesNotMatch(w.pending.prompt, /필드 오류/);
  assert.equal(w.repairs, 1);
});

test("C12-07 the begin-development RPC is registered and answers that it is not ready", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "contract12-"));
  const keys = ["PASEO_ROLE_WORKFLOW_STATE_DIR", "PASEO_ROLE_WORKFLOW_START_CONTRACT"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = dir;
  process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = "12";
  isolateOwnerHome(t, dir);
  const rpcs = new Map();
  let close;
  try {
    close = contribute({ addHook: () => () => {}, handle: (contract, fn) => rpcs.set(contract.name, fn) });
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.ok(rpcs.has("workflow.begin-development"));
  assert.ok(rpcs.has("workflow.start-development"), "the contract 11 start stays");
  const reply = await rpcs.get("workflow.begin-development")({ id: "missing", choice: choice() }, { paseo: {} });
  assert.deepEqual(reply, { ok: false, detail: "이 작업에서는 새 개발 시작을 사용할 수 없습니다." });
});

test("C12-08 the host enrolls contract 12 only when asked, and its new conversations begin undecided", async t => {
  for (const [value, contract] of [["12", 12], ["11", 11], ["13", 10], [undefined, 10]]) {
    const dir = await mkdtemp(path.join(tmpdir(), "contract12-enroll-"));
    const keys = ["PASEO_ROLE_WORKFLOW_STATE_DIR", "PASEO_ROLE_WORKFLOW_START_CONTRACT"];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = dir;
    if (value === undefined) delete process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT;
    else process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = value;
    isolateOwnerHome(t, dir);
    const hooks = new Map();
    const rpcs = new Map();
    let close;
    try {
      close = contribute({ addHook: (name, fn) => { hooks.set(name, fn); return () => {}; }, handle: (c, fn) => rpcs.set(c.name, fn) });
    } finally {
      for (const [key, v] of Object.entries(previous)) if (v === undefined) delete process.env[key]; else process.env[key] = v;
    }
    t.after(async () => {
      await close();
      await rm(dir, { recursive: true, force: true });
    });
    const source = { id: `source-${contract}-${value}`, provider: "claude", cwd: dir, title: "Task", status: "idle",
      pendingPermissions: [], workspaceId: "workspace", parentAgentId: null, archivedAt: null };
    const context = { paseo: {
      providers: { listAvailable: async () => ({ providers: [{ provider: "claude", available: true }, { provider: "codex", available: true }] }),
        listModels: async () => ({ models: [{ id: "fixture" }] }) },
      agents: { ref: () => ({ refresh: async () => ({ agent: source }) }) },
      workspaces: { ref: () => ({ refresh: async () => ({ projectId: "project", name: "Task" }) }) },
    } };
    const response = await hooks.get("agent.create.before")({ request: { config: { provider: "claude", cwd: dir }, initialPrompt: "첫 요청" } }, context);
    await hooks.get("agent.open.before")({ request: { agentId: source.id, env: response.env, reason: "create" } }, context);
    await hooks.get("agent.create.after")({ agent: source }, context);
    const { workflows } = await rpcs.get("workflow.status")({}, context);
    assert.equal(workflows.length, 1, String(value));
    assert.equal(workflows[0].contract, contract, String(value));
    if (contract >= 11) assert.equal(workflows[0].mode, "undecided", String(value));
  }
});

test("C12-09 the instruction module exports its fixed signatures", () => {
  const plan = subagentPlanSchema.parse({ branches: branches(2) });
  for (const text of [SOLO_START("범위"), PARALLEL_PLAN("범위"), CROSS_PLAN("single", "범위"), CROSS_PLAN("parallel", "범위")])
    assert.ok(text.includes("범위"));
  assert.equal(typeof parallelRun(plan, { model: "builder", thinking: "high" }, "claude"), "string");
  assert.equal(typeof SELF_RESULT_NUDGE, "string");
});
