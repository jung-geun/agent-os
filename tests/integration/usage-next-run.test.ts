import {describe,expect,it} from 'vitest';
import {accountWeights,candidatesOf} from '../../apps/control/src/native-account-balancer.ts';
import {usageOverview,type OverviewConnection} from '../../apps/control/src/native-model-overview.ts';

const now=Date.parse('2026-12-24T12:00:00Z');
const signIn='11111111-1111-4111-8111-111111111111',key='22222222-2222-4222-8222-222222222222';
const connections=[
 {id:key,providerId:'openai',label:'OpenAI api',methodId:'import-api_key',status:'configured',models:[{id:'gpt-6.3-astra'},{id:'gpt-6.2-astra'}]},
 {id:signIn,providerId:'openai',label:'ChatGPT Prolite',methodId:'import-oauth',status:'configured',models:[{id:'gpt-6.2-astra'}],
  account:{state:'ok',usage:{status:'allowed',checkedAt:new Date(now).toISOString(),sevenDay:{utilization:67,resetsAt:now/1000+86_400}}}},
] as unknown as OverviewConnection[];
const balance=(requested:{connectionId:string;model:string})=>({mode:'weighted' as const,accounts:accountWeights(candidatesOf(connections,requested),{now,model:requested.model})});

describe('the 다음 실행 account of a provider the conversation does not use',()=>{
 it('is the sign-in, although the newest model of the provider is offered by the API key alone',()=>{
  const accounts=usageOverview(connections,{now,balance}).providers.flatMap(provider=>provider.accounts);
  expect(accounts.find(item=>item.connectionId===signIn)).toMatchObject({preferred:true,share:100});
  expect(accounts.find(item=>item.connectionId===key)).toMatchObject({preferred:false,share:0});
 });
 it('is the key when the conversation itself runs a model only the key offers',()=>{
  const accounts=usageOverview(connections,{now,balance,current:{connectionId:key,model:'gpt-6.3-astra'}}).providers.flatMap(provider=>provider.accounts);
  expect(accounts.find(item=>item.connectionId===key)).toMatchObject({preferred:true});
 });
});
