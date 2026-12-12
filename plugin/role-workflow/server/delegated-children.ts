import { realpath } from "node:fs/promises";
import { settledChildWriters, nativeWritable, parentOwnership, parentRecord, readClaudeChild, readCodexChild } from "./delegated-provider-records";
import { EvidenceFailure, requireEvidence } from "./delegated-file-evidence";
import { resolveModelFromCatalog } from "./model-resolution";
import type { OperationalApi } from "./timeline-cards";
import type { StartSelection } from "../shared/development-start";

export type DelegatedChildQuery = {
  agentId: string; deliveryId: string; deliveryHash?: string; cwd: string; baseCommit: string; provider: "claude" | "codex";
  branches: { id: string; childId?: string; model: string; thinking: string; files: string[] }[];
};
export type DelegatedChildObservation = { kind: "unavailable"; reason: string } |
  { kind: "observed"; children: { branch: string; childId: string; model: string; effort: string; files: string[] }[] };

async function session(api: OperationalApi, agentId: string, deliveryId?: string, requireIdle = false) {
  const agent = (await api.agents.ref(agentId).refresh())?.agent;
  const persistence = agent?.persistence;
  requireEvidence(agent && agent.id === agentId && !agent.archivedAt && !agent.providerUnavailable &&
    (agent.provider === "claude" || agent.provider === "codex") && persistence?.provider === agent.provider &&
    persistence.sessionId && persistence.nativeHandle === persistence.sessionId);
  if (requireIdle) requireEvidence(agent.status === "idle" && agent.activeTurn === null &&
    agent.pendingPermissions?.length === 0 && Number.isFinite(Date.parse(agent.updatedAt)));
  const provider: DelegatedChildQuery["provider"] = agent.provider;
  return { agent: { ...agent }, provider, id: persistence.sessionId,
    parent: await parentRecord(agent.provider, persistence.sessionId, agent.cwd, deliveryId) };
}

export async function currentDelegationAvailable(api: OperationalApi, agentId: string,
  pick?: NonNullable<StartSelection["workerChoice"]>, cwd?: string): Promise<boolean> {
  try {
    const { agent, provider, parent } = await session(api, agentId);
    const writableModes = provider === "claude" ? ["default", "acceptEdits", "auto", "bypassPermissions"] :
      ["auto", "auto-review", "full-access"];
    if (!Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length ||
        !writableModes.includes(agent.currentModeId ?? "") || !await nativeWritable(provider, parent.nativeMode, cwd ?? agent.cwd)) return false;
    if (pick) {
      if (pick.provider !== provider) return false;
      const catalog = await api.providers.listModels(provider, { cwd: agent.cwd });
      if (catalog.error) return false;
      resolveModelFromCatalog({ provider: provider + "/" + pick.model, thinkingOptionId: pick.thinking }, catalog.models);
    }
    return true;
  } catch { return false; }
}

export async function observeDelegatedChildren(api: OperationalApi, query: DelegatedChildQuery): Promise<DelegatedChildObservation> {
  try {
    const { agent, provider, parent, id } = await session(api, query.agentId, query.deliveryId)
      .catch(() => { throw new EvidenceFailure("session"); });
    requireEvidence(parent.dispatches === 1 && (query.deliveryHash === undefined || query.deliveryHash === parent.dispatchHash), "assignment");
    await parentOwnership(provider, parent.rows, query, agent.cwd);
    requireEvidence(parent.spawnCount === query.branches.length && query.provider === provider && query.deliveryId && !/\s/.test(query.deliveryId) &&
      query.branches.length > 0 && query.branches.length <= 6 &&
      new Set(query.branches.map(b => b.id)).size === query.branches.length, "assignment");
    const read = provider === "codex" ? readCodexChild : readClaudeChild;
    const children = [];
    for (const branch of query.branches)
      children.push(await read(parent.root, parent.rows, id, query, branch));
    requireEvidence(new Set(children.map(c => c.childId)).size === children.length);
    requireEvidence(children.every(child => Number.isFinite(child.receivedAt) &&
      parent.firstOpaque > child.receivedAt), "opaque");
    for (const call of parent.reactivations) {
      const matching = children.filter(child => typeof call.target === "string" && child.targets.includes(call.target));
      requireEvidence(matching.length === 1 && call.ordinal < matching[0].receivedAt, "completion");
    }
    return { kind: "observed", children: children.map(({ receivedAt, targets, ...child }) => child) };
  } catch (error) {
    // Files, SQLite errors and parse exceptions may contain private paths or entire transcript lines.
    const message = { opaque: "부모 대화에서 파일 변경 범위를 확인할 수 없는 도구를 실행했습니다.",
      ownership: "부모 대화가 자식 담당 파일에 직접 쓰기를 요청하거나 실행했습니다.", session: "부모 또는 자식의 제공자 세션을 확인할 수 없습니다.",
      assignment: "이번 배정 표식과 자식 호출을 일대일로 확인할 수 없습니다.",
      completion: "선택 모델·추론의 자식 실행과 완료 수신을 확인할 수 없습니다.",
      files: "자식이 변경한 파일과 작업 폴더의 최종 내용을 대조할 수 없습니다." };
    return { kind: "unavailable", reason: error instanceof EvidenceFailure ? message[error.stage] :
      "배정에 연결된 제공자 기록 또는 작업 파일을 읽을 수 없습니다." };
  }
}

/** Observes writer termination only. It grants no implementation, verification or push credit. */
export async function delegatedWritersSettled(api: OperationalApi, query: DelegatedChildQuery): Promise<boolean> {
  try {
    if (!query.deliveryHash || !/^[0-9a-f]{64}$/.test(query.deliveryHash) || !query.deliveryId ||
        !query.branches.length || query.branches.length > 6 ||
        new Set(query.branches.map(b => b.id)).size !== query.branches.length) return false;
    const { agent, id, parent, provider } = await session(api, query.agentId, query.deliveryId, true);
    const idle = (snapshot: typeof agent | null | undefined) => snapshot?.id === query.agentId &&
      typeof snapshot.updatedAt === "string" && Number.isFinite(Date.parse(snapshot.updatedAt)) &&
      snapshot.status === "idle" && snapshot.activeTurn === null && snapshot.pendingPermissions?.length === 0 &&
      !snapshot.archivedAt && !snapshot.providerUnavailable && snapshot.provider === provider &&
      snapshot.persistence?.provider === provider && snapshot.persistence.sessionId === id &&
      snapshot.persistence.nativeHandle === id;
    if (!idle(agent) || provider !== query.provider || parent.dispatches !== 1 ||
        query.deliveryHash !== parent.dispatchHash || await realpath(agent.cwd) !== await realpath(query.cwd)) return false;
    await settledChildWriters(provider, parent, id, query);
    const latest = (await api.agents.ref(query.agentId).refresh())?.agent;
    return !!latest && idle(latest) && latest.updatedAt === agent.updatedAt && latest.cwd === agent.cwd;
  } catch { return false; }
}
