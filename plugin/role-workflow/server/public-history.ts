import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { gitEnvironment } from "./git-environment";

/**
 * Read-only Git questions for a public candidate: does what would be sent contain development history, and does the
 * push destination coincide with a development remote. Nothing here writes a repository or a remote.
 */

/** The most commits one public push may carry for the history check to stay exact; above it the candidate is refused. */
export const PUBLIC_RANGE_LIMIT = 1000;

const hash = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

interface Run { code: number | null; stdout: string }
function run(cwd: string, args: string[], input?: string): Promise<Run> {
  return new Promise(resolve => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: gitEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", () => { clearTimeout(timer); resolve({ code: null, stdout: "" }); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") }); });
    child.stdin.end(input ?? "");
  });
}
const lines = (text: string) => text.split("\n").map(row => row.trim()).filter(Boolean);
const realFolder = (folder: string) => realpath(folder).catch(() => path.resolve(folder));

/** One line per object: its name, or "<name> missing". */
async function missingObjects(cwd: string, names: string[]): Promise<string[] | null> {
  if (!names.length) return [];
  const result = await run(cwd, ["cat-file", "--batch-check"], names.map(name => `${name}^{commit}`).join("\n") + "\n");
  if (result.code !== 0) return null;
  const rows = lines(result.stdout);
  if (rows.length !== names.length) return null;
  return names.filter((_, index) => /\bmissing$/.test(rows[index]));
}

export interface HistoryInput {
  /** The development repository (the planning repository; every integration and branch worktree shares its objects). */
  development: string;
  /** The public checkout's own top level. */
  target: string;
  candidate: string;
  /** The remote branch's actual tip, a commit the candidate descends from or contains. */
  remoteTip: string;
  /** Recorded commits the task made: base, accepted shas, branch tips, the development commit. */
  anchors: string[];
  /** True when the public checkout shares the development repository's Git directory. */
  sameCommon: boolean;
  /** The public checkout's own branch and the remote-tracking ref of the target remote; excluded only when sameCommon. */
  publicBranch: string;
  remote: string;
  remoteBranch: string;
}
export type HistoryResult = { ok: true; sent: number } | { ok: false; reason: string; fix: string };

const unreadable = (what: string): HistoryResult => ({ ok: false, reason: `개발 이력 포함 여부를 확인하지 못했습니다: ${what}`, fix: "저장소 상태와 Git 오류를 확인한 뒤 새 후보를 준비하세요." });

/**
 * The commits that would be sent (remote tip..candidate) must not be reachable from anything development owns: every ref,
 * every checkout's HEAD, and the recorded task commits. Commits the development repository has never seen pass.
 */
