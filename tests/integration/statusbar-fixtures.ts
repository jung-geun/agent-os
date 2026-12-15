import {NativeStatusbar,quotaSummary} from '@agent-os/contracts/native-statusbar';
import type {NativeUsages} from '@agent-os/contracts/native-agent';

/** GET /api/native-agent/statusbar for UI tests: two working conversations, three sub-agents, three providers. */
export function statusbarFixture(now=Date.now(),variant:'busy'|'idle'|'tight'='busy'):NativeStatusbar{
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
