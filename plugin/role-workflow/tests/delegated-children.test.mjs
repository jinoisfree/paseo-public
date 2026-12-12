import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { currentDelegationAvailable, delegatedWritersSettled, observeDelegatedChildren } from "../server/delegated-children.ts";

const parent = "12345678-1111-4222-8111-0123456789ab", child = "12345678-1111-4222-8111-0123456789ac";
const assignment = "Implement the assigned file.\npaseo-assignment delivery A";
const result = (id, content) => ({ type: "tool_result", tool_use_id: id, content });
function fixture(t, provider) {
  const temp = mkdtempSync(path.join(tmpdir(), "child-evidence-"));
  const original = process.env.PASEO_HOME;
  t.after(() => {
    process.env.PASEO_HOME = original;
    rmSync(temp, { recursive: true, force: true });
  });
  const cwd = path.join(temp, "repo"), home = path.join(temp, provider), file = path.join(cwd, "a.txt");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  writeFileSync(file, "one\n");
  git("add", "a.txt");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-qm", "base");
  process.env.PASEO_HOME = temp;
  const key = provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  writeFileSync(path.join(temp, "config.json"), JSON.stringify({ agents: { providers: { [provider]: { env: { [key]: home } } } } }));
  const agent = { id: "agent", cwd, provider, status: "idle", activeTurn: null, updatedAt: "2026-01-01T00:00:00Z", persistence: { provider, nativeHandle: parent, sessionId: parent },
    currentModeId: provider === "codex" ? "full-access" : "bypassPermissions", pendingPermissions: [] };
  const api = { agents: { ref: () => ({ refresh: async () => ({ agent }) }) },
    providers: { listModels: async () => ({ models: [{ id: "chosen", thinkingOptions: [{ id: "high" }] }] }) } };
  const query = { agentId: agent.id, deliveryId: "delivery", cwd, provider, baseCommit: git("rev-parse", "HEAD"),
    branches: [{ id: "A", model: "chosen", thinking: "high", files: ["a.txt"] }] };
  const save = (file, rows) => writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(file, "two\n");
  let parentFile, childFile, parentRows, childRows;
  if (provider === "codex") {
    const dir = path.join(home, "sessions", "2026", "12", "12");
    mkdirSync(dir, { recursive: true });
    parentFile = path.join(dir, "rollout-2026-" + parent + ".jsonl");
    childFile = path.join(dir, "rollout-2026-" + child + ".jsonl");
    execFileSync("sqlite3", [path.join(home, "state_5.sqlite"),
      `create table thread_spawn_edges(parent_thread_id, child_thread_id); insert into thread_spawn_edges values('${parent}','${child}'); create table threads(id primary key, rollout_path); insert into threads values('${parent}','${parentFile}'),('${child}','${childFile}');`]);
    const meta = (id, more) => ({ type: "session_meta", payload: { id, cwd, ...more } });
    const event = (thread_id, turn_id, item) => ({ type: "event_msg", payload: { type: "item_completed", thread_id, turn_id, item } });
    const activity = (id, kind) => event(parent, "p", { type: "SubAgentActivity", id, kind, agent_thread_id: child,
      model: "chosen", reasoning_effort: "high" });
    parentRows = [meta(parent), { type: "response_item", payload: { type: "function_call", name: "spawn_agent", call_id: "spawn",
      arguments: JSON.stringify({ message: assignment }) } }, activity("spawn", "started"), activity("subagent-completed-c", "completed")];
    childRows = [meta(child, { parent_thread_id: parent }), { type: "turn_context", payload: { turn_id: "c", cwd, model: "chosen", effort: "high" } },
      event(child, "c", { type: "FileChange", id: "write", status: "completed", changes: {
        [file]: { type: "update", unified_diff: "@@ -1 +1 @@\n-one\n+two\n" } } }),
      { type: "event_msg", payload: { turn_id: "c", type: "task_complete" } }];
  } else {
    const root = path.join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    const dir = path.join(root, parent, "subagents"), id = "acaccab";
    mkdirSync(dir, { recursive: true });
    parentFile = path.join(root, parent + ".jsonl");
    childFile = path.join(dir, "agent-" + id + ".jsonl");
    writeFileSync(childFile.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({
      finished: true, spawnDepth: 1, agentType: "general-purpose", toolUseId: "spawn" }));
    parentRows = [{ type: "assistant", sessionId: parent, cwd, message: { content: [{ type: "tool_use", name: "Agent", id: "spawn",
      input: { prompt: assignment, subagent_type: "general-purpose" } }] } },
      { type: "user", sessionId: parent, toolUseResult: { status: "completed", agentId: id, resolvedModel: "chosen" },
        message: { content: [result("spawn", "complete")] } }];
    childRows = [{ type: "assistant", effort: "high", message: { model: "chosen", content: [{
      type: "tool_use", name: "Edit", id: "edit", input: { file_path: file, old_string: "one", new_string: "two" } }] } },
      { type: "user", message: { content: [result("edit", "The file " + file + " has been updated successfully.")] } },
      { type: "assistant", message: { stop_reason: "end_turn" } }].map(r => ({ ...r, cwd, sessionId: parent, agentId: id, isSidechain: true }));
  }
  const dispatch = "배정을 시작하세요.\n" + assignment + "\n전달 ID: delivery";
  if (provider === "codex") parentRows.splice(1, 0,
    { type: "turn_context", payload: { cwd, sandbox_policy: { type: "workspace-write", writable_roots: [] } } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: dispatch }] } });
  else parentRows.unshift({ type: "user", cwd, sessionId: parent, permissionMode: "acceptEdits", message: { content: dispatch } });
  const persist = () => { save(parentFile, parentRows); save(childFile, childRows); };
  persist();
  return { api, agent, query, file, home, childFile, dispatch, parentRows, childRows, persist };
}

