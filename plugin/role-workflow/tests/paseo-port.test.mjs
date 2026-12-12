import { archiveSdk } from "./lifecycle-fixture.mjs";
import { createWorkspaceAccess, bindWorkspaceLifecycle } from "../server/workspace-lifecycle.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createPort,
  readTurn,
  readCompletedTurn,
  readArchiveInspection,
} from "../server/paseo-port.ts";
import { createHash } from "node:crypto";
import { parseProgress } from "../server/protocol.ts";
import { proseArtifacts } from "../shared/artifacts.ts";

function fixture() {
  let handler,
    released = false;
  const sent = [];
  const agent = {
    timeline: {
      subscribe(callback) {
        handler = callback;
        const release = () => {
          released = true;
        };
        release.ready = Promise.resolve();
        return release;
      },
    },
    async send(text, options) {
      sent.push(structuredClone({ text, options }));
    },
  };
  const port = createPort(() => ({ agents: { ref: () => agent } }));
  return { port, sent, emit: (event) => handler({ event }), released: () => released };
}
test("project lookup follows the registered name and falls back to the working folder", async () => {
  const project = {
    projectId: "p",
    projectDisplayName: "sample-development",
    projectCustomName: "설정",
  };
  const api = { projects: { list: async () => ({ projects: [project] }) } };
  const port = createPort(() => api);
  assert.equal(await port.projectName("p", "/repo/subfolder"), "설정");
  project.projectCustomName = null;
  assert.equal(await port.projectName("p", "/repo/subfolder"), "sample-development");
  project.projectDisplayName = "새 이름";
  assert.equal(await port.projectName("p", "/repo/subfolder"), "새 이름");
  assert.equal(await port.projectName("missing", "/repo/subfolder"), "subfolder");
  api.projects.list = async () => {
    throw Error("offline");
  };
  assert.equal(await port.projectName("p", "/repo/AIpet/"), "AIpet");
  assert.equal(await port.projectName("p"), "프로젝트");
});
test("archive port reads pins, canonical activity and all tabs across directory pages", async () => {
  const calls = [];
  const api = {
    workspaces: {
      list: async ({ page }) => ({
        entries: page.cursor
          ? [{ id: "ws", pinnedAt: "pinned", archivingAt: null, status: "done" }]
          : [],
        pageInfo: { nextCursor: page.cursor ? null : "ws-page-2" },
      }),
    },
    agents: {
      list: async ({ page, filter }) => {
        assert.equal(filter.includeArchived, true);
        return {
          entries: [
            {
              agent: {
                id: page.cursor ? "other-tab" : "planner",
                workspaceId: "ws",
                status: "idle",
                pendingPermissions: [],
                activeTurn: null,
                updatedAt: "2026-10-06T00:00:00Z",
                archivedAt: null,
              },
            },
          ],
          pageInfo: { nextCursor: page.cursor ? null : "agents-page-2" },
        };
      },
      ref: (id) => ({
        timeline: {
          refetch: async (options) => {
            calls.push(structuredClone(options));
            return {
              entries: [{ timestamp: "2026-10-01T00:00:00Z" }],
              agent: { id, pendingPermissions: [], activeTurn: null },
              error: null,
              gap: false,
              hasNewer: false,
            };
          },
        },
      }),
    },
  };
  const result = await readArchiveInspection(api, ["ws"]);
  assert.equal(result.workspaces[0].pinnedAt, "pinned");
  assert.deepEqual(
    result.conversations.map((a) => a.id),
    ["planner", "other-tab"],
  );
  assert.equal(result.conversations[0].lastActivityAt, "2026-10-01T00:00:00.000Z");
  assert.deepEqual(calls, [
    { limit: 1, projection: "canonical" },
    { limit: 1, projection: "canonical" },
  ]);
});
test("archive and inspect distinguish live and stored snapshots across daemon versions", async () => {
  const identity = { id: "executor", workspaceId: "worktree", pendingPermissions: [] };
  let agent;
  const api = {
    workspaces: {
      list: async () => ({ entries: [], pageInfo: {} }),
      ref: () => ({ refresh: async () => ({ id: "worktree" }) }),
    },
    agents: {
      list: async () => ({ entries: [{ agent: { ...agent } }], pageInfo: {} }),
      ref: () => ({
        refresh: async () => ({ agent }),
        timeline: { refetch: async () => ({ agent, entries: [], error: null, hasNewer: false, gap: false }) },
      }),
    },
  };
  const port = createPort(() => api);
  for (const [fields, expected] of [
    [{ status: "closed", activeTurn: null }, false],
    [{ status: "idle", activeTurn: null }, false],
    [{ status: "closed", waitingOn: 0 }, false],
    [{ status: "closed" }, undefined],
    [{ status: "closed", waitingOn: 1 }, undefined],
    [{ status: "closed", waitingOn: 0, pendingPermissions: [{ kind: "question" }] }, undefined],
    [{ status: "idle", waitingOn: 0 }, undefined],
    [{ status: "running", waitingOn: 0 }, undefined],
    [{ status: "running", activeTurn: { turnId: "active" } }, true],
    [{ status: "closed", waitingOn: 0, nextTurnPending: true }, true],
  ]) {
    agent = { ...identity, ...fields };
    assert.equal((await port.inspect(agent.id)).activeTurn, expected, JSON.stringify(fields));
    const result = await readArchiveInspection(api, [identity.workspaceId]);
    assert.equal(result.conversations[0].activeTurn, expected ?? null, JSON.stringify(fields));
  }
});
test("archive port excludes failed, missing and malformed timelines without guessing from updatedAt", async () => {
  const api = {
    workspaces: { list: async () => ({ entries: [], pageInfo: {} }) },
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "a",
              workspaceId: "ws",
              status: "idle",
              pendingPermissions: [],
              updatedAt: "2026-10-01T00:00:00Z",
            },
          },
        ],
        pageInfo: {},
      }),
      ref: () => ({
        timeline: {
          refetch: async () => {
            throw Error("missing");
          },
        },
      }),
    },
  };
  assert.equal((await readArchiveInspection(api, ["ws"])).conversations[0].lastActivityAt, null);
  api.agents.ref = () => ({ timeline: { refetch: async () => ({ error: "failed" }) } });
  assert.equal((await readArchiveInspection(api, ["ws"])).conversations[0].lastActivityAt, null);
});
test("archive port bounds an unanswered timeline read and keeps reading the rest", async () => {
  const ids = ["hung-1", "ok", "hung-2", "hung-3"];
  const api = {
    workspaces: { list: async () => ({ entries: [], pageInfo: {} }) },
    agents: {
      list: async () => ({
        entries: ids.map((id) => ({
          agent: {
            id,
            workspaceId: "ws",
            status: "closed",
            pendingPermissions: [],
            archivedAt: null,
          },
        })),
        pageInfo: {},
      }),
      ref: (id) => ({
        timeline: {
          refetch: () =>
            id.startsWith("hung")
              ? new Promise(() => {})
              : Promise.resolve({
                  entries: [{ timestamp: "2026-10-01T00:00:00Z" }],
                  agent: { id, pendingPermissions: [], activeTurn: null },
                  error: null,
                  gap: false,
                  hasNewer: false,
                }),
        },
      }),
    },
  };
  const started = Date.now();
  const result = await readArchiveInspection(api, ["ws"], { activityTimeoutMs: 50 });
  // Three unanswered reads run side by side: about one timeout, not three.
  assert.ok(Date.now() - started < 140, `took ${Date.now() - started}ms`);
  assert.deepEqual(
    result.conversations.map((a) => [a.id, a.lastActivityAt]),
    [
      ["hung-1", null],
      ["ok", "2026-10-01T00:00:00.000Z"],
      ["hung-2", null],
      ["hung-3", null],
    ],
  );
});
test("AC-103: archive port verifies archive RPC success and preserves archived snapshots without a workspace", async () => {
  const api = {
    workspaces: {
      ref: () => ({
        refresh: async () => null,
        archive: async () => ({ workspaceId: "ws", archivedAt: "now", error: null }),
      }),
    },
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: { id: "a", workspaceId: "ws", archivedAt: "now", pendingPermissions: [] },
        }),
      }),
    },
  };
  const port = createPort(() => api);
  assert.equal((await port.inspect("a")).archived, true);
  assert.equal("archiveWorkspace" in port, false);
  assert.equal("pushReview" in port, false);
  const access = createWorkspaceAccess("/tmp");
  const sdk = archiveSdk("ws", () => api.workspaces.ref("ws").archive());
  access.attach(sdk);
  const gate = access.createLifecycle();
  bindWorkspaceLifecycle(gate, { db: async () => ({ workflows: [] }) });
  await gate.archive("ws");
  api.workspaces.ref = () => ({ archive: async () => ({ error: "blocked", archivedAt: null }) });
  await assert.rejects(gate.archive("ws"), /blocked/);
  api.workspaces.ref = () => ({
    archive: async () => ({ workspaceId: "ws", error: null, archivedAt: null }),
  });
  await assert.rejects(gate.archive("ws"), /확인하지/);
  api.workspaces.ref = () => ({
    archive: async () => ({ workspaceId: "wrong", error: null, archivedAt: "now" }),
  });
  await assert.rejects(gate.archive("ws"), /확인하지/);
});
test("native compaction waits for a completion event rather than command acceptance", async () => {
  const f = fixture();
  let done = false;
  const result = f.port.compact("agent", "compact-id").then(() => {
    done = true;
    return undefined;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sent, [{ text: "/compact", options: { messageId: "compact-id" } }]);
  assert.equal(done, false);
  f.emit({ type: "timeline", item: { type: "compaction", status: "loading" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  f.emit({ type: "timeline", item: { type: "compaction", status: "completed" } });
  await result;
  assert.equal(f.released(), true);
});
test("native command failures release the observer and fail visibly", async () => {
  const f = fixture();
  const result = f.port.compact("agent", "compact-id");
  const rejection = assert.rejects(result, /Failed to compact/);
  await new Promise((resolve) => setImmediate(resolve));
  f.emit({
    type: "timeline",
    item: { type: "assistant_message", text: "Failed to compact context: provider error" },
  });
  await rejection;
  assert.equal(f.released(), true);
});
test("maintenance turns cannot masquerade as new workflow results", () => {
  const user = (text) => ({ type: "user_message", text, messageId: text });
  assert.equal(
    readTurn([user("/compact"), { type: "assistant_message", text: "summary" }]).maintenance,
    true,
  );
  assert.equal(readTurn([user("/compactly is a filename")]).maintenance, false);
  assert.equal(
    readTurn([
      user("task"),
      { type: "assistant_message", text: "first" },
      { type: "assistant_message", text: "second" },
    ]).text,
    "first\nsecond",
  );
});

test("separate messages preserve status and push targets without changing saved turn identities", () => {
  const target = {
    repository: "/work/repo",
    remote: "origin",
    branch: "main",
    commit: "a".repeat(40),
  };
  const messages = [
    `푸시대상: ${JSON.stringify([target])}`,
    "확인했습니다.\n작업상태: 푸시",
    "설치 안내입니다.",
  ];
  const turn = readTurn([
    { type: "user_message", text: "push", messageId: "request" },
    ...messages.map((text) => ({ type: "assistant_message", text })),
  ]);
  assert.equal(parseProgress(turn.text), "pushed");
  assert.deepEqual(proseArtifacts(turn.text).pushTargets, [target]);
  assert.equal(
    turn.key,
    createHash("sha256")
      .update("request\n" + messages.join(""))
      .digest("hex"),
  );
  assert.equal(parseProgress("```\n작업상태: 푸시\n```"), null);
});

function asyncPushTurn() {
  const commit = "a".repeat(40);
  const user = { type: "user_message", text: "푸시하고 설치까지", messageId: "push-request" };
  const push = {
    type: "tool_call",
    callId: "actual-push",
    name: "shell",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      cwd: "/repo",
      command: `git push origin ${commit}:refs/heads/main`,
      output: `To example:repo.git\n   bbbbbbb..aaaaaaa  ${commit} -> main\n`,
      exitCode: 0,
    },
  };
  const question = {
    type: "tool_call",
    callId: "install-question",
    name: "request_user_input_async",
    status: "completed",
    error: null,
    detail: { type: "plain_text", icon: "brain", text: "설치 방법은?\n파일을 받아 실행" },
  };
  const answer = {
    type: "user_message",
    text: `Answers to your questions:\n\n${question.detail.text}`,
    clientMessageId: "question-answer",
    messageId: "question-answer",
  };
  const report = { type: "assistant_message", text: "푸시 및 설치 파일 전달 완료\n작업상태: 푸시" };
  return { user, push, question, answer, report, items: [user, push, question, answer, report] };
}

test("an exact completed async answer retains same-turn push evidence without changing turn identity", () => {
  const { items, answer, report, push } = asyncPushTurn();
  for (const metadata of [undefined, items.map(() => "turn-1")]) {
    const result = readTurn(items, "/repo", metadata);
    const { messageTurns: _, ...legacy } = readTurn([answer, report], "/repo");
    const { messageTurns, turnId, ...identity } = result;
    assert.deepEqual(
      { ...identity, evidence: undefined },
      {
        ...legacy,
        goal: items[0].text,
        messageIds: ["push-request", "question-answer", "question-answer"],
        evidence: undefined,
      },
    );
    assert.equal(turnId, metadata ? "turn-1" : undefined);
    assert.equal(Object.keys(messageTurns).length, metadata ? 2 : 0);
    assert.equal(result.evidence.pushes[0].callId, push.callId);
    assert.equal(result.evidence.pushes[0].commit, "a".repeat(40));
  }
});

test("async answer evidence requires an exact successful question tool and an original request", () => {
  const { user, push, question, answer, report } = asyncPushTurn();
  const invalidQuestions = [
    null,
    { ...question, name: "request_user_input" },
    { ...question, status: "running" },
    { ...question, error: "question failed" },
    { ...question, callId: "" },
    { ...question, detail: { ...question.detail, text: question.detail.text + " " } },
    { type: "assistant_message", text: question.detail.text },
  ];
  for (const invalid of invalidQuestions) {
    const items = [user, push, ...(invalid ? [invalid] : []), answer, report];
    assert.deepEqual(readTurn(items, "/repo").evidence.pushes, []);
  }
  assert.deepEqual(readTurn([push, question, answer, report], "/repo").evidence.pushes, []);
  assert.deepEqual(readTurn([user, push, answer, question, report], "/repo").evidence.pushes, []);
  assert.deepEqual(
    readTurn(
      [user, push, question, { ...answer, text: answer.text + "\n다른 변경도 요청" }, report],
      "/repo",
    ).evidence.pushes,
    [],
  );
});

test("ordinary steering and reused or ambiguous answers cannot inherit an earlier push", () => {
  const { user, push, question, answer, report } = asyncPushTurn();
  const steer = { type: "user_message", text: "새 기능을 추가해줘", messageId: "new-request" };
  for (const items of [
    [user, push, question, steer, answer, report],
    [user, push, question, answer, steer, report],
    [user, push, question, answer, { ...answer, messageId: "repeated" }, report],
    [user, push, question, answer, question, answer, report],
    [user, push, question, { ...question, callId: "second-question" }, answer, report],
  ]) {
    assert.deepEqual(
      readTurn(
        items,
        "/repo",
        items.map(() => "same-turn"),
      ).evidence.pushes,
      [],
    );
  }
});

test("provider turn metadata vetoes matching async text across a different turn", () => {
  const { items } = asyncPushTurn();
  for (const changedIndex of [0, 1, 2, 3, 4]) {
    const metadata = items.map(() => "turn-1");
    metadata[changedIndex] = "turn-2";
    assert.deepEqual(readTurn(items, "/repo", metadata).evidence.pushes, []);
  }
  assert.equal(
    readTurn(items, "/repo", [undefined, "turn-1", "turn-1", "turn-1"]).evidence.pushes.length,
    1,
  );
});

test("multiple distinct async answers retain evidence until a real request intervenes", () => {
  const { user, push, question, answer, report } = asyncPushTurn();
  const secondQuestion = {
    ...question,
    callId: "second-question",
    detail: { ...question.detail, text: "설치 위치는?\n앱 폴더" },
  };
  const secondAnswer = {
    ...answer,
    messageId: "second-answer",
    text: `Answers to your questions:\n\n${secondQuestion.detail.text}`,
  };
  const result = readTurn([user, push, question, answer, secondQuestion, secondAnswer, report]);
  assert.equal(result.evidence.pushes.length, 1);
});

test("completion uses only an identical history snapshot and fails closed when it cannot read one", async () => {
  const { items, answer, report } = asyncPushTurn();
  const saved = readTurn(
    items,
    "/repo",
    items.map(() => "turn-1"),
  );
  const base = readTurn([answer, report], "/repo");
  const result = await readCompletedTurn(items, "/repo", async () => saved);
  assert.deepEqual(result.evidence, saved.evidence);
  assert.equal(result.key, base.key);
  for (const lookup of [
    async () => ({ ...saved, key: "newer-turn" }),
    async () => ({ ...saved, text: "different output" }),
    async () => ({ ...saved, evidence: undefined }),
    async () => {
      throw Error("offline");
    },
  ]) {
    const failed = await readCompletedTurn(items, "/repo", lookup);
    assert.deepEqual(failed.evidence, base.evidence);
    assert.equal(failed.key, base.key);
  }
  let calls = 0;
  await readCompletedTurn(items.slice(0, 3), "/repo", async () => {
    calls++;
    return saved;
  });
  assert.equal(calls, 0);
});

test("an empty turn-end timeline (Paseo 0.13.0) reads the finished turn from history", async () => {
  const { items } = asyncPushTurn();
  const saved = readTurn(
    items,
    "/repo",
    items.map(() => "turn-1"),
  );
  let calls = 0;
  const result = await readCompletedTurn([], "/repo", async () => {
    calls++;
    return saved;
  });
  assert.equal(calls, 1);
  assert.equal(result.key, saved.key);
  assert.equal(result.text, saved.text);
  assert.deepEqual(result.evidence, saved.evidence);
  assert.equal(result.evidence.pushes.length, 1);
  assert.equal(result.maintenance, false);
  assert.equal(result.request, saved.request);
  const plain = await readCompletedTurn([], "/repo", async () => ({
    key: "k",
    text: "작업상태: 완료",
    messageIds: [],
    failed: null,
  }));
  assert.deepEqual(plain.evidence, { report: "작업상태: 완료", changed: false, pushes: [] });
  assert.equal(plain.goal, "");
  await assert.rejects(
    readCompletedTurn([], "/repo", async () => {
      throw Error("offline");
    }),
    /offline/,
  );
});

test("explicit model validated before workspace creation, default remains resolved", async () => {
  const calls = [];
  const api = {
    providers: {
      listModels: async (base, options) => {
        calls.push(structuredClone({ base, options }));
        return { models: [{ id: "known", isDefault: true }] };
      },
    },
    workspaces: {
      create: async () => ({
        id: "ws",
        agents: { create: async ({ agentId }) => ({ id: agentId }) },
      }),
    },
  };
  const port = createPort(() => api);
  const w = { id: "flow", cwd: "/work", projectId: "p", title: "task" };
  const member = { id: "a", generation: 1, config: { provider: "codex/missing" }, env: {} };
  await assert.rejects(port.create(w, "execute", member), /codex에 missing 모델이 없습니다/);
  assert.deepEqual(calls[0], { base: "codex", options: { cwd: "/work" } });
  member.config.provider = "codex/known";
  assert.equal(await port.create(w, "execute", member), "ws");
  member.config.provider = "codex";
  await port.create(w, "execute", member);
  assert.equal(member.config.provider, "codex/known");
  api.providers.listModels = async () => ({ error: "catalog unavailable" });
  await assert.rejects(port.create(w, "execute", member), /catalog unavailable/);
});

test("thinking validates against selected model and rename uses workspace title API", async () => {
  const created = [];
  const renamed = [];
  const api = {
    providers: {
      listModels: async () => ({
        models: [{ id: "m", isDefault: true, thinkingOptions: [{ id: "medium" }] }],
      }),
    },
    workspaces: {
      ref: (id) => ({ setTitle: async (title) => renamed.push(structuredClone({ id, title })) }),
      create: async (input) => {
        created.push(structuredClone(input));
        return { id: "ws", agents: { create: async ({ agentId }) => ({ id: agentId }) } };
      },
    },
  };
  const port = createPort(() => api);
  const w = { id: "flow", cwd: "/work", projectId: "p", title: "한글 작업" };
  const member = {
    id: "a",
    generation: 1,
    config: { provider: "codex/m", thinkingOptionId: "bad" },
    env: {},
  };
  await assert.rejects(port.create(w, "execute", member), /m에 bad 추론 정도가 없습니다.*medium/);
  assert.equal(created.length, 0);
  member.config.thinkingOptionId = "medium";
  await port.create(w, "execute", member);
  assert.equal(created[0].title, "G[work:실행]-00 한글 작업");
  api.providers.listModels = async () => ({ models: [{ id: "m" }] });
  await assert.rejects(port.create(w, "execute", member), /사용 가능: 없음/);
  await port.rename("ws", "제목");
  assert.deepEqual(renamed, [{ id: "ws", title: "제목" }]);
});

test("created workspace decoration retains generation and current name is readable", async () => {
  const titles = [];
  const port = createPort(() => ({
    providers: { listModels: async () => ({ models: [{ id: "m", isDefault: true }] }) },
    workspaces: {
      ref: () => ({ refresh: async () => ({ name: "현재 제목" }) }),
      create: async (input) => {
        titles.push(input.title);
        return { id: "ws", agents: { create: async ({ agentId }) => ({ id: agentId }) } };
      },
    },
  }));
  const w = {
    id: "f",
    cwd: "/work",
    projectId: "p",
    title: "🟠 계획: 제목",
    number: 7,
    progress: "done",
  };
  const member = { id: "a", generation: 1, config: { provider: "codex/m" }, env: {} };
  await port.create(w, "execute", member, true);
  member.generation = 2;
  await port.create(w, "execute", member, true);
  member.config.provider = "claude/m";
  await port.create(w, "plan", member, true);
  assert.deepEqual(titles, [
    "🟢 G[work:실행]-07 제목",
    "🟢 G[work:실행2]-07 제목",
    "🟢 C[work:계획2]-07 제목",
  ]);
  assert.equal(await port.workspaceName("ws"), "현재 제목");
});

test("readTurn detects completed compaction only after the last user and keeps maintenance", () => {
  const user = { type: "user_message", text: "task", messageId: "u" };
  for (const trigger of ["auto", "manual", undefined]) {
    const item = { type: "compaction", status: "completed", trigger };
    assert.equal(readTurn([user, item]).compacted, true);
    assert.equal(readTurn([item, user]).compacted, false);
  }
  assert.equal(readTurn([user, { type: "compaction", status: "loading" }]).compacted, false);
  const turn = readTurn([
    { ...user, text: "/compact", clientMessageId: "role-workflow-compact:1" },
    { type: "compaction", status: "completed" },
  ]);
  assert.equal(turn.maintenance, true);
  assert.equal(turn.compacted, true);
});

test("Claude execution validates its model, thinking and mode before creating any workspace", async () => {
  const creates = [],
    queries = [];
  const api = {
    providers: {
      listModels: async (provider) => {
        queries.push(provider);
        return {
          models: [
            { id: "hidden", isSelectable: false, isDefault: true },
            { id: "m", thinkingOptions: [{ id: "high" }] },
          ],
        };
      },
      listModes: async (provider) => {
        queries.push(provider);
        return { modes: [{ id: "default" }] };
      },
    },
    workspaces: {
      create: async (input) => {
        creates.push(input);
        return {
          id: "ws",
          agents: {
            create: async (request) => {
              creates.push(request);
              return { id: request.agentId };
            },
          },
        };
      },
    },
  };
  const port = createPort(() => api);
  const w = { id: "f", cwd: "/work", projectId: "p", title: "역방향", number: 8 };
  const member = {
    id: "e",
    generation: 1,
    config: { provider: "claude", modeId: "invalid", thinkingOptionId: "high" },
    env: {},
  };
  await assert.rejects(port.create(w, "execute", member), /권한 모드/);
  assert.equal(creates.length, 0);
  member.config.modeId = "default";
  member.config.provider = "claude/hidden";
  await assert.rejects(port.create(w, "execute", member), /모델이 없습니다/);
  assert.equal(creates.length, 0);
  member.config.provider = "claude";
  await port.create(w, "execute", member);
  assert.equal(creates[0].title, "C[work:실행]-08 역방향");
  assert.equal(creates[1].config.provider, "claude/m");
  assert.equal(creates[1].env.PASEO_ROLE_WORKFLOW_ROLE, "execute");
  assert.equal(creates[1].labels["role-workflow.role"], "execute");
  assert.ok(queries.every((provider) => provider === "claude"));
});

test("REQ-02 created conversations receive the workflow contract without storing it", async () => {
  const creates = [];
  const api = {
    providers: {
      listModels: async () => ({ models: [{ id: "m", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "default" }] }),
    },
    workspaces: {
      create: async () => ({
        id: "ws",
        agents: {
          create: async (request) => {
            creates.push(request);
            return { id: request.agentId };
          },
        },
      }),
    },
  };
  const port = createPort(() => api);
  const member = {
    id: "e",
    generation: 1,
    config: { provider: "codex" },
    env: { KEEP: "1", PASEO_ROLE_WORKFLOW_CONTRACT: "3" },
  };
  const before = structuredClone(member.env);
  for (const [role, contract] of [["execute", 10], ["reviewer", 7]]) {
    await port.create({ id: "f", cwd: "/work", projectId: "p", title: "계약", number: 1, contract }, role, member);
    const env = creates.at(-1).env;
    assert.equal(env.PASEO_ROLE_WORKFLOW_CONTRACT, String(contract));
    assert.equal(env.PASEO_ROLE_WORKFLOW_ROLE, role);
    assert.equal(env.PASEO_ROLE_WORKFLOW_MANAGED, "1");
    assert.equal(env.KEEP, "1");
  }
  // The contract travels only in the creation request; the stored member env is untouched.
  assert.deepEqual(member.env, before);
});

test("history pages back until the message that started a long turn is in view", async () => {
  const tools = (count) => Array.from({ length: count }, () => ({ item: { type: "tool_call" } }));
  const user = { type: "user_message", text: "작업 ID: f", clientMessageId: "delivered" };
  const read = async (pages) => {
    const calls = [];
    const port = createPort(() => ({
      agents: {
        ref: () => ({
          timeline: {
            refetch: async (options) => {
              calls.push(structuredClone(options));
              return pages[Math.min(calls.length, pages.length) - 1];
            },
          },
        }),
      },
    }));
    return { history: await port.history("a"), calls };
  };
  const cursor = (seq) => ({ epoch: "e", seq });
  const answer = { item: { type: "assistant_message", text: "done" } };
  const long = await read([
    { entries: [...tools(199), answer], hasOlder: true, startCursor: cursor(400) },
    { entries: tools(200), hasOlder: true, startCursor: cursor(200) },
    { entries: [{ item: user }, ...tools(199)], hasOlder: true, startCursor: cursor(1) },
  ]);
  assert.deepEqual(long.history.messageIds, ["delivered"]);
  assert.equal(long.history.text, "done");
  assert.deepEqual(long.calls, [
    { limit: 200 },
    { direction: "before", cursor: cursor(400), limit: 200 },
    { direction: "before", cursor: cursor(200), limit: 200 },
  ]);
  const short = await read([
    { entries: [{ item: user }, answer], hasOlder: true, startCursor: cursor(9) },
  ]);
  assert.equal(short.calls.length, 1);
  const replaced = await read([
    { entries: tools(200), hasOlder: true, startCursor: cursor(400) },
    { entries: [{ item: user }], hasOlder: false, startCursor: cursor(1), reset: true },
  ]);
  assert.deepEqual(replaced.history.messageIds, []);
  assert.equal(replaced.calls.length, 2);
  const endless = await read([{ entries: tools(200), hasOlder: true, startCursor: cursor(5) }]);
  assert.equal(endless.calls.length, 25);
});

test("history reaches back to a named delivery past the user's later messages", async () => {
  const tools = (count) => Array.from({ length: count }, () => ({ item: { type: "tool_call" } }));
  const delivered = { type: "user_message", text: "작업 ID: f", clientMessageId: "delivered" };
  const steer = { type: "user_message", text: "여기도 고쳐줘", messageId: "steer" };
  const answer = { item: { type: "assistant_message", text: "done" } };
  const pages = [
    {
      entries: [{ item: steer }, ...tools(198), answer],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 300 },
    },
    {
      entries: [{ item: delivered }, ...tools(199)],
      hasOlder: true,
      startCursor: { epoch: "e", seq: 100 },
    },
  ];
  const read = async (through) => {
    let calls = 0;
    const port = createPort(() => ({
      agents: {
        ref: () => ({
          timeline: { refetch: async () => pages[Math.min(calls++, pages.length - 1)] },
        }),
      },
    }));
    return { history: await port.history("a", through), calls };
  };
  const plain = await read();
  assert.equal(plain.calls, 1);
  assert.deepEqual(plain.history.messageIds, ["steer"]);
  const named = await read("delivered");
  assert.equal(named.calls, 2);
  assert.deepEqual(named.history.messageIds, ["delivered", "steer"]);
  assert.equal(named.history.text, "done");
});

test("history pages through async answers and questions to the original request with turn metadata", async () => {
  const { user, push, question, answer, report } = asyncPushTurn();
  const read = async (questionTurn = "turn-1", through) => {
    const calls = [];
    const entry = (item, turnId = "turn-1") => ({ item, turnId });
    const pages = [
      {
        entries: [entry(answer), entry(report)],
        hasOlder: true,
        startCursor: { epoch: "e", seq: 5 },
      },
      {
        entries: [entry(push), entry(question, questionTurn)],
        hasOlder: true,
        startCursor: { epoch: "e", seq: 3 },
      },
      { entries: [entry(user)], hasOlder: true, startCursor: { epoch: "e", seq: 1 } },
    ];
    const port = createPort(() => ({
      agents: {
        ref: () => ({
          timeline: {
            refetch: async (options) => {
              calls.push(structuredClone(options));
              return pages[calls.length - 1];
            },
          },
        }),
      },
    }));
    return { history: await port.history("agent", through), calls };
  };
  for (const through of [undefined, answer.messageId]) {
    const result = await read("turn-1", through);
    assert.equal(result.calls.length, 3);
    assert.equal(result.history.evidence.pushes[0].callId, push.callId);
    assert.equal(result.history.key, readTurn([answer, report]).key);
  }
  const mismatch = await read("different-turn");
  assert.equal(mismatch.calls.length, 3);
  assert.deepEqual(mismatch.history.evidence.pushes, []);
});

function historicalFixture() {
  const pushTurn = asyncPushTurn();
  const later = [
    { type: "user_message", text: "설치 명령만 알려줘", messageId: "later-request" },
    { type: "assistant_message", text: "받은 설치 파일을 열어 실행하세요." },
  ];
  const rows = [
    { item: { type: "user_message", text: "earlier", messageId: "earlier" }, turnId: "turn-0" },
    { item: { type: "assistant_message", text: "earlier reply" }, turnId: "turn-0" },
    ...pushTurn.items.map((item) => ({ item, turnId: "turn-1" })),
    ...later.map((item) => ({ item, turnId: "turn-2" })),
  ];
  return { ...pushTurn, rows };
}

function historicalPages(rows, sizes = [rows.length]) {
  const entries = rows.map((row, index) => ({
    provider: "codex",
    seqStart: index + 1,
    seqEnd: index + 1,
    ...row,
  }));
  let end = entries.length;
  return sizes.map((size, index) => {
    const start = Math.max(0, end - size);
    const page = {
      agentId: "agent",
      agent: {
        id: "agent",
        cwd: "/repo",
        status: "idle",
        activeTurn: null,
        pendingPermissions: [],
      },
      direction: index ? "before" : "tail",
      projection: "projected",
      epoch: "epoch",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: entries.length, nextSeq: entries.length + 1 },
      startCursor: { epoch: "epoch", seq: start + 1 },
      endCursor: { epoch: "epoch", seq: end },
      hasOlder: start > 0,
      hasNewer: index > 0,
      entries: entries.slice(start, end),
      error: null,
    };
    end = start;
    return page;
  });
}

function historicalPort(pages) {
  const calls = [];
  const port = createPort(() => ({
    agents: {
      ref: () => ({
        timeline: {
          refetch: async (options) => {
            calls.push(structuredClone(options));
            if (calls.length > pages.length) throw Error("unexpected extra history request");
            return pages[calls.length - 1];
          },
        },
      }),
    },
  }));
  return {
    calls,
    read: (messageId = "push-request") => port.historicalPush("agent", messageId),
    audit: () => port.pushAuditHistory("agent"),
    delivery: (query = {}) => port.readDeliveryTurn({ agentId: "agent", deliveryId: "push-request", ...query }),
  };
}

test("delivery history restores the exact turn from an empty completion hook, past a later failed turn", async () => {
  const { items, rows } = historicalFixture();
  rows.push({ item: { type: "error", message: "later error" }, turnId: "turn-2" });
  const source = rows.findIndex(({ item }) => item.messageId === "push-request");
  const fixture = historicalPort(historicalPages(rows, [rows.length - source, source]));
  const ended = { turnId: "turn-1", outcome: "completed" };
  const result = await fixture.delivery({ ended });
  assert.deepEqual(result, {
    kind: "settled", receiptId: "push-request", ...ended,
    history: readTurn(items, "/repo", items.map(() => ended.turnId)),
  });
  assert.equal(fixture.calls.length, 2);
  assert.equal(result.history.failed, null);
  assert.equal(result.history.evidence.pushes[0].callId, "actual-push");
});

test("delivery history requires the target turn's hook or recorded final-response footer", async () => {
  const { items, rows } = historicalFixture();
  const turnFooter = rows.findLast((row) => row.turnId === "turn-1");
  rows.at(-1).turnMetrics = [{ label: "Model", value: "later model" }];
  const read = (query) => historicalPort(historicalPages(rows)).delivery(query);
  assert.deepEqual(await read(), { kind: "waiting", reason: "completion-unproven" });
  assert.deepEqual(
    await read({ ended: { turnId: "turn-2", outcome: "completed" } }),
    { kind: "waiting", reason: "turn-ambiguous" },
  );
  const ended = { turnId: "turn-1", outcome: "completed" };
  const expected = {
    kind: "settled", receiptId: "push-request", ...ended,
    history: readTurn(items, "/repo", items.map(() => ended.turnId)),
  };
  assert.deepEqual(await read({ ended }), expected);
  assert.deepEqual(await read(), { kind: "waiting", reason: "completion-unproven" });
  turnFooter.turnMetrics = [];
  assert.deepEqual(await read(), { kind: "waiting", reason: "completion-unproven" });
  turnFooter.turnMetrics = [{ label: "Model", value: "original model" }, { label: "Time" }];
  assert.deepEqual(await read(), { kind: "waiting", reason: "completion-unproven" });
  turnFooter.turnMetrics = [{ label: "Model", value: "original model" }];
  assert.deepEqual(await read(), expected);
  rows.splice(rows.indexOf(turnFooter) + 1, 0, {
    item: { type: "assistant_message", text: "후속 중간 응답" },
    turnId: "turn-1",
  });
  assert.deepEqual(await read(), { kind: "waiting", reason: "completion-unproven" });
});

test("delivery history uses the exact transmitted hash for rehydrated IDs", async () => {
  const prompt = "작업 지시\n전달 ID: original";
  const deliveryHash = createHash("sha256").update(prompt).digest("hex");
  const rows = [
    { item: { type: "user_message", text: prompt, messageId: "restored" }, turnId: "turn-1" },
    { item: { type: "assistant_message", text: "원래 구현 보고" }, turnId: "turn-1" },
  ];
  const ended = { turnId: "turn-1", outcome: "completed" };
  const read = (query) => historicalPort(historicalPages(rows)).delivery({ deliveryId: "original", ended, ...query });
  assert.deepEqual(await read(), { kind: "waiting", reason: "receipt-missing" });
  const recovered = await read({ deliveryHash });
  assert.equal(recovered.kind, "settled");
  assert.equal(recovered.receiptId, "restored");
  rows[0].item.text += "\n";
  assert.deepEqual(await read({ deliveryHash }), { kind: "waiting", reason: "receipt-missing" });
});

test("successive question and continuation receipts stay bound to their own turns after restart", async () => {
  const turns = [
    { id: "execute", turnId: "turn-1", reply: "첫 질문 등록" },
    { id: "continue-1", turnId: "turn-2", reply: "독립 작업 진행 및 둘째 질문 등록" },
    { id: "continue-2", turnId: "turn-3", reply: "두 질문과 독립인 작업 완료" },
  ].map((turn) => ({ ...turn, prompt: `승인된 작업을 진행하세요.\n전달 ID: ${turn.id}` }));
  const unrelatedTurn = "turn-4";
  const rows = [
    ...turns.flatMap(({ id, turnId, prompt, reply }) => [
      { item: { type: "user_message", text: prompt, clientMessageId: id }, turnId },
      { item: { type: "plugin" } },
      { item: { type: "assistant_message", text: reply }, turnId },
    ]),
    {
      item: { type: "user_message", text: `이 문장을 확인해 주세요.\n${turns[2].prompt}`, messageId: "later" },
      turnId: unrelatedTurn,
    },
    {
      item: { type: "assistant_message", text: "무관한 후속 답변" },
      turnId: unrelatedTurn,
      turnMetrics: [{ label: "Model", value: "later model" }],
    },
  ];
  const sizes = [2, 2, 3, 3, 1];
  for (const { id, turnId, prompt, reply } of turns) {
    const query = { deliveryId: id, deliveryHash: createHash("sha256").update(prompt).digest("hex") };
    const read = (overrides) => historicalPort(historicalPages(rows, sizes)).delivery({ ...query, ...overrides });
    const ended = { turnId, outcome: "completed" };
    const result = await read({ ended });
    assert.equal(result.kind, "settled");
    assert.equal(result.receiptId, id);
    assert.equal(result.turnId, turnId);
    assert.equal(result.outcome, "completed");
    assert.equal(result.history.text, reply);
    assert.deepEqual(result.history.messageTurns, { [id]: turnId });
    assert.deepEqual(await read({ ended: { ...ended, turnId: unrelatedTurn } }), {
      kind: "waiting", reason: "turn-ambiguous",
    });
    assert.deepEqual(await read(), { kind: "waiting", reason: "completion-unproven" });

    // A fresh port only sees persisted timeline rows, including rehydrated message IDs.
    const restarted = structuredClone(rows);
    const request = restarted.find(({ turnId: source, item }) => source === turnId && item.type === "user_message");
    const restoredId = `restored-${id}`;
    delete request.item.clientMessageId;
    request.item.messageId = restoredId;
    const final = restarted.findLast((row) => row.turnId === turnId);
    final.turnMetrics = [{ label: "Model", value: "original model" }];
    const recovered = await historicalPort(historicalPages(restarted, sizes)).delivery(query);
    assert.equal(recovered.kind, "settled");
    assert.equal(recovered.receiptId, restoredId);
    assert.equal(recovered.turnId, turnId);
    assert.equal(recovered.outcome, "completed");
    assert.equal(recovered.history.text, reply);
    assert.deepEqual(recovered.history.messageTurns, { [restoredId]: turnId });
  }
});

test("duplicate continuation receipts across history pages cannot settle either turn", async () => {
  const id = "continue-2";
  const prompt = `독립 작업을 계속하세요.\n전달 ID: ${id}`;
  const rows = [
    { item: { type: "user_message", text: prompt, clientMessageId: id }, turnId: "turn-2" },
    { item: { type: "assistant_message", text: "original" }, turnId: "turn-2" },
    { item: { type: "user_message", text: prompt, messageId: "rehydrated" }, turnId: "turn-3" },
    {
      item: { type: "assistant_message", text: "duplicate" },
      turnId: "turn-3", turnMetrics: [{ label: "Model", value: "later model" }],
    },
  ];
  const query = { deliveryId: id, deliveryHash: createHash("sha256").update(prompt).digest("hex") };
  for (const ended of [undefined, { turnId: "turn-2", outcome: "completed" }, { turnId: "turn-3", outcome: "completed" }]) {
    const fixture = historicalPort(historicalPages(rows, [2, 2]));
    assert.deepEqual(await fixture.delivery({ ...query, ended }), { kind: "waiting", reason: "turn-ambiguous" });
    assert.equal(fixture.calls.length, 2);
  }
});

function duplicateDeliveryRows(...turnIds) {
  return turnIds.flatMap((turnId) => [
    { item: { type: "user_message", text: "work", clientMessageId: "push-request" }, turnId },
    {
      item: { type: "assistant_message", text: "done" },
      turnId,
      turnMetrics: [{ label: "Tokens", value: "1" }],
    },
  ]);
}

test("two explicit terminal delivery turns remain ambiguous and provide duplicate evidence", async () => {
  const rows = duplicateDeliveryRows("first", "second");
  rows[2].item.messageId = rows[2].item.clientMessageId;
  delete rows[2].item.clientMessageId;
  const expected = { kind: "waiting", reason: "turn-ambiguous", duplicateTurns: ["second", "first"] };
  for (const sizes of [[4], [2, 2]]) {
    const fixture = historicalPort(historicalPages(rows, sizes));
    assert.deepEqual(await fixture.delivery(), expected);
    assert.equal(fixture.calls.length, sizes.length);
  }
  const earlier = [
    { item: { type: "user_message", text: "other work", clientMessageId: "other" }, turnId: "other" },
    { item: { type: "assistant_message", text: "other result" }, turnId: "other" },
  ];
  const bounded = historicalPort(historicalPages([...earlier, ...rows], [5, 1]));
  assert.deepEqual(await bounded.delivery(), expected);
  assert.equal(bounded.calls.length, 1);
  const latest = historicalPort(historicalPages(rows, [3, 1]));
  assert.equal((await latest.delivery()).turnId, "second");
  assert.equal(latest.calls.length, 1);

  delete rows[1].turnMetrics;
  for (const outcome of ["completed", "failed", "canceled"]) {
    const fixture = historicalPort(historicalPages(rows));
    assert.deepEqual(await fixture.delivery({ ended: { turnId: "first", outcome } }), expected);
  }
});

test("duplicate evidence selects the newest two distinct verified turns across page boundaries", async () => {
  const rows = duplicateDeliveryRows("first", "second", "third");
  rows.splice(1, 0, structuredClone(rows[0]));
  for (const sizes of [[7], [4, 3], [2, 2, 3]]) {
    const fixture = historicalPort(historicalPages(rows, sizes));
    assert.deepEqual(await fixture.delivery(), {
      kind: "waiting", reason: "turn-ambiguous", duplicateTurns: ["third", "second"],
    });
    assert.equal(fixture.calls.length, sizes.length);
  }
});

test("duplicate evidence selects the newest pair for the same explicit delivery and content", async () => {
  const rows = duplicateDeliveryRows("first", "second", "third", "fourth", "fifth");
  rows[2].item.text = rows[4].item.text = "another prompt using the same ID";
  rows[8].item.clientMessageId = "other-attempt";
  const read = (query) => historicalPort(historicalPages(rows)).delivery(query);
  const waiting = { kind: "waiting", reason: "turn-ambiguous" };
  assert.deepEqual(await read(), { ...waiting, duplicateTurns: ["fourth", "first"] });
  const workHash = createHash("sha256").update("work").digest("hex");
  assert.deepEqual(await read({ deliveryHash: workHash }), {
    ...waiting, duplicateTurns: ["fourth", "first"],
  });
  const otherHash = createHash("sha256").update("another prompt using the same ID").digest("hex");
  assert.deepEqual(await read({ deliveryHash: otherHash }), {
    ...waiting, duplicateTurns: ["third", "second"],
  });
});

test("duplicate evidence requires two distinct terminal turns even when newer receipts match", async () => {
  const rows = duplicateDeliveryRows("first", "second", "third");
  const waiting = { kind: "waiting", reason: "turn-ambiguous" };
  delete rows[5].turnMetrics;
  assert.deepEqual(await historicalPort(historicalPages(rows)).delivery(), {
    ...waiting, duplicateTurns: ["second", "first"],
  });
  delete rows[3].turnMetrics;
  assert.deepEqual(await historicalPort(historicalPages(rows)).delivery(), waiting);
});

test("delivery duplicate evidence checks the older boundary of a receipt at the page edge", async () => {
  const rows = [
    { item: { type: "assistant_message", text: "prior reply" }, turnId: "earlier" },
    ...duplicateDeliveryRows("first", "second"),
  ];
  const pages = () => historicalPages(rows, [4, 1]);
  const expected = { kind: "waiting", reason: "turn-ambiguous" };
  const fixture = historicalPort(pages());
  assert.deepEqual(await fixture.delivery(), { ...expected, duplicateTurns: ["second", "first"] });
  assert.equal(fixture.calls.length, 2);
  for (const transform of [
    (p) => { p[1].entries[0].turnId = "first"; },
    (p) => { p[1].entries[0].turnId = undefined; },
    (p) => { p[1].gap = true; },
    (p) => { p[1].reset = true; },
    (p) => { p[1].staleCursor = true; },
    (p) => { p[1].epoch = "other"; },
    (p) => { p[1].window.nextSeq++; },
    (p) => { p[1].endCursor.seq++; },
    (p) => { p.pop(); },
  ]) {
    const changed = pages();
    transform(changed);
    assert.deepEqual(await historicalPort(changed).delivery(), expected);
  }
});

test("ambiguous delivery receipts require independent explicit and terminal evidence", async () => {
  const expected = { kind: "waiting", reason: "turn-ambiguous" };
  const deliveryHash = createHash("sha256").update("work").digest("hex");
  for (const transform of [
    (rows) => { rows[2].turnId = rows[3].turnId = "first"; },
    (rows) => { rows[2].turnId = undefined; },
    (rows) => { delete rows[1].turnMetrics; },
    (rows) => { rows[1].turnMetrics = [{ label: "Tokens" }]; },
    (rows) => { rows[2].item.text = "another prompt using the same ID"; },
    (rows) => { rows[2].item.clientMessageId = "restored"; },
    (rows) => { rows[0].item.clientMessageId = "restored-A"; rows[2].item.clientMessageId = "restored-B"; },
    (rows) => { rows.push({ item: { type: "assistant_message", text: "reused turn ID" }, turnId: "first" }); },
    (rows) => { rows.splice(2, 0, { item: { type: "assistant_message", text: "unbound boundary" } }); },
    (rows) => { rows.splice(1, 0, { item: { type: "user_message", text: "steering", clientMessageId: "other" }, turnId: "first" }); },
  ]) {
    const rows = duplicateDeliveryRows("first", "second");
    transform(rows);
    assert.deepEqual(await historicalPort(historicalPages(rows)).delivery({ deliveryHash }), expected);
  }
  const rows = duplicateDeliveryRows("first", "second");
  const active = historicalPages(rows);
  active[0].agent.activeTurn = { turnId: "second" };
  assert.deepEqual(await historicalPort(active).delivery(), expected);
  const overlap = historicalPages(rows);
  overlap[0].entries[1].seqEnd = overlap[0].entries[2].seqStart;
  assert.deepEqual(await historicalPort(overlap).delivery(), expected);
  rows.splice(1, 0, { item: { type: "reasoning", text: "about to finish" }, turnId: "first" });
  const partial = historicalPages(rows);
  partial[0].entries.splice(1, 1);
  assert.deepEqual(await historicalPort(partial).delivery(), expected);
});

test("distinct explicit attempt IDs preserve failure and successful retry decisions", async () => {
  const rows = duplicateDeliveryRows("failed", "successful");
  delete rows[1].turnMetrics;
  rows[2].item.clientMessageId = "policy-retry";
  rows[2].item.text = "new attempt";
  const read = (query) => historicalPort(historicalPages(rows)).delivery(query);
  const failed = await read({ ended: { turnId: "failed", outcome: "failed" } });
  assert.equal(failed.kind, "settled");
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.turnId, "failed");
  const retry = await read({ deliveryId: "policy-retry" });
  assert.equal(retry.kind, "settled");
  assert.equal(retry.outcome, "completed");
  assert.equal(retry.turnId, "successful");
});

