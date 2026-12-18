import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginHostProps, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import { answerCoordination, status, type CoordinationClick } from "../shared/contracts";
import { coordinationAnswerValueSchema, type Item, type Key } from "../shared/executor-coordination";
import { adviceSchema } from "../shared/recommendation";
import { useActionEmphasis } from "./action-emphasis";

export function coordinationIdentity({ workflowId, approvalId, instructionId, itemId }: Key) {
  return JSON.stringify([workflowId, approvalId, instructionId, itemId]);
}

type Publication = "pending" | "failed";
export function coordinationPublication(workflow: {
  coordinationCardPending?: readonly Key[];
  coordinationCardFailed?: readonly Key[];
} | undefined, identity: string): Publication | undefined {
  if (!workflow?.coordinationCardPending?.some(key => coordinationIdentity(key) === identity)) return;
  return workflow.coordinationCardFailed?.some(key => coordinationIdentity(key) === identity) ? "failed" : "pending";
}

const stages: Record<Item["stage"], string> = {
  open: "사용자 답변 대기",
  ready: "전달 대기",
  sent: "전송됨",
  received: "담당 수신",
  applied: "반영됨",
  cancelled: "취소됨",
};
const titles: Record<Item["payload"]["kind"], string> = {
  question: "구현 담당 질문",
  supplement: "계획 담당 보완 지시",
  report_request: "계획 담당 보고 요청",
};

type Reply = NonNullable<Item["answer"]>;
type CardProps = {
  item: Item;
  theme: PluginHostProps["theme"];
  refresh: () => Promise<void>;
  publication?: Publication;
  coordinationClick?: CoordinationClick;
  canAnswer?: boolean;
  inTimeline?: boolean;
};

function hasRecommendation(label: string) {
  const lower = label.toLowerCase();
  if (["(추천)", "[추천]", "(recommended)"].some(marker => lower.startsWith(marker) || lower.endsWith(marker))) return true;
  if (/(?:^|\s)(?:비|미|안)\s*추천$|^추천\s+(?:안(?:\s|함|해|됨|돼|하)|하지|않|없|아님)/.test(label)) return false;
  return /(?:^|\s)추천$|^추천\s/.test(label);
}

// Undefined keeps the original label-only card behavior. Null means ambiguous or invalid advice.
function readQuestionAdvice(options: Extract<Item["payload"], { kind: "question" }>["options"]) {
  const withReason = options.filter(option => /^\s*추천 이유:/m.test(option.impact));
  if (!withReason.length) return undefined;
  const marked = options.filter(option => hasRecommendation(option.label));
  if (withReason.length !== 1 || marked.length !== 1 || marked[0] !== withReason[0]) return null;
  const option = withReason[0];
  const parts = option.impact.split(/^\s*추천 이유:/m);
  if (parts.length !== 2) return null;
  const impact = parts[0].trim();
  const reason = adviceSchema.shape.reason.safeParse(parts[1]);
  return impact && reason.success ? { option, impact, reason: reason.data } : null;
}

function errorMessage(error: unknown) {
  return error instanceof Error && error.message ? error.message : String(error);
}

