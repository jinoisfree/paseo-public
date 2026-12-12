import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { within } from "../shared/subagent-plan";
import { gitEnvironment } from "./git-environment";
import type { DelegatedEvidenceStage } from "./delegated-children";

const run = promisify(execFile);
const maxBytes = 16 * 1024 * 1024;

/**
 * Why a file comparison failed. `outside` (a Write/Edit outside the branch) never falls back to
 * scope evidence; the others may when the child record shows an opaque write-capable tool.
 */
export type FilesFailureKind = "differs" | "noRecord" | "noChange" | "outside";
export type EvidenceDetail = { branch?: string; file?: string; kind?: FilesFailureKind };

export class EvidenceFailure extends Error {
  constructor(readonly stage: Exclude<DelegatedEvidenceStage, "unknown">, readonly detail: EvidenceDetail = {}) {
    super(stage);
  }
}
export function requireEvidence(value: unknown, stage: EvidenceFailure["stage"] = "files",
  detail?: EvidenceDetail): asserts value {
  if (!value) throw new EvidenceFailure(stage, detail);
}

/** Only repository-relative paths inside the worktree may be shown; never absolute or escaping paths. */
export function shownPath(relative: unknown): string | undefined {
  return typeof relative === "string" && relative && !path.isAbsolute(relative) &&
    !relative.split(/[\\/]/).includes("..") ? relative : undefined;
}

/**
 * Paths under the branch's owned entries whose worktree state differs from the base commit,
 * including untracked (not ignored) files. Used only when byte replay cannot attest a branch.
 */
export async function changedOwnedFiles(root: string, base: string, owned: string[]): Promise<string[]> {
  requireEvidence(/^(?:[\da-f]{40}|[\da-f]{64})$/.test(base) && owned.length > 0 &&
    owned.every(entry => shownPath(entry.replace(/\/+$/, ""))));
  const git = async (...args: string[]) => (await run("git", ["--literal-pathspecs", "-C", root, ...args],
    { env: gitEnvironment(), encoding: "utf8", timeout: 10_000, maxBuffer: maxBytes })).stdout.split("\0").filter(Boolean);
  const changed = [
    ...await git("diff", "--name-only", "--relative", "--no-renames", "-z", base, "--", ...owned),
    ...await git("ls-files", "--others", "--exclude-standard", "-z", "--", ...owned),
  ];
  return [...new Set(changed)].filter(file => shownPath(file) && owned.some(owner => within(owner, file))).sort();
}

type Change = { kind: "write"; text: string } | { kind: "delete" }
  | { kind: "edit"; before: string; after: string; all: boolean }
  | { kind: "patch"; diff: string };

function lines(text: string) { return text.match(/[^\n]*\n|[^\n]+$/g) ?? []; }

/** Replay a unified diff against the exact preimage. Ambiguous or incomplete hunks cannot attest bytes. */
function patch(before: string, diff: string): string {
  const source = lines(before);
  const input = lines(diff);
  const output: string[] = [];
  let cursor = 0;
  let i = 0;
  if (input[i]?.startsWith("--- ") && input[i + 1]?.startsWith("+++ ")) i += 2;
  requireEvidence(i < input.length);
  while (i < input.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*\n?$/.exec(input[i++]);
    requireEvidence(header);
    const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1);
    const start = Number(header[1]) - (oldCount > 0 ? 1 : 0);
    requireEvidence(start >= cursor && start <= source.length);
    for (; cursor < start; cursor++) output.push(source[cursor]);
    requireEvidence(Number(header[3]) - (newCount > 0 ? 1 : 0) === output.length);
    let removed = 0, added = 0;
    while (i < input.length && !input[i].startsWith("@@ ")) {
      const line = input[i++];
      const op = line[0];
      requireEvidence(op === " " || op === "-" || op === "+");
      let value = line.slice(1);
      if (input[i]?.trimEnd() === "\\ No newline at end of file") {
        value = value.replace(/\n$/, "");
        i++;
      }
      if (op !== "+") {
        requireEvidence(value === source[cursor++]);
        removed++;
      }
      if (op !== "-") { output.push(value); added++; }
    }
    requireEvidence(added === newCount && removed === oldCount);
  }
  return output.join("") + source.slice(cursor).join("");
}

function decode(data: Buffer) {
  const text = data.toString("utf8");
  requireEvidence(Buffer.from(text).equals(data));
  return text;
}

export class DelegatedFiles {
  private readonly states = new Map<string, { initial: string | null; value: string | null }>();
  constructor(private root: string, private base: string, private owned: string[]) {}

  private async baseFile(relative: string): Promise<string | null> {
    requireEvidence(/^(?:[\da-f]{40}|[\da-f]{64})$/.test(this.base));
    const git = (...args: string[]) => run("git", ["--literal-pathspecs", "-C", this.root, ...args],
      { env: gitEnvironment(), encoding: "buffer", timeout: 10_000, maxBuffer: maxBytes });
    const entry = (await git("ls-tree", "-z", this.base, "--", relative)).stdout.toString();
    if (entry === "") return null;
    const m = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry);
    requireEvidence(m && entry.slice(m[0].length) === relative + "\0");
    return decode((await git("cat-file", "blob", m[1])).stdout);
  }

  async apply(file: string, cwd: string, change: Change) {
    requireEvidence(typeof file === "string" && file && path.isAbsolute(cwd));
    const root = await realpath(this.root);
    const absolute = path.resolve(cwd, file);
    // Worktrees may be reached via a symlinked workspace root (and /tmp on macOS).
    const directory = await realpath(path.dirname(absolute));
    const relative = path.relative(root, path.join(directory, path.basename(absolute)));
    requireEvidence(relative && !relative.split(path.sep).some(p => p === ".." || p.toLowerCase() === ".git") &&
      !path.isAbsolute(relative) && this.owned.some(owner => within(owner, relative)), "files",
    { kind: "outside", file: shownPath(relative) });
    let state = this.states.get(relative);
    if (!state) {
      const initial = await this.baseFile(relative);
      state = { initial, value: initial };
      this.states.set(relative, state);
    }
    if (change.kind === "write") {
      requireEvidence(typeof change.text === "string");
      state.value = change.text;
    } else if (change.kind === "delete") {
      requireEvidence(state.value !== null);
      state.value = null;
    } else if (change.kind === "patch") {
      requireEvidence(state.value !== null && typeof change.diff === "string");
      state.value = patch(state.value, change.diff);
    } else {
      requireEvidence(state.value !== null && typeof change.before === "string" && change.before.length &&
        typeof change.after === "string" && state.value.includes(change.before));
      const parts = state.value.split(change.before);
      requireEvidence(change.all || parts.length === 2);
      state.value = parts.join(change.after);
    }
  }

  async verify() {
    requireEvidence(this.states.size > 0, "files", { kind: "noRecord" });
    const files: string[] = [];
    for (const [relative, state] of this.states) {
      const full = path.join(this.root, relative);
      const stat = await lstat(full).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const detail = { kind: "differs", file: shownPath(relative) } as const;
      if (state.value === null) requireEvidence(stat === null, "files", detail);
      else requireEvidence(stat?.isFile() && stat.size <= maxBytes &&
        await realpath(full) === path.join(await realpath(this.root), relative) &&
        (await readFile(full)).equals(Buffer.from(state.value)), "files", detail);
      if (state.initial !== state.value) files.push(relative);
    }
    requireEvidence(files.length > 0, "files", { kind: "noChange" });
    return files.sort();
  }
}