test("delivery history reports waiting when receipt, active turn, or page evidence is uncertain", async () => {
  const { rows } = historicalFixture();
  const ended = { turnId: "turn-1", outcome: "completed" };
  const pages = () => historicalPages(rows, [1, rows.length - 1]);
  const cases = [
    ["receipt-missing", () => {}, { deliveryId: "missing" }],
    ["running", (p) => { p[0].agent.activeTurn = { turnId: ended.turnId }; }],
    ["history-incomplete", (p) => { p[1].reset = true; }],
    ["history-incomplete", (p) => { p[1].gap = true; }],
    ["history-incomplete", (p) => { p[1].agent.id = "different agent"; }],
    ["history-incomplete", (p) => { p[1].window.nextSeq++; }],
    ["read-failed", (p) => { p[1].error = "daemon failed to query"; }],
    ["read-failed", (p) => { p.pop(); }],
    ["turn-ambiguous", (p) => { p[1].entries.find(({ item }) => item.messageId === "push-request").turnId = undefined; }],
    ["turn-ambiguous", (p) => { p[0].entries[0].turnId = ended.turnId; }],
  ];
  for (const [reason, transform, query] of cases) {
    const changed = pages();
    transform(changed);
    assert.deepEqual(await historicalPort(changed).delivery({ ended, ...query }), { kind: "waiting", reason });
  }
  const long = [...rows, ...Array.from({ length: 25 }, (_, index) => ({
    item: { type: "assistant_message", text: "later reply" }, turnId: "later-" + index,
  }))];
  const limited = historicalPort(historicalPages(long, Array(25).fill(1)));
  assert.deepEqual(await limited.delivery({ ended }), { kind: "waiting", reason: "history-incomplete" });
  assert.equal(limited.calls.length, 25);
});

