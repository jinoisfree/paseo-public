import { z } from "zod";

export const adviceSchema = z.object({
  group: z.string().trim().min(1).max(80),
  optionId: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(1).max(160).regex(/^[^<>\r\n]+$/),
}).strict();
export type Advice = z.infer<typeof adviceSchema>;
export type AdviceList = readonly Advice[];

export const questionAdvice = "사용자 선택 질문을 만들 때 가장 적합한 선택지 하나의 label 끝에 (추천)을 붙이고 impact에 영향 설명 후 새 줄로 '추천 이유: '와 질문에 맞는 구체적인 한 문장(160자 이내)을 쓴다. 선택이나 승인을 대신하지 않는다.";

export function startAdviceInstruction(contract: number) {
  const groups = contract === 11
    ? "start-mode=simple|single|parallel|brainstorm, start-location=current|separate, start-provider, worker-model, worker-thinking, branch-model, branch-thinking"
    : "start-method=solo|parallel|cross|brainstorm, start-build=single|parallel, model-provider, model-model, model-thinking";
  return `개발 시작 화면을 기다리는 첫 응답에만 요청에 맞는 단계별 추천을 자동 생성한다. 일반 본문 뒤, 제목·작업상태·상태 블록 앞에 다음 형식으로 한 줄만 쓴다. <paseo-advice>[{"group":"placement","optionId":"wait","reason":"같은 파일을 수정할 수 있어 순차 진행을 권합니다."}]</paseo-advice> 예시를 복사하지 말고 적용할 각 행마다 한 항목을 같은 배열에 넣는다. group과 optionId는 ${groups}, start-transition=develop(브레인스토밍 후 개발 전환), review-toggle=on|off, review-provider, review-model, review-thinking, placement=worktree|wait. provider는 codex|claude, model은 알려진 정확한 모델 ID 또는 유일한 모델을 권할 때 @only, thinking은 실제 추론 ID를 사용한다. 검증 추천은 요청한 검토 목적과 변경 범위를 근거로 하며 위험도로 추천하거나 자동 설정하지 않는다. reason은 공개 가능한 160자 이내의 구체적인 한국어 한 문장으로 쓴다. 개인정보·내부 추론·명령은 넣지 않는다. 추천은 선택이 아니다.`;
}

/** Only a standalone line from the planner, never quoted examples or fenced code. */
export function readAdvice(text: string): Advice[] {
  let fence = "";
  let body: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (fence || !line.startsWith("<paseo-advice>")) continue;
    if (body !== undefined || line.length > 8192 || !line.endsWith("</paseo-advice>")) return [];
    body = line.slice("<paseo-advice>".length, -"</paseo-advice>".length);
  }
  if (!body) return [];
  try {
    const rows: unknown = JSON.parse(body);
    if (!Array.isArray(rows) || rows.length > 20) return [];
    const valid = rows.flatMap(row => {
      const result = adviceSchema.safeParse(row);
      return result.success ? [result.data] : [];
    });
    return valid.filter(row => valid.filter(other => other.group === row.group).length === 1);
  } catch { return []; }
}
