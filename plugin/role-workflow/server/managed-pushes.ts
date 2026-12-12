import type { Settings } from "../shared/contracts";
import type { ManagedPush } from "../shared/managed-push";
import type { Snapshot, Workflow, WorkflowPort } from "./engine";
import type { RepoProbe } from "./git";
import type { ManagedPushRunner } from "./managed-push";
import { REMOTE_ADVANCED_ERROR, REMOTE_ADVANCED_NOTICE } from "./managed-push";
import { pushReviewKey } from "./push-review";
import { parseDecision } from "./protocol";
import { checkWorktreeBase, integrateWorktree } from "./worktree";

/** An unread turn without a readable block is not an approval request; it must not fail the readiness check itself. */
function readDecision(text: string) {
  try {
    return parseDecision(text);
  } catch {
    return null;
  }
}

/** What the approved (managed) push needs from the engine. State maps stay owned by the engine. */
export interface ManagedPushHost {
  runner(): ManagedPushRunner;
  /** Pushes this process is running, by request ID; guards against a second run. */
  executions(): Map<string, ManagedPush>;
  /** Requests whose read-only recheck is in progress. */
  checking(): Set<string>;
  port(): WorkflowPort;
  probe(): RepoProbe | null;
  stopped(): boolean;
  serial<T>(work: () => Promise<T>): Promise<T>;
  db(): Promise<{ workflows: Workflow[] }>;
  save(): Promise<void>;
  now(): number;
  touch(w: Workflow, detail: string): void;
  settings(): Promise<Settings>;
  invalidatePush(w: Workflow, progress?: Workflow["progress"]): void;
  setPushUnverified(w: Workflow, value: boolean): void;
  renameWorkspaces(w: Workflow, marker: boolean): Promise<unknown>;
  queuePushReview(w: Workflow): Promise<void>;
  cleanupWorktree(w: Workflow): Promise<void>;
  quiet(snapshot: Snapshot): boolean;
  retiredPreview(w: Workflow): Promise<boolean>;
  busyWriter(w: Workflow): Promise<Workflow | null>;
}

/**
 * The approved push: prepare shows the exact targets, execute runs them once after the user's
 * approval, recheck reads the remote without writing, and results are applied to the task only
 * when they belong to its current push phase.
 */
