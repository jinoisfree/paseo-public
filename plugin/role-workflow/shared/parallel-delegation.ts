import type { Delegation } from "./parallel-plan";
import { MAX_BRANCHES, MIN_BRANCHES } from "./parallel-plan";
import type { z } from "zod";
import type { parallelPlanSchema, branchChoiceSchema } from "./parallel-plan";

type Plan = z.infer<typeof parallelPlanSchema>;
type Choice = z.infer<typeof branchChoiceSchema>;
type Row = Delegation["versions"][number]["branches"][number];

/** A path stands for itself and everything below it. */
const within = (outer: string, inner: string) => inner === outer || inner.startsWith(outer + "/");
const related = (a: string, b: string) => within(a, b) || within(b, a);
const same = (a: Choice | undefined, b: Choice | undefined) => !!a && !!b && a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;

/** The delegation the one start press records: the approved units, requirements, checks, assignment and policy. */
export function delegationOf(plan: Plan, approval: {
  planVersion: string; requiredBaseCommit: string; candidate: Delegation["candidate"];
  selections: Delegation["selections"]; common: boolean; review: Delegation["review"];
}, generation: number): Delegation {
  return {
    generation, state: "active", reason: "", approvedVersion: approval.planVersion,
    requiredBaseCommit: approval.requiredBaseCommit, candidate: approval.candidate,
    units: plan.branches.map(b => ({ id: b.id, title: b.title, files: [...b.files], dependsOn: [...b.dependsOn], covers: [...(b.covers ?? [])] })),
    requirements: (plan.requirements ?? []).map(r => ({ ...r })),
    checks: plan.requiredChecks.map(c => ({ ...c })),
    selections: structuredClone(approval.selections), common: approval.common, review: structuredClone(approval.review), versions: [],
  };
}

export interface ResplitCheck {
  ok: boolean;
  reasons: string[];
  /** New branches whose assignment cannot be kept (units with different assignments merged into one). */
  affected: string[];
  branches: Row[];
}

/**
 * Compares a new plan with what the delegation approved. Inside the delegation (2 to 6 branches, same base, same
 * checks, the approved requirements all carried, paths neither lost nor widened, every approved unit continued, and an
 * assignment that can be kept) the host may carry the approval over. Anything else is not approved automatically.
 */
export function checkResplit(d: Delegation, plan: Plan): ResplitCheck {
  const reasons: string[] = [], affected = new Set<string>();
  const unitIds = d.units.map(u => u.id);
  if (plan.branches.length < MIN_BRANCHES || plan.branches.length > MAX_BRANCHES)
    reasons.push(`갈래 수는 ${MIN_BRANCHES}~${MAX_BRANCHES}개여야 합니다`);
  if (plan.requiredBaseCommit !== d.requiredBaseCommit) reasons.push("Git 기준이 승인한 기준과 다릅니다");
  for (const check of d.checks) {
    const now = plan.requiredChecks.find(c => c.id === check.id);
    if (!now) reasons.push(`승인한 검사 ${check.id}가 빠졌습니다`);
    else if (now.command !== check.command) reasons.push(`승인한 검사 ${check.id}의 명령이 바뀌었습니다`);
  }
  const approvedRequirements = d.requirements.map(r => r.id);
  // Without approved requirements nothing says what a re-split must keep, so it cannot be approved by the host.
  if (!approvedRequirements.length) reasons.push("승인한 계획에 요구(requirements)가 없어 재분할이 요구를 보존하는지 판정할 수 없습니다");
  else {
    const named = (plan.requirements ?? []).map(r => r.id);
    const added = named.filter(id => !approvedRequirements.includes(id));
    if (added.length) reasons.push(`승인하지 않은 요구가 늘었습니다: ${added.join(", ")}`);
    const carried = new Set(plan.branches.flatMap(b => b.covers ?? []));
    const lost = approvedRequirements.filter(id => !carried.has(id));
    if (lost.length) reasons.push(`승인한 요구가 갈래에 없습니다: ${lost.join(", ")}`);
  }
  const branches: Row[] = plan.branches.map(b => {
    // A branch that keeps an approved unit's id and says nothing else continues that unit.
    const from = b.from ?? (unitIds.includes(b.id) ? [b.id] : []);
    return { id: b.id, from, covers: [...(b.covers ?? [])], files: [...b.files], selection: null };
  });
  for (const row of branches) {
    if (!row.from.length) reasons.push(`갈래 ${row.id}가 이어받는 승인 작업(from)이 없습니다`);
    for (const id of row.from) if (!unitIds.includes(id)) reasons.push(`갈래 ${row.id}의 from ${id}는 승인한 작업 단위가 아닙니다`);
  }
  const continued = new Set(branches.flatMap(b => b.from));
  const dropped = unitIds.filter(id => !continued.has(id));
  if (dropped.length) reasons.push(`승인한 작업 단위가 이어지지 않았습니다: ${dropped.join(", ")}`);
  for (const b of plan.branches) {
    const row = branches.find(r => r.id === b.id)!;
    const owned = d.units.filter(u => row.from.includes(u.id)).flatMap(u => u.files);
    const widened = b.files.filter(file => owned.length && !owned.some(path => within(path, file)));
    if (owned.length && widened.length) reasons.push(`갈래 ${b.id}의 소유 경로가 승인 범위를 넘습니다: ${widened.join(", ")}`);
  }
  for (const unit of d.units) {
    const successors = plan.branches.filter(b => branches.find(r => r.id === b.id)!.from.includes(unit.id));
    const lostPaths = unit.files.filter(file => successors.length && !successors.some(b => b.files.some(n => related(n, file))));
    if (lostPaths.length) reasons.push(`승인한 경로가 이어지지 않았습니다: ${lostPaths.join(", ")}`);
  }
  // Assignment: the common choice goes to every branch, an explicit one follows its unit, and units with
  // different assignments cannot share a branch.
  for (const row of branches) {
    const chosen = d.common ? [Object.values(d.selections)[0]] : row.from.map(id => d.selections[id]);
    const first = chosen[0];
    if (!first || chosen.some(c => !same(c, first))) {
      affected.add(row.id);
      reasons.push(`갈래 ${row.id}는 서로 다른 모델·추론의 작업 ${row.from.join(", ")}을 합쳐 배정을 보존할 수 없습니다`);
    } else row.selection = { ...first };
  }
  return { ok: !reasons.length, reasons, affected: [...affected], branches };
}
