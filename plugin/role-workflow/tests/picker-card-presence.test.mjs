import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerCardPresence, createWaitCardPresence } from '../server/timeline-cards.ts';
import { withBudget } from '../server/call-budget.ts';
import { parseDecision } from '../shared/decision.ts';
import { decisionHash } from '../shared/plan-approval.ts';
import { fixture,block,flush } from './brainstorm-fixture.mjs';
const text=block(),hash=decisionHash(parseDecision(text)),id='role-workflow-executor-picker:task:1';
const card={item:{type:'plugin',id,kind:'executor-picker',data:{workflowId:'task'}}};
const plan={item:{type:'assistant_message',text}};
const noise=()=>({item:{type:'assistant_message',text:'ordinary'}});
function api(pages){let reads=0;return {api:{agents:{ref:()=>({timeline:{refetch:async options=>{const p=pages[reads++]??pages.at(-1);return typeof p==='function'?p(options):p;}}})}},get reads(){return reads;}};}
const page=(entries,hasOlder=false)=>({entries,hasOlder,startCursor:hasOlder?{id:'cursor'}:null});

test('AC-23: presence crosses 200-entry boundary and stops at the matching plan, not old cards',async()=>{
 const a=api([page(Array.from({length:200},noise),true),page([plan,card],true)]);assert.equal(await pickerCardPresence(a.api,'A',id,hash),'present');assert.equal(a.reads,2);
 const b=api([page([card,plan,...Array.from({length:10},noise)])]);assert.equal(await pickerCardPresence(b.api,'A',id,hash),'absent','a matching id before this hold boundary is ignored');
 const c=api([page([{...card,item:{...card.item,id:id+'old'}},plan])]);assert.equal(await pickerCardPresence(c.api,'A',id,hash),'absent');
});
for(const kind of ['error','reset','limit','cursor'])test(`AC-23: ${kind} is unknown, never guessed absent`,async()=>{
 const pages=kind==='error'?[()=>{throw Error('offline');}]:kind==='reset'?[{...page([card]),reset:true}]:kind==='cursor'?[{...page([],true),startCursor:null}]:[page(Array.from({length:200},noise),true)];
 const a=api(pages);assert.equal(await pickerCardPresence(a.api,'A',id,hash),'unknown');if(kind==='limit')assert.equal(a.reads,25);
});
test('AC-23: actual query timeout keeps the underlying request alive and returns unknown on completion',async()=>{
 let finish;const a=api([()=>new Promise(resolve=>{finish=resolve;})]);const request=pickerCardPresence(a.api,'A',id,hash,5);
 await assert.rejects(withBudget('test',10,request),/시간 초과/);finish(page([plan]));assert.equal(await request,'unknown');
});
test('AC-23: failed post retries; crash after post before persisted marker rechecks without append',async t=>{
 const f=await fixture(t);let calls=0,appends=0,available=false;const posted=new Set();
 f.port.ensurePickerCard=async(a,w,h)=>{calls++;if(!available)throw Error('offline');if(!posted.has(h.id)){posted.add(h.id);appends++;}return true;};
 await f.say('','plan');assert.equal((await f.state()).pickerPostedFor,0);available=true;await f.engine.tick();await f.settle();assert.equal(appends,1);
 const snapshot=f.writes.find(db=>db.workflows[0]?.heldApproval?.id===1&&db.workflows[0].pickerPostedFor===0);await f.restart(snapshot);await f.engine.tick();await f.settle();assert.equal(appends,1);assert.equal((await f.state()).pickerPostedFor,1);
});
test('AC-23: concurrent saves and a timed-out waiter share one request until actual completion',async t=>{
 const f=await fixture(t);await f.say('','plan');const w=await f.live();w.pickerPostedFor=0;let finish,calls=0;
 f.port.ensurePickerCard=()=>{calls++;return new Promise(resolve=>{finish=resolve;});};
 const first=f.engine.ensurePickerCard(f.id,1);await flush();await assert.rejects(withBudget('picker',5,first),/시간 초과/);
 await f.engine.save();const second=f.engine.ensurePickerCard(f.id,1);assert.equal(second,first);assert.equal(calls,1);finish(true);await Promise.all([first,second]);assert.equal((await f.state()).pickerPostedFor,1);
});
test('AC-23: completion of an old hold cannot overwrite the new hold marker',async t=>{
 const f=await fixture(t);await f.say('','plan');const w=await f.live();w.pickerPostedFor=0;let finish;
 f.port.ensurePickerCard=(a,id,hold)=>hold.id===1?new Promise(resolve=>{finish=resolve;}):Promise.resolve(true);
 const old=f.engine.ensurePickerCard(f.id,1);await flush();
 // Deliver the replacement while the old request remains unresolved; don't await a drain of that request.
 f.agents.get('A').status='idle';await f.engine.ended('A','replacement',block('plan',{summary:'new'}),null,'goal');
 await f.engine.ensurePickerCard(f.id,2);finish(true);await old;assert.equal((await f.state()).heldApproval.id,2);assert.equal((await f.state()).pickerPostedFor,2);
});

