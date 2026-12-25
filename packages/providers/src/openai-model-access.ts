import {astraAccessReason,gatedModel,gatedModels,isGatedModel,isOpenAIChatGPT,modelAccessState,openAIAstra} from '@agent-os/contracts/openai-model-access';
import type {AssistantMessageEvent,Model,StoredConnection} from './contracts.ts';
import {modelRefusalReason,parseProviderFailure} from './provider-errors.ts';

const chatgptApi = 'openai-chatgpt-responses';
export function isChatGPT(row: StoredConnection) {
 return isOpenAIChatGPT(row) || row.providerId === 'openai' && row.profiles.some(profile => profile['credential'].type === 'oauth');
}
/** The state of a gated model on this sign-in from stored evidence only (never from the model being in a static list). */
export function storedModelAccess(row: StoredConnection, id: string, now = Date.now()) {
 const gated = gatedModel(id);
 if (!gated) return {state:'unknown' as const};
 const listed = gated.id === openAIAstra && row.codexAstraConfirmed === true || row.modelAccess?.[gated.id]?.state === 'confirmed';
 return modelAccessState({providerId:row.providerId,methodId:row.methodId,models:listed?[{id:gated.id}]:[],modelAccess:row.modelAccess},gated.id,now);
}

/** Written only after the pinned plugin's account-scoped catalog reports a ready, explicit Codex row. The list never proves a refusal. */
export function recordCodexAstraAccess(row: StoredConnection, live: {api?:string;models?:readonly {id:string}[]}|undefined, outcomes: readonly {provider:string;status:string;profileId?:string;listedModelIds?:readonly string[]}[]|undefined, now = new Date()) {
 if (!isChatGPT(row)) return;
 for (const gated of gatedModels) {
  const listed = live?.api === chatgptApi && !!live.models?.some(model => model.id === gated.id) &&
   !!outcomes?.some(outcome => outcome.provider === row.providerId && outcome.status === 'ready' && !!row.profiles[0] && outcome.profileId === row.profiles[0].profileId && outcome.listedModelIds?.includes(gated.id));
  const entry = row.modelAccess?.[gated.id];
  if (storedModelAccess(row,gated.id,now.getTime()).state === 'refused' || entry?.via === 'request' && entry.state === 'confirmed') continue;
  if (listed) {
   (row.modelAccess ??= {})[gated.id] = {state:'confirmed',at:now.toISOString(),via:'catalog'};
   if (gated.id === openAIAstra) row.codexAstraConfirmed = true;
  } else {
   // Not being listed is "unknown": it removes a catalog proof that is gone, never a request proof or a refusal.
   if (gated.id === openAIAstra) delete row.codexAstraConfirmed;
   if (entry?.state === 'confirmed' && entry.via !== 'request') delete row.modelAccess![gated.id];
  }
 }
 if (row.modelAccess && !Object.keys(row.modelAccess).length) delete row.modelAccess;
}
/** The result of a real request on this sign-in: a confirmation (with time) or a refusal; anything else changes nothing. */
export function recordModelAccessResult(row: StoredConnection, id: string, result: 'confirmed'|'refused', now = new Date()) {
 const gated = gatedModel(id);
 if (!gated || !isChatGPT(row)) return;
 (row.modelAccess ??= {})[gated.id] = {state:result,at:now.toISOString(),via:'request'};
 if (result === 'refused' && gated.id === openAIAstra) delete row.codexAstraConfirmed;
}
/** What a streamed event says about access: done confirms; only the provider's "model not available" answer refuses. */
export function modelAccessOutcome(event: AssistantMessageEvent): 'confirmed'|'refused'|undefined {
 if (event.type === 'done') return 'confirmed';
 if (event.type !== 'error') return undefined;
 const failure = parseProviderFailure(event.error.errorMessage);
 return failure.type === 'not_found_error' && failure.reason.startsWith(modelRefusalReason) ? 'refused' : undefined;
}

/**
 * Static manifests, API-route rows, and legacy saved rows are not entitlement evidence. A gated model stays only with proof
 * (live list or a real request) and not while a refusal is remembered; a proven one the list leaves out is added from a sibling row.
 */
export function filterCodexAstra(row: StoredConnection, models: readonly Model[], now = Date.now()): Model[] {
 if (!isChatGPT(row)) return [...models];
 const kept = models.filter(model => !isGatedModel(model.id) || storedModelAccess(row, model.id, now).state === 'confirmed' && model.api === chatgptApi);
 for (const gated of gatedModels) {
  if (kept.some(model => model.id === gated.id) || storedModelAccess(row, gated.id, now).state !== 'confirmed') continue;
  const template = models.find(model => model.id === gated.like && model.api === chatgptApi) ?? models.find(model => model.api === chatgptApi && !isGatedModel(model.id));
  if (template) kept.push({...template, id: gated.id, name: gated.name});
 }
 return kept;
}
export function codexAstraReason(row: StoredConnection, models: readonly Model[], id: string = openAIAstra, now = Date.now()) {
 return isChatGPT(row) ? astraAccessReason({providerId:'openai-codex',models,modelAccess:row.modelAccess},id,now) : undefined;
}
