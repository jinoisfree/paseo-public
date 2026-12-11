import { useState } from "react";
import { Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { followUpAction } from "../shared/contracts";
import type { FollowUpView } from "../shared/follow-up";

/** The one action a waiting generation offers; the reason above it says why the host stopped. */
const ACTIONS: Partial<Record<FollowUpView["stage"], { label: string; action: "approve" | "retry" | "extra" }>> = {
  scope: { label: "이 변경 승인", action: "approve" },
  limit: { label: "검증 1회 더", action: "extra" },
  blocked: { label: "다시 시도", action: "retry" },
};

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
export function FollowUpCard({ id, view, onChanged, expect, onMessage, buttonStyle = bordered }: {
  id: string; view: FollowUpView; onChanged?: () => void; expect?: FollowUpExpect; onMessage?: (message: string) => void;
  buttonStyle?: FollowUpButtonStyle;
}) {
  const act = useRpc(followUpAction);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const offered = ACTIONS[view.stage];
  const run = async (action: "approve" | "reject" | "retry" | "extra" | "cancel") => {
    setBusy(true);
    try {
      const result = await act({ id, action, expect: expect ?? { generation: view.generation, stage: view.stage, hash: view.hash } });
      setMessage(result.ok ? "" : result.detail);
      onMessage?.(result.ok ? "" : result.detail);
      onChanged?.();
    } catch (error) {
      setMessage(String(error));
      onMessage?.(String(error));
    } finally {
      setBusy(false);
    }
  };
  const live = !["delivered", "canceled", "expired"].includes(view.stage);
  // Cancel stays last and light; the offered action is the bold one.
  const choice = (label: string, action: Parameters<typeof run>[0], weight: "700" | "400") => (
    <Pressable accessibilityRole="button" disabled={busy} onPress={() => run(action)} style={[buttonStyle.button, busy && { opacity: 0.5 }]}>
      <Text style={[buttonStyle.text, { fontWeight: weight }]}>{label}</Text>
    </Pressable>
  );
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
      {!!view.action && <Text selectable testID="follow-up-action">{view.action}</Text>}
      {!!view.path && <Text selectable style={{ opacity: 0.7 }}>{`기록 파일: ${view.path}`}</Text>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {offered && choice(offered.label, offered.action, "700")}
        {view.stage === "scope" && choice("거절", "reject", "400")}
        {live && choice("검토 취소", "cancel", "400")}
      </View>
      {!!message && <Text selectable>{message}</Text>}
    </View>
  );
}
