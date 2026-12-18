import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { selectMode, status, workflowViewSchema } from "../shared/contracts";

import { useActionEmphasis } from "./action-emphasis";
import { DevelopmentStart } from "./development-start";
import { screenStart } from "../shared/capabilities";
import { modePickerCardSchema } from "../shared/timeline-cards";
export { modePickerCardSchema };

/** Posted when a request names a mode without choosing it; one press records the choice. */
export function ModePickerCard({ item, theme }: PluginTimelineItemProps<z.infer<typeof modePickerCardSchema>>) {
  const choose = useRpc(selectMode);
  const read = useRpc(status);
  const [workflow, setWorkflow] = useState<z.infer<typeof workflowViewSchema>>();
  // The choices depend on the task's contract; none is offered before the first status read says which it is.
  const [loaded, setLoaded] = useState(false);
  const contract = workflow?.contract ?? 5;
  const load = useCallback(async () => (await read({})).workflows.find(w => w.id === item.data.workflowId),
    [read, item.data.workflowId]);
  useEffect(() => {
    let live = true;
    const refresh = () => void load().then(row => { if (live) { setWorkflow(row); setLoaded(true); } }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { live = false; clearInterval(timer); };
  }, [load]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const startScreen = screenStart({ contract });
  const emphasize = useActionEmphasis(theme,
    loaded && !startScreen && !busy && !done && workflow?.mode === "undecided" &&
    !workflow.retired && workflow.status !== "completed" ? workflow.id : null);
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
    async (mode: "parallel" | "brainstorm" | "general" | "federated") => {
      setBusy(true);
      try {
        const result = await choose({ id: item.data.workflowId, mode });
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
  if (!loaded) return <View style={styles.box}><Text style={styles.muted}>진행 방식을 불러오는 중…</Text></View>;
  if (!workflow) return <Text style={styles.muted}>작업을 찾을 수 없습니다.</Text>;
  if (startScreen) return <DevelopmentStart workflow={workflow} theme={theme} advice={item.data.advice}
    onChanged={() => { void load().then(setWorkflow).catch(() => {}); }} />;
  return (
    <View style={styles.box}>
      <Text style={styles.text}>진행 방식을 선택하세요</Text>
      {!done && (
        <View style={styles.row}>
          {(
            [
              ...(contract >= 6 && !workflow?.brainstorm ? [["brainstorm", "브레인스토밍"] as const] : []),
              ["federated", "연합개발"],
              ["general", "일반개발"],
              ...(contract >= 8 ? [["parallel", "병렬개발"] as const] : []),
            ] as const
          ).map(([mode, label]) => (
            <Pressable key={mode} accessibilityRole="button" disabled={busy} onPress={() => void pick(mode)} style={[styles.choice, emphasize()]}>
              <Text style={styles.text}>{label}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {!!message && <Text style={styles.muted}>{message}</Text>}
    </View>
  );
}
