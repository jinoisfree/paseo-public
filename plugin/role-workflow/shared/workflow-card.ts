import { z } from "zod";
import { parallelDecisionSchema } from "./decision";

export const workflowCardSchema = z.object({
  decision: parallelDecisionSchema,
  raw: z.string(),
  prose: z.string(),
}).strict();
