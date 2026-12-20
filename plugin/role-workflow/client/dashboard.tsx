import { reviewProgress } from "../shared/plan-review";
import { selectionStageLabel } from "../shared/executor-selection";
import { picksExecutor } from "../shared/executor-picker";
import { DevelopmentStart } from "./development-start";
import { startChoiceLabel } from "../shared/development-start";
import { ExecutorPicker } from "./executor-picker";
import { ExecutorCoordinationCard, coordinationIdentity, coordinationPublication } from "./executor-coordination-card";
import { FollowUpCard } from "./follow-up-card";
import { generalAgentLabel } from "../shared/general-agent";
import { capabilities, screenStart } from "../shared/capabilities";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  status,
  configure,
  forgetProject,
  control,
  setRepositories,
  setProgress,
  testNotification,
  models,
  type RecoveryDiagnostic,
  type RuntimeCopyStatus,
  type Settings,
} from "../shared/contracts";

import { useControlFeedback } from "./control-feedback";
import { settingsValuesSchema } from "../shared/settings-schema";
import { resumeResult } from "../shared/resume";
import { federateLocked } from "../shared/chat-command";
import { ArchivePanel } from "./archive-panel";
import { ManagedPushPanel, useManagedPushFocus } from "./managed-push-panel";
import { executorDefaults, type WorkflowProvider } from "../shared/assignment";
import { selectedModel, selectExecutorModel } from "../shared/model-selection";
import {
  abandonable,
  visibleWorkflows as selectWorkflows,
  workflowLabel,
  type WorkflowFilter,
} from "../shared/workflow-list";

const modeNames = { federated: "연합개발", general: "일반개발", undecided: "방식 미선택" };
const selectedState = { selected: true };
const unselectedState = { selected: false };
const unconfirmedRecovery = new Set([
  "receipt-missing", "turn-ambiguous", "completion-unproven", "history-incomplete", "read-failed",
  "manual-turn-unattributed", "later-turn",
]);
const recoveryMetrics = [
  ["unattended", "방치"],
  ["duplicate", "중복 실행"],
  ["manuallyRedelivered", "수동 재전달"],
] as const;

const ABANDON_WARNING =
  "파일과 커밋은 그대로 남습니다. 이 작업 기록은 보관되고 되살릴 수 없습니다. 이 작업의 대화나 하위 에이전트가 아직 실행 중이면 먼저 멈춘 뒤 그만두세요.";

/** design-stage3 D-2·E-3: the user's exits from a stopped delivery, each confirmed in place except the answer. */
type StopExit = "resend_anyway" | "accept_result" | "answer_executor" | "accept_plan_response" | "replan";
const STOP_EXITS: Record<StopExit, { label: string; testID: string; warning: string; done: string }> = {
  resend_anyway: { label: "다시 보내기(중복될 수 있음)", testID: "workflow-resend-anyway", done: "구현 지시를 다시 보냈습니다.",
    warning: "구현 대화가 그 지시를 이미 받아 실행했다면 같은 작업이 두 번 실행될 수 있습니다. 구현 대화의 마지막 응답을 먼저 확인하세요." },
  accept_result: { label: "받은 것으로 보고 계속", testID: "workflow-accept-result", done: "구현 대화의 마지막 응답을 결과로 받았습니다.",
    warning: "구현 대화의 마지막 응답을 이 지시의 결과로 계획 담당에게 넘깁니다. 다른 지시에 대한 응답이면 잘못된 결과가 검토됩니다." },
  answer_executor: { label: "구현 담당에게 답 보내기", testID: "workflow-executor-answer", warning: "", done: "구현 담당에게 답을 보냈습니다." },
  accept_plan_response: { label: "보존한 계획 응답으로 계속", testID: "workflow-accept-plan-response", done: "보존한 계획 응답을 받았습니다.",
    warning: "보존한 응답이 마지막 지시에 대한 계획 담당의 답이 맞을 때만 고르세요." },
  replan: { label: "계획 다시 요청", testID: "workflow-replan", done: "계획을 다시 요청했습니다.",
    warning: "보존한 계획 응답을 버리고 계획 담당에게 계획을 다시 요청합니다." },
};
const RESULT_WAIT_REASONS: Record<string, string> = {
  "receipt-missing": "대화 기록에 지시가 없음",
  "read-failed": "기록 조회 실패",
  "history-incomplete": "기록을 끝까지 읽지 못함",
  "turn-ambiguous": "같은 지시의 응답이 여럿",
  "completion-unproven": "완료를 증명하지 못함",
};

/** An empty or non-numeric entry stays invalid instead of silently becoming 0. */
const typedNumber = (value: string) => (value.trim() === "" ? NaN : Number(value));

function recoveryDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
}

function recoveryMetric(events: RecoveryDiagnostic[], metric: typeof recoveryMetrics[number][0]) {
  const measured = events.filter(event => event.observationKnown?.[metric] ?? event[metric]);
  const count = measured.filter(event => event[metric] && (metric !== "unattended" || !event.closed)).length;
  return `${measured.length ? `${count}건` : "미측정"} (측정 ${measured.length}건 · 미확인 ${events.length - measured.length}건)`;
}

function runtimeCopyReason(copy: RuntimeCopyStatus, reason: RuntimeCopyStatus["reasons"][number]) {
  switch (reason) {
    case "branch": return copy.branch ? `main 대신 ${copy.branch} 브랜치 사용 중` : "브랜치에 연결되지 않은 HEAD";
    case "dirty": return `추적 파일 ${copy.dirty}개 수정`;
    case "ahead": return `origin/main에 없는 커밋 ${copy.ahead}개`;
    case "worktrees": return `연결 worktree ${copy.worktrees}개`;
  }
}

