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
