import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parallelBrowser } from "./parallel-browser.mjs";

const previous = "6c9f15a38e49597f5883dc71d034e6e15dcda602";
const read = file => JSON.parse(readFileSync(file, "utf8"));

// The CLI gate delays only the old updater's direct verification call. The candidate
// setup subprocess and rollback use the actual CLI and their normal registration checks.
export const cliGate = (paseo, pid, waiting, fail, once) => `#!/usr/bin/env python3
import os, pathlib, subprocess, sys, time
binary = ${JSON.stringify(paseo)}
args = sys.argv[1:]
pid_file = pathlib.Path(${JSON.stringify(pid)})
failed = pathlib.Path(${JSON.stringify(once)})
if args[:4] == ['plugin','ls','role-workflow','--json'] and pid_file.exists() and str(os.getppid()) == pid_file.read_text() and not failed.exists():
    result = subprocess.run([binary, *args], capture_output=True, check=True)
    pathlib.Path(${JSON.stringify(waiting)}).write_bytes(result.stdout)
    until = time.monotonic() + 100
    while not pathlib.Path(${JSON.stringify(fail)}).exists() and time.monotonic() < until:
        time.sleep(.05)
    failed.touch()
    print('[]')  # The actual plugin was observed, then verification receives a failed response.
    sys.exit(0)
os.execv(binary, [binary, *args])
`;

// Interrupt a real read or a not-yet-executed worktree add at the cut we want to observe.
export const gitGate = (git, workflowDir, cut, waiting, fail) => `#!/usr/bin/env python3
import json, os, pathlib, sys, time
binary = ${JSON.stringify(git)}
args = sys.argv[1:]
waiting = pathlib.Path(${JSON.stringify(waiting)})
states = pathlib.Path(${JSON.stringify(workflowDir)}) / 'parallel-v3'
cut = ${JSON.stringify(cut)}
should_wait = False
if not waiting.exists():
    if cut == 'reservation' and '--show-toplevel' in args:
        for file in states.glob('*.json'):
            p = json.loads(file.read_text())['parent']['parallel']
            should_wait = should_wait or bool(p.get('approval') and not p.get('execution'))
    if cut == 'partial' and 'worktree' in args and 'add' in args and any(arg.endswith('-b-B') for arg in args):
        should_wait = True
if should_wait:
    try:
        waiting.touch(exist_ok=False)
    except FileExistsError:
        pass
    else:
        until = time.monotonic() + 100
        while not pathlib.Path(${JSON.stringify(fail)}).exists() and time.monotonic() < until:
            time.sleep(.05)
        sys.exit(1)
os.execv(binary, [binary, *args])
`;

