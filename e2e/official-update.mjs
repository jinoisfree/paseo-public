import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export const cliGate = (paseo, pid, waiting, fail, once) => `#!/usr/bin/env python3
import os, pathlib, subprocess, sys, time
binary = ${JSON.stringify(paseo)}
args = sys.argv[1:]
pid_file = pathlib.Path(${JSON.stringify(pid)})
failed = pathlib.Path(${JSON.stringify(once)})
if args[:4] == ['plugin','ls','role-workflow','--json'] and pid_file.exists() and str(os.getppid()) == pid_file.read_text() and not failed.exists():
    result = subprocess.run([binary, *args], capture_output=True, check=True)
    pathlib.Path(${JSON.stringify(waiting)}).write_bytes(result.stdout)
    until = time.monotonic() + 100
    while not pathlib.Path(${JSON.stringify(fail)}).exists() and time.monotonic() < until:
        time.sleep(.05)
    failed.touch()
    print('[]')  # The actual plugin was observed, then verification receives a failed response.
    sys.exit(0)
os.execv(binary, [binary, *args])
`;

// Interrupt a real read or a not-yet-executed worktree add at the cut we want to observe.
export const gitGate = (git, workflowDir, cut, waiting, fail) => `#!/usr/bin/env python3
import json, os, pathlib, sys, time
binary = ${JSON.stringify(git)}
args = sys.argv[1:]
waiting = pathlib.Path(${JSON.stringify(waiting)})
states = pathlib.Path(${JSON.stringify(workflowDir)}) / 'parallel-v3'
cut = ${JSON.stringify(cut)}
should_wait = False
if not waiting.exists():
    if cut == 'reservation' and '--show-toplevel' in args:
        for file in states.glob('*.json'):
            p = json.loads(file.read_text())['parent']['parallel']
            should_wait = should_wait or bool(p.get('approval') and not p.get('execution'))
    if cut == 'partial' and 'worktree' in args and 'add' in args and any(arg.endswith('-b-B') for arg in args):
        should_wait = True
if should_wait:
    try:
        waiting.touch(exist_ok=False)
    except FileExistsError:
        pass
    else:
        until = time.monotonic() + 100
        while not pathlib.Path(${JSON.stringify(fail)}).exists() and time.monotonic() < until:
            time.sleep(.05)
        sys.exit(1)
os.execv(binary, [binary, *args])
`;

/** The deployed build the official updater restores. The build before the contract-9 family was never deployed. */
export const PREVIOUS_BUILD = "6c9f15a38e49597f5883dc71d034e6e15dcda602";
export const UNDEPLOYED_BUILD = "0eb04562fe2de0bd6b9ff8fda7edd737a24b6378";
const read = file => JSON.parse(readFileSync(file, "utf8"));

/**
 * Runs the real auto-update script against a local origin: the previous build is installed, the candidate (this
 * checkout's HEAD) is pulled and registered, and the old updater's verification is made to fail so that the
 * official rollback restores the previous build. The scenario supplies what happens in each of the three windows:
 * `during` (candidate active, verification held), `whileRolledBack` (previous build restored and restarted), and
 * `afterUpgrade` (a second, successful update installed the candidate again).
 */
export async function withOfficialUpdate({
  root, home, pluginDir, paseo, publicConfig, run, env, cli, detached, restart, waitFor, assert, gitPath, previous = PREVIOUS_BUILD, tag = "official",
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
