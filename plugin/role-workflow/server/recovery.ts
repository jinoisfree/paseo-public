import { createHash } from "node:crypto";
import type { RecoveryDiagnostic, Settings } from "../shared/contracts";
import { capabilities } from "../shared/capabilities";
import type { DeliveryQuery, DeliveryRead, Workflow, WorkflowPort } from "./engine";
import { recordQuotaFailure, usageLimit, quotaDelay, quotaCheckDue, authFailure } from "./quota";
import { isFinished } from "./archive";
import { transientFailure, transientDelay, AUTH_POLL_MS, AUTH_BLIND_RETRY_MS } from "./transient";

/** Legacy sent/sending entries were charged at their durable send boundary. */
export function pendingCharged(pending: NonNullable<Workflow["pending"]>): boolean {
  return pending.budgetCharged ?? (pending.stage === "sent" || pending.stage === "sending");
}
export function recoveryCharged(record: { budgetCharged?: boolean; sourcePendingId?: string | null } | null): boolean {
  return !!record?.budgetCharged && !!record.sourcePendingId;
}
function instruction(pending: Workflow["pending"]) {
  return { prompt: pending?.prompt ?? null, instruction: pending?.instruction ?? false,
    // A follow-up review's message is resent by its own channel, never queued as the flow's pending.
    ...(pending && "purpose" in pending ? { followUp: true } : {}),
    budgetCharged: pending ? pendingCharged(pending) : false,
    sourcePendingId: pending ? pending.sourcePendingId ?? pending.id : null };
}

type Role = "plan" | "execute" | "reviewer";
type Settled = Extract<DeliveryRead, { kind: "settled" }>;
type Recipient = { role: Role; agentId: string; deliveryId: string };

export function duplicateNotice({ role, agentId, deliveryId }: Recipient, nextCheckAt: number | "exhausted" | null) {
  const label = { plan: "계획 담당", execute: "구현 담당", reviewer: "계획 검토 담당" }[role];
  const next = nextCheckAt === "exhausted" ? " 자동 이력 확인 한도를 모두 사용했습니다." :
    nextCheckAt === null ? "" : ` 다음 확인 예정 시각은 ${new Date(nextCheckAt).toISOString()}입니다.`;
  return `전달 ID ${deliveryId}에서 중복 실행을 확인했습니다. 원본 결과를 확정할 수 없어 인계를 보류합니다.${next} ${label} 대화(${agentId})에서 두 실행 결과를 확인하세요.`;
}

export function verifiedDuplicateTurns(read: Extract<DeliveryRead, { kind: "waiting" }>): boolean {
  const turns = read.duplicateTurns;
  return !!(turns?.[0].trim() && turns[1].trim() && turns[0] !== turns[1]);
}
export type RecoveryTrigger = "tick" | "restart" | "event" | "request";
export type RecoveryDecision =
  | { kind: "wait"; reason: string; nextCheckAt: number | null }
  | { kind: "recover"; deliveryId: string; settled: Settled; observedSingleTurn?: true }
  | { kind: "retry"; deliveryId: string }
  | { kind: "decision"; reason: string };
const MAX_RECOVERY_READS = 6;
const wait = (reason: string, nextCheckAt: number | null = null): RecoveryDecision => ({ kind: "wait", reason, nextCheckAt });
function modeLimit(w: Workflow, settings: Settings, pending: NonNullable<Workflow["pending"]>) {
  return capabilities(w).automatic && (w.cycles >= settings.maxCycles ||
    w.turns >= settings.maxTurns && !pendingCharged(pending));
}

/** What usage-limit and transient-error recovery needs from the engine. */
export interface RecoveryHost {
  port(): Pick<WorkflowPort, "quotaAccount" | "inspect" | "authFingerprint">;
  readOriginal(query: DeliveryQuery): Promise<DeliveryRead>;
  readLatest(agentId: string): Promise<Pick<NonNullable<Settled["history"]>, "turnId" | "messageIds" | "messageTurns">>;
  checkpoint(): Promise<void>;
  /** Follow-up and protected result deliveries have their own observers and senders. */
  protectedDelivery(w: Workflow): boolean;
  now(): number;
  settings(): Promise<Settings>;
  touch(w: Workflow, detail: string): void;
  resume(w: Workflow, message: string, automatic: boolean): Promise<Workflow["status"]>;
  followUpBeforeRetry?(w: Workflow): Promise<boolean>;
  limitDetail(w: Workflow): string;
  /** True while a conversation's compaction is still running. */
  compacting(agentId: string): boolean;
}

