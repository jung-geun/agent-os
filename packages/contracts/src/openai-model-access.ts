/**
 * Models a ChatGPT sign-in may not have even though OpenAI's API lists them. One place: a later id is one more row here.
 * `like` is a model of the same ChatGPT route whose row serves as the template once a real request confirmed the new one.
 */
export const gatedModels = [
 {id:'gpt-6.3-astra',name:'GPT-6.3 Astra',label:'GPT-6.3 Astra',like:'gpt-6.2-astra'},
] as const;
/** GPT-6.3 Astra is not implied by a ChatGPT login or by OpenAI's API catalog. */
export const openAIAstra = gatedModels[0].id;
export const openAIAstraAlternative = gatedModels[0].like;
const normalizedId = (id: string) => id.trim().toLowerCase().replace(/^gpt[ -](\d+(?:\.\d+)?)[ -]/, 'gpt-$1-').replace(/\s+/g, '-');
export const gatedModel = (id: string) => gatedModels.find(item => item.id === normalizedId(id));
export const isGatedModel = (id: string) => !!gatedModel(id);
/** How long a refusal of the provider is kept, as model refusals are. */
export const modelAccessRefusalMs = 24 * 60 * 60 * 1000;
export type ModelAccess = {state:'confirmed'|'refused';at:string;via?:'request'|'catalog'};
export type ModelAccessState = 'confirmed'|'refused'|'unknown';
export const isOpenAIApiKey = (method?: string) => /^(?:openai-)?api-key$|^import-api-key$/.test(method ?? '');
export const isOpenAIChatGPT = (connection: {providerId?: string | undefined;methodId?: string | undefined}) =>
 connection.providerId === 'openai-codex' || connection.providerId === 'openai' && !isOpenAIApiKey(connection.methodId);
type AccessConnection = {providerId?: string | undefined;methodId?: string | undefined;models: readonly {id:string}[];modelAccess?: Readonly<Record<string,ModelAccess>>|undefined};
/** confirmed (listed or answered a real request), refused (the provider said no, still remembered) or unknown (nothing proves either). */
export function modelAccessState(connection: AccessConnection, id: string, now = Date.now()): {state:ModelAccessState;at?:string} {
 const gated = gatedModel(id);
 const entry = gated ? connection.modelAccess?.[gated.id] : undefined;
 if (entry?.state === 'refused' && now - Date.parse(entry.at) < modelAccessRefusalMs) return {state:'refused',at:entry.at};
 if (gated && (entry?.state === 'confirmed' || connection.models.some(model => model.id === gated.id))) return {state:'confirmed',...entry?.state === 'confirmed' ? {at:entry.at} : {}};
 return {state:'unknown'};
}
export const modelAccessAction = '사용 가능한지 확인';
export const modelAccessQuotaNotice = '확인 요청 1건이 이 ChatGPT 로그인의 구독 한도를 조금 사용합니다.';
export const modelAccessUnchanged = '사용 여부를 확인하지 못했습니다. 한도·네트워크·로그인 상태를 확인하세요. 기존 확인 상태는 바뀌지 않았습니다.';
const clock = (at?: string) => at && Number.isFinite(Date.parse(at)) ? new Date(Date.parse(at) + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') + ' KST' : '';
export function modelAccessText(connection: AccessConnection|undefined, id: string, now = Date.now()) {
 const gated = gatedModel(id);
 if (!connection || !gated || !isOpenAIChatGPT(connection)) return undefined;
 const access = modelAccessState(connection, id, now);
 if (access.state === 'confirmed') return `이 ChatGPT 로그인에서 ${gated.label}을 사용할 수 있다고 확인했습니다.`;
 if (access.state === 'refused') return `ChatGPT가 이 로그인의 ${gated.label} 요청을 거부했습니다 (${clock(access.at)}). 이 기록은 24시간 동안 유지됩니다. 다시 로그인하거나 24시간 뒤에 확인할 수 있습니다.`;
 return `이 ChatGPT 로그인에서 ${gated.label} 사용 여부를 아직 확인하지 못했습니다. 모델 목록에 없다고 해서 구독에 없는 것은 아닙니다.`;
}
/** Reason for refusing automatic or unconfirmed use; confirmation has no blocker. */
export function astraAccessReason(connection: AccessConnection|undefined, id: string, now = Date.now()) {
 if (!connection || modelAccessState(connection,id,now).state === 'confirmed') return undefined;
 return modelAccessText(connection,id,now);
}

/** Astra account balancing must stay within the billing route the binding selected. */
export function sameAstraRoute(from: Parameters<typeof isOpenAIChatGPT>[0], to: Parameters<typeof isOpenAIChatGPT>[0], id:string) {
 return !isGatedModel(id) || !['openai','openai-codex'].includes(from.providerId ?? '') || isOpenAIChatGPT(from) === isOpenAIChatGPT(to);
}
