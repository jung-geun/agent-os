import { z } from 'zod';

export const VOICE_PROTOCOL = 1 as const;
export const VOICE_LIMITS = Object.freeze({
  jsonBytes: 64 * 1024, audioFrameBytes: 32 * 1024, binaryHeaderBytes: 21,
  inputBytes: 1024 * 1024, inputDurationMs: 30_000, outputClipBytes: 4 * 1024 * 1024,
  backlogBytes: 4 * 1024 * 1024, renewMs: 5000, leaseMs: 15_000,
  sampleRate: 16_000, channels: 1, sampleBytes: 2,
});
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identity = z.string().min(1).max(1024);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const clientId = z.uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().max(64 * 1024).refine(value =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  && new TextEncoder().encode(value).byteLength <= VOICE_LIMITS.jsonBytes, 'Text must be valid bounded UTF-8');
export const VoiceMode = z.enum(['local', 'cloud']);
export const VoiceLocalRecognizer = z.enum(['whisper.cpp', 'apple-speech']);
export const VoiceFocusState = z.enum(['idle', 'handoff', 'web', 'native', 'uncertain']);
export const VoiceTurnState = z.enum(['transcribing', 'submitting', 'accepted', 'failed', 'uncertain']);
export const VoiceSettings = z.object({
  ownerId: identity.nullable(), revision: counter.refine(value => value > 0), mode: VoiceMode,
  selectedDeviceId: z.uuid().nullable(), sessionKey: identity.nullable(), wakePhrase: z.string().min(1).max(100),
  cloudStt: z.literal('scribe_v2'), cloudTts: z.literal('eleven_flash_v2_5'),
  cloudVoiceId: z.string().min(1).max(200).nullable(), localVoice: z.string().min(1).max(200).nullable(),
  localRecognizer: VoiceLocalRecognizer.default('whisper.cpp'),
}).strict();
export type VoiceSettings = z.infer<typeof VoiceSettings>;
export const VoiceSettingsPatch = z.object({
  expectedRevision: counter.refine(value => value > 0), mode: VoiceMode.optional(),
  selectedDeviceId: z.uuid().nullable().optional(), sessionKey: identity.nullable().optional(),
  wakePhrase: z.string().min(1).max(100).optional(), cloudVoiceId: z.string().min(1).max(200).nullable().optional(),
  localVoice: z.string().min(1).max(200).nullable().optional(),
  localRecognizer: VoiceLocalRecognizer.optional(),
}).strict();
export const VoiceCaptureObligation = z.object({
  clientId, leaseId: z.uuid(), bootId: z.uuid(), epoch: counter,
  deviceId: z.uuid().nullable(), authSessionId: identity.nullable(), stopAckTokenHash: hash,
}).strict();
export type VoiceCaptureObligation = z.infer<typeof VoiceCaptureObligation>;
export const VoiceFocus = z.object({
  epoch: counter, state: VoiceFocusState, leaseId: z.uuid().nullable(), clientId: clientId.nullable(),
  deviceId: z.uuid().nullable(), authSessionId: identity.nullable(), bootId: z.uuid().nullable(),
  expiresAt: z.iso.datetime().nullable(), pendingClientId: clientId.nullable(),
  captureObligation: VoiceCaptureObligation.nullable(),
}).strict().refine(value => value.state !== 'idle' || value.captureObligation === null, 'Idle requires physical-stop settlement');
export type VoiceFocus = z.infer<typeof VoiceFocus>;

