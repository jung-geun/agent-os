import { lookup } from 'node:dns/promises';
import { classifyOllamaAddress, normalizeOllamaUrl, OLLAMA_CLOUD_URL, ollamaAddressAllowed, type OllamaKind } from '@agent-os/contracts/ollama';
import { createRequire } from 'node:module';
import { fetchWithSsrFGuard } from 'openclaw/plugin-sdk/ssrf-runtime';
import type { AnthropicStop } from './provider-errors.ts';
import { ProviderServiceError } from './contracts.ts';
import type { ResponseProgress } from './stream-diagnostics.ts';
import { rateLimitBodyLimit, rateLimitStatuses, readRateLimitFacts } from './rate-limit-facts.ts';
import type { RateLimitFacts } from '@agent-os/contracts/rate-limit';

// The guard pins DNS with a dispatcher from OpenClaw's own undici. Node's built-in fetch bundles an older undici whose handler
// API that dispatcher rejects (`invalid onRequestStart method`), so dispatcher requests must go through the same undici's fetch.
const { fetch: dispatcherFetch }: { fetch: typeof fetch } = createRequire(import.meta.resolve('openclaw/plugin-sdk/ssrf-runtime'))('undici');

/**
 * How long a provider may stay silent: before its response starts, and between two chunks of a streamed body. OpenClaw's guard
 * arms its timeout once for the whole request (headers and body) and clears it only when the body ends, so with a fixed 120 s it
 * cut off every model reply that took longer than two minutes to stream, while the reply was still arriving. It is refreshed on
 * every chunk here, so it bounds silence, not length (undici's own headers/body timeouts get the same value).
 */
export const providerIdleTimeoutMs = 300_000;
function idleError(error: unknown, phase: 'headers' | 'body'): unknown {
  const named = (value: unknown, key: 'name' | 'code') => value && typeof value === 'object' && key in value ? String((value as Record<string, unknown>)[key]) : '';
  const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
  const timedOut = named(error, 'name') === 'TimeoutError' || /UND_ERR_(?:HEADERS|BODY)_TIMEOUT/.test(named(error, 'code') + named(cause, 'code'));
  if (!timedOut) return error;
  const seconds = Math.round(providerIdleTimeoutMs / 1000);
  const message = phase === 'headers' ? `no response headers within ${seconds}s` : `stream idle timeout after ${seconds}s`;
  lastTimeout = { message, at: Date.now() };
  return Object.assign(new Error(message), { name: 'TimeoutError' });
}
let lastTimeout: { message: string; at: number } | undefined;
/**
 * Which silence limit fired just now, if one did. SDKs rewrap a fetch timeout in their own words ("Request timed out."), so the
 * worker adds this to a failure's text to say which phase it was and after how long. Read once.
 */
export function takeProviderTimeout(): string | undefined {
  const value = lastTimeout; lastTimeout = undefined;
  return value && Date.now() - value.at < 30_000 ? value.message : undefined;
}

/** Observe only terminal safety codes that the Anthropic SDK can lose while normalizing to `error`.
 * Parse bounded SSE events in-flight; never retain explanations, and never alter the bytes the SDK sees.
 */
function observeAnthropicStops(onStop: (stop?: AnthropicStop) => void) {
  const decoder = new TextDecoder();
  const max = 64 * 1024;
  let line = '', data = '', skippedLine = false, skippedEvent = false;
  function endLine() {
    if (skippedLine) skippedEvent = true;
    else if (!line || line === '\r') {
      if (data && !skippedEvent) {
        try {
          const event = JSON.parse(data);
          const stop = event?.type === 'message_delta' ? event.delta?.stop_reason : undefined;
          if (stop === 'refusal' || stop === 'sensitive') onStop({ type: stop, category: event.delta?.stop_details?.category });
        } catch { /* Malformed data belongs to the SDK's error handling. */ }
      }
      data = ''; skippedEvent = false;
    } else if (!skippedEvent && line.startsWith('data:')) {
      if (data.length + line.length > max) { data = ''; skippedEvent = true; }
      else data += line.slice(5) + '\n';
    }
    line = ''; skippedLine = false;
  }
  return (chunk: Uint8Array) => {
    const parts = decoder.decode(chunk, { stream: true }).split('\n');
    for (const [index, part] of parts.entries()) {
      if (line.length + part.length > max) { line = ''; skippedLine = true; }
      else if (!skippedLine) line += part;
      if (index < parts.length - 1) endLine();
    }
  };
}

