import { questionAdvice, startAdviceInstruction } from "../shared/recommendation.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import contribute from "../index.server.ts";
import { createRepoProbe } from "../server/git.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain } from "./follow-up-fixture.mjs";
import { isolateOwnerHome } from "./owner-fixture.mjs";

// Captured at ed6d0d4 (REQ-DS0-01) before contract 12: what contract 11 conversations are told today.
// system/11/...: the system prompt the host's agent.create.before hook assembles.
//   planner: the user's first conversation, created while the host enrolls contract 11
//   (PASEO_ROLE_WORKFLOW_START_CONTRACT=11); it is fixed at creation, before any start choice.
//   managed/<role>: conversations the host creates for a contract 11 workflow (paseo-port env).
//   The executor and reviewer prompts are the same for both providers and are stored once.
// message/11/<case>/<n>-<role>: every message the host sent, in order, through a fake port.
// context/11/undecided/plan: the header the host would prepend while the start screen waits (nothing is sent).
// Per-run values (workflow ID, delivery IDs, temporary folders) are masked.
// Each text is stored as its lines so a later wording change shows as a line diff. Runs of lines that
// several texts share verbatim are stored once under `blocks`; a text line "@<name>" stands for that block.
const CAPTURE = JSON.parse(
  await readFile(new URL("./fixtures/prompt-contract-11-base.json", import.meta.url), "utf8"),
);
const BASE = Object.fromEntries(
  Object.entries(CAPTURE.texts).map(([key, lines]) => [
    key,
    lines.flatMap((line) => (line.startsWith("@") && Object.hasOwn(CAPTURE.blocks, line.slice(1))
      ? CAPTURE.blocks[line.slice(1)] : [line])).join("\n"),
  ]),
);
const PROVIDER_FREE = new Set(["execute", "reviewer"]);
const PROVIDERS = ["claude", "codex"];
const MANAGED = { PASEO_ROLE_WORKFLOW_MANAGED: "1", PASEO_ROLE_WORKFLOW_CONTRACT: "11" };

/** Same harness as tests/prompt-contract-10.test.mjs, with the host enrolling new work as contract 11. */
async function host(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "managed-prompt-"));
  const previous = process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
  const previousStart = process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT;
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = dir;
  // Read once when the plugin is contributed.
  process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = "11";
  isolateOwnerHome(t, dir);
  const hooks = new Map();
  let close;
  try {
    close = contribute({
      addHook: (name, fn) => {
        hooks.set(name, fn);
        return () => {};
      },
      handle: () => {},
    });
  } finally {
    if (previousStart === undefined) delete process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT;
    else process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = previousStart;
  }
  t.after(async () => {
    await close();
    if (previous === undefined) delete process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
    else process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return async ({ provider, env }) => {
    const result = await hooks.get("agent.create.before")(
      { request: { config: { provider, cwd: dir }, env } },
      { paseo: {} },
    );
    return result.config.systemPrompt.replace(/규칙 원본: "[^"]*"/u, "규칙 원본: <README>");
  };
}

async function systemPrompts(t) {
  const prompt = await host(t);
  const out = [];
  for (const provider of PROVIDERS)
    out.push([`system/11/planner/${provider}`, await prompt({ provider, env: {} })]);
  for (const role of ["plan", "execute", "reviewer"])
    for (const provider of PROVIDERS)
      out.push([
        PROVIDER_FREE.has(role) ? `system/11/managed/${role}` : `system/11/managed/${role}/${provider}`,
        await prompt({ provider, env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: role } }),
      ]);
  return out;
}

// A current-conversation delegation runs children of the planner's own product (claude in the fixture).
const CURRENT_WORKER = { provider: "claude", model: "builder", thinking: "high" };
const SEPARATE_WORKER = { provider: "codex", model: "builder", thinking: "high" };
const SCOPE = "fixture change";
const branches = (ids) => ids.map((id) => ({ id, files: [id + ".txt"], title: id, dependsOn: [], difficulty: "보통" }));

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}

/** A contract 11 job waiting on the development start screen, in a Git repository. */
async function waiting(t) {
  const f = await fixture(t, { mode: "undecided", contract: 11, probe: createRepoProbe() });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n!B.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  f.port.currentDelegationAvailable = async (id, pick) => id === "A" && (!pick || pick.model === CURRENT_WORKER.model);
  // Current delegation is offered only when child runs can be observed; no child result is read here.
  f.port.observeDelegatedChildren = async () => ({ kind: "unavailable", reason: "fixture" });
  return f;
}

async function mask(f, text) {
  const w = await f.live();
  return text
    .replaceAll(w.id, "<WORKFLOW>")
    .replaceAll(f.dir, "<CWD>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<ID>");
}

/** Every message sent so far, keyed by order and the recipient's role. */
async function messages(f, name) {
  const w = await f.live();
  const roles = new Map([[w.plan?.id, "plan"], [w.execute?.id, "execute"], [w.reviewer?.id, "reviewer"]]);
  const out = {};
  for (const [index, row] of f.sent.entries())
    out[`message/11/${name}/${index + 1}-${roles.get(row.id) ?? "unknown"}`] = await mask(f, row.prompt);
  return out;
}

const PROGRESS = /^진행 방식: .*$/mu;