/**
 * Usage-limit pauses and transient-error pauses: recording them, retrying on schedule within
 * their budgets, and stopping with guidance when a retry is no longer safe. Runs inside the
 * engine's serial queue; it never resends a delivery on its own (resume decides that).
 */
export class Recovery {
  constructor(private readonly host: RecoveryHost) {}

  candidate(w: Workflow) {
    const { pending } = w;
    const mode = capabilities(w);
    if (!(mode.automatic || mode.standalone) || this.host.protectedDelivery(w) || !pending ||
        w.plan?.compactionError || [w.plan, w.execute, w.reviewer].some(member => member?.compaction) ||
        !["active", "error"].includes(w.status) && !(w.status === "paused" && (w.quotaPause || w.transientPause)) ||
        w.asker || w.held || w.heldApproval || w.implementationReserved || w.planIssue ||
        w.generalTransition || w.pushApprovalPending || w.managedPush || w.pushUnverified ||
        (w.inbox && w.inbox.failureTurnId === undefined)) return null;
    // A normal freshly queued, running or just-sent delivery remains with the existing engine path.
    if (w.status === "active" && !w.recoveryCheck?.delivery &&
        !(w.recoveryCheck && pending.stage === "sending" && !w.recoveryCheck.reason.startsWith("후속 검토 원본 확인 대기"))) return null;
    const member = w[pending.role];
    if (!member?.workspaceId) return null;
    const check = w.recoveryCheck?.delivery;
    const deliveryId = pending.stage === "queued" && check?.retryId === pending.id ? check.deliveryId :
      pending.stage === "queued" && pending.retry ? pending.sourcePendingId ?? pending.id : pending.id;
    const failureTurn = w.inbox?.failureTurnId ?? (check?.deliveryId === deliveryId ? check.ending?.turnId : undefined);
    const logicalId = pending.sourcePendingId ?? pending.id;
    const deliveryKey = this.eventKey(logicalId, deliveryId);
    const eventKey = failureTurn ? this.eventKey(logicalId, failureTurn) : deliveryKey;
    // A late failure hook may refine the recovery lookup. It is still the same delivery for diagnostics.
    const recorded = (key: string) => w.recoveryDiagnostics?.current?.eventKey === key ||
      w.recoveryDiagnostics?.recent.some(event => event.eventKey === key);
    const diagnosticKey = eventKey !== deliveryKey && !recorded(deliveryKey) && recorded(eventKey) ? eventKey : deliveryKey;
    // A late candidate's failure is not a fresh recovery budget for a known duplicate.
    const checkKey = check?.deliveryId === deliveryId && check.agentId === member.id && this.hasDuplicate(w, diagnosticKey)
      ? check.eventKey : eventKey;
    return { pending, member, deliveryId, eventKey: checkKey, diagnosticKey, failureTurn };
  }

  due(w: Workflow): number | null {
    const item = this.candidate(w);
    if (!item || w.quotaPause || w.transientPause) return null;
    const check = w.recoveryCheck;
    if (check?.delivery && check.delivery.eventKey !== item.eventKey) return 0;
    if (check?.delivery?.stopped || (check?.attempts ?? 0) >= MAX_RECOVERY_READS) return null;
    return check?.nextCheckAt ?? 0;
  }

  eventKey(logicalId: string, turnKey: string) {
    return createHash("sha256").update(JSON.stringify([logicalId, turnKey])).digest("hex");
  }

  hasDuplicate(w: Workflow, eventKey: string) {
    const event = w.recoveryDiagnostics?.current;
    return event?.eventKey === eventKey && !event.closed && event.duplicate;
  }

