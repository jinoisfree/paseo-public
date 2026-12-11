import * as fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** The file handle calls a durable write needs. `node:fs/promises` FileHandle satisfies it. */
export interface StoreFileHandle {
  writeFile(data: string, options?: { encoding?: BufferEncoding }): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** File operations `JsonStore` uses. The default is `node:fs/promises`; tests inject recorders. */
export interface StoreFileOps {
  readFile(file: string, encoding: "utf8"): Promise<string>;
  mkdir(dir: string, options: { recursive: true; mode: number }): Promise<unknown>;
  open(file: string, flags: string, mode?: number): Promise<StoreFileHandle>;
  rename(from: string, to: string): Promise<void>;
  rm(file: string, options: { force: true }): Promise<void>;
}

export const nodeStoreFileOps: StoreFileOps = {
  readFile: (file, encoding) => fs.readFile(file, encoding),
  mkdir: (dir, options) => fs.mkdir(dir, options),
  open: (file, flags, mode) => fs.open(file, flags, mode),
  rename: (from, to) => fs.rename(from, to),
  rm: (file, options) => fs.rm(file, options),
};

export class JsonStore<T> {
  constructor(
    readonly file: string,
    private readonly initial: () => T,
    private readonly validate: (value: unknown) => T,
    private readonly ops: StoreFileOps = nodeStoreFileOps,
  ) {}
  async read(): Promise<T> {
    try {
      return this.validate(JSON.parse(await this.ops.readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.initial();
      throw error; // Corrupt state must not start a second workflow.
    }
  }
  /**
   * Durable replace: write temp → fsync temp → close → rename → fsync parent directory.
   * The temp file belongs to this call only: on any failure before the rename it is removed
   * and the target keeps its previous content. Temp files left by other calls are never touched.
   * A directory fsync failure is rethrown after the rename (target already has the new content).
   */
  async write(value: T): Promise<void> {
    const directory = path.dirname(this.file);
    await this.ops.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      const handle = await this.ops.open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(value, null, 2), { encoding: "utf8" });
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
      await handle.close();
      await this.ops.rename(temporary, this.file);
    } catch (error) {
      await this.ops.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    const parent = await this.ops.open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close().catch(() => undefined);
    }
  }
}
