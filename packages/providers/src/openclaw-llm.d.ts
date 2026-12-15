declare module 'openclaw/plugin-sdk/llm' {
  import type { Api, AssistantMessageEventStreamLike, Context, Model, SimpleStreamOptions } from '@openclaw/ai';
  /** Public provider-only bridge in pinned OpenClaw 2026.10.9; the package omits this subpath's declaration. */
  export function streamSimple<TApi extends Api>(model: Model<TApi>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStreamLike;
}
