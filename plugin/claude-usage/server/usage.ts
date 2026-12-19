import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import {
  type UsageAccount, type UsageReport, type UsageScope, type UsageSourceRegistration,
  toneFromUsedPct, unavailable, windowFromUsedPct,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

const runVariable = "PASEO_AIRPORT_CLAUDE_RUN_ID";
const runIdSchema = z.uuidv4();
const launchSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
});
const configSchema = z.object({
  agents: z.object({ providers: z.object({
    claude: z.object({
      command: z.tuple([z.string(), z.string()]),
      enabled: z.boolean().optional(),
      env: z.record(z.string(), z.string()).optional(),
    }),
  }) }),
});
const inputSchema = z.object({ locator: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const credential = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    token: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/),
    expires: z.number().min(0).max(8_640_000_000_000_000).nullable(),
    accountKey: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.object({ status: z.enum(["missing", "unverified", "denied"]) }),
]);
type Credential = z.infer<typeof credential>;
type Env = Record<string, string | undefined>;
type Launch = z.infer<typeof launchSchema>;
type Lookup = (python: string, helper: string, env: Env, runId: string | null) => Promise<Credential>;
const lookupKeys = [
  "PASEO_CLAUDE_KEYCHAIN_SERVICE", "PASEO_CLAUDE_KEYCHAIN_ACCOUNT",
  "PASEO_HOME", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "USER",
] as const;
const MAX_LOCATORS = 512;
const FALLBACK_RETRY_MS = 60_000;
const apiUrl = "https://api.anthropic.com/api/oauth/usage";

function readCredential(python: string, helper: string, env: Env, runId: string | null): Promise<Credential> {
  return new Promise((resolve) => {
    const denied = { status: "denied" } as const;
    const child = spawn(python, ["-E", "-s", "-B", helper], {
      env: { HOME: homedir(), USER: process.env.USER },
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.timeout(7500),
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 32768) child.kill();
    });
    child.on("error", () => resolve(denied));
    child.stdin.on("error", () => resolve(denied));
    child.on("close", (code) => {
      try {
        if (code !== 0 || output.length > 32768) return resolve(denied);
        resolve(credential.parse(JSON.parse(output)));
      } catch {
        resolve(denied);
      }
    });
    child.stdin.end(JSON.stringify({ env, runId }));
  });
}

function directAnthropic(env: Env) {
  const endpoint = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "").toLowerCase();
  return (!endpoint || endpoint === "https://api.anthropic.com") &&
    !["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]
      .some((key) => /^(1|true|yes)$/i.test(env[key] ?? ""));
}

function diagnostic(status: Exclude<Credential, { status: "ready" }>["status"]): UsageReport {
  const detail = {
    missing: "Claude 로그인이 필요합니다.",
    unverified: "이 Claude 실행의 계정을 확인할 수 없습니다.",
    denied: "Claude 인증 저장소에 접근할 수 없습니다.",
  };
  return unavailable({ kind: "no_quota", detail: detail[status] });
}

function usageWindows(body: unknown) {
  const window = z.object({
    utilization: z.union([z.number(), z.string().trim().min(1).transform(Number)])
      .pipe(z.number().min(0).max(100)),
    resets_at: z.iso.datetime({ offset: true }).nullish(),
  });
  const values = z.record(z.string(), z.unknown()).safeParse(body);
  if (!values.success) return [];
  return [
    { field: "five_hour", id: "five_hour", label: "Session", shortLabel: "5h", durationSeconds: 5 * 3600 },
    { field: "seven_day", id: "weekly", label: "Weekly", shortLabel: "wk", durationSeconds: 7 * 86400 },
  ].flatMap(({ field, ...name }) => {
    const row = window.safeParse(values.data[field]);
    if (!row.success) return [];
    const spec = {
      ...name, summary: true, utilizationPct: row.data.utilization,
      resetsAt: row.data.resets_at ?? null, tone: toneFromUsedPct(row.data.utilization),
    };
    return [windowFromUsedPct(spec)];
  });
}

