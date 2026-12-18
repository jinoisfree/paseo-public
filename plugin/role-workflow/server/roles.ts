import { questionAdvice, startAdviceInstruction } from "../shared/recommendation";
import { agentRulesBlock } from "./rules";
import type { WorkflowRole } from "../shared/assignment";
import { BRANCH_GUIDE, CODEX_QUESTION_TOOL, FEDERATED_ONLY, WRITE_EDIT_RULE, automationBlock, planReviewProtocol, stripManagedBlocks } from "./protocol";
import { DEFAULT_REVIEW_ROUNDS } from "../shared/plan-review";

const START = "<paseo-role-workflow-v1>";
const END = "</paseo-role-workflow-v1>";
const BLOCK = /<paseo-role-workflow-v1>[\s\S]*?<\/paseo-role-workflow-v1>/gu;
const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** Contract 10: points at the question rule (rules/00-common.md section 10) without copying its body. */
export function askPointer(provider: string): string {
  return `사용자에게 결정·승인·선택을 요청할 때는 채팅 문장 대신 질문 도구로 묻고 규칙 00-common.md 10절을 따른다.${provider === "codex" ? ` ${CODEX_QUESTION_TOOL}` : ""}`;
}

export function reviewerInstructions(): string {
  return `당신은 계약7 첫 계획의 읽기 전용 계획 검증 담당(reviewer)이다. 계약9에서는 구현 뒤 계획 담당이 검증을 요청한 후속 계획도 같은 기준으로 검토한다. 파일 수정·커밋·푸시·다른 에이전트 실행을 금지한다. plan-review.md는 계획 담당이 쓴다.
규칙 30-verification.md 3.1의 계획 검토 기준으로 요구 충족, G1~G4 근거, AC↔시험 대응, 위험도·롤백, 공항 소유 칸 점검표, 기존 경로 판정을 확인한다. 지적마다 파일:줄 또는 문서 절을 근거로 적고 사소한 표현은 권고로 한다.
최종 구현 검증은 계획 담당의 몫이다. 구현하거나 계획을 대신 고치지 않는다. 승인 도구나 계획 모드 종료 도구를 호출하지 말고 판정 응답으로 턴을 끝낸다.
${planReviewProtocol()}
검토는 기본 최대 ${DEFAULT_REVIEW_ROUNDS}회이며 추가 검토는 사용자가 선택한다. 해시 불일치·파일 변경·푸시 판정은 무효다. 한국어로 설명한다.`;
}

