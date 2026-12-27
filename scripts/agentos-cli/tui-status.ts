import {DashboardUsagePeriod,type DashboardUsage} from '@agent-os/contracts/native-dashboard';
import {usageLines,type UsageGroup} from './usage.ts';
import {CliUsageRange,type CliUsageStats,type CliModelTiers} from '@agent-os/contracts/cli-models';
import metadata from '../../package.json' with {type:'json'};
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import type {Key} from './tui-input.ts';
import {collectStatus,type StatusSnapshot} from './status.ts';
import {clip} from './text.ts';
import {ui} from './tui-style.ts';

const ranges=CliUsageRange.options,sections=['모델','프로바이더','도구','계정 유형'];
const bar=(n:number)=>{const size=Math.round(n/10);return ui('█'.repeat(size)+'░'.repeat(10-size))+' '+n.toFixed(1)+'%';};
const count=(n:number)=>n.toLocaleString('ko-KR');
const cost=(v:CliUsageStats['totals'])=>[v.cost===null?(v.unpriced||v.unknown?'가격 미상':'API 추정 없음'):'API 추정 '+(v.cost>0&&v.cost<0.000001?'<$0.000001':'$'+v.cost.toLocaleString('en-US',{maximumFractionDigits:6})),...v.unpriced&&v.cost!==null?[`가격 미상 ${v.unpriced}`]:[],...v.included?[`구독 포함 ${v.included}`]:[],...v.unknown?[`결제 유형 미상 ${v.unknown}`]:[]].join(' · ');
const safe=(name:string|null|undefined)=>name&&/^[\p{L}\p{N} ._()+-]{1,80}$/u.test(name)?name:'미상';

type Part<T>={value:T|null;state:'loading'|'ready'|'error';request:number};
const part=<T>():Part<T>=>({value:null,state:'loading',request:0});