export function createClaudeUsage({
  home = process.env.PASEO_HOME || join(homedir(), ".paseo"),
  read = readCredential as Lookup,
  fetchApi = globalThis.fetch,
  now = Date.now,
}: { home?: string; read?: Lookup; fetchApi?: typeof fetch; now?: () => number } = {}) {
  const key = randomBytes(32);
  const digest = (...values: unknown[]) => createHmac("sha256", key).update(JSON.stringify(values)).digest("hex");
  const launcher = join(home, "airport/modules/claude-launcher/launcher.py");
  const helper = join(home, "airport/modules/claude_usage_runtime.py");
  const locators = new Map<string, {
    configuration: string; env: Env; runId: string | null; snapshot: string; status: Credential["status"];
  }>();
  const limited = new Map<string, number>();
  const pending = new Map<string, Promise<UsageReport>>();

  async function configuredLaunch() {
    try {
      const { agents } = configSchema.parse(JSON.parse(await readFile(join(home, "config.json"), "utf8")));
      const configured = agents.providers.claude;
      const [command, script] = configured.command;
      if (configured.enabled === false || !isAbsolute(command) || !isAbsolute(script) ||
          !/^python(?:3(?:\.\d+)?t?)?$/.test(basename(command))) return;
      const canonicalHome = await realpath(home);
      if (await realpath(script) !== join(canonicalHome, "airport/modules/claude-launcher/launcher.py") ||
          await realpath(helper) !== join(canonicalHome, "airport/modules/claude_usage_runtime.py")) return;
      return { command, env: configured.env ?? {}, stamp: digest("configuration", configured) };
    } catch {
      return;
    }
  }

  async function matches(launch: Launch, command: string): Promise<boolean> {
    if (!launch || launch.args.length !== 1 || !isAbsolute(launch.args[0]!)) return false;
    try {
      return await realpath(launch.command) === await realpath(command) &&
        await realpath(launch.args[0]!) === await realpath(launcher);
    } catch {
      return false;
    }
  }

  async function sameHome(env: Env): Promise<boolean> {
    if (!env.PASEO_HOME) return env.PASEO_HOME !== "";
    if (!isAbsolute(env.PASEO_HOME)) return false;
    try {
      return await realpath(env.PASEO_HOME) === await realpath(home);
    } catch {
      return false;
    }
  }

  async function candidate(python: string, env: Env, runId: string | null): Promise<Credential> {
    try {
      return await read(python, helper, env, runId);
    } catch {
      return { status: "denied" };
    }
  }

  function retryError(at: number): UsageReport {
    return { status: "error", error: "Claude 요청 한도에 도달했습니다. 재시도 가능 시각 " + new Date(at).toISOString() };
  }

  async function callUsage(token: string, identity: string): Promise<UsageReport> {
    try {
      const response = await fetchApi(apiUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(9000),
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "anthropic-beta": "oauth-2025-04-20" },
      });
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        return unavailable({ kind: "rejected", status: response.status, refreshedBy: "claude" });
      }
      if (response.status === 429) {
        void response.body?.cancel().catch(() => {});
        const nowMs = now();
        const header = response.headers.get("retry-after")?.trim();
        const until = !header ? NaN : /^\d+$/.test(header) ? nowMs + Number(header) * 1000 : Date.parse(header);
        const at = Number.isFinite(until) && until <= 8_640_000_000_000_000 ?
          Math.max(nowMs, until) : nowMs + FALLBACK_RETRY_MS;
        limited.set(identity, at);
        return retryError(at);
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return { status: "error", error: "Claude 사용량 API 응답 오류 (" + response.status + ")" };
      }
      const windows = usageWindows(await response.json());
      return windows.length ? { status: "available", windows } :
        unavailable({ kind: "no_quota", detail: "Claude 사용량 응답에 표시할 한도가 없습니다." });
    } catch {
      return { status: "error", error: "Claude 사용량 API에 연결할 수 없습니다." };
    }
  }

  const source: Omit<UsageSourceRegistration, "id"> & { provider: string; providers: string[] } = {
    label: "Claude · Paseo 계정",
    provider: "claude",
    providers: ["claude"],
    input: inputSchema,
    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      if (scope.kind === "session" && scope.provider !== "claude") return [];
      const given = (scope as { launch?: unknown }).launch;
      const config = await configuredLaunch();
      if (!config) return [];
      let launchEnv: Env;
      if (given === undefined && scope.kind === "global") {
        // Paseo 0.21+ sends the host scope without the provider launch; the verified config is the same source.
        launchEnv = config.env;
      } else {
        const launch = launchSchema.safeParse(given);
        if (!launch.success || !await matches(launch.data, config.command)) return [];
        launchEnv = launch.data.env;
      }
      const env = scope.kind === "session" ? scope.env : launchEnv;
      if (!directAnthropic(env) || !await sameHome(env)) return [];
      const parsedId = runIdSchema.safeParse(env[runVariable]);
      const runId = scope.kind === "session" && parsedId.success ? parsedId.data : null;
      const selected = Object.fromEntries(lookupKeys.map((name) => [name, env[name]]));
      const result = scope.kind === "session" && !runId ?
        { status: "unverified" } as const : await candidate(config.command, selected, runId);
      const ready = result.status === "ready";
      const accountKey = ready ? result.accountKey : result.status;
      const snapshot = ready ? digest("snapshot", result.accountKey, result.token, result.expires) : result.status;
      const locator = digest("location", config.stamp, runId, scope.kind, selected, snapshot);
      locators.delete(locator);
      locators.set(locator, { configuration: config.stamp, env: selected, runId, snapshot, status: result.status });
      if (locators.size > MAX_LOCATORS) locators.delete(locators.keys().next().value!);
      return [{ key: accountKey, input: { locator } }];
    },
    async fetch(input: unknown): Promise<UsageReport> {
      const parsed = inputSchema.safeParse(input);
      const locator = parsed.success && locators.get(parsed.data.locator);
      if (!locator) return diagnostic("unverified");
      if (locator.status !== "ready") return diagnostic(locator.status);
      const config = await configuredLaunch();
      if (!config || config.stamp !== locator.configuration) return diagnostic("unverified");
      const result = await candidate(config.command, locator.env, locator.runId);
      if (result.status !== "ready") return diagnostic(result.status);
      if (digest("snapshot", result.accountKey, result.token, result.expires) !== locator.snapshot) return diagnostic("unverified");
      const identity = digest("rate-limit", result.token);
      const time = now();
      if (result.expires !== null && result.expires <= time) {
        return unavailable({ kind: "expired", expiresAt: new Date(result.expires).toISOString(), refreshedBy: "claude" });
      }
      for (const [account, at] of limited) if (at <= time) limited.delete(account);
      const allowedAt = limited.get(identity);
      if (allowedAt !== undefined) return retryError(allowedAt);
      let request = pending.get(identity);
      if (!request) {
        request = callUsage(result.token, identity).finally(() => pending.delete(identity));
        pending.set(identity, request);
      }
      return request;
    },
  };
  return {
    source,
    async launchEnv(env: Record<string, string>): Promise<Record<string, string> | undefined> {
      if (await configuredLaunch() && directAnthropic(env) && await sameHome(env)) {
        return { ...env, [runVariable]: randomUUID() };
      }
    },
  };
}
