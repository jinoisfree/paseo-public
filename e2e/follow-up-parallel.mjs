import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parallelBrowser } from "./parallel-browser.mjs";
import { withOfficialUpdate, UNDEPLOYED_BUILD } from "./official-update.mjs";

const previous = UNDEPLOYED_BUILD;
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * A planner's follow-up request for a parallel parent's branch A, reviewed by the stored reviewer in an isolated
 * daemon. Receipts are counted from what the fake models actually received. `launch` is shared with the official
 * update-failure scenario, which drives the same family while a candidate build is being verified.
 */
export async function launchFamily({ root, work, control, modelLog, rpc, waitFor, runAgent, run, assert, gitPath, browser, tag, gate, verdicts = ["BLOCKED", "APPROVED"], width = 390 }) {
  const rows = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const git = async (...args) => {
    const result = await run(gitPath, args);
    assert(result.code === 0, result.stderr);
    return result.stdout.trim();
  };
  const repository = join(root, `fp-${tag}`);
  await git("clone", work, repository);
  const base = await git("-C", repository, "rev-parse", "HEAD");
  const doc = join(work, "docs", `fp-${tag}.md`);
  await mkdir(join(work, "docs"), { recursive: true });
  writeFileSync(doc, "병렬 후속 계획 지정 문서 본문");
  const acceptGate = join(root, `fp-accept-${tag}`);
  writeFileSync(acceptGate, "open");
  const request = (next) => ({ status: "plan", branch: "A", summary: `A ${next}`, next, handoff: "격리 시험", followUpReview: { documents: [doc], scope: "within" } });
  writeFileSync(control, JSON.stringify({
    mode: "role", scenario: `fp-${tag}`, followUpLog: true, ...(gate ? { followUpGate: gate } : {}), acceptGate,
    parallelClicks: { status: "plan", summary: "병렬 후속 검토 시험 " + tag, next: "갈래별 실행", requiredBaseCommit: base,
      branches: ["A", "B"].map(id => ({ id, title: id, files: [id + ".ts"], dependsOn: [], difficulty: "보통" })),
      recommendedBranches: 2, requiredChecks: [{ id: "diff", command: "git diff --check" }] },
    parallelFollowUp: { submit: request("A 보완 B"), revise: request("A 보완 C"), verdicts },
  }));
  const from = rows().length;
  const planner = await runAgent("병렬 작업의 후속 계획 검토 시험", "claude", repository);
  const page = await browser.page(planner, width);
  const button = name => page.getByRole("button", { name, exact: true });
  await button("병렬개발").click();
  const flow = await waitFor("held parallel plan", async () => (await rpc("workflow.status", {})).workflows.find(row => row.planAgentId === planner && row.heldApproval), 60000);
  const { providers } = await rpc("workflow.review-options", { id: flow.id });
  const reviewer = providers.find(p => p.provider === "claude" && !p.reason)?.models.find(m => !m.reason);
  const model = (await rpc("workflow.models", { provider: "claude" })).models.find(m => m.isDefault);
  assert(reviewer && model, "isolated reviewer/executor catalog is incomplete");
  const area = page.getByTestId("parallel-branch-A");
  await area.getByRole("button", { name: "Claude Code", exact: true }).click();
  await area.getByRole("button", { name: model.label, exact: true }).click();
  await button("첫 갈래 담당으로 모두 채우기").click();
  const section = page.getByTestId("plan-review-picker");
  await section.getByRole("button", { name: "검증 받기", exact: true }).click();
  await section.getByRole("button", { name: "Claude Code", exact: true }).click();
  await section.getByRole("button", { name: reviewer.label, exact: true }).click();
  await button("검증 후 자동 시작").click();
  return { flow, planner, page, from, repository, doc };
}

