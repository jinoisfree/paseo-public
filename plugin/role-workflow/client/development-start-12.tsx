import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { beginDevelopment, models, selectMode, selectPlanReview, type ExecutorModel, type workflowViewSchema } from "../shared/contracts";
import { BUILD_NAMES, METHOD_NAMES, startChoiceLabel, type StartChoice } from "../shared/development-start";
import { generalAgentLabel } from "../shared/general-agent";
import { HALT_TEXT, reviewProgress } from "../shared/plan-review";
import { pickerThinking } from "../shared/executor-picker";
import type { AdviceList } from "../shared/recommendation";
import { startFocus12, startMissing12, type StartFocus12Input, type StartPick } from "../shared/development-start-focus";
import { PlanReviewPicker, usePickerOptions, type ReviewChoice } from "./executor-picker";

type Workflow = z.input<typeof workflowViewSchema>;
type Theme = PluginHostProps["theme"];
type ModelPick = NonNullable<StartChoice["model"]>;
type Provider = ModelPick["provider"];
type PickDraft = Omit<ModelPick, "thinking"> & { thinking: string | null };
type SavedChoice = NonNullable<Workflow["startChoice"]>;
type Method = StartChoice["method"];
type Build = NonNullable<StartChoice["build"]>;
type Placement = StartChoice["placement"];

const providerNames: Record<Provider, string> = { claude: "Claude Code", codex: "Codex" };
const emptyReview: ReviewChoice = { enabled: null, provider: null, model: "", thinking: null };
const placementNames: Record<Placement, string> = { worktree: "별도 폴더에서 바로 시작", wait: "앞 작업이 끝나면 시작" };
const methodNotes: Record<Method, string> = {
  solo: "이 대화가 한 모델로 끝까지 합니다",
  parallel: "이 대화가 계획하고, 고른 모델의 하위 에이전트들이 동시에 구현합니다",
  cross: "계획 대화와 구현 대화가 주고받습니다",
};
const buildNotes: Record<Build, string> = {
  single: "구현 대화가 직접 구현합니다",
  parallel: "구현 대화가 자기와 같은 모델의 하위 에이전트로 동시에 구현합니다",
};
const ignore = () => {};

/** A box title with its number in front, larger than the title. */
function Heading({ n, title }: { n: number; title: string }) {
  return <Text><Text style={{ fontSize: 20, fontWeight: "700" }}>{`${n}. `}</Text><Text style={{ fontWeight: "700" }}>{title}</Text></Text>;
}

type ReviewDecision = "extra" | "unverified" | "renew" | "skip";
/** Plan review stages after which there is no review left to skip (design-stage3 B-7). */
const UNSKIPPABLE = ["done", "off", "unverified_approved"];

/**
 * The saved contract 12 choice. With plan review on it shows the progress, its error or stop reason, the user's exits at the
 * limit or a stop (one more review, a new reviewer conversation, going on without it) and '검증 건너뛰기' until the plan is
 * handed to the implementation (design-stage3 E-1).
 */
