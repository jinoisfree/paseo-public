import assert from "node:assert/strict";
import test from "node:test";
import { visibleWorkflows } from "../shared/workflow-list.ts";

test("toSorted가 없는 모바일 환경에서도 원본을 유지하며 작업을 필터별로 정렬한다", () => {
  const rows = Object.freeze([
    { id: "done", mode: "general", status: "completed", updatedAt: "2026-10-06" },
    { id: "paused", mode: "federated", status: "paused", updatedAt: "2026-10-05" },
    { id: "old", mode: "general", status: "active", updatedAt: "2026-10-02" },
    { id: "new", mode: "general", status: "active", updatedAt: "2026-10-03" },
    { id: "waiting", mode: "federated", status: "needs_input", updatedAt: "2026-10-01" },
  ].map(Object.freeze));
  const original = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
  try {
    delete Array.prototype.toSorted;
    assert.deepEqual(visibleWorkflows([], "all"), []);
    const ids = (filter) => visibleWorkflows(rows, filter).map((row) => row.id);
    assert.deepEqual(ids("all"), ["waiting", "new", "old", "paused", "done"]);
    assert.deepEqual(ids("general"), ["new", "old", "done"]);
    assert.deepEqual(ids("federated"), ["waiting", "paused"]);
  } finally {
    if (original) Object.defineProperty(Array.prototype, "toSorted", original);
  }
});
