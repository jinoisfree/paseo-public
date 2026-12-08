import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRepoProbe } from "../server/git.ts";
import { fixture, choice, block } from "./brainstorm-fixture.mjs";

async function running(t, dependent = false, beforeStart) {
  const f = await fixture(t, { contract: 8, mode: "undecided", probe: createRepoProbe() });
  const repository = path.join(f.dir, "repository");
  await mkdir(repository);
  const git = (cwd, args, env = {}) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "Fixture"]);
  git(repository, ["config", "user.email", "fixture@example.invalid"]);
  git(repository, ["commit", "--allow-empty", "-m", "base"]);
  (await f.live()).cwd = repository;
  f.agents.get("A").cwd = repository;
  const branches = ["A", "B", "C"].map((id) => ({
    id,
    title: id,
    files: [id + ".txt"],
    dependsOn: dependent && id === "B" ? ["A"] : [],
    difficulty: "보통",
  }));
  await f.say("병렬개발", "plan", {
    requiredBaseCommit: git(repository, ["rev-parse", "HEAD"]),
    branches,
    recommendedBranches: 3,
    requiredChecks: [{ id: "unit", command: "npm test" }],
  });
  const parent = await f.live(),
    version = parent.parallel.planVersion;
  const start = {
    id: f.id,
    holdId: parent.heldApproval.id,
    requiredBaseCommit: parent.parallel.plan.requiredBaseCommit,
    candidate: parent.parallel.displayCandidate,
    planVersion: version,
    count: 3,
    selections: Object.fromEntries(branches.map((b) => [b.id, choice])),
    common: true,
    start: true,
    review: { enabled: false },
  };
  await beforeStart?.({f,parent,git,start});
  const started = await f.engine.selectParallel(start);
  assert.equal(started.ok, true, started.detail);
  const children = async () =>
    Object.fromEntries(
      (await f.engine.db()).workflows.filter((w) => w.parentId === parent.id).map((w) => [w.branchId, w]),
    );
  let seq = 0;
  async function finish(agent, status, extra = {}) {
    const w = (await f.engine.db()).workflows.find((w) => w.plan?.id === agent || w.execute?.id === agent || w.reviewer?.id === agent);
    const key = "response-" + ++seq,
      text = block(status, extra),
      receipt = w.pending?.id;
    f.agents.get(agent).status = "idle";
    f.histories.set(agent, { text, key, failed: null, messageIds: receipt ? [receipt] : [] });
    await f.engine.ended(agent, key, text, null, "", false, "", false, receipt ? [receipt] : []);
    await f.settle();
  }
  return { f, parent, version, start, children, finish, git };
}

for (const move of ["HEAD", "branch"]) {
  test("V-01 rejects outdated approval after moving " + move, async t => {
    const {f,start,children} = await running(t,false,async ({f,parent,git,start}) => {
      const shown = start.candidate;
      if (move === "HEAD") git(parent.cwd,["commit","--allow-empty","-m","advanced"]);
      else git(parent.cwd,["switch","-c","replacement"]);
      const before = git(parent.cwd,["worktree","list","--porcelain"]);
      f.port.reviewerModes = async () => ({enabled:true,modes:["auto"]});
      for (const candidate of [shown,undefined]) {
        const result = await f.engine.selectParallel({...start,candidate,review:{enabled:true,...choice}});
        assert.equal(result.ok,false);
        assert.match(result.detail,/갱신된/);
        assert.equal(parent.parallel.approval,undefined);
        assert.equal(parent.parallel.execution,undefined);
        assert.equal(parent.pending,null);
        assert.equal(parent.reviewer,null);
        assert.deepEqual(f.created,[]);
        assert.deepEqual(f.sent,[]);
        assert.equal(git(parent.cwd,["worktree","list","--porcelain"]),before);
      }
      const current = parent.parallel.displayCandidate;
      assert.equal(current.head,git(parent.cwd,["rev-parse","HEAD"]));
      assert.equal(current.branch,git(parent.cwd,["branch","--show-current"]));
      assert.equal(current.head===shown.head,move==="branch");
      start.candidate = current;
    });
    assert.equal((await f.engine.selectParallel(start)).ok,true);
    assert.equal((await f.engine.selectParallel({...start,candidate:undefined})).ok,false);
    assert.equal((await f.engine.selectParallel({...start,candidate:{...start.candidate,branch:"different"}})).ok,false);
    assert.equal(Object.keys(await children()).length,3);
    assert.equal(new Set(f.sent.map(row=>row.id)).size,3);
    assert.equal(f.sent.length,3);
  });
}

