import { nativeExecutable, type NativeHarness } from './environment.js';

export type NativeSubscriptionAllowance={name:string;host:string;binaries:string[]};
/** Exact production hosts from the pinned native distributions; no wildcards.
 * Claude SDK 0.3.316 OAuth constants: api.anthropic.com, platform.claude.com,
 * claude.ai. Its bundled CLI also names downloads.claude.ai/model-catalog/v1.
 * Codex rust-v0.166.0: login/src/server.rs DEFAULT_ISSUER,
 * login/src/device_code_auth.rs and model-provider-info/src/lib.rs
 * CHATGPT_CODEX_BASE_URL. Browser-only authorize destinations are not egress.
 * These are source-derived requirements, not a claim of live network proof.
 */
export function nativeSubscriptionAllowances(harness:NativeHarness):NativeSubscriptionAllowance[]{
 const hosts=harness==='claude'?['api.anthropic.com','platform.claude.com','claude.ai','downloads.claude.ai']:['auth.openai.com','chatgpt.com'];
 return hosts.map((host,index)=>({name:`native_${harness}_${index}`,host,binaries:[nativeExecutable[harness]]}));
}
