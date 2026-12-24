import { z } from 'zod';

import {
  AGENT_MESSAGE_PARTS_VERSION,
  TOOL_OUTPUT_TYPE,
} from '../../domain/agent-message';

const agentMessagePartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool-call'),
    toolCallId: z.string(),
    toolName: z.string(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal('tool-result'),
    toolCallId: z.string(),
    toolName: z.string(),
    output: z.unknown(),
    outputType: z.enum(TOOL_OUTPUT_TYPE),
  }),
]);

export const persistedPartsSchema = z.object({
  v: z.literal(AGENT_MESSAGE_PARTS_VERSION),
  parts: z.array(agentMessagePartSchema),
});