export class ManagedPushes {
  constructor(private readonly host: ManagedPushHost) {}
  async pushWorkflow(id: string) {
    const w = (await this.host.db()).workflows.find((entry) => entry.id === id);
    if (!w) throw new Error("작업을 찾을 수 없습니다.");
    return w;
  }
  async pushReady(w: Workflow, preview = false) {
    // A paused planner may already have published the exact approval request. Keep its
    // inbox for history; explicit prepare/approve must not restart implementation to read it.
    // compacted records an earlier completed compaction, not failure of the final response.
    // Active compaction remains blocked by the member/snapshot checks below.
    // A contract 8·9 parallel task is kept read-only; its push is never offered again.
    if (w.parentId || w.parallel) throw new Error("지원이 끝난 예전 병렬개발 작업은 푸시할 수 없습니다.");
    const inbox = w.inbox;
    const decision = inbox && inbox.agentId === w.plan?.id && inbox.failed === null &&
      !inbox.canceled && !inbox.answers ? readDecision(inbox.text) : null;
    const approvalRequest = w.progress === "done" && (decision?.status === "input" || decision?.status === "complete") &&
      !!decision.pushTargets?.length && pushReviewKey(decision.pushTargets) === pushReviewKey(w.pushTargets);
    // A stopped task already showing an approval wait can keep what its last repair left: a message the host queued but
    // never sent, or an unread side turn. Neither reached a running conversation, so neither guards the shown targets.
    // A sent or retried delivery, and an unread answer to one, still refuse (its conversation may still be producing work).
    const stopped = w.status !== "active" && w.pushApprovalPending === true;
    const leftover = stopped && w.pending?.stage === "queued" && !w.pending.retry;
    const unread = stopped && !!inbox && inbox.failed === null && !inbox.canceled && !inbox.answers &&
      inbox.failureTurnId === undefined;
    // A stopped flow whose executor result was never received cannot finish its delivery by itself; the user resumes it.
    if (!leftover && w.pending?.role === "execute" && (w.status === "needs_input" || w.status === "paused"))
      throw new Error("구현 결과를 아직 받지 못한 전달이 남아 있습니다. 작업을 재개해 결과를 받은 뒤 푸시 대상을 확인하세요.");
    if (w.mode === "undecided" || w.generalTransition || (w.pending && !leftover) || (inbox && !approvalRequest && !unread))
      throw new Error("현재 작업 전달이 끝난 뒤 푸시 대상을 확인하세요.");
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (!member) continue;
      const snapshot = await this.host.port().inspect(member.id);
      const reviewing = preview && member.id === w.plan?.id && snapshot?.status === "running" &&
        !snapshot.permission && !snapshot.questions?.length && await this.host.retiredPreview(w);
      if (!snapshot || snapshot.archived || member.compaction || (!reviewing && !this.host.quiet(snapshot)))
        throw new Error("실행 중인 대화가 끝난 뒤 푸시하세요.");
    }
    if (await this.host.busyWriter(w)) throw new Error("같은 저장소에서 다른 작업이 진행 중입니다.");
  }
  prepareManagedPush(id: string) {
    return this.host.serial(async () => {
      const w = await this.pushWorkflow(id);
      await this.pushReady(w, true);
      if (["plan", "active"].includes(w.progress) || w.invalidTargets || !w.pushTargets.length)
        throw new Error("구현·검증 후 푸시할 저장소·원격·브랜치·전체 커밋을 먼저 보고하세요.");
      if (w.managedPush && ["running", "checking", "unknown"].includes(w.managedPush.state))
        throw new Error("기존 푸시 결과를 먼저 확인하세요. 같은 실행을 다시 시작하지 않습니다.");
      if (
        w.managedPush?.state === "pushed" &&
        pushReviewKey(w.managedPush.targets) === pushReviewKey(w.pushTargets)
      )
        return w.managedPush;
      await this.assertWorktreeBase(w, w.pushTargets);
      const record = await this.host.runner().prepare(w.id, w.pushEpoch, w.pushTargets);
      for (const other of (await this.host.db()).workflows) {
        const active = other.managedPush;
        if (other.id === id || !active || !["running", "checking"].includes(active.state)) continue;
        if (
          active.targets.some((left) =>
            record.targets.some(
              (right) => left.remoteUrl === right.remoteUrl && left.branch === right.branch,
            ),
          )
        )
          throw new Error("같은 원격 브랜치에 다른 작업의 푸시가 진행 중입니다.");
      }
      w.managedPush = record;
      w.managedRetry = null;
      this.host.invalidatePush(w);
      await this.host.save();
      await this.host.renameWorkspaces(w, (await this.host.settings()).titleMarker);
      return record;
    });
  }
  private async assertWorktreeBase(w: Workflow, targets: Workflow["pushTargets"]) {
    const base = await checkWorktreeBase(w, this.host.probe(), targets);
    if (!base.ok) {
      this.host.touch(w, base.detail);
      if (w.managedPush?.state === "prepared") w.managedPush = null;
      if (base.needsMerge) await this.notifyMerge(w, targets, base.detail);
      else await this.host.save();
      throw new Error(base.detail);
    }
  }
  private async notifyMerge(w: Workflow, targets: Workflow["pushTargets"], detail: string) {
    const key = [...new Set(targets.map(target => target.commit))].sort().join(":");
    const notify = w.plan && !w.worktreeMergeNotices.includes(key);
    if (notify) w.worktreeMergeNotices.push(key);
    await this.host.save();
    if (!notify) return;
    const approval = detail === REMOTE_ADVANCED_ERROR
      ? "푸시 거절 뒤 합치기는 사용자 결정을 먼저 받아야 합니다. 승인되면 다음 절차를 진행하세요.\n" : "";
    const instruction = targets.some(t => t.snapshot)
      ? `${detail}\n공개 스냅샷의 원격·tree·개발 커밋을 다시 검토해 새 후보와 승인을 준비하세요. 개발 이력을 공개 이력에 merge/rebase하거나 일반 모드로 바꾸어 우회하지 마세요.`
      : w.isolation === "worktree" && w.mode === "federated"
      ? `${detail}\n${approval}구현 담당에게 최신 기준 브랜치를 worktree 브랜치에 merge하고 충돌을 정리한 뒤 전체 시험을 다시 실행하도록 보완 plan을 지시하세요. 결과를 재검증한 커밋으로 pushTargets를 갱신하세요. 두 작업의 의도 판단이 필요한 충돌은 사용자에게 input으로 묻고, rebase·force로 이력을 다시 쓰지 마세요. 플러그인은 merge를 실행하지 않습니다.`
      : REMOTE_ADVANCED_NOTICE;
    try {
      // The same message ID keeps a retried notice from being delivered twice.
      await this.host.port().send(w.plan!.id, `작업 ID: ${w.id}\n${instruction}`,
        `role-workflow-worktree-merge:${w.id}:${key}`);
    } catch {
      // Not delivered: forget the mark so the next attempt sends it again.
      w.worktreeMergeNotices = w.worktreeMergeNotices.filter(notice => notice !== key);
      await this.host.save().catch(() => {});
    }
  }
  async managedRequest(id: string, requestId: string) {
    const w = await this.pushWorkflow(id);
    const record = await this.host.runner().read(requestId);
    if (record.workflowId !== id || record.epoch !== w.pushEpoch || w.managedPush?.id !== requestId)
      throw new Error("작업 또는 푸시 대상이 바뀌었습니다. 최신 대상을 다시 확인하세요.");
    return { w, record };
  }
  async assertPushUncontended(record: ManagedPush) {
    const records = [
      ...this.host.executions().values(),
      ...(await this.host.db()).workflows.map((w) => w.managedPush),
    ];
    for (const other of records) {
      if (!other || other.id === record.id || !["running", "checking"].includes(other.state))
        continue;
      if (
        other.targets.some((a) =>
          record.targets.some((b) => a.remoteUrl === b.remoteUrl && a.branch === b.branch),
        )
      )
        throw new Error("같은 원격 브랜치에 다른 푸시가 진행 중입니다.");
    }
  }
  async executeManagedPush(id: string, requestId: string, approved: boolean) {
    if (approved !== true) throw new Error("표시한 대상의 명시적 푸시 승인이 필요합니다.");
    await this.host.serial(async () => {
      const { w, record } = await this.managedRequest(id, requestId);
      if (record.state !== "prepared" || this.host.executions().has(requestId)) return;
      await this.pushReady(w);
      await this.assertPushUncontended(record);
      if (pushReviewKey(record.targets) !== pushReviewKey(w.pushTargets))
        throw new Error("푸시 대상이 바뀌었습니다. 최신 대상을 다시 확인하세요.");
      await this.assertWorktreeBase(w, record.targets);
      this.host.executions().set(requestId, { ...record, state: "running" });
      w.managedPush = { ...record, state: "running" };
      this.host.invalidatePush(w);
      try {
        await this.host.save();
      } catch (error) {
        // No runner was called yet. A storage failure must not leave a phantom active push.
        this.host.executions().delete(requestId);
        w.managedPush = record;
        throw error;
      }
    });
    try {
      // Network work does not hold the workflow queue. Its receipt remains bound to this epoch.
      const result = await this.host.runner().execute(requestId);
      await this.host.serial(async () => this.applyManagedPush(await this.pushWorkflow(id), result));
      return result;
    } finally {
      this.host.executions().delete(requestId);
    }
  }
  async recheckManagedPush(id: string, requestId: string) {
    // Registered as checking in the same queue turn that validated the request, so abandon refuses until it settles.
    // An automatic recheck already registered under the same request keeps its own registration.
    const owned = await this.host.serial(async () => {
      await this.managedRequest(id, requestId);
      if (this.host.checking().has(requestId)) return false;
      this.host.checking().add(requestId);
      return true;
    });
    try {
      const result = await this.host.runner().recheck(requestId);
      await this.host.serial(async () => {
        // A task that left the list meanwhile keeps its result in history only.
        const w = (await this.host.db()).workflows.find((entry) => entry.id === id);
        if (w) await this.applyManagedPush(w, result);
      });
      return result;
    } finally {
      if (owned) this.host.checking().delete(requestId);
    }
  }
  async applyManagedPush(w: Workflow, record: ManagedPush) {
    // After a reload the new engine reads the durable record; a stale copy must not save over it.
    if (this.host.stopped()) return;
    if (
      record.workflowId !== w.id ||
      record.epoch !== w.pushEpoch ||
      w.managedPush?.id !== record.id
    )
      return; // A late result remains in history; it cannot finish a newer phase.
    w.managedPush = record;
    if (record.state === "unknown" && record.targets.every((t) => t.exitCode === 0)) {
      if (w.managedRetry?.requestId !== record.id)
        w.managedRetry = { requestId: record.id, attempts: 0, after: this.host.now() + 30_000 };
    } else w.managedRetry = null;
    this.host.invalidatePush(w);
    if (record.state === "pushed") {
      await this.managedCompleted(w, record);
    } else {
      w.progress = "done";
      w.artifactNotice =
        record.error ||
        ({
          prepared: "표시한 대상의 푸시 승인을 기다립니다.",
          running: "승인한 커밋을 푸시하고 있습니다.",
          checking: "실행은 끝났으며 원격 반영을 확인하고 있습니다.",
          failed: "푸시에 실패했습니다. 실행 기록을 확인하세요.",
          unknown: "실행 결과 확인이 필요합니다. 자동으로 다시 푸시하지 않습니다.",
        })[record.state];
    }
    if (record.state === "failed" && record.targets.some(target => target.error === REMOTE_ADVANCED_ERROR && target.verified !== true))
      await this.notifyMerge(w, record.targets, REMOTE_ADVANCED_ERROR);
    else await this.host.save();
    await this.host.renameWorkspaces(w, (await this.host.settings()).titleMarker);
  }
  async managedCompleted(w: Workflow, record: ManagedPush) {
    this.host.setPushUnverified(w, false);
    w.pushTargets = record.targets.map(({ repository, remote, branch, commit, snapshot, publicIntegration }) => ({
      repository,
      remote,
      branch,
      commit,
      ...(snapshot ? { snapshot } : {}),
      // The public candidate's identity is part of its approval key; the record of a pushed target must keep it.
      ...(publicIntegration ? { publicIntegration } : {}),
    }));
    w.invalidTargets = false;
    w.pushCheck = {
      checkedAt: record.updatedAt,
      targets: w.pushTargets.map((target) => ({ ...target, result: "pushed" as const })),
    };
    w.progress = "pushed";
    w.artifactNotice = record.targets.some(t => t.snapshot)
      ? "공개 스냅샷 반영 확인. 개발 checkout·worktree·증거를 보존합니다." : "";
    await integrateWorktree(w, this.host.probe(), record);
    await this.host.cleanupWorktree(w);
    await this.host.queuePushReview(w);
  }
  async syncManagedPush(w: Workflow) {
    const current = w.managedPush;
    if (!current || this.host.executions().has(current.id)) return;
    let record: ManagedPush;
    try {
      record = await this.host.runner().read(current.id);
    } catch {
      // Unreadable receipts must stay visible as unknown, never be reconstructed from prose.
      if (current.state !== "unknown")
        await this.applyManagedPush(w, {
          ...current,
          state: "unknown",
          error: "푸시 기록을 읽지 못했습니다. 원본 기록 복구가 필요합니다.",
        });
      return;
    }
    // A failure while applying a record that was read (saving, titles) is not a read failure:
    // it propagates to the caller's retry instead of turning a confirmed push into "unknown".
    if (JSON.stringify(record) !== JSON.stringify(current))
      await this.applyManagedPush(w, record);
    await this.retryManagedPush(w);
  }
  async retryManagedPush(w: Workflow) {
    const retry = w.managedRetry;
    if (
      !retry ||
      retry.after > this.host.now() ||
      retry.attempts >= 5 ||
      this.host.checking().has(retry.requestId)
    )
      return;
    retry.attempts++;
    retry.after = this.host.now() + Math.min(30_000 * 2 ** retry.attempts, 300_000);
    await this.host.save();
    this.host.checking().add(retry.requestId);
    // Recovery only reads the remote. It never invokes execute(), even after a disconnect.
    void this.host.runner()
      .recheck(retry.requestId)
      .then((result) =>
        this.host.serial(async () => this.applyManagedPush(await this.pushWorkflow(w.id), result)),
      )
      .catch(() => {})
      .finally(() => this.host.checking().delete(retry.requestId));
  }
}
