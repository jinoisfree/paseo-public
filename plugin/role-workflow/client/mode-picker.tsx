import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { selectMode, status, workflowViewSchema } from "../shared/contracts";
import type { DesignPlansView } from "../shared/design-plans";

import { modePickerCardSchema } from "../shared/timeline-cards";
export { modePickerCardSchema };

/**
 * The last screen of a contract-9 brainstorm: the requirements both plans derive from, the two finished plans side by
 * side (stacked on a narrow screen) and one button per way forward. A plan that is not finished has no button.
 */
function DesignChoice({ design, mode, busy, message, theme, onPick }: {
  design: DesignPlansView; mode: string; busy: boolean; message: string;
  theme: PluginTimelineItemProps<unknown>["theme"]; onPick: (choice: "general" | "parallel" | "single" | "discuss") => void;
}) {
  const c = theme.colors;
  const text = { color: c.foreground };
  const muted = { color: c.foregroundMuted };
  const panel = { flexGrow: 1, flexShrink: 1, flexBasis: 300, minWidth: 0, gap: 4, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: c.border };
  const choice = { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: c.border };
  const plans = design.plans;
  const open = mode === "undecided" && !design.closed && !!plans;
  const buttons = ([["general", design.labels.general], ["parallel", design.labels.parallel], ["single", design.labels.single], ["discuss", design.labels.discuss]] as const)
    .filter((entry): entry is readonly [typeof entry[0], string] => !!entry[1]);
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ ...text, fontWeight: "600" }}>두 실행안이 준비됐습니다. 진행 방식을 선택하세요</Text>
      {!plans && <Text style={muted}>{design.issue || "실행안을 기다리는 중입니다."}</Text>}
      {plans && design.stale && <Text style={text}>{design.issue}. 아래 안은 이전 논의 기준입니다.</Text>}
      {!!design.notice && <Text style={muted}>{design.notice}</Text>}
      {plans && <View style={{ ...panel, flexBasis: "auto" }}>
        <Text style={{ ...text, fontWeight: "600" }}>공통 요구</Text>
        <Text style={text}>목표: {plans.requirements.goal}</Text>
        <Text style={text}>범위: {plans.requirements.scope.join(" / ")}</Text>
        {plans.requirements.exclusions.length > 0 && <Text style={text}>제외: {plans.requirements.exclusions.join(" / ")}</Text>}
        <Text style={text}>기준: {plans.requirements.base}</Text>
        {plans.requirements.acceptance.map(a => <Text key={a.id} style={text}>{a.id} {a.text}</Text>)}
        {plans.requirements.checks.map(k => <Text key={k.id} style={muted}>검사 {k.id}: {k.command}</Text>)}
      </View>}
      {plans && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <View style={panel}>
          <Text style={{ ...text, fontWeight: "600" }}>일반개발안</Text>
          {plans.general.steps.map((step, index) => <View key={index}>
            <Text style={text}>{index + 1}. {step.title}</Text>
            <Text style={muted}>변경 대상: {step.targets.join(", ")}</Text>
            <Text style={muted}>결과물: {step.deliverable}</Text>
            <Text style={muted}>검사: {step.checks.join(", ")} · 수락 기준: {step.covers.join(", ")}</Text>
          </View>)}
        </View>
        <View style={panel}>
          {plans.parallel ? <>
            <Text style={{ ...text, fontWeight: "600" }}>병렬개발안 · {plans.parallel.branches.length}갈래</Text>
            <Text style={muted}>갈래 수 이유: {plans.parallel.countReason}</Text>
            <Text style={text}>즉시 실행 {design.immediate}개</Text>
            {plans.parallel.branches.map(b => <View key={b.id}>
              <Text style={text}>{b.id} · {b.title}</Text>
              <Text style={muted}>파일 소유: {b.files.join(", ")}</Text>
              <Text style={muted}>선행: {b.dependsOn[0] ?? "없음"}</Text>
              <Text style={muted}>결과물: {b.deliverable}</Text>
            </View>)}
            <Text style={text}>통합 순서: {plans.parallel.integration.order.join(" → ")}</Text>
            <Text style={text}>통합 검사: {plans.parallel.integration.checks.join(", ")}</Text>
          </> : <>
            <Text style={{ ...text, fontWeight: "600" }}>병렬개발안</Text>
            <Text style={muted}>나눌 수 없습니다: {plans.parallelUnavailable}</Text>
          </>}
        </View>
      </View>}
      {design.closed && <Text style={muted}>논의로 마쳤습니다.</Text>}
      {mode !== "undecided" && <Text style={muted}>진행 방식을 정했습니다.</Text>}
      {open && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {buttons.map(([key, label]) => <Pressable key={key} accessibilityRole="button" disabled={busy} onPress={() => onPick(key)} style={choice}>
          <Text style={text}>{label}</Text>
        </Pressable>)}
      </View>}
      {!plans && mode === "undecided" && !design.closed && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => onPick("single")} style={choice}><Text style={text}>단일개발</Text></Pressable>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => onPick("discuss")} style={choice}><Text style={text}>논의로 마침</Text></Pressable>
      </View>}
      {!!message && (open || (!plans && mode === "undecided" && !design.closed)) && <Text style={muted}>{message}</Text>}
    </View>
  );
}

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
    async (mode: "parallel" | "brainstorm" | "general" | "federated" | "single" | "discuss", recovery?: "retry" | "check") => {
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
  if (contract >= 9 && workflow?.designPlans) return (
    <DesignChoice design={workflow.designPlans} mode={workflow.mode} busy={busy} message={message} theme={theme} onPick={choice => void pick(choice)} />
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