export class StatusScreen implements Screen {
 readonly id='status' as const;
 private range=1;
 private dashboard=false;
 private dashboardRange=0;
 private readonly dashboardUsage=part<DashboardUsage>();
 private section=0;
 private offset=0;
 private page=5;
 private limit=0;
 private readonly system=part<StatusSnapshot>();
 private readonly quotas=part<CliModelTiers>();
 private readonly usage=part<CliUsageStats>();
 constructor(private readonly ctx:AppContext,private readonly collect=collectStatus){}
 enter(){this.refresh();}
 private request<T>(part:Part<T>,fetch:()=>Promise<T>,clear=false){
  const id=++part.request;part.state='loading';if(clear)part.value=null;
  void fetch().then(value=>{if(id===part.request){part.value=value;part.state='ready';}},()=>{if(id===part.request)part.state='error';}).finally(()=>this.ctx.invalidate());
 }
 private stats(clear=false){const range=ranges[this.range]!;this.request(this.usage,async()=> (await this.ctx.client()).usageStats(range),clear);}
 private readDashboard(clear=false){
  this.request(this.dashboardUsage,async()=> (await this.ctx.client()).dashboardUsage(DashboardUsagePeriod.options[this.dashboardRange]!),clear);
 }
 private refresh(){
  const client=this.ctx.client();
  this.request(this.system,async()=>this.collect(this.ctx.home,this.ctx.root,await client.catch(()=>undefined),{summary:true}));
  this.request(this.quotas,async()=> (await client).modelTiers());
  if(this.dashboard)this.readDashboard();else this.stats();
 }
 key(key:Key):boolean{
  if(key.name==='escape'){this.ctx.go('chat');return true;}
  if(key.name==='char'&&key.text==='u'){
   this.dashboard=!this.dashboard;this.offset=0;this.section=0;
   if(this.dashboard)this.readDashboard();else this.stats();return true;
  }
  if(this.dashboard&&(key.name==='left'||key.name==='right'||key.name==='char'&&/^[1-3]$/.test(key.text??''))){
   const next=key.name==='char'?Number(key.text)-1:(this.dashboardRange+(key.name==='left'?2:1))%3;
   if(next!==this.dashboardRange){this.dashboardRange=next;this.offset=0;this.readDashboard(true);}return true;
  }
  let next=this.range;
  if(key.name==='left'||key.name==='right')next=(this.range+(key.name==='left'?-1:1)+ranges.length)%ranges.length;
  else if(key.name==='char'&&/^[1-5]$/.test(key.text??''))next=Number(key.text)-1;
  else if(key.name==='tab'||key.name==='backtab'){this.section=(this.section+(key.name==='tab'?1:-1)+(this.dashboard?3:sections.length))%(this.dashboard?3:sections.length);this.offset=0;return true;}
  else if(key.name==='up'||key.name==='down'||key.name==='pageup'||key.name==='pagedown'){this.offset=Math.max(0,Math.min(this.limit,this.offset+({up:-1,down:1,pageup:-this.page,pagedown:this.page}[key.name])));return true;}
  else if(key.name==='char'&&key.text==='r'){this.refresh();return true;}
  else return false;
  if(next!==this.range){this.range=next;this.offset=0;this.stats(true);}
  return true;
 }
 render(width:number,height:number):Rendered{
  if(this.dashboard){
   const header=[this.ctx.paint('bold','대시보드 사용량'),clip(ui(['24시간','7일','30일'].map((name,i)=>i===this.dashboardRange?'['+name+']':name).join(' · ')+' | '+sections[this.section]),width)];
   const group:UsageGroup=(['models','providers','tools'] as const)[this.section]??'models';
   const body=this.dashboardUsage.value?usageLines(this.dashboardUsage.value,group):[this.dashboardUsage.state==='loading'?'사용량 읽는 중…':'사용량 읽기 실패'];
   this.page=Math.max(1,height-header.length);this.limit=Math.max(0,body.length-this.page);this.offset=Math.min(this.offset,this.limit);
   return {lines:[...header,...body.slice(this.offset,this.offset+this.page).map(line=>clip(ui(line),width))].slice(0,height)};
  }
  const header=[this.ctx.paint('bold','상태'),clip(ui(ranges.map((r,i)=>i===this.range?'['+r+']':r).join(' · ')+'  |  '+sections[this.section]),width)];
  const body:string[]=[],status=this.system.value,overview=status?.overview;
  const loading=(name:string,p:Part<unknown>)=>{if(p.state!=='ready')body.push(name+': '+(p.state==='loading'?'읽는 중…':'읽기 실패')+(p.value?' (이전 값 표시)':''));};
  loading('시스템',this.system);
  if(status){
   body.push('Control '+(status.health.ok?'정상':'응답 없음')+' · 버전 '+safe(overview?.upgrade.package?.current??overview?.upgrade.releases?.installedVersion??metadata.version));
   body.push('서비스: '+status.services.map(s=>s.name+' '+(s.running?'실행':status.paused?'중지':'꺼짐')).join(' · '));
   body.push('채널: 콘솔 · Discord '+(overview?.discord?safe(overview.discord.state):overview?'없음':'미상'));
   body.push('업데이트: '+(!overview?'미상':overview.upgrade.busy?'진행 중':safe(overview.upgrade.package?.last?.outcome??overview.upgrade.releases?.lastResult??'기록 없음'))+(overview?.upgrade.releases?.latestTag?' · 최신 '+safe(overview.upgrade.releases.latestTag):''));
  }
  loading('프로바이더 한도',this.quotas);
  if(this.quotas.value){
   const providers=this.quotas.value.providers;
   body.push('프로바이더 한도');
   if(!providers.length)body.push('  연결 없음');
   for(const p of providers){
    if(!p.quota?.length&&!p.quotaNotes?.length)body.push('  '+p.name+' · 한도 기록 없음');
    for(const q of p.quota??[])body.push(`  ${p.name} #${q.account} · ${q.window} ${bar(q.remaining)} 남음${q.reset?' · '+q.reset:''}`);
    for(const note of p.quotaNotes??[])body.push(`  ${p.name} #${note.account} · ${note.text}`);
   }
  }
  body.push('');loading('사용량',this.usage);
  const stats=this.usage.value;
  if(stats){
   body.push(`합계 ${count(stats.totals.requests)} 요청 · ${count(stats.totals.tokens)} 토큰`);body.push(cost(stats.totals));
   if(this.section===2){
    if(stats.toolsProblem)body.push(stats.toolsProblem);
    if(stats.toolsTruncated)body.push('최근 기록만 포함 (저널 읽기 한도)');
    if(!stats.tools.length&&!stats.toolsProblem)body.push('도구 호출 기록 없음');
    for(const row of stats.tools){body.push(row.name+' · '+bar(row.share));body.push(`  ${count(row.calls)}회 · 실패 ${count(row.failed)} · 합계 ${count(Math.round(row.totalMs))} ms · 평균 ${row.averageMs===null?'미상':count(Math.round(row.averageMs))+' ms'}`);}
   }else{
    const rows=this.section===0?stats.models:this.section===1?stats.providers:stats.accountKinds;
    if(!rows.length)body.push('사용량 기록 없음');
    for(const row of rows){body.push(row.name+' · '+bar(row.share));body.push(`  ${count(row.requests)} 요청 · ${count(row.tokens)} 토큰 · 실패 ${count(row.failed)}`);body.push('  '+cost(row));}
   }
  }
  this.page=Math.max(1,height-header.length);this.limit=Math.max(0,body.length-this.page);this.offset=Math.min(this.offset,this.limit);
  return {lines:[...header,...body.slice(this.offset,this.offset+this.page).map(line=>clip(ui(line),width))].slice(0,height)};
 }
 hints(){return ui((this.dashboard?'←→/1-3':'←→/1-5')+' 기간 · Tab 섹션 · ↑↓/PgUp/PgDn 스크롤 · u 대시보드/기존 사용량 · r 갱신 · Esc');}
}
