import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** A conversation whose tests are running on the test computer now. */
export const testHostRunSchema = z.object({ workspaceId: z.string(), agentId: z.string(), seconds: z.number().int().nonnegative() });
export type TestHostRun = z.infer<typeof testHostRunSchema>;

export const testHostRuns = defineRpc({
  name: "workflow.test-host-runs",
  input: z.object({}),
  output: z.object({ runs: z.array(testHostRunSchema) }),
});

export function elapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return `${seconds}초`;
  return minutes < 60 ? `${minutes}분 ${seconds % 60}초` : `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}