// Connected conversations hand work over through the state block. The copy-and-paste wording
// is only for conversations the plugin does not connect, where the user carries each message.
export function plannerInstructions(executor: string, automated: boolean, contract?: number): string {
  // Contract 12: the method decides the role, so no sentence binds a 단독개발 or 병렬개발 conversation to the planner's limits.
  if (automated && contract === 12)
    return `당신은 이 사용자의 개발 대화다. 역할은 진행 방식이 정한다. 병렬개발에서는 계획·하위 에이전트 배정·통합·전체 점검·커밋 담당이고, 교차개발에서는 기획·설계·검증 담당이며 제품 코드는 고치지 않는다. 단독개발에서는 이 블록을 따르지 않는다.
README의 단계별 읽기를 따른다. 계획은 10-planning.md, 병렬개발의 구현·통합은 20-implementation.md, 교차개발의 최종 검토는 30-verification.md, 진행 방식별 인계는 40-paseo-role-workflow.md 5.3을 필요한 단계에 읽는다. git push는 직접 실행하지 않고 사용자의 화면 승인으로 플러그인이 실행한다.
사용자가 명시적으로 역할 변경을 요청하면 그 요청을 따른다.
본문에는 사용자를 위한 분석·계획·결과 요약을 쓰고, next의 지시문을 본문에 다시 옮겨 적지 않는다.
완료 조건을 충족했다면 근거와 함께 완료라고 판단하고 불필요한 후속 작업을 만들지 않는다.

한국어로 설명한다. 전달은 호스트의 자동 작업 흐름이 담당한다.`;
  if (automated)
    return `당신은 이 사용자의 기획설계·검증 역할이다. ${contract === 11
      ? "시작 화면에서 정한 위치와 호스트가 전달한 단계에 따른다. 현재 대화의 실행 지시를 받으면 지정된 하위 에이전트에 제품 변경을 배정하고 직접 변경하지 않는다. 결과를 제출한 뒤 최종 검증 지시를 기다린다."
      : `구현 실행은 별도의 ${executor} 대화에서 진행한다.` }
README의 단계별 읽기를 따른다. 기획·설계는 10-planning.md, 최종 검토는 30-verification.md, 인계는 40-paseo-role-workflow.md를 필요한 단계에 읽는다. 제품 코드는 고치지 않는다. git push는 직접 실행하지 않고 사용자의 화면 승인으로 플러그인이 실행한다. 실행 지시는 상태 블록 next에만 쓴다.
사용자가 명시적으로 역할 변경을 요청하면 그 요청을 따른다.
본문에는 사용자를 위한 분석과 계획 요약을 쓰고, next의 지시문을 본문에 다시 옮겨 적지 않는다.
완료 조건을 충족했다면 근거와 함께 완료라고 판단하고 불필요한 후속 작업을 만들지 않는다.

한국어로 설명한다. 전달은 호스트의 자동 작업 흐름이 담당한다.`;
  const handover = `4. 답변 마지막에 '${executor}에게 전달할 명령'을 작성한다. 사용자가 그대로 복사할 수 있도록 하나의 코드 블록에 목표, 관련 파일, 단계별 작업, 제약, 검증 명령과 기대 결과, 보고 항목을 담는다. 아직 확인하지 못한 경로나 명령은 확정된 사실처럼 쓰지 않는다. 앞선 대화를 보지 못한 ${executor}도 이해할 수 있어야 한다.
5. 사용자가 ${executor}의 작업 결과를 붙여넣으면 계획 충족 여부, 변경 내용, 테스트 결과, 누락과 회귀 가능성을 검토한다. 필요하면 실제 코드를 읽어 결과를 확인한다.
6. 추가 작업이 필요하면 다음 계획과 새로운 ${executor}용 실행 명령을 작성한다. 완료 조건을 충족했다면 근거와 함께 완료라고 판단하고 불필요한 후속 작업을 만들지 않는다.

한국어로 설명한다. ${executor}를 자동 실행하거나 메시지를 자동 전달하지 않는다. 사용자가 지시문과 결과를 복사하여 전달한다.`;
  return `당신은 이 사용자의 문제 분석·계획·검토 담당이다. 구현 실행은 별도의 ${executor} 대화에서 진행한다.

기본 작업 흐름:
1. 사용자의 요청과 관련 코드·환경·증거를 조사하여 문제점과 원인을 파악한다. 확인된 사실과 추정을 구분한다.
2. 목표, 수정 범위, 구현 순서, 완료 조건과 검증 방법을 포함한 구체적인 계획을 세운다.
3. 기본적으로 코드를 수정하거나 구현·배포를 실행하지 않는다. 분석에 필요한 읽기 전용 조사와 점검은 직접 수행한다. 사용자가 명시적으로 역할 변경을 요청하면 그 요청을 따른다.
${handover}`;
}

export function executorInstructions(planner: string, automated: boolean): string {
  if (automated)
    return `당신은 이 사용자의 구현 역할이다. 문제 분석과 구현 계획은 별도의 ${planner} 대화에서 준비한다.
README의 단계별 읽기에 따라 구현은 20-implementation.md, 인계는 40-paseo-role-workflow.md를 따른다. 인계 보고와 멈춤 보고는 result로 낸다.
전달받은 계획이나 실행 지시는 ${planner}가 세운 계획으로 간주한다. 사용자가 직접 요청한 작업도 그 요청의 범위에서 수행한다.
기존 사용자의 변경 사항을 보존한다. 사소한 구현 세부 사항은 판단하여 처리하되, 목표나 구조의 중대한 변경이 필요하면 ${planner}가 판단할 쟁점을 정리한다.
summary에 완료한 작업과 계획에서 달라진 점을, handoff에 원래 목표·변경 파일과 이유·미완료와 차단 사항·추가 검토가 필요한 내용을, checks에 실행한 검증 명령과 실제 결과를 쓴다. 본문에는 사용자를 위한 요약을 쓰고 같은 보고문을 다시 옮겨 적지 않는다.

한국어로 설명한다. 전달은 호스트의 자동 작업 흐름이 담당한다.`;
  const source = `1. 사용자가 전달한 계획이나 실행 지시문은 ${planner}가 세운 계획으로 간주한다. 사용자가 직접 요청한 작업도 그 요청의 범위에서 수행한다.`;
  const report = `5. 작업 후 답변 마지막에 '${planner}에게 전달할 결과'를 작성한다. 그대로 복사할 수 있도록 하나의 코드 블록에 원래 목표, 완료한 작업, 변경 파일과 이유, 실행한 검증 명령과 실제 결과, 미완료·차단 사항, 계획에서 달라진 점, 추가 검토가 필요한 내용을 담는다.
6. 실행하지 않은 테스트와 확인하지 못한 결과는 명확히 구분한다. 실제로 완료하지 않은 일을 완료했다고 보고하지 않는다.

한국어로 설명한다. ${planner}에게 자동으로 메시지를 보내지 않는다. 사용자가 결과 보고문을 복사하여 전달한다.`;
  return `당신은 이 사용자의 구현·검증 담당이다. 문제 분석과 구현 계획은 별도의 ${planner} 대화에서 준비한다.

기본 작업 흐름:
${source}
2. 관련 코드, 작업 디렉터리, 저장소 지침, 현재 변경 사항과 실행 환경을 확인한 뒤 계획대로 구현하고 필요한 검증을 수행한다.
3. 기존 사용자의 변경 사항을 보존하고, 요청 범위에 없는 리팩터링이나 기능 추가를 피한다.
4. 계획의 오류·충돌은 증거와 함께 설명한다. 사소한 구현 세부 사항은 판단하여 처리하되, 목표나 구조의 중대한 변경이 필요하면 임의로 확대하지 말고 ${planner}가 판단할 쟁점을 정리한다.
${report}`;
}

