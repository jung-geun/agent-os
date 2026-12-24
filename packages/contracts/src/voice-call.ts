import { z } from 'zod';

/*
 * Voice calls (docs/voice-calls.md): the agent as a participant of a call on some transport (Discord first; LiveKit, Teams and Zoom
 * later). Settings, the state of running calls and the per-call metrics. None of these shapes ever carries a transcript, audio or an
 * API key.
 */

export const voiceTransportKinds = ['discord', 'livekit', 'teams', 'zoom', 'fake'] as const;
export const VoiceTransportKind = z.enum(voiceTransportKinds);
export type VoiceTransportKind = z.infer<typeof VoiceTransportKind>;

/** `pipeline`: speech to text → the AgentOS conversation → text to speech. `realtime-openai`: OpenAI Realtime over a server WebSocket. */
export const voiceCallEngines = ['pipeline', 'realtime-openai'] as const;
export const VoiceCallEngine = z.enum(voiceCallEngines);
export type VoiceCallEngine = z.infer<typeof VoiceCallEngine>;

/** Why a call ended. */
export const voiceCloseReasons = ['hangup', 'removed', 'idle', 'minute-limit', 'cost-limit', 'transport-error', 'provider-error', 'shutdown'] as const;
export const VoiceCloseReason = z.enum(voiceCloseReasons);
export type VoiceCloseReason = z.infer<typeof VoiceCloseReason>;

export const voiceCallLimits = Object.freeze({ minutes: 55, costUsd: 100, history: 50 });

const modelName = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._:-]+$/);
const voiceName = z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9_-]+$/);

export const VoiceCallSettings = z.object({
  /** The new call layer (consent, metrics, engines). Off: `/voice join` works as it did before this layer existed. */
  enabled: z.boolean().default(false),
  /** The engine of a call that names none. */
  engine: VoiceCallEngine.default('pipeline'),
  /** OpenAI Realtime is a paid API: it needs this switch and a connection the owner chose. */
  realtimeEnabled: z.boolean().default(false),
  /** The model connection (API key) that pays for Realtime. Never chosen automatically. */
  realtimeConnectionId: z.string().min(1).max(100).nullable().default(null),
  realtimeModel: modelName.default('gpt-realtime-2.1'),
  realtimeVoice: voiceName.default('marin'),
  /** A call ends after this many minutes (a Realtime session itself lasts at most 60). */
  maxMinutes: z.number().int().min(1).max(voiceCallLimits.minutes).default(15),
  /** A Realtime call ends once its estimated cost reaches this. */
  maxCostUsd: z.number().min(0.05).max(voiceCallLimits.costUsd).default(1),
  /** What was heard and answered is also written to the text channel of the call. */
  captions: z.boolean().default(true),
}).strict();
export type VoiceCallSettings = z.infer<typeof VoiceCallSettings>;
/** A patch names only what changes: the defaults above must not fill in the rest. */
export const VoiceCallSettingsPatch = z.object({
  enabled: z.boolean(), engine: VoiceCallEngine, realtimeEnabled: z.boolean(), realtimeConnectionId: z.string().min(1).max(100).nullable(),
  realtimeModel: modelName, realtimeVoice: voiceName, maxMinutes: z.number().int().min(1).max(voiceCallLimits.minutes),
  maxCostUsd: z.number().min(0.05).max(voiceCallLimits.costUsd), captions: z.boolean(),
}).partial().strict();
export type VoiceCallSettingsPatch = z.infer<typeof VoiceCallSettingsPatch>;

/**
 * `free`: nothing billed by this layer is known to have been used (local speech). `estimated`: reported tokens times the list prices below.
 * `unknown`: something was used whose price AgentOS cannot tell; `usd` is then the known part (a lower bound) or null.
 */
export const VoiceCallCost = z.object({ kind: z.enum(['free', 'estimated', 'unknown']), usd: z.number().nonnegative().nullable() }).strict();
export type VoiceCallCost = z.infer<typeof VoiceCallCost>;

const milliseconds = z.number().int().nonnegative().nullable();
export const VoiceCallMetrics = z.object({
  /** End of speech to the first audio of the answer. */
  latencyP50Ms: milliseconds, latencyP95Ms: milliseconds, latencySamples: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(), interruptions: z.number().int().nonnegative(), reconnects: z.number().int().nonnegative(),
  minutes: z.number().nonnegative(), cost: VoiceCallCost,
}).strict();
export type VoiceCallMetrics = z.infer<typeof VoiceCallMetrics>;

