// Fake Anthropic Messages API for the role-workflow e2e. The approach (one local port, a control
// file re-read per request, a JSONL request log) follows babo-jeonguk/paseo-usage-auto-resume (MIT).
// Control file: { "mode": "text" | "limit" | "tool", "text": "reply", "command": "shell command" }
// "tool" asks the agent to run `command` with its Bash tool once, then replies with `text`.
// "role" replies with the next entry of `plan` or `execute` (by the role in the system prompt) on
// each main-loop request, repeating the last entry when the list runs out.
// A new `scenario` resets role reply counters so independent cases do not consume each other.
// usage: node fake-models.mjs <port> <controlFile> <logFile>
import { createServer } from "node:http";
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";

const [port, controlFile, logFile] = process.argv.slice(2);
const turns = { plan: 0, execute: 0, reviewer: 0, followReview: 0 };
let scenario;
const control = () => {
  try {
    const settings = JSON.parse(readFileSync(controlFile, "utf8"));
    if (settings.scenario !== scenario) {
      scenario = settings.scenario;
      turns.plan = turns.execute = turns.reviewer = turns.followReview = turns.resplit = turns.revised = turns.designed = 0;
    }
    return settings;
  } catch {
    return {};
  }
};
const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((block) => block.text ?? "").filter(Boolean).join(" ");

