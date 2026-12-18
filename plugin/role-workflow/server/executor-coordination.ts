import { questionAdvice } from "../shared/recommendation";
import { createHash } from "node:crypto";
import { defineAgentTool } from "@getpaseo/plugin/server";
import {
  coordinationAckSchema, coordinationCheckpointSchema, coordinationSubmitSchema,
  type Coordination, type CoordinationAck, type CoordinationSubmit, type Effect, type Event, type Item, type Key, type Transition,
} from "../shared/executor-coordination";
import { within } from "../shared/subagent-plan";

type CoordinationToolHandlers = {
  coordinationSubmit(agentId: string, input: CoordinationSubmit): Promise<unknown>;
  coordinationCheckpoint(agentId: string): Promise<unknown>;
  coordinationAck(agentId: string, input: CoordinationAck): Promise<unknown>;
};

async function coordinationTool(run: () => Promise<unknown>) {
  try {
    const result = await run();
    return { text: JSON.stringify(result), structuredContent: result };
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}

export function createCoordinationTools(handlers: CoordinationToolHandlers) {
  return {
    submit: defineAgentTool({
      name: "coordination_submit",
      description: "승인 범위 안 보완·결과 요청 또는 사용자 선택 질문을 등록합니다. 항목을 저장하면 바로 반환합니다. " + questionAdvice,
      input: coordinationSubmitSchema,
      execute: (input, { agent }) => coordinationTool(() => handlers.coordinationSubmit(agent.id, input)),
    }),
    checkpoint: defineAgentTool({
      name: "coordination_checkpoint",
      description: "진행 중인 작업의 경계에서 도착한 지시와 선택 답변을 확인합니다.",
      input: coordinationCheckpointSchema,
      execute: (_input, { agent }) => coordinationTool(() => handlers.coordinationCheckpoint(agent.id)),
    }),
    ack: defineAgentTool({
      name: "coordination_ack",
      description: "받은 항목의 수신을 확인합니다. 실제 반영 뒤에는 applied=true로 그 결과를 기록합니다.",
      input: coordinationAckSchema,
      execute: (input, { agent }) => coordinationTool(() => handlers.coordinationAck(agent.id, input)),
    }),
  };
}

export function rejectUnverifiedCoordinationAnswer() {
  // Paseo's public RPC handler context supplies only its API, with no answer provenance.
  return { ok: false, detail: "이 Paseo 호스트에서 답변의 사용자 출처를 확인할 수 없어 질문을 열린 상태로 유지했습니다." };
}

export type CoordinationScope = Omit<Key, "itemId"> & {
  planAgentId: string;
  executeAgentId: string;
  /** Work IDs and branch IDs supplied by the host from the approved instruction. */
  targets: readonly string[];
  repositories?: readonly string[];
  files?: readonly string[];
  filesByTarget?: Readonly<Record<string, readonly string[]>>;
};

export type CoordinationCaller = { kind: "agent"; agentId: string } | { kind: "user" } | { kind: "host" };

function sameInstruction(first: Omit<Key, "itemId">, second: Omit<Key, "itemId">) {
  return first.workflowId === second.workflowId && first.approvalId === second.approvalId &&
    first.instructionId === second.instructionId;
}

export function sameCoordinationKey(first: Key, second: Key) {
  return sameInstruction(first, second) && first.itemId === second.itemId;
}

/** The engine provides current approval and authenticated caller data under the workflow lock. */
export function authorizeCoordinationEvent(
  scope: CoordinationScope,
  caller: CoordinationCaller,
  event: Event,
  requestedScope?: Pick<CoordinationSubmit, "repository" | "files">,
): boolean {
  if (!sameInstruction(event, scope)) return false;

  switch (event.kind) {
    case "answer": return caller.kind === "user";
    case "cancel":
    case "sent": return caller.kind === "host";
    case "received":
    case "applied": return caller.kind === "agent" && caller.agentId === scope.executeAgentId;
    case "register": {
      const { item } = event;
      const question = item.payload.kind === "question";
      const role = question ? "execute" : "plan";
      const agentId = question ? scope.executeAgentId : scope.planAgentId;
      if (caller.kind !== "agent" || caller.agentId !== agentId || item.sourceRole !== role ||
          item.sourceAgentId !== agentId || !sameCoordinationKey(item, event) ||
          !item.targets.length || !item.targets.every(target => scope.targets.includes(target))) return false;

      const { repository, files } = requestedScope ?? {};
      if (repository !== undefined && !scope.repositories?.includes(repository)) return false;
      if (!files?.length) return true;

      const byTarget = scope.filesByTarget;
      const owned = byTarget
        ? item.targets.flatMap(target => Object.hasOwn(byTarget, target) ? byTarget[target] : [])
        : scope.files ?? [];
      return files.every(file => owned.some(path => within(path, file)));
    }
  }
}

export function emptyCoordination(): Coordination {
  return { version: 1, items: [], outbox: [], consumed: [] };
}

function identifier(namespace: string, fields: readonly string[]) {
  return `${namespace}:${createHash("sha256").update(JSON.stringify(fields)).digest("hex")}`;
}

function effectFor({ workflowId, approvalId, instructionId, itemId }: Key, kind: Effect["kind"]): Effect {
  return {
    workflowId, approvalId, instructionId, itemId, kind,
    id: identifier(`coordination-${kind}`, [workflowId, approvalId, instructionId, itemId]),
  };
}

/** Card publication is an independent effect. Delivery is retired only on send or receipt evidence. */
export function completeCoordinationEffect(state: Coordination, effectId: string): Coordination {
  const outbox = state.outbox.filter(effect => effect.id !== effectId || effect.kind !== "show_card");
  return outbox.length === state.outbox.length ? state : { ...state, outbox };
}

export function hasPendingCoordination(state: Coordination): boolean {
  return state.outbox.length > 0 || state.items.some(item => item.stage !== "applied" && item.stage !== "cancelled");
}

export const transitionCoordination: Transition = (state, event) => {
  const { workflowId, approvalId, instructionId, eventId } = event;
  const eventKey = identifier("event", [workflowId, approvalId, instructionId, eventId]);
  if (state.consumed.includes(eventKey)) return state;
  const index = state.items.findIndex(item => sameCoordinationKey(item, event));
  const current = state.items[index];
  const consumed = [...state.consumed, eventKey];
  if (event.kind === "register") {
    const { item } = event;
    const question = item.payload.kind === "question";
    if (current || !sameCoordinationKey(item, event) || item.stage !== (question ? "open" : "ready") ||
        item.sourceRole !== (question ? "execute" : "plan") || item.answer !== null ||
        item.deliveryId !== null || item.receiptId !== null) return state;
    const effect = effectFor(item, question ? "show_card" : "deliver");
    return {
      ...state,
      items: [...state.items, { ...item, deliveryId: question ? null : effect.id }],
      outbox: [...state.outbox, effect],
      consumed,
    };
  }
  if (!current || current.stage === "cancelled" || current.stage === "applied") return state;

  let item: Item;
  let outbox = state.outbox;
  if (event.kind === "answer") {
    if (current.stage !== "open" || current.payload.kind !== "question") return state;
    const { replyId, value } = event.answer;
    if ("optionId" in value && !current.payload.options.some(option => option.id === value.optionId)) return state;
    const replyKey = identifier("reply", [workflowId, replyId]);
    if (state.consumed.includes(replyKey)) return state;
    consumed.push(replyKey);
    const effect = effectFor(current, "deliver");
    item = { ...current, stage: "ready", answer: event.answer, deliveryId: effect.id };
    outbox = [...outbox.filter(entry => !sameCoordinationKey(current, entry)), effect];
  } else if (event.kind === "cancel") {
    item = { ...current, stage: "cancelled" };
    outbox = outbox.filter(entry => !sameCoordinationKey(current, entry));
  } else {
    if (current.deliveryId !== event.deliveryId) return state;
    const stage = current.stage;
    if (event.kind === "sent" && stage !== "ready" ||
        event.kind === "received" && stage !== "ready" && stage !== "sent" ||
        event.kind === "applied" && stage !== "received") return state;
    // Acknowledgment after reading a checkpoint also proves receipt when a send was unavailable or uncertain.
    item = { ...current, stage: event.kind, receiptId: event.receiptId };
    outbox = outbox.filter(entry => !sameCoordinationKey(current, entry));
  }
  const items = state.items.slice();
  items[index] = item;
  return { ...state, items, outbox, consumed };
};
