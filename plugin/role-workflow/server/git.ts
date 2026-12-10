import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { readdir, lstat, open, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PushTarget } from "../shared/artifacts";
import { resolvedFolder } from "./workspaces";
import { gitEnvironment, GIT_REMOTE_READ_OPTIONS, GIT_REMOTE_QUERY_TIMEOUT_MS } from "./git-environment";

export class CleanupQueryLimitError extends Error {}

export interface Baseline {
  head: string;
  /** One row per changed path: its status line, a tab, then the file's size and write time. */
  dirty: string[];
  /** Present only when the working folder contains separate repositories. */
  repositories?: { name: string; head: string; dirty: string[] }[];
  incomplete?: boolean;
}

export interface SubagentBaseline {
  root: string;
  head: string;
  dirty: [file: string, fingerprint: string][];
}

export interface RepoProbe {
  /** Also probes up to eight direct child directories outside a repository. */
  snapshot(cwd: string): Promise<Baseline | null>;
  /** What git shows changed since the baseline, as text for a reviewer. */
  changes(cwd: string, baseline: Baseline): Promise<string>;
  /** False when commits are missing from the upstream branch; null when git cannot tell. */
  pushed(cwd: string): Promise<boolean | null>;
  /** Pins HEAD and its upstream before checking, so a retry never follows a later commit. */
  pushTarget?(cwd: string): Promise<PushTarget | null>;
  /** Explicit targets never fall back to another repository or its current HEAD. */
  pushedTarget?(target: PushTarget): Promise<boolean | null>;
  repository?(cwd: string): Promise<string | null>;
  /** Resolve only a hash observed in a successful push; never substitute HEAD. */
  commit?(cwd: string, hash: string): Promise<string | null>;
  /** A missing commit is false; repository/object read failures are null. */
  hasCommit?(cwd: string, hash: string): Promise<boolean | null>;
  /** Checkout identity: top level, HEAD, current branch ("" when detached) and shared Git dir. */
  identity?(cwd: string): Promise<RepoIdentity | null>;
  /** Read the base branch and its tracking tip without fetching; unavailable refs fail closed. */
  branchTips?(cwd: string, branch: string, remote: string): Promise<{ head: string; tracking: string } | null>;
  /** Actual push destination tip, without fetching: empty string is a new branch, null unreadable. */
  remoteTip?(target: PushTarget): Promise<string | null>;
  /** null distinguishes an unreadable commit/graph from a known non-ancestor. */
  isAncestor?(cwd: string, ancestor: string, commit: string): Promise<boolean | null>;
  /** Immutable commit tree/parents; null on missing objects or invalid object format. */
  commitInfo?(cwd: string, commit: string): Promise<{ tree: string; parents: string[] } | null>;
  /** Extra read-only hazards before deleting a worktree directory. null means unreadable. */
  cleanupHazards?(cwd: string, integrated: string): Promise<string[] | null>;
  /** Moves the checked-out branch to `commit` only as a fast-forward. Never merges or resets. */
  fastForward?(cwd: string, commit: string): Promise<{ ok: boolean; detail: string }>;
  /**
   * Every file changed since `base` (commits, staged, unstaged and untracked), relative to the repository top.
   * null when Git cannot tell; read-only.
   */
  changedFiles?(cwd: string, base: string): Promise<string[] | null>;
  /** Pins a plan's starting HEAD and the exact index and worktree state of dirty paths. */
  captureSubagentBaseline?(cwd: string): Promise<SubagentBaseline | null>;
  /** Final repository-relative paths that differ from the saved plan baseline. */
  compareSubagentBaseline?(cwd: string, baseline: unknown): Promise<string[] | null>;
}

export interface RepoIdentity {
  root: string;
  head: string;
  branch: string;
  common: string;
}

const execute = promisify(execFile);
export async function git(cwd: string, args: string[], options: { timeout?: number; evidence?: boolean } = {}): Promise<string> {
  // An agent-written core.fsmonitor would otherwise run as the daemon on every status probe.
  const { stdout } = await execute("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    timeout: options.timeout ?? 5000,
    maxBuffer: 32 * 1024 * 1024,
    // Agents run git in the same folder; a status refresh must not take the index lock.
    env: { ...gitEnvironment(), ...(options.evidence ? { GIT_NO_LAZY_FETCH: "1" } : {}) },
    encoding: options.evidence ? "buffer" : "utf8",
  });
  // Git paths are bytes. An unrepresentable path must not alias a different file after decoding.
  return typeof stdout === "string" ? stdout : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
}
const lines = (text: string, limit: number) => text.split("\n").filter(Boolean).slice(0, limit);

