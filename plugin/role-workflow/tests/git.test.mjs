import { gitTestEnvironment } from "./git-test-environment.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, chmod, lstat, mkdir, readFile, realpath, rename, symlink, truncate, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRepoProbe } from "../server/git.ts";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", env: gitTestEnvironment() }).toString();

test("AC-302: remote tip reuses the exact push URL and distinguishes absent branches from query failures", async () => {
  const target = { repository: "/repo", remote: "origin", branch: "main", commit: "a".repeat(40) };
  const tip = "b".repeat(40), ref = "refs/heads/main", url = "ssh://git@example.invalid/push.git";
  for (const variant of ["tip", "absent", "offline", "timeout", "wrong-ref", "bad-hash", "multiple-urls"]) {
    const calls = [];
    const probe = createRepoProbe(async (cwd, args, options) => {
      calls.push(structuredClone({ cwd, args, options }));
      if (args[0] === "check-ref-format") return "";
      if (args[0] === "remote") return variant === "multiple-urls" ? `${url}\n${url}/other\n` : `${url}\n`;
      assert.deepEqual(args, ["-c", "protocol.ext.allow=never", "ls-remote", "--exit-code", "--", url, ref]);
      assert.deepEqual(options, { timeout: 20_000 });
      if (variant === "timeout") throw Object.assign(new Error("timeout"), { killed: true, signal: "SIGTERM" });
      if (variant === "absent" || variant === "offline") throw Object.assign(new Error(variant), { code: variant === "absent" ? 2 : 128 });
      return `${variant === "bad-hash" ? "invalid" : tip}\t${variant === "wrong-ref" ? `refs/heads/nested/${ref}` : ref}\n`;
    });
    assert.equal(await probe.remoteTip(target), variant === "tip" ? tip : variant === "absent" ? "" : null, variant);
    assert.ok(calls.every(call => call.cwd === "/repo" && ["check-ref-format", "remote", "-c"].includes(call.args[0])));
    assert.equal(calls.filter(call => call.args.includes("ls-remote")).length, variant === "multiple-urls" ? 0 : 1);
  }
});

