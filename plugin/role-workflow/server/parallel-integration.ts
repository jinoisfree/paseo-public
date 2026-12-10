import path from "node:path";
import type {Workflow} from "./engine";
import type {RepoProbe} from "./git";
import type {PushTarget} from "../shared/artifacts";
import {resolvedFolder} from "./workspaces";
import {checkResults, type CheckRecord, type PublicVerdict} from "../shared/parallel-outcome";
import {branchLocation} from "./parallel-git";
import {developmentHistory, destinationProblem} from "./public-history";

export function integrationLocation(w: Workflow) {
  const suffix = w.number + "-" + w.id.slice(0, 8) + "-int";
  return {path: path.join(path.dirname(w.cwd), ".worktrees", "rw-" + suffix), branch: "role-workflow/" + suffix};
}

/**
 * The one judgement of what a finished parallel task may push. `problem` is why it may not (null when it may) and `fix` what
 * to do about it. A public candidate (③) also carries the two-sided verdict that the result card, the completion and the
 * push approval all read; the plain base-branch target (①) is judged exactly as before.
 */
export interface IntegrationCheck { problem: string | null; fix: string; public: PublicVerdict | null }
const refuse = (problem: string, fix: string): IntegrationCheck => ({problem, fix, public: null});
const BASE_FIX = "계획 저장소의 기준 브랜치와 통합 브랜치 HEAD를 푸시대상 한 개로 보고하세요.";

export async function integrationProblem(w: Workflow, targets: PushTarget[], probe: RepoProbe | null) {
  return (await integrationCheck(w, targets, probe)).problem;
}

export async function integrationCheck(w: Workflow, targets: PushTarget[], probe: RepoProbe | null): Promise<IntegrationCheck> {
  const parallel = w.parallel;
  const run = parallel?.execution;
  if (!run || !parallel.plan || !parallel.baseCommit || !w.worktree) return refuse("통합 worktree를 확인하세요.", "통합 worktree가 만들어진 뒤 다시 보고하세요.");
  const branches = parallel.plan.branches.map(b => run.branches[b.id]);
  if (branches.some(b => b?.status !== "accepted" || !b.acceptedSha)) return refuse("모든 갈래의 수락이 필요합니다.", "수락되지 않은 갈래를 끝내고 수락하세요.");
  const [target] = targets;
  if (targets.length !== 1) return refuse("푸시대상은 한 개여야 합니다.", "푸시대상을 한 개만 보고하세요.");
  if (target.publicIntegration && !target.snapshot) return publicIntegrationCheck(w, target, probe);
  if (target.snapshot || target.publicIntegration || target.branch !== run.baseBranch ||
      await resolvedFolder(target.repository) !== await resolvedFolder(w.cwd)) {
    // A target in another repository without publicIntegration is the shape of a public candidate reported as a plain push.
    const other = !target.snapshot && await resolvedFolder(target.repository) !== await resolvedFolder(w.cwd);
    if (other) return refuse("다른 저장소의 일반 대상은 승인할 수 없습니다. 공개 후보는 publicIntegration으로 개발 통합 커밋과 공개 기준 커밋을 함께 지정해야 합니다.",
      "푸시대상에 publicIntegration:{developmentCommit(통합 HEAD), publicBase(공개 원격의 현재 끝)}을 넣고 개발 쪽·공개 쪽 필수 검사를 같은 complete의 verification에 함께 보고하세요.");
    return refuse("계획 저장소의 기준 브랜치 대상 한 개가 필요합니다.", BASE_FIX);
  }
  const checkout = await probe?.identity?.(w.worktree.path);
  if (checkout?.branch !== integrationLocation(w).branch || checkout.head !== target.commit)
    return refuse("대상이 통합 브랜치 HEAD와 다릅니다.", "통합 브랜치 HEAD를 푸시대상 commit으로 보고하세요.");
  for (const sha of [parallel.baseCommit, ...branches.map(b => b.acceptedSha!)])
    if (await probe?.isAncestor?.(w.cwd, sha, target.commit) !== true) return refuse("통합 커밋에 기준 또는 수락 SHA가 누락됐습니다.", "수락된 모든 갈래를 통합 브랜치에 합친 뒤 다시 보고하세요.");
  // Any failing record of the target commit counts, a required check or not.
  if (w.verification.some(v => v.commit === target.commit && (v.state === "failed" || (v.exitCode !== null && v.exitCode !== 0)))) return refuse("대상 커밋의 실패 검사 기록이 있습니다.", "실패한 검사를 고친 뒤 통합 HEAD에서 다시 실행해 보고하세요.");
  const missing = checkResults(parallel.plan.requiredChecks, w.verification, target.commit).find(r => r.state !== "passed");
  if (missing) return refuse("필수 검사 로그와 커밋 일치 확인 필요: " + missing.command, "통합 HEAD에서 필수 검사를 실행하고 종료 코드·로그·커밋을 verification에 보고하세요.");
  return {problem: null, fix: "", public: null};
}