test("delivery history binds failure and cancellation without borrowing unbound daemon display text", async () => {
  const rows = [
    { item: { type: "user_message", text: "work", clientMessageId: "push-request" }, turnId: "turn" },
    { item: { type: "assistant_message", text: "[System Error] offline" } },
    { item: { type: "user_message", text: "later", clientMessageId: "other" }, turnId: "later" },
    { item: { type: "assistant_message", text: "later answer" }, turnId: "later" },
  ];
  for (const outcome of ["failed", "canceled"]) {
    const result = await historicalPort(historicalPages(rows)).delivery({ ended: { turnId: "turn", outcome } });
    assert.equal(result.kind, "settled");
    assert.equal(result.outcome, outcome);
    assert.equal(result.history.text, "");
    assert.equal(result.history.failed, null);
  }
  const uncertain = await historicalPort(historicalPages(rows)).delivery();
  assert.deepEqual(uncertain, { kind: "waiting", reason: "turn-ambiguous" });
});

test("unbound rehydrated history cannot block a subsequently identified delivery", async () => {
  const rows = [
    { item: { type: "user_message", text: "old request", messageId: "old" } },
    { item: { type: "assistant_message", text: "old result" }, turnMetrics: [{ label: "Model", value: "model" }] },
    { item: { type: "user_message", text: "work", clientMessageId: "push-request" }, turnId: "turn" },
    { item: { type: "assistant_message", text: "new result" }, turnId: "turn", turnMetrics: [{ label: "Model", value: "model" }] },
  ];
  const read = (query) => historicalPort(historicalPages(rows)).delivery(query);
  assert.deepEqual(await read({ deliveryId: "old" }), { kind: "waiting", reason: "completion-unproven" });
  const recovered = await read();
  assert.equal(recovered.kind, "settled");
  assert.equal(recovered.history.text, "new result");
});

