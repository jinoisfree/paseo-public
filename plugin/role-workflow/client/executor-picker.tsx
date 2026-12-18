import { decisionHash } from "../shared/plan-approval";
import type { Decision } from "../shared/decision";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { useActionEmphasis } from "./action-emphasis";
import { useRpc, type PluginHostProps, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { models, selectExecutor, cancelImplementationReservation, control, status, reviewOptions, selectPlanReview, type ExecutorModel } from "../shared/contracts";
import { DEFAULT_REVIEW_ROUNDS, reviewProgress, type PlanReview, type ReviewSelection } from "../shared/plan-review";
import { type executorPickerCardSchema, REVIEW_LOCKED, firstPlanGated, picksExecutor, pickerBlockers, pickerFocus, startChooses, type FocusTarget, pickerDefaultThinking, pickerThinking } from "../shared/executor-picker";
import type { SubagentChoice, subagentPlanSchema } from "../shared/subagent-plan";
import type { WorkflowProvider } from "../shared/assignment";
import { screenStart } from "../shared/capabilities";
import type { AdviceList } from "../shared/recommendation";

export type ReviewChoice = { enabled: boolean | null; provider: WorkflowProvider | null; model: string; thinking: string | null };

type Workflow = Parameters<typeof picksExecutor>[0] & {
  id: string;
  retired?: boolean;
  subagents?: { plan: z.input<typeof subagentPlanSchema> | null; choices: Record<string, SubagentChoice>; issue: string } | null;
  startWait?: string[];
  planAgentId?: string | null;
  heldPlan?: boolean;
  firstPlan?: boolean;
  brainstorm?: boolean;
  implementationReserved?: boolean;
  reservedPlacement?: "worktree" | "wait" | null;
  heldApproval?: { id: number; decisionHash: string; summary: string; handoff: string } | null;
  selection?: { provider?: WorkflowProvider | null; model?: string; thinking?: string | null; error?: string } | null;
  reviewSelection?: Pick<Partial<ReviewSelection>, "enabled" | "provider" | "model" | "thinking" | "stage">;
  planReview?: Partial<PlanReview>;
  reviewerAgentId?: string | null;
  detail?: string;
};
const PROVIDERS: [WorkflowProvider, string][] = [["codex", "Codex"], ["claude", "Claude Code"]];

type Emphasis = (target: FocusTarget | undefined, selected: boolean, disabled: boolean, recommended?: boolean) => { testID?: string; style?: ViewStyle };

function uniqueAdvice(advice: AdviceList | undefined, group: FocusTarget) {
  const matches = advice?.filter(entry => entry.group === group);
  return matches?.length === 1 ? matches[0] : undefined;
}

/** Shared rows, selection emphasis, labels, step boxes and action buttons for both pickers. */
export function usePickerOptions(theme: PluginHostProps["theme"], busy: boolean, focus: FocusTarget | null = null, advice?: AdviceList, inheritedEmphasis?: Emphasis) {
  const highlight = useActionEmphasis(theme, busy || inheritedEmphasis ? null : focus);
  const c = theme.colors;
  const colors = useMemo(
    () => ({ accent: c.accent ?? c.foreground, accentForeground: c.accentForeground ?? "#000",
      warning: c.statusWarning ?? c.foreground, success: c.statusSuccess ?? c.foreground }),
    [c],
  );
  const styles = useMemo(
    () => ({
      box: { gap: 8 },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      line: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 },
      label: { color: c.foregroundMuted, minWidth: 32, paddingVertical: 6 },
      text: { color: c.foreground },
      muted: { color: c.foregroundMuted },
      choice: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: c.border },
      chosen: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: colors.accent, backgroundColor: colors.accent },
      chosenText: { color: colors.accentForeground },
      todo: { color: colors.warning },
    }),
    [c, colors],
  );
  const emphasize: Emphasis = inheritedEmphasis ?? ((target, selected, disabled, recommended) =>
    target && focus === target && !selected && !disabled && !busy
      ? { testID: "picker-focus", style: highlight(recommended) }
      : {});
  const option = (label: string, on: boolean, press: () => void, key = label, disabled = false, target?: FocusTarget) => {
    const entry = target && uniqueAdvice(advice, target);
    const recommended = entry?.optionId === key;
    const emphasis = emphasize(target, on, busy || disabled, recommended);
    const button = <Pressable key={key} accessibilityRole="button" accessibilityState={{ selected: on }} disabled={busy || disabled}
      testID={emphasis.testID} onPress={press} style={[on ? styles.chosen : styles.choice, emphasis.style]}>
      <Text style={on ? styles.chosenText : disabled ? styles.muted : styles.text}>{on ? "✓ " : ""}{label}</Text>
    </Pressable>;
    if (!recommended || !emphasis.style) return button;
    return <View key={key} style={{ gap: 3, maxWidth: "100%", alignItems: "flex-start" }}>
      {button}
      <Text style={{ color: colors.success, fontWeight: "bold" }}>AI 추천</Text>
      <Text style={styles.text}>{entry.reason}</Text>
    </View>;
  };
  /** A selection row with its muted lead label. */
  const line = (label: string, children: ReactNode) => (
    <View style={styles.line}><Text style={styles.label}>{label}</Text><View style={[styles.row, { flex: 1 }]}>{children}</View></View>
  );
  /** A numbered step box whose border and title text say whether its choice is made. */
  const zone = (testID: string, title: ReactNode, done: boolean, children: ReactNode, status?: string) => (
    <View testID={testID} style={{ gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: done ? colors.success : colors.warning }}>
      <View style={styles.line}>
        <Text style={styles.text}>{title}</Text>
        <Text style={done ? { color: colors.success } : styles.todo}>{status ?? (done ? "선택 완료" : "선택 필요")}</Text>
      </View>
      {children}
    </View>
  );
  /** Filled while pressable, outlined and muted while not, from the real disabled value only. */
  const action = (label: string, disabled: boolean, press: () => void, target?: FocusTarget) => (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={press}
      testID={emphasize(target, false, disabled).testID}
      style={[disabled ? styles.choice : styles.chosen, emphasize(target, false, disabled).style]}>
      <Text style={disabled ? styles.muted : styles.chosenText}>{label}</Text>
    </Pressable>
  );
  return { styles, option, line, zone, action, emphasize };
}