  pendingDuplicate(w: Workflow) {
    const pending = w.pending;
    if (!pending || !w.recoveryDiagnostics?.current?.duplicate || this.host.protectedDelivery(w)) return false;
    const active = this.candidate(w);
    if (active) return this.hasDuplicate(w, active.diagnosticKey);
    const logicalId = pending.sourcePendingId ?? pending.id;
    if (this.hasDuplicate(w, this.eventKey(logicalId, pending.id))) return true;
    // Pausing removes the schedule. A legacy event may still be keyed by its saved, same-owner failed turn.
    const failure = w.inbox;
    return !!failure?.failureTurnId && failure.agentId === w[pending.role]?.id &&
      this.hasDuplicate(w, this.eventKey(logicalId, failure.failureTurnId));
  }

  duplicateCheckTime(w: Workflow, item: NonNullable<ReturnType<Recovery["candidate"]>>) {
    const check = w.recoveryCheck;
    if (check?.delivery?.eventKey !== item.eventKey || check.delivery.agentId !== item.member.id ||
        check.delivery.deliveryId !== item.deliveryId) return null;
    if (check.attempts >= MAX_RECOVERY_READS) return "exhausted";
    return check.delivery.stopped ? null : check.nextCheckAt;
  }

  clearDuplicateNotice(w: Workflow) {
    const event = w.recoveryDiagnostics?.current;
    if (!event?.duplicateNotice) return;
    if (w.detail === event.duplicateNotice) this.host.touch(w, "현재 전달 상태를 확인하고 있습니다.");
    delete event.duplicateNotice;
  }

  observe(w: Workflow, eventKey: string, category: string, decision: RecoveryDecision["kind"], reason: string,
    options: Partial<Pick<RecoveryDiagnostic, "receivedAt" | "closed" | "unattended">> & { duplicate?: boolean | null } = {}) {
    const summary = (w.recoveryDiagnostics ??= { current: null, recent: [] });
    const recent = summary.recent.find(event => event.eventKey === eventKey);
    const previous = recent ?? (summary.current?.eventKey === eventKey ? summary.current : null);
    // A confirmed duplicate remains observed even if a later history read is incomplete.
    const duplicate = previous?.duplicate === true || options.duplicate === true;
    const duplicateKnown = duplicate || (options.duplicate === undefined
      ? previous?.observationKnown?.duplicate === true : options.duplicate === false);
    const manuallyRedelivered = previous?.manuallyRedelivered ?? false;
    const manualKnown = manuallyRedelivered || previous?.observationKnown?.manuallyRedelivered === true;
    if (recent) {
      if (options.duplicate === undefined) return;
      recent.duplicate = duplicate;
      recent.observationKnown = { unattended: recent.unattended || recent.observationKnown?.unattended === true,
        duplicate: duplicateKnown, manuallyRedelivered: manualKnown };
      return;
    }
    if (summary.current?.eventKey !== eventKey || options.closed) this.clearDuplicateNotice(w);
    if (summary.current && summary.current.eventKey !== eventKey) {
      const past = summary.current;
      summary.recent.unshift({ ...past, closed: true, unattended: false,
        observationKnown: { unattended: true, duplicate: past.duplicate || past.observationKnown?.duplicate === true,
          manuallyRedelivered: past.manuallyRedelivered || past.observationKnown?.manuallyRedelivered === true } });
      summary.recent.length = Math.min(summary.recent.length, 32);
    }
    const unattended = options.closed ? false : options.unattended ?? previous?.unattended ?? false;
    const current: RecoveryDiagnostic = {
      eventKey, category: previous?.category ?? category, observedAt: previous?.observedAt ?? this.host.now(),
      decision, reason, receivedAt: options.receivedAt ?? previous?.receivedAt ?? null, closed: options.closed ?? false,
      unattended, duplicate, manuallyRedelivered,
      ...(previous?.duplicateNotice && !options.closed ? { duplicateNotice: previous.duplicateNotice } : {}),
      observationKnown: { unattended: unattended || options.closed === true || options.unattended !== undefined ||
        previous?.observationKnown?.unattended === true, duplicate: duplicateKnown, manuallyRedelivered: manualKnown },
    };
    summary.current = current;
    if (current.closed) {
      summary.recent.unshift(current);
      summary.recent.length = Math.min(summary.recent.length, 32);
      summary.current = null;
    }
  }

