import {QuotaControlOverview,firstDurationOf,firstStateText,openCaution,openOutcomeLabels,openStateText,openSupportLabels,quotaTime,type QuotaControlAccount} from '@agent-os/contracts/quota-control';
import type {CliIo} from '../agentos.ts';
import {commandArgs} from './argv.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos quota` (docs/quota-control.md): 먼저 쓰기 and 5시간 창 미리 열기 from the terminal, the same service the web screens use
 * (apps/control/src/quota-control-routes.ts). An account is named by its connection id or by a part of its label or email.
 */
export const quotaUsage=`사용법: agentos quota [--json]                                  계정별 한도 창과 두 기능의 상태
  agentos quota first 계정 [5h|7d|on|"2026-12-31 18:00"]   그 계정을 먼저 씀: 이번 5시간 창까지 | 이번 주간까지 | 끌 때까지(기본) | 시각까지
  agentos quota first 계정 off                             먼저 쓰기 끄기
  agentos quota open 계정 on [--yes] | off                 5시간 창 미리 열기 (기본 꺼짐 · 구독 계정만)
  agentos quota hours 08:00-23:00 | off                    미리 열 시간대 (off: 하루 종일)
  agentos quota log [--json]                               미리 열기 최근 기록`;

export type QuotaCall=(method:'GET'|'POST',path:string,body?:unknown)=>Promise<QuotaControlOverview>;
const windowText=(name:string,window:QuotaControlAccount['fiveHour'])=>name+' '+(window?Math.round(window.usedPercent)+'% 사용'+(window.resetsAt?' · '+quotaTime(window.resetsAt)+' 초기화':''):'기록 없음');
export function quotaLines(view:QuotaControlOverview):string[]{
 if(!view.accounts.length&&!view.first.length)return ['로그인된 구독 계정이 없습니다.'];
 const lines:string[]=[];
 for(const family of [...new Set([...view.accounts.map(item=>item.family),...view.first.map(item=>item.family)])]){
  const accounts=view.accounts.filter(item=>item.family===family),first=view.first.find(item=>item.family===family);
  lines.push(accounts[0]?.provider??family);
  if(first)lines.push('  ⭐ '+first.label+' — '+firstStateText(first));
  for(const account of accounts){
   lines.push('  '+account.label+'  ('+account.connectionId.slice(0,8)+')  '+windowText('5시간',account.fiveHour)+' | '+windowText('주간',account.sevenDay));
   lines.push('    미리 열기: '+openStateText(account.open)+(account.open.support==='observed'?' ['+openSupportLabels.observed+']':''));
  }
 }
 lines.push('미리 여는 시간대: '+(view.activeHours?view.activeHours.from+'~'+view.activeHours.to:'하루 종일')+(view.timeZone?' ('+view.timeZone+')':''));
 return lines;
}
export function quotaLogLines(view:QuotaControlOverview):string[]{
 return view.history.length?view.history.map(item=>[quotaTime(item.at),item.label,openOutcomeLabels[item.outcome]??item.outcome,item.model??'',item.input+item.output?'토큰 '+item.input+'+'+item.output:'',item.resetsAt?quotaTime(item.resetsAt)+' 초기화':'',item.detail??''].filter(Boolean).join(' · ')):['미리 열기 기록이 없습니다.'];
}
function accountOf(view:QuotaControlOverview,text:string):QuotaControlAccount{
 const word=text.trim().toLowerCase(),exact=view.accounts.filter(item=>item.connectionId.toLowerCase()===word);
 const found=exact.length?exact:word?view.accounts.filter(item=>item.label.toLowerCase().includes(word)||word.length>=8&&item.connectionId.toLowerCase().startsWith(word)):[];
 if(found.length!==1)throw new Error('"'+text+'"에 맞는 구독 계정이 '+(found.length?'여러 개입니다. 연결 id로 지정하세요.':'없습니다. agentos quota 로 확인하세요.'));
 return found[0]!;
}

/** Runs `agentos quota …` over `call`; the TUI's `/quota` uses it with its own output. */
export async function runQuota(argv:readonly string[],call:QuotaCall,io:Pick<CliIo,'out'|'err'|'ask'>):Promise<number>{
 const {args,flag}=commandArgs(argv),json=flag('--json'),yes=flag('--yes')||flag('--confirm');
 const [area='status',...rest]=args,print=(view:QuotaControlOverview,lines=quotaLines(view))=>{io.out(json?JSON.stringify(view,null,2):lines.join('\n'));return 0;};
 const wrong=()=>{io.err(quotaUsage);return 2;};
 if(area==='help'||area==='--help'||area==='-h'){io.out(quotaUsage);return 0;}
 const current=await call('GET','');
 if((area==='status'||area==='list')&&!rest.length)return print(current);
 if(area==='log'&&!rest.length)return print(current,quotaLogLines(current));
 if(area==='first'&&rest[0]){
  const [name,...words]=rest,when=words.join(' ').trim()||'on';
  if(when==='off'){
   // The chosen account may be signed out or gone, and so be in no list but this one.
   const word=name!.toLowerCase(),chosen=current.first.find(item=>item.family.toLowerCase()===word||item.connectionId.toLowerCase().startsWith(word)||item.label.toLowerCase().includes(word));
   if(!chosen)throw new Error('"'+name+'"에 켜진 먼저 쓰기가 없습니다.');
   return print(await call('POST','/first/clear',{family:chosen.family}));
  }
  const duration=firstDurationOf(when);
  if(!duration)return wrong();
  return print(await call('POST','/first',{connectionId:accountOf(current,name!).connectionId,...duration}));
 }
 if(area==='open'&&rest.length===2&&(rest[1]==='on'||rest[1]==='off')){
  const account=accountOf(current,rest[0]!),path='/open/'+encodeURIComponent(account.connectionId);
  if(rest[1]==='off')return print(await call('POST',path,{enabled:false}));
  if(account.open.support==='unsupported')throw new Error(account.open.note);
  if(!yes){
   io.out(account.open.note+'\n'+openCaution);
   if(!io.ask){io.err('확인이 필요합니다: 위 내용에 동의하면 --yes 를 붙여 다시 실행하세요.');return 1;}
   if(!/^(y|yes|예|네|ㅇ)$/i.test((await io.ask(account.label+'에서 켤까요? (y/N) ')).trim())){io.out('켜지 않았습니다.');return 1;}
  }
  return print(await call('POST',path,{enabled:true,confirm:true}));
 }
 if(area==='hours'&&rest.length===1){
  const hours=/^(\d{2}:\d{2})[-~](\d{2}:\d{2})$/.exec(rest[0]!);
  if(!hours&&rest[0]!=='off')return wrong();
  return print(await call('POST','/active-hours',{hours:hours?{from:hours[1],to:hours[2]}:null}));
 }
 return wrong();
}
export const quotaCall=(client:Pick<ControlClient,'call'>):QuotaCall=>(method,path,body)=>client.call(method,'/api/cli/quota-control'+path,QuotaControlOverview,body);
export async function quotaCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const args=argv.filter(arg=>!arg.startsWith('--home='));
 if(['help','--help','-h'].includes(args[0]??'')){io.out(quotaUsage);return 0;}
 const {client}=await ControlClient.forHome(home);
 return runQuota(args,quotaCall(client),io);
}