const frozen = {
  settingsRevision: counter.refine(value => value > 0), sessionKey: identity, sessionId: identity,
  wakePhrase: z.string().min(1).max(100),
};
export const VoiceFrozenSettings = z.discriminatedUnion('branch', [
  z.object({ branch: z.literal('local-native'), ...frozen, mode: z.literal('local'),
    provider: VoiceLocalRecognizer, voice: identity, input: z.literal('final-text'), output: z.literal('text-to-speak'),
  }).strict(),
  z.object({ branch: z.literal('local-web'), ...frozen, mode: z.literal('local'),
    provider: z.literal('whisper.cpp'), voice: identity, input: z.literal('pcm16le-16000-mono'), output: z.literal('wav'),
  }).strict(),
  z.object({ branch: z.literal('cloud-native'), ...frozen, mode: z.literal('cloud'),
    provider: z.literal('elevenlabs'), voice: identity, stt: z.literal('scribe_v2'), tts: z.literal('eleven_flash_v2_5'),
    wakeProvider: VoiceLocalRecognizer,
    input: z.literal('pcm16le-16000-mono'), output: z.literal('wav'),
  }).strict(),
  z.object({ branch: z.literal('cloud-web'), ...frozen, mode: z.literal('cloud'),
    provider: z.literal('elevenlabs'), voice: identity, stt: z.literal('scribe_v2'), tts: z.literal('eleven_flash_v2_5'),
    input: z.literal('pcm16le-16000-mono'), output: z.literal('wav'),
  }).strict(),
]);
export type VoiceFrozenSettings = z.infer<typeof VoiceFrozenSettings>;

const preLease = { protocol: z.literal(1), clientId, bootId: z.uuid(), requestId: z.uuid() };
const leased = { ...preLease, leaseId: z.uuid(), epoch: counter };
export const VoiceCaptureStopped = z.object({
  type: z.literal('capture.stopped'), ...leased, stopAckToken: token,
}).strict();
export const VoiceCaptureStoppedRequest = VoiceCaptureStopped.omit({ type: true, protocol: true, clientId: true, requestId: true });
export const VoiceMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), ...preLease }).strict(),
  z.object({ type: z.literal('focus.acquire'), ...preLease, takeover: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('focus.renew'), ...leased }).strict(),
  z.object({ type: z.literal('focus.revoke'), ...leased, reason: z.enum(['handoff', 'released', 'expired', 'revoked', 'settings-changed', 'disconnected', 'shutdown']) }).strict(),
  VoiceCaptureStopped,
  z.object({ type: z.literal('focus.granted'), ...leased, settings: VoiceFrozenSettings,
    stopAckToken: token, expiresAt: z.iso.datetime(), validityMs: z.number().int().positive().max(VOICE_LIMITS.leaseMs),
  }).strict(),
  z.object({ type: z.literal('focus.release'), ...leased }).strict(),
  z.object({ type: z.literal('utterance.start'), ...leased, utteranceId: z.uuid() }).strict(),
  z.object({ type: z.literal('utterance.end'), ...leased, utteranceId: z.uuid(),
    finalSequence: z.number().int().min(-1).max(0xffffffff),
  }).strict(),
  z.object({ type: z.literal('transcript'), ...leased, utteranceId: z.uuid(), text: text.min(1),
    nativeInputRunId: identity.optional(),
  }).strict(),
  z.object({ type: z.literal('speech.start'), ...leased, utteranceId: z.uuid(),
    audioGeneration: counter, format: z.enum(['wav', 'text-to-speak']), text: text.optional(),
  }).strict().refine(value => value.format !== 'text-to-speak' || !!value.text, 'Native local playback requires text'),
  z.object({ type: z.literal('speech.end'), ...leased, utteranceId: z.uuid(), audioGeneration: counter,
    finalSequence: z.number().int().min(-1).max(0xffffffff),
  }).strict(),
  z.object({ type: z.literal('playback.stop'), ...leased, audioGeneration: counter }).strict(),
  z.object({ type: z.literal('playback.ended'), ...leased, utteranceId: z.uuid(), audioGeneration: counter }).strict(),
  z.object({ type: z.literal('work.cancel'), ...leased, nativeInputRunId: identity }).strict(),
  z.object({ type: z.literal('work.status'), ...leased, active: z.boolean(), nativeInputRunId: identity.optional() }).strict(),
  z.object({ type: z.literal('approval.requested'), ...leased, approvalId: identity,
    title: z.string().max(500), description: z.string().max(2000), environment: z.literal('native-main'),
  }).strict(),
  z.object({ type: z.literal('approval.resolve'), ...leased, approvalId: identity,
    decision: z.enum(['allow-once', 'deny']),
  }).strict(),
  z.object({ type: z.literal('error'), ...preLease, leaseId: z.uuid().optional(), epoch: counter.optional(),
    code: z.string().min(1).max(100), message: z.string().max(2000),
  }).strict(),
]);
export type VoiceMessage = z.infer<typeof VoiceMessage>;

