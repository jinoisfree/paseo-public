import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseDecision,
  contextRatio,
  pushApprovalPrompt,
  stripManagedBlocks,
  automationBlock,
} from "../server/protocol.ts";

/** Reapplies the automation block the way composePrompt does: strip owned blocks, then append. */
const reapplyAutomation = (existing) => stripManagedBlocks(existing) + "\n" + automationBlock();

test("only a final validated control block may dispatch work", () => {
  const decision = {
    status: "plan",
    summary: "fix",
    next: "implement and test",
    handoff: "original goal",
  };
  assert.equal(
    parseDecision(`계획\n<paseo-workflow>${JSON.stringify(decision)}</paseo-workflow>`).status,
    "plan",
  );
  for (const text of [
    "work finished",
    `\n<paseo-workflow>${JSON.stringify(decision)}</paseo-workflow>\nmore`,
    '<paseo-workflow>{"status":"plan"}</paseo-workflow>',
  ])
    assert.throws(() => parseDecision(text));
});
test("context threshold uses current window usage and rejects missing/invalid values", () => {
  assert.equal(contextRatio({ contextWindowUsedTokens: 71, contextWindowMaxTokens: 100 }), 0.71);
  for (const usage of [
    undefined,
    {},
    { contextWindowUsedTokens: 4, contextWindowMaxTokens: 0 },
    { contextWindowUsedTokens: NaN, contextWindowMaxTokens: 100 },
  ])
    assert.equal(contextRatio(usage), null);
});

const validDecision = { status: "plan", summary: "fix", next: "implement", handoff: "goal" };
const block = (value) => `<paseo-workflow>${JSON.stringify(value)}</paseo-workflow>`;
test("final block accepts prose without a newline", () => {
  assert.equal(parseDecision(`앞 문장${block(validDecision)}`).status, "plan");
});
test("final block ignores earlier protocol examples", () => {
  assert.equal(
    parseDecision(`예시: ${block({ status: "input" })}\n${block(validDecision)}`).next,
    "implement",
  );
});
test("tag names inside JSON strings do not hide the final block", () => {
  const value = {
    ...validDecision,
    next: "mention <paseo-workflow>",
    handoff: "mention <paseo-workflow> and </paseo-workflow>",
  };
  assert.deepEqual(parseDecision(block(value)), { ...value, checks: [], remember: [] });
});
test("coordination fallback accepts a structured question and rejects a model-supplied user reply", () => {
  const question = { kind: "register", submit: { itemId: "format", targets: ["A"], payload: {
    kind: "question", text: "저장 형식을 선택하세요", options: [
      { id: "csv", label: "CSV", impact: "스프레드시트에서 엽니다." },
      { id: "json", label: "JSON", impact: "구조화 데이터를 유지합니다." },
    ],
  } } };
  const input = { ...validDecision, status: "input", coordination: question };
  assert.equal(parseDecision(block(input)).coordination.submit.payload.options[1].id, "json");
  assert.throws(() => parseDecision(block({ ...input, coordination: { ...question, replyId: "model-reply" } })));
});
test("missing, trailing, malformed, invalid and empty-next blocks are rejected", () => {
  for (const text of [
    "no tag",
    `${block(validDecision)} trailing`,
    "<paseo-workflow>{broken}</paseo-workflow>",
    block({ ...validDecision, status: "unknown" }),
    block({ ...validDecision, extra: true }),
    block({ ...validDecision, next: " " }),
    block({ ...validDecision, status: "continue", next: "" }),
  ]) {
    assert.throws(() => parseDecision(text));
  }
});

test("executor model format and the executor-model block is stripped before automation", async () => {
  const { decisionSchema } = await import("../server/protocol.ts");
  const base = { status: "plan", summary: "s", next: "n", handoff: "h" };
  for (const executorModel of ["unknown/model", "codex/has space", "codex/"])
    assert.equal(decisionSchema.safeParse({ ...base, executorModel }).success, false);
  assert.equal(decisionSchema.safeParse({ ...base, executorModel: "codex/model" }).success, true);
  assert.equal(decisionSchema.safeParse({ ...base, executorModel: "claude/model" }).success, true);
  const legacy = "\n<paseo-executor-model-v1>\nModel 4 (codex/m4)\n</paseo-executor-model-v1>";
  const reapplied = reapplyAutomation(legacy);
  assert.ok(!reapplied.includes("Model 4"));
  assert.ok(reapplied.includes("<paseo-automation-v1>"));
});

