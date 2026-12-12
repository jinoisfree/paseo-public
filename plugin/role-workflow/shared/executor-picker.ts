import { z } from "zod";
type ThinkingModel = { thinkingOptions?: readonly { id: string; label: string; isDefault?: boolean }[] };
import { capabilities } from "./capabilities";

/** Every thinking option of the model; an empty id is offered only when the model has none. */
export function pickerThinking(model: ThinkingModel | undefined) {
  if (!model) return [];
  if (!model.thinkingOptions?.length) return [{ id: "", label: "추론 없음", isDefault: true }];
  return model.thinkingOptions.map((option) => ({
    ...option,
    label: `${option.label}${option.isDefault ? " (기본)" : ""}`,
  }));
}

/** The default to preselect: the catalog default, or none when the catalog states none. */
export function pickerDefaultThinking(model: ThinkingModel | undefined) {
  const options = pickerThinking(model);
  return (options.find((option) => option.isDefault) ?? options[0])?.id ?? null;
}

/** Offered until an executor exists, and again while that executor's selection is not ready. */
export function picksExecutor(w: {
  contract?: number;
  mode: string;
  status: string;
  executeAgentId: string | null;
  selection?: { stage?: string } | null;
}) {
  const stranded = !!w.executeAgentId && !!w.selection && w.selection.stage !== "ready";
  return capabilities(w).executorSelection && (!w.executeAgentId || stranded) && w.status !== "completed";
}

/** The in-chat picker card posted when a contract 5 flow becomes federated. */
export const executorPickerCardSchema = z.object({ workflowId: z.string() }).strict();

const LIMIT_REASON = "검증 횟수 소진 — '검증 통과 없이 구현' 또는 '검증 1회 더'";
/** Review stages after which the card no longer asks whether and by whom to review: the review already ran or runs. */
export const REVIEW_LOCKED = ["reviewing", "revising", "passed", "limit", "unverified_approved", "done"];

/**
 * The server's one judgement for '검증 통과 시 구현 시작' (contract 7 and later): what only the system can settle before
 * the button can be pressed. A running review, a plan that has not arrived yet or a review that already passed are not
 * reasons: pressing then reserves the start, or starts at once. The engine puts this list into every task view and
 * applies the same list again when the button is pressed.
 */
export function startWait(w: {
  retired: boolean; firstPlan: boolean; status: string; detail: string;
  pendingStage?: string | null; planIssue: boolean;
}): string[] {
  if (w.retired) return ["지원이 끝난 예전 병렬개발 작업입니다"];
  if (!w.firstPlan) return ["구현이 이미 시작됐습니다"];
  const wait: string[] = [];
  if (w.pendingStage === "sending") wait.push("직전 전달의 수신을 확인하는 중입니다 — '다시 확인'을 누르세요");
  if (w.planIssue) wait.push("계획 응답의 전달을 확인하지 못했습니다 — '다시 확인'을 누르세요");
  if (w.status === "error") wait.push(`오류로 멈췄습니다: ${w.detail.slice(0, 200)} — '다시 확인'을 누르세요`);
  return wait;
}

/** What the user still has to pick on the card before '검증 통과 시 구현 시작'; read with the server's `startWait`. */
export function startChooses(input: {
  stage?: string; localReview: boolean | null; localReviewComplete: boolean;
  model: string; thinking: string | null; placement: string | null;
}): string[] {
  const choose: string[] = [];
  if (!REVIEW_LOCKED.includes(input.stage ?? "")) {
    if (input.localReview === null) choose.push("계획 검증 받을지");
    else if (input.localReview && !input.localReviewComplete) choose.push("검증할 AI(제품·모델·추론)");
  }
  if (input.stage === "limit") choose.push(LIMIT_REASON);
  if (!input.model) choose.push("구현 모델");
  else if (input.thinking === null) choose.push("구현 추론 수준");
  if (!input.placement) choose.push("다른 작업과 겹칠 때 방법");
  return choose;
}

/** Whether the task still waits for its first plan: the server's `firstPlan` when given, else contract 6 and later. */
export function firstPlanGated(firstPlan: boolean | undefined, contract: number): boolean {
  return firstPlan ?? contract >= 6;
}

/** Why the plain executor button (contracts before 7, or re-picking a stranded executor) cannot be pressed. */
export function pickerBlockers(input: { contract: number; firstPlan?: boolean; approvalHash: string | null; model: string; thinking: string | null }) {
  const gated = firstPlanGated(input.firstPlan, input.contract);
  const wait = gated && input.approvalHash === null ? ["계획이 아직 나오지 않음"] : [];
  const choose = !input.model ? ["구현 모델"] : input.thinking === null ? ["구현 추론 수준"] : [];
  return { choose, wait };
}

export const BLINK_MS = 600;
export type FocusTarget = "review-toggle" | "review-provider" | "review-model" | "review-thinking" | "review-limit"
  | "executor-model" | "executor-thinking" | "placement" | "primary"
  | "start-mode" | "start-scope" | "start-location" | "start-provider" | "start-catalog-retry"
  | "worker-model" | "worker-thinking" | "branch-model" | "branch-thinking"
  | "start-method" | "start-build" | "model-provider" | "model-model" | "model-thinking";
export type PickerFocusInput = {
  busy: boolean; stage?: string; reviewRequired: boolean;
  localReview: boolean | null; reviewProvider: string | null; reviewModel: string; reviewThinking: string | null;
  model: string; thinking: string | null; placement: string | null; placementShown: boolean;
  primaryEnabled: boolean; limitEnabled: boolean;
};

/** The next choice the card points at, in the order the card is read. */
export function pickerFocus(i: PickerFocusInput): FocusTarget | null {
  if (i.busy) return null;
  if (i.stage === "limit" && i.limitEnabled) return "review-limit";
  if (i.reviewRequired && !REVIEW_LOCKED.includes(i.stage ?? "")) {
    if (i.localReview === null) return "review-toggle";
    if (i.localReview) {
      if (!i.reviewProvider) return "review-provider";
      if (!i.reviewModel) return "review-model";
      if (i.reviewThinking === null) return "review-thinking";
    }
  }
  if (!i.model) return "executor-model";
  if (i.thinking === null) return "executor-thinking";
  if (i.placementShown && !i.placement) return "placement";
  if (i.primaryEnabled) return "primary";
  return null;
}