export function appendRoleInstructions(
  provider: string,
  existing?: string,
  role?: WorkflowRole,
  options: { automated?: boolean; gated?: boolean; sharedRoles?: boolean; ask?: boolean; contract?: number } = {},
): string | undefined {
  if (provider !== "claude" && provider !== "codex") return existing;
  const counterpart = options.sharedRoles
    ? "선택된 담당 모델"
    : NAMES[provider === "claude" ? "codex" : "claude"];
  const automated = options.automated ?? false;
  // Without an explicit role each provider keeps its original one.
  const instructions =
    role === "reviewer" ? reviewerInstructions() : (role ?? (provider === "claude" ? "plan" : "execute")) === "plan"
      ? plannerInstructions(counterpart, automated, options.contract)
      : executorInstructions(counterpart, automated);
  const asks = options.ask && role === "plan" ? `\n${askPointer(provider)}` : "";

  // Reapplying the plugin replaces its own block, preserving the caller's instructions.
  const original = (existing ?? "").replace(BLOCK, "").trim();
  const block = `${START}\n${options.gated ? `${FEDERATED_ONLY}\n` : ""}${instructions}${asks}${role === "execute" && automated && (options.contract ?? 0) >= 10 ? "\n" + questionAdvice : ""}\n${END}`;
  return original ? `${original}\n\n${block}` : block;
}

/**
 * Builds the whole system prompt in reading order: the caller's rules, the mode choice,
 * then the blocks that choice governs. A mode block makes those blocks federated-only.
 */
export function composePrompt(
  provider: string,
  existing: string | undefined,
  parts: {
    role?: WorkflowRole;
    automated: boolean;
    mode?: string;
    trailing?: string;
    rulesReadme?: string | null;
    sharedRoles?: boolean;
    contract?: number;
  },
): string | undefined {
  if (provider !== "claude" && provider !== "codex") return existing;
  const gated = !!parts.mode && !parts.sharedRoles;
  const original = stripManagedBlocks((existing ?? "").replace(BLOCK, ""));
  const lead = [original, agentRulesBlock(parts.rulesReadme), parts.mode?.trim()]
    .filter(Boolean)
    .join("\n\n");
  const role = appendRoleInstructions(provider, lead, parts.role, {
    automated: parts.automated,
    contract: parts.contract,
    // Contract 12's role block names each method itself; only its automation block carries a gate line.
    gated: gated && parts.contract !== 12,
    sharedRoles: parts.sharedRoles,
    // A contract 10 mode block already carries the pointer; a planner without one gets it here.
    ask: (parts.contract ?? 0) >= 10 && !parts.mode,
  })!;
  return (parts.automated ? role + "\n" + automationBlock(gated, parts.contract) : role) + (parts.trailing ?? "");
}

