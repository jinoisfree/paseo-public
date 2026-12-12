import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createRepoProbe } from "../server/git.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";

// Engine flow for delegation evidence (handoff delegation-evidence-exit, T-E2~T-E8). Provider observations are injected.
const worker = { provider: "claude", model: "builder", thinking: "high" };
const SCOPE_NOTE = "변경 범위만 대조(바이트 대조 생략)";
const ONE_COMMIT = "승인한 시작 커밋에서 자식 변경을 한 번 커밋한 깨끗한 변경본이 필요합니다.";
function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}
/** A started current-conversation delegation whose children wrote and committed their files once. */
async function started(t, ids, { riskLevel = "medium", scope = [] } = {}) {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n!B.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  const base = git(f, "rev-parse", "HEAD");
  const branches = ids.map(id => ({ id, files: [id + ".txt"], title: id, dependsOn: [], difficulty: "보통" }));
  const runs = branches.map(b => ({ branch: b.id, provider: worker.provider, model: worker.model,
    effort: worker.thinking, files: b.files }));
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === worker.model);
  f.port.observeDelegatedChildren = async () => ({ kind: "observed", children: runs.map(run => ({ ...run,
    childId: "child-" + run.branch, attestation: scope.includes(run.branch) ? "scope" : "bytes" })) });
  const selection = { scope: "fixture change", workerChoice: worker, location: "current",
    mode: ids.length === 1 ? "single" : "parallel", branchDefault: ids.length === 1 ? null : worker,
    reviewChoice: null, placement: "wait", requestId: "start-1" };
  assert.equal(await f.engine.currentDelegationSupport(f.id), true);
  const reply = await f.engine.startDevelopment(f.id, selection);
  assert.equal(reply.ok, true, reply.detail);
  await answerMain(f, "plan", "plan", { riskLevel, branches });
  assert.equal((await f.live()).phase, "execute", (await f.live()).detail);
  for (const b of branches) await writeFile(path.join(f.dir, b.files[0]), b.id);
  git(f, "add", "--", ...branches.map(b => b.files[0]));
  git(f, "commit", "-qm", "Implement");
  return { f, runs, base, implementation: git(f, "rev-parse", "HEAD") };
}
async function documentCommit(f, name, message = "Record " + name) {
  const folder = (await f.live()).subagents.evidence.documentFolder;
  await mkdir(path.join(f.dir, folder), { recursive: true });
  await writeFile(path.join(f.dir, folder, name), name + "\n");
  git(f, "add", "-f", "--", path.join(folder, name));
  git(f, "commit", "-qm", message);
  return path.join(folder, name);
}
/** Submits the planner's final self review for the current HEAD. */
async function finalReview(f, status = "input") {
  const commit = git(f, "rev-parse", "HEAD");
  const logPath = "final-check.log";
  await writeFile(path.join(f.dir, logPath), git(f, "show", "HEAD:A.txt") + "\n");
  await writeFile(path.join(f.dir, "verdict.md"), "자체 점검");
  await answerMain(f, "plan", status, {
    next: "/push 또는 푸시 대상 확인에서 승인하세요.",
    checks: ["git show HEAD:A.txt 성공"],
    pushTargets: [{ repository: f.dir, branch: "main", remote: "origin", commit }],
    verdict: { path: "verdict.md", judgement: "완료", condition: "자체 점검" },
    verification: [{ command: "git show HEAD:A.txt", cwd: f.dir, commit, exitCode: 0, logPath, criterion: "A" }],
  });
  return { commit, w: await f.live() };
}
function keyPaths(value, prefix = "", out = new Set()) {
  if (Array.isArray(value)) for (const item of value) keyPaths(item, prefix + "[]", out);
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      out.add(prefix + "." + key);
      keyPaths(item, prefix + "." + key, out);
    }
  return out;
}

test("T-E2 a scope-attested branch is accepted, named in the detail and final review, and reaches push approval without new keys", async t => {
  const keys = {};
  for (const scope of [[], ["B"]]) {
    const { f, runs } = await started(t, ["A", "B"], { scope });
    await answerMain(f, "plan", "result", { subagentRuns: runs });
    const w = await f.live();
    assert.equal(w.phase, "review", w.detail + " " + w.subagents.issue);
    assert.equal(w.delegatedExecution.phase, "verifying");
    const review = f.sent.at(-1).prompt;
    if (scope.length) {
      assert.ok(w.detail.includes("갈래 B: " + SCOPE_NOTE), w.detail);
      assert.ok(!w.detail.includes("갈래 A: " + SCOPE_NOTE), w.detail);
      assert.ok(review.includes("갈래 B: " + SCOPE_NOTE), review);
      assert.match(review, /판정 문서에[^\n]*변경 범위만 대조/);
    } else {
      assert.ok(!w.detail.includes(SCOPE_NOTE));
      assert.ok(!review.includes(SCOPE_NOTE));
    }
    const result = keyPaths(await f.state());
    const { commit, w: approved } = await finalReview(f);
    assert.equal(approved.pushApprovalPending, true, approved.artifactNotice + " " + approved.detail);
    assert.equal(approved.pushTargets[0].commit, commit);
    keys[scope.length ? "scope" : "bytes"] = { result, approved: keyPaths(await f.state()) };
  }
  assert.deepEqual([...keys.scope.result].sort(), [...keys.bytes.result].sort());
  assert.deepEqual([...keys.scope.approved].sort(), [...keys.bytes.approved].sort());
});

