import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { status, type workflowViewSchema } from "../shared/contracts";
import { preparePush } from "../shared/managed-push";
import { pushTargetsCanonical, type followUpWaitCardSchema, type pushApprovalCardSchema } from "../shared/timeline-cards";
import { FollowUpCard } from "./follow-up-card";
import { useActionEmphasis } from "./action-emphasis";

type Workflow = z.infer<typeof workflowViewSchema>;
type Targets = Parameters<typeof pushTargetsCanonical>[0];
/** The one push preparation `/push` and the push card share (index.client.tsx). It prepares and opens the approval screen; it never executes. */
export type ReviewPush = (
  prepare: (input: { id: string }) => Promise<unknown>,
  find: () => Promise<{ id: string; title: string }>,
) => Promise<{ ok: boolean; detail: string }>;

/** Re-reads the card's task every few seconds; the server view is the only source of what the card offers. */
function useWorkflow(id: string) {
  const read = useRpc(status);
  const [workflow, setWorkflow] = useState<Workflow>();
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const row = (await read({})).workflows.find((w) => w.id === id);
      setWorkflow(row);
      setLoaded(true);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [read, id]);
  useEffect(() => {
    let live = true;
    const refresh = () => { if (live) void load(); };
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { live = false; clearInterval(timer); };
  }, [load]);
  return { workflow, loaded, failed, load };
}

function useStyles(theme: PluginTimelineItemProps["theme"]) {
  const c = theme.colors;
  return useMemo(() => ({
    box: { gap: 6 },
    text: { color: c.foreground },
    title: { color: c.foreground, fontWeight: "700" as const },
    muted: { color: c.foregroundMuted },
    choice: { alignSelf: "flex-start" as const, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: c.border },
  }), [c]);
}

const ended: Partial<Record<NonNullable<Workflow["followUp"]>["stage"], string>> = {
  delivered: "후속 계획이 구현 담당에게 전달됐습니다.",
  canceled: "후속 계획 검토가 취소됐습니다.",
  expired: "후속 계획 검토가 만료됐습니다.",
};

/** A follow-up review waiting for the user, posted into the plan conversation. Choices carry the wait this card was posted for. */
export function FollowUpWaitCard({ item, theme }: PluginTimelineItemProps<z.infer<typeof followUpWaitCardSchema>>) {
  const pin = item.data;
  const s = useStyles(theme);
  const { workflow, loaded, failed, load } = useWorkflow(pin.workflowId);
  // Kept here so a refusal stays visible after the next read replaces the choices with the result.
  const [message, setMessage] = useState("");
  const view = workflow?.followUp;
  const current = !!view && view.generation === pin.generation && view.stage === pin.stage && view.hash === pin.hash;
  let result = "";
  if (!current && loaded) {
    if (!workflow) result = "작업을 찾을 수 없습니다.";
    else if (!view) result = "후속 계획 검토가 끝났습니다.";
    else result = ended[view.stage] ?? `이 카드의 대기는 끝났습니다(현재 세대 ${view.generation}). 최신 카드나 자동 작업 화면에서 확인하세요.`;
  }
  return (
    <View style={s.box} testID="follow-up-wait-card">
      <Text style={s.title}>후속 계획 검토 · 사용자 결정 대기</Text>
      {!loaded && <Text style={s.muted}>{failed ? "상태를 불러오지 못했습니다. 다시 확인하는 중…" : "상태를 불러오는 중…"}</Text>}
      {current && view && (
        <FollowUpCard id={pin.workflowId} view={view} chatTheme={theme} expect={{ generation: pin.generation, stage: pin.stage, hash: pin.hash }}
          onMessage={setMessage} onChanged={() => void load()} buttonStyle={{ button: s.choice, text: s.text }} />
      )}
      {!!result && <Text selectable style={s.text} testID="follow-up-wait-result">{result}</Text>}
      {!current && !!message && <Text selectable style={s.muted}>{message}</Text>}
    </View>
  );
}