for (const provider of ["claude", "codex"]) {
  test(provider + " reconciles child writes, receipts, assignment and actual bytes", async t => {
    const f = fixture(t, provider);
    assert.equal(await currentDelegationAvailable(f.api, "agent", { ...f.query.branches[0], provider }), true);
    const read = () => observeDelegatedChildren(f.api, f.query);
    const good = await read();
    assert.equal(good.kind, "observed");
    assert.deepEqual(good.children[0].files, ["a.txt"]);
    writeFileSync(f.file, "parent changed this after the child\n");
    assert.equal((await read()).kind, "unavailable");
    writeFileSync(f.file, "two\n");
    f.query.deliveryId = "previous-delivery";
    assert.equal((await read()).kind, "unavailable");
    f.query.deliveryId = "delivery";
    f.query.branches[0].thinking = "low";
    assert.equal((await read()).kind, "unavailable");
    f.query.branches[0].thinking = "high";
    f.query.branches[0].files = ["other"];
    assert.equal((await read()).kind, "unavailable");
    f.query.branches[0].files = ["a.txt"];
    f.parentRows.pop();
    f.persist();
    assert.equal((await read()).kind, "unavailable");
    assert.equal(readFileSync(f.file, "utf8"), "two\n");
  });
  test(provider + " rejects read-only mode, unknown model, mismatched native handles and duplicate spawns", async t => {
    const f = fixture(t, provider);
    assert.equal(await currentDelegationAvailable(f.api, "agent", { provider, model: "unknown", thinking: "high" }), false);
    f.agent.currentModeId = "read-only";
    assert.equal(await currentDelegationAvailable(f.api, "agent"), false);
    f.parentRows.push(f.parentRows[provider === "codex" ? 3 : 1]);
    f.persist();
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
    f.agent.persistence.nativeHandle = child;
    assert.equal(await currentDelegationAvailable(f.api, "agent"), false);
  });
}

