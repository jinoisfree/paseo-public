import path from "node:path";
import type {Workflow} from "./engine";
import type {RepoProbe} from "./git";
import type {PushTarget} from "../shared/artifacts";
import {resolvedFolder} from "./workspaces";
import {checkResults} from "../shared/parallel-outcome";

export function integrationLocation(w: Workflow) {
  const suffix = w.number + "-" + w.id.slice(0, 8) + "-int";
  return {path: path.join(path.dirname(w.cwd), ".worktrees", "rw-" + suffix), branch: "role-workflow/" + suffix};
}

export async function integrationProblem(w: Workflow, targets: PushTarget[], probe: RepoProbe | null) {
  const parallel = w.parallel;
  const run = parallel?.execution;
  if (!run || !parallel.plan || !parallel.baseCommit || !w.worktree) return "통합 worktree를 확인하세요.";
  const branches = parallel.plan.branches.map(b => run.branches[b.id]);
  if (branches.some(b => b?.status !== "accepted" || !b.acceptedSha)) return "모든 갈래의 수락이 필요합니다.";
  const [target] = targets;
  if (targets.length !== 1 || target.branch !== run.baseBranch || target.snapshot || target.publicIntegration ||
      await resolvedFolder(target.repository) !== await resolvedFolder(w.cwd)) return "계획 저장소의 기준 브랜치 대상 한 개가 필요합니다.";
  const checkout = await probe?.identity?.(w.worktree.path);
  if (checkout?.branch !== integrationLocation(w).branch || checkout.head !== target.commit)
    return "대상이 통합 브랜치 HEAD와 다릅니다.";
  for (const sha of [parallel.baseCommit, ...branches.map(b => b.acceptedSha!)])
    if (await probe?.isAncestor?.(w.cwd, sha, target.commit) !== true) return "통합 커밋에 기준 또는 수락 SHA가 누락됐습니다.";
  // Any failing record of the target commit counts, a required check or not.
  if (w.verification.some(v => v.commit === target.commit && (v.state === "failed" || (v.exitCode !== null && v.exitCode !== 0)))) return "대상 커밋의 실패 검사 기록이 있습니다.";
  const missing = checkResults(parallel.plan.requiredChecks, w.verification, target.commit).find(r => r.state !== "passed");
  if (missing) return "필수 검사 로그와 커밋 일치 확인 필요: " + missing.command;
  return null;
}
