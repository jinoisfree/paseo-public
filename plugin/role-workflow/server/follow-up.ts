import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parseDecision, type Decision } from "../shared/decision";
import { decisionHash } from "../shared/plan-approval";
import {
  FOLLOW_UP_ACTIVE,
  FOLLOW_UP_RENEWABLE,
  FOLLOW_UP_SKIPPABLE,
  followUpSchema,
  type FollowUp,
  type FollowUpPending,
  type FollowUpRequest,
  type FollowUpVersion,
} from "../shared/follow-up";
import type { DeliveryQuery, DeliveryRead, History, ReadDeliveryTurn, Workflow } from "./engine";
import { addReviewGap } from "./review-gaps";

type Inbox = NonNullable<Workflow["inbox"]>;
type ReviewWaiting = Extract<DeliveryRead, { kind: "waiting" }> | { kind: "waiting"; reason: "later-turn" };
type RetryProof = { deliveryId: string; turnId: string; receiptId?: string; agentId?: string };
type ReviewRecovery = { kind: "none" | "handled" } | ({ kind: "retry" } & RetryProof) | ReviewWaiting;
type ReviewFailure = { message: string; code?: string; observedAt?: number };
export const storedFollowUpSchema = followUpSchema.extend({
  reviewAttempt: z.object({
    deliveryId: z.string(),
    ending: z.object({
      turnId: z.string(),
      outcome: z.enum(["completed", "failed", "canceled"]),
      failure: z.object({ message: z.string(), code: z.string().optional(), observedAt: z.number().optional() }).optional(),
      confirmed: z.boolean().optional(),
      receiptId: z.string().optional(),
    }).optional(),
    retryOf: z.object({ deliveryId: z.string(), turnId: z.string(), receiptId: z.string().optional(), agentId: z.string().optional() }).optional(),
  }).optional(),
});
type StoredFollowUp = z.infer<typeof storedFollowUpSchema>;
/** A fixed copy larger than this is refused; reviewer and executor both receive it inline. */
const DOCUMENT_LIMIT = 200_000;
/** Why a reviewed plan is outside the delegation the user approved. The text is what the screen shows. */
export type ScopeKind = "model" | "thinking" | "repositories" | "push-targets" | "branches" |
  "planner-outside" | "reviewer-outside" | "reviewer-unjudged";
export interface ScopeProblem { kind: ScopeKind; text: string }
/** The only reasons the auto-approval setting may approve; a model, repository or Git change always waits for the user. */
const AUTO_APPROVABLE: readonly ScopeKind[] = ["planner-outside", "reviewer-outside", "branches"];

export interface FollowUpHost {
  save(): Promise<void>;
  touch(w: Workflow, detail: string): void;
  seen(w: Workflow, key: string): void;
  /** Folder that holds the fixed copies; owned by the engine and never read by an earlier build. */
  vault(): string;
  reviewPath(w: Workflow, d: Decision): string;
  /** Re-checks read-only mode and (product, model) independence; returns the mode to use. */
  validateReviewer(w: Workflow): Promise<string>;
  prepareReviewer(w: Workflow): Promise<void>;
  /** The engine's one delivery path: sends, confirms, counts against maxTurns and honours recovery. Throws when it cannot. */
  deliver(w: Workflow, f: FollowUp): Promise<void>;
  /** The addressee's latest finished turn for a delivered message, or null while it is not known. */
  lastTurn(w: Workflow, pending: FollowUpPending): Promise<{ agentId: string; history: History; failed: string | null } | null>;
  /** Latest turn identity is checked separately before a failed request may be sent again. */
  readLatest?(agentId: string): Promise<History>;
  /** Reads the result bound to the current reviewer delivery. */
  readDeliveryTurn?: ReadDeliveryTurn;
  deferReview?(w: Workflow, reason: ReviewWaiting["reason"]): void;
  now?(): number;
  /** Records a failed turn or send with the engine's usage-limit and transient-error recovery; "auto" resumes by itself. */
  failed(w: Workflow, f: FollowUp, turn: Inbox, kind: "turn" | "error"): Promise<"auto" | "user">;
  /** Settles a delivery whose arrival is unknown: delivered ones become sent, absent ones are queued again. */
  resend(w: Workflow, f: FollowUp): Promise<void>;
  /** The stored delegation compared with what the plan asks for; one reason per difference. */
  scopeProblems(w: Workflow, d: Decision): Promise<ScopeProblem[]>;
  /** The owner's setting that approves a reviewed plan whose scope reasons are all auto-approvable. */
  autoApproveScope(w: Workflow): Promise<boolean>;
  /** Whether the flow the plan targets can take the instruction right now; `limit` explains a hold by the cycle limit. */
  ready(w: Workflow): Promise<{ ok: boolean; limit?: string }>;
  /** Whether the main flow has work outstanding: its pending message, its inbox, or a protected result delivery. */
  mainFlowPending(w: Workflow): boolean;
  /** Hands the reviewed plan to the common path of its flow; true only when the executor's instruction is queued. */
  enact(w: Workflow, d: Decision, inbox: Inbox, instruction: string): Promise<boolean>;
  /** design-stage3 C-4·C-5: contract 12 병렬·교차, where a follow-up review never stops development by itself. */
  reviewNeverStalls(w: Workflow): boolean;
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fileFor = (w: Workflow, name: string) => name.replace(/[^\w.-]/g, "_") || `doc-${w.id}`;

export function reviewerRecovery(w: Workflow) {
  const pending = w.followUp?.pending;
  if (pending?.role !== "reviewer" || pending.purpose !== "review") return undefined;
  return [w.quotaPause, w.transientPause].find(record => record?.followUp && record.role === "reviewer" &&
    (record.sourcePendingId === pending.id || record.sourcePendingId === (pending.sourcePendingId ?? pending.id)));
}

export function stagedReviewRetry(f: StoredFollowUp | null | undefined) {
  const pending = f?.pending;
  const attempt = f?.reviewAttempt;
  if (pending?.role === "reviewer" && pending.purpose === "review" && pending.retry &&
      pending.stage === "queued" && !pending.deliveryHash && attempt?.deliveryId === pending.id &&
      attempt.retryOf?.deliveryId && attempt.retryOf.deliveryId !== pending.id) return attempt.retryOf;
}

export function reviewerQuotaBlocked(w: Workflow, now: number) {
  const quota = w.quotaPause;
  return quota?.role === "reviewer" && (quota.retryAt === null || now < quota.retryAt) ? quota : null;
}

export function reviewCanProceed(w: Workflow, retry = false) {
  if (w.held || w.heldApproval || w.planIssue || w.generalTransition || w.pushApprovalPending) return false;
  if (w.status === "active") return !w.asker;
  if (w.status === "needs_input") return !w.asker || w.asker === "reviewer";
  return retry && !w.asker && (w.status === "error" || w.status === "paused" && !!reviewerRecovery(w));
}

/**
 * Whether a finished verdict may be read and accepted: `reviewCanProceed(w)` without the push approval wait and without
 * a question of the planner or the executor. Sending a failed request again still uses `reviewCanProceed`.
 */
export function reviewCanAccept(w: Workflow) {
  if (w.held || w.heldApproval || w.planIssue || w.generalTransition) return false;
  const asking = w.asker === "plan" || w.asker === "execute";
  if (w.status === "active") return !w.asker || asking;
  if (w.status === "needs_input") return !w.asker || w.asker === "reviewer" || asking;
  return false;
}
/** A review request made by `reviewPending` that has never gone out. */
function unsent(pending: FollowUpPending) {
  return pending.stage === "queued" && pending.budgetCharged === false && !pending.deliveryHash && !pending.retry && !pending.counted;
}

/** What the reviewer and the executor receive for a document: the fixed copy, never the live file. */
function documentSection(copyRoot: string, version: FollowUpVersion, contents: Map<string, string>): string {
  return version.documents.map(doc =>
    `지정 문서 ${doc.path}\n고정 사본: ${path.join(copyRoot, version.folder, doc.copy)}\n문서 지문: ${doc.fingerprint}\n${contents.get(doc.copy) ?? ""}\n`).join("\n");
}

export class FollowUpReview {
  constructor(private readonly host: FollowUpHost) {}

