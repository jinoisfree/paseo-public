import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import contribute from "../index.server.ts";
import { isolateOwnerHome } from "./owner-fixture.mjs";

const MANAGED = { PASEO_ROLE_WORKFLOW_MANAGED: "1" };
// Captured from base_commit 00319cf (before the contract env existed) with the same cases below.
const BASE = JSON.parse(
  await readFile(new URL("./fixtures/managed-prompt-contract-base.json", import.meta.url), "utf8"),
);
const BASE_CASES = {
  "execute/claude": { provider: "claude", env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: "execute" } },
  "execute/codex": {
    provider: "codex",
    systemPrompt: "프로젝트 지침 원문",
    env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: "execute" },
  },
  "plan/claude": { provider: "claude", env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: "plan" } },
};

/** Runs the host's agent.create.before hook; the rules path differs per run and is masked. */
async function host(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "managed-prompt-"));
  const previous = process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = dir;
  isolateOwnerHome(t, dir);
  const hooks = new Map();
  const close = contribute({
    addHook: (name, fn) => {
      hooks.set(name, fn);
      return () => {};
    },
    handle: () => {},
  });
  t.after(async () => {
    await close();
    if (previous === undefined) delete process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
    else process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return async ({ provider, systemPrompt, env }) => {
    const result = await hooks.get("agent.create.before")(
      {
        request: {
          config: { provider, cwd: dir, ...(systemPrompt ? { systemPrompt } : {}) },
          env,
        },
      },
      { paseo: {} },
    );
    return result.config.systemPrompt.replace(/규칙 원본: "[^"]*"/u, "규칙 원본: <README>");
  };
}

const CONTRACT_8_AND_LATER = [
  "subagentRuns",
  "coordination_submit",
  "branches(",
  "followUpReview",
  "호스트가 관리하는 다른 담당 대화(계획·구현·검증 담당)",
];

test("REQ-02.AC-01-T1 a contract 10 executor is assembled with the contract 10 automation block", async (t) => {
  const prompt = await host(t);
  for (const provider of ["claude", "codex"]) {
    const text = await prompt({
      provider,
      env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: "execute", PASEO_ROLE_WORKFLOW_CONTRACT: "10" },
    });
    assert.match(text, /구현 역할/);
    assert.ok(text.includes("subagentRuns"), provider);
    assert.ok(text.includes("coordination_submit"), provider);
    assert.ok(
      text.includes("너는 호스트가 관리하는 다른 담당 대화(계획·구현·검증 담당)를 직접 실행하거나"),
      provider,
    );
    assert.ok(!text.includes("너는 다른 에이전트를 직접 실행하거나 메시지를 보내지 않는다."), provider);
  }
});

test("REQ-02.AC-02-T1 contract 7 keeps its wording and a missing contract keeps the base prompt", async (t) => {
  const prompt = await host(t);
  const seven = await prompt({
    provider: "codex",
    env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: "execute", PASEO_ROLE_WORKFLOW_CONTRACT: "7" },
  });
  assert.ok(seven.includes("첫 plan은 호스트가 보관했다가 사용자의 화면 승인이나 미리 한 예약에 따라 전달한다."));
  for (const phrase of CONTRACT_8_AND_LATER) assert.ok(!seven.includes(phrase), phrase);
  for (const [name, input] of Object.entries(BASE_CASES))
    assert.equal(await prompt(input), BASE[name], name);
});

// Captured at f79a8fa before REQ-69E0-15 with the same host() harness.
const PROMPT_BASE_7_9 = JSON.parse(
  await readFile(new URL("./fixtures/prompt-contract-7-9-base.json", import.meta.url), "utf8"),
);

test("REQ-15.AC-06-T1 contract 7 and 9 managed prompts equal the f79a8fa capture", async (t) => {
  const prompt = await host(t);
  let compared = 0;
  for (const contract of ["7", "9"])
    for (const role of ["plan", "execute", "reviewer"])
      for (const provider of ["claude", "codex"]) {
        const key = `managed/${contract}/${role}/${provider}`;
        assert.equal(typeof PROMPT_BASE_7_9[key], "string", key);
        const text = await prompt({
          provider,
          env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: role, PASEO_ROLE_WORKFLOW_CONTRACT: contract },
        });
        assert.equal(text, PROMPT_BASE_7_9[key], key);
        compared++;
      }
  assert.equal(compared, 12);
});