const ROWS = 400;
/**
 * The status line alone cannot show a second edit to a file that was already modified, so
 * each row also carries the file's size and write time. Untracked files are listed one by
 * one for the same reason: a folder's single row would hide what changes inside it.
 */
async function dirty(run: typeof git, cwd: string) {
  // Status paths are relative to the repository root, which need not be the flow's folder.
  const [top, status] = await Promise.all([
    run(cwd, ["rev-parse", "--show-toplevel"]),
    run(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]),
  ]);
  const entries = status.split("\0");
  const rows: { code: string; file: string }[] = [];
  let incomplete = false;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    if (rows.length === ROWS) {
      incomplete = true;
      break;
    }
    const code = entry.slice(0, 2);
    // A rename or copy is followed by the path it came from.
    if (code.includes("R") || code.includes("C")) index++;
    rows.push({ code, file: entry.slice(3) });
  }
  const values = await Promise.all(
    rows.map(async ({ code, file }) => {
      const info = await stat(path.join(top.trim(), file)).catch(() => null);
      return `${code} ${file}\t${info ? `${info.size}:${Math.round(info.mtimeMs)}` : "-"}`;
    }),
  );
  return { values, incomplete };
}

const SUBAGENT_PATH_LIMIT = 400;
const SUBAGENT_BYTE_LIMIT = 64 * 1024 * 1024;
const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const EVIDENCE = { evidence: true };

function nulRows(output: string): string[] {
  if (!output) return [];
  if (!output.endsWith("\0")) throw Error("Git path list is incomplete");
  return output.slice(0, -1).split("\0");
}

async function subagentRoot(run: typeof git, cwd: string) {
  const output = await run(cwd, ["rev-parse", "--show-toplevel"], EVIDENCE);
  return realpath(output.replace(/\n$/, ""));
}

function checkSubagentPath(file: string) {
  if (path.isAbsolute(file) || file.includes("\0") || (path.sep !== "/" && file.includes(path.sep)) ||
      file.split("/").some(part => !part || part === "." || part === ".."))
    throw Error("Git path cannot be resolved safely");
}

function parseSubagentBaseline(value: unknown): SubagentBaseline {
  if (!value || typeof value !== "object") throw Error("Missing Git baseline");
  const { root, head, dirty } = value as Partial<SubagentBaseline>;
  if (typeof root !== "string" || !path.isAbsolute(root) || typeof head !== "string" || !OID.test(head) ||
      !Array.isArray(dirty) || dirty.length > SUBAGENT_PATH_LIMIT)
    throw Error("Invalid Git baseline");
  const files = new Set<string>();
  for (const row of dirty) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
        typeof row[1] !== "string" || !/^[a-f0-9]{64}$/.test(row[1]) || files.has(row[0]))
      throw Error("Invalid Git baseline fingerprint");
    checkSubagentPath(row[0]);
    files.add(row[0]);
  }
  return { root, head, dirty };
}

function sameFile(left: Stats, right: Stats) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.size === right.size && left.ctimeMs === right.ctimeMs && left.mtimeMs === right.mtimeMs;
}

async function present(pathname: string) {
  return lstat(pathname).catch(error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}

async function worktreeParent(root: string, file: string) {
  checkSubagentPath(file);
  const parts = file.split("/");
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    // A tracked path can disappear because one of its parents was replaced with a symlink.
    if (!(await present(parent))?.isDirectory()) return null;
  }
  const relativeParent = path.relative(root, await realpath(parent));
  if (relativeParent === ".." || relativeParent.startsWith(`..${path.sep}`) || path.isAbsolute(relativeParent))
    throw Error("Worktree parent resolved outside the repository");
  return parent;
}