const sameOrInside = (root: string, folder: string) => folder === root || folder.startsWith(root + path.sep);
/** The records whose recorded working folder is the given tree (or inside it), by real path. */
async function recordsWithin(root: string, records: CheckRecord[], cwds: Map<CheckRecord, string>) {
  const real = await resolvedFolder(root);
  const result: CheckRecord[] = [];
  for (const row of records) {
    const cwd = cwds.get(row);
    if (cwd && sameOrInside(real, await resolvedFolder(cwd))) result.push(row);
  }
  return result;
}
const failing = (v: CheckRecord, commit: string) => v.commit === commit && (v.state === "failed" || (v.exitCode !== null && v.exitCode !== 0));

/**
 * ③ A public candidate: a development commit (the integration HEAD) and a public commit in a separate checkout, each judged
 * by itself. The public commit must not carry development history, and the checkout must be somewhere the task does not work.
 */
async function publicIntegrationCheck(w: Workflow, target: PushTarget, probe: RepoProbe | null): Promise<IntegrationCheck> {
  const parallel = w.parallel!, run = parallel.execution!, plan = parallel.plan!, pi = target.publicIntegration!;
  const accepted = plan.branches.map(b => ({id: b.id, sha: run.branches[b.id].acceptedSha!, tip: run.branches[b.id].tip}));
  const verdict = (ok: boolean, problem: string, fix: string, dev: PublicVerdict["development"]["checks"] = [], pub: PublicVerdict["public"]["checks"] = []): IntegrationCheck => ({
    problem: ok ? null : problem, fix: ok ? "" : fix,
    public: {key: "", ok, problem: ok ? "" : problem, fix: ok ? "" : fix, checkedAt: new Date().toISOString(),
      development: {commit: pi.developmentCommit, worktree: w.worktree!.path, checks: dev},
      public: {commit: target.commit, repository: target.repository, remote: target.remote, branch: target.branch, publicBase: pi.publicBase, checks: pub}},
  });
  const no = (problem: string, fix: string) => verdict(false, problem, fix);
  if (!probe?.identity || !probe.isAncestor || !probe.remoteTip || !probe.snapshot) return no("Git 상태를 확인할 수 없습니다.", "저장소와 Git 연결을 확인한 뒤 다시 보고하세요.");
  try {
    const [plan_, integration, publicRepo] = await Promise.all([probe.identity(w.cwd), probe.identity(w.worktree!.path), probe.identity(target.repository)]);
    if (!plan_ || !integration) return no("통합 worktree를 확인하세요.", "통합 worktree가 남아 있는지 확인하세요.");
    if (!publicRepo) return no("공개 후보 저장소를 확인할 수 없습니다.", "푸시대상 repository가 Git 저장소의 최상위 폴더인지 확인하세요.");
    // Where the public checkout may not be: the task's own repository, its integration tree or any branch tree.
    const own = [[plan_.root, "계획 저장소"], [integration.root, "통합 worktree"]] as [string, string][];
    const trees = new Set<string>();
    for (const b of plan.branches) trees.add(await resolvedFolder(branchLocation(w.cwd, w.number, w.id, b.id).path));
    for (const [root, name] of own)
      if (await resolvedFolder(root) === await resolvedFolder(publicRepo.root))
        return no(`공개 대상이 ${name} 자신입니다. 개발 쪽 저장소는 공개 대상이 될 수 없습니다.`, "공개 후보를 별도 저장소(또는 별도 worktree)에 준비하세요.");
    if (trees.has(await resolvedFolder(publicRepo.root))) return no("공개 대상이 갈래 worktree입니다. 갈래 worktree는 공개 대상이 될 수 없습니다.", "공개 후보를 별도 저장소(또는 별도 worktree)에 준비하세요.");

    // Development side: the integration HEAD is the development commit, clean, and contains every accepted commit.
    if (integration.branch !== integrationLocation(w).branch) return no("통합 worktree가 통합 브랜치에 있지 않습니다.", "통합 브랜치에서 통합 결과를 만든 뒤 다시 보고하세요.");
    if (integration.head !== pi.developmentCommit) return no("developmentCommit이 통합 worktree의 HEAD와 다릅니다.", "publicIntegration.developmentCommit에 통합 worktree의 현재 HEAD를 쓰세요.");
    const development = await probe.snapshot(w.worktree!.path);
    if (!development || development.dirty.length || development.incomplete || development.repositories?.length) return no("통합 worktree의 작업 트리가 깨끗하지 않습니다.", "통합 worktree의 변경을 커밋하거나 되돌린 뒤 검사를 다시 실행하세요.");
    for (const sha of [parallel.baseCommit!, ...accepted.map(row => row.sha)])
      if (await probe.isAncestor(w.cwd, sha, pi.developmentCommit) !== true)
        return no("통합 커밋에 기준 또는 수락 SHA가 누락됐습니다.", "수락된 모든 갈래를 통합 브랜치에 합친 뒤 다시 보고하세요.");

    // Public side: the candidate is the checkout's HEAD, clean, descends from the public base, and the remote is at that base.
    if (publicRepo.head !== target.commit) return no("공개 저장소의 HEAD가 후보 SHA와 다릅니다.", "공개 저장소를 후보 커밋으로 맞춘 뒤 후보 SHA를 다시 보고하세요.");
    const candidate = await probe.snapshot(target.repository);
    if (!candidate || candidate.head !== publicRepo.head || candidate.dirty.length || candidate.incomplete || candidate.repositories?.length)
      return no("공개 저장소의 작업 트리가 깨끗하지 않습니다.", "공개 저장소의 변경을 커밋하거나 되돌린 뒤 검사를 다시 실행하세요.");
    if (await probe.isAncestor(target.repository, pi.publicBase, target.commit) !== true) return no("공개 기준 커밋(publicBase)이 후보의 조상이 아닙니다.", "publicBase에 공개 원격의 현재 끝을 쓰고 후보가 그 위에 쌓였는지 확인하세요.");
    const remote = await probe.remoteTip(target);
    if (!remote) return no("공개 원격 브랜치의 끝을 확인하지 못했습니다.", "원격 주소와 브랜치가 맞는지, 원격에 해당 브랜치가 있는지 확인하세요.");
    if (remote !== pi.publicBase && await probe.isAncestor(target.repository, target.commit, remote) !== true)
      return no("공개 원격 브랜치의 끝이 공개 기준 커밋과 다르고 후보를 포함하지도 않습니다.", "원격의 현재 끝을 publicBase로 하여 후보를 다시 준비하세요.");

    // Where it goes and what goes: neither a development remote nor development history.
    const sameCommon = publicRepo.common === plan_.common;
    const destination = await destinationProblem({development: w.cwd, target: target.repository, remote: target.remote, sameCommon,
      branches: [...new Set([run.baseBranch, w.worktree!.baseBranch, plan_.branch, integration.branch].filter((name): name is string => !!name))]});
    if (destination && "unreadable" in destination) return no("공개 원격 주소를 개발 원격과 비교하지 못했습니다.", "원격 설정을 확인한 뒤 다시 보고하세요.");
    if (destination) return no(destination.reason, destination.fix);
    if (sameCommon && publicRepo.branch === (w.worktree!.baseBranch ?? plan_.branch)) return no("공개 체크아웃의 브랜치가 개발 기준 브랜치와 같습니다.", "공개 후보는 개발 기준 브랜치가 아닌 별도 브랜치에 준비하세요.");
    const history = await developmentHistory({
      development: w.cwd, target: target.repository, candidate: target.commit, remoteTip: remote,
      anchors: [parallel.baseCommit!, pi.developmentCommit, ...accepted.flatMap(row => [row.sha, row.tip])],
      sameCommon, publicBranch: publicRepo.branch, remote: target.remote, remoteBranch: target.branch.replace(/^refs\/heads\//, ""),
    });
    if (!history.ok) return no(history.reason, history.fix);

    // Required checks, each side on its own commit and in its own tree; a failing record of either commit refuses at once.
    if (w.verification.some(v => failing(v, pi.developmentCommit) || failing(v, target.commit)))
      return no("개발 쪽 또는 공개 쪽 후보 커밋의 실패 검사 기록이 있습니다.", "실패한 검사를 고친 뒤 양쪽에서 다시 실행해 같은 complete에 보고하세요.");
    const cwds = new Map<CheckRecord, string>(w.verification.map(row => [row, row.cwd]));
    const developmentChecks = checkResults(plan.requiredChecks, await recordsWithin(w.worktree!.path, w.verification, cwds), pi.developmentCommit);
    const publicChecks = checkResults(plan.requiredChecks, await recordsWithin(publicRepo.root, w.verification, cwds), target.commit);
    const lost = developmentChecks.find(row => row.state !== "passed");
    if (lost) return verdict(false, "개발 쪽 필수 검사 기록이 없거나 통합 worktree 밖에서 실행됐습니다: " + lost.command,
      "통합 worktree에서 개발 커밋에 필수 검사를 실행하고 종료 코드·로그·커밋·cwd를 verification에 보고하세요.", developmentChecks, publicChecks);
    const missing = publicChecks.find(row => row.state !== "passed");
    if (missing) return verdict(false, "공개 쪽 필수 검사 기록이 없거나 공개 저장소 밖에서 실행됐습니다: " + missing.command,
      "공개 저장소에서 후보 커밋에 필수 검사를 실행하고 종료 코드·로그·커밋·cwd를 같은 complete의 verification에 함께 보고하세요.", developmentChecks, publicChecks);
    return verdict(true, "", "", developmentChecks, publicChecks);
  } catch {
    return no("공개 통합을 확인하는 중 Git 오류가 났습니다.", "저장소 상태를 확인한 뒤 다시 보고하세요.");
  }
}
