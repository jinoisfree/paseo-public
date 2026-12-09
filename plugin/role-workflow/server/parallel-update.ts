import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { parallelUpdateReceiptSchema } from "../shared/parallel-plan";

export type ParallelUpdateReceipt = z.infer<typeof parallelUpdateReceiptSchema>;

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function matches(value: unknown, receipt: ParallelUpdateReceipt, result: string) {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return data.previousCommit === receipt.previousCommit && data.targetCommit === receipt.targetCommit &&
    data.logDirectory === receipt.logDirectory && data.result === result &&
    (result !== "updated" || data.afterCommit === receipt.targetCommit);
}

export class ParallelUpdate {
  constructor(private readonly home: string) {}

  async applying() {
    const install = await readJson(path.join(this.home, "airport", "install.json")) as
      { parallelUpdateReceipt?: unknown } | null;
    if (!install?.parallelUpdateReceipt) return undefined;
    const receipt = parallelUpdateReceiptSchema.parse(install.parallelUpdateReceipt);
    return matches(await readJson(receipt.stateFile), receipt, "applying") ? receipt : undefined;
  }

  async updated(receipt: ParallelUpdateReceipt) {
    if (matches(await readJson(receipt.stateFile), receipt, "updated")) return true;
    const events = await readFile(path.join(receipt.logDirectory, "events.jsonl"), "utf8")
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
    return events.trimEnd().split("\n").filter(Boolean).some(row => matches(JSON.parse(row), receipt, "updated"));
  }

  async offlineBackup(familyId: string) {
    const install = await readJson(path.join(this.home, "airport", "install.json")) as
      { parallelOfflineRollback?: unknown } | null;
    if (!install?.parallelOfflineRollback) return undefined;
    const marker = z.object({ directory: z.string(), families: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)) })
      .parse(install.parallelOfflineRollback);
    const expected = marker.families[familyId];
    if (!expected) return undefined;
    // A family stored by contract 9 is backed up beside the earlier layout, never inside it.
    const copy = await readFile(path.join(marker.directory, "parallel-v3", familyId + ".json"))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return readFile(path.join(marker.directory, "parallel-v2", familyId + ".json"));
      });
    if (createHash("sha256").update(copy).digest("hex") !== expected)
      throw new Error("수동 롤백 백업의 병렬 작업 체크섬이 다릅니다.");
    return marker.directory;
  }
}