test("coordination remains at its checkpoint when direct steering can replace a turn", async () => {
  for (const provider of ["codex", "claude"]) {
    const port = createPort(() => ({
      agents: { ref: () => ({
        async refresh() { return { agent: { id: "agent", provider, status: "running", activeTurn: { turnId: "turn" } } }; },
        async send() { assert.fail("the daemon can replace the active turn after a rejected steer"); },
      }) },
    }));
    assert.equal(await port.steer("agent", "supplement", "delivery"), "unsupported");
  }
});

test("historical push selects the named provider turn and preserves its async answer evidence", async () => {
  const sample = historicalFixture();
  delete sample.push.detail.cwd;
  sample.user.clientMessageId = "source-alias";
  const expected = readTurn(
    sample.items,
    "/repo",
    sample.items.map(() => "turn-1"),
  );
  for (const id of ["push-request", "source-alias"]) {
    const f = historicalPort(historicalPages(sample.rows));
    const result = await f.read(id);
    assert.deepEqual(result.turn, expected);
    assert.equal(result.turn.evidence.pushes[0].cwd, "/repo");
    assert.equal(result.later.length, 1);
    assert.equal(result.later[0].text, "받은 설치 파일을 열어 실행하세요.");
    assert.equal(f.calls.length, 1);
  }
});