test("AC-302 R11-1: commit presence distinguishes missing objects from repository or permission errors", async () => {
  const hash = "b".repeat(40);
  for (const code of [0, 1, 128, "EACCES"]) {
    const probe = createRepoProbe(async (cwd, args) => {
      assert.deepEqual(args, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`]);
      if (code) throw Object.assign(new Error("lookup failed"), { code });
      return `${hash}\n`;
    });
    assert.equal(await probe.hasCommit("/repo", hash), code === 0 ? true : code === 1 ? false : null);
  }
  const denied = createRepoProbe(async () => { throw Object.assign(new Error("read failed"), { code: 1, stderr: "error: Permission denied" }); });
  assert.equal(await denied.hasCommit("/repo", hash), null);
});

test("AC-302 R11-1: a real corrupt commit is unreadable rather than a missing object", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "git-corrupt-object-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  git(dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const hash = git(dir, "rev-parse", "HEAD").trim();
  const object = path.join(dir, ".git", "objects", hash.slice(0, 2), hash.slice(2));
  await chmod(object, 0o600);
  await writeFile(object, "corrupt fixture object");
  assert.equal(await createRepoProbe().hasCommit(dir, hash), null);
});

test("probe reads the baseline, what changed since it, and whether an explicit target is pushed", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "role-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = path.join(root, "work");
  git(root, "init", "-q", "--bare", "remote.git");
  git(root, "init", "-q", "work");
  for (const [key, value] of [
    ["user.email", "test@example.com"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
  ])
    git(work, "config", key, value);
  const probe = createRepoProbe();
  assert.equal(await probe.snapshot(root), null, "a plain folder has no baseline");
  assert.equal(await probe.snapshot(work), null, "nor does a repository without a commit");
  await writeFile(path.join(work, "a.txt"), "one\n");
  git(work, "add", "a.txt");
  git(work, "commit", "-qm", "first");
  const branch = git(work, "symbolic-ref", "--short", "HEAD").trim();
  const target = { repository: await probe.repository(work), remote: "origin", branch, commit: git(work, "rev-parse", "HEAD").trim() };
  assert.equal(await probe.pushedTarget(target), null, "no remote means git cannot tell");
  git(work, "remote", "add", "origin", path.join(root, "remote.git"));
  // Populate only the disposable local fixture; no user remote is written by tests.
  git(path.join(root, "remote.git"), "fetch", "-q", work, `HEAD:refs/heads/${branch}`);
  git(work, "config", `branch.${branch}.remote`, "origin");
  git(work, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  git(work, "fetch", "-q", "origin");
  assert.equal(await probe.pushedTarget(target), true);
  assert.equal(await probe.hasCommit(work, target.commit), true);
  assert.equal(await probe.hasCommit(work, "0".repeat(40)), false);
  assert.equal(await probe.commit(work, target.commit.slice(0, 7)), target.commit);
  assert.equal(
    await probe.commit(work, "HEAD"),
    null,
    "an execution hash cannot be replaced by current HEAD",
  );
  await writeFile(path.join(work, "old.txt"), "left by the user\n");
  const baseline = await probe.snapshot(work);
  assert.match(baseline.head, /^[0-9a-f]{40}$/);
  assert.deepEqual(
    baseline.dirty.map((row) => row.split("\t")[0]),
    ["?? old.txt"],
  );
  assert.match(await probe.changes(work, baseline), /달라진 파일이 감지되지 않았다/);

  await writeFile(path.join(work, "a.txt"), "one\ntwo\n");
  git(work, "commit", "-qam", "second");
  await writeFile(path.join(work, "new.txt"), "made by the executor\n");
  const text = await probe.changes(work, baseline);
  assert.match(text, /새 커밋:\n[0-9a-f]+ second/);
  assert.match(text, /a\.txt \| 1 \+/);
  assert.match(text, /★ \?\? new\.txt/);
  assert.match(text, /\n {2}\?\? old\.txt/);
  assert.doesNotMatch(text, /감지되지 않았다/);
  const later = { ...target, commit: git(work, "rev-parse", "HEAD").trim() };
  assert.equal(await probe.pushedTarget(later), false);
  assert.equal(
    await probe.pushedTarget(target),
    true,
    "a later local commit does not change the saved push target",
  );
  git(work, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  assert.equal(git(work, "rev-list", "--count", "@{u}..HEAD").trim(), "0");
  assert.equal(await probe.pushedTarget(later), false, "a stale local tracking ref cannot fake a push");
  git(path.join(root, "remote.git"), "fetch", "-q", work, `HEAD:refs/heads/${branch}`);
  assert.equal(await probe.pushedTarget(later), true, "only the remote containing the commit qualifies");
  git(work, "remote", "set-url", "origin", path.join(root, "missing.git"));
  assert.equal(
    await probe.pushedTarget(later),
    null,
    "an unavailable remote never establishes completion",
  );
});

test("a second edit to an already modified file still counts as a change", async (t) => {
  const work = await mkdtemp(path.join(tmpdir(), "role-git-dirty-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  git(work, "init", "-q");
  for (const [key, value] of [
    ["user.email", "test@example.com"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
  ])
    git(work, "config", key, value);
  await writeFile(path.join(work, "한글 파일.ts"), "one\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "first");
  // The first cycle left the file uncommitted, which is where a correction cycle starts.
  await writeFile(path.join(work, "한글 파일.ts"), "one\ntwo\n");
  const probe = createRepoProbe();
  const baseline = await probe.snapshot(work);
  assert.match(await probe.changes(work, baseline), /달라진 파일이 감지되지 않았다/);
  await writeFile(path.join(work, "한글 파일.ts"), "one\ntwo\nthree and more\n");
  const text = await probe.changes(work, baseline);
  assert.match(text, /★  M 한글 파일\.ts/);
  assert.doesNotMatch(text, /감지되지 않았다/);
});

test("changes are seen from a subfolder of the repository and inside an untracked folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "role-git-sub-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  for (const [key, value] of [
    ["user.email", "test@example.com"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
  ])
    git(root, "config", key, value);
  const { mkdir } = await import("node:fs/promises");
  const sub = path.join(root, "packages", "app");
  await mkdir(path.join(sub, "new", "deep"), { recursive: true });
  await writeFile(path.join(sub, "a.ts"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "first");
  await writeFile(path.join(sub, "a.ts"), "one\ntwo\n");
  await writeFile(path.join(sub, "new", "deep", "b.ts"), "first\n");
  const probe = createRepoProbe();
  const baseline = await probe.snapshot(sub);
  assert.ok(
    baseline.dirty.every((row) => !row.endsWith("\t-")),
    "every changed file was found from the repository root",
  );
  assert.match(await probe.changes(sub, baseline), /달라진 파일이 감지되지 않았다/);
  await writeFile(path.join(sub, "a.ts"), "one\ntwo\nthree and more\n");
  await writeFile(path.join(sub, "new", "deep", "b.ts"), "first\nsecond and more\n");
  const text = await probe.changes(sub, baseline);
  assert.match(text, /★  M packages\/app\/a\.ts/);
  assert.match(text, /★ \?\? packages\/app\/new\/deep\/b\.ts/);
});

async function parentFolder(t) {
  const root = await mkdtemp(path.join(tmpdir(), "role-git-children-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function childRepo(root, name) {
  const child = path.join(root, name);
  git(root, "init", "-q", name);
  git(child, "config", "user.email", "test@example.com");
  git(child, "config", "user.name", "test");
  git(child, "config", "commit.gpgsign", "false");
  await writeFile(path.join(child, "a.txt"), "one\n");
  git(child, "add", ".");
  git(child, "commit", "-qm", "first");
  return child;
}

test("subagent comparison preserves pre-existing dirty paths and detects independent index, content and mode edits", async t => {
  const work = await childRepo(await parentFolder(t), "work");
  for (const name of ["content", "index", "mode", "restored", "unchanged"])
    await writeFile(path.join(work, name), "base");
  git(work, "add", "--", ".");
  git(work, "commit", "-qm", "tracked files");

  for (const name of ["content", "index", "unchanged", "untracked"])
    await writeFile(path.join(work, name), "left");
  git(work, "add", "--", "unchanged");
  await writeFile(path.join(work, "unchanged"), "base");
  const savedTime = new Date("2025-01-05T00:00:00Z");
  const content = path.join(work, "content");
  await utimes(content, savedTime, savedTime);
  const savedStat = await lstat(content);
  const probe = createRepoProbe();
  const capture = await probe.captureSubagentBaseline(work);
  assert.ok(capture);
  const baseline = JSON.parse(JSON.stringify(capture));
  const index = path.join(work, ".git", "index");
  const originalIndex = await readFile(index);
  assert.deepEqual(await probe.compareSubagentBaseline(work, baseline), []);
  assert.deepEqual(await readFile(index), originalIndex);

  await writeFile(content, "edit");
  await utimes(content, savedTime, savedTime);
  assert.equal((await lstat(content)).size, savedStat.size);
  assert.equal((await lstat(content)).mtimeMs, savedStat.mtimeMs);
  git(work, "add", "--", "index");
  await chmod(path.join(work, "mode"), 0o755);
  await writeFile(path.join(work, "restored"), "temporary edit");
  await writeFile(path.join(work, "restored"), "base");
  await utimes(path.join(work, "unchanged"), savedTime, savedTime);
  assert.deepEqual(await probe.compareSubagentBaseline(work, baseline), ["content", "index", "mode"]);
  assert.equal(await readFile(path.join(work, "untracked"), "utf8"), "left");
});

test("subagent comparison keeps NUL-delimited paths for committed, staged and untracked moves", async t => {
  const work = await childRepo(await parentFolder(t), "work \n");
  const committed = "추적\t변경\n 한글 ";
  const deleted = " 사라진\n파일 ";
  const source = " 이동\t전 \n";
  const destination = " 이동\n후 \t";
  const untracked = " 구\t미추적\n 이름 ";
  const renamed = " 새\n미추적\t 이름 ";
  for (const file of [committed, deleted, source])
    await writeFile(path.join(work, file), "base");
  git(work, "add", "--", ".");
  git(work, "commit", "-qm", "tracked names");
  await writeFile(path.join(work, deleted), "dirty before");
  await writeFile(path.join(work, untracked), "to move");
  const probe = createRepoProbe();
  const baseline = await probe.captureSubagentBaseline(work);
  assert.ok(baseline);
  assert.equal(baseline.root, await realpath(work));
  await writeFile(path.join(work, committed), "committed change");
  git(work, "commit", "--only", "-qm", "changed", "--", committed);
  git(work, "mv", "--", source, destination);
  await rm(path.join(work, deleted));
  await rename(path.join(work, untracked), path.join(work, renamed));
  assert.deepEqual(await probe.compareSubagentBaseline(work, baseline),
    [committed, deleted, source, destination, untracked, renamed].sort());
  assert.deepEqual(await probe.changedFiles(work, baseline.head),
    [committed, deleted, source, destination, renamed].sort());
});

test("subagent comparison reads link targets as text and leaves files beyond a symlink untouched", async t => {
  const root = await parentFolder(t);
  const work = await childRepo(root, "work");
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "file"), "outside");
  await mkdir(path.join(work, "dir"));
  await writeFile(path.join(work, "dir", "file"), "tracked");
  git(work, "add", "--", ".");
  git(work, "commit", "-qm", "tracked directory");
  await symlink(path.join(outside, "file"), path.join(work, "link"));
  const probe = createRepoProbe();
  const baseline = await probe.captureSubagentBaseline(work);
  assert.ok(baseline);
  await truncate(path.join(outside, "file"), 65 * 1024 * 1024);
  assert.deepEqual(await probe.compareSubagentBaseline(work, baseline), []);

  await rm(path.join(work, "link"));
  await symlink(path.join(outside, "missing"), path.join(work, "link"));
  await rm(path.join(work, "dir"), { recursive: true });
  await symlink(outside, path.join(work, "dir"));
  assert.deepEqual(await probe.compareSubagentBaseline(work, baseline), ["dir", "dir/file", "link"]);
  assert.equal((await lstat(path.join(outside, "file"))).size, 65 * 1024 * 1024);
});

test("subagent comparison fails closed for over-limit evidence and invalid saved baselines", async t => {
  const root = await parentFolder(t);
  const work = await childRepo(root, "work");
  const another = await childRepo(root, "another");
  const probe = createRepoProbe();
  const baseline = await probe.captureSubagentBaseline(work);
  assert.ok(baseline);
  assert.equal(await probe.compareSubagentBaseline(another, baseline), null);
  assert.equal(await probe.compareSubagentBaseline(work, { ...baseline, dirty: [["../outside", "0".repeat(64)]] }), null);
  const large = path.join(work, "large");
  await writeFile(large, "");
  await truncate(large, 65 * 1024 * 1024);
  assert.equal(await probe.captureSubagentBaseline(work), null);
  assert.equal(await probe.compareSubagentBaseline(work, baseline), null);
  assert.equal((await lstat(large)).size, 65 * 1024 * 1024);
  await rm(large);

  for (let i = 0; i < 401; i++) await writeFile(path.join(work, `file-${i}`), "evidence");
  assert.equal(await probe.captureSubagentBaseline(work), null);
  assert.equal(await probe.compareSubagentBaseline(work, baseline), null);
  assert.equal(await readFile(path.join(work, "file-400"), "utf8"), "evidence");
  assert.equal(await probe.captureSubagentBaseline(root), null);
});

test("subagent comparison does not run a repository's configured clean filter", async t => {
  const work = await childRepo(await parentFolder(t), "work");
  await writeFile(path.join(work, ".gitattributes"), "a.txt filter=fixture\n");
  git(work, "add", "--", ".gitattributes");
  git(work, "commit", "-qm", "attributes");
  git(work, "config", "filter.fixture.clean", "touch filter-ran; cat");
  git(work, "config", "filter.fixture.required", "true");
  await writeFile(path.join(work, "a.txt"), "first change");
  const probe = createRepoProbe();
  const baseline = await probe.captureSubagentBaseline(work);
  assert.ok(baseline);
  await writeFile(path.join(work, "a.txt"), "next change");
  assert.deepEqual(await probe.compareSubagentBaseline(work, baseline), ["a.txt"]);
  await assert.rejects(lstat(path.join(work, "filter-ran")), { code: "ENOENT" });
});

test("subagent comparison leaves initialized submodules unverified without running their filters", async t => {
  const root = await parentFolder(t);
  const child = await childRepo(root, "child");
  const work = await childRepo(root, "work");
  await writeFile(path.join(child, ".gitattributes"), "a.txt filter=fixture\n");
  git(child, "add", "--", ".gitattributes");
  git(child, "commit", "-qm", "attributes");
  const probe = createRepoProbe();
  const baseline = await probe.captureSubagentBaseline(work);
  assert.ok(baseline);

  git(work, "-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "module");
  git(work, "commit", "-qm", "submodule");
  const module = path.join(work, "module");
  git(module, "config", "filter.fixture.clean", "touch filter-ran; cat");
  await writeFile(path.join(module, "a.txt"), "dirty submodule");
  assert.equal(await probe.captureSubagentBaseline(work), null);
  assert.equal(await probe.compareSubagentBaseline(work, baseline), null);
  await assert.rejects(lstat(path.join(module, "filter-ran")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(module, "a.txt"), "utf8"), "dirty submodule");
});

test("parent baseline separates two repositories and only one changes", async (t) => {
  const root = await parentFolder(t);
  const a = await childRepo(root, "alpha");
  await childRepo(root, "beta");
  const probe = createRepoProbe();
  const baseline = await probe.snapshot(root);
  assert.deepEqual(
    baseline.repositories.map((r) => r.name),
    ["alpha", "beta"],
  );
  assert.match(await probe.changes(root, baseline), /달라진 파일이 감지되지 않았다/);
  await writeFile(path.join(a, "new.txt"), "new");
  const text = await probe.changes(root, baseline);
  assert.match(text, /조사 범위.*alpha, beta/);
  assert.match(text, /저장소: alpha[\s\S]*★ \?\? new.txt[\s\S]*저장소: beta/);
  assert.doesNotMatch(text, /감지되지 않았다/);
});
test("parent scan ignores symlinks, node_modules, hidden directories and grandchildren", async (t) => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const root = await parentFolder(t);
  const outside = await parentFolder(t);
  const target = await childRepo(outside, "target");
  await symlink(target, path.join(root, "linked"));
  await childRepo(root, "node_modules");
  await childRepo(root, ".hidden");
  await mkdir(path.join(root, "plain"));
  await childRepo(path.join(root, "plain"), "nested");
  const probe = createRepoProbe();
  assert.equal(await probe.snapshot(root), null);
  await childRepo(root, "included");
  assert.deepEqual(
    (await probe.snapshot(root)).repositories.map((r) => r.name),
    ["included"],
  );
});
test("an empty folder has no baseline", async (t) => {
  assert.equal(await createRepoProbe().snapshot(await parentFolder(t)), null);
});
test("old single-repository baseline retains the exact evidence format", async (t) => {
  const root = await parentFolder(t);
  const child = await childRepo(root, "work");
  const head = git(child, "rev-parse", "HEAD").trim();
  const baseline = { head, dirty: [] };
  const probe = createRepoProbe();
  assert.deepEqual(await probe.snapshot(child), baseline);
  assert.equal(
    await probe.changes(child, baseline),
    `플러그인이 git에서 직접 수집한 변경 증거 (실행 전 커밋 ${head.slice(0, 8)} 기준, 실행 보고와 대조할 것):\n실행 전과 비교해 달라진 파일이 감지되지 않았다. 보고된 변경이 실제로 있는지 확인할 것.`,
  );
});
test("a missing child keeps other evidence and never claims no changes", async (t) => {
  const root = await parentFolder(t);
  const a = await childRepo(root, "alpha");
  await childRepo(root, "beta");
  const probe = createRepoProbe();
  const baseline = await probe.snapshot(root);
  await rm(a, { recursive: true });
  const text = await probe.changes(root, baseline);
  assert.match(text, /저장소: alpha\n변경 증거를 수집하지 못했다/);
  assert.match(text, /저장소: beta\n플러그인이 git/);
  assert.doesNotMatch(text, /감지되지 않았다/);
});
test("child scan is bounded to eight directories and discloses the incomplete range", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const root = await parentFolder(t);
  await childRepo(root, "00repo");
  for (let i = 1; i <= 8; i++) await mkdir(path.join(root, `dir${i}`));
  const probe = createRepoProbe();
  const baseline = await probe.snapshot(root);
  assert.equal(baseline.incomplete, true);
  const text = await probe.changes(root, baseline);
  assert.match(text, /조사 범위 제한/);
  assert.doesNotMatch(text, /감지되지 않았다/);
});


for (const [name, flags, modules, expected] of [
  ["assume-unchanged", "h file\0", "", /assume-unchanged/],
  ["skip-worktree", "S file\0", "", /skip-worktree/],
  ["submodule advanced", "", "+abc module\n", /submodule/],
  ["submodule uninitialized", "", "-abc module\n", /submodule/],
  ["submodule conflicted", "", "Uabc module\n", /submodule/],
  ["ordinary tracked file", "H file\0", "", null],
]) test(`AC-205 D-1: ${name} cleanup probe uses only the specified read commands`, async () => {
  const calls = [];
  const probe = createRepoProbe(async (cwd, args) => {
    calls.push(structuredClone({ cwd, args }));
    if (args[0] === "ls-files") return flags;
    if (args[0] === "submodule") return args[1] === "status" ? modules : "";
    if (args[0] === "reflog") return "";
    throw Error("unexpected Git command");
  });
  const hazards = await probe.cleanupHazards("/repo", "a".repeat(40));
  if (expected) assert.match(hazards.join(" "), expected);
  else assert.deepEqual(hazards, []);
  assert.deepEqual(calls, [
    { cwd: "/repo", args: ["ls-files", "-v", "-z"] },
    { cwd: "/repo", args: ["submodule", "status", "--recursive"] },
    { cwd: "/repo", args: ["reflog", "show", "--format=%H", "HEAD"] },
    { cwd: "/repo", args: ["submodule", "foreach", "--quiet", "--recursive", 'git -c core.fsmonitor=false status --porcelain --untracked-files=all && git log --branches --not --remotes --oneline -1 && git log HEAD --not --remotes --oneline -1'] },
  ]);
});

test("AC-205 N-3: all HEAD reflog hashes use one reachability process and bounded output failures carry a reason", async () => {
  const hashes = ["a".repeat(40), "b".repeat(40)];
  const calls = [];
  const probe = createRepoProbe(async (cwd, args) => {
    calls.push(structuredClone({ cwd, args }));
    if (args[0] === "reflog") return hashes.join("\n");
    if (args[0] === "rev-list") return hashes[0];
    return "";
  });
  assert.match((await probe.cleanupHazards("/repo", "c".repeat(40))).join(" "), /reflog/);
  assert.deepEqual(calls.filter(c => c.args[0] === "rev-list"), [{ cwd: "/repo", args: ["rev-list", "--max-count=1", ...hashes, "--not", "c".repeat(40), "--"] }]);
  assert.equal(calls.some(c => ["merge-base", "cat-file"].includes(c.args[0])), false);
  const limit = createRepoProbe(async () => { throw Object.assign(Error("large"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }); });
  await assert.rejects(limit.cleanupHazards("/repo", hashes[0]), /32MB.*확인하지 못/);
  const many = createRepoProbe(async (cwd, args) => args[0] === "reflog" ? Array.from({ length: 2001 }, (_, i) => i.toString(16).padStart(40, "0")).join("\n") : "");
  await assert.rejects(many.cleanupHazards("/repo", hashes[0]), /2000개.*확인하지 못/);
});

for (const kind of ["uncommitted", "branch-only-unpushed", "detached-unpushed"])
test(`AC-205 N-3: initialized submodule ${kind} is skipped even when parent status hides it`, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "submodule-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sub = path.join(root, "sub"), parent = path.join(root, "parent");
  for (const repo of [sub, parent]) {
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base");
  }
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "module");
  git(parent, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qam", "module");
  const module = path.join(parent, "module");
  const base = git(module, "rev-parse", "HEAD").trim();
  if (kind === "uncommitted") await writeFile(path.join(module, "untracked"), "keep");
  else {
    git(module, "checkout", "-q", kind === "detached-unpushed" ? "--detach" : "-b", ...(kind === "detached-unpushed" ? [] : ["private"]));
    git(module, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "private");
    if (kind === "branch-only-unpushed") git(module, "checkout", "--detach", "-q", base);
  }
  git(parent, "config", "submodule.module.ignore", "all");
  assert.equal(git(parent, "status", "--porcelain").trim(), "");
  const head = git(parent, "rev-parse", "HEAD").trim();
  assert.match((await createRepoProbe().cleanupHazards(parent, head)).join(" "), /초기화된 submodule.*미커밋.*원격/);
});

test("AC-205 N-3: submodule timeout preserves the cause and tells how to archive directly", async () => {
  const probe = createRepoProbe(async (cwd, args) => {
    if (args[0] === "submodule" && args[1] === "foreach") throw Object.assign(Error("timed out"), { killed: true, signal: "SIGTERM" });
    return "";
  });
  await assert.rejects(probe.cleanupHazards("/repo", "a".repeat(40)), error => {
    assert.match(error.message, /서브모듈\(submodule\) 조회가 5초/);
    assert.match(error.message, /Paseo에서 해당 작업 공간을 직접 보관/);
    assert.match(error.message, /커밋하지 않은 파일.*지워집니다/);
    return true;
  });
});

test("AC-205 N-3: overflowing submodule output remains a buffer limit reason rather than a timeout", async () => {
  const probe = createRepoProbe(async (cwd, args) => {
    if (args[0] === "submodule" && args[1] === "foreach") throw Object.assign(Error("buffer full"), { killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    return "";
  });
  await assert.rejects(probe.cleanupHazards("/repo", "a".repeat(40)), /32MB/);
});

test("REQ-07.AC-01-T1 pushedTarget treats only merge-base exit 1 as missing and other ancestry failures as unknown", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "role-git-ancestry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = path.join(root, "work"), remote = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "remote.git");
  git(root, "init", "-q", "work");
  for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "test"], ["commit.gpgsign", "false"], ["gc.auto", "0"], ["core.commitGraph", "false"]])
    git(work, "config", key, value);
  const commit = message => { git(work, "commit", "-q", "--allow-empty", "-m", message); return git(work, "rev-parse", "HEAD").trim(); };
  const base = commit("base");
  const branch = git(work, "symbolic-ref", "--short", "HEAD").trim();
  const local = commit("local only");
  git(work, "checkout", "-q", "-b", "other", base);
  const advertised = commit("remote side");
  git(remote, "fetch", "-q", work, `${advertised}:refs/heads/${branch}`);
  git(work, "remote", "add", "origin", remote);
  const target = { repository: work, remote: "origin", branch, commit: local };
  const probe = createRepoProbe();
  assert.equal(await probe.pushedTarget(target), false, "a real non-ancestor (exit 1) is missing");
  // Damage the shared parent: both commits stay readable, but the ancestry walk itself fails.
  const object = path.join(work, ".git", "objects", base.slice(0, 2), base.slice(2));
  await chmod(object, 0o600);
  await writeFile(object, "corrupt fixture object");
  assert.equal(await probe.pushedTarget(target), null, "a damaged ancestry walk cannot tell");

  for (const failure of [
    { code: 128 },
    { code: 129 },
    { killed: true, signal: "SIGTERM", code: null },
    { code: "ETIMEDOUT" },
  ]) {
    const stub = createRepoProbe(async (cwd, args) => {
      if (args[0] === "cat-file" || args[0] === "check-ref-format") return "";
      if (args[0] === "remote") return "/remote.git\n";
      if (args.includes("ls-remote")) return `${"b".repeat(40)}\trefs/heads/main\n`;
      if (args[0] === "merge-base") throw Object.assign(new Error("merge-base failed"), failure);
      throw new Error(`unexpected git ${args.join(" ")}`);
    });
    const fake = { repository: "/repo", remote: "origin", branch: "main", commit: "a".repeat(40) };
    assert.equal(await stub.pushedTarget(fake), null, JSON.stringify(failure));
  }
  const missing = createRepoProbe(async (cwd, args) => {
    if (args[0] === "merge-base") throw Object.assign(new Error("not ancestor"), { code: 1 });
    if (args[0] === "remote") return "/remote.git\n";
    if (args.includes("ls-remote")) return `${"b".repeat(40)}\trefs/heads/main\n`;
    return "";
  });
  assert.equal(await missing.pushedTarget({ repository: "/repo", remote: "origin", branch: "main", commit: "a".repeat(40) }), false);
});
