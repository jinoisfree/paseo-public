import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const previous = "0eb04562fe2de0bd6b9ff8fda7edd737a24b6378";
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const block = payload => `<paseo-workflow>${JSON.stringify({ summary: payload.status, next: "", handoff: "후속 검토 시험", checks: [], ...payload })}</paseo-workflow>`;

/**
 * A planner's later plan reviewed by the stored reviewer in an isolated daemon, counted from what
 * the fake model really received. The three rollback cases swap the plugin to the previous build
 * while one follow-up request is held in flight, then bring the new build back and release it.
 */
export async function followUpReview({ root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath, cases }) {
  const rows = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const stateFile = join(home, "role-workflow", "state.json");
  const main = () => JSON.parse(readFileSync(stateFile, "utf8")).workflows;
  const doc = join(work, "docs", "follow-up-b.md");
  await mkdir(join(work, "docs"), { recursive: true });
  writeFileSync(doc, "후속 계획 지정 문서 본문");

  const checkout = join(root, "previous-build");
  const worktree = await run(gitPath, ["-C", resolve(pluginDir, "../.."), "worktree", "add", "--detach", checkout, previous]);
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

  // The script a planner follows: first plan, record, review of the result, two follow-up versions, record.
  const script = (gate, tag) => ({
    mode: "role", scenario: `follow-up-${tag}`, followUpLog: true, ...(gate ? { followUpGate: gate } : {}),
    plan: [
      block({ status: "plan", next: "docs/changes/follow-up/handoff.md 구현" }),
      block({ status: "note" }),
      block({ status: "plan", next: "B 지시", followUpReview: { documents: [doc], scope: "within" } }),
      block({ status: "plan", next: "C 지시", followUpReview: { documents: [doc], scope: "within" } }),
      block({ status: "note" }),
      block({ status: "input", next: "끝" }),
    ],
    reviewer: [
      block({ status: "result", planReview: { planHash: "__PLAN_HASH__", verdict: "APPROVED", scope: "within", findings: [] } }),
      block({ status: "result", planReview: { planHash: "__PLAN_HASH__", verdict: "BLOCKED", scope: "within", findings: [{ id: "F1", severity: "차단", text: "시험 보완", evidence: "문서 1절" }] } }),
      block({ status: "result", planReview: { planHash: "__PLAN_HASH__", verdict: "APPROVED", scope: "within", findings: [] } }),
    ],
    execute: [block({ status: "result", summary: "구현 완료" }), block({ status: "input", next: "후속 구현 완료" })],
  });

  async function begin(tag, gate) {
    writeFileSync(control, JSON.stringify(script(gate, tag)));
    const from = rows().length;
    // A folder of its own, so no other scenario's executor makes the host add a placement notice.
    const repository = join(root, `follow-up-${tag}`);
    const cloned = await run(gitPath, ["clone", work, repository]);
    assert(cloned.code === 0, `clone failed: ${cloned.stderr}`);
    const planner = await runAgent("연합개발로 진행해줘. 후속 계획 검토를 시험할 계획을 확정해줘.", "codex", repository);
    let flow = await waitFor("held first plan", async () => main().find(w => w.plan?.id === planner && w.heldApproval));
    const { providers } = await rpc("workflow.review-options", { id: flow.id });
    const candidate = providers.find(p => p.provider === "claude"), model = candidate?.models.find(m => !m.reason);
    assert(model, "no eligible reviewer");
    const thinking = model.thinkingOptions?.find(o => o.isDefault)?.id ?? model.thinkingOptions?.[0]?.id ?? "";
    assert((await rpc("workflow.select-plan-review", { id: flow.id, holdId: flow.heldApproval.id, enabled: true, provider: "claude", model: model.id, thinking })).ok, "review choice");
    flow = await waitFor("first review passed", async () => main().find(w => w.id === flow.id && w.planReview?.stage === "passed"), 120000);
    assert((await rpc("workflow.select-executor", { id: flow.id, holdId: flow.heldApproval.id, provider: "claude", model: model.id, thinking })).ok, "executor choice");
    flow = await waitFor("placement or dispatch", async () => main().find(w => w.id === flow.id && (w.placement?.stage === "choice" || w.execute?.workspaceId)), 60000);
    if (flow.placement) await rpc("workflow.select-placement", { id: flow.id, placement: "worktree" });
    flow = await waitFor("executor dispatched", async () => main().find(w => w.id === flow.id && w.execute?.workspaceId), 60000);
    return { flow, planner, from };
  }
  const requests = (from, role, text) => rows().slice(from).filter(row => row.role === role && row.request && (!text || row.request.includes(text)));
  const settled = (id, stage) => async () => main().find(w => w.id === id && w.followUp?.stage === stage);
  const finishAndCount = async ({ flow, from }, label) => {
    const done = await waitFor(`${label}: follow-up delivered`, settled(flow.id, "delivered"), 120000);
    const reviewer = requests(from, "reviewer", "planHash");
    const follow = reviewer.filter(row => row.request.includes("후속 계획을 읽기 전용으로 검증하세요"));
    assert(follow.length === 2, `${label}: reviewer follow-up receipts ${follow.length}`);
    assert(follow[0].request.includes("B 지시") && follow[1].request.includes("C 지시"), `${label}: reviewer versions out of order`);
    assert(follow.every(row => row.request.includes("후속 계획 지정 문서 본문")), `${label}: documents missing from reviewer input`);
    const executor = rows().slice(from).filter(row => row.role === "execute" && row.request);
    assert(requests(from, "execute", "B 지시").length === 0, `${label}: executor received the blocked version`);
    assert(requests(from, "execute", "C 지시").length === 1, `${label}: executor C receipts ${requests(from, "execute", "C 지시").length}`);
    assert(executor.length === 2, `${label}: executor receipts ${executor.length}`);
    assert(done.followUp.round === 2 && done.followUp.step === 4, `${label}: final record ${JSON.stringify(done.followUp)}`);
    return { receipts: { reviewer: follow.length, executor: executor.length }, followUp: { generation: done.followUp.generation, round: done.followUp.round, stage: done.followUp.stage } };
  };

  const evidence = {};
  try {
    if (cases.includes("roundtrip")) {
      const ctx = await begin("roundtrip");
      // From here to the last receipt the test reads files only: no user RPC at all.
      evidence.roundtrip = await finishAndCount(ctx, "round trip");
      const view = (await rpc("workflow.status", {})).workflows.find(w => w.id === ctx.flow.id).followUp;
      assert(view.stage === "delivered" && view.step === 4 && view.steps.length === 5, "status view does not show the five steps");
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
    for (const stage of ["reviewing", "revising", "recording"]) {
      if (!cases.includes(stage)) continue;
      const on = { reviewing: "review", revising: "revise", recording: "record" }[stage];
      const gate = join(root, `follow-up-release-${stage}`);
      const ctx = await begin(stage, { on, file: gate });
      const wanted = { reviewing: "reviewing", revising: "revising", recording: "revising" }[stage];
      const held = await waitFor(`${stage}: generation reached`, async () => {
        const file = join(home, "role-workflow", "follow-up", `${ctx.flow.id}.json`);
        if (!existsSync(file)) return null;
        const record = JSON.parse(readFileSync(file, "utf8"));
        return record.runtime.followUp.stage === wanted && (stage !== "reviewing" || record.runtime.followUp.round === 1) &&
          rows().slice(ctx.from).some(row => row.request?.includes(on === "review" ? "후속 계획을 읽기 전용으로 검증하세요" : "후속 계획 검증 결과를") &&
            (on !== "revise" || row.request.includes('"verdict":"BLOCKED"')) && (on !== "record" || row.request.includes('"verdict":"APPROVED"'))) && file;
      }, 120000);
      const authority = held;
      const bytes = sha(authority), rowsBefore = rows().length;
      const view = main().find(w => w.id === ctx.flow.id);
      assert(view.status === "needs_input" && !view.pending && !view.inbox && !("followUp" in view && view.followUp), `${stage}: main record is not a safe wait`);
      // Previous build: it must see only the safe wait and send nothing, over several ticks.
      await installed(previousPlugin);
      await new Promise(done => setTimeout(done, 9000));
      assert(rows().length === rowsBefore, `${stage}: the previous build caused model traffic`);
      const old = main().find(w => w.id === ctx.flow.id);
      assert(old.status === "needs_input" && !old.pending && !old.followUp, `${stage}: previous build changed the record`);
      assert(sha(authority) === bytes, `${stage}: authority file changed under the previous build`);
      // New build again: the generation resumes; nothing is repeated until the held request is released.
      await installed(pluginDir);
      const resumed = (await rpc("workflow.status", {})).workflows.find(w => w.id === ctx.flow.id);
      assert(resumed.followUp && resumed.followUp.stage === wanted && resumed.followUp.stage !== "stopped", `${stage}: generation not restored ${JSON.stringify(resumed.followUp)}`);
      assert(!/후속 계획 검토가 멈췄습니다/.test(resumed.detail), `${stage}: "cannot resume" wait appeared`);
      await new Promise(done => setTimeout(done, 4000));
      assert(rows().length === rowsBefore, `${stage}: re-upgrade repeated a delivery`);
      writeFileSync(gate, "go");
      evidence[stage] = await finishAndCount(ctx, stage);
      writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    }
  } finally {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    await run(gitPath, ["-C", resolve(pluginDir, "../.."), "worktree", "remove", "--force", checkout]);
  }
  return evidence;
}
