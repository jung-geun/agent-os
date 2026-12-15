import { z } from 'zod';
import { ProviderServiceError, connectionIdSchema, providerIdSchema, type Credential } from './contracts.ts';

const text = z.string().min(1).max(65536).refine(value => value === value.trim() && !/[\x00-\x1f\x7f]/.test(value));
const metadataText = z.string().min(1).max(4096);
const common = { provider: providerIdSchema, email: metadataText.optional(), displayName: metadataText.optional(), copyToAgents: z.boolean().optional() };
const oauth = {
  type: z.literal('oauth'), access: text, refresh: text, expires: z.number().int().min(0).max(8640000000000000),
  idToken: text.optional(), clientId: metadataText.optional(), authorizationScope: metadataText.optional(), grantedScope: metadataText.optional(),
  projectId: metadataText.optional(), accountId: metadataText.optional(), chatgptPlanType: metadataText.optional(), subscriptionType: metadataText.optional(), rateLimitTier: metadataText.optional(), authFlow: metadataText.optional(),
};
const openClawCredential = z.discriminatedUnion('type', [
  z.object({ ...common, type: z.literal('api_key'), key: text, metadata: z.record(z.string().max(128), z.string().max(4096)).optional() }).strict(),
  z.object({ ...common, ...oauth }).strict(),
  z.object({ ...common, type: z.literal('token'), token: text, expires: z.number().int().min(0).max(8640000000000000).optional() }).strict(),
]);
const piCredential = z.discriminatedUnion('type', [z.object({ type: z.literal('api_key'), key: text }).strict(), z.object(oauth).strict()]);
const inputSchema = z.object({
  format: z.enum(['openclaw-auth-profiles', 'pi-auth']), providerId: providerIdSchema,
  profileId: z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:@+-]*$/), record: z.unknown(),
  connectionId: connectionIdSchema.optional(), label: z.string().trim().min(1).max(200).optional(),
  localEndpoint: z.url().max(2048).optional(), allowPrivateNetwork: z.boolean().optional(),
}).strict();
export type CredentialImportInput = z.infer<typeof inputSchema>;

function assertPlainJson(value: unknown, depth = 0): void {
  if (depth > 8) throw new Error();
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype && !Array.isArray(value)) throw new Error();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.keys(descriptors).length > 256) throw new Error();
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key) || !('value' in descriptor)) throw new Error();
    assertPlainJson(descriptor.value, depth + 1);
  }
}
// Only an owner-selected inline record crosses the API; never a filename, keychain,
// command-valued Pi key, SecretRef, legacy oauthRef, native CLI store, or whole store.
export function parseCredentialImport(input: unknown): Omit<CredentialImportInput, 'record'> & { credential: Credential } {
  try {
    assertPlainJson(input);
    const encoded = JSON.stringify(input);
    if (!encoded || Buffer.byteLength(encoded) > 256 * 1024) throw new Error();
    const value = inputSchema.parse(JSON.parse(encoded));
    const record = value.format === 'openclaw-auth-profiles' ? openClawCredential.parse(value.record) : { ...piCredential.parse(value.record), provider: value.profileId };
    if (record.provider !== value.providerId || value.format === 'pi-auth' && value.profileId !== value.providerId) throw new ProviderServiceError('provider_auth_identity_mismatch', 'The selected credential belongs to a different provider');
    if (record.type === 'api_key' && value.format === 'pi-auth' && (/^!/.test(record.key) || record.key.includes('$'))) throw new ProviderServiceError('provider_import_reference_invalid', 'Pi command and environment references are unsupported; supply a literal inline API key');
    if (record.type === 'api_key' && /^(?:!|\$\{|env:|file:|exec:)/i.test(record.key)) throw new Error();
    if (record.type === 'token' && record.expires !== undefined && record.expires <= Date.now()) throw new ProviderServiceError('provider_reauthentication_required', 'The selected non-refreshable token has expired; supply a new credential');
    if (value.localEndpoint) {
      if (!['ollama', 'lmstudio', 'vllm', 'sglang', 'llama-cpp'].includes(value.providerId)) throw new Error();
      const url = new URL(value.localEndpoint);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    }
    const { record: _record, ...selection } = value;
    return { ...selection, credential: record };
  } catch (error) {
    if (error instanceof ProviderServiceError) throw error;
    throw new ProviderServiceError('provider_import_invalid', 'Unsupported or malformed selected credential. Supply an inline OpenClaw auth-profiles API key/token/OAuth record or Pi auth.json API key/OAuth record; native CLI stores, secret references, commands and custom OAuth endpoints are not imported');
  }
}
