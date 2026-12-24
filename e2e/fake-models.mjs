// Fake Anthropic Messages API for the role-workflow e2e. The approach (one local port, a control
// file re-read per request, a JSONL request log) follows babo-jeonguk/paseo-usage-auto-resume (MIT).
// Control file: { "mode": "text" | "limit" | "tool", "text": "reply", "command": "shell command" }
// "tool" asks the agent to run `command` with its Bash tool once, then replies with `text`.
// "role" replies with the next entry of `plan` or `execute` (by the role in the system prompt) on
// each main-loop request, repeating the last entry when the list runs out. On the Messages API an entry may be
// { "command", "text" }: the reply first runs `command` with the Bash tool, then answers `text`.
// A new `scenario` resets role reply counters so independent cases do not consume each other.
// usage: node fake-models.mjs <port> <controlFile> <logFile>
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";

const [port, controlFile, logFile] = process.argv.slice(2);
const turns = { plan: 0, execute: 0, reviewer: 0 };
let scenario;
let firstReviewDeliveryId;
const control = () => {
  try {
    const settings = JSON.parse(readFileSync(controlFile, "utf8"));
    if (settings.scenario !== scenario) {
      scenario = settings.scenario;
      turns.plan = turns.execute = turns.reviewer = 0;
      firstReviewDeliveryId = undefined;
    }
    return settings;
  } catch {
    return {};
  }
};
const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((block) => block.text ?? "").filter(Boolean).join(" ");
const replacePlaceholders = (text, request) => text
  .replaceAll("__PLAN_HASH__", /planHash: ([a-f0-9]{64})/.exec(request)?.[1] ?? "")
  .replaceAll("__COORDINATION_DELIVERY__", /전달 ID: ([^\s]+)/.exec(request)?.[1] ?? "");
