import { z } from 'zod';
import type { AssistantMessageEvent, Context, Model, OpenClawConfig, ProviderInventoryEntry, StoredConnection, StreamRequestOptions } from './contracts.ts';
import { responsePhases, type ResponseProgress } from './stream-diagnostics.ts';

export type WorkerRequest = {
  operation: 'methods' | 'connect' | 'discover' | 'stream';
  root: string; pluginId: string; pluginPaths: string[];
  connection: StoredConnection; modelId?: string; context?: Context; options?: StreamRequestOptions;
  /** Installed Claude Code version (x.y.z) the host found, for the Claude subscription identity; absent when none was found. */
  claudeCodeVersion?: string;
  /** The owner asked to check a gated model: this one request may run although the model is not confirmed yet. */
  probe?: boolean;
};
export type WorkerResult = { connection: StoredConnection; models?: Model[]; methods?: ProviderInventoryEntry['authMethods'] };
export type WorkerMessage =
  | { type: 'response_progress'; progress: ResponseProgress }
  | { type: 'interaction'; id: number; method: string; params: unknown }
  | { type: 'event'; event: AssistantMessageEvent }
  | { type: 'result'; result: WorkerResult }
  | { type: 'error'; code: string; message: string };
export const workerControlSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), request: z.custom<WorkerRequest>(v => !!v && typeof v === 'object' && 'operation' in v && 'connection' in v && 'root' in v) }),
  z.object({ type: z.literal('answer'), id: z.number().int(), value: z.unknown() }),
  z.object({ type: z.literal('abort') }),
  z.object({ type: z.literal('next') }),
]);
export const workerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('response_progress'), progress: z.object({
    phase: z.enum(responsePhases), requestBytes: z.number().int().nonnegative().optional(), status: z.number().int().min(200).max(599).optional(),
  }) }),
  z.object({ type: z.literal('interaction'), id: z.number().int(), method: z.string(), params: z.unknown() }),
  z.object({ type: z.literal('event'), event: z.custom<AssistantMessageEvent>(v => !!v && typeof v === 'object' && 'type' in v && typeof v.type === 'string') }),
  z.object({ type: z.literal('result'), result: z.custom<WorkerResult>(v => !!v && typeof v === 'object' && 'connection' in v) }),
  z.object({ type: z.literal('error'), code: z.string().max(128), message: z.string().max(512) }),
]);
export type ProviderConfig = NonNullable<NonNullable<OpenClawConfig['models']>['providers']>[string];