function Started12({ choice, workflow, theme, onChanged }: { choice: SavedChoice; workflow: Workflow; theme: Theme; onChanged: () => void }) {
  const choose = useRpc(selectPlanReview);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [confirmSkip, setConfirmSkip] = useState(false);
  const sending = useRef(false);
  const open = workflow.status !== "completed" && !workflow.retired;
  const review = choice.method !== "solo" && !!choice.review ? workflow.planReview : undefined;
  const limit = workflow.planReview?.stage === "limit" && open;
  const halt = limit ? workflow.planReview?.halt : undefined;
  const hold = workflow.heldApproval;
  // As the server refuses it: a plan already passed for the held plan (the stage alone when the view lacks either hash).
  const passed = review?.stage === "passed" && (!review.hash || !hold?.decisionHash || review.hash === hold.decisionHash);
  const skippable = !!review && open && !UNSKIPPABLE.includes(review.stage ?? "waiting_choice") && !passed;
  const { styles, option } = usePickerOptions(theme, busy, limit && hold ? "review-limit" : null);
  const muted = styles.muted;
  const decide = async (kind: ReviewDecision) => {
    if (sending.current || (kind !== "skip" && !hold)) return;
    sending.current = true;
    setBusy(true);
    try {
      const flag: Partial<Record<ReviewDecision, true>> = { [kind]: true };
      const result = await choose({ id: workflow.id, ...(hold ? { holdId: hold.id } : {}), enabled: true, ...flag });
      setMessage(result.detail);
      onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { sending.current = false; setBusy(false); setConfirmSkip(false); }
  };
  /** A plain button with its own testID, disabled while a choice is being sent. */
  const button = (text: string, testID: string, press: () => void) => (
    <Pressable accessibilityRole="button" disabled={busy} onPress={press} testID={testID} style={styles.choice}>
      <Text style={busy ? muted : styles.text}>{text}</Text>
    </Pressable>
  );
  const label = startChoiceLabel(choice);
  return <View style={{ gap: 5 }} testID="development-start-saved">
    <Text style={{ color: theme.colors.foreground }}>{label} · 시작 설정</Text>
    <Text selectable style={muted}>{choice.scope}</Text>
    {choice.model && <Text style={muted}>{choice.method === "parallel" ? "하위 에이전트" : choice.build === "parallel" ? "구현 담당·하위 에이전트" : "구현 담당"} · {generalAgentLabel(choice.model)}</Text>}
    {choice.method !== "solo" && <Text style={muted}>계획 검증 · {choice.review ? generalAgentLabel(choice.review) : "검증 안 함"}</Text>}
    {choice.method === "cross" && <Text style={muted}>다른 작업과 겹칠 때 · {placementNames[choice.placement]}</Text>}
    {choice.method !== "solo" && choice.review && workflow.planReview && <Text selectable style={muted} testID="start12-review-progress">
      {reviewProgress(workflow.planReview, { selection: workflow.reviewSelection, hasPlan: !!hold })}</Text>}
    {skippable && (confirmSkip
      ? <View style={{ gap: 6 }}>
        <Text style={styles.todo}>검증 없이 진행합니다. 푸시 승인 화면에 '검증 기록 없음'이 표시됩니다.</Text>
        <View style={styles.row}>
          {button("건너뛰기 확인", "start12-review-skip-confirm", () => void decide("skip"))}
          {button("취소", "start12-review-skip-cancel", () => setConfirmSkip(false))}
        </View>
      </View>
      : <View style={styles.row}>{button("검증 건너뛰기", "start12-review-skip", () => { setMessage(""); setConfirmSkip(true); })}</View>)}
    {!!workflow.reviewGaps?.length &&
      <Text selectable style={styles.todo} testID="start12-review-gaps">{`검증 기록 없음: ${workflow.reviewGaps.join(" / ")}`}</Text>}
    {/* A stop shows its error as the stop reason below, so it is not repeated here. */}
    {choice.method !== "solo" && choice.review && !!workflow.planReview?.error && !halt &&
      <Text selectable style={{ color: theme.colors.statusDanger ?? theme.colors.foreground }} testID="start12-review-error">{workflow.planReview.error}</Text>}
    {limit && <View style={{ gap: 6 }} testID="start12-review-limit">
      {halt
        ? <Text selectable style={styles.todo} testID="start12-review-halt">
          {`계획 검증을 확정하지 못했습니다: ${workflow.planReview?.error || (HALT_TEXT as Partial<Record<string, string>>)[halt] || "검증 결과를 확정할 수 없습니다."}`}</Text>
        : <Text style={styles.todo}>계획 검증 횟수를 모두 썼습니다. 검증을 한 번 더 받거나, 새 검증 대화로 다시 받거나, 검증 없이 계속할 수 있습니다.</Text>}
      {!hold && <Text style={muted}>보관된 계획을 확인하는 중…</Text>}
      <View style={styles.row}>
        {option("검증 1회 더", false, () => void decide("extra"), "extra", !hold, "review-limit")}
        {option("새 검증 대화로 다시", false, () => void decide("renew"), "renew", !hold, "review-limit")}
        {option("검증 없이 계속", false, () => void decide("unverified"), "unverified", !hold, "review-limit")}
      </View>
    </View>}
    {busy && <Text style={muted} testID="start12-review-busy">요청을 처리하는 중…</Text>}
    {!!message && <Text style={muted}>{message}</Text>}
  </View>;
}

type Props = { workflow: Workflow; theme: Theme; onChanged: () => void; advice?: AdviceList };

/** Resolve implementation recommendations against this form's current branch and live catalog only. */
export function startAdvice(advice: AdviceList | undefined, parents: Record<string, string | null | undefined>,
  models: ExecutorModel[] | undefined, picks: Record<string, string | undefined>) {
  if (!advice?.length) return;
  const result: AdviceList[number][] = [];
  for (const [group, selected] of Object.entries(parents)) {
    const rows = advice.filter(a => a.group === group);
    if (rows.length !== 1) return result;
    result.push(rows[0]!);
    if (rows[0]!.optionId !== selected) return result;
  }
  for (const [prefix, selected] of Object.entries(picks)) {
    const rows = advice.filter(a => a.group === `${prefix}-model`);
    if (rows.length !== 1) continue;
    const row = rows[0]!;
    const matches = models?.filter(m => row.optionId === "@only" || m.id === row.optionId);
    if (matches?.length !== 1) continue;
    const optionId = matches[0]!.id;
    result.push({ ...row, optionId });
    if (selected === optionId) result.push(...advice.filter(a => a.group === `${prefix}-thinking`));
  }
  return result.concat(advice.filter(a => a.group.startsWith("review-") || a.group === "placement"));
}

/** Contract 12 start screen: numbered boxes for 단독개발·병렬개발·교차개발, submitted once to `workflow.begin-development`. */
export function DevelopmentStart12(props: Props) {
  const { workflow } = props;
  if (workflow.startChoice) return <Started12 choice={workflow.startChoice} {...props} />;
  if (workflow.mode !== "undecided" || workflow.retired || workflow.status === "completed") return null;
  return <StartForm12 key={workflow.id} {...props} />;
}

function StartForm12({ workflow, theme, onChanged, advice }: Props) {
  const begin = useRpc(beginDevelopment), brainstorm = useRpc(selectMode), readModels = useRpc(models);
  const [method, setMethod] = useState<Method | null>(null);
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const scope = draftScope ?? workflow.startScope ?? "";
  const [build, setBuild] = useState<Build | null>(null);
  const [provider, setProvider] = useState<Provider | null>(null);
  const [model, setModel] = useState<PickDraft | null>(null);
  const [review, setReview] = useState(emptyReview);
  const [reviewModelReady, setReviewModelReady] = useState(false);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [saved, setSaved] = useState<StartChoice | null>(null);
  const [discussing, setDiscussing] = useState(false);
  const [transition, setTransition] = useState(false);
  const [catalog, setCatalog] = useState<{ provider: Provider; models: ExecutorModel[]; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const plannerProvider = workflow.plannerAgent?.provider ?? null;
  const activeProvider = method === "parallel" ? plannerProvider : method === "cross" ? provider : null;
  useEffect(() => {
    if (!activeProvider) return;
    let live = true;
    setCatalog(null);
    readModels({ provider: activeProvider }).then(result => {
      if (live) setCatalog({ ...result, provider: activeProvider });
    }).catch(error => {
      if (live) setCatalog({ models: [], error: String(error), provider: activeProvider });
    });
    return () => { live = false; };
  }, [activeProvider, attempt, readModels]);
  const currentCatalog = catalog?.provider === activeProvider ? catalog : null;
  const listed = (pick: PickDraft | null) => !!pick && pick.provider === activeProvider && !currentCatalog?.error
    ? currentCatalog?.models.find(m => m.id === pick.model) : undefined;
  const validModel = (pick: PickDraft | null): pick is ModelPick => pickerThinking(listed(pick)).some(t => t.id === pick?.thinking);
  const scopeOk = !!scope.trim() && scope.trim().length <= 16000;
  const delegated = method === "parallel" || method === "cross";
  const reviewComplete = review.enabled === false || (review.enabled === true && reviewModelReady);
  // What each box needs before it reads '선택됨'.
  const done = {
    method: !!method && scopeOk,
    build: build !== null,
    model: validModel(model),
    review: review.enabled !== null,
    reviewModel: reviewComplete,
  };
  const before = done.method && (method === "solo" || (done.model && reviewComplete && (method !== "cross" || done.build)));
  const ready = before && (method !== "cross" || !!placement);
  const startPick = (pick: PickDraft | null): StartPick | null => {
    if (!pick) return null;
    const row = listed(pick);
    return { model: pick.model, thinking: pick.thinking, modelListed: !!row, thinkingListed: pickerThinking(row).some(t => t.id === pick.thinking) };
  };
  const focusInput: StartFocus12Input = {
    busy, method, scopeOk, build, provider: activeProvider,
    catalog: !activeProvider ? "idle" : !currentCatalog ? "loading" : currentCatalog.error || !currentCatalog.models.length ? "error" : "ready",
    model: startPick(model),
    review: { enabled: review.enabled, provider: review.provider, model: review.model, thinking: review.thinking, complete: reviewComplete },
    placement,
  };
  const missing = startMissing12(focusInput);
  const discussion = workflow.brainstorm || discussing;
  const activeAdvice = discussion && !transition
    ? advice?.filter(a => a.group === "start-transition").map(a => ({ ...a, group: "start-method" }))
    : startAdvice(advice, {
      "start-method": method,
      ...(method === "cross" ? { "start-build": build, "model-provider": provider } : {}),
    }, currentCatalog?.error ? undefined : currentCatalog?.models, { model: model?.model });
  const { styles, line, option, zone, action, emphasize } = usePickerOptions(theme, busy, startFocus12(focusInput), activeAdvice);
  const scopeEmphasis = emphasize("start-scope", false, busy);
  const onReviewModel = useCallback((complete: boolean) => setReviewModelReady(complete), []);

  /** A new method clears every choice below it; the typed scope stays. */
  const choose = (value: Method | null) => {
    setMethod(value); setMessage(""); setBuild(null); setProvider(null); setModel(null);
    setReview(emptyReview); setReviewModelReady(false); setPlacement(null);
  };
  const submit = async (choice: StartChoice | null) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const result = choice
        ? await begin({ id: workflow.id, choice })
        : await brainstorm({ id: workflow.id, mode: "brainstorm" });
      setMessage(result.detail);
      if (result.ok) {
        if (choice) setSaved(choice);
        else setDiscussing(true);
      }
      onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { submitting.current = false; setBusy(false); }
  };
  const confirm = () => {
    if (!ready || !method) return;
    const picked = delegated && validModel(model) ? { provider: model.provider, model: model.model, thinking: model.thinking } : null;
    void submit({
      version: 12, method,
      build: method === "cross" ? build : null,
      model: picked,
      review: delegated && review.enabled ? { provider: review.provider!, model: review.model, thinking: review.thinking! } : null,
      placement: method === "cross" ? placement! : "wait",
      scope: scope.trim(), requestId: workflow.id,
    });
  };

  if (saved) return <Started12 choice={saved} workflow={workflow} theme={theme} onChanged={onChanged} />;
  if (discussion && !transition) return <View style={styles.box}>
    <Text style={styles.text}>브레인스토밍 중</Text>
    {option("개발로 전환", false, () => setTransition(true), "develop", false, "start-method")}
  </View>;

  // Boxes that are not shown take no number: the visible ones are numbered in screen order.
  const shown = { build: method === "cross", model: delegated, review: delegated, reviewModel: delegated && review.enabled === true };
  let n = 0;
  const num = {
    method: ++n,
    build: shown.build ? ++n : 0,
    model: shown.model ? ++n : 0,
    review: shown.review ? ++n : 0,
    reviewModel: shown.reviewModel ? ++n : 0,
    start: ++n,
  };
  const status = (value: boolean) => value ? "선택됨" : "선택 필요";
  // The start box has a choice of its own only in 교차개발 until the placement is picked; otherwise it waits on the boxes above.
  const startChoosing = method === "cross" && !placement;
  const startDone = !startChoosing && before;
  const startStatus = startChoosing ? "선택 필요" : before ? "준비됨" : "앞 상자를 먼저 고르세요";
  const noted = (key: string, button: ReactNode, note: string) => <View key={key} style={{ gap: 2, maxWidth: 260 }}>
    {button}<Text style={styles.muted}>{note}</Text>
  </View>;

  return <View style={styles.box} testID="development-start">
    {zone("start12-box-method", <Heading n={num.method} title="진행 방식" />, done.method, <>
      <View style={styles.row}>
        {!discussion && option("브레인스토밍", false, () => void submit(null), "brainstorm", false, "start-method")}
        {(["solo", "parallel", "cross"] as const).map(m => noted(m,
          option(METHOD_NAMES[m], method === m, () => { if (method !== m) choose(m); }, m, false, "start-method"), methodNotes[m]))}
      </View>
      {method && <>
        <Text style={styles.text}>요청 범위</Text>
        <TextInput multiline accessibilityLabel="요청 범위" editable={!busy} value={scope} onChangeText={setDraftScope}
          testID={scopeEmphasis.testID}
          style={[styles.choice, styles.text, { minHeight: 72, textAlignVertical: "top" }, scopeEmphasis.style]} />
        {scope.trim().length > 16000 && <Text style={styles.todo}>요청 범위를 16,000자 이내로 줄여 주세요.</Text>}
      </>}
    </>, status(done.method))}
    {shown.build && zone("start12-box-build", <Heading n={num.build} title="구현 방식" />, done.build, <View style={styles.row}>
      {(["single", "parallel"] as const).map(b => noted(b,
        option(BUILD_NAMES[b], build === b, () => setBuild(b), b, false, "start-build"), buildNotes[b]))}
    </View>, status(done.build))}
    {shown.model && zone("start12-box-model", <Heading n={num.model} title="구현 모델" />, done.model, <>
      {method === "parallel" ? <>
        {plannerProvider
          ? <Text style={styles.muted}>{`제품: ${providerNames[plannerProvider]}(이 대화와 같은 제품)`}</Text>
          // Without the conversation's product no sub-agent model can be picked; the other methods stay open.
          : <Text style={styles.todo}>이 대화의 제품을 확인하지 못했습니다. 잠시 뒤 다시 열거나 단독개발·교차개발을 고르세요.</Text>}
        <Text style={styles.muted}>하위 에이전트 모델·추론을 하나 고르면 모든 갈래에 적용합니다.</Text>
      </> : <>
        {line("제품", (["codex", "claude"] as const).map(p => option(providerNames[p], p === provider,
          () => { if (p !== provider) { setProvider(p); setModel(null); } }, p, false, "model-provider")))}
        {build === "parallel" && <Text style={styles.muted}>구현 대화의 하위 에이전트도 같은 모델·추론을 씁니다.</Text>}
      </>}
      {activeProvider && <>
        {!currentCatalog && <Text style={styles.muted}>모델 목록을 불러오는 중…</Text>}
        {currentCatalog && (currentCatalog.error || !currentCatalog.models.length) && <View style={styles.box}>
          <Text style={styles.muted}>{currentCatalog.error ?? "선택할 수 있는 모델이 없습니다."}</Text>
          {option("목록 다시 읽기", false, () => setAttempt(a => a + 1), "목록 다시 읽기", false, "start-catalog-retry")}
        </View>}
        {line("모델", currentCatalog?.error ? [] : currentCatalog?.models.map(m => option(m.label, model?.model === m.id,
          () => setModel({ provider: activeProvider, model: m.id, thinking: m.thinkingOptions.length ? null : "" }), m.id, false, "model-model")))}
        {listed(model) && line("추론", pickerThinking(listed(model)).map(t => option(t.label, model?.thinking === t.id,
          () => setModel({ provider: activeProvider, model: model!.model, thinking: t.id }), t.id || "none", false, "model-thinking")))}
      </>}
    </>, status(done.model))}
    {shown.review && <PlanReviewPicker workflow={workflow} theme={theme} approval={null} choice={review} onChoice={setReview}
      onComplete={ignore} locked={false} disabled={busy} title={<Heading n={num.review} title="검증" />} emphasize={emphasize}
      part="toggle" zoneTestID="start12-box-review" advice={activeAdvice} />}
    {shown.reviewModel && <PlanReviewPicker workflow={workflow} theme={theme} approval={null} choice={review} onChoice={setReview}
      onComplete={onReviewModel} locked={false} disabled={busy} title={<Heading n={num.reviewModel} title="검증 모델" />} emphasize={emphasize}
      part="model" zoneTestID="start12-box-review-model" advice={activeAdvice} />}
    {zone("start12-box-start", <Heading n={num.start} title="시작" />, startDone, <>
      {method === "cross"
        ? line("다른 작업과 겹칠 때", (["worktree", "wait"] as const).map(p => option(placementNames[p], p === placement, () => setPlacement(p), p, false, "placement")))
        : method && <Text style={styles.muted}>같은 폴더에서 다른 대화가 쓰는 중이면 끝난 뒤 시작합니다.</Text>}
      {!busy && !ready && missing.length > 0 && <Text style={styles.todo} testID="start-missing">{`먼저 고를 것: ${missing.join(", ")}`}</Text>}
      <View style={styles.row}>
        {action(busy ? "확인 중…" : "개발 시작", busy || !ready, confirm, "primary")}
        {method && option("취소", false, () => { choose(null); setTransition(false); })}
      </View>
      {!!message && <Text style={styles.muted}>{message}</Text>}
    </>, startStatus)}
  </View>;
}
