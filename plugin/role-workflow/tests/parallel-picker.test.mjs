import test from "node:test";
import assert from "node:assert/strict";
import { fixture, choice } from "./brainstorm-fixture.mjs";
import { realpath } from "node:fs/promises";

const requiredBaseCommit = "a".repeat(40);
const plan = ids => ({
  requiredBaseCommit,
  branches: ids.map(id => ({id, title:id, files:[id + ".ts"], dependsOn:[], difficulty:"보통"})),
  requiredChecks:[{id:"unit",command:"npm test"}],
  recommendedBranches:ids.length,
});
async function held(t) {
  const probe = {
    identity: async cwd => ({root:await realpath(cwd), head:requiredBaseCommit, common:cwd + "/.git", branch:"main"}),
    hasCommit: async () => true,
    isAncestor: async () => true,
  };
  const f = await fixture(t,{contract:8,mode:"undecided",probe});
  await f.say("병렬개발","plan",plan(["A","B","C"]));
  const w = await f.live();
  const input = {id:f.id,holdId:w.heldApproval.id,requiredBaseCommit,planVersion:w.parallel.planVersion,count:3,common:false,
    selections:Object.fromEntries(["A","B","C"].map(id=>[id,choice]))};
  return {f,w,input};
}

test("AT-04 save three assignments without dispatching an executor", async t => {
  const {f,w,input} = await held(t);
  assert.equal((await f.engine.selectParallel({...input,common:true})).ok,true);
  assert.deepEqual(w.parallel.selections,input.selections);
  assert.deepEqual(w.parallel.commonChoice,choice);
  assert.equal((await f.engine.selectExecutor(f.id,{...choice,holdId:w.heldApproval.id})).ok,false);
  assert.deepEqual(f.created,[]);
});

test("AT-05 identify the invalid, missing or write-restricted branch", async t => {
  const {f,w,input} = await held(t);
  for (const b of [null,{...choice,model:"unknown"}]) {
    const selections = {...input.selections};
    if (b) selections.B = b; else delete selections.B;
    const response = await f.engine.selectParallel({...input,selections});
    assert.equal(response.ok,false);
    assert.match(response.detail,/B/);
  }
  await f.engine.configure({...await f.engine.settings(),executorMode:"workspace-write"});
  const response = await f.engine.selectParallel(input);
  assert.equal(response.ok,false);
  assert.match(response.detail,/쓰기 제한/);
  assert.deepEqual(w.parallel.selections,{});
  assert.deepEqual(f.created,[]);
});

test("AT-19a resizing invalidates assignments and binds the card and reviewer to the new version", async t => {
  const {f,w,input} = await held(t);
  assert.equal((await f.engine.selectParallel(input)).ok,true);
  assert.equal((await f.engine.selectParallel({...input,count:2})).ok,true);
  assert.equal(w.heldApproval,null);
  assert.match(f.sent.at(-1).prompt,/2개/);
  await f.say("","plan",plan(["A","B"]));
  assert.notEqual(w.parallel.planVersion,input.planVersion);
  assert.deepEqual(w.parallel.selections,{});
  assert.equal((await f.engine.selectParallel(input)).ok,false);
  const view = (await f.engine.list()).workflows.find(row=>row.id===f.id);
  f.port.reviewerModes = async () => ({enabled:true,modes:["auto"]});
  assert.equal((await f.engine.selectPlanReview(f.id,{...choice,enabled:true,holdId:w.heldApproval.id})).ok,false);
  assert.equal((await f.engine.selectParallel({...input,holdId:w.heldApproval.id,planVersion:view.parallel.planVersion,
    candidate:view.parallel.displayCandidate,count:2,selections:{A:choice,B:choice},start:true,review:{...choice,enabled:true}})).ok,true);
  assert.match(f.sent.at(-1).prompt,new RegExp("planVersion: "+view.parallel.planVersion));
  assert.deepEqual(f.created.map(c=>c.role),["reviewer"]);
});
