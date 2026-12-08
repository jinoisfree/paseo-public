import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, symlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parallelBrowser } from "./parallel-browser.mjs";

const json = file => JSON.parse(readFileSync(file,"utf8"));

// Insert a barrier only in an isolated copy of the store. The real atomic rename, SDK send,
// provider receipt, and daemon restart remain in the test. The working checkout is unmodified.
async function checkpointPlugin(root, pluginDir, settings) {
  const target = join(root,"checkpoint-workflow");
  await mkdir(target,{recursive:true});
  await cp(pluginDir,target,{recursive:true,filter:source=>basename(source)!=="node_modules"});
  await symlink(resolve(pluginDir,"../../node_modules"),join(target,"node_modules"));
  const file = join(target,"server","store.ts");
  const original = readFileSync(file,"utf8");
  const anchor = "    await rename(temporary, this.file);";
  if (!original.includes(anchor)) throw new Error("atomic store checkpoint anchor changed");
  const barrier = `
    const checkpointPath = ${JSON.stringify(settings)};
    const barrier = async (afterRename: boolean) => {
      const family = value as {parent?: {id?: string; pending?: {role?: string; stage?: string; prompt?: string};
        planReview?: {stage?: string}; parallel?: {approval?: unknown; execution?: unknown}};
        children?: {branchId?: string; pending?: {stage?: string}}[]};
      const w = family.parent;
      if (!w) return;
      const control = JSON.parse(await readFile(checkpointPath, "utf8"));
      if (control.id !== w.id || !w.parallel?.approval) return;
      const pending = w.pending;
      const queued = pending?.role === "reviewer" && pending.stage === "queued";
      const reviewerSent = pending?.role === "reviewer" && pending.stage === "sent";
      const plannerSent = pending?.role === "plan" && pending.stage === "sent" && pending.prompt?.includes("계획 검증 결과를");
      const passed = w.planReview?.stage === "passed";
      const child = family.children?.find(row => row.branchId === "A");
      const requested = control.cut;
      const hit = w.parallel.execution ?
        (afterRename ? requested === "branch-queued" && child?.pending?.stage === "queued" :
          requested === "branch-worktree" && child?.pending?.stage === "queued" ||
          requested === "branch-received" && child?.pending?.stage === "sent") :
        (afterRename ? requested === "queued" && queued || requested === "passed" && passed :
          requested === "reviewer" && reviewerSent || requested === "planner" && plannerSent);
      if (!hit) return;
      try { await writeFile(control.reached, this.file, {flag:"wx"}); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
        throw error;
      }
      for (let elapsed=0; elapsed<120; elapsed++) await new Promise(resolve => setTimeout(resolve,1000));
    };
    await barrier(false);
${anchor}
    await barrier(true);
`;
  writeFileSync(file,original.replace(anchor,barrier));
  return target;
}

