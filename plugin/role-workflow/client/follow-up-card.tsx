import { useRef, useState } from "react";
import { Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useActionEmphasis } from "./action-emphasis";
import { followUpAction } from "../shared/contracts";
import type { FollowUpView } from "../shared/follow-up";

/** The one action a waiting generation offers; the reason above it says why the host stopped. */
const ACTIONS: Partial<Record<FollowUpView["stage"], { label: string; action: "approve" | "retry" | "extra" }>> = {
  scope: { label: "이 변경 승인", action: "approve" },
  limit: { label: "검증 1회 더", action: "extra" },
  blocked: { label: "다시 시도", action: "retry" },
};

/** The action every button sends; `skip` is sent only from its confirmation (design-stage3 C-6, E-4). */
type Action = "approve" | "reject" | "retry" | "extra" | "cancel" | "skip" | "renew";

/** design-stage3 C-2 / C-6: the words shown before a skip is sent, and above the choices while the planner owes a plan. */
export const SKIP_WARNING = "검증하지 않은 계획을 구현 담당에게 전달합니다. 미검증으로 기록됩니다. 범위가 바뀌었으면 승인을 한 번 더 묻습니다.";
export const BLOCKED_PREFIX = "검토자가 차단한 계획입니다.";
export const WAITING_TEXT = "계획 담당의 새 계획을 기다리는 중입니다. 계획 담당 대화에서 보완 계획을 내게 하거나 아래에서 고르세요.";

/** The wait a choice is meant for; the server applies the choice only while it is still the current one. */
export type FollowUpExpect = { generation: number; stage: string; hash: string };

/** How the actions are drawn: the surface's own bordered button and its text colour. */
export type FollowUpButtonStyle = { button: StyleProp<ViewStyle>; text?: StyleProp<TextStyle> };
const bordered: FollowUpButtonStyle = { button: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: "#888" } };

/**
 * Progress of a follow-up plan review, read from the generation the engine stores.
 * Every choice carries the wait it was made for: `expect` when the caller pins one (a conversation card), otherwise
 * the view this card drew.
 */
export function FollowUpCard({ id, view, onChanged, expect, onMessage, buttonStyle = bordered, chatTheme }: {
  id: string; view: FollowUpView; onChanged?: () => void; expect?: FollowUpExpect; onMessage?: (message: string) => void;
  buttonStyle?: FollowUpButtonStyle;
  chatTheme?: PluginTimelineItemProps["theme"];
}) {
  const act = useRpc(followUpAction);
  const [busy, setBusy] = useState(false);
  // A second press before the disabled state is drawn must not send the choice twice.
  const sending = useRef(false);
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState<"skip" | null>(null);
  const [answered, setAnswered] = useState<string>();
  const wait = `${id}:${view.generation}:${view.stage}:${view.hash}`;
  const live = !["delivered", "canceled", "expired"].includes(view.stage);
  const emphasize = useActionEmphasis(chatTheme,
    chatTheme && live && !busy && answered !== wait ? `${wait}:${confirm ?? "choices"}` : null);
  const offered = ACTIONS[view.stage];
  const run = async (action: Action) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await act({ id, action, expect: expect ?? { generation: view.generation, stage: view.stage, hash: view.hash } });
      if (chatTheme) setAnswered(result.ok ? wait : undefined);
      setMessage(result.ok ? "" : result.detail);
      onMessage?.(result.ok ? "" : result.detail);
      onChanged?.();
    } catch (error) {
      setMessage(String(error));
      onMessage?.(String(error));
    } finally {
      sending.current = false;
      setConfirm(null);
      setBusy(false);
    }
  };
  // Retry is also offered while the planner was asked again and answered without a plan (design-stage3 C-4).
  const retry = view.waiting === true && offered?.action !== "retry";
  // Cancel stays last and light; the offered action is the bold one.
  const button = (label: string, testID: string, onPress: () => void, weight: "700" | "400") => (
    <Pressable accessibilityRole="button" testID={testID} disabled={busy} onPress={onPress} style={[buttonStyle.button, emphasize(), busy && { opacity: 0.5 }]}>
      <Text style={[buttonStyle.text, { fontWeight: weight }]}>{label}</Text>
    </Pressable>
  );
  const choice = (label: string, action: Action, weight: "700" | "400") => button(label, `follow-up-button-${action}`, () => void run(action), weight);
  return (
    <View testID="follow-up-card" style={{ gap: 4 }}>
      <Text selectable testID="follow-up-title">{`후속 계획 검토 · 세대 ${view.generation} · ${view.round}/${view.maxRounds}회${view.hash ? ` · ${view.hash.slice(0, 12)}` : ""}`}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {view.steps.map((label, index) => (
          <Text key={label} testID={`follow-up-step-${index}`} style={{ opacity: index <= view.step && view.stage !== "canceled" ? 1 : 0.4, fontWeight: index === view.step ? "700" : "400" }}>
            {`${index <= view.step && view.stage !== "canceled" ? "●" : "○"} ${label}`}
          </Text>
        ))}
      </View>
      {!!view.reason && <Text selectable testID="follow-up-reason">{view.reason}</Text>}
      {view.blockedVerdict === true && <Text selectable testID="follow-up-blocked-verdict">{`${BLOCKED_PREFIX} 위 사유를 보완하거나 아래에서 고르세요.`}</Text>}
      {!!view.action && <Text selectable testID="follow-up-action">{view.action}</Text>}
      {view.waiting === true && <Text selectable testID="follow-up-waiting">{WAITING_TEXT}</Text>}
      {!!view.path && <Text selectable style={{ opacity: 0.7 }}>{`기록 파일: ${view.path}`}</Text>}
      {confirm === "skip" ? (
        <View testID="follow-up-skip-confirmation" style={{ gap: 4 }}>
          <Text selectable testID="follow-up-skip-warning">{view.blockedVerdict === true ? `${BLOCKED_PREFIX} ${SKIP_WARNING}` : SKIP_WARNING}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {button("확인", "follow-up-skip-confirm", () => void run("skip"), "700")}
            {button("취소", "follow-up-skip-cancel", () => setConfirm(null), "400")}
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {offered && choice(offered.label, offered.action, "700")}
          {view.stage === "scope" && choice("거절", "reject", "400")}
          {retry && choice("다시 시도", "retry", offered ? "400" : "700")}
          {view.skippable === true && button("검증 없이 전달", "follow-up-button-skip", () => setConfirm("skip"), "400")}
          {view.renewable === true && choice("새 검증 대화로 다시", "renew", "400")}
          {live && choice("검토 취소", "cancel", "400")}
        </View>
      )}
      {!!message && <Text selectable>{message}</Text>}
    </View>
  );
}
