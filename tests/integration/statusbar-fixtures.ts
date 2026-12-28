import {NativeStatusbar,quotaSummary} from '@agent-os/contracts/native-statusbar';
import type {NativeUsageProvider,NativeUsages} from '@agent-os/contracts/native-agent';
import {antigravityOtherKey,antigravitySharedWindows,antigravityWindows} from '@agent-os/contracts/antigravity-gemini';

/**
 * GET /api/native-agent/statusbar for UI tests: two working conversations, three sub-agents, three providers. `gemini`: the Gemini group
 * holds an API key and the Antigravity CLI with the four windows it reports (two of a group AgentOS never uses); `gemini-stale`: the CLI's
 * reading is three hours old; `gemini-failed`: it could not be read.
 */
export type StatusbarVariant='busy'|'idle'|'tight'|'gemini'|'gemini-stale'|'gemini-failed';
export function statusbarFixture(now=Date.now(),variant:StatusbarVariant='busy'):NativeStatusbar{
 const iso=(minutesAgo:number)=>new Date(now-minutesAgo*60_000).toISOString();
 const resets=(minutes:number)=>Math.round((now+minutes*60_000)/1000);
 const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
 const usages:NativeUsages={checkedAt:iso(3),providers:[
  {key:'anthropic',name:'Claude',state:variant==='tight'?'exhausted':'warn',accounts:[
   {connectionId:id(700),label:'owner@example.invalid',plan:'Max 20x',state:'warn',checkedAt:iso(3),preferred:false,cooling:false,windows:[
    {key:'five_hour',label:'5h',usedPercent:variant==='tight'?99:82,resetsAt:resets(130)},{key:'seven_day',label:'7d',usedPercent:58,resetsAt:resets(60*36)},{key:'seven_day_opus',label:'7d Opus',usedPercent:12,resetsAt:resets(60*36)}]},
   {connectionId:id(703),label:'team@example.invalid',plan:'Max 5x',state:'ok',checkedAt:iso(4),preferred:true,cooling:false,windows:[
    {key:'five_hour',label:'5h',usedPercent:31,resetsAt:resets(200)},{key:'seven_day',label:'7d',usedPercent:44,resetsAt:resets(60*80)}]},
  ]},
  {key:'openai-codex',name:'ChatGPT · Codex',state:'ok',accounts:[
   {connectionId:id(701),label:'ChatGPT Pro',plan:'Pro',state:'ok',checkedAt:iso(6),preferred:true,cooling:false,windows:[
    {key:'primary',label:'5h',usedPercent:9,resetsAt:resets(250)},{key:'secondary',label:'7d',usedPercent:23,resetsAt:resets(60*100)}]},
  ]},
  {key:'google-gemini-cli',name:'Gemini',state:'unknown',accounts:[
   {connectionId:id(704),label:'Gemini CLI (Google 계정)',plan:null,state:'unknown',checkedAt:null,preferred:true,cooling:false,windows:[]},
  ]},
 ]};
 if(variant.startsWith('gemini')){
  const {gemini,sharedQuota}=geminiGroup(id,iso(variant==='gemini-stale'?185:4),now,variant==='gemini-failed');
  usages.providers[2]=gemini;
  if(sharedQuota){usages.providers[0]!.sharedQuota=sharedQuota;usages.providers.push({key:'openai',name:'OpenAI',state:'unknown',accounts:[],sharedQuota});}
 }
 const idle=variant==='idle';
 const hourly=Array.from({length:24},(_,index)=>{
  const start=new Date(now-(23-index)*3_600_000);start.setMinutes(0,0,0);
  return {start:start.toISOString(),tokens:idle&&index>20?0:Math.round(40_000+Math.abs(Math.sin(index/2.4))*900_000+(index>18?1_200_000:0))};
 });
 const totals=(scale:number,requests:number)=>({requests,input:Math.round(scale*0.08),output:Math.round(scale*0.04),cacheRead:Math.round(scale*0.82),cacheWrite:Math.round(scale*0.06),cost:Math.round(scale/1e6*1.9*100)/100});
 return NativeStatusbar.parse({
  generatedAt:new Date(now).toISOString(),
  sessions:idle?{count:0,items:[]}:{count:2,items:[
   {sessionId:id(800),runId:id(820),title:'2026.12 릴리스 준비와 마이그레이션 롤백 경로 검토',channel:'web',model:'claude-opus-4-1-20250805',state:'running',startedAt:iso(47),createdAt:iso(47),waiting:1},
   {sessionId:id(801),runId:id(821),title:'#release-planning 채널에서 받은 배포 일정 질문에 답하기',channel:'discord',model:'gpt-5.1-codex',state:'running',startedAt:iso(6),createdAt:iso(6),waiting:0},
  ]},
  subagents:idle?{count:0,items:[]}:{count:3,items:[
   {sessionId:id(803),runId:id(823),parentSessionId:id(800),title:'통합 테스트 로그를 읽고 느린 테스트 5개 찾기',role:'task',tier:'standard',model:'claude-sonnet-4-5-20250929',state:'running',startedAt:iso(21),createdAt:iso(22)},
   {sessionId:id(804),runId:id(824),parentSessionId:id(800),title:'apps/web 상단바에 에이전트 타일 추가',role:'coding',tier:'heavy',model:'claude-opus-4-1-20250805',state:'running',startedAt:iso(12),createdAt:iso(12)},
   {sessionId:id(805),runId:id(825),parentSessionId:id(800),title:'마이그레이션 롤백 경로 조사',role:'task',tier:null,model:null,state:'queued',startedAt:null,createdAt:iso(1)},
  ]},
  activity:{since:iso(60*9),runs:idle?4:17,activeMs:idle?52*60_000:(3*60+12)*60_000},
  quota:quotaSummary(usages,now,{readAt:iso(1)}),
  tokens:{hour:totals(idle?0:2_380_000,idle?0:41),day:totals(18_400_000,312),week:totals(96_200_000,1874),hourly,unpriced:2,error:null},
 });
}
function geminiGroup(id:(n:number)=>string,checkedAt:string,now:number,failed:boolean):{gemini:NativeUsageProvider;sharedQuota:NativeUsageProvider['sharedQuota']}{
 const reset=(hours:number)=>new Date(now+hours*3_600_000).toISOString();
 const usage={available:true,checkedAt,lines:[
  'Gemini Models › Weekly Limit Remaining (weekly): 98.2% 남음 · 초기화 '+reset(76),'Gemini Models › Five Hour Limit Remaining (5h): 99.9% 남음 · 초기화 '+reset(4.5),
  'Claude and GPT models › Weekly Limit Remaining (weekly): 100% 남음','Claude and GPT models › Five Hour Limit Remaining (5h): 100% 남음']};
 const windows=failed?[]:antigravityWindows(usage).filter(window=>!window.key.startsWith(antigravityOtherKey));
 const sharedQuota=failed?undefined:{source:'antigravity' as const,checkedAt,windows:antigravitySharedWindows(usage)};
 return {sharedQuota,gemini:{key:'google',name:'Gemini · 계정 2개',state:failed?'unknown':'ok',accounts:[
  {connectionId:id(705),label:'Gemini API 키',plan:null,state:'unknown',checkedAt:null,preferred:false,cooling:false,windows:[],connectionKind:'api'},
  {connectionId:id(706),label:'Gemini (Antigravity CLI)',plan:'Antigravity 구독 (CLI)',state:failed?'unknown':'ok',checkedAt,preferred:false,cooling:false,windows,connectionKind:'subscription',
   stored:{problem:failed?'로그인 필요 — 터미널에서 agy login':null}},
 ]}};
}