// "__HEAD__" becomes the current commit of the control's `headOf` checkout (a disposable e2e clone), so a scripted
// reply can report the commit its own shell step just made.
const headPlaceholder = (text, settings) => !settings.headOf || !text.includes("__HEAD__") ? text
  : text.replaceAll("__HEAD__", execFileSync("git", ["-C", settings.headOf, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
const reviewRequest = "후속 계획을 읽기 전용으로 검증하세요";

async function holdResponse(file, res) {
  const deadline = Date.now() + 170000;
  while (!existsSync(file) && Date.now() < deadline && !res.destroyed)
    await new Promise(resolve => setTimeout(resolve, 25));
}

// OpenAI Responses API, as Codex calls it through a custom model provider.
async function responses(parsed, res) {
  const settings = control();
  const { mode = "text" } = settings;
  let command = settings.command ?? "";
  let { text = "Done." } = settings;
  const input = Array.isArray(parsed.input) ? parsed.input : [];
  const lastUser = input.filter((item) => item.role === "user").at(-1);
  const currentInput = input.slice(input.lastIndexOf(lastUser) + 1);
  const toolOutput = (settings.coordinationSubmit || settings.coordinationCommands ? currentInput : input).findLast((item) => item.type === "function_call_output" || item.type === "custom_tool_call_output");
  const last = textOf(lastUser?.content?.map?.(part => ({ text: part.text ?? part.input_text })) ?? lastUser?.content);
  const instructions = `${parsed.instructions ?? ""}${JSON.stringify(input.filter((item) => item.role === "developer" || item.role === "system"))}`;
  const role = instructions.includes("당신은 계약7 첫 계획의") ? "reviewer" : instructions.includes("당신은 이 사용자의 구현 역할이다") ? "execute" : "plan";
  // Recent Codex sends its tools as an "additional_tools" input item, with shell access through a
  // JavaScript "exec" custom tool; older releases list function tools in `tools`.
  const offered = JSON.stringify([parsed.tools ?? [], input.filter((item) => item.type === "additional_tools")]);
  const tools = [...offered.matchAll(/"name":"([a-z_]+)"/g)].map((match) => match[1]);
  const discovered = currentInput.findLast(item => item.type === "tool_search_output")?.tools ?? [];
  const namespace = discovered.find(tool => tool.type === "namespace" && tool.tools?.some(leaf => leaf.name === "coordination_submit"));
  const provided = tools.find(name => /(?:^|__)coordination_submit$/.test(name));
  const initialCoordination = settings.coordinationSubmit && role === "execute" && turns.execute === 0 &&
    (last.includes("coordination-start-") || discovered.length);
  const submit = !toolOutput && initialCoordination && (namespace ? "coordination_submit" : provided);
  const search = !toolOutput && initialCoordination && !submit && !discovered.length;
  const shell = ["exec", "shell", "exec_command", "shell_command"].find((name) => tools.includes(name));
  const coordinationCommand = role === "execute" && settings.coordinationCommands?.[turns.execute];
  const callsTool = !toolOutput && !!shell && (mode === "tool" || !!coordinationCommand || (mode === "role" && role === "reviewer" && !!settings.reviewerCommand));
  const plannerHold = role === "plan" && tools.length && last === settings.followUpAttempt?.plannerHold?.text
    ? settings.followUpAttempt.plannerHold : null;
  if (mode === "role" && role === "reviewer") command = settings.reviewerCommand ?? "";
  if (coordinationCommand) command = coordinationCommand;
  if (plannerHold) text = plannerHold.reply;
  else if (mode === "role") {
    const list = settings[role] ?? [text];
    const reply = search || submit || (coordinationCommand && callsTool) ? turns[role]
      : toolOutput && !settings.coordinationSubmit && !settings.coordinationCommands ? Math.max(0, turns[role] - 1) : turns[role]++;
    text = list[Math.min(reply, list.length - 1)];
  }
  text = replacePlaceholders(text, last);
  appendFileSync(
    logFile,
    JSON.stringify({
      at: new Date().toISOString(),
      api: "responses",
      model: parsed.model,
      mode,
      role,
      tools,
      system: instructions.length,
      testHost: instructions.includes("시험 실행 위치:"),
      instructions: instructions.slice(0, 200000),
      last: textOf(lastUser?.content?.map?.((part) => ({ text: part.text ?? part.input_text })) ?? lastUser?.content).slice(-2000),
      ...(settings.followUpLog && tools.length ? { request: textOf(lastUser?.content?.map?.((part) => ({ text: part.text ?? part.input_text })) ?? lastUser?.content).slice(0, 40000) } : {}),
      toolResult: toolOutput ? JSON.stringify(toolOutput.output).slice(0, 4000) : undefined,
      callsTool,
      ...(coordinationCommand && callsTool ? { coordinationCommand } : {}),
      ...(submit ? { coordinationCall: namespace ? `${namespace.name}__${submit}` : submit } : {}),
    }) + "\n",
  );
  if (plannerHold) await holdResponse(plannerHold.file, res);
  else if (tools.length) await holdFollowUp(settings.followUpGate, last, res);
  if (res.destroyed) return;
  if (settings.quotaPrompt && textOf(lastUser?.content).includes(settings.quotaPrompt)) {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { code: "insufficient_quota", message: "You've hit your usage limit." } }));
  }
  const rid = `resp_${Date.now()}`,
    mid = `msg_${Date.now()}`;
  const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  let events;
  if (callsTool || search || submit) {
    const callId = `call_${Date.now()}`;
    const args =
      shell === "shell" ? { command: ["bash", "-lc", command] } : shell === "exec_command" ? { cmd: command } : { command };
    const item =
      search ? { type: "tool_search_call", call_id: callId, execution: "client", arguments: { query: "coordination_submit", limit: 1 } }
      : submit ? { type: "function_call", id: `fc_${Date.now()}`, call_id: callId, name: submit, ...(namespace ? { namespace: namespace.name } : {}), arguments: JSON.stringify(settings.coordinationSubmit) }
      : shell === "exec"
        ? {
            type: "custom_tool_call",
            id: `ctc_${Date.now()}`,
            call_id: callId,
            name: "exec",
            input: `const r = await tools.exec_command({ cmd: ${JSON.stringify(command)} });\ntext(r);`,
          }
        : { type: "function_call", id: `fc_${Date.now()}`, call_id: callId, name: shell, arguments: JSON.stringify(args) };
    events = [
      ["response.created", { type: "response.created", response: { id: rid } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: search ? item : { ...item, ...(item.input ? { input: "" } : { arguments: "" }) } }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
      ["response.completed", { type: "response.completed", response: { id: rid, usage } }],
    ];
  } else
    events = [
      ["response.created", { type: "response.created", response: { id: rid } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: mid, role: "assistant", content: [] } }],
      ["response.output_text.delta", { type: "response.output_text.delta", item_id: mid, output_index: 0, content_index: 0, delta: text }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: mid, role: "assistant", content: [{ type: "output_text", text }] } }],
      ["response.completed", { type: "response.completed", response: { id: rid, usage } }],
    ];
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

