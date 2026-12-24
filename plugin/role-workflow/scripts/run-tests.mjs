// Runs every test file in tests/, the slowest first: `node --test` starts them by name and leaves cores idle at the end.
//   run-tests.mjs [--no-browser]
import { readFileSync, readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

// Files that take longer than their size suggests. A missing or outdated name only changes the order.
const SLOWEST = ["engine", "worktree-cleanup", "worktree", "managed-push", "directed-development", "parallel-development-12",
  "development-start-focus", "result-delivery-rollback"].map(name => `${name}.test.mjs`);

const tests = join(import.meta.dirname, "..", "tests");
const rank = name => SLOWEST.includes(name) ? SLOWEST.indexOf(name) : SLOWEST.length;
const names = readdirSync(tests).filter(name => name.endsWith(".test.mjs"))
  .filter(name => !process.argv.includes("--no-browser") || !readFileSync(join(tests, name), "utf8").includes("playwright"));
if (!names.length) throw new Error("돌릴 시험 파일이 없습니다.");
const files = names.map(name => ({ name, size: statSync(join(tests, name)).size }))
  .sort((a, b) => rank(a.name) - rank(b.name) || b.size - a.size).map(({ name }) => join(tests, name));

// test-home.mjs gives each file its own home unless one is inherited; this process has already made one for itself.
delete process.env.PASEO_TEST_HOME;
// `node --test` ends its files when stopped; run() leaves that to its caller.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { process.exitCode = 1; stop.abort(); });

run({ files, signal: stop.signal, concurrency: Number(process.env.TEST_HOST_JOBS) || Math.max(1, availableParallelism() - 1) })
  .on("test:fail", event => { if (!event.todo) process.exitCode = 1; })
  .compose(spec).pipe(process.stdout);