/** All SDK fetch paths, including OAuth polling, obtain fresh parent authority before each hop. */
export function installProviderFetchGuard(options: {
  signal: AbortSignal; authorize: () => Promise<void>; privateOrigins: readonly string[]; ollamaKind?: OllamaKind | null; onAnthropicStop?: (stop?: AnthropicStop) => void;
  observeResponse?: (request: Request) => ((progress: ResponseProgress) => void) | undefined;
  /** Called for each answered POST: the facts of a 429 or 529 (again once its body was read), undefined for any other answer. */
  onRateLimit?: (facts?: RateLimitFacts) => void;
}): () => Promise<void> {
  const nativeFetch = globalThis.fetch;
  const releases = new Set<() => Promise<void>>();
  const denied = () => new ProviderServiceError('provider_endpoint_denied', 'Ollama endpoint is not allowed');
  const checkOllamaAddress = (address: string) => options.ollamaKind === 'cloud'
    ? classifyOllamaAddress(address) === 'public' : ollamaAddressAllowed(address);
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const original = new URL(request.url);
    if (original.username || original.password || !['http:', 'https:'].includes(original.protocol)) throw new ProviderServiceError('provider_endpoint_denied', 'Provider URL is not an approved HTTP endpoint');
    if (options.ollamaKind) {
      const endpoint = normalizeOllamaUrl(original.origin);
      if (!endpoint.ok || endpoint.literal && !checkOllamaAddress(endpoint.host) || options.ollamaKind === 'cloud' && original.origin !== OLLAMA_CLOUD_URL) throw denied();
    }
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
    const progress = options.observeResponse?.(request);
    const requestBytes = body?.byteLength;
    const result = await fetchWithSsrFGuard({ url: request.url,
      fetchImpl: async (target, guardedInit) => {
        options.signal.throwIfAborted(); await options.authorize(); options.signal.throwIfAborted();
        const destination = new URL(typeof target === 'string' ? target : target instanceof URL ? target.href : target.url);
        if (destination.origin !== original.origin) throw new ProviderServiceError('provider_redirect_denied', 'Cross-origin provider redirects are not permitted');
        progress?.({ phase: 'awaiting_response', requestBytes });
        return guardedInit && 'dispatcher' in guardedInit ? dispatcherFetch(target, guardedInit) : nativeFetch(target, guardedInit);
      },
      init: { ...init, method: request.method, headers: request.headers, body },
      maxRedirects: !options.ollamaKind && request.redirect === 'follow' ? 5 : 0,
      ...(options.ollamaKind ? { lookupFn: async (hostname: string) => {
        // Hand the checked addresses directly to the existing guard's pinned dispatcher. Do not resolve again.
        const addresses = await lookup(hostname, { all: true, order: 'verbatim' });
        if (!addresses.length || addresses.some(({ address }) => !checkOllamaAddress(address))) throw denied();
        return addresses;
      } } satisfies Pick<Parameters<typeof fetchWithSsrFGuard>[0], 'lookupFn'> : {}),
      rejectCrossOriginUnsafeRedirectReplay: true,
      signal: AbortSignal.any([options.signal, request.signal]),
      beforeRequest: () => options.signal.throwIfAborted(),
      policy: { allowedOrigins: [...options.privateOrigins] }, timeoutMs: providerIdleTimeoutMs, capture: false,
    }).catch(error => { throw idleError(error, 'headers'); });
    const refresh = () => result.refreshTimeout?.();
    refresh();
    const response = result.response;
    progress?.({ phase: 'response_headers', requestBytes, status: response.status });
    const refused = options.onRateLimit && request.method === 'POST' && rateLimitStatuses.has(response.status) ? { at: Date.now(), decoder: new TextDecoder(), body: '' } : undefined;
    if (request.method === 'POST') options.onRateLimit?.(refused && readRateLimitFacts(response.status, response.headers, undefined, refused.at));
    releases.add(result.release);
    if (!response.body) { releases.delete(result.release); await result.release(); return response; }
    const observe = options.onAnthropicStop && request.method === 'POST' && /\/messages\/?$/.test(original.pathname) && response.ok &&
      response.headers.get('content-type')?.startsWith('text/event-stream') ? observeAnthropicStops(options.onAnthropicStop) : undefined;
    if (observe) options.onAnthropicStop?.();
    const reader = response.body.getReader();
    let released = false, firstByte = false;
    const release = async () => { if (released) return; released = true; releases.delete(result.release); await result.release(); };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            // Read before the SDK sees the end of the body, so the facts are complete when it raises its error.
            if (refused) options.onRateLimit?.(readRateLimitFacts(response.status, response.headers, refused.body, refused.at));
            controller.close(); await release();
          }
          else {
            if (!firstByte && response.ok && chunk.value.byteLength > 0 && progress) {
              firstByte = true; progress({ phase: 'streaming', requestBytes, status: response.status });
            }
            if (refused && refused.body.length < rateLimitBodyLimit) refused.body = (refused.body + refused.decoder.decode(chunk.value, { stream: true })).slice(0, rateLimitBodyLimit);
            refresh(); observe?.(chunk.value); controller.enqueue(chunk.value);
          }
        }
        catch (error) { controller.error(idleError(error, 'body')); await release(); }
      },
      async cancel(reason) { try { await reader.cancel(reason); } finally { await release(); } },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return async () => { globalThis.fetch = nativeFetch; await Promise.all([...releases].map(release => release())); releases.clear(); };
}
