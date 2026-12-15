import type {CliSettingEntry,CliSettings} from '@agent-os/contracts/local-cli';
import {settingValue,logNames,type LogName} from './args.ts';
import {ControlError} from './client.ts';
import {runDoctor,type DoctorCheck,type DoctorReport} from './doctor.ts';
import {applyFix,autoFix,FixRefused,requiredWord} from './doctor-fix.ts';
import {followLog,formatLogLine,logPath,summarizeErrors,tailLines} from './logs.ts';
import {collectStatus,type StatusSnapshot} from './status.ts';
import {clip} from './text.ts';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import type {Key} from './tui-input.ts';
import {doctorSummaryLine,renderDoctor,renderSetting,renderSettings,renderStatus} from './views.ts';

/* The TUI's home, doctor, settings and logs screens (the chat screen is tui-chat.ts). */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
/** The rows of `lines` that fit `height`, scrolled so row `focus` is visible (offset kept between renders). */
export function viewport(lines:readonly string[],height:number,offset:number,focus?:number):{rows:string[];offset:number}{
 let start=Math.max(0,Math.min(offset,Math.max(0,lines.length-height)));
 if(focus!==undefined&&focus>=0){if(focus<start)start=focus;else if(focus>=start+height)start=focus-height+1;}
 return {rows:lines.slice(start,start+height),offset:start};
}

export class HomeScreen implements Screen {
 readonly id='home' as const;
 status:StatusSnapshot|null=null;
 private loading=false;private selected=0;private offset=0;private timer:NodeJS.Timeout|undefined;private error:string|null=null;
 private readonly actions:{label:string;run:()=>void|Promise<void>}[];
 constructor(private readonly ctx:AppContext){
  this.actions=[
   {label:'점검',run:()=>ctx.go('doctor')},{label:'채팅',run:()=>ctx.go('chat')},{label:'설정',run:()=>ctx.go('settings')},{label:'로그',run:()=>ctx.go('logs')},
   {label:'서비스 시작',run:()=>this.service('start-services')},{label:'다시 시작',run:()=>this.service('restart-services')},{label:'새로고침',run:()=>this.refresh()},
  ];
 }
 enter(){
  void this.refresh();
  if(!this.timer){this.timer=setInterval(()=>{if(this.ctx.current()==='home')void this.refresh();},5000);this.timer.unref();}
 }
 close(){clearInterval(this.timer);}
 async refresh(){
  if(this.loading)return;
  this.loading=true;this.ctx.invalidate();
  try{this.status=await collectStatus(this.ctx.home,this.ctx.root,await this.ctx.client());this.error=null;}
  catch(error){this.error=errorText(error);}
  finally{this.loading=false;this.ctx.invalidate();}
 }
 private async service(kind:'start-services'|'restart-services'){
  const word=requiredWord(kind)??undefined;
  const ok=await this.ctx.modal.confirm({title:kind==='start-services'?'서비스 시작':'서비스 다시 시작',
   body:kind==='start-services'?['agent-os up과 같습니다: 감독 프로세스와 gateway·host-bridge·Control을 시작하고 Control이 준비될 때까지 기다립니다 (최대 3분).']:['agent-os down 후 up을 실행합니다. 진행 중인 격리 작업이 있으면 멈추지 않고 거절합니다.','실행 중인 대화는 끊겼다가 Control이 다시 뜬 뒤 이어서 처리됩니다.'],
   word,action:'시작'});
  if(!ok)return;
  this.ctx.notify(kind==='start-services'?'서비스를 시작하는 중… (최대 3분)':'다시 시작하는 중…','accent');
  try{const result=await applyFix({kind},{home:this.ctx.home,root:this.ctx.root},{word});this.ctx.notify('✅ '+result.message,'ok');}
  catch(error){this.ctx.notify((error instanceof FixRefused?'⛔ ':'❌ ')+errorText(error),'error');}
  await this.refresh();
 }
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint;
  const menu=this.actions.map((action,index)=>index===this.selected?paint('inverse','['+action.label+']'):'['+action.label+']').join(' ');
  const head=[clip('빠른 작업: ',width)+menu,paint('muted',clip('홈: '+this.ctx.home+(this.loading?' · 새로고침 중…':this.status?' · '+this.status.at.slice(11,19)+' 기준':''),width)),''];
  const body=this.error?[paint('error','상태를 읽지 못했습니다: '+this.error)]:this.status?renderStatus(this.status,{width,paint}):['상태를 읽는 중…'];
  const view=viewport(body,height-head.length,this.offset);this.offset=view.offset;
  return {lines:[...head,...view.rows]};
 }
 key(key:Key){
  if(key.name==='left'){this.selected=Math.max(0,this.selected-1);return true;}
  if(key.name==='right'){this.selected=Math.min(this.actions.length-1,this.selected+1);return true;}
  if(key.name==='enter'){void this.actions[this.selected]!.run();return true;}
  if(key.name==='up'){this.offset=Math.max(0,this.offset-1);return true;}
  if(key.name==='down'){this.offset++;return true;}
  if(key.name==='char'&&key.text==='r'){void this.refresh();return true;}
  return false;
 }
 hints(){return '←→ 빠른 작업 · Enter 실행 · ↑↓ 스크롤 · r 새로고침';}
}