async function worktreeEntry(root: string, file: string, charge: (bytes: number) => void) {
  if (await worktreeParent(root, file) === null) return "-";
  const pathname = path.join(root, file);
  const info = await present(pathname);
  if (!info || info.isDirectory()) return "-";
  const hash = createHash("sha256");
  if (info.isSymbolicLink()) {
    const target = await readlink(pathname, { encoding: "buffer" });
    charge(target.length);
    hash.update(target);
  } else {
    if (!info.isFile()) throw Error("Unsupported worktree entry");
    charge(info.size);
    const input = await open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!sameFile(info, await input.stat())) throw Error("Worktree entry changed before reading");
      let read = 0;
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        read += chunk.length;
        if (read > info.size) throw Error("Worktree entry grew during reading");
        hash.update(chunk);
      }
      if (read !== info.size || !sameFile(info, await input.stat())) throw Error("Worktree entry changed during reading");
    } finally {
      await input.close();
    }
  }
  if (!sameFile(info, await lstat(pathname))) throw Error("Worktree entry was replaced during reading");
  const mode = info.isSymbolicLink() ? "120000" : info.mode & 0o100 ? "100755" : "100644";
  return `${mode}:${hash.digest("hex")}`;
}

async function subagentSnapshot(run: typeof git, cwd: string, previous?: SubagentBaseline) {
  const root = await subagentRoot(run, cwd);
  if (previous && previous.root !== root)
    throw Error("Saved Git baseline is unavailable for this repository");
  const headArgs = ["rev-parse", "--verify", "HEAD^{commit}"];
  const head = (await run(root, headArgs, EVIDENCE)).trim();
  if (!OID.test(head)) throw Error("Invalid Git HEAD");

  // Status can run configured clean filters. Disable them while collecting raw worktree evidence.
  const config = await run(root, ["config", "--null", "--name-only", "--list"], EVIDENCE);
  const drivers = new Set(nulRows(config).flatMap(key => {
    const match = /^filter\.([\s\S]+)\.(?:clean|process)$/.exec(key);
    return match ? [match[1]] : [];
  }));
  const filterOptions = [...drivers].flatMap(driver => [
    "-c", `filter.${driver}.clean=`, "-c", `filter.${driver}.process=`, "-c", `filter.${driver}.required=false`,
  ]);
  const statusArgs = [
    ...filterOptions, "-c", "core.filemode=true", "-c", "core.trustctime=true", "-c", "core.checkStat=default",
    // Recursive status could execute a submodule's own clean filters.
    "status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty",
  ];
  const indexArgs = ["ls-files", "--stage", "-v", "-z"];
  const view = () => Promise.all([run(root, statusArgs, EVIDENCE), run(root, indexArgs, EVIDENCE)]);
  const [status, index] = await view();
  const dirty = new Map<string, boolean>();
  for (const row of nulRows(status)) {
    const match = /^(1(?: [^ ]+){7}|u(?: [^ ]+){9}|\?) ([\s\S]+)$/.exec(row);
    if (!match) throw Error("Unsupported Git status entry");
    const [, state, file] = match;
    checkSubagentPath(file);
    if (/^[1u] [^ ]+ S/.test(state)) throw Error("Dirty submodule state is outside the file comparison");
    // An intent-to-add entry has an index object but is not staged yet.
    dirty.set(file, dirty.get(file) || state.startsWith("1 .A "));
  }
  const committed = previous && previous.head !== head
    ? nulRows(await run(root, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv",
        "--ignore-submodules=none", previous.head, head, "--"], EVIDENCE))
    : [];
  const candidates = new Set([...dirty.keys(), ...(previous?.dirty ?? []).map(([file]) => file)]);
  if (new Set([...candidates, ...committed]).size > SUBAGENT_PATH_LIMIT) throw Error("Git evidence path limit exceeded");

  const stages = new Map<string, string[]>();
  const gitlinks = new Set<string>();
  for (const row of nulRows(index)) {
    const match = /^H ([0-7]{6} [a-f0-9]+ [0-3])\t([\s\S]+)$/.exec(row);
    // Skip-worktree and assume-unchanged can conceal a worktree edit; an unmerged entry uses M.
    const entry = match ?? /^M ([0-7]{6} [a-f0-9]+ [1-3])\t([\s\S]+)$/.exec(row);
    if (!entry) throw Error("Git index has unsupported or hidden entries");
    const [, stage, file] = entry;
    if (stage.startsWith("160000 ")) gitlinks.add(file);
    if (candidates.has(file)) {
      const existing = stages.get(file) ?? [];
      existing.push(stage);
      stages.set(file, existing);
    }
  }
  let bytes = 0;
  const fingerprints = new Map<string, string>();
  for (const file of candidates) {
    const worktree = await worktreeEntry(root, file, size => {
      bytes += size;
      if (bytes > SUBAGENT_BYTE_LIMIT) throw Error("Git evidence byte limit exceeded");
    });
    const value = JSON.stringify([stages.get(file) ?? [], dirty.get(file) === true, worktree]);
    fingerprints.set(file, createHash("sha256").update(value).digest("hex"));
  }
  const [nextStatus, nextIndex] = await view();
  if (status !== nextStatus || index !== nextIndex || head !== (await run(root, headArgs, EVIDENCE)).trim())
    throw Error("Git evidence changed during collection");
  for (const file of gitlinks) {
    const metadata = `${file}/.git`;
    if (await worktreeParent(root, metadata) && await present(path.join(root, metadata)))
      throw Error("Initialized submodule state is outside the file comparison");
  }
  return { root, head, fingerprints, committed };
}