export function Dashboard({ theme, navigation, params }: PluginScreenProps) {
  const openedAgent = useRef("");
  useEffect(() => {
    const agentId = params?.agentId;
    if (!agentId || !navigation || openedAgent.current === agentId) return;
    openedAgent.current = agentId;
    navigation.openAgent({agentId});
  }, [navigation, params?.agentId]);
  const read = useRpc(status),
    write = useRpc(configure),
    forget = useRpc(forgetProject),
    act = useRpc(control),
    saveRepositories = useRpc(setRepositories),
    saveProgress = useRpc(setProgress),
    testPush = useRpc(testNotification),
    readModels = useRpc(models);
  // What the user typed into a settings field, kept as text until saved or read again (a number field never shows NaN).
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [filter, setFilter] = useState<WorkflowFilter>("all");
  const [focusedWorkflow, setFocusedWorkflow] = useState<string | undefined>(params?.workflowId);
  useEffect(() => setFocusedWorkflow(params?.workflowId), [params?.workflowId]);
  const executorAgentId = params?.executorAgentId;
  const [executorProvider, setExecutorProvider] = useState<WorkflowProvider>("codex");
  const [catalogs, setCatalogs] = useState<Record<WorkflowProvider, RpcOutput<typeof models>>>({
    codex: { models: [], error: null },
    claude: { models: [], error: null },
  });
  const catalog = catalogs[executorProvider];
  const [data, setData] = useState<RpcOutput<typeof status> | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const execution = executorDefaults(draft, executorProvider);
  const [error, setError] = useState("");
  // A failed poll clears itself on the next success; action errors stay until dismissed.
  const draftLoaded = useRef(false);
  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const [loadError, setLoadError] = useState("");
  const loads = useRef({ started: 0, applied: 0 });
  const [notice, setNotice] = useState("");
  useControlFeedback(setNotice);
  const [pending, setPending] = useState(false);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [repositoryDrafts, setRepositoryDrafts] = useState<Record<string, string>>({});
  const [repositoryOpen, setRepositoryOpen] = useState<Record<string, boolean>>({});
  const workflows = data?.workflows ?? [];
  const pushFocus = useManagedPushFocus();
  // '/federate 로 연합개발 전환' is offered only while some task can still take it (chatFederate's own condition).
  const convertible = workflows.some(w => !screenStart(w) && w.mode !== "federated" && !federateLocked(w));
  const visibleWorkflows = selectWorkflows(workflows, executorAgentId ? "all" : filter).filter(
    w => (!focusedWorkflow || w.id === focusedWorkflow) && (!executorAgentId || w.executeAgentId === executorAgentId),
  ).sort(
    (left, right) => Number(right.id === pushFocus.id) - Number(left.id === pushFocus.id),
  );
  const recoveryEvents = visibleWorkflows.flatMap(({ recoveryDiagnostics }) => {
    if (!recoveryDiagnostics) return [];
    const { current, recent } = recoveryDiagnostics;
    const unique = new Map(recent.map((event) => [event.eventKey, event]));
    if (current) unique.set(current.eventKey, current);
    return [...unique.values()];
  });
  const receivedEvents = recoveryEvents.filter((event): event is RecoveryDiagnostic & { receivedAt: number } => event.receivedAt !== null);
  const coveredWorkflows = visibleWorkflows.filter((row) => row.recoveryDiagnostics !== undefined).length;
  const averageRecovery = receivedEvents.length
    ? recoveryDuration(receivedEvents.reduce((sum, event) => sum + Math.max(0, event.receivedAt - event.observedAt), 0) / receivedEvents.length)
    : null;
  const c = theme.colors;
  const s = useMemo(
    () => ({
      text: { color: c.foreground },
      muted: { color: c.foregroundMuted },
      error: { color: c.statusDanger },
      success: { color: c.statusSuccess },
      input: {
        color: c.foreground,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 10,
        minWidth: 100,
      },
      button: {
        padding: 10,
        borderRadius: 6,
        backgroundColor: c.surface2,
        opacity: pending ? 0.5 : 1,
      },
      content: { padding: 20, gap: 16 },
      spacing: { gap: 8 },
      surface: { backgroundColor: c.surface0 },
      heading: { color: c.foreground, fontSize: 22, fontWeight: "600" as const },
      title: { color: c.foreground, fontSize: 17, fontWeight: "600" as const },
      card: { gap: 10, padding: 14, borderWidth: 1, borderColor: c.border, borderRadius: 8 },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
    }),
    [c, pending],
  );
  const choiceStyles = useMemo(
    () => ({
      selected: [s.button, { borderWidth: 1, borderColor: c.foreground }],
      unselected: [s.button, { borderWidth: 1, borderColor: c.border }],
    }),
    [s.button, c.foreground, c.border],
  );
  const followUpButtons = useMemo(() => ({ button: choiceStyles.unselected, text: s.text }), [choiceStyles.unselected, s.text]);
  const load = useCallback(async () => {
    // A slow response must not overwrite a newer one that already arrived.
    const sequence = ++loads.current.started;
    try {
      const next = await read({});
      if (sequence < loads.current.applied) return;
      loads.current.applied = sequence;
      setData(next);
      setLoadError("");
      if (next.settings && !next.error && !draftLoaded.current) {
        draftLoaded.current = true;
        setDraft(next.settings);
        setDraftRevision(next.settingsRevision);
      }
    } catch (e) {
      if (sequence < loads.current.applied) return;
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [read]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (!pushFocus.id) return;
    setFilter("all");
    void load();
  }, [pushFocus, load]);
  const loadModels = useCallback(async () => {
    await Promise.all(
      (["codex", "claude"] as const).map(async (provider) => {
        let result: RpcOutput<typeof models>;
        try {
          result = await readModels({ provider });
        } catch {
          result = {
            models: [],
            error: "모델 목록을 불러오지 못했습니다. 직접 입력할 수 있습니다.",
          };
        }
        setCatalogs((previous) => ({ ...previous, [provider]: result }));
      }),
    );
  }, [readModels]);
  useEffect(() => {
    if (settingsOpen) void loadModels();
  }, [loadModels, settingsOpen]);
  function thinkingOptions(value: string) {
    return selectedModel(catalog.models, value)?.thinkingOptions ?? [];
  }
  function modelChoice(label: string, value: string, selected: boolean, onPress: () => void) {
    return (
      <Pressable
        key={value}
        accessibilityRole="button"
        accessibilityState={selected ? selectedState : unselectedState}
        disabled={pending}
        onPress={onPress}
        style={selected ? choiceStyles.selected : choiceStyles.unselected}
      >
        <Text style={s.text}>
          {selected ? "✓ " : ""}
          {label}
        </Text>
      </Pressable>
    );
  }
  const run = useCallback(
    async (work: () => Promise<unknown>, success: string) => {
      setPending(true);
      setError("");
      setNotice("");
      try {
        await work();
        if (success) setNotice(success);
        await load();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setPending(false);
      }
    },
    [load],
  );
  function setMessage(id: string, value: string) {
    setMessages((previous) => ({ ...previous, [id]: value }));
  }
  function resume(id: string) {
    void run(async () => {
      resumeResult(await act({ id, action: "resume", message: messages[id] ?? "" }));
      setMessage(id, "");
    }, "작업을 재개했습니다.");
  }
  const button = useCallback(
    (title: string, onPress: () => void, id?: string, unavailable = false, danger = false) => {
      return (
        <Pressable
          testID={id}
          accessibilityRole="button"
          disabled={pending || unavailable}
          onPress={onPress}
          style={s.button}
        >
          <Text style={danger ? s.error : s.text}>{title}</Text>
        </Pressable>
      );
    },
    [pending, s.button, s.text, s.error],
  );
  // A task row's own abandon step: "confirm" while asking, then the server's answer or the error.
  const [abandoning, setAbandoning] = useState<Record<string, "confirm" | { text: string; failed: boolean }>>({});
  async function abandon(id: string) {
    setPending(true);
    try {
      const result = await act({ id, action: "abandon", message: "" });
      setAbandoning((previous) => ({ ...previous, [id]: { text: result.detail, failed: false } }));
      // The row leaves the active list once the server archives it, so the answer is kept as the notice too.
      if (result.detail) setNotice(result.detail);
      await load();
    } catch (e) {
      setAbandoning((previous) => ({ ...previous, [id]: { text: e instanceof Error ? e.message : String(e), failed: true } }));
      await load();
    } finally {
      setPending(false);
    }
  }
  function abandonControls(id: string) {
    const step = abandoning[id];
    const close = () => setAbandoning(({ [id]: _closed, ...rest }) => rest);
    return (
      <>
        {step === "confirm" ? (
          <>
            <Text style={s.error}>{ABANDON_WARNING}</Text>
            <View style={s.row}>
              {button("그만두기 확인", () => void abandon(id), "workflow-abandon-confirm", false, true)}
              {button("취소", close, "workflow-abandon-cancel")}
            </View>
          </>
        ) : (
          button("작업 그만두기", () => setAbandoning((previous) => ({ ...previous, [id]: "confirm" })), "workflow-abandon", false, true)
        )}
        {step && step !== "confirm" && (
          <Text testID="workflow-abandon-result" style={step.failed ? s.error : s.muted}>{step.text}</Text>
        )}
      </>
    );
  }
  function startModeChoice(settings: Settings) {
    if (settings.askMode) return null;
    return (
      <>
        <Text style={s.text}>모드 질문을 껐을 때 새 대화의 진행 방식</Text>
        <View style={s.row}>
          {modelChoice("일반개발", "general", settings.defaultMode === "general", () =>
            setDraft({ ...settings, defaultMode: "general" }),
          )}
          {modelChoice("연합개발", "federated", settings.defaultMode === "federated", () =>
            setDraft({ ...settings, defaultMode: "federated" }),
          )}
        </View>
      </>
    );
  }
  function archivePanel() {
    return (
      <ArchivePanel
        archives={data?.archives}
        styles={s}
        button={button}
        run={run}
        notice={setNotice}
        error={setError}
      />
    );
  }
  function archiveSettings(settings: Settings) {
    return (
      <>
        <Text style={s.text}>마지막 대화 활동 후 보관 유예 (일)</Text>
        {typedField(
          "보관 유예 일수",
          String(settings.archiveAfterDays),
          (value) => setDraft({ ...settings, archiveAfterDays: /^\d+$/.test(value) ? Number(value) : NaN }),
          "workflow-archive-days",
        )}
        <Text style={s.muted}>
          🔵 푸시는 유예 뒤 자동 보관합니다. 🟢 완료는 아래 완료 정리 버튼으로 보관합니다. 고정한
          작업과 응답·권한·질문 대기 중인 작업은 보존합니다.
        </Text>
      </>
    );
  }
  // A planner that never received an executor can go back to working alone.
  function projectChoices() {
    return (
      <>
        {Object.entries(data?.projects ?? {}).map(([cwd, saved]) => (
          <View key={cwd} style={s.spacing}>
            <Text selectable style={s.text}>
              {cwd}
            </Text>
            <Text style={s.muted}>
              {saved.mode === "general" ? "일반개발" : "연합개발"}
              {saved.general ? ` · 구현: ${generalAgentLabel(saved.general)}` : ""}
              {saved.codex
                ? ` · GPT 실행: ${saved.codex.model} (${saved.codex.thinking || "기본 추론"})`
                : ""}
              {saved.claude
                ? ` · Claude 실행: ${saved.claude.model} (${saved.claude.thinking || "기본 추론"})`
                : ""}
            </Text>
            {button(
              "이 프로젝트 선택 초기화",
              () => void run(() => forget({ cwd }), "프로젝트 시작 설정을 초기화했습니다."),
            )}
          </View>
        ))}
      </>
    );
  }
  function settingsPanel() {
    if (!draft || !settingsOpen) return null;
    const saved = loadError || data?.error ? null : data?.settings;
    const override = data?.startContractOverride;
    const startChoices = [["current", "기존 방식(진행 방식 질문)"], ["12", "새 시작 화면(단독·병렬·교차개발)"]] as const;
    return (
      <View style={s.card}>
        <Text style={s.muted}>새 일반개발은 최초 설정으로 직접 작업합니다. 새 연합개발은 제품·모델·추론 3질문을 한 호출에 함께 표시하고 조합을 확인합니다. 실행 모델 질문 스위치는 기존 작업에만 적용됩니다. 자동 왕복 한도는 연합개발과 기존 역할 분리 작업에 적용됩니다.</Text>
        {button(
          `새 대화 자동 연결: ${draft.autoStart ? "켜짐" : "꺼짐"}`,
          () => setDraft({ ...draft, autoStart: !draft.autoStart }),
          "workflow-auto-start",
        )}
        <Text style={s.muted}>새 작업 시작 방식 (이미 시작한 작업은 그대로)</Text>
        {startChoices.map(([value, label]) => (
          <View key={value}>{button(`${draft.startContract === value ? "✓ " : ""}${label}`, () => setDraft({ ...draft, startContract: value }), `workflow-start-contract-${value}`)}</View>
        ))}
        {saved ? <>
          <Text style={s.muted}>
            저장된 설정 · 자동 연결 {saved.autoStart ? "켜짐" : "꺼짐"} · {startChoices.find(([value]) => value === saved.startContract)?.[1]}
          </Text>
          {(saved.startContract !== draft.startContract || saved.autoStart !== draft.autoStart) &&
            <Text style={s.muted}>위 선택은 저장된 설정과 다릅니다.</Text>}
          <Text style={s.muted}>
            {override === undefined ? "데몬 우선 설정을 확인할 수 없습니다."
              : override === null ? "데몬 우선 설정이 없습니다."
              : `자동 연결 시 데몬 설정(계약 ${override})이 저장된 시작 방식보다 우선합니다.`}
          </Text>
        </> : <Text style={s.muted}>저장된 시작 설정을 확인할 수 없습니다.</Text>}
        <Text style={s.muted}>같은 폴더에 다른 작업이 있을 때</Text>
        {([["ask", "매번 묻기"], ["worktree", "항상 따로 작업 공간"], ["wait", "항상 기다리기"]] as const).map(([value, label]) => (
          <View key={value}>{button(`${draft.executorPlacement === value ? "✓ " : ""}${label}`, () => setDraft({ ...draft, executorPlacement: value }))}</View>
        ))}
        {(
          [
            ["notifyPermission", "권한 요청 알림"],
            ["notifyStopped", "작업 중단 알림"],
            ["autoResumeQuota", "일반·연합개발 사용 한도 자동 재개"],
            ["autoResumeTransient", "일시 오류 자동 재개"],
            ["autoApproveFollowUpScope", "검증 통과한 범위 밖 후속 계획 자동 승인"],
            ["shellPushGuard", "에이전트 셸 git push 차단"],
            ["notifyCompleted", "작업 완료 알림"],
            ["koreanTitle", "한글 제목"],
            ["titleMarker", "제목 상태 색 표식"],
            ["askMode", "모드 질문"],
            ["askExecutorModel", "이전 작업의 실행 모델 질문"],
            ["rememberProjectChoices", "프로젝트별 선택 재사용"],
            ["autoArchivePushed", "🔵 푸시 작업 자동 보관"],
            ["autoArchiveWorktree", "푸시 후 따로 작업 공간 자동 정리"],
            ["autoPinStarted", "📌 새 작업 시작 시 상단 고정"],
            ["autoPinPushed", "🔵 푸시 완료 시 확인할 때까지 상단 고정"],
          ] as const
        ).map(([key, label]) => (
          <View key={key}>
            {button(`${label}: ${draft[key] ? "켜짐" : "꺼짐"}`, () =>
              setDraft({ ...draft, [key]: !draft[key] }),
            )}
          </View>
        ))}
        <Text style={s.muted}>
          모드 질문을 켜면 새 대화마다 일반개발·연합개발을 선택합니다. 저장된 모델·추론은
          재사용하며, 저장된 진행 방식은 모드 질문을 끈 경우에만 자동 적용합니다.
        </Text>
        {startModeChoice(draft)}
        {archiveSettings(draft)}
        <Text style={s.muted}>
          새 작업 시작 고정은 자동으로 해제하지 않습니다. 직접 풀면 다시 고정하지 않으며, 고정 중인
          작업은 자동 보관에서 제외됩니다.
        </Text>
        <Text style={s.muted}>
          푸시 완료 작업은 [PUSH]로 표시하고 상단에 고정합니다. 직접 고정을 해제해도 푸시 표시는
          유지하며, 같은 커밋은 다시 고정하지 않습니다. 새 단계에서는 푸시 완료로 추가한 고정만
          해제하고 이전 푸시 기록을 보존합니다.
        </Text>
        <Text style={s.text}>등록된 휴대폰 {data?.devices ?? 0}대</Text>
        {button(
          "테스트 알림 보내기",
          () =>
            void run(async () => {
              const result = await testPush({});
              const message = `전송 대상 ${result.tokens}대 · HTTP ${result.status ?? "없음"}${result.error ? ` · ${result.error}` : ""}`;
              if (!result.ok) throw new Error(message);
              setNotice(message);
              return result;
            }, ""),
        )}
        {button(`Codex 압축: ${draft.codexCompression === "native" ? "Codex 자체 압축 사용" : "플러그인 기준 사용 (이전 설정 호환)"}`, () =>
          setDraft({ ...draft, codexCompression: draft.codexCompression === "native" ? "threshold" : "native" }),
        )}
        <Text style={s.muted}>자체 압축 모드는 Codex의 네이티브 상한·자동 압축·명시적 /compact를 보존하고 플러그인 선제 압축만 끕니다.</Text>
        <Text style={s.text}>기존 공통 압축 기준 (%) · Claude 별도 정책 꺼짐 / 이전 Codex 호환 모드</Text>
        {typedField(
          "기존 공통 압축 기준",
          String(Math.round(draft.threshold * 100)),
          (value) => setDraft({ ...draft, threshold: typedNumber(value) / 100 }),
          "workflow-threshold",
        )}
        {button(`Claude 별도 압축 정책: ${draft.claudeCompression ? "켜짐" : "꺼짐"}`, () =>
          setDraft({ ...draft, claudeCompression: draft.claudeCompression ? null : {
            threshold: draft.threshold,
            oneMillionTokenLimit: Math.round(1_000_000 * draft.threshold),
          } }),
        )}
        {draft.claudeCompression && <>
          <Text style={s.text}>Claude 1,000,000 컨텍스트의 압축 사용 토큰</Text>
          {typedField("Claude 1M 압축 토큰", String(draft.claudeCompression.oneMillionTokenLimit), value =>
            setDraft({ ...draft, claudeCompression: { ...draft.claudeCompression!, oneMillionTokenLimit: typedNumber(value) } }),
            "workflow-claude-million-tokens",
          )}
          <Text style={s.text}>그 외 Claude 컨텍스트 압축 기준 (%)</Text>
          {typedField("Claude 압축 비율", String(Math.round(draft.claudeCompression.threshold * 100)), value =>
            setDraft({ ...draft, claudeCompression: { ...draft.claudeCompression!, threshold: typedNumber(value) / 100 } }),
            "workflow-claude-threshold",
          )}
        </>}
        <Text style={s.muted}>
          {draft.claudeCompression
            ? `Claude 실제 용량이 정확히 1,000,000이면 ${draft.claudeCompression.oneMillionTokenLimit.toLocaleString("en-US")}토큰, 그 외 용량은 ${Math.round(draft.claudeCompression.threshold * 100)}%에서 압축합니다. ${draft.codexCompression === "native" ? "Codex는 자체 압축을 사용합니다." : `이전 Codex 역할 분리 작업은 ${Math.round(draft.threshold * 100)}% 기준을 사용합니다.`} 사용 토큰·용량이 없으면 Claude를 자동 압축하지 않습니다.`
            : "Claude도 기본 압축 기준을 사용합니다. 별도 정책을 끈 상태입니다."}
          {" "}Claude 자동 압축은 연합개발·역할 분리 작업과 신규 일반개발 단일 대화에 적용됩니다. 유휴 상태의 같은 대화에서만 압축하고 역할 전달·자동 계속 메시지를 만들지 않습니다.
        </Text>
        <Text style={s.text}>최대 계획·실행 반복 / 최대 자동 지시 수</Text>
        <Text style={s.muted}>같은 지시의 장애 재시도는 한 번만 계산합니다. 새 지시는 한도를 사용하며, 질문·승인·직접 정지는 자동으로 해제하지 않습니다.</Text>
        <View style={s.row}>
          {typedField("최대 반복 횟수", String(draft.maxCycles), (value) =>
            setDraft({ ...draft, maxCycles: typedNumber(value) }),
          )}
          {typedField("최대 자동 지시 수", String(draft.maxTurns), (value) =>
            setDraft({ ...draft, maxTurns: typedNumber(value) }),
          )}
        </View>
        <View style={s.row}>
          {modelChoice("GPT 구현 설정", "codex", executorProvider === "codex", () =>
            setExecutorProvider("codex"),
          )}
          {modelChoice("Claude 구현 설정", "claude", executorProvider === "claude", () =>
            setExecutorProvider("claude"),
          )}
        </View>
        <Text style={s.text}>
          실행 모델 ({executorProvider} 또는 {executorProvider}/모델 ID)
        </Text>
        {!!catalog.error && <Text style={s.error}>{catalog.error}</Text>}
        {button("모델 목록 새로고침", () => void loadModels())}
        <View style={s.row}>
          {modelChoice(
            "제공자 기본 모델",
            executorProvider,
            execution.model === executorProvider,
            () =>
              setDraft(
                selectExecutorModel(draft, executorProvider, catalog.models, executorProvider),
              ),
          )}
          {catalog.models.map((model) =>
            modelChoice(
              model.label,
              `${executorProvider}/${model.id}`,
              execution.model === `${executorProvider}/${model.id}`,
              () =>
                setDraft(
                  selectExecutorModel(
                    draft,
                    `${executorProvider}/${model.id}`,
                    catalog.models,
                    executorProvider,
                  ),
                ),
            ),
          )}
        </View>
        {field("실행 모델", execution.model, (value) =>
          setDraft(selectExecutorModel(draft, value, catalog.models, executorProvider)),
        )}
        <Text style={s.text}>실행 추론 정도 (비우면 모델 기본값)</Text>
        <View style={s.row}>
          {modelChoice("모델 기본값", "", execution.thinking === "", () =>
            setDraft({
              ...draft,
              [executorProvider === "claude" ? "claudeExecutorThinking" : "executorThinking"]: "",
            }),
          )}
          {thinkingOptions(execution.model).map((option) =>
            modelChoice(
              `${option.label}${option.isDefault ? " (기본)" : ""}`,
              option.id,
              execution.thinking === option.id,
              () =>
                setDraft({
                  ...draft,
                  [executorProvider === "claude" ? "claudeExecutorThinking" : "executorThinking"]:
                    option.id,
                }),
            ),
          )}
        </View>
        {field("실행 추론 정도", execution.thinking, (value) =>
          setDraft({
            ...draft,
            [executorProvider === "claude" ? "claudeExecutorThinking" : "executorThinking"]: value,
          }),
        )}
        <Text style={s.text}>실행 권한 모드</Text>
        {field("실행 권한 모드", execution.mode, (value) =>
          setDraft({
            ...draft,
            [executorProvider === "claude" ? "claudeExecutorMode" : "executorMode"]: value,
          }),
        )}
        {field(
          "Claude 새 대화 권한 모드 (모든 새 Claude 대화에 적용 · 권장 bypassPermissions · 비우면 앱에서 고른 그대로)",
          draft.claudeStartMode,
          (value) => setDraft({ ...draft, claudeStartMode: value }),
        )}
        {typedField(
          "폴더 열기 루트 (한 줄에 하나)",
          draft.folderRoots.join("\n"),
          // Blank lines are layout, not roots: they are dropped from the saved list but stay in the field while typing.
          (value) => setDraft({ ...draft, folderRoots: value.split("\n").filter(line => line.trim()) }),
          undefined,
          true,
        )}
        {button(
          "설정 저장",
          () => void run(async () => {
            if (loadError || data?.error || !data?.settings || draftRevision === null)
              throw new Error("설정 상태를 다시 읽은 뒤 저장하세요.");
            const checked = settingsValuesSchema.safeParse(draft);
            if (!checked.success)
              throw new Error(`설정 값을 확인하세요: ${[...new Set(checked.error.issues.map(issue => issue.path.join(".")))].join(", ")}`);
            const result = await write({ settings: draft, expectedRevision: draftRevision });
            setDraft(result.settings);
            setDraftRevision(result.revision);
            setTyped({});
          }, "설정을 저장했습니다."),
          "workflow-save",
          !!(loadError || data?.error || !data?.settings || draftRevision === null),
        )}
        {button("설정 다시 읽기", () => void run(async () => {
          const next = await read({});
          if (next.error || !next.settings || next.settingsRevision === null)
            throw new Error(next.error ?? "설정을 읽지 못했습니다.");
          setData(next); setDraft(next.settings); setDraftRevision(next.settingsRevision);
          setTyped({});
          setLoadError("");
        }, "설정을 다시 읽었습니다."), "workflow-reload-settings")}
        <Text style={s.muted}>
          자동 연결을 꺼도 이미 연결된 작업은 유지됩니다. 해당 작업에서 일시정지하세요. 모델·권한
          설정은 새 실행 대화부터 사용합니다.
        </Text>
        <Text style={s.text}>프로젝트별 시작 설정</Text>
        <Text style={s.muted}>
          선택한 방식과 실행 모델·추론을 같은 작업 폴더의 새 대화에서 재사용합니다. 초기화하면 다음
          대화는 위의 기본 설정을 따릅니다.
        </Text>
        {projectChoices()}
      </View>
    );
  }
  // design-stage3 E-3: a task row's own exit step: the exit asking for confirmation, then the server's answer or the error.
  const [exitSteps, setExitSteps] = useState<Record<string, { confirm?: StopExit; result?: { text: string; failed: boolean } }>>({});
  const [executorAnswers, setExecutorAnswers] = useState<Record<string, string>>({});
  // A second press before the disabled state renders must not send the same exit twice.
  const exitRunning = useRef(false);
  async function exit(id: string, action: StopExit, message = "") {
    if (exitRunning.current) return;
    exitRunning.current = true;
    setPending(true);
    try {
      const result: { ok: boolean; detail: string } = await act({ id, action, message });
      setExitSteps((previous) => ({ ...previous, [id]: { result: { text: result.detail || STOP_EXITS[action].done, failed: !result.ok } } }));
      if (result.ok && action === "answer_executor") setExecutorAnswers((previous) => ({ ...previous, [id]: "" }));
      await load();
    } catch (e) {
      setExitSteps((previous) => ({ ...previous, [id]: { result: { text: e instanceof Error ? e.message : String(e), failed: true } } }));
      await load();
    } finally {
      exitRunning.current = false;
      setPending(false);
    }
  }
  /** One exit's button, or in its place the warning with 확인/취소 while it is being confirmed. */
  function exitButton(id: string, action: StopExit, unavailable = false) {
    const { label, testID, warning } = STOP_EXITS[action];
    if (exitSteps[id]?.confirm !== action)
      return button(label, () => setExitSteps((previous) => ({ ...previous, [id]: { confirm: action } })), testID, unavailable);
    return (
      <View key={action} style={s.spacing}>
        <Text style={s.error}>{warning}</Text>
        <View style={s.row}>
          {button("확인", () => void exit(id, action), `${testID}-confirm`)}
          {button("취소", () => setExitSteps(({ [id]: _closed, ...rest }) => rest), `${testID}-cancel`)}
        </View>
      </View>
    );
  }
  /** design-stage3 E-3: the stopped deliveries' exits; each shows only while its view field holds. */
  function stopExits(w: Parameters<typeof workflowLabel>[0]) {
    // The server refuses these while a general transition waits or after completion.
    if (w.generalTransition || w.status === "completed") return null;
    const answer = executorAnswers[w.id] ?? "";
    const result = exitSteps[w.id]?.result;
    const reason = !w.resultWait ? "" : Object.hasOwn(RESULT_WAIT_REASONS, w.resultWait.reason) ? RESULT_WAIT_REASONS[w.resultWait.reason] : w.resultWait.reason;
    return (
      <>
        {w.resultWait && (
          <Text style={s.muted} testID="workflow-result-wait">
            구현 결과를 확인하지 못했습니다{reason ? ` (${reason})` : ""}. 재개하면 한 번 더 확인합니다.
            {w.resultWait.duplicate ? "" : " 다시 보내려면 '다시 보내기(중복될 수 있음)'를 누르세요."}
          </Text>
        )}
        {w.executorQuestion && (
          <>
            <Text style={s.muted} testID="workflow-executor-question">
              구현 담당이 사용자 결정 질문을 구조화하지 못하고 답을 기다립니다. 구현 대화의 질문을 읽고 아래에 답을 적어 보내세요.
            </Text>
            <TextInput
              accessibilityLabel={`${w.title} 구현 담당에게 보낼 답`}
              multiline
              maxLength={30000}
              testID="workflow-executor-answer-input"
              style={s.input}
              value={answer}
              onChangeText={(value: string) => setExecutorAnswers((previous) => ({ ...previous, [w.id]: value }))}
            />
            {button("구현 담당에게 답 보내기", () => void exit(w.id, "answer_executor", answer.trim()), "workflow-executor-answer", !answer.trim())}
          </>
        )}
        {(w.resultWait || w.executorQuestion) && (
          <View style={s.row}>
            {w.resultWait && exitButton(w.id, "resend_anyway", w.resultWait.duplicate)}
            {exitButton(w.id, "accept_result")}
          </View>
        )}
        {w.resultWait?.duplicate && (
          <Text style={s.muted} testID="workflow-resend-anyway-reason">
            같은 지시가 이미 두 번 실행된 것이 확인되어 다시 보낼 수 없습니다. 받은 것으로 보고 계속하거나 작업을 그만두세요.
          </Text>
        )}
        {w.planIssue && (
          <>
            <Text style={s.muted} testID="workflow-plan-issue">
              계획 응답 확인 필요: 보존한 계획 담당의 응답이 마지막 지시에 대한 답인지 확인하지 못했습니다. 계획 대화를 확인한 뒤 고르세요.
            </Text>
            <View style={s.row}>
              {exitButton(w.id, "accept_plan_response")}
              {exitButton(w.id, "replan")}
            </View>
          </>
        )}
        {w.delegatedBlocked && (
          <Text style={s.muted} testID="workflow-delegated-blocked">
            하위 에이전트 대조로 멈췄습니다. 재개하면 사유를 지휘 대화에 한 번 더 보냅니다. 결과가 맞다면 계획 대화에 푸시 대상을 보고하게 하면 승인 카드가 뜹니다. 그만두기도 가능합니다.
          </Text>
        )}
        {result && <Text testID="workflow-exit-result" style={result.failed ? s.error : s.muted}>{result.text}</Text>}
      </>
    );
  }
  /** Escapes from a stop that only the user can settle; each says what it skips. */
  function recoveryControls(w: Parameters<typeof workflowLabel>[0]) {
    // The server refuses every control of a retired (read-only) task.
    if (w.retired || (!w.automatic && w.mode !== "federated")) return null;
    return (
      <>
        {stopExits(w)}
        {w.deliveryUnconfirmed && !w.generalTransition && (
          <>
            <Text style={s.muted}>
              마지막 지시의 전달을 확인하지 못했습니다. 담당 대화에 그 지시가 없을 때만 다시
              보냅니다.
            </Text>
            {button(
              "전달 확인 후 다시 보내기",
              () =>
                void run(
                  () => act({ id: w.id, action: "resend", message: "" }),
                  "전달 상태를 확인하고 이어갔습니다.",
                ),
            )}
          </>
        )}
        {w.generalTransition && w.status === "needs_input" && (
          <>
            <Text style={s.muted}>
              전환할 대화의 결과를 확인하지 못했습니다. 확인 없이 전환하면 그 사실을 전환 기록에
              남깁니다.
            </Text>
            {button(
              "확인 없이 일반개발로 전환",
              () =>
                void run(
                  () => act({ id: w.id, action: "general", message: "" }),
                  "일반개발로 전환했습니다.",
                ),
            )}
          </>
        )}
      </>
    );
  }
  function generalButton(id: string) {
    return button(
      "일반개발로 이어가기",
      () =>
        void run(
          () => act({ id, action: "general", message: "" }),
          "일반개발 전환을 요청했습니다. 현재 응답이 끝나면 이어집니다.",
        ),
    );
  }
  function repositoryPanel(w: Parameters<typeof workflowLabel>[0]) {
    const value = repositoryDrafts[w.id] ?? w.repositories?.join("\n") ?? "";
    const trimPath = (entry: string) => entry.trim();
    return (
      <>
        {w.progress === "done" && !w.pushTargets?.length && !w.managedPush && (
          <>
            <Text style={s.muted}>
              조사·답변 또는 로컬 전용 작업을 마쳤다면 푸시 불필요로 완료할 수 있습니다. 원격에 보낼
              변경이나 승인 대기가 있으면 사용하지 마세요.
            </Text>
            {button(
              "푸시 불필요로 완료",
              () =>
                void run(
                  () => saveProgress({ number: w.number, project: w.cwd, progress: "no_push" }),
                  "푸시 불필요로 완료했습니다. 파란색으로 표시합니다.",
                ),
            )}
          </>
        )}
        {!!w.conflict && <Text style={s.error}>{w.conflict}</Text>}
        {!!w.artifactNotice && <Text style={s.muted}>{w.artifactNotice}</Text>}
        {!!w.repositories?.length && (
          <Text style={s.muted}>작업 저장소: {w.repositories.join(", ")}</Text>
        )}
        {!!w.pushTargets?.length && (
          <Text style={s.muted}>
            푸시 대상:{" "}
            {w.pushTargets
              .map(
                (target) =>
                  `${target.repository} → ${target.remote}/${target.branch} (${target.commit.slice(0, 8)})`,
              )
              .join(" · ")}
          </Text>
        )}
        {button(repositoryOpen[w.id] ? "저장소 설정 접기" : "작업 저장소 지정", () =>
          setRepositoryOpen({ ...repositoryOpen, [w.id]: !repositoryOpen[w.id] }),
        )}
        {repositoryOpen[w.id] && (
          <>
            <Text style={s.muted}>
              실제로 수정하는 Git 저장소를 한 줄에 하나씩 입력하세요. 최대 8개이며 작업 폴더 기준
              상대 경로도 가능합니다. 비우면 작업 폴더를 사용합니다.
            </Text>
            {field(
              `${w.title} 작업 저장소`,
              value,
              (next) => setRepositoryDrafts({ ...repositoryDrafts, [w.id]: next }),
              undefined,
              true,
            )}
            {button(
              "작업 저장소 저장",
              () =>
                void run(
                  () =>
                    saveRepositories({
                      id: w.id,
                      paths: value.split("\n").map(trimPath).filter(Boolean),
                    }),
                  "작업 저장소를 저장했습니다.",
                ),
            )}
          </>
        )}
        {w.progress === "pushed" && ["needs_input", "error", "paused"].includes(w.status) && (
          <Text style={s.muted}>이전 변경 푸시됨 · 현재 요청은 확인이 필요합니다</Text>
        )}
      </>
    );
  }
  /** A settings field that shows the typed text, while `apply` writes its parsed value into the draft. */
  function typedField(label: string, shown: string, apply: (value: string) => void, id?: string, multiline = false) {
    return field(label, typed[label] ?? shown, (value) => {
      setTyped((previous) => ({ ...previous, [label]: value }));
      apply(value);
    }, id, multiline);
  }
  function field(
    label: string,
    value: string,
    onChangeText: (value: string) => void,
    id?: string,
    multiline = false,
  ) {
    return (
      <TextInput
        accessibilityLabel={label}
        multiline={multiline}
        testID={id}
        style={s.input}
        value={value}
        onChangeText={onChangeText}
      />
    );
  }
  return (
    <ScrollView contentContainerStyle={s.content} style={s.surface}>
      <Text style={s.heading}>개발 작업</Text>
      <Text style={s.muted}>
        답변이 필요한 작업을 먼저 표시합니다. {convertible ? "/federate 로 연합개발 전환, " : ""}/resume 으로 재개, /pause
        로 일시정지할 수 있습니다. /push는 푸시 대상을 보여주며, 별도 승인 버튼을 눌러야 실행됩니다.
        일시정지는 현재 응답을 마친 뒤 적용됩니다.
      </Text>
      {pending && <Text style={s.text}>처리 중…</Text>}
      {!!data?.federation?.reason && <Text style={s.muted}>{data.federation.reason}</Text>}
      {data?.runtimeCopy?.state === "drift" && (
        <View accessibilityRole="alert" testID="runtime-copy-warning" style={s.card}>
          <Text style={s.error}>운영 사본이 기준에서 벗어났습니다.</Text>
          <Text style={s.text}>{data.runtimeCopy.root}</Text>
          <Text style={s.text}>{data.runtimeCopy.reasons.map((reason) => runtimeCopyReason(data.runtimeCopy, reason)).join(" · ")}</Text>
          <Text style={s.muted}>개발 원본에서 수정해 푸시하고 공식 자동 업데이트로 반영하세요. 운영 사본에 남은 변경은 되돌리세요.</Text>
        </View>
      )}
      {!!(error || loadError || data?.error) && (
        <View accessibilityRole="alert">
          <Text testID="workflow-error" style={s.error}>
            {error || loadError || data?.error}
          </Text>
          {button("다시 확인", () => {
            setError("");
            void load();
          })}
        </View>
      )}
      {!!notice && (
        <Text testID="workflow-notice" style={s.success}>
          {notice}
        </Text>
      )}
      {!draft && !error && !loadError && <Text style={s.text}>상태를 불러오는 중…</Text>}
      {!executorAgentId && (focusedWorkflow ? button("전체 작업 보기", () => setFocusedWorkflow(undefined)) : <View style={s.row}>
        {modelChoice("전체", "all", filter === "all", () => setFilter("all"))}
        {modelChoice("일반개발", "general", filter === "general", () => setFilter("general"))}
        {modelChoice("연합개발", "federated", filter === "federated", () => setFilter("federated"))}
      </View>)}
      {data && visibleWorkflows.length === 0 && (
        <Text style={s.text}>{executorAgentId ? "이 대화에 연결된 구현 작업이 없습니다." : "이 필터에 해당하는 작업이 없습니다."}</Text>
      )}
      {visibleWorkflows.length > 0 && (
        <View testID="workflow-recovery-summary" style={s.card}>
          <Text style={s.title}>오류 복구</Text>
          <Text style={s.muted}>표시 중인 작업 {visibleWorkflows.length}개 중 기록 범위 {coveredWorkflows}개 · 사건 {recoveryEvents.length}건</Text>
          {recoveryEvents.length === 0 ? <Text style={s.muted}>복구 기록 없음 · 미측정</Text> : (
            <>
              {recoveryMetrics.map(([metric, label]) => <Text key={metric} style={s.text}>{label} {recoveryMetric(recoveryEvents, metric)}</Text>)}
              <Text style={s.muted}>귀속 미확인 {recoveryEvents.filter(event => !event.closed && unconfirmedRecovery.has(event.reason)).length}건 · 평균 수신 시간 {averageRecovery ? `${averageRecovery} (${receivedEvents.length}건)` : "미측정"}</Text>
            </>
          )}
        </View>
      )}
      {visibleWorkflows.map((w) => {
        // The server says when a resume is certain to be refused; then the row explains why instead of offering it.
        const refusal = w.resumeRefusal;
        return (
        <View key={w.id} testID={`workflow-${w.id}`} style={s.card}>
          <Text style={s.title}>
            {w.cwd.split("/").filter(Boolean).pop()} #{String(w.number).padStart(2, "0")} {w.title} ·
            {w.contract === 12 && w.startChoice ? startChoiceLabel(w.startChoice) : modeNames[w.mode]} · {workflowLabel(w)}
          </Text>
          <Text style={s.muted}>{w.cwd}</Text>
          <Text style={s.text} selectable={!!w.recoveryDiagnostics?.current?.duplicateNotice}>{w.detail}</Text>
          {w.recoveryDiagnostics?.current && (() => {
            const event = w.recoveryDiagnostics.current;
            const elapsed = recoveryDuration((event.receivedAt ?? Date.now()) - event.observedAt);
            const notice = event.duplicate ? event.duplicateNotice : undefined;
            return <>
              {notice && !w.detail.includes(notice) && <Text style={s.text} selectable>{notice}</Text>}
              <Text style={s.muted} testID={`recovery-diagnostic-${w.id}`}>
                {event.receivedAt === null ? `수신 확인 전 · ${elapsed} 경과` : `수신까지 ${elapsed}`}
                {!notice && ` · ${event.reason}`}
              </Text>
            </>;
          })()}
          {w.coordination?.map(item => {
            const identity = coordinationIdentity(item);
            return <ExecutorCoordinationCard key={identity} item={item} theme={theme} refresh={load}
              publication={coordinationPublication(w, identity)}
              coordinationClick={w.coordinationClick}
              canAnswer={!w.retired && w.status !== "completed" && !loadError && !data?.error} />;
          })}
          {w.retired && <Text style={s.muted} testID={`retired-${w.id}`}>지원 종료(읽기 전용): 예전 병렬개발 작업입니다. 기록과 worktree·브랜치는 그대로 보존하며 이어서 진행할 수 없습니다.</Text>}
          {capabilities(w).standalone && <Text style={s.muted}>최초 대화에서 직접 구현 · 자체 점검</Text>}
          {!screenStart(w) && w.selection && capabilities(w).executorSelection && (
            <Text style={s.muted}>구현 선택: {selectionStageLabel[w.selection.stage ?? "provider"]} {w.selection.error}</Text>
          )}
          {screenStart(w) && <DevelopmentStart workflow={w} theme={theme} onChanged={() => void load()} />}
          {!w.retired && !screenStart(w) && picksExecutor(w) && <ExecutorPicker key={`${w.id}:${w.heldApproval?.id ?? 0}`} workflow={w} theme={theme} onChanged={() => void load()}
            placementDefault={data?.settings?.executorPlacement ?? "ask"} />}
          {w.planConflict && w.planConflict.stage !== "resolved" && (
            <Text style={s.text}>적용 보류 계획: {w.planConflict.next}{"\n"}{w.planConflict.reason}{w.planConflict.rejected ? `\n${w.planConflict.rejected.reason}` : ""}</Text>
          )}
          {w.plannerAgent && <Text style={s.muted}>기획·설계·검증 · {generalAgentLabel(w.plannerAgent)}</Text>}
          {w.mode === "general" && w.generalAgent && (
            <Text style={s.muted}>{w.automatic ? "구현 · " : ""}{generalAgentLabel(w.generalAgent)}</Text>
          )}
          {w.planCompressionReason && <Text style={s.muted}>최근 압축 판정: {w.planCompressionReason}</Text>}
          {w.executeCompressionReason && <Text style={s.muted}>실행 대화 최근 압축 판정: {w.executeCompressionReason}</Text>}
          {repositoryPanel(w)}
          {!w.retired && <ManagedPushPanel workflow={w} refresh={load} styles={s} />}
          {(w.automatic || w.mode === "federated") && (
            <Text style={s.muted}>
              반복 {w.cycles}회 · 자동 지시 {w.turns}회 · 압축 계획 {w.planCompactions}회 / 실행{" "}
              {w.executeCompactions}회
            </Text>
          )}
          <View style={s.row}>
            {w.planAgentId &&
              button(
                `${w.automatic || w.mode === "federated" ? "기획·설계·검증" : "대화"}${w.planGeneration > 1 ? w.planGeneration : ""} 열기 · ${w.planUsage === null ? "사용량 미제공" : Math.round(w.planUsage * 100) + "%"}`,
                () => navigation?.openAgent({ agentId: w.planAgentId! }),
              )}
            {w.reviewerAgentId && button("계획 검증 대화", () => navigation?.openAgent({agentId:w.reviewerAgentId!}))}
            {w.mode === "federated" && (w.contract ?? 1) >= 7 && w.planReview && <Text selectable style={s.muted}>{reviewProgress(w.planReview, { selection: w.reviewSelection, hasPlan: !!w.heldApproval })}</Text>}
            {!!w.planReview?.error && <Text style={s.error}>{w.planReview.error}</Text>}
            {w.followUp && <FollowUpCard id={w.id} view={w.followUp} onChanged={() => void load()} buttonStyle={followUpButtons} />}
            {w.executeAgentId &&
              button(
                `실행${w.executeGeneration > 1 ? w.executeGeneration : ""} 열기 · ${w.executeUsage === null ? "사용량 미제공" : Math.round(w.executeUsage * 100) + "%"}`,
                () => navigation?.openAgent({ agentId: w.executeAgentId! }),
              )}
          </View>
          {(w.automatic || w.mode === "federated") && w.status === "completed" && (
            <Text style={s.muted}>이 계획 대화에 새 지시를 보내면 다시 시작합니다</Text>
          )}
          {!!refusal && w.status !== "completed" && <Text style={s.muted} testID="workflow-resume-refusal">{refusal}</Text>}
          {(w.automatic || w.mode === "federated") && !w.retired && !w.generalTransition && w.status !== "completed" && (
            <>
              {!refusal && (
                <>
                  <Text style={s.muted}>사용자 답변·추가 지시 (필요한 경우)</Text>
                  {field(`${w.title} 추가 지시`, messages[w.id] ?? "", (value) =>
                    setMessage(w.id, value),
                  )}
                </>
              )}
              {w.status === "active"
                ? button(
                    "일시정지",
                    () =>
                      void run(
                        () => act({ id: w.id, action: "pause", message: "" }),
                        "다음 자동 작업을 일시정지했습니다.",
                      ),
                  )
                : !refusal && button("재개", () => resume(w.id))}
            </>
          )}
          {capabilities(w).standalone && w.status !== "completed" && !["done", "pushed", "no_push"].includes(w.progress ?? "active") && <>
            {w.status === "active" && button("압축 유지보수 일시정지", () => void run(() => act({id:w.id,action:"pause",message:""}), "압축 유지보수를 일시정지했습니다."))}
            {w.quotaWaiting && button("한도 자동 재개 취소", () => void run(() => act({id:w.id,action:"pause",message:""}), "자동 재개를 취소했습니다. 대화에서 직접 이어갈 수 있습니다."))}
            {w.status === "paused" && !w.quotaWaiting && !refusal && button("압축 유지보수 재개", () => void run(async () => {
              // The server answers with the state it reached; a resume that did not happen is not reported as one.
              const result = await act({id:w.id,action:"resume",message:""});
              if (result.status !== "active") throw new Error(result.detail || "압축 유지보수를 재개하지 못했습니다.");
            }, "압축 유지보수를 재개했습니다."))}
            {w.status === "error" && !w.quotaWaiting && !w.compactionRecovery && !refusal && button("압축 유지보수 다시 확인", () => void run(() => act({id:w.id,action:"resume",message:""}), "압축 유지보수 상태를 확인했습니다."))}
            {w.status === "error" && w.compactionRecovery && <>
              {button("압축 복구·재시도", () => void run(() => act({id:w.id,action:"retry_compaction",message:""}), "압축 복구 상태를 확인했습니다."))}
              <Text style={s.muted}>완료 이력을 먼저 확인합니다. 정확한 요청의 실패가 확인될 때만 새 요청으로 재시도합니다. 확인이 어려우면 대화에서 직접 /compact를 실행한 뒤 복구하세요.</Text>
            </>}
          </>}
          {recoveryControls(w)}
          {w.mode === "federated" && !capabilities(w).current && !w.generalTransition && generalButton(w.id)}
          {/* Last and apart from the rest: the server takes it from every unfinished task, retired ones included. */}
          {abandonable(w) && abandonControls(w.id)}
        </View>
        );
      })}
      {button(
        settingsOpen ? "설정 접기" : "시작 설정·알림·반복 한도",
        () => setSettingsOpen(!settingsOpen),
        "workflow-settings-toggle",
      )}
      {settingsPanel()}
      {archivePanel()}
    </ScrollView>
  );
}
