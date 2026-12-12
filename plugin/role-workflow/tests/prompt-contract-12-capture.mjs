// Harness for tests/prompt-contract-12.test.mjs and the capture of tests/fixtures/prompt-contract-12-base.json.
// Keys (design-stage2 D1):
//   system/12/planner/<provider>: the first conversation's system prompt while the host enrolls contract 12
//     (PASEO_ROLE_WORKFLOW_START_CONTRACT=12); fixed at creation, before the start screen.
//   system/12/managed/plan/<provider>, system/12/managed/{execute,reviewer}: conversations the host creates.
//   context/12/undecided/plan: the header the host would prepend while the start screen waits.
//   message/12/<case>/<n>-<role>: every message the host sent per start choice (captured after integration).
// The fixture stores each text as lines; runs shared verbatim by several texts are stored once under `blocks`
// and a text line "@<name>" stands for that block (the format of prompt-contract-11-base.json).
//
// Capture (prints the fixture JSON on stdout; review the diff before replacing the fixture):
//   cd plugin/role-workflow
//   env -u PASEO_ROLE_WORKFLOW_START_CONTRACT -u PASEO_ROLE_WORKFLOW_SEED \
//     node --import ./tests/test-home.mjs --import tsx tests/prompt-contract-12-capture.mjs            # system + context
//   … tests/prompt-contract-12-capture.mjs --messages                                                     # + host messages
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import contribute from "../index.server.ts";
import { createRepoProbe } from "../server/git.ts";
import { fixture } from "./brainstorm-fixture.mjs";
import { answerMain, verdict } from "./follow-up-fixture.mjs";
import { isolateOwnerHome } from "./owner-fixture.mjs";

export const PROVIDERS = ["claude", "codex"];
const PROVIDER_FREE = new Set(["execute", "reviewer"]);
const MANAGED = { PASEO_ROLE_WORKFLOW_MANAGED: "1", PASEO_ROLE_WORKFLOW_CONTRACT: "12" };
export const SCOPE = "fixture change";