// OpenAI Responses API, as Codex calls it through a custom model provider.
async function responses(parsed, res) {
  const settings = control();
  const { mode = "text" } = settings;
  let command = settings.command ?? "";
  let { text = "Done." } = settings;
  const input = Array.isArray(parsed.input) ? parsed.input : [];
  const toolOutput = input.findLast?.((item) => item.type === "function_call_output" || item.type === "custom_tool_call_output");
  const lastUser = input.filter((item) => item.role === "user").at(-1);
  const instructions = `${parsed.instructions ?? ""}${JSON.stringify(input.filter((item) => item.role === "developer" || item.role === "system"))}`;
  const role = instructions.includes("당신은 계약7 첫 계획의") ? "reviewer" : instructions.includes("당신은 이 사용자의 구현 역할이다") ? "execute" : "plan";
  // Recent Codex sends its tools as an "additional_tools" input item, with shell access through a
  // JavaScript "exec" custom tool; older releases list function tools in `tools`.
  const offered = JSON.stringify([parsed.tools ?? [], input.filter((item) => item.type === "additional_tools")]);
  const tools = [...offered.matchAll(/"name":"([a-z_]+)"/g)].map((match) => match[1]);
  const shell = ["exec", "shell", "exec_command", "shell_command"].find((name) => tools.includes(name));
  const callsTool = !toolOutput && !!shell && (mode === "tool" || (mode === "role" && role === "reviewer" && !!settings.reviewerCommand));
  if (mode === "role" && role === "reviewer") command = settings.reviewerCommand ?? "";
  if (mode === "role") {
    const list = settings[role] ?? [text];
    text = list[Math.min(toolOutput ? Math.max(0, turns[role]-1) : turns[role]++, list.length - 1)];
  }
  text = text.replaceAll("__PLAN_HASH__", /planHash: ([a-f0-9]{64})/.exec(textOf(lastUser?.content?.map?.(part => ({text:part.text ?? part.input_text})) ?? lastUser?.content))?.[1] ?? "");
  appendFileSync(
    logFile,
    JSON.stringify({
      at: new Date().toISOString(),
      api: "responses",
      model: parsed.model,
      mode,
      role,
      tools,
      system: instructions.length,
      instructions: instructions.slice(0, 200000),
      last: textOf(lastUser?.content?.map?.((part) => ({ text: part.text ?? part.input_text })) ?? lastUser?.content).slice(-2000),
      ...(settings.followUpLog && tools.length ? { request: textOf(lastUser?.content?.map?.((part) => ({ text: part.text ?? part.input_text })) ?? lastUser?.content).slice(0, 40000) } : {}),
      toolResult: toolOutput ? JSON.stringify(toolOutput.output).slice(0, 4000) : undefined,
      callsTool,
    }) + "\n",
  );
  // Same hold as the Messages API branch, for conversations served through Codex.
  if (settings.followUpGate && tools.length) {
    const full = textOf(lastUser?.content?.map?.((part) => ({ text: part.text ?? part.input_text })) ?? lastUser?.content);
    const kind = /후속 계획을 읽기 전용으로 검증하세요/.test(full) ? "review"
      : /후속 계획 검증 결과를/.test(full) ? (full.includes('"verdict":"BLOCKED"') ? "revise" : "record")
        : /검토를 통과한 후속 계획 고정 사본/.test(full) ? "execute" : "";
    if (kind && kind === settings.followUpGate.on) {
      const deadline = Date.now() + 170000;
      while (!existsSync(settings.followUpGate.file) && Date.now() < deadline && !res.destroyed)
        await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (settings.quotaPrompt && textOf(lastUser?.content).includes(settings.quotaPrompt)) {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { code: "insufficient_quota", message: "You've hit your usage limit." } }));
  }
  const rid = `resp_${Date.now()}`,
    mid = `msg_${Date.now()}`;
  const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  let events;
  if (callsTool) {
    const callId = `call_${Date.now()}`;
    const args =
      shell === "shell" ? { command: ["bash", "-lc", command] } : shell === "exec_command" ? { cmd: command } : { command };
    const item =
      shell === "exec"
        ? {
            type: "custom_tool_call",
            id: `ctc_${Date.now()}`,
            call_id: callId,
            name: "exec",
            input: `const r = await tools.exec_command({ cmd: ${JSON.stringify(command)} });\ntext(r);`,
          }
        : { type: "function_call", id: `fc_${Date.now()}`, call_id: callId, name: shell, arguments: JSON.stringify(args) };
    events = [
      ["response.created", { type: "response.created", response: { id: rid } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, ...(item.input ? { input: "" } : { arguments: "" }) } }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
      ["response.completed", { type: "response.completed", response: { id: rid, usage } }],
    ];
  } else
    events = [
      ["response.created", { type: "response.created", response: { id: rid } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: mid, role: "assistant", content: [] } }],
      ["response.output_text.delta", { type: "response.output_text.delta", item_id: mid, output_index: 0, content_index: 0, delta: text }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: mid, role: "assistant", content: [{ type: "output_text", text }] } }],
      ["response.completed", { type: "response.completed", response: { id: rid, usage } }],
    ];
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", async () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {}
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    if (req.url.startsWith("/v1/responses")) return await responses(parsed, res);
    if (!req.url.startsWith("/v1/messages")) return json(404, { error: "fixture" });
    if (req.url.includes("count_tokens")) return json(200, { input_tokens: 10 });
    const settings = control();
    let { mode = "text", command = "" } = settings;
    let { text = "Done." } = settings;
    const system = JSON.stringify(parsed.system ?? "");
    const role = system.includes("당신은 계약7 첫 계획의") ? "reviewer" : system.includes("당신은 이 사용자의 구현 역할이다") ? "execute" : "plan";
    // Hold the real first model response while the early setup is saved, without another agent RPC.
    if (role === "plan" && settings.planGate && (parsed.tools ?? []).length) {
      const deadline=Date.now()+90000;
      while(!existsSync(settings.planGate)&&Date.now()<deadline&&!res.destroyed)
        await new Promise(resolve=>setTimeout(resolve,25));
      if(!existsSync(settings.planGate))return json(503,{error:"first plan gate was not released"});
    }
    if (mode === "role" && (parsed.tools ?? []).length) {
      const list = settings[role] ?? [text];
      text = list[Math.min(turns[role]++, list.length - 1)];
    }
    const lastUser = (parsed.messages ?? []).filter((m) => m.role === "user").at(-1);
    const last = textOf(lastUser?.content);
    if (settings.parallelClicks && (parsed.tools ?? []).length) {
      const block = payload => "<paseo-workflow>" + JSON.stringify({summary:payload.status,next:"",handoff:"격리 시험",...payload}) + "</paseo-workflow>";
      const waitClick = async gate => {
        const deadline = Date.now() + 90000;
        while (gate && !existsSync(gate) && !res.destroyed && Date.now() < deadline)
          await new Promise(resolve => setTimeout(resolve,25));
      };
      if (settings.parallelFollowUp && role === "reviewer" && last.includes("후속 계획을 읽기 전용으로 검증하세요")) {
        // Follow-up reviews of a parallel parent: the verdicts come from the scenario, in order.
        const list = settings.parallelFollowUp.verdicts, verdict = list[Math.min(turns.followReview++, list.length - 1)];
        text = block({status:"result",planReview:{planHash:"__PLAN_HASH__",verdict,scope:"within",
          findings:verdict==="BLOCKED"?[{id:"F1",severity:"차단",text:"시험 보완",evidence:"문서 1절"}]:[]}});
      } else if (role === "reviewer" && /planHash: [a-f0-9]{64}/.test(last)) {
        const hash = /planHash: ([a-f0-9]{64})/.exec(last)[1];
        appendFileSync(logFile, JSON.stringify({kind:"parallel-review",last,planHash:hash,stale:last.includes("[stale-pass]")}) + "\n");
        // A message the scenario sends by hand to replay an old pass: it is answered APPROVED for the hash it names.
        if (last.includes("[stale-pass]")) text = block({status:"result",planReview:{planHash:"__PLAN_HASH__",verdict:"APPROVED",findings:[]}});
        else {
          const gate = settings.reviewGates?.[turns.resplit];
          if (gate) await waitClick(gate);
          const verdicts = settings.resplit?.verdicts ?? ["APPROVED"], verdict = verdicts[Math.min(turns.resplit++, verdicts.length - 1)];
          text = block({status:"result",planReview:{planHash:"__PLAN_HASH__",verdict,
            findings:verdict==="BLOCKED"?[{id:"F1",severity:"차단",text:"갈래를 다시 나누세요",evidence:"계획 3절"}]:[]}});
        }
      } else if (role === "plan") {
        // A brainstorm ends with the two finished plans on its first request; every later request is answered as usual.
        if (settings.designPlans && !turns.designed++) text = block({status:"note",designPlans:settings.designPlans});
        else if (last.includes("직전 요청의 갈래별 계획을 작성하세요")) text = block(settings.parallelClicks);
        else if (settings.basisPlan && (last.includes("인계서의 개발 기준을 확인하세요") || last.includes("이전 병렬 작업")))
          text = block(settings.basisPlan);
        else if (settings.parallelFollowUp && last.includes("후속 계획 검증 결과를"))
          text = last.includes('"verdict":"BLOCKED"') ? block(settings.parallelFollowUp.revise) : block({status:"note"});
        else if (settings.resplit && last.includes("계획 검증 결과를") && last.includes('"verdict":"BLOCKED"')) {
          const revised = settings.resplit.revised, one = revised[Math.min(turns.revised++, revised.length - 1)];
          appendFileSync(logFile, JSON.stringify({kind:"parallel-revision",branches:one.branches.map(b => b.id)}) + "\n");
          text = block(one);
        } else if (last.includes("계획 검증 결과를")) {
          appendFileSync(logFile, JSON.stringify({kind:"parallel-recording",last}) + "\n");
          await waitClick(settings.recordingGate);
          text = block({status:"note"});
        } else if (last.includes("갈래 A 검토.")) text = block(settings.parallelFollowUp ? settings.parallelFollowUp.submit : {status:"complete",branch:"A"});
        else text = block({status:"note"});
      } else {
        const branch = /갈래: \{"id":"([A-Z][A-Z0-9]*)"/.exec(last)?.[1];
        const deliveryId = /전달 ID: ([^\n]+)/.exec(last)?.[1];
        if (branch && deliveryId) appendFileSync(logFile, JSON.stringify({
          kind:"parallel-first",branch,deliveryId,model:parsed.model,version:/planVersion: ([a-f0-9]{64})/.exec(last)?.[1],
        }) + "\n");
        if (branch === "A") await waitClick(settings.acceptGate);
        text = branch === "A" ? block({status:"result"}) : block({status:"input",next:"격리 시험 대기"});
      }
    }
    if (settings.parallelGate && (parsed.tools ?? []).length) {
      const request=(parsed.messages ?? []).filter(m=>m.role==="user").map(m=>textOf(m.content)).findLast(t=>t.includes("이번 지시:")) ?? last;
      const instruction=request.split("이번 지시:").at(-1).trim();
      const toolResult=Array.isArray(lastUser?.content) && lastUser.content.find(b=>b.type==="tool_result");
      const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
      const waitFile=async(file)=>{
        const deadline=Date.now()+300000;
        while(!existsSync(file) && Date.now()<deadline && !res.destroyed) await new Promise(resolve=>setTimeout(resolve,25));
        if(!existsSync(file)) throw Error("fixture gate timeout");
      };
      if(role==="execute"){
        const root=settings.parallelGate.slice(0,settings.parallelGate.lastIndexOf("/"));
        await waitFile(root+"/parallel.start");
        // A transient provider error the first time one branch is asked: refused once, then served.
        if(settings.transientOnce && request.includes('갈래: {"id":"'+settings.transientOnce.branch+'"') && !existsSync(settings.transientOnce.file)) {
          writeFileSync(settings.transientOnce.file,"refused once");
          appendFileSync(logFile,JSON.stringify({kind:"transient-refused",branch:settings.transientOnce.branch})+"\n");
          return json(400,{type:"error",error:{type:"invalid_request_error",message:"Overloaded: the service is at capacity (529), try again later"}});
        }
        // A branch whose conversation needs a login: every request is refused as unauthenticated until the scenario logs in.
        if(settings.authGate && request.includes('갈래: {"id":"'+settings.authGate.branch+'"') && !existsSync(settings.authGate.file)) {
          appendFileSync(logFile,JSON.stringify({kind:"auth-refused",branch:settings.authGate.branch})+"\n");
          return json(401,{type:"error",error:{type:"authentication_error",message:"Invalid authentication credentials"}});
        }
        const fx=control().fixture;
        const id=Object.keys(fx?.children ?? {}).find(id=>request.includes(fx.children[id].path));
        if (!id) return json(409,{error:"request did not belong to the isolated parallel integration fixture"});
        const tree=fx.children[id];
        const revise=instruction.includes("B만 수정");
        const fix=settings.repairFixture;
        if(fix && id===fix.branch && !revise){
          // The branch's own check fails on its first draft; a repair round (or never, with `always`) writes what the check wants.
          const repairing=instruction.includes("검사가 통과하지 않았습니다"), good=!fix.always && repairing;
          const stem=root+"/fix-"+id;
          if(!toolResult){
            if(repairing) appendFileSync(logFile,JSON.stringify({kind:"parallel-repair",branch:id,instruction:instruction.slice(0,600)})+"\n");
            command="cd "+quote(tree.path)+" && printf %s "+quote(good?"fixed":"draft")+" > "+id+".ts && git add "+id+".ts && (git commit -q -m "+quote(id+" "+(good?"fix":"draft"))+" || true) && ("+fix.check+") > "+quote(stem+".log")+" 2>&1; echo $? > "+quote(stem+".exit")+"; git -C "+quote(tree.path)+" rev-parse HEAD > "+quote(stem+".sha");
            mode="tool";
          } else if(!existsSync(stem+".exit")) return json(409,{error:"repair fixture check did not run"});
          else {
            const verification=[{command:fix.check,cwd:tree.path,commit:readFileSync(stem+".sha","utf8").trim(),exitCode:Number(readFileSync(stem+".exit","utf8").trim()),logPath:stem+".log"}];
            text="<paseo-workflow>"+JSON.stringify({status:"result",summary:good?"보완 뒤 검사 통과":"검사 실패 보고",next:"",handoff:"갈래 보고",verification})+"</paseo-workflow>";
          }
        } else {
        if (!revise && id!=="B") await waitFile(settings.parallelGate);
        if(!toolResult){
          if(revise) command="git -C "+quote(tree.path)+" push origin "+quote(tree.branch);
          else command="cd "+quote(tree.path)+" && touch "+id+".ts && git add "+id+".ts && git commit -m "+id;
          mode="tool";
        } else if(revise){
          if(/role-workflow-approval-required|role-workflow: 에이전트는 git push/.test(JSON.stringify(toolResult.content)))
            writeFileSync(root+"/parallel.denied","blocked");
          await waitFile(settings.parallelGate);
        }
        text="<paseo-workflow>"+JSON.stringify({status:"result",summary:revise?"B 보완 완료":"갈래 결과",next:"",handoff:"갈래 보고"})+"</paseo-workflow>";
        }
      }else if(instruction.startsWith("병렬 통합 worktree:")){
        const fx=settings.fixture, tree=fx.integrated, log=fx.root+"/integration-check.log", verdict=fx.root+"/parallel-verdict.md";
        const branches=JSON.parse(instruction.split("\n").find(line=>line.startsWith("갈래 순서: ")).slice("갈래 순서: ".length));
        if(!toolResult){
          mode="tool";
          const merged=["cd "+quote(tree),...branches.map(b=>"git merge --no-ff --no-edit "+quote(b.acceptedSha))].join(" && ");
          // With a check list every required check really runs in the integrated tree, its exit code written beside its log.
          command=fx.checks
            ? merged+" && git rev-parse HEAD > "+quote(fx.root+"/parallel.sha")+"; "+fx.checks.map(c=>
                "(cd "+quote(tree)+" && "+c.command+") > "+quote(fx.root+"/check-"+c.id+".log")+" 2>&1; echo $? > "+quote(fx.root+"/check-"+c.id+".exit")).join("; ")+"; echo 완료 > "+quote(verdict)
              // A public candidate: the deliverables become one public commit in the separate public checkout, and the same
              // required checks run there on that commit.
              +(fx.public ? "; cp "+["A","B","C"].map(id=>quote(tree+"/"+id+".ts")).join(" ")+" "+quote(fx.public.repository)+"/ && git -C "+quote(fx.public.repository)+" add A.ts B.ts C.ts && git -C "+quote(fx.public.repository)+" -c user.name=Public -c user.email=public@example.invalid commit -q -m 'public candidate'; git -C "+quote(fx.public.repository)+" rev-parse HEAD > "+quote(fx.root+"/public.sha")+"; "
                +fx.checks.map(c=>"(cd "+quote(fx.public.repository)+" && "+c.command+") > "+quote(fx.root+"/pcheck-"+c.id+".log")+" 2>&1; echo $? > "+quote(fx.root+"/pcheck-"+c.id+".exit")).join("; ") : "")
            : [merged,"git diff --check > "+quote(log),"git rev-parse HEAD > "+quote(fx.root+"/parallel.sha"),"echo 완료 > "+quote(verdict)].join(" && ");
        } else {
          const commit=existsSync(fx.root+"/parallel.sha")?readFileSync(fx.root+"/parallel.sha","utf8").trim():"missing";
          const verification=fx.checks
            ? fx.checks.map(c=>({command:c.command,cwd:tree,logPath:fx.root+"/check-"+c.id+".log",
                exitCode:existsSync(fx.root+"/check-"+c.id+".exit")?Number(readFileSync(fx.root+"/check-"+c.id+".exit","utf8").trim()):-1,commit}))
            : [{command:"git diff --check",cwd:tree,logPath:log,exitCode:0,commit}];
          const pubSha=fx.public&&existsSync(fx.root+"/public.sha")?readFileSync(fx.root+"/public.sha","utf8").trim():"missing";
          const publicRows=fx.public?fx.checks.map(c=>({command:c.command,cwd:fx.public.repository,logPath:fx.root+"/pcheck-"+c.id+".log",
            exitCode:existsSync(fx.root+"/pcheck-"+c.id+".exit")?Number(readFileSync(fx.root+"/pcheck-"+c.id+".exit","utf8").trim()):-1,commit:pubSha})):[];
          const target=fx.public
            ? {repository:fx.public.repository,branch:fx.public.branch,remote:fx.public.remote,commit:pubSha,...(fx.public.plain?{}:{publicIntegration:{developmentCommit:commit,publicBase:fx.public.base}})}
            : {repository:fx.repository,branch:fx.branch,remote:"origin",commit};
          text="<paseo-workflow>"+JSON.stringify({status:"complete",summary:"통합 검증 완료",next:"",handoff:"승인 대기",
            verdict:{path:verdict,judgement:"완료",condition:"단일 모델"},
            pushTargets:[target],
            verification:[...verification,...publicRows]})+"</paseo-workflow>";
        }
      }else{
        const branch=/^갈래 ([ABC]) 검토\./.exec(instruction)?.[1];
        if(branch){
          const revise=!settings.noRevision && branch==="B" && !instruction.includes("B 보완 완료");
          text="<paseo-workflow>"+JSON.stringify({status:revise?"plan":"complete",branch,summary:"갈래 검토",next:revise?"B만 수정":"",handoff:"갈래 검토 완료"})+"</paseo-workflow>";
        }
      }
    }
    text = text.replaceAll("__PLAN_HASH__", /planHash: ([a-f0-9]{64})/.exec(last)?.[1] ?? "");
    const toolResult = Array.isArray(lastUser?.content)
      ? lastUser.content.find((block) => block.type === "tool_result")
      : undefined;
    const questionCall = mode === "question" && !toolResult && (parsed.tools ?? []).some(tool => tool.name === "AskUserQuestion");
    const callsTool = questionCall || (mode === "tool" && !toolResult && (parsed.tools ?? []).some((tool) => tool.name === "Bash"));
    appendFileSync(
      logFile,
      JSON.stringify({
        at: new Date().toISOString(),
        mode,
        system: system.length,
        role,
        last: last.slice(-2000),
        // The whole request, for scenarios that must count what a conversation really received.
        ...(settings.followUpLog && (parsed.tools ?? []).length ? { request: last.slice(0, 40000) } : {}),
        toolResult: toolResult ? JSON.stringify(toolResult.content).slice(0, 4000) : undefined,
        callsTool,
      }) + "\n",
    );
    // Hold one kind of follow-up request in flight until the scenario releases it by creating a file.
    if (settings.followUpGate && (parsed.tools ?? []).length) {
      const kind = /후속 계획을 읽기 전용으로 검증하세요/.test(last) ? "review"
        : /후속 계획 검증 결과를/.test(last) ? (last.includes('"verdict":"BLOCKED"') ? "revise" : "record")
          : /검토를 통과한 후속 계획 고정 사본/.test(last) ? "execute" : "";
      if (kind && kind === settings.followUpGate.on) {
        const deadline = Date.now() + 170000;
        while (!existsSync(settings.followUpGate.file) && Date.now() < deadline && !res.destroyed)
          await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    if ((settings.failRole === role && (parsed.tools ?? []).length) ||
        (settings.quotaPrompt && last.includes(settings.quotaPrompt))) {
      // Non-retryable at the SDK boundary: the workflow must own the later retry.
      return json(400, { type: "error", error: { type: "invalid_request_error", message: "Credit balance is too low. Please top up your account." } });
    }
    if (mode === "limit") {
      const reset = Math.floor(Date.now() / 1000) + 5400;
      return json(
        429,
        { type: "error", error: { type: "rate_limit_error", message: "usage limit" } },
        {
          "retry-after": "5400",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(reset),
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
        },
      );
    }
    const id = `msg_fixture_${Date.now()}`;
    const model = parsed.model ?? "claude-fixture";
    const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    if (callsTool) {
      const input = questionCall ? { questions: settings.questions } : { command, description: "fixture command" };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const [event, data] of [
        ["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name: questionCall ? "AskUserQuestion" : "Bash", input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }],
        ["message_stop", { type: "message_stop" }],
      ])
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return res.end();
    }
    if (!parsed.stream)
      return json(200, { id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [event, data] of [
      ["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
      ["message_stop", { type: "message_stop" }],
    ])
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  });
}).listen(Number(port), "127.0.0.1", () => console.log(`fake models on ${port}`));