  async reconcile(w: Workflow, trigger: RecoveryTrigger, explicit = false): Promise<RecoveryDecision> {
    const item = this.candidate(w);
    if (!item) return wait("owned-or-stopped");
    const { pending, deliveryId, member, eventKey, diagnosticKey, failureTurn } = item;
    const now = this.host.now();
    const reservation = w.quotaPause ?? w.transientPause;
    if (reservation) {
      const reason = w.quotaPause ? "quota-reserved" : "transient-reserved";
      this.observe(w, diagnosticKey, "delivery-recovery", "wait", reason, { unattended: false });
      return wait(reason, reservation.nextCheckAt);
    }
    const previous = w.recoveryCheck;
    const saved: NonNullable<NonNullable<Workflow["recoveryCheck"]>["delivery"]> =
      previous?.delivery?.eventKey === eventKey ? { ...previous.delivery } :
      { eventKey, deliveryId, agentId: member.id,
        ...(failureTurn ? { ending: { turnId: failureTurn, outcome: "failed" as const } } : {}) };
    const attempts = previous?.delivery && previous.delivery.eventKey !== eventKey ? 0 : previous?.attempts ?? 0;
    const stopped = saved.stopped || attempts >= MAX_RECOVERY_READS;
    const explicitAfterStop = explicit && trigger === "request" && stopped && !saved.explicitChecked;
    let duplicate: boolean | null | undefined;
    const finishWait = (reason: string, count = attempts, decision: "wait" | "decision" = "wait"): RecoveryDecision => {
      const exhausted = (explicitAfterStop || count >= MAX_RECOVERY_READS) && decision === "wait";
      const code = exhausted ? (reason === "retry-preflight" ? "retry-preflight-exhausted" : reason) : reason;
      const nextCheckAt = decision === "decision" || exhausted ? null :
        Math.max(now + transientDelay(count - 1), saved.failure?.quotaRetryAt ?? 0);
      w.recoveryCheck = { attempts: count, reason: code, lastCheckedAt: count === attempts ? previous?.lastCheckedAt ?? now : now,
        nextCheckAt: nextCheckAt ?? now, delivery: { ...saved, stopped: nextCheckAt === null } };
      // A future check has an engine owner; a stopped check has a decision reason for the user.
      this.observe(w, diagnosticKey, "delivery-recovery", exhausted ? "decision" : decision, code,
        { unattended: false, duplicate });
      return nextCheckAt === null ? { kind: "decision", reason: code } : wait(code, nextCheckAt);
    };
    // A tool authenticated to the current planner has one extra exact comparison
    // after a stop. Plain chat shares the automatic deadline and budget.
    if (stopped && !explicitAfterStop) {
      if (explicit && saved.explicitChecked) return { kind: "decision", reason: "explicit-check-used" };
      return { kind: "decision", reason: previous?.reason ?? "lookup-exhausted" };
    }
    if (!explicitAfterStop && trigger !== "event" && previous &&
        (!previous.delivery || previous.delivery.eventKey === eventKey) && previous.nextCheckAt > now)
      return wait(previous.reason, previous.nextCheckAt);
    const previouslyDuplicated = this.hasDuplicate(w, diagnosticKey);
    if (trigger === "request" && saved.failure && !explicitAfterStop)
      return wait("retry-preflight", previous?.nextCheckAt ?? now);
    const snapshot = await this.host.port().inspect(member.id).catch(() => null);
    if (!snapshot) return finishWait("recipient-unavailable", explicitAfterStop ? attempts : attempts + 1);
    if (snapshot.archived || snapshot.permission) return finishWait(snapshot.archived ? "recipient-archived" : "permission", attempts, "decision");
    if (snapshot.activeTurn || ["running", "initializing"].includes(snapshot.status)) return finishWait("recipient-running", attempts);
    const readCount = explicitAfterStop ? attempts : attempts + 1;
    const reserveRead = async () => {
      if (explicitAfterStop) saved.explicitChecked = true;
      finishWait(explicitAfterStop ? "explicit-check-interrupted" : "lookup-interrupted", readCount);
      await this.host.checkpoint();
    };
    if (saved.failure && trigger !== "event" && !explicitAfterStop && !previouslyDuplicated) {
      const settings = await this.host.settings();
      const quotaRetryAt = saved.failure.quotaRetryAt;
      if (modeLimit(w, settings, pending) || (quotaRetryAt === undefined ? !settings.autoResumeTransient : !settings.autoResumeQuota))
        return finishWait("retry-policy", attempts, "decision");
      if (quotaRetryAt !== undefined && now < quotaRetryAt) return finishWait("quota-unexpired", attempts);
      await reserveRead();
      const latest = await this.host.readLatest(member.id).catch(() => null);
      duplicate = null;
      if (!latest?.turnId) return finishWait("completion-unproven", readCount);
      if (latest.turnId !== saved.failure.turnId) return finishWait("manual-turn-unattributed", readCount, "decision");
      if (!latest.messageIds.includes(saved.failure.receiptId)) return finishWait("turn-ambiguous", readCount);
      duplicate = false;
      // A successful preflight consumes its slot even when the normal sender later waits for a writer.
      finishWait("recipient-preflight-confirmed", readCount);
      return { kind: "retry", deliveryId };
    }
    const query: DeliveryQuery = { agentId: member.id, deliveryId,
      ...(pending.id === deliveryId ? { deliveryHash: pending.deliveryHash } : {}),
      ...(saved.ending ? { ended: saved.ending } : {}) };
    await reserveRead();
    const read: DeliveryRead = await this.host.readOriginal(query).catch(() => ({ kind: "waiting", reason: "read-failed" } as const));
    duplicate = null;
    if (read.kind === "waiting") {
      if (verifiedDuplicateTurns(read)) duplicate = true;
      return finishWait(read.reason, readCount);
    }
    if (previouslyDuplicated) return finishWait("turn-ambiguous", readCount);
    const { receiptId, turnId, history, outcome } = read;
    if (!receiptId || !turnId || !history.key || history.maintenance || !history.messageIds.includes(receiptId) ||
        (receiptId !== deliveryId && (!query.deliveryHash || createHash("sha256").update(history.request ?? "").digest("hex") !== query.deliveryHash)) ||
        (history.messageTurns && history.messageTurns[receiptId] !== turnId) || (history.turnId && history.turnId !== turnId) ||
        (query.ended && (query.ended.turnId !== turnId || query.ended.outcome !== outcome)))
      return finishWait("turn-ambiguous", readCount);
    if (outcome === "completed") {
      if (!history.text.trim() || history.failed !== null) return finishWait("history-incomplete", readCount);
      duplicate = false;
      if (w.processed.includes(history.key)) return finishWait("original-already-consumed", readCount, "decision");
      return { kind: "recover", deliveryId, settled: read, observedSingleTurn: true };
    }
    duplicate = false;
    if (outcome === "canceled") return finishWait("turn-canceled", readCount, "decision");
    if (explicitAfterStop) return finishWait("explicit-failure-confirmed", readCount, "decision");
    const settings = await this.host.settings();
    const failure = history.failed ?? w.inbox?.failed ?? "";
    const failureCode = history.failureCode ?? w.inbox?.failureCode;
    const limit = this.quotaLimit(w, pending.role, failure, failureCode, w.inbox?.failureObservedAt);
    if (limit && (!settings.autoResumeQuota || limit.retryAt === null)) return finishWait("quota-unresolved", readCount, "decision");
    if (!limit && (!settings.autoResumeTransient || !transientFailure(failure, failureCode)))
      return finishWait("retry-policy", readCount, "decision");
    if (modeLimit(w, settings, pending)) return finishWait("retry-budget", readCount, "decision");
    saved.failure = { turnId, receiptId, ...(limit?.retryAt != null ? { quotaRetryAt: limit.retryAt } : {}) };
    // The latest-turn preflight is a separate budgeted read. Staging exact failure proof survives a restart.
    return finishWait(limit?.retryAt != null && limit.retryAt > now ? "quota-unexpired" : "retry-preflight", readCount);
  }
  quotaBlocked(w: Workflow, role: Role): boolean {
    const reviewing = (role === "reviewer" && w.planReview.stage === "reviewing") ||
      (role === "plan" && w.planReview.stage === "revising");
    return isFinished(w) || !!(w.asker || w.held || w.planIssue || w.generalTransition || w.pushApprovalPending ||
      (w.heldApproval && !reviewing));
  }

