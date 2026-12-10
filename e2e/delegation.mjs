import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, realpath, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parallelBrowser } from "./parallel-browser.mjs";
import { withOfficialUpdate, UNDEPLOYED_BUILD } from "./official-update.mjs";

const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Reads are what a screen does by itself; everything else is a decision someone made. */
const READS = new Set(["workflow.status", "workflow.models", "workflow.review-options", "workflow.repositories", "workflow.progress", "workflow.review-pins"]);
const REQUIREMENTS = ["REQ1", "REQ2", "REQ3"].map(id => ({ id, text: "요구 " + id }));
const CHECKS = [{ id: "diff", command: "git diff --check" }, { id: "files", command: "test -f A.ts && test -f B.ts && test -f C.ts" }];
// The brainstorm case: the planner finished both plans (AC1~AC3, checks C1/C2) and the user chose the parallel one.
const DESIGN_REQUIREMENTS = [["AC1", "목록 명령이 문서 이름을 정렬해 보여 준다"], ["AC2", "이름 바꾸기 명령이 대상이 없으면 오류로 끝난다"], ["AC3", "사용 안내가 두 명령의 예시를 담는다"]].map(([id, text]) => ({ id, text }));
const DESIGN_CHECKS = [{ id: "C1", command: "git diff --check" }, { id: "C2", command: "test -f A.ts && test -f B.ts && test -f C.ts" }];
const designPlansOf = base => ({
  requirements: { goal: "문서 정리 도구에 목록 보기와 이름 바꾸기, 사용 안내를 더한다", scope: ["tools/docs 아래 명령"], exclusions: [], base: "이 저장소의 main 기준",
    requiredBaseCommit: base, acceptance: DESIGN_REQUIREMENTS, checks: DESIGN_CHECKS },
  general: { steps: DESIGN_REQUIREMENTS.map((r, i) => ({ title: "단계 " + (i + 1), targets: ["src/" + "abc"[i]], deliverable: "결과 " + (i + 1), covers: [r.id], checks: ["C1", "C2"] })) },
  parallel: {
    countReason: "세 폴더가 서로 다른 파일을 쓰므로 세 갈래가 맞다",
    branches: DESIGN_REQUIREMENTS.map((r, i) => ({ id: "ABC"[i], title: "갈래 " + "ABC"[i], files: ["src/" + "abc"[i]], dependsOn: [], difficulty: "보통", deliverable: "결과 " + (i + 1), covers: [r.id], checks: ["C1"] })),
    integration: { order: ["A", "B", "C"], checks: ["C1", "C2"] },
  },
});
const unit = (id, extra = {}) => ({ id, title: id, files: [`src/${id.toLowerCase()}`], dependsOn: [], difficulty: "보통", covers: ["REQ" + (1 + "ABC".indexOf(id))], ...extra });

/**
 * A2 and A3 in the isolated daemon: one start press delegates the work, and what happens afterwards (the
 * re-splits, the cancel, the final state) is read from what the fake models received, the temporary Git repository and
 * the saved records, with the screens closed. Calls that are not plain reads are counted from the press on.
 */
