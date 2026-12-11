import { z } from "zod";
import { generalCardSchema } from "./general-agent";
import { executorPickerCardSchema } from "./executor-picker";
import { coordinationKeySchema } from "./executor-coordination";
export const modePickerCardSchema = z.object({ workflowId: z.string() }).strict();
export const placementPickerCardSchema = z.object({ workflowId: z.string(), number: z.number(), title: z.string() }).strict();
export const coordinationCardSchema = coordinationKeySchema;
export const timelineCardSchemas = {
  "mode-picker": modePickerCardSchema,
  "executor-picker": executorPickerCardSchema,
  "placement-picker": placementPickerCardSchema,
  "general-agent": generalCardSchema,
  "executor-coordination": coordinationCardSchema,
} as const;
export type TimelineCardKind = keyof typeof timelineCardSchemas;
