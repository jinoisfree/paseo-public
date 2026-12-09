import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDecision, type Decision } from "../shared/decision";
import { decisionHash } from "../shared/plan-approval";
import {
  FOLLOW_UP_ACTIVE,
  type FollowUp,
  type FollowUpPending,
  type FollowUpRequest,
  type FollowUpVersion,
} from "../shared/follow-up";
import type { Workflow, WorkflowPort, Member, History, Snapshot } from "./engine";

type Inbox = NonNullable<Workflow["inbox"]>;
/** A fixed copy larger than this is refused; reviewer and executor both receive it inline. */
const DOCUMENT_LIMIT = 200_000;

export interface FollowUpHost {
  port(): WorkflowPort;
  save(): Promise<void>;
  touch(w: Workflow, detail: string): void;
  seen(w: Workflow, key: string): void;
  /** Folder that holds the fixed copies; owned by the engine and never read by an earlier build. */
  vault(): string;
  reviewPath(w: Workflow, d: Decision): string;
  /** Re-checks read-only mode and (product, model) independence; returns the mode to use. */
  validateReviewer(w: Workflow): Promise<string>;
  prepareReviewer(w: Workflow): Promise<void>;
  compose(w: Workflow, member: Member, prompt: string): Promise<string>;
  deliveryReceipt(pending: { id: string; deliveryHash?: string }, history: History): string | null;
  receptive(snapshot: Snapshot): boolean;
  /** The stored delegation compared with what the plan asks for; one reason per difference. */
  scopeProblems(w: Workflow, d: Decision): Promise<string[]>;
  /** True when the flow the plan targets can take the instruction right now. */
  ready(w: Workflow, d: Decision): Promise<boolean>;
  /** Hands the reviewed plan to the common delivery path of its flow. */
  enact(w: Workflow, d: Decision, inbox: Inbox, instruction: string): Promise<void>;
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fileFor = (w: Workflow, name: string) => name.replace(/[^\w.-]/g, "_") || `doc-${w.id}`;

/** What the reviewer and the executor receive for a document: the fixed copy, never the live file. */
function documentSection(copyRoot: string, version: FollowUpVersion, contents: Map<string, string>): string {
  return version.documents.map(doc =>
    `지정 문서 ${doc.path}\n고정 사본: ${path.join(copyRoot, version.folder, doc.copy)}\n문서 지문: ${doc.fingerprint}\n${contents.get(doc.copy) ?? ""}\n`).join("\n");
}

export class FollowUpReview {
  constructor(private readonly host: FollowUpHost) {}

