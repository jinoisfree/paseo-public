import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendRoleInstructions,
  composePrompt,
  executorInstructions,
  plannerInstructions,
  reviewerInstructions,
} from "../server/roles.ts";
import { DEFAULT_REVIEW_ROUNDS } from "../shared/plan-review.ts";

test("Claude receives planning and Codex receives execution instructions", () => {
  const claude = composePrompt("claude", undefined, { automated: false });
  const codex = composePrompt("codex", undefined, { automated: false });
  assert.equal(claude, appendRoleInstructions("claude"));
  assert.equal(codex, appendRoleInstructions("codex"));
  assert.equal(
    claude,
    `<paseo-role-workflow-v1>\n${plannerInstructions("Codex", false)}\n</paseo-role-workflow-v1>`,
  );
  assert.equal(
    codex,
    `<paseo-role-workflow-v1>\n${executorInstructions("Claude", false)}\n</paseo-role-workflow-v1>`,
  );
  assert.match(claude, /문제 분석·계획·검토 담당이다. 구현 실행은 별도의 Codex 대화에서 진행한다/);
  assert.match(claude, /'Codex에게 전달할 명령'/);
  assert.match(codex, /구현·검증 담당이다. 문제 분석과 구현 계획은 별도의 Claude 대화에서 준비한다/);
  assert.match(codex, /'Claude에게 전달할 결과'/);
});

test("REQ-02.AC-03-T1 the reviewer review limit comes from DEFAULT_REVIEW_ROUNDS", () => {
  const reviewer = reviewerInstructions();
  assert.ok(reviewer.includes(`기본 최대 ${DEFAULT_REVIEW_ROUNDS}회`));
  assert.ok(!reviewer.includes("최대2회"));
  const composed = composePrompt("codex", undefined, { role: "reviewer", automated: true, sharedRoles: true });
  assert.ok(composed.includes(`기본 최대 ${DEFAULT_REVIEW_ROUNDS}회`));
  assert.ok(!composed.includes("최대2회"));
});
test("preserves existing instructions, is idempotent, and replaces the role on provider change", () => {
  const claude = appendRoleInstructions("claude", "프로젝트 지침을 지켜라.");
  assert.ok(claude.startsWith("프로젝트 지침을 지켜라.\n\n"));
  assert.equal(appendRoleInstructions("claude", claude), claude);
  assert.equal(
    appendRoleInstructions("codex", claude),
    appendRoleInstructions("codex", "프로젝트 지침을 지켜라."),
  );
});
test("other providers keep their instructions unchanged", () => {
  assert.equal(appendRoleInstructions("pi", "original"), "original");
  assert.equal(appendRoleInstructions("opencode"), undefined);
});

test("connected roles hand over through the state block for either provider", async () => {
  const { composePrompt } = await import("../server/roles.ts");
  const plan = composePrompt("codex", "project rules", { role: "plan", automated: true });
  const execute = composePrompt("claude", "project rules", { role: "execute", automated: true });
  assert.match(plan, /기획설계·검증 역할/);
  assert.match(plan, /실행 지시는 상태 블록 next에만 쓴다/);
  assert.match(execute, /구현 역할/);
  assert.match(execute, /별도의 Codex 대화에서 준비한다/);
  assert.match(execute, /인계 보고와 멈춤 보고는 result로 낸다/);
  for (const text of [plan, execute]) {
    assert.ok(text.startsWith("project rules"));
    assert.ok(text.includes("<paseo-automation-v1>"));
    assert.ok(!text.includes("연합개발 전용"));
    for (const manual of ["전달할 명령", "전달할 결과", "복사하여 전달", "붙여넣으면"])
      assert.ok(!text.includes(manual), manual);
  }
  assert.equal(composePrompt("codex", plan, { role: "plan", automated: true }), plan);
  assert.equal(composePrompt("claude", plan, { role: "execute", automated: true }), execute);
});

test("unconnected conversations keep the copy-and-paste wording", async () => {
  const { composePrompt } = await import("../server/roles.ts");
  const manual = composePrompt("claude", "project rules", { automated: false });
  assert.equal(manual, appendRoleInstructions("claude", "project rules"));
  assert.match(manual, /Codex에게 전달할 명령/);
  assert.ok(!manual.includes("<paseo-automation-v1>"));
  assert.equal(composePrompt("pi", "original", { automated: true }), "original");
});

test("a mode block leads the prompt and marks every federated block as conditional", async () => {
  const { composePrompt } = await import("../server/roles.ts");
  const { modeSelectPrompt } = await import("../server/protocol.ts");
  const prompt = composePrompt("claude", "project rules", {
    role: "plan",
    automated: true,
    mode: modeSelectPrompt("claude"),
  });
  const order = [
    "project rules",
    "<paseo-mode-select-v1>",
    "<paseo-role-workflow-v1>",
    "<paseo-automation-v1>",
  ].map((marker) => prompt.indexOf(marker));
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b),
  );
  assert.ok(order.every((index) => index >= 0));
  assert.equal((prompt.match(/\[연합개발 전용\]/g) || []).length, 2);
  for (const tag of ["role-workflow", "automation"])
    assert.match(prompt, new RegExp(`<paseo-${tag}-v1>\\n\\[연합개발 전용\\]`));
  assert.equal(
    composePrompt("claude", prompt, {
      role: "plan",
      automated: true,
      mode: modeSelectPrompt("claude"),
    }),
    prompt,
  );
});

