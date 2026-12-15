import { z } from 'zod';

/*
 * Live voice conversation of the web chat ("라이브 모드"): the settings, what is available, the short-lived credentials of the realtime
 * engines (OpenAI Realtime over WebRTC, Gemini Live over WebSocket) and the NDJSON events of one spoken turn handed to the AgentOS agent.
 * API keys never appear in any of these shapes: the server mints a client secret / ephemeral token and returns only that.
 */

export const voiceLiveEngines = ['realtime-openai', 'realtime-gemini', 'pipeline'] as const;
export const VoiceLiveEngine = z.enum(voiceLiveEngines);
export type VoiceLiveEngine = z.infer<typeof VoiceLiveEngine>;
export const VoiceLiveSensitivity = z.enum(['low', 'medium', 'high']);
export type VoiceLiveSensitivity = z.infer<typeof VoiceLiveSensitivity>;
export const voiceLivePipelineTts = ['auto', 'openai', 'gemini', 'macos'] as const;

/** OpenAI Realtime voices (https://developers.openai.com/api/reference/resources/realtime). */
export const openAiRealtimeVoices = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'] as const;
/** Gemini Live prebuilt voices. */
export const geminiLiveVoices = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'] as const;

const modelName = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._:/-]+$/);
const voiceName = z.string().trim().max(60).regex(/^[\p{L}\p{N} ._()-]*$/u);

export const VoiceLiveSettings = z.object({
  engine: VoiceLiveEngine.default('pipeline'),
  /** https://developers.openai.com/api/docs/guides/realtime-webrtc (client_secrets example uses gpt-realtime-2.1). */
  openaiModel: modelName.default('gpt-realtime-2.1'),
  openaiVoice: voiceName.default('marin'),
  /** Gemini Live native-audio model (js-genai sdk-samples/live_server.ts). */
  geminiModel: modelName.default('gemini-2.5-flash-native-audio-latest'),
  geminiVoice: voiceName.default('Kore'),
  /** Pipeline speech: auto = OpenAI → Gemini → macOS, whichever has a key / exists. */
  pipelineTts: z.enum(voiceLivePipelineTts).default('auto'),
  /** Pipeline voice; empty = the voice.name setting (or the backend's default). */
  pipelineVoice: voiceName.default(''),
  vadSensitivity: VoiceLiveSensitivity.default('medium'),
  pushToTalk: z.boolean().default(false),
  /** ISO-639-1 hint for transcription; empty = detect. */
  language: z.string().trim().max(8).regex(/^([a-z]{2}(-[A-Za-z]{2})?)?$/).default(''),
}).strict();
export type VoiceLiveSettings = z.infer<typeof VoiceLiveSettings>;
export const VoiceLiveSettingsPatch = VoiceLiveSettings.partial().strict();

export const VoiceLiveAvailability = z.object({
  ok: z.boolean(),
  /** Why it cannot be used (no key, only a subscription login …), shown on the screen. */
  reason: z.string().max(400).optional(),
}).strict();
export const VoiceLiveStatus = z.object({
  settings: VoiceLiveSettings,
  engines: z.object({ 'realtime-openai': VoiceLiveAvailability, 'realtime-gemini': VoiceLiveAvailability, pipeline: VoiceLiveAvailability }).strict(),
  pipeline: z.object({ stt: z.array(z.string()), tts: z.string().nullable() }).strict(),
  voices: z.object({ openai: z.array(z.string()), gemini: z.array(z.string()), pipeline: z.array(z.string()) }).strict(),
  /** Token mints left in the current minute. */
  mintsLeft: z.number().int().nonnegative(),
}).strict();
export type VoiceLiveStatus = z.infer<typeof VoiceLiveStatus>;

export const VoiceLiveTokenRequest = z.object({ engine: z.enum(['realtime-openai', 'realtime-gemini']) }).strict();
export const VoiceLiveOpenAiToken = z.object({
  engine: z.literal('realtime-openai'), clientSecret: z.string().min(1).max(4096), expiresAt: z.string(),
  model: z.string(), voice: z.string(), callsUrl: z.string().url(),
}).strict();
export const VoiceLiveGeminiToken = z.object({
  engine: z.literal('realtime-gemini'), token: z.string().min(1).max(4096), expiresAt: z.string(), newSessionExpiresAt: z.string(),
  model: z.string(), voice: z.string(), wsUrl: z.string().url(),
  /** The setup message the browser sends first (the token locks the same values). */
  setup: z.record(z.string(), z.unknown()),
}).strict();
export const VoiceLiveToken = z.discriminatedUnion('engine', [VoiceLiveOpenAiToken, VoiceLiveGeminiToken]);
export type VoiceLiveToken = z.infer<typeof VoiceLiveToken>;

