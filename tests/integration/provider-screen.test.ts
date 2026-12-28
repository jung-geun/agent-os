import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {providerInventory} from '../../packages/providers/src/catalog.ts';
import {accountKinds,connectRoute,offersKind,optionUsable,providerAccountOptions} from '../../apps/web/src/provider-account-kinds.ts';
import {connectionFamilies} from '../../apps/web/src/model-connection-families.ts';
import {ProviderLogo,monogram} from '../../apps/web/src/provider-logos.tsx';
import {QuotaRow,antigravityMeter,quotaLine,quotaMeters,tightestQuota} from '../../apps/web/src/provider-quota.tsx';
import {TokenChart,UsageCell,accountUsage,costText,usageText} from '../../apps/web/src/provider-token-usage.tsx';
import {usageStatsFixture} from './usage-stats-fixtures.ts';

const inventory=providerInventory();
const now=Date.parse('2026-12-09T09:30:00.000Z');

describe('providers AgentOS can connect, from the real catalog',()=>{
 it('hides exactly the providers without a supported sign-in method',async()=>{
  const items=await inventory,hidden=items.filter(item=>!connectRoute(item));
  // Chat providers first: only Apple's on-device models, whose `local` setup returns no account the runtime accepts.
  expect(hidden.filter(item=>item.chat).map(item=>item.id)).toEqual(['apple-fm']);
  expect(hidden.filter(item=>!item.chat).length).toBe(items.filter(item=>!item.chat).length);
  const tiles=connectionFamilies(items,[]).map(family=>family.id);
  for(const item of hidden)expect(tiles).not.toContain(item.id);
  expect(new Set(tiles).size).toBe(tiles.length);
 });
 it('sends cloud and custom endpoints to the advanced form, because one API key field cannot connect them',async()=>{
  const items=await inventory,route=(id:string)=>connectRoute(items.find(item=>item.id===id)!);
  for(const id of ['amazon-bedrock','anthropic-vertex','custom','llmman','ds4','copilot-proxy'])expect(route(id),id).toBe('advanced');
  for(const id of ['anthropic','openai','google','openrouter','ollama','google-vertex','github-copilot'])expect(route(id),id).toBe('flow');
 });
 it('offers a kind only where a provider has a way for it: Gemini has an API key and its CLI, no subscription login',async()=>{
  const items=await inventory,google=items.find(item=>item.id==='google')!;
  expect(providerAccountOptions(google).filter(optionUsable).map(option=>option.kind)).toEqual(['api_key','cli']);
  expect(offersKind(google,'subscription')).toBe(false);
  for(const item of items.filter(entry=>connectRoute(entry)==='flow'))expect(accountKinds.some(kind=>offersKind(item,kind.id)),item.id).toBe(true);
 });
 it('gives tiles distinct names',async()=>{
  const labels=connectionFamilies(await inventory,[]).map(family=>family.label);
  expect(labels.filter((label,index)=>labels.indexOf(label)!==index)).toEqual([]);
 });
});

describe('provider marks',()=>{
 it('names every mark and falls back to a monogram, never to a made-up logo',()=>{
  const claude=renderToStaticMarkup(createElement(ProviderLogo,{id:'anthropic',label:'Claude (Anthropic)'}));
  expect(claude).toContain('role="img"');expect(claude).toContain('aria-label="Claude (Anthropic) 로고"');expect(claude).toContain('<path');expect(claude).toContain('currentColor');
  const openai=renderToStaticMarkup(createElement(ProviderLogo,{id:'openai',label:'ChatGPT · OpenAI'}));
  expect(openai).toContain('data-logo="monogram"');expect(openai).not.toContain('<path');expect(openai).toContain('>OA<');
  expect([monogram('Groq'),monogram('Together'),monogram('Hugging Face'),monogram('xAI')]).toEqual(['G','T','HF','AI']);
 });
});