test("historical push pages backward past a boundary source to prove it starts its turn", async () => {
  const { rows } = historicalFixture();
  const f = historicalPort(historicalPages(rows, [2, 5, 2]));
  const result = await f.read();
  assert.equal(result.turn.evidence.pushes.length, 1);
  assert.deepEqual(f.calls, [
    { limit: 200 },
    { direction: "before", cursor: { epoch: "epoch", seq: 8 }, limit: 200 },
    { direction: "before", cursor: { epoch: "epoch", seq: 3 }, limit: 200 },
  ]);
});

test("historical push refuses missing, duplicate, middle-of-turn and latest source requests", async () => {
  const { rows } = historicalFixture();
  for (const id of ["absent", "question-answer", "later-request", " "]) {
    await assert.rejects(historicalPort(historicalPages(rows)).read(id), /과거 푸시/);
  }
  const duplicate = structuredClone(rows);
  duplicate.at(-2).item.messageId = "push-request";
  await assert.rejects(historicalPort(historicalPages(duplicate)).read(), /과거 푸시/);
  const within = structuredClone(rows);
  within[1].turnId = "turn-1";
  await assert.rejects(historicalPort(historicalPages(within)).read(), /과거 푸시/);
});

test("historical push rejects incomplete or changing timeline pages", async () => {
  const { rows } = historicalFixture();
  for (const [key, value] of [
    ["error", "read failed"],
    ["reset", true],
    ["gap", true],
    ["staleCursor", true],
    ["hasNewer", true],
    ["projection", "canonical"],
    ["epoch", ""],
    ["agent", { id: "agent", cwd: "/other" }],
  ]) {
    const pages = historicalPages(rows, [2, 7]);
    if (key === "agent") pages[1][key] = value;
    else pages[0][key] = value;
    await assert.rejects(historicalPort(pages).read(), /과거 푸시/);
  }
  for (const mutate of [
    (page) => {
      page.reset = true;
    },
    (page) => {
      page.error = "failed";
    },
    (page) => {
      page.gap = true;
    },
    (page) => {
      page.staleCursor = true;
    },
    (page) => {
      page.epoch = "replaced";
    },
    (page) => {
      page.window.maxSeq++;
    },
    (page) => {
      page.window.nextSeq++;
    },
    (page) => {
      page.window.minSeq++;
    },
    (page) => {
      page.endCursor.seq--;
    },
    (page) => {
      page.startCursor.seq++;
    },
    (page) => {
      page.hasNewer = false;
    },
    (page) => {
      page.entries = [];
    },
  ]) {
    const pages = historicalPages(rows, [2, 7]);
    mutate(pages[1]);
    await assert.rejects(historicalPort(pages).read(), /과거 푸시/);
  }
});

test("historical push rejects absent metadata and discontinuous or reused provider turn ids", async () => {
  const { rows } = historicalFixture();
  for (const mutate of [
    (entries) => {
      delete entries[3].turnId;
    },
    (entries) => {
      entries[3].turnId = "";
    },
    (entries) => {
      entries[3].turnId = "different-turn";
    },
    (entries) => {
      entries.at(-1).turnId = "turn-1";
    },
    (entries) => {
      entries.at(-1).provider = "claude";
    },
    (entries) => {
      entries[3].seqStart = entries[2].seqStart;
    },
  ]) {
    const pages = historicalPages(structuredClone(rows));
    mutate(pages[0].entries);
    await assert.rejects(historicalPort(pages).read(), /과거 푸시/);
  }
});

test("historical push rejects any later non-text work or incomplete text-only turn", async () => {
  const { rows, push } = historicalFixture();
  for (const item of [
    push,
    { type: "compaction", status: "completed" },
    { type: "error", message: "failed" },
    { type: "notification", level: "info", message: "notice" },
    { type: "user_message", text: "new request", messageId: "steer" },
  ]) {
    const changed = structuredClone(rows);
    changed.splice(-1, 0, { item, turnId: "turn-2" });
    await assert.rejects(historicalPort(historicalPages(changed)).read(), /과거 푸시/);
  }
  await assert.rejects(historicalPort(historicalPages(rows.slice(0, -1))).read(), /과거 푸시/);
  const noUser = structuredClone(rows);
  noUser.at(-2).item = { type: "assistant_message", text: "reply without user" };
  await assert.rejects(historicalPort(historicalPages(noUser)).read(), /과거 푸시/);
});

