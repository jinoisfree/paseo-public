import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { cliGate, gitGate } from "./parallel-rollout.mjs";

/** The deployed build the official updater restores. The build before the contract-9 family was never deployed. */
export const PREVIOUS_BUILD = "6c9f15a38e49597f5883dc71d034e6e15dcda602";
export const UNDEPLOYED_BUILD = "0eb04562fe2de0bd6b9ff8fda7edd737a24b6378";
const read = file => JSON.parse(readFileSync(file, "utf8"));

/**
 * Runs the real auto-update script against a local origin: the previous build is installed, the candidate (this
 * checkout's HEAD) is pulled and registered, and the old updater's verification is made to fail so that the
 * official rollback restores the previous build. The scenario supplies what happens in each of the three windows:
 * `during` (candidate active, verification held), `whileRolledBack` (previous build restored and restarted), and
 * `afterUpgrade` (a second, successful update installed the candidate again). With `rollback: "refused"` the previous
 * build is one whose own updater cannot restore a contract-9 family; the scenario then ends after `whileRolledBack`.
 */
export async function withOfficialUpdate({
  root, home, pluginDir, paseo, publicConfig, run, env, cli, detached, restart, waitFor, assert, gitPath, previous = PREVIOUS_BUILD, rollback = "succeeded", tag = "official",
  during, whileRolledBack, afterUpgrade,
}) {
  const code = resolve(pluginDir, "../..");
  const origin = join(root, `${tag}-origin.git`), operating = join(root, `${tag}-operating`);
  const stateDir = join(home, "role-workflow"), dataDir = join(root, `${tag}-update-state`);
  const stateFile = join(dataDir, "auto-update", "state.json");
  const pid = join(root, `${tag}.pid`), waiting = join(root, `${tag}-verification-waiting`);
  const fail = join(root, `${tag}-fail-verification`), once = join(root, `${tag}-verification-failed`);
  const app = join(root, `${tag}.app`), bin = join(app, "Contents", "Resources", "bin");
  const git = async (...args) => {
    const result = await run("git", args);
    assert(result.code === 0, result.stderr);
    return result.stdout.trim();
  };
  const candidate = await git("-C", code, "rev-parse", "HEAD");
  assert(candidate !== previous, "commit the candidate before testing the official updater");
  await git("-C", code, "merge-base", "--is-ancestor", previous, candidate);
  await git("clone", "--bare", code, origin);
  await git("-C", origin, "update-ref", "refs/heads/main", previous);
  await git("clone", "--branch", "main", origin, operating);
  await symlink(join(code, "node_modules"), join(operating, "node_modules"));
  await mkdir(bin, { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.18.2</string></dict></plist>');
  writeFileSync(join(bin, "paseo"), cliGate(paseo, pid, waiting, fail, once), { mode: 0o700 });
  writeFileSync(join(bin, "git"), gitGate(gitPath, stateDir, "none", join(root, `${tag}-git-cut`), fail), { mode: 0o700 });
  writeFileSync(publicConfig, JSON.stringify({ ...read(publicConfig), app, dataDir, logsDir: join(root, `${tag}-updater-logs`) }));
  const airport = join(home, "airport");
  await mkdir(airport, { recursive: true });
  writeFileSync(join(airport, "install.json"), JSON.stringify({
    dependenciesLock: createHash("sha256").update(readFileSync(join(code, "package-lock.json"))).digest("hex"),
  }));
  assert((await cli("plugin", "remove", "role-workflow")).code === 0, "could not remove development registration in test home");
  const install = await cli("plugin", "install", join(operating, "plugin", "role-workflow"));
  assert(install.code === 0, install.stderr || install.stdout);
  await restart(bin);
  await git("-C", origin, "update-ref", "refs/heads/main", candidate);
  await mkdir(join(root, `${tag}-user-home`), { recursive: true });
  const runUpdater = log => {
    const child = detached("python3", [join(operating, "scripts", "auto-update.py")], { env: { ...env, HOME: join(root, `${tag}-user-home`) }, log });
    writeFileSync(pid, String(child.pid));
    return child;
  };
  const first = runUpdater(join(root, `${tag}-updater-first.log`));
  try {
    await waitFor("old updater verification gate after candidate reload", () => existsSync(waiting), 90000);
    assert(read(waiting)[0].status === "running", "candidate was not actually registered");
    assert(await git("-C", operating, "rev-parse", "HEAD") === candidate, "candidate checkout not active");
    assert(read(stateFile).result === "applying", "candidate was outside the old updater applying round");
    const context = { candidate, operating, bin, stateDir };
    const held = await during(context);
    writeFileSync(fail, "fail real registration check");
    await waitFor("official reset and rollback result", () => first.exitCode !== null, 110000);
    assert(first.exitCode === 1, "first updater should report failed verification");
    const outcome = read(stateFile);
    if (rollback === "refused") {
      assert(outcome.rollback === "failed" && outcome.afterCommit === previous, "the old updater did not refuse the rollback: " + JSON.stringify(outcome));
      // The updater's log keeps only the exit code; the same refresh, run again by hand, names the reason without changing anything.
      // (setup.py's own entry point hides the exception behind a generic message, so call its main() directly.)
      const probe = await run("python3", ["-c", "import sys; sys.argv = ['setup.py', 'refresh']; sys.path.insert(0, 'scripts'); import setup; setup.main()"],
        { cwd: operating, env: { ...env, HOME: join(root, `${tag}-user-home`) } });
      const refused = /Missing parallel family; update refused/.test(probe.stderr + probe.stdout);
      assert(probe.code !== 0 && refused, "the rollback failed for another reason than the missing parallel family: " + (probe.stderr || probe.stdout).slice(-300));
      assert(await git("-C", operating, "rev-parse", "HEAD") === previous, "previous checkout was not restored");
      await whileRolledBack({ ...context, held });
      return { previous, candidate, rollback: outcome.rollback, refusedBy: "Missing parallel family; update refused" };
    }
    assert(outcome.rollback === "succeeded" && outcome.afterCommit === previous, "official rollback failed: " + JSON.stringify(outcome));
    assert(await git("-C", operating, "rev-parse", "HEAD") === previous, "previous checkout was not restored");
    const registered = await cli("plugin", "ls", "role-workflow", "--json");
    assert(registered.code === 0 && JSON.parse(registered.stdout)[0].status === "running", "previous plugin registration not healthy");
    // The daemon stays up: a restart here would also end the conversations whose turns the scenario holds in flight.
    await whileRolledBack({ ...context, held });
    const next = runUpdater(join(root, `${tag}-updater-second.log`));
    await waitFor("candidate re-upgrade", () => next.exitCode !== null, 110000);
    assert(next.exitCode === 0 && read(stateFile).result === "updated", "candidate was not reinstalled");
    await afterUpgrade({ ...context, held });
    return { previous: previous, candidate, rollback: outcome.rollback };
  } finally {
    writeFileSync(fail, "clean up any pending test gate");
  }
}
