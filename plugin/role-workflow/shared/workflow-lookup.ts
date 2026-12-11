/**
 * The task a chat belongs to: the one whose planner or executor is this agent, preferring a task that has not completed,
 * else the first match.
 */
export function findWorkflowByAgent<W extends { status: string; planAgentId?: string | null; executeAgentId?: string | null }>(
  workflows: readonly W[],
  agentId: string,
): W | undefined {
  const matches = workflows.filter(
    (workflow) => workflow.planAgentId === agentId || workflow.executeAgentId === agentId,
  );
  return matches.find((match) => match.status !== "completed") ?? matches[0];
}
