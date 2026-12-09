import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parallelBrowser } from "./parallel-browser.mjs";

const BASE = "a".repeat(40);
const plans = () => ({
  requirements: {
    goal: "문서 정리 도구에 목록 보기와 이름 바꾸기, 사용 안내를 더한다",
    scope: ["tools/docs 아래 명령", "사용 안내 문서"], exclusions: ["기존 저장 형식 변경"], base: "이 저장소의 main 기준", requiredBaseCommit: BASE,
    acceptance: [{ id: "AC1", text: "목록 명령이 문서 이름을 정렬해 보여 준다" }, { id: "AC2", text: "이름 바꾸기 명령이 대상이 없으면 오류로 끝난다" }, { id: "AC3", text: "사용 안내가 두 명령의 예시를 담는다" }],
    checks: [{ id: "C1", command: "npm test" }, { id: "C2", command: "npm run typecheck" }],
  },
  general: { steps: [
    { title: "목록 명령 추가", targets: ["tools/docs/list.ts", "tools/docs/list.test.ts"], deliverable: "정렬된 목록 출력", covers: ["AC1"], checks: ["C1"] },
    { title: "이름 바꾸기 명령 추가", targets: ["tools/docs/rename.ts", "tools/docs/rename.test.ts"], deliverable: "대상 없음 오류가 있는 명령", covers: ["AC2"], checks: ["C1", "C2"] },
    { title: "사용 안내 작성", targets: ["docs/usage.md"], deliverable: "두 명령의 예시", covers: ["AC3"], checks: ["C2"] },
  ] },
  parallel: {
    countReason: "명령 둘과 안내 하나가 서로 다른 파일을 쓰므로 세 갈래가 맞다. 안내는 이름 바꾸기 명령을 알아야 해 뒤에 둔다",
    branches: [
      { id: "A", title: "목록 명령", files: ["tools/docs/list.ts", "tools/docs/list.test.ts"], dependsOn: [], difficulty: "낮음", deliverable: "정렬된 목록 출력", covers: ["AC1"], checks: ["C1"] },
      { id: "B", title: "이름 바꾸기 명령", files: ["tools/docs/rename.ts", "tools/docs/rename.test.ts"], dependsOn: [], difficulty: "보통", deliverable: "대상 없음 오류가 있는 명령", covers: ["AC2"], checks: ["C1"] },
      { id: "C", title: "사용 안내", files: ["docs/usage.md"], dependsOn: ["B"], difficulty: "낮음", deliverable: "두 명령의 예시", covers: ["AC3"], checks: [] },
    ],
    integration: { order: ["A", "B", "C"], checks: ["C1", "C2"] },
  },
});
const note = extra => `<paseo-workflow>${JSON.stringify({ status: "note", summary: "두 실행안", next: "", handoff: "브레인스토밍", checks: [], ...extra })}</paseo-workflow>`;

/**
 * A1 in the isolated daemon: the planner ends a brainstorm with two finished plans, the shipped card shows both at a
 * wide and a narrow width, and each choice reaches its plan without another plan request. Receipts are what the fake
 * planner model really received.
 */