  active(w: Workflow): StoredFollowUp | null {
    return w.followUp && FOLLOW_UP_ACTIVE.includes(w.followUp.stage) ? w.followUp : null;
  }

  private decisionOf(version: FollowUpVersion): Decision {
    return version.decision as unknown as Decision;
  }
  private inboxOf(version: FollowUpVersion): Inbox {
    return { key: version.inboxKey, agentId: version.inboxAgentId, text: version.inboxText, failed: null, compacted: false,
      canceled: false, reviewerViolation: "", resumed: false, answers: true };
  }

  /** Reads every named document once and copies plan and documents into the vault. */
  private async freeze(w: Workflow, d: Decision, inbox: Inbox, request: FollowUpRequest, generation: number): Promise<{
    version: FollowUpVersion; contents: Map<string, string>;
  }> {
    const contents = new Map<string, string>();
    const documents: FollowUpVersion["documents"] = [];
    const named = [...new Set(request.documents)];
    for (const [index, name] of named.entries()) {
      const resolved = path.resolve(w.cwd, name);
      const info = await stat(resolved).catch(() => null);
      if (!info?.isFile()) throw new Error(`지정 문서를 읽을 수 없습니다: ${name}`);
      if (info.size > DOCUMENT_LIMIT) throw new Error(`지정 문서가 너무 큽니다(${DOCUMENT_LIMIT}바이트 이하): ${name}`);
      const bytes = await readFile(resolved);
      const copy = `doc-${index + 1}-${fileFor(w, path.basename(resolved))}`;
      documents.push({ path: resolved, fingerprint: sha(bytes), copy });
      contents.set(copy, bytes.toString("utf8"));
    }
    const text = `${d.summary}\n${d.handoff}\n${d.next}`;
    const hash = sha(JSON.stringify({ decision: decisionHash(d), documents: documents.map(row => [row.path, row.fingerprint]), scope: request.scope }));
    const version: FollowUpVersion = {
      hash, text, instruction: d.next, documents, folder: path.join(w.id, `g${generation}-${hash.slice(0, 12)}`),
      planScope: request.scope, decision: JSON.parse(JSON.stringify(d)), inboxKey: inbox.key, inboxText: inbox.text, inboxAgentId: inbox.agentId,
    };
    const folder = path.join(this.host.vault(), version.folder);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const place = async (name: string, content: string) => {
      const temporary = path.join(folder, `${name}.${randomUUID()}.tmp`);
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, path.join(folder, name));
    };
    await place("plan.md", text);
    for (const [copy, content] of contents) await place(copy, content);
    return { version, contents };
  }

  /** True when a named document no longer matches the copy the version froze. */
  private async changed(version: FollowUpVersion): Promise<string | null> {
    for (const doc of version.documents) {
      const bytes = await readFile(doc.path).catch(() => null);
      if (!bytes || sha(bytes) !== doc.fingerprint) return doc.path;
    }
    return null;
  }

  private async copies(version: FollowUpVersion): Promise<Map<string, string>> {
    const contents = new Map<string, string>();
    for (const doc of version.documents)
      contents.set(doc.copy, await readFile(path.join(this.host.vault(), version.folder, doc.copy), "utf8"));
    return contents;
  }

  private async reviewPrompt(w: Workflow, f: FollowUp, version: FollowUpVersion, round: number): Promise<string> {
    const folder = path.join(this.host.vault(), version.folder);
    return `후속 계획을 읽기 전용으로 검증하세요. 파일·커밋·푸시 금지.\n검토 세대: ${f.generation}\n회차: ${round}/${f.maxRounds}\nplanHash: ${version.hash}\n작업 문서: ${path.dirname(f.path)}\n기록 파일: ${f.path}\n` +
      `계획 고정 사본: ${path.join(folder, "plan.md")}\n계획 본문(summary·handoff·next 포함):\n${version.text}\n` +
      `${documentSection(this.host.vault(), version, await this.copies(version))}` +
      "판정: status=result, planReview={planHash,verdict:APPROVED|BLOCKED,scope:within|outside,findings:[{id,severity:차단|권고,text,evidence}]}. 차단 지적이 있으면 BLOCKED. " +
      "scope는 이 계획이 사용자가 이미 승인한 구현 담당·모델·추론, 저장소, Git 기준, 갈래 구성 안에 있으면 within, 하나라도 벗어나면 outside로 적으세요. 파일은 쓰지 말고 근거를 응답으로만 반환하세요.";
  }

  /** A planner message also carries the one pending notice, so the planner learns why its plan was held without an extra turn. */
  private pendingFor(w: Workflow, role: FollowUpPending["role"], purpose: FollowUpPending["purpose"], hash: string, prompt: string, f?: FollowUp): FollowUpPending {
    if (f && role === "plan" && purpose !== "notice" && f.notice && !f.noticeSent) {
      prompt += `\n\n안내: ${f.notice}`;
      f.noticeSent = true;
    }
    return { id: randomUUID(), role, purpose, hash, prompt, stage: "queued", phase: w.phase, instruction: false, budgetCharged: false };
  }
  private reviewPending(w: Workflow, version: FollowUpVersion, prompt: string): FollowUpPending {
    return this.pendingFor(w, "reviewer", "review", version.hash, prompt);
  }
  /** The same message under a new ID, for a request the planner has to repeat rather than a resend of a failed turn. */
  private again(pending: FollowUpPending): FollowUpPending {
    // The notice was already told; a repeated request must not tell it a second time.
    return { ...pending, id: randomUUID(), stage: "queued", retry: undefined, deliveryHash: undefined, sourcePendingId: undefined, budgetCharged: undefined,
      prompt: pending.prompt.replace(/\n\n안내: [\s\S]*$/, "") };
  }

  /** A wait for a person; `keep` leaves the undelivered message in its slot so a retry sends that same message. */
  private wait(w: Workflow, f: FollowUp, stage: FollowUp["stage"], reason: string, action: string, asker: "plan" | "reviewer" = "plan", keep = false) {
    f.stage = stage; f.reason = reason; f.action = action;
    if (!keep) f.pending = null;
    w.status = "needs_input"; w.asker = asker;
    this.host.touch(w, `후속 계획 검토: ${reason}${action ? ` · ${action}` : ""}`);
  }
  /**
   * The scope and limit waits. While the job is active and its main flow has work outstanding, only the channel records
   * the wait; `step` shows it once the main flow is idle.
   */
  private approvalWait(w: Workflow, f: FollowUp, stage: "scope" | "limit", reason: string, action: string) {
    if (w.status === "active" && this.host.mainFlowPending(w)) {
      f.stage = stage; f.reason = reason; f.action = action; f.pending = null;
      return;
    }
    this.wait(w, f, stage, reason, action);
  }
  private proceed(w: Workflow, detail: string) {
    w.status = "active"; w.asker = null;
    this.host.touch(w, detail);
  }
  /** A recovery record that belongs to this channel ends with the wait or the answer it was kept for. */
  private clearRecovery(w: Workflow, pending?: FollowUpPending) {
    for (const key of ["quotaPause", "transientPause"] as const) {
      const recovery = w[key];
      if (recovery?.followUp && (!pending || (recovery.role === pending.role &&
          (recovery.sourcePendingId === pending.id || recovery.sourcePendingId === pending.sourcePendingId)))) w[key] = null;
    }
  }

