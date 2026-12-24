import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { TestHostRun } from "../shared/test-host";

const record = z.object({ workspaceId: z.string().min(1), agentId: z.string().min(1), startedAt: z.number().positive() });

/** True while the run's stand-in process lives. Signal 0 only asks; a process of another user is not ours. */
function alive(pid: string): boolean {
  if (!/^[1-9][0-9]*$/.test(pid)) return false;
  try {
    return process.kill(Number(pid), 0);
  } catch {
    return false;
  }
}

/** Reads what modules/test-host/test-host.py notes in its own temporary folder while tests run on the test computer. */
export async function readTestHostRuns(root = "/tmp"): Promise<{ runs: TestHostRun[] }> {
  const names = await readdir(root).catch(() => []);
  const runs = await Promise.all(names.filter((name) => name.startsWith("paseo-test.")).map(async (name) => {
    const folder = path.join(root, name);
    try {
      const info = await lstat(folder);
      if (!info.isDirectory() || info.uid !== process.getuid?.()) return null;
      const { startedAt, ...who } = record.parse(JSON.parse(await readFile(path.join(folder, "there.json"), "utf8")));
      if (!alive((await readFile(path.join(folder, "pid"), "utf8")).trim())) return null;
      return { ...who, seconds: Math.max(0, Math.floor(Date.now() / 1000 - startedAt)) };
    } catch {
      return null; // Running here, already finished, or removed while being read.
    }
  }));
  return { runs: runs.filter((run) => run !== null) };
}
