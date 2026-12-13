// The owner's "새 작업 시작 방식" setting (startContract): stored in owner/policy.json, read when each new conversation
// is created, overridden by PASEO_ROLE_WORKFLOW_START_CONTRACT=11|12, and never applied to work already enrolled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import contribute from "../index.server.ts";
import { OwnerPolicyStore } from "../server/owner-policy.ts";
import { ownerPolicySchema } from "../shared/owner-policy.ts";
import { settingsSchema, status as statusRpc } from "../shared/contracts.ts";
import { recommendedSettings } from "../shared/recommended.ts";
import { configureFixture, isolateOwnerHome } from "./owner-fixture.mjs";

const V7 = "<paseo-work-mode-v7>";

test("SC-01 the start setting is recommended 'current', a missing key reads 'current', and only current|12 are accepted", async () => {
  const raw = JSON.parse(await readFile(new URL("../shared/presets/recommended.json", import.meta.url), "utf8"));
  assert.equal(raw.roleWorkflow.startContract, "current");
  assert.equal(recommendedSettings.startContract, "current");
  assert.equal(settingsSchema.parse({}).startContract, "current");
  assert.equal(settingsSchema.parse({ startContract: "12" }).startContract, "12");
  for (const value of ["11", 12, "10", ""]) assert.equal(settingsSchema.safeParse({ startContract: value }).success, false, String(value));
});

test("SC-02 the start setting round-trips through the owner policy and the recommended value is not stored", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "start-setting-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "owner/policy.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, revision: 3, roleWorkflow: { maxTurns: 40 }, notifications: {},
    decisions: { roleWorkflow: { date: "2026-12-13" }, notifications: { date: "2026-12-13" } } }));
  const store = new OwnerPolicyStore(file);
  const old = await store.load();
  assert.equal(old.error, null);
  assert.equal(old.settings.startContract, "current");
  await store.save({ ...old.settings, startContract: "12" }, 3);
  const policy = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(policy.roleWorkflow, { maxTurns: 40, startContract: "12" });
  assert.equal(ownerPolicySchema.safeParse(policy).success, true);
  const reread = await new OwnerPolicyStore(file).load();
  assert.equal(reread.error, null);
  assert.equal(reread.settings.startContract, "12");
  await store.save({ ...reread.settings, startContract: "current" }, 4);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).roleWorkflow, { maxTurns: 40 }, "the recommended value is not stored");
});

/** A contributed host with the given start environment; `create` runs the three creation hooks for one conversation. */
async function host(t, startEnv) {
  const dir = await mkdtemp(path.join(tmpdir(), "start-setting-host-"));
  const keys = ["PASEO_ROLE_WORKFLOW_STATE_DIR", "PASEO_ROLE_WORKFLOW_START_CONTRACT"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = dir;
  if (startEnv === undefined) delete process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT;
  else process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = startEnv;
  isolateOwnerHome(t, dir);
  const hooks = new Map();
  const rpcs = new Map();
  let close;
  try {
    close = contribute({ addHook: (name, fn) => { hooks.set(name, fn); return () => {}; }, handle: (c, fn) => rpcs.set(c.name, fn) });
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });
  const agents = new Map();
  const context = { paseo: {
    providers: { listAvailable: async () => ({ providers: [{ provider: "claude", available: true }, { provider: "codex", available: true }] }),
      listModels: async () => ({ models: [{ id: "fixture" }] }) },
    agents: { ref: id => ({ refresh: async () => ({ agent: agents.get(id) }) }) },
    workspaces: { ref: id => ({ refresh: async () => ({ projectId: "project", name: id }) }) },
  } };
  const create = async id => {
    const agent = { id, provider: "claude", cwd: dir, title: id, status: "idle", pendingPermissions: [],
      workspaceId: `workspace-${id}`, parentAgentId: null, archivedAt: null };
    agents.set(id, agent);
    const response = await hooks.get("agent.create.before")({ request: { config: { provider: "claude", cwd: dir }, initialPrompt: "첫 요청" } }, context);
    await hooks.get("agent.open.before")({ request: { agentId: id, env: response.env, reason: "create" } }, context);
    await hooks.get("agent.create.after")({ agent }, context);
    return response.config.systemPrompt;
  };
  const status = () => rpcs.get("workflow.status")({}, context);
  const workflow = async id => (await status()).workflows.find(w => w.planAgentId === id);
  const choose = async value => {
    const { settings } = await status();
    const saved = await configureFixture(rpcs, context, { ...settings, startContract: value });
    assert.equal(saved.settings.startContract, value);
  };
  return { create, workflow, choose, status };
}

test("SC-03 the setting applies to conversations created after it is saved, without a restart, and never to enrolled work", async t => {
  const h = await host(t, undefined);
  const initial = statusRpc.output.parse(await h.status());
  assert.equal(initial.settings.startContract, "current");
  assert.equal(initial.startContractOverride, null);
  const before = await h.create("before");
  assert.equal((await h.workflow("before")).contract, 10);
  assert.doesNotMatch(before, new RegExp(V7));

  await h.choose("12");
  const fresh = await h.create("fresh");
  const enrolled = await h.workflow("fresh");
  assert.equal(enrolled.contract, 12);
  assert.equal(enrolled.mode, "undecided");
  // The prompt and the enrollment come from the same decision.
  assert.match(fresh, new RegExp(V7));
  assert.equal((await h.workflow("before")).contract, 10, "work enrolled before the change keeps its contract");

  await h.choose("current");
  const after = await h.create("after");
  assert.equal((await h.workflow("after")).contract, 10);
  assert.doesNotMatch(after, new RegExp(V7));
  assert.equal((await h.workflow("fresh")).contract, 12, "work enrolled as contract 12 stays contract 12");
  assert.equal((await h.workflow("fresh")).mode, "undecided");
});

test("SC-04 the start environment wins over the setting; any other value leaves the setting in charge", async t => {
  for (const [env, setting, contract, override] of [
    ["11", "12", 11, 11], ["12", "current", 12, 12], ["13", "12", 12, null], ["13", "current", 10, null],
  ]) {
    const h = await host(t, env);
    if (setting !== "current") await h.choose(setting);
    const state = statusRpc.output.parse(await h.status());
    assert.equal(state.startContractOverride, override);
    assert.equal(state.settings.startContract, setting);
    const prompt = await h.create(`agent-${env}-${setting}`);
    const w = await h.workflow(`agent-${env}-${setting}`);
    assert.equal(w.contract, contract, `${env}/${setting}`);
    assert.equal(prompt.includes(V7), contract === 12, `${env}/${setting}`);
  }
});
