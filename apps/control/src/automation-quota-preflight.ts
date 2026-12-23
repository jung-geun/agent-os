/** A snapshot supplied by the caller; this module never queries providers. */
export type QuotaSnapshot =
 | {state:'available'}
 | {state:'exhausted'; resetAt?:string}
 | {state:'unknown'};

export type AutomationQuotaCandidate = {
 connectionId:string;
 model:string;
 /** Only subscription routes can be used as preferred alternatives. */
 billing:'subscription'|'paid-api'|'unknown';
 tier:string;
 quota:QuotaSnapshot;
};

export type AutomationQuotaDecision =
 | {kind:'selected'; connectionId:string; model:string}
 | {kind:'quota-unavailable'; resetAt?:string}
 | {kind:'quota-unknown'};

/**
 * The first candidate is the configured route. Alternatives are ordered, explicitly
 * allowed and asserted compatible by the caller; this function additionally enforces
 * subscription billing and the same known tier. Unknown quota is never treated as
 * available or exhausted. This decision is valid only for a pre-execution snapshot.
 */
export function selectAutomationQuotaRoute(input:{
 mode:'exact'|'preferred';
 configured:AutomationQuotaCandidate;
 allowedCompatibleAlternatives:readonly AutomationQuotaCandidate[];
}):AutomationQuotaDecision {
 const {configured}=input;
 const candidates=[configured];
 if(input.mode==='preferred' && configured.billing==='subscription' && configured.tier.trim()) {
  candidates.push(...input.allowedCompatibleAlternatives.filter(candidate=>
   candidate.billing==='subscription' && candidate.tier===configured.tier));
 }
 for(const candidate of candidates) {
  if(candidate.quota.state==='available')return {kind:'selected',connectionId:candidate.connectionId,model:candidate.model};
 }
 if(candidates.some(candidate=>candidate.quota.state==='unknown'))return {kind:'quota-unknown'};
 // A reset is actionable only if every eligible route has a valid known reset.
 const resets=candidates.map(candidate=>candidate.quota.state==='exhausted' ? candidate.quota.resetAt : undefined);
 if(resets.every((reset):reset is string=>typeof reset==='string' && Number.isFinite(Date.parse(reset)))) {
  return {kind:'quota-unavailable',resetAt:resets.reduce((earliest,reset)=>Date.parse(reset)<Date.parse(earliest)?reset:earliest)};
 }
 return {kind:'quota-unavailable'};
}

/** Stored readings older than five minutes (or from the future) cannot block a run. */
export const automationQuotaMaxAgeMs=5*60_000;
export function isAutomationSubscription(connection:{status:string;methodId?:string}|undefined):boolean{
 if(!connection || connection.status!=='configured' || (!/oauth|device|setup-token|login|token/i.test(connection.methodId??'') || /api[-_]?key|apikey|(^|[-_])key($|[-_])|token-api/i.test(connection.methodId??'')))return false;
 return true;
}
export function storedAutomationQuota(connection:{status:string;methodId?:string;account?:{usage?:{checkedAt:string;fiveHour?:{usedPercent:number;resetsAt?:number};sevenDay?:{usedPercent:number;resetsAt?:number}}}}|undefined,now:number):QuotaSnapshot {
 if(!connection||!isAutomationSubscription(connection))return {state:'unknown'};
 const usage=connection.account?.usage, checked=Date.parse(usage?.checkedAt??'');
 if(!usage || !Number.isFinite(checked) || checked>now || now-checked>automationQuotaMaxAgeMs)return {state:'unknown'};
 const windows=[usage.fiveHour,usage.sevenDay].filter(window=>window && Number.isFinite(window.usedPercent) && window.usedPercent>=100 && (window.resetsAt===undefined || Number.isFinite(window.resetsAt) && window.resetsAt*1000>now));
 if(!windows.length)return {state:'unknown'};
 // All exhausted windows must reset before this route can work again.
 const resets=windows.map(window=>window!.resetsAt);
 if(resets.every((reset):reset is number=>reset!==undefined && Number.isFinite(reset) && Number.isFinite(new Date(reset*1000).getTime())))return {state:'exhausted',resetAt:new Date(Math.max(...resets)*1000).toISOString()};
 return {state:'exhausted'};
}