test("historical push treats model reasoning in a later text-only reply as no activity", async () => {
  const { rows } = historicalFixture();
  const changed = structuredClone(rows);
  changed.splice(-1, 0, { item: { type: "reasoning", text: "thinking" }, turnId: "turn-2" });
  const { later } = await historicalPort(historicalPages(changed)).read();
  assert.equal(later.length, 1);
  assert.equal(later[0].evidence.pushes.length, 0);
});

test("historical push cannot select a later ordinary request's push using an earlier source id", async () => {
  const { rows, push } = historicalFixture();
  rows.splice(
    -2,
    0,
    {
      item: { type: "user_message", messageId: "other-push", text: "다른 변경도 푸시해줘" },
      turnId: "turn-1",
    },
    { item: { ...push, callId: "different-push" }, turnId: "turn-1" },
    { item: { type: "assistant_message", text: "다른 푸시 완료" }, turnId: "turn-1" },
  );
  await assert.rejects(historicalPort(historicalPages(rows)).read(), /과거 푸시/);
});

test("historical push bounds its search to 25 pages without guessing a missing source", async () => {
  const rows = Array.from({ length: 26 }, (_, index) => ({
    item: { type: "assistant_message", text: "history" },
    turnId: `turn-${index}`,
  }));
  const f = historicalPort(historicalPages(rows, Array(26).fill(1)));
  await assert.rejects(f.read(), /과거 푸시/);
  assert.equal(f.calls.length, 25);
});

test("automatic push audit retains exact async answer evidence within the latest provider turn", async () => {
  const { rows, items } = historicalFixture();
  const current = rows.slice(0, -2);
  const audit = await historicalPort(historicalPages(current)).audit();
  const expected = readTurn(
    items,
    "/repo",
    items.map(() => "turn-1"),
  );
  assert.deepEqual(audit, {
    ...expected,
    auditRevision: JSON.stringify(["epoch", 7, 8, "turn-1"]),
  });
  assert.equal(audit.evidence.pushes[0].commit, "a".repeat(40));
  assert.equal(audit.failed, null);
});

test("automatic push audit never borrows a prior push across a plain installation follow-up", async () => {
  const { rows } = historicalFixture();
  const f = historicalPort(historicalPages(rows, [2, 7]));
  const audit = await f.audit();
  assert.equal(f.calls.length, 2, "read the previous boundary, without extending the evidence");
  assert.equal(audit.request, "설치 명령만 알려줘");
  assert.equal(audit.text, "받은 설치 파일을 열어 실행하세요.");
  assert.deepEqual(audit.evidence.pushes, []);
  assert.equal(audit.auditRevision, JSON.stringify(["epoch", 9, 10, "turn-2"]));
});

test("automatic push audit preserves ordinary steering boundaries inside one provider turn", async () => {
  const { rows } = historicalFixture();
  rows.at(-2).turnId = rows.at(-1).turnId = "turn-1";
  const audit = await historicalPort(historicalPages(rows)).audit();
  assert.equal(audit.request, "설치 명령만 알려줘");
  assert.deepEqual(audit.evidence.pushes, []);
});

test("automatic push audit pages through an async answer to the actual turn's starting user", async () => {
  const { rows } = historicalFixture();
  const f = historicalPort(historicalPages(rows.slice(0, -2), [2, 3, 2]));
  const audit = await f.audit();
  assert.equal(f.calls.length, 3);
  assert.equal(audit.evidence.pushes.length, 1);
  assert.equal(audit.auditRevision, JSON.stringify(["epoch", 7, 8, "turn-1"]));
});

test("automatic push audit requires a confirmed idle snapshot on every page", async () => {
  const { rows } = historicalFixture();
  for (const patch of [
    { status: "running" },
    { status: "initializing" },
    { status: "error" },
    { activeTurn: { turnId: "turn-2" } },
    { activeTurn: undefined },
    { pendingPermissions: [{}] },
    { pendingPermissions: undefined },
    { archivedAt: "2026-10-15T00:00:00Z" },
  ]) {
    for (const index of [0, 1]) {
      const pages = historicalPages(rows, [2, 7]);
      Object.assign(pages[index].agent, patch);
      await assert.rejects(historicalPort(pages).audit(), /기록/);
    }
  }
});

test("automatic push audit rejects uncertain, replaced, or malformed history pages", async () => {
  const { rows } = historicalFixture();
  for (const mutate of [
    (pages) => {
      pages[0].hasNewer = true;
    },
    (pages) => {
      pages[0].entries.at(-1).turnId = undefined;
    },
    (pages) => {
      pages[0].entries.at(-1).turnId = "";
    },
    (pages) => {
      pages[1].reset = true;
    },
    (pages) => {
      pages[1].gap = true;
    },
    (pages) => {
      pages[1].staleCursor = true;
    },
    (pages) => {
      pages[1].error = "read failed";
    },
    (pages) => {
      pages[1].epoch = "replaced";
    },
    (pages) => {
      pages[1].window.maxSeq++;
    },
    (pages) => {
      pages[1].window.nextSeq++;
    },
    (pages) => {
      pages[1].startCursor.seq++;
    },
    (pages) => {
      pages[1].endCursor.seq--;
    },
    (pages) => {
      pages[1].entries[0].turnId = "turn-2";
    },
    (pages) => {
      pages[1].entries[0].provider = "claude";
    },
  ]) {
    const pages = historicalPages(rows, [2, 7]);
    mutate(pages);
    await assert.rejects(historicalPort(pages).audit(), /기록/);
  }
});

test("automatic push audit rejects cut off or unfinished turns instead of reporting failed null", async () => {
  const { user, push, report } = asyncPushTurn();
  for (const items of [
    [push, report],
    [report],
    [user, push],
    [user, { ...report, text: "" }],
    [user, push, { type: "error", message: "turn failed" }, report],
    [user, { type: "notification", level: "error", message: "failed" }, report],
    [user, { ...push, status: "running" }, report],
    [user, { type: "compaction", status: "loading" }, report],
  ]) {
    const rows = items.map((item) => ({ item, turnId: "turn-1" }));
    await assert.rejects(historicalPort(historicalPages(rows)).audit(), /기록/);
  }
});

test("automatic push audit limits a long unbounded provider turn to 25 pages", async () => {
  const rows = Array.from({ length: 26 }, () => ({
    item: { type: "assistant_message", text: "history" },
    turnId: "turn-1",
  }));
  const f = historicalPort(historicalPages(rows, Array(26).fill(1)));
  await assert.rejects(f.audit(), /시작 경계/);
  assert.equal(f.calls.length, 25);
});

test("automatic push audit ignores missing ids only before a separately bounded latest turn", async () => {
  const { rows } = historicalFixture();
  const current = rows.slice(0, -2);
  const old = { item: { type: "tool_call" }, turnId: undefined };
  // Imported Claude history and an older injected Codex tool lack ids in real timelines.
  for (const older of [
    [old, ...current],
    [...current.slice(0, 2), old, ...current.slice(2)],
  ]) {
    const audit = await historicalPort(historicalPages(older)).audit();
    assert.equal(audit.evidence.pushes.length, 1);
    await assert.rejects(
      historicalPort(historicalPages([...older, ...rows.slice(-2)])).read(),
      /기록/,
      "explicit historical recovery keeps its stricter metadata policy",
    );
  }
  const separated = [...current.slice(0, 2), old, ...current.slice(2)];
  const f = historicalPort(historicalPages(separated, [2, 4, 2]));
  assert.equal((await f.audit()).evidence.pushes.length, 1);
  assert.equal(f.calls.length, 3, "unknown older ids alone cannot establish the boundary");
  await assert.rejects(historicalPort(historicalPages([old, ...current.slice(2)])).audit(), /기록/);
});

test("automatic push audit still rejects an unknown id inside the latest turn", async () => {
  const { rows } = historicalFixture();
  const current = rows.slice(0, -2);
  for (const index of [2, 3, 4, 5, 6]) {
    const changed = structuredClone(current);
    changed[index].turnId = undefined;
    await assert.rejects(historicalPort(historicalPages(changed)).audit(), /기록/);
  }
});

test("automatic push audit recognizes completed compaction lifecycles and preserves their flag", async () => {
  const { user, report } = asyncPushTurn();
  const loading = { type: "compaction", status: "loading" };
  const completed = { type: "compaction", status: "completed" };
  for (const lifecycle of [
    [loading, completed],
    [loading, completed, loading, completed],
  ]) {
    const rows = [user, ...lifecycle, report].map((item) => ({ item, turnId: "turn-1" }));
    const audit = await historicalPort(historicalPages(rows)).audit();
    assert.equal(audit.compacted, true);
    assert.deepEqual(audit.evidence.pushes, []);
  }
  for (const lifecycle of [
    [completed, loading],
    [loading, loading, completed],
  ]) {
    const rows = [user, ...lifecycle, report].map((item) => ({ item, turnId: "turn-1" }));
    await assert.rejects(historicalPort(historicalPages(rows)).audit(), /기록/);
  }
});

test("an executor opens as a tab in its planner's workspace instead of a workspace of its own", async () => {
  const calls = [];
  const port = createPort(() => ({
    providers: { listModels: async () => ({ models: [{ id: "m", isDefault: true }] }) },
    workspaces: {
      ref: (id) => ({
        id,
        agents: {
          create: async (options) => {
            calls.push(structuredClone(["agent", id, options.title, options.labels["role-workflow.role"]]));
            return { id: options.agentId };
          },
        },
      }),
      create: async () => {
        calls.push(structuredClone(["workspace"]));
        throw new Error("no new workspace for a paired executor");
      },
    },
  }));
  const w = { id: "f", cwd: "/work", projectId: "p", title: "제목", number: 3, progress: "active" };
  const member = { id: "exec", generation: 1, config: { provider: "codex/m" }, env: {} };
  const workspaceId = await port.create(
    { ...w, plan: { id: "planner", workspaceId: "plan-workspace" } },
    "execute",
    member,
    true,
  );
  assert.equal(workspaceId, "plan-workspace");
  assert.deepEqual(calls, [["agent", "plan-workspace", "GPT 실행", "execute"]]);
  const claude = { id: "exec2", generation: 1, config: { provider: "claude/m" }, env: {} };
  await port.create(
    { ...w, plan: { id: "planner", workspaceId: "plan-workspace" } },
    "execute",
    claude,
    true,
  );
  assert.equal(calls.at(-1)[2], "Claude 실행");
});

test("inspect exposes validated raw context tokens and the ratio from the same sample",async()=>{
 const agent={id:"agent",provider:"claude",model:"sonnet[1m]",workspaceId:"ws",cwd:"/repo",status:"idle",pendingPermissions:[],lastUsage:{contextWindowUsedTokens:500000,contextWindowMaxTokens:1000000}};
 const port=createPort(()=>({agents:{ref:()=>({refresh:async()=>({agent})})},workspaces:{ref:()=>({refresh:async()=>({projectId:"p",name:"Task"})})}}));
 const s=await port.inspect("agent");assert.deepEqual(s.contextUsage,agent.lastUsage);assert.equal(s.usage,0.5);assert.equal(s.config.provider,"claude/sonnet[1m]");
 for(const usage of [undefined,{}, {contextWindowUsedTokens:NaN,contextWindowMaxTokens:1000000},{contextWindowUsedTokens:500000,contextWindowMaxTokens:0}]){
  agent.lastUsage=usage;const s=await port.inspect("agent");assert.equal(s.contextUsage,null);assert.equal(s.usage,null);
 }
});

