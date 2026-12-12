// Writer termination is independent of child authorship and verification results.
type Row = Record<string, any>;
const commands = new Set(["pwd", "git status", "git status --short", "git status -sb", "git status --porcelain",
  "git status --porcelain=v1", "git status --porcelain=v2"]);
// Parse only complete foreground commands. Unrecognized shell syntax is never inferred to have settled.
function reviewStep(step: string) {
  if (commands.has(step) || ["npm test", "npm run typecheck", "npm run e2e", "git rev-parse HEAD",
      "python3 -m unittest discover -s scripts -p 'test_*.py'"].includes(step)) return true;
  if (/^git diff(?: (?:--cached|--staged|--stat|--name-only|--check|--no-ext-diff|HEAD))*$/.test(step)) return true;
  const words = step.split(" ");
  if ((words[0] === "git" && words[1] === "add") || (words[0] === "node" && words[1] === "--test")) {
    const paths = words.slice(words[2] === "--" ? 3 : 2);
    return paths.length > 0 && paths.every(file => /^[\p{L}\p{N}_.][\p{L}\p{N}_./-]*$/u.test(file) &&
      !file.split("/").includes(".."));
  }
  return /^git commit -(?:m|qm) (?:"[\p{L}\p{N} .,/:_()#-]+"|'[\p{L}\p{N} .,/:_()#-]+'|[\p{L}\p{N}_.-]+)$/u.test(step);
}

function command(value: unknown) {
  if (typeof value !== "string" || value.length > 4096 || /[\r\n\t]/.test(value)) return undefined;
  const steps = value.split("&&").map(s => s.trim());
  return steps.every(reviewStep) ? value : undefined;
}

function matchesArgv(value: unknown, expected: string) {
  if (!Array.isArray(value) || !value.every(v => typeof v === "string")) return false;
  if (value.length === 3 && ["/bin/bash", "/bin/zsh", "/bin/sh"].includes(value[0]) &&
      ["-lc", "-c"].includes(value[1])) return value[2] === expected;
  if (expected.includes("&&")) return false;
  const words = expected.trim().match(/"[^"]*"|'[^']*'|[^ ]+/g) ?? [];
  return words.length === value.length && words.every((word, i) =>
    (word.startsWith('"') || word.startsWith("'") ? word.slice(1, -1) : word) === value[i]);
}

export class ParentReadCommands {
  private unknown = false;
  private pending: { id: string; command: string; received: boolean; executed: boolean } | undefined;
  private firstReviewCall = Infinity;
  settledAfter(lastChildReceipt: number) {
    return !this.unknown && !this.pending && this.firstReviewCall > lastChildReceipt;
  }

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
      if (!commands.has(shell.trim())) this.firstReviewCall = Math.min(this.firstReviewCall, row.logOrdinal);
      this.pending = { id, command: shell, received: false, executed: false };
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
        if (pending.executed || item.cwd !== cwd || !matchesArgv(item.command, pending.command) ||
            !terminal || !Number.isInteger(item.exit_code) || (commands.has(pending.command.trim()) && item.exit_code !== 0)) { this.unknown = true; return; }
        pending.executed = true;
      }
      if (row.type === "response_item" && p?.type === "function_call_output" && p.call_id === pending.id)
        pending.received = true;
      if (pending.received && pending.executed) this.pending = undefined;
    }
  }
}
