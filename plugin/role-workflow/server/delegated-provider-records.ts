import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { within } from "../shared/subagent-plan";
import type { DelegatedChildQuery } from "./delegated-children";
import { changedOwnedFiles, DelegatedFiles, EvidenceFailure, requireEvidence, shownPath } from "./delegated-file-evidence";
import { ParentReadCommands } from "./delegated-read-commands";
import { paseoHome } from "./paths";

const exec = promisify(execFile);
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
type Row = Record<string, any>;
type Provider = DelegatedChildQuery["provider"];
type Branch = DelegatedChildQuery["branches"][number];

function one<T>(values: T[], stage: EvidenceFailure["stage"] = "completion"): T {
  requireEvidence(values.length === 1, stage);
  return values[0];
}

async function checkedFile(directory: string, file: string) {
  const root = await realpath(directory);
  const resolved = await realpath(file);
  const relative = path.relative(root, resolved);
  requireEvidence(relative && !relative.split(path.sep).includes("..") && !path.isAbsolute(relative));
  const info = await stat(resolved);
  requireEvidence(info.isFile());
  return resolved;
}

async function records(root: string, file: string, select: (row: Row) => boolean, first = false): Promise<Row[]> {
  const stream = createReadStream(await checkedFile(root, file), { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const matched: Row[] = [];
  try {
    for await (const line of lines) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (!select(row)) continue;
      matched.push(row);
      if (first) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return matched;
}

async function providerHome(provider: Provider) {
  let configured: string | undefined;
  const envKey = provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  try {
    const config = JSON.parse(await readFile(path.join(paseoHome(), "config.json"), "utf8"));
    configured = config.agents?.providers?.[provider]?.env?.[envKey];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const home = configured === undefined ? process.env[envKey] ?? path.join(homedir(), "." + provider) : configured;
  requireEvidence(typeof home === "string" && path.isAbsolute(home));
  return home;
}

async function codexRecords(home: string, id: string, select: (row: Row) => boolean, first = false) {
  requireEvidence(uuid.test(id));
  const db = await checkedFile(home, path.join(home, "state_5.sqlite"));
  const { stdout } = await exec("sqlite3", ["-batch", "-init", "/dev/null", "-readonly", "-json", db,
    `SELECT rollout_path FROM threads WHERE id = '${id}'`], { timeout: 5_000, maxBuffer: 64 * 1024 });
  const file = one<{ rollout_path: string }>(JSON.parse(stdout)).rollout_path;
  requireEvidence(typeof file === "string" && path.isAbsolute(file) && path.basename(file).endsWith("-" + id + ".jsonl"));
  return records(path.join(home, "sessions"), file, select, first);
}
function meta(rows: Row[], id: string) {
  return one(rows.filter(row => row.type === "session_meta" && row.payload?.id === id)).payload;
}

function projectKey(cwd: string) {
  const escaped = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (escaped.length <= 200) return escaped;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (31 * hash + cwd.charCodeAt(i)) | 0;
  return escaped.slice(0, 200) + "-" + Math.abs(hash).toString(36);
}

function dispatchText(provider: Provider, row: Row): string[] {
  if (provider === "codex") {
    const p = row.payload;
    return row.type === "response_item" && p?.type === "message" && p.role === "user" && Array.isArray(p.content) ?
      p.content.filter((b: Row) => b.type === "input_text").map((b: Row) => b.text) : [];
  }
  if (row.type !== "user" || row.toolUseResult) return [];
  if (typeof row.message?.content === "string") return [row.message.content];
  return blocks(row).filter(b => b.type === "text").map(b => b.text);
}

// Native receipts describe patch tools. A shell, custom execution tool or MCP invocation
// can write without a FileChange receipt, so the parent cannot claim exclusive child authorship.
function opaqueParentCall(provider: Provider, row: Row) {
  if (provider === "claude") {
    if (row.type !== "assistant") return false;
    const observed = ["Agent", "Write", "Edit", "Read", "Glob", "Grep", "TaskCreate", "TaskGet",
      "TaskList", "TaskUpdate", "TaskOutput", "TaskStop", "SendMessage", "TodoWrite", "ToolSearch", "AskUserQuestion"];
    return blocks(row).some(b => b.type === "tool_use" && !observed.includes(b.name));
  }
  const p = row.payload;
  if (row.type !== "response_item" || !["function_call", "custom_tool_call", "local_shell_call"].includes(p?.type))
    return false;
  if (p.namespace === "collaboration" || p.namespace == null) {
    if (["spawn_agent", "list_agents", "wait_agent", "interrupt_agent", "send_message", "followup_task",
      "wait", "send_input", "close_agent", "resume_agent"].includes(p.name)) return false;
  }
  if (p.name === "apply_patch" && (p.namespace == null || p.namespace === "functions")) return false;
  if (p.namespace === "clock" && p.name === "sleep") return false;
  return !["request_user_input", "request_user_input_async"].includes(p.name);
}

export async function parentRecord(provider: Provider, id: string, cwd: string, deliveryId?: string) {
  requireEvidence(uuid.test(id) && path.isAbsolute(cwd));
  const home = await providerHome(provider);
  let nativeMode: Row | undefined;
  let dispatches = 0;
  let dispatchHash: string | undefined;
  const readCommands = new ParentReadCommands();
  let spawnCount = 0;
  let earlierSpawn = false;
  let resumed = false;
  const reactivations: { ordinal: number; target: unknown }[] = [];
  let ordinal = 0;
  let firstOpaque = Infinity;
  const active = (row: Row) => {
    row.logOrdinal = ++ordinal;
    if (!deliveryId) return false;
    for (const text of dispatchText(provider, row)) {
      if (typeof text !== "string" || !text.split(/\r?\n/).includes("전달 ID: " + deliveryId)) continue;
      dispatches++;
      dispatchHash = createHash("sha256").update(text).digest("hex");
    }
    return dispatches === 1;
  };
  if (provider === "codex") {
    const rows = await codexRecords(home, id, row => {
      if (row.type === "turn_context") nativeMode = row.payload;
      const sent = active(row);
      if (sent) {
        const opaque = opaqueParentCall(provider, row);
        if (opaque) firstOpaque = Math.min(firstOpaque, ordinal);
        if (row.type !== "event_msg" || row.payload?.thread_id === id) readCommands.observe(provider, row, opaque, cwd);
      }
      const p = row.payload;
      if (row.type === "session_meta" && p?.id === id) return true;
      if (!sent) {
        if (row.type === "response_item" && p?.type === "function_call" && p.name === "spawn_agent") earlierSpawn = true;
        return false;
      }
      if (row.type === "response_item" && p?.type === "function_call") {
        if (p.name === "spawn_agent") spawnCount++;
        if (p.name === "send_message") resumed = true;
        if (["followup_task", "resume_agent", "send_input"].includes(p.name)) {
          resumed = true;
          const args = JSON.parse(p.arguments);
          reactivations.push({ ordinal, target: args.target ?? args.id });
        }
      }
      return row.type === "response_item" && p?.type === "function_call" && p.name === "spawn_agent" &&
        p.arguments?.includes(deliveryId) || row.type === "event_msg" && p?.type === "item_completed" &&
        p.thread_id === id && ["FileChange", "SubAgentActivity"].includes(p.item?.type);
    });
    const session = meta(rows, id);
    requireEvidence(await realpath(session.cwd) === await realpath(cwd));
    if (nativeMode) nativeMode = { ...nativeMode, workspaceRoots: session.runtime_workspace_roots };
    return { rows, root: home, nativeMode, dispatches, dispatchHash, firstOpaque, spawnCount, earlierSpawn, resumed, reactivations, readCommands };
  }
  const canonical = await realpath(cwd);
  const projects = path.join(home, "projects");
  const matches = new Set<string>();
  for (const key of new Set([projectKey(cwd), projectKey(canonical)])) {
    const candidate = path.join(projects, key, id + ".jsonl");
    try { matches.add(await checkedFile(projects, candidate)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const file = one([...matches], "session");
  let seenIdentity = false;
  const rows = await records(projects, file, row => {
    if (row.sessionId !== id || row.isSidechain) return false;
    if (row.permissionMode !== undefined) nativeMode = { type: row.permissionMode, cwd: row.cwd };
    const sent = active(row);
    if (sent) {
      const opaque = opaqueParentCall(provider, row);
      if (opaque) firstOpaque = Math.min(firstOpaque, ordinal);
      readCommands.observe(provider, row, opaque, cwd);
    }
    const identity = !seenIdentity && (row.cwd === cwd || row.cwd === canonical);
    if (identity) seenIdentity = true;
    if (!sent && row.type === "assistant" && blocks(row).some(b => b.type === "tool_use" && b.name === "Agent")) earlierSpawn = true;
    if (sent && row.type === "assistant") {
      const uses = blocks(row).filter(b => b.type === "tool_use");
      spawnCount += uses.filter(b => b.name === "Agent").length;
      for (const call of uses.filter(b => b.name === "SendMessage")) {
        resumed = true;
        reactivations.push({ ordinal, target: call.input?.to ?? call.input?.recipient });
      }
    }
    if (identity || !sent) return identity;
    return row.type === "assistant" && blocks(row).some(b => b.type === "tool_use" &&
      (b.name === "Agent" && b.input?.prompt?.includes(deliveryId) || b.name === "Write" || b.name === "Edit")) ||
      row.type === "user" && row.toolUseResult?.status === "completed" && row.toolUseResult.agentId;
  });
  requireEvidence(seenIdentity, "session");
  return { rows, root: path.dirname(file), nativeMode, dispatches, dispatchHash, firstOpaque, spawnCount, earlierSpawn, resumed, reactivations, readCommands };
}

async function realDirectory(input: unknown) {
  if (typeof input !== "string" || !path.isAbsolute(input)) return null;
  try { return await realpath(input); } catch { return null; }
}

function contains(root: string, target: string) {
  const relative = path.relative(root, target);
  return !relative.split(path.sep).includes("..") && !path.isAbsolute(relative);
}

/** Only resolve the native profile forms whose target and write grant we can establish. */
async function managedWrite(mode: Row, destination: string) {
  const fs = mode.permission_profile?.file_system;
  if (fs?.type !== "restricted" || !Array.isArray(fs.entries)) return false;
  let grant: string | undefined;
  const restrictions: string[] = [];
  for (const entry of fs.entries) {
    if (!["read", "write", "deny"].includes(entry.access)) return false;
    const spec = entry.path;
    let paths: unknown[];
    if (spec?.type === "path") paths = [spec.path];
    else if (spec?.type === "special") {
      const { kind, subpath } = spec.value ?? {};
      if (kind === "root") paths = [path.parse(destination).root];
      else if (kind === "slash_tmp") paths = ["/tmp"];
      else if (kind === "tmpdir") paths = [tmpdir()];
      else if (kind === "project_roots" && Array.isArray(mode.workspaceRoots)) {
        if (subpath != null && (typeof subpath !== "string" || path.isAbsolute(subpath) ||
            subpath.split(path.sep).includes(".."))) return false;
        paths = mode.workspaceRoots.map((root: string) => path.join(root, subpath ?? ""));
      } else return false;
    } else return false;
    for (const candidate of paths) {
      const root = await realDirectory(candidate);
      if (!root) {
        // A missing restriction can become relevant through a symlink or a new directory.
        if (entry.access !== "write" && typeof candidate === "string" && contains(candidate, destination)) return false;
        continue;
      }
      if (!contains(root, destination)) continue;
      if (entry.access === "deny") return false;
      if (entry.access === "read") restrictions.push(root);
      else if (grant === undefined || root.length > grant.length) grant = root;
    }
  }
  return grant !== undefined && restrictions.every(root => root !== grant && contains(root, grant!));
}

export async function nativeWritable(provider: Provider, mode: Row | undefined, target: string) {
  if (provider === "claude") {
    if (mode?.type === "bypassPermissions") return true;
    if (!["default", "acceptEdits", "auto"].includes(mode?.type)) return false;
    const root = await realDirectory(mode?.cwd);
    return root !== null && contains(root, await realpath(target));
  }
  if (!mode?.sandbox_policy || typeof mode.cwd !== "string") return false;
  const policy = mode.sandbox_policy;
  if (policy.type === "danger-full-access") return !mode.permission_profile || mode.permission_profile.type === "disabled";
  if (policy.type !== "workspace-write" || !Array.isArray(policy.writable_roots ?? [])) return false;
  const destination = await realpath(target);
  const roots = await Promise.all([mode.cwd, ...(policy.writable_roots ?? [])].map(realDirectory));
  if (!roots.some(root => root && contains(root, destination))) return false;
  if (!mode.permission_profile) return true;
  return mode.permission_profile.type === "managed" && managedWrite(mode, destination);
}

export async function parentOwnership(provider: Provider, rows: Row[], query: DelegatedChildQuery, parentCwd: string) {
  const root = await realpath(query.cwd);
  const writes: { file: string; cwd: string }[] = [];
  for (const r of rows) {
    if (provider === "codex") {
      const item = r.payload?.item;
      if (item?.type !== "FileChange" || item.status !== "completed") continue;
      for (const [file, change] of Object.entries(item.changes)) {
        writes.push({ file, cwd: parentCwd });
        if ((change as Row).move_path) writes.push({ file: (change as Row).move_path, cwd: parentCwd });
      }
    } else if (r.type === "assistant") {
      for (const b of blocks(r).filter(b => b.type === "tool_use" && ["Write", "Edit"].includes(b.name)))
        writes.push({ file: b.input.file_path, cwd: r.cwd });
    }
  }
  for (const { file, cwd } of writes) {
    requireEvidence(typeof file === "string" && typeof cwd === "string" && path.isAbsolute(cwd));
    const resolved = path.resolve(cwd, file);
    const dir = await realpath(path.dirname(resolved));
    const relative = path.relative(root, path.join(dir, path.basename(resolved)));
    const owner = query.branches.find(b => b.files.some(owned => within(owned, relative)));
    requireEvidence(!owner, "ownership", { branch: owner?.id, file: shownPath(relative) });
  }
}

function marker(prompt: unknown, delivery: string, branch: string) {
  if (typeof prompt !== "string") return false;
  const lines = prompt.split(/\r?\n/).filter(line => line.startsWith("paseo-assignment "));
  if (!lines.includes(`paseo-assignment ${delivery} ${branch}`)) return false;
  requireEvidence(lines.length === 1, "assignment");
  return true;
}

function completed(rows: Row[], thread: string) {
  return rows.filter(r => r.type === "event_msg" && r.payload?.type === "item_completed" &&
    r.payload.thread_id === thread).map(r => ({ ...r.payload, logOrdinal: r.logOrdinal }) as Row);
}

function codexSpawn(parent: Row[], id: string,
  q: DelegatedChildQuery, branch: Branch) {
  const spawn = one(parent.filter(r => {
    const p = r.payload;
    return r.type === "response_item" && p?.type === "function_call" && p.name === "spawn_agent" &&
      marker(JSON.parse(p.arguments).message, q.deliveryId, branch.id);
  }), "assignment").payload;
  requireEvidence(typeof spawn.call_id === "string" && spawn.call_id.length, "assignment");
  const activities = completed(parent, id).filter(p => p.item?.type === "SubAgentActivity");
  const start = one(activities.filter(p => p.item.kind === "started" && p.item.id === spawn.call_id), "assignment");
  const childId: string = start.item.agent_thread_id;
  return { start, activities, childId, taskName: JSON.parse(spawn.arguments).task_name };
}

/**
 * Byte replay is the primary evidence. Only when it cannot attest the worktree and the child itself
 * ran a write-capable tool without a file receipt (shell and similar) do the branch's changed owned
 * paths stand in as scope evidence. A Write/Edit outside the branch never falls back.
 */
async function attest(q: DelegatedChildQuery, branch: Branch, opaqueCalls: number, scopeChecks: () => void,
  replay: () => Promise<string[]>): Promise<{ files: string[]; attestation: "bytes" | "scope" }> {
  try {
    return { files: await replay(), attestation: "bytes" };
  } catch (error) {
    if (!(error instanceof EvidenceFailure) || error.stage !== "files" || error.detail.kind === "outside" || opaqueCalls === 0)
      throw error;
  }
  scopeChecks();
  const files = await changedOwnedFiles(q.cwd, q.baseCommit, branch.files);
  requireEvidence(files.length > 0, "files", { kind: "noChange" });
  return { files, attestation: "scope" };
}

const codexTaskStates = ["task_started", "task_complete", "turn_aborted"];

export async function readCodexChild(root: string, parent: Row[], id: string,
  q: DelegatedChildQuery, branch: Branch) {
  const { start, activities, childId, taskName } = codexSpawn(parent, id, q, branch);
  requireEvidence(start.item.model === branch.model && start.item.reasoning_effort === branch.thinking, "completion");
  const rows = await codexRecords(root, childId, r => r.type === "session_meta" && r.payload?.id === childId ||
    r.type === "turn_context" || r.type === "event_msg" && (codexTaskStates.includes(r.payload?.type) ||
      r.payload?.item?.type === "FileChange") || opaqueParentCall("codex", r));
  requireEvidence(meta(rows, childId).parent_thread_id === id && childId !== id, "session");
  const opaqueCalls = rows.filter(r => opaqueParentCall("codex", r)).length;
  // The child's last native state and the parent's last receipt for it. A reactivated child must end again here.
  const end = rows.filter(r => r.type === "event_msg" && codexTaskStates.includes(r.payload?.type)).at(-1)?.payload;
  const last = activities.filter(a => a.item.agent_thread_id === childId).at(-1);
  const endedAt = end?.type === "task_complete" && typeof end.turn_id === "string" && end.turn_id &&
    last?.item.kind === "completed" && last.item.id === "subagent-completed-" + end.turn_id &&
    last.logOrdinal > start.logOrdinal ? last.logOrdinal as number : 0;
  const selected = (contexts: Row[]) => contexts.length > 0 && contexts.every(r => r.payload.model === branch.model &&
    r.payload.effort === branch.thinking);
  const writes = completed(rows, childId).filter(p => p.item?.type === "FileChange" && p.item.status === "completed");
  const turns = [...new Set(writes.map(w => w.turn_id))];
  const contextsOf = (turn: unknown) => rows.filter(r => r.type === "turn_context" && r.payload?.turn_id === turn);
  let receivedAt = 0;
  // Model, completion and receipt checks precede replay so a scope fallback never skips them.
  for (const turn of turns) {
    requireEvidence(typeof turn === "string" && turn.length);
    const contexts = contextsOf(turn);
    requireEvidence(selected(contexts) && contexts.every(r => r.payload.cwd === contexts[0].payload.cwd), "completion");
    requireEvidence(rows.some(r => r.type === "event_msg" && r.payload?.type === "task_complete" && r.payload.turn_id === turn), "completion");
    const receipt = one(activities.filter(p => p.item.kind === "completed" && p.item.agent_thread_id === childId &&
      p.item.id === "subagent-completed-" + turn));
    requireEvidence(receipt.logOrdinal > start.logOrdinal, "completion");
    receivedAt = Math.max(receivedAt, receipt.logOrdinal);
  }
  const writer = new DelegatedFiles(q.cwd, q.baseCommit, branch.files);
  const evidence = await attest(q, branch, opaqueCalls, () => {
    requireEvidence(selected(rows.filter(r => r.type === "turn_context")) && endedAt > 0, "completion");
    receivedAt = Math.max(receivedAt, endedAt);
  }, async () => {
    requireEvidence(writes.length > 0, "files", { kind: "noRecord" });
    for (const turn of turns) {
      const cwd = contextsOf(turn)[0].payload.cwd;
      for (const write of writes.filter(w => w.turn_id === turn)) {
        for (const [file, detail] of Object.entries(write.item.changes)) {
          const change = detail as Row;
          if (change.type === "add") await writer.apply(file, cwd, { kind: "write", text: change.content });
          else if (change.type === "delete") await writer.apply(file, cwd, { kind: "delete" });
          else {
            requireEvidence(change.type === "update" && !change.move_path);
            await writer.apply(file, cwd, { kind: "patch", diff: change.unified_diff });
          }
        }
      }
    }
    return writer.verify();
  });
  return { branch: branch.id, childId, model: branch.model, effort: branch.thinking, ...evidence,
    receivedAt, targets: [childId, taskName, start.item.agent_path],
    endedAfter: (calls: number[]) => endedAt > Math.max(...calls) };
}

function blocks(row: Row): Row[] {
  return Array.isArray(row.message?.content) ? row.message.content : [];
}
async function claudeSpawn(root: string, parent: Row[], id: string,
  q: DelegatedChildQuery, branch: Branch) {
  const spawn = one(parent.filter(r => r.sessionId === id && r.type === "assistant").flatMap(blocks)
    .filter(b => b.type === "tool_use" && b.name === "Agent" && marker(b.input?.prompt, q.deliveryId, branch.id)), "assignment");
  requireEvidence(typeof spawn.id === "string" && spawn.id.length, "assignment");
  const receiptRow = one(parent.filter(r => r.sessionId === id && r.type === "user" &&
    r.toolUseResult?.status === "completed" && blocks(r).some(b => b.type === "tool_result" &&
      b.tool_use_id === spawn.id && !b.is_error)));
  const receipt = receiptRow.toolUseResult;
  const receivedAt = receiptRow.logOrdinal;
  const childId: string = receipt.agentId;
  requireEvidence(typeof childId === "string" && /^[a-z\d]{1,80}$/i.test(childId));
  const dir = path.join(root, id, "subagents");
  const base = path.join(dir, "agent-" + childId);
  const info = JSON.parse(await readFile(await checkedFile(root, base + ".meta.json"), "utf8"));
  requireEvidence(info.finished === true && info.spawnDepth === 1 && info.toolUseId === spawn.id &&
    info.agentType === (spawn.input.subagent_type ?? "general-purpose") &&
    (!receipt.agentType || info.agentType === receipt.agentType), "completion");
  return { base, childId, receivedAt, receipt, targetName: spawn.input?.name };
}

export async function readClaudeChild(root: string, parent: Row[], id: string,
  q: DelegatedChildQuery, branch: Branch) {
  const { base, childId, receivedAt, receipt, targetName } = await claudeSpawn(root, parent, id, q, branch);
  requireEvidence(receipt.resolvedModel === branch.model, "completion");
  // A resumed child appends its later prompt, changes and end to the same transcript.
  const rows = await records(root, base + ".jsonl", r => r.sessionId === id && r.agentId === childId && r.isSidechain === true &&
    (r.type === "assistant" || r.type === "user"));
  const isEnd = (r: Row | undefined) => r?.type === "assistant" && r.message?.stop_reason === "end_turn";
  requireEvidence(rows.some(r => isEnd(r)), "completion");
  const ended = isEnd(rows.at(-1));
  // A prompt row directly after an end is a resumption (SendMessage) of this finished child.
  const resumptions = rows.filter((r, i) => i > 0 && r.type === "user" &&
    !blocks(r).some(b => b.type === "tool_result") && isEnd(rows[i - 1])).length;
  const opaqueRows = rows.filter(r => opaqueParentCall("claude", r));
  const edits: { row: Row; b: Row; result: Row }[] = [];
  // Model checks of every successful Write/Edit precede replay so a scope fallback never skips them.
  for (const [index, row] of rows.entries()) {
    if (row.type !== "assistant") continue;
    for (const b of blocks(row).filter(b => b.type === "tool_use" && (b.name === "Write" || b.name === "Edit"))) {
      const result = one(rows.slice(index + 1).filter(r => r.type === "user").flatMap(blocks)
        .filter(block => block.type === "tool_result" && block.tool_use_id === b.id));
      if (result.is_error === true) continue;
      requireEvidence(row.message.model === branch.model && row.effort === branch.thinking, "completion");
      edits.push({ row, b, result });
    }
  }
  const writer = new DelegatedFiles(q.cwd, q.baseCommit, branch.files);
  const evidence = await attest(q, branch, opaqueRows.length, () => requireEvidence(opaqueRows.every(r =>
    r.message?.model === branch.model && r.effort === branch.thinking), "completion"), async () => {
    for (const { row, b, result } of edits) {
      requireEvidence(typeof b.id === "string" && b.id && typeof result.content === "string" && b.input && typeof b.input.file_path === "string");
      const file = b.input.file_path;
      if (b.name === "Write") {
        const ok = ["File created successfully at: " + file, "The file " + file + " has been updated successfully."];
        requireEvidence(ok.some(prefix => result.content === prefix ||
          result.content === prefix + " (file state is current in your context — no need to Read it back)"));
        await writer.apply(file, row.cwd, { kind: "write", text: b.input.content });
      } else {
        const prefix = "The file " + file + " has been updated successfully.";
        requireEvidence(result.content === prefix || result.content === prefix +
          " (file state is current in your context — no need to Read it back)");
        await writer.apply(file, row.cwd, { kind: "edit", before: b.input.old_string,
          after: b.input.new_string, all: b.input.replace_all === true });
      }
    }
    return writer.verify();
  });
  return { branch: branch.id, childId, model: branch.model, effort: branch.thinking, ...evidence,
    receivedAt, targets: [childId, targetName],
    endedAfter: (calls: number[]) => ended && resumptions >= calls.length };
}


/** Recovery requires an exhaustive set of immediate writers, including provider children omitted by a report. */
async function codexChildren(home: string, id: string): Promise<string[]> {
  requireEvidence(uuid.test(id));
  const db = await checkedFile(home, path.join(home, "state_5.sqlite"));
  const { stdout } = await exec("sqlite3", ["-batch", "-init", "/dev/null", "-readonly", "-json", db,
    `SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id='${id}'`], { timeout: 5_000, maxBuffer: 65536 });
  return (JSON.parse(stdout || "[]") as Row[]).map(row => row.child_thread_id);
}

// Some Claude child transcripts omit toolUseResult. For byte inspections the native call
// and its directly linked successful result still identify a completed, read-only action.
function childByteInspection(row: Row, cwd: string, branch: Branch) {
  const call = one(blocks(row).filter(b => b.type === "tool_use"));
  requireEvidence(call.name === "Bash" && typeof call.id === "string" && call.id &&
    uuid.test(row.uuid) && typeof row.cwd === "string" && path.isAbsolute(row.cwd) &&
    call.input && typeof call.input.command === "string" &&
    Object.keys(call.input).every(k => ["command", "description", "timeout", "run_in_background"].includes(k)) &&
    [undefined, false].includes(call.input.run_in_background));
  for (const step of call.input.command.split(/;|&&/)) {
    // xxd accepts an optional output argument; only one input and no options are supported here.
    const m = /^(?:xxd[ \t]+|wc[ \t]+-c[ \t]+<[ \t]*)([\p{L}\p{N}_./][\p{L}\p{N}_./-]*)$/u.exec(step.trim());
    requireEvidence(m);
    const relative = path.relative(cwd, path.resolve(row.cwd, m[1]));
    requireEvidence(branch.files.some(owned => within(owned, relative)));
  }
  return { uuid: row.uuid as string, call: call.id as string };
}

export async function settledChildWriters(provider: Provider, parent: Awaited<ReturnType<typeof parentRecord>>,
  id: string, query: DelegatedChildQuery) {
  requireEvidence(parent.spawnCount === query.branches.length && !parent.earlierSpawn && !parent.resumed);
  const assigned = new Set<string>();
  let lastReceipt = 0;
  for (const branch of query.branches) {
    if (provider === "claude") {
      const { base, childId, receivedAt } = await claudeSpawn(parent.root, parent.rows, id, query, branch);
      requireEvidence(!branch.childId || branch.childId === childId);
      lastReceipt = Math.max(lastReceipt, receivedAt);
      let ended = false;
      let inspection: ReturnType<typeof childByteInspection> | undefined;
      await records(parent.root, base + ".jsonl", row => {
        if (row.type !== "assistant" && row.type !== "user") return false;
        requireEvidence(row.sessionId === id && row.agentId === childId && row.isSidechain === true);
        if (inspection) {
          const result = one(blocks(row).filter(b => b.type === "tool_result"));
          requireEvidence(row.type === "user" && row.sourceToolAssistantUUID === inspection.uuid &&
            row.parentUuid === inspection.uuid && result.tool_use_id === inspection.call && result.is_error === false &&
            typeof result.content === "string" && result.content.trim().split(/\r?\n/).every((line: string) =>
              /^\s*\d+\s*$/.test(line) || /^[0-9a-f]{8,16}: [0-9a-f]{2}/i.test(line)));
          inspection = undefined;
        } else if (opaqueParentCall(provider, row)) {
          inspection = childByteInspection(row, query.cwd, branch);
        }
        requireEvidence(!blocks(row).some(b => b.type === "tool_use" && ["Agent", "SendMessage"].includes(b.name)));
        ended = row.type === "assistant" && row.message?.stop_reason === "end_turn";
        return false;
      });
      requireEvidence(ended && !inspection);
      assigned.add(childId);
    } else {
      const { start, activities, childId } = codexSpawn(parent.rows, id, query, branch);
      const native = await codexRecords(parent.root, childId, row => {
        requireEvidence(!opaqueParentCall(provider, row) && !(row.type === "response_item" &&
          ["spawn_agent", "followup_task", "resume_agent", "send_input", "send_message"].includes(row.payload?.name)));
        return row.type === "session_meta" || row.type === "turn_context" || row.type === "event_msg" &&
          ["task_started", "task_complete", "turn_aborted"].includes(row.payload?.type);
      });
      const end = native.at(-1)?.payload;
      requireEvidence(meta(native, childId).parent_thread_id === id && end?.type === "task_complete" && end.turn_id);
      const last = activities.filter(a => a.item.agent_thread_id === childId).at(-1);
      requireEvidence(last?.item.kind === "completed" && last.item.id === "subagent-completed-" + end.turn_id &&
        last.logOrdinal > start.logOrdinal && !(await codexChildren(parent.root, childId)).length);
      requireEvidence(!branch.childId || branch.childId === childId);
      lastReceipt = Math.max(lastReceipt, last.logOrdinal);
      assigned.add(childId);
    }
  }
  requireEvidence(assigned.size === query.branches.length && parent.readCommands.settledAfter(lastReceipt));
  if (provider === "codex") {
    const children = await codexChildren(parent.root, id);
    requireEvidence(children.length === assigned.size && children.every(child => assigned.has(child)));
  } else {
    const dir = path.join(parent.root, id, "subagents");
    const expected = new Set([...assigned].flatMap(child => ["agent-" + child + ".jsonl", "agent-" + child + ".meta.json"]));
    const entries = await readdir(dir, { withFileTypes: true });
    requireEvidence(entries.length === expected.size && entries.every(e => e.isFile() && expected.has(e.name)));
  }
}