for (const provider of ["codex", "claude"]) {
  test(provider + " verifies a new file in a new directory under workspace-write permissions", async t => {
    const f = fixture(t, provider);
    f.agent.currentModeId = provider === "codex" ? "auto" : "acceptEdits";
    assert.equal(await currentDelegationAvailable(f.api, "agent"), true);
    const dir = path.join(f.query.cwd, "feature"), file = path.join(dir, "new.txt");
    mkdirSync(dir);
    writeFileSync(file, "새 파일\n");
    f.query.branches[0].files.push("feature");
    if (provider === "codex") {
      f.childRows[2].payload.item.changes[file] = { type: "add", content: "새 파일\n" };
    } else {
      const block = { type: "tool_use", id: "write", name: "Write", input: { file_path: file, content: "새 파일\n" } };
      f.childRows[0].message.content.push(block);
      f.childRows[1].message.content.push(result("write", "File created successfully at: " + file));
    }
    f.persist();
    const observed = await observeDelegatedChildren(f.api, f.query);
    assert.equal(observed.kind, "observed");
    assert.deepEqual(observed.children[0].files, ["a.txt", "feature/new.txt"]);
    writeFileSync(file, "새 파일");
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
  });
}

test("SDK auto cannot override native Codex read-only permissions", async t => {
  const f = fixture(t, "codex");
  f.agent.currentModeId = "auto";
  f.parentRows.push({ type: "turn_context", payload: { cwd: f.query.cwd, approval_policy: "on-request",
    sandbox_policy: { type: "read-only" }, permission_profile: { type: "managed",
      file_system: { type: "restricted", entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }] },
      network: "restricted" } } });
  f.persist();
  assert.equal(await currentDelegationAvailable(f.api, "agent"), false);
});

for (const provider of ["codex", "claude"]) {
  test(provider + " rejects parent writes to the branch before its spawn, even when child final bytes match", async t => {
    const f = fixture(t, provider);
    if (provider === "codex") {
      f.parentRows.splice(3, 0, { type: "event_msg", payload: { thread_id: parent, type: "item_completed",
        item: { type: "FileChange", status: "completed", changes: { [f.file]: { type: "add", content: "one\n" } } } } });
    } else {
      f.parentRows.splice(1, 0, { type: "assistant", sessionId: parent, cwd: f.query.cwd,
        message: { content: [{ type: "tool_use", id: "parent-write", name: "Write",
          input: { file_path: f.file, content: "one\n" } }] } });
    }
    f.persist();
    const observed = await observeDelegatedChildren(f.api, f.query);
    assert.equal(observed.kind, "unavailable");
    assert.match(observed.reason, /부모 대화/);
  });
}

test("Codex workspace grants must cover the selected target in both native policies", async t => {
  const f = fixture(t, "codex");
  f.parentRows[0].payload.runtime_workspace_roots = [f.query.cwd];
  const rootRead = { path: { type: "special", value: { kind: "root" } }, access: "read" };
  const projectWrite = { path: { type: "special", value: { kind: "project_roots" } }, access: "write" };
  const entries = [rootRead, projectWrite];
  f.parentRows[1].payload.permission_profile = { type: "managed", file_system: { type: "restricted", entries } };
  f.persist();
  assert.equal(await currentDelegationAvailable(f.api, "agent", undefined, f.query.cwd), true);
  assert.equal(await currentDelegationAvailable(f.api, "agent", undefined, path.dirname(f.query.cwd)), false);
  entries.push({ path: { type: "path", path: f.query.cwd }, access: "deny" });
  f.persist();
  assert.equal(await currentDelegationAvailable(f.api, "agent", undefined, f.query.cwd), false);
});