export async function parallelFollowUp({ root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath, cases, restart, paseo, publicConfig, env, detached }) {
  const rows = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const recordOf = id => JSON.parse(readFileSync(join(home, "role-workflow", "state.json"), "utf8")).workflows.find(w => w.id === id) ?? null;
  const viewOf = async id => (await rpc("workflow.status", {})).workflows.find(w => w.id === id) ?? null;
  const reviewerRows = (from, text) => rows().slice(from).filter(row => row.role === "reviewer" && row.request?.includes("후속 계획을 읽기 전용으로 검증하세요") && (!text || row.request.includes(text)));
  const executorRows = (from, text) => rows().slice(from).filter(row => row.role === "execute" && row.request && (!text || row.request.includes(text)));
  const plannerRows = from => rows().slice(from).filter(row => row.role === "plan" && row.request);
  const evidence = {};
  const browser = await parallelBrowser(pluginDir, rpc);
  const checkout = join(root, "previous-build-parallel");
  // Extract the commit into a plain directory: nothing is registered in the repository metadata if the run is interrupted.
  await mkdir(checkout, { recursive: true });
  const worktree = await run("/bin/sh", ["-c", 'set -e; "$0" -C "$1" archive "$3" | tar -x -C "$2"', gitPath, resolve(pluginDir, "../.."), checkout, previous]);
  assert(worktree.code === 0, `cannot check out the previous build: ${worktree.stderr}`);
  await symlink(resolve(pluginDir, "../../node_modules"), join(checkout, "node_modules"));
  const previousPlugin = join(checkout, "plugin/role-workflow");
  const installed = async dir => {
    assert((await cli("plugin", "remove", "role-workflow")).code === 0, "plugin remove failed");
    const result = await cli("plugin", "install", dir);
    assert(result.code === 0, result.stderr || result.stdout);
    await waitFor("plugin running", async () => /role-workflow\s+running/.test((await cli("plugin", "ls")).stdout), 60000);
    await waitFor("plugin answers", async () => !!(await rpc("workflow.status", {})), 60000);
  };
  try {
    if (cases.includes("roundtrip")) {
      // AT6-01 for a parallel parent: B is BLOCKED, C is APPROVED; only branch A receives C, never B.
      const ctx = await launchFamily({ root, work, control, modelLog, rpc, waitFor, runAgent, run, assert, gitPath, browser, tag: "roundtrip" });
      try {
        const done = await waitFor("follow-up delivered to branch A", async () => {
          const v = (await viewOf(ctx.flow.id))?.followUp;
          return v?.stage === "delivered" && v;
        }, 240000);
        assert(done.step === 4 && done.round === 2, `final record ${JSON.stringify(done)}`);
        assert(reviewerRows(ctx.from).length === 2, `reviewer follow-up receipts ${reviewerRows(ctx.from).length}`);
        assert(reviewerRows(ctx.from, "A 보완 B").length === 1 && reviewerRows(ctx.from, "A 보완 C").length === 1, "reviewer versions out of order");
        await waitFor("branch A receives C", async () => executorRows(ctx.from, "A 보완 C").length === 1, 60000);
        assert(executorRows(ctx.from, "A 보완 B").length === 0, "branch A received the blocked version");
        assert(executorRows(ctx.from).filter(row => row.request.includes("고정 사본")).length === 1, "more than one fixed-copy delivery");
        // The card, at both widths, shows the generation, round and hash of the record the server stores, and each step the record reached.
        for (const width of [390, 1280]) {
          const card = await browser.page(ctx.planner, width);
          await card.getByTestId("follow-up-card").waitFor();
          const title = await card.getByTestId("follow-up-title").innerText();
          assert(title === `후속 계획 검토 · 세대 ${done.generation} · ${done.round}/${done.maxRounds}회${done.hash ? ` · ${done.hash.slice(0, 12)}` : ""}`, `the follow-up card title differs from the saved record at ${width}px: ${title}`);
          const lit = await card.locator('[data-testid^="follow-up-step-"]').allInnerTexts();
          assert(lit.length === done.steps.length && lit.slice(0, done.step + 1).every(text => text.startsWith("●")), `the follow-up steps differ from the record at ${width}px: ${lit}`);
          await card.screenshot({ path: join(root, `t4-screen-follow-up-${width}.png`), fullPage: true });
          await card.close();
        }
        evidence.roundtrip = { receipts: { reviewer: 2, branchA: 1 }, followUp: { generation: done.generation, round: done.round, stage: done.stage } };
      } finally { await ctx.page.close(); }
    }

    if (cases.includes("manual")) {
      // AT6-10b (manual switch): the review request is in flight; new build, previous build, new build, recovery confirmation.
      const gate = join(root, "fp-release-manual");
      const ctx = await launchFamily({ root, work, control, modelLog, rpc, waitFor, runAgent, run, assert, gitPath, browser, tag: "manual", gate: { on: "review", file: gate } });
      try {
        await waitFor("review request in flight", async () => reviewerRows(ctx.from, "A 보완 B").length === 1, 180000);
        const family = join(home, "role-workflow", "parallel-v3", ctx.flow.id + ".json");
        assert(existsSync(family), "the family is not in the isolated folder");
        const bytes = sha(family), before = rows().length;
        const children = JSON.parse(readFileSync(family, "utf8")).children.map(child => child.id).sort();
        // The manual rollback leaves a backup and its marker, exactly as the setup script does.
        const backup = join(root, "fp-offline-backup");
        await mkdir(join(backup, "parallel-v3"), { recursive: true });
        writeFileSync(join(backup, "parallel-v3", ctx.flow.id + ".json"), readFileSync(family));
        await mkdir(join(home, "airport"), { recursive: true });
        writeFileSync(join(home, "airport", "install.json"), JSON.stringify({ parallelOfflineRollback: { directory: backup, families: { [ctx.flow.id]: bytes } } }));
        await installed(previousPlugin);
        await new Promise(done => setTimeout(done, 9000));
        assert(rows().length === before, "the previous build caused model traffic");
        // The previous build's own record: the protective parent, waiting, with nothing queued and no family attached.
        const seen = recordOf(ctx.flow.id);
        assert(seen && seen.status === "needs_input" && !seen.pending && !seen.parallel, `previous build saw ${JSON.stringify(seen && { s: seen.status, d: seen.detail })}`);
        for (const folder of ["parallel", "parallel-v2"]) {
          const files = await readdir(join(home, "role-workflow", folder)).catch(() => []);
          assert(files.length === 0, `${folder} holds a copy of the family`);
        }
        assert(sha(family) === bytes, "the isolated family file changed under the previous build");
        await installed(pluginDir);
        const waiting = await waitFor("recovery wait", async () => (await viewOf(ctx.flow.id))?.parallel?.rollbackRecovery && (await viewOf(ctx.flow.id)), 60000);
        assert(waiting, "the family did not wait for the recovery confirmation");
        const heldRows = rows().length;
        await new Promise(done => setTimeout(done, 8000));
        assert(rows().length === heldRows, "something was sent before the recovery confirmation");
        assert(reviewerRows(ctx.from, "A 보완 B").length === 1, "the reviewer received the held version again before confirmation");
        const confirmed = await rpc("workflow.recover-parallel", { id: ctx.flow.id, action: "confirm" });
        assert(confirmed.ok, `recovery confirmation refused: ${confirmed.detail}`);
        assert(JSON.stringify(JSON.parse(readFileSync(family, "utf8")).children.map(child => child.id).sort()) === JSON.stringify(children), "child IDs changed");
        writeFileSync(gate, "go");
        const done = await waitFor("follow-up delivered to branch A after confirmation", async () => {
          const v = (await viewOf(ctx.flow.id))?.followUp;
          return v?.stage === "delivered" && v;
        }, 240000);
        await waitFor("branch A receives C", async () => executorRows(ctx.from, "A 보완 C").length === 1, 60000);
        assert(reviewerRows(ctx.from, "A 보완 B").length === 1 && reviewerRows(ctx.from, "A 보완 C").length === 1, "reviewer receipts differ from the uninterrupted flow");
        assert(executorRows(ctx.from, "A 보완 B").length === 0, "branch A received the blocked version");
        evidence.manual = { receipts: { reviewer: 2, branchA: 1 }, followUp: { generation: done.generation, round: done.round, stage: done.stage }, userActions: 1 };
      } finally {
        writeFileSync(gate, "go");
        await ctx.page.close();
      }
    }

    for (const variant of ["official", "official-0eb0456"]) if (cases.includes(variant)) {
      const refused = variant === "official-0eb0456";
      // AT6-10b, official automatic-update failure path: the family is created while the candidate is being verified,
      // the review request is in flight when verification fails, and the previous build is restored by the updater.
      const gate = join(root, "fp-release-" + variant);
      let ctx;
      evidence[variant] = await withOfficialUpdate({
        tag: "official-parallel-" + variant,
        ...(refused ? { previous: UNDEPLOYED_BUILD, rollback: "refused" } : {}),
        root, home, pluginDir, paseo, publicConfig, run, env, cli, detached, restart, waitFor, assert, gitPath,
        during: async () => {
          ctx = await launchFamily({ root, work, control, modelLog, rpc, waitFor, runAgent, run, assert, gitPath, browser, tag: variant, gate: { on: "review", file: gate } });
          await waitFor("review request in flight", async () => reviewerRows(ctx.from, "A 보완 B").length === 1, 180000);
          const family = join(home, "role-workflow", "parallel-v3", ctx.flow.id + ".json");
          const record = JSON.parse(readFileSync(family, "utf8"));
          assert(record.parent.parallel.updateReceipt, "the family was not bound to the updater round");
          return { id: ctx.flow.id, family, bytes: sha(family), rows: rows().length, children: record.children.map(child => child.id).sort() };
        },
        whileRolledBack: async ({ held }) => {
          await new Promise(done => setTimeout(done, 9000));
          assert(rows().length === held.rows, "the previous build caused model traffic");
          assert(sha(held.family) === held.bytes, "the isolated family file changed under the previous build");
          // The refused rollback never reloads the plugin, so the previous build's own record cannot be observed here.
          if (refused) return;
          const seen = recordOf(held.id);
          assert(seen && seen.status === "needs_input" && !seen.pending && !seen.parallel, `previous build saw ${JSON.stringify(seen && { s: seen.status, d: seen.detail })}`);
          for (const folder of ["parallel", "parallel-v2"]) {
            const files = await readdir(join(home, "role-workflow", folder)).catch(() => []);
            assert(files.length === 0, `${folder} holds a copy of the family`);
          }
        },
        afterUpgrade: async ({ held }) => {
          const waiting = await waitFor("recovery wait", async () => (await viewOf(held.id))?.parallel?.rollbackRecovery && (await viewOf(held.id)), 60000);
          assert(waiting, "the family did not wait for the recovery confirmation");
          const before = rows().length;
          await new Promise(done => setTimeout(done, 8000));
          assert(rows().length === before, "something was sent before the recovery confirmation");
          assert(reviewerRows(ctx.from, "A 보완 B").length === 1, "the held review was delivered again before the confirmation");
          const confirmed = await rpc("workflow.recover-parallel", { id: held.id, action: "confirm" });
          assert(confirmed.ok, `recovery confirmation refused: ${confirmed.detail}`);
          writeFileSync(gate, "go");
          await waitFor("delivered after confirmation", async () => (await viewOf(held.id))?.followUp?.stage === "delivered", 240000);
          await waitFor("branch A receives C", async () => executorRows(ctx.from, "A 보완 C").length === 1, 60000);
          assert(JSON.stringify(JSON.parse(readFileSync(held.family, "utf8")).children.map(child => child.id).sort()) === JSON.stringify(held.children), "child IDs changed");
          assert(reviewerRows(ctx.from, "A 보완 B").length === 1 && reviewerRows(ctx.from, "A 보완 C").length === 1, "reviewer receipts differ from the uninterrupted flow");
          assert(executorRows(ctx.from, "A 보완 B").length === 0, "branch A received the blocked version");
        },
      });
    }
  } finally {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    await browser.close();
    await rm(checkout, { recursive: true, force: true });
  }
  return evidence;
}
