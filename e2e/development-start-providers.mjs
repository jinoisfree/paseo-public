// Offline AC10 provider-capability evidence. Read only the records and fixture named by the operator.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

class EvidenceError extends Error {}

function requireEvidence(value, message) {
  if (!value) throw new EvidenceError(message);
  return value;
}

function records(file) {
  return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function codex(parentRows, childRows, proof) {
  const meta = rows => rows.find(r => r.type === "session_meta")?.payload;
  const parentId = meta(parentRows)?.id;
  const child = meta(childRows);
  requireEvidence(parentId && child?.id && child.parent_thread_id === parentId, "parent-child identity");
  const events = (rows, id) => rows.filter(r => r.type === "event_msg" &&
    r.payload.type === "item_completed" && r.payload.thread_id === id).map(r => r.payload);
  const activities = events(parentRows, parentId).filter(e => e.item.type === "SubAgentActivity" &&
    e.item.agent_thread_id === child.id);
  const start = requireEvidence(activities.find(e => e.item.kind === "started" &&
    e.item.model === proof.model && e.item.reasoning_effort === proof.effort && e.item.id), "spawn model and effort");
  const write = requireEvidence(events(childRows, child.id).find(e => {
    if (e.item.type !== "FileChange" || e.item.status !== "completed") return false;
    return Object.entries(e.item.changes).some(([file, change]) =>
      proof.paths.has(file) && change.type === "add" && proof.matches(change.content));
  }), "completed child file creation");
  requireEvidence(childRows.some(r => r.type === "turn_context" && r.payload.turn_id === write.turn_id &&
    r.payload.model === proof.model && r.payload.effort === proof.effort), "child turn model and effort");
  requireEvidence(childRows.some(r => r.type === "event_msg" && r.payload.type === "task_complete" &&
    r.payload.turn_id === write.turn_id), "child completion");
  requireEvidence(activities.some(e => e.turn_id === start.turn_id && e.item.kind === "completed" &&
    e.item.id === "subagent-completed-" + write.turn_id), "completion received by parent");
  return { parentId, childId: child.id, spawnId: start.item.id, writeId: write.item.id };
}

function claude(parentRows, childRows, meta, proof) {
  const blocks = row => Array.isArray(row.message?.content) ? row.message.content : [];
  const receipt = requireEvidence(parentRows.find(r => r.type === "user" &&
    r.toolUseResult?.status === "completed" && r.toolUseResult.resolvedModel === proof.model &&
    r.toolUseResult.agentId && blocks(r).some(b => b.type === "tool_result" && !b.is_error &&
      b.tool_use_id === meta.toolUseId)), "completion received by parent");
  const parentId = receipt.sessionId;
  const childId = receipt.toolUseResult.agentId;
  requireEvidence(parentId && meta.finished === true && meta.spawnDepth === 1 && meta.toolUseId &&
    parentRows.some(r => r.type === "assistant" && r.sessionId === parentId &&
      blocks(r).some(b => b.type === "tool_use" && b.name === "Agent" && b.id === meta.toolUseId &&
        b.input.subagent_type === meta.agentType)), "parent spawn and child metadata");
  const child = childRows.filter(r => r.sessionId === parentId && r.agentId === childId && r.isSidechain === true);
  const writes = child.filter(r => r.type === "assistant" && r.message.model === proof.model &&
    r.effort === proof.effort).flatMap(blocks);
  const write = requireEvidence(writes.find(b => b.type === "tool_use" && b.name === "Write" &&
    b.id && proof.paths.has(b.input.file_path) && proof.matches(b.input.content)), "child write with matching model and effort");
  const created = "File created successfully at: " + write.input.file_path;
  requireEvidence(child.some(r => r.type === "user" && blocks(r).some(b => b.type === "tool_result" &&
    b.tool_use_id === write.id && !b.is_error && typeof b.content === "string" &&
    (b.content === created || b.content === created + " (file state is current in your context — no need to Read it back)"))),
  "successful child write receipt");
  return { parentId, childId, spawnId: meta.toolUseId, writeId: write.id };
}

try {
  const keys = ["parent", "child", "parent-id", "child-id", "meta", "fixture", "sha256", "model", "effort"];
  const { values: args, positionals } = parseArgs({ allowPositionals: true,
    options: Object.fromEntries(keys.map(key => [key, { type: "string" }])) });
  const [provider] = positionals;
  requireEvidence(positionals.length === 1 && ["codex", "claude"].includes(provider) &&
    keys.filter(k => k !== "meta" || provider === "claude").every(k => args[k]) &&
    /^[0-9a-f]{64}$/.test(args.sha256) && /^[a-z0-9.-]+$/.test(args.model) &&
    /^[a-z0-9-]+$/.test(args.effort), "provider and required arguments");
  const fixture = readFileSync(args.fixture);
  const digest = createHash("sha256").update(fixture).digest("hex");
  requireEvidence(digest === args.sha256, "fixture SHA-256");
  const proof = { model: args.model, effort: args.effort,
    paths: new Set([path.resolve(args.fixture), realpathSync(args.fixture)]),
    matches: value => typeof value === "string" && fixture.equals(Buffer.from(value)),
  };
  const parent = records(args.parent);
  const child = records(args.child);
  const evidence = provider === "codex" ? codex(parent, child, proof)
    : claude(parent, child, JSON.parse(readFileSync(args.meta, "utf8")), proof);
  requireEvidence(evidence.parentId === args["parent-id"] && evidence.childId === args["child-id"],
    "expected provider parent and child IDs");
  const fingerprint = id => createHash("sha256").update(id).digest("hex").slice(0, 16);
  const ids = Object.fromEntries(Object.entries(evidence).map(([k, v]) => [k, fingerprint(v)]));
  console.log(JSON.stringify({ provider, model: proof.model, effort: proof.effort, fixtureSha256: digest,
    idFingerprints: ids, completionReceived: true }));
} catch (error) {
  // I/O and parser errors can contain private filenames or transcript excerpts.
  const reason = error instanceof EvidenceError ? error.message : "invalid arguments or unreadable evidence";
  console.error("AC10 provider evidence failed: " + reason);
  process.exitCode = 1;
}