export class DoctorScreen implements Screen {
 readonly id='doctor' as const;
 report:DoctorReport|null=null;
 /** p: only the checks that need attention (warn/error). */
 onlyProblems=false;
 private running=false;private selected=0;private offset=0;
 private get visible():DoctorCheck[]{const checks=this.report?.checks??[];return this.onlyProblems?checks.filter(check=>check.state==='warn'||check.state==='error'):checks;}
 constructor(private readonly ctx:AppContext){}
 enter(){if(!this.report&&!this.running)void this.run();}
 async run(){
  if(this.running)return;
  this.running=true;this.ctx.notify('점검 중…','accent');
  try{this.report=await runDoctor({home:this.ctx.home,root:this.ctx.root,client:await this.ctx.client()});this.selected=Math.max(0,Math.min(this.selected,this.visible.length-1));this.ctx.notify(doctorSummaryLine(this.report));}
  catch(error){this.ctx.notify('점검하지 못했습니다: '+errorText(error),'error');}
  finally{this.running=false;this.ctx.invalidate();}
 }
 private get check():DoctorCheck|undefined{return this.visible[this.selected];}
 private async fix(check:DoctorCheck){
  const fix=check.fix;
  if(!fix){this.ctx.notify('이 항목에는 고치기가 없습니다.');return;}
  if(fix.kind==='open-log'){this.ctx.go('logs',{name:fix.target??'control'});return;}
  const word=requiredWord(fix.kind)??undefined;
  const ok=await this.ctx.modal.confirm({title:'고치기: '+fix.label,body:[check.title+': '+check.detail,'',fix.explain],word,action:'고치기'});
  if(!ok){this.ctx.notify('고치지 않았습니다.');return;}
  this.ctx.notify('고치는 중: '+fix.label+'…','accent');
  try{const result=await applyFix(fix,{home:this.ctx.home,root:this.ctx.root},{word});await this.ctx.modal.message({title:'결과',body:[(result.applied?'✅ ':'')+result.message]});}
  catch(error){await this.ctx.modal.message({title:error instanceof FixRefused?'하지 않았습니다':'실패',body:[(error instanceof FixRefused?'⛔ ':'❌ ')+errorText(error)]});}
  await this.run();
 }
 private async fixAllSafe(){
  const safe=this.report?.checks.filter(check=>check.fix?.safe&&!requiredWord(check.fix.kind))??[];
  if(!safe.length){this.ctx.notify('자동으로 고칠 안전한 문제가 없습니다.');return;}
  const ok=await this.ctx.modal.confirm({title:'안전한 고치기 모두 실행',body:safe.map(check=>'- '+check.fix!.label+' ('+check.title+'): '+check.fix!.explain),action:'모두 실행'});
  if(!ok)return;
  this.ctx.notify('고치는 중…','accent');
  try{
   const outcome=await autoFix({home:this.ctx.home,root:this.ctx.root,client:await this.ctx.client()});
   this.report=outcome.after;
   await this.ctx.modal.message({title:'결과',body:[...outcome.results.map(result=>'✅ '+result.message),...outcome.refused.map(item=>'⛔ '+item.message),'',doctorSummaryLine(outcome.after)]});
  }catch(error){this.ctx.notify('❌ '+errorText(error),'error');}
 }
 render(width:number,height:number):Rendered{
  if(!this.report)return {lines:[this.running?'점검 중… (몇 초 걸립니다)':'r 을 눌러 점검하세요.']};
  const lines=renderDoctor({...this.report,checks:this.visible},{width,paint:this.ctx.paint,selected:this.selected,explain:true});
  if(this.onlyProblems&&!this.visible.length)lines.push('','주의하거나 고칠 문제가 없습니다. (p: 모두 보기)');
  const focus=lines.findIndex(line=>line.includes('▶ '));
  // The selected check and the fix lines under it stay visible.
  const below=viewport(lines,height,this.offset,focus<0?undefined:Math.min(lines.length-1,focus+2));
  const view=viewport(lines,height,below.offset,focus<0?undefined:focus);
  this.offset=view.offset;
  return {lines:view.rows};
 }
 key(key:Key){
  const count=this.visible.length;
  if(key.name==='up'){this.selected=Math.max(0,this.selected-1);return true;}
  if(key.name==='down'){this.selected=Math.min(Math.max(0,count-1),this.selected+1);return true;}
  if(key.name==='pageup'){this.selected=Math.max(0,this.selected-8);return true;}
  if(key.name==='pagedown'){this.selected=Math.min(Math.max(0,count-1),this.selected+8);return true;}
  if(key.name==='char'&&key.text==='p'){this.onlyProblems=!this.onlyProblems;this.selected=0;this.offset=0;return true;}
  if(key.name==='enter'||(key.name==='char'&&key.text==='f')){const check=this.check;if(check)void this.fix(check);return true;}
  if(key.name==='char'&&key.text==='r'){void this.run();return true;}
  if(key.name==='char'&&key.text==='a'){void this.fixAllSafe();return true;}
  return false;
 }
 hints(){return '↑↓ 항목 · Enter 고치기 · a 안전한 것 모두 · p 문제만 · r 다시 점검';}
}

