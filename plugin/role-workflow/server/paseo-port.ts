import { currentDelegationAvailable, delegatedWritersSettled, observeDelegatedChildren } from "./delegated-children";
import { resolveModelFromCatalog } from "./model-resolution";
import { federationAvailability } from "./federation";
import { contextUsage, contextRatio } from "../shared/compression";
import { timelineSelections, timelineMode, timelineBrainstorm } from "./executor-selection";
import { asyncGeneralAnswers } from "./general-agent";
import { lstat, realpath, readFile } from "node:fs/promises";
import { paseoHome } from "./paths";
import path from "node:path";
import { usageAvailable } from "./quota";
import { createHash } from "node:crypto";
import type { PaseoApi, PaseoAgentConfig, PaseoAgent } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { decorateTitle } from "./protocol";
import type { DeliveryQuery, DeliveryRead, WorkflowPort, History } from "./engine";
import type { ArchiveInspection, ArchiveConversation } from "./archive";
import { turnEvidence } from "./push-evidence";
import { appendTimelineCard, createWaitCardPresence, pickerCardPresence, readTimelinePage, subscribeAgentEvents, type TimelinePage, type OperationalApi } from "./timeline-cards";
import { createProjectTitleSync } from "./project-titles";
import { withBudget } from "./call-budget";

const ASYNC_ANSWER_PREFIX = "Answers to your questions:\n\n";

function isAsyncAnswerCandidate(item: AgentTimelineItem): boolean {
  return item.type === "user_message" && item.text.startsWith(ASYNC_ANSWER_PREFIX);
}

/** Only a completed question's exact provider-generated answer can extend evidence. */
function evidenceBoundary(
  items: readonly AgentTimelineItem[],
  turnIds?: readonly (string | undefined)[],
): number {
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  let boundary = -1;
  let lastUser = -1;
  for (const [index, item] of items.entries()) {
    if (
      item.type === "tool_call" &&
      item.name === "request_user_input_async" &&
      item.status === "completed" &&
      item.error === null &&
      item.callId &&
      item.detail.type === "plain_text" &&
      item.detail.text
    ) {
      // A question can identify only one matching answer, even if its call is repeated.
      if (seen.has(item.callId)) pending.delete(item.callId);
      else pending.set(item.callId, ASYNC_ANSWER_PREFIX + item.detail.text);
      seen.add(item.callId);
    }
    if (item.type !== "user_message") continue;
    lastUser = index;
    const matches = [...pending].filter(([, answer]) => answer === item.text);
    const sameTurn =
      new Set(turnIds?.slice(boundary, index + 1).filter((id) => id !== undefined)).size <= 1;
    if (boundary >= 0 && matches.length === 1 && sameTurn) {
      pending.delete(matches[0][0]);
      continue;
    }
    // Ordinary steering remains a new boundary, even within the same provider turn.
    // Earlier questions cannot carry old push evidence across that request.
    boundary = index;
    pending.clear();
  }
  // A response that starts a new provider turn cannot inherit the question's earlier push.
  if (
    boundary < lastUser &&
    new Set(turnIds?.slice(boundary).filter((id) => id !== undefined)).size > 1
  )
    return lastUser;
  return boundary;
}

export function readTurn(
  items: readonly AgentTimelineItem[],
  cwd?: string,
  turnIds?: readonly (string | undefined)[],
): History & { goal: string; request: string; maintenance: boolean } {
  const lastUser = items.findLastIndex((item) => item.type === "user_message");
  const turn = items.slice(lastUser + 1);
  const user = items[lastUser];
  const messages = turn
    .filter((item) => item.type === "assistant_message")
    .map((item) => item.text);
  // Timeline entries are separate messages. Joining without a boundary swallows a
  // standalone status/target line next to the following commentary or final answer.
  const text = messages.join("\n");
  const messageIds = items.flatMap((item) =>
    item.type === "user_message"
      ? [item.clientMessageId, item.messageId].filter((id): id is string => !!id)
      : [],
  );
  // Which provider turn each message opened or steered, so a delivery can be tied to the turn
  // that ended even after the user's own messages were folded into it.
  const messageTurns: Record<string, string> = {};
  items.forEach((item, index) => {
    const turnId = turnIds?.[index];
    if (item.type !== "user_message" || !turnId) return;
    for (const id of [item.clientMessageId, item.messageId]) if (id) messageTurns[id] = turnId;
  });
  // Some SDK failure messages have no turn metadata. The current request still
  // identifies its turn; never borrow a turn ID from an earlier user request.
  const turnId = turnIds?.slice(Math.max(0, lastUser)).findLast(id => !!id);
  const identity =
    user?.type === "user_message" ? (user.clientMessageId ?? user.messageId ?? user.text) : "";
  const first = items.find((item) => item.type === "user_message");
  return {
    text,
    generalAnswers: asyncGeneralAnswers(items),
    ...(timelineSelections(items).length ? { selectionAnswers: timelineSelections(items) } : {}),
    brainstormAnswer: timelineBrainstorm(items),
    ...(timelineMode(items, false) ? { modeAnswer: timelineMode(items, false)! } : {}),
    ...(timelineMode(items) ? { normalizedModeAnswer: timelineMode(items)! } : {}),
    // Keep persisted text/key/request semantics; only the tool evidence spans an async answer.
    evidence: turnEvidence(items.slice(evidenceBoundary(items, turnIds) + 1), cwd),
    compacted: turn.some((item) => item.type === "compaction" && item.status === "completed"),
    maintenance:
      user?.type === "user_message" &&
      (/^\/compact(?:\s|$)/.test(user.text.trim()) ||
        user.clientMessageId?.startsWith("role-workflow-compact:") === true),
    ...(user?.type === "user_message" && (user.clientMessageId ?? user.messageId)
      ? { maintenanceId: user.clientMessageId ?? user.messageId } : {}),
    messageIds,
    messageTurns,
    ...(turnId ? { turnId } : {}),
    key: createHash("sha256")
      // Preserve persisted turn identities across the message-boundary fix.
      .update(identity + "\n" + messages.join(""))
      .digest("hex"),
    // Only errors after this request belong to this response. A success body containing
    // an error phrase is not a failed outcome, nor is a tool's own error.
    failed: turn.findLast((item) => item.type === "error")?.message ?? null,
    goal: first?.type === "user_message" ? first.text : "",
    request: user?.type === "user_message" ? user.text : "",
  };
}

