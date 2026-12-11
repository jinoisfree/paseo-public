import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

export type AnsweredQuestion = { callId: string; body: string };

/**
 * Exact completed question/answer pairs, in timeline order. A call counts only when it
 * completed without error with a non-empty plain-text body, its name is one the caller
 * accepts, and the first later user message is exactly the native answer echo of that body.
 * A returned tool call alone is never an answer.
 */
export function answeredQuestions(
  items: readonly AgentTimelineItem[],
  names: readonly string[],
): AnsweredQuestion[] {
  return items.flatMap((item, index) => {
    if (item.type !== "tool_call" || !names.includes(item.name) || item.status !== "completed" ||
        item.error !== null || item.detail.type !== "plain_text" || !item.detail.text) return [];
    const body = item.detail.text;
    const next = items.slice(index + 1).find(row => row.type === "user_message");
    return next?.type === "user_message" && next.text === "Answers to your questions:\n\n" + body
      ? [{ callId: item.callId, body }] : [];
  });
}
