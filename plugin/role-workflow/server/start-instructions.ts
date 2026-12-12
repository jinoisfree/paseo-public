import type { SubagentChoice, SubagentPlan } from "../shared/subagent-plan";

/**
 * Contract 12 host messages for 단독개발·병렬개발·교차개발. The signatures are fixed; the wording below is a
 * placeholder until the instructions branch writes the full text (design-stage2 D-3).
 */
export function SOLO_START(scope: string): string {
  return `단독개발을 시작합니다. 진행 방식: 단독개발.\n\n사용자가 승인한 범위\n${scope}`;
}

export function PARALLEL_PLAN(scope: string): string {
  return `진행 방식: 병렬개발. 지금은 계획만 작성하세요(제품 파일 수정 금지).\n\n사용자가 승인한 범위\n${scope}`;
}

export function CROSS_PLAN(build: "single" | "parallel", scope: string): string {
  return `진행 방식: 교차개발 · ${build === "parallel" ? "병렬모델구현" : "단일모델구현"}.\n\n사용자가 승인한 범위\n${scope}`;
}

export function parallelRun(plan: SubagentPlan, choice: SubagentChoice, provider: "codex" | "claude"): string {
  void provider;
  return `[병렬개발 · 시작 지시] 하위 에이전트 모델 ${choice.model} · 추론 ${choice.thinking || "기본"}, 갈래 ${plan.branches.map(branch => branch.id).join(", ")}.\n\n계획의 다음 행동:`;
}

export const SELF_RESULT_NUDGE = "구현 결과를 받았습니다. 남은 통합·전체 점검·커밋을 마치고 푸시 승인을 요청하세요.";