test("automated role blocks refer to role documents without embedding rule bodies", async () => {
  const { plannerInstructions, executorInstructions } = await import("../server/roles.ts");
  const plan = plannerInstructions("Codex", true);
  const execute = executorInstructions("Claude", true);
  for (const name of ["10-planning.md", "30-verification.md", "40-paseo-role-workflow.md"])
    assert.ok(plan.includes(name));
  for (const name of ["20-implementation.md", "40-paseo-role-workflow.md"])
    assert.ok(execute.includes(name));
  assert.match(plan, /제품 코드는 고치지 않는다/);
  assert.match(plan, /git push는 직접 실행하지 않고 사용자의 화면 승인으로 플러그인이 실행한다/);
  for (const prompt of [plan, execute]) {
    assert.match(prompt, /한국어로 설명한다. 전달은 호스트의 자동 작업 흐름이 담당한다/);
    assert.doesNotMatch(prompt, /핵심 수학 알고리즘|단일 세션 검증|REQ\/AC|위험도.*기준 예시/);
  }
});

// Captured at f79a8fa before REQ-69E0-15; contract 9 and older prompts must not change.
const PROMPT_BASE_7_9 = JSON.parse(
  (await import("node:fs")).readFileSync(new URL("./fixtures/prompt-contract-7-9-base.json", import.meta.url), "utf8"),
);
const MODES = ["undecided", "general", "federated"];
const PROVIDERS = ["claude", "codex"];

test("REQ-15.AC-06-T1 contract 7 and 9 current prompts equal the f79a8fa capture", async () => {
  const { composeCurrentPrompt } = await import("../server/roles.ts");
  let compared = 0;
  for (const contract of [7, 9])
    for (const mode of MODES)
      for (const provider of PROVIDERS) {
        const key = `current/${contract}/${mode}/${provider}`;
        assert.equal(typeof PROMPT_BASE_7_9[key], "string", key);
        assert.equal(
          composeCurrentPrompt(provider, undefined, mode, "<README>", "<SELECTION>", "<TITLES>", contract),
          PROMPT_BASE_7_9[key],
          key,
        );
        compared++;
      }
  assert.equal(compared, 12);
});

test("REQ-15.AC-01b-T1 contract 10 keeps the fixed plan-review and mode question wording", async () => {
  const { composeCurrentPrompt } = await import("../server/roles.ts");
  for (const provider of PROVIDERS)
    for (const mode of MODES) {
      const text = composeCurrentPrompt(provider, undefined, mode, "<README>", "<SELECTION>", "<TITLES>", 10);
      assert.ok(text.includes("위험도에 따라 자동으로 켜거나 추천하지 않는다."), `${mode}/${provider}`);
      assert.ok(
        text.includes(
          "끝낼 때는 질문 도구로 진행 방식을 선택하세요/방식 질문에 정확히 일반개발, 연합개발, 병렬개발, 개발 안 함을 제시하고, 같은 호출에 두 번째 질문 계획 검증을 켤까요?(header: 계획검증; 선택지 라벨: 켜기, 끄기)를 함께 낸다.",
        ),
        `${mode}/${provider}`,
      );
    }
  const undecided = composeCurrentPrompt("claude", undefined, "undecided", "<README>", "", "", 10);
  assert.ok(undecided.includes("질문/header: 진행 방식을 선택하세요/방식. 제목은 그대로 쓰고 설명은 제목 밖에 둔다."));
  assert.ok(undecided.includes("선택지는 정확히 브레인스토밍, 일반개발, 연합개발, 병렬개발이다."));
});

// The one sentence that points at the question rule in rules/00-common.md section 10.
const ASK_POINTER = "00-common.md 10절";
const count = (text, needle) => text.split(needle).length - 1;

test("REQ-15.AC-03-T1 contract 10 conversation prompts point at the question rule exactly once", async () => {
  const { composeCurrentPrompt } = await import("../server/roles.ts");
  for (const provider of PROVIDERS)
    for (const mode of MODES) {
      const text = composeCurrentPrompt(provider, undefined, mode, "<README>", "<SELECTION>", "<TITLES>", 10);
      assert.equal(count(text, ASK_POINTER), 1, `${mode}/${provider}`);
      assert.equal(count(text, "request_user_input_async"), provider === "codex" ? 1 : 0, `${mode}/${provider}`);
      // The rule body stays in the rules file.
      assert.ok(!text.includes("2~4개"), `${mode}/${provider}`);
    }
  for (const contract of [7, 9])
    for (const provider of PROVIDERS)
      assert.equal(
        count(composeCurrentPrompt(provider, undefined, "federated", "<README>", "", "", contract), ASK_POINTER),
        0,
      );
  // A contract 10 planner without a work-mode block carries the pointer in its role block;
  // the executor registers questions through coordination_submit and the reviewer never asks.
  const { composePrompt } = await import("../server/roles.ts");
  for (const provider of PROVIDERS) {
    const plan = composePrompt(provider, undefined, { role: "plan", automated: true, sharedRoles: true, contract: 10 });
    assert.equal(count(plan, ASK_POINTER), 1, provider);
    assert.ok(plan.indexOf(ASK_POINTER) < plan.indexOf("</paseo-role-workflow-v1>"), provider);
    assert.equal(count(plan, "request_user_input_async"), provider === "codex" ? 1 : 0, provider);
    for (const role of ["execute", "reviewer"])
      assert.equal(
        count(composePrompt(provider, undefined, { role, automated: true, sharedRoles: true, contract: 10 }), ASK_POINTER),
        0,
        `${role}/${provider}`,
      );
  }
});
