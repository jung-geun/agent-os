import type { Context, StreamRequestOptions } from './contracts.ts';

// Observed at transport handoff, receipt of headers, and the first byte of a successful response.
export const responsePhases = ['awaiting_response', 'response_headers', 'streaming'] as const;
export type ResponseProgress = {
  phase: typeof responsePhases[number];
  requestBytes?: number;
  status?: number;
};

/** A snapshot of the adapter input, not a copy of the request or a token count. */
export function streamRequestShape(context: Context, modelId: string, options: StreamRequestOptions) {
  let toolCalls = 0, toolResults = 0, images = 0;
  for (const message of context.messages) {
    if (message.role === 'toolResult') toolResults++;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'toolCall') toolCalls++;
      if (block.type === 'image') images++;
    }
  }
  let toolDefinitionBytes: number | undefined;
  // Best effort: diagnostic sizing must never replace the actual failure (e.g. a circular schema).
  try { toolDefinitionBytes = Buffer.byteLength(JSON.stringify(context.tools ?? [])); } catch { /* size unavailable */ }
  const effort = options.reasoning;
  return {
    modelFamily: /^claude-opus(?:-|$)/.test(modelId) ? 'opus' : 'other',
    effort: effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max' ? effort : undefined,
    messageCount: context.messages.length, toolCalls, toolResults, images, toolCount: context.tools?.length ?? 0, toolDefinitionBytes,
    systemPromptBytes: Buffer.byteLength(context.systemPrompt ?? ''),
  };
}
