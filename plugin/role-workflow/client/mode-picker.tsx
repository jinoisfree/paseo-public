import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { selectMode, status, workflowViewSchema } from "../shared/contracts";

import { modePickerCardSchema } from "../shared/timeline-cards";
export { modePickerCardSchema };

/** Posted when a request names a mode without choosing it; one press records the choice. */
export function ModePickerCard({ item, theme, openWorkflow, openAgent }: PluginTimelineItemProps<z.infer<typeof modePickerCardSchema>> & {
  openWorkflow?: (id: string) => void;
  openAgent?: (id: string) => void;
}) {
  const choose = useRpc(selectMode);
  const read = useRpc(status);
  const [workflow, setWorkflow] = useState<z.infer<typeof workflowViewSchema>>();
  const contract = workflow?.contract ?? 5;
  const load = useCallback(async () => (await read({})).workflows.find(w => w.id === item.data.workflowId),
    [read, item.data.workflowId]);
  useEffect(() => {
    let live = true;
    const refresh = () => void load().then(row => { if (live) setWorkflow(row); }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { live = false; clearInterval(timer); };
  }, [load]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const c = theme.colors;
  const styles = useMemo(
    () => ({
      box: { gap: 8 },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      text: { color: c.foreground },
      muted: { color: c.foregroundMuted },
      choice: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: c.border },
    }),
    [c],
  );
  const pick = useCallback(
    async (mode: "parallel" | "brainstorm" | "general" | "federated", recovery?: "retry" | "check") => {
      setBusy(true);
      try {
        const result = await choose({ id: item.data.workflowId, mode, ...(recovery ? {recovery} : {}) });
        setMessage(result.detail);
        setDone(result.ok);
        void load().then(setWorkflow).catch(() => {});
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "진행 방식을 정하지 못했습니다.");
      } finally {
        setBusy(false);
      }
    },
    [choose, item.data.workflowId, load],
  );
  const parallel = workflow?.parallel;
  const stage = parallel?.firstPlanRequest?.stage;
  const recovery = stage === "retry" ? "retry" : stage === "check" || stage === "sending" ? "check" : null;
  if (parallel) return (
    <View style={styles.box}>
      <Text style={styles.text}>{parallel.plan ? "갈래 계획 도착" : workflow?.detail}</Text>
      {parallel.plan && openWorkflow && <Pressable accessibilityRole="button" style={styles.choice}
        onPress={() => openWorkflow(item.data.workflowId)}>
        <Text style={styles.text}>현재 갈래 계획 보기</Text>
      </Pressable>}
      {!parallel.plan && !recovery && workflow?.planAgentId && openAgent && (
        workflow.status === "needs_input" || workflow.detail.includes("권한 또는 질문")
      ) && <Pressable accessibilityRole="button" style={styles.choice} onPress={() => openAgent(workflow.planAgentId!)}>
        <Text style={styles.text}>계획 담당 열기</Text>
      </Pressable>}
      {recovery && <Pressable accessibilityRole="button" disabled={busy}
        onPress={() => void pick("parallel", recovery)} style={styles.choice}>
        <Text style={styles.text}>{recovery === "retry" ? "계획 요청 재시도" : "전달 내역 다시 확인"}</Text>
      </Pressable>}
    </View>
  );
  return (
    <View style={styles.box}>
      <Text style={styles.text}>진행 방식을 선택하세요</Text>
      {!done && (
        <View style={styles.row}>
          {(
            [
              ...(contract >= 6 ? [["brainstorm", "브레인스토밍"] as const] : []),
              ["federated", "연합개발"],
              ["general", "일반개발"],
              ...(contract >= 8 ? [["parallel", "병렬개발"] as const] : []),
            ] as const
          ).map(([mode, label]) => (
            <Pressable key={mode} accessibilityRole="button" disabled={busy} onPress={() => void pick(mode)} style={styles.choice}>
              <Text style={styles.text}>{label}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {!!message && <Text style={styles.muted}>{message}</Text>}
    </View>
  );
}
