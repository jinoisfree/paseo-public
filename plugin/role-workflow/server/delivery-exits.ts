/** design-stage3 D: the user's exits from a stopped cross delivery, and the bounds of its quiet waits. */
import { contract11 } from "../shared/capabilities";
import type { Workflow } from "./engine";

/** Leads an instruction the user sends again under a new delivery ID (D-1 3): a hint against running it twice. */
export const RESEND_PREFIX = (oldId: string) =>
  `[다시 보냄] 이전 지시(전달 ID: ${oldId})가 도착하지 않은 것으로 보고 같은 지시를 다시 보냅니다. 이 대화에 그 전달 ID의 지시가 이미 있고 실행했다면 다시 실행하지 말고 그 결과를 result로 보고하세요.`;
/** Why a resume is refused while an unprotected delivery waits for its arrival to be confirmed (D-5). */
export const DELIVERY_UNCONFIRMED_REFUSAL = "마지막 지시의 전달을 확인하지 못해 멈췄습니다. '전달 확인 후 다시 보내기'로 이어가세요.";
/** A failure that cannot be linked to its turn is checked again this many times before the task stops (D-3). */
export const FAILURE_LINK_DEFERRALS = 5;
/** How often a stopped task's member conversations are inspected again for an archive (D-5 D6). */
export const STOPPED_MEMBER_RECHECK_MS = 600_000;
/** The waits counted against FAILURE_LINK_DEFERRALS (D-3 D4); their texts are the deferral reasons shown before. */
export const UNLINKED_FAILURE = {
  turn: "실패 이력이 전달한 지시와 같은 턴인지 확인하지 못했습니다. 대화 내역을 확인하세요.",
  cause: "실패 원인을 확인하지 못해 자동 실행하지 않습니다. 대화의 오류·전달 내역을 확인하고 원인 해결 후 재개하세요. 이력 확인은 계속합니다.",
  event: "실패 이벤트와 전달된 턴의 연결을 확인하지 못했습니다. 대화의 오류·전달 내역을 확인하세요.",
} as const;

/** The executor's result has not been read yet; `deferResultWait` counts and limits these checks. */
export const RESULT_WAIT = "구현 결과 확인 대기";

/** design-stage3 E-6: only include exits available from this task and the engine's current observations. */
export function stage3View(
  w: Workflow,
  stopped: { reason: string; duplicate: boolean } | null,
  coordinationRepairRequested: boolean | undefined,
) {
  const gaps = w.reviewGaps?.map(g => g.text) ?? [];
  const resultWait = stopped
    ? { reason: new RegExp(`^${RESULT_WAIT} \\((.*)\\)$`, "s").exec(stopped.reason)?.[1] ?? "", duplicate: stopped.duplicate }
    : null;
  return {
    ...(gaps.length ? { reviewGaps: gaps } : {}),
    ...(resultWait ? { resultWait } : {}),
    ...(coordinationRepairRequested ? { executorQuestion: true } : {}),
    ...(contract11(w) && w.delegatedExecution?.phase === "blocked" ? { delegatedBlocked: true } : {}),
  };
}