for (const provider of ["codex", "claude"]) {
  test(provider + " rejects opaque parent shell calls even when the final child bytes match", async t => {
    const f = fixture(t, provider);
    if (provider === "codex") f.parentRows.splice(3, 0, { type: "response_item",
      payload: { type: "custom_tool_call", name: "exec", input: "arbitrary code" } });
    else f.parentRows.splice(1, 0, { type: "assistant", sessionId: parent, cwd: f.query.cwd,
      message: { content: [{ type: "tool_use", id: "shell", name: "Bash", input: { command: "arbitrary command" } }] } });
    f.persist();
    const observed = await observeDelegatedChildren(f.api, f.query);
    assert.equal(observed.kind, "unavailable");
    assert.match(observed.reason, /범위를 확인/);
  });
}

for (const provider of ["codex", "claude"]) {
  test(provider + " permits parent verification and commit after the native receipt and verifies committed bytes", async t => {
    const f = fixture(t, provider);
    execFileSync("git", ["-C", f.query.cwd, "add", "a.txt"]);
    execFileSync("git", ["-C", f.query.cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
      "commit", "-qm", "Child implementation"]);
    if (provider === "codex") f.parentRows.push({ type: "response_item",
      payload: { type: "custom_tool_call", name: "exec", input: "run checks and commit" } });
    else f.parentRows.push({ type: "assistant", sessionId: parent, cwd: f.query.cwd,
      message: { content: [{ type: "tool_use", name: "Bash", id: "check", input: { command: "run checks and commit" } }] } });
    f.persist();
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "observed");
    writeFileSync(f.file, "parent edited test target after the receipt");
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
  });
}

test("Claude async launch plus a user-written notification cannot attest parent receipt", async t => {
  const f = fixture(t, "claude");
  const tool = f.parentRows.at(-1).toolUseResult;
  tool.status = "async_launched";
  tool.isAsync = true;
  f.parentRows.push({ type: "api-request-blob", sessionId: parent, message: { role: "user", content:
    [{ type: "text", text: "<task-notification><task-id>" + tool.agentId +
      "</task-id><tool-use-id>spawn</tool-use-id><status>completed</status></task-notification>" }] } });
  f.persist();
  const observation = await observeDelegatedChildren(f.api, f.query);
  assert.equal(observation.kind, "unavailable");
  assert.match(observation.reason, /완료 수신/);
});

for (const provider of ["claude", "codex"]) {
  test(provider + " releases only a hash-bound idle writer with exhaustively finished children, never the failed result", async t => {
    const f = fixture(t, provider);
    f.query.branches[0].model = "different-from-runtime";
    const settled = () => delegatedWritersSettled(f.api, f.query);
    assert.equal(await settled(), false, "no fixed dispatch hash");
    f.query.deliveryHash = createHash("sha256").update(f.dispatch).digest("hex");
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
    assert.equal(await settled(), true, "terminal child independent of implementation credit");
    f.query.deliveryHash = "0".repeat(64);
    assert.equal(await settled(), false, "wrong dispatch checksum");
    f.query.deliveryHash = createHash("sha256").update(f.dispatch).digest("hex");
    f.agent.activeTurn = { id: "another-turn" };
    assert.equal(await settled(), false);
    f.agent.activeTurn = null;
    const last = f.childRows.pop();
    f.persist();
    assert.equal(await settled(), false, "incomplete child");
    f.childRows.push(last);
    f.persist();
    if (provider === "codex") {
      execFileSync("sqlite3", [path.join(f.home, "state_5.sqlite"),
        `INSERT INTO thread_spawn_edges VALUES('${parent}','12345678-1111-4222-8111-0123456789ad')`]);
    } else writeFileSync(path.join(path.dirname(f.childFile), "agent-extra.meta.json"), '{"finished":false}');
    assert.equal(await settled(), false, "unaccounted sibling");
  });
}

