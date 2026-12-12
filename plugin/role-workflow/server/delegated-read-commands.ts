// Reserved for writer termination. Read-only parent calls still cannot prove child authorship.
type Row = Record<string, any>;
const commands = new Set(["pwd", "git status", "git status --short", "git status -sb", "git status --porcelain",
  "git status --porcelain=v1", "git status --porcelain=v2"]);
function command(value: unknown): string | undefined {
  return typeof value === "string" && commands.has(value) ? value : undefined;
}
function nativeArgv(value: unknown) {
  if (!Array.isArray(value) || !value.every(v => typeof v === "string")) return undefined;
  if (value.length === 3 && ["/bin/bash", "/bin/zsh", "/bin/sh"].includes(value[0]) &&
      ["-lc", "-c"].includes(value[1])) return command(value[2]);
  if (value.some(v => !v || /\s/.test(v))) return undefined;
  return command(value.join(" "));
}

export class ParentReadCommands {
  private unknown = false;
  private pending: { id: string; command: string; received: boolean; executed: boolean } | undefined;
  get settled() { return !this.unknown && this.pending === undefined; }

  observe(provider: "claude" | "codex", row: Row, opaque: boolean, cwd: string) {
    if (this.unknown) return;
    const p = row.payload;
    const blocks: Row[] = Array.isArray(row.message?.content) ? row.message.content : [];
    if (opaque) {
      let id: unknown, shell: string | undefined;
      if (provider === "claude") {
        const tools = blocks.filter(b => b.type === "tool_use");
        const call = tools[0];
        if (tools.length === 1 && call?.name === "Bash" && row.cwd === cwd && call.input &&
            Object.keys(call.input).every(k => ["command", "timeout", "description", "run_in_background"].includes(k)) &&
            [undefined, false].includes(call.input.run_in_background)) {
          id = call.id;
          shell = command(call.input?.command);
        }
      } else if (p?.type === "function_call" && ["exec_command", "shell_command"].includes(p.name) &&
          (!p.namespace || p.namespace === "functions")) {
        let args;
        try { args = JSON.parse(p.arguments); } catch { this.unknown = true; return; }
        if (args && Object.keys(args).every(k => ["cmd", "command", "workdir", "yield_time_ms", "max_output_tokens", "timeout_ms"].includes(k)) &&
            (!args.workdir || args.workdir === cwd) && !args.shell && !args.tty && !args.sandbox_permissions) {
          id = p.call_id;
          shell = command(p.name === "exec_command" ? args.cmd : args.command);
        }
      }
      if (!shell || typeof id !== "string" || !id || this.pending) { this.unknown = true; return; }
      this.pending = { id, command: shell, received: false, executed: false };
    }
    const pending = this.pending;
    if (!pending) return;
    if (provider === "claude") {
      const receipt = row.toolUseResult;
      if (row.type === "user" && receipt && typeof receipt.stdout === "string" && typeof receipt.stderr === "string" &&
          receipt.interrupted === false && !receipt.backgroundTaskId && !receipt.backgroundedByUser && !receipt.isAsync && !receipt.taskId &&
          blocks.some(b => b.type === "tool_result" && b.tool_use_id === pending.id && !b.is_error))
        this.pending = undefined;
    } else {
      if (row.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "CommandExecution") {
        const item = p.item;
        if (pending.executed || item.cwd !== cwd || nativeArgv(item.command) !== pending.command ||
            item.status !== "completed" || item.exit_code !== 0) { this.unknown = true; return; }
        pending.executed = true;
      }
      if (row.type === "response_item" && p?.type === "function_call_output" && p.call_id === pending.id)
        pending.received = true;
      if (pending.received && pending.executed) this.pending = undefined;
    }
  }
}