test("T-E3 a scope-attested high-risk self review stays partial without push targets", async t => {
  const { f, runs } = await started(t, ["A", "B"], { riskLevel: "high", scope: ["A", "B"] });
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  assert.equal((await f.live()).phase, "review", (await f.live()).detail);
  const { w } = await finalReview(f);
  assert.equal(w.verdict.judgement, "부분 완료");
  assert.match(w.verdictIssue, /독립 최종 검증/);
  assert.deepEqual(w.pushTargets, []);
  assert.equal(w.pushApprovalPending, false);
});

for (const stage of ["files", "assignment", "completion", "ownership", "opaque"]) test("T-E4 an unrepairable " + stage + " failure stops at once without a repair", async t => {
  const { f, runs } = await started(t, ["A", "B"]);
  const reason = "자식 기록과 작업 폴더의 최종 내용이 다릅니다.";
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason, stage, branch: "B", file: "B.txt" });
  const sends = f.sent.length;
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  const w = await f.live();
  assert.equal(f.sent.length, sends, "a repair request reached the director");
  assert.equal(w.pending, null);
  assert.equal(w.delegatedExecution.phase, "blocked");
  assert.equal(w.status, "needs_input");
  assert.match(w.detail, /되돌려도 바뀌지 않는 사유/);
  assert.ok(w.detail.includes("갈래 B"), w.detail);
  assert.ok(w.detail.includes("B.txt"), w.detail);
  assert.ok(w.detail.includes(reason), w.detail);
  assert.ok(w.subagents.issue.includes(reason));
  assert.ok(!w.detail.includes(f.dir));
  assert.ok(w.delegatedExecution.assignments.every(a => !a.childId));
});

for (const stage of ["session", "unknown", undefined, "report"]) test("T-E5 a repairable " + (stage ?? "unstaged") + " failure returns three times before it stops", async t => {
  const { f, runs } = await started(t, ["A", "B"]);
  const observed = f.port.observeDelegatedChildren;
  f.port.observeDelegatedChildren = stage === "report"
    ? async query => {
      const record = await observed(query);
      record.children[0].files = record.children[1].files;
      return record;
    }
    : async () => ({ kind: "unavailable", reason: "제공자 세션을 확인할 수 없습니다.", ...(stage ? { stage } : {}) });
  for (let attempt = 1; attempt <= 4; attempt++) {
    const sends = f.sent.length;
    await answerMain(f, "plan", "result", { subagentRuns: runs });
    const w = await f.live();
    assert.equal(w.subagents.repairs, attempt);
    if (attempt < 4) {
      assert.equal(f.sent.length, sends + 1);
      assert.equal(w.pending.role, "plan");
      assert.match(f.sent.at(-1).prompt, /다시 실행하지 마세요/);
      assert.equal(w.delegatedExecution.phase, "executing");
    } else {
      assert.equal(f.sent.length, sends);
      assert.equal(w.delegatedExecution.phase, "blocked");
      assert.equal(w.status, "needs_input");
      assert.match(w.detail, /3회 되돌린 뒤에도/);
    }
  }
});

for (const count of [1, 2]) test("T-E6 " + count + " document-only commit(s) after the implementation pass the final review at HEAD", async t => {
  const { f, runs, implementation } = await started(t, ["A", "B"]);
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  assert.equal((await f.live()).delegatedExecution.implementationCommit, implementation);
  for (let i = 0; i < count; i++) await documentCommit(f, i ? "notes-" + i + ".md" : "verdict.md");
  const { commit, w } = await finalReview(f);
  assert.notEqual(commit, implementation);
  assert.equal(w.delegatedExecution.reviewIssue, "", w.delegatedExecution.reviewIssue);
  assert.equal(w.pushApprovalPending, true, w.artifactNotice);
  assert.deepEqual(w.pushTargets.map(target => target.commit), [commit]);
});

for (const shape of ["outside", "merge", "unrelated"]) test("T-E7 a final HEAD with a " + shape + " commit after the implementation fails", async t => {
  const { f, runs } = await started(t, ["A", "B"]);
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  if (shape === "outside") {
    await documentCommit(f, "verdict.md");
    await writeFile(path.join(f.dir, "A.txt"), "A changed after the implementation");
    git(f, "commit", "-qam", "Outside the document folder");
  } else if (shape === "merge") {
    git(f, "checkout", "-qb", "side");
    await documentCommit(f, "side.md");
    git(f, "checkout", "-q", "main");
    await documentCommit(f, "verdict.md");
    git(f, "merge", "-q", "--no-ff", "-m", "Merge documents", "side");
    assert.equal(git(f, "show", "-s", "--format=%P", "HEAD").split(" ").length, 2);
  } else {
    git(f, "checkout", "-q", "--orphan", "unrelated");
    git(f, "commit", "-qm", "Unrelated root");
    await documentCommit(f, "verdict.md");
    git(f, "branch", "-qf", "main", "HEAD");
    git(f, "checkout", "-q", "main");
  }
  const { w } = await finalReview(f);
  assert.ok(w.delegatedExecution.reviewIssue, "the final review passed");
  assert.ok(w.delegatedExecution.reviewIssue.includes(shape === "outside" ? "작업 문서 폴더 안 경로만" : ONE_COMMIT),
    w.delegatedExecution.reviewIssue);
  assert.equal(w.pushApprovalPending, false);
  assert.deepEqual(w.pushTargets, []);
});

test("T-E8 a result submitted with an extra document commit fails the one-commit check", async t => {
  const { f, runs } = await started(t, ["A", "B"]);
  await documentCommit(f, "verdict.md");
  await answerMain(f, "plan", "result", { subagentRuns: runs });
  const w = await f.live();
  assert.equal(w.phase, "execute");
  assert.equal(w.subagents.repairs, 1);
  assert.ok(w.subagents.issue.includes(ONE_COMMIT), w.subagents.issue);
  assert.equal(w.delegatedExecution.implementationCommit, undefined);
});