for (const provider of ["claude", "codex"]) {
  test(provider + " failed evidence can release a writer after an attested foreground git status", async t => {
    const f = fixture(t, provider);
    f.query.deliveryHash = createHash("sha256").update(f.dispatch).digest("hex");
    let shell, receipt;
    if (provider === "claude") {
      shell = { type: "assistant", sessionId: parent, cwd: f.query.cwd,
        message: { content: [{ type: "tool_use", id: "status", name: "Bash", input: { command: "git status" } }] } };
      receipt = { type: "user", sessionId: parent, message: { content: [result("status", "status output")] },
        toolUseResult: { stdout: "status output", stderr: "", interrupted: false } };
    } else {
      shell = { type: "response_item", payload: { type: "function_call", name: "exec_command",
        call_id: "status", arguments: JSON.stringify({ cmd: "git status" }) } };
      receipt = { type: "response_item", payload: { type: "function_call_output", call_id: "status", output: "done" } };
    }
    f.parentRows.splice(provider === "claude" ? 1 : 3, 0, shell);
    f.persist();
    assert.equal(await delegatedWritersSettled(f.api, f.query), false);
    if (provider === "codex") f.parentRows.push({ type: "event_msg", payload: { type: "item_completed", thread_id: parent,
      item: { type: "CommandExecution", cwd: f.query.cwd, status: "completed", exit_code: 0,
        command: ["/bin/zsh", "-lc", "git status"] } } });
    f.parentRows.push(receipt);
    f.persist();
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
    assert.equal(await delegatedWritersSettled(f.api, f.query), true);
    if (provider === "claude") shell.message.content[0].input.command += " &";
    else shell.payload.arguments = '{"cmd":"git status && something-else"}';
    f.persist();
    assert.equal(await delegatedWritersSettled(f.api, f.query), false);
  });
}

for (const provider of ["claude", "codex"]) {
  test(provider + " rejects unassigned launches and reactivation past a child's terminal receipt", async t => {
    const f = fixture(t, provider);
    const extra = provider === "codex" ? { type: "response_item", payload: { type: "function_call", name: "spawn_agent",
      call_id: "extra", arguments: JSON.stringify({ message: "unassigned" }) } } : { type: "assistant", sessionId: parent,
      message: { content: [{ type: "tool_use", name: "Agent", id: "extra", input: { prompt: "unassigned" } }] } };
    f.parentRows.push(extra);
    f.persist();
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
    f.parentRows.pop();
    f.parentRows.push(provider === "codex" ? { type: "response_item", payload: { type: "function_call", name: "followup_task",
      arguments: JSON.stringify({ target: child, message: "more work" }) } } : { type: "assistant", sessionId: parent,
      message: { content: [{ type: "tool_use", name: "SendMessage", input: { to: "acaccab" } }] } });
    f.persist();
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable");
  });
}