test("mode prompt offers two choices and a safe default without duplicate blocks", async () => {
  const { modeSelectPrompt } = await import("../server/protocol.ts");
  const prompt = modeSelectPrompt();
  assert.equal((prompt.match(/^- /gm) || []).length, 2);
  for (const text of [
    "일반개발",
    "연합개발",
    "paseo-role-workflow-v1",
    "paseo-automation-v1",
    "paseo-executor-model-v1",
    "답이 없으면 일반개발",
    "첫 응답을 쓰기 전에",
    "첫 메시지",
    "상태 블록을 출력하지",
    "Codex용 명령도 작성하지",
  ])
    assert.ok(prompt.includes(text));
  const reapplied = reapplyAutomation(reapplyAutomation("base") + prompt) + modeSelectPrompt();
  assert.equal((reapplied.match(/<paseo-mode-select-v1>/g) || []).length, 1);
  assert.equal((reapplied.match(/<paseo-automation-v1>/g) || []).length, 1);
});

test("thinking format accepts only bounded ids", async () => {
  const { decisionSchema } = await import("../server/protocol.ts");
  const base = { status: "plan", summary: "s", next: "n", handoff: "h" };
  for (const value of ["", "bad value", "bad/value", "x".repeat(41)])
    assert.equal(decisionSchema.safeParse({ ...base, executorThinking: value }).success, false);
  assert.equal(decisionSchema.safeParse({ ...base, executorThinking: "xhigh" }).success, true);
});
test("title parser ignores workflow strings, normalizes last line and limits length", async () => {
  const { parseTitle, titlePrompt } = await import("../server/protocol.ts");
  assert.equal(parseTitle("제목: 앞 제목\n내용\n제목:  새   제목  "), "새 제목");
  assert.equal(
    parseTitle("제목: 한국어 제목\n" + block({ ...validDecision, handoff: "제목: 내부 문자열" })),
    "한국어 제목",
  );
  assert.equal(parseTitle(block({ ...validDecision, handoff: "제목: 내부 문자열" })), null);
  assert.equal(parseTitle("없음"), null);
  assert.equal(parseTitle("제목:   "), null);
  assert.equal(parseTitle("제목: " + "가".repeat(70)).length, 60);
  assert.equal(reapplyAutomation(titlePrompt()).includes("<paseo-title-v1>"), false);
});

test("title decorations carry project, provider, role, number and progress and stay idempotent", async () => {
  const { stripTitleDecor, decorateTitle } = await import("../server/protocol.ts");
  assert.equal(stripTitleDecor(" 🟠 계획2: 🟢 실행: 계획: 제목 "), "제목");
  assert.equal(
    stripTitleDecor("🔵 G[연합:실행2]-07 🟣 ClAUDE[일반개발]-112 GPT[실행]-03 제목"),
    "제목",
  );
  assert.equal(stripTitleDecor("GPT 계획서: 실행 환경"), "GPT 계획서: 실행 환경");
  assert.equal(stripTitleDecor("C 언어 [정리]-1"), "C 언어 [정리]-1");
  for (const [provider, role, detail, expected] of [
    ["claude", null, {}, "🟠 C[AIpet]-00 제목"],
    ["claude", "plan", { number: 7, progress: "plan" }, "🟣 C[AIpet:계획]-07 제목"],
    ["codex/m", "execute", { number: 7, progress: "done" }, "🟢 G[AIpet:실행]-07 제목"],
    ["codex", null, { number: 123, progress: "pushed" }, "🔵 G[AIpet]-123 [PUSH] 제목"],
    ["codex", "execute", { number: 3, generation: 2 }, "🟠 G[AIpet:실행2]-03 제목"],
  ]) {
    detail.projectName = "AIpet";
    const actual = decorateTitle(provider, role, "제목", true, detail);
    assert.equal(actual, expected);
    assert.equal(decorateTitle(provider, role, actual, true, detail), expected);
  }
  assert.equal(
    decorateTitle("codex", "execute", "🟠 계획: 제목", false, {
      number: 4,
      projectName: "AIpet",
    }),
    "G[AIpet:실행]-04 제목",
  );
  assert.equal(decorateTitle("claude", null, "🟠 C[AIpet:계획]-02 제목", false), "제목");
  assert.equal(decorateTitle("other", null, "🟢 제목", true), "제목");
});