/** Lifecycle events omit entry metadata; use the matching history snapshot for async answers. */
export async function readCompletedTurn(
  items: readonly AgentTimelineItem[],
  cwd: string | undefined,
  history: () => Promise<History>,
  failedTurnId?: string | null,
): Promise<ReturnType<typeof readTurn>> {
  // Paseo 0.13.0 ends turns with an empty timeline. Read the finished turn from history,
  // or every later turn would share the empty turn's key and be dropped as already seen.
  if (!items.length) {
    const saved: History & Partial<ReturnType<typeof readTurn>> = await history();
    // Failed hooks have no timeline on current SDKs. Never attach an event's error to
    // an older successful response just because it is the last visible history entry.
    if (failedTurnId !== undefined && (!failedTurnId || saved.turnId !== failedTurnId))
      throw new Error("실패 이벤트와 응답 이력의 턴 연결을 확인하지 못했습니다.");
    return {
      ...saved,
      evidence: saved.evidence ?? { report: saved.text, changed: false, pushes: [] },
      compacted: saved.compacted ?? false,
      request: saved.request ?? "",
      goal: saved.goal ?? "",
      generalAnswers: saved.generalAnswers ?? {},
      maintenance: saved.maintenance ?? false,
    };
  }
  const turn = readTurn(items, cwd);
  const lastUser = items.findLastIndex((item) => item.type === "user_message");
  if (lastUser < 0 || !isAsyncAnswerCandidate(items[lastUser])) return turn;
  // A stale/failed history query must not fall back to borrowing earlier push evidence.
  turn.evidence = turnEvidence(items.slice(lastUser + 1), cwd);
  try {
    const saved = await history();
    if (saved.key === turn.key && saved.text === turn.text && saved.evidence)
      turn.evidence = saved.evidence;
  } catch {
    // The current event still provides its own unambiguous post-message evidence.
  }
  return turn;
}

const TAB_NAMES: Record<string, string> = { claude: "Claude", codex: "GPT" };
const HISTORY_PAGE = 200;
const HISTORY_PAGES = 25;
// The host keeps interleaved parallel tool calls on one page, so a page may hold more entries than were asked for.
// Cursor, window and sequence checks prove continuity; this only bounds how far a page may run over.
const HISTORY_PAGE_OVERFLOW = HISTORY_PAGE;
const DELIVERY_HISTORY_BUDGET_MS = 5000;

type HistoricalPage = TimelinePage & {
  agent: NonNullable<TimelinePage["agent"]>;
  startCursor: NonNullable<TimelinePage["startCursor"]>;
  endCursor: NonNullable<TimelinePage["endCursor"]>;
};

function historicalCheck(condition: unknown): asserts condition {
  if (!condition) throw new Error("지정한 과거 푸시의 연속된 기록을 확인할 수 없습니다.");
}

function checkHistoricalPage(page: TimelinePage, agentId: string): asserts page is HistoricalPage {
  historicalCheck(
    !page.error &&
      !page.reset &&
      !page.staleCursor &&
      !page.gap &&
      page.epoch.trim() &&
      page.projection === "projected" &&
      page.agentId === agentId &&
      page.agent?.id === agentId &&
      page.agent.cwd &&
      path.isAbsolute(page.agent.cwd) &&
      page.entries.length > 0 &&
      page.startCursor?.epoch === page.epoch &&
      page.endCursor?.epoch === page.epoch,
  );
}

function checkHistoricalWindow(
  page: HistoricalPage,
  newest: HistoricalPage | undefined,
  before: TimelinePage["startCursor"],
): void {
  if (newest) {
    // A before-page legitimately has newer entries: they are the pages already read.
    // A fixed canonical window and adjacent cursor bounds exclude skipped/replaced pages.
    historicalCheck(
      before &&
        page.direction === "before" &&
        page.hasNewer &&
        page.epoch === newest.epoch &&
        page.agent.cwd === newest.agent.cwd &&
        page.window.minSeq === newest.window.minSeq &&
        page.window.maxSeq === newest.window.maxSeq &&
        page.window.nextSeq === newest.window.nextSeq &&
        page.endCursor.seq === before.seq - 1,
    );
  } else {
    historicalCheck(
      page.direction === "tail" && !page.hasNewer && page.endCursor.seq === page.window.maxSeq,
    );
  }
}

function checkHistoricalEntries(
  page: HistoricalPage,
  newest: HistoricalPage,
  requireTurnIds = true,
): void {
  historicalCheck(
    page.startCursor.seq === page.entries[0].seqStart && page.startCursor.seq <= page.endCursor.seq,
  );
  let previous = page.startCursor.seq - 1;
  for (const entry of page.entries) {
    historicalCheck(
      (!requireTurnIds || entry.turnId?.trim()) &&
        entry.provider === newest.entries[0].provider &&
        Number.isSafeInteger(entry.seqStart) &&
        Number.isSafeInteger(entry.seqEnd) &&
        entry.seqStart > previous &&
        entry.seqStart <= page.endCursor.seq &&
        entry.seqEnd >= entry.seqStart &&
        entry.seqEnd <= page.window.maxSeq,
    );
    previous = entry.seqStart;
  }
}

type DeliveryEntry = TimelinePage["entries"][number];
type DeliveryReceipt = { entry: DeliveryEntry; id: string };

function isExplicitDeliveryReceipt(item: AgentTimelineItem, deliveryId: string): boolean {
  return item.type === "user_message" &&
    (item.clientMessageId === deliveryId || item.messageId === deliveryId);
}

function findDeliveryReceipt(entry: DeliveryEntry, query: DeliveryQuery): string | undefined {
  const item = entry.item;
  if (item.type !== "user_message") return;
  if (isExplicitDeliveryReceipt(item, query.deliveryId)) return query.deliveryId;
  // Rehydration can replace the original client ID. The hash covers the complete
  // delivered bytes, including the original delivery ID recorded by the engine.
  const receiptId = item.clientMessageId || item.messageId;
  if (receiptId && query.deliveryHash &&
    createHash("sha256").update(item.text).digest("hex") === query.deliveryHash)
    return receiptId;
}

function deliveryOutcome(
  group: DeliveryEntry[],
  turnId: string,
  ended: DeliveryQuery["ended"],
): NonNullable<DeliveryQuery["ended"]>["outcome"] | undefined {
  if (ended?.turnId === turnId) return ended.outcome;
  // Paseo 0.18.2 exposes an optional turnMetrics footer on the projected row.
  // The installed host sends an array of nonempty label/value pairs after
  // completion. SDK 0.15 omits the field from its type.
  const lastRequest = group.findLastIndex(({ item }) => item.type === "user_message");
  const final = group.slice(lastRequest + 1).findLast(({ item }) => item.type === "assistant_message");
  if (
    final?.item.type === "assistant_message" &&
    final.item.text.trim() &&
    "turnMetrics" in final &&
    Array.isArray(final.turnMetrics) &&
    final.turnMetrics.length > 0 &&
    final.turnMetrics.every((metric) =>
      typeof metric?.label === "string" && metric.label.trim() &&
      typeof metric.value === "string" && metric.value.trim(),
    )
  ) return "completed";
}

