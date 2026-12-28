/** An owned service actually failed to start, not an argument error, cancellation, or an ownership refusal. */
export class StartupFailure extends Error {}
export function startupExit(error:unknown):number{
 return process.env.AGENTOS_RESCUE_BOOT==='1'&&error instanceof StartupFailure?78:1;
}
