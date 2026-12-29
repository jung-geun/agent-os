import {startupExit} from './startup-failure.ts';
import {randomUUID} from 'node:crypto';
import {PrivateStore,type AppConfig} from '../../apps/control/src/config.ts';
import {readGenerationsFile} from '../control-generations.ts';
import type {CliIo} from '../agentos.ts';

/*
 * `agentos restart`: the whole installation down and up again, also while agents work, and their work continues afterwards
 * (apps/control/src/agentos-restart.ts has the Control side; docs/restart.md).
 *
 *   1. prepare: every running Control generation (draining ones first, then the active one) stops its agent runs and records them,
 *      their sub-agents and the queued messages (POST /api/operator/restart). Default: at once (a few seconds for the current step);
 *      --graceful: new work waits and running work may finish first (--wait, default 300 s); --no-resume: nothing is continued.
 *   2. down (scripts/services.ts): supervisor paused, isolated runs stopped (not with --graceful), every generation, Control, host
 *      bridge, gateway and Mem0 stopped.
 *   3. a LaunchAgent / systemd unit of this home is restarted (launchctl kickstart -k / systemctl --user restart), as `agentos update`
 *      does, so the supervisor process itself is new too.
 *   4. up: supervisor, bridge, Control; the new Control continues the recorded work.
 * Each step's failure is reported with what to do; when the services were not stopped the prepared work continues at once.
 */

export const restartUsage=`agentos restart — AgentOS 전체 다시 시작 (진행 중 작업은 재시작 뒤 자동으로 이어서 실행)

사용법:
  agentos restart [--graceful [--wait 초]] [--no-resume] [--yes] [--json] [--home PATH]

  (기본)          진행 중인 에이전트 작업이 있어도 기다리지 않습니다. 몇 초 안에 작업을 멈춰 기록하고
                  supervisor·Control(모든 세대)·host-bridge·게이트웨이를 내렸다가 다시 올립니다.
                  격리 실행(샌드박스 작업)은 취소됩니다.
  --graceful      새 작업은 받지 않고, 진행 중 작업이 끝나길 기다린 뒤(--wait 초, 기본 300) 다시 시작합니다.
                  그때까지 끝나지 않은 작업은 기본과 같이 기록되어 이어집니다. 격리 실행이 있으면 멈추지 않습니다
                  (--stop-active 로 취소하고 진행).
  --no-resume     멈춘 작업을 재시작 뒤 이어서 실행하지 않습니다 (대기 중인 메시지는 그대로 처리).
  --yes           터미널에서도 확인을 묻지 않습니다.
  --json          결과를 JSON으로 출력합니다.

재시작 뒤: 메인 작업은 "강제 재시작으로 멈췄습니다 … 이어서 끝내세요" 메시지로 이어지고, 하위 에이전트도 같은 대화의
새 실행에 붙어 자동으로 이어집니다. Discord·Telegram·Slack은 다시 연결되고 "재시작 후 이어서 진행 중"으로 표시됩니다.
결과: agentos status, 에이전트의 agentos_status 도구(마지막 재시작), private/last-restart.json.
웹 설정(AgentOS 설정 → AgentOS 다시 시작)과 채팅 /restart (소유자·관리자)도 같은 과정을 거칩니다.`;