describe('quota windows',()=>{
 const later=new Date(now+3*3600_000).toISOString();
 it('reads the Antigravity lines as meters with a reset time, and leaves another line as text',()=>{
  expect(antigravityMeter('Gemini models › Pro (5h): 71% 남음 · 초기화 '+later)).toEqual({name:'Gemini models › Pro (5h)',left:71,resetsAt:Date.parse(later)});
  expect(antigravityMeter('Gemini › Pro (5h): 0% 남음')).toEqual({name:'Gemini › Pro (5h)',left:0});
  expect(antigravityMeter('plan: Google AI Pro')).toBeNull();
  expect(quotaMeters({antigravityUsage:{available:true,lines:['plan: Pro','A (5h): 8.4% 남음'],checkedAt:later}})).toEqual({meters:[{name:'5시간 A',left:8.4}],lines:['plan: Pro']});
  expect(quotaMeters({antigravityUsage:{available:false,lines:[],reason:'x',checkedAt:later}})).toEqual({meters:[],lines:[]});
 });
 it('names the Gemini windows of the CLI as those of the other accounts, and keeps its Claude·GPT group out of the bars and the tightest',()=>{
  const reset=(hours:number)=>new Date(Math.round(now/1000)*1000+hours*3600_000).toISOString();
  const connection={antigravityUsage:{available:true,checkedAt:new Date(now-60_000).toISOString(),lines:['Gemini Models › Weekly Limit Remaining (weekly): 98.2% 남음 · 초기화 '+reset(76),'Gemini Models › Five Hour Limit Remaining (5h): 71% 남음 · 초기화 '+reset(4),'Claude and GPT models › Weekly Limit Remaining (weekly): 1% 남음']}};
  expect(quotaMeters(connection,now)).toEqual({meters:[{name:'5시간',left:71,resetsAt:Date.parse(reset(4))},{name:'7일',left:98.2,resetsAt:Date.parse(reset(76))}],lines:[]});
  expect(tightestQuota([connection],now)).toMatchObject({name:'5시간',left:71});
  expect(quotaLine(connection,now)).toMatch(/^5시간 71% 남음 \(.+ 초기화\) · 7일 98\.2% 남음 \(.+ 초기화\)$/);
 });
 it('draws what is left as a bar with the reset time, and an unknown reset as unknown',()=>{
  const html=renderToStaticMarkup(createElement(QuotaRow,{meter:{name:'5시간',left:37.5,resetsAt:Date.parse(later)},now}));
  expect(html).toContain('37.5% 남음');expect(html).toContain('width:37.5%');expect(html).toContain('aria-valuenow="37.5"');expect(html).toContain('초기화 (3시간 0분 후)');
  expect(renderToStaticMarkup(createElement(QuotaRow,{meter:{name:'7일',left:100},now}))).toContain('초기화 시각 알 수 없음');
 });
 it('picks the tightest window of all accounts, and says nothing when no reading is current',()=>{
  const account=(fiveHour:number,sevenDay:number,resetsAt:number)=>({account:{state:'ok' as const,checkedAt:later,usage:{checkedAt:later,fiveHour:{usedPercent:fiveHour,resetsAt},sevenDay:{usedPercent:sevenDay,resetsAt}}}});
  expect(tightestQuota([account(10,81,now/1000+60),account(100,20,now/1000+60)],now)).toMatchObject({name:'5시간',left:0});
  expect(tightestQuota([account(100,100,now/1000-60)],now)).toBeNull();
  expect(tightestQuota([{}],now)).toBeNull();
 });
});

describe('recorded tokens',()=>{
 const stats=usageStatsFixture(new URLSearchParams('range=7d')),template=stats.accounts[0]!;
 const plain={...template,key:'a',requests:3,input:900,output:100,cacheRead:0,cacheWrite:0,unpriced:0,cost:0.42};
 const read=(rows:object[],series?:object[])=>accountUsage({data:{...stats,accounts:rows as typeof stats.accounts,...series?{accountSeries:series as NonNullable<typeof stats.accountSeries>}:{}}},'a');
 it('keeps "no record", "not reported" and "could not read" apart from 0',()=>{
  expect(usageText(read([]))).toBe('기록 없음');
  expect(usageText(read([{...plain,input:0,output:0}]))).toBe('알 수 없음');
  expect(usageText(accountUsage({error:new Error('x')},'a'))).toBe('알 수 없음');
  expect(usageText(accountUsage({},'a'))).toBe('확인 중');
  expect(usageText(read([plain]))).toBe('1K');
  const cell=renderToStaticMarkup(createElement(UsageCell,{day:read([]),week:read([{...plain,input:0,output:0}]),kind:'api'}));
  expect(cell).toContain('기록 없음');expect(cell).toContain('요청 3건 · 토큰 수 보고 없음');expect(cell).not.toMatch(/>0<|\$0/);
 });
 it('writes money only for a metered key, and never a price nobody knows',()=>{
  expect(costText('api',read([plain]))).toBe('추정 비용 $0.42');
  expect(costText('api',read([{...plain,unpriced:3,cost:0}]))).toBe('추정 비용 알 수 없음 (단가 미확인)');
  expect(costText('api',read([{...plain,unpriced:1}]))).toContain('단가 미확인 1건 제외');
  expect(costText('subscription',read([plain]))).toBe('구독 한도로 사용 · 청구액 아님');
  expect(costText('local',read([plain]))).not.toContain('$');
 });
 it('charts one bar per bucket and leaves the chart out when the server sent no series',()=>{
  const tokens=stats.series.map((_,index)=>index===1?1000:0),usage=read([plain],[{key:'a',tokens}]);
  const html=renderToStaticMarkup(createElement(TokenChart,{usage,title:'최근 7일'}));
  expect(html.match(/<rect/g)).toHaveLength(stats.series.length);expect(html).toContain('role="img"');expect(html).toContain('최근 7일 토큰 1K');
  expect(renderToStaticMarkup(createElement(TokenChart,{usage:read([plain]),title:'최근 7일'}))).toBe('');
 });
});
