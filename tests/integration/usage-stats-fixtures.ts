// Realistic answers of GET /api/native-agent/stats for the 사용량 통계 window (ui-window-audit and usage-stats-ui tests): several
// models, providers and accounts (with long names), every source, failed requests and runs, and runs from before records were kept.
// The 1h range answers an empty install, so the empty states are audited too.
import {NativeStats,nativeUsageSourceLabels,type NativeStatsRange,type NativeUsageGroup,type NativeUsageSource,type NativeUsageTotals} from '@agent-os/contracts/native-stats';

const now=Date.parse('2026-12-09T09:30:00.000Z');
const minute=60_000,hour=60*minute,day=24*hour;
const spans:Record<Exclude<NativeStatsRange,'all'>,number>={'1h':hour,'24h':day,'2d':2*day,'3d':3*day,'7d':7*day,'30d':30*day,'90d':90*day};
const uuid=(n:number)=>`${(0x1a2b3c4d+n).toString(16).padStart(8,'0')}-0f3b-4f43-8f1d-${n.toString(16).padStart(12,'0')}`;

const totals=(scale:number,mix:{failed?:number;latency?:number|null;ttft?:number|null;tps?:number|null;unpriced?:number}={}):NativeUsageTotals=>({
 requests:Math.round(120*scale),failed:mix.failed??Math.round(3*scale),input:Math.round(184_000*scale),output:Math.round(96_400*scale),cacheRead:Math.round(8_420_000*scale),cacheWrite:Math.round(612_000*scale),
 cost:Math.round(14.82*scale*100)/100,cacheSaved:Math.round(22.73*scale*100)/100,unpriced:mix.unpriced??0,
 avgLatencyMs:mix.latency===undefined?18_400:mix.latency,avgTtftMs:mix.ttft===undefined?2_100:mix.ttft,tokensPerSecond:mix.tps===undefined?71.4:mix.tps,
});
const group=(key:string,label:string,detail:string|null,scale:number,extra:Partial<NativeUsageGroup>={}):NativeUsageGroup=>({key,label,detail,...totals(scale),...extra});