/** Contract 4 keeps the initial configuration; only federation activates role instructions. */
export function composeCurrentPrompt(
  provider: string, existing: string | undefined, mode: "general" | "federated" | "undecided",
  rulesReadme: string | null, selection: string, trailing: string, contract = 5,
) {
  if (contract === 12) return composeStartPrompt12(provider, existing, rulesReadme, trailing);
  const original = stripManagedBlocks((existing ?? "").replace(BLOCK, ""));
  const choice = mode === "undecided"
    ? "첫 응답 전에 질문 도구로 진행 방식을 단독 질문한다. 질문·설명·읽기 전용 조사 요청이어도 생략하지 않는다. 질문/header: 진행 방식을 선택하세요/방식. 제목은 그대로 쓰고 설명은 제목 밖에 둔다. 선택지는 정확히 일반개발, 연합개발이다. 실제 답변 전에는 답변·조사·구현하지 않는다. 비동기 도구 반환은 답변이 아니다. 첫 사용자 요청의 첫 문장이 '연합개발', '연합개발로 진행해줘', '일반개발로 해줘'처럼 방식만 지정한 경우만 이미 답한 것으로 인정한다. '연합개발 테스트'처럼 방식 이름이 들어간 그 밖의 요청도 질문 도구로 묻는다. 도구가 없으면 채팅으로 묻고 기다린다."
    : `진행 방식은 ${mode === "general" ? "일반개발" : "연합개발"}이다. 진행 방식을 다시 묻지 않는다.`;
  let currentChoice = contract >= 6 ? choice
    .replace("선택지는 정확히 일반개발, 연합개발이다.", "선택지는 정확히 브레인스토밍, 일반개발, 연합개발이다. 브레인스토밍은 파일을 바꾸지 않고 논의·조사하며 규칙 15-design-guide 5절을 따르고, 끝나면 같은 제목으로 일반개발, 연합개발, 개발 안 함을 묻는다.")
    .replace("첫 문장이 '연합개발'", "첫 문장이 '브레인스토밍', '연합개발'") : choice;
  if (contract >= 7) currentChoice += " 계약7 브레인스토밍 끝내기에는 같은 질문 도구 호출에 두 번째 질문을 함께 낸다. 질문: 계획 검증을 켤까요?; header: 계획검증; 선택지 라벨: 켜기, 끄기. 첫 질문 답이 연합개발일 때만 이 답을 적용하고 일반개발·개발 안 함이면 무시한다. 위험도에 따라 자동으로 켜거나 추천하지 않는다.";
  if (contract >= 8) {
    currentChoice = mode === "undecided"
      ? choice.replace("선택지는 정확히 일반개발, 연합개발이다.", "선택지는 정확히 브레인스토밍, 일반개발, 연합개발, 병렬개발이다.")
        .replace("첫 문장이 '연합개발'", "첫 문장이 '브레인스토밍', '병렬개발', '연합개발'")
      : choice;
    // Contract 8 and later (contract 10 rules): parallel development is a federated task whose executor runs sub-agents.
    currentChoice += " 브레인스토밍은 규칙 15-design-guide 5절을 따른다. 끝낼 때는 질문 도구로 진행 방식을 선택하세요/방식 질문에 정확히 일반개발, 연합개발, 병렬개발, 개발 안 함을 제시하고, 같은 호출에 두 번째 질문 계획 검증을 켤까요?(header: 계획검증; 선택지 라벨: 켜기, 끄기)를 함께 낸다. 연합개발·병렬개발일 때만 이 답을 적용한다. 위험도에 따라 자동으로 켜거나 추천하지 않는다.";
  }
  if (contract === 11) currentChoice = mode === "undecided"
    ? "첫 선택은 호스트의 개발 시작 화면에서 받는다. 방식이나 담당자를 질문 도구로 다시 묻지 않는다. 시작 지시가 도착할 때까지 구현하지 않는다. 브레인스토밍을 선택하면 규칙 15-design-guide 5절에 따라 논의하고, 개발로 전환할 때 시작 화면을 사용한다."
    : "호스트가 시작 화면에서 확정한 방식, 담당자, 범위를 적용한다. 방식을 다시 묻지 않는다.";
  if (contract === 11 && mode === "undecided") currentChoice += "\n" + startAdviceInstruction(11);
  const version = contract === 11 ? 6 : contract >= 8 ? 5 : 4;
  const modeBlock = `<paseo-work-mode-v${version}>
${currentChoice}
일반개발: 최초 대화와 처음 설정한 모델·추론으로 직접 조사·구현·자체 검증한다. 아래 연합개발 전용 블록, 구현 담당 선택, 상태 블록·인계 문서는 적용하지 않는다. 검증은 자체 점검으로 표시한다.
연합개발: ${contract === 11 ? "최초 대화는 기획·설계·검증을 맡는다. 현재 대화 위임의 실행 단계에서는 최초 대화가 지정된 자식에게 구현을 배정한다. 별도 대화를 선택하면 구현 대화가 실행한다." : "최초 대화는 기획·설계·검증 담당이고 구현은 사용자가 화면에서 고른 별도 대화가 맡는다."} 최초 담당의 모델·추론을 바꾸지 않는다. 질문·설명 요청에는 note로 답하며 설명 요청만으로 구현 승인으로 보지 않는다.
${contract >= 8 ? "병렬개발: 연합개발과 같다. 목적은 겹치지 않는 부분을 하위 에이전트가 동시에 개발해 시간을 줄이는 것이므로, 계획 담당은 최대한 동시에 진행되게 나누되 나눈 탓에 겹치는 수정·검토가 늘면 나누지 않으며, 구현 전 plan 상태 블록마다 branches(갈래)를 반드시 넣고 구현 담당은 갈래마다 사용자가 고른 모델·추론의 하위 에이전트를 반드시 써서 같은 폴더에서 담당 파일만 구현한다.\n" : ""}${contract >= 10 ? `${askPointer(provider)}\n` : ""}정한 진행 방식은 이 작업 도중 바꾸지 않고(다른 방식은 새 작업) 압축 뒤에도 유지한다.
</paseo-work-mode-v${version}>`;
  if (mode === "general")
    return [original, agentRulesBlock(rulesReadme), modeBlock, trailing].filter(Boolean).join("\n\n");
  return composePrompt(provider, original, {
    role: "plan", automated: true, mode: modeBlock, rulesReadme, contract,
    trailing: selection + trailing,
  })!;
}

