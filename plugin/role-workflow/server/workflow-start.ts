import { contract11 } from "../shared/capabilities";
import type { StartChoice, StartSelection } from "../shared/development-start";
import { MAX_BRANCHES, type SubagentChoice } from "../shared/subagent-plan";
import type { Workflow } from "./engine";

/** The start screen's submission was stored (contracts 11 and 12). */
export function started(w: Workflow): StartSelection | StartChoice | null {
  return w.startSelection ?? w.startChoice ?? null;
}

/** Contract 12's chosen method, or null before the start (and on every other contract). */
export function startMethod(w: Workflow): "solo" | "parallel" | "cross" | null {
  return w.contract === 12 ? w.startChoice?.method ?? null : null;
}

/** 병렬개발: the same conversation plans, runs sub-agents, integrates and checks. */
export function selfBuilds(w: Workflow) {
  return startMethod(w) === "parallel";
}

/** A single-conversation start: contract 11 simple development or contract 12 단독개발. */
export function soloStart(w: Workflow) {
  return w.startSelection?.mode === "simple" || startMethod(w) === "solo";
}

/** The one model every branch uses when the user does not pick per branch. */
export function fixedBranchChoice(w: Workflow): SubagentChoice | null {
  const fixed = contract11(w) ? w.startSelection?.branchDefault : w.contract === 12 ? w.startChoice?.model : null;
  return fixed ? { model: fixed.model, thinking: fixed.thinking } : null;
}

/** The branch count a new plan is checked against; null checks only the stored bound (contract 12). */
export function branchLimit(w: Workflow): number | null {
  return w.contract === 12 ? null : MAX_BRANCHES;
}