function deliveryGroupEnd(
  entries: DeliveryEntry[],
  source: number,
  turnId: string,
  allowUnboundEnd: boolean,
): number | undefined {
  if (entries.slice(0, source).some((entry) => entry.turnId === turnId)) return;
  let end = source + 1;
  while (end < entries.length && entries[end].turnId === turnId) end++;
  // A missing turn ID at the first boundary might be an omitted row in the result,
  // while discontinuous reuse can make a later turn look like part of the delivery.
  if ((!allowUnboundEnd && end < entries.length && !entries[end].turnId?.trim()) ||
      entries.slice(end).some((entry) => entry.turnId === turnId)) return;
  return end;
}

type DeliveryTurn = { turnId: string; start: number; end: number };

/** A turn's own final reply carries the workflow status block. */
function endsWithStatusBlock(entries: DeliveryEntry[], { start, end }: DeliveryTurn): boolean {
  const final = entries.slice(start, end).findLast(({ item }) => item.type === "assistant_message");
  return final?.item.type === "assistant_message" && final.item.text.includes("<paseo-workflow>");
}

/**
 * The receiving turn and the numbered turns the product then started on its own (no user message),
 * up to the first turn holding a user message, an entry without a turn ID, or the end of history.
 */
function deliverySpan(
  entries: DeliveryEntry[],
  receipt: DeliveryTurn,
): DeliveryTurn[] | undefined {
  const span = [receipt];
  let start = receipt.end;
  while (start < entries.length) {
    const turnId = entries[start].turnId;
    if (!turnId?.trim()) break;
    let end = start + 1;
    while (end < entries.length && entries[end].turnId === turnId) end++;
    if (entries.slice(start, end).some(({ item }) => item.type === "user_message")) break;
    // A reused number cannot tell which rows belong to this delivery.
    if (deliveryGroupEnd(entries, start, turnId, true) === undefined) return;
    span.push({ turnId, start, end });
    start = end;
  }
  return span;
}

function readDeliveryGroup(
  entries: DeliveryEntry[],
  source: number,
  receiptId: string,
  page: HistoricalPage,
  query: DeliveryQuery,
): DeliveryRead {
  const turnId = entries[source].turnId;
  if (!turnId?.trim())
    return { kind: "waiting", reason: query.ended ? "turn-ambiguous" : "completion-unproven" };
  // A failed/canceled hook can identify the outcome without borrowing unbound
  // display text (Paseo's failure display row itself can have no turn ID).
  const unsuccessfulHook = query.ended?.turnId === turnId && query.ended.outcome !== "completed";
  const receiptEnd = deliveryGroupEnd(entries, source, turnId, unsuccessfulHook);
  if (receiptEnd === undefined) return { kind: "waiting", reason: "turn-ambiguous" };
  const span = deliverySpan(entries, { turnId, start: source, end: receiptEnd });
  if (!span) return { kind: "waiting", reason: "turn-ambiguous" };
  const spanEnd = span.at(-1)!.end;
  const active = page.agent.activeTurn?.turnId;
  // A running turn with no rows yet can only continue this delivery when nothing follows the span.
  if (active && (span.some((turn) => turn.turnId === active) ||
      (spanEnd === entries.length && !entries.some((entry) => entry.turnId === active))))
    return { kind: "waiting", reason: "running" };
  if (query.ended && !span.some((turn) => turn.turnId === query.ended!.turnId))
    return { kind: "waiting", reason: "turn-ambiguous" };
  // The newest turn whose final reply holds a status block owns the result; never an earlier block.
  const result = span.findLast((turn) => endsWithStatusBlock(entries, turn)) ?? span[0];
  // As for the receiving turn, a row without a turn ID right after the result may belong to it.
  if (result !== span[0] && result.end < entries.length && !entries[result.end].turnId?.trim())
    return { kind: "waiting", reason: "turn-ambiguous" };
  const group = entries.slice(source, result.end);
  // Only a completed hook proves a later turn; failures and cancellations bind the receiving turn alone.
  if (result !== span[0] && query.ended?.turnId === result.turnId && query.ended.outcome !== "completed")
    return { kind: "waiting", reason: "completion-unproven" };
  const ended = result === span[0] || query.ended?.outcome === "completed" ? query.ended : undefined;
  const outcome = deliveryOutcome(entries.slice(result.start, result.end), result.turnId, ended);
  if (!outcome) return { kind: "waiting", reason: "completion-unproven" };
  if (outcome === "completed" && !turnItemsComplete(group))
    return { kind: "waiting", reason: "history-incomplete" };
  const history = readTurn(
    group.map((entry) => entry.item),
    page.agent.cwd,
    group.map((entry) => entry.turnId),
  );
  if (outcome === "completed" && !history.text.trim())
    return { kind: "waiting", reason: "history-incomplete" };
  return { kind: "settled", receiptId, turnId: result.turnId, outcome, history };
}

function deliveryPageCovered(page: HistoricalPage): boolean {
  if (page.startCursor.seq < page.window.minSeq ||
      page.hasOlder !== (page.startCursor.seq > page.window.minSeq)) return false;
  let covered = page.startCursor.seq - 1;
  for (const { seqStart, seqEnd } of page.entries) {
    if (seqStart > covered + 1) return false;
    covered = Math.max(covered, seqEnd);
  }
  return covered >= page.endCursor.seq;
}

function observedDuplicateTurns(
  entries: DeliveryEntry[],
  receipts: DeliveryReceipt[],
  newest: HistoricalPage,
  hasOlder: boolean,
  query: DeliveryQuery,
): readonly [string, string] | undefined {
  // Projected rows may span several sequence positions within a turn.
  // A row spanning across a candidate's boundary leaves that turn unproven.
  const earlierEnds: number[] = [];
  let latestEnd = -Infinity;
  for (const { seqEnd } of entries) {
    earlierEnds.push(latestEnd);
    latestEnd = Math.max(latestEnd, seqEnd);
  }
  const verified = new Map<string, string>();
  let latestPair: readonly [string, string] | undefined;
  for (const { entry } of receipts) {
    const { item, turnId } = entry;
    if (item.type !== "user_message" || !isExplicitDeliveryReceipt(item, query.deliveryId) ||
        !turnId?.trim() || newest.agent.activeTurn?.turnId === turnId) continue;
    const source = entries.indexOf(entry);
    if (source === 0 ? hasOlder : !entries[source - 1]?.turnId?.trim()) continue;
    if (earlierEnds[source] >= entry.seqStart) continue;
    const end = deliveryGroupEnd(entries, source, turnId, false);
    if (end === undefined) continue;
    const following = entries[end];
    if (following && earlierEnds[end] >= following.seqStart) continue;
    const group = entries.slice(source, end);
    // A different user request in the same turn can own its terminal response.
    if (group.some(({ item: request }) => request.type === "user_message" &&
        (!isExplicitDeliveryReceipt(request, query.deliveryId) || request.text !== item.text))) continue;
    if (query.deliveryHash && createHash("sha256").update(item.text).digest("hex") !== query.deliveryHash)
      continue;
    const outcome = deliveryOutcome(group, turnId, query.ended);
    if (!outcome || (outcome === "completed" && !turnItemsComplete(group))) continue;
    const previous = verified.get(item.text);
    // Receipts are in timeline order. Each match supersedes an older pair.
    if (previous && previous !== turnId) latestPair = [turnId, previous];
    verified.set(item.text, turnId);
  }
  return latestPair;
}