export class SettingsScreen implements Screen {
 readonly id='settings' as const;
 data:CliSettings|null=null;
 private problem:string|null=null;private loading=false;private selected=0;private offset=0;
 constructor(private readonly ctx:AppContext){}
 enter(){void this.load();}
 async load(){
  if(this.loading)return;
  this.loading=true;this.ctx.invalidate();
  try{const data=await (await this.ctx.client()).settings();this.data={items:data.items,secrets:data.secrets};this.problem=null;this.selected=Math.min(this.selected,Math.max(0,data.items.length-1));}
  catch(error){this.problem=errorText(error);}
  finally{this.loading=false;this.ctx.invalidate();}
 }
 private async edit(item:CliSettingEntry){
  const initial=typeof item.value==='string'?item.value:item.value===undefined?'':JSON.stringify(item.value);
  const text=await this.ctx.modal.prompt({title:'설정 바꾸기: '+item.key,body:[item.description,'허용 값: '+item.values,'JSON(true, 150, null, ["…"], {…}) 또는 글자 그대로 입력하세요.'],initial});
  if(text===null||text===initial){this.ctx.notify('바꾸지 않았습니다.');return;}
  const value=settingValue(text),client=await this.ctx.client();
  try{this.ctx.notify((await client.setSetting(item.key,value)).message,'ok');}
  catch(error){
   if(error instanceof ControlError&&error.code==='confirmation_required'){
    const ok=await this.ctx.modal.confirm({title:'확인이 필요한 변경',body:[error.message],word:'확인',action:'바꾸기'});
    if(!ok){this.ctx.notify('바꾸지 않았습니다.');return;}
    try{this.ctx.notify((await client.setSetting(item.key,value,{confirm:true})).message,'ok');}
    catch(retry){await this.ctx.modal.message({title:'바꾸지 못했습니다',body:[errorText(retry)]});}
   }else await this.ctx.modal.message({title:'바꾸지 못했습니다',body:[errorText(error)]});
  }
  await this.load();
 }
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint;
  if(this.problem)return {lines:[paint('error','설정을 읽지 못했습니다: '+this.problem),'','Control이 실행 중이고 이 기능을 지원하는지 점검 화면(2)에서 확인하세요.','r 다시 읽기']};
  if(!this.data)return {lines:['설정을 읽는 중…']};
  const item=this.data.items[this.selected];
  const detail=item?renderSetting(item,{width,paint}).slice(0,6):[];
  const listHeight=Math.max(3,height-detail.length-1);
  const lines=renderSettings(this.data,{width,paint,selected:this.selected});
  const focus=lines.findIndex(line=>line.includes('▶ '));
  const view=viewport(lines,listHeight,this.offset,focus<0?undefined:focus);this.offset=view.offset;
  return {lines:[...view.rows.concat(Array(Math.max(0,listHeight-view.rows.length)).fill('')),paint('muted','─'.repeat(width)),...detail]};
 }
 key(key:Key){
  const count=this.data?.items.length??0;
  if(key.name==='up'){this.selected=Math.max(0,this.selected-1);return true;}
  if(key.name==='down'){this.selected=Math.min(Math.max(0,count-1),this.selected+1);return true;}
  if(key.name==='pageup'){this.selected=Math.max(0,this.selected-8);return true;}
  if(key.name==='pagedown'){this.selected=Math.min(Math.max(0,count-1),this.selected+8);return true;}
  if(key.name==='enter'){const item=this.data?.items[this.selected];if(item)void this.edit(item);return true;}
  if(key.name==='char'&&key.text==='r'){void this.load();return true;}
  return false;
 }
 hints(){return '↑↓ 항목 · Enter 값 바꾸기 · r 새로고침 (비밀 값은 설정됨/없음만)';}
}