export function ExecutorCoordinationCard({ item, theme, refresh, publication, coordinationClick, canAnswer = true, inTimeline = false }: CardProps) {
  const answer = useRpc(answerCoordination);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [retry, setRetry] = useState<Reply | null>(null);
  const [draft, setDraft] = useState("");
  const [message, setMessage] = useState("");
  const { workflowId, approvalId, instructionId, itemId, payload } = item;
  const open = payload.kind === "question" && item.stage === "open";
  const awaitingAnswer = open && !accepted;
  const clickSupported = coordinationClick?.supported === true;
  const actionable = awaitingAnswer && clickSupported && canAnswer;
  const choiceDisabled = !actionable || busy || retry !== null;
  const advice = payload.kind === "question" && !choiceDisabled ? readQuestionAdvice(payload.options) : null;
  const validDraft = inTimeline && !choiceDisabled && coordinationAnswerValueSchema.safeParse({ text: draft }).success;
  const emphasize = useActionEmphasis(theme, inTimeline && actionable && !busy ? (retry ? "retry" : "answer") : null);
  const unsupported = awaitingAnswer && !clickSupported;
  const answerPending = payload.kind === "question" && (
    (open && accepted) || item.stage === "ready" || item.stage === "sent" || item.stage === "received"
  );
  const updateGuidance = answerPending
    ? "답변 처리 중에는 업데이트가 보류됩니다. 모든 미결 질문과 답변 처리가 끝나면 다시 시도하세요."
    : unsupported
      ? "이 질문에 답변할 때까지 업데이트와 답변이 필요한 작업은 대기합니다. 답변이 필요 없는 작업은 계속할 수 있습니다."
      : actionable
        ? "이 질문에 답변할 때까지 업데이트가 보류됩니다. 이 카드에서 답변을 제출하세요."
        : null;
  const recorded = item.answer?.value;
  const recordedLabel = recorded && ("text" in recorded ? recorded.text :
    (payload.kind === "question" && payload.options.find(option => option.id === recorded.optionId)?.label) || recorded.optionId);
  const { foreground, foregroundMuted, border, statusDanger, surface2 } = theme.colors;
  const text = { color: foreground };
  const muted = { color: foregroundMuted };
  const button = { borderColor: border, borderWidth: 1, borderRadius: 6, padding: 10, backgroundColor: surface2 };
  const disabledStyle = { opacity: 0.55 };

  async function submit(reply: Reply) {
    if (!actionable || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await answer({ workflowId, approvalId, instructionId, itemId, ...reply });
      setRetry(null);
      if (result.ok) setAccepted(true);
      else setMessage(result.detail || "답변을 저장하지 못했습니다.");
    } catch (error) {
      setRetry(reply);
      setMessage(`답변 저장을 확인하지 못했습니다. ${errorMessage(error)}`);
    } finally {
      inFlight.current = false;
      setBusy(false);
      void refresh();
    }
  }

  function choose(value: Reply["value"]) {
    if (choiceDisabled) return;
    const valid = coordinationAnswerValueSchema.safeParse(value);
    if (!valid.success) {
      setMessage("직접 입력 답변을 1~4,000자로 작성하세요.");
      return;
    }
    const replyId = globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    void submit({ replyId, value: valid.data });
  }

  return (
    <View testID="executor-coordination-card" style={{ gap: 8, borderWidth: 1, borderColor: border, borderRadius: 8, padding: 12 }}>
      <Text style={[text, { fontWeight: "600" }]}>{titles[payload.kind]}</Text>
      <Text selectable style={text}>{payload.text}</Text>
      <Text selectable style={muted}>{`항목 ${itemId} · 대상 ${item.targets.join(", ")}`}</Text>
      <Text accessibilityLiveRegion="polite" testID="executor-coordination-stage" style={muted}>{stages[item.stage]}</Text>
      {unsupported && (
        <Text accessibilityLiveRegion="polite" testID="executor-coordination-click-unavailable" style={muted}>
          {coordinationClick?.supported === false
            ? "이 호스트에서는 사용자가 직접 제출한 답변인지 확인할 수 없습니다."
            : "이 호스트의 질문 응답 지원 여부를 확인할 수 없습니다."}
        </Text>
      )}
      {updateGuidance && (
        <Text accessibilityLiveRegion="polite" testID="executor-coordination-update-guidance" style={muted}>{updateGuidance}</Text>
      )}
      {publication && (
        <Text accessibilityLiveRegion="polite" testID="executor-coordination-publication"
          style={publication === "failed" ? { color: statusDanger } : muted}>
          {publication === "failed" ? "질문 카드 게시 실패 · 재시도 대기" : "질문 카드 표시 대기"}
        </Text>
      )}
      {recordedLabel && <Text selectable style={text}>{`기록된 답변 · ${recordedLabel}`}</Text>}
      {open && accepted && <Text accessibilityLiveRegion="polite" style={muted}>기록된 답변을 확인하는 중…</Text>}
      {unsupported && payload.kind === "question" && payload.options.map(option => (
        <View key={option.id}>
          <Text selectable style={text}>{option.label}</Text>
          <Text selectable style={muted}>{option.impact}</Text>
        </View>
      ))}
      {actionable && payload.kind === "question" && (
        <>
          {payload.options.map(option => (
            <Pressable key={option.id} accessibilityRole="button" accessibilityLabel={option.label}
              accessibilityHint={option.impact} disabled={choiceDisabled}
              onPress={() => choose({ optionId: option.id })}
              style={[button, choiceDisabled ? disabledStyle : emphasize(
                advice === undefined ? hasRecommendation(option.label) : advice?.option === option
              )]}>
              <Text style={[text, { fontWeight: "600" }]}>{option.label}</Text>
              <Text style={muted}>{advice?.option === option ? advice.impact : option.impact}</Text>
              {advice?.option === option && (
                <>
                  <Text style={[text, { alignSelf: "flex-start", borderWidth: 1, borderRadius: 5,
                    borderColor: theme.colors.statusSuccess ?? "#16a34a", paddingHorizontal: 5, marginVertical: 4, fontWeight: "600" }]}>
                    AI 추천
                  </Text>
                  <Text style={text}>{`추천 이유: ${advice.reason}`}</Text>
                </>
              )}
            </Pressable>
          ))}
          <TextInput accessibilityLabel="직접 입력 답변" placeholder="직접 입력 답변" placeholderTextColor={foregroundMuted}
            multiline editable={!choiceDisabled} value={draft} onChangeText={setDraft}
            style={[text, { borderColor: border, borderWidth: 1, borderRadius: 6, padding: 10 }, choiceDisabled && disabledStyle]} />
          <Pressable accessibilityRole="button" disabled={choiceDisabled}
            onPress={() => choose({ text: draft })} style={[button, choiceDisabled && disabledStyle, validDraft && emphasize()]}>
            <Text style={text}>직접 입력 답변 보내기</Text>
          </Pressable>
          {retry && (
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => void submit(retry)} style={[button, emphasize()]}>
              <Text style={text}>같은 답변 다시 보내기</Text>
            </Pressable>
          )}
        </>
      )}
      {open && busy && <Text accessibilityLiveRegion="polite" style={muted}>답변 저장 중…</Text>}
      {open && !!message && <Text accessibilityRole="alert" selectable style={{ color: statusDanger }}>{message}</Text>}
    </View>
  );
}

