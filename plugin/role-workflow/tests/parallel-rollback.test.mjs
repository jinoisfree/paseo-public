import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { block, fixture } from "./brainstorm-fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const base = "2c8c73a894108d4eb1ae3f22882251bae99b7c31";

test("AT-18 rollback blocks dispatch and restores three paused children", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "parallel-rollback-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio: "pipe"});
  const checkout = path.join(dir, "baseline");
  git("worktree", "add", "--detach", checkout, base);
  t.after(async () => {
    git("worktree", "remove", "--force", checkout);
    await rm(dir, {recursive: true, force: true});
  });
  await symlink(path.join(root, "node_modules"), path.join(checkout, "node_modules"));
  const {WorkflowEngine: Baseline} = await import(pathToFileURL(path.join(checkout, "plugin/role-workflow/server/engine.ts")));
  await t.test("AT-14 contract 7 persists and projects the same workflow as baseline", async t => {
    const legacy = await fixture(t, {contract: 7});
    const seed = JSON.parse(await readFile(legacy.file, "utf8"));
    async function observe(Engine) {
      await legacy.restart(structuredClone(seed), Engine);
      await legacy.engine.control(legacy.id, "pause");
      const persisted = JSON.parse(await readFile(legacy.file, "utf8"));
      const view = await legacy.engine.list();
      // Both engines record the wall-clock time of the pause.
      const stable = value => JSON.parse(JSON.stringify(value).replace(
        /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "timestamp"));
      return stable({persisted, view, sent: legacy.sent});
    }
    assert.deepEqual(await observe(undefined), await observe(Baseline));
  });
  const f = await fixture(t, {contract: 8});
  const parent = await f.live();
  parent.parallel = {enabled: true, planVersion: null, plan: null};
  const db = await f.engine.db();
  for (const id of ["A", "B", "C"]) {
    db.workflows.push({...structuredClone(parent), id: "child-" + id,
      parentId: parent.id, branchId: id, parallel: null, plan: null});
  }
  await f.engine.save();
  const disk = async () => JSON.parse(await readFile(f.file, "utf8"));
  assert.equal((await disk()).workflows.length, 1);
  assert.equal((await disk()).parallelRuntime[parent.id].children.length, 3);
  await f.restart(null, Baseline);
  await f.engine.tick();
  for (const answer of ["진행", ""]) await assert.rejects(f.engine.control(parent.id, "resume", answer), /보관되어/);
  // Dispatch the real baseline hook against an isolated copy of the projected database.
  const hookDir = path.join(dir, "hook");
  await mkdir(hookDir);
  const hookState = path.join(hookDir, "state.json");
  await copyFile(f.file, hookState);
  const previousDir = process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = hookDir;
  const {default: contribute} = await import(pathToFileURL(path.join(checkout, "plugin/role-workflow/index.server.ts")));
  const hooks = new Map(), rpcs = new Map(), sends = [];
  const close = contribute({
    addHook: (key, handler) => { hooks.set(key, handler); return () => {}; },
    handle: (contract, handler) => rpcs.set(contract.name, handler),
  });
  try {
    const agent = {...f.agents.get("A"), provider:"claude", pendingPermissions:[], archivedAt:null};
    const context = {paseo: {agents:{ref:id=>({refresh:async()=>({agent:id===agent.id?agent:null}),send:async(...args)=>sends.push(args)})},
      workspaces:{ref:()=>({refresh:async()=>({projectId:"project",name:"Task"})})}}};
    await hooks.get("agent.turn.after")({agent, outcome:{kind:"completed"},timeline:[
      {type:"user_message",text:"계획",clientMessageId:"rollback-request"},
      {type:"assistant_message",text:block("plan")},
    ]}, context);
    const status = await rpcs.get("workflow.status")({}, context);
    assert.equal(status.error, null);
    assert.deepEqual(status.workflows.map(w=>w.id), [parent.id]);
    assert.deepEqual(sends, []);
  } finally {
    await close();
    if (previousDir === undefined) delete process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
    else process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = previousDir;
  }
  await f.say("계획", "plan");
  assert.equal((await f.engine.db()).workflows.length, 1);
  await f.engine.enroll({...f.agents.get("A"), id: "other"}, f.config, {}, "general", true, 7);
  const rollback = await disk();
  assert.equal(rollback.workflows.length, 2);
  assert.equal(rollback.workflows[0].pending, null);
  assert.equal(rollback.parallelRuntime, undefined);
  await f.restart();
  const restored = (await f.engine.db()).workflows.filter(w => w.parentId === parent.id);
  assert.deepEqual(restored.map(w => [w.branchId, w.status]), [["A","paused"],["B","paused"],["C","paused"]]);
  await f.engine.tick();
  assert.equal(f.sent.length, 0);
});
