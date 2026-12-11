import { test } from "node:test";
import assert from "node:assert/strict";
import { requestsFederation, requestsWorkflowResume } from "../shared/mode-request.ts";

test("federation resume accepts affirmative mentions and trims whitespace", () => {
  for (const text of [
    "연합개발 재개해줘",
    "연합개발",
    "연합개발 계속",
    "연합개발로 다시 진행해",
    "  연합개발 계속\n",
    "먼저 테스트해줘. 연합개발 계속!",
    "질문이 있어?\n연합개발 재개해줘",
    "중지된 연합개발 다시 해줘",
    "중지했던 연합개발 재개해",
    "취소됐던 연합개발 재개",
    "멈췄던 연합개발 계속",
    "연합개발 마무리까지 진행해",
    "연합개발로 마저 해줘",
    "연합개발 마감까지 계속",
    "연합개발 진행하면서 테스트도 해줘",
    "중지됐던 연합개발 재개해",
    "취소된 연합개발 재개해",
    "멈춘 연합개발 재개해",
    "연합개발 중지 후 다시 진행해",
    "일반개발이 아니라 연합개발 계속",
  ])
    assert.equal(requestsFederation(text), true, text);
});

test("federation resume rejects questions, stops, explanations and quoted mentions", () => {
  for (const text of [
    "",
    "계속해줘",
    "연합개발 하지마",
    "연합개발이 뭐야?",
    "연합개발 중지해",
    "연합개발 말고 일반개발로 해",
    "연합개발과 일반개발 비교해줘",
    "일반개발로 해. 연합개발 계속",
    "연합개발 재개해줘?",
    "연합개발 재개해줘？",
    "연합개발 계속. 연합개발 중지해",
    "연합개발 중지시켜",
    "연합개발 취소해줘",
    "연합개발 그만해",
    "연합개발 멈춰줘",
    "연합개발 하지 마세요",
    "연합개발 하지 말아줘",
    "연합개발 마요",
    "연합개발 마세요",
    "연합개발 마라",
    "연합개발 중지",
    "연합개발 중지 하세요",
    "연합개발 그만둬",
    "연합개발 그만두자",
    "연합개발 멈추자",
    "연합개발 취소 하자",
    ...[
      "할까",
      "할지",
      "하면",
      "하려면",
      "말아",
      "마",
      "않",
      "아니",
      "금지",
      "취소",
      "그만",
      "멈춰",
      "설명",
      "차이",
      "뭔가",
    ].map((word) => `연합개발 ${word}`),
    ...['"', "'", "“", "”", "‘", "’", "`"].map((quote) => `${quote}연합개발${quote}`),
  ])
    assert.equal(requestsFederation(text), false, text);
});

test("workflow resume recognizes direct requests in each mode", () => {
  for (const text of [
    "재개",
    "  재개해 주세요!\n",
    "이 작업을 재개 부탁드립니다.",
    "일시 정지된 자동 작업을 재개해줘",
    "중지된 연합개발 다시 해줘",
    "연합개발 계속",
    "연합개발로 다시 진행해",
    "병렬개발 이어서 진행해 주세요",
    "일반개발 마저 해줘",
    "계속 진행해줘",
    "이어서 진행",
    "다시 재개해줘",
    "Please resume the workflow.",
    "Continue this task, please!",
  ])
    assert.equal(requestsWorkflowResume(text), true, text);
});

test("workflow resume ignores negatives, questions, quotations and other chat", () => {
  for (const text of [
    "",
    "연합개발",
    "아니, 재개하지 마세요.",
    "작업은 재개하지 말아줘",
    "작업 재개 말고 중지해줘",
    "재개해줘?",
    "재개해 주세요？",
    "작업을 재개할까",
    "지금 작업을 재개하면 어떻게 돼",
    "재개할 수 있나요",
    "재개해 주세요라고 했어",
    "‘재개해줘’",
    '"이 작업 재개해줘"',
    "`재개해 주세요`",
    "> 작업 재개해줘",
    "```\n작업 재개해줘\n```",
    "다음 문장을 번역해줘.\n작업 재개해줘",
    "작업 ID: example\n이번 지시:\n작업 재개해줘",
    "재개해줘. 아니, 멈춰줘.",
    "재개했습니다.",
    "작업을 재개할게요.",
    "작업 재개 방법을 알려줘",
    "재개 버튼 문구를 수정해줘",
    "다시 해줘",
    "Please don't resume the workflow.",
    "Can you resume the task?",
    'The user wrote "resume the workflow".',
  ])
    assert.equal(requestsWorkflowResume(text), false, text);
});