function stats(range:NativeStatsRange):NativeStats{
 const empty=range==='1h',days=range==='all'?30:spans[range]/day,from=now-(range==='all'?30*day:spans[range]);
 const bucket=range==='1h'?'5m' as const:days<=3?'hour' as const:'day' as const,size=bucket==='5m'?5*minute:bucket==='hour'?hour:day;
 const start=Math.floor(from/size)*size,series=[];
 for(let at=start,index=0;at<=now;at+=size,index++){
  // A working day: busy afternoons, quiet nights, one burst of failures.
  const wave=empty?0:Math.max(0,Math.round(6+5*Math.sin(index/3)+(index%7===3?9:0)));
  series.push({start:new Date(at).toISOString(),requests:wave,failed:empty?0:index%11===5?2:0,input:wave*1530,output:wave*803,cacheRead:wave*70_100,cacheWrite:wave*5_100,cost:Math.round(wave*0.1235*10000)/10000});
 }
 const scale=empty?0:Math.max(1,days);
 const sources:NativeUsageSource[]=['main','coding','task','compaction','title','side'];
 const models=empty?[]:[
  group('anthropic/claude-opus-4-5-20251101','claude-opus-4-5-20251101','Anthropic',scale*0.45),
  group('anthropic/claude-sonnet-4-5-20250929','claude-sonnet-4-5-20250929','Anthropic',scale*0.3),
  group('openai-codex/gpt-5.1-codex-max','gpt-5.1-codex-max','OpenAI (ChatGPT)',scale*0.18,{failed:4}),
  group('anthropic/claude-haiku-4-5','claude-haiku-4-5','Anthropic',scale*0.05),
  group('openrouter/qwen/qwen3-coder-480b-a35b-instruct','qwen/qwen3-coder-480b-a35b-instruct','OpenRouter',scale*0.02,{cost:0,unpriced:6,avgTtftMs:null,tokensPerSecond:null}),
 ];
 const providers=empty?[]:[group('anthropic','Anthropic','2개 계정',scale*0.8),group('openai-codex','OpenAI (ChatGPT)','1개 계정',scale*0.18,{failed:4}),group('openrouter','OpenRouter','1개 계정',scale*0.02,{cost:0,unpriced:6})];
 const accounts=empty?[]:[
  group(uuid(1),'Claude Max 20x · owner.long.email.address@example.invalid','Anthropic',scale*0.6,{subscription:true}),
  group(uuid(2),'Anthropic API (팀 결제 카드)','Anthropic',scale*0.2,{subscription:false}),
  group(uuid(3),'ChatGPT Pro · owner@example.invalid','OpenAI (ChatGPT)',scale*0.18,{subscription:true,failed:4}),
  group(uuid(4),'삭제된 연결 (5d1f6a5e)','OpenRouter',scale*0.02,{cost:0,unpriced:6}),
 ];
 const latest=empty?[]:Array.from({length:24},(_,index)=>{
  const source=sources[index%sources.length]!,model=models[index%models.length]!,status=index===4?'error' as const:index===9?'aborted' as const:'ok' as const;
  return {at:new Date(now-index*7*minute-40_000).toISOString(),sessionId:uuid(100+index),runId:uuid(200+index),source,model:model.label,provider:model.detail!,account:accounts[index%accounts.length]!.label,
   input:1200+index*37,output:index===4?0:640+index*91,cacheRead:index%5===0?0:68_000+index*1500,cacheWrite:index%3===0?4_800:0,cost:model.cost===0?0:Math.round((0.02+index*0.013)*10000)/10000,costSource:model.cost===0?'none' as const:'catalog' as const,
   durationMs:index%8===7?null:4_000+index*900,ttftMs:index%4===3?null:900+index*40,status,stopReason:status==='ok'?(index%2?'toolUse':'stop'):status};
 });
 const errors=empty?[]:[
  {at:new Date(now-28*minute).toISOString(),kind:'request' as const,sessionId:uuid(104),runId:uuid(204),source:'coding' as const,model:'gpt-5.1-codex-max',account:'ChatGPT Pro · owner@example.invalid',code:null,message:'429 Too Many Requests: You have hit your ChatGPT usage limit (pro plan). Try again in 3 hours 12 minutes.'},
  {at:new Date(now-2*hour).toISOString(),kind:'run' as const,sessionId:uuid(105),runId:uuid(205),source:'main' as const,model:'claude-opus-4-5-20251101',account:null,code:'budget_exceeded',message:'이 실행의 모델 토큰 한도를 모두 썼습니다.'},
  {at:new Date(now-5*hour).toISOString(),kind:'run' as const,sessionId:uuid(106),runId:uuid(206),source:'task' as const,model:'claude-sonnet-4-5-20250929',account:null,code:'operation_uncertain',message:'모델 요청 결과를 확인하지 못했습니다. 요청은 자동으로 다시 보내지 않았습니다.'},
 ];
 return NativeStats.parse({
  range,from:new Date(from).toISOString(),to:new Date(now).toISOString(),bucket,generatedAt:new Date(now).toISOString(),retentionDays:30,since:empty?null:new Date(now-12*day).toISOString(),
  totals:empty?{...totals(0),avgLatencyMs:null,avgTtftMs:null,tokensPerSecond:null}:{...totals(scale),unpriced:6},series,
  models,providers,accounts,
  sources:empty?[]:sources.map((source,index)=>group(source,nativeUsageSourceLabels[source],null,scale*[0.55,0.25,0.12,0.04,0.025,0.015][index]!)),
  latest,errors,failedRuns:empty?0:2,unrecorded:range==='30d'||range==='90d'||range==='all'?{runs:41,tokens:18_250_000}:{runs:0,tokens:0},
  compaction:empty?{count:0,failed:0,tokens:0,cost:0}:{count:Math.max(1,Math.round(scale*3)),failed:1,tokens:Math.round(scale*9000),cost:Math.round(scale*4)/100},
 });
}
export function usageStatsFixture(query:URLSearchParams):NativeStats{
 const range=query.get('range') as NativeStatsRange|null;
 return stats(range&&range in spans||range==='all'?range!:'24h');
}