test("maintenance recovery identity belongs to the last exact /compact request",()=>{
 const older={type:"user_message",text:"/compact",clientMessageId:"role-workflow-compact:old"};
 const current={type:"user_message",text:"/compact",clientMessageId:"role-workflow-compact:current"};
 const result=readTurn([older,{type:"compaction",status:"completed"},current,{type:"compaction",status:"completed"}]);
 assert.equal(result.maintenance,true);assert.equal(result.maintenanceId,"role-workflow-compact:current");assert.equal(result.compacted,true);
});

test("a turn records which provider turn each user message belongs to", () => {
  const turn = readTurn(
    [
      { type: "user_message", text: "작업 ID: w", messageId: "delivery" },
      { type: "assistant_message", text: "working" },
      { type: "user_message", text: "카드 크기를 통일해줘", messageId: "steer" },
      { type: "assistant_message", text: "done" },
    ],
    undefined,
    ["turn-1", "turn-1", "turn-1", "turn-1"],
  );
  assert.deepEqual(turn.messageTurns, { delivery: "turn-1", steer: "turn-1" });
  assert.equal(turn.turnId, "turn-1");
  const bare = readTurn([{ type: "user_message", text: "hi", messageId: "m" }]);
  assert.deepEqual(bare.messageTurns, {});
  assert.equal(bare.turnId, undefined);
});


test("AC-106: a cleaned placement uses a fresh worktree key and branch while retrying the same generation is stable", async () => {
  const calls = [];
  const api = { workspaces: { create: async options => { calls.push(structuredClone(options)); return { id: "new-workspace", refresh: async () => ({ workspaceDirectory: "/example/worktree" }) }; } } };
  const port = createPort(() => api);
  const w = { id: "12345678-task", number: 1, cwd: "/example/repo", projectId: "project", title: "task", progress: "active", worktreeHistory: [], execute: { generation: 1, config: { provider: "codex/test" } } };
  await port.createWorktree(w, "main");
  assert.equal(calls[0].idempotencyKey, "role-workflow:12345678-task:worktree");
  assert.equal(calls[0].source.branchName, "role-workflow/1-12345678");
  w.worktreeHistory = [{ workspaceId: "old" }]; w.execute.generation = 2;
  await port.createWorktree(w, "main"); await port.createWorktree(w, "main");
  assert.equal(calls[1].idempotencyKey, "role-workflow:12345678-task:worktree:2");
  assert.equal(calls[1].source.branchName, "role-workflow/1-12345678-2");
  assert.deepEqual(calls[1], calls[2]);
});


test("AC-106/N-1: placement timeline ids keep the initial id and separate later generations without expanding card data", async () => {
  const cards = [];
  const port = createPort(() => ({ agents: { ref: () => ({ timeline: { append: async item => cards.push(structuredClone(item)) } }) } }));
  await port.placementPicker("P", "task", { number: 7, title: "blocker" });
  await port.placementPicker("P", "task", { number: 7, title: "blocker" }, 2);
  await port.placementPicker("P", "task", { number: 7, title: "blocker" }, 3);
  assert.deepEqual(cards.map(c => c.id), ["role-workflow-placement-picker:task", "role-workflow-placement-picker:task:2", "role-workflow-placement-picker:task:3"]);
  for (const card of cards) assert.deepEqual(card.data, { workflowId: "task", number: 7, title: "blocker" });
});

// REQ-69E0-16: the wait card goes through the same validated append, once its absence is settled at the end of the history.
test("REQ-16 port: a wait card is posted once through the strict card schema and not read again", async () => {
  const cards = [], reads = [];
  const timeline = {
    refetch: async options => { reads.push(options); return { entries: cards.map(item => ({ item })), hasOlder: false, startCursor: null }; },
    append: async item => cards.push(structuredClone(item)),
  };
  const port = createPort(() => ({ agents: { ref: () => ({ timeline }) } }));
  const card = { id: `role-workflow-push-approval:task:${"c".repeat(64)}`, kind: "push-approval", data: { workflowId: "task", key: "c".repeat(64) } };
  assert.equal(await port.ensureWaitCard("P", card), true);
  assert.equal(await port.ensureWaitCard("P", card), true);
  assert.deepEqual(cards, [{ id: card.id, type: "plugin", kind: "push-approval", version: 1, data: card.data }]);
  assert.equal(reads.length, 1);
  await assert.rejects(port.ensureWaitCard("P", { ...card, id: "other", data: { ...card.data, extra: true } }));
  assert.equal(cards.length, 1);
});

// AC-01/06: preserve the current failed response even when no assistant body was emitted.
test("readTurn preserves only the current request's timeline failure", () => {
  const request = { type: "user_message", text: "work", clientMessageId: "new" };
  const error = { type: "error", message: "Credit balance is too low" };
  const failed = readTurn([request, error], "/repo", ["turn-new", "turn-new"]);
  assert.equal(failed.failed, error.message);
  assert.equal(failed.text, "");
  assert.equal(failed.messageTurns.new, failed.turnId);
  assert.equal(readTurn([error, request]).failed, null);
  assert.equal(readTurn([request, { type: "assistant_message", text: error.message }]).failed, null);
});

// AC-01: a failed lifecycle event must not relabel an older successful turn.
test("failed empty lifecycle hooks require the exact provider turn", async () => {
  const saved = readTurn([{ type: "user_message", text: "work", clientMessageId: "m" }], "/repo", ["t"]);
  assert.equal((await readCompletedTurn([], "/repo", async () => saved, "t")).turnId, "t");
  for (const id of ["other", null])
    await assert.rejects(readCompletedTurn([], "/repo", async () => saved, id), /턴 연결/);
});


test("AUTOREC failed hook matches a request when the SDK error suffix omits turn metadata", async () => {
  const items = [
    {type:"user_message", text:"original instruction", clientMessageId:"pending-1"},
    {type:"assistant_message", text:"[System Error] Credit balance is too low"},
  ];
  const history = readTurn(items, undefined, ["failed-turn", undefined]);
  assert.equal(history.turnId, "failed-turn");
  assert.equal(history.messageTurns["pending-1"], "failed-turn");
  assert.equal(history.failed, null, "assistant text alone is not a failure channel");
  const completed = await readCompletedTurn([], undefined, async () => history, "failed-turn");
  assert.equal(completed.turnId, "failed-turn");
  const later = readTurn([...items, {type:"user_message", text:"new request", clientMessageId:"pending-2"}],
    undefined, ["failed-turn", undefined, undefined]);
  assert.equal(later.turnId, undefined, "older request metadata cannot identify a new request");
  await assert.rejects(readCompletedTurn([], undefined, async () => later, "failed-turn"), /턴 연결/);
});

// The host keeps interleaved parallel tool calls together, so a page can hold a few more entries than requested.
// Observed 2026-12-12: limit 200 returned 201 entries whose first two were tool calls with source ranges
// [1386..1389] and [1388..1388]; the result of a finished executor turn was never read.
function overflowingPage(extra) {
  const { items, rows } = historicalFixture();
  const source = rows.findIndex(({ item }) => item.messageId === "push-request");
  const older = Array.from({ length: 200 + extra - (rows.length - source) }, (_, index) => ({
    item: { type: "tool_call", name: "Bash", callId: "older-" + index, status: "completed", error: null, detail: { type: "plain_text", text: "" } },
    turnId: "turn-0",
  }));
  const pages = historicalPages([...rows.slice(0, source), ...older, ...rows.slice(source)], [200 + extra, source]);
  // The first two entries of the newest page interleave: one call spans the other.
  const [first, second] = pages[0].entries;
  first.seqEnd = second.seqStart + 1;
  return { items, pages };
}

test("REQ-69E0-26.AC-01-T1: a page one entry over the limit, opened by interleaved tool calls, still yields the finished turn", async () => {
  const { items, pages } = overflowingPage(1);
  assert.equal(pages[0].entries.length, 201);
  const ended = { turnId: "turn-1", outcome: "completed" };
  const fixture = historicalPort(pages);
  const result = await fixture.delivery({ ended });
  assert.deepEqual(result, {
    kind: "settled", receiptId: "push-request", ...ended,
    history: readTurn(items, "/repo", items.map(() => ended.turnId)),
  });
  assert.equal(fixture.calls[0].limit, 200);
});

test("REQ-69E0-26.AC-02-T1: a page far beyond the requested limit is still refused", async () => {
  const { pages } = overflowingPage(201);
  assert.equal(pages[0].entries.length, 401);
  assert.deepEqual(await historicalPort(pages).delivery({ ended: { turnId: "turn-1", outcome: "completed" } }),
    { kind: "waiting", reason: "history-incomplete" });
});

// REQ-E14C-02: an executor's receiving turn may end with `continue`, then the product starts turns on
// its own (background work finished) with no user message until one of them reports `result`.
// Shape observed 2026-12-12 (evidence/timeline-shape-autonomous-turns.jsonl): 3 continue -> 4..8 continue -> 9 result.
const E14C_ID = "e14c-delivery";
const e14cBlock = (status) => `<paseo-workflow>{"status":"${status}","summary":"${status}"}</paseo-workflow>`;
const e14cTool = (callId, extra = {}) => ({
  item: { type: "tool_call", name: "Bash", callId, status: "completed", error: null,
    detail: { type: "plain_text", text: "" }, ...extra },
});
function e14cTurn(turnId, status, { user, footer = false, body = `turn ${turnId} report` } = {}) {
  const rows = [];
  if (user) rows.push({ item: { type: "user_message", ...user } });
  rows.push(e14cTool(`${turnId}-tool`));
  rows.push({ item: { type: "reasoning", text: "thinking" } });
  rows.push({ item: { type: "assistant_message", text: status ? `${body}\n${e14cBlock(status)}` : body },
    ...(footer ? { turnMetrics: [{ label: "Model", value: "model" }] } : {}) });
  return rows.map((row) => ({ ...row, turnId }));
}
const e14cReceipt = (turnId, status, options = {}) =>
  e14cTurn(turnId, status, { user: { text: "구현 지시", clientMessageId: E14C_ID }, ...options });
function e14cObserved({ footer = false } = {}) {
  return [
    { item: { type: "user_message", text: "earlier", messageId: "earlier" }, turnId: "turn-2" },
    { item: { type: "assistant_message", text: "earlier reply" }, turnId: "turn-2" },
    ...e14cReceipt("turn-3", "continue"),
    ...[4, 5, 6, 7, 8].flatMap((n) => e14cTurn(`turn-${n}`, "continue")),
    ...e14cTurn("turn-9", "result", { footer }),
  ];
}
const e14cRead = (rows, query = {}, sizes, transform = () => {}) => {
  const pages = historicalPages(rows, sizes);
  transform(pages);
  return historicalPort(pages).delivery({ deliveryId: E14C_ID, ...query });
};
const e14cSpan = (rows, from, to) => {
  const start = rows.findIndex((row) => row.turnId === from && row.item.type === "user_message");
  const end = rows.findLastIndex((row) => row.turnId === to) + 1;
  return rows.slice(start, end);
};
const e14cHistory = (span) => readTurn(span.map((row) => row.item), "/repo", span.map((row) => row.turnId));

