import { questionAdvice } from "../shared/recommendation.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import contribute from "../index.server.ts";
import { isolateOwnerHome } from "./owner-fixture.mjs";

// Captured at 8b9be06 before REQ-69E0-25 with the same combinations as prompt-contract-7-9-base.json
// (managed: role × provider through agent.create.before; current: mode × provider through composeCurrentPrompt).
const PROMPT_BASE_10 = JSON.parse(
  await readFile(new URL("./fixtures/prompt-contract-10-base.json", import.meta.url), "utf8"),
);
const PLANNING_RULE = await readFile(new URL("../rules/10-planning.md", import.meta.url), "utf8");
// The plugin README is the one that states the branch count; the repository README does not.
const README = await readFile(new URL("../README.md", import.meta.url), "utf8");
const MANAGED = { PASEO_ROLE_WORKFLOW_MANAGED: "1" };
const PROVIDERS = ["claude", "codex"];

/** Same harness as tests/managed-prompt-contract.test.mjs; the rules path differs per run and is masked. */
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
  return async ({ provider, env }) => {
    const result = await hooks.get("agent.create.before")(
      { request: { config: { provider, cwd: dir }, env } },
      { paseo: {} },
    );
    return result.config.systemPrompt.replace(/규칙 원본: "[^"]*"/u, "규칙 원본: <README>");
  };
}

test("REQ-25.AC-01-T1 contract 10 managed and current prompts equal the 8b9be06 capture", async (t) => {
  const prompt = await host(t);
  const { composeCurrentPrompt } = await import("../server/roles.ts");
  let compared = 0;
  for (const role of ["plan", "execute", "reviewer"])
    for (const provider of PROVIDERS) {
      const key = `managed/10/${role}/${provider}`;
      assert.equal(typeof PROMPT_BASE_10[key], "string", key);
      const text = await prompt({
        provider,
        env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: role, PASEO_ROLE_WORKFLOW_CONTRACT: "10" },
      });
      const base = PROMPT_BASE_10[key];
      const expected = role === "execute" ? base.replace("</paseo-role-workflow-v1>", questionAdvice + "\n</paseo-role-workflow-v1>") : base;
      assert.equal(text, expected, key);
      compared++;
    }
  for (const mode of ["undecided", "general", "federated"])
    for (const provider of PROVIDERS) {
      const key = `current/10/${mode}/${provider}`;
      assert.equal(typeof PROMPT_BASE_10[key], "string", key);
      assert.equal(
        composeCurrentPrompt(provider, undefined, mode, "<README>", "<SELECTION>", "<TITLES>", 10),
        PROMPT_BASE_10[key],
        key,
      );
      compared++;
    }
  assert.equal(compared, 12);
  assert.equal(Object.keys(PROMPT_BASE_10).length, 12);
});

test("REQ-25.AC-03-T1 branch count and ID length in the docs match the baseline judgement", async () => {
  const { MAX_BRANCHES, branchIdSchema } = await import("../shared/subagent-plan.ts");
  assert.ok(PLANNING_RULE.includes("1~6개"), "rules/10-planning.md 1~6개");
  assert.ok(README.includes("1~6개"), "README.md 1~6개");
  assert.ok(PLANNING_RULE.includes("1~8자"), "rules/10-planning.md 1~8자");
  assert.equal(MAX_BRANCHES, 6);
  assert.equal(branchIdSchema.safeParse("ABCDEFG8").success, true);
  assert.equal(branchIdSchema.safeParse("ABCDEFGH9").success, false);
  assert.equal(branchIdSchema.safeParse("").success, false);
});

test("REQ-25.AC-03-T2 branch count and ID length wording is built from the judgement constants", async () => {
  const plan = await import("../shared/subagent-plan.ts");
  const { automationBlock } = await import("../server/protocol.ts");
  assert.equal(plan.MAX_BRANCH_ID_LENGTH, 8);
  const count = `${plan.MIN_BRANCHES}~${plan.MAX_BRANCHES}개`;
  const length = `1~${plan.MAX_BRANCH_ID_LENGTH}자`;
  assert.equal(count, "1~6개");
  assert.equal(length, "1~8자");
  assert.ok(PLANNING_RULE.includes(count), "rules/10-planning.md");
  assert.ok(README.includes(count), "README.md");
  assert.ok(PLANNING_RULE.includes(length), "rules/10-planning.md");
  const block = automationBlock(false, 10);
  assert.ok(block.includes(`갈래는 ${count}, ID는 대문자로 시작하는 대문자·숫자 ${length}`), "contract 10 prompt");
  const id = "A" + "B".repeat(plan.MAX_BRANCH_ID_LENGTH - 1);
  assert.equal(plan.branchIdSchema.safeParse(id).success, true);
  assert.equal(plan.branchIdSchema.safeParse(id + "C").success, false);
});
