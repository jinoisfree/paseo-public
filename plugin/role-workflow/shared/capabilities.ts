export const CURRENT_CONTRACT = 10;

/** Contracts 11 and 12: the host's development start screen decides the method, workers, review and placement. */
export function screenStart(w: { contract?: number }) {
  return (w.contract ?? 1) >= 11;
}
/** Contract 11 only devices: current-conversation delegation, the final development review gate, child comparison. */
export function contract11(w: { contract?: number }) {
  return w.contract === 11;
}

/**
 * Contract 12 병렬개발·교차개발 (design-stage3 G-2): plan review and its follow-ups never stop development by themselves;
 * an unusable reviewer is replaced once, then the plan continues unverified with a visible record.
 */
export function reviewNeverStalls(w: { contract?: number; startChoice?: { method?: string } | null }): boolean {
  return w.contract === 12 && w.startChoice?.method !== "solo";
}
/** Contract 12 교차개발 only (design-stage3 G-2): the cross delivery's bounded quiet waits and visible stops. */
export function crossLiveness(w: { contract?: number; startChoice?: { method?: string } | null }): boolean {
  return w.contract === 12 && w.startChoice?.method === "cross";
}

/** Persisted contracts are capabilities, never a reason to migrate an existing conversation. */
export function capabilities(w: { contract?: number; mode: string; startChoice?: { method?: string } | null }) {
  const current = (w.contract ?? 1) >= 4;
  const splitGeneral = w.contract === 3 && w.mode === "general";
  return {
    current,
    planReview: (w.contract ?? 1) >= 7 && w.mode === "federated",
    // Contract 9 reviews the planner's later plans with the stored reviewer before the executor sees them.
    // Contract 12 병렬개발 has no executor to protect: a later plan is its own new start instruction.
    followUpReview: (w.contract ?? 1) >= 9 && w.mode === "federated" && !(w.contract === 12 && w.startChoice?.method === "parallel"),
    brainstorm: (w.contract ?? 1) >= 6 && w.mode === "undecided",
    firstPlanGate: (w.contract ?? 1) >= 6 && w.mode === "federated",
    splitGeneral,
    automatic: w.mode === "federated" || splitGeneral,
    standalone: current && w.mode === "general",
    executorSelection: current && w.mode === "federated",
    // Contract 5 picks the executor on the plugin screen and holds an early plan until then.
    screenSelection: (w.contract ?? 1) >= 5 && w.mode === "federated",
  };
}
