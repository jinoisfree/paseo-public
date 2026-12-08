import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  addBranchWorktree,
  branchLocation,
  commitViolation,
  parallelRefs,
  plannerSnapshot,
  plannerViolation,
} from "../server/parallel-git.ts";

async function repo(t) {
  const temp = await mkdtemp(path.join(tmpdir(), "rw-parallel-git-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "repo"),
    docs = path.join(root, "docs", "changes", "feature");
  await mkdir(docs, { recursive: true });
  const run = (cwd, args, env = {}) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  run(root, ["init", "-b", "main"]);
  run(root, ["config", "user.name", "Fixture"]);
  run(root, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(path.join(root, "tracked"), "initial");
  run(root, ["add", "."]);
  run(root, ["commit", "-m", "base"]);
  const base = run(root, ["rev-parse", "HEAD"]);
  const location = (id) => branchLocation(root, 1, "12345678-1234", id);
  const commit = (w, env = w.env) => {
    run(w.path, ["commit", "--allow-empty", "-m", "change"], env);
    return run(w.path, ["rev-parse", "HEAD"]);
  };
  return { root, docs, base, run, location, commit };
}

test("AT-08 a,b,e,f planner content, index and limit", async (t) => {
  const { root, docs, run } = await repo(t);
  const snap = () => plannerSnapshot(root, docs);
  const tracked = path.join(root, "tracked");
  await writeFile(tracked, "dirty");
  const baseline = await snap();
  await writeFile(tracked, "other");
  assert.match(plannerViolation(baseline, await snap()), /tracked/);
  await writeFile(tracked, "dirty");
  await writeFile(path.join(docs, "report.md"), "allowed");
  assert.equal(plannerViolation(baseline, await snap()), null);
  const extra = path.join(root, "extra");
  await writeFile(extra, "new");
  assert.match(plannerViolation(baseline, await snap()), /extra/);
  await assert.rejects(plannerSnapshot(root, docs, 1), /상한/);
  await rm(extra);
  run(root, ["add", "tracked"]);
  assert.match(plannerViolation(baseline, await snap()), /인덱스/);
});

test("AT-08 c,d,g,h,i,j,k commit attribution and acceptance history", async (t) => {
  const { root, base, run, location, commit } = await repo(t);
  const A = location("A"),
    B = location("B");
  for (const branch of [A, B]) await addBranchWorktree(root, branch, base);
  await assert.rejects(addBranchWorktree(root, A, base), /이미/);
  const names = [A.branch, B.branch, "main"];
  const initial = await parallelRefs(root, names);
  const verify = async (branch, allowedInherit = [], accepted = []) => {
    const refs = await parallelRefs(root, names);
    const { [branch.branch]: tip, ...currentRefs } = refs;
    const { [branch.branch]: unused, ...initialRefs } = initial;
    return commitViolation(root, {
      base,
      tip,
      reported: tip,
      email: branch.env.GIT_COMMITTER_EMAIL,
      allowedInherit,
      accepted,
      initialRefs,
      currentRefs,
    });
  };
  const a1 = commit(A);
  commit(B);
  assert.equal(await verify(A), null);
  assert.equal(await verify(B), null);
  run(B.path, ["merge", "--no-ff", "-m", "inherit", a1], B.env);
  assert.match(await verify(B), /귀속 오류/);
  assert.equal(await verify(B, [a1]), null);
  const aNext = commit(A);
  assert.equal(await verify(A, [], [a1]), null);
  commit(B, A.env);
  assert.match(await verify(A, [], [aNext, a1]), /다른 브랜치/);
  assert.match(await verify(B, [a1]), /귀속 오류/);
  commit(A, {});
  assert.match(await verify(A), /출처 미확인/);
  const clean = location("C");
  await addBranchWorktree(root, clean, base);
  run(root, ["commit", "--allow-empty", "-m", "misplaced"], clean.env);
  assert.match(
    await commitViolation(root, {
      base,
      tip: base,
      reported: base,
      email: clean.env.GIT_COMMITTER_EMAIL,
      allowedInherit: [],
      accepted: [],
      initialRefs: { main: base },
      currentRefs: { main: run(root, ["rev-parse", "main"]) },
    }),
    /다른 브랜치/,
  );
});

test("AT-13 only clean merged worktrees are removed after the evidence copy", async t => {
  const {removeBranchWorktree,createRepoProbe}=await import("../server/git.ts");
  const {root,base,run,location,commit}=await repo(t);
  const probe=createRepoProbe();
  for (const id of ["DIRTY","UNMERGED","STASH","CLEAN"]){
    const loc=location(id);
    await addBranchWorktree(root,loc,base);
    if(id==="DIRTY") await writeFile(path.join(loc.path,"untracked"),"keep");
    if(id==="UNMERGED") commit(loc);
    if(id==="STASH"){await writeFile(path.join(loc.path,"tracked"),"keep");run(loc.path,["stash","push"]);}
    let copied=false;
    const remove=()=>removeBranchWorktree(root,loc,base,probe,async()=>{copied=true;});
    if(id==="CLEAN"){await remove();assert.equal(copied,true);assert.equal(run(root,["branch","--list",loc.branch]),"");}
    else {await assert.rejects(remove);assert.equal(copied,false);assert.equal(run(loc.path,["branch","--show-current"]),loc.branch);}
    if(id==="STASH")run(loc.path,["stash","pop"]);
  }
});
