import {astraAccessReason,isAstra63,isOpenAIChatGPT,openAIAstra} from '@agent-os/contracts/openai-model-access';
import type {Model,StoredConnection} from './contracts.ts';

function isChatGPT(row: StoredConnection) {
 return isOpenAIChatGPT(row) || row.providerId === 'openai' && row.profiles.some(profile => profile['credential'].type === 'oauth');
}

/** Written only after the pinned plugin's account-scoped catalog reports a ready, explicit Codex row. */
export function recordCodexAstraAccess(row: StoredConnection, live: {api?:string;models?:readonly {id:string}[]}|undefined, outcomes: readonly {provider:string;status:string;profileId?:string;listedModelIds?:readonly string[]}[]|undefined) {
 if (!isChatGPT(row)) return;
 if (live?.api === 'openai-chatgpt-responses' && live.models?.some(model => model.id === openAIAstra) &&
     outcomes?.some(outcome => outcome.provider === row.providerId && outcome.status === 'ready' && !!row.profiles[0] && outcome.profileId === row.profiles[0].profileId && outcome.listedModelIds?.includes(openAIAstra))) {
  row.codexAstraConfirmed = true;
 } else delete row.codexAstraConfirmed;
}

/** Static manifests, API-route rows, and legacy saved rows are not subscription entitlement evidence. */
export function filterCodexAstra(row: StoredConnection, models: readonly Model[]): Model[] {
 if (!isChatGPT(row)) return [...models];
 return models.filter(model => !isAstra63(model.id) || row.codexAstraConfirmed === true && model.api === 'openai-chatgpt-responses');
}
export function codexAstraReason(row: StoredConnection, models: readonly Model[], id = openAIAstra) {
 return isChatGPT(row) ? astraAccessReason({providerId:'openai-codex',models}, id) : undefined;
}
