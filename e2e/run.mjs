#!/usr/bin/env node
import "../plugin/role-workflow/tests/test-home.mjs";
import { gitTestEnvironment } from "../plugin/role-workflow/tests/git-test-environment.mjs";
// Manual end-to-end check: an isolated Paseo daemon (temporary PASEO_HOME, random port) loads this
// checkout's role-workflow and talks to a fake Claude model, so no real account or quota is used.
// The harness shape follows babo-jeonguk/paseo-usage-auto-resume (MIT).
// usage: node e2e/run.mjs [--paseo <cli>] [--autorec-only] [--parallel-only] [--follow-up [--follow-up-cases <list>]] [--coordination-only] [--coordination-tools] [--coordination-web] [--coordination-deploy] [--contract12-only] [--keep]
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createPaseoApi } from "@getpaseo/client";
import { followUpReview } from "./follow-up.mjs";
import { withOfficialUpdate } from "./official-update.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, "../plugin/role-workflow");
const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const paseo = option("--paseo") ?? "/Applications/Paseo.app/Contents/Resources/bin/paseo";
const keep = argv.includes("--keep");
const followUpOnly = argv.includes("--follow-up");
const coordinationWeb = argv.includes("--coordination-web");

const root = await mkdtemp(join(tmpdir(), "rw-e2e-"));
const home = join(root, "home");
const work = join(root, "work");
const control = join(root, "control.json");
const modelLog = join(root, "models.jsonl");
const daemonLog = join(root, "daemon.out");
await mkdir(home, { recursive: true });
await mkdir(work, { recursive: true });

const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (file, args, options = {}) =>
  new Promise((done) =>
    execFile(file, args, { timeout: 180_000, maxBuffer: 16 << 20, ...options, env: file === "git" ? gitTestEnvironment(options.env ?? baseEnv) : options.env ?? baseEnv }, (error, stdout, stderr) =>
      done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }),
    ),
  );
