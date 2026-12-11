import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function sources() {
  const files = [];
  for (const dir of ["client", "shared"]) {
    const walk = (path) => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const full = join(path, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    };
    walk(join(root, dir));
  }
  return files.map((file) => ({ file: relative(root, file), text: readFileSync(file, "utf8") }));
}

test("REQ-24.AC-01-T2 REVIEW_LOCKED array is defined only in shared/executor-picker.ts", () => {
  const hits = sources().flatMap(({ file, text }) =>
    text.split("\n").filter((line) => /REVIEW_LOCKED\s*(:[^=]*)?=\s*\[/.test(line)).map(() => file));
  assert.deepEqual(hits, ["shared/executor-picker.ts"]);
});

test("REQ-24.AC-01-T2 the first-plan gate expression lives in one shared function", () => {
  const hits = sources().flatMap(({ file, text }) =>
    text.split("\n").filter((line) => /firstPlan \?\? .*contract/.test(line)).map((line) => ({ file, line: line.trim() })));
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].file, "shared/executor-picker.ts");
});

test("REQ-24.AC-01-T2 gate: firstPlan wins when given, else contract 6 and later", async () => {
  const { firstPlanGated } = await import("../shared/executor-picker.ts");
  assert.equal(firstPlanGated(true, 1), true);
  assert.equal(firstPlanGated(false, 9), false);
  assert.equal(firstPlanGated(undefined, 5), false);
  assert.equal(firstPlanGated(undefined, 6), true);
});

const row = (id, status, planAgentId, executeAgentId) => ({ id, status, planAgentId, executeAgentId });

test("REQ-24.AC-02-T1 lookup: no match → undefined", async () => {
  const { findWorkflowByAgent } = await import("../shared/workflow-lookup.ts");
  assert.equal(findWorkflowByAgent([row("a", "active", "p", "e")], "x"), undefined);
  assert.equal(findWorkflowByAgent([], "x"), undefined);
});

test("REQ-24.AC-02-T1 lookup: planner id matches", async () => {
  const { findWorkflowByAgent } = await import("../shared/workflow-lookup.ts");
  assert.equal(findWorkflowByAgent([row("a", "active", "q", "e"), row("b", "paused", "p", null)], "p")?.id, "b");
});

test("REQ-24.AC-02-T1 lookup: executor id matches", async () => {
  const { findWorkflowByAgent } = await import("../shared/workflow-lookup.ts");
  assert.equal(findWorkflowByAgent([row("a", "active", "q", "e"), row("b", "paused", "p", "x")], "x")?.id, "b");
});

test("REQ-24.AC-02-T1 lookup: finished and active together → active", async () => {
  const { findWorkflowByAgent } = await import("../shared/workflow-lookup.ts");
  const rows = [row("done", "completed", "p", "e"), row("live", "paused", "p", "e2")];
  assert.equal(findWorkflowByAgent(rows, "p")?.id, "live");
});

test("REQ-24.AC-02-T1 lookup: all finished → first match", async () => {
  const { findWorkflowByAgent } = await import("../shared/workflow-lookup.ts");
  const rows = [row("other", "active", "z", "y"), row("first", "completed", "p", "e"), row("second", "completed", "q", "p")];
  assert.equal(findWorkflowByAgent(rows, "p")?.id, "first");
});
