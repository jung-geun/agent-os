import {describe,expect,it} from 'vitest';
import {selectAutomationQuotaRoute, storedAutomationQuota, type AutomationQuotaCandidate} from '../../apps/control/src/automation-quota-preflight.ts';

const route=(overrides:Partial<AutomationQuotaCandidate>={}):AutomationQuotaCandidate=>({
 connectionId:'primary',model:'model-a',billing:'subscription',tier:'standard',quota:{state:'exhausted',resetAt:'2030-01-02T00:00:00Z'},...overrides,
});
const alternate=route({connectionId:'alternate',model:'model-b',quota:{state:'available'}});

describe('automation quota preflight',()=>{
 it('never changes an exact model even when an alternative is available',()=>{
  expect(selectAutomationQuotaRoute({mode:'exact',configured:route(),allowedCompatibleAlternatives:[alternate]})).toEqual({kind:'quota-unavailable',resetAt:'2030-01-02T00:00:00Z'});
 });
 it('selects the configured route first',()=>{
  expect(selectAutomationQuotaRoute({mode:'preferred',configured:route({quota:{state:'available'}}),allowedCompatibleAlternatives:[alternate]})).toEqual({kind:'selected',connectionId:'primary',model:'model-a'});
 });
 it('selects an explicitly allowed same-tier subscription alternative',()=>{
  expect(selectAutomationQuotaRoute({mode:'preferred',configured:route(),allowedCompatibleAlternatives:[alternate]})).toEqual({kind:'selected',connectionId:'alternate',model:'model-b'});
 });
 it('does not switch to paid API, unknown billing, another tier, or from paid API',()=>{
  for(const candidate of [route({...alternate,billing:'paid-api'}),route({...alternate,billing:'unknown'}),route({...alternate,tier:'other'})]) {
   expect(selectAutomationQuotaRoute({mode:'preferred',configured:route(),allowedCompatibleAlternatives:[candidate]}).kind).toBe('quota-unavailable');
  }
  expect(selectAutomationQuotaRoute({mode:'preferred',configured:route({billing:'paid-api'}),allowedCompatibleAlternatives:[alternate]}).kind).toBe('quota-unavailable');
 });
 it('does not infer a tier or quota status',()=>{
  expect(selectAutomationQuotaRoute({mode:'preferred',configured:route({tier:''}),allowedCompatibleAlternatives:[route({...alternate,tier:''})]}).kind).toBe('quota-unavailable');
  expect(selectAutomationQuotaRoute({mode:'preferred',configured:route({quota:{state:'unknown'}}),allowedCompatibleAlternatives:[]})).toEqual({kind:'quota-unknown'});
  expect(selectAutomationQuotaRoute({mode:'preferred',configured:route(),allowedCompatibleAlternatives:[route({quota:{state:'unknown'}})]})).toEqual({kind:'quota-unknown'});
 });
 it('only reports a reset when every eligible exhausted route has a valid one',()=>{
  const input={mode:'preferred' as const,configured:route(),allowedCompatibleAlternatives:[route({connectionId:'other',quota:{state:'exhausted' as const,resetAt:'2030-01-01T00:00:00Z'}})]};
  expect(selectAutomationQuotaRoute(input)).toEqual({kind:'quota-unavailable',resetAt:'2030-01-01T00:00:00Z'});
  for(const resetAt of [undefined,'invalid']) {
   expect(selectAutomationQuotaRoute({...input,allowedCompatibleAlternatives:[route({quota:{state:'exhausted',resetAt}})]})).toEqual({kind:'quota-unavailable'});
  }
 });
});

describe('stored quota freshness',()=>{
 const now=Date.parse('2030-01-01T00:00:00Z');
 const connection=(checkedAt:string,reset?:number)=>({status:'configured',methodId:'import-oauth',account:{usage:{checkedAt,fiveHour:{usedPercent:100,...reset!==undefined?{resetsAt:reset}:{}}}}});
 it('blocks only fresh definite exhaustion and reports only a known future reset',()=>{
  const fresh=connection(new Date(now).toISOString(),now/1000+3600);
  expect(storedAutomationQuota(fresh,now)).toEqual({state:'exhausted',resetAt:'2030-01-01T01:00:00.000Z'});
  expect(storedAutomationQuota(connection(new Date(now).toISOString()),now)).toEqual({state:'exhausted'});
  expect(storedAutomationQuota(connection(new Date(now-300001).toISOString()),now)).toEqual({state:'unknown'});
  expect(storedAutomationQuota(connection(new Date(now+1).toISOString()),now)).toEqual({state:'unknown'});
  expect(storedAutomationQuota(connection(new Date(now).toISOString(),now/1000),now)).toEqual({state:'unknown'});
  expect(storedAutomationQuota({...fresh,methodId:'api-key'},now)).toEqual({state:'unknown'});
  expect(storedAutomationQuota({...fresh,methodId:'setup-token'},now).state).toBe('exhausted');
 });
});
