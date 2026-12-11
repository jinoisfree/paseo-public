// REQ-69E0-11 (branch U): reproduction tests for push/storage candidates. Each test failed on base_commit first.
import { gitTestEnvironment } from "./git-test-environment.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ManagedPushRunner, REMOTE_ADVANCED_ERROR } from "../server/managed-push.ts";
import { ManagedPushes } from "../server/managed-pushes.ts";
import { integrateWorktree } from "../server/worktree.ts";
import { createRepoProbe } from "../server/git.ts";
import { inspectPushRecovery } from "../server/push-recovery.ts";

const execute = promisify(execFile);
async function git(cwd, args) {
  try {
    const result = await execute("git", args, { cwd, encoding: "utf8", env: gitTestEnvironment() });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", exitCode: typeof error.code === "number" ? error.code : null };
  }
}
async function checked(cwd, args) {
  const result = await git(cwd, args);
  assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
async function repository(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "push-candidates-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo"), remote = path.join(root, "remote.git");
  await mkdir(repo);
  await checked(root, ["init", "--bare", "-q", remote]);
  await checked(repo, ["init", "-q", "--initial-branch=main"]);
  await checked(repo, ["config", "user.name", "Candidate Test"]);
  await checked(repo, ["config", "user.email", "candidate@example.invalid"]);
  await checked(repo, ["remote", "add", "origin", remote]);
  let sequence = 0;
  const commit = async () => {
    await writeFile(path.join(repo, "file.txt"), `revision ${++sequence}\n`);
    await checked(repo, ["add", "file.txt"]);
    await checked(repo, ["commit", "-qm", `revision ${sequence}`]);
    return checked(repo, ["rev-parse", "HEAD"]);
  };
  return { root, repo, remote, commit, hash: await commit() };
}

function pushHost(w, runner, overrides = {}) {
  const sent = [];
  const host = {
    runner: () => runner, executions: () => new Map(), checking: () => new Set(),
    port: () => ({ inspect: async () => ({ status: "idle" }), send: async (...args) => { sent.push(args); } }),
    probe: () => null, stopped: () => false, serial: (work) => work(), db: async () => ({ workflows: [w] }),
    save: async () => {}, now: () => Date.now(), touch: (flow, detail) => { flow.detail = detail; },
    settings: async () => ({ titleMarker: false }), invalidatePush: () => {}, setPushUnverified: () => {},
    renameWorkspaces: async () => {}, queuePushReview: async () => {}, cleanupWorktree: async () => {},
    quiet: () => true, busyWriter: async () => null, ...overrides,
  };
  return { engine: new ManagedPushes(host), sent };
}
const target = { repository: "/repo", remote: "origin", branch: "main", commit: "a".repeat(40) };
const receipt = (state, extra = {}) => ({
  id: "11111111-2222-4333-8444-555555555555", workflowId: "flow", epoch: 1, state,
  createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:01:00Z", approvedAt: "2026-12-11T00:00:30Z",
  targets: [{ ...target, remoteUrl: "/remote.git", exitCode: 0, verified: state === "pushed", alreadyIncluded: false,
    startedAt: "2026-12-11T00:00:31Z", finishedAt: "2026-12-11T00:00:40Z", error: "" }],
  error: "", ...extra,
});
const flow = (managedPush) => ({
  id: "flow", number: 1, cwd: "/repo", mode: "general", isolation: "shared", worktree: null, pushEpoch: 1,
  pushTargets: [target], managedPush, managedRetry: null, progress: "done", plan: { id: "planner" },
  worktreeMergeNotices: [], invalidTargets: false, artifactNotice: "", detail: "",
});

test("A-12a: a readable pushed record stays pushed when applying it fails after the read", async () => {
  const record = receipt("pushed");
  const w = flow(receipt("running"));
  let failures = 1;
  const runner = { read: async () => structuredClone(record), recheck: async () => structuredClone(record) };
  const { engine } = pushHost(w, runner, {
    renameWorkspaces: async () => { if (failures-- > 0) throw new Error("작업 공간 제목 변경 실패"); },
  });
  const outcome = await engine.syncManagedPush(w).then(() => null, (error) => error);
  assert.ok(!outcome || /제목/.test(outcome.message), "only the apply failure itself may surface");
  assert.equal(w.managedPush.state, "pushed");
  assert.doesNotMatch(w.managedPush.error, /기록을 읽지 못했습니다/);
  assert.equal(w.progress, "pushed");
});