test("AT3 legacy and mismatched bases cannot start, a follow-up preserves B and starts once in C", async t => {
  const f = await fixture(t,{contract:8,mode:"undecided",probe:createRepoProbe()});
  const b = path.join(f.dir,"B"), c = path.join(f.dir,"C");
  const git = (cwd,...args) => execFileSync("git",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  await mkdir(b);
  git(b,"init","-b","main");
  git(b,"config","user.name","Fixture");
  git(b,"config","user.email","fixture@example.invalid");
  git(b,"commit","--allow-empty","-m","base B");
  const initial = git(b,"rev-parse","HEAD");
  git(b,"worktree","add","-b","next",c);
  git(c,"commit","--allow-empty","-m","required C");
  const required = git(c,"rev-parse","HEAD");
  (await f.live()).cwd=b;
  f.agents.get("A").cwd=b;
  const create = f.port.create;
  f.port.create = async (w,role,member) => {
    const workspace = await create(w,role,member);
    f.agents.get(member.id).cwd=w.cwd;
    return workspace;
  };
  await mkdir(path.join(b,"docs"),{recursive:true});
  await writeFile(path.join(b,"docs","handoff.md"),"base_commit "+required);
  await writeFile(path.join(b,"owner.txt"),"preserve");
  const plan = {handoff:"docs/handoff.md",
    branches:["A","B"].map(id=>({id,title:id,files:[id+".ts"],dependsOn:[],difficulty:"보통"})),
    recommendedBranches:2,requiredChecks:[{id:"diff",command:"git diff --check"}]};
  await f.say("병렬개발","plan",plan);
  const parent = await f.live();
  const request = (action,extra={}) => f.engine.recoverParallel({id:parent.id,holdId:parent.heldApproval.id,action,...extra});
  assert.equal((await request("basis")).ok,false);
  assert.equal(parent.parallel.basisIssue,"missing");
  assert.equal(parent.parallel.approval,undefined);
  assert.equal(f.sent.length,0);
  await f.say("","plan",{...plan,requiredBaseCommit:required});
  const start = w => f.engine.selectParallel({id:w.id,holdId:w.heldApproval.id,planVersion:w.parallel.planVersion,
    requiredBaseCommit:required,candidate:w.parallel.displayCandidate,count:2,selections:{A:choice,B:choice},common:true,start:true,review:{enabled:false}});
  assert.equal((await start(parent)).ok,false);
  const candidates = await request("candidates");
  const suitable = candidates.candidates.find(row=>row.includes);
  assert.equal(suitable.head,required);
  assert.equal((await request("follow",{folder:suitable.root,head:initial})).ok,false);
  const follow = {folder:suitable.root,head:suitable.head};
  const [left,right] = await Promise.all([request("follow",follow),request("follow",follow)]);
  assert.equal(left.ok,true,left.detail);
  assert.equal(left.agentId,right.agentId);
  assert.equal(f.sent.filter(row=>row.id==="A").length,0);
  assert.equal(f.sent.filter(row=>row.id===left.agentId).length,1);
  const next = (await f.engine.db()).workflows.find(row=>row.plan?.id===left.agentId);
  f.agents.get(left.agentId).status="idle";
  await f.engine.ended(left.agentId,"new-hold",block("plan",{...plan,requiredBaseCommit:required}),null);
  const started = await start(next);
  assert.equal(started.ok,true,started.detail);
  for (const child of (await f.engine.db()).workflows.filter(row=>row.parentId===next.id)) {
    assert.equal(git(child.worktree.path,"rev-parse","HEAD"),required);
    git(child.worktree.path,"merge-base","--is-ancestor",required,"HEAD");
  }
  assert.equal(git(b,"rev-parse","HEAD"),initial);
  assert.equal(await readFile(path.join(b,"owner.txt"),"utf8"),"preserve");
  assert.equal(parent.parallel.execution,undefined);
});

test("AT4 a lost first-send response is recovered from the same child history without resending", async t => {
  const {f,parent,children} = await running(t,false,async ({f})=>{
    const send = f.port.send;
    f.port.send = async (...args) => {
      await send(...args);
      if (args[1].includes('갈래: {"id":"A"')) throw new Error("connection lost after receipt");
    };
  });
  const {A} = await children();
  assert.equal(A.pending.stage,"sending");
  const received = f.histories.get(A.execute.id);
  f.histories.delete(A.execute.id);
  const lookup = () => f.engine.recoverParallel({id:parent.id,holdId:parent.heldApproval.id,action:"confirm",branchId:"A"});
  assert.equal((await lookup()).ok,false);
  f.histories.set(A.execute.id,received);
  assert.equal((await lookup()).ok,true);
  assert.equal(A.pending.stage,"sent");
  assert.equal(f.sent.filter(row=>row.id===A.execute.id).length,1);
});

test("AT4 an already registered worktree reconnects to its reserved child and first delivery", async t => {
  const {f,parent,children,git} = await running(t,false,async ({f})=>{
    const verify = f.engine.checkParallelCheckout.bind(f.engine);
    let interrupted = false;
    f.engine.checkParallelCheckout = async (...args) => {
      if (!interrupted && args[1].branch.endsWith("-b-A")) {
        interrupted = true;
        throw new Error("interrupted after worktree registration");
      }
      await verify(...args);
    };
  });
  const state = parent.parallel.execution.branches.A;
  const expected = state.launch;
  assert.equal(state.childId,null);
  assert.equal(git(expected.path,["rev-parse","HEAD"]),state.base);
  await f.restart();
  const response = await f.engine.recoverParallel({id:parent.id,holdId:parent.heldApproval.id,action:"confirm",branchId:"A"});
  assert.equal(response.ok,true,response.detail);
  const {A} = await children();
  assert.equal(A.id,expected.childId);
  assert.equal(A.execute.id,expected.agentId);
  assert.deepEqual(f.sent.filter(row=>row.id===A.execute.id).map(row=>row.messageId),[expected.deliveryId]);
});

test("AT3 a branch that changes HEAD after its agent connects receives no first instruction", async t => {
  const {f,children} = await running(t,false,async ({f,git})=>{
    const create = f.port.create;
    f.port.create = async (w,role,member) => {
      const space = await create(w,role,member);
      if (w.branchId==="A") git(w.worktree.path,["commit","--allow-empty","-m","wrong head"]);
      return space;
    };
  });
  const {A,B} = await children();
  assert.equal(A.status,"error");
  assert.match(A.detail,/HEAD/);
  assert.equal(f.sent.filter(row=>row.id===A.execute.id).length,0);
  assert.equal(f.sent.filter(row=>row.id===B.execute.id).length,1);
});

for (const cut of ["queued review", "review received", "recording received", "passed saved"]) {
  test("AT2-R review reservation recovers at " + cut, async t => {
    let diskCut;
    const {f,parent,children,finish} = await running(t,false,async ({f,start})=>{
      f.port.reviewerModes = async () => ({enabled:true,modes:["auto"]});
      start.review = {enabled:true,...choice};
      if (cut === "queued review") {
        const advance = f.engine.advance.bind(f.engine);
        f.engine.advance = async w => {
          if (w.pending?.role === "reviewer" && w.pending.stage === "queued") return;
          await advance(w);
        };
      }
      if (cut === "review received" || cut === "recording received") {
        const send = f.port.send;
        f.port.send = async (...args) => {
          const target = cut === "review received" ? "첫 계획을 읽기 전용으로 검증하세요" : "계획 검증 결과를";
          if (!diskCut && args[1].includes(target))
            diskCut = await readFile(path.join(f.dir,"parallel-v2",f.id+".json"));
          await send(...args);
        };
      }
    });
    const reopen = async () => {
      if (diskCut) await writeFile(path.join(f.dir,"parallel-v2",f.id+".json"),diskCut);
      await f.restart();
      await f.engine.tick();
    };
    if (cut === "queued review" || cut === "review received") await reopen();
    const current = await f.live();
    const reviewer = current.reviewer.id;
    assert.equal(f.sent.filter(row=>row.id===reviewer).length,1);
    await finish(reviewer,"result",{planReview:{verdict:"APPROVED",planHash:parent.parallel.planVersion,findings:[]}});
    if (cut === "recording received") await reopen();
    assert.equal(Object.keys(await children()).length,0);
    if (cut === "passed saved") {
      f.engine.startParallel = async () => {
        diskCut = await readFile(path.join(f.dir,"parallel-v2",f.id+".json"));
        return {ok:false,detail:"실행 생성 전 중단"};
      };
    }
    await finish("A","note");
    if (cut === "passed saved") {
      assert.equal(Object.keys(await children()).length,0);
      await reopen();
    }
    assert.equal(Object.keys(await children()).length,3);
    assert.equal(f.sent.filter(row=>row.id===reviewer).length,1);
    assert.equal(f.sent.filter(row=>row.id==="A"&&row.prompt.includes("계획 검증 결과를")).length,1);
  });
}

test("AT-06/07/09/10/19b parallel delivery, restart, ordered review and revision", async (t) => {
  const { f, version, start, children, finish } = await running(t);
  const initial = await children();
  assert.equal(f.created.length, 3);
  for (const [id, c] of Object.entries(initial)) {
    assert.equal(c.plan, null);
    assert.equal(c.worktree.tab, true);
    assert.equal(c.execute.workspaceId, "ws");
    assert.equal(c.pending.stage, "sent");
    assert.equal(c.execute.env.GIT_COMMITTER_NAME, "role-workflow " + id);
    const prompt = f.sent.find((s) => s.id === c.execute.id).prompt;
    assert.ok(
      prompt.includes(version) &&
        prompt.includes(c.worktree.path) &&
        prompt.includes("impl-report-" + id + ".md"),
    );
    assert.ok(prompt.includes('"id":"' + id + '"'));
  }
  await f.restart();
  await f.engine.tick();
  assert.equal(f.sent.length, 3);
  assert.equal((await f.engine.selectParallel(start)).ok, true);
  assert.equal(f.created.length, 3);
  const { A, B, C } = await children();
  await Promise.all([finish(B.execute.id, "result"), finish(A.execute.id, "result")]);
  let p = await f.live();
  assert.equal(p.parallel.execution.reviewing, "B");
  assert.deepEqual(p.parallel.execution.reviewQueue, ["A"]);
  assert.match(f.sent.at(-1).prompt, /impl-report-B.md/);
  await finish(p.plan.id, "plan", { branch: "B", next: "B 수정" });
  assert.equal(B.status, "active");
  assert.equal(p.parallel.execution.reviewing, "A");
  assert.equal(f.sent.filter((s) => s.id === B.execute.id).length, 2);
  await finish(p.plan.id, "complete", { branch: "A" });
  await finish(B.execute.id, "result");
  await finish(p.plan.id, "complete", { branch: "B" });
  await finish(C.execute.id, "result");
  await finish(p.plan.id, "complete", { branch: "C" });
  assert.equal(p.status, "active");
  assert.match(f.sent.at(-1).prompt, /병렬 통합 worktree/);
  assert.match(p.worktree.branch, /-int$/);
});

test("AT-11 dependency starts once at the accepted commit", async (t) => {
  const { f, parent, children, finish, git } = await running(t, true);
  const { A, B } = await children();
  assert.equal(B, undefined);
  assert.equal(parent.parallel.execution.branches.B.status, "queued");
  await writeFile(path.join(A.worktree.path, "A.txt"), "accepted");
  git(A.worktree.path, ["add", "A.txt"]);
  git(A.worktree.path, ["commit", "-m", "A"], A.execute.env);
  const accepted = git(A.worktree.path, ["rev-parse", "HEAD"]);
  await finish(A.execute.id, "result");
  await finish(parent.plan.id, "complete", { branch: "A" });
  const b = (await children()).B;
  assert.equal(b.worktree.base, accepted);
  assert.equal(await readFile(path.join(b.worktree.path, "A.txt"), "utf8"), "accepted");
  await f.engine.tick();
  assert.equal(f.sent.filter((s) => s.id === b.execute.id).length, 1);
});

test("AT-17 quota failure and retry belong only to branch B", async (t) => {
  const { f, parent, children, finish } = await running(t);
  await f.engine.configure({ ...(await f.engine.settings()), autoResumeQuota: true });
  const { A, B, C } = await children(),
    agent = B.execute.id,
    receipt = B.pending.id;
  const failure = "You've hit your usage limit";
  f.agents.get(agent).status = "error";
  f.histories.set(agent, {
    key: "quota",
    text: "",
    failed: failure,
    messageIds: [receipt],
    turnId: "quota",
    messageTurns: { [receipt]: "quota" },
  });
  await f.engine.tick();
  assert.equal(B.status, "paused");
  assert.equal(B.quotaPause.role, "execute");
  assert.equal(A.quotaPause, null);
  assert.equal(C.quotaPause, null);
  await finish(A.execute.id, "result");
  assert.equal(parent.parallel.execution.reviewing, "A");
  B.quotaPause.nextCheckAt = Date.now() - 1;
  f.port.quotaAvailable = async () => true;
  await f.engine.tick();
  await f.engine.tick();
  assert.equal(f.sent.filter((s) => s.id === agent).length, 2);
  assert.equal(f.sent.filter((s) => s.id === A.execute.id).length, 1);
  assert.equal(f.sent.filter((s) => s.id === C.execute.id).length, 1);
});

test("AT-08 a rejected complete preserves the branch for an authorized integration merge and reacceptance", async (t) => {
  const { f, parent, children, finish, git } = await running(t);
  const { A, B } = await children();
  const run = parent.parallel.execution;
  const commit = (branch) =>
    git(branch.worktree.path, ["commit", "--allow-empty", "-m", "branch work"], branch.execute.env);
  commit(A);
  await finish(A.execute.id, "result");
  await finish(parent.plan.id, "complete", { branch: "A" });
  const first = run.branches.A.acceptedSha;
  // Only the fixture supplies an integration ref. Creating it is outside TASK-04.
  const integration = "role-workflow/" + parent.number + "-" + parent.id.slice(0, 8) + "-int";
  const tree = git(parent.cwd, ["rev-parse", "HEAD^{tree}"]);
  const inherited = git(parent.cwd, ["commit-tree", tree, "-p", A.worktree.base, "-m", "integration"]);
  git(parent.cwd, ["branch", integration, inherited]);
  await finish(parent.plan.id, "plan", { branch: "A", next: "A 수정" });
  commit(A);
  git(A.worktree.path, ["merge", "--no-ff", "-m", "integration merge", inherited], A.execute.env);
  await finish(A.execute.id, "result");
  assert.match(f.sent.at(-1).prompt, /출처 미확인/);
  await finish(parent.plan.id, "complete", { branch: "A" });
  assert.equal(parent.status, "needs_input");
  assert.equal(run.branches.A.status, "review");
  await finish(parent.plan.id, "plan", { branch: "A", mergeFrom: ["int"], next: "통합 SHA 확인" });
  assert.deepEqual(run.branches.A.allowedInherit, [inherited]);
  await finish(A.execute.id, "result");
  await finish(parent.plan.id, "complete", { branch: "A" });
  assert.deepEqual(run.branches.A.acceptedHistory, [first]);
  const accepted = run.branches.A.acceptedSha;
  assert.equal(accepted, git(A.worktree.path, ["rev-parse", "HEAD"]));
  await finish(B.execute.id, "result");
  await finish(parent.plan.id, "plan", { branch: "B", mergeFrom: ["A"], next: "선행 SHA 병합" });
  assert.deepEqual(run.branches.B.allowedInherit, [accepted]);
  git(B.worktree.path, ["merge", "--no-ff", "-m", "approved A", accepted], B.execute.env);
  await finish(B.execute.id, "result");
  await finish(parent.plan.id, "complete", { branch: "B" });
  assert.equal(run.branches.B.status, "accepted");
});

for (const scenario of ["갈래 누락","다른 브랜치","실패 기록","필수 검사 누락","로그 없는 추가 실패","로그 없음","더러운 트리","보완 중","정상"]) {
  test("AT-12 통합 승인 " + scenario, async t => {
    const {f,parent,children,finish,git}=await running(t);
    const run=parent.parallel.execution;
    for (const child of Object.values(await children())) {
      git(child.worktree.path,["commit","--allow-empty","-m",child.branchId],child.execute.env);
      await finish(child.execute.id,"result");
      await finish(parent.plan.id,"complete",{branch:child.branchId});
    }
    const tree=parent.worktree.path;
    for (const [id,b] of Object.entries(run.branches)) {
      if (id==="C" && scenario==="갈래 누락") continue;
      git(tree,["merge","--no-ff","-m","merge "+id,b.acceptedSha]);
    }
    const commit=git(tree,["rev-parse","HEAD"]);
    const logPath=path.join(f.dir,"check.log");
    await writeFile(logPath,"pass");
    const verdict={path:logPath,judgement:"완료",condition:"교차 모델"};
    const target={repository:parent.cwd,remote:"origin",branch:scenario==="다른 브랜치"?"side":"main",commit};
    const row={command:"npm test",cwd:tree,commit,exitCode:0,logPath};
    if(scenario==="더러운 트리") await writeFile(path.join(tree,"dirty"),"changed");
    if(scenario==="실패 기록") row.exitCode=1;
    if(scenario==="로그 없음") row.logPath+=".missing";
    if(scenario==="보완 중") await finish(parent.plan.id,"plan",{branch:"A",next:"수정"});
    const verification=[row];
    if(scenario==="필수 검사 누락") parent.parallel.plan.requiredChecks.push({id:"extra",command:"check extra"});
    if(scenario==="로그 없는 추가 실패") verification.push({...row,command:"extra",exitCode:1,logPath:logPath+".missing"});
    const response={pushTargets:[target],verification,verdict};
    await finish(parent.plan.id,"complete",response);
    if(scenario==="정상"){
      assert.equal(parent.status,"completed", JSON.stringify([parent.verdictIssue,parent.verification,parent.pushTargets,parent.detail]));
      assert.ok(run.approvedTarget);
      assert.equal(parent.pushTargets.length,1);
    } else {
      assert.equal(parent.completeRepairs,1);
      await finish(parent.plan.id,"complete",response);
      assert.equal(parent.status,"needs_input");
      assert.equal(run.approvedTarget,undefined);
      await assert.rejects(f.engine.prepareManagedPush(parent.id));
      assert.equal(parent.managedPush,null);
    }
  });
}

test("AT-15 parent lists executors, worktrees and their review queue without independent child rows",async t=>{
  const {f,parent,children,finish}=await running(t);
  const {A,B}=await children();
  await finish(B.execute.id,"result");
  await finish(A.execute.id,"result");
  const {workflows}=await f.engine.list();
  assert.equal(workflows.length,1);
  const row=workflows.find(w=>w.id===parent.id);
  assert.deepEqual(row.branches.map(b=>b.id),["A","B","C"]);
  assert.deepEqual(row.branches.map(b=>b.reviewPosition),[1,0,null]);
  assert.equal(row.branches[0].executor,A.execute.config.provider);
  assert.equal(row.branches[1].worktree,B.worktree.path);
});