export function ExecutorCoordinationTimelineCard({ item, theme }: PluginTimelineItemProps<Key>) {
  const identity = coordinationIdentity(item.data);
  return <TimelineCoordination key={identity} identity={identity} workflowId={item.data.workflowId} theme={theme} />;
}

function TimelineCoordination({ identity, workflowId, theme }: {
  identity: string;
  workflowId: string;
  theme: CardProps["theme"];
}) {
  const read = useRpc(status);
  const requests = useRef({ started: 0, applied: 0 });
  const [entry, setEntry] = useState<Pick<CardProps, "item" | "publication" | "coordinationClick"> | null>();
  const [error, setError] = useState("");
  const settled = !entry?.publication && (entry?.item.stage === "applied" || entry?.item.stage === "cancelled");
  const refresh = useCallback(async () => {
    const sequence = ++requests.current.started;
    try {
      const data = await read({});
      if (sequence < requests.current.applied) return;
      requests.current.applied = sequence;
      if (data.error) {
        setError(data.error);
        return;
      }
      const workflow = data.workflows.find(row => row.id === workflowId);
      const item = workflow?.coordination.find(record => coordinationIdentity(record) === identity);
      setEntry(item ? {
        item,
        publication: coordinationPublication(workflow, identity),
        coordinationClick: workflow?.coordinationClick,
      } : null);
      setError("");
    } catch (error) {
      if (sequence < requests.current.applied) return;
      requests.current.applied = sequence;
      setError(errorMessage(error));
    }
  }, [identity, workflowId, read]);
  useEffect(() => {
    if (settled) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      clearInterval(timer);
      requests.current.applied = ++requests.current.started;
    };
  }, [refresh, settled]);

  const notice = error ? `조율 상태를 불러오지 못했습니다. ${error}` :
    entry === null ? "이 조율 항목을 찾을 수 없습니다." : "조율 상태를 불러오는 중…";
  const color = theme.colors.foreground;
  return (
    <View style={{ gap: 8 }}>
      {entry && <ExecutorCoordinationCard {...entry} theme={theme} refresh={refresh} canAnswer={!error} inTimeline />}
      {(!entry || error) && (
        <Text accessibilityLiveRegion="polite" selectable style={{ color }}>{notice}</Text>
      )}
      {(entry === null || error) && (
        <Pressable accessibilityRole="button" onPress={() => void refresh()} style={{ paddingVertical: 8 }}>
          <Text style={{ color }}>조율 상태 다시 확인</Text>
        </Pressable>
      )}
    </View>
  );
}
