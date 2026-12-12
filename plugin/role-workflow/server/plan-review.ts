import { resolveModelFromCatalog } from "./model-resolution";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { capabilities, reviewNeverStalls } from "../shared/capabilities";
import { BLOCKED_NOTE_REASK, HALT_TEXT, reviewerEligibility, type PlanReviewHalt, type ReviewSelection } from "../shared/plan-review";
import type { Decision } from "../shared/decision";
import type { Settings } from "../shared/contracts";
import type { Workflow, WorkflowPort, Member } from "./engine";
import { applySelectionBatch, validateSelection } from "./executor-selection";
import { FollowUpReview, type FollowUpHost } from "./follow-up";
import { ReviewerUnavailable } from "./reviewer-unavailable";

type Role = "plan" | "execute" | "reviewer";
type Inbox = NonNullable<Workflow["inbox"]>;
/** Both verdicts belong beside the planner's handoff/design, or in this task's folder. */
export function planDocumentFolder(id: string, plan: Pick<Decision, "next" | "handoff">): string {
  const document = /(?:^|[\s"'`(])((?:\/|docs\/)[^\s"'`<>)]*\/)(?:handoff|design)\.md/.exec(`${plan.next}\n${plan.handoff}`);
  return document ? document[1] : `docs/changes/${id}/`;
}
export interface PlanReviewHost extends Omit<FollowUpHost, "validateReviewer" | "prepareReviewer" | "reviewPath"> {
  port(): WorkflowPort;
  settings(): Promise<Settings>;
  queue(w: Workflow, role: Role, prompt: string, phase: Workflow["phase"]): void;
  touch(w: Workflow, detail: string): void;
  /** `selfBuilds`: contract 12 병렬개발, where the planner itself implements and no implementer conversation exists. */
  describeExecutionStart(w: Workflow): { reserved: boolean; executor: string; selfBuilds?: boolean };
  startReserved(w: Workflow): Promise<boolean>;
  prepareMember(w: Workflow, role: "reviewer"): Promise<void>;
}

function recordingStartGuide(approved: boolean, atLimit: boolean, { reserved, executor, selfBuilds }: ReturnType<PlanReviewHost["describeExecutionStart"]>): string {
  if (!approved && atLimit) return "다음 자동 검토 없음. 보완·기록 뒤 사용자 결정으로 올라갑니다.";
  const recording = approved ? "계획을 유지해 기록 후 note를 반환하면" : "보완한 계획이 검증을 통과하면";
  const guide = reserved && selfBuilds
    ? `하위 에이전트 모델은 시작 화면에서 정해졌습니다 (${executor}). ${recording} 이 대화에 병렬개발 시작 지시가 자동으로 도착합니다. 사용자에게 모델 선택이나 시작 승인을 요청하지 마세요.`
    : reserved
    ? `구현 담당은 이미 예약돼 있습니다 (${executor}). ${recording} 예약한 구현 담당으로 자동 시작합니다. 사용자에게 구현 담당 선택이나 시작 승인을 요청하지 마세요.`
    : `${recording} 사용자가 화면에서 승인해야 구현을 시작합니다.`;
  return atLimit ? `${guide} 계획이 달라져 새 plan을 내면 자동 검토 없이 사용자 결정으로 올라갑니다.` : guide;
}

/** First-plan verification; delivery, recovery, and compaction stay in the common engine. */
export class PlanReviewGate {
  private readonly followUps: FollowUpReview;
  constructor(private readonly host: PlanReviewHost) {
    this.followUps = new FollowUpReview({
      ...host,
      get readDeliveryTurn() { return host.port().readDeliveryTurn; },
      reviewPath: (w, d) => w.planReview.path || path.join(planDocumentFolder(w.id, d), "plan-review.md"),
      validateReviewer: w => this.validate(w, w.reviewSelection),
      prepareReviewer: async w => { this.ensureReviewer(w, await this.validate(w, w.reviewSelection)); await host.prepareMember(w, "reviewer"); },
    });
  }
  /** The one entry for a planner's follow-up request after the first delivery; false when the plan is not one. */
  holdFollowUp(w: Workflow, inbox: Inbox, d: Decision) {
    if (!capabilities(w).followUpReview) return Promise.resolve(false);
    return this.followUps.hold(w, d, inbox, !!(w.execute || w.lastInstruction));
  }
  followUpEnded(...args: Parameters<FollowUpReview["ended"]>) { return this.followUps.ended(...args); }
  followUpDeliveryEnded(...args: Parameters<FollowUpReview["reviewDeliveryEnded"]>) { return this.followUps.reviewDeliveryEnded(...args); }
  followUpRecoverReview(...args: Parameters<FollowUpReview["recoverReview"]>) { return this.followUps.recoverReview(...args); }
  followUpRetryReviewDelivery(w: Workflow) { return this.followUps.retryReviewDelivery(w); }
  followUpStep(w: Workflow, reviewRetry = false) { return capabilities(w).followUpReview ? this.followUps.step(w, reviewRetry) : Promise.resolve(); }
  followUpAct(...args: Parameters<FollowUpReview["act"]>) { return this.followUps.act(...args); }
  followUpActive(w: Workflow) { return capabilities(w).followUpReview && !!this.followUps.active(w); }
  followUpReviewerLost(w: Workflow, reason: string) { return this.followUps.reviewerLost(w, reason); }
  /** Selects (or re-selects) the reviewer after the first plan, e.g. when the first plan skipped verification. */
  async chooseFollowUpReviewer(w: Workflow, choice: { provider: "codex" | "claude"; model: string; thinking?: string }) {
    const draft = structuredClone(w.reviewSelection);
    draft.enabled = true;
    await applySelectionBatch(draft, { provider: choice.provider, model: choice.model, thinking: choice.thinking || "추론 없음" },
      provider => this.host.port().models!(provider, w.cwd));
    await this.validate(w, draft);
    w.reviewSelection = draft;
  }
  async options(w: Workflow) {
    const settings = await this.host.settings();
    const planner = w.plan ? await this.host.port().inspect(w.plan.id) : null;
    const plannerConfig = planner?.config ?? w.plan?.config;
    let plannerModel = plannerConfig?.provider ?? "";
    if (plannerConfig && !plannerModel.includes("/") && this.host.port().models && (plannerModel === "codex" || plannerModel === "claude")) {
      try {
        plannerModel += "/" + resolveModelFromCatalog(plannerConfig, await this.host.port().models!(plannerModel, w.cwd));
      } catch { /* An unknown default keeps the existing same-provider rejection. */ }
    }
    return Promise.all((["codex", "claude"] as const).map(async provider => {
      const mode = provider === "codex" ? settings.reviewerMode : settings.claudeReviewerMode;
      try {
        const port = this.host.port();
        if (!port.reviewerModes || !port.models) throw new Error("계획 검증 카탈로그를 읽을 수 없습니다.");
        const [availability, models] = await Promise.all([port.reviewerModes(provider, w.cwd), port.models(provider, w.cwd)]);
        const reason = reviewerEligibility("", provider, "", availability.enabled, availability.modes, mode);
        return { provider, mode, reason, models: models.map(model => ({ ...model,
          reason: reason ?? (model.isSelectable === false ? "선택할 수 없는 모델입니다." :
            reviewerEligibility(plannerModel, provider, model.id, true, availability.modes, mode)),
        })) };
      } catch (error) {
        return { provider, mode, reason: String(error), models: [] };
      }
    }));
  }
  async validate(w: Workflow, selection: ReviewSelection) {
    const row = (await this.options(w)).find(row => row.provider === selection.provider);
    const model = row?.models.find(model => model.id === selection.model);
    if (!row || row.reason || !model || model.reason) throw new Error(row?.reason ?? model?.reason ?? "검증 모델을 다시 선택하세요.");
    const valid = await validateSelection(selection, provider => this.host.port().models!(provider, w.cwd));
    if (!valid) throw new Error(selection.error || "검증 모델·추론을 선택하세요.");
    return row.mode;
  }
  async choose(w: Workflow, choice: { enabled: boolean; provider?: "codex" | "claude"; model?: string; thinking?: string; extra?: boolean; renew?: boolean }) {
    const review = w.planReview;
    if (choice.extra) {
      if (review.stage !== "limit") throw new Error("추가 검토는 검토 한도에서만 선택할 수 있습니다.");
      await this.validate(w, w.reviewSelection);
      // A review stopped before the limit (`halt`) keeps its round count; only a spent count grows by one.
      if (review.round >= review.maxRounds) review.maxRounds++;
      await this.start(w);
      return;
    }
    if (choice.renew) {
      // '새 검증 대화로 다시' (design-stage3 B-5): the same choice in a new reviewer conversation for the held plan.
      if (review.stage !== "limit") throw new Error("새 검증 대화는 계획 검증이 멈췄을 때만 고를 수 있습니다.");
      this.replaceReviewer(w, await this.validate(w, w.reviewSelection));
      review.regenerated = false;
      if (review.round >= review.maxRounds) review.maxRounds++;
      await this.start(w);
      return;
    }
    if (!choice.enabled) {
      w.implementationReserved = false;
      w.reviewSelection.enabled = false;
      review.outcome = "off"; review.error = "";
      if (w.pending?.role === "reviewer" && w.pending.stage !== "queued") {
        this.host.touch(w, "진행 중인 검증 응답을 기다린 뒤 검증을 끕니다.");
        return;
      }
      // A planner recording instruction also has to finish before approval can dispatch work.
      if (w.pending && w.pending.stage !== "queued") return;
      w.pending = null; review.stage = "off";
      this.restore(w);
      this.host.touch(w, "계획 검증 끔 — 구현 담당을 확정하면 구현을 시작합니다.");
      return;
    }
    if (["reviewing", "revising"].includes(review.stage)) throw new Error("검증 응답 중에는 담당을 변경할 수 없습니다.");
    if (review.round >= review.maxRounds)
      throw new Error("검증 횟수를 다 썼습니다. 더 받으려면 '검증 1회 더'를 누르세요.");
    const draft = structuredClone(w.reviewSelection);
    draft.enabled = true;
    if (!choice.provider || !choice.model || choice.thinking === undefined) throw new Error("검증 제품·모델·추론을 선택하세요.");
    await applySelectionBatch(draft, { provider: choice.provider, model: choice.model, thinking: choice.thinking || "추론 없음" },
      provider => this.host.port().models!(provider, w.cwd));
    await this.validate(w, draft);
    w.reviewSelection = draft;
    if (w.heldApproval && w.reviewPlan) await this.start(w);
  }
  // design-stage3 B-4·B-5·B-7 entry points (contract 12 병렬·교차, `reviewNeverStalls`).
  /**
   * Contract 12 병렬·교차: recreate an unusable reviewer once for the same round, then continue unverified. Every call
   * changes the state so that the same failure cannot come back from the same place: a review that is not needed drops the
   * reviewer's message and its never-created conversation, the first call replaces the reviewer (`regenerated`), and any
   * later call for the same held plan continues unverified.
   */
  async recoverReviewer(w: Workflow, reason: string): Promise<void> {
    if (!reviewNeverStalls(w)) return;
    const review = w.planReview;
    if (!this.reviewNeeded(w)) {
      this.dropReviewerWait(w);
      // A reviewer conversation that was never created is not created now: nothing would read it.
      if (w.reviewer && !w.reviewer.workspaceId) { w.history.push(w.reviewer.id); w.reviewer = null; }
      return;
    }
    if (!review.regenerated) {
      review.regenerated = true;
      let mode: string | null = null;
      try { mode = await this.validate(w, w.reviewSelection); } catch (error) { reason = error instanceof Error ? error.message : String(error); }
      if (mode !== null) {
        this.replaceReviewer(w, mode);
        const resend = review.stage === "reviewing" && (!w.pending || w.pending.role === "reviewer");
        this.dropReviewerWait(w);
        // The same round goes to the new conversation in full: a repair request would mean nothing to it.
        if (resend) {
          w.repairs = 0;
          this.host.queue(w, "reviewer", this.reviewRequest(w), "plan");
          w.status = "active"; w.asker = null;
        }
        this.host.touch(w, `검증 대화를 다시 만들어 같은 회차를 검증합니다 (사유: ${reason})`);
        return;
      }
    }
    await this.continueUnverified(w, `검증 담당을 쓸 수 없어 검증 없이 계속합니다: ${reason}`);
  }
  /**
   * Contract 12 병렬·교차 '검증 건너뛰기': continueUnverified with the user's reason. A task the user paused only records
   * the skip: the held plan is put back as unread, so the resume reads it again and the skipped review starts it.
   */
  async skip(w: Workflow): Promise<void> {
    await this.continueUnverified(w, "사용자가 검증 건너뛰기를 골랐습니다.", w.status !== "paused");
  }
  /** A review that could not be settled stops at `limit` with its reason, offering the three choices. */
  halt(w: Workflow, kind: PlanReviewHalt, text: string): void {
    const review = w.planReview;
    review.error = text;
    this.dropReviewerWait(w);
    if (!w.heldApproval || !w.reviewPlan) {
      // Never while a plan is reviewed; the earlier stop for the user stays as it was.
      w.status = "needs_input"; w.asker = "reviewer";
      this.host.touch(w, text);
      return;
    }
    review.stage = "limit"; review.halt = kind; review.hash = w.heldApproval.decisionHash;
    this.restore(w);
    this.host.touch(w, `계획 검증을 확정하지 못했습니다: ${text} · '검증 없이 계속', '검증 1회 더', '새 검증 대화로 다시' 중에서 고르세요.`);
  }
  /**
   * Records why the plan goes on without a pass and starts it now, or as soon as the plan or its record arrives. Without
   * `start` (a paused task) a held plan is only put back as unread: the resume reads it again and `hold` starts it.
   */
  async continueUnverified(w: Workflow, why: string, start = true): Promise<void> {
    const review = w.planReview;
    review.unverifiedReason = why; review.skipped = true; review.error = why;
    delete review.halt;
    // A late reviewer answer finds no message of its own and is set aside (the turn-end hook and consume).
    this.dropReviewerWait(w);
    if (w.heldApproval && w.reviewPlan && !w.pending && !start) {
      const status = w.status;
      this.restore(w);
      w.status = status; w.asker = null;
      this.host.touch(w, `${why} 보관한 계획을 검증 없이 시작합니다.`);
      return;
    }
    if (w.heldApproval && w.reviewPlan && !w.pending) return this.startUnverified(w);
    this.host.touch(w, w.heldApproval && w.reviewPlan ? `${why} 계획 담당의 기록 응답이 끝나면 시작합니다.` : `${why} 첫 계획이 나오면 검증 없이 시작합니다.`);
  }
  /** The skipped review's held plan starts through the reserved start, on the existing unverified approval path. */
  private async startUnverified(w: Workflow) {
    const review = w.planReview;
    review.stage = "unverified_approved"; review.hash = w.heldApproval!.decisionHash;
    delete review.halt;
    this.restore(w);
    this.host.touch(w, review.unverifiedReason || "검증 없이 시작합니다.");
    await this.host.startReserved(w);
  }
  /**
   * Whether the held plan still waits for a review (a passed or unverified plan only for the plan it settled). A skipped
   * review waits for none, even while the planner still records it.
   */
  private reviewNeeded(w: Workflow) {
    const review = w.planReview;
    if (w.reviewSelection.enabled !== true || ["done", "off"].includes(review.stage) || review.skipped) return false;
    return !(["passed", "unverified_approved"].includes(review.stage) && review.hash === w.heldApproval?.decisionHash);
  }
  /** Drops the reviewer's message and its quota or transient retry, which could otherwise resend it after the review ended. */
  private dropReviewerWait(w: Workflow) {
    if (w.pending?.role === "reviewer") w.pending = null;
    if (w.transientPause?.role === "reviewer") w.transientPause = null;
    if (w.quotaPause?.role === "reviewer") w.quotaPause = null;
  }
  /** Replaces the reviewer conversation with a new member of the same choice; its generation keeps the create key new. */
  private replaceReviewer(w: Workflow, mode: string) {
    const old = w.reviewer;
    if (old) w.history.push(old.id);
    w.reviewer = null;
    this.ensureReviewer(w, mode);
    if (old) w.reviewer!.generation = old.generation + 1;
  }
  restore(w: Workflow) {
    if (w.reviewPlan) {
      w.inbox = w.reviewPlan;
      w.selectionPlan = w.reviewPlan.key;
      w.processed = w.processed.filter(key => key !== w.reviewPlan!.key);
    }
    w.status = "needs_input"; w.asker = "plan";
  }
  /** Creates the reviewer member, or replaces it when the stored product or thinking choice changed. */
  ensureReviewer(w: Workflow, mode: string) {
    const s = w.reviewSelection;
    const provider = `${s.provider}/${s.model}`;
    const generation = (w.reviewer?.generation ?? 0) + 1;
    if (w.reviewer && (w.reviewer.config.provider !== provider || (w.reviewer.config.thinkingOptionId ?? "") !== (s.thinking ?? ""))) {
      w.history.push(w.reviewer.id);
      w.reviewer = null;
    }
    if (!w.reviewer) {
      const member: Member = { id: randomUUID(), workspaceId: null, generation,
        config: { provider, modeId: mode, ...(s.thinking ? { thinkingOptionId: s.thinking } : {}) },
        env: {}, usage: null, lastTurnKey: "", compactedForTurn: "", compaction: null,
        compactionTurnKey: "", compactionError: "", compactions: 0, handoff: "", rememberedThrough: 0 };
      w.reviewer = member;
    }
  }
  private async start(w: Workflow) {
    const review = w.planReview, hold = w.heldApproval;
    if (!hold || !w.reviewPlan) throw new Error("검증할 보관 계획이 없습니다.");
    let mode: string;
    try { mode = await this.validate(w, w.reviewSelection); } catch (error) {
      // Contract 12 병렬·교차 recovers an unusable reviewer instead of stopping (design-stage3 B-4); the sentence is the same.
      if (reviewNeverStalls(w)) throw new ReviewerUnavailable(error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.ensureReviewer(w, mode);
    w.reviewer!.config.modeId = mode;
    review.stage = "reviewing"; review.round++; review.hash = hold.decisionHash; review.error = "";
    delete review.halt; delete review.noteAsked;
    w.status = "active"; w.asker = null; w.inbox = null;
    this.host.queue(w, "reviewer", this.reviewRequest(w), "plan");
    this.host.touch(w, `계획 검증 중 (${review.round}/${review.maxRounds})`);
  }
  /** The review request of the current round for the held plan. */
  private reviewRequest(w: Workflow) {
    const review = w.planReview;
    return `첫 계획을 읽기 전용으로 검증하세요. 파일·커밋·푸시 금지.\n회차: ${review.round}/${review.maxRounds}\nplanHash: ${review.hash}\n작업 문서: ${path.dirname(review.path)}\n${review.round > 1 ? `이전 회차 기록: ${review.path}\n` : ""}보관 계획 전문(summary·handoff·next 포함):\n${w.reviewPlan!.text}\n판정: status=result, planReview={planHash,verdict:APPROVED|BLOCKED,findings:[{id,severity:차단|권고,text,evidence}]}. 차단 지적이 있으면 BLOCKED. 파일은 쓰지 말고 근거를 응답으로만 반환하세요.`;
  }
  /**
   * Starts the next round; in contract 12 병렬·교차 an unusable reviewer is recovered here (replaced once, then the plan
   * continues unverified), so a new plan never stops on its reviewer. At most two attempts.
   */
  private async startReview(w: Workflow) {
    if (!reviewNeverStalls(w)) return this.start(w);
    for (let attempt = 0; ; attempt++) {
      try { return await this.start(w); } catch (error) {
        if (!(error instanceof ReviewerUnavailable)) throw error;
        if (attempt === 0) await this.recoverReviewer(w, error.message);
        else await this.continueUnverified(w, `검증 담당을 쓸 수 없어 검증 없이 계속합니다: ${error.message}`);
        if (w.planReview.skipped || attempt > 0) return;
      }
    }
  }
  async hold(w: Workflow, inbox: Inbox, d: Decision): Promise<boolean> {
    if (!capabilities(w).planReview || w.execute || w.lastInstruction || w.approvedHold === w.heldApproval?.id) return false;
    const review = w.planReview;
    // Keep the folder even when plan review is off: final implementation review needs it.
    review.path = path.join(planDocumentFolder(w.id, d), "plan-review.md");
    if (w.reviewSelection.enabled === false) { review.stage = "off"; review.outcome = "off"; return false; }
    w.reviewPlan = inbox;
    if (reviewNeverStalls(w)) {
      // A skipped review (the user's skip, or a reviewer that could not be replaced) lets the plan go unverified.
      if (review.skipped) { await this.startUnverified(w); return true; }
      // `regenerated` belongs to one held plan: a new plan may replace its reviewer once again.
      if (review.hash !== w.heldApproval?.decisionHash) delete review.regenerated;
    }
    if (w.reviewSelection.enabled === null || w.reviewSelection.stage !== "ready") {
      review.stage = "waiting_choice"; this.restore(w);
      this.host.touch(w, "계획 검증을 받을지 고르세요. 고른 뒤에 구현을 승인할 수 있습니다.");
      return true;
    }
    if (["passed", "unverified_approved"].includes(review.stage) && review.hash === w.heldApproval?.decisionHash) {
      this.restore(w); return true;
    }
    if (review.round >= review.maxRounds) {
      review.stage = "limit"; review.hash = w.heldApproval!.decisionHash;
      delete review.halt;
      this.restore(w);
      this.host.touch(w, "계획 검증 횟수를 다 썼습니다. '검증 통과 없이 구현', '검증 1회 더', 취소 중에서 고르세요.");
    } else await this.startReview(w);
    return true;
  }
  async receive(w: Workflow, role: Role, d: Decision): Promise<boolean> {
    if (!capabilities(w).planReview) return false;
    const review = w.planReview;
    if (role === "reviewer") {
      if (!w.reviewSelection.enabled || review.stage === "done") { review.stage = "off"; this.restore(w); return true; }
      if (d.status === "input") return false;
      review.error = ""; review.verdict = d.planReview!; review.stage = "revising";
      const approved = review.verdict.verdict === "APPROVED";
      const response = approved ? "계획을 유지하면 기록 후 note, 계획이 달라지면 새 plan을 반환하세요."
        : "보완 또는 근거 있는 반박 뒤 plan을 반환하세요.";
      const startGuide = recordingStartGuide(approved, review.round >= review.maxRounds, this.host.describeExecutionStart(w));
      this.host.queue(w, "plan", `계획 검증 결과를 ${review.path}에 기록하세요. 지적별 수용/반박/보류와 이유를 남기세요.\n${JSON.stringify(review.verdict)}\n${response}\n${startGuide}`, "plan");
      return true;
    }
    if (role === "plan" && !w.reviewSelection.enabled && w.reviewPlan && d.status === "note") { review.stage = "off"; this.restore(w); return true; }
    if (role === "plan" && (review.stage === "revising" || (review.stage === "off" && w.reviewPlan)) && d.status === "note") {
      if (review.stage === "off") { this.restore(w); return true; }
      // The recording answer of a skipped review: the held plan goes unverified (design-stage3 B-4).
      if (review.skipped && reviewNeverStalls(w) && w.heldApproval && w.reviewPlan) { await this.startUnverified(w); return true; }
      if (review.verdict?.verdict !== "APPROVED" && reviewNeverStalls(w) && w.heldApproval && w.reviewPlan) {
        // A BLOCKED verdict answered by a note is asked about once, then stops with the three choices (B-5).
        if (review.noteAsked) { this.halt(w, "note", HALT_TEXT.note); return true; }
        review.noteAsked = true;
        this.host.queue(w, "plan", BLOCKED_NOTE_REASK, "plan");
        w.status = "active"; w.asker = null;
        this.host.touch(w, "계획 담당이 차단 판정 뒤 새 계획 없이 응답해 한 번 다시 요청합니다.");
        return true;
      }
      if (review.verdict?.verdict === "APPROVED") {
        review.stage = "passed"; review.hash = w.heldApproval!.decisionHash;
        this.restore(w);
        this.host.touch(w, w.implementationReserved ? `계획 검증 통과 (${review.round}회). 예약한 구현 담당으로 시작합니다.`
          : `계획 검증 통과 (${review.round}회). 현재 계획을 승인하면 구현합니다.`);
        await this.host.startReserved(w);
      } else { w.status = "needs_input"; w.asker = "plan"; }
      return true;
    }
    return false;
  }
}
