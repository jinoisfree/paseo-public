import { createHash } from "node:crypto";
import { build } from "esbuild";
import { withOfficialUpdate } from "./official-update.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const previous = "0eb04562fe2de0bd6b9ff8fda7edd737a24b6378";
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const block = payload => `<paseo-workflow>${JSON.stringify({ summary: payload.status, next: "", handoff: "후속 검토 시험", checks: [], ...payload })}</paseo-workflow>`;

/**
 * A planner's later plan reviewed by the stored reviewer in an isolated daemon, counted from what
 * the fake model really received. The three rollback cases swap the plugin to the previous build
 * while one follow-up request is held in flight, then bring the new build back and release it.
 */
export async function followUpReview({ root, home, work, control, modelLog, pluginDir, run, cli, rpc, waitFor, runAgent, assert, gitPath, cases, restart, timeline, send, paseo, publicConfig, env, detached }) {
  const rows = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const stateFile = join(home, "role-workflow", "state.json");
  const main = () => JSON.parse(readFileSync(stateFile, "utf8")).workflows;
  function storedWorkflow(id, { requireProtection = false } = {}) {
    const row = main().find(w => w.id === id);
    if (!requireProtection && !row?.detail?.includes("[result-delivery:")) return row;
    const marker = row?.detail?.match(/\[result-delivery:v1:([1-9][0-9]*):([0-9a-f]{64})\]$/);
    assert(marker, `missing result delivery marker for ${id}`);
    assert(row.status === "needs_input" && row.pending == null && row.execute == null, `unsafe result delivery row for ${id}`);
    const bytes = readFileSync(join(home, "role-workflow", "result-delivery", id, `${marker[1]}.json`));
    assert(createHash("sha256").update(bytes).digest("hex") === marker[2], `result delivery hash mismatch for ${id}`);
    return JSON.parse(bytes).workflow;
  }
  const doc = join(work, "docs", "follow-up-b.md");
  await mkdir(join(work, "docs"), { recursive: true });
  writeFileSync(doc, "후속 계획 지정 문서 본문");

  const checkout = join(root, "previous-build");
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

  // The script a planner follows: first plan, record, review of the result, two follow-up versions, record.
  const submission = (next, scope = "within", documents = [doc]) => block({ status: "plan", next, followUpReview: { documents, scope } });
  const verdictBlock = (verdict, scope = "within") => block({ status: "result", planReview: { planHash: "__PLAN_HASH__", verdict, scope,
    findings: verdict === "BLOCKED" ? [{ id: "F1", severity: "차단", text: "시험 보완", evidence: "문서 1절" }] : [] } });
  const standard = {
    plan: [
      block({ status: "plan", next: "docs/changes/follow-up/handoff.md 구현" }),
      block({ status: "note" }),
      submission("B 지시"),
      submission("C 지시"),
      block({ status: "note" }),
      block({ status: "input", next: "끝" }),
    ],
    reviewer: [verdictBlock("APPROVED"), verdictBlock("BLOCKED"), verdictBlock("APPROVED")],
    execute: [block({ status: "result", summary: "구현 완료" }), block({ status: "input" })],
  };
  const script = (gate, tag, lists = standard) => ({
    mode: "role", scenario: `follow-up-${tag}`, followUpLog: true, ...(gate ? { followUpGate: gate } : {}), ...lists,
  });

  async function begin(tag, gate, lists, { review = true, held = false } = {}) {
    writeFileSync(control, JSON.stringify(script(gate, tag, lists)));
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
    if (review) {
      assert((await rpc("workflow.select-plan-review", { id: flow.id, holdId: flow.heldApproval.id, enabled: true, provider: "claude", model: model.id, thinking })).ok, "review choice");
      flow = await waitFor("first review passed", async () => main().find(w => w.id === flow.id && w.planReview?.stage === "passed"), 120000);
    } else assert((await rpc("workflow.select-plan-review", { id: flow.id, holdId: flow.heldApproval.id, enabled: false })).ok, "review declined");
    assert((await rpc("workflow.select-executor", { id: flow.id, holdId: flow.heldApproval.id, provider: "claude", model: model.id, thinking })).ok, "executor choice");
    // A held executor keeps its result delivery protected, so state.json shows only the earlier build's safe wait; read the view.
    if (held) {
      const id = flow.id;
      await waitFor("executor dispatched (view)", async () => (await rpc("workflow.status", {})).workflows.find(w => w.id === id)?.executeAgentId, 60000);
      return { flow, planner, from };
    }
    flow = await waitFor("placement or dispatch", () => {
      const w = storedWorkflow(flow.id);
      return (w?.placement?.stage === "choice" || w?.execute?.workspaceId) && w;
    }, 60000);
    if (flow.placement) await rpc("workflow.select-placement", { id: flow.id, placement: "worktree" });
    flow = await waitFor("executor dispatched", () => {
      const w = storedWorkflow(flow.id);
      return w?.execute?.workspaceId && w;
    }, 60000);
    return { flow, planner, from };
  }
  const requests = (from, role, text) => rows().slice(from).filter(row => row.role === role && row.request && (!text || row.request.includes(text)));
  const settled = (id, stage) => async () => main().find(w => w.id === id && w.followUp?.stage === stage);
  const finishAndCount = async ({ flow, from }, label) => {
    const done = await waitFor(`${label}: follow-up delivered`, settled(flow.id, "delivered"), 120000);
    await waitFor(`${label}: executor receives C`, () => requests(from, "execute", "C 지시").length > 0, 60000);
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

    // ---- Cases that the engine-level tests also cover, repeated here against the real daemon and the fake models' receipts.
    const status = async id => (await rpc("workflow.status", {})).workflows.find(w => w.id === id);
    const view = async id => (await status(id))?.followUp ?? null;
    const newDoc = async (tag, text) => {
      const file = join(work, "docs", `follow-up-${tag}.md`);
      writeFileSync(file, text);
      return file;
    };
    const sentToReviewer = (from, text) => requests(from, "reviewer", "후속 계획을 읽기 전용으로 검증하세요").filter(row => !text || row.request.includes(text));
    const sentToExecutor = (from, text) => rows().slice(from).filter(row => row.role === "execute" && row.request && (!text || row.request.includes(text)));
    const copiesIn = request => [...request.matchAll(/^고정 사본: (.+)$/gm)].map(match => match[1]);
    const act = (id, action) => rpc("workflow.follow-up-action", { id, action });
    const quietFor = async (ms, from, label) => {
      const before = rows().length;
      await new Promise(done => setTimeout(done, ms));
      assert(rows().length === before, `${label}: model traffic during a quiet period`);
    };

    if (cases.includes("review-attempt")) {
      const instruction = "검토 전송 시도 식별 시험 지시";
      const plannerHold = { text: "후속 검토 저장 경계 시험 대기", file: join(root, "release-planner-checkpoint"), reply: block({ status: "note" }) };
      const firstGate = join(root, "release-first-review-attempt");
      const retryGate = join(root, "release-second-review-attempt");
      const ctx = await begin("review-attempt", null, { ...standard,
        followUpAttempt: { marker: instruction, firstGate, retryGate, plannerHold },
        plan: [standard.plan[0], standard.plan[1], submission(instruction), block({ status: "note" }), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
      const authority = join(home, "role-workflow", "follow-up", `${ctx.flow.id}.json`);
      const readAuthority = () => JSON.parse(readFileSync(authority, "utf8"));
      const reviewer = ctx.flow.reviewer.id;
      const attempts = () => sentToReviewer(ctx.from, instruction);
      const callsFor = id => attempts().filter(row => row.reviewAttempt?.wireId === id);
      const forwards = () => requests(ctx.from, "plan", "후속 계획 검증 결과를");
      const receipts = async (agent, instruction) => (await timeline(agent)).entries.filter(({ item }) =>
        item.type === "user_message" && item.text.includes(instruction));
      const reviewReceipt = async (id) => {
        const matches = (await receipts(reviewer, instruction)).filter(({ item }) => item.clientMessageId === id || item.messageId === id);
        return matches.length === 1 && matches[0].turnId && matches[0];
      };

      const first = await waitFor("first wire attempt sent to the reviewer", () => {
        const record = readAuthority();
        return record.runtime?.followUp.pending?.stage === "sent" && attempts().length === 1 && record;
      }, 120000);
      const { generation, round, version, pending } = first.runtime.followUp;
      const firstCall = attempts()[0];
      const firstReceipt = await waitFor("first exact reviewer receipt", () => reviewReceipt(pending.id));
      assert(generation === 1 && round === 1 && pending.sourcePendingId === pending.id && pending.hash === version.hash,
        "the first attempt did not establish one review generation, round, and logical delivery");
      assert(firstCall.reviewAttempt?.wireId === pending.id && firstCall.reviewAttempt.reply === "http-400", "the provider request did not carry the original wire ID");
      const running = await act(ctx.flow.id, "retry");
      assert(!running.ok && attempts().length === 1 && !forwards().length, "an in-flight first review authorized another delivery");
      writeFileSync(firstGate, "fail the first provider request");

      const failed = await waitFor("real failed reviewer turn with persisted retry reservation", () => {
        const record = readAuthority();
        const { followUp, transientPause } = record.runtime ?? {};
        return followUp?.reviewAttempt?.ending?.outcome === "failed" && transientPause?.followUp && record;
      }, 60000);
      const reservation = failed.runtime.transientPause;
      const failure = failed.runtime.followUp.reviewAttempt;
      const failedPage = await timeline(reviewer);
      assert(failedPage.agent?.status === "error" && !failedPage.agent.activeTurn, "the provider error did not end the actual review turn");
      assert(failure.deliveryId === pending.id && failure.ending.turnId === firstReceipt.turnId && reservation.sourcePendingId === pending.id &&
        reservation.role === "reviewer" && reservation.kind === "turn" && reservation.attempts === 0 && reservation.nextCheckAt > Date.now(),
        "the failing receipt, ended turn, and policy reservation were not bound to the same original attempt");
      assert(!forwards().length && !sentToExecutor(ctx.from, instruction).length, "the failed attempt forwarded an original result");
      const firstModelCalls = callsFor(pending.id);
      assert(firstModelCalls.length > 0 && attempts().length === firstModelCalls.length &&
        firstModelCalls.every(row => row.reviewAttempt.reply === "http-400"), "the failed turn produced unexpected model requests");

      // Send the original request and SDK message ID again before the policy timer is due.
      // The SDK may retry HTTP within the original turn; it must add no calls or receipt on replay.
      await send(reviewer, firstReceipt.item.text, pending.id);
      await quietFor(3500, ctx.from, "same-ID SDK replay before policy retry");
      assert(attempts().length === firstModelCalls.length && (await receipts(reviewer, instruction)).length === 1 &&
        readAuthority().runtime?.followUp.pending?.id === pending.id, "a same-ID replay created another receipt, model call, or pending delivery");

      const second = await waitFor("policy sends one new wire attempt", () => {
        const record = readAuthority();
        const follow = record.runtime?.followUp;
        return follow?.pending?.stage === "sent" && follow.pending.id !== pending.id && callsFor(follow.pending.id).length && record;
      }, 105000);
      const replacement = second.runtime.followUp;
      const [secondCall] = callsFor(replacement.pending.id);
      const secondReceipt = await waitFor("second exact reviewer receipt", () => reviewReceipt(replacement.pending.id));
      const expectedModelCalls = firstModelCalls.length + 1;
      assert(secondCall.reviewAttempt.reply === "verdict" && Date.parse(secondCall.at) >= reservation.nextCheckAt &&
        callsFor(pending.id).length === firstModelCalls.length && attempts().length === expectedModelCalls,
        "the model did not get exactly one replacement at or after the saved policy time");
      assert(secondReceipt.turnId !== firstReceipt.turnId && replacement.reviewAttempt?.deliveryId === replacement.pending.id &&
        replacement.reviewAttempt.retryOf?.deliveryId === pending.id && replacement.reviewAttempt.retryOf.turnId === firstReceipt.turnId,
        "the persisted retry and its exact receipt did not identify a new provider turn");
      assert(replacement.generation === generation && replacement.round === round && replacement.version.hash === version.hash &&
        replacement.pending.sourcePendingId === pending.id && replacement.pending.prompt === pending.prompt &&
        second.marker.turns === first.marker.turns, "retry changed the logical review, instruction, or turn budget");
      for (let replay = 0; replay < 2; replay++) {
        const duplicate = await act(ctx.flow.id, "retry");
        assert(!duplicate.ok, "a duplicate retry was accepted during the replacement turn");
      }
      await quietFor(3500, ctx.from, "replacement still in flight");
      assert(attempts().length === expectedModelCalls && !forwards().length, "an unfinished replacement started another attempt or forwarded a verdict");

      // Keep the planner's real conversation busy so the hook observes and saves the
      // completed review before any original verdict can reach the planner. The daemon
      // is then stopped with a queued result and restarted with the same durable record.
      await send(ctx.planner, plannerHold.text, "follow-up-planner-checkpoint");
      await waitFor("planner holds its checkpoint turn", async () => requests(ctx.from, "plan", plannerHold.text).length === 1 &&
        (await timeline(ctx.planner)).agent?.activeTurn, 60000);
      writeFileSync(retryGate, "complete the replacement provider turn");
      const stored = await waitFor("original verdict persisted before planner dispatch", () => {
        const record = readAuthority();
        const follow = record.runtime?.followUp;
        return follow?.pending?.role === "plan" && follow.pending.purpose === "record" && follow.pending.stage === "queued" && record;
      }, 60000);
      const verdict = stored.runtime.followUp.verdict;
      const verdictText = JSON.stringify(verdict);
      const plannerPending = stored.runtime.followUp.pending;
      const successPage = await timeline(reviewer);
      const successReply = successPage.entries.findLast(({ turnId, item }) => turnId === secondReceipt.turnId && item.type === "assistant_message");
      assert(!successPage.agent?.activeTurn && verdict?.verdict === "APPROVED" && verdict.planHash === version.hash &&
        successReply?.item.text.includes(`"planHash":"${version.hash}","verdict":"APPROVED"`) &&
        plannerPending.prompt.includes(verdictText) && !forwards().length,
        "the restart checkpoint did not contain the original successful review and its unconsumed planner delivery");
      const checkpointDigest = sha(authority);
      await restart(undefined, () => {
        assert(sha(authority) === checkpointDigest && !forwards().length, "the original verdict was delivered or replaced during shutdown");
        writeFileSync(plannerHold.file, "allow the restored planner to receive the stored verdict");
      });
      const delivered = await waitFor("the exact saved verdict resumes after restart", async () => {
        const current = await view(ctx.flow.id);
        return current?.stage === "delivered" && current;
      }, 120000);
      await waitFor("the reviewed plan reaches the executor", () => sentToExecutor(ctx.from, instruction).length === 1, 60000);
      await waitFor("the recovered workflow finishes its result turn", async () => (await status(ctx.flow.id))?.status === "needs_input", 60000);
      await quietFor(5000, ctx.from, "after the stored verdict was consumed");
      const plannerReceipts = await receipts(ctx.planner, "후속 계획 검증 결과를");
      assert(forwards().length === 1 && forwards()[0].request.includes(verdictText) && plannerReceipts.length === 1 &&
        plannerReceipts[0].item.text.includes(verdictText) && plannerReceipts[0].item.text.endsWith(`\n전달 ID: ${plannerPending.id}`),
        "the original planner did not receive exactly one copy of the saved original verdict");
      const reviewerReceipts = await receipts(reviewer, instruction);
      assert(reviewerReceipts.length === 2 && attempts().length === expectedModelCalls && sentToExecutor(ctx.from, instruction).length === 1 &&
        delivered.generation === generation && delivered.round === round && delivered.hash === version.hash &&
        JSON.stringify(readAuthority().ended?.verdict) === verdictText, "recovery repeated execution or changed the original review");
      evidence.reviewAttempt = { generation, round, hash: version.hash, logicalDeliveryId: pending.id,
        attempts: [{ wireId: pending.id, turnId: firstReceipt.turnId, outcome: "failed", modelCalls: firstModelCalls.length },
          { wireId: replacement.pending.id, turnId: secondReceipt.turnId, outcome: "completed", modelCalls: 1 }],
        sdkReplay: { additionalReceipts: 0, additionalModelCalls: 0 }, policy: { notBefore: reservation.nextCheckAt, sentAt: secondCall.at },
        checkpoint: { digest: checkpointDigest, plannerDeliveryId: plannerPending.id, plannerReceiptsBeforeRestart: 0 },
        receipts: { reviewer: reviewerReceipts.length, planner: plannerReceipts.length, executor: 1 } };
      console.log(`follow-up attempts ${JSON.stringify(evidence.reviewAttempt)}`);
    }

    if (cases.includes("receipt-recovery")) {
      const instruction = "수신 복구 시험 지시";
      const gate = join(root, "follow-up-release-receipt-recovery");
      const ctx = await begin("receipt-recovery", { on: "review", file: gate }, { ...standard,
        plan: [standard.plan[0], standard.plan[1], submission(instruction), block({ status: "note" }), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
      const authority = join(home, "role-workflow", "follow-up", `${ctx.flow.id}.json`);
      const readAuthority = () => JSON.parse(readFileSync(authority, "utf8"));
      const held = await waitFor("follow-up request persisted and received", () => {
        const record = readAuthority();
        const f = record.runtime?.followUp;
        return f?.stage === "reviewing" && f.pending?.stage === "sent" &&
          sentToReviewer(ctx.from, instruction).length === 1 && record;
      }, 120000);
      const { generation, round, pending, version } = held.runtime.followUp;
      const reviewer = ctx.flow.reviewer.id;
      const plannerReceipts = () => requests(ctx.from, "plan", "후속 계획 검증 결과를");
      const verdictText = `"planHash":"${version.hash}","verdict":"APPROVED"`;
      assert(round === 1 && pending.deliveryHash && pending.hash === version.hash, "the original review is not identified");
      const original = sentToReviewer(ctx.from, instruction)[0];
      assert(original.request.includes(`\n전달 ID: ${pending.id}`), "the reviewer received a different delivery");
      const readReviewTurn = async () => {
        const page = await timeline(reviewer);
        if (page.projection !== "projected" || !page.agent || page.agent.activeTurn) return null;
        const receiptIndex = page.entries.findIndex(({ item }) => item.type === "user_message" &&
          (item.clientMessageId === pending.id || item.messageId === pending.id ||
            createHash("sha256").update(item.text).digest("hex") === pending.deliveryHash));
        if (receiptIndex < 0) return null;
        const nextRequest = page.entries.findIndex((entry, index) => index > receiptIndex && entry.item.type === "user_message");
        const final = page.entries.slice(receiptIndex + 1, nextRequest < 0 ? undefined : nextRequest)
          .findLast(({ item }) => item.type === "assistant_message");
        if (!final?.item.text.includes(verdictText)) return null;
        // An adjacent response can still be shown after rehydration drops the provider's turn IDs.
        return { receiptTurnId: page.entries[receiptIndex].turnId ?? null, responseTurnId: final.turnId ?? null, turnMetrics: final.turnMetrics ?? null };
      };

      // Let the daemon finish the real provider turn while the workflow hook is unloaded.
      await status(ctx.flow.id);
      const disabled = await cli("plugin", "disable", "role-workflow");
      assert(disabled.code === 0, disabled.stderr || disabled.stdout);
      await waitFor("workflow plugin disabled", async () => {
        const result = await cli("plugin", "ls", "--json");
        return result.code === 0 && JSON.parse(result.stdout).some(row => row.id === "role-workflow" && row.status === "disabled");
      });
      writeFileSync(gate, "go");
      const idle = await cli("wait", reviewer, "--timeout", "60");
      assert(idle.code === 0, idle.stderr || idle.stdout);
      const beforeRestart = await waitFor("the reviewer's original response before restart", readReviewTurn, 60000);
      assert(beforeRestart.receiptTurnId && beforeRestart.receiptTurnId === beforeRestart.responseTurnId,
        "the original receipt and response were not shown in the same provider turn");
      assert(plannerReceipts().length === 0, "the planner received the verdict before restart");

      await restart(undefined, () => {
        const checkpoint = readAuthority();
        const f = checkpoint.runtime?.followUp;
        assert(f?.generation === generation && f.round === round && f.pending?.id === pending.id && f.verdict === null,
          "the original verdict was processed while the hook was unloaded");
        // Reproduce the interrupted sender's queued checkpoint without changing the delivered bytes.
        f.pending.stage = "queued";
        writeFileSync(authority, JSON.stringify(checkpoint));
        const configFile = join(home, "config.json");
        const config = JSON.parse(readFileSync(configFile, "utf8"));
        const registration = config.plugins?.["role-workflow"];
        assert(registration?.enabled === false, "the isolated plugin registration is not disabled");
        registration.enabled = true;
        writeFileSync(configFile, JSON.stringify(config));
      });

      const afterRestart = await waitFor("the same delivered review in the timeline after restart", readReviewTurn, 60000);
      const observation = { deliveryId: pending.id, generation, round, hash: version.hash, beforeRestart, afterRestart };
      const sameReview = current => current?.generation === generation && current.round === round && current.hash === version.hash;
      const plannerTimelineReceipts = async () => (await timeline(ctx.planner)).entries.filter(({ item }) =>
        item.type === "user_message" && item.text.includes("후속 계획 검증 결과를") && item.text.includes(verdictText)).length;
      if (afterRestart.receiptTurnId && afterRestart.receiptTurnId === afterRestart.responseTurnId &&
          Array.isArray(afterRestart.turnMetrics) && afterRestart.turnMetrics.length > 0 && afterRestart.turnMetrics.every(metric =>
            typeof metric?.label === "string" && metric.label.trim() && typeof metric.value === "string" && metric.value.trim())) {
        const delivered = await waitFor("the recovered verdict completes the same generation", async () => {
          const current = await view(ctx.flow.id);
          return current?.stage === "delivered" && current;
        }, 120000);
        assert(sameReview(delivered), "recovery changed the generation, review round, or plan");
        await waitFor("executor receives the recovered plan", () => sentToExecutor(ctx.from, instruction).length === 1, 60000);
        const verdict = readAuthority().ended?.verdict;
        assert(verdict?.verdict === "APPROVED" && verdict.planHash === version.hash, "the original verdict was not persisted");
        await waitFor("executor settles after the recovered plan", async () => (await status(ctx.flow.id))?.status === "needs_input", 60000);
        await restart();
        await waitFor("delivered review survives a second restart", async () => (await view(ctx.flow.id))?.stage === "delivered", 60000);
        await quietFor(5000, ctx.from, "recovered review after second restart");
        const forwards = plannerReceipts();
        assert(forwards.length === 1 && forwards[0].request.includes(verdictText) && await plannerTimelineReceipts() === 1,
          `the planner did not receive the original verdict exactly once: ${forwards.length} model receipts`);
        assert(sentToExecutor(ctx.from, instruction).length === 1, "recovery forwarded the reviewed plan again");
        evidence.receiptRecovery = { ...observation, outcome: "recovered", receipts: { reviewer: 1, planner: 1, executor: 1 } };
      } else {
        // A displayed answer can lack the turn identity and terminal footer needed after a lost hook.
        const waiting = await waitFor("completion-unproven wait", async () => {
          const current = await status(ctx.flow.id);
          return current?.detail.includes("completion-unproven") && current.followUp;
        }, 60000);
        const retryCheck = main().find(w => w.id === ctx.flow.id)?.recoveryCheck;
        assert(sameReview(waiting) && waiting.stage === "reviewing" && retryCheck?.nextCheckAt > retryCheck.lastCheckedAt,
          "the original review or scheduled history check was lost");
        await restart();
        await waitFor("unproven receipt remains pending after a second restart", async () => (await view(ctx.flow.id))?.stage === "reviewing", 60000);
        await quietFor(5000, ctx.from, "unproven review after second restart");
        const saved = readAuthority().runtime?.followUp;
        assert(saved?.pending?.id === pending.id && saved.pending.stage === "queued" && saved.verdict === null,
          "recovery changed the unproven delivery or accepted a verdict");
        assert(plannerReceipts().length === 0 && await plannerTimelineReceipts() === 0 && sentToExecutor(ctx.from, instruction).length === 0,
          "an unproven review reached the planner or executor");
        evidence.receiptRecovery = { ...observation, outcome: "completion-unproven", receipts: { reviewer: 1, planner: 0, executor: 0 } };
        const canceled = await act(ctx.flow.id, "cancel");
        assert(canceled.ok, canceled.detail);
      }
      assert(sentToReviewer(ctx.from).length === 1, "recovery invoked the reviewer again");
      console.log(`follow-up receipt recovery ${JSON.stringify(evidence.receiptRecovery)}`);
    }

    if (cases.includes("cancel")) {
      // AT6-05 (reviewing): the user cancels while the reviewer holds the request; a late APPROVED and a restart change nothing.
      const d = await newDoc("cancel", "취소 시험 문서");
      const gate = join(root, "follow-up-release-cancel");
      const ctx = await begin("cancel", { on: "review", file: gate }, { ...standard,
        plan: [standard.plan[0], standard.plan[1], submission("B 지시", "within", [d]), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
      await waitFor("review request in flight", async () => sentToReviewer(ctx.from, "B 지시").length === 1);
      const mark = rows().length;
      const canceled = await act(ctx.flow.id, "cancel");
      assert(canceled.ok, `cancel refused: ${canceled.detail}`);
      writeFileSync(gate, "go");
      await new Promise(done => setTimeout(done, 6000));
      await restart();
      await rpc("workflow.status", {});
      await new Promise(done => setTimeout(done, 8000));
      const after = await view(ctx.flow.id);
      assert(after?.stage === "canceled", `a cancelled generation came back: ${JSON.stringify(after)}`);
      assert(rows().slice(mark).filter(row => row.request).length === 0, "requests were sent after the cancellation");
      assert(sentToReviewer(ctx.from, "B 지시").length === 1 && sentToExecutor(ctx.from, "B 지시").length === 0, "cancel: reviewer or executor received more");
      evidence.cancel = { receipts: { reviewer: 1, executor: 0 }, stage: after.stage };
    }

    if (cases.includes("limit")) {
      // AT6-06: every version is BLOCKED; the version after the limit never reaches the reviewer, the executor gets nothing, a person decides.
      // The limit is the product's own constant (compiled, not copied), and the wait grows with it (48 s per round as before).
      const constants = join(root, "plan-review-constants.mjs");
      await build({ stdin: { contents: `export { DEFAULT_REVIEW_ROUNDS } from "./shared/plan-review";`, resolveDir: pluginDir }, bundle: true, platform: "node", format: "esm", outfile: constants });
      const { DEFAULT_REVIEW_ROUNDS: limit } = await import(pathToFileURL(constants).href);
      assert(Number.isInteger(limit) && limit > 0, `review limit ${limit}`);
      const d = await newDoc("limit", "횟수 시험 문서");
      const versions = Array.from({ length: limit + 1 }, (_, i) => submission(`B${i + 1} 지시`, "within", [d]));
      const ctx = await begin("limit", null, { ...standard,
        plan: [standard.plan[0], standard.plan[1], ...versions, block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), ...Array.from({ length: limit }, () => verdictBlock("BLOCKED"))] });
      const waiting = await waitFor("limit wait", async () => (await view(ctx.flow.id))?.stage === "limit" && (await view(ctx.flow.id)), limit * 48000);
      assert(waiting.round === limit && waiting.maxRounds === limit, `rounds ${waiting.round}/${waiting.maxRounds}`);
      assert(sentToReviewer(ctx.from).length === limit, `reviewer receipts ${sentToReviewer(ctx.from).length}`);
      assert(sentToReviewer(ctx.from, `B${limit + 1} 지시`).length === 0, `version ${limit + 1} reached the reviewer`);
      assert(sentToExecutor(ctx.from, "고정 사본").length === 0, "the executor received a follow-up version");
      assert(waiting.reason && waiting.action, "the limit shows no reason and action");
      assert((await status(ctx.flow.id)).status === "needs_input", "the job is not waiting for a person");
      await quietFor(6000, ctx.from, "limit");
      assert((await view(ctx.flow.id)).round === limit, "a new version reset the round count");
      await act(ctx.flow.id, "cancel");
      evidence.limit = { receipts: { reviewer: limit, executor: 0 }, round: waiting.round, stage: waiting.stage };
    }

    if (cases.includes("scope")) {
      // AT6-11 (planner declares the plan outside the delegation): nothing reaches the executor until the user approves.
      const d = await newDoc("scope", "범위 시험 문서");
      const ctx = await begin("scope", null, { ...standard,
        plan: [standard.plan[0], standard.plan[1], submission("S 지시", "outside", [d]), block({ status: "note" }), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
      const waiting = await waitFor("scope wait", async () => (await view(ctx.flow.id))?.stage === "scope" && (await view(ctx.flow.id)), 120000);
      assert(waiting.reason && waiting.action, "scope wait shows no reason and action");
      assert(sentToExecutor(ctx.from, "고정 사본").length === 0, "the executor received the plan before the user decided");
      // REQ-69E0-16 E2E-2: the wait is posted to the planner's own timeline exactly once, also across a restart.
      const waitCardId = `role-workflow-follow-up:${ctx.flow.id}:${waiting.generation}:scope:${waiting.hash}`;
      const waitCards = async () => (await timeline(ctx.planner)).entries.filter(({ item }) => item.type === "plugin" && item.kind === "follow-up-wait");
      await waitFor("one follow-up wait card", async () => (await waitCards()).length >= 1, 60000);
      await restart();
      await rpc("workflow.status", {});
      await quietFor(8000, ctx.from, "scope restart");
      assert((await view(ctx.flow.id)).stage === "scope", "the scope wait did not survive the restart");
      const posted = await waitCards();
      assert(posted.length === 1 && posted[0].item.id === waitCardId, `follow-up wait cards ${JSON.stringify(posted.map(({ item }) => item.id))}`);
      evidence.scopeCard = waitCardId;
      console.log(`observation ${JSON.stringify({ followUpWaitCard: waitCardId, cards: posted.length })}`);
      assert(sentToExecutor(ctx.from, "고정 사본").length === 0, "the executor received the plan after a restart");
      const approved = await act(ctx.flow.id, "approve");
      assert(approved.ok, `approve refused: ${approved.detail}`);
      await waitFor("delivered after approval", async () => (await view(ctx.flow.id))?.stage === "delivered", 60000);
      await waitFor("executor receipt", async () => sentToExecutor(ctx.from, "S 지시").length >= 1, 60000);
      await quietFor(5000, ctx.from, "after approval");
      assert(sentToExecutor(ctx.from, "S 지시").length === 1, `executor receipts ${sentToExecutor(ctx.from, "S 지시").length}`);
      assert(sentToReviewer(ctx.from).length === 1, "the approval caused another review");
      evidence.scope = { receipts: { reviewer: 1, executor: 1 } };
    }

    if (cases.includes("busy-scope")) {
      // REQ-69E0-17 (E2E-3): an outside-scope plan that passes while the executor still runs waits at scope without
      // stopping the main flow; the executor's result still reaches the planner, and one approval delivers the plan once.
      const d = await newDoc("busy-scope", "바쁜 범위 시험 문서");
      const release = join(root, "release-busy-scope-executor");
      const ctx = await begin("busy-scope", { match: "이번 지시:\nBUSY-SCOPE 구현", file: release }, { ...standard,
        plan: [block({ status: "plan", next: "BUSY-SCOPE 구현" }), block({ status: "note" }), submission("BS 지시", "outside", [d]), block({ status: "note" }),
          block({ status: "plan", next: "결과 확인, 추가 구현 없음" }), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")],
        execute: [block({ status: "result", summary: "바쁜 구현 완료" }), block({ status: "input" })] }, { held: true });
      await waitFor("executor holds its first instruction", async () => sentToExecutor(ctx.from, "BUSY-SCOPE 구현").length === 1, 60000);
      assert((await cli("send", ctx.planner, "후속 계획을 범위 밖으로 제출해줘.")).code === 0, "planner side turn");
      const waiting = await waitFor("scope wait while the executor runs", async () => (await view(ctx.flow.id))?.stage === "scope" && (await view(ctx.flow.id)), 120000);
      const busy = await status(ctx.flow.id);
      assert(busy.status === "active" && busy.phase === "execute" && !busy.detail.startsWith("후속 계획 검토:"),
        `the scope wait stopped the main flow: ${JSON.stringify({ status: busy.status, phase: busy.phase, detail: busy.detail })}`);
      writeFileSync(release, "");
      await waitFor("planner receives the executor result", async () => requests(ctx.from, "plan", "바쁜 구현 완료").length >= 1, 120000);
      await waitFor("the wait shows once the main flow is idle", async () => {
        const w = await status(ctx.flow.id);
        return w?.status === "needs_input" && w.detail.startsWith("후속 계획 검토:") && w;
      }, 60000);
      assert(requests(ctx.from, "plan", "바쁜 구현 완료").length === 1, "the executor result reached the planner more than once");
      assert((await view(ctx.flow.id)).stage === "scope" && (await view(ctx.flow.id)).generation === waiting.generation, "the wait did not survive the main flow");
      assert(sentToExecutor(ctx.from, "BS 지시").length === 0, "the executor received the plan before the user decided");
      const approved = await act(ctx.flow.id, "approve");
      assert(approved.ok, `approve refused: ${approved.detail}`);
      await waitFor("busy-scope plan delivered", async () => sentToExecutor(ctx.from, "BS 지시").length >= 1, 60000);
      await quietFor(5000, ctx.from, "busy-scope after approval");
      assert(sentToExecutor(ctx.from, "BS 지시").length === 1, `executor receipts ${sentToExecutor(ctx.from, "BS 지시").length}`);
      console.log(`observation ${JSON.stringify({ busyScope: { generation: waiting.generation, executor: 1 } })}`);
      evidence.busyScope = { receipts: { executor: 1 } };
    }

    if (cases.includes("verdict-during-wait")) {
      // REQ-69E0-18 (E2E-4): a verdict that arrives while the planner waits for a push approval or for the user's answer is
      // still accepted, and exactly one next delivery (the planner's record request) goes out.
      for (const [tag, side] of [["push", "푸시 승인을 기다립니다.\n" + block({ status: "note" })], ["input", block({ status: "input", next: "사용자 답 필요" })]]) {
        const release = join(root, `release-verdict-during-${tag}`);
        const ctx = await begin(`verdict-during-${tag}`, { on: "review", file: release }, { ...standard,
          plan: [standard.plan[0], standard.plan[1], submission(`VW-${tag} 지시`), side, block({ status: "note" }), block({ status: "input", next: "끝" })],
          reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
        await waitFor(`${tag}: follow-up review request held`, async () => sentToReviewer(ctx.from, `VW-${tag} 지시`).length === 1, 120000);
        assert((await cli("send", ctx.planner, "진행 상황을 알려줘.")).code === 0, `${tag}: planner side turn`);
        await waitFor(`${tag}: main wait is set`, async () => {
          const w = main().find(row => row.id === ctx.flow.id);
          return (tag === "push" ? w?.pushApprovalPending : w?.status === "needs_input" && w.asker === "plan") && w;
        }, 60000);
        const before = requests(ctx.from, "plan", "후속 계획 검증 결과를").length;
        writeFileSync(release, "");
        await waitFor(`${tag}: verdict accepted`, async () => requests(ctx.from, "plan", "후속 계획 검증 결과를").length > before, 120000);
        await new Promise(done => setTimeout(done, 5000)); // the accepted verdict must not be delivered twice
        const records = requests(ctx.from, "plan", "후속 계획 검증 결과를").length - before;
        assert(records === 1, `${tag}: planner record requests ${records}`);
        console.log(`observation ${JSON.stringify({ verdictDuringWait: tag, plannerRecords: records })}`);
        evidence[`verdictDuring${tag}`] = { plannerRecords: records };
      }
    }

    if (cases.includes("replace")) {
      // AT6-12 (b): the document changes after the reviewer received d1 and before the pass reaches the executor.
      const D1 = "고정본 시험 d1 원문", D2 = "고정본 시험 d2 원문";
      const d = await newDoc("replace", D1);
      const gate = join(root, "follow-up-release-replace");
      const ctx = await begin("replace", { on: "record", file: gate }, { ...standard,
        plan: [standard.plan[0], standard.plan[1], submission("D1 지시", "within", [d]), block({ status: "note" }),
          submission("D2 지시", "within", [d]), block({ status: "note" }), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
      await waitFor("recording request in flight", async () => requests(ctx.from, "plan", "후속 계획 검증 결과를").length >= 1);
      const first = sentToReviewer(ctx.from, "D1 지시");
      assert(first.length === 1 && first[0].request.includes(D1), "the reviewer did not receive d1");
      assert(copiesIn(first[0].request).every(file => readFileSync(file, "utf8") === D1), "the reviewer's fixed copy is not d1");
      writeFileSync(d, D2);
      writeFileSync(gate, "go");
      await waitFor("resubmission and second review", async () => sentToReviewer(ctx.from, "D2 지시").length === 1, 120000);
      assert(sentToExecutor(ctx.from, "D1 지시").length === 0, "the executor received the replaced version");
      const second = sentToReviewer(ctx.from, "D2 지시")[0];
      assert(second.request.includes(D2) && copiesIn(second.request).every(file => readFileSync(file, "utf8") === D2), "the second review did not read d2 bytes");
      await waitFor("executor receives d2", async () => sentToExecutor(ctx.from, "D2 지시").length === 1, 120000);
      const delivered = sentToExecutor(ctx.from, "D2 지시")[0];
      assert(delivered.request.includes(D2) && !delivered.request.includes(D1), "the executor input is not d2 only");
      assert(copiesIn(delivered.request).every(file => readFileSync(file, "utf8") === D2), "the executor's fixed copy is not d2");
      assert((await view(ctx.flow.id)).round === 2, "the round after resubmission is not 2");
      evidence.replace = { receipts: { reviewer: 2, executor: 1 }, round: 2 };
    }

    if (cases.includes("delivered")) {
      // AT6-13 (a): a delivered generation, the executor still running, then new build, previous build, new build.
      const d = await newDoc("delivered", "전달 뒤 왕복 문서");
      const gate = join(root, "follow-up-release-delivered");
      const ctx = await begin("delivered", { on: "execute", file: gate }, { ...standard,
        plan: [standard.plan[0], standard.plan[1], submission("B 지시", "within", [d]), block({ status: "note" }),
          submission("N 지시", "within", [d]), block({ status: "note" }), block({ status: "input", next: "끝" })],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED"), verdictBlock("APPROVED")],
        execute: [block({ status: "result", summary: "구현 완료" }), block({ status: "result", summary: "B 완료" }), block({ status: "result", summary: "N 완료" })] });
      await waitFor("executor holds the delivered plan", async () => sentToExecutor(ctx.from, "B 지시").length === 1, 120000);
      const delivered = await waitFor("delivered generation", async () => (await view(ctx.flow.id))?.stage === "delivered" && (await view(ctx.flow.id)));
      const record = () => {
        const w = storedWorkflow(ctx.flow.id, { requireProtection: true });
        assert(w.pending?.role === "execute" && w.pending.stage === "sent", `the executor is not running: ${JSON.stringify(w.pending)}`);
        return w;
      };
      const authority = join(home, "role-workflow", "follow-up", `${ctx.flow.id}.json`);
      const initial = record();
      const before = { status: initial.status, pending: initial.pending,
        executor: sentToExecutor(ctx.from).length, reviewer: sentToReviewer(ctx.from).length, planner: requests(ctx.from, "plan").length,
        bytes: sha(authority), generation: delivered.generation, rows: rows().length };
      await installed(previousPlugin);
      await new Promise(done => setTimeout(done, 9000));
      assert(rows().length === before.rows, "the previous build caused model traffic");
      assert(sha(authority) === before.bytes, "the authority file changed under the previous build");
      const old = record();
      assert(old.status === before.status && old.pending.id === before.pending.id, "the previous build changed the protected workflow");
      await installed(pluginDir);
      const back = await view(ctx.flow.id);
      assert(back?.stage === "delivered" && back.generation === before.generation, `the closed generation did not come back: ${JSON.stringify(back)}`);
      await new Promise(done => setTimeout(done, 5000));
      const now = record();
      assert(now.status === before.status && now.pending?.id === before.pending.id && now.pending.stage === before.pending.stage, "status or pending changed across the round trip");
      assert(sentToExecutor(ctx.from).length === before.executor && sentToReviewer(ctx.from).length === before.reviewer &&
        requests(ctx.from, "plan").length === before.planner, "a conversation received something across the round trip");
      writeFileSync(gate, "go");
      await waitFor("second generation delivered", async () => {
        const next = await view(ctx.flow.id);
        return next?.generation === before.generation + 1 && next.stage === "delivered";
      }, 180000);
      await waitFor("executor receives N", async () => sentToExecutor(ctx.from, "N 지시").length === 1, 60000);
      // The next case replaces the fake model script after the planner has answered the N result.
      await waitFor("planner finishes reviewing N", () => {
        const w = main().find(row => row.id === ctx.flow.id);
        return w?.status === "needs_input" && w.asker === "plan" && w.detail === "끝";
      }, 60000);
      assert(sentToExecutor(ctx.from, "B 지시").length === 1, "the first delivery was repeated");
      assert(sentToReviewer(ctx.from).length === before.reviewer + 1, "the second generation did not go through the reviewer once");
      evidence.delivered = { generation: [before.generation, before.generation + 1], receipts: { executor: sentToExecutor(ctx.from).length, reviewer: sentToReviewer(ctx.from).length } };
    }

    if (cases.includes("format")) {
      // AT6-14 (status block): the planner keeps answering the recording request without a readable block.
      const d = await newDoc("format", "형식 시험 문서");
      const ctx = await begin("format", null, { ...standard,
        plan: [standard.plan[0], standard.plan[1], submission("F 지시", "within", [d]), "상태 블록 없이 말만 합니다.", "이번에도 블록이 없습니다.", "또 없습니다."],
        reviewer: [verdictBlock("APPROVED"), verdictBlock("APPROVED")] });
      const waiting = await waitFor("a person has to decide", async () => {
        const v = await status(ctx.flow.id);
        return v?.status === "needs_input" && /상태 블록/.test(v.followUp?.reason ?? "") && v;
      }, 180000);
      const asked = requests(ctx.from, "plan", "후속 계획 검증 결과를");
      assert(asked.length === 2, `the recording request was sent ${asked.length} times (one request and one repeat expected)`);
      await quietFor(8000, ctx.from, "format wait");
      assert(requests(ctx.from, "plan", "후속 계획 검증 결과를").length === 2, "the planner was asked again while a person has to decide");
      assert(sentToExecutor(ctx.from, "F 지시").length === 0, "the executor received the plan");
      assert(waiting.followUp.action, "no action is shown");
      await act(ctx.flow.id, "cancel");
      evidence.format = { plannerRequests: 2, executor: 0 };
    }

    if (cases.includes("plain")) {
      // AT6-09 (b): a plain, in-scope revision without a review request reaches the executor once and starts no review.
      const ctx = await begin("plain", null, { ...standard,
        plan: [standard.plan[0], standard.plan[1], block({ status: "plan", next: "P 지시: 범위 안의 보완" }), block({ status: "input", next: "끝" })],
        execute: [block({ status: "result", summary: "구현 완료" }), block({ status: "input" })] });
      await waitFor("the revision reaches the executor", async () => sentToExecutor(ctx.from, "P 지시").length >= 1, 180000);
      await quietFor(6000, ctx.from, "plain");
      assert(sentToExecutor(ctx.from, "P 지시").length === 1, `executor receipts ${sentToExecutor(ctx.from, "P 지시").length}`);
      assert(sentToReviewer(ctx.from).length === 0, "a review started for a plan without a request");
      assert(!(await view(ctx.flow.id)), "a follow-up generation was created");
      evidence.plain = { executor: 1, reviewer: 0 };
    }

    if (cases.includes("noreviewer")) {
      // AT6-08 (no reviewer: the first plan was started without verification): nothing is delivered, one reason and action are shown.
      const d = await newDoc("noreviewer", "검토자 없음 시험 문서");
      const ctx = await begin("noreviewer", null, { ...standard,
        // Without a first review there is no recording turn: the first answer after the executor's result is the request.
        plan: [standard.plan[0], submission("N 지시", "within", [d]), block({ status: "input", next: "끝" })] }, { review: false });
      const waiting = await waitFor("a reason and action are shown", async () => {
        const v = await view(ctx.flow.id);
        return v?.stage === "blocked" && v.reason && v.action && v;
      }, 180000);
      assert(waiting.round === 0, `a round was used: ${waiting.round}`);
      assert(sentToReviewer(ctx.from).length === 0, "something reached a reviewer");
      assert(sentToExecutor(ctx.from, "N 지시").length === 0, "the plan reached the executor");
      await quietFor(6000, ctx.from, "no reviewer");
      await act(ctx.flow.id, "cancel");
      evidence.noreviewer = { receipts: { reviewer: 0, executor: 0 }, round: waiting.round, reason: waiting.reason };
    }

    if (cases.includes("official-general")) {
      // AT6-10a, official automatic-update failure path: the review request is in flight when the candidate fails verification.
      const d = await newDoc("official", "공식 복귀 시험 문서");
      const gate = join(root, "follow-up-release-official");
      const authority = id => join(home, "role-workflow", "follow-up", `${id}.json`);
      let ctx;
      evidence.officialGeneral = await withOfficialUpdate({
        tag: "official-general",
        root, home, pluginDir, paseo, publicConfig, run, env, cli, detached, restart, waitFor, assert, gitPath,
        during: async () => {
          ctx = await begin("official", { on: "review", file: gate }, { ...standard,
            plan: [standard.plan[0], standard.plan[1], submission("B 지시", "within", [d]), submission("C 지시", "within", [d]), block({ status: "note" }), block({ status: "input", next: "끝" })] });
          await waitFor("review request in flight", async () => sentToReviewer(ctx.from, "B 지시").length === 1, 180000);
          // A model receipt can precede the candidate's save that counts the sent review round.
          const bytes = await waitFor("sent review round persisted before rollback", () => {
            const contents = readFileSync(authority(ctx.flow.id));
            const review = JSON.parse(contents).runtime?.followUp;
            return review?.stage === "reviewing" && review.round === 1 && review.pending?.stage === "sent" &&
              review.pending.counted && createHash("sha256").update(contents).digest("hex");
          });
          return { bytes, rows: rows().length, id: ctx.flow.id };
        },
        whileRolledBack: async ({ held }) => {
          await new Promise(done => setTimeout(done, 9000));
          assert(rows().length === held.rows, "the previous build caused model traffic");
          assert(sha(authority(held.id)) === held.bytes, "official-general: the authority file changed under the previous build");
          // The previous build's own record: a wait that dispatches nothing, with no trace of the generation.
          const seen = main().find(w => w.id === held.id);
          assert(seen?.status === "needs_input" && !seen.pending && !seen.followUp && /\[후속검토:1\]/.test(seen.detail), `the previous build did not leave a safe wait: ${JSON.stringify(seen && { s: seen.status, p: seen.pending, d: seen.detail })}`);
        },
        afterUpgrade: async ({ held }) => {
          const resumed = await waitFor("generation restored", async () => {
            const v = await view(held.id);
            return v && v.stage !== "stopped" && v;
          }, 60000);
          assert(resumed.stage === "reviewing" && resumed.generation === 1 && resumed.round === 1, `restored as ${JSON.stringify(resumed)}`);
          assert(!/후속 계획 검토가 멈췄습니다/.test((await status(held.id)).detail), "a cannot-resume wait appeared");
          await quietFor(5000, ctx.from, "re-upgrade");
          assert(sentToReviewer(ctx.from, "B 지시").length === 1, "the held review was delivered again after the upgrade");
          writeFileSync(gate, "go");
          await waitFor("delivered", async () => (await view(held.id))?.stage === "delivered", 240000);
          await waitFor("executor C", async () => sentToExecutor(ctx.from, "C 지시").length === 1, 60000);
          assert(sentToReviewer(ctx.from, "B 지시").length === 1 && sentToReviewer(ctx.from, "C 지시").length === 1, "reviewer receipts differ from the uninterrupted flow");
          assert(sentToExecutor(ctx.from, "B 지시").length === 0, "the executor received the blocked version");
        },
      });
    }
  } finally {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    await rm(checkout, { recursive: true, force: true });
  }
  return evidence;
}
