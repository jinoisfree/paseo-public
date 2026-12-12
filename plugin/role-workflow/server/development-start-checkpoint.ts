import { createHash } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { JsonStore } from "./store";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const checkpointFile = /^[a-f0-9]{64}\.json$/;
export const startCheckpointMarker = /\[development-start:v1:([0-9a-f]{64})\]$/;

/** The state row selects a durable, immutable checkpoint. An old engine only sees its retired guard. */
export class DevelopmentStartCheckpoints {
  private readonly committedHashes = new Map<string, string>();
  private readonly cleaned = new Set<string>();
  constructor(private readonly root: string) {}

  private directory(id: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("개발 시작 작업 ID 오류");
    return path.join(this.root, id);
  }

  private store(id: string, hash: string) {
    return new JsonStore<unknown>(path.join(this.directory(id), hash + ".json"), () => null, value => value);
  }

  async stage(workflow: { id: string }) {
    const snapshot = structuredClone(workflow);
    const hash = digest(snapshot);
    if (this.committedHashes.get(workflow.id) !== hash) {
      this.cleaned.delete(workflow.id);
      await this.store(workflow.id, hash).write(snapshot);
    }
    return hash;
  }

  async read(id: string, hash: string) {
    const row = await this.store(id, hash).read();
    if (!row || digest(row) !== hash) throw new Error("개발 시작 복구 기록이 없거나 지문이 다릅니다.");
    this.committedHashes.set(id, hash);
    return row;
  }

  /** Reclaim superseded files only after the new state pointer has been committed. */
  async committed(staged: Map<string, string>, remaining: Set<string>) {
    for (const [id, hash] of staged) {
      if (this.committedHashes.get(id) === hash && this.cleaned.has(id)) continue;
      const directory = this.directory(id);
      for (const name of await readdir(directory)) {
        if (checkpointFile.test(name) && name !== hash + ".json") await rm(path.join(directory, name), { force: true });
      }
      this.committedHashes.set(id, hash);
      this.cleaned.add(id);
    }
    for (const id of this.committedHashes.keys()) {
      if (remaining.has(id)) continue;
      await rm(this.directory(id), { recursive: true, force: true });
      this.committedHashes.delete(id);
      this.cleaned.delete(id);
    }
  }
}
