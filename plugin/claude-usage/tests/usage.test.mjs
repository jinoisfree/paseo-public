import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClaudeUsage } from "../server/usage.ts";

const token = "fixture-claude-oauth-A";
const accountKey = "a".repeat(64);
const nextToken = "fixture-claude-oauth-B";
const runVariable = "PASEO_AIRPORT_CLAUDE_RUN_ID";
const usageUrl = "https://api.anthropic.com/api/oauth/usage";
const response = () => Response.json({
  five_hour: { utilization: 23, resets_at: "2026-12-02T20:00:00Z" },
  seven_day: { utilization: 61, resets_at: "2026-12-06T10:00:00+00:00" },
});

async function fixture(t, dependencies = {}) {
  const home = await mkdtemp(join(tmpdir(), "airport-claude-usage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const script = join(home, "airport/modules/claude-launcher/launcher.py");
  const python = "/usr/bin/python3";
  await mkdir(join(home, "airport/modules/claude-launcher"), { recursive: true });
  await writeFile(script, "");
  await writeFile(join(home, "airport/modules/claude_usage_runtime.py"), "");
  await writeFile(join(home, "config.json"), JSON.stringify({
    agents: { providers: { claude: { command: [python, script] } } },
  }));
  const launch = { command: python, args: [script], env: { PASEO_HOME: home } };
  const { source, launchEnv } = createClaudeUsage({
    home, read: async () => ({ status: "ready", accountKey, token, expires: null }), fetchApi: async () => response(),
    ...dependencies,
  });
  const global = { kind: "global", launch };
  const session = (env = {}) => ({ kind: "session", provider: "claude", launch, env: { ...launch.env, ...env } });
  async function get(scope = global) {
    const rows = await source.discover(scope);
    assert.equal(rows.length, 1);
    return source.fetch(rows[0].input);
  }
  return { home, source, launchEnv, launch, global, session, get };
}

test("T1 skips other providers, ordinary Claude, foreign endpoints, and other Paseo homes", async (t) => {
  const f = await fixture(t, { read: async () => assert.fail("unsupported scope never selects credentials") });
  const launch = { command: "/bin/false", args: [], env: {} };
  for (const scope of [
    { ...f.session(), provider: "codex" }, { ...f.global, launch }, { ...f.session(), launch },
    f.session({ ANTHROPIC_BASE_URL: "https://example.invalid" }),
    f.session({ CLAUDE_CODE_USE_BEDROCK: "true" }), f.session({ PASEO_HOME: "/different-home" }),
  ]) assert.deepEqual(await f.source.discover(scope), []);
});

test("T2 forwards the effective launch's home spelling and distinguishes omission from an empty override", async (t) => {
  const seen = [];
  const f = await fixture(t, { read: async (_python, _helper, env, runId) => {
    seen.push({ env, runId });
    return { status: "missing" };
  } });
  const home = join(f.home, "account");
  const alias = join(home, ".paseo");
  await mkdir(home);
  await symlink(f.home, alias, "dir");
  await f.source.discover({ ...f.global, launch: { ...f.launch, env: { HOME: home } } });
  const runId = randomUUID();
  await f.source.discover(f.session({
    HOME: home, PASEO_HOME: alias, CLAUDE_CONFIG_DIR: join(alias, "claude-home"),
    CLAUDE_SECURESTORAGE_CONFIG_DIR: "", [runVariable]: runId,
  }));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].runId, null);
  assert.equal(seen[0].env.HOME, home);
  assert.equal(seen[0].env.PASEO_HOME, undefined);
  assert.equal(seen[0].env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(seen[0].env.CLAUDE_SECURESTORAGE_CONFIG_DIR, undefined);
  assert.equal(seen[1].runId, runId);
  assert.equal(seen[1].env.PASEO_HOME, alias);
  assert.equal(seen[1].env.CLAUDE_CONFIG_DIR, join(alias, "claude-home"));
  assert.equal(seen[1].env.CLAUDE_SECURESTORAGE_CONFIG_DIR, "");
});

test("T7 a host scope without a launch (Paseo 0.21+) uses the verified configured launcher", async (t) => {
  const seen = [];
  const f = await fixture(t, { read: async (python, _helper, env, runId) => {
    seen.push({ python, env, runId });
    return { status: "ready", accountKey, token, expires: null };
  } });
  await writeFile(join(f.home, "config.json"), JSON.stringify({
    agents: { providers: { claude: {
      command: [f.launch.command, f.launch.args[0]], env: { CLAUDE_CONFIG_DIR: join(f.home, "claude-home") },
    } } },
  }));
  const [account] = await f.source.discover({ kind: "global" });
  assert.equal(account.key, accountKey);
  assert.equal(seen[0].python, f.launch.command);
  assert.equal(seen[0].runId, null);
  assert.equal(seen[0].env.CLAUDE_CONFIG_DIR, join(f.home, "claude-home"));
  assert.equal((await f.source.fetch(account.input)).status, "available");
  assert.deepEqual(await f.source.discover({ kind: "session", provider: "claude", env: {} }), []);
});

test("T7 a host scope without a launch stays empty for foreign endpoints, other homes, or other launchers", async (t) => {
  const f = await fixture(t, { read: async () => assert.fail("unsupported configuration never selects credentials") });
  const write = (claude) => writeFile(join(f.home, "config.json"), JSON.stringify({ agents: { providers: { claude } } }));
  const command = [f.launch.command, f.launch.args[0]];
  for (const claude of [
    { command, env: { ANTHROPIC_BASE_URL: "https://example.invalid" } },
    { command, env: { PASEO_HOME: "/different-home" } },
    { command, enabled: false },
    { command: [f.launch.command, join(f.home, "other.py")] },
  ]) {
    await write(claude);
    assert.deepEqual(await f.source.discover({ kind: "global" }), []);
  }
});

test("T1/T4 changed selection between discovery and fetch and older sessions send zero requests", async (t) => {
  let selectedToken = token;
  let readCount = 0;
  const f = await fixture(t, {
    read: async () => { readCount++; return { status: "ready", accountKey, token: selectedToken, expires: null }; },
    fetchApi: async () => assert.fail("unverified or changed account must not fetch"),
  });
  const env = await f.launchEnv({ PASEO_HOME: f.home });
  assert.match(env[runVariable], /^[0-9a-f-]{36}$/);
  const [account] = await f.source.discover(f.session(env));
  selectedToken = nextToken;
  assert.match((await f.source.fetch(account.input)).problem.detail, /계정을 확인/);
  assert.match((await f.get(f.session())).problem.detail, /계정을 확인/);
  assert.equal(readCount, 2);
});

test("T1 invalidates retained report inputs when the configured launcher or environment changes", async (t) => {
  let requests = 0;
  const f = await fixture(t, { fetchApi: async () => { requests++; return response(); } });
  const [account] = await f.source.discover(f.global);
  await writeFile(join(f.home, "config.json"), JSON.stringify({
    agents: { providers: { claude: {
      command: [f.launch.command, f.launch.args[0]],
      env: { PASEO_CLAUDE_KEYCHAIN_ACCOUNT: "fixture-different-account" },
    } } },
  }));
  assert.match((await f.source.fetch(account.input)).problem.detail, /계정을 확인/);
  assert.equal(requests, 0);
});

test("T3 matching global/session credentials share one account key and one concurrent request", async (t) => {
  let requests = 0;
  let reads = 0;
  let signalVerified;
  const bothVerified = new Promise((done) => { signalVerified = done; });
  const f = await fixture(t, {
    read: async () => {
      if (++reads === 4) signalVerified();
      return { status: "ready", accountKey, token, expires: null };
    },
    fetchApi: async (url, init) => {
      assert.equal(url, usageUrl);
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + token);
      requests++;
      await bothVerified;
      await new Promise((done) => setImmediate(done));
      return response();
    },
  });
  const [global] = await f.source.discover(f.global);
  const [session] = await f.source.discover(f.session({ [runVariable]: randomUUID() }));
  assert.equal(global.key, session.key);
  assert.notDeepEqual(global.input, session.input);
  const reports = await Promise.all([f.source.fetch(global.input), f.source.fetch(session.input)]);
  for (const report of reports) {
    assert.equal(report.status, "available");
    assert.deepEqual(report.windows.map(({ id, usedPct }) => [id, usedPct]), [["five_hour", 23], ["weekly", 61]]);
  }
  assert.equal(requests, 1);
  assert.ok(!JSON.stringify([global, session, reports]).includes(token));
});

