/**
 * The kind of a provider failure, as a short code that is safe to cross the worker boundary. The worker replaces a provider's
 * error message with "Provider returned an error" (diagnostic bodies may hold request details), so without this the host could
 * not tell an overloaded model from a revoked key. Only the category leaves the worker, never the provider's text.
 *
 * rate_limited · quota_exceeded: try another account. overloaded · provider_unavailable · timeout · network_error: transient, try
 * again or another model. context_overflow: compact first. auth_failed · content_policy · invalid_request: do not retry.
 */
export type ProviderErrorCategory='context_overflow'|'quota_exceeded'|'rate_limited'|'auth_failed'|'content_policy'|'overloaded'|'provider_unavailable'|'timeout'|'network_error'|'invalid_request';

const rules:readonly [ProviderErrorCategory,RegExp][]=[
 ['context_overflow',/context[ _-]?(window|length)|maximum context|prompt is too long|too many (input )?tokens|input is too long|exceeds? the (model'?s? )?context/i],
 ['quota_exceeded',/quota|insufficient[ _-]?(credit|balance|funds)|billing|usage limit|credit balance|exceeded your|RESOURCE_EXHAUSTED/i],
 ['rate_limited',/rate[ _-]?limit|\b429\b|too many requests/i],
 // Gemini answers a bad key with 400 INVALID_ARGUMENT and the reason API_KEY_INVALID ("API key not valid"): an auth failure, not a bad request.
 ['auth_failed',/\b40[13]\b|unauthori[sz]ed|unauthenticated|authenticat|invalid[ _-]?(x-)?api[ _-]?key|api[ _-]?key[ _-]?(invalid|expired|not valid|service[ _-]?blocked)|service[ _-]?disabled|invalid[ _-]?(token|credential)|revoked|permission[ _-]?denied|forbidden/i],
 ['content_policy',/content[ _-]?(policy|filter|management)|safety|moderation|\brefusal\b|model refused/i],
 ['overloaded',/overloaded|\b529\b/i],
 ['provider_unavailable',/\b5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out|server error|api_error/i],
 ['timeout',/timed? ?out|timeout|ETIMEDOUT|deadline exceeded/i],
 ['network_error',/ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network|terminated|connection (reset|closed|error|refused)|premature close|stream (ended|closed)/i],
 ['invalid_request',/\b400\b|\b422\b|invalid[ _-]?request|validation/i],
];

/** The category of a provider error event (its message and diagnostics), or undefined when it matches none. */
export function providerErrorCategory(error:{errorMessage?:unknown;diagnostics?:unknown}):ProviderErrorCategory|undefined{
 const texts:string[]=[];
 if(typeof error.errorMessage==='string')texts.push(error.errorMessage);
 if(Array.isArray(error.diagnostics))for(const item of error.diagnostics){
  const failure=item&&typeof item==='object'?(item as {error?:{message?:unknown;code?:unknown}}).error:undefined;
  if(typeof failure?.message==='string')texts.push(failure.message);
  if(typeof failure?.code==='string'||typeof failure?.code==='number')texts.push(String(failure.code));
 }
 const text=texts.join('\n').slice(0,8000);
 if(!text)return undefined;
 return rules.find(([,pattern])=>pattern.test(text))?.[0];
}