test("writer wait badges precede push badges and redecorate without duplicates", async () => {
  const { stripTitleDecor, decorateTitle } = await import("../server/protocol.ts");
  for (const [waitingFor, badge] of [
    [7, "07"],
    [123, "123"],
  ]) {
    const detail = { projectName: "AIpet", number: 3, waitingFor };
    const title = decorateTitle("codex", "pair", "제목", true, detail);
    assert.equal(title, `🟠 G[AIpet]-03 [#${badge} 때문에 대기] 제목`);
    assert.equal(stripTitleDecor(title), "제목");
    assert.equal(decorateTitle("codex", "pair", title, true, detail), title);
    for (const pushState of ["prepared", "running", "checking", "pushed", "failed", "unknown"]) {
      const pushed = decorateTitle("codex", "pair", title, true, { ...detail, pushState });
      assert.match(pushed, new RegExp(`\\[#${badge} 때문에 대기\\] \\[`));
      assert.equal(stripTitleDecor(pushed), "제목");
      assert.equal(decorateTitle("codex", "pair", pushed, true, { ...detail, pushState }), pushed);
    }
    for (const badges of [
      `[#${badge} 때문에 대기] [PUSH] `,
      `[PUSH] [#${badge} 때문에 대기] `,
      `[푸시 확인필요] [#${badge} 때문에 대기] [푸시 실패] [#${badge} 때문에 대기] `,
    ]) {
      assert.equal(stripTitleDecor(`🔵 G[AIpet]-03 ${badges}제목`), "제목");
      assert.equal(decorateTitle("codex", "pair", badges + "제목", true, detail), title);
    }
    assert.equal(
      decorateTitle("codex", "pair", title, true, { ...detail, waitingFor: undefined }),
      "🟠 G[AIpet]-03 제목",
    );
  }
  assert.equal(
    decorateTitle("other", null, "제목", false, { waitingFor: 7, progress: "pushed" }),
    "[#07 때문에 대기] [PUSH] 제목",
  );
});

test("project labels keep short names and abbreviate long names without breaking decoration", async () => {
  const { projectTitleLabel, decorateTitle, stripTitleDecor } =
    await import("../server/protocol.ts");
  for (const [name, expected] of [
    ["AIpet", "AIpet"],
    ["hermes-setting", "hermes-setting"],
    ["sample-development", "sample dev"],
    ["My Application Management", "My app"],
    ["  local   llm  ", "local llm"],
    ["[프로젝트]: 이름\n", "프로젝트 이름"],
    ["", "프로젝트"],
  ])
    assert.equal(projectTitleLabel(name), expected);
  for (const name of ["가".repeat(30), "🚀".repeat(30), "very_long_project_name_here"]) {
    const label = projectTitleLabel(name);
    assert.ok(Array.from(label).length <= 16);
    assert.ok(label.split(/\s+/).length <= 2);
    assert.ok(!label.includes("\uFFFD"));
  }
  for (const role of [null, "pair"]) {
    const detail = {
      projectName: "sample-development",
      number: 7,
      progress: "pushed",
      pushReview: true,
    };
    const title = decorateTitle("codex", role, "🔵 G[연합]-07 [푸시 완료] 제목", true, detail);
    assert.equal(title, "🔵 G[sample dev]-07 [PUSH] 제목");
    assert.equal(decorateTitle("codex", role, title, true, detail), title);
    assert.equal(stripTitleDecor(title), "제목");
  }
});

