import { realpath } from "node:fs/promises";
import { settledChildWriters, nativeWritable, parentOwnership, parentRecord, readClaudeChild, readCodexChild } from "./delegated-provider-records";
import { EvidenceFailure, requireEvidence, shownPath, type EvidenceDetail } from "./delegated-file-evidence";
import { resolveModelFromCatalog } from "./model-resolution";
import type { OperationalApi } from "./timeline-cards";
import type { StartSelection } from "../shared/development-start";

export type DelegatedChildQuery = {
  agentId: string; deliveryId: string; deliveryHash?: string; cwd: string; baseCommit: string; provider: "claude" | "codex";
  branches: { id: string; childId?: string; model: string; thinking: string; files: string[] }[];
};
export type DelegatedEvidenceStage = "session" | "assignment" | "completion" | "files" | "ownership" | "opaque" | "unknown";
export type DelegatedChildObservation =
  | { kind: "unavailable"; reason: string; stage: DelegatedEvidenceStage; branch?: string; file?: string }
  | { kind: "observed"; children: { branch: string; childId: string; model: string; effort: string;
      files: string[]; attestation: "bytes" | "scope" }[] };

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

function unavailableReason(stage: DelegatedEvidenceStage, branch: string | undefined, file: string | undefined,
  kind: EvidenceDetail["kind"]): string {
  const at = file === undefined ? undefined : "`" + file + "`";
  const lead = branch === undefined ? "" : "갈래 " + branch + ": ";
  const files = {
    differs: (at ?? "담당 파일") + "의 최종 내용이 자식의 Write/Edit 기록과 다르고, 자식 기록에 셸 등 다른 변경 도구 호출도 없습니다.",
    noRecord: "자식 기록에 담당 파일의 Write/Edit도, 셸 등 다른 변경 도구 호출도 없습니다.",
    noChange: "기준 커밋과 비교해 담당 파일에 자식이 바꾼 내용이 없습니다.",
    outside: "자식이 담당 밖 파일" + (at ? " " + at : "") + "에 Write/Edit를 했습니다.",
  };
  const message = {
    session: "부모 또는 자식의 제공자 세션을 확인할 수 없습니다.",
    assignment: "이번 배정 표식과 자식 호출을 일대일로 확인할 수 없습니다.",
    completion: "선택 모델·추론의 자식 실행과 완료 수신을 확인할 수 없습니다.",
    files: kind ? files[kind] : (at ? at + ": " : "") + "자식이 변경한 파일과 작업 폴더의 최종 내용을 대조할 수 없습니다.",
    ownership: "부모 대화가 자식 담당 파일" + (at ? " " + at : "") + "에 직접 쓰기를 요청하거나 실행했습니다.",
    opaque: "자식 완료 수신 전에 부모 대화에서 파일 변경 범위를 확인할 수 없는 도구를 실행했습니다.",
    unknown: "배정에 연결된 제공자 기록 또는 작업 파일을 읽을 수 없습니다.",
  };
  return lead + message[stage];
}

export async function observeDelegatedChildren(api: OperationalApi, query: DelegatedChildQuery): Promise<DelegatedChildObservation> {
  let reading: string | undefined;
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
    for (const branch of query.branches) {
      reading = branch.id;
      children.push(await read(parent.root, parent.rows, id, query, branch));
    }
    reading = undefined;
    requireEvidence(new Set(children.map(c => c.childId)).size === children.length, "assignment");
    for (const child of children)
      requireEvidence(Number.isFinite(child.receivedAt) && parent.firstOpaque > child.receivedAt, "opaque", { branch: child.branch });
    // Resuming a finished assigned child is allowed when that child ended again after its last resumption.
    const resumed = new Map<(typeof children)[number], number[]>();
    for (const call of parent.reactivations) {
      const matching = children.filter(child => typeof call.target === "string" && child.targets.includes(call.target));
      requireEvidence(matching.length === 1, "completion");
      if (call.ordinal < matching[0].receivedAt) continue;
      resumed.set(matching[0], [...resumed.get(matching[0]) ?? [], call.ordinal]);
    }
    for (const [child, calls] of resumed) requireEvidence(child.endedAfter(calls), "completion", { branch: child.branch });
    return { kind: "observed", children: children.map(({ receivedAt, targets, endedAfter, ...child }) => child) };
  } catch (error) {
    // Files, SQLite errors and parse exceptions may contain private paths or entire transcript lines.
    // Only the stage, the branch ID and a repository-relative path leave this function.
    const failure = error instanceof EvidenceFailure ? error : undefined;
    const stage: DelegatedEvidenceStage = failure?.stage ?? "unknown";
    const branch = failure?.detail.branch ?? reading;
    const file = shownPath(failure?.detail.file);
    return { kind: "unavailable", stage, reason: unavailableReason(stage, branch, file, failure?.detail.kind),
      ...(branch === undefined ? {} : { branch }), ...(file === undefined ? {} : { file }) };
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