/** Spoken input bounds: one utterance of the pipeline (16 kHz mono WAV is ~32 KB/s). */
export const voiceLiveLimits = Object.freeze({ utteranceSeconds: 60, audioBytes: 2 * 1024 * 1024, textChars: 4000, contextChars: 4000 });

export const VoiceLiveTurnRequest = z.object({
  /** The conversation; null starts a new one (its id comes back in a `session` event). */
  sessionId: z.uuid().nullable(),
  text: z.string().trim().max(voiceLiveLimits.textChars).optional(),
  /** One utterance (WAV/WebM/Ogg) in base64; transcribed with the voice.stt backend. */
  audio: z.object({ data: z.string().min(1).max(Math.ceil(voiceLiveLimits.audioBytes / 3) * 4 + 8).regex(/^[A-Za-z0-9+/]+={0,2}$/), mimeType: z.string().max(60) }).strict().optional(),
  /** Make speech for the answer (pipeline); false only streams text (a realtime engine speaks itself). */
  speak: z.boolean().default(true),
  idempotencyKey: z.string().min(8).max(120),
  /** Where the request came from: a pipeline utterance or the realtime model's ask_agent call. */
  source: z.enum(['pipeline', 'ask_agent']).default('pipeline'),
  /** The realtime conversation since the last agent request (recorded with it). */
  context: z.string().max(voiceLiveLimits.contextChars).optional(),
}).strict().refine(value => !!value.text || !!value.audio, { message: '보낼 말이 없습니다.', path: ['text'] });
export type VoiceLiveTurnRequest = z.infer<typeof VoiceLiveTurnRequest>;

/** One line of the turn stream (application/x-ndjson). */
export const VoiceLiveTurnEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('transcript'), text: z.string() }).strict(),
  z.object({ type: z.literal('session'), sessionId: z.uuid(), created: z.boolean() }).strict(),
  z.object({ type: z.literal('run'), runId: z.uuid(), steered: z.boolean() }).strict(),
  /** What the agent is doing now (a tool, a sub-agent). */
  z.object({ type: z.literal('status'), text: z.string().max(300) }).strict(),
  z.object({ type: z.literal('sentence'), index: z.number().int().nonnegative(), text: z.string() }).strict(),
  z.object({ type: z.literal('audio'), index: z.number().int().nonnegative(), mimeType: z.string(), data: z.string(), backend: z.string() }).strict(),
  z.object({ type: z.literal('speech_error'), index: z.number().int().nonnegative(), message: z.string() }).strict(),
  z.object({ type: z.literal('final'), state: z.string(), text: z.string() }).strict(),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }).strict(),
]);
export type VoiceLiveTurnEvent = z.infer<typeof VoiceLiveTurnEvent>;

/**
 * The functions a realtime model gets: `ask_agent` hands real work to the AgentOS agent of the current chat session and answers with its
 * result; `get_status` says what that agent is doing. JSON Schema, shared by the OpenAI (`tools`) and Gemini (`functionDeclarations`) setups.
 */
export const voiceLiveTools = [
  {
    name: 'ask_agent',
    description: 'Hand a request to the AgentOS agent that can run commands, read and edit files, browse the web and use tools on the owner\'s computer. Use it for anything that needs real work or current/local information. Returns the agent\'s answer (or that it is still working).',
    parameters: { type: 'object', properties: { request: { type: 'string', description: 'What the agent should do, in the owner\'s words, complete and self-contained.' } }, required: ['request'] },
  },
  {
    name: 'get_status',
    description: 'What the AgentOS agent is doing right now for this conversation, and the result of the last request when it has finished.',
    parameters: { type: 'object', properties: {} },
  },
] as const;

export const voiceLiveInstructions = [
  'You are the live voice of AgentOS, talking with its owner in real time. Keep spoken answers short and natural, in the language the owner speaks (Korean by default).',
  'You cannot touch the computer yourself. Whenever the owner asks for real work (commands, files, checking the system, searching, anything about their machine or projects), call ask_agent with a complete request, say briefly that the agent is on it, and then summarise its answer in one or two spoken sentences.',
  'If ask_agent says the work is still running, tell the owner and call get_status when they ask how it is going. Never invent results.',
].join('\n');
