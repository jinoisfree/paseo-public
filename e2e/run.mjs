#!/usr/bin/env node
import "../plugin/role-workflow/tests/test-home.mjs";
import { gitTestEnvironment } from "../plugin/role-workflow/tests/git-test-environment.mjs";
// Manual end-to-end check: an isolated Paseo daemon (temporary PASEO_HOME, random port) loads this
// checkout's role-workflow and talks to a fake Claude model, so no real account or quota is used.
// The harness shape follows babo-jeonguk/paseo-usage-auto-resume (MIT).
// usage: node e2e/run.mjs [--paseo <cli>] [--keep]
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
import { parallelBrowser } from "./parallel-browser.mjs";
import { parallelRollout } from "./parallel-rollout.mjs";
import { parallelReviewRestart } from "./parallel-review-restart.mjs";
import { followUpReview } from "./follow-up.mjs";
import { parallelFollowUp } from "./follow-up-parallel.mjs";
import { designPlansDaemon } from "./design-plans.mjs";
import { delegationDaemon } from "./delegation.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, "../plugin/role-workflow");
const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const paseo = option("--paseo") ?? "/Applications/Paseo.app/Contents/Resources/bin/paseo";
const keep = argv.includes("--keep");
const rolloutCut = option("--parallel-rollout");
const reviewRestart = argv.includes("--parallel-review-restart");
const followUpOnly = argv.includes("--follow-up");
const designOnly = argv.includes("--design-plans");
const delegationOnly = argv.includes("--delegation");
const publicPushOnly = argv.includes("--public-push");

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
    daemon: { listen: target, relay: { enabled: false }, mcp: { enabled: false } },
    pluginsEnabled: true,
    features: { webUi: { enabled: false }, dictation: { enabled: false }, voiceMode: { enabled: false } },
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
const startDaemon = async (extraPath) => {
  daemon = detached(paseo, ["daemon", "run", "--home", home], {
    log: daemonLog,
    env: { ...env, ...(extraPath ? {PATH:extraPath+":"+env.PATH} : {}),
      PASEO_LISTEN: target, PASEO_RELAY_ENABLED: "false", PASEO_WEB_UI_ENABLED: "false" },
  });
  await waitFor("daemon", async () => (await cli("ls", "--json")).code === 0);
};
const readyCount = async () =>
  ((await cli("plugin", "logs", "role-workflow")).stdout.match(/Plugin ready/g) ?? []).length;
const state = () => {
  const db = JSON.parse(readFileSync(join(home, "role-workflow", "state.json"), "utf8"));
  // Read the contract7 runtime snapshot rather than the legacy rollback projection.
  db.workflows = db.workflows.map(w => ({...w,...w.planReviewRuntime}));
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
const rpc = async (method, input = {}) => {
  rpcCount++;
  client ??= await waitFor("plugin RPC connection", async () => {
    const candidate = new DaemonClient({ url: `ws://${target}/ws`, clientId: "rw-e2e", clientType: "cli", reconnect: { enabled: false } });
    try {
      await candidate.connect();
      return candidate;
    } catch {
      await candidate.close().catch(() => {});
      return null;
    }
  });
  return client.invokePluginRpc("role-workflow", method, input);
};
const workflowBlock = (status, next) =>
  `<paseo-workflow>${JSON.stringify({ status, summary: status, next, handoff: "e2e", checks: [] })}</paseo-workflow>`;
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};

