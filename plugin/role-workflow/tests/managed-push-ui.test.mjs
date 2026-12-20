import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";

test(
  "AC-107/B-1/R-2: archive UI explains preserved worktrees; managed push previews approval and offers read-only recovery",
  { timeout: 120000 },
  async (t) => {
    const root = path.resolve(import.meta.dirname, "..");
    const bundle = await build({
      stdin: {
        contents: `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Dashboard } from './client/dashboard';
import contribute from './index.client';
import { settingsSchema, workflowViewSchema } from './shared/contracts';
const target={repository:'/example/repo',remote:'origin',remoteUrl:'https://example.com/repo.git',branch:'main',commit:'a'.repeat(40),exitCode:null,verified:null,startedAt:null,finishedAt:null,error:''};
const flow=workflowViewSchema.parse({id:'task',number:1,title:'승인 대기 작업',cwd:'/example/repo',mode:'general',status:'active',phase:'plan',cycles:0,turns:0,updatedAt:'2026-10-15',progress:'done',planAgentId:'planner',executeAgentId:null,planGeneration:1,executeGeneration:0,planCompactions:0,executeCompactions:0,planUsage:null,executeUsage:null,detail:'구현과 검증 완료',artifactNotice:'푸시 결과를 확인하지 못했습니다.',verification:[{command:'npm test',cwd:'/example/repo',commit:'a'.repeat(40),exitCode:0,logPath:'/private/test.log',criterion:'관련 회귀 검사 통과',checkedAt:'2026-10-15',state:'matched',detail:'검증 대상 일치'}]});
const state={settings:settingsSchema.parse({}),projects:{},workflows:[flow],archives:[],error:null,devices:0,
 runtimeCopy:{state:'drift',root:'/example/runtime',branch:'topic',dirty:1,ahead:2,worktrees:1,reasons:['branch','dirty','ahead','worktrees']}};
window.__calls=[];window.__slash={};window.__failure=false;window.__state=state;
window.__rpc={
 'workflow.status':async()=>structuredClone(state),
 'workflow.configure':async()=>state.settings,
 'workflow.forget-project':async()=>({ok:true}),
 'workflow.control':async()=>({ok:true,status:'active',detail:''}),
 'workflow.repositories':async()=>({repositories:[]}),
 'workflow.test-notification':async()=>({ok:true,tokens:0,status:null,error:null}),
 'workflow.models':async()=>({models:[],error:null}),
 'workflow.archive-finished':async input=>{window.__calls.push(structuredClone({name:'archive',input}));return {rows:[],archivedIds:[],errors:[],blocked:[{id:'blocked',number:7,title:'미정리 작업',reason:'푸시 전 작업의 따로 작업 공간은 자동 정리하지 않습니다. 필요하면 커밋을 확인한 뒤 Paseo에서 직접 보관하세요(무시된 파일과 커밋하지 않은 파일은 지워집니다).'}]};},
 'workflow.push-prepare':async input=>{window.__calls.push(structuredClone({name:'prepare',input})); if(flow.managedPush)flow.pushHistory.unshift(flow.managedPush);flow.managedPush={id:crypto.randomUUID(),workflowId:flow.id,epoch:0,state:'prepared',createdAt:'2026-10-15T00:00:00Z',updatedAt:'2026-10-15T00:00:00Z',approvedAt:null,targets:[structuredClone(target)],error:''};return structuredClone(flow.managedPush);},
 'workflow.push-execute':async input=>{window.__calls.push(structuredClone({name:'execute',input}));if(window.__failure)throw Error('connection lost: private raw process log');await new Promise(resolve=>{window.__resolveExecute=resolve});flow.managedPush={...flow.managedPush,state:'pushed',approvedAt:'2026-10-15T00:01:00Z',targets:[{...target,exitCode:0,verified:true}]};return structuredClone(flow.managedPush);},
 'workflow.push-recheck':async input=>{window.__calls.push(structuredClone({name:'recheck',input}));flow.managedPush={...flow.managedPush,state:window.__recheckState??'unknown',error:'원격 반영을 확인하지 못했습니다.'};return structuredClone(flow.managedPush);}
};
const rpc=(contract,input)=>window.__rpc[contract.name](input);
const noop=()=>()=>{};
contribute({rpc,paseo:{agents:{list:async()=>({subscription:{subscribe:()=>{}}})}},addTimelineTransformer:noop,addTimelineRenderer:noop,addSlashCommand:command=>{window.__slash[command.name]=command;return ()=>{};},addScreen:noop,addSidebarHeaderItem:noop,addCommandCenterItem:noop,openScreen:input=>{window.__surface=input.screenId;}});
window.__invokePush=()=>window.__slash.push.onSubmit({agent:{id:'planner'},rpc});
const colors={foreground:'#111',foregroundMuted:'#555',border:'#bbb',surface0:'#fff',surface1:'#eee',surface2:'#ddd',statusDanger:'#b00',statusSuccess:'#070'};
createRoot(document.getElementById('root')).render(<Dashboard theme={{colors}} host={{id:'test',label:'test'}} layout={{compact:false,platform:'web'}}/>);
`,
        resolveDir: root,
        loader: "tsx",
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      jsx: "automatic",
      alias: { "react-native": "react-native-web" },
      plugins: [
        {
          name: "fake-plugin-sdk",
          setup(builder) {
            builder.onResolve(
              { filter: /^@getpaseo\/plugin(?:\/client(?:\/react-native|\/ui)?)?$/ },
              ({ path: modulePath }) => ({ path: modulePath, namespace: "sdk" }),
            );
            builder.onLoad({ filter: /.*/, namespace: "sdk" }, ({ path: modulePath }) => {
              let contents = "export const useRpc=contract=>window.__rpc[contract.name];";
              if (modulePath === "@getpaseo/plugin") contents = "export const defineRpc=x=>x;";
              // The host provides the UI kit at runtime; the published module is types only.
              else if (modulePath.endsWith("/ui")) contents = "export const SidebarRow=()=>null;";
              else if (modulePath.endsWith("/react-native"))
                contents = 'export {ScrollView,TextInput} from "react-native-web";';
              return { loader: "js", resolveDir: root, contents };
            });
          },
        },
      ],
    });
    const server = createServer((request, response) => {
      response.setHeader(
        "Content-Type",
        request.url === "/bundle.js" ? "application/javascript" : "text/html",
      );
      response.end(
        request.url === "/bundle.js"
          ? bundle.outputFiles[0].text
          : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>',
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    // Exercise the approval flow with the array methods missing on older mobile engines.
    await page.addInitScript(() => {
      delete Array.prototype.toSorted;
      delete Array.prototype.findLast;
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByTestId("workflow-task").getByText(/repo #01 승인 대기 작업/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__calls), []);
    await t.test("AT-RG-05: only drift displays the runtime path, causes and recovery", async () => {
      const warning = page.getByTestId("runtime-copy-warning");
      await warning.waitFor();
      const displayed = await warning.textContent();
      for (const text of ["/example/runtime", "topic 브랜치", "추적 파일 1개", "origin/main에 없는 커밋 2개",
        "연결 worktree 1개", "개발 원본에서 수정해 푸시", "공식 자동 업데이트", "남은 변경은 되돌리세요"])
        assert.ok(displayed.includes(text), text);
      for (const next of ["ok", "unknown"]) {
        await page.evaluate((value) => { window.__state.runtimeCopy.state = value; }, next);
        await warning.waitFor({ state: "detached" });
        assert.equal(await warning.count(), 0);
        if (next === "ok") {
          await page.evaluate(() => { window.__state.runtimeCopy.state = "drift"; });
          await warning.waitFor();
        }
      }
    });
    await page.getByTestId("workflow-archive-preview").click();
    await page.getByText("푸시 전 작업의 따로 작업 공간은 자동 정리하지 않습니다. 필요하면 커밋을 확인한 뒤 Paseo에서 직접 보관하세요(무시된 파일과 커밋하지 않은 파일은 지워집니다).", { exact: true }).waitFor();
    await page.getByText("#7 미정리 작업", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("workflow-archive-apply").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__calls), [{ name: "archive", input: { apply: false, ids: [] } }]);
    await page.evaluate(() => { window.__calls = []; });
    const panel = page.getByTestId("managed-push-task");
    await panel
      .getByText("푸시할 대상을 확인하고 승인하면 앱이 실행 결과를 기록합니다.", { exact: true })
      .waitFor();
    assert.equal(await page.getByTestId("managed-push-execute-task").count(), 0);
    await panel.getByText("판정: 판정 없음", { exact: true }).waitFor();
    await panel
      .getByText("검증 완료 판정이 없습니다. 푸시 전 확인하세요.", { exact: true })
      .waitFor();
    await page.evaluate(() => window.__invokePush());
    await page.getByTestId("managed-push-execute-task").waitFor();
    assert.deepEqual(await page.evaluate(() => window.__calls.map((call) => call.name)), [
      "prepare",
    ]);
    assert.equal(await page.evaluate(() => window.__surface), "workflow");
    await panel.getByText(`커밋: ${"a".repeat(40)}`, { exact: true }).waitFor();
    await panel.getByText("원격: origin · https://example.com/repo.git", { exact: true }).waitFor();
    await panel.getByText("npm test", { exact: true }).waitFor();
    assert.ok(!(await panel.textContent()).includes("/private/test.log"));
    assert.equal(
      await page.getByTestId("managed-push-execute-task").isEnabled(),
      true,
      "missing verdict is nonblocking",
    );
    // AT-PS-06: exercise the actual approval component at desktop and phone widths.
    await page.evaluate(() => {
      const target = window.__state.workflows[0].managedPush.targets[0];
      window.__state.workflows[0].mode = "federated";
      target.snapshot = { developmentCommit: "b".repeat(40) };
      target.snapshotTree = "c".repeat(40);
    });
    await panel.getByText(`공개 커밋: ${"a".repeat(40)}`, { exact: true }).waitFor();
    await panel.getByText(`대응 개발 커밋: ${"b".repeat(40)}`, { exact: true }).waitFor();
    await panel.getByText(`동일 tree 검증: ${"c".repeat(40)}`, { exact: true }).waitFor();
    const policy = panel.getByText("공개 스냅샷 · 개발 checkout·worktree·증거 유지 · ff-only/자동 정리 없음", { exact: true });
    const screenshots = process.env.SNAPSHOT_UI_EVIDENCE;
    if (screenshots) await mkdir(screenshots, { recursive: true });
    for (const [label, width] of [["wide", 1280], ["narrow", 390]]) {
      await page.setViewportSize({ width, height: 1000 });
      await policy.scrollIntoViewIfNeeded();
      assert.equal(await policy.isVisible(), true);
      assert.equal(await panel.getByText(`대응 개발 커밋: ${"b".repeat(40)}`, { exact: true }).isVisible(), true);
      if (screenshots) await page.screenshot({ path: path.join(screenshots, `approval-${label}.png`), fullPage: true });
    }
    await page.evaluate(() => {
      window.__state.workflows[0].managedPush.state = "failed";
      window.__state.workflows[0].managedPush.error = "스냅샷 tree 검증 실패. 새 후보와 승인을 준비하세요.";
    });
    await panel.getByText("스냅샷 tree 검증 실패. 새 후보와 승인을 준비하세요.", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("managed-push-execute-task").count(), 0);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, "approval-narrow-error.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.evaluate(() => {
      window.__state.workflows[0].mode = "general";
      window.__state.workflows[0].managedPush.state = "prepared";
      window.__state.workflows[0].managedPush.error = "";
      delete window.__state.workflows[0].managedPush.targets[0].snapshot;
      delete window.__state.workflows[0].managedPush.targets[0].snapshotTree;
    });
    await panel.getByText(`커밋: ${"a".repeat(40)}`, { exact: true }).waitFor();
    await page.evaluate(() => {
      window.__state.workflows[0].managedPush.targets[0].publicIntegration = {
        developmentCommit: "d".repeat(40), publicBase: "e".repeat(40),
      };
    });
    // REQ-12.AC-02c: an old record naming the retired public integration still renders as an ordinary commit row.
    await page.waitForTimeout(3500); // one status poll picks up the old record
    await panel.getByText(`커밋: ${"a".repeat(40)}`, { exact: true }).waitFor();
    assert.equal(await panel.getByText(`공개 기준 커밋: ${"e".repeat(40)}`, { exact: true }).count(), 0);
    assert.equal(await panel.getByText(`대응 개발 커밋: ${"d".repeat(40)}`, { exact: true }).count(), 0);
    await page.evaluate(() => { delete window.__state.workflows[0].managedPush.targets[0].publicIntegration; });
    await page.setViewportSize({ width: 1280, height: 1000 });
    for (const status of ["부분 완료", "미완료", "판정 불일치", "완료"]) {
      await page.evaluate((judgement) => {
        window.__state.workflows[0].verdict = {
          status: judgement,
          path: "docs/task/verdict.md",
          condition: "교차 모델",
          recordedAt: "2026-11-01",
          reason: judgement === "판정 불일치" ? "판정 보고 경로 없음" : "",
        };
      }, status);
      await panel.getByText(`판정: ${status}`, { exact: true }).waitFor();
      await panel.getByText("검증 조건: 교차 모델", { exact: true }).waitFor();
      await panel.getByText("판정 보고: docs/task/verdict.md", { exact: true }).waitFor();
      assert.equal(
        await panel
          .getByText("검증 완료 판정이 없습니다. 푸시 전 확인하세요.", { exact: true })
          .count(),
        status === "완료" ? 0 : 1,
      );
      assert.equal(
        await page.getByTestId("managed-push-execute-task").isEnabled(),
        true,
        "judgement must not change approval availability",
      );
    }
    await page.getByTestId("managed-push-execute-task").evaluate((element) => {
      element.click();
      element.click();
    });
    assert.equal(
      await page.evaluate(() => window.__calls.filter((call) => call.name === "execute").length),
      1,
    );
    assert.equal(
      await page.evaluate(
        () => window.__calls.find((call) => call.name === "execute").input.approved,
      ),
      true,
    );
    await page.evaluate(() => window.__resolveExecute());
    await panel.getByText("[PUSH] 원격 반영 확인", { exact: true }).waitFor();

    await page.getByTestId("managed-push-prepare-task").click();
    await page.getByTestId("managed-push-execute-task").waitFor();
    await panel.getByText("이전 푸시 기록", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.__failure = true;
    });
    await page.getByTestId("managed-push-execute-task").click();
    await panel.getByText(/요청 결과를 확인하지 못했습니다/).waitFor();
    assert.equal(await page.getByTestId("managed-push-execute-task").count(), 0);
    assert.equal(await page.getByTestId("managed-push-prepare-task").count(), 0);
    await page.getByTestId("managed-push-recheck-task").click();
    await panel.getByText("푸시 결과 확인 필요", { exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => window.__calls.filter((call) => call.name === "execute").length),
      2,
    );
    assert.equal(
      await page.evaluate(() => window.__calls.filter((call) => call.name === "recheck").length),
      1,
    );
    assert.ok(!(await panel.textContent()).includes("private raw"));
    assert.equal(await page.getByTestId("managed-push-execute-task").count(), 0);
    assert.equal(await page.getByTestId("managed-push-prepare-task").count(), 0);
    await page.evaluate(() => {
      window.__recheckState = "failed";
    });
    await page.getByTestId("managed-push-recheck-task").click();
    await panel.getByText("푸시 실패", { exact: true }).waitFor();
    await panel.getByText("원격 반영을 확인하지 못했습니다.", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("managed-push-execute-task").count(), 0);
    await page.getByTestId("managed-push-prepare-task").click();
    await page.getByTestId("managed-push-execute-task").waitFor();
    await page.evaluate(() => {
      window.__state.workflows[0].managedPush = null;
    });
    await page.getByTestId("managed-push-execute-task").waitFor({ state: "detached" });
    await panel.getByText("이전 푸시 기록", { exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => window.__calls.filter((call) => call.name === "execute").length),
      2,
    );
    await page.evaluate(() => {
      window.__state.workflows[0].mode = "general";
      window.__state.workflows[0].generalAgent = {
        provider: "codex",
        model: "chosen",
        thinking: "high",
      };
    });
    await page
      .getByTestId("workflow-task")
      .getByText("Codex · chosen · high", { exact: true })
      .waitFor();
    await t.test("U3: a contract 12 self-checked task says so and shows its scope warning", async () => {
      const scope = page.getByTestId("push-scope-warning");
      const selfCheck = page.getByTestId("push-self-check-task");
      assert.equal(await scope.count(), 0);
      assert.equal(await selfCheck.count(), 0);
      await page.evaluate(() => {
        Object.assign(window.__state.workflows[0], {
          contract: 12,
          mode: "federated",
          startChoice: { version: 12, method: "parallel", build: null, model: { provider: "codex", model: "chosen", thinking: "high" },
            review: null, placement: "wait", scope: "범위", requestId: "task" },
          // The server stores the finished sentence with its prefix; the panel shows it once as stored.
          scopeWarning: "범위 경고: src/outside.ts: 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다.",
        });
      });
      await scope.waitFor();
      assert.equal(await scope.textContent(), "범위 경고: src/outside.ts: 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다.");
      assert.equal(await selfCheck.textContent(), "자체 점검 · 독립 검증 없음");
      // The row title names the contract 12 method instead of the stored mode.
      assert.ok((await page.getByTestId("workflow-task").textContent()).includes("병렬개발 · "));
      assert.ok(!(await page.getByTestId("workflow-task").textContent()).includes("연합개발"));
      await page.evaluate(() => {
        window.__state.workflows[0].scopeWarning = "범위 확인 불가: 시작 지시 때의 Git 기준과 비교하지 못했습니다.";
      });
      await page.getByText("범위 확인 불가: 시작 지시 때의 Git 기준과 비교하지 못했습니다.", { exact: true }).waitFor();
      await page.evaluate(() => {
        const w = window.__state.workflows[0];
        delete w.scopeWarning;
        w.startChoice = { ...w.startChoice, method: "cross", build: "single" };
      });
      await scope.waitFor({ state: "detached" });
      await selfCheck.waitFor({ state: "detached" });
      assert.ok((await page.getByTestId("workflow-task").textContent()).includes("교차개발 · 단일모델구현 · "));
    });
    await t.test("U4: review gaps warn above the approval without changing it", async () => {
      const gaps = page.getByTestId("push-review-gaps");
      const tail = ". 변경본을 직접 확인한 뒤 승인하세요.";
      const plan = "첫 계획 검증 없음: 검증 담당을 쓸 수 없어 검증 없이 계속합니다: 모델 없음";
      const followUp = "후속 계획 세대 2 검증 없이 전달: 사용자가 검증 없이 전달을 골랐습니다.";
      // Without the view field the panel is as before (the earlier steps ran with no field at all).
      assert.equal(await gaps.count(), 0);
      await page.evaluate((text) => { window.__state.workflows[0].reviewGaps = [text]; }, plan);
      await gaps.waitFor();
      assert.equal(await gaps.textContent(), `검증 기록 없음: ${plan}${tail}`);
      assert.equal(await gaps.getAttribute("role"), "alert");
      await page.evaluate((text) => { window.__state.workflows[0].reviewGaps = [text]; }, followUp);
      await page.getByText(`검증 기록 없음: ${followUp}${tail}`, { exact: true }).waitFor();
      // Five records: the newest three first, the rest counted.
      const five = [plan, followUp, "후속 계획 세대 3 검증 없이 전달: 한도", "후속 계획 세대 4 검증 없이 전달: 차단", "후속 계획 세대 5 검증 없이 전달: 멈춤"];
      await page.evaluate((list) => {
        Object.assign(window.__state.workflows[0], {
          reviewGaps: list,
          startChoice: { ...window.__state.workflows[0].startChoice, method: "parallel", build: null },
          scopeWarning: "범위 경고: src/outside.ts: 어느 갈래 담당 파일이나 sharedFiles에도 속하지 않습니다.",
        });
      }, five);
      const expected = `검증 기록 없음: ${five[4]} / ${five[3]} / ${five[2]} 외 2건${tail}`;
      await page.getByText(expected, { exact: true }).waitFor();
      // Shown together with the other warnings.
      await page.getByTestId("push-scope-warning").waitFor();
      assert.equal(await page.getByTestId("push-self-check-task").textContent(), "자체 점검 · 독립 검증 없음");
      // Prepare a target: the warning sits before the approval button, which stays enabled.
      await page.evaluate(() => { window.__failure = false; window.__calls = []; });
      await page.getByTestId("managed-push-prepare-task").click();
      const approve = page.getByTestId("managed-push-execute-task");
      await approve.waitFor();
      assert.equal(await gaps.textContent(), expected);
      assert.ok(await page.evaluate(() => {
        const warning = document.querySelector('[data-testid="push-review-gaps"]');
        const button = document.querySelector('[data-testid="managed-push-execute-task"]');
        return !!(warning.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
      }), "warning precedes the approval button");
      assert.equal(await approve.isEnabled(), true, "review gaps must not change approval availability");
      const requestId = await page.evaluate(() => window.__state.workflows[0].managedPush.id);
      await approve.click();
      await page.waitForFunction(() => window.__calls.some((call) => call.name === "execute"));
      assert.deepEqual(await page.evaluate(() => window.__calls.filter((call) => call.name === "execute").map((call) => call.input)),
        [{ id: "task", requestId, approved: true }]);
      await page.evaluate(() => window.__resolveExecute());
      await panel.getByText("[PUSH] 원격 반영 확인", { exact: true }).waitFor();
      await page.evaluate(() => {
        const w = window.__state.workflows[0];
        delete w.reviewGaps;
        delete w.scopeWarning;
      });
      await gaps.waitFor({ state: "detached" });
    });
    assert.deepEqual(errors, []);
  },
);