  active(w: Workflow): FollowUp | null {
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

  private reviewPending(f: FollowUp, version: FollowUpVersion, prompt: string): FollowUpPending {
    return { id: randomUUID(), role: "reviewer", purpose: "review", hash: version.hash, prompt, stage: "queued" };
  }

  private wait(w: Workflow, f: FollowUp, stage: FollowUp["stage"], reason: string, action: string, asker: "plan" | "reviewer" = "plan") {
    f.stage = stage; f.reason = reason; f.action = action; f.pending = null;
    w.status = "needs_input"; w.asker = asker;
    this.host.touch(w, `후속 계획 검토: ${reason}${action ? ` · ${action}` : ""}`);
  }
  private proceed(w: Workflow, detail: string) {
    w.status = "active"; w.asker = null;
    this.host.touch(w, detail);
  }

  /** Queues the version for the reviewer, or stops with the one reason and action that explain why not. */
  private async queueReview(w: Workflow, f: FollowUp, version: FollowUpVersion) {
    f.version = version; f.queued = null; f.verdict = null; f.error = ""; f.reason = ""; f.action = ""; f.step = 0;
    f.scopeApproved = false; f.enacted = false; f.resumeStage = null;
    if (f.round >= f.maxRounds) {
      this.wait(w, f, "limit", `검증 횟수 ${f.maxRounds}회를 다 썼습니다. 이 버전은 검토자에게 보내지 않았습니다.`, "검증 1회 더 또는 취소를 선택하세요.");
      return;
    }
    try {
      if (w.reviewSelection.enabled !== true || w.reviewSelection.stage !== "ready")
        throw new Error("첫 계획에서 계획 검증을 켜지 않아 후속 계획을 검증할 담당이 없습니다.");
      await this.host.validateReviewer(w);
    } catch (error) {
      this.wait(w, f, "blocked", error instanceof Error ? error.message : String(error), "검증 담당을 다시 선택한 뒤 재시도하세요.");
      return;
    }
    f.stage = "saved";
    f.pending = this.reviewPending(f, version, await this.reviewPrompt(w, f, version, f.round + 1));
    this.proceed(w, `후속 계획 재검토 요청을 저장했습니다 (${f.round}/${f.maxRounds})`);
  }

  /** The single entry for a planner's follow-up request; false when the plan is not one. */
  async hold(w: Workflow, d: Decision, inbox: Inbox, started: boolean): Promise<boolean> {
    if (d.status !== "plan" || !started) return false;
    const current = this.active(w);
    if (!d.followUpReview) {
      if (!current) return false;
      this.host.seen(w, inbox.key); w.inbox = null;
      this.host.touch(w, "진행 중인 후속 계획 검토와 충돌하는 지시는 전달하지 않았습니다. 새 계획은 검토 요청으로 제출하세요.");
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
        verdict: null, pending: null, scopeApproved: false, enacted: false, path: this.host.reviewPath(w, d), reason: "", action: "", error: "", resumeStage: null };
      w.followUp = f;
    }
    const rebuttal = f.stage === "revising" && f.verdict?.verdict === "BLOCKED";
    if ((f.version?.hash === version.hash || f.queued?.hash === version.hash) && !rebuttal) {
      this.host.touch(w, "같은 후속 계획이 이미 검토 대상입니다. 중복 제출은 회차를 쓰지 않습니다.");
      await this.host.save();
      return true;
    }
    const holding = f.pending?.role === "reviewer" && f.pending.stage !== "queued";
    if (holding) {
      f.queued = version;
      this.host.touch(w, "검토자가 앞선 버전을 검토하는 중입니다. 새 버전은 그 판정 뒤에 검토합니다.");
    } else {
      if (f.pending?.role === "plan" && f.pending.stage === "queued") f.pending = null;
      await this.queueReview(w, f, version);
    }
    await this.host.save();
    if (f.pending?.stage === "queued") await this.deliver(w, f);
    return true;
  }

  /** Delivers the generation's own pending message; false when nothing was due. */
  private async deliver(w: Workflow, f: FollowUp): Promise<boolean> {
    const pending = f.pending;
    if (!pending || pending.stage === "sent") return false;
    if (pending.role === "reviewer") {
      try {
        const mode = await this.host.validateReviewer(w);
        await this.host.prepareReviewer(w);
        w.reviewer!.config.modeId = mode;
      } catch (error) {
        this.wait(w, f, "blocked", error instanceof Error ? error.message : String(error), "검증 담당을 다시 선택한 뒤 재시도하세요.");
        await this.host.save();
        return true;
      }
    }
    const member = pending.role === "reviewer" ? w.reviewer : w.plan;
    if (!member?.workspaceId) return false;
    const snapshot = await this.host.port().inspect(member.id);
    if (!snapshot || snapshot.archived) {
      this.wait(w, f, f.stage, "담당 대화를 사용할 수 없습니다.", "대화를 복구한 뒤 재시도하세요.", pending.role === "reviewer" ? "reviewer" : "plan");
      return true;
    }
    if (pending.stage === "sending") {
      const history = await this.host.port().history(member.id, pending.id);
      if (!this.host.deliveryReceipt(pending, history)) {
        this.wait(w, f, f.stage, "이전 전달의 수신 여부를 확인하지 못했습니다. 중복을 막기 위해 멈췄습니다.", "대화의 전달 내역을 확인한 뒤 재시도하세요.", pending.role === "reviewer" ? "reviewer" : "plan");
        return true;
      }
      pending.stage = "sent";
      await this.host.save();
      return true;
    }
    try {
      if (!this.host.receptive(snapshot)) return false;
    } catch (error) {
      this.wait(w, f, f.stage, error instanceof Error ? error.message : String(error), "대화를 확인한 뒤 재시도하세요.", pending.role === "reviewer" ? "reviewer" : "plan");
      return true;
    }
    // The original paths are read again at every delivery: a changed document is a newer version.
    const version = f.version!;
    const drift = pending.purpose === "resubmit" ? null : await this.changed(version);
    if (drift) {
      await this.replaced(w, f, drift);
      return true;
    }
    if (pending.purpose === "review") { f.round++; }
    pending.stage = "sending";
    await this.host.save();
    const delivery = `${await this.host.compose(w, member, pending.prompt)}\n전달 ID: ${pending.id}`;
    pending.deliveryHash = sha(delivery);
    await this.host.save();
    await this.host.port().send(member.id, delivery, pending.id);
    pending.stage = "sent";
    if (pending.purpose === "review") {
      f.stage = "reviewing"; f.step = 1; f.reviewed.push(version.hash);
      this.host.touch(w, `후속 계획 검토 중 (${f.round}/${f.maxRounds})`);
    }
    await this.host.save();
    return true;
  }

