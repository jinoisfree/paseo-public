import { useState } from "react";
import { Pressable, Text, View } from "react-native";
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

/**
 * Progress of a follow-up plan review, read from the generation the engine stores.
 * Every choice carries the wait it was made for: `expect` when the caller pins one (a conversation card), otherwise
 * the view this card drew.
 */
export function FollowUpCard({ id, view, onChanged, expect, onMessage }: {
  id: string; view: FollowUpView; onChanged?: () => void; expect?: FollowUpExpect; onMessage?: (message: string) => void;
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
      <View style={{ flexDirection: "row", gap: 8 }}>
        {offered && <Pressable accessibilityRole="button" disabled={busy} onPress={() => run(offered.action)}><Text>{offered.label}</Text></Pressable>}
        {view.stage === "scope" && <Pressable accessibilityRole="button" disabled={busy} onPress={() => run("reject")}><Text>거절</Text></Pressable>}
        {live && <Pressable accessibilityRole="button" disabled={busy} onPress={() => run("cancel")}><Text>검토 취소</Text></Pressable>}
      </View>
      {!!message && <Text selectable>{message}</Text>}
    </View>
  );
}