const CASES = {
  simple: {
    selection: { mode: "simple", location: "current", workerChoice: null, branchDefault: null },
    plan: false,
  },
  "current-single": {
    selection: { mode: "single", location: "current", workerChoice: CURRENT_WORKER, branchDefault: null },
    plan: { riskLevel: "medium", branches: branches(["A"]) },
  },
  "current-parallel": {
    selection: { mode: "parallel", location: "current", workerChoice: CURRENT_WORKER, branchDefault: CURRENT_WORKER },
    plan: { riskLevel: "medium", branches: branches(["A", "B"]) },
  },
  "separate-single": {
    selection: { mode: "single", location: "separate", workerChoice: SEPARATE_WORKER, branchDefault: null },
    plan: {},
  },
  "separate-parallel": {
    selection: { mode: "parallel", location: "separate", workerChoice: SEPARATE_WORKER, branchDefault: SEPARATE_WORKER },
    plan: { branches: branches(["A", "B"]) },
  },
};

async function startMessages(t) {
  const out = {};
  const undecided = await waiting(t);
  assert.deepEqual(undecided.sent, [], "the start screen sends nothing");
  const w = await undecided.live();
  out["context/11/undecided/plan"] = await mask(undecided, await undecided.engine["context"](w, w.plan));
  for (const [name, { selection, plan }] of Object.entries(CASES)) {
    const f = await waiting(t);
    const reply = await f.engine.startDevelopment(f.id, {
      scope: SCOPE, reviewChoice: null, placement: "wait", requestId: "start-1", ...selection,
    });
    assert.equal(reply.ok, true, `${name}: ${reply.detail}`);
    if (plan) await answerMain(f, "plan", "plan", plan);
    Object.assign(out, await messages(f, name));
  }
  return out;
}

test("REQ-DS0-01.AC-01-T0 the capture expands every shared block and leaves no reference unresolved", () => {
  const used = new Set();
  for (const lines of Object.values(CAPTURE.texts))
    for (const line of lines) if (line.startsWith("@")) used.add(line.slice(1));
  assert.deepEqual([...used].sort(), Object.keys(CAPTURE.blocks).sort());
  for (const text of Object.values(BASE)) assert.ok(!/^@/mu.test(text));
});

test("REQ-DS0-01.AC-01-T1 contract 11 system prompts equal the ed6d0d4 capture", async (t) => {
  const actual = await systemPrompts(t);
  for (const [key, text] of actual) {
    assert.equal(typeof BASE[key], "string", key);
    let expected = BASE[key];
    if (key.startsWith("system/11/planner/"))
      expected = expected.replace(/첫 선택은 호스트의 개발 시작 화면[^\n]*/u, line => line + "\n" + startAdviceInstruction(11));
    if (key === "system/11/managed/execute")
      expected = expected.replace("</paseo-role-workflow-v1>", questionAdvice + "\n</paseo-role-workflow-v1>");
    assert.equal(text, expected, key);
  }
  assert.equal(actual.length, 8);
  const expected = Object.keys(BASE).filter((key) => key.startsWith("system/"));
  assert.deepEqual([...new Set(actual.map(([key]) => key))].sort(), expected.sort(), "no captured prompt is missing or new");
});

test("REQ-DS0-01.AC-01-T2 contract 11 host messages per start choice equal the ed6d0d4 capture", async (t) => {
  const actual = await startMessages(t);
  for (const [key, text] of Object.entries(actual)) {
    assert.equal(typeof BASE[key], "string", key);
    assert.equal(text, BASE[key], key);
  }
  const expected = Object.keys(BASE).filter((key) => !key.startsWith("system/"));
  assert.deepEqual(Object.keys(actual).sort(), expected.sort(), "no captured message is missing or new");
});

test("REQ-DS0-01.AC-01-T3 the progress and role line each contract 11 conversation is told", async (t) => {
  const actual = await startMessages(t);
  const lines = Object.fromEntries(
    Object.entries(actual).map(([key, text]) => [key, text.match(PROGRESS)?.[0] ?? null]),
  );
  assert.deepEqual(lines, {
    // Never sent: the header falls back to the federated label while the mode is undecided.
    "context/11/undecided/plan": "진행 방식: 연합개발 · 이 대화의 역할: 기획·설계·검증 담당",
    // Simple development is a bare instruction without the host header.
    "message/11/simple/1-plan": null,
    "message/11/current-single/1-plan": "진행 방식: 현재 계획 대화의 단일 위임 개발 · 이 대화의 역할: 기획·설계·검증 담당",
    "message/11/current-single/2-plan": "진행 방식: 현재 계획 대화의 단일 위임 개발 · 이 대화의 역할: 하위 에이전트 배정·통합 지휘 담당",
    "message/11/current-parallel/1-plan": "진행 방식: 현재 계획 대화의 병렬 위임 개발 · 이 대화의 역할: 기획·설계·검증 담당",
    "message/11/current-parallel/2-plan": "진행 방식: 현재 계획 대화의 병렬 위임 개발 · 이 대화의 역할: 하위 에이전트 배정·통합 지휘 담당",
    "message/11/separate-single/1-plan": "진행 방식: 연합개발 · 이 대화의 역할: 기획·설계·검증 담당",
    "message/11/separate-single/2-execute": "진행 방식: 연합개발 · 이 대화의 역할: 구현·자체 시험 담당",
    "message/11/separate-parallel/1-plan": "진행 방식: 병렬개발(연합개발 · 구현 담당이 갈래마다 하위 에이전트 사용) · 이 대화의 역할: 기획·설계·검증 담당",
    "message/11/separate-parallel/2-execute": "진행 방식: 병렬개발(연합개발 · 구현 담당이 갈래마다 하위 에이전트 사용) · 이 대화의 역할: 구현·자체 시험 담당",
  });
});
