import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { readTestHostRuns } from "../server/test-host-runs.ts";
import { elapsed, testHostRuns } from "../shared/test-host.ts";

test("only live runs on the test computer are listed", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "test-host-runs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ended = spawnSync("/usr/bin/true").pid;
  const add = async (name, files) => {
    const folder = path.join(root, name);
    await mkdir(folder);
    for (const [file, text] of Object.entries(files)) await writeFile(path.join(folder, file), text);
  };
  const there = (agentId, startedAt = Date.now() / 1000 - 192) => JSON.stringify({ workspaceId: "wks_1", agentId, startedAt });
  const pid = String(process.pid);
  assert.deepEqual(await readTestHostRuns(root), { runs: [] });
  await add("paseo-test.live", { pid, "there.json": there("live") });
  await add("paseo-test.ahead", { pid, "there.json": there("ahead", Date.now() / 1000 + 60) });
  await add("paseo-test.here", { pid });
  await add("paseo-test.dead", { pid: String(ended), "there.json": there("dead") });
  for (const bad of ["", "0", "-1", "1 2", "x"]) await add(`paseo-test.pid${bad}`, { pid: bad, "there.json": there("bad pid") });
  await add("paseo-test.nopid", { "there.json": there("no pid") });
  await add("paseo-test.half", { pid, "there.json": '{"workspaceId": "wks' });
  await add("paseo-test.other", { pid, "there.json": '{"agentId": "x", "startedAt": 1}' });
  await add("elsewhere", { pid, "there.json": there("other name") });
  await symlink(path.join(root, "elsewhere"), path.join(root, "paseo-test.link"));
  const result = await readTestHostRuns(root);
  assert.deepEqual(testHostRuns.output.parse(result), result);
  const seconds = Object.fromEntries(result.runs.map((run) => [run.agentId, run.seconds]));
  assert.deepEqual(Object.keys(seconds).sort(), ["ahead", "live"]);
  assert.equal(seconds.ahead, 0);
  assert.ok(seconds.live >= 192 && seconds.live < 250);
  assert.deepEqual(await readTestHostRuns(path.join(root, "none")), { runs: [] });
});

test("elapsed time reads naturally", () => {
  assert.deepEqual([0, 59, 60, 192, 3599, 3600, 7500].map(elapsed),
    ["0초", "59초", "1분 0초", "3분 12초", "59분 59초", "1시간 0분", "2시간 5분"]);
});
