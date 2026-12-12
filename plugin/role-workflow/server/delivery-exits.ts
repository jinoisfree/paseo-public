/** design-stage3 D: the user's exits from a stopped cross delivery, and the bounds of its quiet waits. */

/** Leads an instruction the user sends again under a new delivery ID (D-1 3): a hint against running it twice. */
export const RESEND_PREFIX = (oldId: string) =>
  `[다시 보냄] 이전 지시(전달 ID: ${oldId})가 도착하지 않은 것으로 보고 같은 지시를 다시 보냅니다. 이 대화에 그 전달 ID의 지시가 이미 있고 실행했다면 다시 실행하지 말고 그 결과를 result로 보고하세요.`;
/** Why a resume is refused while an unprotected delivery waits for its arrival to be confirmed (D-5). */
export const DELIVERY_UNCONFIRMED_REFUSAL = "마지막 지시의 전달을 확인하지 못해 멈췄습니다. '전달 확인 후 다시 보내기'로 이어가세요.";
/** A failure that cannot be linked to its turn is checked again this many times before the task stops (D-3). */
export const FAILURE_LINK_DEFERRALS = 5;
/** How often a stopped task's member conversations are inspected again for an archive (D-5 D6). */
export const STOPPED_MEMBER_RECHECK_MS = 600_000;
