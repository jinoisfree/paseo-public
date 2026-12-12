// Contract 12 host messages per start choice (design-stage2 D1 `message/12/...`), from the real beginDevelopment
// submission through the plan, the review relay, the start and the first report the host answers.
// Recapture after an intended wording change and read every message before replacing the fixture:
//   cd plugin/role-workflow && env -u PASEO_ROLE_WORKFLOW_START_CONTRACT -u PASEO_ROLE_WORKFLOW_SEED \
//     node --import ./tests/test-home.mjs --import tsx tests/prompt-contract-12-capture.mjs --messages
// The progress lines below come from engine context() and fail on a wrong method or role.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SELF_RESULT_NUDGE } from "../server/start-instructions.ts";
import { startMessages12, unpack } from "./prompt-contract-12-capture.mjs";

const BASE = unpack(JSON.parse(
  await readFile(new URL("./fixtures/prompt-contract-12-base.json", import.meta.url), "utf8"),
));
const MESSAGES = (keys) => keys.filter((key) => key.startsWith("message/12/"));

test("REQ-DS2-D1-T2 contract 12 host messages per start choice equal the capture", async (t) => {
  const actual = await startMessages12(t);
  for (const [key, text] of Object.entries(actual)) {
    assert.equal(typeof BASE[key], "string", key);
    assert.equal(text, BASE[key], key);
  }
  assert.deepEqual(MESSAGES(Object.keys(actual)).sort(), MESSAGES(Object.keys(BASE)).sort(), "no captured message is missing or new");
});

test("REQ-DS2-D1-T3 each contract 12 message names the method the user chose and the recipient's role", async (t) => {
  const actual = await startMessages12(t);
  const PARALLEL = "진행 방식: 병렬개발(이 대화가 계획·하위 에이전트 구현·통합·점검) · 이 대화의 역할: ";
  // The reviewer reads the method, but the work belongs to the planning conversation.
  const PARALLEL_REVIEWER = "진행 방식: 병렬개발(계획 대화가 계획·하위 에이전트 구현·통합·점검) · 이 대화의 역할: ";
  for (const [key, text] of Object.entries(actual)) {
    const [, , name, order] = key.split("/");
    const line = text.match(/^진행 방식: .*$/mu)?.[0] ?? null;
    if (name === "solo") {
      // 단독개발 is the bare start message without the host header.
      assert.equal(text.split("\n")[0], "단독개발을 시작합니다. 진행 방식: 단독개발.", key);
      assert.equal(line, null, key);
      assert.ok(!text.includes("작업 ID:"), key);
    } else if (name.startsWith("parallel")) {
      if (order.endsWith("-reviewer")) assert.equal(line, PARALLEL_REVIEWER + "읽기 전용 계획 검증 담당", key);
      // After the start, the nudge and the push target correction go to the conversation as the one that builds.
      else if (text.includes("[병렬개발 · 시작 지시]") || text.includes(SELF_RESULT_NUDGE) || text.includes("\n이번 지시:\n푸시 대상을 받지 못했습니다: ")) {
        assert.equal(line, PARALLEL + "구현·통합·점검 담당", key);
        assert.match(text, /^상태 블록 next는 이 대화 자신의 다음 행동입니다\.$/mu, key);
      } else assert.equal(line, PARALLEL + "계획 담당", key);
      assert.ok(!order.endsWith("-execute"), `${key}: 병렬개발 creates no implementer`);
      // No message to the one conversation addresses an implementer that does not exist.
      if (order.endsWith("-plan")) assert.ok(!text.includes("구현 담당"), key);
    } else {
      const method = name === "cross-single" ? "교차개발 · 단일모델구현" : "교차개발 · 병렬모델구현(구현 담당이 같은 모델의 하위 에이전트 사용)";
      const role = order.endsWith("-execute") ? "구현·자체 시험 담당" : order.endsWith("-reviewer") ? "읽기 전용 계획 검증 담당" : "기획·설계·검증 담당";
      assert.equal(line, `진행 방식: ${method} · 이 대화의 역할: ${role}`, key);
    }
  }
  // The push target correction speaks the push request's words and asks for no verdict.
  const correction = Object.entries(actual).find(([key]) => key.startsWith("message/12/parallel-targets/") && key.endsWith("-plan") &&
    actual[key].includes("\n이번 지시:\n푸시 대상을 받지 못했습니다: "));
  assert.ok(correction, "parallel-targets: the correction was captured");
  assert.match(correction[1], /status input 상태 블록에 pushTargets\(/);
  assert.doesNotMatch(correction[1], /verdict/);
  for (const name of ["parallel", "parallel-review"])
    assert.ok(Object.entries(actual).some(([key, text]) => key.includes(`/${name}/`) && text.includes("[병렬개발 · 시작 지시]")), `${name}: start instruction`);
  assert.ok(Object.entries(actual).some(([key, text]) => key.includes("/cross-parallel/") && key.endsWith("-execute") && text.includes("하위 에이전트 배정")), "cross-parallel assignment");
});
