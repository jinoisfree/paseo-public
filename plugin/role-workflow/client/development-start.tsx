import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { currentDelegationSupport, models, selectMode, startDevelopment, type ExecutorModel, type workflowViewSchema } from "../shared/contracts";
import type { StartSelection } from "../shared/development-start";
import { generalAgentLabel } from "../shared/general-agent";
import { pickerThinking } from "../shared/executor-picker";
import { PlanReviewPicker, usePickerOptions, type ReviewChoice } from "./executor-picker";

type Workflow = z.input<typeof workflowViewSchema>;
type Theme = PluginHostProps["theme"];
type Worker = NonNullable<StartSelection["workerChoice"]>;
type Provider = Worker["provider"];
type WorkerDraft = Omit<Worker, "thinking"> & { thinking: string | null };
type Mode = StartSelection["mode"];
type Location = StartSelection["location"];

const modeNames: Record<Mode, string> = {
  simple: "단순 개발",
  single: "위임 개발(단일)",
  parallel: "위임 개발(병렬)",
};
const providerNames: Record<Provider, string> = { claude: "Claude Code", codex: "Codex" };
const emptyReview: ReviewChoice = { enabled: null, provider: null, model: "", thinking: null };
const placementNames = { worktree: "별도 폴더에서 바로 시작", wait: "앞 작업이 끝나면 시작" };

function Started({ selection, theme }: { selection: StartSelection; theme: Theme }) {
  const muted = { color: theme.colors.foregroundMuted };
  return <View style={{ gap: 5 }} testID="development-start-saved">
    <Text style={{ color: theme.colors.foreground }}>{modeNames[selection.mode]} · 시작 설정</Text>
    <Text selectable style={muted}>{selection.scope}</Text>
    {selection.mode !== "simple" && <>
      <Text style={muted}>{selection.location === "current" ? "현재 대화" : "별도 구현 대화"}</Text>
      {selection.workerChoice && <Text style={muted}>구현 담당 · {generalAgentLabel(selection.workerChoice)}</Text>}
      {selection.branchDefault && <Text style={muted}>모든 갈래 · {generalAgentLabel(selection.branchDefault)}</Text>}
      <Text style={muted}>계획 검증 · {selection.reviewChoice ? generalAgentLabel(selection.reviewChoice) : "검증 안 함"}</Text>
      <Text style={muted}>다른 작업과 겹칠 때 · {placementNames[selection.placement]}</Text>
    </>}
  </View>;
}

type Props = { workflow: Workflow; theme: Theme; onChanged: () => void };

export function DevelopmentStart(props: Props) {
  const { workflow, theme } = props;
  if (workflow.startSelection) return <Started selection={workflow.startSelection} theme={theme} />;
  if (workflow.mode !== "undecided" || workflow.retired || workflow.status === "completed") return null;
  return <StartForm key={workflow.id} {...props} />;
}

