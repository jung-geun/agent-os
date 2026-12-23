/** GPT-6.3 Astra is not implied by a ChatGPT login or by OpenAI's API catalog. */
export const openAIAstra = 'gpt-6.3-astra';
export const openAIAstraAlternative = 'gpt-6.2-astra';
export const isAstra63 = (id: string) => /^(?:gpt-6\.3-astra|gpt[ -]6\.3 astra)$/i.test(id.trim());
export const isOpenAIApiKey = (method?: string) => /^(?:openai-)?api-key$|^import-api-key$/.test(method ?? '');
export const isOpenAIChatGPT = (connection: {providerId?: string | undefined;methodId?: string | undefined}) =>
 connection.providerId === 'openai-codex' || connection.providerId === 'openai' && !isOpenAIApiKey(connection.methodId);
export function astraAccessReason(connection: {providerId?: string | undefined;methodId?: string | undefined;models: readonly {id:string}[]}|undefined, id: string) {
 if (!connection || !isAstra63(id) || !isOpenAIChatGPT(connection) || connection.models.some(model => model.id === openAIAstra)) return undefined;
 return '이 ChatGPT 구독에서 GPT-6.3 Astra 사용 권한이 확인되지 않았습니다.' +
  (connection.models.some(model => model.id === openAIAstraAlternative) ? ' 이 연결에서 GPT-6.2 Astra를 직접 선택할 수 있습니다.' : '');
}

/** Astra account balancing must stay within the billing route the binding selected. */
export function sameAstraRoute(from: Parameters<typeof isOpenAIChatGPT>[0], to: Parameters<typeof isOpenAIChatGPT>[0], id:string) {
 return !isAstra63(id) || from.providerId !== 'openai' || isOpenAIChatGPT(from) === isOpenAIChatGPT(to);
}
