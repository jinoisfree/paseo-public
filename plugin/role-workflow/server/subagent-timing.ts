import type { SubagentPlan } from "../shared/subagent-plan";

/** Provider lifecycle events with actual child execution times on a common clock. */
export type SubagentTimingEvent = {
  runId: string;
  kind: "started" | "ended";
  atMs: number;
};

/** The host supplies evidence from one approved plan and executor session. Links must come from
 * a trusted branch-to-run binding, and events from the provider's child lifecycle. Task requests,
 * projected descriptor timestamps, and model reports do not supply these facts.
 */
export type SubagentTimingEvidence = {
  source: string;
  links: readonly { branch: string; runId: string }[];
  events: readonly SubagentTimingEvent[];
};

export type SubagentBranchTiming = { branch: string } & (
  | { status: "measured"; source: string; runId: string; startedAtMs: number; endedAtMs: number }
  | { status: "unavailable"; reason: "missing-link" | "ambiguous-link" | "missing-event" | "invalid-events" }
);

export type SubagentTimingComparison = {
  branches: [string, string];
} & (
  | { relation: "independent"; status: "overlap" | "serial" | "unavailable" }
  | { relation: "dependency"; status: "ordered" | "early-start" | "unavailable" }
);

export type SubagentTimingObservation = {
  branches: SubagentBranchTiming[];
  comparisons: SubagentTimingComparison[];
};

type PlanBranch = Pick<SubagentPlan["branches"][number], "id" | "dependsOn">;

function branchTiming(branch: string, evidence?: SubagentTimingEvidence): SubagentBranchTiming {
  if (!evidence?.source.trim())
    return { branch, status: "unavailable", reason: "missing-link" };
  const runIds = new Set(evidence.links.filter(link => link.branch === branch && link.runId.trim()).map(link => link.runId));
  const runId = [...runIds][0];
  if (runId === undefined)
    return { branch, status: "unavailable", reason: "missing-link" };
  if (runIds.size > 1 || evidence.links.some(link => link.runId === runId && link.branch !== branch))
    return { branch, status: "unavailable", reason: "ambiguous-link" };

  const events = evidence.events.filter(event => event.runId === runId);
  const starts = new Set(events.filter(event => event.kind === "started").map(event => event.atMs));
  const ends = new Set(events.filter(event => event.kind === "ended").map(event => event.atMs));
  if (!starts.size || !ends.size)
    return { branch, status: "unavailable", reason: "missing-event" };
  const startedAtMs = [...starts][0];
  const endedAtMs = [...ends][0];
  if (starts.size !== 1 || ends.size !== 1 || !Number.isSafeInteger(startedAtMs) ||
      !Number.isSafeInteger(endedAtMs) || startedAtMs < 0 || endedAtMs <= startedAtMs)
    return { branch, status: "unavailable", reason: "invalid-events" };

  return { branch, status: "measured", source: evidence.source, runId, startedAtMs, endedAtMs };
}

/** The plan has already passed the branch and dependency checks in subagentPlanSchema. */
export function observeSubagentTiming(branches: readonly PlanBranch[], evidence?: SubagentTimingEvidence): SubagentTimingObservation {
  const readings = branches.map(branch => branchTiming(branch.id, evidence));
  const predecessors = new Map(branches.map(branch => [branch.id, branch.dependsOn[0]]));
  function follows(branch: string, predecessor: string) {
    for (let parent = predecessors.get(branch); parent; parent = predecessors.get(parent)) {
      if (parent === predecessor) return true;
    }
    return false;
  }

  const comparisons: SubagentTimingComparison[] = [];
  for (const [index, left] of readings.entries()) {
    for (const right of readings.slice(index + 1)) {
      const [first, second] = follows(left.branch, right.branch) ? [right, left] : [left, right];
      const pair: [string, string] = [first.branch, second.branch];
      const measured = first.status === "measured" && second.status === "measured";
      if (follows(second.branch, first.branch)) {
        comparisons.push({
          branches: pair, relation: "dependency",
          status: measured ? (first.endedAtMs <= second.startedAtMs ? "ordered" : "early-start") : "unavailable",
        });
      } else {
        comparisons.push({
          branches: pair, relation: "independent",
          status: measured
            ? (first.startedAtMs < second.endedAtMs && second.startedAtMs < first.endedAtMs ? "overlap" : "serial")
            : "unavailable",
        });
      }
    }
  }
  return { branches: readings, comparisons };
}
