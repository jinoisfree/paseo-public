import type { FocusTarget } from "./executor-picker";

/** One model pick on the development start screen, as the screen sees it against the current catalog. */
export type StartPick = {
  model: string;             // chosen model id, "" when none
  thinking: string | null;   // chosen thinking id, null when not chosen, "" for a model without thinking options
  modelListed: boolean;      // the chosen model is in the current list of the current provider
  thinkingListed: boolean;   // the chosen thinking is among that model's options (pickerThinking)
};
export type StartFocusInput = {
  busy: boolean;
  mode: "simple" | "single" | "parallel" | null;
  scopeOk: boolean;                 // 1-16000 characters after trim
  location: "current" | "separate" | null;
  support: "checking" | "yes" | "no"; // whether the current conversation can run the work
  provider: string | null;          // the implementation provider chosen for a separate conversation
  catalog: "idle" | "loading" | "error" | "ready"; // error is a failed read or an empty list
  worker: StartPick | null;
  branch: StartPick | null;
  review: { enabled: boolean | null; provider: string | null; model: string; thinking: string | null; complete: boolean };
  placement: string | null;
};

type PickGap = "model" | "thinking" | null;

/** What is still missing in one pick: the model row first, then the thinking row. */
function pickGap(pick: StartPick | null): PickGap {
  if (!pick || pick.model === "" || !pick.modelListed) return "model";
  if (pick.thinking === null || !pick.thinkingListed) return "thinking";
  return null;
}

type ReviewGap = "review-toggle" | "review-provider" | "review-model" | "review-thinking" | null;

function reviewGap(review: StartFocusInput["review"]): ReviewGap {
  if (review.enabled === null) return "review-toggle";
  if (review.enabled === false || review.complete) return null;
  if (!review.provider) return "review-provider";
  if (review.model === "") return "review-model";
  if (review.thinking === null) return "review-thinking";
  return "review-model";
}

/**
 * The one control to emphasize next, in screen order; null while busy or while nothing can be picked
 * (the current conversation is being checked, the model list is loading). Display only.
 */
export function startFocus(input: StartFocusInput): FocusTarget | null {
  if (input.busy) return null;
  if (input.mode === null) return "start-mode";
  if (!input.scopeOk) return "start-scope";
  if (input.mode === "simple") return "primary";
  if (input.location === null) return "start-location";
  if (input.location === "current") {
    if (input.support === "checking") return null;
    // The current conversation cannot be used: the location has to be picked again.
    if (input.support === "no") return "start-location";
  } else if (!input.provider) return "start-provider";
  if (input.catalog === "idle" || input.catalog === "loading") return null;
  if (input.catalog === "error") return "start-catalog-retry";
  const worker = pickGap(input.worker);
  if (worker) return worker === "model" ? "worker-model" : "worker-thinking";
  if (input.mode === "parallel") {
    const branch = pickGap(input.branch);
    if (branch) return branch === "model" ? "branch-model" : "branch-thinking";
  }
  const review = reviewGap(input.review);
  if (review) return review;
  if (!input.placement) return "placement";
  return "primary";
}

/**
 * The row names still to fill before '개발 시작', in screen order; independent of busy. Waiting states
 * (support being checked, list loading) are not names themselves: the rows after them are listed instead.
 */
export function startMissing(input: StartFocusInput): string[] {
  const missing: string[] = [];
  if (input.mode === null) missing.push("진행 방식");
  if (!input.scopeOk) missing.push("요청 범위");
  if (input.mode === null || input.mode === "simple") return missing;
  if (input.location === null || (input.location === "current" && input.support === "no")) missing.push("실행 위치");
  if (input.location === "separate" && !input.provider) missing.push("구현 제품");
  // Without a ready catalog no pick is valid on the screen, so the model row is what remains.
  const listed = input.catalog === "ready";
  const worker = listed ? pickGap(input.worker) : "model";
  if (worker) missing.push(worker === "model" ? "구현 담당 모델" : "구현 담당 추론");
  if (input.mode === "parallel") {
    const branch = listed ? pickGap(input.branch) : "model";
    if (branch) missing.push(branch === "model" ? "갈래 모델" : "갈래 추론");
  }
  if (reviewGap(input.review)) missing.push("계획 검증");
  if (!input.placement) missing.push("다른 작업과 겹칠 때");
  return missing;
}

/** Contract 12 start screen: the numbered boxes 진행 방식 · 구현 방식 · 구현 모델 · 검증 · 검증 모델 · 시작. */
export type StartFocus12Input = {
  busy: boolean;
  method: "solo" | "parallel" | "cross" | null;
  scopeOk: boolean;                 // 1-16000 characters after trim
  build: "single" | "parallel" | null;
  provider: string | null;          // 교차개발: the chosen implementation product; 병렬개발: the conversation's product (null while unknown)
  catalog: "idle" | "loading" | "error" | "ready"; // error is a failed read or an empty list
  model: StartPick | null;
  review: { enabled: boolean | null; provider: string | null; model: string; thinking: string | null; complete: boolean };
  placement: string | null;         // 교차개발 only
};

/**
 * The one control to emphasize next on the contract 12 screen, in box order; null while busy or while nothing can be
 * picked (the conversation's product is unknown, the model list is loading). Display only.
 */
export function startFocus12(input: StartFocus12Input): FocusTarget | null {
  if (input.busy) return null;
  if (input.method === null) return "start-method";
  if (!input.scopeOk) return "start-scope";
  if (input.method === "solo") return "primary";
  if (input.method === "cross") {
    if (input.build === null) return "start-build";
    if (!input.provider) return "model-provider";
  // 병렬개발 without the conversation's product cannot go on: point back at the method so another one is picked.
  } else if (!input.provider) return "start-method";
  if (input.catalog === "idle" || input.catalog === "loading") return null;
  if (input.catalog === "error") return "start-catalog-retry";
  const model = pickGap(input.model);
  if (model) return model === "model" ? "model-model" : "model-thinking";
  const review = reviewGap(input.review);
  if (review) return review;
  if (input.method === "cross" && !input.placement) return "placement";
  return "primary";
}

/** What remains when 병렬개발 is picked but the conversation's product is unknown: another method. */
export const PARALLEL_UNAVAILABLE = "다른 진행 방식(병렬개발은 이 대화의 제품을 확인하지 못해 고를 수 없음)";
/**
 * The boxes still to fill before '개발 시작', named by their titles in box order; independent of busy. The scope is
 * named apart from the method in the first box, and the placement row of the last box by its own name.
 */
export function startMissing12(input: StartFocus12Input): string[] {
  const missing: string[] = [];
  if (input.method === null) missing.push("진행 방식");
  if (!input.scopeOk) missing.push("요청 범위");
  if (input.method === null || input.method === "solo") return missing;
  // 병렬개발 needs the conversation's product for its sub-agents; without it nothing below can be filled.
  if (input.method === "parallel" && !input.provider) return [...missing, PARALLEL_UNAVAILABLE];
  if (input.method === "cross" && input.build === null) missing.push("구현 방식");
  // Without a product or a ready catalog no pick is valid on the screen, so the model box is what remains.
  if (!input.provider || input.catalog !== "ready" || pickGap(input.model)) missing.push("구현 모델");
  if (input.review.enabled === null) missing.push("검증");
  else if (reviewGap(input.review)) missing.push("검증 모델");
  if (input.method === "cross" && !input.placement) missing.push("다른 작업과 겹칠 때");
  return missing;
}