export class LogsScreen implements Screen {
 readonly id='logs' as const;
 name:LogName='control';
 raw:string[]=[];
 private offset=0;private follow=true;private errors=false;private watcher:AbortController|null=null;
 constructor(private readonly ctx:AppContext){}
 enter(options?:Record<string,unknown>){
  const name=options?.name;
  if(typeof name==='string'&&(logNames as readonly string[]).includes(name))this.name=name as LogName;
  void this.load();
 }
 async load(){
  this.watcher?.abort();
  const path=logPath(this.ctx.home,this.name);
  this.raw=await tailLines(path,1000).catch(()=>[]);
  this.offset=0;this.ctx.invalidate();
  const watcher=new AbortController();this.watcher=watcher;
  void followLog(path,lines=>{this.raw.push(...lines);if(this.raw.length>5000)this.raw.splice(0,this.raw.length-5000);if(!this.follow)this.offset+=lines.length;this.ctx.invalidate();},watcher.signal).catch(()=>undefined);
 }
 close(){this.watcher?.abort();}
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint;
  const tabs=logNames.map(name=>name===this.name?paint('inverse',' '+name+' '):' '+name+' ').join(' ');
  const head=[tabs+paint('muted',' · '+(this.errors?'오류 요약':this.follow?'따라가는 중':'멈춤')),''];
  let lines:string[];
  if(this.errors){
   const summary=summarizeErrors(this.raw.slice(-200));
   lines=['최근 '+summary.total+'줄: 오류 '+summary.errors+' · 경고 '+summary.warnings,'',...summary.kinds.map(kind=>clip((kind.level==='error'?'❌ ':'⚠️ ')+String(kind.count).padStart(4)+'× '+kind.signature,width))];
  }else lines=this.raw.length?this.raw.map(line=>clip(formatLogLine(line),width)):[paint('muted','로그가 없습니다: '+logPath(this.ctx.home,this.name))];
  const room=height-head.length,end=Math.max(0,lines.length-this.offset);
  const rows=lines.slice(Math.max(0,end-room),end);
  return {lines:[...head,...rows]};
 }
 key(key:Key){
  const page=10;
  if(key.name==='left'||key.name==='right'){const index=logNames.indexOf(this.name),next=(index+(key.name==='left'?logNames.length-1:1))%logNames.length;this.name=logNames[next]!;void this.load();return true;}
  if(key.name==='up'){this.offset++;this.follow=false;return true;}
  if(key.name==='down'){this.offset=Math.max(0,this.offset-1);if(!this.offset)this.follow=true;return true;}
  if(key.name==='pageup'){this.offset+=page;this.follow=false;return true;}
  if(key.name==='pagedown'){this.offset=Math.max(0,this.offset-page);if(!this.offset)this.follow=true;return true;}
  if(key.name==='end'){this.offset=0;this.follow=true;return true;}
  if(key.name==='char'&&key.text==='e'){this.errors=!this.errors;return true;}
  if(key.name==='char'&&key.text==='f'){this.follow=!this.follow;if(this.follow)this.offset=0;return true;}
  return false;
 }
 hints(){return '←→ 로그 고르기 · ↑↓ PgUp/PgDn 스크롤 · End 맨 아래 · e 오류 요약 · f 따라가기';}
}
