import { isFullOid } from "../shared/git-oid";

/** Read remote refs without enabling Git's command-based ext transport. */
export const GIT_REMOTE_READ_OPTIONS = ["-c", "protocol.ext.allow=never"] as const;
export const GIT_REMOTE_QUERY_TIMEOUT_MS = 20_000;

/** The daemon's own environment must not point git at another repository or config. */
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    // Approval binds the real commit graph/tree, never agent-written refs/replace.
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of Object.keys(env)) {
    if (
      /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG(?:_.*)?)$/.test(
        key,
      )
    )
      delete env[key];
  }
  return env;
}

/**
 * ls-remote matches patterns as ref-name suffixes; only a single row naming exactly `ref`
 * with a full hash counts. Anything else is null.
 */
export function advertisedRefHash(stdout: string, ref: string): string | null {
  const rows = stdout
    .split(/\r?\n/)
    .map((line) => line.split(/\s+/))
    .filter((row) => row[1] === ref);
  return rows.length === 1 && isFullOid(rows[0][0]) ? rows[0][0] : null;
}