async function readDeliveryTurn(api: OperationalApi, query: DeliveryQuery): Promise<DeliveryRead> {
  const deadline = Date.now() + DELIVERY_HISTORY_BUDGET_MS;
  const entries: DeliveryEntry[] = [];
  const receipts: DeliveryReceipt[] = [];
  const ambiguous = { kind: "waiting", reason: "turn-ambiguous" } as const;
  let covered = true;
  let newest: HistoricalPage | undefined;
  let before: TimelinePage["startCursor"] = null;
  for (let count = 0; count < HISTORY_PAGES; count++) {
    let page: TimelinePage;
    try {
      page = await withBudget("전달 이력", Math.max(1, deadline - Date.now()),
        readTimelinePage(api, query.agentId, before
          ? { direction: "before", cursor: before, limit: HISTORY_PAGE }
          : { limit: HISTORY_PAGE },
        ));
    } catch {
      return receipts.length > 1 ? ambiguous : { kind: "waiting", reason: "read-failed" };
    }
    if (page.error) return receipts.length > 1 ? ambiguous : { kind: "waiting", reason: "read-failed" };
    if (
      !newest && !page.reset && !page.staleCursor && !page.gap &&
      page.direction === "tail" && page.projection === "projected" && page.epoch.trim() &&
      page.agentId === query.agentId && page.agent?.id === query.agentId &&
      !page.entries.length && !page.hasOlder && !page.hasNewer &&
      !page.startCursor && !page.endCursor
    ) return { kind: "waiting", reason: "receipt-missing" };
    try {
      checkHistoricalPage(page, query.agentId);
      checkHistoricalWindow(page, newest, before);
      newest ??= page;
      checkHistoricalEntries(page, newest, false);
      historicalCheck(page.entries.length <= HISTORY_PAGE + HISTORY_PAGE_OVERFLOW);
    } catch {
      return receipts.length > 1 ? ambiguous : { kind: "waiting", reason: "history-incomplete" };
    }
    // Cards are outside any model turn and cannot establish or interrupt its boundary.
    const preceding = page.entries.filter(({ item }) => item.type !== "plugin");
    const matches = [];
    for (const entry of preceding) {
      const id = findDeliveryReceipt(entry, query);
      if (id) matches.push({ entry, id });
    }
    entries.unshift(...preceding);
    receipts.unshift(...matches);
    covered &&= deliveryPageCovered(page);
    const receipt = receipts[0];
    const source = receipt ? entries.indexOf(receipt.entry) : -1;
    if (receipts.length > 1) {
      if (!covered || Date.now() >= deadline) return ambiguous;
      const duplicateTurns = observedDuplicateTurns(entries, receipts, newest, page.hasOlder, query);
      if (duplicateTurns && Date.now() < deadline) return { ...ambiguous, duplicateTurns };
      // An explicit receipt at the page edge could be the start of its turn.
      // Read its preceding boundary only when it can distinguish two executions.
      const first = receipt.entry;
      if (!page.hasOlder || source !== 0 || !first.turnId?.trim() ||
          !isExplicitDeliveryReceipt(first.item, query.deliveryId) ||
          !receipts.some(({ entry }) => entry.turnId?.trim() && entry.turnId !== first.turnId &&
            isExplicitDeliveryReceipt(entry.item, query.deliveryId))) return ambiguous;
    } else if (receipt && (source > 0 || !page.hasOlder)) {
      return readDeliveryGroup(entries, source, receipt.id, newest, query);
    }
    if (!page.hasOlder)
      return { kind: "waiting", reason: "receipt-missing" };
    before = page.startCursor;
    if (Date.now() >= deadline) return receipts.length > 1 ? ambiguous : { kind: "waiting", reason: "read-failed" };
  }
  return receipts.length > 1 ? ambiguous : { kind: "waiting", reason: "history-incomplete" };
}

/** An explicit source request only: later turns must contain complete text-only replies. */
async function readHistoricalPush(
  api: OperationalApi,
  agentId: string,
  messageId: string,
): Promise<{ turn: History; later: History[] }> {
  historicalCheck(messageId.trim());
  const pages: TimelinePage["entries"][] = [];
  let newest: HistoricalPage | undefined;
  let before: TimelinePage["startCursor"] = null;
  let source = -1;
  let bounded = false;
  for (let count = 0; count < HISTORY_PAGES; count++) {
    const page = await readTimelinePage(api, agentId,
      before
        ? { direction: "before", cursor: before, limit: HISTORY_PAGE }
        : { limit: HISTORY_PAGE },
    );
    checkHistoricalPage(page, agentId);
    checkHistoricalWindow(page, newest, before);
    newest ??= page;
    checkHistoricalEntries(page, newest);
    pages.unshift(page.entries);
    const entries = pages.flat();
    historicalCheck(entries.length <= HISTORY_PAGE * HISTORY_PAGES);
    const matches = entries.flatMap((entry, index) =>
      entry.item.type === "user_message" &&
      (entry.item.messageId === messageId || entry.item.clientMessageId === messageId)
        ? [index]
        : [],
    );
    historicalCheck(matches.length <= 1);
    source = matches[0] ?? -1;
    if (source > 0) {
      historicalCheck(entries[source - 1].turnId !== entries[source].turnId);
      bounded = true;
      break;
    }
    if (!page.hasOlder) {
      bounded = source === 0;
      break;
    }
    before = page.startCursor;
  }
  historicalCheck(newest?.agent && bounded && source >= 0);
  return historicalTurns(pages.flat(), source, newest.agent.cwd);
}

function checkHistoricalTurnOrder(entries: TimelinePage["entries"]): void {
  const seen = new Set<string>();
  let previousTurn: string | undefined;
  for (const entry of entries) {
    // Discontinuous reuse can join unrelated runs after a provider session replacement.
    if (entry.turnId !== previousTurn) {
      historicalCheck(entry.turnId && !seen.has(entry.turnId));
      seen.add(entry.turnId);
      previousTurn = entry.turnId;
    }
  }
}