// REQ-69E0-16 AC-04-T2: wait cards (follow-up wait, push approval) settle absence only at the end of the history.
const PER_PAGE = 200;
const waitKinds = {
  'follow-up-wait': {
    id: `role-workflow-follow-up:task:1:scope:${'b'.repeat(64)}`,
    // The planner reported the same plan again after the card: the same plan fingerprint as the card's wait.
    response: () => ({ item: { type: 'assistant_message', text: block('plan', { followUpReview: { documents: [], scope: 'outside' } }) } }),
  },
  'push-approval': {
    id: `role-workflow-push-approval:task:${'c'.repeat(64)}`,
    // The same targets reported again: the same pushReviewKey as the card.
    response: () => ({ item: { type: 'assistant_message', text: `푸시 승인을 기다립니다.\n${block('input', { pushTargets: [{ repository: '/r', remote: 'origin', branch: 'main', commit: 'a'.repeat(40) }] })}` } }),
  },
};
/** A timeline of `count` pages, newest first; `at` puts the card on that page. Requests are recorded by cursor. */
function history(count, { cardId, at = -1, fill = noise, fail = null } = {}) {
  const requests = [];
  const pages = Array.from({ length: count }, (_, index) => {
    const entries = Array.from({ length: PER_PAGE }, () => fill(index));
    if (index === at) entries[PER_PAGE - 1] = { item: { type: 'plugin', id: cardId, kind: 'push-approval', data: {} } };
    return { entries, hasOlder: index < count - 1, startCursor: index < count - 1 ? { page: index } : null };
  });
  const api = { agents: { ref: () => ({ timeline: { refetch: async options => {
    requests.push(options.cursor ? options.cursor.page + 1 : 0);
    if (fail) { const failure = fail(requests.length); if (failure) return failure(); }
    return pages[options.cursor ? options.cursor.page + 1 : 0];
  } } }) } };
  return { api, requests };
}
for (const [kind, { id: cardId, response }] of Object.entries(waitKinds)) {
  const posting = () => { const posts = []; return { posts, post: async () => { posts.push(cardId); } }; };
  test(`REQ-16.AC-04-T2 (가) [${kind}] a 30-page history continues where it stopped, then settles absent at the end`, async () => {
    const presence = createWaitCardPresence(), h = history(30), { posts, post } = posting();
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'unknown');
    assert.equal(posts.length, 0);
    assert.deepEqual(h.requests, Array.from({ length: 25 }, (_, i) => i));
    h.requests.length = 0;
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'posted');
    assert.deepEqual(h.requests, [25, 26, 27, 28, 29], 'the second attempt starts at the 26th page');
    assert.equal(posts.length, 1);
    h.requests.length = 0;
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'present');
    assert.equal(h.requests.length, 0);
    assert.equal(posts.length, 1);
  });
  test(`REQ-16.AC-04-T2 (나) [${kind}] a card older than 25 pages is found by the next attempt`, async () => {
    const presence = createWaitCardPresence(), h = history(30, { cardId, at: 25 }), { posts, post } = posting();
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'unknown');
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'present');
    assert.equal(posts.length, 0);
  });
  test(`REQ-16.AC-04-T2 (다) [${kind}] later reports of the same wait are not a boundary`, async () => {
    const presence = createWaitCardPresence(), { posts, post } = posting();
    const h = history(3, { cardId, at: 2, fill: index => index < 2 ? response() : noise() });
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'present');
    assert.equal(posts.length, 0);
    assert.deepEqual(h.requests, [0, 1, 2]);
  });
  test(`REQ-16.AC-04-T2 (라) [${kind}] a short history without the card settles absent and posts once`, async () => {
    const presence = createWaitCardPresence(), h = history(2), { posts, post } = posting();
    assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'posted');
    assert.equal(posts.length, 1);
  });
  for (const failure of ['error', 'reset'])
    test(`REQ-16.AC-04-T2 (마) [${kind}] a read ${failure} is unknown and the next attempt reads from the newest page`, async () => {
      const presence = createWaitCardPresence(), { posts, post } = posting();
      let broken = false;
      const h = history(30, { fail: () => broken ? (failure === 'error' ? () => { throw new Error('offline'); } : () => ({ entries: [], hasOlder: true, startCursor: { page: 0 }, reset: true })) : null });
      assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'unknown');
      broken = true;
      h.requests.length = 0;
      assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'unknown');
      assert.deepEqual(h.requests, [25], 'the remembered position was used once');
      assert.equal(posts.length, 0);
      broken = false;
      h.requests.length = 0;
      assert.equal(await presence.ensure(h.api, 'A', cardId, post), 'unknown');
      assert.equal(h.requests[0], 0, 'the position was forgotten: reading starts at the newest page');
      assert.equal(posts.length, 0);
    });
  test(`REQ-16.AC-04-T2 (바) [${kind}] a new instance (restart) finds the card already in the timeline`, async () => {
    const h = history(2, { cardId, at: 1 }), { posts, post } = posting();
    assert.equal(await createWaitCardPresence().ensure(h.api, 'A', cardId, post), 'present');
    assert.equal(posts.length, 0);
  });
  test(`REQ-16.AC-04-T2 (사) [${kind}] two concurrent calls for one id share one read and one post`, async () => {
    const presence = createWaitCardPresence(), h = history(2);
    const posts = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const post = async () => { await gate; posts.push(cardId); };
    const first = presence.ensure(h.api, 'A', cardId, post), second = presence.ensure(h.api, 'A', cardId, post);
    assert.equal(first, second);
    release();
    assert.deepEqual(await Promise.all([first, second]), ['posted', 'posted']);
    assert.deepEqual(h.requests, [0, 1]);
    assert.equal(posts.length, 1);
  });
}