export async function developmentHistory(input: HistoryInput): Promise<HistoryResult> {
  const { development, target, candidate, remoteTip } = input;
  const sentOut = await run(target, ["rev-list", `--max-count=${PUBLIC_RANGE_LIMIT + 1}`, candidate, `^${remoteTip}`]);
  if (sentOut.code !== 0) return unreadable("보낼 커밋을 나열하지 못했습니다");
  const sent = lines(sentOut.stdout);
  if (sent.length > PUBLIC_RANGE_LIMIT)
    return { ok: false, reason: `보낼 커밋이 ${PUBLIC_RANGE_LIMIT}개를 넘어 개발 이력 포함 여부를 확인할 수 없습니다.`, fix: "공개 후보를 작은 범위로 나누어 새로 준비하세요." };
  if (!sent.length) return { ok: true, sent: 0 };
  // The recorded commits are the reference points; one the development repository lacks makes the whole check unreadable.
  const anchors = [...new Set(input.anchors.filter(Boolean))];
  const lost = await missingObjects(development, anchors);
  if (lost === null) return unreadable("기준점 커밋을 읽지 못했습니다");
  if (lost.length) return { ok: false, reason: `개발 저장소에 없는 기준점 커밋이 있어 확인할 수 없습니다: ${lost[0].slice(0, 12)}`, fix: "병렬 작업의 기준·수락 커밋이 개발 저장소에 남아 있는지 확인한 뒤 새 후보를 준비하세요." };
  const present = await missingObjects(development, sent);
  if (present === null) return unreadable("개발 저장소의 객체를 읽지 못했습니다");
  const known = sent.filter(sha => !present.includes(sha));
  if (!known.length) return { ok: true, sent: sent.length };

  const publicRoot = await realFolder(target);
  const worktrees = await run(development, ["worktree", "list", "--porcelain"]);
  if (worktrees.code !== 0) return unreadable("worktree 목록을 읽지 못했습니다");
  const heads: string[] = [];
  let folder = "";
  for (const row of lines(worktrees.stdout)) {
    if (row.startsWith("worktree ")) folder = row.slice("worktree ".length);
    else if (row.startsWith("HEAD ") && hash.test(row.slice(5)) && !(input.sameCommon && await realFolder(folder) === publicRoot)) heads.push(row.slice(5));
  }
  const refsOut = await run(development, ["for-each-ref", "--format=%(objectname) %(refname)"]);
  if (refsOut.code !== 0) return unreadable("ref 목록을 읽지 못했습니다");
  const skipped = input.sameCommon ? new Set([`refs/heads/${input.publicBranch}`, `refs/remotes/${input.remote}/${input.remoteBranch}`]) : new Set<string>();
  const refs = lines(refsOut.stdout).map(row => row.split(" ")).filter(([sha, name]) => hash.test(sha) && !skipped.has(name));
  const named = new Map<string, string>();
  for (const [sha, name] of refs) if (!named.has(sha)) named.set(sha, name);
  const roots = [...new Set([...refs.map(([sha]) => sha), ...heads, ...anchors])];

  const reached = new Set<string>();
  const candidatePresent = (await missingObjects(development, [candidate, remoteTip]))?.length === 0;
  if (candidatePresent && input.sameCommon) {
    // One walk: what remains of the sent range once everything development owns is removed.
    const left = await run(development, ["rev-list", "--stdin"], [candidate, `^${remoteTip}`, ...roots.map(sha => `^${sha}`)].join("\n") + "\n");
    if (left.code !== 0) return unreadable("범위 계산에 실패했습니다");
    const remaining = new Set(lines(left.stdout));
    for (const sha of sent) if (!remaining.has(sha)) reached.add(sha);
  } else {
    // Commits that happen to exist in the development repository: ask for each one, development roots only.
    for (const sha of known) {
      const holders = await run(development, ["for-each-ref", "--contains", sha, "--format=%(refname)"]);
      if (holders.code !== 0) return unreadable("ref 포함 여부를 읽지 못했습니다");
      if (lines(holders.stdout).some(name => !skipped.has(name))) { reached.add(sha); continue; }
      for (const root of [...heads, ...anchors]) {
        const ancestry = await run(development, ["merge-base", "--is-ancestor", sha, root]);
        if (ancestry.code === 0) { reached.add(sha); break; }
        if (ancestry.code !== 1) return unreadable("조상 관계를 읽지 못했습니다");
      }
    }
  }
  if (!reached.size) return { ok: true, sent: sent.length };
  const first = [...reached][0];
  const holder = await run(development, ["for-each-ref", "--contains", first, "--format=%(refname)"]);
  const names = lines(holder.stdout).filter(name => !skipped.has(name));
  const where = names.length ? `ref ${names.slice(0, 3).join(", ")}` : "개발 worktree HEAD 또는 기록된 기준점";
  return { ok: false, reason: `보낼 커밋 ${first.slice(0, 12)}이(가) 개발 이력에 있습니다(${where}에서 닿음). 개발 이력은 공개 저장소로 보내지 않습니다.`,
    fix: "공개 후보를 개발 이력이 아닌 별도 이력으로 다시 만드세요. 같은 저장소의 공개용 로컬 태그나 브랜치가 개발 커밋을 가리키면 그 ref를 치우거나 독립 저장소를 쓰세요." };
}