function historicalTurns(
  entries: TimelinePage["entries"],
  source: number,
  cwd: string,
): { turn: History; later: History[] } {
  checkHistoricalTurnOrder(entries);
  const groups: TimelinePage["entries"][] = [];
  for (const entry of entries.slice(source)) {
    const group = groups.at(-1);
    if (group && group[0].turnId === entry.turnId) group.push(entry);
    else groups.push([entry]);
  }
  historicalCheck(groups.length >= 2);
  const turns = groups.map((group, index) => {
    const items = group.map((entry) => entry.item);
    const turnIds = group.map((entry) => entry.turnId);
    historicalCheck(
      group[0].item.type === "user_message" && group.at(-1)?.item.type === "assistant_message",
    );
    if (index === 0) {
      // An ordinary later request in this provider turn cannot supply a different push.
      historicalCheck(evidenceBoundary(items, turnIds) === 0);
    } else {
      // One user only: readTurn must not hide earlier activity behind a later steering message.
      // Model reasoning is not activity; Claude records it before most replies.
      historicalCheck(
        group
          .slice(1)
          .every((entry) => ["assistant_message", "reasoning"].includes(entry.item.type)),
      );
    }
    return readTurn(items, cwd, turnIds);
  });
  return { turn: turns[0], later: turns.slice(1) };
}

function latestAuditTurn(
  entries: TimelinePage["entries"],
  cwd: string,
  hasOlder: boolean,
): History | null {
  const latest = entries.at(-1)!;
  historicalCheck(latest.turnId?.trim());
  historicalCheck(latest.item.type === "assistant_message" && latest.item.text.trim());
  const start = entries.findLastIndex((entry) => entry.turnId !== latest.turnId) + 1;
  const prefix = entries.slice(0, start);
  // Old provider imports can lack turn ids. They are excluded from evidence; a missing id
  // inside this turn (or reuse of this turn id) still makes its boundary ambiguous.
  historicalCheck(!prefix.some((entry) => entry.turnId === latest.turnId));
  const previousTurn = prefix.some((entry) => entry.turnId?.trim());
  // A page can start halfway through a provider turn, including at a steering user message.
  if (!previousTurn && hasOlder) return null;
  historicalCheck(start === 0 || previousTurn);
  const group = entries.slice(start);
  historicalCheck(group[0].item.type === "user_message");
  historicalCheck(turnItemsComplete(group));
  return readTurn(
    group.map((entry) => entry.item),
    cwd,
    group.map((entry) => entry.turnId),
  );
}

function turnItemsComplete(entries: TimelinePage["entries"]): boolean {
  let compactions = 0;
  for (const { item } of entries) {
    if (
      item.type === "error" ||
      (item.type === "notification" && item.level === "error") ||
      (item.type === "tool_call" && item.status === "running")
    )
      return false;
    if (item.type === "compaction") {
      if (item.status === "loading") compactions++;
      else compactions = Math.max(0, compactions - 1);
    }
  }
  return compactions === 0;
}

/** Automatic audits never search across a later provider turn, even a text-only follow-up. */
async function readPushAuditHistory(api: OperationalApi, agentId: string): Promise<History> {
  const pages: TimelinePage["entries"][] = [];
  let newest: HistoricalPage | undefined;
  let before: TimelinePage["startCursor"] = null;
  for (let count = 0; count < HISTORY_PAGES; count++) {
    const page = await readTimelinePage(api, agentId,
      before
        ? { direction: "before", cursor: before, limit: HISTORY_PAGE }
        : { limit: HISTORY_PAGE },
    );
    checkHistoricalPage(page, agentId);
    checkHistoricalWindow(page, newest, before);
    historicalCheck(
      page.agent.status === "idle" &&
        page.agent.activeTurn === null &&
        page.agent.pendingPermissions?.length === 0 &&
        !page.agent.archivedAt,
    );
    newest ??= page;
    checkHistoricalEntries(page, newest, false);
    pages.unshift(page.entries);
    const entries = pages.flat();
    historicalCheck(entries.length <= HISTORY_PAGE * HISTORY_PAGES);
    const turn = latestAuditTurn(entries, newest.agent.cwd, page.hasOlder);
    if (turn)
      return {
        ...turn,
        auditRevision: JSON.stringify([
          newest.epoch,
          newest.window.maxSeq,
          newest.window.nextSeq,
          entries.at(-1)!.turnId,
        ]),
      };
    before = page.startCursor;
  }
  throw new Error("최신 푸시 응답의 시작 경계를 확인할 수 없습니다.");
}

async function readProjectName(api: OperationalApi, projectId: string, cwd = ""): Promise<string> {
  try {
    const project = (await api.projects.list()).projects.find((row) => row.projectId === projectId);
    const name = project?.projectCustomName?.trim() || project?.projectDisplayName.trim();
    if (name) return name;
  } catch {
    // Titles can still be updated while the project directory is unavailable.
  }
  return path.basename(cwd) || "프로젝트";
}