test("T4 no login, denial, and expiry have distinct usage problems without a vendor request", async (t) => {
  const time = Date.parse("2026-12-02T10:00:00Z");
  let selection = { status: "missing" };
  const f = await fixture(t, {
    read: async () => selection, now: () => time,
    fetchApi: async () => assert.fail("missing, denied, and expired credentials must not fetch"),
  });
  assert.match((await f.get()).problem.detail, /로그인/);
  selection = { status: "denied" };
  assert.match((await f.get()).problem.detail, /접근할 수 없습니다/);
  selection = { status: "ready", accountKey, token, expires: time };
  assert.deepEqual(await f.get(), { status: "unavailable", problem: {
    kind: "expired", expiresAt: "2026-12-02T10:00:00.000Z", refreshedBy: "claude",
  } });
});

test("T4 HTTP 401/403 keep separate rejection codes and never expose the upstream body", async (t) => {
  let status = 401;
  const f = await fixture(t, { fetchApi: async () => new Response(token, { status }) });
  assert.deepEqual((await f.get()).problem, { kind: "rejected", status: 401, refreshedBy: "claude" });
  status = 403;
  assert.deepEqual((await f.get()).problem, { kind: "rejected", status: 403, refreshedBy: "claude" });
});

for (const retryAfter of ["60", "Wed, 02 Dec 2026 10:01:00 GMT", null]) {
  test("T5 Retry-After " + retryAfter + " suppresses calls up to the 60s boundary", async (t) => {
    const start = Date.parse("2026-12-02T10:00:00Z");
    let time = start;
    let requests = 0;
    const headers = retryAfter === null ? {} : { "retry-after": retryAfter };
    const f = await fixture(t, { now: () => time, fetchApi: async () =>
      ++requests === 1 ? new Response(null, { status: 429, headers }) : response() });
    assert.match((await f.get()).error, /2026-12-02T10:01:00.000Z/);
    time += 59_000;
    assert.equal((await f.get()).status, "error");
    assert.equal(requests, 1);
    time += 1000;
    assert.equal((await f.get()).status, "available");
    assert.equal(requests, 2);
  });
}

test("T6 rejected redirects never reach a different origin and reports contain no account/token", async (t) => {
  let foreignRequests = 0;
  const foreign = createServer((_req, res) => { foreignRequests++; res.end(); }).listen(0, "127.0.0.1");
  await once(foreign, "listening");
  t.after(() => new Promise((done) => foreign.close(done)));
  const upstream = createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${foreign.address().port}/` });
    res.end();
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((done) => upstream.close(done)));
  const f = await fixture(t, { fetchApi: (url, init) => {
    assert.equal(url, usageUrl);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + token);
    return fetch(`http://127.0.0.1:${upstream.address().port}/`, init);
  } });
  const marker = "fixture-account-never-serialized";
  const rows = await f.source.discover(f.session({ [runVariable]: randomUUID(), PASEO_CLAUDE_KEYCHAIN_ACCOUNT: marker }));
  const report = await f.source.fetch(rows[0].input);
  assert.equal(report.status, "error");
  assert.equal(foreignRequests, 0);
  for (const secret of [marker, token]) assert.ok(!JSON.stringify([rows, report]).includes(secret));
});