  quotaLimit(w: Workflow, role: Role, failure: string, code?: string, failureObservedAt?: number) {
    return usageLimit(w[role]?.config.provider.split("/")[0] ?? "", failure, code, failureObservedAt);
  }

  stopQuota(w: Workflow) {
    if (w.quotaPause && w.pending?.stage === "queued" && w.pending.retry &&
        w.pending.role === w.quotaPause.role &&
        (w.pending.sourcePendingId ?? null) === w.quotaPause.sourcePendingId)
      w.pending = null;
    // The follow-up channel keeps its failed message: cancelling the automatic resume leaves it for a person's retry.
    w.quotaPause = null;
  }

  async quotaFailure(w: Workflow, role: Role, inbox: NonNullable<Workflow["inbox"]>) {
    const provider = w[role]?.config.provider.split("/")[0];
    const limit = this.quotaLimit(w, role, inbox.failed ?? "", inbox.failureCode, inbox.failureObservedAt);
    const previous = w.quotaPause;
    w.quotaPause = null;
    if (inbox.canceled || !limit || this.quotaBlocked(w, role) ||
        (provider !== "codex" && provider !== "claude") || !(await this.host.settings()).autoResumeQuota) return;
    const now = this.host.now();
    const account = await this.host.port().quotaAccount(provider).catch(() => null);
    w.quotaPause = recordQuotaFailure(
      previous,
      {
        role,
        provider,
        retryAt: limit.retryAt,
        account,
        ...instruction(w.pending?.role === role ? w.pending : null),
        failedTurnId: inbox.turnId,
        phase: w.pending?.role === role ? w.pending.phase : w.phase,
      },
      now,
    );
  }