export async function delegationDaemon({ root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath, restart, restartPath, paseo, publicConfig, env, detached, cases }) {
  const rows = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const calls = [];
  const audited = (method, input) => { calls.push(method); return rpc(method, input); };
  const git = async (...args) => { const result = await run(gitPath, args); assert(result.code === 0, result.stderr); return result.stdout.trim(); };
  const browser = await parallelBrowser(pluginDir, audited);
  const evidence = {};
  const models = (await rpc("workflow.models", { provider: "claude" })).models.filter(m => m.isSelectable !== false);
  const x = models.find(m => m.isDefault) ?? models[0], y = models.find(m => m.id !== x.id);
  assert(y, "two selectable fixture models are required");

  const begin = async (tag, settings, width) => {
    const repository = join(root, `deleg-${tag}`);
    assert((await run(gitPath, ["clone", work, repository])).code === 0, "clone failed");
    const base = await git("-C", repository, "rev-parse", "HEAD");
    const plan = (branches, extra = {}) => ({
      status: "plan", summary: "병렬 계획 " + tag, next: "갈래별 실행", requiredBaseCommit: base, branches,
      recommendedBranches: branches.length, requirements: settings.requirements ?? REQUIREMENTS, requiredChecks: settings.checks ?? CHECKS, ...extra,
    });
    const v1 = plan(["A", "B", "C"].map(id => ({ ...unit(id), dependsOn: settings.deps?.[id] ?? [], files: settings.dirs === false ? [id + ".ts"] : [`src/${id.toLowerCase()}`] })));
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: "deleg-" + tag, parallelClicks: v1, ...(settings.designed ? { designPlans: designPlansOf(base) } : {}), ...(settings.control?.(plan, base, repository) ?? {}) }));
    const from = rows().length;
    const planner = await runAgent(settings.designed ? "브레인스토밍" : "병렬 위임 시험 " + tag, "claude", repository);
    const page = await browser.page(planner, width);
    // Either the planner's two finished plans are chosen on the card, or the parallel mode is picked and the plan requested.
    await page.getByRole("button", { name: settings.designed ? "병렬개발로 진행 · 3갈래" : "병렬개발", exact: true }).click();
    const view = async () => (await rpc("workflow.status", {})).workflows.find(w => w.planAgentId === planner);
    const flow = await waitFor("held parallel plan " + tag, async () => { const w = await view(); return w?.heldApproval && w; }, 90000);
    const runtime = () => JSON.parse(readFileSync(join(home, "role-workflow", "parallel-v3", flow.id + ".json"), "utf8"));
    return { repository, base, planner, page, flow, view, runtime, from, plan };
  };
  /** The one screen: assignment, verification and the start press; returns once the server has saved the delegation. */
  const delegate = async (ctx, { verify, special = {}, label }) => {
    const { page, flow } = ctx;
    const choose = async (id, row) => {
      const area = page.getByTestId("parallel-branch-" + id);
      await area.getByRole("button", { name: /^(?:✓ )?Claude Code$/ }).click();
      await area.getByRole("button", { name: row.label, exact: true }).click();
    };
    await choose("A", x);
    await page.getByRole("button", { name: "첫 갈래 담당으로 모두 채우기" }).click();
    for (const [id, row] of Object.entries(special)) await choose(id, row);
    const review = page.getByTestId("plan-review-picker");
    if (!verify) await review.getByRole("button", { name: "검증 안 함", exact: true }).click();
    else {
      const { providers } = await rpc("workflow.review-options", { id: flow.id });
      const reviewer = providers.find(p => p.provider === "claude" && !p.reason)?.models.find(m => !m.reason);
      assert(reviewer, "an eligible reviewer is required");
      await review.getByRole("button", { name: "검증 받기", exact: true }).click();
      await review.getByRole("button", { name: "Claude Code", exact: true }).click();
      await review.getByRole("button", { name: reviewer.label, exact: true }).click();
    }
    const start = verify ? "검증 후 자동 시작" : "병렬 구현 시작";
    assert(await page.getByRole("button", { name: start, exact: true }).count() === 1, "expected exactly one start button");
    await page.screenshot({ path: join(root, `delegation-${label}-before.png`), fullPage: true });
    calls.length = 0;
    await page.getByRole("button", { name: start, exact: true }).click();
    // The saved delegation (the family file) is the evidence of the press. What the screen shows next depends on how fast the
    // reviewer answers: the delegation notice, or already the reason why a re-split was not carried over. Either is accepted.
    const saved = await waitFor("the delegation saved with the press", () => ctx.runtime().parent.parallel.delegation, 30000);
    assert(saved?.state === "active" && saved.generation === 1, "the delegation was not saved with the press");
    // The notice or the refusal reason is on screen until the start happens; once branches run, the rows replace the card.
    if (verify) {
      const notice = page.getByText("맡겼습니다. 이 화면을 닫고 자리를 떠도 됩니다.", { exact: true });
      const refusal = page.getByText("다시 나눈 계획은 승인한 범위를 벗어나 자동으로 시작하지 않았습니다.", { exact: true });
      await waitFor("the delegation notice or the refusal reason on screen", async () =>
        await notice.isVisible() || await refusal.isVisible() || !!ctx.runtime().parent.parallel.execution, 30000)
        .catch(async error => { await page.screenshot({ path: join(root, `delegation-${label}-no-notice.png`), fullPage: true }); throw new Error(error.message + " / screen: " + (await page.evaluate(() => document.body.innerText)).slice(0, 800)); });
    }
    await page.screenshot({ path: join(root, `delegation-${label}-saved.png`), fullPage: true });
    return { start, saved };
  };
  const firsts = (from) => rows().slice(from).filter(row => row.kind === "parallel-first");
  const reviews = (from) => rows().slice(from).filter(row => row.kind === "parallel-review" && !row.stale);
  const mutating = () => calls.filter(method => !READS.has(method));
  const waitFile = (message, check, timeout) => waitFor(message, check, timeout);
  const modelOf = (ctx, branch) => ctx.runtime().parent.parallel.approval.selections[branch].model;

  try {
    // A2: one press, then every client closed. Receipts, the real Git HEAD, the checks' own exit logs and the saved
    // final report are read before any screen is opened again.
    for (const [width, verify] of [[390, false], [1280, false], [390, true], [1280, true]]) {
      if (!cases.includes("leave")) break;
      const label = `a2-${width}-${verify ? "review" : "direct"}`;
      const runDir = join(root, label);
      await mkdir(runDir, { recursive: true });
      // What the run must produce is fixed here, before anything starts.
      const expectedFiles = ["A.ts", "B.ts", "C.ts"], expectedChecks = CHECKS.map(c => c.command);
      const ctx = await begin(label, { dirs: false, control: () => ({ parallelGate: join(runDir, "parallel.release"), noRevision: true }) }, width);
      const { saved } = await delegate(ctx, { verify, special: { C: y }, label });
      await ctx.page.close();
      const pressCalls = mutating().length;
      assert(mutating().join() === "workflow.select-parallel", "the start needed more than the one press: " + mutating());
      if (verify) await waitFor("review before any delivery", () => reviews(ctx.from).length === 1, 90000);
      const sent = await waitFor("three branch tabs", () => { const kids = ctx.runtime().children; return kids.length === 3 && kids.every(k => k.pending?.stage === "sent") && kids; }, 120000);
      if (verify) {
        const log = rows().slice(ctx.from);
        assert(log.findIndex(r => r.kind === "parallel-review") < log.findIndex(r => r.kind === "parallel-first"), "a branch received its instruction before the review");
      } else assert(reviews(ctx.from).length === 0, "a review ran although verification was off");
      const parentRun = ctx.runtime().parent.parallel;
      const cfg = JSON.parse(readFileSync(control, "utf8"));
      const prefix = ctx.flow.number + "-" + ctx.flow.id.slice(0, 8);
      const integrated = join(root, ".worktrees", "rw-" + prefix + "-int");
      cfg.fixture = { repository: ctx.repository, root: runDir, branch: parentRun.execution.baseBranch, integrated, checks: CHECKS,
        children: Object.fromEntries(sent.map(child => [child.branchId, child.worktree])) };
      writeFileSync(control, JSON.stringify(cfg));
      writeFileSync(join(runDir, "parallel.start"), "ready");
      writeFileSync(join(runDir, "parallel.release"), "ready");
      const finished = await waitFor("final report saved", () => { const p = ctx.runtime().parent; return p.status === "completed" && p.verification?.length && p; }, 240000);
      // Independent evidence, read with every screen closed.
      const head = await git("-C", integrated, "rev-parse", "HEAD");
      assert(head === readFileSync(join(runDir, "parallel.sha"), "utf8").trim() && finished.pushTargets[0].commit === head, "the reported commit is not the integrated HEAD");
      const tree = (await git("-C", integrated, "ls-tree", "-r", "--name-only", "HEAD")).split("\n");
      for (const file of expectedFiles) assert(tree.includes(file), "expected deliverable missing at HEAD: " + file);
      assert(JSON.stringify(finished.verification.map(v => v.command)) === JSON.stringify(expectedChecks), "the reported checks differ from the required list");
      for (const [index, check] of CHECKS.entries()) {
        const exit = Number(readFileSync(join(runDir, `check-${check.id}.exit`), "utf8").trim());
        assert(exit === 0 && existsSync(join(runDir, `check-${check.id}.log`)), `required check ${check.id} did not end with 0 at HEAD`);
        assert(finished.verification[index].exitCode === exit && finished.verification[index].commit === head, `the saved report differs from the check log of ${check.id}`);
      }
      const receipts = firsts(ctx.from);
      assert(receipts.length === 3 && new Set(receipts.map(r => r.deliveryId)).size === 3 && receipts.every(r => r.version === parentRun.planVersion), "first deliveries were duplicated or carried a wrong version");
      for (const child of sent) assert(child.execute.config.provider === "claude/" + (child.branchId === "C" ? y.id : x.id), "wrong model for " + child.branchId);
      assert(mutating().length === pressCalls, "a client action happened after the press");
      // Reopening a screen only reads.
      const again = await browser.page(ctx.planner, width);
      await again.getByTestId("parallel-branch-A").waitFor().catch(() => {});
      await new Promise(done => setTimeout(done, 1500));
      const shown = await again.evaluate(() => document.body.innerText);
      await again.screenshot({ path: join(root, `delegation-${label}-reopened.png`), fullPage: true });
      if (!verify) await again.screenshot({ path: join(root, `t4-screen-result-${width}.png`), fullPage: true });
      await again.close();
      assert(mutating().length === pressCalls, "reopening the screen caused an action");
      // The reopened screen shows the result and it is the independent evidence read earlier: the final commit, where the
      // result is, and every required check with its own exit code; the one result was announced once.
      assert(shown.includes(head), "the reopened screen does not show the final commit " + head);
      assert(shown.includes(integrated), "the reopened screen does not show where the result is: " + integrated);
      for (const [index, check] of CHECKS.entries()) {
        const code = Number(readFileSync(join(runDir, `check-${check.id}.exit`), "utf8").trim());
        assert(shown.includes(`검사 ${check.id}`) && shown.includes(check.command) && shown.includes(`종료 ${code}`) && finished.verification[index].exitCode === code,
          "the reopened screen does not show check " + check.id + " with its exit code");
      }
      assert(shown.includes("완료: 필수 검사를 모두 통과했습니다."), "the reopened screen does not show a finished task");
      const notices = ctx.runtime().parent.notices ?? [];
      assert(notices.length === 1 && notices[0].kind === "completed" && notices[0].key === "completed:" + head, "the result was not announced exactly once: " + JSON.stringify(notices));
      evidence[label] = { workflow: ctx.flow.id, head, notices: notices.map(n => [n.kind, n.key]), checks: finished.verification.map(v => [v.command, v.exitCode]), files: expectedFiles, receipts: receipts.map(r => r.branch),
        mutatingCalls: mutating(), generation: saved.generation, screenShowsHead: shown.includes(head), screenText: shown.slice(0, 900) };
    }
    // A3 scenarios.
    const resplit = (tag, verdicts, revised, extra = {}) => ({ control: (plan, base) => ({ resplit: { verdicts, revised: revised(plan, base) }, ...extra }) });
    const five = (prefix = "REQ") => plan => { const c = n => [prefix + n]; return [plan([
      { ...unit("A"), files: ["src/a/one"], from: ["A"], covers: c(1) },
      { ...unit("A2"), files: ["src/a/two"], from: ["A"], dependsOn: ["A"], covers: c(1) },
      { ...unit("B"), from: ["B"], covers: c(2) },
      { ...unit("C"), files: ["src/c/one"], from: ["C"], covers: c(3) },
      { ...unit("C2"), files: ["src/c/two"], from: ["C"], covers: c(3) },
    ])]; };
    const two = plan => [plan([
      { id: "AB", title: "AB", files: ["src/a", "src/b"], dependsOn: [], difficulty: "보통", from: ["A", "B"], covers: ["REQ1", "REQ2"] },
      { ...unit("C"), from: ["C"] },
    ])];
    const conflict = plan => [plan([
      { ...unit("A"), from: ["A"] },
      { id: "BC", title: "BC", files: ["src/b", "src/c"], dependsOn: [], difficulty: "보통", from: ["B", "C"], covers: ["REQ2", "REQ3"] },
    ])];
    for (const [name, revised, expected, width] of [["3to5", five(), ["A", "A2", "B", "C", "C2"], 390], ["3to2", two, ["AB", "C"], 1280], ["brainstorm-3to5", five("AC"), ["A", "A2", "B", "C", "C2"], 1280]]) {
      if (!cases.includes(name)) continue;
      const acceptGate = join(root, `accept-${name}`);
      // brainstorm-3to5: the parallel plan comes from the planner's finished plans (acceptance criteria AC1~AC3), not from a plan request.
      const designed = name.startsWith("brainstorm");
      const ctx = await begin(name, { ...resplit(name, ["BLOCKED", "APPROVED"], revised, { acceptGate }), ...(designed ? { designed: true, requirements: DESIGN_REQUIREMENTS, checks: DESIGN_CHECKS } : {}) }, width);
      const first = ctx.runtime().parent.parallel.planVersion;
      if (designed) {
        const adopted = ctx.runtime().parent.parallel.plan;
        assert(JSON.stringify(adopted.requirements.map(r => r.id)) === '["AC1","AC2","AC3"]' && adopted.branches.every((b, i) => b.covers?.join() === "AC" + (i + 1)), "the brainstorm's acceptance criteria did not reach the parallel plan");
      }
      const { saved } = await delegate(ctx, { verify: true, special: { C: y }, label: name });
      await ctx.page.close();
      await waitFor("the revised plan", () => rows().slice(ctx.from).some(row => row.kind === "parallel-revision"), 120000);
      const second = await waitFor("new version carried over", () => { const p = ctx.runtime().parent.parallel; return p.planVersion !== first && p.approval?.planVersion === p.planVersion && p; }, 120000);
      assert(second.plan.branches.map(b => b.id).join() === expected.join(), "the revised plan is not the scripted one");
      // The carried-over approval is saved before the fake reviewer has read the new request, so wait for it.
      await waitFor("the reviewer received the new version", () => reviews(ctx.from).length >= 2, 60000);
      assert(reviews(ctx.from).length === 2 && reviews(ctx.from).map(r => r.planHash).join() === [first, second.planVersion].join(), "the reviewer did not receive both versions once each");
      assert(firsts(ctx.from).length === 0 || reviews(ctx.from).length === 2, "something was sent before the new version was verified");
      const table = ctx.runtime().parent.parallel.delegation.versions;
      assert(table.length === 1 && table[0].outcome === "accepted" && table[0].planVersion === second.planVersion, "the correspondence table is missing");
      if (designed) {
        const kept = ctx.runtime().parent.parallel.delegation;
        assert(kept.requirements.map(r => r.id).join() === "AC1,AC2,AC3" && kept.units.map(u => u.covers.join()).join() === "AC1,AC2,AC3", "the delegation did not keep the acceptance criteria");
        const carried = new Set(second.plan.branches.flatMap(b => b.covers ?? []));
        assert(["AC1", "AC2", "AC3"].every(id => carried.has(id)), "the re-split lost an acceptance criterion");
        assert(table[0].branches.flatMap(b => b.covers).sort().join() === "AC1,AC1,AC2,AC3,AC3", "the correspondence table lost an acceptance criterion");
      }
      const expectedFirst = expected.filter(id => id !== "A2");
      const got = await waitFor("first deliveries of the ready branches", () => firsts(ctx.from).length >= expectedFirst.length && firsts(ctx.from), 120000);
      assert(got.map(row => row.branch).sort().join() === expectedFirst.slice().sort().join(), "unexpected first receipts: " + got.map(r => r.branch));
      assert(got.every(row => row.version === second.planVersion), "a first instruction carried the old version");
      const five5 = name.endsWith("3to5");
      const want = id => five5 ? (id.startsWith("C") ? y.id : x.id) : (id === "C" ? y.id : x.id);
      for (const row of got) assert(second.approval.selections[row.branch].model === want(row.branch), "the assignment of " + row.branch + " was not inherited");
      assert(Object.keys(ctx.runtime().parent.parallel.approval.selections).sort().join() === expected.slice().sort().join(), "stale branches remained in the assignment");
      if (five5) {
        writeFileSync(acceptGate, "accept");
        const all = await waitFor("dependent first receipt", () => firsts(ctx.from).some(row => row.branch === "A2") && firsts(ctx.from), 120000);
        assert(all.length === 5, "dependent sent twice or missing: " + all.map(r => r.branch));
      }
      if (name === "3to2") assert(!firsts(ctx.from).some(row => ["A", "B"].includes(row.branch)), "a branch that no longer exists received a message");
      assert(mutating().join() === "workflow.select-parallel", "more than the one press was needed: " + mutating());
      // Duplicate and old passes arrive after the start; a daemon restart follows. Nothing is delivered twice.
      const reviewerId = ctx.runtime().parent.reviewer.id;
      const counts = firsts(ctx.from).length;
      for (const hash of [first, second.planVersion]) await cli("send", reviewerId, `[stale-pass] planHash: ${hash}`);
      await restart();
      await waitFor("state after restart", async () => (await ctx.view())?.parallel?.execution, 90000);
      await new Promise(done => setTimeout(done, 6000));
      assert(firsts(ctx.from).length === (five5 ? 5 : counts), "a duplicate or old pass delivered again");
      assert(new Set(firsts(ctx.from).map(r => r.deliveryId)).size === firsts(ctx.from).length, "a delivery id repeated");
      evidence[name] = { workflow: ctx.flow.id, versions: [first, second.planVersion], branches: expected, mutating: mutating(), table: table[0].branches, generation: saved.generation };
      writeFileSync(acceptGate, "end");
      await rpc("workflow.control", { id: ctx.flow.id, action: "pause" });
    }
    if (cases.includes("merge-conflict")) {
      const ctx = await begin("merge-conflict", resplit("merge-conflict", ["BLOCKED", "APPROVED"], conflict), 390);
      await delegate(ctx, { verify: true, special: { C: y }, label: "merge-conflict" });
      await waitFor("the revised plan", () => rows().slice(ctx.from).some(row => row.kind === "parallel-revision"), 120000);
      const refused = await waitFor("refused version", () => { const p = ctx.runtime().parent.parallel; return p.delegation.versions.at(-1)?.outcome === "refused" && p; }, 120000);
      assert(!refused.approval && refused.delegation.versions.at(-1).affected.join() === "BC", "the merge of different assignments was not refused");
      await new Promise(done => setTimeout(done, 4000));
      assert(firsts(ctx.from).length === 0 && ctx.runtime().children.length === 0, "something was sent or created for a refused version");
      assert(reviews(ctx.from).length === 1, "the refused version reached the reviewer");
      const page = await browser.page(ctx.planner, 390);
      await page.getByText("다시 나눈 계획은 승인한 범위를 벗어나 자동으로 시작하지 않았습니다.", { exact: true }).waitFor();
      await page.getByText("다시 고를 배정: BC", { exact: true }).waitFor();
      await page.screenshot({ path: join(root, "delegation-merge-conflict-390.png"), fullPage: true });
      await page.close();
      evidence.mergeConflict = { workflow: ctx.flow.id, affected: refused.delegation.versions.at(-1).affected, reasons: refused.delegation.versions.at(-1).reasons };
      await rpc("workflow.control", { id: ctx.flow.id, action: "pause" });
    }
    // A4: failures inside the approved work, with every client closed. What the models received, the files and the saved
    // records are read; nothing is done after the one press except what a failure needs from the outside world.
    const a4 = async (label, { deps, extra = () => ({}), width = 1280, hold = false, publicFixture = null }) => {
      const runDir = join(root, label);
      await mkdir(runDir, { recursive: true });
      const gate = join(runDir, "parallel.release");
      const ctx = await begin(label, { dirs: false, deps, control: () => ({ parallelGate: gate, noRevision: true, ...extra(runDir) }) }, width);
      await delegate(ctx, { verify: false, label });
      await ctx.page.close();
      const baseBranch = await git("-C", ctx.repository, "branch", "--show-current");
      const prefix = ctx.flow.number + "-" + ctx.flow.id.slice(0, 8);
      const cfg = JSON.parse(readFileSync(control, "utf8"));
      cfg.fixture = { repository: ctx.repository, root: runDir, branch: baseBranch, integrated: join(root, ".worktrees", "rw-" + prefix + "-int"), checks: CHECKS,
        children: Object.fromEntries(["A", "B", "C"].map(id => [id, { path: join(root, ".worktrees", `rw-${prefix}-b-${id}`), branch: `role-workflow/${prefix}-b-${id}` }])),
        ...(publicFixture ? { public: publicFixture } : {}) };
      writeFileSync(control, JSON.stringify(cfg));
      if (!hold) writeFileSync(join(runDir, "parallel.start"), "ready");
      const branchRow = id => ctx.runtime().parent.parallel.execution?.branches[id];
      return { ctx, runDir, gate, cfg, branchRow, prefix, baseBranch, integrated: cfg.fixture.integrated };
    };
    const outcomeOf = async ctx => (await ctx.view())?.outcome;
    const claudeLogin = join(root, "claude-config", ".credentials.json");
    if (cases.includes("auth")) {
      writeFileSync(claudeLogin, JSON.stringify({ login: 1 }));
      const loginFile = join(root, "login-ok");
      const t = await a4("a4-auth", { deps: { C: ["B"] }, extra: () => ({ authGate: { branch: "B", file: loginFile } }) });
      const { ctx } = t;
      const rowsOf = kind => rows().slice(ctx.from).filter(row => row.kind === kind);
      writeFileSync(t.gate, "ready");
      await waitFile("A accepted while B waits for a login", () => t.branchRow("A")?.status === "accepted", 150000);
      const kids = () => ctx.runtime().children;
      const b = await waitFile("B paused for a login", () => kids().find(k => k.branchId === "B" && k.status === "paused" && k.transientPause?.auth), 120000);
      assert(b.transientPause.auth.provider === "claude" && /로그인이 필요합니다/.test(b.detail), "B does not say it needs a login: " + b.detail);
      assert(!kids().some(k => k.branchId === "C") && !rowsOf("parallel-first").some(r => r.branch === "C"), "the branch that follows B received something");
      const refused = rowsOf("auth-refused").length;
      assert(refused >= 1, "the login refusal was never served");
      // The reopened screen says who waits for what and shows the one thing to do, reading only; the same at both widths, from the server's own record.
      const record = (await outcomeOf(ctx)).progress;
      const expectedProgress = [`첫 지시 ${record.received}/${record.total}`, `선행 대기 ${record.waiting.join(", ")}`, `로그인 대기 ${record.login.join(", ")}`, `수락 ${record.accepted.length}/${record.total}`];
      assert(record.received === 2 && record.total === 3 && record.waiting.join() === "C" && record.login.join() === "B" && record.accepted.join() === "A", "the server record is not the waiting state: " + JSON.stringify(record));
      let waiting = "";
      for (const width of [390, 1280]) {
        const page = await browser.page(ctx.planner, width);
        await page.getByTestId("parallel-progress").waitFor();
        waiting = await page.evaluate(() => document.body.innerText);
        await page.screenshot({ path: join(root, `t4-screen-progress-${width}.png`), fullPage: true });
        if (width === 390) await page.screenshot({ path: join(root, "delegation-a4-auth-waiting.png"), fullPage: true });
        await page.close();
        for (const text of expectedProgress) assert(waiting.includes(text), `the waiting screen at ${width}px does not show: ${text} in ${waiting.slice(0, 500)}`);
        assert(waiting.includes("claude 로그인이 필요합니다"), "the screen does not name the one action: " + waiting.slice(0, 500));
      }
      await new Promise(done => setTimeout(done, 12000));
      assert(rowsOf("auth-refused").length === refused, "B was sent again while the login was missing");
      // The login at the operating system's window: the stored credentials change. Nobody chats or clicks.
      writeFileSync(claudeLogin, JSON.stringify({ login: 2 }));
      writeFileSync(loginFile, "logged in");
      const finished = await waitFile("task finished after the login", () => { const p = ctx.runtime().parent; return p.status === "completed" && p; }, 240000);
      const cRows = rowsOf("parallel-first").filter(r => r.branch === "C");
      assert(cRows.length === 1, "C received its first instruction " + cRows.length + " times");
      assert(rows().slice(ctx.from).findIndex(r => r.kind === "parallel-first" && r.branch === "C") > rows().slice(ctx.from).findIndex(r => r.kind === "auth-refused"), "C received before B's login was refused");
      assert(mutating().join() === "workflow.select-parallel", "the login needed more than the press: " + mutating());
      assert(["A.ts", "B.ts", "C.ts"].every(file => existsSync(join(t.integrated, file))), "deliverables are missing in the integrated tree");
      evidence.auth = { workflow: ctx.flow.id, refusedRequests: refused, cFirstReceipts: cRows.length, screen: waiting.slice(0, 400), status: finished.status, notices: (finished.notices ?? []).map(n => n.key) };
    }
    if (cases.includes("fix")) {
      const marker = join(root, "transient-marker");
      const t = await a4("a4-fix", { extra: () => ({ repairFixture: { branch: "B", check: "grep -q fixed B.ts" }, transientOnce: { branch: "C", file: marker } }) });
      const { ctx } = t;
      writeFileSync(t.gate, "ready");
      const finished = await waitFile("task finished after the repair and the transient error", () => { const p = ctx.runtime().parent; return p.status === "completed" && p.verification?.length && p; }, 360000);
      const repairs = rows().slice(ctx.from).filter(r => r.kind === "parallel-repair");
      assert(repairs.length === 1 && repairs[0].branch === "B" && /grep -q fixed B\.ts → 종료 1/.test(repairs[0].instruction), "expected exactly one repair round carrying the failing check: " + JSON.stringify(repairs));
      assert(rows().slice(ctx.from).filter(r => r.kind === "transient-refused").length === 1, "the transient error was not injected once");
      assert(await git("-C", t.integrated, "show", "HEAD:B.ts") === "fixed", "the fix is not in the integrated result");
      for (const [index, check] of CHECKS.entries()) assert(Number(readFileSync(join(t.runDir, `check-${check.id}.exit`), "utf8").trim()) === 0 && finished.verification[index].exitCode === 0, "final check " + check.id + " did not end with 0");
      assert(t.branchRow("B").repairs === 1, "the branch did not record its repair round");
      assert(mutating().join() === "workflow.select-parallel", "the repair needed more than the press: " + mutating());
      const outcome = await outcomeOf(ctx);
      assert(outcome?.state === "completed" && outcome.result.commit === finished.pushTargets[0].commit, "the outcome is not the verified result");
      assert((finished.notices ?? []).filter(n => n.kind === "completed").length === 1, "the result was not announced exactly once");
      evidence.fix = { workflow: ctx.flow.id, repairRounds: repairs.length, instruction: repairs[0].instruction.slice(0, 200), head: finished.pushTargets[0].commit, outcome: outcome.state };
    }
    if (cases.includes("limit")) {
      const current = await rpc("workflow.status", {});
      const limit = 3;
      await rpc("workflow.configure", { settings: { ...current.settings, maxCycles: limit }, expectedRevision: current.settingsRevision });
      try {
        const t = await a4("a4-limit", { deps: { C: ["B"] }, extra: () => ({ repairFixture: { branch: "B", check: "grep -q fixed B.ts", always: true } }) });
        const { ctx } = t;
        writeFileSync(t.gate, "ready");
        const settled = await waitFile("branch B left unfinished and the task settled", () => { const p = ctx.runtime().parent; return p.parallel.execution.branches.B.status === "failed" && p.status === "needs_input" && p; }, 300000);
        const repairs = () => rows().slice(ctx.from).filter(r => r.kind === "parallel-repair");
        const stateB = settled.parallel.execution.branches.B;
        assert(repairs().length === limit && stateB.repairs === limit, "expected " + limit + " repair rounds (the recorded round limit), saw " + repairs().length);
        assert(/같은 실패가 지난 시도 뒤에도 반복됩니다/.test(repairs()[1].instruction), "the repeated failure was not investigated differently");
        assert(t.branchRow("A").status === "accepted" && !ctx.runtime().children.some(k => k.branchId === "C"), "the independent work was not finished or the dependent one started");
        const inc = stateB.incomplete;
        assert(inc && inc.attempts === limit && /보완 3회/.test(inc.cause) && /다시 시도/.test(inc.resume) && inc.preserved.some(row => existsSync(row.split(" ")[0])), "the unfinished result lacks cause, attempts, kept paths or the way to continue: " + JSON.stringify(inc));
        const tip = await git("-C", ctx.runtime().children.find(k => k.branchId === "B").worktree.path, "rev-parse", "HEAD");
        assert(inc.preserved.some(row => row.includes(tip)), "the kept commit is not the branch tip");
        const before = rows().length;
        await new Promise(done => setTimeout(done, 12000));
        await restart();
        await waitFile("state after restart", async () => (await ctx.view())?.parallel?.execution, 90000);
        await new Promise(done => setTimeout(done, 12000));
        assert(rows().length === before, "something was sent after the task was settled, over ticks and a restart");
        const outcome = await outcomeOf(ctx);
        assert(outcome.state === "incomplete" && outcome.incomplete.attempts === limit, "the outcome is not unfinished: " + JSON.stringify(outcome.state));
        assert(!(ctx.runtime().parent.notices ?? []).some(n => n.kind === "completed"), "an unfinished task was announced as complete");
        assert(ctx.runtime().parent.status !== "completed" && ctx.runtime().parent.verification?.length === 0, "an unfinished task was marked passed");
        let shown = "";
        for (const width of [390, 1280]) {
          const page = await browser.page(ctx.planner, width);
          await page.getByTestId("parallel-incomplete").waitFor();
          shown = await page.evaluate(() => document.body.innerText);
          await page.screenshot({ path: join(root, `t4-screen-incomplete-${width}.png`), fullPage: true });
          if (width === 390) await page.screenshot({ path: join(root, "delegation-a4-limit.png"), fullPage: true });
          await page.close();
          for (const text of ["미완료: 완료로 표시하지 않았습니다.", "원인:", `시도 ${outcome.incomplete.attempts}회`, "보존:", "재개 조건:", "다시 시도", outcome.incomplete.cause.slice(0, 40), inc.preserved[0]])
            assert(shown.includes(text), `the unfinished screen at ${width}px does not show: ${text}`);
          assert(!shown.includes("완료: 필수 검사를 모두 통과했습니다."), "the unfinished screen shows a finished task");
        }
        assert(mutating().join() === "workflow.select-parallel", "more than the press was needed: " + mutating());
        evidence.limit = { workflow: ctx.flow.id, roundLimit: limit, repairRounds: repairs().length, cause: inc.cause, preserved: inc.preserved, resume: inc.resume, screen: shown.slice(0, 500) };
        await rpc("workflow.control", { id: ctx.flow.id, action: "pause" });
      } finally {
        const latest = await rpc("workflow.status", {});
        await rpc("workflow.configure", { settings: { ...latest.settings, maxCycles: current.settings.maxCycles }, expectedRevision: latest.settingsRevision });
      }
    }
    // T5: a public candidate prepared in a separate repository is approved on the original task's own screen. The public remote is a
    // temporary bare repository whose hook counts every push it receives; what counts is read from it and from the saved records.
    const publicSetup = async tag => {
      const bare = join(root, `public-${tag}.git`), repository = join(root, `public-${tag}`), receipts = join(root, `public-${tag}-receipts.log`);
      const pgit = (cwd, ...args) => git("-C", cwd, "-c", "user.name=Public", "-c", "user.email=public@example.invalid", ...args);
      await git("init", "-q", "--bare", bare);
      await mkdir(join(bare, "hooks"), { recursive: true });
      writeFileSync(join(bare, "hooks", "pre-receive"), `#!/bin/sh\ncat >> '${receipts}'\n`, { mode: 0o755 });
      await git("init", "-q", "-b", "main", repository);
      writeFileSync(join(repository, "README"), "public base\n");
      await pgit(repository, "add", "README");
      await pgit(repository, "commit", "-q", "-m", "public base");
      await pgit(repository, "remote", "add", "public", bare);
      await pgit(repository, "push", "-q", "public", "main");
      for (const folder of [bare, repository]) assert(folder.startsWith(root), "outside the temporary directory: " + folder);
      return { bare, repository, receipts, base: await pgit(repository, "rev-parse", "HEAD"), remote: "public", branch: "main" };
    };
    const received = pub => existsSync(pub.receipts) ? readFileSync(pub.receipts, "utf8").split("\n").filter(Boolean).length : 0;
    const publicRefs = pub => git("--git-dir", pub.bare, "for-each-ref");
    const developmentRefs = ctx => git("-C", work, "for-each-ref");
    const publicRun = async (tag, { plain = false, width = 1280 } = {}) => {
      const pub = await publicSetup(tag);
      const t = await a4(`pub-${tag}`, { width, publicFixture: { ...pub, plain } });
      await waitFile("the three branch conversations exist", () => t.ctx.runtime().children.length === 3, 120000);
      const before = { development: await developmentRefs(), public: await publicRefs(pub), received: received(pub), flows: (await rpc("workflow.status", {})).workflows.map(w => w.id).sort().join() };
      writeFileSync(t.gate, "ready");
      return { pub, t, before };
    };
    const shot = async (ctx, width, name) => {
      const page = await browser.page(ctx.planner, width);
      return { page, name: join(root, `t5-screen-${name}-${width}.png`) };
    };
    if (cases.includes("public-independent")) {
      const { pub, t, before } = await publicRun("ok");
      const { ctx } = t;
      const done = await waitFile("the public candidate judged and the task completed", () => { const p = ctx.runtime().parent; return p.status === "completed" && p.parallel.execution.publicVerdict?.ok && p; }, 300000);
      const verdict = done.parallel.execution.publicVerdict;
      const pubSha = (await git("-C", pub.repository, "rev-parse", "HEAD"));
      const devSha = readFileSync(join(t.runDir, "parallel.sha"), "utf8").trim();
      assert(verdict.public.commit === pubSha && verdict.development.commit === devSha && verdict.public.publicBase === pub.base, "the judged commits are not the real HEADs");
      for (const [index, check] of CHECKS.entries()) {
        assert(Number(readFileSync(join(t.runDir, `check-${check.id}.exit`), "utf8").trim()) === 0 && Number(readFileSync(join(t.runDir, `pcheck-${check.id}.exit`), "utf8").trim()) === 0, "a check of one side did not end with 0: " + check.id);
        assert(verdict.development.checks[index].exitCode === 0 && verdict.public.checks[index].exitCode === 0, "the saved judgement differs from the check exit logs");
      }
      // The original session's screen: the two-sided result card, and the confirmation button (no new task for the public folder).
      const outcome = await outcomeOf(ctx);
      assert(outcome.state === "completed" && outcome.result.commit === devSha && outcome.result.public.commit === pubSha, "the outcome is not the two-sided result");
      for (const width of [390, 1280]) {
        const { page, name } = await shot(ctx, width, "public-result");
        await page.getByTestId("parallel-result-public").waitFor();
        await page.getByRole("button", { name: "푸시 대상 확인", exact: true }).waitFor();
        const shown = await page.evaluate(() => document.body.innerText);
        for (const want of [`개발 쪽 최종 커밋 ${devSha}`, `공개 쪽 후보 커밋 ${pubSha}`, `공개 기준 커밋 ${pub.base}`, `공개 쪽 원격 ${pub.remote}/${pub.branch}`, "개발 쪽 검사", "공개 쪽 검사"]) assert(shown.includes(want), `${width}px: the result card lacks "${want}"`);
        await page.screenshot({ path: name, fullPage: true });
        await page.close();
      }
      // Confirm the target: nothing is written, and the screen shows the exact public target.
      const press = await shot(ctx, 390, "public-confirm");
      await press.page.getByRole("button", { name: "푸시 대상 확인", exact: true }).click();
      await press.page.getByRole("button", { name: "이 대상으로 푸시 승인·실행", exact: true }).waitFor();
      await press.page.close();
      assert(received(pub) === before.received && await publicRefs(pub) === before.public, "confirming wrote to the public remote");
      const prepared = ctx.runtime().parent.managedPush ?? (await ctx.view()).managedPush;
      const target = prepared.targets[0];
      assert(target.remoteUrl === join(await realpath(root), `public-ok.git`), "the pinned destination is not the temporary public remote: " + target.remoteUrl);
      for (const width of [390, 1280]) {
        const { page, name } = await shot(ctx, width, "public-confirm");
        await page.getByRole("button", { name: "이 대상으로 푸시 승인·실행", exact: true }).waitFor();
        const shown = await page.evaluate(() => document.body.innerText);
        for (const want of [`저장소: ${target.repository}`, `원격: ${target.remote} · ${target.remoteUrl}`, `브랜치: ${target.branch}`, `공개 커밋: ${target.commit}`, `대응 개발 커밋: ${devSha}`, `공개 기준 커밋: ${pub.base}`, "종료 코드·로그는 계획 담당이 보고한 값입니다"])
          assert(shown.includes(want), `${width}px: the confirmation lacks "${want}"`);
        await page.screenshot({ path: name, fullPage: true });
        await page.close();
      }
      // Approve and run, once.
      const approve = await shot(ctx, 1280, "public-run");
      await approve.page.getByRole("button", { name: "이 대상으로 푸시 승인·실행", exact: true }).click();
      await waitFile("the public remote at the candidate", async () => (await git("--git-dir", pub.bare, "rev-parse", "refs/heads/main")) === pubSha, 120000);
      await waitFile("the push recorded as reflected", async () => (await ctx.view())?.managedPush?.state === "pushed", 120000);
      await approve.page.close();
      assert(received(pub) === before.received + 1, "the public remote received " + (received(pub) - before.received) + " pushes");
      assert(await developmentRefs() === before.development, "a development ref changed");
      const sent = (await git("--git-dir", pub.bare, "rev-list", "refs/heads/main", "^" + pub.base)).split("\n").filter(Boolean);
      for (const sha of sent) {
        const known = await run(gitPath, ["-C", ctx.repository, "cat-file", "-e", sha + "^{commit}"]);
        assert(known.code !== 0, "a commit of the public push exists in the development repository: " + sha);
      }
      const ids = (await rpc("workflow.status", {})).workflows.map(w => w.id).sort().join();
      assert(ids === before.flows, "a workflow was created for the public folder");
      // The development side is kept, however often the engine looks again.
      await new Promise(done => setTimeout(done, 15000));
      for (const folder of [t.integrated, ...["A", "B", "C"].map(id => t.cfg.fixture.children[id].path)]) assert(existsSync(folder), "a development worktree was removed: " + folder);
      assert(!ctx.runtime().parent.parallel.execution.cleaned, "the development side was cleaned up");
      for (const width of [390, 1280]) {
        const { page, name } = await shot(ctx, width, "public-pushed");
        await page.getByText("[PUSH] 원격 반영 확인", { exact: false }).first().waitFor();
        const shown = await page.evaluate(() => document.body.innerText);
        assert(shown.includes("공개 대상 푸시 뒤 개발 worktree는 보존됩니다"), `${width}px: the preserved-worktree notice is missing`);
        await page.screenshot({ path: name, fullPage: true });
        await page.close();
      }
      evidence.publicIndependent = { workflow: ctx.flow.id, publicCommit: pubSha, developmentCommit: devSha, publicBase: pub.base, receipts: received(pub) - before.received, remoteUrl: target.remoteUrl, state: ctx.runtime().parent.managedPush?.state };
    }
    if (cases.includes("public-refused")) {
      // AT7-03 (i), the shape of HEJO #110: the public candidate reported as a plain target of another repository.
      const { pub, t, before } = await publicRun("plain", { plain: true });
      const { ctx } = t;
      const block = await waitFile("a reason recorded for the missing approval", () => ctx.runtime().parent.parallel.execution?.pushBlock && ctx.runtime().parent.parallel.execution.pushBlock, 300000);
      assert(/publicIntegration/.test(block.reason) && /publicIntegration/.test(block.fix), "the reason and way out do not name publicIntegration: " + JSON.stringify(block));
      assert(!ctx.runtime().parent.parallel.execution.approvedTarget, "an approval mark exists");
      for (const width of [390, 1280]) {
        const { page, name } = await shot(ctx, width, "public-refused");
        await page.getByTestId(`push-block-${ctx.flow.id}`).waitFor();
        const shown = await page.evaluate(() => document.body.innerText);
        assert(shown.includes(`사유: ${block.reason}`) && shown.includes(`해결 방법: ${block.fix}`), `${width}px: the reason or the way out is not shown`);
        assert(await page.getByRole("button", { name: "푸시 대상 확인", exact: true }).count() === 0 && await page.getByRole("button", { name: "이 대상으로 푸시 승인·실행", exact: true }).count() === 0, `${width}px: an approval button is shown`);
        await page.screenshot({ path: name, fullPage: true });
        await page.close();
      }
      // Calling the RPCs directly gets nowhere either.
      const failed = async work => { try { await work(); return false; } catch { return true; } };
      assert(await failed(() => rpc("workflow.push-prepare", { id: ctx.flow.id })), "prepare was accepted");
      assert(await failed(() => rpc("workflow.push-execute", { id: ctx.flow.id, requestId: randomUUID(), approved: true })), "execute was accepted");
      assert(received(pub) === before.received && await publicRefs(pub) === before.public && await developmentRefs() === before.development, "something was written");
      evidence.publicRefused = { workflow: ctx.flow.id, reason: block.reason, fix: block.fix, receipts: received(pub) - before.received };
    }
    if (cases.includes("public-duplicate")) {
      // AT7-05: a repeated and a concurrent execution, and one after a restart, write exactly once.
      const { pub, t, before } = await publicRun("dup");
      const { ctx } = t;
      await waitFile("the task completed with a public judgement", () => { const p = ctx.runtime().parent; return p.status === "completed" && p.parallel.execution.publicVerdict?.ok && p; }, 300000);
      const prepared = await rpc("workflow.push-prepare", { id: ctx.flow.id });
      assert(prepared.state === "prepared" && received(pub) === before.received, "the confirmation wrote");
      const both = await Promise.allSettled([rpc("workflow.push-execute", { id: ctx.flow.id, requestId: prepared.id, approved: true }), rpc("workflow.push-execute", { id: ctx.flow.id, requestId: prepared.id, approved: true })]);
      assert(both.some(row => row.status === "fulfilled"), "no execution succeeded: " + JSON.stringify(both));
      await waitFile("the push settled", async () => (await rpc("workflow.push-recheck", { id: ctx.flow.id, requestId: prepared.id })).state === "pushed", 120000);
      assert(received(pub) === before.received + 1, "two calls wrote " + (received(pub) - before.received) + " times");
      await restart();
      await waitFile("state after restart", async () => (await ctx.view())?.managedPush, 90000);
      await rpc("workflow.push-execute", { id: ctx.flow.id, requestId: prepared.id, approved: true }).catch(() => undefined);
      const again = await rpc("workflow.push-recheck", { id: ctx.flow.id, requestId: prepared.id });
      assert(again.state === "pushed" && received(pub) === before.received + 1, "a call after the restart wrote: " + (received(pub) - before.received));
      assert(await developmentRefs() === before.development, "a development ref changed");
      evidence.publicDuplicate = { workflow: ctx.flow.id, receipts: received(pub) - before.received, state: again.state };
    }
    // A5: a delegated task whose new plan version is under verification (and was re-split) when the build goes back to the previous one
    // and returns. Receipts are what the fake models received, files are the saved family, refs are the local stand-ins for the remote.
    // A request is logged twice: its arrival as an event, and the generic row when it has been answered (so a held reviewer answer
    // adds a row when it is released). Traffic is every arrival: events and every conversation except the reviewer's answered rows.
    const traffic = () => rows().filter(row => row.role !== "reviewer").length;
    const remoteRefs = async () => `${await git("-C", work, "for-each-ref")}\n${await git("--git-dir", join(root, "remote.git"), "for-each-ref")}`;
    /** The saved family has settled: the daemon may still record the delivery receipt of the last request after the model saw it. */
    const settled = async family => {
      let stable = sha(family);
      for (let quiet = 0; quiet < 4;) { await new Promise(done => setTimeout(done, 1500)); const now = sha(family); if (now === stable) quiet++; else { stable = now; quiet = 0; } }
    };
    const heldOf = async (ctx, extra) => {
      const family = join(home, "role-workflow", "parallel-v3", ctx.flow.id + ".json");
      await settled(family);
      return { ctx, family, bytes: sha(family), kept: JSON.stringify(ctx.runtime().children.map(c => [c.branchId, c.id, c.execute.id, c.execute.config.provider, c.worktree?.path ?? null]).sort()), rows: traffic(), refs: await remoteRefs(), delegation: JSON.stringify(ctx.runtime().parent.parallel.delegation), mutatingBefore: mutating().join(), ...extra };
    };
    const heldResplit = async tag => {
      const gate = join(root, `rb-gate-${tag}`);
      const ctx = await begin(`rb-${tag}`, resplit(tag, ["BLOCKED", "APPROVED"], five(), { reviewGates: [null, gate] }), 390);
      const first = ctx.runtime().parent.parallel.planVersion;
      await delegate(ctx, { verify: true, special: { C: y }, label: `rb-${tag}` });
      await ctx.page.close();
      await waitFile("the re-split version is with the reviewer", () => reviews(ctx.from).length === 2, 240000);
      const second = ctx.runtime().parent.parallel.planVersion;
      assert(second !== first && ctx.runtime().parent.parallel.approval?.planVersion === second && ctx.runtime().children.length === 0, "the held state is not a re-split under verification");
      return heldOf(ctx, { gate, first, second, release: () => writeFileSync(gate, "go"),
        expect: { firsts: ["A", "A2", "B", "C", "C2"], reviews: 2, state: "active" } });
    };
    /** The first version is with the reviewer and the answer is held; with cancel the user has already pressed the cancel button. */
    const heldVerifying = async (tag, cancel) => {
      const gate = join(root, `rb-gate-${tag}`);
      const ctx = await begin(`rb-${tag}`, { control: () => ({ resplit: { verdicts: ["APPROVED"], revised: [] }, reviewGates: [gate] }) }, 390);
      await delegate(ctx, { verify: true, special: { C: y }, label: `rb-${tag}` });
      await waitFile("the first version is with the reviewer", () => reviews(ctx.from).length === 1, 120000);
      // The version that was approved and sent to the reviewer, read after the press (the held plan may be renewed before it).
      const first = ctx.runtime().parent.parallel.approval.planVersion;
      if (cancel) {
        await ctx.page.getByRole("button", { name: "시작 취소", exact: true }).click();
        await waitFor("delegation expired", () => ctx.runtime().parent.parallel.delegation?.state === "expired", 60000);
      }
      await ctx.page.close();
      assert(firsts(ctx.from).length === 0 && ctx.runtime().children.length === 0, "a branch was reached before the verification answer");
      return heldOf(ctx, { gate, first, second: first, release: () => writeFileSync(gate, "go"),
        expect: cancel ? { firsts: [], reviews: 1, state: "expired" } : { firsts: ["A", "B", "C"], reviews: 1, state: "active" } });
    };
    /** Two of three branches have their first instruction and the third waits for the second; the executors are held at the start gate. */
    const heldPartial = async tag => {
      const t = await a4(`rb-${tag}`, { deps: { C: ["B"] }, hold: true, width: 390 });
      const { ctx } = t;
      await waitFile("A and B received their first instruction", () => firsts(ctx.from).length >= 2 && firsts(ctx.from), 120000);
      assert(firsts(ctx.from).map(r => r.branch).sort().join() === "A,B", "unexpected first receipts: " + firsts(ctx.from).map(r => r.branch));
      const approved = ctx.runtime().parent.parallel.approval?.planVersion ?? ctx.runtime().parent.parallel.planVersion;
      return heldOf(ctx, { gate: t.gate, first: approved, second: approved, t,
        release: () => undefined, expect: { partial: true, state: "active" } });
    };
    /** After the return: the recovery wait holds, nothing is sent before the confirmation, then what was not yet processed goes out once. */
    const resumeAfterReturn = async held => {
      const { ctx, expect } = held;
      const view = async () => (await ctx.view());
      const waiting = await waitFile("recovery wait", async () => (await view())?.parallel?.rollbackRecovery && (await view()), 90000);
      assert(JSON.stringify(ctx.runtime().parent.parallel.delegation) === held.delegation && waiting.parallel.delegation.state === expect.state, "the saved delegation changed");
      const quiet = traffic();
      await new Promise(done => setTimeout(done, 9000));
      assert(traffic() === quiet && firsts(ctx.from).length === (expect.partial ? 2 : 0), "something was sent before the recovery confirmation");
      const confirmed = await audited("workflow.recover-parallel", { id: ctx.flow.id, action: "confirm" });
      assert(confirmed.ok, "recovery confirmation refused: " + confirmed.detail);
      held.release();
      let expectedFirst, result = {};
      if (expect.partial) {
        // The executors go on from their held requests: B finishes, C follows B exactly once, everything is integrated.
        const { t } = held;
        writeFileSync(join(t.runDir, "parallel.start"), "ready");
        writeFileSync(t.gate, "ready");
        const done = await waitFile("task finished after the return", () => { const p = ctx.runtime().parent; return p.status === "completed" && p; }, 300000);
        expectedFirst = ["A", "B", "C"];
        assert((done.notices ?? []).filter(n => n.kind === "completed").length === 1, "the result was not announced exactly once");
        result = { completed: done.status };
      } else if (expect.firsts.length) {
        // A2 follows A: it starts once, after A is accepted (the fake planner accepts A as soon as A reports).
        expectedFirst = expect.firsts;
        await waitFile("each branch receives its first instruction once its turn comes", () => firsts(ctx.from).length >= expectedFirst.length && firsts(ctx.from), 240000);
      } else {
        // A cancelled task stays inactive: the late verification answer starts nothing.
        expectedFirst = [];
        await new Promise(done => setTimeout(done, 12000));
      }
      await new Promise(done => setTimeout(done, 8000));
      const all = firsts(ctx.from);
      assert(all.map(r => r.branch).sort().join() === [...expectedFirst].sort().join() && new Set(all.map(r => r.deliveryId)).size === all.length, "unprocessed work was not delivered exactly once: " + all.map(r => r.branch));
      assert(all.every(r => r.version === held.second), "a first instruction carried a version that was not the latest pass");
      assert(reviews(ctx.from).length === (expect.reviews ?? 0), "the reviewer received a request again: " + reviews(ctx.from).length);
      const family = JSON.parse(readFileSync(held.family, "utf8"));
      assert(family.children.map(c => c.branchId).sort().join() === [...expectedFirst].sort().join(), "unexpected children: " + family.children.map(c => c.branchId));
      const keptNow = JSON.stringify(family.children.map(c => [c.branchId, c.id, c.execute.id, c.execute.config.provider, c.worktree?.path ?? null]).sort());
      for (const row of JSON.parse(held.kept)) assert(JSON.parse(keptNow).some(now => JSON.stringify(now) === JSON.stringify(row)), "a child's id, conversation, model assignment or worktree changed across the round trip: " + row[0]);
      assert(family.parent.parallel.delegation.state === (expect.partial ? family.parent.parallel.delegation.state : expect.state), "the delegation state changed");
      assert(await remoteRefs() === held.refs, "a remote ref moved before any push approval");
      if (!expect.partial) assert(!(family.parent.notices ?? []).some(n => n.kind === "completed"), "a result was announced although nothing finished");
      assert(mutating().join() === held.mutatingBefore + ",workflow.recover-parallel", "more than the press, the cancel and the recovery confirmation: " + mutating());
      return { children: family.children.map(c => c.branchId), firstReceipts: all.length, models: Object.fromEntries(family.children.map(c => [c.branchId, c.execute.config.provider])), ...result };
    };
    /** New build → previous build (the one before the family existed, 0eb0456) → new build, on a state that is already held. */
    const manualSwitch = async held => {
      const { ctx } = held;
      const checkout = join(root, "previous-build-delegation");
      await mkdir(checkout, { recursive: true });
      const extracted = await run("/bin/sh", ["-c", 'set -e; "$0" -C "$1" archive "$3" | tar -x -C "$2"', gitPath, resolve(pluginDir, "../.."), checkout, UNDEPLOYED_BUILD]);
      assert(extracted.code === 0, "cannot extract the previous build: " + extracted.stderr);
      await symlink(resolve(pluginDir, "../../node_modules"), join(checkout, "node_modules"));
      const installed = async dir => {
        assert((await cli("plugin", "remove", "role-workflow")).code === 0, "plugin remove failed");
        const result = await cli("plugin", "install", dir);
        assert(result.code === 0, result.stderr || result.stdout);
        await waitFile("plugin running", async () => /role-workflow\s+running/.test((await cli("plugin", "ls")).stdout), 60000);
        await waitFile("plugin answers", async () => !!(await rpc("workflow.status", {})), 60000);
      };
      try {
        const backup = join(root, "rb-offline-backup-" + ctx.flow.id.slice(0, 8));
        await mkdir(join(backup, "parallel-v3"), { recursive: true });
        writeFileSync(join(backup, "parallel-v3", ctx.flow.id + ".json"), readFileSync(held.family));
        await mkdir(join(home, "airport"), { recursive: true });
        writeFileSync(join(home, "airport", "install.json"), JSON.stringify({ parallelOfflineRollback: { directory: backup, families: { [ctx.flow.id]: held.bytes } } }));
        await installed(join(checkout, "plugin/role-workflow"));
        // The late verification answer reaches a build that does not know the family: it must change nothing.
        held.release();
        await new Promise(done => setTimeout(done, 12000));
        assert(traffic() === held.rows, "the previous build caused model traffic");
        const seen = JSON.parse(readFileSync(join(home, "role-workflow", "state.json"), "utf8")).workflows.find(w => w.id === ctx.flow.id);
        assert(seen && seen.status === "needs_input" && !seen.pending && !seen.parallel, "the previous build did not see only the protective parent");
        for (const folder of ["parallel", "parallel-v2"]) assert((await readdir(join(home, "role-workflow", folder)).catch(() => [])).length === 0, `${folder} holds a copy of the family`);
        assert(sha(held.family) === held.bytes && await remoteRefs() === held.refs, "the family or a remote ref changed under the previous build");
        await installed(pluginDir);
        return await resumeAfterReturn(held);
      } finally {
        held.release();
        await rm(checkout, { recursive: true, force: true });
        // Leave nothing running that could answer a later scripted scenario.
        await rpc("workflow.control", { id: ctx.flow.id, action: "pause" }).catch(() => undefined);
      }
    };
    if (cases.includes("rollback-manual")) {
      // A5, manual switch to the build before the family existed (0eb0456): new build, previous build, new build.
      const held = await heldResplit("manual");
      evidence.rollbackManual = { previous: UNDEPLOYED_BUILD, workflow: held.ctx.flow.id, state: "re-split under verification", ...(await manualSwitch(held)) };
    }
    for (const [name, state, make] of [["rollback-verifying", "verification in progress", () => heldVerifying("verifying", false)],
      ["rollback-canceled", "after cancel", () => heldVerifying("canceled", true)], ["rollback-partial", "some children received", () => heldPartial("partial")]]) {
      if (!cases.includes(name)) continue;
      const held = await make();
      evidence[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = { previous: UNDEPLOYED_BUILD, workflow: held.ctx.flow.id, state, ...(await manualSwitch(held)) };
    }
    if (cases.includes("rollback-official")) {
      // A5, the official updater's failure path (restores 6c9f15a): the family exists while the candidate is being verified.
      let held;
      evidence.rollbackOfficial = await withOfficialUpdate({
        tag: "delegation-official", root, home, pluginDir, paseo, publicConfig, run, env, cli, detached, restart: restartPath, waitFor, assert, gitPath,
        during: async () => {
          held = await heldResplit("official");
          assert(held.ctx.runtime().parent.parallel.updateReceipt, "the family was not bound to the updater round");
          return { id: held.ctx.flow.id };
        },
        whileRolledBack: async () => {
          writeFileSync(held.gate, "go");
          await new Promise(done => setTimeout(done, 12000));
          assert(traffic() === held.rows, "the previous build caused model traffic");
          assert(sha(held.family) === held.bytes && await remoteRefs() === held.refs, "the family or a remote ref changed under the previous build");
          const seen = JSON.parse(readFileSync(join(home, "role-workflow", "state.json"), "utf8")).workflows.find(w => w.id === held.ctx.flow.id);
          assert(seen && seen.status === "needs_input" && !seen.pending && !seen.parallel, "the previous build did not see only the protective parent");
        },
        afterUpgrade: async () => { held.resumed = await resumeAfterReturn(held); },
      });
      evidence.rollbackOfficial = { ...evidence.rollbackOfficial, workflow: held.ctx.flow.id, state: "re-split under verification", ...held.resumed };
    }
    if (cases.includes("cancel")) {
      const gateFile = join(root, "review-gate-cancel");
      const ctx = await begin("cancel", { control: () => ({ resplit: { verdicts: ["APPROVED"], revised: [] }, reviewGates: [gateFile] }) }, 390);
      const first = ctx.runtime().parent.parallel.planVersion;
      await delegate(ctx, { verify: true, label: "cancel" });
      await waitFor("review request in flight", () => reviews(ctx.from).length === 1, 90000);
      await ctx.page.getByRole("button", { name: "시작 취소", exact: true }).click();
      await waitFor("delegation expired", () => ctx.runtime().parent.parallel.delegation?.state === "expired", 60000);
      const reviewerId = ctx.runtime().parent.reviewer.id;
      const before = rows().length;
      writeFileSync(gateFile, "go");
      await cli("send", reviewerId, `[stale-pass] planHash: ${first}`);
      await cli("send", reviewerId, `[stale-pass] planHash: ${first}`);
      await restart();
      await waitFor("state after restart", async () => (await ctx.view())?.parallel?.delegation, 90000);
      await new Promise(done => setTimeout(done, 8000));
      const later = rows().slice(before);
      assert(!later.some(row => row.kind === "parallel-first" || row.kind === "parallel-recording"), "something was sent after the cancel");
      const p = ctx.runtime().parent.parallel;
      assert(!p.approval && !p.execution && p.delegation.state === "expired" && ctx.runtime().children.length === 0, "the reservation came back or a child exists");
      evidence.cancel = { workflow: ctx.flow.id, afterCancelRows: later.map(r => r.kind ?? r.role), delegation: p.delegation.state };
      await ctx.page.close();
      await rpc("workflow.control", { id: ctx.flow.id, action: "pause" });
    }
  } finally {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    await browser.close();
  }
  return evidence;
}
