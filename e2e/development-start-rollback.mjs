// T09 release gate. Run from the repository root with:
// node --import ./plugin/role-workflow/tests/test-home.mjs --import tsx --test e2e/development-start-rollback.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { choice, fixture } from "../plugin/role-workflow/tests/brainstorm-fixture.mjs";
import { WorkflowEngine } from "../plugin/role-workflow/server/engine.ts";
import { previousBuild } from "../plugin/role-workflow/tests/previous-build.mjs";

const base = "d77fcb6a40067c25b4598044851ad9e7a84b071d";
const run = promisify(execFile);
const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));
const selection = {
  scope: "정지 시점 복제본 시험", mode: "parallel", location: "current",
  workerChoice: choice, branchDefault: choice, reviewChoice: null, placement: "wait", requestId: "rollback-start",
};
const execution = {
  phase: "executing", generation: 1, assignments: [{ branch: "A", deliveryId: "in-flight-A" }],
  evidenceRefs: [],
};

async function fingerprints(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const result = {};
  for (const entry of entries.filter(entry => entry.isFile())) {
    const file = path.join(entry.parentPath, entry.name);
    result[path.relative(directory, file)] = createHash("sha256").update(await readFile(file)).digest("hex");
  }
  return result;
}

test("T09 a mixed snapshot survives the previous build's actual updater decision and resave", async t => {
  const previous = await previousBuild(base);
  t.after(() => previous.dispose());
  const scratch = await mkdtemp(path.join(tmpdir(), "start-flow-rollback-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const f = await fixture(t, { contract: 10 });
  f.port.readDeliveryTurn = async () => ({ kind: "waiting", reason: "running" });
  const legacyBackup = await readFile(f.file);
  await f.say("", "plan");
  const holdId = (await f.live()).heldApproval.id;
  await f.engine.selectPlanReview(f.id, { enabled: false, holdId });
  assert.equal((await f.engine.selectExecutor(f.id, { ...choice, holdId })).ok, true);
  const mixed = JSON.parse(await readFile(f.file, "utf8"));
  assert.match(mixed.workflows[0].detail, /\[result-delivery:v1:/);
  const proposed = structuredClone(JSON.parse(legacyBackup).workflows[0]);
  Object.assign(proposed, {
    id: "new-11", number: 2, contract: 11, status: "active",
    plan: { ...proposed.plan, id: "planner-11" }, startSelection: selection, delegatedExecution: execution,
  });
  mixed.workflows.push(proposed);
  await f.restart(mixed);
  await f.engine.save();
  const released = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual((await f.engine.db()).workflows.find(w => w.id === proposed.id)?.startSelection, selection);
  await writeFile(path.join(f.dir, "child-work.txt"), "partial child work\n");
  const original = await fingerprints(f.dir);
  const home = path.join(scratch, "updater-copy");
  const copy = path.join(home, "role-workflow");
  await cp(f.dir, copy, { recursive: true });
  await cp(path.join(copy, "fixture.json"), path.join(copy, "state.json"));

  // First demonstrate that the rollback-compatible backup loads in the actual old engine.
  const legacy = path.join(scratch, "legacy", "state.json");
  await mkdir(path.dirname(legacy));
  await writeFile(legacy, legacyBackup);
  const openCopy = file => new previous.WorkflowEngine(file, f.port, async () => {}, null);
  const old = openCopy(legacy);
  try {
    const snapshot = await old.list();
    assert.equal(snapshot.workflows.length, 1);
    assert.equal(snapshot.workflows[0].id, f.id);
    await old.save();
  } finally { await old.close(); }

  // Exercise the production update eligibility check on disposable mixed data. If it allows rollback,
  // an actual old-build save on a second disposable copy must preserve the new workflow and evidence.
  const busy = async () => JSON.parse((await run("python3", ["-I", "-B", "-c", [
    "import json, sys",
    "from pathlib import Path",
    "sys.path.insert(0, sys.argv[1])",
    "from public_runtime import busy_workflows",
    "print(json.dumps(busy_workflows(Path(sys.argv[2]))))",
  ].join("\n"), scripts, home], { env: { PATH: process.env.PATH, HOME: home, PASEO_HOME: home } })).stdout);
  const blocked = await busy();
  const oldWrites = f.sent.length;
  const mixedState = path.join(copy, "state.json");
  try {
    if (!blocked.includes(proposed.number)) {
      // The other workflow may hold the updater separately. Probe again after that independent work ends.
      await writeFile(mixedState, JSON.stringify({ ...released, workflows: released.workflows.filter(w => w.id === proposed.id) }));
      assert.deepEqual(await busy(), [], "updater unexpectedly refused the standalone running workflow");
      const disposable = openCopy(mixedState);
      try {
        await disposable.list();
        await disposable.save();
      } finally { await disposable.close(); }
    }
    const resumed = new WorkflowEngine(mixedState, f.port, async () => {}, null);
    try {
      const recovered = (await resumed.db()).workflows.find(w => w.id === proposed.id);
      assert.deepEqual(recovered?.startSelection, selection, "rollback recovery lost the selection");
      assert.deepEqual(recovered?.delegatedExecution, execution, "rollback recovery lost the live assignment");
      assert.equal(await readFile(path.join(copy, "child-work.txt"), "utf8"), "partial child work\n");
    } finally { await resumed.close(); }
  } finally {
    assert.equal(f.sent.length, oldWrites, "rollback replayed an ambiguous delivery");
    assert.deepEqual(await fingerprints(f.dir), original, "the source or protected result generation was modified");
  }
});
