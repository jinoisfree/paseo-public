import { PlacementPickerCard, placementPickerCardSchema } from "./client/placement-picker";
import { GeneralAgentCard } from "./client/general-agent-card";
import { generalCardSchema } from "./shared/general-agent";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { registerResumeButtons } from "./client/resume-buttons";
import { registerTestHostMarks } from "./client/test-host-marks";
import { reportControl } from "./client/control-feedback";
import { resumeResult } from "./shared/resume";
import { findWorkflowByAgent } from "./shared/workflow-lookup";
import { Dashboard } from "./client/dashboard";
import { chatControl, chatFederate } from "./shared/chat-command";
import { control, status } from "./shared/contracts";
import { workflowCardSchema } from "./shared/workflow-card";
import { transformWorkflowReport } from "./client/workflow-report";
import { WorkflowCard } from "./client/workflow-card";
import { ExecutorPickerCard } from "./client/executor-picker";
import { ExecutorCoordinationTimelineCard } from "./client/executor-coordination-card";
import { executorPickerCardSchema } from "./shared/executor-picker";
import { coordinationCardSchema, followUpWaitCardSchema, pushApprovalCardSchema } from "./shared/timeline-cards";
import { createPushApprovalCard, FollowUpWaitCard, type ReviewPush } from "./client/wait-cards";
import { focusManagedPush } from "./client/managed-push-panel";
import { preparePush } from "./shared/managed-push";
import { registerFolderOpen } from "./client/folder-open";
import { ModePickerCard, modePickerCardSchema } from "./client/mode-picker";
import { screenStart } from "./shared/capabilities";

function WorkflowSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      active={currentScreen?.screenId === "workflow"}
      onPress={() => openScreen({ screenId: "workflow" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  /**
   * `/push` and the push card: prepare the current targets once, then open the approval screen. Never executes a push;
   * the approval screen stays the one place that does.
   */
  const reviewPush: ReviewPush = async (prepare, find) => {
    reportControl("");
    try {
      const workflow = await find();
      focusManagedPush(workflow.id);
      await prepare({ id: workflow.id });
      focusManagedPush(workflow.id);
      const detail = `${workflow.title}: 표시된 푸시 대상을 확인한 뒤 승인 버튼을 누르세요.`;
      reportControl(detail);
      return { ok: true, detail };
    } catch (error) {
      const reason = error instanceof Error && error.message ? ` (${error.message})` : "";
      const detail = `푸시 대상을 준비하지 못했습니다${reason}. 작업 상태를 확인한 뒤 다시 조회하세요.`;
      reportControl(detail);
      return { ok: false, detail };
    } finally {
      client.openScreen({ screenId: "workflow" });
    }
  };
  const cleanups = [
    client.addTimelineRenderer({
      kind: "general-agent",
      version: 1,
      schema: generalCardSchema,
      Component: GeneralAgentCard,
    }),
    ...registerFolderOpen(client),
    client.addTimelineTransformer({
      id: "workflow-report",
      query: { itemType: "assistant_message" },
      transform: transformWorkflowReport,
    }),
    client.addTimelineRenderer({
      kind: "workflow-report",
      version: 1,
      schema: workflowCardSchema,
      Component: WorkflowCard,
    }),
    client.addTimelineRenderer({
      kind: "placement-picker", version: 1, schema: placementPickerCardSchema, Component: PlacementPickerCard,
    }),
    client.addTimelineRenderer({
      kind: "mode-picker",
      version: 1,
      schema: modePickerCardSchema,
      Component: ModePickerCard,
    }),
    client.addTimelineRenderer({
      kind: "executor-picker",
      version: 1,
      schema: executorPickerCardSchema,
      Component: ExecutorPickerCard,
    }),
    client.addTimelineRenderer({
      kind: "executor-coordination",
      version: 1,
      schema: coordinationCardSchema,
      Component: ExecutorCoordinationTimelineCard,
    }),
    client.addTimelineRenderer({ kind: "follow-up-wait", version: 1, schema: followUpWaitCardSchema, Component: FollowUpWaitCard }),
    client.addTimelineRenderer({
      kind: "push-approval", version: 1, schema: pushApprovalCardSchema, Component: createPushApprovalCard(reviewPush),
    }),
    registerResumeButtons(client),
    registerTestHostMarks(client),
    client.addSlashCommand({
      name: "push",
      description: "푸시 대상 확인 · 승인 전 실행하지 않음",
      argumentHint: "",
      context: "agent",
      async onSubmit({ agent, rpc }) {
        await reviewPush((input) => rpc(preparePush, input), async () => {
          const { workflows } = await rpc(status, {});
          const matches = workflows.filter(
            (workflow) => workflow.planAgentId === agent.id || workflow.executeAgentId === agent.id,
          );
          // Like resume, a conversation reused by a newer flow means its unfinished one.
          const unfinished = matches.filter((workflow) => workflow.status !== "completed");
          const candidates = unfinished.length ? unfinished : matches;
          if (candidates.length !== 1) throw new Error("연결된 작업을 확인할 수 없습니다.");
          return candidates[0];
        });
      },
    }),
    client.addSlashCommand({
      name: "federate",
      description: "연합개발로 전환·재개",
      argumentHint: "[지시]",
      context: "agent",
      async onSubmit({ agent, args, rpc, paseo }) {
        reportControl("");
        try {
          const { workflows } = await rpc(status, {});
          const workflow = findWorkflowByAgent(workflows, agent.id);
          if (workflow && screenStart(workflow) && workflow.mode === "undecided") {
            reportControl("개발 시작 화면에서 요청 범위와 담당을 선택하세요.");
            client.openScreen({ screenId: "workflow", params: { workflowId: workflow.id } });
            return;
          }
          const action = chatFederate(workflows, agent.id, agent.status, args);
          if (action.kind === "control")
            reportControl(resumeResult(await rpc(control, action.input)));
          else {
            await paseo.agents.ref(agent.id).send(action.text);
            reportControl("연합개발 전환 지시를 보냈습니다. 계획 담당의 응답을 기다립니다.");
          }
        } catch (error) {
          // A refusal (e.g. a settled mode) is shown on the screen instead of a success line.
          reportControl(error instanceof Error ? error.message : String(error));
        }
        client.openScreen({ screenId: "workflow" });
      },
    }),
    client.addSlashCommand({
      name: "resume",
      description: "자동 작업 재개",
      argumentHint: "[추가 지시]",
      context: "agent",
      async onSubmit({ agent, args, rpc }) {
        reportControl("");
        const { workflows } = await rpc(status, {});
        reportControl(
          resumeResult(await rpc(control, chatControl(workflows, agent.id, "resume", args))),
        );
        client.openScreen({ screenId: "workflow" });
      },
    }),
    client.addSlashCommand({
      name: "pause",
      description: "자동 작업 일시정지",
      argumentHint: "",
      context: "agent",
      async onSubmit({ agent, args, rpc }) {
        reportControl("");
        const { workflows } = await rpc(status, {});
        const result = await rpc(control, chatControl(workflows, agent.id, "pause", args));
        reportControl(result.detail);
        client.openScreen({ screenId: "workflow" });
      },
    }),
    client.addScreen({ id: "workflow", title: "자동 작업", Component: Dashboard }),
    client.addSidebarHeaderItem({ id: "workflow", title: "자동 작업", Component: WorkflowSidebarItem }),
    client.addCommandCenterItem({
      id: "workflow",
      title: "자동 작업 상태·일시정지",
      icon: "Workflow",
      context: "global",
      onSelect: () => client.openScreen({ screenId: "workflow" }),
    }),
    client.addCommandCenterItem({
      id: "executor-coordination",
      title: "이 구현 대화의 조율 기록",
      icon: "Workflow",
      context: "agent",
      onSelect: ({ agent, openScreen }) => openScreen({ screenId: "workflow", params: { executorAgentId: agent.id } }),
    }),
  ];
  // Establish recovery context after app reconnect or plugin reload, without
  // requiring the user to open this surface.
  void client.rpc(status, {}).catch((error) => console.error("자동 작업 연결:", error));
  return () => cleanups.forEach((cleanup) => cleanup());
}
