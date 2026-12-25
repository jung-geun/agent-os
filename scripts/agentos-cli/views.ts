import type {CliSettingEntry,CliSettings} from '@agent-os/contracts/local-cli';
import type {CheckState,DoctorCheck,DoctorReport} from './doctor.ts';
import type {AutoFixOutcome} from './doctor-fix.ts';
import type {StatusSnapshot} from './status.ts';
import {generationText} from './zero-downtime.ts';
import {secretNote} from '../../apps/control/src/settings-secret-notes.ts';
import {clip,painter,wrap,type Paint,type Tone} from './text.ts';

/*
 * Text views shared by the plain (non-TTY) output and the TUI screens: doctor report, status/home, settings. Pure functions of their
 * data, returning display lines already wrapped to `width`; every state carries a symbol and a word, colour is only an accent.
 */

export interface ViewOptions {width:number;paint?:Paint|undefined}
export const stateIcon:Record<CheckState,string>={ok:'✅',warn:'⚠️',error:'❌',info:'ℹ️'};
export const stateTone:Record<CheckState,Tone>={ok:'ok',warn:'warn',error:'error',info:'muted'};
const stateWord:Record<CheckState,string>={ok:'정상',warn:'주의',error:'문제',info:'참고'};

function writer(options:ViewOptions){
 const paint=options.paint??painter(false),width=Math.max(30,options.width),lines:string[]=[];
 const push=(text:string,tone?:Tone,indent=''):void=>{for(const line of wrap(text,width-indent.length))lines.push(tone?paint(tone,indent+line):indent+line);};
 return {paint,width,lines,push};
}

/** How one fix is described next to its check. */
export function fixHint(check:DoctorCheck):string|null{
 const fix=check.fix;
 if(!fix)return null;
 return '→ 고치기: '+fix.label+(fix.kind==='open-log'?'':fix.safe?' (안전, --fix로 자동 적용)':fix.confirmWord?' (확인 단어 "'+fix.confirmWord+'" 입력 필요)':' (확인 후 실행)');
}
export function doctorSummaryLine(report:Pick<DoctorReport,'summary'>):string{
 const {ok,warn,error,info}=report.summary;
 return '✅ 정상 '+ok+' · ⚠️ 주의 '+warn+' · ❌ 문제 '+error+' · ℹ️ 참고 '+info;
}
/** The doctor report as text, grouped, each check with its state, detail and the fix it offers. */
export function renderDoctor(report:DoctorReport,options:ViewOptions&{selected?:number|undefined;explain?:boolean|undefined}):string[]{
 const {lines,push,paint}=writer(options);
 push('AgentOS 점검 — '+report.home,'bold');
 push(doctorSummaryLine(report));
 let group='';
 report.checks.forEach((check,index)=>{
  if(check.group!==group){group=check.group;lines.push('');push('['+group+']','bold');}
  const head=stateIcon[check.state]+' '+check.title+' ('+stateWord[check.state]+'): '+check.detail;
  const selected=options.selected===index;
  if(selected)wrap(head,Math.max(30,options.width)-2).forEach((line,row)=>lines.push(paint('inverse',(row===0?'▶ ':'  ')+line)));
  else push(head,check.state==='ok'||check.state==='info'?undefined:stateTone[check.state],'  ');
  const hint=fixHint(check);
  if(hint)push(hint,'accent','    ');
  if(selected&&options.explain&&check.fix)push(check.fix.explain,'muted','    ');
 });
 return lines;
}
/** `agentos doctor --fix` result. */
export function renderAutoFix(outcome:AutoFixOutcome,options:ViewOptions):string[]{
 const {lines,push}=writer(options);
 if(!outcome.results.length&&!outcome.refused.length)push('자동으로 고칠 안전한 문제가 없었습니다.');
 for(const result of outcome.results)push((result.applied?'🔧 ':'· ')+result.message,result.applied?'ok':undefined);
 for(const item of outcome.refused)push('⛔ '+item.kind+(item.target?' '+item.target:'')+': '+item.message,'warn');
 if(outcome.remaining.length){
  lines.push('');push('확인이 필요해 자동으로 하지 않은 고치기 (agentos doctor를 터미널에서 실행해 하나씩 확인하세요):','bold');
  for(const item of outcome.remaining)push('- '+item.check+': '+item.fix.label+(item.fix.confirmWord?' (확인 단어 "'+item.fix.confirmWord+'")':'')+' — '+item.fix.explain,undefined,'  ');
 }
 lines.push('');push('다시 점검: '+doctorSummaryLine(outcome.after));
 return lines;
}