  async retryQuota(w: Workflow) {
    const record = w.quotaPause;
    // A sent quota retry can enter error after repeated history/inspect failures.
    // Its durable reservation remains the authority; resume reconciles the existing
    // delivery before the normal tick consumes it, without sending a second request.
    const mode = capabilities(w);
    if (!record || !["paused", "error"].includes(w.status) || !(mode.automatic || mode.standalone)) return;
    const settings = await this.host.settings();
    if (!settings.autoResumeQuota) { this.stopQuota(w); return; }
    if (this.quotaBlocked(w, record.role) || w.inbox || (mode.standalone && w.plan?.compactionError)) {
      this.stopQuota(w);
      return;
    }
    if (mode.automatic && (w.cycles >= settings.maxCycles || (w.turns >= settings.maxTurns && !recoveryCharged(record)))) {
      this.stopQuota(w);
      this.host.touch(w, `${this.host.limitDetail(w)} 한도를 확인하고 직접 재개하세요.`);
      return;
    }
    const now = this.host.now();
    if (!quotaCheckDue(record, now)) return;
    record.lastCheckedAt = now;
    record.nextCheckAt = Math.max(now + quotaDelay(record.attempts + 1), record.retryAt ?? 0);
    try {
      const ready = await this.conversations(w);
      if (ready === "permanent") {
        this.stopQuota(w);
        this.host.touch(w, "자동 복구를 멈췄습니다. 대화의 보관·질문·승인·전달 상태를 확인하세요.");
        return;
      }
      if (ready) {
        record.checksFailed++;
        record.nextCheckAt = Math.max(record.nextCheckAt, now + quotaDelay(record.checksFailed + 1));
        this.describeQuota(w, "대화 또는 전달 상태 확인 대기"); return;
      }
      if (record.retryAt !== null && now < record.retryAt) return;
      if (record.followUp && this.host.followUpBeforeRetry && !(await this.host.followUpBeforeRetry(w))) return;
      record.checksFailed = 0;
      record.attempts++;
      record.nextCheckAt = now + quotaDelay(record.attempts + 1);
      const previousCheck = w.recoveryCheck;
      const resumed = await this.host.resume(w, "", true);
      if (resumed === "active" || !w.quotaPause) return;
      if (w.recoveryCheck !== previousCheck && this.followUpPreflightWaiting(w, record)) return;
      if (resumed === "needs_input") { this.stopQuota(w); return; }
    } catch {
      // Failed preflight/resume is not evidence that the outage has ended.
      record.checksFailed++;
      record.nextCheckAt = Math.max(record.nextCheckAt, now + quotaDelay(record.checksFailed + 1));
    }
    w.status = "paused";
    w.quotaPause = record;
    this.describeQuota(w, "확인 또는 재시도 대기");
  }
  describeQuota(w: Workflow, reason = "사용량 한도 대기") {
    const record = w.quotaPause;
    if (!record) return;
    const detail = `${reason} · 재시도 ${record.attempts}회 · 최근 확인 ${record.lastCheckedAt === null ? "아직 없음" : new Date(record.lastCheckedAt).toISOString()} · 다음 시도 ${new Date(record.nextCheckAt).toISOString()} · 사용량 회복을 확인한 것은 아닙니다.`;
    if (w.detail !== detail) this.host.touch(w, detail);
  }
  async transientBlock(w: Workflow): Promise<"permanent" | "temporary" | null> {
    const settings = await this.host.settings();
    if (
      !settings.autoResumeTransient ||
      !capabilities(w).automatic ||
      w.generalTransition ||
      w.asker ||
      w.held ||
      w.quotaPause ||
      w.cycles >= settings.maxCycles ||
      (w.turns >= settings.maxTurns && !recoveryCharged(w.transientPause) && !(w.pending && pendingCharged(w.pending)))
    ) return "permanent";
    if ([w.plan, w.execute, w.reviewer].some(member => member?.compaction && this.host.compacting(member.id)))
      return "temporary";
    return null;
  }
  async recordTransient(w: Workflow, role: Role, failure: string, kind: "turn" | "error", failureCode?: string, failedPending: Workflow["pending"] = w.pending) {
    const previous = w.transientPause;
    if (w.status !== "active") return;
    // From contract 9 a missing or rejected login is something to wait for, not a reason to stop: only the branch whose
    // conversation needs it waits, and it continues from where it stopped once the credentials change.
    const provider = w[role]?.config.provider.split("/")[0] ?? "";
    const login = w.contract >= 9 && authFailure(failure, failureCode) && (provider === "codex" || provider === "claude");
    if (!login && !transientFailure(failure, failureCode)) {
      if (kind === "turn") w.transientPause = null;
      return;
    }
    const auth = login ? { provider, fingerprint: await this.host.port().authFingerprint?.(provider).catch(() => null) ?? null } : undefined;
    const request = instruction(failedPending?.role === role ? failedPending : null);
    const same = previous?.role === role && previous.phase === w.phase && previous.sourcePendingId === request.sourcePendingId;
    const attempts = same ? previous.attempts : 0;
    w.transientPause = {
      role,
      ...request,
      lastCheckedAt: null,
      phase: failedPending?.phase ?? w.phase,
      failure,
      kind,
      attempts,
      checksFailed: 0,
      firstAt: same ? previous.firstAt : this.host.now(),
      nextCheckAt: this.host.now() + (auth?.fingerprint ? AUTH_POLL_MS : auth ? AUTH_BLIND_RETRY_MS : transientDelay(attempts)),
      ...(auth ? { auth } : {}),
    };
    if ((await this.transientBlock(w)) === "permanent") w.transientPause = null;
    else {
      try { if (await this.conversations(w) === "permanent") w.transientPause = null; }
      catch { /* An unreadable conversation is checked on the saved schedule. */ }
    }
  }
  describeTransient(w: Workflow, failure = "") {
    const record = w.transientPause;
    if (!record) {
      if (transientFailure(failure)) this.stopTransient(w, failure);
      return;
    }
    if (record.auth) {
      const resume = record.auth.fingerprint
        ? "운영체제의 인증 창에서 로그인하면 사용자 입력 없이 중단한 지점부터 이어갑니다."
        : "로그인하면 다음 확인 때 이어갑니다(시각은 카드에 표시).";
      const detail = `로그인이 필요합니다(${record.auth.provider}): ${record.failure.slice(0, 160)} · ${resume}`;
      if (w.detail !== detail) this.host.touch(w, detail);
      return;
    }
    const detail = `일시 오류로 중단: ${record.failure} · 재시도 ${record.attempts}회 · 최근 확인 ${record.lastCheckedAt === null ? "아직 없음" : new Date(record.lastCheckedAt).toISOString()} · ${record.checksFailed ? "사전 확인 대기 · " : ""}다음 시도 ${new Date(record.nextCheckAt).toISOString()}`;
    if (w.detail !== detail) this.host.touch(w, detail);
  }
  stopTransient(w: Workflow, failure: string, detail = `응답 중단: ${failure}. 대화와 사용자 응답 대기를 확인하고 재개하세요.`) {
    w.transientPause = null;
    this.host.touch(w, detail);
  }
  async retryTransient(w: Workflow) {
    const record = w.transientPause;
    if (!record || !["paused", "error"].includes(w.status)) return;
    const block = await this.transientBlock(w);
    if (block === "permanent") { this.stopTransient(w, record.failure); return; }
    if (this.host.now() < record.nextCheckAt) return;
    const authBefore = record.auth?.fingerprint;
    if (record.auth?.fingerprint) {
      // The login comes back when the credentials change; until then nothing is sent and no attempt is spent.
      const now = await this.host.port().authFingerprint?.(record.auth.provider).catch(() => null) ?? null;
      if (now === record.auth.fingerprint) {
        record.nextCheckAt = this.host.now() + AUTH_POLL_MS;
        this.describeTransient(w);
        return;
      }
      record.auth.fingerprint = now;
    }
    const status = w.status;
    // A login that cannot be seen is looked for again after a short fixed interval; every other wait keeps its backoff.
    const delay = (count: number) => record.auth && !record.auth.fingerprint ? AUTH_BLIND_RETRY_MS : transientDelay(count);
    record.lastCheckedAt = this.host.now();
    record.nextCheckAt = this.host.now() + delay(record.attempts);
    try {
      const ready = await this.conversations(w);
      if (ready === "permanent") { this.stopTransient(w, record.failure); return; }
      if (block || ready) {
        record.checksFailed++;
        record.nextCheckAt = this.host.now() + delay(Math.max(record.attempts, record.checksFailed));
        this.describeTransient(w); return;
      }
      if (record.followUp && this.host.followUpBeforeRetry && !(await this.host.followUpBeforeRetry(w))) return;
      record.checksFailed = 0;
      record.attempts++;
      record.nextCheckAt = this.host.now() + delay(record.attempts);
      const previousCheck = w.recoveryCheck;
      const resumed = await this.host.resume(w, "", true);
      if (resumed === "active") return;
      if (w.recoveryCheck !== previousCheck && this.followUpPreflightWaiting(w, record)) {
        if (record.auth && authBefore) record.auth.fingerprint = authBefore;
        return;
      }
      if (resumed === "needs_input" || (await this.transientBlock(w)) === "permanent") {
        this.stopTransient(w, record.failure, w.detail); return;
      }
    } catch {
      // Retain the original instruction across unavailable history and daemon failures.
      record.checksFailed++;
      record.nextCheckAt = this.host.now() + delay(Math.max(record.attempts, record.checksFailed));
    }
    if (w.status === "active") w.status = status;
    w.transientPause = record;
    if (w.pending?.stage === "sending") {
      this.host.touch(w, `전달 결과를 확인하지 못했습니다. 같은 메시지의 수신 내역만 확인하며 재발송하지 않습니다. 다음 확인 ${new Date(record.nextCheckAt).toISOString()}`);
    } else this.describeTransient(w);
  }
  /** A staged review with an unreadable newest turn still belongs to its existing retry reservation. */
  private followUpPreflightWaiting(w: Workflow, record: NonNullable<Workflow["quotaPause"] | Workflow["transientPause"]>) {
    const check = w.recoveryCheck;
    if (!record.followUp || !check?.reason.startsWith("후속 검토 원본 확인 대기")) return false;
    record.attempts--;
    record.nextCheckAt = Math.max(check.nextCheckAt, "retryAt" in record ? record.retryAt ?? 0 : 0);
    return true;
  }
  private async conversations(w: Workflow): Promise<"permanent" | "temporary" | null> {
    for (const member of [w.plan, w.execute, w.reviewer]) {
      if (!member || (member === w.execute && member.workspaceId === null)) continue;
      const snapshot = await this.host.port().inspect(member.id);
      if (snapshot?.archived || snapshot?.permission) return "permanent";
      if (!snapshot || snapshot.status === "running" || snapshot.status === "initializing" || snapshot.activeTurn ||
          (member.compaction && this.host.compacting(member.id))) return "temporary";
    }
    return null;
  }
}
