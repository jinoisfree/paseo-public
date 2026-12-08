import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { branchIdSchema } from "../shared/parallel-plan";
import { git } from "./git";

export const MAX_PARALLEL_PATHS = 5000;

export async function registeredWorktrees(repository: string): Promise<string[]> {
  const entries = await git(repository, ["worktree", "list", "--porcelain", "-z"]);
  return entries.split("\0\0").flatMap(entry => {
    const fields = entry.split("\0");
    const worktree = fields.find(field => field.startsWith("worktree "));
    return !worktree || fields.some(field => field.startsWith("prunable")) ? [] : [worktree.slice(9)];
  });
}

export function branchLocation(repository: string, number: number, parentId: string, id: string) {
  branchIdSchema.parse(id);
  const short = parentId.slice(0, 8);
  if (!/^[a-zA-Z0-9-]{1,8}$/.test(short) || !Number.isSafeInteger(number) || number < 0)
    throw new Error("병렬 작업 식별자를 확인하세요.");
  const suffix = number + "-" + short + "-b-" + id;
  return {
    path: path.join(path.dirname(repository), ".worktrees", "rw-" + suffix),
    branch: "role-workflow/" + suffix,
    env: {
      GIT_COMMITTER_NAME: "role-workflow " + id,
      GIT_COMMITTER_EMAIL: "rw-" + short + "-b-" + id + "@role-workflow.invalid",
    },
  };
}

export async function addBranchWorktree(
  repository: string,
  location: {path:string; branch:string},
  base: string,
) {
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("갈래 기준 커밋을 확인할 수 없습니다.");
  const exists = await lstat(location.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (exists) throw new Error("갈래 worktree 경로가 이미 있습니다: " + location.path);
  await git(
    repository,
    ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-b", location.branch, "--", location.path, base],
    { timeout: 120000 },
  );
}

async function fileDigest(file: string) {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return "deleted";
  const hash = createHash("sha256");
  if (stat.isSymbolicLink()) hash.update(await readlink(file, { encoding: "buffer" }));
  else if (stat.isFile()) for await (const chunk of createReadStream(file)) hash.update(chunk);
  else throw new Error("확인 불가: 일반 파일 또는 링크가 아닙니다: " + file);
  return stat.mode + ":" + hash.digest("hex");
}

export async function plannerSnapshot(repository: string, docs: string, limit = MAX_PARALLEL_PATHS) {
  const relative = path.relative(repository, docs);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("작업 문서 폴더가 저장소 내부에 있어야 합니다.");
  const scope = ["--", ".", ":(top,exclude,literal)" + relative];
  const [head, branch, status, index] = await Promise.all([
    git(repository, ["rev-parse", "HEAD"]),
    git(repository, ["symbolic-ref", "HEAD"]),
    git(repository, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", ...scope]),
    git(repository, ["ls-files", "--stage", "-z", ...scope]),
  ]);
  const rows = status.split("\0").filter(Boolean);
  if (rows.length > limit) throw new Error("확인 불가: 격리 비교 경로 상한 초과");
  const files: [string, string][] = [];
  for (const row of rows) {
    const name = row.slice(3);
    files.push([name, row.slice(0, 2) + ":" + (await fileDigest(path.join(repository, name)))]);
  }
  return {
    head: head.trim(),
    branch: branch.trim(),
    index: createHash("sha256").update(index).digest("hex"),
    files,
  };
}

export type PlannerSnapshot = Awaited<ReturnType<typeof plannerSnapshot>>;
export function plannerViolation(before: PlannerSnapshot, after: PlannerSnapshot) {
  if (before.head !== after.head || before.branch !== after.branch) return "계획 브랜치 또는 HEAD 변경";
  if (before.index !== after.index) return "계획 저장소 인덱스 변경";
  const baseline = new Map(before.files),
    current = new Map(after.files);
  for (const name of new Set([...baseline.keys(), ...current.keys()])) {
    if (baseline.get(name) !== current.get(name)) return "계획 폴더 변경: " + name;
  }
  return null;
}

export async function parallelRefs(repository: string, names: string[]) {
  const result: Record<string, string> = {};
  const selected = new Set(names.map((name) => "refs/heads/" + name));
  const lines = await git(repository, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]);
  for (const row of lines.trimEnd().split("\n")) {
    const [ref, sha] = row.split(" ");
    if (selected.has(ref)) result[ref.slice("refs/heads/".length)] = sha;
  }
  return result;
}

export async function commitViolation(
  repository: string,
  input: {
    base: string;
    tip: string;
    reported: string;
    email: string;
    allowedInherit: string[];
    accepted: string[];
    initialRefs: Record<string, string>;
    currentRefs: Record<string, string>;
  },
) {
  const { base, tip, reported, email, allowedInherit, accepted, initialRefs, currentRefs } = input;
  if (!tip || tip !== reported) return "보고한 커밋과 갈래 tip이 다릅니다.";
  await git(repository, ["merge-base", "--is-ancestor", base, tip]);
  const own = await git(repository, [
    "log",
    "--format=%H %ce",
    tip,
    "--not",
    base,
    ...allowedInherit,
    ...accepted,
  ]);
  for (const row of own.trim().split("\n").filter(Boolean)) {
    const [sha, marker] = row.split(" ");
    if (marker !== email)
      return (marker?.endsWith("@role-workflow.invalid") ? "귀속 오류: " : "출처 미확인: ") + sha;
  }
  for (const [ref, previous] of Object.entries(initialRefs)) {
    if (previous && !currentRefs[ref]) return "확인 불가: 사라진 브랜치 " + ref;
  }
  for (const [ref, current] of Object.entries(currentRefs)) {
    if (current === initialRefs[ref]) continue;
    const excluded = [initialRefs[ref] ?? base, ...accepted];
    const added = await git(repository, ["log", "--format=%H %ce", current, "--not", ...excluded]);
    for (const row of added.trim().split("\n")) {
      const [sha, marker] = row.split(" ");
      if (marker === email) return "다른 브랜치에 쓴 커밋: " + ref + " " + sha;
    }
  }
  return null;
}