  /** Queues the version for the reviewer, or stops with the one reason and action that explain why not. */
  private async queueReview(w: Workflow, f: StoredFollowUp, version: FollowUpVersion) {
    delete f.reviewAttempt;
    if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기")) w.recoveryCheck = null;
    f.version = version; f.queued = null; f.verdict = null; f.error = ""; f.reason = ""; f.action = ""; f.step = 0;
    f.scopeApproved = false; f.enacted = false; f.resumeStage = null; f.asked = { format: false, resubmit: false }; f.notice = "";
    if (f.round >= f.maxRounds) {
      this.approvalWait(w, f, "limit", `검증 횟수 ${f.maxRounds}회를 다 썼습니다. 이 버전은 검토자에게 보내지 않았습니다.`, "검증 1회 더 또는 취소를 선택하세요.");
      return;
    }
    const chosen = w.reviewSelection.enabled === true && w.reviewSelection.stage === "ready";
    try {
      if (!chosen)
        throw new Error("첫 계획에서 계획 검증을 켜지 않아 후속 계획을 검증할 담당이 없습니다.");
      await this.host.validateReviewer(w);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // design-stage3 C-5: a chosen reviewer that cannot be used is replaced once, then the version goes on unverified.
      if (chosen && this.host.reviewNeverStalls(w)) { await this.renewOrSkip(w, f, message); return; }
      this.wait(w, f, "blocked", message, "검증 담당을 다시 선택한 뒤 재시도하세요.");
      return;
    }
    f.stage = "saved";
    f.pending = this.reviewPending(w, version, await this.reviewPrompt(w, f, version, f.round + 1));
    this.proceed(w, `후속 계획 재검토 요청을 저장했습니다 (${f.round}/${f.maxRounds})`);
  }

