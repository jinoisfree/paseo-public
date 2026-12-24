import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Spelled in two parts: the runner would take this file for a browser test.
const BROWSER = "/* play" + "wright */ ";
const passing = name => `import { test } from "node:test"; test(${JSON.stringify(name)}, () => {});`;

/** A copy of the runner with its own tests/ folder. */
async function project(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), "run-tests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "scripts"));
  await mkdir(path.join(dir, "tests"));
  await copyFile(path.join(import.meta.dirname, "../scripts/run-tests.mjs"), path.join(dir, "scripts/run-tests.mjs"));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, "tests", name), text);
  const { NODE_TEST_CONTEXT: _inherited, ...env } = process.env;
  return { cwd: dir, env: { ...env, TEST_HOST_JOBS: "1" } };
}

async function runner(t, files, ...args) {
  const { status, stdout } = spawnSync(process.execPath, ["scripts/run-tests.mjs", ...args], { ...await project(t, files), encoding: "utf8" });
  return { status, ran: [...stdout.matchAll(/^✔ (\S+)/gm)].map(match => match[1]) };
}

test("the runner starts known slow files first, then the largest, and skips other files", async t => {
  const { status, ran } = await runner(t, {
    "a.test.mjs": passing("small"), "b.test.mjs": passing("large") + " ".repeat(500),
    "worktree.test.mjs": passing("slow"), "helper.mjs": passing("helper"),
  });
  assert.equal(status, 0);
  assert.deepEqual(ran, ["slow", "large", "small"]);
});

test("--no-browser leaves out only the browser files", async t => {
  const files = { "a.test.mjs": passing("plain"), "b.test.mjs": BROWSER + passing("browser") };
  assert.deepEqual((await runner(t, files, "--no-browser")).ran, ["plain"]);
  assert.deepEqual((await runner(t, files)).ran.sort(), ["browser", "plain"]);
});

test("a failed test, a broken file, an early exit and an empty selection all fail the run", async t => {
  const ok = { "a.test.mjs": passing("plain") };
  for (const [label, text] of [
    ["failed", `import { test } from "node:test"; test("bad", () => { throw new Error("bad"); });`],
    ["broken", "syntax error("], ["exited", "process.exit(3);"],
  ]) assert.equal((await runner(t, { ...ok, "b.test.mjs": text })).status, 1, label);
  assert.notEqual((await runner(t, {})).status, 0);
  assert.notEqual((await runner(t, { "b.test.mjs": BROWSER }, "--no-browser")).status, 0);
});

test("each file gets its own home, as the real commands start it", async t => {
  const { scripts } = JSON.parse(await readFile(path.join(import.meta.dirname, "../package.json"), "utf8"));
  assert.equal(scripts["test:no-browser"], `${scripts.test} --no-browser`);
  const [command, ...args] = scripts.test.split(" ").filter((word, index, words) => word !== "tsx" && words[index + 1] !== "tsx");
  assert.equal(command, "node");
  const home = `import { test } from "node:test"; test(process.env.PASEO_HOME, () => {});`;
  const options = await project(t, { "a.test.mjs": home, "b.test.mjs": home });
  await copyFile(path.join(import.meta.dirname, "test-home.mjs"), path.join(options.cwd, "tests/test-home.mjs"));
  delete options.env.PASEO_TEST_HOME;
  const { stdout } = spawnSync(process.execPath, args, { ...options, encoding: "utf8" });
  const homes = [...stdout.matchAll(/^✔ (\S+)/gm)].map(match => match[1]);
  assert.equal(homes.length, 2, stdout);
  assert.ok(homes.every(name => name.includes("paseo-test-home-")), stdout);
  assert.notEqual(homes[0], homes[1]);
});

test("stopping the runner ends the running file and names it", async t => {
  const options = await project(t, { "hung.test.mjs":
    `import { test } from "node:test"; import { writeFileSync } from "node:fs";
     test("never", () => new Promise(() => { setTimeout(() => {}, 60_000); writeFileSync("pid", String(process.pid)); }));` });
  const child = spawn(process.execPath, ["scripts/run-tests.mjs"], options);
  t.after(() => child.kill("SIGKILL"));
  let output = "";
  child.stdout.on("data", data => { output += data; });
  const closed = new Promise(resolve => child.on("close", resolve));
  let pid = 0;
  while (!pid) {
    await new Promise(resolve => setTimeout(resolve, 20));
    pid = Number(await readFile(path.join(options.cwd, "pid"), "utf8").catch(() => "0"));
  }
  child.kill("SIGTERM");
  assert.equal(await closed, 1);
  assert.match(output, /hung\.test\.mjs/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