/** Same harness as tests/prompt-contract-11.test.mjs, with the host enrolling new work as contract 12. */
async function host(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "managed-prompt-"));
  const previous = process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
  const previousStart = process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT;
  process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = dir;
  // Read once when the plugin is contributed.
  process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = "12";
  isolateOwnerHome(t, dir);
  const hooks = new Map();
  let close;
  try {
    close = contribute({
      addHook: (name, fn) => {
        hooks.set(name, fn);
        return () => {};
      },
      handle: () => {},
    });
  } finally {
    if (previousStart === undefined) delete process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT;
    else process.env.PASEO_ROLE_WORKFLOW_START_CONTRACT = previousStart;
  }
  t.after(async () => {
    await close();
    if (previous === undefined) delete process.env.PASEO_ROLE_WORKFLOW_STATE_DIR;
    else process.env.PASEO_ROLE_WORKFLOW_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return async ({ provider, env }) => {
    const result = await hooks.get("agent.create.before")(
      { request: { config: { provider, cwd: dir }, env } },
      { paseo: {} },
    );
    return result.config.systemPrompt.replace(/규칙 원본: "[^"]*"/u, "규칙 원본: <README>");
  };
}

export async function systemPrompts12(t) {
  const prompt = await host(t);
  const out = [];
  for (const provider of PROVIDERS)
    out.push([`system/12/planner/${provider}`, await prompt({ provider, env: {} })]);
  for (const role of ["plan", "execute", "reviewer"])
    for (const provider of PROVIDERS)
      out.push([
        PROVIDER_FREE.has(role) ? `system/12/managed/${role}` : `system/12/managed/${role}/${provider}`,
        await prompt({ provider, env: { ...MANAGED, PASEO_ROLE_WORKFLOW_ROLE: role } }),
      ]);
  // The executor and reviewer prompts are the same for both providers and are stored once; both are compared.
  return out;
}

function git(f, ...args) {
  return execFileSync("git", ["-C", f.dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}

/** A contract 12 job waiting on the development start screen, in a Git repository. */
export async function waiting(t) {
  const f = await fixture(t, { mode: "undecided", contract: 12, probe: createRepoProbe() });
  git(f, "init", "-q", "-b", "main");
  await writeFile(path.join(f.dir, ".git/info/exclude"), "*\n!A.txt\n!B.txt\n");
  git(f, "commit", "-qm", "Initial", "--allow-empty");
  f.port.reviewerModes = async (provider) => ({ enabled: true, modes: provider === "codex" ? ["auto", "full-access"] : ["plan", "bypassPermissions"] });
  return f;
}

export async function mask(f, text) {
  const w = await f.live();
  // The fixture's initial commit differs per run; the review evidence names it by its short hash.
  const head = git(f, "rev-parse", "HEAD");
  return text
    .replaceAll(head, "<COMMIT>")
    .replaceAll(head.slice(0, 8), "<COMMIT>")
    .replaceAll(w.id, "<WORKFLOW>")
    .replaceAll(f.dir, "<CWD>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<ID>");
}

export async function undecidedContext12(t) {
  const f = await waiting(t);
  assert.deepEqual(f.sent, [], "the start screen sends nothing");
  const w = await f.live();
  return { "context/12/undecided/plan": await mask(f, await f.engine["context"](w, w.plan)) };
}

// 병렬개발 runs sub-agents of the planner's own product (claude in the fixture); 교차개발 picks the implementer.
const SUB_AGENT = { provider: "claude", model: "builder", thinking: "high" };
const IMPLEMENTER = { provider: "codex", model: "builder", thinking: "high" };
const REVIEWER = { provider: "codex", model: "builder", thinking: "high" };
const branches = (ids) => ids.map((id) => ({ id, files: [id + ".txt"], title: id, dependsOn: [], difficulty: "보통" }));

// The order of the real flows (tests/contract12-flows.test.mjs): submission → plan instruction → plan → (review relay)
// → start (병렬개발: the same conversation; 교차개발: the implementer) → the first report the host answers with a message
// (병렬개발: a result without targets gets SELF_RESULT_NUDGE; 교차개발: the implementer's result brings the final review).
const mismatch = { subagentRuns: [{ branch: "A", provider: "codex", model: "other", effort: "high", files: ["A.txt"] }] };
export const MESSAGE_CASES = {
  solo: { choice: { method: "solo", build: null, model: null, review: null }, plan: false },
  parallel: {
    choice: { method: "parallel", build: null, model: SUB_AGENT, review: null }, plan: { branches: branches(["A", "B"]) },
    report: ["plan", "result", { summary: "하위 에이전트 완료" }],
  },
  // A complete whose push target the host cannot take (a repository that does not exist) gets the one correction in
  // the push request's words.
  "parallel-targets": {
    choice: { method: "parallel", build: null, model: SUB_AGENT, review: null }, plan: { branches: branches(["A", "B"]) },
    report: (f) => ["plan", "complete", { summary: "완료",
      pushTargets: [{ repository: path.join(f.dir, "missing"), remote: "origin", branch: "main", commit: "0".repeat(40) }] }],
  },
  "parallel-review": {
    choice: { method: "parallel", build: null, model: SUB_AGENT, review: REVIEWER },
    plan: { branches: branches(["A", "B"]) }, review: true,
  },
  "cross-single": {
    choice: { method: "cross", build: "single", model: IMPLEMENTER, review: null }, plan: {},
    report: ["execute", "result", { summary: "구현 완료" }],
  },
  "cross-parallel": {
    choice: { method: "cross", build: "parallel", model: IMPLEMENTER, review: null }, plan: { branches: branches(["A", "B"]) },
    report: ["execute", "result", mismatch],
  },
};

/** Every message sent per start choice, keyed by order and the recipient's role. Needs the integrated engine. */
export async function startMessages12(t) {
  const out = {};
  for (const [name, { choice, plan, review, report }] of Object.entries(MESSAGE_CASES)) {
    const f = await waiting(t);
    const reply = await f.engine.beginDevelopment(f.id, {
      version: 12, placement: "wait", scope: SCOPE, requestId: "start-1", ...choice,
    });
    assert.equal(reply.ok, true, `${name}: ${reply.detail}`);
    if (plan) await answerMain(f, "plan", "plan", plan);
    if (review) {
      await answerMain(f, "reviewer", "result", { planReview: verdict((await f.live()).heldApproval.decisionHash) });
      await answerMain(f, "plan", "note");
    }
    if (report) await answerMain(f, ...(typeof report === "function" ? report(f) : report));
    const w = await f.live();
    const roles = new Map([[w.plan?.id, "plan"], [w.execute?.id, "execute"], [w.reviewer?.id, "reviewer"]]);
    for (const [index, row] of f.sent.entries())
      out[`message/12/${name}/${index + 1}-${roles.get(row.id) ?? "unknown"}`] = await mask(f, row.prompt);
  }
  return out;
}

const FIXED_LINES = { "push-rule": ["푸시 규칙:", "푸시 확인:"], "resume-check": ["규칙 00-common 8절"], closing: ["현재 코드와 실제 검증 결과"] };

/** Stores texts as lines and each run that several texts share verbatim once (see the header). */
export function pack(texts) {
  const lines = Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, text.split("\n")]));
  const found = [];
  for (const rows of Object.values(lines)) {
    for (const [start, row] of rows.entries()) {
      const tag = /^<paseo-([a-z-]+)-v\d+>$/u.exec(row);
      const end = tag ? rows.indexOf(row.replace("<", "</"), start) : -1;
      if (!tag || end < 0) continue;
      // A gate line ("[…]") differs between the first conversation and host-created ones; the body after it does not.
      if (tag[1] === "automation") found.push(["automation-body", rows.slice(rows[start + 1]?.startsWith("[") ? start + 2 : start + 1, end + 1)]);
      else found.push([tag[1], rows.slice(start, end + 1)]);
    }
    for (const [name, prefixes] of Object.entries(FIXED_LINES)) {
      const start = rows.findIndex((row) => row.startsWith(prefixes[0]));
      if (start >= 0 && prefixes.every((prefix, n) => rows[start + n]?.startsWith(prefix))) found.push([name, rows.slice(start, start + prefixes.length)]);
    }
  }
  // Each variant that at least two texts share becomes a block: the first under the tag name, later ones numbered.
  const blocks = {};
  for (const name of new Set(found.map(([name]) => name))) {
    const counts = new Map();
    for (const [other, rows] of found) if (other === name) counts.set(JSON.stringify(rows), (counts.get(JSON.stringify(rows)) ?? 0) + 1);
    let n = 0;
    for (const [rows, count] of counts) if (count >= 2) blocks[n++ ? `${name}-${n}` : name] = JSON.parse(rows);
  }
  const packed = {};
  for (const [key, rows] of Object.entries(lines)) {
    packed[key] = [];
    for (let i = 0; i < rows.length;) {
      const hit = Object.entries(blocks).find(([, block]) => block.every((row, n) => rows[i + n] === row));
      if (hit) {
        packed[key].push(`@${hit[0]}`);
        i += hit[1].length;
      } else packed[key].push(rows[i++]);
    }
  }
  return { blocks, texts: packed };
}

export function unpack(capture) {
  return Object.fromEntries(
    Object.entries(capture.texts).map(([key, rows]) => [
      key,
      rows.flatMap((row) => (row.startsWith("@") && Object.hasOwn(capture.blocks, row.slice(1))
        ? capture.blocks[row.slice(1)] : [row])).join("\n"),
    ]),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cleanups = [];
  const t = { after: (fn) => cleanups.push(fn) };
  try {
    const texts = { ...Object.fromEntries(await systemPrompts12(t)), ...await undecidedContext12(t) };
    if (process.argv.includes("--messages")) Object.assign(texts, await startMessages12(t));
    process.stdout.write(JSON.stringify(pack(texts), null, 2) + "\n");
  } finally {
    for (const fn of cleanups.reverse()) await fn();
  }
}