/** Remote URLs written in one repository's configuration, by remote name. */
export async function remoteUrls(cwd: string): Promise<Map<string, string[]> | null> {
  const result = await run(cwd, ["config", "--null", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"]);
  if (result.code === 1) return new Map();
  if (result.code !== 0) return null;
  const map = new Map<string, string[]>();
  for (const field of result.stdout.split("\0").filter(Boolean)) {
    const newline = field.indexOf("\n");
    if (newline < 0) continue;
    const key = field.slice(0, newline), value = field.slice(newline + 1);
    const match = /^remote\.(.*)\.(?:url|pushurl)$/i.exec(key);
    if (match) map.set(match[1], [...(map.get(match[1]) ?? []), value]);
  }
  return map;
}

/** The push URL Git itself will use (after rewrites). */
export async function pushUrl(cwd: string, remote: string): Promise<string | null> {
  const result = await run(cwd, ["remote", "get-url", "--push", "--all", remote]);
  const urls = lines(result.stdout);
  return result.code === 0 && urls.length === 1 ? urls[0] : null;
}

/** A form two spellings of one location share: no scheme for local paths, no trailing slash or .git. */
export async function normalizedLocation(value: string): Promise<string> {
  let text = value.trim();
  if (/^file:\/\//i.test(text)) text = decodeURIComponent(text.slice("file://".length));
  if (text.startsWith("/") || text.startsWith(".") || text.startsWith("~")) text = await realFolder(text);
  return text.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
}

export interface DestinationInput {
  development: string;
  target: string;
  remote: string;
  sameCommon: boolean;
  /** Development-side branches whose tracked remote is a development remote: the base branch first (required), then others. */
  branches?: string[];
}
type Problem = { reason: string; fix: string };

/**
 * The remote names the development side tracks: branch.<name>.remote (and pushRemote) of its branches. The base branch must
 * name one that exists, otherwise what counts as the development remote cannot be told and the answer is "unreadable".
 */
async function trackedRemotes(development: string, branches: string[], known: Map<string, string[]>): Promise<Set<string> | Problem> {
  const names = new Set<string>();
  const base = branches[0];
  for (const branch of branches) {
    for (const key of ["remote", "pushRemote"]) {
      const result = await run(development, ["config", "--get", `branch.${branch}.${key}`]);
      if (result.code !== 0 && result.code !== 1) return { reason: `개발 기준 브랜치의 추적 원격을 읽지 못했습니다(${branch}).`, fix: "저장소 상태와 Git 오류를 확인한 뒤 다시 보고하세요." };
      const name = lines(result.stdout)[0];
      if (name && known.has(name)) names.add(name);
    }
    if (branch === base && !names.size)
      return { reason: `개발 기준 브랜치(${base})의 추적 원격이 설정돼 있지 않아 공개 원격이 개발 원격인지 구별할 수 없습니다.`, fix: `개발 저장소에서 기준 브랜치의 추적 원격을 설정하세요(git branch --set-upstream-to=<원격>/${base} ${base}).` };
  }
  return names;
}

/** Null when the push destination is not a development remote; otherwise the reason. */
export async function destinationProblem(input: DestinationInput): Promise<Problem | { unreadable: true } | null> {
  const dev = await remoteUrls(input.development);
  const pub = input.sameCommon ? dev : await remoteUrls(input.target);
  const push = await pushUrl(input.target, input.remote);
  if (!dev || !pub || !push) return { unreadable: true };
  // A checkout that shares the development repository's configuration shares its remotes: the development remote is the one
  // the development side tracks, whatever name the public checkout gives it.
  let tracked = new Set<string>();
  if (input.sameCommon) {
    const found = await trackedRemotes(input.development, input.branches ?? [], dev);
    if (!(found instanceof Set)) return found;
    tracked = found;
    if (tracked.has(input.remote))
      return { reason: `공개 대상 원격(${input.remote})이 개발 저장소가 추적하는 개발 원격입니다. 같은 저장소의 worktree라도 개발 원격으로는 공개 후보를 보내지 않습니다.`,
        fix: "공개 후보는 개발 원격과 다른 주소의 별도 원격을 만들어 그 원격으로 보내세요(git remote add <이름> <공개 원격 주소>)." };
  }
  const devSet = new Map<string, string>();
  for (const [name, urls] of dev) {
    // Without tracking information, a remote of the shared configuration that carries the target's own name is the public remote.
    if (input.sameCommon && name === input.remote && !tracked.has(name)) continue;
    for (const url of urls) devSet.set(await normalizedLocation(url), name);
  }
  const destination = await normalizedLocation(push);
  const sameAsDevelopment = devSet.get(destination);
  if (sameAsDevelopment !== undefined)
    return { reason: `공개 원격의 푸시 주소가 개발 원격(${sameAsDevelopment})과 같습니다.`, fix: "공개 저장소를 개발 원격과 다른 주소의 원격으로 설정하세요." };
  if (!input.sameCommon) {
    for (const [name, urls] of pub) for (const url of urls)
      if (devSet.has(await normalizedLocation(url)))
        return { reason: `공개 저장소에 개발 원격과 같은 주소의 원격(${name})이 있습니다. 개발 이력을 가져온 저장소일 수 있습니다.`, fix: "개발 원격에서 가져온 적 없는 독립 저장소를 쓰거나 그 원격을 제거한 새 저장소를 준비하세요." };
  }
  return null;
}