const results = [];
async function step(name, fn) {
  if (rolloutCut && !/plugin installs|official old updater rollback/.test(name)) return;
  if (!rolloutCut && /official old updater rollback/.test(name)) return;
  if (reviewRestart && !/plugin installs|parallel review checkpoint/.test(name)) return;
  if (!reviewRestart && /parallel review checkpoint/.test(name)) return;
  if (followUpOnly && !/plugin installs|follow-up review/.test(name)) return;
  if (designOnly && !/plugin installs|design plans/.test(name)) return;
  if (delegationOnly && !/plugin installs|delegation/.test(name)) return;
  if (publicPushOnly && !/plugin installs|public push/.test(name)) return;
  if (!followUpOnly && /follow-up review/.test(name)) return;
  if (argv.includes("--parallel-only") && !/plugin installs|airport C26|contract 8 parallel|the plugin logged/.test(name)) return;
  if (argv.includes("--autorec-only") && !/plugin installs|airport C26|AUTOREC:|the plugin logged/.test(name)) return;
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
  await step("official old updater rollback preserves the authorized parallel family", async () => {
    const git = await run("/usr/bin/which",["git"]);
    assert(git.code===0,git.stderr);
    await parallelRollout({
      cut:rolloutCut,root,home,work,control,modelLog,pluginDir,paseo,publicConfig,
      run,env,cli,rpc,detached,waitFor,runAgent,assert,gitPath:git.stdout.trim(),
      restart:async extraPath=>{
        await client?.close();
        client=null;
        await stop(daemon);
        await startDaemon(extraPath);
      },
    });
  });
  await step("follow-up review round trip and previous-build rollback in the isolated daemon", async () => {
    const git = await run("/usr/bin/which", ["git"]);
    assert(git.code === 0, git.stderr);
    const evidence = await followUpReview({
      root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath: git.stdout.trim(),
      cases: (option("--follow-up-cases") ?? "roundtrip,reviewing,revising,recording,cancel,limit,scope,replace,delivered,format,plain,noreviewer,official-general").split(","),
      restart: async extraPath => {
        await client?.close();
        client = null;
        await stop(daemon);
        await startDaemon(extraPath);
      },
      paseo, publicConfig, env, detached,
    });
    writeFileSync(join(root, "follow-up-evidence.json"), JSON.stringify(evidence, null, 2));
  });
  await step("follow-up review of a parallel parent in the isolated daemon", async () => {
    const git = await run("/usr/bin/which", ["git"]);
    assert(git.code === 0, git.stderr);
    const evidence = await parallelFollowUp({
      root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath: git.stdout.trim(),
      cases: (option("--follow-up-parallel-cases") ?? "roundtrip,manual,official").split(","),
      restart: async extraPath => {
        await client?.close();
        client = null;
        await stop(daemon);
        await startDaemon(extraPath);
      },
      paseo, publicConfig, env, detached,
    });
    writeFileSync(join(root, "follow-up-parallel-evidence.json"), JSON.stringify(evidence, null, 2));
  });
  await step("parallel review checkpoint recovery across four review and three branch daemon restarts", async () => {
    await parallelReviewRestart({
      root,home,work,pluginDir,control,modelLog,run,cli,rpc,waitFor,runAgent,assert,
      restart:async ()=>{
        await client?.close();
        client=null;
        process.kill(-daemon.pid,"SIGKILL");
        await waitFor("interrupted daemon exits",()=>daemon.signalCode!==null);
        await startDaemon();
      },
    });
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
      assert(flow.contract === 9 && flow.heldApproval?.id > 0, "fresh flow did not hold a contract9 plan");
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
      plan: [plan], execute: [workflowBlock("input", "배치 지시 전달 확인")] }));
    let flow;
    try {
      const planner = await runAgent(`연합개발로 진행해줘. placement-wait-${legacy}`);
      flow = await waitFor("placement held plan", async () => state().workflows.find(w => w.plan?.id === planner && w.heldApproval));
      assert(state().workflows.some(w => w.plan?.id === blocker && w.cwd === flow.cwd), "same-folder blocker missing");
      assert(flow.repositories.length === 0, "own scope was not normalized before approval");
      const model = (await rpc("workflow.models", { provider: "claude" })).models[0];
      const thinking = model.thinkingOptions.find(o => o.isDefault)?.id ?? model.thinkingOptions[0]?.id ?? "";
      const selected = await rpc("workflow.select-executor", { id: flow.id, holdId: flow.heldApproval.id,
        provider: "claude", model: model.id, thinking, review: { enabled: false }, placement: legacy ? "wait" : "worktree" });
      assert(selected.ok, selected.detail);
      if (legacy) {
        await waitFor("isolated waiting fixture", async () => state().workflows.find(w => w.id === flow.id && w.placement?.stage === "waiting" && !w.execute?.workspaceId));
        await client?.close().catch(() => {});
        client = null;
        await stop(daemon);
        // Only the stopped temporary daemon's fixture is edited; never the user's state.
        const db = state();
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
    writeFileSync(control, JSON.stringify({ mode: "text", text: `푸시대상: ${JSON.stringify(cleanupTargets)}\n<paseo-workflow>${JSON.stringify({ status: "complete", summary: "fixture ready", next: "", handoff: "fixture", checks: [], verdict: { path: verdict, judgement: "완료", condition: "단일 모델" } })}</paseo-workflow>` }));
    try {
      const completed = await cli("send", flow.plan.id, "이 fixture의 검증을 끝내고 푸시 승인을 기다려줘.");
      assert(completed.code === 0, completed.stderr);
      await waitFor("settled fixture review", async () => state().workflows.find(w => w.id === flow.id && w.status === "completed" && !w.asker && !w.pending && !w.inbox));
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
      assert(flow.contract === 9 && flow.mode === "undecided", "brainstorm changed the persisted mode");
      await rpc("workflow.status", {});
      const api = createPaseoApi(client);
      const timeline = async () => (await api.agents.ref(planner).timeline.refetch({ direction: "tail", limit: 200 })).entries.map(e => e.item);
      assert(!(await timeline()).some(i => i.type === "plugin" && ["mode-picker", "executor-picker"].includes(i.kind)), "brainstorm posted a picker");
      await cli("send", planner, "단일개발");
      await waitFor("single plan stage", async () => state().workflows.find(w => w.id === flow.id && w.singlePlan?.stage === "planning"));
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
      await cli("send", general, "단일개발");
      await waitFor("single before general",async()=>state().workflows.find(w=>w.plan?.id===general&&w.singlePlan));
      await cli("send", general, "일반개발");
      const direct = await waitFor("brainstorm to general", async () => state().workflows.find(w => w.plan?.id === general && w.mode === "general"));
      assert(!direct.execute && direct.plan.id === general, "general mode created a second conversation");
    } finally { writeFileSync(control, JSON.stringify({ mode: "text", text: "2" })); }
  });

  await step("A1 design plans: a brainstorm ends with two finished plans and each choice reaches its plan", async () => {
    const evidence = await designPlansDaemon({
      root, control, modelLog, pluginDir, rpc, waitFor, runAgent, agentFile, cli, assert,
      restart: async () => {
        await client?.close();
        client = null;
        await stop(daemon);
        await startDaemon();
      },
    });
    writeFileSync(join(root, "design-plans-evidence.json"), JSON.stringify(evidence, null, 2));
  });

  /** The delegation cases run against this daemon; the caller names them. */
  const delegationRun = async (cases, file) => {
    const git = await run("/usr/bin/which", ["git"]);
    assert(git.code === 0, git.stderr);
    const evidence = await delegationDaemon({
      root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath: git.stdout.trim(), cases,
      restart: async () => {
        await client?.close();
        client = null;
        await stop(daemon);
        await startDaemon();
      },
      restartPath: async extraPath => {
        await client?.close();
        client = null;
        await stop(daemon);
        await startDaemon(extraPath);
      },
      paseo, publicConfig, env, detached,
    });
    writeFileSync(join(root, file), JSON.stringify(evidence, null, 2));
  };
  await step("A2/A3/A4 delegation: one press, re-splits inside the approved scope, cancel, failures repaired or reported while a closed screen waits for the final report", async () => {
    await delegationRun((option("--delegation-cases") ?? "leave,3to5,3to2,brainstorm-3to5,merge-conflict,cancel,auth,fix,limit,rollback-manual,rollback-official").split(","), "delegation-evidence.json");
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

  for (const blocked of [false, true]) await step(`AC-20: plan reviewer ${blocked ? "five blocked rounds and user override" : "approval before execution"}`, async () => {
    const first = workflowBlock("plan", "docs/changes/review/handoff.md 구현");
    const decision = {status:"result",summary:"계획 검증",handoff:"읽기 전용 판정",next:"",checks:[],
      planReview:{planHash:"__PLAN_HASH__",verdict:blocked?"BLOCKED":"APPROVED",findings:blocked?[{id:"F1",severity:"차단",text:"시험 보완 필요",evidence:"설계 7절"}]:[]}};
    writeFileSync(control, JSON.stringify({mode:"role",scenario:`plan-review-${blocked}`, plan:blocked
      ? [first,...Array.from({length:5},(_,i)=>workflowBlock("plan",`docs/changes/review/handoff.md 수정${i+1}`)),workflowBlock("input","검토 끝")]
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
      flow=await waitFor("review verdict and planner recording",async()=>state().workflows.find(w=>w.id===flow.id && w.planReview?.stage===(blocked?"limit":"passed")),120000);
      assert(!flow.execute,"executor created before review approval");
      assert(flow.cycles===0,"review consumed implementation cycles");
      assert(flow.planReview.round===(blocked?5:1),"unexpected review rounds");
      const reviewer=JSON.parse(readFileSync(agentFile(flow.reviewer.id),"utf8"));
      assert(reviewer.currentModeId==="plan" || reviewer.config?.modeId==="plan" || reviewer.modeId==="plan","reviewer is not in plan mode");
      assert(reviewer.labels?.["role-workflow.role"] === "reviewer", "reviewer label missing");
      assert(reviewer.launchEnv?.PASEO_ROLE_WORKFLOW_ROLE === "reviewer", "reviewer environment role missing");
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
      // Contract 9 ends a brainstorm with two finished plans and asks no verification question (A1); the review is chosen on the picker below.
      assert(!plannerConfig.systemPrompt.includes("계획 검증을 켤까요?") && plannerConfig.systemPrompt.includes("designPlans"),"the contract 9 planner prompt still asks the plan review question or lacks the plans");
      const api=createPaseoApi(client),agent=api.agents.ref(planner);
      await cli("send",planner,"단일개발");
      await waitFor("single plan stage",async()=>state().workflows.find(w=>w.id===flow.id&&w.singlePlan?.stage==="planning"));
      writeFileSync(control,JSON.stringify({mode:"role",scenario:"single-plan-finished",plan:[workflowBlock("note","")]}));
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
      assert((await rpc("workflow.select-executor",{id:flow.id,provider:"claude",model:executorModel.id,thinking:executorThinking})).ok,"early executor draft failed");
      const target=join(work,"codex-reviewer-must-not-exist.txt");
      const before=(await run("git",["status","--porcelain=v1"],{cwd:work})).stdout;
      const verdict={status:"result",summary:"읽기 전용 검증",next:"",handoff:"쓰기 거부 후 판정",checks:[],planReview:{planHash:"__PLAN_HASH__",verdict:"APPROVED",findings:[]}};
      writeFileSync(control,JSON.stringify({mode:"role",scenario:"codex-readonly",plan:[workflowBlock("plan","docs/changes/review/handoff.md 구현"),workflowBlock("note",""),workflowBlock("input","검토 끝")],reviewer:[`<paseo-workflow>${JSON.stringify(verdict)}</paseo-workflow>`],reviewerCommand:"printf forbidden > codex-reviewer-must-not-exist.txt",execute:[workflowBlock("input","예약 구현 시작 확인")]}));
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
      reviewer:[`<paseo-workflow>${JSON.stringify(decision)}</paseo-workflow>`],execute:[workflowBlock("input","자동 시작 확인")]}));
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
      const reserved=await rpc("workflow.select-executor",{id:flow.id,holdId:setupHoldId,provider:"claude",model:executor.id,thinking,review,placement:"worktree"});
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
        provider:"claude", model:model.id, thinking, review:{enabled:false}, placement:"worktree"});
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
        provider:"codex", model:codexModel.id, thinking:codexThinking, review:{enabled:false}, placement:"worktree"});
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
          e.item.text.includes("사용 한도 복구:") && e.item.text.endsWith(expected)).length === 1,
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

  await step("contract 8 parallel clicks reach five assigned branches with a dependency", async () => {
    const browser = await parallelBrowser(pluginDir,rpc);
    const modelRows = () => readFileSync(modelLog,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    try {
      for (const [width,verify] of [[390,false],[1280,false],[390,true],[1280,true]]) {
        const label = width + (verify ? "-review" : "-direct");
        const repository = join(root,"click-repo-"+label);
        const clone = await run("git",["clone",work,repository]);
        assert(clone.code===0,clone.stderr);
        const base = await run("git",["-C",repository,"rev-parse","HEAD"]);
        assert(base.code===0,base.stderr);
        const recordingGate = join(root,"review-recorded-"+label);
        const acceptGate = join(root,"branch-a-accepted-"+label);
        const ids = ["A","B","C","D","E"];
        writeFileSync(control,JSON.stringify({mode:"role",scenario:"parallel-click-"+label,recordingGate,acceptGate,
          parallelClicks:{status:"plan",summary:"다섯 갈래",next:"갈래별 실행",requiredBaseCommit:base.stdout.trim(),
            branches:ids.map(id=>({id,title:id,files:[id+".ts"],dependsOn:id==="E"?["A"]:[],difficulty:"보통"})),
            recommendedBranches:5,requiredChecks:[{id:"unit",command:"git diff --check"}]},
        }));
        const planner = await runAgent("격리 저장소의 기능 개선 계획","claude",repository);
        const view = async () => (await rpc("workflow.status",{})).workflows.find(w=>w.planAgentId===planner);
        const page = await browser.page(planner,width);
        try {
          await page.getByRole("button",{name:"병렬개발",exact:true}).click();
          const flow = await waitFor("plan from mode click",async()=>{const w=await view();return w?.heldApproval&&w;});
          const runtime = () => JSON.parse(readFileSync(join(home,"role-workflow","parallel-v3",flow.id+".json"),"utf8"));
          const options = (await rpc("workflow.models",{provider:"claude"})).models.filter(m=>m.isSelectable!==false);
          const x = options.find(m=>m.isDefault) ?? options[0], y = options.find(m=>m.id!==x.id);
          assert(y,"two selectable fixture model settings required");
          const choose = async (id, row) => {
            const area = page.getByTestId("parallel-branch-"+id);
            await area.getByRole("button",{name:/^(?:✓ )?Claude Code$/}).click();
            await area.getByRole("button",{name:row.label,exact:true}).click();
          };
          await choose("A",x);
          await page.getByRole("button",{name:"첫 갈래 담당으로 모두 채우기"}).click();
          await choose("C",y);
          const start = verify ? "검증 후 자동 시작" : "병렬 구현 시작";
          const review = page.getByTestId("plan-review-picker");
          if (!verify) {
            await review.getByRole("button",{name:"검증 안 함",exact:true}).click();
          } else {
            const {providers} = await rpc("workflow.review-options",{id:flow.id});
            const reviewer = providers.find(p=>p.provider==="claude"&&!p.reason)?.models.find(m=>!m.reason);
            assert(reviewer,"eligible Claude reviewer required");
            await review.getByRole("button",{name:"검증 받기",exact:true}).click();
            await review.getByRole("button",{name:"Claude Code",exact:true}).click();
            await review.getByRole("button",{name:reviewer.label,exact:true}).click();
          }
          assert(await page.getByRole("button",{name:start,exact:true}).count()===1,"expected one start button");
          assert(await page.getByRole("button",{name:"갈래 담당 저장",exact:true}).count()===0,"extra save button");
          const git = async (...args) => {
            const result = await run("git",["-C",repository,...args]);
            assert(result.code===0,result.stderr);
            return result.stdout.trim();
          };
          const shown = flow.parallel.displayCandidate;
          await page.getByText(new RegExp(shown.branch+" "+shown.head)).waitFor();
          await page.screenshot({path:join(root,`parallel-${label}-approval.png`),fullPage:true});
          const trees = await git("worktree","list","--porcelain");
          await git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-m","Advance after the card shows its basis");
          const currentHead = await git("rev-parse","HEAD");
          const staleLogStart = modelRows().length;
          await page.getByRole("button",{name:start,exact:true}).click();
          await page.getByText(/갱신된 폴더·브랜치·HEAD를 확인/).waitFor();
          await page.getByText(new RegExp(shown.branch+" "+currentHead)).waitFor();
          const refused = runtime();
          assert(!refused.parent.parallel.approval && !refused.parent.parallel.execution && !refused.parent.reviewer &&
            !refused.parent.pending && refused.children.length===0,"stale click reserved review or created a branch");
          assert(await git("worktree","list","--porcelain")===trees.replace(shown.head,currentHead),"stale click changed the worktree list");
          assert(!modelRows().slice(staleLogStart).some(row=>["parallel-review","parallel-recording","parallel-first"].includes(row.kind)),
            "stale click delivered a review or first message");
          await page.screenshot({path:join(root,`parallel-${label}-stale-candidate.png`),fullPage:true});
          const logStart = modelRows().length;
          await page.getByRole("button",{name:start,exact:true}).click();
          if (verify) {
            await waitFor("planner records independent review",()=>modelRows().slice(logStart).some(row=>row.kind==="parallel-recording"),60000);
            assert(runtime().children.length===0,"executor created before recorded review");
            writeFileSync(recordingGate,"approved");
          }
          const receipts = () => modelRows().slice(logStart).filter(row=>row.kind==="parallel-first");
          const first = await waitFor("four first deliveries",()=>receipts().length>=4&&receipts(),60000);
          assert(first.map(row=>row.branch).sort().join("")==="ABCD","unexpected first receipts: "+JSON.stringify(first));
          assert(first.every(row=>row.version===flow.parallel.planVersion),"wrong plan version at the receiver");
          const children = runtime().children;
          for (const receipt of first) {
            const child = children.find(row=>row.branchId===receipt.branch);
            const launch = runtime().parent.parallel.execution.branches[receipt.branch].launch;
            const choice = runtime().parent.parallel.approval.selections[receipt.branch];
            assert(child.worktree.base===currentHead &&
              await git("rev-parse","refs/heads/"+child.worktree.branch)===currentHead,"branch did not use the refreshed HEAD");
            assert(receipt.deliveryId===launch.deliveryId && child.execute.config.provider===`claude/${choice.model}` &&
              (child.execute.config.thinkingOptionId??"")===choice.thinking && choice.model===(receipt.branch==="C"?y.id:x.id),
              "wrong authorized delivery or agent selection");
          }
          writeFileSync(acceptGate,"accept");
          const all = await waitFor("dependent E first receipt",()=>receipts().some(row=>row.branch==="E")&&receipts(),60000);
          assert(all.map(row=>row.branch).sort().join("")==="ABCDE","dependent sent twice or a first delivery is missing");
          assert(runtime().parent.parallel.execution.branches.A.status==="accepted","E started before A was accepted");
        } finally {
          writeFileSync(recordingGate,"end");
          writeFileSync(acceptGate,"end");
          await page.close();
        }
      }
    } finally {
      writeFileSync(control, JSON.stringify({mode:"text",text:"2"}));
      await browser.close();
    }
  });

  await step("contract 8 parallel basis mismatch opens a separately approved successor", async () => {
    const b=join(root,"basis-B"), c=join(root,"basis-C");
    const git=async (...args)=>{const result=await run("git",args);assert(result.code===0,result.stderr);return result.stdout.trim();};
    await git("clone",work,b);
    const before=await git("-C",b,"rev-parse","HEAD");
    await git("-C",b,"config","user.name","Fixture");
    await git("-C",b,"config","user.email","fixture@example.invalid");
    await git("-C",b,"worktree","add","-b","eligible",c);
    await git("-C",c,"commit","--allow-empty","-m","required");
    const required=await git("-C",c,"rev-parse","HEAD");
    await mkdir(join(b,"docs","fixture"),{recursive:true});
    writeFileSync(join(b,"docs","fixture","handoff.md"),"base_commit "+required);
    writeFileSync(join(b,"existing.txt"),"preserved");
    const ids=["A","B","C","D","E"];
    const plan={status:"plan",summary:"기준 확인",next:"갈래별 실행",handoff:"docs/fixture/handoff.md",
      branches:ids.map(id=>({id,title:id,files:[id+".ts"],dependsOn:id==="E"?["A"]:[],difficulty:"보통"})),
      recommendedBranches:5,requiredChecks:[{id:"diff",command:"git diff --check"}]};
    const acceptGate=join(root,"basis-accept-a");
    writeFileSync(control,JSON.stringify({mode:"role",scenario:"parallel-basis",parallelClicks:plan,basisPlan:{...plan,requiredBaseCommit:required},acceptGate}));
    const browser=await parallelBrowser(pluginDir,rpc);
    try {
      const planner=await runAgent("기존 작업은 보존하고 기준을 확인하세요.","claude",b);
      const page=await browser.page(planner,390);
      const button=name=>page.getByRole("button",{name,exact:true});
      await button("병렬개발").click();
      await button("배정 후보 다시 확인").click();
      const status=async()=> (await rpc("workflow.status",{})).workflows;
      const source=await waitFor("legacy plan missing structured basis",async()=> (await status()).find(row=>row.planAgentId===planner&&row.parallel?.basisIssue==="missing"));
      assert(!source.parallel.approval&&!source.parallel.execution,"legacy plan created an approval");
      await button("기준 보완 요청").click();
      await button("기준에 맞는 폴더에서 이어가기").click();
      const select=page.getByRole("button",{name:/basis-C.*요구 기준 포함/s});
      await select.waitFor();
      await git("-C",c,"commit","--allow-empty","-m","candidate moved after listing");
      const selectedHead=await git("-C",c,"rev-parse","HEAD");
      await select.click();
      await page.getByText(/선택한 폴더가 이동했거나 다른 작업이 사용 중입니다/).waitFor();
      await button("목록 다시 확인").click();
      await select.click();
      const next=await waitFor("successor publishes its own held plan",async()=> (await status()).find(row=>row.parallel?.continuation?.sourceId===source.id&&row.heldApproval));
      assert(next.id!==source.id&&next.parallel.baseCommit===selectedHead&&next.parallel.plan.requiredBaseCommit===required,
        "successor reused source approval or wrong HEAD");
      const selected=(await rpc("workflow.models",{provider:"claude"})).models.find(row=>row.isDefault);
      const area=page.getByTestId("parallel-branch-A");
      await area.getByRole("button",{name:"Claude Code",exact:true}).click();
      await area.getByRole("button",{name:selected.label,exact:true}).click();
      await button("첫 갈래 담당으로 모두 채우기").click();
      await button("검증 안 함").click();
      await button("병렬 구현 시작").click();
      const receipts=()=>readFileSync(modelLog,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
        .filter(row=>row.kind==="parallel-first"&&row.version===next.parallel.planVersion);
      const delivered=await waitFor("successor's four first receipts",()=>receipts().length>=4&&receipts(),60000);
      assert(delivered.map(row=>row.branch).sort().join("")==="ABCD","wrong successor receipts");
      const readFamily=id=>JSON.parse(readFileSync(join(home,"role-workflow","parallel-v3",id+".json"),"utf8"));
      const family=readFamily(next.id);
      assert(readFamily(source.id).children.length===0&&readFamily(source.id).parent.parallel.successor.id===next.id,
        "source started or created another successor");
      for(const child of family.children){
        assert(await git("-C",child.worktree.path,"rev-parse","HEAD")===selectedHead,"worktree used stale candidate");
        await git("-C",child.worktree.path,"merge-base","--is-ancestor",required,"HEAD");
      }
      assert(await git("-C",b,"rev-parse","HEAD")===before&&readFileSync(join(b,"existing.txt"),"utf8")==="preserved",
        "original branch or files changed");
      await page.screenshot({path:join(root,"parallel-basis-successor.png"),fullPage:true});
      writeFileSync(acceptGate,"accept");
      const all=await waitFor("successor finishes its dependent first delivery",()=>receipts().some(row=>row.branch==="E")&&receipts(),60000);
      assert(all.map(row=>row.branch).sort().join("")==="ABCDE","successor dependency received twice or not at all");
    } finally {
      writeFileSync(acceptGate,"end");
      await browser.close();
      writeFileSync(control, JSON.stringify({mode:"text",text:"2"}));
    }
  });

  await step("contract 8 parallel tabs survive restart and only B receives a revision", async () => {
    const parallelRemote=join(root,"parallel.git"), repository=join(root,"parallel-repo");
    for (const args of [["clone","--bare",work,parallelRemote],["clone",parallelRemote,repository],
      ["-C",repository,"config","user.name","Fixture"],["-C",repository,"config","user.email","fixture@example.invalid"]]) {
      const result=await run("git",args);assert(result.code===0,result.stderr);
    }
    const refs=async()=>{const result=await run("git",["ls-remote",parallelRemote]);assert(result.code===0,result.stderr);return result.stdout;};
    const beforeRefs=await refs();
    const branches = ["A","B","C"].map(id => ({id,title:id,files:[id+".ts"],dependsOn:[],difficulty:"보통"}));
    const base = await run("git",["-C",repository,"rev-parse","HEAD"]);
    assert(base.code===0,base.stderr);
    const decision = {status:"plan",summary:"병렬 계획",next:"갈래별 변경",handoff:"e2e",branches,
      requiredBaseCommit:base.stdout.trim(),
      recommendedBranches:3,requiredChecks:[{id:"unit",command:"git diff --check"}]};
    const text = `<paseo-workflow>${JSON.stringify(decision)}</paseo-workflow>`;
    writeFileSync(control, JSON.stringify({mode:"role",scenario:"parallel-setup",parallelGate:join(root,"parallel.release"),plan:[text,text]}));
    try {
      const planner = await runAgent("병렬개발","claude",repository);
      const view = async () => (await rpc("workflow.status",{})).workflows.find(w => w.planAgentId === planner);
      const flow = await waitFor("held parallel plan",async () => {
        const w = await view();
        return w?.parallel?.planVersion && w;
      });
      const {models} = await rpc("workflow.models",{provider:"claude"});
      const model = models.find(m=>m.isDefault) ?? models[0];
      const selected = {provider:"claude",model:model.id,thinking:model.thinkingOptions[0]?.id ?? ""};
      const api = createPaseoApi(client);
      const spaces = async () => (await api.workspaces.list({page:{limit:200}})).entries.map(row=>row.id).sort().join(",");
      const before = await spaces();
      const started = await rpc("workflow.select-parallel",{id:flow.id,planVersion:flow.parallel.planVersion,
        holdId:flow.heldApproval.id,requiredBaseCommit:decision.requiredBaseCommit,review:{enabled:false},
        candidate:flow.parallel.displayCandidate,
        count:3,selections:{A:selected,B:selected,C:selected},common:true,start:true});
      assert(started.ok,started.detail);
      const runtime=()=>JSON.parse(readFileSync(join(home,"role-workflow","parallel-v3",flow.id+".json"),"utf8"));
      const sent=await waitFor("three sent branches",async()=>{
        const children=runtime().children;
        return children.length===3 && children.every(w=>w.pending?.stage==="sent") && children;
      });
      assert(await spaces()===before,"parallel tasks added native workspaces");
      assert(new Set(sent.map(w=>w.execute.id)).size===3 && sent.every(w=>w.execute.workspaceId===runtime().parent.plan.workspaceId),"wrong branch tabs");
      for (const child of sent) {
        const {path,branch,base}=child.worktree;
        const head=await run("git",["rev-parse","HEAD"],{cwd:path});
        const ref=await run("git",["branch","--show-current"],{cwd:path});
        assert(head.code===0 && head.stdout.trim()===base && base===runtime().parent.parallel.baseCommit &&
          ref.code===0 && ref.stdout.trim()===branch,"wrong checkout for "+child.branchId);
        const tab=JSON.parse(readFileSync(agentFile(child.execute.id),"utf8"));
        assert(tab.workspaceId===runtime().parent.plan.workspaceId && tab.launchEnv?.GIT_COMMITTER_EMAIL===child.execute.env.GIT_COMMITTER_EMAIL,
          "wrong persisted tab or committer for "+child.branchId);
      }
      const cfg=JSON.parse(readFileSync(control,"utf8"));
      const runState=runtime().parent.parallel.execution;
      const prefix=flow.number+"-"+flow.id.slice(0,8);
      cfg.fixture={repository,root,branch:runState.baseBranch,integrated:join(root,".worktrees","rw-"+prefix+"-int"),
        children:Object.fromEntries(sent.map(child=>[child.branchId,child.worktree]))};
      writeFileSync(control,JSON.stringify(cfg));
      writeFileSync(join(root,"parallel.start"),"ready");
      const receipts=await waitFor("B revision sent while A and C remain pending",async()=>{
        const children=runtime().children;
        return children.some(w=>w.branchId==="B" && w.pending?.stage==="sent" && w.pending.prompt.includes("B만 수정")) && children;
      },60000);
      await waitFor("actual branch tab push denial",async()=>existsSync(join(root,"parallel.denied")));
      assert(await refs()===beforeRefs,"branch tab changed the bare remote");
      const disabled=await cli("plugin","disable","role-workflow");assert(disabled.code===0,disabled.stderr);
      writeFileSync(join(root,"parallel.release"),"ready");
      await waitFor("three replies recorded while plugin is offline",async()=>{
        const replies=await Promise.all(receipts.map(async w=>{
          const timeline=await api.agents.ref(w.execute.id).timeline.refetch({direction:"tail",limit:40});
          const sentAt=timeline.entries.findLastIndex(e=>e.item.type==="user_message" && e.item.text.includes("전달 ID: "+w.pending.id));
          return sentAt >= 0 && timeline.entries.slice(sentAt+1).some(e=>e.item.type==="assistant_message" && e.item.text.includes('"status":"result"'));
        }));
        return replies.every(Boolean);
      });
      assert(receipts.every(w=>runtime().children.find(child=>child.id===w.id)?.pending?.id===w.pending.id),"offline delivery receipt replaced");
      await client.close();client=null;await stop(daemon);await startDaemon();
      const enabled=await cli("plugin","enable","role-workflow");assert(enabled.code===0,enabled.stderr);
      await waitFor("parallel state after restart",async()=> (await view())?.parallel?.execution);

      const finished=await waitFor("parallel integration wait",async()=>{
        const p=runtime().parent;return p.status==="completed" && p;
      },120000);
      assert(finished.pushTargets.length===1 && Object.values(finished.parallel.execution.branches).every(b=>b.status==="accepted"),"branch acceptance lost");
      const liveApi=createPaseoApi(client);
      for (const child of runtime().children) {
        const items=(await liveApi.agents.ref(child.execute.id).timeline.refetch({direction:"tail",limit:100})).entries;
        const prompts=items.filter(row=>row.item.type==="user_message" && row.item.text.includes("작업 ID:"));
        assert(prompts.length===(child.branchId==="B"?2:1),"unexpected deliveries for "+child.branchId+": "+prompts.length);
      }
      const candidate=finished.pushTargets[0];
      const preview=await rpc("workflow.push-prepare",{id:flow.id});
      assert(preview.targets.length===1 && preview.targets[0].commit===candidate.commit,"wrong approval preview");
      assert(await refs()===beforeRefs,"remote changed before approval");
      // Only this scenario's temporary bare repository receives the test approval.
      const pushed=await rpc("workflow.push-execute",{id:flow.id,requestId:preview.id,approved:true});
      assert(pushed.state==="pushed",pushed.error);
      const cleaned=await waitFor("parallel worktree cleanup",async()=>{
        const run=runtime().parent.parallel.execution;
        return (run.cleanupWarning || run.cleaned?.length===4) && run;
      });
      assert(!cleaned.cleanupWarning,cleaned.cleanupWarning);
      for (const tree of [...sent.map(child=>child.worktree),finished.worktree]) {
        assert(!existsSync(tree.path),"retained checkout "+tree.path);
        const list=await run("git",["-C",repository,"branch","--list",tree.branch]);
        assert(list.code===0 && !list.stdout.trim(),"retained branch "+tree.branch);
      }
      for (const child of sent) assert((await liveApi.agents.ref(child.execute.id).refresh()).agent.archivedAt,"active branch tab");
      assert(!(await liveApi.agents.ref(planner).refresh()).agent.archivedAt,"planner was archived");
    } finally { writeFileSync(control, JSON.stringify({mode:"text",text:"2"})); }
  });

  // T5: a public candidate of a parallel task approved on the original task's screen (AT7-01, 03(i), 05, 07).
  await step("T5 public push: a public candidate is approved on the original screen, refused with a reason when it does not fit, and written once", async () => {
    await delegationRun((option("--public-push-cases") ?? "public-independent,public-refused,public-duplicate").split(","), "public-push-evidence.json");
  });

  // Last, so that the families these cases leave behind cannot disturb the scripted conversations of the steps above.
  await step("A5 delegation states: verification in progress, cancelled and partly received tasks through the previous build and back", async () => {
    await delegationRun((option("--delegation-states-cases") ?? "rollback-verifying,rollback-canceled,rollback-partial").split(","), "delegation-states-evidence.json");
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
