import { z } from "zod";
import { repositoryPathsSchema } from "./artifacts";
import { fileSchema } from "./subagent-plan";

const identifier = z.string().min(1).max(240).regex(/^[^\s\x00-\x1f\x7f]+$/u);
const text = z.string().trim().min(1).max(16000);
const unique = (entries: readonly string[]) => new Set(entries).size === entries.length;
const targets = z.array(identifier).min(1).max(60).refine(unique, "대상 작업 ID가 중복됩니다.");

export const coordinationKeySchema = z.strictObject({
  workflowId: identifier,
  approvalId: identifier,
  instructionId: identifier,
  itemId: identifier,
});
export type Key = z.infer<typeof coordinationKeySchema>;

const option = z.strictObject({
  id: identifier,
  label: z.string().trim().min(1).max(200),
  impact: z.string().trim().min(1).max(2000),
});

export const coordinationPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("question"),
    text,
    options: z.array(option).min(2).max(10).refine(options =>
      unique(options.map(choice => choice.id)) && unique(options.map(choice => choice.label)),
      "선택지 ID와 표시 이름은 각각 달라야 합니다.",
    ),
  }),
  z.strictObject({ kind: z.enum(["supplement", "report_request"]), text }),
]);
export type Payload = z.infer<typeof coordinationPayloadSchema>;

export const coordinationAnswerValueSchema = z.union([
  z.strictObject({ optionId: identifier }),
  z.strictObject({ text: z.string().trim().min(1).max(4000) }),
]);
const answer = z.strictObject({ replyId: identifier, value: coordinationAnswerValueSchema });

export const coordinationItemSchema = coordinationKeySchema.extend({
  sourceRole: z.enum(["plan", "execute"]),
  sourceAgentId: identifier,
  targets,
  payload: coordinationPayloadSchema,
  stage: z.enum(["open", "ready", "sent", "received", "applied", "cancelled"]),
  answer: answer.nullable(),
  deliveryId: identifier.nullable(),
  receiptId: identifier.nullable(),
});
export type Item = z.infer<typeof coordinationItemSchema>;

export const coordinationEffectSchema = coordinationKeySchema.extend({
  id: identifier,
  kind: z.enum(["show_card", "deliver", "wake"]),
});
export type Effect = z.infer<typeof coordinationEffectSchema>;

export const coordinationSchema = z.strictObject({
  version: z.literal(1),
  items: z.array(coordinationItemSchema),
  outbox: z.array(coordinationEffectSchema),
  consumed: z.array(z.string().min(1)),
});
export type Coordination = z.infer<typeof coordinationSchema>;

const event = coordinationKeySchema.extend({ eventId: identifier });
export const coordinationEventSchema = z.discriminatedUnion("kind", [
  event.extend({ kind: z.literal("register"), item: coordinationItemSchema }),
  event.extend({ kind: z.literal("answer"), answer }),
  event.extend({
    kind: z.enum(["sent", "received", "applied"]),
    deliveryId: identifier,
    receiptId: identifier,
  }),
  event.extend({ kind: z.literal("cancel") }),
]);
export type Event = z.infer<typeof coordinationEventSchema>;
export type Transition = (state: Coordination, authorizedEvent: Event) => Coordination;

// Agent tools take only the requested work and content. The host attaches the actor and the approved instruction.
export const coordinationSubmitSchema = z.strictObject({
  itemId: identifier,
  targets,
  payload: coordinationPayloadSchema,
  repository: repositoryPathsSchema.element.optional(),
  files: z.array(fileSchema.refine(file => !file.includes("\0"))).max(60).refine(unique).optional(),
});
export type CoordinationSubmit = z.infer<typeof coordinationSubmitSchema>;
export const coordinationCheckpointSchema = z.strictObject({});

// Validates the reply contents. It does not establish who submitted them.
export const coordinationAnswerSchema = coordinationKeySchema.omit({ workflowId: true }).extend(answer.shape);
export const coordinationAckSchema = z.strictObject({
  itemId: identifier,
  deliveryId: identifier,
  applied: z.boolean().optional(),
});
export type CoordinationAck = z.infer<typeof coordinationAckSchema>;
