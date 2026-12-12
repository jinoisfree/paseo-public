import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { canonicalDecision } from "../shared/plan-approval";
import type { RetirementInput } from "../shared/managed-push";
import { FOLLOW_UP_ACTIVE } from "../shared/follow-up";
import type { Workflow } from "./engine";
import type { RepoProbe } from "./git";
import { inspectVerification } from "./artifacts";
import { resolvedFolder } from "./workspaces";
import type { ResultDelivery } from "./result-delivery";
import { parseDecision } from "./protocol";

/** An owner instruction binds all observations and both targets to this single operation. */
export async function authorizeRetirement(policyFile: string, input: RetirementInput) {
  const file = path.join(path.dirname(policyFile), "retire-implementation.json");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (handle) {
    try {
      const info = await handle.stat();
      if (info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o600 && info.size <= 512 * 1024) {
        const instruction = JSON.parse(await handle.readFile("utf8"));
        if (canonicalDecision(instruction) === canonicalDecision({ version: 1, ...input })) return;
      }
    } finally { await handle.close(); }
  }
  throw new Error("이 인계와 검증 대상에 일치하는 운영자 복구 지시가 필요합니다.");
}

export function capturedImplementation(w: Workflow, d: ResultDelivery, input: RetirementInput) {
  const pending = w.pending, inbox = w.inbox;
  if (w.mode !== "federated" || w.isolation !== "worktree" || !w.plan || !w.execute ||
      w.parentId || w.parallel || w.generalTransition || w.status !== "active" || w.phase !== "execute" ||
      w.progress !== "done" || !w.pushApprovalPending || w.invalidTargets || w.managedPush ||
      w.held || w.quotaPause || w.transientPause || w.planConflict || w.placement ||
      w.verdictIssue || w.verdict?.judgement !== "완료" || w.verdict.condition !== "교차 모델" ||
      canonicalDecision(w.pushTargets) !== canonicalDecision([input.expectedTarget]))
    throw new Error("기존 최종 판정·푸시 대상 또는 현재 작업 단계가 복구 조건과 다릅니다.");
  if (pending?.role !== "execute" || pending.stage !== "sent" || pending.id !== input.deliveryId ||
      pending.deliveryHash !== input.deliveryHash || d.workflowId !== w.id || d.agentId !== w.execute.id ||
      d.deliveryId !== input.deliveryId || d.deliveryHash !== input.deliveryHash || d.turnKey !== input.turnKey ||
      d.ended || d.phase !== "captured" || d.outcome !== "completed" || !d.turnId || !d.receiptId ||
      !d.resultMessageId || d.continuation || d.reviewDeliveryId || d.coordinationRepairRequested ||
      !inbox || !inbox.answers || inbox.failed !== null || inbox.canceled || inbox.agentId !== d.agentId ||
      inbox.key !== d.turnKey || inbox.turnId !== d.turnId || parseDecision(inbox.text).status !== "result")
    throw new Error("보존된 구현 결과의 전달·수신·완료 턴을 확인할 수 없습니다.");
  const unresolved = d.coordination.items.filter(i => i.stage !== "applied" && i.stage !== "cancelled");
  if (!unresolved.length || unresolved.some(i => i.stage !== "open" || i.payload.kind !== "question" || i.answer !== null) ||
      d.coordination.outbox.some(e => e.kind !== "show_card" || !unresolved.some(i => i.itemId === e.itemId)))
    throw new Error("미답 질문 이외에 수신이나 반영이 남은 작업이 있습니다.");
  return unresolved;
}

/** Only an exactly named, reviewed but undispatched version can expire with its stale executor. */
export function expireReviewedFollowUp(w: Workflow, expected: RetirementInput["followUp"]) {
  const f = w.followUp;
  if (!expected && (!f || (!FOLLOW_UP_ACTIVE.includes(f.stage) && f.stage !== "stopped"))) return;
  if (!expected || !f || f.generation !== expected.generation || f.version?.hash !== expected.planHash ||
      f.version.planScope !== "within" || f.verdict?.planHash !== expected.planHash ||
      f.verdict.verdict !== "APPROVED" || f.verdict.scope !== "within" || f.reviewed.at(-1) !== expected.planHash ||
      f.stage !== "passed" || f.step !== 3 || f.enacted || f.pending || f.queued || f.reviewAttempt || f.resumeStage)
    throw new Error("지정된 후속 계획의 세대·통과 지문·미전달 상태가 일치해야 합니다.");
  f.stage = "expired";
  f.reason = "검증된 결과의 인계를 종료해 미전달 후속 계획을 만료했습니다.";
}

export async function verifyRetirement(w: Workflow, probe: RepoProbe | null, input: RetirementInput) {
  const { target, expectedTarget } = input;
  if (!w.worktree || !w.verdict || target.repository !== expectedTarget.repository || target.remote !== expectedTarget.remote ||
      target.branch !== expectedTarget.branch || await resolvedFolder(w.worktree.path) !== await resolvedFolder(target.repository))
    throw new Error("기존 작업 폴더·원격·브랜치가 일치해야 합니다.");
  const identity = await probe?.identity?.(target.repository);
  if (!identity || await resolvedFolder(identity.root) !== await resolvedFolder(w.worktree.path) ||
      identity.branch !== w.worktree.branch || identity.head !== target.commit ||
      (expectedTarget.commit !== target.commit && await probe?.isAncestor?.(target.repository, expectedTarget.commit, target.commit) !== true))
    throw new Error("기존 대상에서 이어진 구현 브랜치의 현재 커밋을 확인할 수 없습니다.");
  const records = await Promise.all(input.verification.map(v => inspectVerification(probe, w.cwd, v)));
  const root = await resolvedFolder(w.worktree.path);
  if (!w.verification.length || w.verification.some(v => v.commit !== expectedTarget.commit || v.state !== "matched" ||
      !records.some(check => check.command === v.command)) ||
      records.some(v => v.state !== "matched" || v.commit !== target.commit) ||
      !(await Promise.all([...records, ...w.verification].map(v => resolvedFolder(v.cwd)))).every(dir => dir === root))
    throw new Error("기존 및 새 커밋의 검증 명령·종료 코드·로그·깨끗한 작업 트리를 확인하세요.");
  const report = path.resolve(w.cwd, input.verdict.path);
  if (report !== path.resolve(w.cwd, w.verdict.path) || !(await readFile(report, "utf8")).includes(target.commit))
    throw new Error("최종 판정서에 새 전체 커밋과 교차 검증 결과를 기록하세요.");
  return records;
}