export function createPort(
  getApi: () => OperationalApi,
): WorkflowPort {
  const usageRecoveryEnabled = false;
  let usageCheckedAt = -Infinity;
  let usage: ReturnType<PaseoApi["providers"]["listUsage"]> | undefined;
  // Process memory only: where an unsettled check continues, and which wait cards are known to be in their timeline.
  const waitCards = createWaitCardPresence();
  return {
    currentDelegationAvailable: (id, pick) => currentDelegationAvailable(getApi(), id, pick),
    delegatedWritersSettled: query => delegatedWritersSettled(getApi(), query),
    observeDelegatedChildren: query => observeDelegatedChildren(getApi(), query),
    syncProjectTitles: createProjectTitleSync(getApi),
    federationAvailability: (cwd) => federationAvailability(getApi(), cwd),
    async authFingerprint(provider) {
      return authFingerprint(provider);
    },
    async quotaAccount(provider) {
      return quotaAccount(provider);
    },
    async quotaAvailable(provider) {
      // Disable usage recovery until quota decisions identify the executing account.
      if (!usageRecoveryEnabled) return null;
      try {
        if (!usage || Date.now() - usageCheckedAt >= 60_000) {
          usageCheckedAt = Date.now();
          usage = limitedUsage(getApi());
        }
        const result = await usage;
        const age = Date.now() - Date.parse(result.fetchedAt);
        if (!Number.isFinite(age) || age < -60_000 || age > 120_000) return null;
        const found = result.providers.find((entry) => entry.providerId === provider);
        return found ? usageAvailable(found) : null;
      } catch {
        return null;
      }
    },
    async archiveInspection(workspaceIds) {
      return readArchiveInspection(getApi(), workspaceIds);
    },
    async workspaceName(workspaceId) {
      return (await getApi().workspaces.ref(workspaceId).refresh())?.name ?? null;
    },
    async projectName(projectId, cwd) {
      return readProjectName(getApi(), projectId, cwd);
    },
    async rename(workspaceId, title) {
      await getApi().workspaces.ref(workspaceId).setTitle(title);
    },
    async reviewerModes(provider, cwd) {
      const api = getApi();
      let enabled: Record<string, { enabled?: boolean }> = {};
      try { enabled = JSON.parse(await readFile(path.join(paseoHome(), "config.json"), "utf8"))?.agents?.providers ?? {}; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const [available, catalog] = await Promise.all([
        withBudget("검증 제품", 5000, api.providers.listAvailable()),
        withBudget("검증 권한 모드", 5000, api.providers.listModes(provider, { cwd })),
      ]);
      if (available.error || catalog.error) throw new Error("검증 카탈로그를 읽을 수 없습니다.");
      return { enabled: enabled[provider]?.enabled !== false && available.providers.some(row => row.provider === provider && row.available),
        modes: (catalog.modes ?? []).map(row => row.id) };
    },
    async models(provider, cwd) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          getApi().providers.listModels(provider, { cwd }),
          new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("모델 카탈로그 조회 시간 초과")), 5000); }),
        ]);
        if (result.error) throw new Error(result.error);
        return result.models ?? [];
      } finally { clearTimeout(timeout); }
    },
    async inspect(id) {
      const api = getApi();
      const snapshot = await api.agents.ref(id).refresh();
      if (!snapshot?.agent.workspaceId) return null;
      const agent = snapshot.agent;
      const workspace = await api.workspaces.ref(agent.workspaceId!).refresh();
      if (!workspace && !agent.archivedAt) return null;
      const currentContext = contextUsage(agent.lastUsage);
      return {
        id: agent.id,
        workspaceId: agent.workspaceId!,
        projectId: workspace?.projectId ?? "",
        cwd: agent.cwd,
        title: agent.title || workspace?.name || "작업",
        status: agent.status,
        activeTurn: observedActiveTurn(agent),
        archived: !!agent.archivedAt,
        archivedAt: agent.archivedAt ?? null,
        permission: agent.pendingPermissions.length > 0,
        questions: agent.pendingPermissions.filter(q => q.kind === "question").map(q => ({ id: q.id, input: q.input })),
        contextUsage: currentContext,
        usage: contextRatio(currentContext),
        config: {
          provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider,
          thinkingOptionId: agent.thinkingOptionId ?? undefined,
          modeId: agent.currentModeId ?? undefined,
        },
      };
    },
    async create(w, role, member, marker = false) {
      const api = getApi();
      const base = member.config.provider.split("/")[0];
      const model = await resolveModel(api, w.cwd, member.config);
      await validateMode(api, base, w.cwd, member.config);
      member.config = { ...member.config, provider: `${base}/${model}` };
      if (role === "reviewer" && base === "codex") {
        // Provider-native, per-conversation options: never edit the owner's CLI config.
        member.config.options = { ...member.config.options, sandbox_mode: "read-only", approval_policy: "never" };
      }
      // Count code points, so an emoji at the limit is not split into a lone surrogate.
      const title = Array.from(
        decorateTitle(base, role, w.title, marker, {
          projectName: await readProjectName(api, w.projectId, w.cwd),
          number: w.number,
          progress: w.progress,
          generation: member.generation,
        }),
      )
        .slice(0, 120)
        .join("");
      // The executor opens as a tab beside its planner, so the pair is one row in every
      // client's sidebar, unless it works in its own worktree workspace.
      // A workspace of its own is only for a conversation without one.
      const isolated =
        role === "execute" && w.isolation === "worktree" && !w.worktree?.tab ? (w.worktree?.workspaceId ?? null) : null;
      const beside = w.worktree?.tab && role === "execute" ? w.worktree.workspaceId : (role === "execute" || role === "reviewer") && !isolated ? (w.plan?.workspaceId ?? null) : null;
      const workspace = isolated
        ? api.workspaces.ref(isolated)
        : beside
        ? api.workspaces.ref(beside)
        : await api.workspaces.create({
            idempotencyKey: `role-workflow:${w.id}:${role}:${member.generation}`,
            source: { kind: "directory", path: w.cwd, projectId: w.projectId },
            title,
          });
      const agent = await workspace.agents.create({
        agentId: member.id,
        idempotencyKey: `role-workflow-agent:${member.id}`,
        title: beside ? `${TAB_NAMES[base] ?? base} ${role === "reviewer" ? "계획 검증" : "실행"}` : title,
        config: member.config,
        // The contract is computed from the workflow on every creation and never stored in Member.env.
        env: {
          ...member.env,
          PASEO_ROLE_WORKFLOW_MANAGED: "1",
          PASEO_ROLE_WORKFLOW_ROLE: role,
          ...(Number.isInteger(w.contract) ? { PASEO_ROLE_WORKFLOW_CONTRACT: String(w.contract) } : {}),
        },
        labels: {
          "role-workflow.id": w.id,
          "role-workflow.role": role,
          "role-workflow.generation": String(member.generation),
        },
      });
      if (agent.id !== member.id) throw new Error("생성된 대화 ID가 인계 대상과 다릅니다.");
      return workspace.id;
    },
    async createWorktree(w, baseBranch, marker = false) {
      const api = getApi();
      const title = Array.from(
        decorateTitle(w.execute?.config.provider.split("/")[0] ?? "codex", "execute", w.title, marker, {
          projectName: await readProjectName(api, w.projectId, w.cwd),
          number: w.number,
          progress: w.progress,
          generation: w.execute?.generation ?? 1,
        }),
      )
        .slice(0, 120)
        .join("");
      // A cleaned placement gets a fresh workspace; retries of that generation keep its key.
      const generation = w.worktreeHistory.length ? `:${w.execute?.generation ?? 1}` : "";
      const workspace = await api.workspaces.create({
        idempotencyKey: `role-workflow:${w.id}:worktree${generation}`,
        source: {
          kind: "worktree",
          cwd: w.cwd,
          projectId: w.projectId,
          action: "branch-off",
          baseBranch,
          branchName: `role-workflow/${w.number}-${w.id.slice(0, 8)}${generation.replace(":", "-")}`,
        },
        title,
      });
      const snapshot = await workspace.refresh();
      const folder = snapshot?.workspaceDirectory;
      if (!folder) throw new Error("구현 worktree의 경로를 확인하지 못했습니다.");
      return { workspaceId: workspace.id, path: folder };
    },
    async createGeneral(w, transfer, mode) {
      const api = getApi();
      if (!w.plan?.workspaceId) throw new Error("일반개발 담당을 열 workspace가 없습니다.");
      const { choice } = transfer;
      const config: PaseoAgentConfig = {
        provider: `${choice.provider}/${choice.model}`,
        thinkingOptionId: choice.thinking || undefined,
        modeId: mode,
        systemPrompt: w.plan.config.systemPrompt,
      };
      await validateMode(api, choice.provider, w.cwd, config);
      const agent = await api.workspaces.ref(w.plan.workspaceId).agents.create({
        agentId: transfer.agentId,
        idempotencyKey: `role-workflow-general:${transfer.id}`,
        title: `${choice.provider === "codex" ? "Codex" : "Claude Code"} 일반개발`,
        config,
        env: { PASEO_ROLE_WORKFLOW_GENERAL_READY: "1" },
        prompt: w.goal,
        clientMessageId: `role-workflow-general-request:${transfer.id}`,
      });
      if (agent.id !== transfer.agentId)
        throw new Error("생성된 일반개발 대화 ID가 선택 대상과 다릅니다.");
    },
    async generalNotice(id, choice, message, noticeId, planner) {
      await appendTimelineCard(getApi(), id, `role-workflow-general-notice:${noticeId}`, "general-agent", { choice, message, ...(planner ? { planner } : {}) });
    },
    async executorPicker(agentId, workflowId) {
      await appendTimelineCard(getApi(), agentId, `role-workflow-executor-picker:${workflowId}`, "executor-picker", { workflowId });
    },
    async ensurePickerCard(agentId, workflowId, hold) {
      const id = `role-workflow-executor-picker:${workflowId}:${hold.id}`;
      const presence = await pickerCardPresence(getApi(), agentId, id, hold.decisionHash);
      if (presence === "unknown") return false;
      if (presence === "absent") await appendTimelineCard(getApi(), agentId, id, "executor-picker", { workflowId });
      return true;
    },
    async ensureWaitCard(agentId, card) {
      const presence = await waitCards.ensure(getApi(), agentId, card.id,
        () => appendTimelineCard(getApi(), agentId, card.id, card.kind, card.data));
      return presence !== "unknown";
    },
    async placementPicker(agentId, workflowId, blocker, generation) {
      await appendTimelineCard(getApi(), agentId, `role-workflow-placement-picker:${workflowId}${generation === undefined ? "" : `:${generation}`}`, "placement-picker", { workflowId, ...blocker });
    },
    async modePicker(agentId, workflowId, advice) {
      await appendTimelineCard(getApi(), agentId, `role-workflow-mode-picker:${workflowId}`, "mode-picker", { workflowId, ...(advice?.length ? { advice } : {}) });
    },
    async compact(id, messageId) {
      const agent = getApi().agents.ref(id);
      let finish!: (error: Error | null) => void;
      const completed = new Promise<Error | null>((resolve) => {
        finish = resolve;
      });
      const timer = setTimeout(
        () => finish(new Error("압축 완료 확인 시간이 초과되었습니다.")),
        180000,
      );
      let assistantText = "";
      const subscription = subscribeAgentEvents(getApi(), id, ({ event }) => {
        if (event.type === "error" || event.type === "turn_failed") finish(new Error(event.error));
        if (event.type === "turn_canceled") finish(new Error(event.reason));
        if (event.type !== "timeline") return;
        if (event.item.type === "compaction" && event.item.status === "completed") finish(null);
        if (event.item.type === "assistant_message") {
          assistantText += event.item.text;
          if (assistantText.includes("Failed to compact context:"))
            finish(new Error(assistantText));
        }
      });
      try {
        await subscription.ready;
        await agent.send("/compact", { messageId });
        const error = await completed;
        if (error) throw error;
      } finally {
        clearTimeout(timer);
        subscription();
      }
    },
    async send(id, prompt, messageId) {
      await getApi().agents.ref(id).send(prompt, { messageId });
    },
    async steer() {
      // Paseo 0.18.2 can replace an active turn after a provider refuses
      // send({ activeTurnBehavior: "steer" }). The SDK exposes no steer-only
      // contract for this call, so keep coordination at the checkpoint.
      return "unsupported";
    },
    async readDeliveryTurn(query) {
      return readDeliveryTurn(getApi(), query);
    },
    async historicalPush(agentId, messageId) {
      return readHistoricalPush(getApi(), agentId, messageId);
    },
    async pushAuditHistory(agentId) {
      return readPushAuditHistory(getApi(), agentId);
    },
    async history(id, through) {
      let page = await readTimelinePage(getApi(), id, { limit: HISTORY_PAGE });
      const pages = [page.entries];
      // One page holds 200 entries and a long turn has more. Walk back until the message
      // that started the turn is in view. A caller confirming a delivery names that message,
      // because a later one from the user may sit between it and the end of the turn.
      const reached = () => {
        const items = pages.flatMap((entries) => entries.map((entry) => entry.item));
        // The answer prefix only requests more history. It never proves an answer:
        // evidenceBoundary also requires the exact preceding question tool and turn metadata.
        const boundary = items.some(
          (item) => item.type === "user_message" && !isAsyncAnswerCandidate(item),
        );
        return (
          boundary &&
          items.some(
            (item) =>
              item.type === "user_message" &&
              (!through || item.clientMessageId === through || item.messageId === through),
          )
        );
      };
      while (pages.length < HISTORY_PAGES && page.hasOlder && page.startCursor && !reached()) {
        page = await readTimelinePage(getApi(), id, {
          direction: "before",
          cursor: page.startCursor,
          limit: HISTORY_PAGE,
        });
        // A cursor from a replaced timeline returns the newest page again.
        if (page.reset) break;
        pages.unshift(page.entries);
      }
      const entries = pages.flat();
      return readTurn(
        entries.map((entry) => entry.item),
        page.agent?.cwd,
        entries.map((entry) => entry.turnId),
      );
    },
  };
}