  /** A document changed after submission: the version stops here and the planner must resubmit. */
  private async replaced(w: Workflow, f: FollowUp, document: string) {
    const version = f.version!;
    // A version the reviewer never received has not used a round.
    f.stage = "replace"; f.reason = `지정 문서가 제출 뒤 바뀌었습니다: ${document}. 이 버전은 더 전달하지 않습니다.`;
    f.action = "바뀐 내용을 후속 검토 요청으로 다시 제출하세요.";
    f.pending = {
      id: randomUUID(), role: "plan", purpose: "resubmit", hash: version.hash, stage: "queued",
      prompt: `후속 계획의 지정 문서(${document})가 제출한 뒤 바뀌어 지난 버전(${version.hash.slice(0, 12)})을 전달하지 않았습니다. 바뀐 내용을 반영한 계획을 followUpReview와 함께 plan으로 다시 제출하세요. 회차는 초기화되지 않습니다.`,
    };
    this.proceed(w, `후속 계획: ${f.reason} · ${f.action}`);
    await this.host.save();
    await this.deliver(w, f);
  }

  /** Called when a turn ends; true when the turn belonged to the follow-up channel. */
  async ended(w: Workflow, agentId: string, key: string, text: string, failed: string | null, messageIds: readonly string[] | undefined,
    violation: string): Promise<boolean> {
    const f = this.active(w);
    if (!f) return false;
    const role = w.reviewer?.id === agentId ? "reviewer" : w.plan?.id === agentId ? "plan" : null;
    if (!role) return false;
    const pending = f.pending;
    if (role === "plan") {
      const answers = !!pending && pending.role === "plan" && pending.stage !== "queued" &&
        (messageIds?.includes(pending.id) || (!messageIds?.length && !(w.pending?.role === "plan" && w.pending.stage !== "queued")));
      if (!answers) return false;
    }
    if (w.processed.includes(key)) return true;
    this.host.seen(w, key); w.inbox = null;
    if (failed !== null) {
      f.error = failed;
      this.wait(w, f, f.stage, `응답이 실패했습니다: ${failed}`, "대화를 확인한 뒤 재시도하세요.", role);
      await this.host.save();
      return true;
    }
    if (role === "reviewer") await this.reviewerReply(w, f, text, violation);
    else await this.plannerReply(w, f, text);
    await this.host.save();
    return true;
  }