const serviceLabel:Record<string,string>={supervisor:'감독 프로세스',control:'Control','host-bridge':'host-bridge',gateway:'gateway'};
const discordWord:Record<string,string>={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'};
/** Services, agent, Discord, models and upgrades: `agentos status` and the TUI home screen. */
export function renderStatus(status:StatusSnapshot,options:ViewOptions):string[]{
 const {lines,push}=writer(options);
 push('서비스','bold');
 for(const service of status.services){
  push((service.running?'✅ ':status.paused?'⏸ ':'❌ ')+serviceLabel[service.name]+': '+(service.running?'실행 중 (pid '+service.pid+(service.implementation?', '+(service.implementation==='rust'?'Rust':'TypeScript'):'')+')':status.paused?'중지됨 (down)':'꺼짐')+(service.note?' — '+service.note:''),service.running?undefined:'warn','  ');
 }
 push((status.health.ok?'✅ ':'❌ ')+'Control 응답: '+(status.health.ok?'정상':status.health.detail)+' (127.0.0.1:'+status.port+')',status.health.ok?undefined:'error','  ');
 // A zero-downtime update in progress: the active generation takes new work, a draining one finishes its runs.
 if(status.generations?.length){push('Control 세대 (무중단 업데이트)','bold');for(const line of generationText(status.generations))push(line,line.includes('⚠️')?'warn':line.startsWith('⏳')?'accent':undefined,'  ');}
 lines.push('');
 const overview=status.overview;
 if(!overview){push('에이전트·Discord·모델 정보를 가져오지 못했습니다: '+(status.overviewProblem??'알 수 없음'),'muted');return lines;}
 push('에이전트','bold');
 push((overview.agent.enabled?'✅ 켜짐':'⏸ 꺼짐')+' · 모델 '+(overview.agent.model??'(선택 안 됨)')+(overview.agent.blocker?' — ❌ '+overview.agent.blocker:''),overview.agent.blocker?'error':undefined,'  ');
 push('기억 저장소: '+overview.agent.memory.state+(overview.agent.memory.detail?' — '+overview.agent.memory.detail:''),'muted','  ');
 const discord=overview.discord;
 push('Discord: '+(!discord?'없음':(discord.enabled?'켜짐':'꺼짐')+' · 토큰 '+(discord.tokenSet?'설정됨':'없음')+' · '+(discordWord[discord.state]??discord.state)+(discord.botName?' ('+discord.botName+')':'')+(discord.error?' — '+discord.error:'')),discord?.state==='error'?'error':undefined,'  ');
 const ready=overview.models.filter(item=>item.status==='configured').length;
 push('모델 연결: '+(overview.models.length?ready+'/'+overview.models.length+' 로그인됨 ('+overview.models.map(item=>item.label).join(', ')+')':'없음'),overview.models.length&&ready?undefined:'warn','  ');
 lines.push('');
 push('업그레이드','bold');
 const releases=overview.upgrade.releases;
 if(releases)push('설치 버전 '+(releases.installedVersion??'?')+' · 최신 '+(releases.latestTag??'?')+' · 자동 '+(releases.auto?'켜짐':'꺼짐'),undefined,'  ');
 const pkg=overview.upgrade.package;
 if(pkg){
  // A release-bundle install updates with `agentos update`; the source-upgrade proposals of an earlier source install are history.
  const result=pkg.last;
  const word:Record<string,string>={succeeded:'성공',rolled_back:'되돌림',failed:'실패',up_to_date:'최신',checked:'확인'};
  push(result?'마지막 업데이트: '+result.at.slice(0,16).replace('T',' ')+' '+(result.from??'?')+' → '+(result.to??'?')+' '+(word[result.outcome]??result.outcome)+(result.error?' — '+clip(result.error,160):''):'업데이트 기록 없음',result&&['failed','rolled_back'].includes(result.outcome)?'warn':undefined,'  ');
  if(overview.upgrade.busy)push('⏳ 업그레이드가 진행 중입니다','accent','  ');
  return lines;
 }
 const last=overview.upgrade.items[0];
 push(last?'마지막: '+last.createdAt.slice(0,16).replace('T',' ')+' '+last.state+' — '+clip(last.message??last.summary,200):'기록 없음',last&&['failed','uncertain','rolled_back'].includes(last.state)?'warn':undefined,'  ');
 if(overview.upgrade.busy)push('⏳ 업그레이드가 진행 중입니다','accent','  ');
 return lines;
}

/** A setting value in one line; long values are cut. */
export function settingValueText(value:unknown,max=60):string{
 const text=value===undefined?'(없음)':value===null?'null':typeof value==='string'?JSON.stringify(value):JSON.stringify(value);
 return clip(text??'',max);
}
/** The settings catalogue as text (`agentos settings`), grouped; secrets only as set or not. */
export function renderSettings(settings:Pick<CliSettings,'items'|'secrets'>,options:ViewOptions&{selected?:number|undefined}):string[]{
 const {lines,push,paint,width}=writer(options);
 let group='';
 settings.items.forEach((item,index)=>{
  if(item.group!==group){group=item.group;if(lines.length)lines.push('');push('['+group+']','bold');}
  const line=settingLine(item,width-2);
  if(options.selected===index)lines.push(paint('inverse',clip('▶ '+line,width)));
  else push('  '+line);
 });
 lines.push('');push('[비밀 값 — 값은 보여 주지 않고 여기서 바꿀 수 없음]','bold');
 for(const secret of settings.secrets)push('  '+secret.key+': '+secret.state+secretNote(secret.key),'muted');
 return lines;
}
export function settingLine(item:CliSettingEntry,width:number):string{
 return item.key+' = '+(item.readable?settingValueText(item.value,Math.max(12,width-item.key.length-12)):'(읽지 못함)')+(item.who==='owner'?' 🔒소유자':'')+(item.guarded?' ⚠️확인':'');
}
/** One setting in full (`agentos settings get KEY`, the TUI detail pane). */
export function renderSetting(item:CliSettingEntry,options:ViewOptions):string[]{
 const {lines,push}=writer(options);
 push(item.key+' = '+(item.readable?JSON.stringify(item.value):'(읽지 못함)'),'bold');
 push(item.description);
 push('허용 값: '+item.values,'muted');
 push('변경: '+(item.who==='owner'?'소유자만 (agentos CLI는 설치 소유자로 동작합니다)':'관리자 (설치 소유자 포함)'),'muted');
 if(item.guarded)push('⚠️ 일부 값은 누군가를 잠그거나 작업을 멈출 수 있어 바꾸기 전에 확인을 받습니다.','warn');
 return lines;
}