/** Read-only safety snapshot, including every tab in the requested workspaces. */
/**
 * The daemon can leave a timeline read unanswered (seen for closed Codex conversations
 * whose history it cannot load). The engine runs this inside its serial queue, where
 * three 60-second client timeouts blocked every lifecycle hook for three minutes, so
 * each read is bounded and reads run a few at a time.
 */
const ARCHIVE_ACTIVITY_TIMEOUT_MS = 5000;
const ARCHIVE_ACTIVITY_CONCURRENCY = 8;

export async function readArchiveInspection(
  api: OperationalApi | PaseoApi,
  workspaceIds: readonly string[],
  options: { activityTimeoutMs?: number } = {},
): Promise<ArchiveInspection> {
  const activityTimeoutMs = options.activityTimeoutMs ?? ARCHIVE_ACTIVITY_TIMEOUT_MS;
  const workspaces: ArchiveInspection["workspaces"] = [];
  let cursor: string | undefined;
  do {
    const page = await api.workspaces.list({ page: { limit: 200, cursor } });
    workspaces.push(
      ...page.entries
        .filter((w) => workspaceIds.includes(w.id))
        .map((w) => ({
          id: w.id,
          ...(w.workspaceDirectory ? { cwd: w.workspaceDirectory } : {}),
          pinnedAt: w.pinnedAt,
          archiving: !!w.archivingAt,
          status: w.status,
        })),
    );
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  const agents: PaseoAgent[] = [];
  do {
    const page = await api.agents.list({
      filter: { includeArchived: true },
      page: { limit: 200, cursor },
    });
    for (const { agent: a } of page.entries) {
      if (!a.workspaceId || !workspaceIds.includes(a.workspaceId)) continue;
      agents.push(a);
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  const conversations: ArchiveConversation[] = [];
  let next = 0;
  const worker = async () => {
    while (next < agents.length) {
      const index = next++;
      conversations[index] = await archiveConversation(api, agents[index], activityTimeoutMs);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(ARCHIVE_ACTIVITY_CONCURRENCY, agents.length) }, worker),
  );
  return { workspaces, conversations };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("대화 활동 조회 시간 초과")), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Live snapshots carry activeTurn. The 0.21 stored projection omits it on closed conversations. */
function observedActiveTurn(agent: PaseoAgent): boolean | undefined {
  if ("nextTurnPending" in agent && agent.nextTurnPending === true) return true;
  if (agent.activeTurn !== undefined) return agent.activeTurn !== null;
  if (agent.status === "closed" && "waitingOn" in agent && agent.waitingOn === 0 &&
      Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length === 0) return false;
  return undefined;
}

async function archiveConversation(
  api: OperationalApi | PaseoApi,
  a: PaseoAgent,
  timeoutMs: number,
): Promise<ArchiveConversation> {
  let lastActivityAt: string | null = null;
  let activeTurn = a.activeTurn === undefined ? undefined : a.activeTurn !== null;
  try {
    // Daemons may project this request; merged rows retain their latest update timestamp.
    const tail = await withTimeout(
      readTimelinePage(api, a.id,{ limit: 1, projection: "canonical" }),
      timeoutMs,
    );
    if (tail.error || tail.hasNewer || tail.gap || !tail.agent || tail.agent.id !== a.id)
      throw new Error("대화 활동 조회 실패");
    const times = [tail.entries.at(-1)?.timestamp, tail.agent.lastUserMessageAt].filter(
      (value): value is string => value !== null && value !== undefined,
    );
    if (times.length && times.every((time) => Number.isFinite(Date.parse(time))))
      lastActivityAt = new Date(Math.max(...times.map(Date.parse))).toISOString();
    // Use the snapshot from the same timeline query for current permissions and runs.
    const archivedAt = a.archivedAt;
    activeTurn = observedActiveTurn(tail.agent);
    Object.assign(a, tail.agent);
    if (archivedAt) a.archivedAt = archivedAt;
  } catch {
    // A failed or empty timeline keeps this whole flow out of the candidate list.
  }
  return {
    id: a.id,
    workspaceId: a.workspaceId!,
    archived: !!a.archivedAt,
    status: a.status,
    permission: Array.isArray(a.pendingPermissions) ? a.pendingPermissions.length > 0 : null,
    activeTurn: activeTurn ?? null,
    lastActivityAt,
  };
}

/** The model the conversation will run: the one asked for, or the provider's default. */
async function resolveModel(api: OperationalApi, cwd: string, config: PaseoAgentConfig): Promise<string> {
  const base = config.provider.split("/")[0];
  const catalog = await api.providers.listModels(base, { cwd });
  if (catalog.error) throw new Error(catalog.error);
  return resolveModelFromCatalog(config, catalog.models);
}

async function validateMode(
  api: OperationalApi,
  provider: string,
  cwd: string,
  config: PaseoAgentConfig,
) {
  if (!config.modeId) return;
  const modes = await api.providers.listModes(provider, { cwd });
  if (modes.error) throw new Error(modes.error);
  if (!modes.modes?.some((mode) => mode.id === config.modeId))
    throw new Error(`${provider}에 ${config.modeId} 권한 모드가 없습니다.`);
}

/** A refreshed auth file may replace the symlink. Unknown is never an account change. */
export async function quotaAccount(
  provider: string,
  home = paseoHome(),
): Promise<string | null> {
  if (provider !== "codex") return null;
  let codexHome = path.join(home, "codex-home");
  try {
    const config = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
    const configured = config?.agents?.providers?.codex?.env?.CODEX_HOME;
    if (configured !== undefined) {
      if (typeof configured !== "string" || !path.isAbsolute(configured)) return null;
      codexHome = configured;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  const file = path.join(codexHome, "auth.json");
  try {
    return (await lstat(file)).isSymbolicLink() ? await realpath(file) : null;
  } catch {
    return null;
  }
}
/**
 * A digest of the provider's stored login, so that a login at the operating system's window is observed as a change. The
 * credentials' own contents are read only to be hashed. Unknown (no file, a keychain, a failed read) is null, never a change.
 */
export async function authFingerprint(provider: string, home = paseoHome()): Promise<string | null> {
  if (provider !== "codex" && provider !== "claude") return null;
  let directory = provider === "codex" ? path.join(home, "codex-home") : path.join(process.env.HOME ?? "", ".claude");
  try {
    const config = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
    const env = config?.agents?.providers?.[provider]?.env ?? {};
    const configured = provider === "codex" ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
    if (configured !== undefined) {
      if (typeof configured !== "string" || !path.isAbsolute(configured)) return null;
      directory = configured;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  try {
    const file = path.join(directory, provider === "codex" ? "auth.json" : ".credentials.json");
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return null;
  }
}
async function limitedUsage(api: OperationalApi) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      api.providers.listUsage(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("usage timeout")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Upper bounds for each daemon call. The engine awaits these inside its serial queue, so one
 * unanswered request used to hold every lifecycle hook for the client's full timeout. A call
 * that runs out of budget rejects; the engine already treats a failed send as uncertain and
 * confirms it from history instead of sending again. Calls with their own bounds are omitted.
 */
export const CALL_BUDGETS_MS = {
  currentDelegationAvailable: 20_000,
  observeDelegatedChildren: 60_000,
  delegatedWritersSettled: 60_000,
  inspect: 20_000,
  send: 20_000,
  rename: 20_000,
  workspaceName: 20_000,
  projectName: 20_000,
  generalNotice: 20_000,
  executorPicker: 20_000,
  modePicker: 20_000,
  placementPicker: 20_000,
  quotaAccount: 20_000,
  quotaAvailable: 20_000,
  history: 60_000,
  historicalPush: 60_000,
  pushAuditHistory: 60_000,
  archiveInspection: 60_000,
  create: 120_000,
  createWorktree: 120_000,
  createGeneral: 120_000,
} satisfies Partial<Record<keyof WorkflowPort, number>>;

export function withCallBudgets(
  port: WorkflowPort,
  budgets: Partial<Record<keyof WorkflowPort, number>> = CALL_BUDGETS_MS,
): WorkflowPort {
  const bounded: Record<string, unknown> = { ...port };
  for (const [name, ms] of Object.entries(budgets)) {
    const call = Reflect.get(port, name);
    if (typeof call !== "function" || !ms) continue;
    bounded[name] = (...args: unknown[]) => withBudget(name, ms, call.apply(port, args));
  }
  return bounded as unknown as WorkflowPort;
}