test("progress line is read only as a whole line outside the state block", async () => {
  const { parseProgress, progressPrompt } = await import("../server/protocol.ts");
  assert.equal(parseProgress("끝\n작업상태: 완료"), "done");
  assert.equal(parseProgress("작업상태: 계획\n본문\n작업상태:푸시  \n"), "pushed");
  assert.equal(parseProgress("작업상태: 진행\n<paseo-workflow>{}</paseo-workflow>"), "active");
  for (const text of [
    "현재 작업상태: 완료",
    "작업상태: 완료했습니다",
    "작업상태: 보류",
    '<paseo-workflow>{"summary":"\n작업상태: 완료\n"}</paseo-workflow>',
  ])
    assert.equal(parseProgress(text), null);
  assert.equal(reapplyAutomation(progressPrompt()).includes("<paseo-progress-v1>"), false);
});

test("remember remains optional and enforces item and array bounds", () => {
  assert.deepEqual(parseDecision(block(validDecision)).remember, []);
  assert.deepEqual(
    parseDecision(block({ ...validDecision, remember: ["a".repeat(500)] })).remember,
    ["a".repeat(500)],
  );
  assert.throws(() => parseDecision(block({ ...validDecision, remember: ["a".repeat(501)] })));
  assert.throws(() => parseDecision(block({ ...validDecision, remember: Array(11).fill("rule") })));
  assert.equal(
    parseDecision(block({ ...validDecision, remember: Array(10).fill("rule") })).remember.length,
    10,
  );
});
test("automation instructions show the remember field", async () => {
  const { AUTOMATION_INSTRUCTIONS } = await import("../server/protocol.ts");
  assert.ok(AUTOMATION_INSTRUCTIONS.includes('"remember":["압축 뒤에도 반드시 지킬 사항"]'));
});

test("GPT mode prompt describes the reverse assignment", async () => {
  const { modeSelectPrompt } = await import("../server/protocol.ts");
  assert.match(modeSelectPrompt("codex"), /Codex 계획·검토, Claude 실행/);
});

test("a rejected block says what was wrong with it", async () => {
  const { DecisionError } = await import("../server/protocol.ts");
  const reason = (text) => {
    try {
      parseDecision(text);
    } catch (error) {
      assert.ok(error instanceof DecisionError);
      return error.reason;
    }
    assert.fail("accepted");
  };
  const wrap = (body) => `결과입니다.\n<paseo-workflow>${body}</paseo-workflow>`;
  assert.match(reason("블록 없는 응답"), /상태 블록이 없음/);
  assert.match(reason(wrap('{"status":"result"}') + "\n덧붙임"), /맨 끝에 있지 않거나/);
  assert.match(
    reason(wrap('{"status":"result","summary":"줄\n바꿈","handoff":"h"}')),
    /JSON 형식 오류/,
  );
  assert.match(reason(wrap('{"status":"result","summary":"s"}')), /필드 오류: handoff/);
  assert.match(
    reason(wrap('{"status":"plan","summary":"s","handoff":"h","next":" "}')),
    /next가 비어/,
  );
  // An earlier example must not mask the reason the final block failed.
  assert.match(
    reason(wrap('{"status":"result","summary":"s","handoff":"h"}') + wrap("{oops")),
    /JSON 형식 오류/,
  );
});

test("note is a valid non-driving decision and the instructions distinguish it from input", async () => {
  const { AUTOMATION_INSTRUCTIONS } = await import("../server/protocol.ts");
  assert.equal(
    parseDecision(
      '<paseo-workflow>{"status":"note","summary":"현황","handoff":"유지"}</paseo-workflow>',
    ).status,
    "note",
  );
  assert.match(AUTOMATION_INSTRUCTIONS, /complete\|input\|note/);
  assert.match(AUTOMATION_INSTRUCTIONS, /사용자의 답이 있어야만 진행/);
});
test("mode prompt keeps the mode question apart from model questions", async () => {
  const { modeSelectPrompt } = await import("../server/protocol.ts");
  assert.match(modeSelectPrompt("claude"), /진행 방식 질문은 모델·추론 질문과 묶지 않는다/);
  assert.doesNotMatch(modeSelectPrompt("claude"), /세 질문/);
});