/** Picks the federated executor from the live catalog, with every thinking option shown. */
type PickerProps = {workflow: Workflow; theme: PluginHostProps["theme"]; onChanged?: () => void; placementDefault?: "ask" | "worktree" | "wait"};
export function ExecutorPicker(props: PickerProps) {
  if (props.workflow.retired || screenStart(props.workflow)) return null;
  return <SinglePicker {...props} />;
}
/**
 * Contract 7 and later show one start button, '검증 통과 시 구현 시작': it saves the whole card and starts now, or reserves
 * the start until the plan passes its review. It is off only for a pick the card still needs or for a reason the server
 * reports (`startWait`); both are shown under it. Earlier contracts keep the plain executor button.
 */
function SinglePicker({ workflow, theme, onChanged, placementDefault = "ask" }: PickerProps) {
  const readModels = useRpc(models), choose = useRpc(selectExecutor), recheck = useRpc(control);
  const cancelReservation = useRpc(cancelImplementationReservation);
  const s = workflow.selection;
  // Capture what is displayed. Polling must not silently approve a newer hold.
  const [approval] = useState(workflow.heldApproval);
  const gated = firstPlanGated(workflow.firstPlan, workflow.contract ?? 1);
  const startCard = (workflow.contract ?? 1) >= 7 && gated;
  const review = workflow.planReview;
  const reviewLocked = REVIEW_LOCKED.includes(review?.stage ?? "");
  const [reviewChoice, setReviewChoice] = useState<ReviewChoice>({ enabled: workflow.reviewSelection?.enabled ?? null,
    provider: workflow.reviewSelection?.provider ?? null, model: workflow.reviewSelection?.model ?? "", thinking: workflow.reviewSelection?.thinking ?? null });
  const [reviewComplete, setReviewComplete] = useState(false);
  const [placement, setPlacement] = useState<"worktree" | "wait" | null>(workflow.reservedPlacement ?? (placementDefault === "ask" ? null : placementDefault));
  const [provider, setProvider] = useState<WorkflowProvider>(s?.provider ?? "codex");
  const [catalog, setCatalog] = useState<{ models: ExecutorModel[]; error: string | null } | null>(null);
  const [model, setModel] = useState(s?.provider === provider ? (s.model ?? "") : "");
  const [thinking, setThinking] = useState<string | null>(model && s?.model === model ? (s.thinking ?? null) : null);
  const [subagents, setSubagents] = useState<Record<string, SubagentChoice>>(() => ({ ...(workflow.subagents?.choices ?? {}) }));
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setCatalog(null);
    readModels({ provider })
      .then((result) => live && setCatalog(result))
      .catch(() => live && setCatalog({ models: [], error: "모델 목록을 불러오지 못했습니다. 다시 시도하세요." }));
    return () => {
      live = false;
    };
  }, [provider, readModels]);
  const selected = catalog?.models.find((row) => row.id === model);
  const plain = pickerBlockers({ contract: workflow.contract ?? 1, firstPlan: workflow.firstPlan, approvalHash: approval?.decisionHash ?? null, model, thinking });
  const choices = startCard
    ? startChooses({ stage: review?.stage, localReview: reviewLocked ? workflow.reviewSelection?.enabled ?? null : reviewChoice.enabled,
      localReviewComplete: reviewComplete, model, thinking, placement })
    : plain.choose;
  const wait = startCard ? workflow.startWait ?? [] : plain.wait;
  const limit = startCard && review?.stage === "limit";
  const blocked = busy || choices.length + wait.length > 0;
  const focus = pickerFocus({ busy, stage: review?.stage, reviewRequired: startCard,
    localReview: reviewChoice.enabled, reviewProvider: reviewChoice.provider, reviewModel: reviewChoice.model, reviewThinking: reviewChoice.thinking,
    model, thinking, placement, placementShown: startCard, primaryEnabled: !blocked, limitEnabled: limit && !!approval && !!model && thinking !== null });
  const { styles, option, line, zone, action, emphasize } = usePickerOptions(theme, busy, focus);
  const submit = useCallback(async (unverified = false) => {
    if (!model || thinking === null) return;
    setBusy(true);
    try {
      const picked = Object.fromEntries(Object.entries(subagents).filter(([, value]) => !!value.model));
      const result = await choose({ id: workflow.id, provider, model, thinking, ...(approval ? { holdId: approval.id } : {}),
        ...(unverified ? { unverified: true } : {}),
        ...(startCard && !unverified ? { start: true, placement,
          ...(reviewLocked || reviewChoice.enabled === null ? {} : { review: { enabled: reviewChoice.enabled,
            ...(reviewChoice.enabled ? { provider: reviewChoice.provider!, model: reviewChoice.model, thinking: reviewChoice.thinking ?? "" } : {}) } }),
          ...(workflow.subagents ? { subagents: picked } : {}) } : {}) });
      setMessage(result.detail);
      onChanged?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "구현 담당을 선택하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }, [choose, model, onChanged, provider, thinking, workflow.id, workflow.subagents, approval, startCard, reviewLocked, reviewChoice, placement, subagents]);
  const run = async (work: () => Promise<{ detail: string }>) => {
    setBusy(true);
    try { setMessage((await work()).detail); onChanged?.(); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const hint = (!busy && choices.length + wait.length > 0) && (
    <View testID="start-blockers" style={{ gap: 2 }}>
      {choices.length > 0 && <Text style={styles.todo}>{`먼저 고를 것: ${choices.join(", ")}`}</Text>}
      {wait.length > 0 && <Text style={styles.muted}>{`기다리는 중: ${wait.join(", ")}`}</Text>}
    </View>
  );
  const plan = workflow.subagents?.plan ?? null;
  const reviewOff = (reviewLocked ? workflow.reviewSelection?.enabled : reviewChoice.enabled) === false;
  const stalled = workflow.implementationReserved && (wait.length > 0 || ["needs_input", "paused", "error"].includes(workflow.status));
  let step = 1;
  return (
    <View testID="executor-picker" style={styles.box}>
      <Text style={styles.text}>
        {startCard ? "검증 설정과 구현 담당을 고르고 '검증 통과 시 구현 시작'을 누르세요. 검증이 진행 중이거나 끝났어도 누를 수 있습니다." : workflow.heldPlan ? "구현 담당을 고르면 보관한 계획을 바로 넘깁니다." : "구현 담당 선택"}
      </Text>
      {approval && <Text selectable style={styles.text}>{`보관 계획 #${approval.id}\n${approval.summary}\n${approval.handoff}`}</Text>}
      {!!s?.error && <Text style={styles.muted}>{s.error}</Text>}
      {startCard && <PlanReviewPicker workflow={workflow} approval={approval} theme={theme} onChanged={onChanged} choice={reviewChoice} onChoice={setReviewChoice}
        onComplete={setReviewComplete} title={`${step++}. 계획 검증`} emphasize={emphasize} locked={reviewLocked} />}
      {zone("executor-zone", `${startCard ? step++ : 1}. 구현 담당`, !!model && thinking !== null, <>
        <Text style={styles.muted}>실제로 코드를 고칠 AI를 고르세요.</Text>
        {line("제품", PROVIDERS.map(([id, label]) => option(label, provider === id, () => {
          setProvider(id); setModel(""); setThinking(null); setSubagents({});
        }, id)))}
        {!catalog && <Text style={styles.muted}>모델 목록을 불러오는 중…</Text>}
        {!!catalog?.error && <Text style={styles.muted}>{catalog.error}</Text>}
        {line("모델", catalog?.models.map((row) => option(row.label, model === row.id, () => {
          setModel(row.id); setThinking(pickerDefaultThinking(row));
        }, row.id, false, "executor-model")))}
        {!!selected && line("추론", pickerThinking(selected).map((row) => option(row.label, thinking === row.id, () => setThinking(row.id), row.id || "none", false, "executor-thinking")))}
      </>)}
      {startCard && workflow.subagents && zone("subagent-zone", `${step++}. 갈래별 하위 에이전트`, true, <>
        <Text style={styles.muted}>병렬개발: 구현 담당이 갈래마다 하위 에이전트를 만들어 아래 모델·추론으로 구현합니다. 고르지 않은 갈래는 구현 담당과 같은 모델·추론을 씁니다.</Text>
        {!plan && <Text style={styles.muted}>갈래 계획이 나오면 갈래별로 고를 수 있습니다.</Text>}
        {plan?.branches.map(branch => {
          const pick = subagents[branch.id];
          const chosen = catalog?.models.find(row => row.id === pick?.model);
          return <View key={branch.id} testID={`subagent-branch-${branch.id}`} style={{ gap: 4 }}>
            <Text style={styles.text}>{branch.id} · {branch.title}{branch.dependsOn?.length ? ` (선행 ${branch.dependsOn[0]})` : ""}</Text>
            <Text style={styles.muted}>{branch.files.join(", ")}</Text>
            {line("모델", [option("구현 담당과 같음", !pick, () => setSubagents(({ [branch.id]: _, ...rest }) => rest), "same"),
              ...(catalog?.models ?? []).map(row => option(row.label, pick?.model === row.id, () =>
                setSubagents(previous => ({ ...previous, [branch.id]: { model: row.id, thinking: pickerDefaultThinking(row) ?? "" } })), row.id))])}
            {!!chosen && line("추론", pickerThinking(chosen).map(row => option(row.label, pick?.thinking === row.id, () =>
              setSubagents(previous => ({ ...previous, [branch.id]: { model: chosen.id, thinking: row.id } })), row.id || "none")))}
          </View>;
        })}
        {!!workflow.subagents.issue && <Text style={styles.todo}>{`최근 대조 결과: ${workflow.subagents.issue}`}</Text>}
      </>, "기본값: 구현 담당과 같음")}
      {startCard && zone("placement-zone", `${step++}. 다른 작업과 겹칠 때`, !!placement, <>
        <Text style={styles.muted}>같은 저장소에서 다른 작업이 진행 중일 때만 적용합니다.</Text>
        <View style={styles.row}>
          {option("별도 폴더에서 바로 시작", placement === "worktree", () => setPlacement("worktree"), "worktree", false, "placement")}
          {option("앞 작업이 끝나면 시작", placement === "wait", () => setPlacement("wait"), "wait", false, "placement")}
        </View>
      </>)}
      {hint}
      {action(busy ? "확인 중…" : startCard ? (reviewOff ? "구현 시작" : "검증 통과 시 구현 시작") : "이 담당에게 구현 맡기기", blocked, () => void submit(), "primary")}
      {limit && <Pressable accessibilityRole="button"
        disabled={busy || !approval || !model || thinking === null} onPress={() => void submit(true)} testID={emphasize("review-limit", false, busy || !approval || !model || thinking === null).testID}
        style={[styles.choice, emphasize("review-limit", false, busy || !approval || !model || thinking === null).style]}>
        <Text style={styles.text}>검증 통과 없이 구현</Text>
      </Pressable>}
      {workflow.implementationReserved && <View testID="start-reserved" style={{ gap: 6 }}>
        <Text style={styles.text}>구현 시작 예약됨 — {workflow.reviewSelection?.enabled === false ? "계획이 나오면 바로 구현을 시작합니다." : "검증을 통과하면 자동으로 시작합니다."} 데몬이 다시 시작돼도 예약은 유지됩니다.</Text>
        {stalled && <Text style={styles.todo}>{`진행이 멈췄습니다: ${wait.join(", ") || workflow.detail || ""}`}</Text>}
        <View style={styles.row}>
          {stalled && option("다시 확인", false, () => void run(() => recheck({ id: workflow.id, action: "resume", message: "" })), "recheck")}
          {option("예약 취소", false, () => void run(() => cancelReservation({ id: workflow.id })), "cancel-reservation")}
        </View>
      </View>}
      {!!message && <Text style={styles.muted}>{message}</Text>}
    </View>
  );
}

/**
 * Whether and by whom the first plan is reviewed; locked once a review ran, when the card only reports its progress.
 * `part` splits the box in two that share `choice`: "toggle" asks whether to review and completes once that is answered,
 * "model" picks the reviewer's product, model and thinking and is shown only while the review is on. "all" is both in one box.
 */
export function PlanReviewPicker({ workflow, approval, theme, onChanged, choice, onChoice, onComplete, title, emphasize, advice, locked, disabled = false, part = "all", zoneTestID = "plan-review-picker" }: {
  workflow: Workflow; approval: Workflow["heldApproval"]; theme: PluginHostProps["theme"]; onChanged?: () => void;
  choice: ReviewChoice; onChoice: (choice: ReviewChoice) => void; onComplete: (complete: boolean) => void; title: ReactNode; emphasize?: Emphasis; disabled?: boolean;
  locked: boolean; part?: "all" | "toggle" | "model"; zoneTestID?: string; advice?: AdviceList;
}) {
  const read = useRpc(reviewOptions), choose = useRpc(selectPlanReview);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof read>> | null>(null);
  const { enabled, provider, model, thinking } = choice;
  const update = (patch: Partial<ReviewChoice>) => onChoice({ ...choice, ...patch });
  const [error, setError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const review = workflow.planReview;
  useEffect(() => {
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    read({ id: workflow.id }).then(result => { if (live) { setCatalog(result); setCatalogError(""); } }).catch(e => {
      if (!live) return;
      setCatalogError(String(e));
      // A failed candidate list is read again, like the status poll; otherwise the review could never be chosen.
      retry = setTimeout(() => setAttempt(n => n + 1), 3000);
    });
    return () => { live = false; clearTimeout(retry); };
  }, [workflow.id, read, attempt]);
  const available = catalog?.providers.some(p => p.models.some(m => !m.reason)) ?? false;
  const models = catalog?.providers.find(p => p.provider === provider)?.models ?? [];
  const selected = models.find(m => m.id === model);
  // A stored choice counts as complete without waiting for the catalog: a slow or failed list never disables the start.
  const saved = workflow.reviewSelection;
  const savedMatch = !!(enabled && saved?.enabled && saved.stage === "ready" && saved.provider === provider && saved.model === model && saved.thinking === thinking);
  const complete = locked || enabled === false || savedMatch || !!(enabled && provider && selected && !selected.reason && thinking !== null);
  const done = part === "toggle" ? locked || enabled !== null : complete;
  useEffect(() => onComplete(done), [done, onComplete]);
  const reviewAdvice = [];
  const toggleAdvice = uniqueAdvice(advice, "review-toggle");
  if (toggleAdvice) reviewAdvice.push(toggleAdvice);
  if (enabled && toggleAdvice?.optionId === "on") {
    const product = uniqueAdvice(advice, "review-provider");
    if (product) reviewAdvice.push(product);
    if (product?.optionId === provider && catalog?.providers.some(p => p.provider === provider && !p.reason)) {
      const candidate = uniqueAdvice(advice, "review-model");
      const eligible = models.filter(m => !m.reason && (candidate?.optionId === "@only" || candidate?.optionId === m.id));
      if (candidate && eligible.length === 1) {
        reviewAdvice.push({ ...candidate, optionId: eligible[0].id });
        const effort = uniqueAdvice(advice, "review-thinking");
        if (effort && model === eligible[0].id) reviewAdvice.push(effort);
      }
    }
  }
  const { styles, option, line, zone } = usePickerOptions(theme, busy || disabled, null, reviewAdvice, emphasize);
  const extra = async () => {
    if (!approval) return;
    setBusy(true);
    try {
      const result = await choose({ id: workflow.id, holdId: approval.id, enabled: true, extra: true });
      setError(result.detail); onChanged?.();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  if (part === "model" && enabled !== true) return null;
  const toggle = part !== "model", picks = part !== "toggle";
  return zone(zoneTestID, title, done, <>
    {toggle && <Text style={styles.muted}>{`구현 전에 다른 AI가 계획을 읽고 문제를 찾습니다. 최대 ${review?.maxRounds ?? DEFAULT_REVIEW_ROUNDS}회.`}</Text>}
    {!locked && <>
      {toggle && <View style={styles.row}>
        {option("검증 안 함", enabled === false, () => update({enabled:false}), "off", false, "review-toggle")}
        {option("검증 받기", enabled === true, () => update({enabled:true}), "on", !available && !savedMatch, "review-toggle")}
      </View>}
      {toggle && catalog && !available && <Text style={styles.muted}>검증할 수 있는 AI가 없습니다. 계획 담당과 다른 모델을 켜고 읽기 전용 모드를 확인하세요.</Text>}
      {picks && enabled && <>
        {line("제품", catalog?.providers.map(p => option(`${PROVIDERS.find(([id]) => id === p.provider)?.[1] ?? p.provider}${p.reason ? ` · ${p.reason}` : ""}`, provider === p.provider, () => {update({provider:p.provider,model:"",thinking:null});}, p.provider, !!p.reason, "review-provider")))}
        {line("모델", models.map(m => option(`${m.label}${m.reason ? ` · ${m.reason}` : ""}`, model === m.id, () => {update({model:m.id,thinking:pickerDefaultThinking(m)});}, m.id, !!m.reason, "review-model")))}
        {line("추론", selected && pickerThinking(selected).map(o => option(o.label, thinking === o.id, () => update({thinking:o.id}), o.id || "none", false, "review-thinking")))}
      </>}
    </>}
    {toggle && review?.stage === "limit" && option("검증 1회 더", false, () => void extra(), "extra", !approval, "review-limit")}
    {toggle && review && <Text selectable style={styles.muted}>{reviewProgress(review, { selection: workflow.reviewSelection, hasPlan: !!workflow.heldApproval })}</Text>}
    {toggle && !!review?.error && <Text style={styles.muted}>{review.error}</Text>}
    {!!catalogError && <Text style={styles.muted}>{catalogError}</Text>}
    {toggle && !!error && <Text style={styles.muted}>{error}</Text>}
  </>, locked ? "진행 중·완료" : done ? "선택됨" : "선택 필요");
}

function LivePicker({ find, theme, decision }: { find: (rows: Workflow[]) => Workflow | undefined; theme: PluginHostProps["theme"]; decision?: Decision }) {
  const read = useRpc(status);
  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [placementDefault, setPlacementDefault] = useState<"ask" | "worktree" | "wait">("ask");
  const load = useCallback(() => {
    read({})
      .then(({ workflows, settings }) => { setPlacementDefault(settings?.executorPlacement ?? "ask"); setWorkflow(find(workflows.filter(row => !row.retired && picksExecutor(row))) ?? null); })
      // One failed read keeps the card and what the user is choosing on it; the next poll refreshes it.
      .catch(() => {});
  }, [find, read]);
  useEffect(() => { load(); const timer = setInterval(load, 3000); return () => clearInterval(timer); }, [load]);
  if (!workflow) return null;
  if (decision && firstPlanGated(workflow.firstPlan, workflow.contract ?? 1) && (!workflow.heldApproval || decisionHash(decision) !== workflow.heldApproval.decisionHash))
    return <Text style={{color: theme.colors.foregroundMuted}}>이전 계획입니다. 현재 계획을 확인하세요.</Text>;
  return <ExecutorPicker key={`${workflow.id}:${workflow.heldApproval?.id ?? 0}`} {...{workflow, theme}} onChanged={load} placementDefault={placementDefault} />;
}

/** Shown under a plan card: finds the planner's open workflow and offers the picker. */
export function PlanExecutorPicker({ agentId, theme, decision }: { agentId: string; theme: PluginHostProps["theme"]; decision?: Decision }) {
  const find = useCallback((rows: Workflow[]) => rows.find((row) => row.planAgentId === agentId), [agentId]);
  return <LivePicker {...{find, theme, decision}} />;
}

/** Contract 5 posts at federation; contract 6 posts after the first plan is held. */
export function ExecutorPickerCard({ item, theme }: PluginTimelineItemProps<z.infer<typeof executorPickerCardSchema>>) {
  const id = item.data.workflowId;
  const find = useCallback((rows: Workflow[]) => rows.find((row) => row.id === id), [id]);
  return <LivePicker {...{find, theme}} />;
}
