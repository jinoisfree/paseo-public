import { createServer } from "node:http";
import { build } from "esbuild";
import { chromium } from "playwright";

/** Render the shipped cards and route their SDK RPC calls to the isolated daemon. */
export async function parallelBrowser(pluginDir, rpc) {
  const bundle = await build({
    stdin: {
      resolveDir: pluginDir,
      loader: "tsx",
      contents: `
        import React,{useEffect,useState} from "react";
        import {createRoot} from "react-dom/client";
        import {ModePickerCard} from "./client/mode-picker";
        import {ExecutorPicker,BranchRows} from "./client/executor-picker";
        import {FollowUpCard} from "./client/follow-up-card";
        import {ManagedPushPanel,PushBlockNotice} from "./client/managed-push-panel";
        import {status} from "./shared/contracts";
        import {useRpc} from "@getpaseo/plugin/client";
        let target = new URLSearchParams(location.search).get("agent");
        const theme = { colors:{foreground:"#ddd",foregroundMuted:"#aaa",border:"#555",accent:"#638cff",accentForeground:"#111"} };
        function App() {
          const read = useRpc(status);
          const [workflow, setWorkflow] = useState(null);
          const refresh = () => void read({}).then(r => setWorkflow(r.workflows.find(w => w.planAgentId === target)));
          const openAgent = agent => { target = agent; refresh(); };
          useEffect(() => { refresh(); const timer = setInterval(refresh, 200); return () => clearInterval(timer); }, []);
          if (!workflow) return null;
          if (workflow.mode === "undecided" || workflow.parallel?.firstPlanRequest)
            return <ModePickerCard item={{data:{workflowId:workflow.id}}} theme={theme} />;
          const props={workflow,theme,onChanged:refresh,openAgent};
          const body = workflow.branches?.length ? <BranchRows {...props}/> :
            <ExecutorPicker key={workflow.id+":"+workflow.heldApproval?.id} {...props}/>;
          // The same rule as the dashboard: the push panel only with an approval mark, the reason and way out whenever one is recorded.
          const panel = {text:{color:"#ddd"},muted:{color:"#aaa"},error:{color:"#f88"},title:{color:"#fff",fontWeight:"700"},card:{},row:{flexDirection:"row"},spacing:{marginTop:6},button:{borderWidth:1,borderColor:"#555",padding:4}};
          const push = <>{workflow.parallel?.execution?.approvedTarget ? <ManagedPushPanel workflow={workflow} refresh={async()=>refresh()} styles={panel}/> : null}<PushBlockNotice workflow={workflow} styles={panel}/></>;
          return <>{workflow.followUp ? <FollowUpCard id={workflow.id} view={workflow.followUp} onChanged={refresh}/> : null}{body}{push}</>;
        }
        createRoot(document.getElementById("root")).render(<App/>);
      `,
    },
    bundle:true, write:false, platform:"browser", format:"iife", jsx:"automatic",
    alias:{"react-native":"react-native-web"},
    plugins:[{name:"isolated-daemon",setup(builder) {
      builder.onResolve({filter:/^@getpaseo\/plugin(?:\/client)?$/}, args => ({path:args.path,namespace:"isolated-daemon"}));
      builder.onLoad({filter:/.*/,namespace:"isolated-daemon"}, args => ({contents:args.path.endsWith("/client") ? `
        const handlers = new Map();
        export function useRpc(contract) {
          if (!handlers.has(contract.name)) handlers.set(contract.name, async input => {
            const response = await fetch("/rpc", {method:"POST",body:JSON.stringify([contract.name,input])});
            const result = await response.json();
            if (!response.ok) throw new Error(result.error);
            return result;
          });
          return handlers.get(contract.name);
        }
      ` : "export const defineRpc = value => value;"}));
    }}],
  });
  const server = createServer(async (request,response) => {
    if (request.url === "/rpc") {
      try {
        let json = "";
        for await (const part of request) json += part;
        const [method,input] = JSON.parse(json);
        response.end(JSON.stringify(await rpc(method,input)));
      } catch (error) {
        response.statusCode = 503;
        response.end(JSON.stringify({error:String(error)}));
      }
    } else if (request.url === "/bundle.js") {
      response.setHeader("Content-Type","application/javascript");
      response.end(bundle.outputFiles[0].text);
    } else {
      response.setHeader("Content-Type","text/html");
      response.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="root"></div><script src="/bundle.js"></script>');
    }
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  let browser;
  try { browser = await chromium.launch({headless:true}); }
  catch (error) { server.close(); throw error; }
  return {
    async page(agent, width) {
      const page = await browser.newPage({viewport:{width,height:900}});
      await page.goto(`http://127.0.0.1:${server.address().port}/?agent=${encodeURIComponent(agent)}`);
      return page;
    },
    async close() {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