test("push approval routes pushes through the approved plugin push, never the agent shell", () => {
  const prompt = pushApprovalPrompt();
  assert.doesNotMatch(prompt, /에이전트가 직접 실행|단독 셸 명령 git -C <저장소> push|원칙의 예외/);
  for (const text of [
    "플러그인 화면에서 대상을 확인해 승인하면 플러그인이 실행한다",
    "에이전트는 git push나 같은 원격 쓰기를 직접 실행하지 않는다",
    "우회하지 않는다(-c·pushurl·GIT_CONFIG_GLOBAL 변경",
    "/push 또는 개발 작업 화면의 '푸시 대상 확인'",
    "채팅의 승인 문장만으로 푸시하지 않는다",
    "git -C <저장소> ls-remote",
    "merge-base --is-ancestor",
    "이미 원격에 반영됨",
    "강제 푸시·pull·rebase·merge로 우회하지 않고",
    "대상 커밋이 바뀌면 다시 승인받는다",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
});

test("only line-start fences hide metadata; inline backticks and nested fences do not", async () => {
  const { parseProgress, parseTitle } = await import("../server/protocol.ts");
  const { proseArtifacts } = await import("../shared/artifacts.ts");
  const inline = "마크다운에서는 ``` 세 개로 코드 블록을 엽니다.\n작업상태: 푸시";
  assert.equal(parseProgress(inline), "pushed");
  const nested = "````md\n```\n작업상태: 푸시\n```\n````\n작업상태: 완료";
  assert.equal(parseProgress(nested), "done");
  assert.equal(parseProgress("```\n작업상태: 푸시\n```"), null);
  assert.equal(parseProgress("  ~~~\n작업상태: 푸시\n~~~\n작업상태: 진행"), "active");
  assert.equal(parseTitle("```\n제목: 예시 제목\n```\n본문"), null);
  assert.equal(parseTitle("```\n제목: 예시\n```\n제목: 실제 제목"), "실제 제목");
  const target = { repository: "/repo", remote: "origin", branch: "main", commit: "a".repeat(40) };
  assert.equal(
    proseArtifacts(`인라인 \`\`\` 설명\n푸시대상: ${JSON.stringify([target])}`).pushTargets?.length,
    1,
  );
});

test("no-push completion round-trips without impersonating a push", async () => {
  const { parseProgress, decorateTitle, titleProgress, stripTitleDecor, progressPrompt } =
    await import("../server/protocol.ts");
  assert.equal(parseProgress("조사 완료\n작업상태: 푸시 불필요"), "no_push");
  assert.equal(parseProgress("```\n작업상태: 푸시 불필요\n```"), null);
  assert.equal(parseProgress("작업상태: 푸시 불필요합니다"), null);
  const title = decorateTitle("codex", null, "조사", true, { number: 1, progress: "no_push" });
  assert.match(title, /^🔵 .*\[푸시 불필요\]/u);
  assert.doesNotMatch(title, /\[PUSH\]/);
  assert.equal(titleProgress(title), "no_push");
  assert.equal(titleProgress("🔵 C[project]-01 [PUSH] 완료"), "pushed");
  assert.equal(stripTitleDecor(title), "조사");
  assert.match(progressPrompt(), /미푸시 변경/);
});

test("REQ-15.AC-03-T1 the contract 10 input status is limited to when the question tool cannot answer", () => {
  const OLD_INPUT =
    "- 사용자 정보·승인 필요, 요청이 불명확하거나 자동 진행 중단 요청으로 사용자의 답이 있어야만 진행할 수 있으면 input. next에는 필요한 질문을 쓴다.";
  for (const gated of [false, true]) {
    const ten = automationBlock(gated, 10);
    assert.ok(!ten.includes(OLD_INPUT));
    assert.match(ten, /질문 도구를 쓸 수 없거나 답 없이 끝났을 때만 input/);
    assert.match(ten, /푸시 승인 대기는 종전대로 input으로 기다린다/);
    // The rule body and its pointer live in the rules file and the work-mode block, not here.
    assert.ok(!ten.includes("00-common.md 10절"));
    assert.equal(ten.split("<paseo-workflow>").length, 2);
    // Contract 9 and older keep the previous wording.
    for (const contract of [0, 7, 9]) assert.ok(automationBlock(gated, contract).includes(OLD_INPUT), String(contract));
  }
  // The push approval wait still stops with input.
  assert.match(pushApprovalPrompt(), /승인 요청 상태에서 연합개발은 input으로 기다린다/);
});