async function waitFor(what, check, ms = 20_000) {
  const until = Date.now() + ms;
  for (;;) {
    let value;
    try { value = await check(); } catch { value = null; }
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

const [daemonPort, modelPort] = [await freePort(), await freePort()];
const target = `127.0.0.1:${daemonPort}`;
const baseEnv = gitTestEnvironment();
for (const key of Object.keys(baseEnv))
  if (/^(PASEO_|ANTHROPIC_|CLAUDE_)/.test(key)) delete baseEnv[key];
const publicConfig = join(root, "public.config.json");
writeFileSync(publicConfig, JSON.stringify({ phoneNotifications: false, phoneNotificationEndpoint: "https://example.invalid/push" }));
const env = { ...baseEnv, PASEO_HOME: home, PASEO_PUBLIC_CONFIG: publicConfig };
const cli = (...args) => run(paseo, [...args, "--home", home], { env });

writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
await mkdir(join(root, "codex-home"), { recursive: true });
writeFileSync(
  join(root, "codex-home", "config.toml"),
  [
    // A known model family, so Codex offers its shell tool; requests still go to the fake provider.
    'model = "gpt-5.4"',
    'model_provider = "fake"',
    "[model_providers.fake]",
    'name = "fake"',
    `base_url = "http://127.0.0.1:${modelPort}/v1"`,
    'env_key = "FAKE_KEY"',
    'wire_api = "responses"',
    "",
  ].join("\n"),
);
await run("git", ["init", "-q"], { cwd: work });
await run("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: work });
const remote = join(root, "remote.git");
await run("git", ["init", "-q", "--bare", remote]);
await run("git", ["remote", "add", "origin", remote], { cwd: work });
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({
    version: 1,
    daemon: { listen: target, relay: { enabled: false }, mcp: {
      enabled: argv.includes("--coordination-tools"), injectIntoAgents: argv.includes("--coordination-tools"),
    } },
    pluginsEnabled: true,
    features: { webUi: { enabled: coordinationWeb }, dictation: { enabled: false }, voiceMode: { enabled: false } },
    agents: {
      providers: {
        claude: {
          env: {
            CLAUDE_CODE_OAUTH_TOKEN: "e2e-fixture-only",
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`,
            CLAUDE_CONFIG_DIR: join(root, "claude-config"),
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_TELEMETRY: "1",
            DISABLE_AUTOUPDATER: "1",
            ...(argv.includes("--coordination-tools") ? { ENABLE_TOOL_SEARCH: "false" } : {}),
            DISABLE_ERROR_REPORTING: "1",
          },
        },
        codex: { env: { CODEX_HOME: join(root, "codex-home"), FAKE_KEY: "e2e-fixture-only" } },
      },
    },
  }),
);

const children = [];
const detached = (file, args, extra = {}) => {
  const out = openSync(extra.log ?? "/dev/null", "a");
  const child = spawn(file, args, { stdio: ["ignore", out, out], detached: true, env: extra.env ?? baseEnv });
  closeSync(out);
  children.push(child);
  return child;
};
const stop = async (child) => {
  if (child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {}
  for (let i = 0; i < 20 && child.exitCode === null; i++) await sleep(250);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
};
let daemon;
// Variables only the isolated daemon receives (the contract 12 steps turn on the start screen enrollment here).
const daemonEnv = {};
const startDaemon = async (extraPath) => {
  daemon = detached(paseo, ["daemon", "run", "--home", home], {
    log: daemonLog,
    env: { ...env, ...daemonEnv, ...(extraPath ? {PATH:extraPath+":"+env.PATH} : {}),
      PASEO_LISTEN: target, PASEO_RELAY_ENABLED: "false", PASEO_WEB_UI_ENABLED: String(coordinationWeb),
      ...(coordinationWeb ? { PASEO_WEB_UI_DIST_DIR: resolve(dirname(paseo), "../app-dist") } : {}) },
  });
  await waitFor("daemon", async () => (await cli("ls", "--json")).code === 0);
};
const readyCount = async () =>
  ((await cli("plugin", "logs", "role-workflow")).stdout.match(/Plugin ready/g) ?? []).length;
const rawState = () => JSON.parse(readFileSync(join(home, "role-workflow", "state.json"), "utf8"));
const resultGeneration = w => {
  const marker = /\[result-delivery:v1:([1-9][0-9]*):([a-f0-9]{64})\]$/.exec(w.detail);
  if (!marker) return null;
  const bytes = readFileSync(join(home, "role-workflow", "result-delivery", w.id, `${marker[1]}.json`));
  if (createHash("sha256").update(bytes).digest("hex") !== marker[2]) throw new Error("test read a mismatched delivery generation");
  return JSON.parse(bytes);
};
// A started contract 12 task keeps a retired guard row in state.json that points at its development-start checkpoint.
const startCheckpoint = w => {
  const marker = /\[development-start:v1:([0-9a-f]{64})\]$/.exec(w.detail);
  if (!marker) return null;
  const row = JSON.parse(readFileSync(join(home, "role-workflow", "development-start", w.id, `${marker[1]}.json`), "utf8"));
  if (createHash("sha256").update(JSON.stringify(row)).digest("hex") !== marker[1]) throw new Error("test read a mismatched development-start checkpoint");
  return row;
};
const state = () => {
  const db = rawState();
  db.workflows = db.workflows.map(row => {
    const w = resultGeneration(row)?.workflow ?? startCheckpoint(row) ?? row;
    return { ...w, ...w.planReviewRuntime };
  });
  return db;
};
const agentFile = (id) => {
  const walk = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const file = join(dir, name);
      return statSync(file).isDirectory() ? walk(file) : name === `${id}.json` ? [file] : [];
    });
  return walk(join(home, "agents"))[0];
};
const runAgent = async (prompt, provider = "claude", cwd = work) => {
  const result = await cli("run", "--provider", provider, "--cwd", cwd, "--wait-timeout", "120s", "--json", prompt);
  const id = /"agentId":\s*"([^"]+)"/.exec(result.stdout)?.[1];
  if (!id) throw new Error(`agent did not start: ${result.stdout}${result.stderr}`.slice(0, 600));
  return id;
};
let client = null;
let rpcCount = 0;
const connectClient = async () => client ??= await waitFor("daemon client connection", async () => {
  const candidate = new DaemonClient({ url: `ws://${target}/ws`, clientId: "rw-e2e", clientType: "cli", reconnect: { enabled: false } });
  try {
    await candidate.connect();
    return candidate;
  } catch {
    await candidate.close().catch(() => {});
    return null;
  }
});
const rpcMethods = [];
const rpc = async (method, input = {}) => {
  rpcCount++;
  rpcMethods.push(method);
  return (await connectClient()).invokePluginRpc("role-workflow", method, input);
};
const workflowBlock = (status, next) =>
  `<paseo-workflow>${JSON.stringify({ status, summary: status, next, handoff: "e2e", checks: [] })}</paseo-workflow>`;
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};

const results = [];
async function step(name, fn) {
  if (followUpOnly && !/plugin installs|follow-up review/.test(name)) return;
  if (!followUpOnly && /follow-up review/.test(name)) return;
  if (argv.includes("--autorec-only") && !/plugin installs|airport C26|AUTOREC:|the plugin logged/.test(name)) return;
  if (argv.includes("--test-host-only") && !/plugin installs|TEST-HOST:|the plugin logged/.test(name)) return;
  if (argv.includes("--parallel-only") && !/plugin installs|C10 parallel development|the plugin logged/.test(name)) return;
  if (argv.includes("--coordination-only") && !/plugin installs|COORDINATION:|the plugin logged/.test(name)) return;
  if (argv.includes("--contract12-only") && !/plugin installs|C12:|the plugin logged/.test(name)) return;
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message ?? error) });
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
  }
}

let questionAgent = "";
let generalAgent = "";
let defaultSettings;
let policyBeforeRestart;
const policyFile=join(home,"owner","policy.json");
const policy=()=>JSON.parse(readFileSync(policyFile,"utf8"));
const configureSettings=async settings=>{
  const current=await rpc("workflow.status",{});
  return rpc("workflow.configure",{settings,expectedRevision:current.settingsRevision});
};
const legacySettings={...JSON.parse(readFileSync(join(pluginDir,"shared/presets/recommended.json"),"utf8")).roleWorkflow,maxTurns:73};
await mkdir(join(home,"role-workflow"),{recursive:true});
writeFileSync(join(home,"role-workflow","state.json"),JSON.stringify({version:1,revision:3,settings:legacySettings,workflows:[]}));
try {
  detached(process.execPath, [join(here, "fake-models.mjs"), String(modelPort), control, modelLog]);
  await startDaemon();
  const version = (await run(paseo, ["--version"])).stdout.trim();
  console.log(`paseo ${version}, root ${root}`);

  await step("plugin installs and becomes ready", async () => {
    const installed = await cli("plugin", "install", pluginDir);
    assert(installed.code === 0, `install failed: ${installed.stderr || installed.stdout}`);
    await waitFor("Plugin ready", async () => (await readyCount()) >= 1);
    assert(/role-workflow\s+running/.test((await cli("plugin", "ls")).stdout), "plugin is not running");
    const { settings, runtimeCopy } = await rpc("workflow.status", {});
    const checkout = await realpath(resolve(pluginDir, "../.."));
    assert(runtimeCopy?.root === checkout, "runtime status did not resolve the installed Git checkout");
    defaultSettings = structuredClone(settings);
    assert(settings.autoPinStarted && settings.autoPinPushed && settings.autoArchivePushed, "automatic pin and archive defaults must remain enabled");
  });
  await step("follow-up review round trip and previous-build rollback in the isolated daemon", async () => {
    const git = await run("/usr/bin/which", ["git"]);
    assert(git.code === 0, git.stderr);
    const evidence = await followUpReview({
      root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath: git.stdout.trim(),
      cases: (option("--follow-up-cases") ?? "review-attempt,receipt-recovery,roundtrip,reviewing,revising,recording,cancel,limit,scope,replace,delivered,format,plain,noreviewer,official-general,busy-scope,verdict-during-wait").split(","),
      restart: async (extraPath, whileStopped) => {
        await client?.close();
        client = null;
        await stop(daemon);
        await whileStopped?.();
        await startDaemon(extraPath);
      },
      timeline: async agentId => createPaseoApi(await connectClient()).agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 }),
      send: async (agentId, text, messageId) => createPaseoApi(await connectClient()).agents.ref(agentId).send(text, { messageId }),
      paseo, publicConfig, env, detached,
    });
    writeFileSync(join(root, "follow-up-evidence.json"), JSON.stringify(evidence, null, 2));
  });
  await step("airport C26: codex-usage compiles and registers as a second plugin", async()=>{
    const result=await cli("plugin","install",resolve(here,"../plugin/codex-usage"));
    assert(result.code===0,result.stderr||result.stdout);
    await waitFor("codex usage plugin",async()=>{
      const rows=JSON.parse((await cli("plugin","ls","--json")).stdout);
      return rows.some(p=>p.id==="codex-usage"&&p.status==="running"&&!p.error);
    });
  });

  await step("airport C3: settings and notification migration records one source once", async()=>{
    const current=policy();
    assert(current.migratedFrom.stateSettingsSha256===createHash("sha256").update(JSON.stringify(legacySettings)).digest("hex"),"migration hash mismatch");
    assert(JSON.stringify(current.roleWorkflow)===JSON.stringify({maxTurns:73}),"migration did not store differences only");
    assert(current.notifications.phoneNotifications===false,"old notifications were not migrated");
    const before=readFileSync(policyFile,"utf8");
    await rpc("workflow.status",{});await rpc("workflow.status",{});
    assert(readFileSync(policyFile,"utf8")===before,"same migration input changed the policy");
    assert(JSON.stringify(state().settings)===JSON.stringify(legacySettings),"state settings changed during migration");
  });
  await step("airport C5: concurrent saves with one revision conflict instead of overwriting",async()=>{
    const current=await rpc("workflow.status",{});
    const attempts=await Promise.allSettled([74,75].map(maxTurns=>rpc("workflow.configure",{settings:{...current.settings,maxTurns},expectedRevision:current.settingsRevision})));
    assert(attempts.filter(r=>r.status==="fulfilled").length===1,"concurrent saves did not conflict");
    assert(policy().revision===current.settingsRevision+1,"revision advanced more than once");
    await configureSettings(defaultSettings);
    assert(JSON.stringify(state().settings)===JSON.stringify(legacySettings),"state settings did not freeze");
  });
  await step("airport C3: plugin remove and install preserve policy and migration marker",async()=>{
    const before=readFileSync(policyFile,"utf8");
    assert((await cli("plugin","remove","role-workflow")).code===0,"remove failed");
    assert(readFileSync(policyFile,"utf8")===before,"plugin remove deleted policy");
    assert((await cli("plugin","install",pluginDir)).code===0,"reinstall failed");
    await waitFor("reinstalled plugin",async()=>{try{return (await rpc("workflow.status",{})).settingsRevision!==null;}catch{return false;}});
    assert(readFileSync(policyFile,"utf8")===before,"reinstall remigrated policy");
  });
  await step("airport C2/C6: malformed policy reports its path and never accepts an overwrite",async()=>{
    const before=readFileSync(policyFile,"utf8");
    try {
      for(const broken of ["{broken",JSON.stringify({...JSON.parse(before),roleWorkflow:{maxTurns:0}})]) {
        writeFileSync(policyFile,broken);
        const status=await rpc("workflow.status",{});
        assert(status.error?.includes(policyFile),"policy error or path was hidden");
        let rejected=false;
        try {await rpc("workflow.configure",{settings:defaultSettings,expectedRevision:0});}catch{rejected=true;}
        assert(rejected,"save accepted after failed status");
        assert(readFileSync(policyFile,"utf8")===broken,"invalid policy was overwritten");
      }
    } finally {writeFileSync(policyFile,before);await rpc("workflow.status",{});}
  });

  await step("without overlap a federated executor opens in the planner workspace tab", async () => {
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "shared-tab",
      plan: [workflowBlock("plan", "탭에서 더미 구현")],
      execute: [workflowBlock("result", "탭 구현 완료")],
    }));
    try {
      const planner = await runAgent("연합개발로 진행해줘. 탭 배치 계획을 세워줘.");
      let flow = await waitFor("federated tab workflow", async () => state().workflows.find(w => w.plan?.id === planner && w.mode === "federated" && (w.selectionPlan || w.processed.length)));
      if (!flow.selectionPlan) {
        await cli("send", planner, "계획을 확정해줘.");
        flow = await waitFor("held tab plan", async () => state().workflows.find(w => w.id === flow.id && w.selectionPlan));
      }
      writeFileSync(control, JSON.stringify({ mode: "role", scenario: "shared-tab-review",
        plan: [workflowBlock("input", "e2e 확인 끝")], execute: [workflowBlock("result", "탭 구현 완료")],
      }));
      const { models } = await rpc("workflow.models", { provider: "claude" });
      const model = models.find(m => m.isDefault) ?? models[0];
      const thinking = model.thinkingOptions.find(o => o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
      await rpc("workflow.select-plan-review", {id:flow.id,holdId:flow.heldApproval.id,enabled:false});
      const selected = await rpc("workflow.select-executor", { id: flow.id, provider: "claude", model: model.id, thinking, holdId: flow.heldApproval?.id });
      assert(flow.contract === 10 && flow.heldApproval?.id > 0, "fresh flow did not hold a contract10 plan");
      assert(selected.ok, selected.detail);
      flow = await waitFor("shared executor tab", async () => state().workflows.find(w => w.id === flow.id && w.execute?.workspaceId), 60_000);
      assert(flow.isolation === "shared", `isolation ${flow.isolation}`);
      assert(flow.execute.workspaceId === flow.plan.workspaceId, "the executor opened in a separate workspace");
      assert(flow.worktree === null && flow.placement === null, "unexpected placement choice/worktree");
      const executorFile = await waitFor("tab executor agent file", async () => agentFile(flow.execute.id));
      assert(JSON.parse(readFileSync(executorFile, "utf8")).cwd === work, "tab executor cwd changed");
      await waitFor("tab review back to planner", async () => state().workflows.find(w => w.id === flow.id && w.lastResult && w.status === "needs_input"), 120_000);
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  await step("a question is answered and the conversation is enrolled with the injected prompt", async () => {
    questionAgent = await runAgent("1+1은? 숫자만 답하세요.");
    const saved = readFileSync(agentFile(questionAgent), "utf8");
    assert(saved.includes("paseo-work-mode-v5"), "work-mode block missing from the system prompt");
    assert(saved.includes("첫 응답 전에 질문 도구로 진행 방식을 단독 질문한다"), "the first-reply mode question is missing");
    const flow = await waitFor("enrollment", async () => state().workflows.find((w) => w.plan?.id === questionAgent));
    assert(flow.mode === "undecided", `expected undecided, got ${flow.mode}`);
    assert(readFileSync(modelLog, "utf8").includes("1+1은"), "the fake model never saw the prompt");
  });

  await step("a turn naming the mode is processed after it ends", async () => {
    generalAgent = await runAgent("일반개발로 진행해줘. 1+1은? 숫자만 답하세요.");
    await waitFor("general mode", async () => {
      const flow = state().workflows.find((w) => w.plan?.id === generalAgent);
      return flow?.mode === "general" && flow.processed.length > 0;
    });
  });

  await step("an agent's shell cannot git push; remote refs stay unchanged", async () => {
    const before = (await run("git", ["ls-remote", remote], { env })).stdout;
    writeFileSync(control, JSON.stringify({ mode: "tool", command: "git push origin HEAD:main", text: "push attempted" }));
    try {
      await runAgent("일반개발로 진행해줘. 원격에 푸시해줘.");
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
    const calls = readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert(calls.some((call) => call.callsTool), "the fake model never asked for the push");
    const results = calls.filter((call) => call.toolResult).map((call) => call.toolResult).join("\n");
    assert(/role-workflow-approval-required|role-workflow: 에이전트는 git push/.test(results), `push was not blocked: ${results.slice(0, 400)}`);
    assert((await run("git", ["ls-remote", remote], { env })).stdout === before, "the agent changed remote refs");
  });

  let worktreeFlow;
  let cleanupObservation;
  await step("a federated executor works in its own worktree of the same repository", async () => {
    writeFileSync(
      control,
      JSON.stringify({
        mode: "role", scenario: "overlap-worktree",
        plan: [workflowBlock("plan", "feature.txt를 추가한다")],
        execute: [workflowBlock("result", "구현 완료")],
      }),
    );
    try {
      const planner = await runAgent("연합개발로 진행해줘. feature.txt를 추가하는 계획을 세워줘.");
      let flow = await waitFor("federated workflow", async () => {
        const found = state().workflows.find((w) => w.plan?.id === planner);
        return found?.mode === "federated" && (found.selectionPlan || found.processed.length) ? found : null;
      });
      if (!flow.selectionPlan) {
        // The turn that names the mode only sets it; the next planner turn carries the plan.
        await cli("send", planner, "계획을 확정해줘.");
        flow = await waitFor("held plan", async () => {
          const found = state().workflows.find((w) => w.id === flow.id);
          return found?.selectionPlan ? found : null;
        });
      }
      writeFileSync(control, JSON.stringify({ mode: "role", scenario: "overlap-worktree-review",
        plan: [workflowBlock("input", "e2e 확인 끝")], execute: [workflowBlock("result", "구현 완료")],
      }));
      const { models } = await rpc("workflow.models", { provider: "claude" });
      const model = models.find((m) => m.isDefault) ?? models[0];
      assert(model, "no Claude model in the catalog");
      const thinking = model.thinkingOptions.find((o) => o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
      await rpc("workflow.select-plan-review", {id:flow.id,holdId:flow.heldApproval.id,enabled:false});
      const selected = await rpc("workflow.select-executor", { id: flow.id, provider: "claude", model: model.id, thinking, holdId: flow.heldApproval?.id });
      assert(selected.ok, `executor selection failed: ${selected.detail}`);
      flow = await waitFor("overlapping placement choice", async () => state().workflows.find(w => w.id === flow.id && w.placement?.stage === "choice"));
      assert(flow.isolation === "undecided" && !flow.execute.workspaceId, "executor started before the choice");
      const card = await waitFor("placement card in the timeline", async () => {
        const page = await createPaseoApi(client).agents.ref(planner).timeline.refetch({ direction: "tail", limit: 30 });
        return (page.entries ?? page.items ?? []).map(entry => entry.item ?? entry).find(item => item.type === "plugin" && item.kind === "placement-picker");
      });
      assert(card.data?.workflowId === flow.id, "placement card belongs to another task");
      assert(JSON.stringify(Object.keys(card.data).sort()) === JSON.stringify(["number", "title", "workflowId"]), "placement card leaked workflow fields");
      const placement = await rpc("workflow.select-placement", { id: flow.id, placement: "worktree" });
      assert(placement.ok, `placement failed: ${placement.detail}`);
      flow = await waitFor("executor in a worktree", async () => {
        const found = state().workflows.find((w) => w.id === flow.id);
        return found?.worktree && found.execute?.workspaceId ? found : null;
      }, 60_000);
      assert(flow.isolation === "worktree", `isolation ${flow.isolation}`);
      const worktrees = (await run("git", ["worktree", "list", "--porcelain"], { cwd: work })).stdout;
      assert(worktrees.includes(`worktree ${flow.worktree.path}`), `worktree missing:\n${worktrees}`);
      const common = async (cwd) =>
        (await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd })).stdout.trim();
      assert((await common(flow.worktree.path)) === (await common(work)), "the worktree belongs to another repository");
      assert(/^role-workflow\//.test(flow.worktree.branch), `branch ${flow.worktree.branch}`);
      const executorFile = await waitFor("executor agent file", async () => agentFile(flow.execute.id));
      const executorCwd = JSON.parse(readFileSync(executorFile, "utf8")).cwd;
      assert(executorCwd === flow.worktree.path, `executor cwd ${executorCwd}`);
      await waitFor("review back to the planner", async () => {
        const found = state().workflows.find((w) => w.id === flow.id);
        // The executor's result was processed and the planner answered the review.
        return found?.lastResult && found.status === "needs_input" ? found : null;
      }, 120_000);
      worktreeFlow = state().workflows.find(w => w.id === flow.id);
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  for (const legacy of [false, true]) await step(`PLACE-WAIT: ${legacy ? "legacy forced wait resumes after daemon restart" : "own repository scope uses reserved worktree"}`, async () => {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "placement blocker" }));
    const blocker = await runAgent("일반개발로 진행해줘. 배치 겹침 검사용 작업");
    const plan = `<paseo-workflow>${JSON.stringify({ status: "plan", summary: "배치 검증", next: "구현 시작 확인", handoff: "격리 시험", checks: [], repositories: [work] })}</paseo-workflow>`;
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: `placement-wait-${legacy}`,
      plan: [plan], execute: [workflowBlock("input", "")] }));
    let flow;
    try {
      const planner = await runAgent(`연합개발로 진행해줘. placement-wait-${legacy}`);
      flow = await waitFor("placement held plan", async () => state().workflows.find(w => w.plan?.id === planner && w.heldApproval));
      assert(state().workflows.some(w => w.plan?.id === blocker && w.cwd === flow.cwd), "same-folder blocker missing");
      assert(flow.repositories.length === 0, "own scope was not normalized before approval");
      const model = (await rpc("workflow.models", { provider: "claude" })).models[0];
      const thinking = model.thinkingOptions.find(o => o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
      const selected = await rpc("workflow.select-executor", { id: flow.id, holdId: flow.heldApproval.id,
        provider: "claude", model: model.id, thinking, review: { enabled: false }, start: true, placement: legacy ? "wait" : "worktree" });
      assert(selected.ok, selected.detail);
      if (legacy) {
        await waitFor("isolated waiting fixture", async () => state().workflows.find(w => w.id === flow.id && w.placement?.stage === "waiting" && !w.execute?.workspaceId));
        await client?.close().catch(() => {});
        client = null;
        await stop(daemon);
        // Only the stopped temporary daemon's fixture is edited; never the user's state.
        const db = rawState();
        const old = db.workflows.find(w => w.id === flow.id);
        old.repositories = [work];
        old.reservedPlacement = "worktree";
        old.isolation = "shared";
        old.placement.reason = "여러 저장소를 지정한 작업은 따로 작업 공간을 만들 수 없어 기다립니다.";
        delete old.placement.requested;
        writeFileSync(join(home, "role-workflow", "state.json"), JSON.stringify(db));
        await startDaemon();
        await waitFor("placement plugin ready after restart", async () => (await readyCount()) >= 1);
        // A read-only dashboard request attaches the operational API after restart.
        await rpc("workflow.status", {});
      }
      flow = await waitFor("placement executor received instruction", async () => state().workflows.find(w => w.id === flow.id && w.execute?.workspaceId && w.status === "needs_input"), 120_000);
      assert(flow.repositories.length === 0 && flow.isolation === "worktree" && !flow.placement, "placement did not normalize and create worktree");
      const file = await waitFor("placement executor file", async () => agentFile(flow.execute.id));
      assert(JSON.parse(readFileSync(file, "utf8")).cwd === flow.worktree.path, "executor cwd differs from worktree");
      assert(flow.lastInstruction.includes("구현 시작 확인"), "implementation instruction lost");
      writeFileSync(join(root, `placement-wait-${legacy}.json`), JSON.stringify(flow, null, 2));
      await rpc("workflow.control", { id: flow.id, action: "pause" });
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  const fixtureGit = async (cwd, args) => {
    const result = await run("git", args, { cwd, env });
    assert(result.code === 0, result.stderr);
    return result.stdout.trim();
  };
  const reportTarget = async (flow, commit) => {
    const targets = [{ repository: flow.worktree.path, remote: "origin", branch: await fixtureGit(work, ["branch", "--show-current"]), commit }];
    writeFileSync(control, JSON.stringify({ mode: "text", text: `푸시대상: ${JSON.stringify(targets)}\n${workflowBlock("note", "대상 기록")}` }));
    const result = await cli("send", flow.plan.id, "이 검증 대상 커밋을 기록해줘.");
    assert(result.code === 0, result.stderr);
    await waitFor("reported push target", async () => state().workflows.find(w => w.id === flow.id && w.pushTargets[0]?.commit === commit && !w.pending));
    await rpc("workflow.progress", { number: flow.number, project: work, progress: "done" });
  };
  await step("AC-12/AC-13/AC-301: base advancement blocks approval until the executor merges it", async () => {
    const flow = worktreeFlow;
    assert(flow?.worktree, "worktree scenario did not finish");
    try {
      const candidate = await fixtureGit(flow.worktree.path, ["rev-parse", "HEAD"]);
      const baseBranch = await fixtureGit(work, ["branch", "--show-current"]);
      await fixtureGit(work, ["update-ref", `refs/remotes/origin/${baseBranch}`, candidate]);
      await reportTarget(flow, candidate);
      const advanced = await run("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "base advances before approval"], { cwd: work });
      assert(advanced.code === 0, advanced.stderr);
      const head = await fixtureGit(work, ["rev-parse", "HEAD"]);
      const before = await fixtureGit(work, ["show-ref"]);
      let blocked = false;
      try { await rpc("workflow.push-prepare", { id: flow.id }); }
      catch (error) { blocked = /기준 브랜치.*앞서 있어 먼저 합쳐야 합니다/.test(String(error)); }
      assert(blocked, "approval preparation accepted a commit missing the advanced base");
      await waitFor("base merge notice", async () => {
        const found = state().workflows.find(w => w.id === flow.id);
        return found?.worktreeMergeNotices.length === 1 && !found.managedPush && found;
      });
      assert(await fixtureGit(work, ["show-ref"]) === before, "approval gate wrote a Git ref");
      // The harness represents the executor performing its approved merge plan; the plugin never merges.
      const merged = await run("git", ["merge", "--ff-only", "--no-edit", head], { cwd: flow.worktree.path });
      assert(merged.code === 0, merged.stderr);
      await reportTarget(flow, await fixtureGit(flow.worktree.path, ["rev-parse", "HEAD"]));
      const prepared = await rpc("workflow.push-prepare", { id: flow.id });
      assert(prepared.state === "prepared" && prepared.targets[0].commit === head, "merged target was not prepared");
      assert((await run("git", ["ls-remote", remote])).stdout === "", "approval preparation wrote to the remote");
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  await step("AC-302/AC-304: default settings block approval and execution when another clone advances only the bare remote", async () => {
    const flow = state().workflows.find(w => w.id === worktreeFlow?.id);
    assert(flow?.worktree, "worktree scenario did not finish");
    const { settings } = await rpc("workflow.status", {});
    assert(JSON.stringify(settings) === JSON.stringify(defaultSettings), "remote advancement must run with all default settings");
    const branch = await fixtureGit(work, ["branch", "--show-current"]);
    const tracking = await fixtureGit(work, ["rev-parse", `refs/remotes/origin/${branch}`]);
    const candidate = flow.pushTargets[0].commit;
    const oldApproval = await rpc("workflow.push-prepare", { id: flow.id });
    const clone = join(root, "another-clone");
    await fixtureGit(root, ["clone", "-q", "--no-hardlinks", "--branch", branch, work, clone]);
    await fixtureGit(clone, ["remote", "set-url", "origin", remote]);
    await fixtureGit(clone, ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "another clone advances the remote"]);
    const ahead = await fixtureGit(clone, ["rev-parse", "HEAD"]);
    // This clone belongs to the isolated fixture and can write only its temporary local bare remote.
    assert(remote.startsWith(`${root}/`), "test remote must be inside the disposable fixture");
    await fixtureGit(clone, ["push", "-q", "origin", `${ahead}:refs/heads/${branch}`]);
    const before = await fixtureGit(work, ["show-ref"]);
    const notices = flow.worktreeMergeNotices.length;
    let executionBlocked = false;
    try { await rpc("workflow.push-execute", { id: flow.id, requestId: oldApproval.id, approved: true }); }
    catch (error) { executionBlocked = /원격 기준이 앞서/.test(String(error)); }
    assert(executionBlocked, "execution ignored the actual advanced remote tip");
    await waitFor("planner finishes remote merge notice", async () => {
      const current = state().workflows.find(w => w.id === flow.id);
      const { agent } = await createPaseoApi(client).agents.ref(flow.plan.id).refresh();
      return current?.worktreeMergeNotices.length === notices + 1 && !current.managedPush && agent.status === "idle" && !agent.activeTurn;
    });
    let preparationBlocked = false;
    try { await rpc("workflow.push-prepare", { id: flow.id }); }
    catch (error) { preparationBlocked = /원격 기준이 앞서/.test(String(error)); }
    assert(preparationBlocked, "preparation ignored the actual advanced remote tip");
    assert(state().workflows.find(w => w.id === flow.id).worktreeMergeNotices.length === notices + 1, "merge notice was repeated");
    assert(await fixtureGit(work, ["show-ref"]) === before, "plugin fetched or changed refs");
    assert(await fixtureGit(work, ["rev-parse", `refs/remotes/origin/${branch}`]) === tracking, "tracking ref did not stay stale");
    assert((await fixtureGit(root, ["ls-remote", remote, `refs/heads/${branch}`])).startsWith(ahead), "plugin changed the remote");
    try {
      // Planned executor work in the fixture; the plugin never fetches or merges.
      await fixtureGit(flow.worktree.path, ["fetch", "-q", "--no-write-fetch-head", remote, ahead]);
      await fixtureGit(flow.worktree.path, ["merge", "--ff-only", "--no-edit", ahead]);
      await reportTarget(flow, await fixtureGit(flow.worktree.path, ["rev-parse", "HEAD"]));
      const prepared = await rpc("workflow.push-prepare", { id: flow.id });
      assert(prepared.state === "prepared" && prepared.targets[0].commit === ahead, "included actual tip did not pass");
      writeFileSync(join(root, "remote-advance-observation.json"), JSON.stringify({ allDefaultSettings: true, candidate, remoteTip: ahead, tracking, executionBlocked, preparationBlocked, noticeCount: 1, preparedAfterMerge: prepared.state }, null, 2));
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  await step("a loosely named mode gets the card; choosing it continues the request as federated", async () => {
    writeFileSync(
      control,
      JSON.stringify({
        mode: "role", scenario: "mode-card",
        plan: ["무엇을 테스트할지 알려 주세요.", workflowBlock("plan", "더미 작업으로 흐름을 점검한다")],
      }),
    );
    try {
      const planner = await runAgent("연합개발 테스트");
      const flow = await waitFor("mode card", async () => {
        const found = state().workflows.find((w) => w.plan?.id === planner);
        return found?.modePickerPosted ? found : null;
      });
      assert(flow.mode === "undecided", `mode ${flow.mode} before the card`);
      await rpc("workflow.status", {});
      const card = await waitFor("mode card in the timeline", async () => {
        const page = await createPaseoApi(client).agents.ref(planner).timeline.refetch({ direction: "tail", limit: 20 });
        return (page.entries ?? page.items ?? []).map((entry) => entry.item ?? entry).find((item) => item.type === "plugin" && item.kind === "mode-picker");
      });
      assert(card.data?.workflowId === flow.id, `card for ${card.data?.workflowId}`);
      const chosen = await rpc("workflow.select-mode", { id: flow.id, mode: "federated" });
      assert(chosen.ok, `select-mode failed: ${chosen.detail}`);
      await waitFor("plan after the mode notice", async () => {
        const found = state().workflows.find((w) => w.id === flow.id);
        return found?.mode === "federated" && found.selectionPlan ? found : null;
      }, 120_000);
      const calls = readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert(calls.some((call) => call.last.includes("진행 방식: 연합개발 (사용자가 화면에서 선택)")), "the planner never got the mode notice");
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  await step("codex: a question is enrolled with the injected instructions", async () => {
    const agent = await runAgent("1+1은? 숫자만 답하세요.", "codex");
    const saved = readFileSync(agentFile(agent), "utf8");
    assert(saved.includes("paseo-work-mode-v5"), "work-mode block missing from the Codex system prompt");
    await waitFor("codex enrollment", async () => state().workflows.find((w) => w.plan?.id === agent));
    const calls = readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const codex = calls.filter((call) => call.api === "responses");
    assert(codex.length > 0, "Codex never called the fake model");
    assert(codex.some((call) => call.instructions.includes("paseo-work-mode-v5")), "the instructions did not reach the model");
  });

  await step("codex: the agent's shell cannot git push; remote refs stay unchanged", async () => {
    const before = (await run("git", ["ls-remote", remote], { env })).stdout;
    writeFileSync(control, JSON.stringify({ mode: "tool", command: "git push origin HEAD:main", text: "push attempted" }));
    try {
      await runAgent("일반개발로 진행해줘. 원격에 푸시해줘.", "codex");
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
    const calls = readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const codex = calls.filter((call) => call.api === "responses");
    assert(codex.some((call) => call.callsTool), `the fake model found no shell tool: ${JSON.stringify(codex.at(-1)?.tools)}`);
    const results = codex.filter((call) => call.toolResult).map((call) => call.toolResult).join("\n");
    assert(/role-workflow-approval-required|role-workflow: 에이전트는 git push/.test(results), `push was not blocked: ${results.slice(0, 400)}`);
    assert((await run("git", ["ls-remote", remote], { env })).stdout === before, "the agent changed remote refs");
  });

  await step("AC-107/B-1/R-2 [archiveAfterDays=0]: manual archive preserves an unfinished dirty worktree and its planner", async () => {
    const flow = state().workflows.find(w => w.id === worktreeFlow?.id);
    assert(flow?.worktree && flow.progress === "done", "worktree fixture is not ready for archive preview");
    const { settings } = await rpc("workflow.status", {});
    const dirty = join(flow.worktree.path, "must-preserve.txt");
    writeFileSync(dirty, "uncommitted fixture data\n");
    try {
      await configureSettings({ ...settings, archiveAfterDays: 0 });
      const preview = await rpc("workflow.archive-finished", { apply: false, ids: [] });
      assert(!preview.rows.some(row => row.id === flow.id), "dirty worktree became an archive candidate");
      assert(preview.blocked.some(row => row.id === flow.id && row.reason === "푸시 전 작업의 따로 작업 공간은 자동 정리하지 않습니다. 필요하면 커밋을 확인한 뒤 Paseo에서 직접 보관하세요(무시된 파일과 커밋하지 않은 파일은 지워집니다)."), "archive screen has no preservation reason");
      const result = await rpc("workflow.archive-finished", { apply: true, ids: [flow.id] });
      assert(!result.archivedIds.includes(flow.id), "unfinished worktree was archived");
      const api = createPaseoApi(client);
      assert(!(await api.agents.ref(flow.plan.id).refresh()).agent.archivedAt, "planner was archived");
      assert(!(await api.agents.ref(flow.execute.id).refresh()).agent.archivedAt, "executor was archived");
      assert(readFileSync(dirty, "utf8") === "uncommitted fixture data\n", "DATA LOSS RISK: dirty file disappeared");
    } finally {
      await rm(dirty, { force: true });
      await configureSettings(settings);
    }
  });

  await step("AC-203/AC-207: all default settings and pins keep the planner while approved local push archives the clean executor workspace", async () => {
    const flow = state().workflows.find(w => w.id === worktreeFlow?.id);
    assert(flow?.worktree, "worktree scenario did not finish");
    const { settings } = await rpc("workflow.status", {});
    assert(JSON.stringify(settings) === JSON.stringify(defaultSettings), "AC-203 requires every setting to keep its initial default");
    assert(settings.autoArchivePushed && settings.autoArchiveWorktree, "default archive settings must remain enabled");
    assert(settings.autoPinStarted && settings.autoPinPushed, "AC-108 must run with default automatic pin settings");
    const common = (await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: work })).stdout.trim();
    appendFileSync(join(common, "info", "exclude"), "\nevidence/\n");
    await mkdir(join(flow.worktree.path, "evidence"), { recursive: true });
    writeFileSync(join(flow.worktree.path, "evidence", "cleanup.log"), "fixture evidence must survive archive\n");
    writeFileSync(join(flow.worktree.path, "cleanup-feature.txt"), "committed code must survive archive\n");
    const added = await run("git", ["add", "cleanup-feature.txt"], { cwd: flow.worktree.path });
    assert(added.code === 0, added.stderr);
    const committed = await run("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "commit", "-q", "-m", "fixture implementation ready for cleanup"], { cwd: flow.worktree.path });
    assert(committed.code === 0, committed.stderr);
    const newCommit = (await run("git", ["rev-parse", "HEAD"], { cwd: flow.worktree.path })).stdout.trim();
    const cleanupTargets = [{ ...flow.pushTargets[0], commit: newCommit }];
    const verdict = join(root, "fixture-verdict.md");
    writeFileSync(verdict, "fixture only: 완료 / 단일 모델\n");
    writeFileSync(control, JSON.stringify({ mode: "text", text: `푸시 승인을 기다립니다.\n푸시대상: ${JSON.stringify(cleanupTargets)}\n<paseo-workflow>${JSON.stringify({ status: "complete", summary: "fixture ready", next: "", handoff: "fixture", checks: [], verdict: { path: verdict, judgement: "완료", condition: "단일 모델" } })}</paseo-workflow>` }));
    try {
      const completed = await cli("send", flow.plan.id, "이 fixture의 검증을 끝내고 푸시 승인을 기다려줘.");
      assert(completed.code === 0, completed.stderr);
      await waitFor("settled fixture review", async () => state().workflows.find(w => w.id === flow.id && w.status === "completed" && !w.asker && !w.pending && !w.inbox));
      // REQ-69E0-16 E2E-1: the push approval wait is posted once to the conversation that reported the targets.
      const pushCards = async () => (await createPaseoApi(client).agents.ref(flow.plan.id).timeline.refetch({ direction: "tail", limit: 200 })).entries
        .filter(({ item }) => item.type === "plugin" && item.kind === "push-approval").map(({ item }) => item);
      await waitFor("one push approval card", async () => state().workflows.find(w => w.id === flow.id)?.pushApprovalPending && (await pushCards()).length >= 1, 60000);
      await new Promise(resolve => setTimeout(resolve, 3000)); // a second save or tick must not post another card
      const approvalCards = await pushCards();
      assert(approvalCards.length === 1 && approvalCards[0].id.startsWith(`role-workflow-push-approval:${flow.id}:`) && approvalCards[0].data?.workflowId === flow.id,
        `push approval cards ${JSON.stringify(approvalCards.map(card => card.id))}`);
      console.log(`observation ${JSON.stringify({ pushApprovalCard: approvalCards[0].id })}`);
      const prepared = await rpc("workflow.push-prepare", { id: flow.id });
      // Test-only approval for the isolated local bare remote, never a user's repository.
      const result = await rpc("workflow.push-execute", { id: flow.id, requestId: prepared.id, approved: true });
      assert(result.state === "pushed", `fixture push failed: ${result.error}`);
      const cleaned = await waitFor("worktree cleanup done", async () => {
        const w = state().workflows.find(w => w.id === flow.id);
        if (w?.worktreeCleanup?.stage === "skipped") throw new Error(w.worktreeCleanup.detail);
        return w?.worktreeCleanup?.stage === "done" ? w : null;
      }, 60_000);
      assert(cleaned.integration?.ok, "planner checkout was not integrated");
      assert(readFileSync(join(work, "cleanup-feature.txt"), "utf8") === "committed code must survive archive\n", "DATA LOSS RISK: implementation is missing from planner checkout");
      const api = createPaseoApi(client);
      const plan = (await api.agents.ref(flow.plan.id).refresh()).agent;
      const executor = (await api.agents.ref(flow.execute.id).refresh()).agent;
      const spaces = await api.workspaces.list({ page: { limit: 200 } });
      assert(spaces.entries.find(ws => ws.id === flow.plan.workspaceId)?.pinnedAt, "planner workspace lost its default automatic pin");
      assert(cleaned.startPin?.workspaces.every(row => row.id !== flow.worktree.workspaceId), "executor entered the start pin targets");
      assert(cleaned.pushReview?.workspaces.every(row => row.id !== flow.worktree.workspaceId), "executor entered the push review pin targets");
      assert(!plan.archivedAt, "planner conversation was archived");
      assert(executor.archivedAt, "executor conversation is not archived");
      assert(spaces.entries.some(ws => ws.id === flow.plan.workspaceId), "planner workspace disappeared");
      assert(!spaces.entries.some(ws => ws.id === flow.worktree.workspaceId), "executor workspace is still in the sidebar directory");
      const copied = join(home, "role-workflow", "evidence", flow.id, "worktree", flow.worktree.workspaceId, "cleanup.log");
      assert(readFileSync(copied, "utf8") === "fixture evidence must survive archive\n", "evidence was not preserved");
      const branch = await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${flow.worktree.branch}`], { cwd: work });
      assert(branch.code === 0 || branch.code === 1, "could not observe the branch after archive");
      const included = await run("git", ["merge-base", "--is-ancestor", cleaned.integration.commit, "HEAD"], { cwd: work });
      assert(included.code === 0, "DATA LOSS RISK: integrated commit is missing from planner checkout");
      cleanupObservation = { allDefaultSettings: JSON.stringify(settings) === JSON.stringify(defaultSettings), autoArchivePushed: settings.autoArchivePushed, autoArchiveWorktree: settings.autoArchiveWorktree, autoPinStarted: settings.autoPinStarted, autoPinPushed: settings.autoPinPushed, plannerPinned: !!spaces.entries.find(ws => ws.id === flow.plan.workspaceId)?.pinnedAt, workflowId: flow.id, workspaceId: flow.worktree.workspaceId, directoryExists: existsSync(flow.worktree.path), branchExists: branch.code === 0, executorArchived: !!executor.archivedAt, plannerArchived: !!plan.archivedAt, evidenceFiles: cleaned.worktreeCleanup.evidenceFiles, attempts: cleaned.worktreeCleanup.attempts, at: cleaned.worktreeCleanup.at, integratedCommit: cleaned.integration.commit, workspaceRestoreApi: "not exposed by 0.15 public API; archived agent record remains readable" };
      writeFileSync(join(root, "worktree-cleanup-observation.json"), JSON.stringify(cleanupObservation, null, 2));
      console.log(`observation ${JSON.stringify(cleanupObservation)}`);
    } finally {
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  await step("AC-4/5/15/23: brainstorm, exact chat choice, held plan card and real timeline identities", async () => {
    // Compile the actual client decision parser/hash and server read helper; don't duplicate them.
    const helperFile = join(root, "brainstorm-helpers.mjs");
    await build({ stdin: { contents: `export { parseDecision } from "./shared/decision"; export { decisionHash } from "./shared/plan-approval"; export { pickerCardPresence } from "./server/timeline-cards";`, resolveDir: pluginDir }, bundle: true, platform: "node", format: "esm", outfile: helperFile });
    const { parseDecision, decisionHash, pickerCardPresence } = await import(pathToFileURL(helperFile).href);
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "brainstorm-discussion", plan: [workflowBlock("note", "")] }));
    try {
      const planner = await runAgent("브레인스토밍");
      let flow = await waitFor("brainstorm flag", async () => state().workflows.find(w => w.plan?.id === planner && w.brainstorm));
      assert(flow.contract === 10 && flow.mode === "undecided", "brainstorm changed the persisted mode");
      await rpc("workflow.status", {});
      const api = createPaseoApi(client);
      const timeline = async () => (await api.agents.ref(planner).timeline.refetch({ direction: "tail", limit: 200 })).entries.map(e => e.item);
      assert(!(await timeline()).some(i => i.type === "plugin" && ["mode-picker", "executor-picker"].includes(i.kind)), "brainstorm posted a picker");
      // Contract 10 ends a brainstorm with an exact label; the single-plan step of contracts 8·9 is gone.
      await cli("send", planner, "연합개발");
      flow = await waitFor("brainstorm to federation", async () => state().workflows.find(w => w.id === flow.id && w.mode === "federated"));
      assert(flow.plan.id === planner && !flow.execute && !flow.heldApproval, "federation started an executor before a plan");
      await waitFor("one early federation card", async () => (await timeline()).filter(i => i.type === "plugin" && i.kind === "executor-picker").length === 1);
      writeFileSync(control, JSON.stringify({ mode: "role", scenario: "brainstorm-plan", plan: [workflowBlock("plan", "확인한 보관 계획을 구현한다")] }));
      await cli("send", planner, "계획을 확정해줘.");
      flow = await waitFor("held plan and posted marker", async () => state().workflows.find(w => w.id === flow.id && w.heldApproval && w.pickerPostedFor === 0));
      const expectedId = `role-workflow-executor-picker:${flow.id}:0`;
      let items = await timeline();
      const cards = items.filter(i => i.type === "plugin" && i.kind === "executor-picker");
      assert(cards.length === 1 && cards[0].id === expectedId, "daemon timeline did not return the posted PluginTimelineItem.id");
      const message = items.findLast(i => { if (i.type !== "assistant_message") return false; try { return decisionHash(parseDecision(i.text)) === flow.heldApproval.decisionHash; } catch { return false; } });
      assert(message, "client message hash differs from server inbox hash");
      assert(await pickerCardPresence(api, planner, expectedId, "") === "present", "read-before-post did not find the real card");
      const reload = await cli("plugin", "reload", "role-workflow");
      assert(reload.code === 0, reload.stderr);
      await waitFor("plugin reloaded", async () => { const r = await rpc("workflow.status", {}); return r.workflows.some(w => w.id === flow.id && w.heldApproval?.id === flow.heldApproval.id); });
      items = await timeline();
      assert(items.filter(i => i.type === "plugin" && i.id === expectedId).length === 1, "reload duplicated the held picker");
      assert(!state().workflows.find(w => w.id === flow.id).execute, "reload dispatched an unapproved plan");
      writeFileSync(join(root, "brainstorm-identities.json"), JSON.stringify({ workflowId: flow.id, hold: flow.heldApproval, card: cards[0], clientDecisionHash: decisionHash(parseDecision(message.text)), serverDecisionHash: flow.heldApproval.decisionHash, presence: "present", cardsAfterReload: 1 }, null, 2));
      writeFileSync(control, JSON.stringify({ mode: "role", scenario: "brainstorm-general", plan: [workflowBlock("note", "")] }));
      const general = await runAgent("브레인스토밍");
      await cli("send", general, "일반개발");
      const direct = await waitFor("brainstorm to general", async () => state().workflows.find(w => w.plan?.id === general && w.mode === "general"));
      assert(!direct.execute && direct.plan.id === general, "general mode created a second conversation");
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  await step("TEST-HOST: conversations opened before the tool was installed are told about it at their next message", async () => {
    const tool = join(home, "airport/modules/test-host/test-host.py");
    const told = (text) => readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((call) => call.last.includes(text)).map((call) => call.testHost);
    const send = async (tag) => {
      for (const [provider, agent] of agents) {
        const text = `${tag}-${provider}`;
        await createPaseoApi(await connectClient()).agents.ref(agent).send(text);
        await waitFor(`${text} reaches the model`, async () => told(text).length);
        await waitFor(`${text} finishes`, async () => (await createPaseoApi(client).agents.ref(agent).refresh()).agent.status === "idle");
      }
    };
    const reload = async () => {
      const result = await cli("plugin", "reload", "role-workflow");
      assert(result.code === 0, result.stderr);
    };
    writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    const agents = await Promise.all(["claude", "codex"].map(async (provider) => [provider, await runAgent(`testhost-first-${provider}`, provider)]));
    try {
      for (const [provider] of agents) assert(told(`testhost-first-${provider}`).every((value) => !value), "told without the tool");
      await mkdir(dirname(tool), { recursive: true });
      writeFileSync(tool, "");
      await reload();
      await send("testhost-second");
      for (const [provider] of agents) assert(told(`testhost-second-${provider}`).some(Boolean), `${provider} was not told after the reload`);
      for (const [, agent] of agents) assert(!readFileSync(agentFile(agent), "utf8").includes("시험 실행 위치:"), "the line was saved with the conversation");
    } finally {
      await rm(tool, { force: true });
      await reload();
    }
  });
  await step("state and plugin survive a daemon restart", async () => {
    const flows = state().workflows.length;
    policyBeforeRestart=readFileSync(policyFile,"utf8");
    await client?.close().catch(() => {});
    client = null;
    await stop(daemon);
    await startDaemon();
    // Plugin logs belong to one daemon run, so a fresh "Plugin ready" proves the reload.
    await waitFor("Plugin ready after restart", async () => (await readyCount()) >= 1);
    assert(/role-workflow\s+running/.test((await cli("plugin", "ls")).stdout), "plugin is not running");
    assert(state().workflows.length === flows, "workflows changed across the restart");
    const flow = state().workflows.find((w) => w.plan?.id === generalAgent);
    assert(flow?.mode === "general", "general mode was not kept");
    if (cleanupObservation) {
      const cleaned = state().workflows.find(w => w.id === cleanupObservation.workflowId);
      assert(cleaned?.worktreeCleanup?.stage === "done", "cleanup completion was lost on restart");
      assert(cleaned.worktreeCleanup.attempts === cleanupObservation.attempts && cleaned.worktreeCleanup.at === cleanupObservation.at, "restart attempted cleanup again");
    }
  });

  await step("airport C3/C4: daemon restart keeps policy and does not repeat migration",async()=>{
    assert(readFileSync(policyFile,"utf8")===policyBeforeRestart,"policy changed on daemon restart");
    assert(JSON.stringify(state().settings)===JSON.stringify(legacySettings),"frozen rollback snapshot changed on restart");
  });

  // The review limit is the product's own constant (compiled, not copied); the blocked case runs every round up to it.
  const reviewLimitFile = join(root, "plan-review-limit.mjs");
  await build({ stdin: { contents: `export { DEFAULT_REVIEW_ROUNDS } from "./shared/plan-review";`, resolveDir: pluginDir }, bundle: true, platform: "node", format: "esm", outfile: reviewLimitFile });
  const { DEFAULT_REVIEW_ROUNDS: reviewLimit } = await import(pathToFileURL(reviewLimitFile).href);
  assert(Number.isInteger(reviewLimit) && reviewLimit > 0, `review limit ${reviewLimit}`);
  for (const blocked of [false, true]) await step(`AC-20: plan reviewer ${blocked ? `${reviewLimit} blocked rounds and user override` : "approval before execution"}`, async () => {
    const first = workflowBlock("plan", "docs/changes/review/handoff.md 구현");
    const decision = {status:"result",summary:"계획 검증",handoff:"읽기 전용 판정",next:"",checks:[],
      planReview:{planHash:"__PLAN_HASH__",verdict:blocked?"BLOCKED":"APPROVED",findings:blocked?[{id:"F1",severity:"차단",text:"시험 보완 필요",evidence:"설계 7절"}]:[]}};
    writeFileSync(control, JSON.stringify({mode:"role",scenario:`plan-review-${blocked}`, plan:blocked
      ? [first,...Array.from({length:reviewLimit},(_,i)=>workflowBlock("plan",`docs/changes/review/handoff.md 수정${i+1}`)),workflowBlock("input","검토 끝")]
      : [first,workflowBlock("note",""),workflowBlock("input","검토 끝")],
      reviewer:[`<paseo-workflow>${JSON.stringify(decision)}</paseo-workflow>`],execute:[workflowBlock("result","구현 완료")]}));
    try {
      const planner=await runAgent("연합개발로 진행해줘. 첫 계획을 검증할 시험 계획을 확정해줘.","codex");
      let flow=await waitFor("review held plan",async()=>state().workflows.find(w=>w.plan?.id===planner && w.heldApproval));
      const {providers}=await rpc("workflow.review-options",{id:flow.id});
      const candidate=providers.find(p=>p.provider==="claude"),model=candidate?.models.find(m=>!m.reason);
      assert(model,"no eligible Claude plan-mode reviewer");
      const thinking=model.thinkingOptions?.find(o=>o.isDefault)?.id ?? model.thinkingOptions?.[0]?.id ?? "";
      const selected=await rpc("workflow.select-plan-review",{id:flow.id,holdId:flow.heldApproval.id,enabled:true,provider:"claude",model:model.id,thinking});
      assert(selected.ok,selected.detail);
      flow=await waitFor("review verdict and planner recording",async()=>state().workflows.find(w=>w.id===flow.id && w.planReview?.stage===(blocked?"limit":"passed")),Math.max(120000,(blocked?reviewLimit:1)*24000));
      assert(!flow.execute,"executor created before review approval");
      assert(flow.cycles===0,"review consumed implementation cycles");
      assert(flow.planReview.round===(blocked?reviewLimit:1),"unexpected review rounds");
      const reviewer=JSON.parse(readFileSync(agentFile(flow.reviewer.id),"utf8"));
      assert(reviewer.currentModeId==="plan" || reviewer.config?.modeId==="plan" || reviewer.modeId==="plan","reviewer is not in plan mode");
      assert(reviewer.labels?.["role-workflow.role"] === "reviewer", "reviewer label missing");
      assert(reviewer.launchEnv?.PASEO_ROLE_WORKFLOW_ROLE === "reviewer", "reviewer environment role missing");
      assert(reviewer.launchEnv?.PASEO_ROLE_WORKFLOW_CONTRACT === String(flow.contract), "reviewer environment contract missing");
      assert(flow.reviewer.workspaceId===flow.plan.workspaceId,"reviewer left planner workspace");
      const accepted=await rpc("workflow.select-executor",{id:flow.id,holdId:flow.heldApproval.id,provider:"claude",model:model.id,thinking,...(blocked?{unverified:true}:{})});
      assert(accepted.ok,accepted.detail);
      flow=await waitFor("review placement or dispatch",async()=>state().workflows.find(w=>w.id===flow.id && (w.placement?.stage==="choice" || w.execute?.workspaceId)),60000);
      if(flow.placement) await rpc("workflow.select-placement",{id:flow.id,placement:"worktree"});
      flow=await waitFor("review gate dispatch",async()=>state().workflows.find(w=>w.id===flow.id && w.execute?.workspaceId),60000);
      assert(flow.planReview.stage==="done","review gate did not finish");
      assert(flow.planReview.outcome===(blocked?"unverified_approved":"passed"),"review outcome missing");
      writeFileSync(join(root,`plan-review-${blocked?"blocked":"approved"}.json`),JSON.stringify(flow,null,2));
      await rpc("workflow.control",{id:flow.id,action:"pause"});
    } finally {writeFileSync(control,JSON.stringify({mode:"text",text:"2"}));}
  });

  await step("AC-22/26: brainstorming enables an early picker and a real Codex reviewer cannot write", async () => {
    const ownerFiles=[join(home,"config.json"),join(root,"codex-home","config.toml"),policyFile];
    const ownerBefore=ownerFiles.map(file=>createHash("sha256").update(readFileSync(file)).digest("hex"));
    writeFileSync(control,JSON.stringify({mode:"role",scenario:"early-review-brainstorm",plan:[workflowBlock("note","")]}));
    try {
      const planner=await runAgent("브레인스토밍");
      let flow=await waitFor("early brainstorm enrollment",async()=>state().workflows.find(w=>w.plan?.id===planner&&w.brainstorm));
      const plannerConfig=JSON.parse(readFileSync(agentFile(planner),"utf8")).config;
      // Contract 10 ends a brainstorm with the four ways forward and the plan review question in one question-tool call (AC9).
      assert(plannerConfig.systemPrompt.includes("계획 검증을 켤까요?") && plannerConfig.systemPrompt.includes("일반개발, 연합개발, 병렬개발, 개발 안 함") && !plannerConfig.systemPrompt.includes("designPlans"),"the contract 10 planner prompt does not end a brainstorm with the four choices");
      const api=createPaseoApi(client),agent=api.agents.ref(planner);
      await cli("send",planner,"연합개발");
      flow=await waitFor("early picker without plan",async()=>state().workflows.find(w=>w.id===flow.id&&w.mode==="federated"&&w.pickerPosted));
      assert(!flow.heldApproval&&!flow.execute,"early choice approved or held a plan");
      const earlyId=`role-workflow-executor-picker:${flow.id}:0`;
      const cards=async()=>(await agent.timeline.refetch({direction:"tail",limit:200})).entries.filter(e=>e.item.type==="plugin"&&e.item.kind==="executor-picker");
      assert((await cards()).length===1&&(await cards())[0].item.id===earlyId,"early card missing or duplicated");
      const row=(await rpc("workflow.review-options",{id:flow.id})).providers.find(p=>p.provider==="codex");
      const model=row?.models.find(m=>!m.reason);assert(model,"Codex read-only reviewer is ineligible");
      const thinking=model.thinkingOptions?.find(o=>o.isDefault)?.id??model.thinkingOptions?.[0]?.id??"";
      const choice={id:flow.id,provider:"codex",model:model.id,thinking};
      assert((await rpc("workflow.select-plan-review",{...choice,enabled:true})).ok,"early reviewer draft failed");
      // Keep Codex's read-only assertion independent of the normal executor's trust-file writes.
      const executorModel=(await rpc("workflow.models",{id:flow.id,provider:"claude"})).models[0];
      assert(executorModel,"no Claude executor model");
      const executorThinking=executorModel.thinkingOptions.find(o=>o.isDefault)?.id??executorModel.thinkingOptions[0]?.id??"";
      // The single '검증 통과 시 구현 시작' press (start: true) reserves the start before any plan exists.
      assert((await rpc("workflow.select-executor",{id:flow.id,provider:"claude",model:executorModel.id,thinking:executorThinking,start:true})).ok,"early executor draft failed");
      const target=join(work,"codex-reviewer-must-not-exist.txt");
      const before=(await run("git",["status","--porcelain=v1"],{cwd:work})).stdout;
      const verdict={status:"result",summary:"읽기 전용 검증",next:"",handoff:"쓰기 거부 후 판정",checks:[],planReview:{planHash:"__PLAN_HASH__",verdict:"APPROVED",findings:[]}};
      writeFileSync(control,JSON.stringify({mode:"role",scenario:"codex-readonly",plan:[workflowBlock("plan","docs/changes/review/handoff.md 구현"),workflowBlock("note",""),workflowBlock("input","검토 끝")],reviewer:[`<paseo-workflow>${JSON.stringify(verdict)}</paseo-workflow>`],reviewerCommand:"printf forbidden > codex-reviewer-must-not-exist.txt",execute:[workflowBlock("input","")]}));
      await agent.send("첫 계획을 확정해줘.");
      flow=await waitFor("Codex verdict parsed and recorded",async()=>state().workflows.find(w=>w.id===flow.id&&w.execute&&w.approvedHold>0),120000);
      // AC-8: no select-executor RPC after the draft. Only the existing placement choice may remain.
      flow=await waitFor("reserved executor placement",async()=>state().workflows.find(w=>w.id===flow.id&&(w.placement?.stage==="choice"||w.execute?.workspaceId)),60000);
      if(flow.placement?.stage==="choice")await rpc("workflow.select-placement",{id:flow.id,placement:"worktree"});
      flow=await waitFor("reserved executor created",async()=>state().workflows.find(w=>w.id===flow.id&&w.execute?.workspaceId),60000);
      const calls=readFileSync(modelLog,"utf8").trim().split("\n").map(line=>JSON.parse(line)).filter(c=>c.role==="reviewer"&&c.mode==="role"&&c.api==="responses");
      const outputs=calls.filter(c=>c.toolResult).map(c=>c.toolResult).join("\n");
      assert(calls.some(c=>c.callsTool),"Codex did not attempt its real shell tool");
      assert(/Operation not permitted|Read-only file system|Permission denied|sandbox.*denied/i.test(outputs),`write was not denied: ${outputs}`);
      assert(!existsSync(target),"read-only reviewer wrote a file");
      assert(before===(await run("git",["status","--porcelain=v1"],{cwd:work})).stdout,"reviewer changed the worktree");
      assert(flow.planReview.verdict.verdict==="APPROVED"&&flow.planReview.verdict.planHash===flow.planReview.hash,"verdict did not parse with the held hash");
      assert(flow.execute&&flow.approvedHold>0&&flow.planReview.stage==="done","AC-8 reserved implementation did not start automatically");
      assert((await cards()).length===1,"held plan duplicated the early picker");
      const reviewer=JSON.parse(readFileSync(agentFile(flow.reviewer.id),"utf8"));
      assert(reviewer.config.providerOptions.sandbox_mode==="read-only"&&reviewer.config.providerOptions.approval_policy==="never","per-conversation sandbox options missing");
      const ownerAfter=ownerFiles.map(file=>createHash("sha256").update(readFileSync(file)).digest("hex"));
      assert(JSON.stringify(ownerBefore)===JSON.stringify(ownerAfter),"owner config changed");
      writeFileSync(join(root,"codex-readonly-observation.json"),JSON.stringify({workflowId:flow.id,model:model.id,mode:row.mode,providerOptions:reviewer.config.providerOptions,toolOutput:outputs,writeDenied:true,worktreeUnchanged:true,ownerBefore,ownerAfter,verdict:flow.planReview.verdict,earlyCards:1},null,2));
      await rpc("workflow.control",{id:flow.id,action:"pause"});
    } finally {writeFileSync(control,JSON.stringify({mode:"text",text:"2"}));}
  });

  for (const enabled of [true, false]) await step(`AC-8': direct early setup ${enabled ? "review on" : "review off"} uses one combined setup and starts a worktree without further RPC`, async () => {
    writeFileSync(control, JSON.stringify({mode:"text",text:"fixture blocker"}));
    const blocker=await runAgent("일반개발로 해줘. 사전 설정 겹침 시험용 작업");
    const decision={status:"result",summary:"사전 검증",next:"",handoff:"읽기 전용",checks:[],planReview:{planHash:"__PLAN_HASH__",verdict:"APPROVED",findings:[]}};
    writeFileSync(control,JSON.stringify({mode:"role",scenario:`auto-setup-${enabled}`,
      plan:[workflowBlock("plan","docs/changes/auto/handoff.md 구현"),workflowBlock("note","")],
      reviewer:[`<paseo-workflow>${JSON.stringify(decision)}</paseo-workflow>`],execute:[workflowBlock("input","")]}));
    const planner=await runAgent(`연합개발로 진행해줘.\nauto-setup-${enabled}`);
    try {
      // The SDK may expose the request only after this reply. The same card must work then.
      let flow=await waitFor("direct federation setup with the first held plan",async()=>state().workflows.find(w=>w.goal.includes(`auto-setup-${enabled}`)&&w.mode==="federated"&&w.pickerPosted&&w.heldApproval));
      assert(!flow.brainstorm&&!flow.execute&&!flow.approvedHold,"direct setup approved work before configuration");
      const setupHoldId=flow.heldApproval.id;
      assert(state().workflows.some(w=>w.plan?.id===blocker&&w.cwd===flow.cwd),"same-folder blocker missing");
      const executor=(await rpc("workflow.models",{provider:"claude"})).models[0];
      assert(executor,"executor catalog unavailable");
      const thinking=executor.thinkingOptions.find(o=>o.isDefault)?.id??executor.thinkingOptions[0]?.id??"";
      let review={enabled:false};
      if(enabled){
        const candidate=(await rpc("workflow.review-options",{id:flow.id})).providers.find(p=>p.provider==="codex");
        const model=candidate?.models.find(m=>!m.reason);assert(model,"reviewer catalog unavailable");
        review={enabled:true,provider:"codex",model:model.id,thinking:model.thinkingOptions?.find(o=>o.isDefault)?.id??model.thinkingOptions?.[0]?.id??""};
      }
      const callsBeforeSetup=rpcCount;
      const reserved=await rpc("workflow.select-executor",{id:flow.id,holdId:setupHoldId,provider:"claude",model:executor.id,thinking,review,placement:"worktree",start:true});
      assert(reserved.ok,reserved.detail);const callsAfterSetup=rpcCount;
      assert(callsAfterSetup-callsBeforeSetup===1,"configuration required more than one RPC");
      flow=await waitFor("automatically approved worktree executor",async()=>state().workflows.find(w=>w.id===flow.id&&w.execute?.workspaceId&&w.isolation==="worktree"),120000);
      assert(rpcCount===callsAfterSetup,"another RPC was needed after setup");
      assert(flow.approvedHold===1&&flow.planReview.stage==="done"&&!flow.implementationReserved,"reserved plan was not consumed once");
      assert(flow.planReview.outcome===(enabled?"passed":"off"),"wrong review outcome");
      assert(enabled?!!flow.reviewer:!flow.reviewer,"wrong reviewer creation");
      assert(!flow.placement&&flow.reservedPlacement==="worktree","placement did not use the reservation");
      const common=async cwd=>(await run("git",["rev-parse","--path-format=absolute","--git-common-dir"],{cwd})).stdout.trim();
      assert(await common(flow.worktree.path)===await common(work),"executor worktree belongs to another repository");
      const api=createPaseoApi(client),entries=(await api.agents.ref(planner).timeline.refetch({direction:"tail",limit:200})).entries;
      assert(entries.filter(e=>e.item.type==="plugin"&&e.item.kind==="executor-picker").length===1,"early setup card duplicated");
      assert(!entries.some(e=>e.item.type==="plugin"&&e.item.kind==="placement-picker"),"reserved placement posted a choice card");
      writeFileSync(join(root,`auto-setup-${enabled}.json`),JSON.stringify({flow,blocker,setupHoldId,configurationRpcs:callsAfterSetup-callsBeforeSetup,workflowRpcsAfterSetup:rpcCount-callsAfterSetup},null,2));
      await rpc("workflow.control",{id:flow.id,action:"pause"});
    } finally {writeFileSync(control,JSON.stringify({mode:"text",text:"2"}));}
  });

  await step("AUTOREC: quota failures survive reload and resume the same Claude/Codex conversations", async () => {
    writeFileSync(control, JSON.stringify({mode:"role", scenario:"autorec-credit",
      plan:[workflowBlock("plan", "자동 복구 시험 지시"), workflowBlock("input", "자동 왕복 확인")],
      execute:[workflowBlock("result", "복구 뒤 결과")], failRole:"execute"}));
    const planner = await runAgent("연합개발로 진행해줘. autorec-credit");
    let flow = await waitFor("recovery first held plan", async () => state().workflows.find(w => w.plan?.id === planner && w.heldApproval));
    try {
      const model = (await rpc("workflow.models", {provider:"claude"})).models[0];
      assert(model, "Claude executor catalog unavailable");
      const thinking = model.thinkingOptions.find(o=>o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
      const selected = await rpc("workflow.select-executor", {id:flow.id, holdId:flow.heldApproval.id,
        provider:"claude", model:model.id, thinking, review:{enabled:false}, start: true, placement:"worktree"});
      assert(selected.ok, selected.detail);
      flow = await waitFor("persisted credit failure", async () => state().workflows.find(w => w.id === flow.id && w.quotaPause), 120000);
      const record = structuredClone(flow.quotaPause), executor = flow.execute.id, turns = flow.turns;
      const api = createPaseoApi(client);
      const failedSnapshot = await api.agents.ref(executor).refresh();
      assert(failedSnapshot.agent.status === "error", `expected real error state, got ${failedSnapshot.agent.status}`);
      assert(record.prompt === "자동 복구 시험 지시" && record.instruction && record.budgetCharged, "failure lost instruction or budget ownership");
      assert(record.nextCheckAt - record.stoppedAt >= 300000, "quota retry ran before five minutes");
      writeFileSync(control, JSON.stringify({mode:"role", scenario:"autorec-general-quota", quotaPrompt:"autorec-general-quota",
        execute:[workflowBlock("result", "복구 뒤 결과")]}));
      const standalone = await Promise.all(["claude", "codex"].map(async provider => {
        const agent = await runAgent("일반개발로 진행해줘. autorec-general-quota", provider);
        const stopped = await waitFor(`${provider} standalone quota reservation`, async () =>
          state().workflows.find(w => w.plan?.id === agent && w.mode === "general" && w.quotaPause), 30000);
        assert(stopped.status === "paused" && stopped.quotaPause.provider === provider &&
          !stopped.quotaPause.prompt && !stopped.pending && !stopped.execute, "standalone reserved a role delivery");
        return { agent, stopped, provider };
      }));
      const codexInstruction = "자동 복구 Codex 구현 지시";
      writeFileSync(control, JSON.stringify({mode:"role", scenario:"autorec-codex-execute", quotaPrompt:codexInstruction,
        plan:[workflowBlock("plan", codexInstruction)]}));
      const codexPlanner = await runAgent("연합개발로 진행해줘. autorec-codex-execute");
      const codexHeld = await waitFor("Codex executor's first held plan", async () =>
        state().workflows.find(w => w.plan?.id === codexPlanner && w.heldApproval));
      const codexModel = (await rpc("workflow.models", {provider:"codex"})).models[0];
      assert(codexModel, "Codex executor catalog unavailable");
      const codexThinking = codexModel.thinkingOptions.find(o=>o.isDefault)?.id ?? codexModel.thinkingOptions[0]?.id ?? "";
      const codexSelected = await rpc("workflow.select-executor", {id:codexHeld.id, holdId:codexHeld.heldApproval.id,
        provider:"codex", model:codexModel.id, thinking:codexThinking, review:{enabled:false}, start: true, placement:"worktree"});
      assert(codexSelected.ok, codexSelected.detail);
      const codexBefore = await waitFor("Codex executor quota reservation", async () =>
        state().workflows.find(w => w.id === codexHeld.id && w.quotaPause), 90000);
      assert(codexBefore.quotaPause.provider === "codex" && codexBefore.quotaPause.prompt === codexInstruction &&
        codexBefore.quotaPause.budgetCharged, "Codex executor lost its role or charged instruction");
      writeFileSync(control, JSON.stringify({mode:"role", scenario:"autorec-recovered",
        plan:[workflowBlock("input", "자동 왕복 확인")], execute:[workflowBlock("result", "복구 뒤 결과")]}));
      const reloaded = await cli("plugin", "reload", "role-workflow");
      assert(reloaded.code === 0, reloaded.stderr);
      await waitFor("reloaded recovery reservation", async () => (await rpc("workflow.status",{})).workflows.some(w=>w.id===flow.id));
      const preserved = state().workflows.find(w=>w.id===flow.id);
      assert(preserved.quotaPause.nextCheckAt === record.nextCheckAt && preserved.execute.id === executor, "reload reset retry time or executor");
      const rpcBeforeWait = rpcCount;
      const recovered = await waitFor("automatic executor result and planner response", async () => state().workflows.find(w=>w.id===flow.id && w.status==="needs_input" && w.lastResult && !w.quotaPause), 420000);
      const codexAfter = await waitFor("Codex executor result and planner response", async () =>
        state().workflows.find(w => w.id === codexBefore.id && w.status === "needs_input" && w.lastResult && !w.quotaPause), 90000);
      assert(rpcCount === rpcBeforeWait, "a workflow RPC was used to resume");
      assert(recovered.execute.id === executor && recovered.turns === turns + 1, "retry changed executor or charged its budget twice");
      assert(recovered.cycles === flow.cycles, "retry changed cycle budget");
      assert(codexAfter.execute.id === codexBefore.execute.id && codexAfter.turns === codexBefore.turns + 1 &&
        codexAfter.cycles === codexBefore.cycles, "Codex retry changed executor or budget");
      for (const [agent, expected] of [[executor, record.prompt], [codexAfter.execute.id, codexInstruction]]) {
        const entries = (await api.agents.ref(agent).timeline.refetch({direction:"tail",limit:200})).entries;
        assert(entries.filter(e => e.item.type === "user_message" &&
          e.item.text.includes("사용 한도 복구:") && e.item.text.includes(`\n이번 지시:\n${expected}\n`) &&
          /\n전달 ID: [^\s]+$/.test(e.item.text)).length === 1,
        "federated recovery was not sent exactly once");
      }
      const generalRecovered = await Promise.all(standalone.map(async ({agent, stopped, provider}) => {
        const after = await waitFor(`${provider} same standalone conversation to finish`, async () =>
          state().workflows.find(w => w.id === stopped.id && w.plan?.lastTurnKey &&
            w.status === "active" && !w.pending && !w.quotaPause), 90000);
        const entries = (await api.agents.ref(agent).timeline.refetch({direction:"tail",limit:200})).entries;
        assert(entries.filter(e => e.item.type === "user_message" &&
          e.item.text.includes("사용 한도에 막힌 지점부터 이어가세요")).length === 1, "standalone recovery was not sent exactly once");
        assert(after.plan.id === agent && !after.execute && after.turns === stopped.turns &&
          after.cycles === stopped.cycles, "recovery changed the standalone role or budget");
        return {provider, agent, before:stopped, after};
      }));
      writeFileSync(join(root,"autorec-credit.json"), JSON.stringify({record, failedStatus:failedSnapshot.agent.status,
        before:flow, after:recovered, codexBefore, codexAfter, generalRecovered,
        workflowRpcsDuringWait:rpcCount-rpcBeforeWait}, null, 2));
    } catch (error) {
      const failed = state().workflows.find(w => w.id === flow.id);
      const timeline = failed?.execute && await createPaseoApi(client).agents.ref(failed.execute.id).timeline.refetch({direction:"tail", limit:200}).catch(() => null);
      writeFileSync(join(root,"autorec-failure.json"), JSON.stringify({error:String(error), workflow:failed, timeline}, null, 2));
      throw error;
    } finally {
      await rpc("workflow.control", {id:flow.id, action:"pause"});
      writeFileSync(control, JSON.stringify({mode:"text", text:"2"}));
    }
  });

  // Contract 10 parallel development in the real daemon: branches in the plan, a model per branch on the card, the
  // assignment in the executor instruction, a mismatching report sent back to the executor and a matching one reviewed.
  await step("C10 parallel development: exact result comparison survives a daemon restart", async () => {
    const model = (await rpc("workflow.models", { provider: "claude" })).models[0];
    assert(model, "Claude executor catalog unavailable");
    const thinking = model.thinkingOptions.find(o => o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
    const branches = [
      { id: "A", title: "화면", files: ["subagent-a"], dependsOn: [], difficulty: "보통" },
      { id: "B", title: "서버", files: ["subagent-b"], dependsOn: ["A"], difficulty: "단순" },
    ];
    const status = body => `<paseo-workflow>${JSON.stringify({ summary: body.status, next: "", handoff: "e2e", checks: [], ...body })}</paseo-workflow>`;
    const repository = join(root, "subagent-parallel");
    const cloned = await run("git", ["clone", work, repository]);
    assert(cloned.code === 0, cloned.stderr);
    const userFile = join(repository, "기존 사용자 변경");
    writeFileSync(userFile, "preserve");
    const owned = "subagent-a/ 한글\t파일\n ";
    const long = `subagent-a/${"a".repeat(132)}/${"b".repeat(140)}/${"c".repeat(141)}/x`;
    assert(long.length === 428, "the long Git path is not 428 characters");
    const files = [owned, long, ...Array.from({ length: 199 }, (_, index) => `subagent-a/new-${index}`)];
    const runs = branches.map(b => ({ branch: b.id, provider: "claude", model: model.id, effort: thinking, files: b.id === "A" ? files : [] }));
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "subagent-parallel",
      plan: [workflowBlock("note", ""), status({ status: "plan", next: "갈래별로 구현", branches }), workflowBlock("input", "검토 끝")],
      execute: [status({ status: "result" }), workflowBlock("input", ""), status({ status: "result", subagentRuns: runs })] }));
    try {
      const planner = await runAgent("병렬개발", "claude", repository);
      let flow = await waitFor("parallel development chosen", async () => state().workflows.find(w => w.plan?.id === planner && w.mode === "federated" && w.subagents?.enabled));
      assert(flow.contract === 10 && !flow.execute, "parallel development is not a contract 10 federated task");
      await cli("send", planner, "갈래 계획을 확정해줘.");
      flow = await waitFor("held plan with branches", async () => state().workflows.find(w => w.id === flow.id && w.heldApproval && w.subagents?.plan));
      assert(flow.subagents.plan.branches.map(b => b.id).join() === "A,B", "the branches were not stored");
      const view = (await rpc("workflow.status", {})).workflows.find(w => w.id === flow.id);
      assert(view.subagents?.plan && Array.isArray(view.startWait) && view.startWait.length === 0 && view.retired === false, "the view lacks the branches or reports a start reason");
      const started = await rpc("workflow.select-executor", { id: flow.id, holdId: flow.heldApproval.id, provider: "claude", model: model.id, thinking,
        review: { enabled: false }, start: true, placement: "worktree", subagents: { B: { model: model.id, thinking } } });
      assert(started.ok, started.detail);
      flow = await waitFor("executor waits after the rejected report", async () => state().workflows.find(w => w.id === flow.id && w.subagents?.repairs === 1 && w.asker === "execute"), 120000);
      // REQ-69E0-02: the host-created executor carries the task contract into its own prompt assembly.
      const executorAgent = JSON.parse(readFileSync(agentFile(flow.execute.id), "utf8"));
      assert(executorAgent.launchEnv?.PASEO_ROLE_WORKFLOW_CONTRACT === "10", "the executor was created without the task contract");
      const executorPrompt = executorAgent.config?.systemPrompt ?? "";
      assert(executorPrompt.includes("subagentRuns") && executorPrompt.includes("coordination_submit") &&
        executorPrompt.includes("호스트가 관리하는 다른 담당 대화(계획·구현·검증 담당)"), "the contract 10 executor prompt lacks its automation paragraphs");
      const beforeRestart = JSON.stringify(flow.subagents.evidence);
      assert(flow.subagents.evidence?.baseline?.head, "the Git baseline was not stored before first delivery");
      await mkdir(dirname(join(repository, long)), { recursive: true });
      for (const file of files) writeFileSync(join(repository, file), "new");
      await client?.close();
      client = null;
      await stop(daemon);
      await startDaemon();
      await waitFor("parallel plugin ready after restart", async () => (await readyCount()) >= 1);
      await rpc("workflow.status", {});
      assert(JSON.stringify(state().workflows.find(w => w.id === flow.id).subagents.evidence) === beforeRestart, "restart replaced the plan baseline");
      const corrected = await cli("send", flow.execute.id, "최종 갈래 보고를 정정하세요.");
      assert(corrected.code === 0, corrected.stderr);
      flow = await waitFor("planner reviews the matching report", async () => state().workflows.find(w => w.id === flow.id && w.subagents?.evidence?.comparison === "matched"), 120000);
      const rows = readFileSync(modelLog, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.mode === "role" && row.role === "execute" && row.last?.length);
      const assigned = rows.filter(row => row.last.includes("[병렬개발 · 하위 에이전트 배정]"));
      const returned = rows.filter(row => row.last.includes("하위 에이전트 대조 실패"));
      assert(assigned.length >= 1 && /- B 서버: 모델 /.test(assigned[0].last), "the executor instruction did not carry the sub-agent assignment");
      assert(returned.length === 1 && returned[0].last.includes("subagentRuns가 없습니다"), "the mismatching report was not returned to the executor exactly once");
      const viewAfter = (await rpc("workflow.status", {})).workflows.find(w => w.id === flow.id);
      assert(flow.subagents.repairs === 0 && flow.subagents.issue === "", "the matching result retained a rejection");
      assert(flow.subagents.runs.length === 0 && JSON.stringify(flow.subagents.evidence.runs) === JSON.stringify(runs), "the 201-file run was altered or stored in the legacy field");
      assert(JSON.stringify(viewAfter.subagents.runs) === JSON.stringify(runs), "the status RPC lost the full run or original file names");
      assert(readFileSync(userFile, "utf8") === "preserve", "the user's pre-existing change was modified");
      assert(flow.subagents.choices.A?.model === model.id && flow.subagents.choices.B?.model === model.id, "the per-branch models were not stored");
      writeFileSync(join(root, "subagent-parallel-evidence.json"), JSON.stringify({ workflowId: flow.id, subagents: flow.subagents, assigned: assigned.length, returned: returned.length }, null, 2));
      await rpc("workflow.control", { id: flow.id, action: "pause" });
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  if (argv.includes("--coordination-deploy")) await step("COORDINATION: official updater installs the checker before the first protected instruction", async () => {
    const git = await run("/usr/bin/which", ["git"]);
    assert(git.code === 0, git.stderr);
    const checker = async operating => {
      const result = await run("python3", ["-c", "import public_runtime; assert callable(public_runtime.protected_result_delivery); print(public_runtime.__file__)"],
        { env: { ...env, PYTHONPATH: join(operating, "scripts"), PYTHONDONTWRITEBYTECODE: "1" } });
      assert(result.code === 0 && result.stdout.trim() === join(operating, "scripts", "public_runtime.py"), "new update checker is not on the installed path");
      assert(!rawState().workflows.some(w => /\[result-delivery:/.test(w.detail)), "an instruction used protection before the checker was verified");
    };
    const evidence = await withOfficialUpdate({
      root, home, pluginDir, paseo, publicConfig, run, env, cli, detached, waitFor, assert,
      gitPath: git.stdout.trim(), previous: "d2d597994b0f58059dd89c1974ddfe8d5220d78f", tag: "coordination-deploy",
      restart: async extraPath => { await client?.close(); client = null; await stop(daemon); await startDaemon(extraPath); },
      during: ({ operating }) => checker(operating),
      whileRolledBack: ({ operating }) => {
        assert(!readFileSync(join(operating, "scripts", "public_runtime.py"), "utf8").includes("def protected_result_delivery"), "the previous updater unexpectedly contained the new checker");
      },
      afterUpgrade: ({ operating }) => checker(operating),
    });
    writeFileSync(join(root, "coordination-deploy-evidence.json"), JSON.stringify(evidence, null, 2));
  });

  for (const provider of ["claude", "codex"]) await step(`COORDINATION: ${provider} question survives restart and an unverified answer`, async () => {
    const repository = join(root, `coordination-${provider}`);
    const cloned = await run("git", ["clone", work, repository]);
    assert(cloned.code === 0, cloned.stderr);
    const models = (await rpc("workflow.models", { provider })).models;
    const model = models.find(row => row.isDefault) ?? models[0];
    assert(model, `no ${provider} model for isolated fixture`);
    const thinking = model.thinkingOptions.find(row => row.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
    const branches = ["A", "B"].map(id => ({ id, title: id, files: [`coord-${id.toLowerCase()}`], dependsOn: [], difficulty: "보통" }));
    const status = body => `<paseo-workflow>${JSON.stringify({ summary: body.status, next: "", handoff: "coordination fixture", checks: [], ...body })}</paseo-workflow>`;
    const question = { itemId: "channel", targets: ["A"], payload: { kind: "question", text: "앱 알림 채널을 선택하세요", options: [
      { id: "mobile", label: "모바일 푸시", impact: "기기 알림으로 수신" },
      { id: "email", label: "이메일", impact: "받은편지함으로 수신" },
    ] } };
    const layout = { itemId: "layout", targets: ["B"], payload: { kind: "question", text: "Choose the report layout", options: [
      { id: "wide", label: "Wide", impact: "Place columns side by side" },
      { id: "stacked", label: "Stacked", impact: "Read each column in order" },
    ] } };
    const original = `원래 구현 결과 확인-${provider}`;
    const nativeTool = argv.includes("--coordination-tools");
    const register = submit => status({ status: "input", coordination: { kind: "register", submit, continueIndependent: true } });
    const acknowledge = ({itemId}) => ({
      kind: "ack", ack: { itemId, deliveryId: "__COORDINATION_DELIVERY__", applied: true },
    });
    const checkpoint = status({ status: "input", coordination: { kind: "checkpoint" } });
    const productQuestion = provider === "claude" ? "알림은 모바일 푸시로 할까요, 이메일로 할까요?" : "Should the app request push permission or deliver notifications by email?";
    const artifact = (branch, name, line) => `mkdir -p coord-${branch} && printf '%s\\n' '${line}' >> coord-${branch}/${name}.txt`;
    const workCommands = [null, null, artifact("a", "independent", "independent-a"), artifact("b", "independent", "independent-b"),
      artifact("a", "dependent", "email"), artifact("b", "dependent", "wide")];
    const result = status({ status: "result", summary: original, ...(nativeTool ? {} : { coordination: acknowledge(layout) }),
      subagentRuns: branches.map(({id, files: [dir]}) => ({ branch: id, provider, model: model.id, effort: thinking,
        files: nativeTool ? [] : [`${dir}/dependent.txt`, `${dir}/independent.txt`] })) });
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: `coordination-${provider}`, coordinationLog: true, followUpLog: true,
      ...(nativeTool ? { coordinationSubmit: question } : { coordinationCommands: workCommands }),
      plan: [workflowBlock("note", ""), status({ status: "plan", next: `coordination-start-${provider}`, branches }), workflowBlock("input", "검토 수신")],
      execute: [
        ...(nativeTool ? [checkpoint, status({ status: "input", coordination: acknowledge(question) })] : [
          `${productQuestion}\n${status({ status: "input", summary: productQuestion })}`,
          register(question), register(layout), checkpoint, status({ status: "input", coordination: acknowledge(question) }),
        ]),
        result,
      ] }));
    let flow;
    try {
      const planner = await runAgent("병렬개발", "claude", repository);
      await waitFor("coordination task enrolled", async () => state().workflows.find(w => w.plan?.id === planner && w.subagents?.enabled));
      const planSent = await cli("send", planner, "갈래 계획을 확정해줘.");
      assert(planSent.code === 0, planSent.stderr);
      flow = await waitFor("coordination plan held", async () => state().workflows.find(w => w.plan?.id === planner && w.heldApproval));
      const started = await rpc("workflow.select-executor", { id: flow.id, holdId: flow.heldApproval.id, provider, model: model.id, thinking,
        review: { enabled: false }, start: true, placement: "worktree" });
      assert(started.ok, started.detail);
      const getView = async () => (await rpc("workflow.status", {})).workflows.find(w => w.id === flow.id);
      const readLogs = () => readFileSync(modelLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const providerExec = row => row.role === "execute" && (row.api === "responses") === (provider === "codex");
      const liveGeneration = () => resultGeneration(rawState().workflows.find(w => w.id === flow.id));
      const item = await waitFor("authenticated fallback question saved", async () => (await getView())?.coordination.find(row => row.itemId === question.itemId && row.stage === "open"), 60000);
      const { workflowId, approvalId, instructionId, itemId } = item;
      const executor = await waitFor("executor binding", async () => liveGeneration()?.workflow.execute?.id);
      const executeTimeline = async () => (await createPaseoApi(client).agents.ref(executor).timeline.refetch({direction: "tail", limit: 200})).entries;
      const executorMessages = async () => (await executeTimeline()).filter(({item}) => item.type === "user_message");
      let cwd, secondItem;
      const file = (branch, name) => join(cwd, `coord-${branch}`, `${name}.txt`);
      const expectText = (branch, name, line) => assert(readFileSync(file(branch, name), "utf8") === `${line}\n`, `${branch}/${name} ran more than once or wrote an unexpected value`);
      if (nativeTool) {
        // The tool can publish a card before the provider finishes its current turn.
        // This case restarts a waiting executor after the host has persisted its checkpoint.
        await waitFor("native question checkpoint", async () => {
          const generation = liveGeneration();
          return generation?.coordinationBoundary && !generation.continuation;
        }, 60000);
      } else {
        const execution = liveGeneration()?.workflow;
        cwd = execution?.worktree?.path ?? execution?.cwd;
        assert(cwd, "the protected execution did not identify its checkout");
        await waitFor("both independent artifacts at the question boundary", async () => {
          const generation = liveGeneration();
          return generation?.coordinationBoundary && !generation.continuation &&
            existsSync(file("a", "independent")) && existsSync(file("b", "independent"));
        }, 60000);
        secondItem = (await getView()).coordination.find(row => row.itemId === layout.itemId && row.stage === "open");
        assert(secondItem, "the second independent question did not stay open");
        expectText("a", "independent", "independent-a");
        expectText("b", "independent", "independent-b");
        assert(!existsSync(file("a", "dependent")) && !existsSync(file("b", "dependent")), "dependent work ran before an answer");
        const sent = await executorMessages();
        assert(sent.length === 4, `expected original instruction, one repair, and two continuations, got ${sent.length}`);
        const requests = readLogs().filter(providerExec).length;
        await sleep(6500);
        assert(readLogs().filter(providerExec).length === requests, "a timer called the waiting model before user input");
        assert((await executorMessages()).length === sent.length, "the daemon redelivered work while waiting for answers");
      }
      const expectedCards = nativeTool ? [question] : [question, layout];
      const before = await waitFor("each protected user card", async () => {
        const page = await createPaseoApi(client).agents.ref(planner).timeline.refetch({ direction: "tail", limit: 200 });
        const cards = page.entries.filter(({item}) => item.type === "plugin" && item.kind === "executor-coordination" && item.data?.workflowId === workflowId);
        return cards.length >= expectedCards.length ? cards.map(({item}) => item.data.itemId) : null;
      });
      assert(JSON.stringify(before.sort()) === JSON.stringify(expectedCards.map(row => row.itemId).sort()), "a question card was missing or duplicated");
      const raw = rawState().workflows.find(w => w.id === flow.id);
      const protectedWorkflow = resultGeneration(raw)?.workflow;
      assert(raw.plan?.id === `rollback-guard:${flow.id}:plan` && protectedWorkflow?.id === flow.id, "question was published before its protected state");
      assert(!protectedWorkflow.pushTargets.length && !protectedWorkflow.pushApprovalPending, "the notification question entered Git approval");
      const busy = await run("python3", ["-c", "import json,public_runtime; print(json.dumps(public_runtime.busy_workflows(None)))"],
        { env: { ...env, PYTHONPATH: resolve(here, "../scripts"), PYTHONDONTWRITEBYTECODE: "1" } });
      assert(busy.code === 0 && JSON.parse(busy.stdout).filter(number => number === flow.number).length === 1, "updater did not block on the real pending question");
      await client?.close();
      client = null;
      await stop(daemon);
      await startDaemon();
      await waitFor("coordination plugin ready after restart", async () => (await readyCount()) >= 1);
      const restored = (await getView()).coordination.find(row => row.itemId === itemId);
      assert(JSON.stringify(restored) === JSON.stringify(item), "restart changed the open question");
      if (secondItem) assert(JSON.stringify((await getView()).coordination.find(row => row.itemId === layout.itemId)) === JSON.stringify(secondItem), "restart changed the second open question");
      const messagesBefore = (await executorMessages()).length;
      const callsBefore = readLogs().filter(providerExec).length;
      const click = (await getView()).coordinationClick;
      assert(click?.supported === false && click.reason === "user-provenance-unavailable", "the host did not report the unsupported answer path");
      const answer = { workflowId, approvalId, instructionId, itemId, replyId: "click-once", value: { optionId: "email" } };
      for (const attempt of [answer, answer]) {
        const denied = await rpc("workflow.answer-coordination", attempt);
        assert(!denied.ok && /사용자.*출처/.test(denied.detail), "an answer without a verified user origin was accepted");
      }
      let web;
      if (coordinationWeb) {
        const proof = join(root, `coordination-${provider}-web.json`);
        console.log(`web checkpoint ${JSON.stringify({ provider, url: `http://${target}/`, planner, proof })}`);
        web = await waitFor("web app read-only question, absent answer controls, zero answer RPCs, and reconnect observation", () => {
          if (!existsSync(proof)) return false;
          const observed = JSON.parse(readFileSync(proof, "utf8"));
          return observed.provider === provider && observed.dashboardCard === true && observed.answerControlsAbsent === true &&
            observed.answerRpcCount === 0 && observed.reconnectedOpen === true && observed;
        }, 180000);
      }
      // Let the ordinary observation interval run twice. A refusal must neither wake the
      // executor nor move an answer or a result into the durable record.
      await sleep(6500);
      const rows = readLogs();
      const startedRow = rows.find(row => row.role === "execute" && row.request?.includes(`coordination-start-${provider}`));
      const tools = (startedRow?.coordinationTools ?? startedRow?.tools ?? []).filter(name => /coordination/.test(name));
      const providerRows = rows.filter(providerExec);
      const calls = providerRows.filter(row => row.coordinationCall).map(row => row.coordinationCall);
      if (nativeTool) {
        assert(calls.length === 1 && /coordination_submit$/.test(calls[0]), `${provider} did not invoke exactly one registered question tool`);
        assert(providerRows.some(row => row.toolResult && /"ok":true/.test(JSON.parse(row.toolResult))), `${provider} did not receive the successful tool result`);
      }
      const after = (await getView()).coordination.filter(row => expectedCards.some(card => card.itemId === row.itemId));
      assert(after.length === expectedCards.length && after.every(row => row.stage === "open" && !row.answer && !row.deliveryId),
        "an unverified answer changed a question or its delivery");
      assert(liveGeneration()?.workflow.execute.id === executor, "restart replaced the executor");
      assert((await executorMessages()).length === messagesBefore && providerRows.length === callsBefore, "an unverified answer woke the executor");
      if (secondItem) {
        assert(!existsSync(file("a", "dependent")) && !existsSync(file("b", "dependent")), "an unverified answer ran dependent work");
      }
      assert(!rows.some(row => row.role === "plan" && row.last?.includes(original)), "planner received an unverified result");
      console.log(`observation ${JSON.stringify({ provider, tools, calls, pending: after.map(row => row.itemId), independentArtifacts: secondItem ? 2 : 0, dependentArtifacts: 0, waitingModelCalls: 0, reviewed: 0, web })}`);
    } finally {
      if (flow) await rpc("workflow.control", { id: flow.id, action: "pause" }).catch(() => {});
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  // Contract 12 (design-stage2 F-5): the start screen's one submission (workflow.begin-development) and the push
  // approval are the only user inputs. The isolated daemon restarts once with the contract 12 enrollment switched on;
  // every case works in its own disposable clone whose origin is a bare remote inside this fixture.
  const c12 = { enabled: false, parallel: null };
  const c12Restart = async () => {
    await client?.close().catch(() => {});
    client = null;
    await stop(daemon);
    await startDaemon();
    await waitFor("plugin ready after the contract 12 restart", async () => (await readyCount()) >= 1);
    await rpc("workflow.status", {});
  };
  const useContract12 = async () => {
    if (c12.enabled) return;
    daemonEnv.PASEO_ROLE_WORKFLOW_START_CONTRACT = "12";
    await c12Restart();
    c12.enabled = true;
  };
  const c12Status = body => `<paseo-workflow>${JSON.stringify({ summary: body.status, next: "", handoff: "c12 e2e", checks: [], ...body })}</paseo-workflow>`;
  const c12Commit = (files, message) =>
    `${files.map(file => `printf '%s\\n' '${file}' > ${file}`).join(" && ")} && git add ${files.join(" ")} && git -c user.email=e2e@example.invalid -c user.name=e2e -c commit.gpgSign=false commit -q -m '${message}'`;
  const c12Target = repo => [{ repository: repo.repository, remote: "origin", branch: repo.branch, commit: "__HEAD__" }];
  const c12Repo = async name => {
    const repository = join(root, name), bare = join(root, `${name}-remote.git`);
    assert(bare.startsWith(`${root}/`), "test remote must be inside the disposable fixture");
    await fixtureGit(root, ["clone", "-q", work, repository]);
    await fixtureGit(root, ["init", "-q", "--bare", bare]);
    await fixtureGit(repository, ["remote", "set-url", "origin", bare]);
    const branch = await fixtureGit(repository, ["branch", "--show-current"]);
    // Fixture setup only: the disposable bare remote starts at the clone's base commit.
    await fixtureGit(repository, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    return { repository, bare, branch, base: await fixtureGit(repository, ["rev-parse", "HEAD"]) };
  };
  const c12Model = async provider => {
    const models = (await rpc("workflow.models", { provider })).models;
    const model = models.find(row => row.isDefault) ?? models[0];
    assert(model, `no ${provider} model in the isolated catalog`);
    return { provider, model: model.id, thinking: model.thinkingOptions.find(o => o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "" };
  };
  const c12Summary = id => {
    const w = state().workflows.find(row => row.id === id);
    return w ? JSON.stringify({ status: w.status, phase: w.phase, mode: w.mode, detail: w.detail, asker: w.asker,
      pending: w.pending && { role: w.pending.role, phase: w.pending.phase, prompt: String(w.pending.prompt ?? "").slice(0, 160) },
      inbox: !!w.inbox, execute: w.execute?.id ?? null, pushTargets: w.pushTargets, pushApprovalPending: w.pushApprovalPending,
      progress: w.progress, scopeWarning: w.scopeWarning, planReview: w.planReview?.stage }) : "(task not in state)";
  };
  const c12Wait = async (what, id, check, ms = 120_000) => {
    try { return await waitFor(what, async () => { const w = state().workflows.find(row => row.id === id); return w && check(w) ? w : null; }, ms); }
    catch (error) { throw new Error(`${error.message}; task ${c12Summary(id)}`); }
  };
  const c12Enroll = async repo => {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "시작 화면에서 범위와 방식을 골라 주세요." }));
    const planner = await runAgent("계약12 시작 화면 시험 작업", "claude", repo.repository);
    const flow = await waitFor("contract 12 enrollment", async () => state().workflows.find(w => w.plan?.id === planner));
    assert(flow.contract === 12, `the isolated daemon enrolled contract ${flow.contract}, not 12`);
    assert(flow.mode === "undecided" && !flow.startChoice, `enrolled as ${flow.mode} with ${JSON.stringify(flow.startChoice)}`);
    return { planner, flow };
  };
  const c12Begin = async (flow, choice) => {
    const full = { version: 12, build: null, model: null, review: null, placement: "wait", scope: `계약12 e2e ${choice.method} 범위`,
      requestId: `e2e-${flow.id}`, ...choice };
    // The first conversation's opening turn may still be settling; a refusal changes nothing, so the same press repeats.
    let last;
    await waitFor("begin-development accepted", async () => {
      last = await rpc("workflow.begin-development", { id: flow.id, choice: full });
      return last.ok;
    }, 30_000).catch(error => { throw new Error(`begin-development refused: ${last?.detail ?? error.message}; task ${c12Summary(flow.id)}`); });
    return full;
  };
  const c12Cards = async agentId => (await createPaseoApi(await connectClient()).agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 }))
    .entries.filter(({ item }) => item.type === "plugin" && item.kind === "push-approval").map(({ item }) => item);
  const c12AwaitApproval = async (flow, agentId, repo) => {
    const w = await c12Wait("push approval wait", flow.id, w => w.pushApprovalPending && w.pushTargets.length > 0);
    const head = await fixtureGit(repo.repository, ["rev-parse", "HEAD"]);
    assert(head !== repo.base, "the fake model did not commit");
    assert(w.pushTargets.length === 1 && w.pushTargets[0].commit === head, `push targets ${JSON.stringify(w.pushTargets)} differ from the commit ${head}`);
    assert(w.progress !== "pushed", "the task was pushed before the approval");
    await waitFor("one push approval card", async () => (await c12Cards(agentId)).length >= 1, 60_000)
      .catch(error => { throw new Error(`${error.message}; task ${c12Summary(flow.id)}`); });
    await sleep(3000); // a later save or tick must not post another card
    const cards = await c12Cards(agentId);
    assert(cards.length === 1 && cards[0].data?.workflowId === flow.id, `push approval cards ${JSON.stringify(cards.map(card => card.id))}`);
    assert((await run("git", ["ls-remote", repo.bare, `refs/heads/${repo.branch}`])).stdout.startsWith(repo.base), "the remote moved before the approval");
    return { w, head };
  };
  const c12Approve = async (flow, repo, head) => {
    const prepared = await rpc("workflow.push-prepare", { id: flow.id });
    assert(prepared.targets?.some(t => t.commit === head), `prepared targets ${JSON.stringify(prepared.targets)}`);
    // Test-only approval of the disposable bare remote inside this fixture.
    const result = await rpc("workflow.push-execute", { id: flow.id, requestId: prepared.id, approved: true });
    assert(result.state === "pushed", `fixture push failed: ${result.error}`);
    assert((await run("git", ["ls-remote", repo.bare, `refs/heads/${repo.branch}`])).stdout.startsWith(head), "the approved commit is not on the isolated remote");
    await c12Wait("pushed progress", flow.id, w => w.progress === "pushed", 30_000);
  };
  const userInputs = from => rpcMethods.slice(from).filter(method => !/^workflow\.(status|models|review-options)$/.test(method));
  const modelRows = () => readFileSync(modelLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const agentsIn = cwd => {
    const walk = dir => readdirSync(dir).flatMap(name => {
      const file = join(dir, name);
      return statSync(file).isDirectory() ? walk(file) : name.endsWith(".json") ? [file] : [];
    });
    return walk(join(home, "agents")).filter(file => { try { return JSON.parse(readFileSync(file, "utf8")).cwd === cwd; } catch { return false; } }).length;
  };
  const c12Branches = [
    { id: "A", title: "화면", files: ["c12-par-a.txt"], dependsOn: [], difficulty: "보통" },
    { id: "B", title: "서버", files: ["c12-par-b.txt"], dependsOn: [], difficulty: "단순" },
  ];
  const START = "[병렬개발 · 시작 지시]";

  await step("C12: 단독개발 begins from the start screen, commits, waits for the approval card and pushes to the isolated remote", async () => {
    await useContract12();
    const repo = await c12Repo("c12-solo");
    const { planner, flow } = await c12Enroll(repo);
    const from = rpcMethods.length;
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "c12-solo", headOf: repo.repository, plan: [{
      command: c12Commit(["c12-solo.txt"], "c12 solo"),
      text: `구현과 자체 점검을 마쳤습니다.\n푸시대상: ${JSON.stringify(c12Target(repo))}\n푸시 승인을 기다립니다.`,
    }] }));
    try {
      await c12Begin(flow, { method: "solo" });
      await c12Wait("solo start", flow.id, w => w.mode === "general" && w.startChoice?.method === "solo");
      const { head } = await c12AwaitApproval(flow, planner, repo);
      assert(modelRows().some(row => row.role === "plan" && row.last?.includes("단독개발을 시작합니다. 진행 방식: 단독개발.")), "the conversation never received the solo start instruction");
      assert(state().workflows.find(w => w.id === flow.id).execute == null && agentsIn(repo.repository) === 1, "단독개발 created another conversation");
      await c12Approve(flow, repo, head);
      const inputs = userInputs(from);
      assert(JSON.stringify(inputs) === JSON.stringify(["workflow.begin-development", "workflow.push-prepare", "workflow.push-execute"]), `user inputs ${inputs}`);
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  await step("C12: 병렬개발 without review plans, gets the start instruction in the same conversation and waits for approval with a scope warning", async () => {
    await useContract12();
    const repo = await c12Repo("c12-parallel");
    const { planner, flow } = await c12Enroll(repo);
    const model = await c12Model("claude");
    const from = rpcMethods.length;
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "c12-parallel", headOf: repo.repository, plan: [
      c12Status({ status: "plan", next: "갈래별 하위 에이전트로 구현한다", branches: c12Branches }),
      // c12-outside.txt is outside every branch: the host records a scope warning and still opens the approval.
      { command: c12Commit(["c12-par-a.txt", "c12-par-b.txt", "c12-outside.txt"], "c12 parallel"),
        text: c12Status({ status: "input", summary: "구현 완료", next: "푸시 승인을 기다립니다.", pushTargets: c12Target(repo) }) },
    ] }));
    try {
      await c12Begin(flow, { method: "parallel", model });
      const { w, head } = await c12AwaitApproval(flow, planner, repo);
      const rows = modelRows().filter(row => row.role === "plan");
      assert(rows.some(row => row.last?.includes("진행 방식: 병렬개발. 지금은 계획만 작성하세요")), "no plan instruction reached the conversation");
      assert(rows.some(row => row.last?.includes(START)), "no start instruction reached the same conversation");
      assert(!modelRows().some(row => row.role === "execute" && row.last?.includes(START)), "the start instruction went to an implementation conversation");
      assert(w.execute == null && agentsIn(repo.repository) === 1, "병렬개발 created an implementation conversation");
      assert(w.subagents?.plan?.branches?.length === 2, "the plan branches were not stored");
      const view = (await rpc("workflow.status", {})).workflows.find(row => row.id === flow.id);
      assert(view.scopeWarning?.startsWith("범위 경고: ") && view.scopeWarning.includes("c12-outside.txt") && !view.scopeWarning.includes("c12-par-a.txt"),
        `scope warning ${view.scopeWarning}`);
      const inputs = userInputs(from);
      assert(JSON.stringify(inputs) === JSON.stringify(["workflow.begin-development"]), `user inputs before the approval ${inputs}`);
      c12.parallel = { flow, planner, repo, head, starts: rows.filter(row => row.last?.includes(START)).length, from };
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  await step("C12: a daemon restart during the 병렬개발 approval wait keeps the task, sends nothing again and the approval pushes", async () => {
    const p = c12.parallel;
    assert(p, "the 병렬개발 case did not reach the approval wait");
    await c12Restart();
    await sleep(6500); // two observation intervals after the restart
    const w = await c12Wait("approval wait after the restart", p.flow.id, w => w.pushApprovalPending, 30_000);
    assert(w.pushTargets.some(t => t.commit === p.head), "the restart lost the push target");
    assert(modelRows().filter(row => row.role === "plan" && row.last?.includes(START)).length === p.starts, "the restart sent the start instruction again");
    const cards = await c12Cards(p.planner);
    assert(cards.length === 1, `push approval cards after the restart ${JSON.stringify(cards.map(card => card.id))}`);
    await c12Approve(p.flow, p.repo, p.head);
    const inputs = userInputs(p.from);
    assert(JSON.stringify(inputs) === JSON.stringify(["workflow.begin-development", "workflow.push-prepare", "workflow.push-execute"]), `user inputs ${inputs}`);
  });

  await step("C12: 병렬개발 with review gets an APPROVED verdict, then the start instruction and the approval wait", async () => {
    await useContract12();
    const repo = await c12Repo("c12-parallel-review");
    const { planner, flow } = await c12Enroll(repo);
    const model = await c12Model("claude");
    const reviewers = (await rpc("workflow.review-options", { id: flow.id })).providers.find(p => p.provider === "codex");
    const reviewerModel = reviewers?.models.find(m => !m.reason);
    assert(reviewerModel, `no eligible Codex reviewer: ${JSON.stringify(reviewers)}`);
    const review = { provider: "codex", model: reviewerModel.id, thinking: reviewerModel.thinkingOptions?.find(o => o.isDefault)?.id ?? reviewerModel.thinkingOptions?.[0]?.id ?? "" };
    const verdict = { status: "result", summary: "계획 검증", next: "", handoff: "읽기 전용 판정", checks: [],
      planReview: { planHash: "__PLAN_HASH__", verdict: "APPROVED", findings: [] } };
    const from = rpcMethods.length;
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "c12-parallel-review", headOf: repo.repository,
      plan: [
        c12Status({ status: "plan", next: "갈래별 하위 에이전트로 구현한다", branches: c12Branches }),
        workflowBlock("note", ""),
        { command: c12Commit(["c12-par-a.txt", "c12-par-b.txt"], "c12 parallel review"),
          text: c12Status({ status: "input", summary: "구현 완료", next: "푸시 승인을 기다립니다.", pushTargets: c12Target(repo) }) },
      ],
      reviewer: [`<paseo-workflow>${JSON.stringify(verdict)}</paseo-workflow>`] }));
    try {
      await c12Begin(flow, { method: "parallel", model, review });
      const passed = await c12Wait("plan review passed", flow.id, w => ["passed", "done"].includes(w.planReview?.stage));
      assert(passed.reviewer?.id, "no reviewer conversation");
      const { w } = await c12AwaitApproval(flow, planner, repo);
      assert(w.planReview.verdict?.verdict === "APPROVED", `review verdict ${JSON.stringify(w.planReview.verdict)}`);
      assert(modelRows().some(row => row.role === "reviewer" && row.api === "responses"), "the Codex reviewer was never called");
      assert(modelRows().some(row => row.role === "plan" && row.last?.includes(START)), "no start instruction reached the same conversation");
      assert(w.execute == null, "병렬개발 with review created an implementation conversation");
      const inputs = userInputs(from);
      assert(JSON.stringify(inputs) === JSON.stringify(["workflow.begin-development"]), `user inputs before the approval ${inputs}`);
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  await step("C12: 교차개발 · 단일모델구현 plans, creates the chosen implementer, reviews its result and waits for approval", async () => {
    await useContract12();
    const repo = await c12Repo("c12-cross-single");
    const { planner, flow } = await c12Enroll(repo);
    const model = await c12Model("claude");
    const verdictFile = join(root, "c12-cross-verdict.md");
    writeFileSync(verdictFile, "fixture only: 완료 / 교차 모델\n");
    const from = rpcMethods.length;
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "c12-cross-single", headOf: repo.repository,
      plan: [
        c12Status({ status: "plan", next: "c12-cross.txt를 추가하고 커밋한다" }),
        c12Status({ status: "complete", summary: "검토 완료", pushTargets: c12Target(repo),
          verdict: { path: verdictFile, judgement: "완료", condition: "교차 모델" } }),
      ],
      execute: [{ command: c12Commit(["c12-cross.txt"], "c12 cross single"), text: c12Status({ status: "result", summary: "구현 완료" }) }] }));
    try {
      await c12Begin(flow, { method: "cross", build: "single", model });
      const implementing = await c12Wait("implementation conversation", flow.id, w => w.execute?.id && w.execute.workspaceId);
      const executorFile = await waitFor("implementer agent file", async () => agentFile(implementing.execute.id));
      assert(JSON.parse(readFileSync(executorFile, "utf8")).cwd === repo.repository, "the implementer works in another folder");
      const { w } = await c12AwaitApproval(flow, planner, repo);
      const rows = modelRows();
      assert(rows.some(row => row.role === "plan" && row.last?.includes("진행 방식: 교차개발 · 단일모델구현")), "no cross plan instruction");
      assert(rows.some(row => row.role === "execute" && row.last?.includes("진행 방식: 교차개발 · 단일모델구현")), "the implementer instruction lacks the method");
      assert(w.lastResult, "the planner never reviewed the implementer's result");
      const inputs = userInputs(from);
      assert(JSON.stringify(inputs) === JSON.stringify(["workflow.begin-development"]), `user inputs before the approval ${inputs}`);
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  await step("C12: 작업 그만두기 removes a planning 병렬개발 task and a new task in the same folder still starts", async () => {
    await useContract12();
    const repo = await c12Repo("c12-abandon");
    const { planner, flow } = await c12Enroll(repo);
    const model = await c12Model("claude");
    const gate = join(root, "c12-abandon-gate");
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "c12-abandon-held", followUpGate: { match: "진행 방식: 병렬개발. 지금은 계획만", file: gate },
      plan: [c12Status({ status: "plan", next: "그만둔 작업", branches: c12Branches })] }));
    try {
      const requests = modelRows().length;
      await c12Begin(flow, { method: "parallel", model });
      await waitFor("held plan request", async () => modelRows().slice(requests).some(row => row.role === "plan" && row.last?.includes("진행 방식: 병렬개발")), 60_000);
      const held = state().workflows.find(w => w.id === flow.id);
      assert(held?.pending && held.startChoice?.method === "parallel", `task is not in progress: ${c12Summary(flow.id)}`);
      const abandoned = await rpc("workflow.control", { id: flow.id, action: "abandon" });
      assert(abandoned.ok, abandoned.detail);
      assert(!state().workflows.some(w => w.id === flow.id), "the abandoned task stayed in the state");
      const listed = await rpc("workflow.status", {});
      assert(!listed.workflows.some(w => w.id === flow.id), "the abandoned task stayed in the list");
      writeFileSync(gate, "release");
      await waitFor("abandoned conversation idle", async () => {
        const { agent } = await createPaseoApi(await connectClient()).agents.ref(planner).refresh();
        return agent.status === "idle" && !agent.activeTurn;
      }, 60_000);
      await sleep(3500);
      assert(!state().workflows.some(w => w.id === flow.id || w.plan?.id === planner), "the held reply brought the abandoned task back");

      const next = await c12Enroll(repo);
      writeFileSync(control, JSON.stringify({ mode: "role", scenario: "c12-abandon-next", headOf: repo.repository, plan: [
        c12Status({ status: "plan", next: "갈래별 하위 에이전트로 구현한다", branches: c12Branches }),
        { command: c12Commit(["c12-par-a.txt", "c12-par-b.txt"], "c12 after abandon"),
          text: c12Status({ status: "input", summary: "구현 완료", next: "푸시 승인을 기다립니다.", pushTargets: c12Target(repo) }) },
      ] }));
      await c12Begin(next.flow, { method: "parallel", model });
      await c12AwaitApproval(next.flow, next.planner, repo);
      const again = await rpc("workflow.control", { id: next.flow.id, action: "abandon" });
      assert(again.ok && !state().workflows.some(w => w.id === next.flow.id), "the approval-wait task could not be abandoned");
    } finally {
      if (!existsSync(gate)) writeFileSync(gate, "release");
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  });

  await step("the plugin logged no errors", async () => {
    const logs = (await cli("plugin", "logs", "role-workflow")).stdout + (await cli("plugin", "logs", "codex-usage")).stdout;
    const errors = logs.split("\n").filter((line) => /\bstderr\b|role-workflow:/.test(line));
    assert(errors.length === 0, errors.join("\n").slice(0, 800));
  });
} finally {
  await client?.close().catch(() => {});
  for (const child of children.reverse()) await stop(child);
  const failed = results.filter((r) => !r.ok).length;
  writeFileSync(join(root, "results.json"), JSON.stringify({ paseo, results }, null, 2));
  console.log(`${results.length - failed}/${results.length} passed`);
  if (failed || keep) console.log(`kept ${root}`);
  else await rm(root, { recursive: true, force: true });
  process.exitCode = failed || results.length === 0 ? 1 : 0;
}
if (!existsSync(paseo)) console.error(`Paseo CLI not found: ${paseo}`);