  /** The single entry for a planner's follow-up request; false when the plan is not one. */
  async hold(w: Workflow, d: Decision, inbox: Inbox, started: boolean): Promise<boolean> {
    if (d.status !== "plan" || !started) return false;
    const current = this.active(w);
    if (!d.followUpReview) {
      if (!current) return false;
      this.host.seen(w, inbox.key); w.inbox = null;
      // Never passed on to the executor, never dropped silently: the card shows why and the planner is told once.
      current.notice = "검토 요청(followUpReview) 없는 계획은 구현 담당에게 전달하지 않았습니다. 새 계획은 검토 요청과 함께 제출하세요.";
      this.host.touch(w, `후속 계획 검토: ${current.notice}`);
      await this.host.save();
      return true;
    }
    this.host.seen(w, inbox.key); w.inbox = null;
    if (w.followUp?.stage === "stopped") {
      this.host.touch(w, `후속 검토 세대가 멈춰 있습니다: ${w.followUp.reason}`);
      await this.host.save();
      return true;
    }
    const generation = current ? current.generation : (w.followUp?.generation ?? 0) + 1;
    let frozen: Awaited<ReturnType<FollowUpReview["freeze"]>>;
    try {
      frozen = await this.freeze(w, d, inbox, d.followUpReview, generation);
    } catch (error) {
      w.status = "needs_input"; w.asker = "plan";
      this.host.touch(w, `후속 계획 검토 요청을 저장하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
      await this.host.save();
      return true;
    }
    const version = frozen.version;
    let f = current;
    if (!f) {
      f = { generation, stage: "saved", step: 0, round: 0, maxRounds: w.planReview.maxRounds, version: null, queued: null, reviewed: [],
        verdict: null, pending: null, scopeApproved: false, asked: { format: false, resubmit: false }, notice: "", noticeSent: false,
        enacted: false, path: this.host.reviewPath(w, d), reason: "", action: "", error: "", resumeStage: null };
      w.followUp = f;
    }
    const rebuttal = f.stage === "revising" && f.verdict?.verdict === "BLOCKED";
    if ((f.version?.hash === version.hash || f.queued?.hash === version.hash) && !rebuttal) {
      this.host.touch(w, "같은 후속 계획이 이미 검토 대상입니다. 중복 제출은 회차를 쓰지 않습니다.");
      await this.host.save();
      return true;
    }
    const holding = f.pending?.role === "reviewer" && (f.pending.stage !== "queued" || !!(f.pending.retry || f.pending.counted || f.pending.deliveryHash));
    if (holding) {
      f.queued = version;
      this.host.touch(w, "검토자가 앞선 버전을 검토하는 중입니다. 새 버전은 그 판정 뒤에 검토합니다.");
    } else {
      if (f.pending?.role === "plan" && f.pending.stage === "queued") f.pending = null;
      await this.queueReview(w, f, version);
    }
    await this.host.save();
    if (!holding && f.pending?.stage === "queued") await this.deliver(w, f);
    return true;
  }

  /** What follows a message that has gone out: a review counts one round and moves the generation to "reviewing". */
  private settleSent(w: Workflow, f: FollowUp) {
    const pending = f.pending;
    if (!pending || pending.stage === "queued" || pending.purpose !== "review" || pending.counted) return;
    pending.counted = true;
    f.round++;
    f.stage = "reviewing"; f.step = 1; f.reviewed.push(f.version!.hash);
    this.host.touch(w, `후속 계획 검토 중 (${f.round}/${f.maxRounds})`);
  }

  /** Delivers the generation's own pending message through the engine's common path; false when nothing was due. */
  private async deliver(w: Workflow, f: StoredFollowUp): Promise<boolean> {
    const pending = f.pending;
    if (!pending || pending.stage === "sent" || w.status !== "active") return false;
    const asker = pending.role === "reviewer" ? "reviewer" : "plan";
    if (pending.role === "reviewer") {
      try {
        const retry = stagedReviewRetry(f);
        const reviewer = w.reviewer;
        if (retry && (!reviewer?.workspaceId || retry.agentId && retry.agentId !== reviewer.id ||
            reviewer.config.provider !== `${w.reviewSelection.provider}/${w.reviewSelection.model}` ||
            (reviewer.config.thinkingOptionId ?? "") !== (w.reviewSelection.thinking ?? "")))
          throw new Error("현재 재시도는 앞선 검토를 받은 담당 대화에서만 진행할 수 있습니다.");
        const mode = await this.host.validateReviewer(w);
        await this.host.prepareReviewer(w);
        w.reviewer!.config.modeId = mode;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // design-stage3 C-5: the reviewer conversation could not be prepared; replaced once, then unverified.
        if (this.host.reviewNeverStalls(w)) await this.renewOrSkip(w, f, message);
        else this.wait(w, f, "blocked", message, "검증 담당을 다시 선택한 뒤 재시도하세요.", "reviewer", true);
        await this.host.save();
        return true;
      }
    }
    // The original paths are read again before every first delivery: a changed document is a newer version.
    if (pending.stage === "queued" && !pending.retry && pending.purpose !== "resubmit" && pending.purpose !== "notice" && f.version) {
      const drift = await this.changed(f.version);
      if (drift) {
        await this.replaced(w, f, drift);
        return true;
      }
    }
    try {
      await this.host.deliver(w, f);
    } catch (error) {
      if (pending.purpose === "review" && pending.stage === "sending" && this.host.readDeliveryTurn) {
        // A rejected send can still have arrived. Keep the durable attempt ID until the reader proves its outcome.
        this.host.touch(w, "후속 검토 원본 확인 대기 (read-failed)");
        await this.host.save();
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (pending.purpose === "notice") {
        f.pending = null;
        this.host.touch(w, `후속 계획 검토: 계획 담당에게 안내를 보내지 못했습니다(${message}). 화면의 사유를 확인하세요.`);
        await this.host.save();
        return true;
      }
      const turn: Inbox = { key: "", agentId: (pending.role === "reviewer" ? w.reviewer : w.plan)?.id ?? "", text: "", failed: message, compacted: false,
        canceled: false, reviewerViolation: "", resumed: false, answers: false };
      if (f.pending === pending && (await this.host.failed(w, f, turn, "error")) === "auto") {
        await this.host.save();
        return true;
      }
      // design-stage3 C-5: the reviewer conversation is archived or gone; replaced once, then unverified.
      if (pending.role === "reviewer" && f.pending === pending && this.host.reviewNeverStalls(w)) {
        await this.renewOrSkip(w, f, message);
        await this.host.save();
        return true;
      }
      this.wait(w, f, f.stage, message, pending.stage === "sending" ? "대화의 전달 내역을 확인한 뒤 재시도하세요." : "대화를 확인한 뒤 재시도하세요.", asker, true);
      await this.host.save();
      return true;
    }
    if (f.pending === pending) this.settleSent(w, f);
    await this.host.save();
    return true;
  }

  /** A document changed after submission: the version stops here and the planner must resubmit. */
  private async replaced(w: Workflow, f: FollowUp, document: string) {
    const version = f.version!;
    // A version the reviewer never received has not used a round.
    f.stage = "replace"; f.reason = `지정 문서가 제출 뒤 바뀌었습니다: ${document}. 이 버전은 더 전달하지 않습니다.`;
    f.action = "바뀐 내용을 후속 검토 요청으로 다시 제출하세요.";
    f.pending = this.pendingFor(w, "plan", "resubmit", version.hash,
      `후속 계획의 지정 문서(${document})가 제출한 뒤 바뀌어 지난 버전(${version.hash.slice(0, 12)})을 전달하지 않았습니다. 바뀐 내용을 반영한 계획을 followUpReview와 함께 plan으로 다시 제출하세요. 회차는 초기화되지 않습니다.`, f);
    this.proceed(w, `후속 계획: ${f.reason} · ${f.action}`);
    await this.host.save();
    await this.deliver(w, f);
  }

  private currentReview(w: Workflow) {
    const f = this.active(w);
    const pending = f?.pending;
    const reviewer = w.reviewer;
    const staged = stagedReviewRetry(f);
    if (!f || !reviewer || !f.version || f.verdict || f.step > 1 ||
        (f.stage !== "saved" && f.stage !== "reviewing" && !(f.stage === "blocked" && staged)) ||
        staged?.agentId && staged.agentId !== reviewer.id || pending?.role !== "reviewer" ||
        pending.purpose !== "review" || pending.hash !== f.version.hash) return;
    return { f, pending, reviewer };
  }

  /** The current receipt and its completed turn are the only authority for a recovered review. */
  async recoverReview(w: Workflow, retry = false, ended?: DeliveryQuery["ended"], failure?: ReviewFailure): Promise<ReviewRecovery> {
    const request = this.currentReview(w);
    const readDeliveryTurn = this.host.readDeliveryTurn;
    const allowed = (target: Workflow) => retry ? reviewCanProceed(target, true) : reviewCanAccept(target);
    if (!request || !readDeliveryTurn || !allowed(w)) return { kind: "none" };
    const { f, pending, reviewer } = request;
    const generation = f.generation, hash = pending.hash, agentId = reviewer.id, deliveryId = pending.id;
    const quota = w.quotaPause;
    const currentAttempt = f.reviewAttempt?.deliveryId === deliveryId ? f.reviewAttempt : undefined;
    // Beside a question or a push approval wait only a completed verdict is accepted: a request never sent is not
    // read, and a proven failure or cancellation is handled once the main flow's flag is lowered.
    const flagged = () => !retry && !reviewCanProceed(w);
    if (flagged() && (unsent(pending) || currentAttempt?.ending?.confirmed && currentAttempt.ending.outcome !== "completed"))
      return { kind: "none" };
    // A duplicate hook cannot replace a bound outcome or make the new queued attempt look sent.
    if (pending.stage === "queued" && currentAttempt?.retryOf) return { kind: "none" };
    if (ended && currentAttempt?.retryOf?.turnId === ended.turnId) return { kind: "none" };
    const expected = ended ?? currentAttempt?.ending ??
      (retry && quota?.followUp && quota.role === "reviewer" && quota.sourcePendingId === (pending.sourcePendingId ?? pending.id) && quota.failedTurnId
        ? { turnId: quota.failedTurnId, outcome: "failed" as const } : undefined);
    const query: DeliveryQuery = { agentId, deliveryId, deliveryHash: pending.deliveryHash };
    let read: DeliveryRead;
    try {
      read = await readDeliveryTurn(expected ? { ...query, ended: { turnId: expected.turnId, outcome: expected.outcome } } : query);
    } catch {
      return { kind: "waiting", reason: "read-failed" };
    }
    if (w.followUp !== f || f.generation !== generation || f.version?.hash !== hash || f.pending !== pending ||
        pending.id !== deliveryId || w.reviewer?.id !== agentId || !allowed(w)) return { kind: "none" };
    if (read.kind === "waiting") {
      if (read.reason === "turn-ambiguous" && currentAttempt?.ending && !currentAttempt.ending.confirmed && !ended)
        delete currentAttempt.ending;
      return read;
    }
    const { receiptId, turnId, outcome, history } = read;
    if (!receiptId || !turnId || !history.key || history.maintenance ||
        (receiptId !== pending.id && (!history.request || sha(history.request) !== pending.deliveryHash)) || !history.messageIds.includes(receiptId) ||
        (history.messageTurns && history.messageTurns[receiptId] !== turnId) || (history.turnId && history.turnId !== turnId) ||
        (expected && (expected.turnId !== turnId || expected.outcome !== outcome))) return { kind: "waiting", reason: "turn-ambiguous" };
    if (outcome === "completed" && (!history.text.trim() || history.failed !== null)) return { kind: "waiting", reason: "history-incomplete" };
    if (retry && outcome === "failed") {
      const latest = await (this.host.readLatest?.(agentId) ?? this.host.lastTurn(w, pending).then(row => row?.history)).catch(() => null);
      if (latest?.turnId !== turnId || !latest.messageIds.includes(receiptId))
        return { kind: "waiting", reason: "later-turn" };
      f.reviewAttempt = { ...currentAttempt, deliveryId, ending: {
        turnId, outcome, failure: currentAttempt?.ending?.failure ?? failure, confirmed: true, receiptId,
      } };
      return { kind: "retry", deliveryId, turnId, receiptId, agentId };
    }
    if (outcome !== "completed" && flagged()) {
      f.reviewAttempt = { ...currentAttempt, deliveryId, ending: {
        turnId, outcome, failure: failure ?? currentAttempt?.ending?.failure, confirmed: true, receiptId,
      } };
      return { kind: "none" };
    }
    const violation = history.evidence?.changed || history.evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "";
    const observedFailure = failure ?? currentAttempt?.ending?.failure;
    const turn: Inbox = { key: history.key, agentId, text: history.text, turnId, compacted: history.compacted ?? false,
      failed: outcome === "completed" ? null : history.failed ?? observedFailure?.message ?? (outcome === "canceled" ? "응답 중단" : "응답 실패"),
      failureCode: history.failureCode ?? observedFailure?.code, failureObservedAt: observedFailure?.observedAt,
      canceled: outcome === "canceled", reviewerViolation: violation, resumed: false, answers: true };
    await this.acceptReview(w, f, pending, turn, violation);
    return { kind: "handled" };
  }

  /** Lifecycle hooks carry outcome identity even when their timeline body is unavailable. */
  async reviewDeliveryEnded(w: Workflow, agentId: string, ended?: DeliveryQuery["ended"], failure?: ReviewFailure): Promise<boolean> {
    if (!this.host.readDeliveryTurn || !this.active(w) || w.reviewer?.id !== agentId) return false;
    const request = this.currentReview(w);
    if (!request || !reviewCanAccept(w) || !ended) return true;
    const { pending, f } = request;
    const attempt = f.reviewAttempt?.deliveryId === pending.id ? f.reviewAttempt : undefined;
    if (pending.stage === "queued" && (attempt?.retryOf || pending.budgetCharged === false && !pending.deliveryHash)) return true;
    if (attempt?.retryOf?.turnId === ended.turnId ||
        (attempt?.ending?.turnId === ended.turnId && attempt.ending.outcome === ended.outcome)) return true;
    const observed = await this.recoverReview(w, false, ended, failure);
    if (observed.kind === "waiting") {
      // The lifecycle identity is a query hint. It cannot by itself authorize consumption or a retry.
      if (!attempt?.ending && observed.reason !== "turn-ambiguous")
        f.reviewAttempt = { ...attempt, deliveryId: pending.id, ending: { ...ended, failure } };
      this.host.deferReview?.(w, observed.reason);
      await this.host.save();
    }
    return true;
  }

  /** Stages a retry only after the host's due recovery check or the user's retry proved it safe. */
  retryReviewDelivery(w: Workflow, evidence?: RetryProof): boolean {
    const review = this.currentReview(w);
    if (!review) return false;
    const { f, pending, reviewer } = review;
    const ending = f.reviewAttempt?.deliveryId === pending.id ? f.reviewAttempt.ending : undefined;
    if (!evidence && ending?.outcome === "failed" && ending.confirmed)
      evidence = { deliveryId: pending.id, turnId: ending.turnId, receiptId: ending.receiptId };
    if (!evidence) return false;
    if (pending.id !== evidence.deliveryId || evidence.agentId && evidence.agentId !== reviewer.id || pending.stage === "queued") return false;
    f.pending = { ...pending, budgetCharged: pending.budgetCharged ?? true,
      sourcePendingId: pending.sourcePendingId ?? pending.id, id: randomUUID(), stage: "queued", retry: true, deliveryHash: undefined };
    f.reviewAttempt = { deliveryId: f.pending.id,
      retryOf: { deliveryId: evidence.deliveryId, turnId: evidence.turnId, receiptId: evidence.receiptId, agentId: reviewer.id } };
    if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기")) w.recoveryCheck = null;
    return true;
  }

  private async acceptReview(w: Workflow, f: StoredFollowUp, pending: FollowUpPending, turn: Inbox, violation: string) {
    const processed = w.processed.includes(turn.key);
    // Earlier versions could record a completed turn before accepting its verdict. The current
    // request and its proven result still take precedence while a verdict is missing.
    if (!turn.key || ((turn.failed !== null || turn.canceled) && processed)) return;
    const before = { ...w, processed: [...w.processed], followUp: structuredClone(f) };
    try {
      pending.stage = "sent";
      this.settleSent(w, f);
      if (turn.failed !== null || turn.canceled) {
        f.error = turn.failed ?? "응답이 중단되었습니다.";
        if (turn.turnId) {
          const attempt = f.reviewAttempt?.deliveryId === pending.id ? f.reviewAttempt : undefined;
          f.reviewAttempt = { ...attempt, deliveryId: pending.id, ending: {
            turnId: turn.turnId, outcome: turn.canceled ? "canceled" : "failed", confirmed: true,
            failure: turn.failed === null ? undefined : { message: turn.failed, code: turn.failureCode, observedAt: turn.failureObservedAt },
          } };
        }
        if (await this.host.failed(w, f, turn, "turn") !== "auto")
          this.wait(w, f, f.stage, turn.canceled ? "응답이 중단되었습니다." : `응답이 실패했습니다: ${turn.failed}`,
            "대화를 확인한 뒤 재시도하세요. 같은 전달을 다시 보냅니다.", "reviewer", true);
      } else {
        delete f.reviewAttempt;
        this.clearRecovery(w, pending);
        if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기")) w.recoveryCheck = null;
        f.reason = ""; f.action = "";
        this.proceed(w, "후속 계획 검토 응답을 확인했습니다.");
        await this.reviewerReply(w, f, turn.text, violation);
      }
      if (!processed) this.host.seen(w, turn.key);
      if (w.inbox?.agentId === turn.agentId && w.inbox.key === turn.key) w.inbox = null;
      await this.host.save();
    } catch (error) {
      Object.assign(w, before);
      throw error;
    }
  }

  /** Called when a turn ends; true when the turn belonged to the follow-up channel. */
  async ended(w: Workflow, turn: Inbox, messageIds: readonly string[] | undefined, violation: string): Promise<boolean> {
    const f = this.active(w);
    if (!f) return false;
    const role = w.reviewer?.id === turn.agentId ? "reviewer" : w.plan?.id === turn.agentId ? "plan" : null;
    if (!role) return false;
    if (role === "reviewer") {
      const request = this.currentReview(w);
      if (!request) {
        // Existing reader feedback for an unexpected reviewer response during planner revision.
        if (!this.host.readDeliveryTurn && f.stage === "revising" && !w.processed.includes(turn.key)) {
          f.error = "현재 검토 단계와 맞지 않는 검증 응답을 무시했습니다.";
          this.host.touch(w, f.error);
          await this.host.save();
        }
        return true;
      }
      if (!(this.host.readDeliveryTurn ? reviewCanAccept(w) : reviewCanProceed(w))) return true;
      if (this.host.readDeliveryTurn && (!messageIds?.length || messageIds.includes(request.pending.id)))
        await this.recoverReview(w, false, turn.turnId ? { turnId: turn.turnId, outcome: turn.canceled ? "canceled" : turn.failed === null ? "completed" : "failed" } : undefined,
          turn.failed !== null && turn.turnId ? { message: turn.failed, code: turn.failureCode, observedAt: turn.failureObservedAt } : undefined);
      else if (!this.host.readDeliveryTurn && messageIds?.includes(request.pending.id))
        await this.acceptReview(w, f, request.pending, turn, violation);
      return true;
    }
    const pending = f.pending;
    const answers = !!pending && pending.role === "plan" && pending.stage !== "queued" &&
      (messageIds?.includes(pending.id) || (!messageIds?.length && !(w.pending?.role === "plan" && w.pending.stage !== "queued")));
    if (!answers) return false;
    if (w.processed.includes(turn.key)) return true;
    this.host.seen(w, turn.key);
    if (w.inbox?.key === turn.key && w.inbox.agentId === turn.agentId) w.inbox = null;
    if (turn.failed !== null) {
      f.error = turn.failed;
      if (pending && pending.role === role && pending.stage === "sent" && (await this.host.failed(w, f, turn, "turn")) === "auto") {
        await this.host.save();
        return true;
      }
      this.wait(w, f, f.stage, turn.canceled ? "응답이 중단되었습니다." : `응답이 실패했습니다: ${turn.failed}`,
        "대화를 확인한 뒤 재시도하세요. 같은 전달을 다시 보냅니다.", role, true);
      await this.host.save();
      return true;
    }
    this.clearRecovery(w, pending ?? undefined);
    await this.plannerReply(w, f, turn.text);
    await this.host.save();
    return true;
  }

  private async reviewerReply(w: Workflow, f: FollowUp, text: string, violation: string) {
    const version = f.version!;
    const invalid = (reason: string) => {
      // An invalid answer is not a judgement: the delivery's round is given back.
      f.round = Math.max(0, f.round - 1);
      f.reviewed.pop();
      this.wait(w, f, "blocked", reason, "검증 담당 응답을 확인한 뒤 재시도하세요.", "reviewer");
      f.error = reason;
    };
    if (violation) return invalid(violation);
    let d: Decision;
    try { d = parseDecision(text); } catch (error) { return invalid(error instanceof Error ? error.message : String(error)); }
    if (d.status !== "result" || !d.planReview) return invalid("assignmentError: 계획 검증 담당은 result(planReview 필수)만 반환할 수 있습니다.");
    if (d.planReview.planHash !== version.hash) return invalid("검증 planHash가 현재 검토 대상 버전과 다릅니다.");
    // The verdict stands for exactly one version; a newer submission queued behind it replaces it.
    f.pending = null;
    if (f.queued) {
      const next = f.queued;
      f.error = "";
      f.queued = null;
      await this.queueReview(w, f, next);
      return;
    }
    f.verdict = d.planReview; f.step = 2; f.stage = "revising"; f.error = "";
    const approved = d.planReview.verdict === "APPROVED";
    const atLimit = f.round >= f.maxRounds;
    const guide = approved ? "계획을 유지하면 기록 후 note를 반환하세요. 계획이 달라지면 followUpReview와 함께 새 plan을 반환하세요."
      : atLimit ? "보완 또는 근거 있는 반박을 기록하세요. 검증 횟수를 다 써 다음 자동 검토는 없고 사용자 결정으로 올라갑니다."
        : "보완 또는 근거 있는 반박 뒤 followUpReview와 함께 plan을 반환하세요.";
    f.pending = this.pendingFor(w, "plan", approved ? "record" : "revise", version.hash,
      `후속 계획 검증 결과를 ${f.path}에 기록하세요. 지적별 수용/반박/보류와 이유를 남기세요.\n세대: ${f.generation} · 회차: ${f.round}/${f.maxRounds} · 버전: ${version.hash}\n${JSON.stringify(d.planReview)}\n${guide}`, f);
    this.host.touch(w, `후속 계획 검증 결과를 계획 담당이 반영하고 있습니다 (${approved ? "통과" : "고칠 점 있음"})`);
  }

  /** A request to the planner that went unanswered usefully is repeated once; after that a person decides. */
  private repeat(w: Workflow, f: FollowUp, pending: FollowUpPending, kind: "format" | "resubmit", reason: string) {
    if (!f.asked[kind]) {
      f.asked[kind] = true;
      f.pending = this.again(pending);
      this.host.touch(w, `${reason} 한 번 다시 요청합니다.`);
      return;
    }
    f.pending = this.again(pending);
    this.wait(w, f, f.stage, `${reason} 다시 요청했지만 같았습니다.`, "계획 담당 대화를 확인한 뒤 재시도하세요.", "plan", true);
  }

  private async plannerReply(w: Workflow, f: FollowUp, text: string) {
    const pending = f.pending!;
    f.pending = null;
    let d: Decision;
    try { d = parseDecision(text); } catch (error) {
      if (pending.purpose === "notice") return;
      this.repeat(w, f, pending, "format", `계획 담당 응답의 상태 블록을 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}.`);
      return;
    }
    if (pending.purpose === "notice") {
      if (d.status === "plan" && d.followUpReview) await this.resubmitted(w, f, d, text);
      return;
    }
    if (pending.purpose === "resubmit" || d.status === "plan") {
      if (d.status === "plan" && d.followUpReview) {
        await this.resubmitted(w, f, d, text);
        return;
      }
      // A plan without a review request answers neither a recording nor a resubmission request: asked again once, then a person decides.
      this.repeat(w, f, pending, "resubmit", pending.purpose === "resubmit" ? "재제출에 followUpReview가 없습니다." : "followUpReview 없는 plan으로 응답했습니다. 후속 계획 검토 중에는 그 plan을 전달할 수 없습니다.");
      return;
    }
    f.asked.format = false;
    if (pending.purpose === "record" && d.status === "note") {
      f.stage = "passed"; f.step = 3; f.error = "";
      this.proceed(w, `후속 계획 검증 통과를 기록했습니다 (${f.round}회)`);
      await this.enactIfReady(w, f);
      return;
    }
    if (pending.purpose === "revise") {
      // A rebuttal without a new plan waits for the planner; at the limit the user decides.
      if (f.round >= f.maxRounds) this.approvalWait(w, f, "limit", `검증 횟수 ${f.maxRounds}회를 다 썼습니다.`, "검증 1회 더 또는 취소를 선택하세요.");
      // design-stage3 C-4: contract 12 asks once more, then waits visibly with the card's exits; contract ≤11 is unchanged.
      else if (this.host.reviewNeverStalls(w)) this.repeat(w, f, pending, "resubmit", "계획 담당이 보완 요청에 새 계획 없이 응답했습니다.");
      else this.host.touch(w, "계획 담당이 새 계획 없이 응답했습니다. 보완한 계획을 제출하면 이어서 검토합니다.");
      return;
    }
    f.error = "예상하지 못한 계획 담당 응답입니다.";
    this.host.touch(w, f.error);
  }

  /** The planner answered with a changed plan: it is the next version of this generation. */
  private async resubmitted(w: Workflow, f: FollowUp, d: Decision, text: string) {
    const inbox: Inbox = { key: `follow-up-${randomUUID()}`, agentId: w.plan!.id, text, failed: null, compacted: false,
      canceled: false, reviewerViolation: "", resumed: false, answers: true };
    f.stage = f.stage === "replace" ? "revising" : f.stage;
    await this.hold(w, d, inbox, true);
  }

  /** The one transition from a recorded pass to the executor: scope is judged here and nowhere else. */
  private async enactIfReady(w: Workflow, f: FollowUp) {
    const version = f.version;
    if (!version || f.stage !== "passed" || f.enacted) return;
    const drift = await this.changed(version);
    if (drift) { await this.replaced(w, f, drift); return; }
    const d = this.decisionOf(version);
    // design-stage3 C-2: the user (or C-5) chose to hand this very version on unverified; every other scope reason stays.
    const skipped = w.followUpSkip?.generation === f.generation && w.followUpSkip.hash === version.hash;
    let approvedBySetting = "";
    if (!f.scopeApproved) {
      const reasons = await this.host.scopeProblems(w, d);
      if (version.planScope !== "within") reasons.push({ kind: "planner-outside", text: "계획 담당이 위임 범위 밖이라고 선언했습니다." });
      if (f.verdict?.scope === "outside") reasons.push({ kind: "reviewer-outside", text: "검토자가 위임 범위 밖이라고 판정했습니다." });
      else if (f.verdict?.scope !== "within" && !skipped) reasons.push({ kind: "reviewer-unjudged", text: "검토자가 위임 범위를 판정하지 않았습니다." });
      const listed = reasons.map(reason => reason.text).join(" / ");
      if (reasons.length && reasons.every(reason => AUTO_APPROVABLE.includes(reason.kind)) && await this.host.autoApproveScope(w)) {
        // Recorded exactly like the user's approval; the readiness checks and delivery below are the same path.
        f.scopeApproved = true;
        approvedBySetting = `자동 승인 설정에 따라 위임 범위 밖 후속 계획을 승인했습니다: ${listed}`;
        // The card keeps the record; the task's detail shows it when the plan goes out (a busy main flow keeps its own).
        f.reason = approvedBySetting;
      } else if (reasons.length) {
        f.resumeStage = "passed";
        this.approvalWait(w, f, "scope", `사용자가 승인한 위임 범위 밖입니다: ${listed}`, "이 변경을 승인하거나 거절하세요.");
        return;
      }
    }
    const ready = await this.host.ready(w);
    if (ready.limit) {
      // Held, not delivered: the pass stays recorded and goes out once after the user raises the limit and resumes.
      w.status = "paused";
      this.host.touch(w, `${ready.limit} 통과한 후속 계획은 한도를 해소하고 재개하면 구현 담당에게 한 번 전달합니다.`);
      return;
    }
    if (!ready.ok) return;
    const addendum = `\n\n${skipped ? "검증 없이 전달하는" : "검토를 통과한"} 후속 계획 고정 사본입니다. 아래 파일과 내용을 기준으로 구현하세요 (지문 ${version.hash}).\n계획 고정 사본: ${path.join(this.host.vault(), version.folder, "plan.md")}\n` +
      documentSection(this.host.vault(), version, await this.copies(version));
    const delivered = { ...d, next: d.next + addendum } as Decision;
    this.proceed(w, `${approvedBySetting ? `${approvedBySetting} · ` : ""}${skipped ? "후속 계획을 검증 없이 구현 담당에게 전달합니다" : "후속 계획이 통과해 구현 담당에게 전달합니다"} (${f.round}회)`);
    f.enacted = true;
    // "Delivered" is claimed only once the executor's instruction is really queued.
    if (!(await this.host.enact(w, delivered, this.inboxOf(version), version.instruction))) {
      f.enacted = false;
      this.wait(w, f, "passed", `통과한 후속 계획을 구현 담당 지시로 넣지 못했습니다: ${w.detail}`, "원인을 해소한 뒤 재시도하세요.", "plan");
      return;
    }
    f.stage = "delivered"; f.step = 4;
  }

  /**
   * design-stage3 C-3 '새 검증 대화로 다시': the newest submitted version goes to a new reviewer conversation. A request
   * the old conversation received without a verdict gives its round back; at the limit one more round is allowed.
   */
  private async renewReview(w: Workflow, f: StoredFollowUp) {
    const version = f.queued ?? f.version!;
    const pending = f.pending;
    if (w.reviewer) { w.history.push(w.reviewer.id); w.reviewer = null; }
    if (pending?.role === "reviewer" && pending.purpose === "review" && pending.counted && !f.verdict) {
      f.round = Math.max(0, f.round - 1);
      if (f.reviewed.at(-1) === pending.hash) f.reviewed.pop();
    }
    if (f.round >= f.maxRounds) {
      f.maxRounds++;
      w.planReview.maxRounds = Math.max(w.planReview.maxRounds, f.maxRounds);
    }
    this.clearRecovery(w);
    f.pending = null; f.queued = null;
    await this.queueReview(w, f, version);
  }

  /**
   * design-stage3 C-2 '검증 없이 전달': only the reviewer's missing judgement is passed over. The version still goes
   * through `enactIfReady`, so a changed document, a scope outside the approved delegation and the once-only delivery
   * are checked exactly as for a reviewed plan. `user` is false for the automatic C-5 path, which always owns the task.
   */
  private async skipReview(w: Workflow, f: StoredFollowUp, why: string, user: boolean) {
    const version = f.queued ?? f.version!;
    const own = !user || ["limit", "blocked"].includes(f.stage) || !!w.quotaPause?.followUp || !!w.transientPause?.followUp ||
      (w.status === "needs_input" && w.asker !== null && (!!f.pending || !!f.reason));
    f.version = version; f.queued = null; f.pending = null; delete f.reviewAttempt;
    // A verdict on this very version is kept: its 'outside' judgement still asks the user about the scope.
    if (f.verdict && f.verdict.planHash !== version.hash) f.verdict = null;
    f.stage = "passed"; f.step = 3; f.reason = ""; f.action = ""; f.error = ""; f.scopeApproved = false; f.enacted = false; f.resumeStage = null;
    w.followUpSkip = { generation: f.generation, hash: version.hash };
    this.clearRecovery(w);
    if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기")) w.recoveryCheck = null;
    addReviewGap(w, "follow-up", `후속 계획 세대 ${f.generation} 검증 없이 전달: ${why}`);
    if (own) this.proceed(w, `후속 계획 검토: ${why} 위임 범위를 확인한 뒤 구현 담당에게 전달합니다.`);
    await this.enactIfReady(w, f);
  }

  /** design-stage3 C-5 (contract 12): an unusable reviewer is replaced once per version, then the version goes on unverified. */
  private async renewOrSkip(w: Workflow, f: StoredFollowUp, reason: string) {
    const version = f.queued ?? f.version;
    if (!version) {
      this.wait(w, f, "blocked", reason, "검증 담당을 다시 선택한 뒤 재시도하세요.", "reviewer", true);
      return;
    }
    const renewed = w.followUpRenewed;
    if (renewed?.generation !== f.generation || renewed.hash !== version.hash) {
      // Recorded before the attempt: a second failure of the new conversation can only end in the unverified delivery.
      w.followUpRenewed = { generation: f.generation, hash: version.hash };
      await this.renewReview(w, f);
      if (f.stage === "saved") this.host.touch(w, `후속 계획 검토: 검증 대화를 다시 만들어 같은 버전을 검토합니다 (사유: ${reason})`);
      return;
    }
    await this.skipReview(w, f, `검증 담당을 쓸 수 없어 검증 없이 전달합니다: ${reason}`, false);
  }

  /**
   * design-stage3 C-5 (contract 12): the reviewer conversation was seen archived or gone while this generation's message to
   * it is outstanding (queued, or sent and never to be answered). It goes to the same recovery as a failed delivery:
   * replaced once, then the version goes on unverified with its scope checked. False when nothing waits on the reviewer.
   */
  async reviewerLost(w: Workflow, reason: string): Promise<boolean> {
    const f = this.active(w);
    if (!f || !this.host.reviewNeverStalls(w) || f.pending?.role !== "reviewer") return false;
    await this.renewOrSkip(w, f, reason);
    return true;
  }

  /** Tick: deliver what is due, collect answers that never arrived as events, and enact a held pass. */
  async step(w: Workflow, reviewRetry = false): Promise<void> {
    const f = this.active(w);
    if (!f || w.status === "paused") return;
    if ((f.stage === "scope" || f.stage === "limit") && w.status === "active" && !f.pending && !this.host.mainFlowPending(w)) {
      // The wait recorded beside a busy main flow is shown once that flow is idle.
      this.wait(w, f, f.stage, f.reason, f.action);
      await this.host.save();
      return;
    }
    if (f.pending?.role === "reviewer" && this.host.readDeliveryTurn) {
      if (w.status !== "active" || !reviewCanAccept(w)) return;
      const review = this.currentReview(w);
      if (!review) {
        if (reviewCanProceed(w) && !w.reviewer && f.stage === "saved" && f.pending.stage === "queued" && f.pending.purpose === "review" && f.pending.hash === f.version?.hash)
          await this.deliver(w, f);
        return;
      }
      if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기") &&
          (w.recoveryCheck.attempts >= 5 || w.recoveryCheck.nextCheckAt > (this.host.now?.() ?? Date.now()))) return;
      const queued = review.pending.stage === "queued" && !review.pending.deliveryHash;
      const stagedRetry = stagedReviewRetry(f);
      // A staged resend keeps the sending rule: it waits for every flag of the main flow.
      if (stagedRetry && !reviewCanProceed(w)) return;
      if (stagedRetry && (reviewRetry || !reviewerRecovery(w))) { await this.deliver(w, f); return; }
      // A newly constructed request is marked unsent. Earlier queued records may instead
      // be a failed or interrupted attempt and must go through the receipt check.
      if (queued && review.pending.budgetCharged === false && !review.pending.retry && !review.pending.counted) {
        await this.deliver(w, f);
        return;
      }
      const result = await this.recoverReview(w);
      if (result.kind === "waiting" && result.reason !== "running") this.host.deferReview?.(w, result.reason);
      return;
    }
    if (f.pending && f.pending.stage !== "sent") { await this.deliver(w, f); return; }
    if (f.pending?.stage === "sent") {
      this.settleSent(w, f);
      const pending = f.pending;
      if (pending.role === "plan" && w.pending?.role === "plan" && w.pending.stage !== "queued") return;
      const turn = await this.host.lastTurn(w, pending);
      if (!turn || (pending.role === "plan" && w.processed.includes(turn.history.key)) || (!turn.history.text && turn.failed === null)) return;
      if (pending.role === "reviewer" && !turn.history.messageIds.includes(pending.id)) return;
      const violation = turn.history.evidence?.changed || turn.history.evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "";
      const inbox: Inbox = { key: turn.history.key, agentId: turn.agentId, text: turn.history.text, failed: turn.failed,
        ...(turn.history.failureCode ? { failureCode: turn.history.failureCode } : {}), turnId: turn.history.turnId,
        compacted: turn.history.compacted ?? false, canceled: false, reviewerViolation: violation, resumed: false, answers: true };
      await this.ended(w, inbox, [pending.id], violation);
      return;
    }
    // One notice per generation, sent through the same delivery path; it is not tracked afterwards, so it never holds the review up.
    if (!f.pending && f.notice && !f.noticeSent && w.status === "active" && f.version) {
      f.pending = this.pendingFor(w, "plan", "notice", f.version.hash,
        `후속 계획 검토 중입니다. ${f.notice} 이 안내에는 note로 답해도 됩니다.`);
      await this.host.save();
      await this.deliver(w, f);
      if (f.pending?.purpose === "notice") {
        f.noticeSent = f.pending.stage !== "queued";
        f.pending = null;
      }
      await this.host.save();
    }
    if (f.stage === "passed" && !f.enacted && w.status === "active" && !f.pending) {
      await this.enactIfReady(w, f);
      await this.host.save();
    }
  }

  /** User decisions that the generation waits for; each returns whether it changed anything. */
  async act(w: Workflow, action: "approve" | "reject" | "retry" | "extra" | "cancel" | "skip" | "renew"): Promise<{ ok: boolean; detail: string }> {
    const f = w.followUp;
    if (!f || !FOLLOW_UP_ACTIVE.includes(f.stage) && f.stage !== "stopped") return { ok: false, detail: "진행 중인 후속 검토가 없습니다." };
    if (action === "cancel") {
      const separateQuestion = !!stagedReviewRetry(f) && w.status === "needs_input" && (w.asker === "plan" || w.asker === "execute");
      const pending = f.pending;
      const waiting = ["scope", "limit", "blocked"].includes(f.stage) || !!w.quotaPause?.followUp || !!w.transientPause?.followUp ||
        (w.status === "needs_input" && w.asker !== null && !!f.pending);
      f.stage = "canceled"; f.pending = null; f.queued = null; f.reason = "사용자가 후속 검토를 취소했습니다."; f.action = ""; f.notice = "";
      if (separateQuestion) this.clearRecovery(w, pending ?? undefined);
      else {
        this.clearRecovery(w);
        if (waiting) { w.status = "active"; w.asker = null; }
        this.host.touch(w, f.reason);
      }
      await this.host.save();
      return { ok: true, detail: f.reason };
    }
    if (f.stage === "stopped") return { ok: false, detail: f.reason };
    // design-stage3 C-2 '검증 없이 전달' (every contract with follow-up review; the scope check stays).
    if (action === "skip") {
      if (f.stage === "replace")
        return { ok: false, detail: "제출 뒤 지정 문서가 바뀌어 이 버전은 전달할 수 없습니다. 계획 담당의 재제출을 기다리거나 취소하세요." };
      if (!f.version || !FOLLOW_UP_SKIPPABLE.includes(f.stage)) return { ok: false, detail: "검증 없이 전달할 수 있는 단계가 아닙니다." };
      await this.skipReview(w, f, "사용자가 검증 없이 전달을 골랐습니다.", true);
      await this.host.save();
      return { ok: true, detail: w.detail };
    }
    // design-stage3 C-3 '새 검증 대화로 다시' (every contract with follow-up review).
    if (action === "renew") {
      if (!f.version || !FOLLOW_UP_RENEWABLE.includes(f.stage)) return { ok: false, detail: "새 검증 대화로 다시 검토할 수 있는 단계가 아닙니다." };
      if (w.reviewSelection.enabled !== true)
        return { ok: false, detail: "첫 계획에서 계획 검증을 켜지 않아 새 검증 대화를 만들 수 없습니다. '검증 없이 전달' 또는 취소를 고르세요." };
      await this.renewReview(w, f);
      await this.host.save();
      return { ok: true, detail: w.detail };
    }
    if (action === "approve") {
      if (f.stage !== "scope") return { ok: false, detail: "범위 승인을 기다리는 후속 검토가 아닙니다." };
      f.scopeApproved = true; f.stage = "passed"; f.reason = ""; f.action = "";
      this.proceed(w, "사용자가 변경된 범위를 승인했습니다. 같은 버전을 한 번 전달합니다.");
      await this.enactIfReady(w, f);
      await this.host.save();
      return { ok: true, detail: w.detail };
    }
    if (action === "reject") {
      if (f.stage !== "scope") return { ok: false, detail: "범위 승인을 기다리는 후속 검토가 아닙니다." };
      f.stage = "expired"; f.pending = null; f.reason = "사용자가 범위를 벗어난 후속 계획을 거절했습니다."; f.action = "";
      w.status = "active"; w.asker = null;
      this.host.touch(w, f.reason);
      await this.host.save();
      return { ok: true, detail: f.reason };
    }
    if (action === "extra") {
      if (f.stage !== "limit") return { ok: false, detail: "검증 한도에서만 한 번 더 받을 수 있습니다." };
      f.maxRounds++;
      w.planReview.maxRounds = Math.max(w.planReview.maxRounds, f.maxRounds);
      if (f.version) await this.queueReview(w, f, f.version);
      await this.host.save();
      return { ok: true, detail: w.detail };
    }
    // retry: the delivery that failed goes out again, with the same role and purpose and without another round.
    if (!["blocked", "replace", "revising", "saved", "reviewing", "passed"].includes(f.stage)) return { ok: false, detail: "재시도할 수 없는 단계입니다." };
    const quota = w.quotaPause;
    if (quota?.followUp && quota.retryAt !== null && (this.host.now?.() ?? Date.now()) < quota.retryAt)
      return { ok: false, detail: `사용량 한도 대기 중입니다. ${new Date(quota.retryAt).toISOString()} 이후 다시 확인하세요.` };
    const current = this.currentReview(w);
    const staged = stagedReviewRetry(f);
    if ((current || staged) && !reviewCanProceed(w, true))
      return { ok: false, detail: "현재 작업의 사용자 응답 또는 재개를 기다리고 있습니다." };
    if (staged && (!current || !this.host.readDeliveryTurn))
      return { ok: false, detail: "현재 검토 시도의 원본을 확인할 수 없습니다." };
    if ((current || staged) && reviewerQuotaBlocked(w, this.host.now?.() ?? Date.now()))
      return { ok: false, detail: "검증 담당의 사용량 한도 해제를 기다립니다." };
    const review = this.host.readDeliveryTurn && current;
    if (review) {
      if (staged) {
        if (w.recoveryCheck?.reason.startsWith("후속 검토 원본 확인 대기")) w.recoveryCheck = null;
      } else {
        const result = await this.recoverReview(w, true);
        if (result.kind === "handled") return { ok: true, detail: w.detail };
        if (result.kind !== "retry") {
          if (result.kind === "waiting" && result.reason !== "running") this.host.deferReview?.(w, result.reason);
          return { ok: false, detail: result.kind === "waiting" && result.reason === "running"
            ? "검증 담당이 응답 중입니다. 같은 요청의 완료를 기다립니다."
            : "검증 요청의 응답을 확인하지 못했습니다. 대화의 전달 내역을 확인한 뒤 재시도하세요." };
        }
        if (!this.retryReviewDelivery(w, result)) return { ok: false, detail: "현재 검토 시도를 다시 확인하세요." };
      }
    }
    this.clearRecovery(w, review ? review.pending : undefined);
    f.asked = { format: false, resubmit: false };
    if (f.pending) {
      await this.host.resend(w, f);
      if (f.stage === "blocked" && f.pending.role === "reviewer") f.stage = f.pending.counted ? "reviewing" : "saved";
      f.reason = ""; f.action = "";
      this.proceed(w, "후속 검토 전달을 다시 시도합니다.");
    } else if (f.stage === "passed") {
      f.reason = ""; f.action = "";
      this.proceed(w, "통과한 후속 계획의 구현 담당 전달을 다시 시도합니다.");
    } else if (f.version) await this.queueReview(w, f, f.version);
    await this.host.save();
    if (review) await this.deliver(w, f);
    return { ok: true, detail: w.detail };
  }
}
