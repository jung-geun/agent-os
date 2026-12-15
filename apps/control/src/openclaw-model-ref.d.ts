declare module 'openclaw/plugin-sdk/model-ref-parse' {
  /** Public selector parser in pinned OpenClaw 2026.10.9; this subpath omits declarations. */
  export function splitTrailingAuthProfile(raw: string): { model: string; profile?: string };
}
