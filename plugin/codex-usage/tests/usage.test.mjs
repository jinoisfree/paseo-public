import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import contribute from '../index.server.ts';
import {discover,fetchUsage} from '../server/usage.ts';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'auth.json');
  await writeFile(path, JSON.stringify({ tokens: { access_token: 'fixture-token' } }));
  return { route: { store: 'codex', path } };
}

test('missing or invalid usage numbers leave the window unknown and omit credits', async t => {
  const input = await fixture(t);
  for (const value of [undefined, null, '', ' \t ', false, true, [], '1e400', 'invalid']) {
    const report = await fetchUsage(input, async () => Response.json({
      rate_limit: { primary_window: { used_percent: value, reset_at: value, limit_window_seconds: value } },
      credits: { balance: value },
    }));
    const [window] = report.windows;
    assert.equal(window.id, 'unknown_primary');
    assert.equal(window.usedPct, null);
    assert.equal(window.remainingPct, null);
    assert.equal(window.resetsAt, null);
    assert.deepEqual(report.balances, []);
  }
});

test('out-of-range reset times do not hide valid limits or numeric zeroes', async t => {
  const input = await fixture(t);
  for (const zero of [0, '0']) {
    const report = await fetchUsage(input, async () => Response.json({
      rate_limit: {
        primary_window: { used_percent: zero, reset_at: zero, limit_window_seconds: '18000' },
        secondary_window: { used_percent: 25, reset_at: 1e16, limit_window_seconds: 604800 },
      },
      additional_rate_limits: [{
        limit_name: 'Extra',
        rate_limit: { primary_window: { used_percent: '30.5', reset_at: '-1e16' } },
      }],
      code_review_rate_limit: { primary_window: { used_percent: null, reset_at: '1700000000' } },
      credits: { balance: zero },
    }));
    assert.deepEqual(report.windows.map(w => [w.id, w.usedPct, w.resetsAt]), [
      ['five_hour', 0, '1970-01-01T00:00:00.000Z'],
      ['weekly', 25, null],
      ['limit:Extra:unknown_primary', 30.5, null],
      ['code_review:unknown_primary', null, '2023-11-14T22:13:20.000Z'],
    ]);
    assert.deepEqual(report.balances.map(b => b.remaining), [0]);
  }
});

test('rejected Codex requests return the status without parsing the response', async t => {
  const input = await fixture(t);
  for (const status of [401, 403]) {
    const report = await fetchUsage(input, async () => new Response('denied', { status }));
    assert.deepEqual(report, { status: 'unavailable', problem: { kind: 'rejected', status, refreshedBy: 'codex' } });
  }
});

test('usage contribution and provider CODEX_HOME routing read only the selected credential',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'usage-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const auth=join(dir,'selected');await mkdir(auth);await writeFile(join(auth,'auth.json'),JSON.stringify({tokens:{access_token:'fixture-token',account_id:'fixture-id'}}));
 await writeFile(join(dir,'config.json'),JSON.stringify({agents:{providers:{codex:{env:{CODEX_HOME:auth}}}}}));
 let source;contribute({registerUsageSource:value=>{source=value;}});assert.equal(source.id,'codex-paseo');
 const accounts=await discover({kind:'global'},{home:dir,env:{PASEO_HOME:dir}});assert.equal(accounts.length,1);assert.equal(accounts[0].input.route.path,join(auth,'auth.json'));
 let request;const report=await fetchUsage(accounts[0].input,async(url,options)=>{request={url,options};return {ok:true,status:200,text:async()=>JSON.stringify({rate_limit:{primary_window:{used_percent:30,limit_window_seconds:18000}}})};});
 assert.ok(request.options.headers.Authorization.endsWith('fixture-token'));assert.equal(report.status,'available');assert.ok(report.windows.length);
 assert.ok(!JSON.stringify(report).includes('fixture-token'));
 assert.deepEqual(await discover({kind:'session',provider:'claude',env:{}},{home:dir,env:{PASEO_HOME:dir}}),[]);
});