export function createRepoProbe(run: typeof git = git): RepoProbe {
  async function repository(cwd: string) {
    try {
      return resolvedFolder((await run(cwd, ["rev-parse", "--show-toplevel"])).trim());
    } catch {
      return null;
    }
  }
  async function remoteTip(target: PushTarget): Promise<string | null> {
    try {
      const ref = target.branch.startsWith("refs/heads/")
        ? target.branch
        : `refs/heads/${target.branch}`;
      await run(target.repository, ["check-ref-format", ref]);
      // A push goes to the remote's push URL, which can differ from the fetch URL (a fork).
      const urls = (
        await run(target.repository, ["remote", "get-url", "--push", "--all", target.remote])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      if (urls.length !== 1) return null;
      // ls-remote matches patterns as ref-name suffixes; only the exact branch counts.
      let output: string;
      try {
        output = await run(target.repository, [...GIT_REMOTE_READ_OPTIONS, "ls-remote", "--exit-code", "--", urls[0], ref], { timeout: GIT_REMOTE_QUERY_TIMEOUT_MS });
      } catch (error) {
        return (error as { code?: unknown }).code === 2 ? "" : null;
      }
      const rows = output
        .split(/\r?\n/)
        .map((line) => line.split(/\s+/))
        .filter((row) => row[1] === ref);
      if (rows.length !== 1 || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(rows[0][0])) return null;
      return rows[0][0];
    } catch {
      return null;
    }
  }
  async function pushedTarget(target: PushTarget): Promise<boolean | null> {
    try {
      await run(target.repository, ["cat-file", "-e", `${target.commit}^{commit}`]);
      const advertised = await remoteTip(target);
      if (!advertised) return null;
      if (advertised === target.commit) return true;
      await run(target.repository, ["cat-file", "-e", `${advertised}^{commit}`]);
      try {
        await run(target.repository, ["merge-base", "--is-ancestor", target.commit, advertised]);
        return true;
      } catch {
        return false;
      }
    } catch {
      return null;
    }
  }
  async function pushTarget(cwd: string): Promise<PushTarget | null> {
    try {
      const root = await repository(cwd);
      if (!root) return null;
      const commit = (await run(root, ["rev-parse", "HEAD"])).trim();
      const branch = (await run(root, ["symbolic-ref", "--quiet", "HEAD"])).trim();
      const [remote, ref] = (
        await run(root, [
          "for-each-ref",
          "--format=%(upstream:remotename)%00%(upstream:remoteref)",
          branch,
        ])
      )
        .trim()
        .split("\0");
      if (!remote || remote === "." || !ref?.startsWith("refs/heads/")) return null;
      return { repository: root, remote, branch: ref.slice("refs/heads/".length), commit };
    } catch {
      return null;
    }
  }
  async function singleSnapshot(cwd: string): Promise<Baseline | null> {
    try {
      const head = (await run(cwd, ["rev-parse", "HEAD"])).trim();
      const status = await dirty(run, cwd);
      return { head, dirty: status.values, ...(status.incomplete ? { incomplete: true } : {}) };
    } catch {
      return null;
    }
  }
  async function evidence(cwd: string, baseline: Baseline) {
    const base = baseline.head;
    const [commits, summary, collected] = await Promise.all([
      run(cwd, ["log", "--oneline", "-n", "20", `${base}..HEAD`]),
      run(cwd, ["diff", "--stat=120", "--stat-count=40", base]),
      dirty(run, cwd),
    ]);
    const status = collected.values;
    const before = new Set(baseline.dirty);
    const tree = status
      .slice(0, 60)
      .map((row) => `${before.has(row) ? "  " : "★ "}${row.split("\t")[0]}`);
    const sections = [
      `플러그인이 git에서 직접 수집한 변경 증거 (실행 전 커밋 ${base.slice(0, 8)} 기준, 실행 보고와 대조할 것):`,
    ];
    const log = lines(commits, 20);
    if (log.length) sections.push(`새 커밋:\n${log.join("\n")}`);
    if (summary.trim()) sections.push(`실행 전 커밋 대비 변경 통계:\n${summary.trimEnd()}`);
    if (tree.length)
      sections.push(`작업 트리 상태 (★ = 실행 전과 달라진 항목):\n${tree.join("\n")}`);
    // A list cut off at the limit cannot vouch that nothing else changed.
    const complete = !collected.incomplete && !baseline.incomplete && baseline.dirty.length < ROWS;
    const unchanged =
      !log.length && status.length === before.size && status.every((row) => before.has(row));
    return { text: sections.join("\n"), complete, unchanged };
  }
  const noChanges =
    "실행 전과 비교해 달라진 파일이 감지되지 않았다. 보고된 변경이 실제로 있는지 확인할 것.";
  return {
    async captureSubagentBaseline(cwd) {
      try {
        const { root, head, fingerprints } = await subagentSnapshot(run, cwd);
        return { root, head, dirty: [...fingerprints] };
      } catch {
        return null;
      }
    },
    async compareSubagentBaseline(cwd, baseline) {
      try {
        const previous = parseSubagentBaseline(baseline);
        const { fingerprints, committed } = await subagentSnapshot(run, cwd, previous);
        const before = new Map(previous.dirty);
        const changed = new Set(committed);
        for (const [file, fingerprint] of fingerprints) {
          if (before.get(file) !== fingerprint) changed.add(file);
        }
        return [...changed].sort();
      } catch {
        return null;
      }
    },
    async changedFiles(cwd, base) {
      try {
        const root = await subagentRoot(run, cwd);
        const [committed, worktree, untracked] = await Promise.all([
          run(root, ["diff", "--name-only", "-z", "--no-renames", `${base}..HEAD`], EVIDENCE),
          run(root, ["diff", "--name-only", "-z", "--no-renames", "HEAD"], EVIDENCE),
          run(root, ["ls-files", "-z", "--others", "--exclude-standard"], EVIDENCE),
        ]);
        return [...new Set([committed, worktree, untracked].flatMap(nulRows))].sort();
      } catch {
        return null;
      }
    },
    async identity(cwd) {
      try {
        const [root, head, branch, common] = await Promise.all([
          run(cwd, ["rev-parse", "--show-toplevel"]),
          run(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]),
          run(cwd, ["branch", "--show-current"]),
          run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ]);
        return {
          root: await resolvedFolder(root.trim()),
          head: head.trim(),
          branch: branch.trim(),
          common: await resolvedFolder(common.trim()),
        };
      } catch {
        return null;
      }
    },
    async branchTips(cwd, branch, remote) {
      try {
        const ref = `refs/heads/${branch}`;
        await run(cwd, ["check-ref-format", ref]);
        const head = (await run(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
        const upstream = (await run(cwd, ["for-each-ref", "--format=%(upstream)", ref])).trim();
        const trackingRef = upstream || `refs/remotes/${remote}/${branch}`;
        await run(cwd, ["check-ref-format", trackingRef]);
        // Without an upstream configuration, check the proposed remote's tracking ref.
        // An absent or unreadable tip must block rather than silently skip the remote base.
        const tracking = (await run(cwd, ["rev-parse", "--verify", `${trackingRef}^{commit}`])).trim();
        return { head, tracking };
      } catch {
        return null;
      }
    },
    async commitInfo(cwd, commit) {
      const hash = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
      if (!hash.test(commit)) return null;
      try {
        const [tree, ...parents] = (await run(cwd, ["show", "-s", "--format=%T %P", `${commit}^{commit}`])).trim().split(/\s+/);
        return [tree, ...parents].every(value => hash.test(value) && value.length === commit.length)
          ? { tree, parents } : null;
      } catch { return null; }
    },
    async isAncestor(cwd, ancestor, commit) {
      if (![ancestor, commit].every(hash => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash))) return null;
      try {
        await run(cwd, ["cat-file", "-e", `${ancestor}^{commit}`]);
        await run(cwd, ["cat-file", "-e", `${commit}^{commit}`]);
        try {
          await run(cwd, ["merge-base", "--is-ancestor", ancestor, commit]);
          return true;
        } catch (error) {
          return (error as { code?: unknown }).code === 1 ? false : null;
        }
      } catch {
        return null;
      }
    },
    async cleanupHazards(cwd, integrated) {
      try {
        const [flags, modules, reflog] = await Promise.all([
          run(cwd, ["ls-files", "-v", "-z"]),
          run(cwd, ["submodule", "status", "--recursive"]),
          run(cwd, ["reflog", "show", "--format=%H", "HEAD"]),
        ]);
        const hazards: string[] = [];
        if (flags.split("\0").some(row => /^[a-zS]/.test(row))) hazards.push("assume-unchanged 또는 skip-worktree 파일이 있습니다");
        if (modules.split("\n").some(row => /^[+\-U]/.test(row))) hazards.push("submodule 상태가 기준과 다릅니다");
        const hashes = [...new Set(reflog.split(/\s+/).filter(Boolean))];
        if (hashes.length > 2000) throw new CleanupQueryLimitError("HEAD reflog가 2000개를 넘어 전체 포함 여부를 확인하지 못했습니다");
        if (!hashes.every(hash => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash))) return null;
        if (hashes.length && (await run(cwd, ["rev-list", "--max-count=1", ...hashes, "--not", integrated, "--"])).trim())
          hazards.push("반영되지 않은 worktree HEAD reflog 커밋이 있습니다");
        // Git itself enters each initialized module, avoiding ambiguous path parsing.
        let submodules: string;
        try {
          submodules = await run(cwd, ["submodule", "foreach", "--quiet", "--recursive",
            'git -c core.fsmonitor=false status --porcelain --untracked-files=all && git log --branches --not --remotes --oneline -1 && git log HEAD --not --remotes --oneline -1']);
        } catch (error) {
          const failure = error as { killed?: boolean; code?: unknown };
          if (failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && (failure.killed || failure.code === "ETIMEDOUT"))
            throw new CleanupQueryLimitError("서브모듈(submodule) 조회가 5초 안에 끝나지 않았습니다. 계속되면 변경과 커밋을 확인한 뒤 Paseo에서 해당 작업 공간을 직접 보관하세요(커밋하지 않은 파일과 Git이 무시하는 파일은 지워집니다)");
          throw error;
        }
        if (submodules.trim()) hazards.push("초기화된 submodule에 미커밋 변경 또는 원격에 없는 커밋이 있습니다");
        return hazards;
      } catch (error) {
        if (error instanceof CleanupQueryLimitError) throw error;
        if ((error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
          throw new CleanupQueryLimitError("Git 안전 검사 출력이 32MB를 넘어 전체 상태를 확인하지 못했습니다");
        return null;
      }
    },
    async fastForward(cwd, commit) {
      if (!/^[a-f0-9]{40,64}$/.test(commit)) return { ok: false, detail: "전체 커밋 해시가 아닙니다." };
      try {
        await run(cwd, ["merge", "--ff-only", "--no-edit", commit]);
        return { ok: true, detail: "" };
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        return { ok: false, detail: stderr.trim().split("\n").slice(-2).join(" ") || String(error) };
      }
    },
    async commit(cwd, hash) {
      if (!/^[a-f0-9]{7,64}$/.test(hash)) return null;
      try {
        return (await run(cwd, ["rev-parse", "--verify", `${hash}^{commit}`])).trim();
      } catch {
        return null;
      }
    },
    async hasCommit(cwd, hash) {
      if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash)) return null;
      try {
        const resolved = (await run(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`])).trim();
        return resolved === hash ? true : null;
      } catch (error) {
        const failed = error as { code?: unknown; stderr?: string };
        return failed.code === 1 && !failed.stderr?.trim() ? false : null;
      }
    },
    repository,
    pushTarget,
    pushedTarget,
    remoteTip,
    async snapshot(cwd) {
      const single = await singleSnapshot(cwd);
      if (single) return single;
      // An unborn or unreadable repository is not a folder of independent repositories.
      try {
        await run(cwd, ["rev-parse", "--show-toplevel"]);
        return null;
      } catch {
        // Only direct, ordinary directories are candidates; never follow links.
      }
      const entries = await readdir(cwd, { withFileTypes: true }).catch(() => []);
      const candidates = entries
        .filter(
          (entry) =>
            entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      const repositories: NonNullable<Baseline["repositories"]> = [];
      let incomplete = candidates.length > 8;
      for (const entry of candidates.slice(0, 8)) {
        const child = path.join(cwd, entry.name);
        try {
          await run(child, ["rev-parse", "--show-toplevel"]);
        } catch {
          continue;
        }
        const baseline = await singleSnapshot(child);
        if (baseline) {
          repositories.push({ name: entry.name, head: baseline.head, dirty: baseline.dirty });
          incomplete ||= !!baseline.incomplete;
        } else incomplete = true;
      }
      return repositories.length ? { head: "", dirty: [], repositories, incomplete } : null;
    },
    async changes(cwd, baseline) {
      if (!baseline.repositories?.length) {
        const result = await evidence(cwd, baseline);
        if (!result.complete)
          return result.text + "\n조사 범위 제한으로 전체 변경 여부를 확정할 수 없다.";
        return result.text + (result.unchanged ? `\n${noChanges}` : "");
      }
      const sections = [
        `하위 저장소 조사 범위 (깊이 1, 최대 8개 디렉터리): ${baseline.repositories.map((repo) => repo.name).join(", ")}`,
      ];
      let complete = !baseline.incomplete;
      let unchanged = true;
      for (const repo of baseline.repositories) {
        sections.push(`저장소: ${repo.name}`);
        try {
          // A saved name must still designate a direct directory, even after a rename.
          if (
            path.basename(repo.name) !== repo.name ||
            repo.name.startsWith(".") ||
            repo.name === "node_modules"
          )
            throw new Error("invalid repository");
          const child = path.join(cwd, repo.name);
          if (!(await lstat(child)).isDirectory()) throw new Error("missing repository");
          const result = await evidence(child, repo);
          sections.push(result.text);
          complete &&= result.complete;
          unchanged &&= result.unchanged;
        } catch {
          complete = false;
          sections.push("변경 증거를 수집하지 못했다. 이 저장소는 직접 확인할 것.");
        }
      }
      if (!complete)
        sections.push("조사 범위 제한 또는 수집 실패로 전체 변경 여부를 확정할 수 없다.");
      if (complete && unchanged) sections.push(noChanges);
      return sections.join("\n");
    },
    async pushed(cwd) {
      const target = await pushTarget(cwd);
      return target ? pushedTarget(target) : null;
    },
  };
}

/** Remove only an inspected linked checkout after its evidence has been preserved. */
export async function removeBranchWorktree(repository: string, tree: {path:string; branch:string}, integrated: string,
  probe: RepoProbe, copyEvidence: () => Promise<void>) {
  async function inspect() {
    const [origin, checkout] = await Promise.all([probe.identity?.(repository), probe.identity?.(tree.path)]);
    if (!origin || !checkout || checkout.root !== await resolvedFolder(tree.path) || origin.root === checkout.root ||
        checkout.common !== origin.common || checkout.branch !== tree.branch ||
        await probe.isAncestor?.(repository, checkout.head, integrated) !== true ||
        await probe.isAncestor?.(repository, integrated, origin.head) !== true) throw new Error("미병합 또는 소속 불일치");
    if ((await git(tree.path, ["status","--porcelain","-z","--untracked-files=all"])) ||
        (await git(tree.path, ["stash","list","-1"]))) throw new Error("변경 파일 또는 stash가 있습니다.");
    const ignored = await git(tree.path, ["ls-files","--others","--ignored","--exclude-standard","-z"]);
    if (ignored.split("\0").some(file => file && !/^(?:evidence|\.build)\//.test(file)))
      throw new Error("증거 폴더 밖에 무시된 파일이 있습니다.");
    const hazards = await probe.cleanupHazards?.(tree.path, integrated);
    if (!hazards || hazards.length) throw new Error(hazards?.join(", ") || "Git 안전 검사 확인 불가");
    return checkout.head;
  }
  const head = await inspect();
  await copyEvidence();
  if (head !== await inspect()) throw new Error("증거 복사 중 HEAD 변경");
  await git(repository, ["worktree","remove","--",tree.path]);
  if ((await git(repository, ["rev-parse","--verify","refs/heads/" + tree.branch])).trim() !== head)
    throw new Error("정리 중 브랜치 변경");
  await git(repository, ["branch","-d","--",tree.branch]);
}