export const VoicePairingStart = z.object({ name: z.string().trim().min(1).max(100) }).strict();
export const VoicePairingGrant = z.object({
  pairingId: z.uuid(), deviceCode: token, userCode: z.string().regex(/^[A-Z2-7]{8}$/), expiresAt: z.iso.datetime(),
}).strict();
export const VoicePairingApprove = z.object({ userCode: z.string().regex(/^[A-Z2-7]{8}$/) }).strict();
export const VoicePairingExchange = z.object({ pairingId: z.uuid(), deviceCode: token }).strict();
export const VoiceDeviceGrant = z.object({ deviceId: z.uuid(), credential: token, expiresAt: z.iso.datetime() }).strict();
export const VoiceFocusReconcile = z.object({ leaseId: z.uuid().optional(), expectedEpoch: counter, confirmedStopped: z.literal(true) }).strict();

export function parseVoiceMessage(bytes: Uint8Array): VoiceMessage {
  if (bytes.byteLength > VOICE_LIMITS.jsonBytes) throw new RangeError('Voice JSON frame exceeds 64 KiB');
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return VoiceMessage.parse(JSON.parse(json));
}

export interface VoiceBinaryFrame {
  kind: 1 | 2;
  utteranceId: string;
  sequence: number;
  payload: Uint8Array;
}

export function parseVoiceBinaryFrame(bytes: Uint8Array): VoiceBinaryFrame {
  if (bytes.byteLength <= VOICE_LIMITS.binaryHeaderBytes || bytes.byteLength > VOICE_LIMITS.audioFrameBytes) {
    throw new RangeError('Voice audio frame must contain a payload and be at most 32 KiB');
  }
  const kind = bytes[0];
  if (kind !== 1 && kind !== 2) throw new TypeError('Invalid voice binary frame kind');
  const hex = Array.from(bytes.subarray(1, 17), byte => byte.toString(16).padStart(2, '0')).join('');
  const utteranceId = z.uuid().parse(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
  const sequence = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(17, false);
  const payload = bytes.subarray(VOICE_LIMITS.binaryHeaderBytes);
  if (kind === 1 && payload.byteLength % VOICE_LIMITS.sampleBytes !== 0) throw new TypeError('PCM16 payload must contain whole samples');
  return { kind, utteranceId, sequence, payload };
}

export function encodeVoiceBinaryFrame(frame: VoiceBinaryFrame): Uint8Array<ArrayBuffer> {
  z.uuid().parse(frame.utteranceId);
  z.number().int().min(0).max(0xffffffff).parse(frame.sequence);
  if (frame.kind !== 1 && frame.kind !== 2) throw new TypeError('Invalid voice binary frame kind');
  if (frame.payload.byteLength === 0 || frame.payload.byteLength + VOICE_LIMITS.binaryHeaderBytes > VOICE_LIMITS.audioFrameBytes) {
    throw new RangeError('Voice audio frame must contain a payload and be at most 32 KiB');
  }
  if (frame.kind === 1 && frame.payload.byteLength % VOICE_LIMITS.sampleBytes !== 0) throw new TypeError('PCM16 payload must contain whole samples');
  const bytes = new Uint8Array(VOICE_LIMITS.binaryHeaderBytes + frame.payload.byteLength);
  bytes[0] = frame.kind;
  const hex = frame.utteranceId.replaceAll('-', '');
  for (let index = 0; index < 16; index++) bytes[index + 1] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  new DataView(bytes.buffer).setUint32(17, frame.sequence, false);
  bytes.set(frame.payload, VOICE_LIMITS.binaryHeaderBytes);
  return bytes;
}
