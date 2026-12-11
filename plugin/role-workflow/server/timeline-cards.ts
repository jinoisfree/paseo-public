import { parseDecision } from "../shared/decision";
import { decisionHash } from "../shared/plan-approval";
import type { PaseoApi } from "@getpaseo/client";
import { timelineCardSchemas, type TimelineCardKind } from "../shared/timeline-cards";

/** Validate the actual boundary object, including unknown keys, before append can mutate. */
export async function appendTimelineCard(api: PaseoApi | OperationalApi, agentId: string, id: string, kind: TimelineCardKind, data: unknown) {
  const checked = timelineCardSchemas[kind].parse(data);
  await sourceFor(api).agents.ref(agentId).timeline.append({ id, type: "plugin", kind, version: 1, data: checked });
}

export type TimelinePage = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>;
export function readTimelinePage(api: PaseoApi | OperationalApi, id: string, options: Parameters<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>[0]) {
  return sourceFor(api).agents.ref(id).timeline.refetch(options);
}
export function subscribeAgentEvents(api: PaseoApi | OperationalApi, id: string, listener: Parameters<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["subscribe"]>[0]) {
  return sourceFor(api).agents.ref(id).timeline.subscribe(listener);
}

// Readers and ordinary workspace/agent operations receive handles without mutation capabilities.
const sources = new WeakMap<object, PaseoApi>();
export function operationalApi(source: PaseoApi) {
  const agent = (handle: ReturnType<PaseoApi["agents"]["ref"]>) => ({
    id: handle.id,
    refresh: (...args: Parameters<typeof handle.refresh>) => handle.refresh(...args),
    respondToPermission: (...args: Parameters<typeof handle.respondToPermission>) => handle.respondToPermission(...args),
    send: (...args: Parameters<typeof handle.send>) => handle.send(...args),
  });
  const workspace = (handle: ReturnType<PaseoApi["workspaces"]["ref"]>) => ({
    id: handle.id,
    refresh: (...args: Parameters<typeof handle.refresh>) => handle.refresh(...args),
    setTitle: (...args: Parameters<typeof handle.setTitle>) => handle.setTitle(...args),
    agents: { create: async (...args: Parameters<typeof handle.agents.create>) => agent(await handle.agents.create(...args)) },
  });
  const safe = {
    providers: source.providers,
    projects: source.projects,
    workspaces: {
      list: (...args: Parameters<PaseoApi["workspaces"]["list"]>) => source.workspaces.list(...args),
      ref: (id: string) => workspace(source.workspaces.ref(id)),
      create: async (...args: Parameters<PaseoApi["workspaces"]["create"]>) => workspace(await source.workspaces.create(...args)),
    },
    agents: {
      list: (...args: Parameters<PaseoApi["agents"]["list"]>) => source.agents.list(...args),
      ref: (id: string) => agent(source.agents.ref(id)),
    },
  };
  sources.set(safe, source);
  return safe;
}

export function eventItems<T>(event: { timeline?: readonly T[] }) { return event.timeline ?? []; }

export type OperationalApi = ReturnType<typeof operationalApi>;
function sourceFor(api: PaseoApi | OperationalApi): PaseoApi {
  const source = sources.get(api);
  if (source) return source;
  // Public read helpers also accept an SDK API directly; no raw handle escapes them.
  return api as PaseoApi;
}

/** Read newest first to the held plan boundary. Any incomplete query fails closed. */
export async function pickerCardPresence(api: PaseoApi | OperationalApi, agentId: string, id: string, hash: string,
  budgetMs = 20_000): Promise<"present" | "absent" | "unknown"> {
  const deadline = Date.now() + budgetMs;
  try {
    let cursor: NonNullable<Parameters<typeof readTimelinePage>[2]>["cursor"];
    for (let pageNumber = 0; pageNumber < 25; pageNumber++) {
      const page = await readTimelinePage(api, agentId, { limit: 200, ...(cursor ? { direction: "before" as const, cursor } : {}) });
      if (Date.now() >= deadline || page.reset) return "unknown";
      for (const { item } of [...page.entries].reverse()) {
        if (item.type === "plugin" && item.id === id) return "present";
        if (item.type === "assistant_message") {
          try { if (decisionHash(parseDecision(item.text)) === hash) return "absent"; } catch { /* Not a plan message. */ }
        }
      }
      if (!page.hasOlder) return "absent";
      if (!page.startCursor) return "unknown";
      cursor = page.startCursor;
    }
  } catch { /* Unknown is retried on the next save; never speculate by posting. */ }
  return "unknown";
}

export type WaitCardPresence = "present" | "posted" | "unknown";
type TimelineCursor = NonNullable<Parameters<typeof readTimelinePage>[2]>["cursor"];

/**
 * One wait card (follow-up wait, push approval) per id in a conversation, without a stored marker. Unlike
 * `pickerCardPresence` no response or plan message is a boundary: a later report of the same plan or targets would sit
 * above the card. Absence is settled only at the end of the history. An attempt reads at most `pages` pages or
 * `budgetMs`; when it runs out it remembers where it stopped and the next attempt continues from there, so repeated
 * attempts always reach the card or the end. A read error, a reset or a missing cursor forgets the position. Confirmed
 * and posted ids are remembered, and one id is checked and posted by one request at a time. All of this lives in
 * memory only: a restart starts over and settles again by reading.
 */
export function createWaitCardPresence({ pages = 25, budgetMs = 20_000 }: { pages?: number; budgetMs?: number } = {}) {
  const known = new Set<string>();
  const resume = new Map<string, TimelineCursor>();
  const running = new Map<string, Promise<WaitCardPresence>>();
  async function check(api: PaseoApi | OperationalApi, agentId: string, id: string, key: string): Promise<"present" | "absent" | "unknown"> {
    const deadline = Date.now() + budgetMs;
    let cursor = resume.get(key);
    try {
      for (let pageNumber = 0; pageNumber < pages; pageNumber++) {
        const page = await readTimelinePage(api, agentId, { limit: 200, ...(cursor ? { direction: "before" as const, cursor } : {}) });
        if (page.reset) { resume.delete(key); return "unknown"; }
        if (page.entries.some(({ item }) => item.type === "plugin" && item.id === id)) { resume.delete(key); return "present"; }
        if (!page.hasOlder) { resume.delete(key); return "absent"; }
        if (!page.startCursor) { resume.delete(key); return "unknown"; }
        cursor = page.startCursor;
        if (Date.now() >= deadline) break;
      }
    } catch {
      resume.delete(key);
      return "unknown";
    }
    resume.set(key, cursor);
    return "unknown";
  }
  return {
    /** Posts through `post` only once absence is settled; unknown posts nothing and is retried by the caller later. */
    ensure(api: PaseoApi | OperationalApi, agentId: string, id: string, post: () => Promise<void>): Promise<WaitCardPresence> {
      const key = `${agentId}\n${id}`;
      if (known.has(key)) return Promise.resolve("present");
      const inFlight = running.get(key);
      if (inFlight) return inFlight;
      const request = (async (): Promise<WaitCardPresence> => {
        const presence = await check(api, agentId, id, key);
        if (presence === "unknown") return "unknown";
        if (presence === "absent") await post();
        known.add(key);
        return presence === "absent" ? "posted" : "present";
      })().finally(() => { running.delete(key); });
      running.set(key, request);
      return request;
    },
  };
}
