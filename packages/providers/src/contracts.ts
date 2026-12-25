import { z } from 'zod';
import type { AssistantMessageEvent, Context, Model, SimpleStreamOptions } from '@openclaw/ai';
import type { ModelAccess } from '@agent-os/contracts/openai-model-access';
import type { ProviderAuthResult, OpenClawConfig } from 'openclaw/plugin-sdk/provider-auth';
import { diagnoseProviderError } from './provider-diagnosis.ts';

export type { AssistantMessageEvent, Context, Model, OpenClawConfig };
export type OwnerPrompt = { id: string; type: 'text' | 'password' | 'select' | 'multiselect' | 'confirm'; label: string; options?: { value: number; label: string; hint?: string }[]; placeholder?: string; initialValue?: unknown };
export type OwnerNotice = { type: 'notice' | 'progress' | 'deviceCode' | 'openUrl'; title?: string; message?: string; url?: string; code?: string; expiresInMinutes?: number; stopped?: boolean };
export type OwnerInteraction = { ask(prompt: OwnerPrompt): Promise<unknown>; notify(event: OwnerNotice): Promise<void> };
/** `serviceTier` asks for priority processing; the runtime sends it on the OpenAI Responses and ChatGPT APIs and other APIs ignore it. */
export type StreamRequestOptions = Pick<SimpleStreamOptions, 'temperature' | 'maxTokens' | 'reasoning' | 'sessionId' | 'cacheRetention' | 'transport'> & { serviceTier?: 'priority' };
export type Authority = { signal?: AbortSignal; assertCurrent: () => void | Promise<void> };
export type Credential = ProviderAuthResult['profiles'][number]['credential'];
export const providerIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
export const connectionIdSchema = z.uuid();
export const modelSchema = z.custom<Model>((value: unknown): value is Model => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const cost = v.cost;
  return typeof v.id === 'string' && typeof v.name === 'string' && typeof v.provider === 'string'
    && typeof v.api === 'string' && typeof v.baseUrl === 'string' && typeof v.reasoning === 'boolean'
    && Array.isArray(v.input) && v.input.every((i: unknown) => i === 'text' || i === 'image')
    && typeof v.contextWindow === 'number' && Number.isSafeInteger(v.contextWindow) && v.contextWindow > 0
    && typeof v.maxTokens === 'number' && Number.isSafeInteger(v.maxTokens) && v.maxTokens > 0
    && !!cost && typeof cost === 'object' && ['input', 'output', 'cacheRead', 'cacheWrite'].every(k => {
      const rate = (cost as Record<string, unknown>)[k];
      return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0;
    });
});
export const authChoiceSchema = z.object({ method: z.string(), choiceLabel: z.string().optional(), choiceId: z.string().optional() }).passthrough();
export const providerMetadataSchema = z.object({
  id: z.string(), name: z.string().optional(), aliases: z.array(z.string()).optional(),
  categories: z.array(z.string()).optional(), envVars: z.array(z.string()).optional(),
  authChoices: z.array(authChoiceSchema).optional(),
}).passthrough();
export const manifestSchema = z.object({
  id: z.string(), source: z.enum(['bundled', 'external']), name: z.string().optional(),
  packageName: z.string().optional(), packageVersion: z.string().optional(),
  providers: z.array(z.string()).optional(), categories: z.array(z.string()).optional(),
  providerAuthChoices: z.array(authChoiceSchema.extend({ provider: z.string() })).optional(),
  setup: z.object({ providers: z.array(providerMetadataSchema).optional() }).passthrough().optional(),
  modelCatalog: z.object({ providers: z.record(z.string(), z.unknown()).optional(), discovery: z.record(z.string(), z.string()).optional() }).passthrough().optional(),
}).passthrough();
export const externalPinSchema = z.object({
  name: z.string(), version: z.string(), integrity: z.string(), tarball: z.url(), pluginId: z.string(),
  metadata: z.object({ openclaw: z.object({ providers: z.array(providerMetadataSchema), plugin: z.object({ id: z.string(), label: z.string() }) }) }).passthrough(),
});
export type ProviderInventoryEntry = {
  id: string; pluginId: string; label: string; aliases: string[]; categories: string[];
  chat: boolean; source: 'bundled' | 'external'; packageName?: string; packageVersion?: string;
  envVars: string[]; authMethods: { id: string; label: string; kind?: string }[];
  discovery: string; models: Model[]; docsPath?: string;
};
export interface ConnectionPlan {
  /** Plan or account kind as the provider reported it, e.g. `Claude Max`, `ChatGPT Pro`. */
  name: string;
  /** False when the credential cannot say which plan the account has. */
  known: boolean;
  detail?: string;
  accountId?: string;
  email?: string;
  /** Organization the sign-in belongs to, when the provider reported one. */
  organization?: string;
}
export interface ConnectionAccount {
  /** `ok`: the provider accepted the token; `rejected`: it refused it; `expired`: an OAuth token past its expiry (refreshed on next use); `unreachable`: no answer. */
  state: 'ok' | 'rejected' | 'expired' | 'unreachable';
  checkedAt: string;
  organizationId?: string;
  /** Last subscription quota reading; absent until the owner asks for one. */
  usage?: ConnectionUsage;
}
export interface UsageWindow {
  /** 0 to 100. */
  usedPercent: number;
  /** Epoch seconds. */
  resetsAt?: number;
  /** Length of the window when the provider reports it; Codex windows are not always 5 hours and 7 days. */
  windowSeconds?: number;
}
export interface ConnectionUsage {
  checkedAt: string;
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  /** `allowed`, `allowed_warning` or `rejected` as the provider reported it. */
  status?: string;
  /** Plan the quota answer names, e.g. ChatGPT `plus` or `pro`. */
  plan?: string;
  /** The reset passes ("초기화권") the subscription holds, read with the quota (reset-passes.ts); absent when never asked. */
  resetPasses?: import('./reset-passes.ts').ResetPassReading;
}
export type ClaudeOAuthIdentity = { accountId: string; organizationId: string };
export type ConnectionInfo = {
  id: string; providerId: string; label: string; methodId: string;
  status: 'configured' | 'disconnected'; verification: 'unverified' | 'discovered' | 'inference_succeeded';
  createdAt: string; verifiedAt?: string;
  /** What the stored credential says about the subscription behind it; absent for API keys. */
  plan?: ConnectionPlan;
  /** What the provider answered when AgentOS last asked which account a stored token belongs to. */
  account?: ConnectionAccount;
  /** What a real request (or the account's live model list) proved about gated models such as GPT-6.3 Astra, by model id. */
  modelAccess?: Record<string, ModelAccess>;
  /** Internal identity from a Claude browser sign-in, never from imported metadata or a quota reading. */
  claudeOAuthIdentity?: ClaudeOAuthIdentity;
  /** The kind of SecretRef the stored credential points to (env/file/keychain/op); absent for a literal secret. Never the value. */
  secretRef?: SecretReferenceKind;
  /** What could not be read or was left out of this connection (an unreadable connection file, a model row that does not parse). */
  issues?: ConnectionIssue[];
};
/** The answer of one owner-started check of a gated model: confirmed or refused (stored, with time), or unchanged (an error that proves nothing, with its text). */
export interface ModelAccessCheck { modelId: string; state: 'confirmed' | 'refused' | 'unchanged'; at?: string; error?: string }
/** One problem of a connection that was isolated instead of failing the whole list: what (`code`), where (`modelId`) and why (fixed words). */
export interface ConnectionIssue { code: string; message: string; modelId?: string }
/**
 * SecretRef prefixes (resolved by the host, apps/control/src/secret-ref.ts): a credential that starts with one of these is a
 * reference, resolved only when used; every other value is the literal secret.
 */