export async function parallelRollout({
  cut, root, home, work, control, modelLog, pluginDir, paseo, publicConfig,
  run, env, cli, rpc, detached, restart, waitFor, runAgent, assert, gitPath,
}) {
  assert(cut === "reservation" || cut === "partial","unknown rollout cut");
  const code = resolve(pluginDir,"../..");
  const origin = join(root,"rollout-origin.git"), operating = join(root,"rollout-operating");
  const stateDir = join(home,"role-workflow"), dataDir = join(root,"configured-update-state");
  const stateFile = join(dataDir,"auto-update","state.json");
  const pid = join(root,"rollout.pid"), waiting = join(root,"verification-waiting");
  const fail = join(root,"fail-verification"), once = join(root,"verification-failed");
  const cutReached = join(root,"git-cut-reached");
  const app = join(root,"Fixture.app"), bin = join(app,"Contents","Resources","bin");
  const git = async (...args) => {
    const result = await run("git",args);
    assert(result.code===0,result.stderr);
    return result.stdout.trim();
  };
  const candidate = await git("-C",code,"rev-parse","HEAD");
  assert(candidate!==previous,"commit the candidate before testing the official updater");
  await git("-C",code,"merge-base","--is-ancestor",previous,candidate);
  await git("clone","--bare",code,origin);
  await git("-C",origin,"update-ref","refs/heads/main",previous);
  await git("clone","--branch","main",origin,operating);
  await symlink(join(code,"node_modules"),join(operating,"node_modules"));
  await mkdir(bin,{recursive:true});
  writeFileSync(join(app,"Contents","Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.18.2</string></dict></plist>');
  writeFileSync(join(bin,"paseo"),cliGate(paseo,pid,waiting,fail,once),{mode:0o700});
  writeFileSync(join(bin,"git"),gitGate(gitPath,stateDir,cut,cutReached,fail),{mode:0o700});
  writeFileSync(publicConfig,JSON.stringify({...read(publicConfig),app,dataDir,logsDir:join(root,"updater-logs")}));
  // Avoid dependency installation inside either checkout, using this checkout's locked dependencies.
  const airport = join(home,"airport");
  await mkdir(airport,{recursive:true});
  const {createHash} = await import("node:crypto");
  writeFileSync(join(airport,"install.json"),JSON.stringify({
    dependenciesLock:createHash("sha256").update(readFileSync(join(code,"package-lock.json"))).digest("hex"),
  }));
  assert((await cli("plugin","remove","role-workflow")).code===0,"could not remove development registration in test home");
  const install = await cli("plugin","install",join(operating,"plugin","role-workflow"));
  assert(install.code===0,install.stderr||install.stdout);
  await restart(bin);
  await git("-C",origin,"update-ref","refs/heads/main",candidate);
  const runUpdater = async log => {
    const child = detached("python3",[join(operating,"scripts","auto-update.py")],{
      env:{...env,HOME:join(root,"user-home")},log,
    });
    writeFileSync(pid,String(child.pid));
    return child;
  };
  await mkdir(join(root,"user-home"),{recursive:true});
  const firstUpdate = await runUpdater(join(root,"official-updater-first.log"));
  let browser, page, inflight;
  try {
    await waitFor("old updater verification gate after candidate reload",()=>existsSync(waiting),90000);
    assert(read(waiting)[0].status==="running","candidate was not actually registered");
    assert(await git("-C",operating,"rev-parse","HEAD")===candidate,"candidate checkout not active");
    assert(read(stateFile).result==="applying","candidate was outside the old updater applying round");
    const repository = join(root,"rollout-work");
    await git("clone",work,repository);
    const requiredBaseCommit = await git("-C",repository,"rev-parse","HEAD");
    const acceptGate = join(root,"rollout-accept-a");
    const ids = ["A","B","C"];
    writeFileSync(join(repository,"kept.txt"),"user work");
    writeFileSync(control,JSON.stringify({mode:"role",scenario:"rollout-"+cut,acceptGate,
      parallelClicks:{status:"plan",summary:"공식 롤백 시험",next:"갈래별 실행",requiredBaseCommit,
        branches:ids.map(id=>({id,title:id,files:[id+".ts"],dependsOn:[],difficulty:"보통"})),
        recommendedBranches:3,requiredChecks:[{id:"diff",command:"git diff --check"}]},
    }));
    const planner = await runAgent("격리 자동 업데이트 수락 시험","claude",repository);
    browser = await parallelBrowser(pluginDir,rpc);
    page = await browser.page(planner,1280);
    await page.getByRole("button",{name:"병렬개발",exact:true}).click();
    const view = async () => (await rpc("workflow.status",{})).workflows.find(row=>row.planAgentId===planner);
    const flow = await waitFor("rollout held plan",async()=>{const row=await view();return row?.heldApproval&&row;});
    const file = join(stateDir,"parallel-v3",flow.id+".json");
    const runtime = () => read(file);
    const model = (await rpc("workflow.models",{provider:"claude"})).models.find(row=>row.isDefault);
    const firstBranch = page.getByTestId("parallel-branch-A");
    await firstBranch.getByRole("button",{name:"Claude Code",exact:true}).click();
    await firstBranch.getByRole("button",{name:model.label,exact:true}).click();
    await page.getByRole("button",{name:"첫 갈래 담당으로 모두 채우기"}).click();
    await page.getByRole("button",{name:"검증 안 함",exact:true}).click();
    const receipts = () => readFileSync(modelLog,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
      .filter(row=>row.kind==="parallel-first"&&row.version===flow.parallel.planVersion);
    inflight = page.getByRole("button",{name:"병렬 구현 시작",exact:true}).click();
    await waitFor("persisted rollout cut",()=>existsSync(cutReached),25000);
    const before = runtime();
    assert(before.parent.parallel.updateReceipt?.targetCommit===candidate,"family was not bound to the old updater round");
    if (cut==="reservation") assert(!before.parent.parallel.execution && before.children.length===0 && receipts().length===0,
      "reservation cut already executed");
    else {
      await waitFor("first child actually received A",()=>receipts().length===1&&receipts()[0].branch==="A");
      assert(before.children.length===1,"partial cut had unexpected children");
    }
    const oldIds = before.children.map(row=>row.id);
    const counts = receipts().length;
    writeFileSync(fail,"fail real registration check");
    await waitFor("official reset and rollback result",()=>firstUpdate.exitCode!==null,110000);
    assert(firstUpdate.exitCode===1,"first updater should report failed verification");
    const outcome = read(stateFile);
    assert(outcome.rollback==="succeeded"&&outcome.afterCommit===previous,"official rollback failed: "+JSON.stringify(outcome));
    assert(await git("-C",operating,"rev-parse","HEAD")===previous,"old checkout was not restored");
    const registered = await cli("plugin","ls","role-workflow","--json");
    assert(registered.code===0&&JSON.parse(registered.stdout)[0].status==="running","old plugin registration not healthy");
    const logs = readFileSync(join(outcome.logDirectory,"events.jsonl"),"utf8");
    assert(logs.includes('"rollback": "succeeded"'),"rollback report missing from updater log");
    writeFileSync(acceptGate,"allow late old hook");
    await runAgent("독립 작업의 저장 확인","claude",work);
    await restart(bin);
    assert(receipts().length===counts,"a queued branch was delivered during rollback or on the previous plugin");
    assert(JSON.stringify(runtime().children.map(row=>row.id))===JSON.stringify(oldIds),"old plugin changed child IDs");
    const projected = read(join(stateDir,"state.json"));
    assert(!projected.parallelRuntime?.[flow.id] && !existsSync(join(stateDir,"parallel",flow.id+".json")),
      "previous-format family could dispatch on reload");
    assert(await git("-C",repository,"rev-parse","HEAD")===requiredBaseCommit&&readFileSync(join(repository,"kept.txt"),"utf8")==="user work",
      "rollback changed the work files or head");
    for (const child of before.children) {
      assert(await git("-C",child.worktree.path,"rev-parse","HEAD")===child.worktree.base,"old rollback changed child worktree");
    }
    const next = await runUpdater(join(root,"official-updater-second.log"));
    await waitFor("candidate re-upgrade",()=>next.exitCode!==null,110000);
    assert(next.exitCode===0&&read(stateFile).result==="updated","candidate was not reinstalled");
    const recovered = await waitFor("saved recovery wait",async()=> (await view())?.parallel?.rollbackRecovery,30000);
    assert(recovered&&receipts().length===counts,"candidate sent before explicit recovery");
    await page.getByRole("button",{name:"복구 확인",exact:true}).click();
    const after = await waitFor("only unsent branches resume",()=>receipts().length>=3&&receipts(),60000);
    assert(after.map(row=>row.branch).sort().join("")==="ABC","lost or duplicated deliveries: "+JSON.stringify(after));
    appendFileSync(join(root,"parallel-rollout-evidence.jsonl"),JSON.stringify({cut,previous,candidate,oldIds,counts,after})+"\n");
  } finally {
    writeFileSync(fail,"clean up any pending test gate");
    await inflight?.catch(()=>{});
    await page?.close();
    await browser?.close();
    writeFileSync(control,JSON.stringify({mode:"text",text:"2"}));
  }
}