async function targetsKey(targets: Targets): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof TextEncoder === "undefined") return null;
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(pushTargetsCanonical(targets)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type PushState = { key: string | null; pushed: boolean };
/** Builds the push card around the shared `/push` preparation. */
export function createPushApprovalCard(review: ReviewPush) {
  return function PushApprovalCard({ item, theme }: PluginTimelineItemProps<z.infer<typeof pushApprovalCardSchema>>) {
    const pin = item.data;
    const s = useStyles(theme);
    const prepare = useRpc(preparePush);
    const { workflow, loaded, failed } = useWorkflow(pin.workflowId);
    const [state, setState] = useState<PushState>();
    const [busy, setBusy] = useState(false);
    const [reviewedKey, setReviewedKey] = useState<string>();
    const emphasize = useActionEmphasis(theme,
      loaded && workflow && state?.key === pin.key && !state.pushed && !busy && reviewedKey !== pin.key ? pin.key : null);
    const locked = useRef(false);
    const [message, setMessage] = useState("");
    useEffect(() => {
      if (!workflow) return;
      let live = true;
      void (async () => {
        try {
          const key = await targetsKey(workflow.pushTargets);
          const records = [workflow.managedPush, ...workflow.pushHistory].filter((r) => r?.state === "pushed");
          let pushed = false;
          for (const record of records) if (record && (await targetsKey(record.targets)) === pin.key) pushed = true;
          if (live) setState({ key, pushed });
        } catch {
          if (live) setState({ key: null, pushed: false });
        }
      })();
      return () => { live = false; };
    }, [workflow, pin.key]);
    const confirm = useCallback(async () => {
      if (locked.current || !workflow) return;
      locked.current = true;
      setBusy(true);
      try {
        const result = await review(prepare, async () => workflow);
        setReviewedKey(result.ok ? pin.key : undefined);
        setMessage(result.ok ? "자동 작업 화면에서 표시된 대상을 확인한 뒤 승인하세요." : result.detail);
      } finally {
        locked.current = false;
        setBusy(false);
      }
    }, [prepare, workflow, pin.key]);
    let body;
    if (!loaded || (workflow && !state))
      body = <Text style={s.muted}>{failed ? "상태를 불러오지 못했습니다. 다시 확인하는 중…" : "푸시 대상을 불러오는 중…"}</Text>;
    else if (!workflow) body = <Text style={s.text} testID="push-approval-result">작업을 찾을 수 없습니다.</Text>;
    else if (state?.pushed)
      body = <Text style={s.text} testID="push-approval-result">이 대상의 푸시를 마쳤습니다. 결과는 자동 작업 화면에서 확인하세요.</Text>;
    else if (!state?.key)
      body = <Text style={s.muted}>이 화면에서는 푸시 대상이 카드와 같은지 확인할 수 없습니다. 자동 작업 화면에서 확인하세요.</Text>;
    else if (state.key !== pin.key) body = <Text style={s.text} testID="push-approval-changed">푸시 대상이 바뀌었습니다. 새 카드에서 확인하세요</Text>;
    else
      body = (
        <>
          {workflow.pushTargets.map((target) => (
            <View key={`${target.repository}:${target.remote}:${target.branch}`} style={{ gap: 2 }}>
              <Text selectable style={s.text}>{`저장소: ${target.repository}`}</Text>
              <Text selectable style={s.text}>{`원격: ${target.remote}`}</Text>
              <Text selectable style={s.text}>{`브랜치: ${target.branch}`}</Text>
              <Text selectable style={s.text}>{`커밋: ${target.commit.slice(0, 12)}`}</Text>
            </View>
          ))}
          <Text style={s.muted}>확인을 누르면 대상을 준비하고 승인 화면을 엽니다. 푸시는 승인 화면에서 승인해야 실행됩니다.</Text>
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void confirm()} style={[s.choice, emphasize()]}>
            <Text style={s.text}>푸시 대상 확인</Text>
          </Pressable>
        </>
      );
    return (
      <View style={s.box} testID="push-approval-card">
        <Text style={s.title}>푸시 승인 대기</Text>
        {body}
        {!!message && <Text selectable style={s.muted}>{message}</Text>}
      </View>
    );
  };
}