export interface RestartRequest {
 graceful:boolean;resume:boolean;yes:boolean;json:boolean;stopActive:boolean;
 source:'cli'|'web'|'chat';reason?:string|undefined;by?:string|undefined;id?:string|undefined;
 /** --graceful: seconds running work may take to finish. */
 waitSeconds:number;
}
interface OperatorState {accepting:boolean;active_runs:{id:string;state:string}[]}
/** scripts/services.ts as this command uses it (tests pass fakes). */
export interface RestartServices {
 inspectService(config:AppConfig,name:'control'|'supervisor'|'host-bridge'):Promise<{pid:number}|undefined>;
 down(config:AppConfig,stopActive:boolean,reason?:string):Promise<unknown>;
 up(config:AppConfig):Promise<unknown>;
 operator(config:AppConfig,action?:'quiesce'|'resume'|'stop-active',port?:number):Promise<OperatorState>;
 ownedWorkQuiescent(state:OperatorState):boolean;
 activeWorkSummary(state:OperatorState):string;
}
export interface RestartTarget {port:number;label:string}
export interface PrepareReply {id:string;resume:boolean;suspended:number;children:number;queued:number;text:string}
export interface RestartDeps {
 config:AppConfig;root:string;io:Pick<CliIo,'out'|'err'|'tty'|'ask'>;
 services?:RestartServices;
 /** The Control generations to prepare, draining ones first (default: private/generations.json, else controlPort). */
 targets?:(control:{pid:number})=>Promise<RestartTarget[]>;
 /** POST /api/operator/restart of one generation. */
 prepare?:(target:RestartTarget,body:Record<string,unknown>,timeoutMs:number)=>Promise<PrepareReply>;
 /** The LaunchAgent / systemd unit of this home restarted, or null when it has none. */
 serviceManager?:()=>Promise<'launchd'|'systemd'|null>;
 /** Work as recorded now, for the confirmation (default: the database, read-only). */
 work?:()=>Promise<{running:number;children:number;queued:number}|null>;
 now?:()=>number;
 sleep?:(ms:number)=>Promise<void>;
}

const describe=(error:unknown)=>(error instanceof Error?error.message:String(error)).split('\n')[0]!.slice(0,400);
const seconds=(ms:number)=>(Math.round(ms/100)/10)+'초';

async function defaultTargets(config:AppConfig,control:{pid:number}):Promise<RestartTarget[]>{
 const state=await readGenerationsFile(config.privateDir),out:RestartTarget[]=[];
 const alive=(pid:number|null)=>{if(!pid)return false;try{process.kill(pid,0);return true;}catch{return false;}};
 for(const item of state?.draining??[])if(alive(item.pid))out.push({port:item.port,label:'이전 세대 '+item.id+' ('+item.version+')'});
 out.push(state?.active?.pid===control.pid?{port:state.active.port,label:'활성 세대 '+state.active.id}:{port:config.controlPort,label:'Control'});
 return out;
}
function defaultPrepare(config:AppConfig){
 return async(target:RestartTarget,body:Record<string,unknown>,timeoutMs:number):Promise<PrepareReply>=>{
  const token=await new PrivateStore(config.privateDir).get('maintenance-token');
  if(!token)throw new Error('maintenance token이 없습니다');
  const response=await fetch('http://127.0.0.1:'+target.port+'/api/operator/restart',{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),
   headers:{authorization:'Bearer '+token,host:new URL(config.origin).host,'content-type':'application/json'},body:JSON.stringify(body)});
  const value=await response.json().catch(()=>null) as (PrepareReply&{error?:{message?:string}})|null;
  if(!response.ok)throw new Error((response.status===404?'이 Control은 재시작 준비를 지원하지 않습니다(이전 버전)':value?.error?.message??'응답 '+response.status));
  return value!;
 };
}
async function defaultWork(home:string){
 const {readDatabase}=await import('./update.ts');
 return readDatabase(home,db=>{
  const rows=db.prepare("SELECT role,state,count(*) AS n FROM native_runs WHERE state IN ('queued','running') GROUP BY role,state").all() as {role:string;state:string;n:number}[];
  const count=(main:boolean,state:string)=>rows.filter(row=>(row.role==='main')===main&&row.state===state).reduce((sum,row)=>sum+Number(row.n),0);
  return {running:count(true,'running'),children:count(false,'running')+count(false,'queued'),queued:count(true,'queued')};
 });
}
/** private/last-restart.json (apps/control/src/agentos-restart.ts RestartRecord): merged for the same id, replaced for another. */
async function writeRecord(store:PrivateStore,id:string,patch:Record<string,unknown>){
 let current:Record<string,unknown>={};
 try{const raw=await store.get('last-restart.json');if(raw){const parsed=JSON.parse(raw) as Record<string,unknown>;if(parsed.id===id)current=parsed;}}catch{/* replaced */}
 await store.set('last-restart.json',JSON.stringify({...current,...patch,id}));
}