  private async reviewerReply(w: Workflow, f: FollowUp, text: string, violation: string) {
    const pending = f.pending;
    const version = f.version;
    // Only the answer to the delivery in flight counts; anything else changes nothing but the error.
    if (f.stage !== "reviewing" || pending?.role !== "reviewer" || pending.stage !== "sent" || !version) {
      f.error = "현재 검토 단계와 맞지 않는 검증 응답을 무시했습니다.";
      this.host.touch(w, f.error);
      return;
    }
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
    f.pending = {
      id: randomUUID(), role: "plan", purpose: approved ? "record" : "revise", hash: version.hash, stage: "queued",
      prompt: `후속 계획 검증 결과를 ${f.path}에 기록하세요. 지적별 수용/반박/보류와 이유를 남기세요.\n세대: ${f.generation} · 회차: ${f.round}/${f.maxRounds} · 버전: ${version.hash}\n${JSON.stringify(d.planReview)}\n${guide}`,
    };
    this.host.touch(w, `후속 계획 검증 결과를 계획 담당이 반영하고 있습니다 (${approved ? "통과" : "고칠 점 있음"})`);
  }

  private async plannerReply(w: Workflow, f: FollowUp, text: string) {
    const pending = f.pending!;
    f.pending = null;
    let d: Decision;
    try { d = parseDecision(text, !!w.parallel?.enabled); } catch (error) {
      f.pending = { ...pending, id: randomUUID(), stage: "queued" };
      this.host.touch(w, `계획 담당 응답의 상태 블록을 읽지 못해 한 번 다시 요청합니다: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (pending.purpose === "resubmit" || d.status === "plan") {
      if (d.status === "plan" && d.followUpReview) {
        const inbox: Inbox = { key: `follow-up-${randomUUID()}`, agentId: w.plan!.id, text, failed: null, compacted: false,
          canceled: false, reviewerViolation: "", resumed: false, answers: true };
        // The planner answered with a changed plan: it is the next version of this generation.
        f.stage = f.stage === "replace" ? "revising" : f.stage;
        await this.hold(w, d, inbox, true);
        return;
      }
      if (pending.purpose === "resubmit") {
        f.pending = { ...pending, id: randomUUID(), stage: "queued" };
        this.host.touch(w, "재제출에는 followUpReview가 필요합니다. 다시 요청합니다.");
        return;
      }
      w.status = "needs_input"; w.asker = "plan";
      f.error = "후속 계획 검토 중에는 followUpReview 없는 plan을 전달할 수 없습니다.";
      this.host.touch(w, f.error);
      return;
    }
    if (pending.purpose === "record" && d.status === "note") {
      f.stage = "passed"; f.step = 3; f.error = "";
      this.proceed(w, `후속 계획 검증 통과를 기록했습니다 (${f.round}회)`);
      await this.enactIfReady(w, f);
      return;
    }
    if (pending.purpose === "revise") {
      // A rebuttal without a new plan waits for the planner; at the limit the user decides.
      if (f.round >= f.maxRounds) this.wait(w, f, "limit", `검증 횟수 ${f.maxRounds}회를 다 썼습니다.`, "검증 1회 더 또는 취소를 선택하세요.");
      else this.host.touch(w, "계획 담당이 새 계획 없이 응답했습니다. 보완한 계획을 제출하면 이어서 검토합니다.");
      return;
    }
    f.error = "예상하지 못한 계획 담당 응답입니다.";
    this.host.touch(w, f.error);
  }

  /** The one transition from a recorded pass to the executor: scope is judged here and nowhere else. */
  private async enactIfReady(w: Workflow, f: FollowUp) {
    const version = f.version;
    if (!version || f.stage !== "passed" || f.enacted) return;
    const drift = await this.changed(version);
    if (drift) { await this.replaced(w, f, drift); return; }
    const d = this.decisionOf(version);
    if (!f.scopeApproved) {
      const reasons = await this.host.scopeProblems(w, d);
      if (version.planScope !== "within") reasons.push("계획 담당이 위임 범위 밖이라고 선언했습니다.");
      if (f.verdict?.scope !== "within") reasons.push(f.verdict?.scope === "outside" ? "검토자가 위임 범위 밖이라고 판정했습니다." : "검토자가 위임 범위를 판정하지 않았습니다.");
      if (reasons.length) {
        f.resumeStage = "passed";
        this.wait(w, f, "scope", `사용자가 승인한 위임 범위 밖입니다: ${reasons.join(" / ")}`, "이 변경을 승인하거나 거절하세요.");
        return;
      }
    }
    if (!(await this.host.ready(w, d))) return;
    f.enacted = true; f.stage = "delivered"; f.step = 4;
    const addendum = `\n\n검토를 통과한 후속 계획 고정 사본입니다. 아래 파일과 내용을 기준으로 구현하세요 (지문 ${version.hash}).\n계획 고정 사본: ${path.join(this.host.vault(), version.folder, "plan.md")}\n` +
      documentSection(this.host.vault(), version, await this.copies(version));
    const delivered = { ...d, next: d.next + addendum } as Decision;
    this.proceed(w, `후속 계획이 통과해 구현 담당에게 전달합니다 (${f.round}회)`);
    await this.host.enact(w, delivered, this.inboxOf(version), version.instruction);
  }

  /** Tick: deliver what is due, collect answers that never arrived as events, and enact a held pass. */
  async step(w: Workflow): Promise<void> {
    const f = this.active(w);
    if (!f || w.status === "paused") return;
    if (f.pending && f.pending.stage !== "sent") { await this.deliver(w, f); return; }
    if (f.pending?.stage === "sent") {
      const member = f.pending.role === "reviewer" ? w.reviewer : w.plan;
      if (!member) return;
      if (f.pending.role === "plan" && w.pending?.role === "plan" && w.pending.stage !== "queued") return;
      const snapshot = await this.host.port().inspect(member.id);
      if (!snapshot || snapshot.archived || snapshot.status === "running" || snapshot.status === "initializing" || snapshot.permission || snapshot.activeTurn) return;
      const history = await this.host.port().history(member.id, f.pending.id);
      if (!this.host.deliveryReceipt(f.pending, history) || (!history.text && history.failed === null) || w.processed.includes(history.key)) return;
      const violation = history.evidence?.changed || history.evidence?.pushes.length ? "검증 턴에서 파일 변경 또는 푸시가 관측됐습니다." : "";
      await this.ended(w, member.id, history.key, history.text, history.failed, [f.pending.id], violation);
      return;
    }
    if (f.stage === "passed" && !f.enacted) {
      await this.enactIfReady(w, f);
      await this.host.save();
    }
  }

  /** User decisions that the generation waits for; each returns whether it changed anything. */
  async act(w: Workflow, action: "approve" | "reject" | "retry" | "extra" | "cancel"): Promise<{ ok: boolean; detail: string }> {
    const f = w.followUp;
    if (!f || !FOLLOW_UP_ACTIVE.includes(f.stage) && f.stage !== "stopped") return { ok: false, detail: "진행 중인 후속 검토가 없습니다." };
    if (action === "cancel") {
      const waiting = ["scope", "limit", "blocked"].includes(f.stage);
      f.stage = "canceled"; f.pending = null; f.queued = null; f.reason = "사용자가 후속 검토를 취소했습니다."; f.action = "";
      if (waiting) { w.status = "active"; w.asker = null; }
      this.host.touch(w, f.reason);
      await this.host.save();
      return { ok: true, detail: f.reason };
    }
    if (f.stage === "stopped") return { ok: false, detail: f.reason };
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
    // retry
    if (!["blocked", "replace", "revising", "saved", "reviewing"].includes(f.stage)) return { ok: false, detail: "재시도할 수 없는 단계입니다." };
    if (f.version && (f.stage === "blocked" || !f.pending)) await this.queueReview(w, f, f.version);
    else if (f.pending) { f.pending = { ...f.pending, id: randomUUID(), stage: "queued" }; this.proceed(w, "후속 검토 전달을 다시 시도합니다."); }
    await this.host.save();
    return { ok: true, detail: w.detail };
  }
}
