import { realpathSync } from "node:fs";
import path from "node:path";

// Writer termination is independent of child authorship and verification results.
type Row = Record<string, any>;
const commands = new Set(["pwd", "git status", "git status --short", "git status -sb", "git status --porcelain",
  "git status --porcelain=v1", "git status --porcelain=v2"]);
// The native receipt proves termination of a foreground tool invocation. Shell text can disqualify
// explicit detached work, but shell text alone cannot prove either completion or authorship.
function foregroundCommand(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return undefined;
  const explicitDetach = /(?:^|[^&<>|])&(?![&>])|\|&\s*(?:$|[;\n])|[<>]\(|\b(?:nohup|disown|setsid|coproc|daemonize)\b/;
  return explicitDetach.test(value) ? undefined : value;
}

function matchesArgv(value: unknown, expected: string) {
  if (!Array.isArray(value) || !value.every(v => typeof v === "string")) return false;
  if (value.length === 3 && ["/bin/bash", "/bin/zsh", "/bin/sh"].includes(value[0]) &&
      ["-lc", "-c"].includes(value[1])) return value[2] === expected;
  // Without a shell, compare literal arguments only. Do not reinterpret quoting or compound syntax.
  const words = expected.split(" ");
  return words.length === value.length && words.every((word, i) =>
    /^[\p{L}\p{N}._/=-]+$/u.test(word) && word === value[i]);
}

function commandDirectory(root: string, directory: unknown): directory is string {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) return false;
  if (directory === root) return true;
  try {
    const relative = path.relative(realpathSync.native(root), realpathSync.native(directory));
    return !path.isAbsolute(relative) && !relative.split(path.sep).includes("..");
  } catch { return false; }
}

export class ParentReadCommands {
  private unknown = false;
  private pending: { id: string; command: string; cwd: string; received: boolean; executed: boolean } | undefined;
  private firstReviewCall = Infinity;
  settledAfter(lastChildReceipt: number) {
    return !this.unknown && !this.pending && this.firstReviewCall > lastChildReceipt;
  }

  observe(provider: "claude" | "codex", row: Row, opaque: boolean, cwd: string) {
    if (this.unknown) return;
    const p = row.payload;
    const blocks: Row[] = Array.isArray(row.message?.content) ? row.message.content : [];
    if (opaque) {
      let id: unknown, shell: string | undefined, directory: unknown;
      if (provider === "claude") {
        const tools = blocks.filter(b => b.type === "tool_use");
        const call = tools[0];
        if (tools.length === 1 && call?.name === "Bash" && call.input &&
            Object.keys(call.input).every(k => ["command", "timeout", "description", "run_in_background"].includes(k)) &&
            [undefined, false].includes(call.input.run_in_background)) {
          id = call.id;
          directory = row.cwd;
          shell = foregroundCommand(call.input?.command);
        }
      } else if (p?.type === "function_call" && ["exec_command", "shell_command"].includes(p.name) &&
          (!p.namespace || p.namespace === "functions")) {
        let args;
        try { args = JSON.parse(p.arguments); } catch { this.unknown = true; return; }
        if (args && Object.keys(args).every(k => ["cmd", "command", "workdir", "yield_time_ms", "max_output_tokens", "timeout_ms"].includes(k)) &&
            !args.shell && !args.tty && !args.sandbox_permissions) {
          id = p.call_id;
          directory = args.workdir ?? cwd;
          shell = foregroundCommand(p.name === "exec_command" ? args.cmd : args.command);
        }
      }
      if (!shell || typeof id !== "string" || !id || this.pending || !commandDirectory(cwd, directory)) { this.unknown = true; return; }
      if (directory !== cwd || !commands.has(shell.trim())) this.firstReviewCall = Math.min(this.firstReviewCall, row.logOrdinal);
      this.pending = { id, command: shell, cwd: directory, received: false, executed: false };
    }
    const pending = this.pending;
    if (!pending) return;
    if (provider === "claude") {
      const receipt = row.toolUseResult;
      const results = blocks.filter(b => b.type === "tool_result");
      if (row.type === "user" && receipt && typeof receipt.stdout === "string" && typeof receipt.stderr === "string" &&
          receipt.interrupted === false && !receipt.backgroundTaskId && !receipt.backgroundedByUser && !receipt.isAsync && !receipt.taskId &&
          results.length === 1 && results[0].tool_use_id === pending.id &&
          (!commands.has(pending.command.trim()) || !results[0].is_error))
        this.pending = undefined;
    } else {
      if (row.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "CommandExecution") {
        const item = p.item;
        const terminal = item.status === "completed" || item.status === "failed" && item.exit_code > 0;
        if (pending.executed || item.cwd !== pending.cwd || !matchesArgv(item.command, pending.command) ||
            !terminal || !Number.isInteger(item.exit_code) || (commands.has(pending.command.trim()) && item.exit_code !== 0)) { this.unknown = true; return; }
        pending.executed = true;
      }
      if (row.type === "response_item" && p?.type === "function_call_output" && p.call_id === pending.id)
        pending.received = true;
      if (pending.received && pending.executed) this.pending = undefined;
    }
  }
}