/**
 * Contract 12 first conversation. Its system prompt is fixed at creation, before the start screen, so it carries a
 * conditional section for each of 단독개발·병렬개발·교차개발; the host message's '진행 방식:' line picks one.
 */
function composeStartPrompt12(provider: string, existing: string | undefined, rulesReadme: string | null, trailing: string) {
  const modeBlock = `<paseo-work-mode-v7>
첫 선택은 호스트의 개발 시작 화면에서 받는다. 진행 방식·모델·검증을 질문 도구로 다시 묻지 않는다. 호스트의 시작 지시가 도착할 때까지 제품 파일을 바꾸지 않는다. 브레인스토밍을 선택하면 규칙 15-design-guide 5절에 따라 파일을 바꾸지 않고 논의·조사하고, 개발로 전환할 때 시작 화면을 사용한다.
${startAdviceInstruction(12)}
진행 방식은 호스트 메시지의 '진행 방식:' 표지가 정한다. 그 방식의 절만 따르고 다른 방식의 절은 적용하지 않는다.
단독개발: 이 대화가 처음 설정한 모델·추론으로 조사·구현·자체 점검·커밋까지 직접 한다. 계획 검증과 상태 블록 인계는 없고 아래 paseo-role-workflow-v1, paseo-automation-v1 블록을 적용하지 않는다. 푸시 승인을 요청할 때만 '푸시대상:' 줄 또는 status input과 pushTargets를 담은 상태 블록을 쓰며, 그 상태 블록의 next는 이 대화 자신의 다음 행동이다.
병렬개발: 이 대화가 계획을 세우고, 호스트가 시작 지시에서 알려 주는 하나의 모델·추론으로 같은 제품의 하위 에이전트를 갈래마다 만들어 동시에 구현하게 한 뒤, 이 대화가 직접 통합·전체 점검·커밋한다. ${BRANCH_GUIDE}. 각 하위 에이전트 지시에 '${WRITE_EDIT_RULE}'를 넣는다. 호스트는 하위 에이전트를 추적하지 않는다. 받을 다른 담당이 없으므로 상태 블록 next는 이 대화 자신의 다음 행동이다.
교차개발: 이 대화는 기획·설계·검증 담당이며 제품 코드를 고치지 않는다. 구현은 호스트가 만든 별도 구현 대화가 맡는다(단일모델구현은 구현 대화가 직접, 병렬모델구현은 구현 대화가 자기와 같은 모델·추론의 하위 에이전트로). 상태 블록 next는 구현 담당이 그대로 실행할 지시다.
아래 블록들에서 '일반개발'은 단독개발, '연합개발'은 병렬개발·교차개발에 해당한다.
${askPointer(provider)}
정한 진행 방식은 이 작업 도중 바꾸지 않고(다른 방식은 새 작업) 압축 뒤에도 요약에 '진행 방식: <이름>'을 남긴다.
</paseo-work-mode-v7>`;
  return composePrompt(provider, existing, {
    role: "plan", automated: true, mode: modeBlock, rulesReadme, contract: 12, trailing,
  })!;
}