function StartForm({ workflow, theme, onChanged }: Props) {
  const start = useRpc(startDevelopment), brainstorm = useRpc(selectMode), readModels = useRpc(models);
  const [mode, setMode] = useState<Mode | null>(null);
  const [location, setLocation] = useState<Location | null>(null);
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const scope = draftScope ?? workflow.startScope ?? "";
  const [provider, setProvider] = useState<Provider | null>(null);
  const [worker, setWorker] = useState<WorkerDraft | null>(null);
  const [branch, setBranch] = useState<WorkerDraft | null>(null);
  const [review, setReview] = useState(emptyReview);
  const [reviewReady, setReviewReady] = useState(false);
  const [placement, setPlacement] = useState<StartSelection["placement"] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [saved, setSaved] = useState<StartSelection | null>(null);
  const [discussing, setDiscussing] = useState(false);
  const [transition, setTransition] = useState(false);
  const [catalog, setCatalog] = useState<{ provider: Provider; models: ExecutorModel[]; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { styles, line, option, action } = usePickerOptions(theme, busy);
  const plannerProvider = workflow.plannerAgent?.provider;
  const readSupport = useRpc(currentDelegationSupport);
  const [support, setSupport] = useState<"checking" | "yes" | "no">("checking");
  const delegated = mode === "single" || mode === "parallel";
  useEffect(() => {
    if (!delegated || !plannerProvider) return;
    let live = true;
    Promise.resolve(readSupport({ id: workflow.id })).then(result => {
      if (live) setSupport(result?.supported === true ? "yes" : "no");
    }).catch(() => { if (live) setSupport("no"); });
    return () => { live = false; };
  }, [delegated, plannerProvider, readSupport, workflow.id, workflow.turns]);
  const supported = support === "yes";
  const activeProvider = location === "current" ? plannerProvider : provider;
  useEffect(() => {
    if (!location || !activeProvider || (location === "current" && !supported)) return;
    let live = true;
    setCatalog(null);
    readModels({ provider: activeProvider }).then(result => {
      if (live) setCatalog({ ...result, provider: activeProvider });
    }).catch(error => {
      if (live) setCatalog({ models: [], error: String(error), provider: activeProvider });
    });
    return () => { live = false; };
  }, [activeProvider, location, supported, attempt, readModels]);
  const currentCatalog = catalog?.provider === activeProvider ? catalog : null;
  const validWorker = (pick: WorkerDraft | null): pick is Worker => !!pick && pick.provider === activeProvider && !currentCatalog?.error &&
    pickerThinking(currentCatalog?.models.find(m => m.id === pick.model)).some(t => t.id === pick.thinking);
  const ready = !!scope.trim() && scope.trim().length <= 16000 && (mode === "simple" || (
    !!mode && !!location && (location !== "current" || supported) && validWorker(worker) &&
    (mode !== "parallel" || validWorker(branch)) && !!placement && reviewReady
  ));

  const select = (value: Mode | null) => {
    setMode(value); setMessage(""); setLocation(null); setDraftScope(null); setProvider(null);
    setWorker(null); setBranch(null); setReview(emptyReview); setReviewReady(false); setPlacement(null);
  };
  const submit = async (selection: StartSelection | null) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const result = selection
        ? await start({ id: workflow.id, selection })
        : await brainstorm({ id: workflow.id, mode: "brainstorm" });
      setMessage(result.detail);
      if (result.ok) {
        if (selection) setSaved(selection);
        else setDiscussing(true);
      }
      onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { submitting.current = false; setBusy(false); }
  };
  const confirm = () => {
    if (!ready || !mode) return;
    const simple = mode === "simple";
    void submit({
      scope: scope.trim(), mode, requestId: workflow.id,
      location: simple ? "current" : location!,
      workerChoice: !simple && validWorker(worker) ? worker : null,
      branchDefault: mode === "parallel" && validWorker(branch) ? branch : null,
      reviewChoice: !simple && review.enabled ? { provider: review.provider!, model: review.model, thinking: review.thinking! } : null,
      placement: placement ?? "wait",
    });
  };
  const modelFields = (label: string, pick: WorkerDraft | null, change: (pick: WorkerDraft) => void) => {
    const selected = currentCatalog?.models.find(m => m.id === pick?.model);
    return <View style={styles.box} testID={label === "구현 담당" ? "development-worker" : "development-branch-default"}>
      <Text style={styles.text}>{label}</Text>
      {line("모델", currentCatalog?.models.map(m => option(m.label, pick?.model === m.id,
        () => change({ provider: activeProvider!, model: m.id, thinking: m.thinkingOptions.length ? null : "" }), m.id)))}
      {selected && line("추론", pickerThinking(selected).map(t => option(t.label, pick?.thinking === t.id,
        () => change({ provider: activeProvider!, model: selected.id, thinking: t.id }), t.id || "none")))}
    </View>;
  };

  if (saved) return <Started selection={saved} theme={theme} />;
  const discussion = workflow.brainstorm || discussing;
  if (discussion && !transition) return <View style={styles.box}>
    <Text style={styles.text}>브레인스토밍 중</Text>
    {option("개발로 전환", false, () => setTransition(true))}
  </View>;
  return <View style={styles.box} testID="development-start">
    {!mode && <>
      <Text style={styles.text}>진행 방식을 선택하세요</Text>
      <View style={styles.row}>
        {!discussion && option("브레인스토밍", false, () => void submit(null))}
        {(["simple", "single", "parallel"] as const).map(m => option(modeNames[m], false, () => select(m)))}
      </View>
    </>}
    {mode && <>
      <Text style={styles.text}>{modeNames[mode]}</Text>
      <Text style={styles.text}>요청 범위</Text>
      <TextInput multiline accessibilityLabel="요청 범위" editable={!busy} value={scope} onChangeText={setDraftScope}
        style={[styles.choice, styles.text, { minHeight: 72, textAlignVertical: "top" }]} />
      {scope.trim().length > 16000 && <Text style={styles.todo}>요청 범위를 16,000자 이내로 줄여 주세요.</Text>}
      {mode === "simple" ? <Text style={styles.muted}>현재 대화의 담당자가 직접 구현하고 점검합니다.</Text> : <>
        {line("실행 위치", (["current", "separate"] as const).map(value => option(value === "current" ? "현재 대화" : "별도 구현 대화",
          value === location, () => { setLocation(value); setWorker(null); setBranch(null); }, value, value === "current" && !supported)))}
        {!supported && <Text style={styles.muted}>{support === "checking" && plannerProvider ? "현재 대화의 실행 권한을 확인하는 중…" : "현재 대화를 사용하려면 이 작업 폴더에 쓸 수 있는 권한과 제공자의 실행 기록을 모두 확인할 수 있어야 합니다."}</Text>}
        {location === "current" && <Text style={styles.muted}>고위험 작업은 구현에 참여하지 않은 다른 모델의 최종 검증을 받아야 완료할 수 있습니다.</Text>}
        {location === "separate" && mode === "parallel" && <Text style={styles.todo}>호스트가 구현 담당의 자식 실행 기록에서 갈래별 모델·추론과 변경 파일을 확인합니다. 실행 기록을 확인할 수 없으면 결과 검증에서 대기합니다.</Text>}
        {location === "separate" && line("구현 제품", (["codex", "claude"] as const).map(p => option(providerNames[p], p === provider,
          () => { setProvider(p); setWorker(null); setBranch(null); }, p)))}
        {location && activeProvider && <>
          {!currentCatalog && <Text style={styles.muted}>모델 목록을 불러오는 중…</Text>}
          {currentCatalog && (currentCatalog.error || !currentCatalog.models.length) && <View style={styles.box}>
            <Text style={styles.muted}>{currentCatalog.error ?? "선택할 수 있는 모델이 없습니다."}</Text>
            {option("목록 다시 읽기", false, () => setAttempt(n => n + 1))}
          </View>}
          {modelFields("구현 담당", worker, setWorker)}
          {mode === "parallel" && modelFields("모든 갈래의 하위 에이전트", branch, setBranch)}
        </>}
        <PlanReviewPicker workflow={workflow} theme={theme} approval={null} choice={review} onChoice={setReview}
          onComplete={setReviewReady} locked={false} disabled={busy} title="구현 전 계획 검증" />
        {line("다른 작업과 겹칠 때", (["worktree", "wait"] as const).map(p => option(placementNames[p], p === placement, () => setPlacement(p), p)))}
      </>}
      <View style={styles.row}>
        {action(busy ? "확인 중…" : "개발 시작", busy || !ready, confirm)}
        {option("취소", false, () => { select(null); setTransition(false); })}
      </View>
    </>}
    {!!message && <Text style={styles.muted}>{message}</Text>}
  </View>;
}