for (const provider of ["claude", "codex"]) {
  test(provider + " can release a completed foreground check only after the last assigned child receipt", async t => {
    const f = fixture(t, provider);
    f.query.deliveryHash = createHash("sha256").update(f.dispatch).digest("hex");
    f.query.branches[0].model = "unapproved-runtime";
    f.query.branches[0].childId = provider === "claude" ? "acaccab" : child;
    const original = [...f.parentRows];
    const cmd = 'git diff --check && npm test && git add -- a.txt && git commit -m "Review child changes"';
    const rows = (requested, executed = requested, directory = f.query.cwd) => provider === "claude" ? [
      { type: "assistant", sessionId: parent, cwd: directory,
        message: { content: [{ type: "tool_use", name: "Bash", id: "review", input: { command: requested } }] } },
      { type: "user", sessionId: parent, message: { content: [result("review", "finished")] },
        toolUseResult: { stdout: "finished", stderr: "", interrupted: false } },
    ] : [
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "review",
        arguments: JSON.stringify({ cmd: requested, workdir: directory }) } },
      { type: "event_msg", payload: { type: "item_completed", thread_id: parent,
        item: { type: "CommandExecution", cwd: directory, command: ["/bin/zsh", "-lc", executed], status: "completed", exit_code: 0 } } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "review", output: "Process exited with code 0" } },
    ];
    const check = async (calls, before = false) => {
      f.parentRows.splice(0, f.parentRows.length, ...original);
      f.parentRows.splice(before ? f.parentRows.length - 1 : f.parentRows.length, 0, ...calls);
      f.persist();
      return delegatedWritersSettled(f.api, f.query);
    };
    assert.equal(await check(rows(cmd)), true);
    assert.equal((await observeDelegatedChildren(f.api, f.query)).kind, "unavailable", "returning a folder confers no model credit");
    assert.equal(await check(rows(cmd), true), false, "command started before all children completed");
    assert.equal(await check(rows(cmd).slice(0, -1)), false, "missing receipt");
    const foregroundScript = [
      'check() { sh -c "$1"; }', 'check "git diff --check" && npm test 2>&1 | tee test.log',
      "python3 - <<'PY'", 'print("finished")', "PY",
    ].join("\n");
    assert.equal(await check(rows(foregroundScript)), true, "native foreground completion for the full script");
    assert.equal(await check(rows(foregroundScript), true), false, "opaque script during child work");
    const docs = path.join(f.query.cwd, "docs");
    mkdirSync(docs);
    assert.equal(await check(rows(foregroundScript, foregroundScript, docs)), true, "real check from the task document folder");
    assert.equal(await check(rows(cmd, cmd, path.dirname(f.query.cwd))), false, "unrelated working directory");
    for (const unsafe of ["npm test &", "nohup npm test", "npm test; disown", "setsid npm test", "cat <(npm test)"])
      assert.equal(await check(rows(unsafe)), false);
    if (provider === "codex") {
      assert.equal(await check(rows(cmd, "npm test")), false, "mismatched actual argv");
      const running = rows("npm test");
      running[1].payload.item.status = "in_progress";
      assert.equal(await check(running), false);
    } else {
      const background = rows("npm test");
      background[1].toolUseResult.backgroundTaskId = "still-running";
      assert.equal(await check(background), false);
    }
    f.query.branches[0].childId = "unrelated-child";
    assert.equal(await check(rows(cmd)), false, "fixed branch child ID differs");
  });
}

test("settling a Claude child byte inspection requires its scoped foreground call and matching native receipt", async t => {
  const f = fixture(t, "claude");
  f.query.deliveryHash = createHash("sha256").update(f.dispatch).digest("hex");
  const original = structuredClone(f.childRows), childRow = original[0];
  const assistantId = "47652eef-fee0-4d21-9006-2b09b4f09eb6";
  const shell = { type: "tool_use", name: "Bash", id: "inspect-bytes", input: { command: "xxd a.txt; wc -c < a.txt" } };
  const finish = { type: "tool_result", tool_use_id: shell.id, is_error: false, content: "00000000: 7477 6f0a  two.\n4" };
  async function check(command, receipt = { sourceToolAssistantUUID: assistantId }, tool = finish, background = false) {
    const call = { ...childRow, uuid: assistantId, message: { content: [{ ...shell, input: { command, run_in_background: background } }] } };
    const received = { ...original[1], ...receipt, parentUuid: assistantId, message: { content: [tool] } };
    f.childRows.splice(0, f.childRows.length, ...original.slice(0, -1), call, received, original.at(-1));
    f.persist();
    return delegatedWritersSettled(f.api, f.query);
  }
  const cmd = shell.input.command;
  assert.equal(await check(cmd), true);
  assert.equal(await check(cmd, { sourceToolAssistantUUID: "some-other-call" }), false);
  assert.equal(await check(cmd, undefined, { ...finish, tool_use_id: "someone-else" }), false);
  assert.equal(await check(cmd, undefined, { ...finish, content: "Task is running in the background" }), false);
  assert.equal(await check(cmd, undefined, { ...finish, is_error: true }), false);
  assert.equal(await check(cmd, undefined, finish, true), false);
  for (const bad of ["xxd a.txt > output", "xxd a.txt other", "xxd a.txt &", "wc -c < ../other", "xxd a.txt; echo more"])
    assert.equal(await check(bad), false, bad);
});