export async function designPlansDaemon({ root, control, modelLog, pluginDir, rpc, waitFor, runAgent, agentFile, restart, cli, assert }) {
  const rows = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const plannerRequests = from => rows().slice(from).filter(row => row.role === "plan" && row.request);
  const viewOf = async id => (await rpc("workflow.status", {})).workflows.find(w => w.id === id) ?? null;
  const evidence = {};
  const browser = await parallelBrowser(pluginDir, rpc);
  const start = async (tag, scripted) => {
    writeFileSync(control, JSON.stringify({ mode: "role", scenario: `design-${tag}`, followUpLog: true, plan: scripted }));
    const from = rows().length;
    const planner = await runAgent("브레인스토밍");
    const flow = await waitFor(`${tag}: brainstorm with plans`, async () => (await rpc("workflow.status", {})).workflows.find(w => w.planAgentId === planner && w.designPlans), 90000);
    return { planner, flow, from };
  };
  const checkScreen = async (page, width, tag) => {
    await page.getByText("두 실행안이 준비됐습니다. 진행 방식을 선택하세요", { exact: true }).waitFor();
    for (const text of ["공통 요구", "일반개발안", "병렬개발안 · 3갈래", "즉시 실행 2개", "1. 목록 명령 추가", "변경 대상: tools/docs/list.ts, tools/docs/list.test.ts", "결과물: 정렬된 목록 출력",
      "파일 소유: tools/docs/rename.ts, tools/docs/rename.test.ts", "선행: B", "선행: 없음", "통합 순서: A → B → C", "통합 검사: C1, C2", "갈래 수 이유:", "검사 C2: npm run typecheck"])
      assert(await page.getByText(text, { exact: false }).first().isVisible(), `${tag} ${width}px: ${text} is not shown`);
    const left = await page.getByText("일반개발안", { exact: true }).first().boundingBox(), right = await page.getByText("병렬개발안 · 3갈래", { exact: true }).first().boundingBox();
    if (width > 800) assert(Math.abs(left.y - right.y) < 4 && right.x > left.x + 100, `${tag}: the plans do not sit side by side at ${width}px`);
    else assert(right.y > left.y + 60 && Math.abs(right.x - left.x) < 40, `${tag}: the plans are not stacked at ${width}px`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${tag}: horizontal overflow at ${width}px`);
    const names = await page.getByRole("button").allInnerTexts();
    assert(JSON.stringify(names) === JSON.stringify(["일반개발로 진행", "병렬개발로 진행 · 3갈래", "단일개발", "논의로 마침"]), `${tag}: buttons ${JSON.stringify(names)}`);
    await page.screenshot({ path: join(root, `design-plans-${tag}-${width}.png`), fullPage: true });
    if (tag === "parallel") await page.screenshot({ path: join(root, `t4-screen-selection-${width}.png`), fullPage: true });
  };
  try {
    // Parallel: the fixed branches arrive in the settings screen; the planner is asked nothing.
    {
      const { planner, flow, from } = await start("parallel", [note({ designPlans: plans() }), note({})]);
      const before = plannerRequests(from).length;
      assert(before === 1, `the planner received ${before} requests before the choice`);
      assert(flow.designPlans.labels.parallel === "병렬개발로 진행 · 3갈래" && flow.designPlans.immediate === 2, "the stored view differs from the plans");
      assert(flow.mode === "undecided" && !flow.parallel && !flow.heldApproval, "something started before the choice");
      const narrow = await browser.page(planner, 390), wide = await browser.page(planner, 1280);
      await checkScreen(narrow, 390, "parallel");
      await checkScreen(wide, 1280, "parallel");
      await narrow.close();
      await wide.getByRole("button", { name: "병렬개발로 진행 · 3갈래", exact: true }).click();
      const chosen = await waitFor("parallel plan adopted", async () => { const v = await viewOf(flow.id); return v?.heldApproval && v.parallel?.plan && v; }, 60000);
      assert(chosen.parallel.plan.branches.map(b => b.id).join() === "A,B,C" && !chosen.parallel.firstPlanRequest, "the fixed branches were not carried over");
      assert(chosen.parallel.plan.branches.find(b => b.id === "C").dependsOn.join() === "B", "the prerequisite was lost");
      for (const id of ["A", "B", "C"]) await wide.getByTestId(`parallel-branch-${id}`).waitFor();
      await wide.screenshot({ path: join(root, "design-plans-parallel-settings-1280.png"), fullPage: true });
      await wide.screenshot({ path: join(root, "t4-screen-settings-1280.png"), fullPage: true });
      // The same settings screen at the narrow width: one row per branch of the saved plan, with its prerequisite.
      const settings390 = await browser.page(planner, 390);
      for (const id of ["A", "B", "C"]) await settings390.getByTestId(`parallel-branch-${id}`).waitFor();
      for (const screen of [wide, settings390]) assert(await screen.locator('[data-testid^="parallel-branch-"]').count() === chosen.parallel.plan.branches.length, "the settings screen does not list the saved branches");
      await settings390.screenshot({ path: join(root, "t4-screen-settings-390.png"), fullPage: true });
      await settings390.close();
      await wide.close();
      await new Promise(done => setTimeout(done, 4000));
      const after = plannerRequests(from);
      assert(after.length === before, `a plan request followed the choice: ${after.slice(before).map(r => r.last.slice(0, 80))}`);
      assert(!rows().slice(from).some(row => row.request && /갈래별 계획을 작성하세요|계획을 다시/.test(row.request)), "the planner was asked to write the plan again");
      assert(!rows().slice(from).some(row => row.role !== "plan"), "another role received something");
      evidence.parallel = { workflow: flow.id, plannerRequests: after.length, branches: chosen.parallel.plan.branches.map(b => b.id), planVersion: chosen.parallel.planVersion };
      await rpc("workflow.control", { id: flow.id, action: "pause" });
    }
    // General: one instruction to proceed with the stored plan, no request to write one.
    {
      const { planner, flow, from } = await start("general", [note({ designPlans: plans() }), note({})]);
      const page = await browser.page(planner, 390);
      await checkScreen(page, 390, "general");
      await page.getByRole("button", { name: "일반개발로 진행", exact: true }).click();
      await waitFor("general mode", async () => (await viewOf(flow.id))?.mode === "general", 60000);
      await waitFor("proceed instruction", async () => plannerRequests(from).length === 2, 60000);
      const sent = plannerRequests(from)[1].request;
      assert(sent.includes("저장된 일반개발안으로 바로 진행한다. 새 계획을 쓰지 않고") && sent.includes("1. 목록 명령 추가"), "the instruction does not carry the stored plan");
      assert(!/계획을 작성하세요|갈래별 계획/.test(sent), "the instruction asks for a plan");
      await page.close();
      evidence.general = { workflow: flow.id, plannerRequests: plannerRequests(from).length };
    }
    // Ending the discussion: nothing is asked and nothing is sent; no verification question exists in the prompt.
    {
      const { planner, flow, from } = await start("discuss", [note({ designPlans: plans() }), note({})]);
      const prompt = JSON.parse(readFileSync(agentFile(planner), "utf8")).config.systemPrompt;
      assert(!prompt.includes("계획 검증을 켤까요") && prompt.includes("designPlans"), "the planner prompt still asks about verification");
      const page = await browser.page(planner, 1280);
      await page.getByRole("button", { name: "논의로 마침", exact: true }).click();
      await waitFor("discussion closed", async () => (await viewOf(flow.id))?.designPlans?.closed, 60000);
      await page.getByText("논의로 마쳤습니다.", { exact: true }).waitFor();
      assert(await page.getByRole("button").count() === 0, "a way forward is still offered after the discussion ended");
      await new Promise(done => setTimeout(done, 4000));
      const after = await viewOf(flow.id);
      assert(plannerRequests(from).length === 1 && after.mode === "undecided" && !after.parallel && !after.executeAgentId, "ending the discussion sent or started something");
      await page.close();
      evidence.discuss = { workflow: flow.id, plannerRequests: 1 };
    }
    // A daemon restart between the plans and the choice: the stored plans and the screen are still there.
    {
      const { planner, flow, from } = await start("restart", [note({ designPlans: plans() }), note({})]);
      await restart();
      const kept = await waitFor("plans after restart", async () => { const v = await viewOf(flow.id); return v?.designPlans?.plans && v; }, 90000);
      assert(kept.designPlans.version === flow.designPlans.version && kept.mode === "undecided", "the stored plans changed across the restart");
      await new Promise(done => setTimeout(done, 3000));
      assert(plannerRequests(from).length === 1, "the restart sent something to the planner");
      const page = await browser.page(planner, 390);
      await checkScreen(page, 390, "restart");
      await page.getByRole("button", { name: "병렬개발로 진행 · 3갈래", exact: true }).click();
      const chosen = await waitFor("parallel plan adopted after restart", async () => { const v = await viewOf(flow.id); return v?.heldApproval && v.parallel?.plan && v; }, 60000);
      assert(chosen.parallel.plan.branches.length === 3 && !chosen.parallel.firstPlanRequest, "the choice after the restart did not carry the fixed branches");
      await new Promise(done => setTimeout(done, 3000));
      assert(plannerRequests(from).length === 1, "a plan request followed the choice after the restart");
      await page.close();
      evidence.restart = { workflow: flow.id, version: kept.designPlans.version, plannerRequests: 1 };
      await rpc("workflow.control", { id: flow.id, action: "pause" });
    }
    // The discussion goes on after the plans: both development choices are withdrawn until new plans arrive.
    {
      const revised = plans();
      revised.requirements.goal = "논의 뒤 바뀐 목표";
      const { planner, flow, from } = await start("stale", [note({ designPlans: plans() }), note({}), note({ designPlans: revised }), note({})]);
      const page = await browser.page(planner, 390);
      await checkScreen(page, 390, "stale-before");
      await cli("send", planner, "요구를 조금 바꾸고 싶다. 더 논의하자");
      const stale = await waitFor("plans marked out of date", async () => { const v = await viewOf(flow.id); return v?.designPlans?.stale && v; }, 90000);
      assert(stale.designPlans.labels.general === null && stale.designPlans.labels.parallel === null && stale.designPlans.plans, "the stale plans still offer development");
      assert(stale.designPlans.issue === "논의가 이어져 실행안을 다시 받아야 합니다", "the reason is not shown");
      await page.getByText("논의가 이어져 실행안을 다시 받아야 합니다. 아래 안은 이전 논의 기준입니다.", { exact: true }).waitFor();
      assert(JSON.stringify(await page.getByRole("button").allInnerTexts()) === JSON.stringify(["단일개발", "논의로 마침"]), "development buttons remain on stale plans");
      await page.screenshot({ path: join(root, "design-plans-stale-390.png"), fullPage: true });
      const refused = await rpc("workflow.select-mode", { id: flow.id, mode: "parallel" });
      assert(refused.ok === false, "a stale parallel plan was accepted");
      const general = await rpc("workflow.select-mode", { id: flow.id, mode: "general" });
      assert(general.ok === false, "a stale general plan was accepted");
      assert(!(await viewOf(flow.id)).parallel && (await viewOf(flow.id)).mode === "undecided", "a refused choice changed the task");
      await cli("send", planner, "정리됐으니 실행안을 다시 내줘");
      const fresh = await waitFor("new plans restore the choices", async () => { const v = await viewOf(flow.id); return v?.designPlans && !v.designPlans.stale && v.designPlans.plans?.requirements.goal === "논의 뒤 바뀐 목표" && v; }, 90000);
      assert(fresh.designPlans.labels.parallel === "병렬개발로 진행 · 3갈래", "the choices did not return");
      await page.getByRole("button", { name: "병렬개발로 진행 · 3갈래", exact: true }).waitFor();
      await page.getByRole("button", { name: "병렬개발로 진행 · 3갈래", exact: true }).click();
      const chosen = await waitFor("parallel plan after new plans", async () => { const v = await viewOf(flow.id); return v?.heldApproval && v.parallel?.plan && v; }, 60000);
      assert(chosen.parallel.plan.branches.length === 3, "the new plans did not carry over");
      await page.close();
      evidence.stale = { workflow: flow.id, plannerRequests: plannerRequests(from).length, refused: [refused.ok, general.ok] };
      await rpc("workflow.control", { id: flow.id, action: "pause" });
    }
    // An incomplete plan: one repair request, then only the reason and the paths that need no finished plan.
    {
      const broken = plans();
      broken.parallel.branches[2].covers = ["AC9"];
      const { planner, flow, from } = await start("incomplete", [note({ designPlans: broken }), note({ designPlans: broken }), note({})]);
      await waitFor("repair request", async () => plannerRequests(from).some(r => r.request.includes("두 실행안을 저장하지 못했습니다")), 60000);
      await waitFor("second incomplete submission handled", async () => plannerRequests(from).length >= 2, 60000);
      await new Promise(done => setTimeout(done, 4000));
      assert(plannerRequests(from).filter(r => r.request.includes("두 실행안을 저장하지 못했습니다")).length === 1, "the repair was asked more than once");
      const page = await browser.page(planner, 390);
      await page.getByText("요구에 없는 ID AC9", { exact: false }).first().waitFor();
      assert(JSON.stringify(await page.getByRole("button").allInnerTexts()) === JSON.stringify(["단일개발", "논의로 마침"]), "unfinished plans were offered");
      await page.screenshot({ path: join(root, "design-plans-incomplete-390.png"), fullPage: true });
      await page.close();
      evidence.incomplete = { workflow: flow.id, plannerRequests: plannerRequests(from).length, issue: (await viewOf(flow.id)).designPlans.issue };
    }
  } finally {
    writeFileSync(control, JSON.stringify({ mode: "text", text: "2" }));
    await browser.close();
  }
  return evidence;
}
