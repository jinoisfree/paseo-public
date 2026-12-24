import type { PluginClientContext, PluginPopoverProps } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { type ComponentType, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { elapsed, testHostRuns, type TestHostRun } from "../shared/test-host";

const POLL_MS = 5000;

/** Newer Paseo registrations. The 0.15 SDK the types come from does not have them, and older apps show no mark. */
type MarkClient = {
  addWorkspaceRowBadgeItem?(item: { id: string; title: string; icon: string; Component: ComponentType<{ workspaceId: string }> }): () => void;
  addComposerPillItem?(item: { id: string; title: string; Component: ComponentType<PillProps> }): () => void;
};
type PillProps = { agentId: string; openPopover(Content: ComponentType<PluginPopoverProps>): void };
type MarkUi = {
  WorkspaceRowBadge: ComponentType<{ icon: string; label: string; tone: "info" }>;
  ComposerPill: ComponentType<{ icon: string; label: string; onPress(): void }>;
};

function Explanation({ theme }: PluginPopoverProps) {
  return (
    <View style={{ padding: 12 }}>
      <Text style={{ color: theme.colors.foreground }}>
        이 대화의 시험이 맥북에서 돌고 있습니다. 끝나면 이 표시가 사라집니다.
      </Text>
    </View>
  );
}

/** Marks the workspace row and the conversation whose tests run on the test computer. All marks share one poll. */
export function registerTestHostMarks(client: PluginClientContext): () => void {
  const { addWorkspaceRowBadgeItem, addComposerPillItem } = client as unknown as MarkClient;
  const { WorkspaceRowBadge, ComposerPill } = ui as unknown as MarkUi;
  let runs: TestHostRun[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let reading = false;
  const listeners = new Set<() => void>();
  async function read() {
    if (reading) return;
    reading = true;
    try {
      ({ runs } = await client.rpc(testHostRuns, {}));
    } catch {
      runs = []; // An unknown state must not look like a running test.
    } finally {
      reading = false;
    }
    for (const listener of listeners) listener();
  }
  function stop() {
    clearInterval(timer);
    timer = undefined;
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (!timer) {
      timer = setInterval(() => void read(), POLL_MS);
      void read();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) stop();
    };
  }

  function Badge({ workspaceId }: { workspaceId: string }) {
    const running = useSyncExternalStore(subscribe, () => runs.some((run) => run.workspaceId === workspaceId));
    return running ? <WorkspaceRowBadge icon="Laptop" label="맥북 시험 중" tone="info" /> : null;
  }
  function Pill({ agentId, openPopover }: PillProps) {
    const seconds = useSyncExternalStore(subscribe, () =>
      Math.max(-1, ...runs.filter((run) => run.agentId === agentId).map((run) => run.seconds)));
    if (seconds < 0) return null;
    return <ComposerPill icon="Laptop" label={`맥북에서 시험 중 · ${elapsed(seconds)}`} onPress={() => openPopover(Explanation)} />;
  }
  const cleanups = [
    addWorkspaceRowBadgeItem?.call(client, { id: "test-host", title: "맥북 시험", icon: "Laptop", Component: Badge }),
    addComposerPillItem?.call(client, { id: "test-host", title: "맥북 시험", Component: Pill }),
  ];
  return () => {
    cleanups.forEach((cleanup) => cleanup?.());
    stop();
  };
}
