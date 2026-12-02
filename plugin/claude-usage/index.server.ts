import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createClaudeUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  const { source, launchEnv } = createClaudeUsage();
  const remove = server.addHook("agent.open.before", async ({ request }) => {
    if (request.provider !== "claude") return;
    const env = await launchEnv(request.env);
    if (env) return { ...request, env };
  });
  server.registerUsageSource({ ...source, id: "claude-paseo" });
  return remove;
}