export async function restartCommand(request:RestartRequest,deps:RestartDeps):Promise<number>{
 const {config,io}=deps,now=deps.now??Date.now,sleep=deps.sleep??(ms=>new Promise<void>(resolve=>setTimeout(resolve,ms)));
 const services=deps.services??(await import('../services.ts')) as unknown as RestartServices;
 const store=new PrivateStore(config.privateDir),started=now(),id=request.id??randomUUID();
 const reason=request.reason??(request.source==='cli'?'agentos restart':request.source),mode=request.graceful?'graceful':'force';
 const say=(text:string)=>{if(!request.json)io.out(text);};
 const result:Record<string,unknown>={id,mode,resume:request.resume};
 const fail=async(step:string,error:unknown,recovery:string)=>{
  const message=describe(error),durationMs=now()-started;
  await writeRecord(store,id,{state:'failed',finishedAt:new Date(now()).toISOString(),durationMs,error:step+': '+message}).catch(()=>undefined);
  if(request.json)io.out(JSON.stringify({...result,state:'failed',step,error:message,durationMs,recovery},null,2));
  else{io.err('❌ 다시 시작 실패 ('+step+', '+seconds(durationMs)+'): '+message);io.err('   복구: '+recovery);}
  return step==='시작'?startupExit(error):1;
 };

 const control=await services.inspectService(config,'control').catch(()=>undefined);
 if(request.source==='cli'&&io.tty&&io.ask&&!request.yes&&!request.json){
  const work=await (deps.work??(()=>defaultWork(config.home)))().catch(()=>null);
  const summary=work?'진행 중 메인 작업 '+work.running+'개 · 하위 에이전트 '+work.children+'개 · 대기 메시지 '+work.queued+'개':'진행 중 작업 수를 읽지 못했습니다';
  io.out('AgentOS 전체를 다시 시작합니다 ('+(request.graceful?'작업이 끝나길 최대 '+request.waitSeconds+'초 기다림':'기다리지 않음')+'). '+summary+(request.resume?' — 재시작 뒤 이어서 실행됩니다.':' — 이어서 실행하지 않습니다(--no-resume).'));
  if(!/^(y|yes|예|네|ㅇ)$/i.test((await io.ask('계속할까요? [y/N] ')).trim())){io.out('다시 시작하지 않았습니다.');return 1;}
 }
 await writeRecord(store,id,{state:'requested',source:request.source,reason,by:request.by??null,mode,resume:request.resume,requestedAt:new Date(started).toISOString()}).catch(()=>undefined);

 // 1. prepare: the agent's work is stopped and recorded by every generation.
 const prepared:PrepareReply[]=[],attempted:RestartTarget[]=[];let prepareFailed:string|null=null;
 if(control){
  const targets=await (deps.targets??(running=>defaultTargets(config,running)))(control);
  const prepare=deps.prepare??defaultPrepare(config),waitMs=request.waitSeconds*1000;
  say(request.graceful?'진행 중 작업이 끝나길 기다립니다 (최대 '+request.waitSeconds+'초)…':'진행 중 작업을 멈추고 기록합니다…');
  for(const target of targets){
   attempted.push(target);
   try{const reply=await prepare(target,{action:'prepare',id,mode,resume:request.resume,reason,source:request.source,...request.graceful?{waitMs}:{}},request.graceful?waitMs+120_000:90_000);prepared.push(reply);}
   catch(error){prepareFailed=target.label+': '+describe(error);say('⚠️ 작업 기록 실패 ('+prepareFailed+') — 이 세대의 진행 중 작업은 재시작 뒤 자동으로 이어지지 않을 수 있습니다.');}
  }
 }else say('Control이 실행 중이 아닙니다: 기록할 작업 없이 서비스만 다시 올립니다.');
 const saved={suspended:prepared.reduce((sum,item)=>sum+item.suspended,0),children:prepared.reduce((sum,item)=>sum+(item.children??0),0),queued:Math.max(0,...prepared.map(item=>item.queued))};
 Object.assign(result,{prepared:saved,...prepareFailed?{prepareWarning:prepareFailed}:{}});
 if(prepared.length)say('저장한 작업: 메인 '+saved.suspended+'개 · 하위 에이전트 '+saved.children+'개 · 대기 메시지 '+saved.queued+'개'+(request.resume?'':' (자동 재개 끔)'));
 await writeRecord(store,id,{state:'restarting',...prepared.length?saved:{}}).catch(()=>undefined);

 // 2. down: everything, every generation.
 let stopActive=!request.graceful||request.stopActive;
 if(control&&!stopActive&&io.ask&&!request.yes){
  const current=await services.operator(config,'quiesce').catch(()=>null);
  if(current&&!services.ownedWorkQuiescent(current)){
   io.out('진행 중인 격리 작업: '+services.activeWorkSummary(current));
   stopActive=(await io.ask('이 작업을 취소하고 다시 시작하려면 STOP을 입력하세요 (그 밖의 입력은 취소): '))==='STOP';
   if(!stopActive){await cancelPrepared();await services.operator(config,'resume').catch(()=>undefined);io.out('다시 시작하지 않았습니다. 기록한 작업은 바로 이어서 진행합니다.');await writeRecord(store,id,{state:'cancelled',finishedAt:new Date(now()).toISOString()}).catch(()=>undefined);return 1;}
  }
 }
 say('AgentOS를 멈춥니다…');
 try{await services.down(config,stopActive,'restart');}
 catch(error){
  const back=control&&await services.inspectService(config,'control').catch(()=>undefined);
  if(back){await cancelPrepared();await services.operator(config,'resume').catch(()=>undefined);}
  return fail('정지',error,back?'서비스는 그대로 실행 중이고 기록한 작업은 바로 이어서 진행합니다. 원인을 해결한 뒤 다시 agentos restart 하거나, 기다리지 않으려면 옵션 없이 실행하세요.':'agentos status 로 상태를 보고 agentos up 으로 올리세요. 기록한 작업은 다음 시작 때 자동으로 이어집니다.');
 }

 // 3. the service manager's supervisor process is restarted too, 4. up.
 try{
  const manager=await (deps.serviceManager??(async()=>{const {restartServiceManager,defaultRunner}=await import('./update.ts');return restartServiceManager(config.home,deps.root,defaultRunner);}))();
  if(manager){
   result.serviceManager=manager;say(manager==='launchd'?'LaunchAgent(launchctl kickstart -k)로 supervisor를 다시 시작했습니다.':'systemd 사용자 유닛(systemctl --user restart)으로 supervisor를 다시 시작했습니다.');
   for(let waited=0;waited<20_000&&!await services.inspectService(config,'supervisor').catch(()=>undefined);waited+=500)await sleep(500);
  }
 }catch(error){say('⚠️ 서비스 관리자 재시작 실패 ('+describe(error)+') — 직접 시작합니다.');}
 say('AgentOS를 시작합니다 (Control 준비까지 최대 3분)…');
 try{await services.up(config);}
 catch(error){return fail('시작',error,'agentos logs supervisor --errors · agentos logs control 로 원인을 보고 agentos up 으로 다시 시작하세요. 기록한 작업은 다음 시작 때 자동으로 이어집니다 (private/native-agent-resume.json).');}
 const durationMs=now()-started;
 await writeRecord(store,id,{state:'done',finishedAt:new Date(now()).toISOString(),durationMs,error:prepareFailed}).catch(()=>undefined);
 if(request.json)io.out(JSON.stringify({...result,state:'done',durationMs},null,2));
 else io.out('✅ AgentOS를 다시 시작했습니다 ('+seconds(durationMs)+'). '+(!prepared.length?'이어서 할 작업 없음.':request.resume?'멈춘 작업은 지금 이어서 실행합니다 (메인 '+saved.suspended+'개 · 하위 에이전트 '+saved.children+'개).':'멈춘 작업은 이어서 실행하지 않았습니다(--no-resume). 필요하면 대화에서 "이어서 진행"이나 /resume.'));
 return 0;

 async function cancelPrepared(){
  const prepare=deps.prepare??defaultPrepare(config);
  // An HTTP timeout can hide a successful prepare; cancel every target we attempted.
  for(const target of attempted)await prepare(target,{action:'cancel',id},30_000).catch(()=>undefined);
 }
}
