import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
/**
 * The engine of an earlier commit, loaded from a plain extraction outside the repository: nothing is registered in the
 * repository's worktree list, so an interrupted run leaves nothing behind but a scratch directory.
 */
export async function previousBuild(commit) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'previous-build-'));
  const checkout = path.join(scratch, 'previous');
  await mkdir(checkout);
  execFileSync('/bin/sh', ['-c', 'git -C "$0" archive "$2" | tar -x -C "$1"', root, checkout, commit], { stdio: 'pipe' });
  await symlink(path.join(root, 'node_modules'), path.join(checkout, 'node_modules'));
  const { WorkflowEngine } = await import(pathToFileURL(path.join(checkout, 'plugin/role-workflow/server/engine.ts')).href);
  return { WorkflowEngine, dispose: () => rm(scratch, { recursive: true, force: true }) };
}