test("T02-1 REQ-E14C-02.AC-01: autonomous turns after a continue receipt settle on the latest result turn", async () => {
  const rows = e14cObserved();
  const ended = { turnId: "turn-9", outcome: "completed" };
  const result = await e14cRead(rows, { ended });
  assert.equal(result.kind, "settled", JSON.stringify(result));
  assert.equal(result.turnId, "turn-9");
  assert.equal(result.outcome, "completed");
  assert.equal(result.receiptId, E14C_ID);
  assert.ok(result.history.text.trimEnd().endsWith(e14cBlock("result")));
  assert.deepEqual(result.history, e14cHistory(e14cSpan(rows, "turn-3", "turn-9")));
  // The same history read across page boundaries.
  assert.deepEqual(await e14cRead(rows, { ended }, [5, 7, 9, 100]), result);
});

test("T02-2 REQ-E14C-02.AC-02/03: each turn keeps its own completion proof and an earlier block never settles", async () => {
  const unproven = { kind: "waiting", reason: "completion-unproven" };
  const ambiguous = { kind: "waiting", reason: "turn-ambiguous" };
  const footed = e14cObserved({ footer: true });
  const expected = {
    kind: "settled", receiptId: E14C_ID, turnId: "turn-9", outcome: "completed",
    history: e14cHistory(e14cSpan(footed, "turn-3", "turn-9")),
  };
  // A hook on another turn of the span is not ambiguous; the result turn's own footer proves it.
  for (const turnId of ["turn-3", "turn-5", "turn-8"])
    assert.deepEqual(await e14cRead(footed, { ended: { turnId, outcome: "completed" } }), expected);
  assert.deepEqual(await e14cRead(footed), expected);
  // Without the result turn's proof the delivery waits instead of returning turn 3's continue.
  const bare = e14cObserved();
  for (const turnId of ["turn-3", "turn-8"])
    assert.deepEqual(await e14cRead(bare, { ended: { turnId, outcome: "completed" } }), unproven);
  assert.deepEqual(await e14cRead(bare), unproven);
  // A hook outside the span stays ambiguous, before the receipt or in a later user turn.
  const later = [...footed, ...e14cTurn("turn-10", "result", { user: { text: "다른 요청", messageId: "other" } })];
  for (const turnId of ["turn-2", "turn-10"])
    assert.deepEqual(await e14cRead(later, { ended: { turnId, outcome: "completed" } }), ambiguous);
  assert.deepEqual(await e14cRead(later, { ended: { turnId: "turn-9", outcome: "completed" } }), expected);
});

test("T02-3 REQ-E14C-02.AC-04: a running turn inside the span, or a row-less one past its end, is running", async () => {
  const running = { kind: "waiting", reason: "running" };
  const rows = e14cObserved({ footer: true });
  const ended = { turnId: "turn-9", outcome: "completed" };
  const active = (turnId) => (pages) => { pages[0].agent.activeTurn = { turnId }; };
  for (const turnId of ["turn-3", "turn-6", "turn-9", "turn-10"])
    assert.deepEqual(await e14cRead(rows, { ended }, undefined, active(turnId)), running);
  // With a later user request after the span, a row-less running turn belongs to that request.
  const later = [...rows, ...e14cTurn("turn-10", "result", { user: { text: "다른 요청", messageId: "other" } })];
  const settled = await e14cRead(later, { ended }, undefined, active("turn-11"));
  assert.equal(settled.kind, "settled");
  assert.equal(settled.turnId, "turn-9");
});

test("T02-4 REQ-E14C-02.AC-05: a block-less autonomous turn after the result does not displace it", async () => {
  const receiptOnly = (rows) => {
    const span = e14cSpan(rows, "turn-3", "turn-3");
    return e14cHistory(span);
  };
  const rows = [...e14cReceipt("turn-3", "result"), ...e14cTurn("turn-4", null, { body: "turn 4 after-note" })];
  const ended = { turnId: "turn-3", outcome: "completed" };
  const result = await e14cRead(rows, { ended });
  assert.deepEqual(result, { kind: "settled", receiptId: E14C_ID, ...ended, history: receiptOnly(rows) });
  assert.ok(result.history.text.trimEnd().endsWith(e14cBlock("result")));
  assert.ok(!result.history.text.includes("turn 4"));
  // A hook on the trailing turn proves only that turn; the result turn needs its own proof.
  assert.deepEqual(await e14cRead(rows, { ended: { turnId: "turn-4", outcome: "completed" } }),
    { kind: "waiting", reason: "completion-unproven" });
  rows[e14cSpan(rows, "turn-3", "turn-3").length - 1].turnMetrics = [{ label: "Model", value: "model" }];
  assert.deepEqual(await e14cRead(rows, { ended: { turnId: "turn-4", outcome: "completed" } }), result);
  // No block anywhere in the span: the receiving turn alone, as before.
  const blockless = [...e14cReceipt("turn-3", null), ...e14cTurn("turn-4", null, { body: "turn 4 after-note" })];
  assert.deepEqual(await e14cRead(blockless, { ended }),
    { kind: "settled", receiptId: E14C_ID, ...ended, history: receiptOnly(blockless) });
});

test("T02-5 REQ-E14C-02.AC-07/08: completeness, failed hooks, reused numbers and unnumbered rows bound the span", async () => {
  const incomplete = { kind: "waiting", reason: "history-incomplete" };
  const unproven = { kind: "waiting", reason: "completion-unproven" };
  const ambiguous = { kind: "waiting", reason: "turn-ambiguous" };
  const ended = { turnId: "turn-9", outcome: "completed" };
  const inTurn = (rows, turnId, row) => rows.splice(rows.findIndex((r) => r.turnId === turnId) + 1, 0, { ...row, turnId });
  // Incomplete rows anywhere between the receipt and the result turn.
  for (const row of [
    { item: { type: "error", message: "tool crashed" } },
    e14cTool("still-running", { status: "running" }),
    { item: { type: "compaction", status: "loading" } },
  ]) {
    const rows = e14cObserved();
    inTurn(rows, "turn-6", row);
    assert.deepEqual(await e14cRead(rows, { ended }), incomplete);
  }
  // A failed or canceled hook for a later turn is not its completion, even with a footer.
  for (const outcome of ["failed", "canceled"]) {
    assert.deepEqual(await e14cRead(e14cObserved({ footer: true }), { ended: { turnId: "turn-9", outcome } }), unproven);
    assert.deepEqual(await e14cRead(e14cObserved(), { ended: { turnId: "turn-9", outcome } }), unproven);
    // The receiving turn's own failure is still bound as before.
    const receipt = [...e14cReceipt("turn-3", "continue"), ...e14cTurn("turn-4", null)];
    const failed = await e14cRead(receipt, { ended: { turnId: "turn-3", outcome } });
    assert.equal(failed.kind, "settled");
    assert.equal(failed.turnId, "turn-3");
    assert.equal(failed.outcome, outcome);
  }
  // A span turn's number reused before the receipt or after the span.
  const before = e14cObserved({ footer: true });
  before[0].turnId = before[1].turnId = "turn-5";
  assert.deepEqual(await e14cRead(before, { ended }), ambiguous);
  const after = [...e14cObserved({ footer: true }),
    ...e14cTurn("turn-5", "note", { user: { text: "다른 요청", messageId: "other" } })];
  assert.deepEqual(await e14cRead(after, { ended }), ambiguous);
  // A row without a turn ID ends the span; nothing after it is read.
  const unnumbered = [
    ...e14cReceipt("turn-3", "continue"),
    ...e14cTurn("turn-4", "continue", { footer: true, body: "turn 4 report" }),
    ...e14cTurn("turn-5", null, { body: "turn 5 note" }),
    { item: { type: "assistant_message", text: "unbound display row" } },
    ...e14cTurn("turn-6", "result", { footer: true, body: "turn 6 report" }),
  ];
  const settled = await e14cRead(unnumbered);
  assert.deepEqual(settled, {
    kind: "settled", receiptId: E14C_ID, turnId: "turn-4", outcome: "completed",
    history: e14cHistory(e14cSpan(unnumbered, "turn-3", "turn-4")),
  });
  assert.ok(!settled.history.text.includes("turn 6") && !settled.history.text.includes("unbound"));
  assert.deepEqual(await e14cRead(unnumbered, { ended: { turnId: "turn-6", outcome: "completed" } }), ambiguous);
  // An unnumbered row right after the result turn may belong to it.
  const adjacent = unnumbered.filter((row) => row.turnId !== "turn-5");
  assert.deepEqual(await e14cRead(adjacent), ambiguous);
});

test("T02-7 REQ-E14C-02.AC-09: a later user turn's result, changes and pushes never join the delivery", async () => {
  const { push } = asyncPushTurn();
  const userTurn = (turnId) => [
    { item: { type: "user_message", text: "다른 요청", messageId: "other" }, turnId },
    { item: { type: "tool_call", name: "edit", callId: "later-edit", status: "completed", error: null,
      detail: { type: "edit", filePath: "/repo/a.txt" } }, turnId },
    { item: push, turnId },
    { item: { type: "assistant_message", text: `turn 5 pushed\n${e14cBlock("result")}` }, turnId },
  ];
  const rows = [
    ...e14cReceipt("turn-3", "continue"),
    ...e14cTurn("turn-4", "continue", { footer: true }),
    ...userTurn("turn-5"),
  ];
  // The fixture's later turn would carry evidence if it were read.
  const all = readTurn(rows.map((row) => row.item), "/repo", rows.map((row) => row.turnId));
  assert.ok(all.evidence.changed && all.evidence.pushes.length === 1);
  const expected = {
    kind: "settled", receiptId: E14C_ID, turnId: "turn-4", outcome: "completed",
    history: e14cHistory(e14cSpan(rows, "turn-3", "turn-4")),
  };
  for (const query of [{}, { ended: { turnId: "turn-4", outcome: "completed" } }, { ended: { turnId: "turn-3", outcome: "completed" } }]) {
    const result = await e14cRead(rows, query);
    assert.deepEqual(result, expected);
    assert.ok(result.history.text.trimEnd().endsWith(e14cBlock("continue")));
    assert.ok(!result.history.text.includes("turn 5"));
    assert.equal(result.history.request, "구현 지시");
    assert.deepEqual(result.history.messageIds, [E14C_ID]);
    assert.equal(result.history.evidence.changed, false);
    assert.deepEqual(result.history.evidence.pushes, []);
  }
  assert.deepEqual(await e14cRead(rows, { ended: { turnId: "turn-5", outcome: "completed" } }),
    { kind: "waiting", reason: "turn-ambiguous" });
  // A receiving turn followed directly by a user turn: only the receiving turn is read.
  const receiptOnly = [...e14cReceipt("turn-3", "continue", { footer: true }), ...userTurn("turn-4")];
  const ended = { turnId: "turn-3", outcome: "completed" };
  for (const query of [{}, { ended }]) {
    const result = await e14cRead(receiptOnly, query);
    assert.deepEqual(result, {
      kind: "settled", receiptId: E14C_ID, ...ended,
      history: e14cHistory(e14cSpan(receiptOnly, "turn-3", "turn-3")),
    });
    assert.ok(result.history.text.trimEnd().endsWith(e14cBlock("continue")));
    assert.ok(!result.history.text.includes("turn 5"));
    assert.equal(result.history.evidence.changed, false);
    assert.deepEqual(result.history.evidence.pushes, []);
  }
  assert.deepEqual(await e14cRead(receiptOnly, { ended: { turnId: "turn-4", outcome: "completed" } }),
    { kind: "waiting", reason: "turn-ambiguous" });
});