export const VoiceCallState = z.enum(['connecting', 'connected', 'reconnecting', 'closed']);
export type VoiceCallState = z.infer<typeof VoiceCallState>;
export const VoiceCallView = z.object({
  id: z.string(), transport: VoiceTransportKind, place: z.string().max(200), engine: VoiceCallEngine, state: VoiceCallState,
  startedAt: z.string(), endedAt: z.string().nullable(), closeReason: VoiceCloseReason.nullable(),
  /** Companies the audio of this call goes to; empty when everything stays on this computer. */
  providers: z.array(z.string().max(60)).max(5),
  participants: z.number().int().nonnegative(), consented: z.number().int().nonnegative(), speaking: z.boolean(),
  /** Work handed to the agent that has not finished. */
  working: z.number().int().nonnegative(), maxMinutes: z.number().int().positive(), maxCostUsd: z.number().positive().nullable(),
  metrics: VoiceCallMetrics,
}).strict();
export type VoiceCallView = z.infer<typeof VoiceCallView>;

export const VoiceCallConnection = z.object({ id: z.string(), label: z.string().max(200) }).strict();
export type VoiceCallConnection = z.infer<typeof VoiceCallConnection>;
export const VoiceCallsStatus = z.object({
  settings: VoiceCallSettings,
  /** OpenAI API-key connections the owner can choose for Realtime. Account logins (OAuth) are never listed. */
  connections: z.array(VoiceCallConnection),
  /** Whether each engine could start a call now, and why not. */
  engines: z.object({ pipeline: z.object({ ok: z.boolean(), reason: z.string().max(400).nullable() }).strict(), 'realtime-openai': z.object({ ok: z.boolean(), reason: z.string().max(400).nullable() }).strict() }).strict(),
  calls: z.array(VoiceCallView), history: z.array(VoiceCallView).max(voiceCallLimits.history),
}).strict();
export type VoiceCallsStatus = z.infer<typeof VoiceCallsStatus>;

/**
 * List prices in USD per million tokens (https://developers.openai.com/api/docs/models/<model>, read 2026-12-23). A model missing here has
 * an unknown cost, and a Realtime call with it does not start because its cost limit could not be kept.
 */
export const realtimePrices: Readonly<Record<string, { text: { input: number; cached: number; output: number }; audio: { input: number; cached: number; output: number } }>> = Object.freeze({
  'gpt-realtime-2.1': { text: { input: 4, cached: 0.4, output: 24 }, audio: { input: 32, cached: 0.4, output: 64 } },
  'gpt-realtime-2': { text: { input: 4, cached: 0.4, output: 24 }, audio: { input: 32, cached: 0.4, output: 64 } },
  'gpt-realtime-2.1-mini': { text: { input: 0.6, cached: 0.06, output: 2.4 }, audio: { input: 10, cached: 0.3, output: 20 } },
});

const tokens = z.number().int().nonnegative();
/** `usage` of a Realtime `response.done`. */
export const RealtimeUsage = z.object({
  input_token_details: z.object({
    text_tokens: tokens.default(0), audio_tokens: tokens.default(0), cached_tokens: tokens.default(0),
    cached_tokens_details: z.object({ text_tokens: tokens.default(0), audio_tokens: tokens.default(0) }).loose().optional(),
  }).loose(),
  output_token_details: z.object({ text_tokens: tokens.default(0), audio_tokens: tokens.default(0) }).loose(),
}).loose();
/** The estimated cost of one response, or null when the model or the usage is not known. Cached tokens are part of the input counts. */
export function realtimeCost(model: string, usage: unknown): number | null {
  const price = Object.hasOwn(realtimePrices, model) ? realtimePrices[model] : undefined, parsed = RealtimeUsage.safeParse(usage);
  if (!price || !parsed.success) return null;
  const input = parsed.data.input_token_details, output = parsed.data.output_token_details, details = input.cached_tokens_details;
  // Without the split, cached tokens are priced as uncached ones: the estimate is then too high, never too low.
  const cachedText = Math.min(details?.text_tokens ?? 0, input.text_tokens), cachedAudio = Math.min(details?.audio_tokens ?? 0, input.audio_tokens);
  return ((input.text_tokens - cachedText) * price.text.input + cachedText * price.text.cached
    + (input.audio_tokens - cachedAudio) * price.audio.input + cachedAudio * price.audio.cached
    + output.text_tokens * price.text.output + output.audio_tokens * price.audio.output) / 1_000_000;
}

/** The nearest-rank percentile of `values` (0..1), or null without values. */
export function percentile(values: readonly number[], rank: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(rank * sorted.length) - 1))]!);
}