async function holdFollowUp(gate, text, res) {
  if (!gate) return;
  const kind = text.includes(reviewRequest) ? "review"
    : text.includes("후속 계획 검증 결과를") ? (text.includes('"verdict":"BLOCKED"') ? "revise" : "record")
      : text.includes("검토를 통과한 후속 계획 고정 사본") ? "execute" : "";
  // `match` holds any request whose text contains it (for example the main flow's first executor instruction).
  if (kind === gate.on || (gate.match && text.includes(gate.match))) await holdResponse(gate.file, res);
}

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", async () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {}
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    if (req.url.startsWith("/v1/responses")) return await responses(parsed, res);
    if (!req.url.startsWith("/v1/messages")) return json(404, { error: "fixture" });
    if (req.url.includes("count_tokens")) return json(200, { input_tokens: 10 });
    const settings = control();
    let { mode = "text", command = "" } = settings;
    let { text = "Done." } = settings;
    const system = JSON.stringify(parsed.system ?? "");
    const role = system.includes("당신은 계약7 첫 계획의") ? "reviewer" : system.includes("당신은 이 사용자의 구현 역할이다") ? "execute" : "plan";
    // Hold the real first model response while the early setup is saved, without another agent RPC.
    if (role === "plan" && settings.planGate && (parsed.tools ?? []).length) {
      const deadline=Date.now()+90000;
      while(!existsSync(settings.planGate)&&Date.now()<deadline&&!res.destroyed)
        await new Promise(resolve=>setTimeout(resolve,25));
      if(!existsSync(settings.planGate))return json(503,{error:"first plan gate was not released"});
    }
    const lastUser = (parsed.messages ?? []).filter((m) => m.role === "user").at(-1);
    const last = textOf(lastUser?.content);
    const toolResult = Array.isArray(lastUser?.content)
      ? lastUser.content.find((block) => block.type === "tool_result")
      : undefined;
    const submit = settings.coordinationSubmit && role === "execute" && last.includes("coordination-start-") && !toolResult
      ? (parsed.tools ?? []).find(tool => /(?:^|__)coordination_submit$/.test(tool.name))?.name
      : undefined;
    const coordinationCommand = role === "execute" && settings.coordinationCommands?.[turns.execute];
    const coordinationShell = coordinationCommand && !toolResult && (parsed.tools ?? []).some(tool => tool.name === "Bash");
    if (coordinationCommand) command = coordinationCommand;
    let scriptedShell = false;
    if (mode === "role" && (parsed.tools ?? []).length) {
      const list = settings[role] ?? [text];
      const entry = list[Math.min(turns[role], list.length - 1)];
      if (entry && typeof entry === "object") {
        // A scripted shell step ({ command, text }): run `command` with Bash once, then reply `text` and move on.
        scriptedShell = !toolResult && (parsed.tools ?? []).some(tool => tool.name === "Bash");
        if (scriptedShell) command = entry.command;
        else { text = entry.text; turns[role]++; }
      } else text = list[Math.min(submit || coordinationShell ? turns[role] : turns[role]++, list.length - 1)];
    }
    const received = coordinationCommand && toolResult && (parsed.messages ?? [])
      .filter(message => message.role === "user").map(message => textOf(message.content))
      .findLast(message => /\n전달 ID: [^\s]+/.test(message));
    text = headPlaceholder(replacePlaceholders(text, received || last), settings);
    const questionCall = mode === "question" && !toolResult && (parsed.tools ?? []).some(tool => tool.name === "AskUserQuestion");
    const callsTool = !!coordinationShell || scriptedShell || questionCall || (mode === "tool" && !toolResult && (parsed.tools ?? []).some((tool) => tool.name === "Bash"));
    const attempt = settings.followUpAttempt;
    const wireId = attempt && role === "reviewer" && (parsed.tools ?? []).length && last.includes(reviewRequest) && last.includes(attempt.marker)
      ? /\n전달 ID: ([^\s]+)$/.exec(last)?.[1] : undefined;
    if (wireId) firstReviewDeliveryId ??= wireId;
    const firstAttempt = wireId && wireId === firstReviewDeliveryId;
    appendFileSync(
      logFile,
      JSON.stringify({
        at: new Date().toISOString(),
        mode,
        system: system.length,
        testHost: system.includes("시험 실행 위치:"),
        role,
        last: last.slice(-2000),
        // The whole request, for scenarios that must count what a conversation really received.
        ...(settings.followUpLog && (parsed.tools ?? []).length ? { request: last.slice(0, 40000) } : {}),
        ...(wireId ? { reviewAttempt: { wireId, reply: firstAttempt ? "http-400" : "verdict" } } : {}),
        toolResult: toolResult ? JSON.stringify(toolResult.content).slice(0, 4000) : undefined,
        callsTool,
        ...(coordinationShell ? { coordinationCommand } : {}),
        ...(scriptedShell ? { scriptedCommand: command } : {}),
        ...(submit ? { coordinationCall: submit } : {}),
        ...(settings.coordinationLog ? { coordinationTools: (parsed.tools ?? []).map(tool => tool.name).filter(name => /coordination/.test(name)) } : {}),
      }) + "\n",
    );
    if (wireId) {
      await holdResponse(firstAttempt ? attempt.firstGate : attempt.retryGate, res);
      if (res.destroyed) return;
      // Return a workflow-transient failure. SDK HTTP retries retain the original wire ID
      // and keep failing, so a successful verdict requires a new host delivery.
      if (firstAttempt)
        return json(400, { type: "error", error: { type: "invalid_request_error", message: "Fixture reviewer service overloaded." } });
    } else if ((parsed.tools ?? []).length) {
      await holdFollowUp(settings.followUpGate, last, res);
    }
    if (res.destroyed) return;
    if ((settings.failRole === role && (parsed.tools ?? []).length) ||
        (settings.quotaPrompt && last.includes(settings.quotaPrompt))) {
      // Non-retryable at the SDK boundary: the workflow must own the later retry.
      return json(400, { type: "error", error: { type: "invalid_request_error", message: "Credit balance is too low. Please top up your account." } });
    }
    if (mode === "limit") {
      const reset = Math.floor(Date.now() / 1000) + 5400;
      return json(
        429,
        { type: "error", error: { type: "rate_limit_error", message: "usage limit" } },
        {
          "retry-after": "5400",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(reset),
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
        },
      );
    }
    const id = `msg_fixture_${Date.now()}`;
    const model = parsed.model ?? "claude-fixture";
    const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    if (callsTool || submit) {
      const input = submit ? settings.coordinationSubmit : questionCall ? { questions: settings.questions } : { command, description: "fixture command" };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const [event, data] of [
        ["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name: submit || (questionCall ? "AskUserQuestion" : "Bash"), input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }],
        ["message_stop", { type: "message_stop" }],
      ])
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return res.end();
    }
    if (!parsed.stream)
      return json(200, { id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [event, data] of [
      ["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
      ["message_stop", { type: "message_stop" }],
    ])
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  });
}).listen(Number(port), "127.0.0.1", () => console.log(`fake models on ${port}`));