export type SecretReferenceKind = 'env' | 'file' | 'keychain' | 'op';
export function secretReferenceKind(value: unknown): SecretReferenceKind | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text.startsWith('op://')) return 'op';
  const match = /^(env|file|keychain):/.exec(text);
  return match ? match[1] as SecretReferenceKind : undefined;
}
/** Resolves a SecretRef to its value in the host process (the worker has no access to the host's environment or keychain). */
export type SecretResolver = (reference: string) => Promise<string>;
export type ConnectionInput = {
  connectionId?: string; providerId: string; label?: string; methodId: string;
  environment?: Record<string, string>; serviceAccount?: Record<string, unknown>;
  providerConfig?: NonNullable<NonNullable<OpenClawConfig['models']>['providers']>[string];
  allowPrivateNetwork?: boolean;
};
export type StoredConnection = ConnectionInfo & {
  environment: Record<string, string>; config: OpenClawConfig;
  profiles: ProviderAuthResult['profiles']; models?: Model[]; privateOrigins?: string[];
  codexAstraConfirmed?: true;
  routeIdentity?: { providerId: string; methodId: string; baseUrl?: string; api?: string };
};
export class ProviderServiceError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ProviderServiceError'; }
}
export async function assertAuthority(authority: Authority): Promise<void> { authority.signal?.throwIfAborted(); await authority.assertCurrent(); authority.signal?.throwIfAborted(); }
/**
 * The code and message of a failed provider operation that may cross the worker boundary and reach the owner.
 * Never SDK request bodies, headers, stack traces or token-bearing URLs: an exception is classified from fixed words, its HTTP
 * status and allowlisted provider codes (provider-diagnosis.ts), e.g. "Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)".
 */
export function safeError(error: unknown, context: { providerId?: string } = {}): { code: string; message: string } {
  if (error instanceof ProviderServiceError) return { code: error.code.slice(0, 128), message: error.message.slice(0, 512) };
  const { code, message } = diagnoseProviderError(error, context.providerId);
  return { code, message: message.slice(0, 512) };
}
