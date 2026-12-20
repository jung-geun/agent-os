import { z } from 'zod';
import { ProviderServiceError, type ConnectionUsage, type Credential, type UsageWindow } from './contracts.ts';
import { readCodexResetSummary } from './reset-passes.ts';

// The endpoint the pinned OpenClaw runtime reads Codex quota from (dist/provider-usage.fetch.codex): a ChatGPT sign-in token and its account id.
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const window = z.object({ used_percent: z.number().finite().nullish(), limit_window_seconds: z.number().finite().positive().nullish(), reset_at: z.number().finite().nullish() }).passthrough();
const usageResponse = z.object({
  plan_type: z.string().max(128).nullish().catch(undefined),
  rate_limit: z.object({ primary_window: window.nullish().catch(undefined), secondary_window: window.nullish().catch(undefined) }).passthrough().nullish(),
}).passthrough();

const usageWindow = (value: z.infer<typeof window> | null | undefined): UsageWindow | undefined => value ? {
  usedPercent: Math.round(Math.min(100, Math.max(0, value.used_percent ?? 0)) * 10) / 10,
  ...(value.reset_at ? { resetsAt: value.reset_at } : {}),
  ...(value.limit_window_seconds ? { windowSeconds: value.limit_window_seconds } : {}),
} : undefined;

/**
 * Reads the Codex quota windows of a stored ChatGPT sign-in. Costs no inference. An expired access token is renewed only by the
 * provider worker on the next model request, so it is reported instead of being refreshed here.
 */
export async function fetchCodexUsage(credential: Credential, signal?: AbortSignal): Promise<ConnectionUsage | undefined> {
  if (credential.type !== 'oauth') return undefined;
  if (credential.expires <= Date.now()) throw new ProviderServiceError('provider_quota_unavailable', 'The ChatGPT access token expired; it is renewed on the next model request, or sign in again');
  const response = await fetch(USAGE_URL, {
    headers: { authorization: `Bearer ${credential.access}`, accept: 'application/json', ...(credential.accountId ? { 'ChatGPT-Account-Id': credential.accountId } : {}) },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403) throw new ProviderServiceError('provider_reauthentication_required', 'The ChatGPT sign-in expired or was revoked; sign in again');
  if (!response.ok) return undefined;
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = usageResponse.safeParse(body);
  if (!parsed.success) return undefined;
  // The usage answer also counts the reset credits (`rate_limit_reset_credits.available_count`): kept when the credit list cannot be read.
  const resets = readCodexResetSummary(body);
  const fiveHour = usageWindow(parsed.data.rate_limit?.primary_window), sevenDay = usageWindow(parsed.data.rate_limit?.secondary_window);
  if (!fiveHour && !sevenDay) return undefined;
  return { checkedAt: new Date().toISOString(), ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), ...(parsed.data.plan_type ? { plan: parsed.data.plan_type } : {}),
    ...(resets !== undefined ? { resetPasses: { checkedAt: new Date().toISOString(), support: 'ok' as const, passes: [], total: resets } } : {}) };
}
