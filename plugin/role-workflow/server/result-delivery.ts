import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { coordinationSchema } from "../shared/executor-coordination";

const workflowId = z.string().regex(/^[A-Za-z0-9_-]+$/);
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const outcome = z.enum(["completed", "failed", "canceled"]);
const ending = z.object({ turnId: z.string().min(1), outcome,
  failure: z.object({ message: z.string(), code: z.string().optional(), observedAt: z.number().optional() }).optional() });
const continuation = z.object({ id: z.string(), hash, stage: z.enum(["queued", "sending", "sent"]), prompt: z.string() });
const metadata = z.object({
  format: z.literal(1),
  workflowId,
  agentId: z.string().min(1),
  deliveryId: z.string().min(1),
  deliveryHash: hash.optional(),
  resultMessageId: z.string().min(1).nullable(),
  receiptId: z.string().min(1).nullable(),
  turnId: z.string().min(1).nullable(),
  turnKey: z.string().min(1).nullable(),
  outcome: outcome.nullable(),
  phase: z.enum(["awaiting", "captured", "forwarding"]),
  reviewDeliveryId: z.string().min(1).nullable(),
  coordination: coordinationSchema,
  coordinationAttempts: z.record(z.string(), z.enum(["ready", "sending", "unsupported", "sent"])),
  failedCards: z.array(z.string()),
  coordinationBoundary: z.boolean(),
  continuedQuestions: z.array(z.string()).optional(),
  coordinationRepairRequested: z.boolean().optional(),
  continuation: continuation.nullable(),
  endings: z.array(ending),
  ended: z.literal(true).optional(),
});
const generationRecord = metadata.extend({ generation, workflow: z.record(z.string(), z.unknown()) }).strict();
export type ResultDelivery = z.output<typeof metadata>;
type GenerationRecord = z.output<typeof generationRecord>;
type Pointer = { generation: number; hash: string };
export type StagedResultDelivery = { workflowId: string; deliveryId: string; pointer: Pointer; content: string; ended: boolean };

const MARKER = "[result-delivery:";
const pointerPattern = /\[result-delivery:v1:([1-9][0-9]*):([0-9a-f]{64})\]$/;
const generationName = /^([1-9][0-9]*)\.json$/;
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function hasResultDeliveryMarker(detail: string) {
  return detail.includes(MARKER);
}

export function resultDeliveryMarker(pointer: Pointer) {
  return `${MARKER}v1:${pointer.generation}:${pointer.hash}]`;
}

/** The engine prepares the immutable generation before committing the state's pointer. */
export class ResultDeliveryJournal {
  private readonly committed = new Map<string, StagedResultDelivery>();
  // Only cached while the serial writer has no unreferenced generations for this active delivery.
  private readonly prunedHistory = new Map<string, number>();

  constructor(private readonly root: string) {}

  private folder(id: string) {
    return path.join(this.root, workflowId.parse(id));
  }

  private file(id: string, number: number) {
    return path.join(this.folder(id), `${generation.parse(number)}.json`);
  }

  async read(id: string, detail: string) {
    const marker = pointerPattern.exec(detail);
    if (!marker || detail.indexOf(MARKER) !== marker.index) throw new Error("전달 포인터 형식 오류");
    const number = generation.parse(Number(marker[1]));
    const bytes = await readFile(this.file(id, number));
    if (digest(bytes) !== marker[2]) throw new Error("전달 기록 지문 불일치");
    const record = generationRecord.parse(JSON.parse(bytes.toString("utf8")));
    if (record.workflowId !== id || record.generation !== number || record.ended)
      throw new Error("전달 기록의 작업 ID 또는 세대 불일치");
    const { generation: _, workflow, ...delivery } = record;
    return {
      delivery, workflow,
      staged: { workflowId: id, deliveryId: delivery.deliveryId, pointer: { generation: number, hash: marker[2] },
        content: JSON.stringify({ ...delivery, workflow }), ended: false },
    };
  }

  async stage(delivery: ResultDelivery, workflow: object): Promise<StagedResultDelivery> {
    const id = delivery.workflowId;
    const previous = this.committed.get(id);
    const content = JSON.stringify({ ...delivery, workflow });
    const active = previous?.ended ? undefined : previous;
    // A failed state write leaves an unreferenced candidate. Discard it before staging another.
    const historyGeneration = this.prunedHistory.get(id) ?? await this.removeUnreferenced(id, active);
    // Older readers only display completed history below the active pointer.
    const last = Math.max(previous?.pointer.generation ?? 0, historyGeneration);
    if (previous?.content === content && previous.pointer.generation === last) return previous;
    const number = generation.parse(last + 1);
    this.prunedHistory.delete(id);
    const folder = this.folder(id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temporary = path.join(folder, `${randomUUID()}.tmp`);
    try {
      const bytes = JSON.stringify({ ...delivery, generation: number, workflow }, null, 2);
      const fingerprint = digest(bytes);
      await writeFile(temporary, bytes, { mode: 0o600 });
      await link(temporary, this.file(id, number));
      return { workflowId: id, deliveryId: delivery.deliveryId, pointer: { generation: number, hash: fingerprint }, content, ended: !!delivery.ended };
    } finally {
      await rm(temporary, { force: true });
    }
  }

  commit(staged: StagedResultDelivery) {
    if (this.committed.get(staged.workflowId) === staged) return false;
    this.committed.set(staged.workflowId, staged);
    return true;
  }

  private async names(id: string) {
    if (!workflowId.safeParse(id).success) return [];
    try { return await readdir(this.folder(id)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async records(id: string, activeDeliveryId?: string) {
    const names = await this.names(id);
    const records: GenerationRecord[] = [];
    for (const name of names) {
      const number = Number(generationName.exec(name)?.[1]);
      if (!generation.safeParse(number).success) continue;
      try {
        const record = generationRecord.safeParse(JSON.parse(await readFile(this.file(id, number), "utf8")));
        if (record.success && record.data.workflowId === id && record.data.generation === number && record.data.ended &&
          record.data.deliveryId !== activeDeliveryId && record.data.coordination.items.length)
          records.push(record.data);
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { names, history: records.sort((a, b) => a.generation - b.generation) };
  }

  async history(id: string, activeDeliveryId?: string) {
    return (await this.records(id, activeDeliveryId)).history;
  }

  /** The main state on disk selects which pending generation, if any, must survive. */
  async prune(id: string, active?: StagedResultDelivery) {
    await this.removeUnreferenced(id, active);
  }

  private async removeUnreferenced(id: string, active?: StagedResultDelivery) {
    this.prunedHistory.delete(id);
    // A staged end of the active delivery can be left behind before an interrupted state write.
    const { names, history } = await this.records(id, active?.deliveryId);
    const keep = new Set(history.map(record => `${record.generation}.json`));
    if (active) keep.add(`${active.pointer.generation}.json`);
    for (const name of names) {
      if (!keep.has(name) && (generationName.test(name) || /^[0-9a-f-]{36}\.tmp$/.test(name)))
        await rm(path.join(this.folder(id), name), { force: true });
    }
    const latest = history.at(-1)?.generation ?? 0;
    if (active) this.prunedHistory.set(id, latest);
    return latest;
  }
}