test("A-12b: an unverified first target with an unstarted second target can settle on recheck without repushing", async (t) => {
  const f = await repository(t);
  let failVerify = false;
  const calls = [];
  const runner = new ManagedPushRunner(path.join(f.root, "records"), async (cwd, args) => {
    calls.push(args);
    if (args.includes("push")) {
      const result = await git(cwd, args);
      failVerify = true;
      return result;
    }
    if (args.includes("ls-remote") && failVerify) {
      failVerify = false;
      return { stdout: "", stderr: "temporary network failure", exitCode: 128 };
    }
    return git(cwd, args);
  });
  const repoTarget = { repository: f.repo, remote: "origin", branch: "main", commit: f.hash };
  const prepared = await runner.prepare("flow", 0, [repoTarget, { ...repoTarget, branch: "second" }]);
  const executed = await runner.execute(prepared.id);
  assert.equal(executed.state, "unknown");
  assert.equal(executed.targets[1].startedAt, null);
  const rechecked = await runner.recheck(prepared.id);
  assert.notEqual(rechecked.state, "unknown", "a verified first target and a never-started second target are not an unknown result");
  assert.equal(rechecked.state, "failed");
  assert.equal(rechecked.targets[0].verified, true);
  assert.equal(rechecked.targets[1].startedAt, null);
  assert.match(rechecked.error, /대상 2 \(origin\/second\): 아직 실행하지 않았습니다/);
  assert.equal((await runner.read(prepared.id)).state, "failed", "the settled result is durable");
  assert.equal(calls.filter((args) => args.includes("push")).length, 1, "no repush");
});

test("A-12c: the planner checkout follows only the pushed target of its own repository", async () => {
  const commits = { external: "e".repeat(40), primary: "f".repeat(40) };
  const identities = {
    "/primary": { root: "/primary", head: "0".repeat(40), branch: "main", common: "/primary/.git" },
    "/worktree": { root: "/worktree", head: commits.primary, branch: "feature", common: "/primary/.git" },
    "/external": { root: "/external", head: commits.external, branch: "main", common: "/external/.git" },
  };
  const forwarded = [];
  const probe = {
    identity: async (cwd) => identities[cwd] ?? null,
    fastForward: async (cwd, commit) => { forwarded.push({ cwd, commit }); return { ok: true, detail: "" }; },
  };
  const w = { cwd: "/primary", isolation: "worktree", worktree: { path: "/worktree", branch: "feature" }, integration: null };
  await integrateWorktree(w, probe, { targets: [
    { repository: "/external", remote: "origin", branch: "main", commit: commits.external },
    { repository: "/worktree", remote: "origin", branch: "main", commit: commits.primary },
  ] });
  assert.deepEqual(forwarded, [{ cwd: "/primary", commit: commits.primary }]);
  assert.equal(w.integration.commit, commits.primary);
});

test("A-12d: a fast-forward that runs longer than five seconds is not killed and misreported", { timeout: 60_000 }, async (t) => {
  const f = await repository(t);
  const base = f.hash;
  const next = await f.commit();
  await checked(f.repo, ["reset", "-q", "--hard", base]);
  const hook = path.join(f.repo, ".git", "hooks", "post-merge");
  await writeFile(hook, "#!/bin/sh\nsleep 6\n");
  await chmod(hook, 0o755);
  const result = await createRepoProbe().fastForward(f.repo, next);
  assert.deepEqual(result, { ok: true, detail: "" });
  assert.equal(await checked(f.repo, ["rev-parse", "HEAD"]), next);
});

test("A-18: a merge notice whose delivery failed is sent again on the next attempt", async () => {
  const failed = receipt("failed", { error: REMOTE_ADVANCED_ERROR });
  failed.targets[0] = { ...failed.targets[0], exitCode: 1, verified: false, error: REMOTE_ADVANCED_ERROR };
  const w = flow(structuredClone(failed));
  const attempts = [];
  let deliver = false;
  const { engine } = pushHost(w, null, {
    port: () => ({
      inspect: async () => ({ status: "idle" }),
      send: async (...args) => { attempts.push(args); if (!deliver) throw new Error("planner unavailable"); },
    }),
  });
  await engine.applyManagedPush(w, structuredClone(failed));
  assert.equal(attempts.length, 1);
  deliver = true;
  await engine.applyManagedPush(w, structuredClone(failed));
  assert.equal(attempts.length, 2, "an undelivered notice is not recorded as sent");
  assert.equal(attempts[1][2], attempts[0][2], "the retry keeps the same message ID");
  await engine.applyManagedPush(w, structuredClone(failed));
  assert.equal(attempts.length, 2, "a delivered notice is sent once");
});

test("A-19: a mid-line triple backtick does not hide the following status block from push recovery", async () => {
  const text = "설명에 ``` 기호가 들어 있습니다.\n" +
    `<paseo-workflow>${JSON.stringify({ status: "continue", summary: "추가 구현", handoff: "h", next: "구현하세요.", pushTargets: [target] })}</paseo-workflow>`;
  const turn = {
    key: "planner-turn", request: "계속", auditRevision: "r:1", text, messageIds: ["m"], failed: null,
    evidence: { report: text, changed: false, pushes: [{ cwd: "/repo", remote: "origin", branch: "main", commit: target.commit, callId: "call" }] },
  };
  const port = {
    inspect: async (id) => ({ id, status: "idle", permission: false, archived: false }),
    pushAuditHistory: async () => structuredClone(turn),
  };
  const probe = { repository: async (cwd) => cwd, commit: async () => target.commit, pushedTarget: async () => true };
  const result = await inspectPushRecovery(
    { cwd: "/repo", mode: "general", repositories: ["/repo"], targets: [target], members: [{ id: "planner", role: "plan" }] },
    port, probe);
  assert.equal(result.state, "none", "a continue status block blocks recovery");
});
