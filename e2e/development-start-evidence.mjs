// T02/T05 release gate. Run with the same Node preloads as development-start-rollback.mjs.
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe, git } from "../plugin/role-workflow/server/git.ts";
import { block, choice, fixture } from "../plugin/role-workflow/tests/brainstorm-fixture.mjs";
import { answerMain, received } from "../plugin/role-workflow/tests/follow-up-fixture.mjs";

test("T02/T05 a matching file diff plus parent self-report never proves the child ran", async t => {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  const repository = path.join(f.dir, "project");
  await mkdir(repository);
  await git(repository, ["init", "-q", "-b", "main"]);
  await git(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
  (await f.live()).cwd = repository;
  f.agents.get("A").cwd = repository;
  const selection = {
    scope: "승인한 A.txt 작성", mode: "parallel", location: "separate", workerChoice: choice,
    branchDefault: choice, reviewChoice: null, placement: "wait", requestId: "evidence-start",
  };
  const accepted = await f.engine.startDevelopment(f.id, selection);
  assert.equal(accepted.ok, true, accepted.detail);
  await answerMain(f, "plan", "plan", { branches: [
    { id: "A", title: "예시", files: ["A.txt"], dependsOn: [], difficulty: "단순" },
  ] });
  const workflow = await f.live();
  const executor = workflow.execute.id;
  const plannerCount = received(f, workflow.plan.id).length;
  const executorCount = received(f, executor).length;
  const file = path.join(repository, "A.txt");
  // Simulate the executor editing the assigned file itself. Neither a child call nor a receipt exists.
  await writeFile(file, "created by the executor\n");
  const subagentRuns = [{ branch: "A", provider: "codex", model: "builder", effort: "high", files: ["A.txt"] }];
  for (let rejection = 1; rejection <= 4; rejection++) {
    await answerMain(f, "execute", "result", { subagentRuns });
    assert.equal(received(f, workflow.plan.id).length, plannerCount, "self-report reached verification");
    assert.equal(received(f, executor).length, executorCount + Math.min(rejection, 3));
    assert.equal(await readFile(file, "utf8"), "created by the executor\n");
  }
  assert.equal((await f.live()).status, "needs_input");
});

test("T04/T08 a planner completion before the executor result cannot finish work or request a push", async t => {
  const f = await fixture(t, { contract: 11, mode: "undecided" });
  const accepted = await f.engine.startDevelopment(f.id, {
    scope: "최종 검증 전 완료 방지", mode: "single", location: "separate",
    workerChoice: choice, reviewChoice: null, branchDefault: null, placement: "wait", requestId: "early-complete",
  });
  assert.equal(accepted.ok, true, accepted.detail);
  await answerMain(f, "plan", "plan");
  assert.deepEqual(f.created.map(row => row.role), ["execute"]);
  await f.say("", "complete", {
    summary: "완료", verdict: { path: "docs/verdict.md", judgement: "완료", condition: "교차 모델" },
  });
  const state = await f.live();
  assert.notEqual(state.status, "completed", "finished before receiving an executor result");
  assert.equal(state.pushApprovalPending, false);
  assert.deepEqual(state.pushTargets, []);
  assert.equal(state.pending?.role, "execute");
});

test("T04/T08 only final planner evidence can qualify a committed result for push approval", async t => {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  const repo = path.join(await realpath(f.dir), "tree");
  const remote = path.join(f.dir, "bare.git");
  await mkdir(repo);
  const runGit = args => git(repo, args);
  const commit = message => runGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", message]);
  await runGit(["init", "-q", "-b", "main"]);
  await commit("base");
  const base = (await runGit(["rev-parse", "HEAD"])).trim();
  await runGit(["init", "--bare", "-q", remote]);
  await runGit(["remote", "add", "origin", remote]);
  (await f.live()).cwd = repo;
  f.agents.get("A").cwd = repo;
  const started = await f.engine.startDevelopment(f.id, {
    scope: "result.txt 작성·검증", mode: "single", location: "separate", workerChoice: choice,
    branchDefault: null, reviewChoice: null, placement: "wait", requestId: "final-proof",
  });
  assert.equal(started.ok, true, started.detail);
  await answerMain(f, "plan", "plan");
  await writeFile(path.join(repo, "result.txt"), "verified\n");
  await writeFile(path.join(repo, "verdict.md"), "검증 결과 완료");
  await runGit(["add", "result.txt", "verdict.md"]);
  await commit("implementation result");
  const head = (await runGit(["rev-parse", "HEAD"])).trim();
  const log = path.join(f.dir, "check.log");
  const output = await runGit(["show", "HEAD:result.txt"]);
  assert.equal(output.trim(), "verified");
  await writeFile(log, output);
  const target = { repository: repo, remote: "origin", branch: "main", commit: head };
  const verification = [{ command: "git show HEAD:result.txt", cwd: repo, commit: head, exitCode: 0, logPath: log, criterion: "결과 본문 확인" }];
  const verdict = { path: "verdict.md", judgement: "완료", condition: "교차 모델" };
  await answerMain(f, "execute", "result", { verification, pushTargets: [target], verdict });
  const w = await f.live();
  assert.equal(w.phase, "review");
  assert.deepEqual(w.verification, [], "executor evidence qualified as the planner's own final review");
  assert.equal(w.pushApprovalPending, false);

  const key = "final-plan-verification";
  const text = "푸시 승인을 기다립니다.\n" + block("input", { verification, pushTargets: [target], verdict });
  const receipt = w.pending.id;
  f.agents.get("A").status = "idle";
  f.histories.set("A", { text, key, failed: null, messageIds: [receipt] });
  await f.engine.ended("A", key, text, null, "", false, "", false, [receipt]);
  await f.settle();
  const final = await f.live();
  assert.deepEqual(final.verification.map(item => [item.state, item.commit]), [["matched", head]]);
  assert.deepEqual(final.pushTargets, [target]);
  assert.equal(final.pushApprovalPending, true);
  assert.equal((await runGit(["rev-list", "--count", base + "..HEAD"])).trim(), "1");
  assert.equal((await runGit(["ls-remote", "origin", "refs/heads/main"])).trim(), "");
});