export async function parallelReviewRestart({
  root, home, work, pluginDir, control, modelLog, run, cli, rpc, waitFor, runAgent, assert, restart,
}) {
  const checkpoint = join(root,"review-checkpoint.json");
  writeFileSync(checkpoint,"{}");
  const instrumented = await checkpointPlugin(root,pluginDir,checkpoint);
  assert((await cli("plugin","remove","role-workflow")).code===0,"cannot switch to checkpoint plugin");
  const install = await cli("plugin","install",instrumented);
  assert(install.code===0,install.stderr||install.stdout);
  const browser = await parallelBrowser(pluginDir,rpc);
  try {
    for (const cut of ["queued","reviewer","planner","passed","branch-worktree","branch-queued","branch-received"]) {
      const branchCut = cut.startsWith("branch-");
      const repository = join(root,`review-${cut}`);
      const git = async (...args) => {
        const result = await run("git",args);
        assert(result.code===0,result.stderr);
        return result.stdout.trim();
      };
      await git("clone",work,repository);
      const requiredBaseCommit = await git("-C",repository,"rev-parse","HEAD");
      const reached = join(root,`checkpoint-${cut}`);
      const acceptGate = join(root,`release-${cut}`);
      writeFileSync(control,JSON.stringify({mode:"role",scenario:`review-${cut}`,acceptGate,
        parallelClicks:{status:"plan",summary:"검증 복구 시험 "+cut,next:"갈래별 실행",requiredBaseCommit,
          branches:["A","B","C"].map(id=>({id,title:id,files:[id+".ts"],dependsOn:[],difficulty:"보통"})),
          recommendedBranches:3,requiredChecks:[{id:"diff",command:"git diff --check"}]},
      }));
      const planner = await runAgent("검증을 거치는 격리 병렬 작업","claude",repository);
      const page = await browser.page(planner,390);
      try {
        const button = name => page.getByRole("button",{name,exact:true});
        await button("병렬개발").click();
        const flow = await waitFor("review restart held plan",async()=> (await rpc("workflow.status",{})).workflows
          .find(row=>row.planAgentId===planner&&row.heldApproval));
        const file = join(home,"role-workflow","parallel-v2",flow.id+".json");
        const {providers} = await rpc("workflow.review-options",{id:flow.id});
        const reviewer = providers.find(p=>p.provider==="claude"&&!p.reason)?.models.find(m=>!m.reason);
        const model = (await rpc("workflow.models",{provider:"claude"})).models.find(m=>m.isDefault);
        assert((branchCut||reviewer)&&model,"isolated reviewer/executor catalog is incomplete");
        const area = page.getByTestId("parallel-branch-A");
        await area.getByRole("button",{name:"Claude Code",exact:true}).click();
        await area.getByRole("button",{name:model.label,exact:true}).click();
        await button("첫 갈래 담당으로 모두 채우기").click();
        const section = page.getByTestId("plan-review-picker");
        if (branchCut) await section.getByRole("button",{name:"검증 안 함",exact:true}).click();
        else {
          await section.getByRole("button",{name:"검증 받기",exact:true}).click();
          await section.getByRole("button",{name:"Claude Code",exact:true}).click();
          await section.getByRole("button",{name:reviewer.label,exact:true}).click();
        }
        writeFileSync(checkpoint,JSON.stringify({id:flow.id,cut,reached}));
        const rows = () => readFileSync(modelLog,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
        const from = rows().length;
        const currentRows = () => rows().slice(from);
        await button(branchCut?"병렬 구현 시작":"검증 후 자동 시작").click();
        await waitFor("atomic store barrier "+cut,()=>existsSync(reached),25000);
        const before = json(file);
        const branch = before.parent.parallel.execution?.branches.A;
        const stage = branchCut ? before.children.find(row=>row.branchId==="A")?.pending?.stage : before.parent.pending?.stage;
        assert(branchCut ? !!branch?.launch && existsSync(branch.launch.path) : before.children.length===0,
          "durable cut lacks its proper worktree or was already past the reviewed-plan gate");
        assert(stage===(cut==="queued"||cut==="branch-queued"?"queued":
          cut==="passed"||cut==="branch-worktree"?undefined:"sending"),
          "checkpoint had the wrong durable phase: "+stage);
        if (cut==="reviewer" || cut==="planner") {
          const expected = cut==="reviewer" ? "parallel-review" : "parallel-recording";
          await waitFor("provider sees message before ack",()=>currentRows().some(row=>row.kind===expected));
        }
        if (cut==="branch-received") await waitFor("A receives before local ack",()=>currentRows()
          .some(row=>row.kind==="parallel-first"&&row.deliveryId===branch.launch.deliveryId));
        await page.close();
        await restart();
        await waitFor("parent screen reconnects after daemon restart",async()=> (await rpc("workflow.status",{})).workflows
          .some(row=>row.id===flow.id),30000);
        const received = await waitFor("review reservation resumes "+cut,()=>{
          const events = currentRows();
          const first = events.filter(row=>row.kind==="parallel-first"&&row.version===flow.parallel.planVersion);
          return first.length>=3 && {events,first};
        },60000);
        assert(received.first.map(row=>row.branch).sort().join("")==="ABC","wrong number of first deliveries after restart");
        assert(received.events.filter(row=>row.kind==="parallel-review").length===(branchCut?0:1),"wrong review send count");
        assert(received.events.filter(row=>row.kind==="parallel-recording").length===(branchCut?0:1),"wrong plan recording send count");
        if (branchCut) {
          const after = json(file).children.find(row=>row.branchId==="A");
          assert(after.id===branch.launch.childId&&after.execute.id===branch.launch.agentId&&
            received.first.find(row=>row.branch==="A").deliveryId===branch.launch.deliveryId,"recovery replaced reserved branch identity");
        }
        writeFileSync(join(root,`review-cut-${cut}.json`),JSON.stringify({cut,phase:stage??"passed",first:received.first},null,2));
      } finally {
        writeFileSync(acceptGate,"end");
        await page.close();
      }
    }
  } finally {
    await browser.close();
    writeFileSync(control,JSON.stringify({mode:"text",text:"2"}));
  }
}
