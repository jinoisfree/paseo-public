import { claudeAlias, type SubagentChoice, type SubagentPlan } from "../shared/subagent-plan";
import { BRANCH_GUIDE, PUSH_TARGETS_SPEC, WRITE_EDIT_RULE } from "./protocol";

/** 병렬개발's push request: push targets in an input block and the self check in the body, no final review record. */
const SELF_PUSH_REQUEST = `구현·통합·자체 점검·커밋을 마치면 status input 상태 블록에 ${PUSH_TARGETS_SPEC}를 넣어 보고하세요. 본문에 자체 점검으로 확인한 내용을 적으세요. 호스트가 푸시 승인 카드를 띄우고, 푸시가 끝난 뒤에는 추가 보고가 필요 없습니다.`;

/**
 * Contract 12 host messages for 단독개발·병렬개발·교차개발 (design-stage2 D-3). Each names its method on a
 * '진행 방식:' line, which picks the matching section of the first conversation's system prompt. In the
 * one-conversation methods no sentence addresses another conversation: the state block's next is the
 * conversation's own next action.
 */
export function SOLO_START(scope: string): string {
  return `단독개발을 시작합니다. 진행 방식: 단독개발.
이 대화가 아래 범위를 처음 설정한 모델·추론으로 직접 조사·구현·자체 점검하고 커밋하세요. 계획 검증과 상태 블록 인계는 없으며 paseo-role-workflow-v1, paseo-automation-v1 블록은 적용하지 않습니다.
커밋을 마치면 저장소·원격·브랜치·전체 커밋을 '푸시대상: [{"repository":"…","remote":"…","branch":"…","commit":"…"}]' 한 줄로 보고하고, 같은 답에 '푸시 승인을 기다립니다.'라고 적은 뒤 사용자의 화면 승인을 기다리세요. git push는 직접 실행하지 않습니다.

사용자가 승인한 범위
${scope}`;
}

export function PARALLEL_PLAN(scope: string): string {
  return `진행 방식: 병렬개발. 지금은 계획만 작성하세요(제품 파일 수정 금지).
plan 상태 블록에 branches(갈래와 담당 파일)와 필요하면 sharedFiles(이 대화만 고칠 공유 파일)를 넣으세요. 갈래 나누기: ${BRANCH_GUIDE}. 모델 이름은 계획에 적지 않습니다.
계획이 정해지면 호스트가 하위 에이전트 모델·추론을 담은 시작 지시를 이 대화에 보냅니다. 계획 검증을 켰다면 다른 모델의 검증을 통과한 뒤 시작 지시가 도착합니다. 상태 블록 next는 이 대화 자신의 다음 행동입니다.

사용자가 승인한 범위
${scope}`;
}

export function CROSS_PLAN(build: "single" | "parallel", scope: string): string {
  const branches = build === "parallel"
    ? ` plan에 branches(갈래와 담당 파일)를 넣으세요. 갈래 나누기: ${BRANCH_GUIDE}. 구현 담당은 자기와 같은 모델·추론의 하위 에이전트로 갈래를 동시에 구현합니다. 모델 이름은 계획에 적지 않습니다.`
    : "";
  return `진행 방식: 교차개발 · ${build === "parallel" ? "병렬모델구현" : "단일모델구현"}. 이 대화는 기획·설계·검증 담당이며 제품 코드를 고치지 않습니다.
계획을 작성하세요. 계획은 시작 화면에서 고른 별도 구현 담당에게 전달되며(계획 검증을 켰다면 다른 모델의 검증을 통과한 뒤), 상태 블록 next에는 구현 담당이 그대로 실행할 지시를 씁니다.${branches}

사용자가 승인한 범위
${scope}`;
}

/** Put before the plan's next in the start instruction 병렬개발 sends to the same conversation. */
export function parallelRun(plan: SubagentPlan, choice: SubagentChoice, provider: "codex" | "claude"): string {
  const alias = provider === "claude" ? claudeAlias(choice.model) : null;
  const model = `${choice.model}${alias && alias !== choice.model ? ` (Agent model: ${alias})` : ""}`;
  const tool = provider === "claude" ? "Agent 도구(model은 별칭, effort)" : "spawn_agent(model, reasoning_effort)";
  return [
    "[병렬개발 · 시작 지시] 이 대화가 지금부터 구현합니다. 호스트는 하위 에이전트를 추적하지 않습니다.",
    `하위 에이전트 모델·추론(모든 갈래 공통, 사용자가 시작 화면에서 고름): ${model} · 추론 ${choice.thinking || "기본"}. 도구: ${tool}.`,
    "선행 갈래가 없는 갈래는 하위 에이전트를 한꺼번에 띄워 동시에 진행하고, 선행이 있는 갈래는 선행이 끝나는 즉시 띄웁니다.",
    ...plan.branches.map(branch =>
      `- ${branch.id} ${branch.title}${branch.dependsOn.length ? ` · 선행 ${branch.dependsOn[0]} 완료 뒤` : ""}\n  담당 파일: ${branch.files.join(", ")}`),
    plan.sharedFiles.length ? `이 대화만 고치는 공유 파일: ${plan.sharedFiles.join(", ")}` : "",
    `각 하위 에이전트 지시에 다음 규칙을 그대로 넣으세요: ${WRITE_EDIT_RULE}(perl·python·sed·cp·mv·리다이렉션·git checkout/restore 포함). 커밋·푸시하지 않는다.`,
    `갈래 나누기: ${BRANCH_GUIDE}. 이 기준으로 계획을 고쳐야 하면 하위 에이전트를 띄우기 전에 새 plan을 내세요.`,
    `하위 에이전트가 끝나면 이 대화가 직접 전체 diff 확인·통합·전체 검사·커밋을 합니다. ${SELF_PUSH_REQUEST} 호스트는 계획 범위 밖 변경 파일을 경고로만 기록합니다.`,
    "상태 블록 next는 이 대화 자신의 다음 행동입니다(받을 다른 담당이 없습니다). 계획을 바꿔야 하면 새 plan을 내고, 사용자 답 없이 이어갈 일이 남으면 continue의 next에 자기 다음 행동을 쓰세요.",
  ].filter(Boolean).join("\n") + "\n\n계획의 다음 행동:";
}

export const SELF_RESULT_NUDGE = `구현 결과를 받았습니다. ${SELF_PUSH_REQUEST} 푸시할 변경이 없으면 pushTargets 없이 complete로 끝내세요.`;
