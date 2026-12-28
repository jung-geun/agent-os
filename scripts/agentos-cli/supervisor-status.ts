import {lstat,readFile,realpath} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {z} from 'zod';
import {command,userManagerEnvironment} from '../doctor.ts';
import {processIdentity} from '../services.ts';
import {supervisorImplementation} from '../rust-supervisor.ts';
import {handoverFile,routerProcessFile} from '../supervisor-handover.ts';
import {readGenerationsFile} from '../control-generations.ts';
import {pidAlive,runningReleasePrefixes,runtimePaths} from './process-paths.ts';

const Record=z.object({pid:z.number().int().positive(),started:z.string(),command:z.string(),home:z.string(),entry:z.string(),executable:z.string(),supervision:z.enum(['standalone','foreground']).optional()});
const Status=z.object({state:z.enum(['replacing','complete','failed','deferred']),from:z.string(),to:z.string(),reason:z.string().max(500)});
async function ownedJson(home:string,file:string):Promise<unknown>{
 const path=join(home,'private',file);
 try{const info=await lstat(path);if(info.isFile()&&info.uid===process.getuid?.()&&(info.mode&0o077)===0)return JSON.parse(await readFile(path,'utf8'));}catch{/* unverified */}
 return null;
}
async function live(home:string,file:string){
 const record=Record.safeParse(await ownedJson(home,file));
 if(!record.success||record.data.home!==home||!pidAlive(record.data.pid))return null;
 const actual=await processIdentity(record.data.pid).catch(()=>undefined);
 return actual?.started===record.data.started&&actual.command===record.data.command?record.data:null;
}
async function origin(home:string,record:z.infer<typeof Record>|null){
 if(!record)return null;
 const explicit=runningReleasePrefixes(home,[record.entry,record.executable],record.command);
 const paths=explicit.size?explicit:runningReleasePrefixes(home,await runtimePaths(record.pid).catch(()=>[]));
 return paths.size===1?[...paths][0]!:null;
}
async function manager(pid:number,platform:NodeJS.Platform,env:NodeJS.ProcessEnv){
 if(platform==='darwin'){
  const info=await command('/bin/launchctl',['print','gui/'+process.getuid?.()+'/ai.agent-os.control'],{timeout:3000}).catch(()=>null);
  if(info?.code===0&&Number(/^\s*pid = (\d+)\s*$/m.exec(info.stdout)?.[1])===pid)return {kind:'launchd',restarts:/^\s*properties = [^\n]*\bkeepalive\b/m.test(info.stdout)};
 }
 if(platform==='linux'){
  const info=await command('systemctl',['--user','show','--property=MainPID,Restart','agentos.service'],{timeout:3000,env:userManagerEnvironment(env)}).catch(()=>null);
  if(info?.code===0&&Number(/^MainPID=(\d+)$/m.exec(info.stdout)?.[1])===pid)return {kind:'systemd',restarts:!/^Restart=no$/m.test(info.stdout)};
 }
 return {kind:'foreground_or_unknown',restarts:null};
}
export async function supervisorUpdateStatus(home:string,current:{version:string;root:string}|null,options:{platform?:NodeJS.Platform;env?:NodeJS.ProcessEnv}={}){
 const env=options.env??process.env,platform=options.platform??process.platform;
 home=await realpath(home).catch(()=>home);
 const [supervisor,bridge,router,saved,generations]=await Promise.all([
  live(home,'supervisor-process.json'),live(home,'host-bridge-process.json'),live(home,routerProcessFile),ownedJson(home,handoverFile),readGenerationsFile(join(home,'private')).catch(()=>null)
 ]);
 const [prefix,bridgePrefix]=await Promise.all([origin(home,supervisor),origin(home,bridge)]);
 const version=prefix?basename(prefix):null,bridgeVersion=bridgePrefix?basename(bridgePrefix):null;
 const implementation=supervisor?supervisorImplementation(supervisor.command):null;
 const startup=router?{kind:'standalone_router',restarts:true}:!supervisor?null:supervisor.supervision==='standalone'?{kind:'standalone',restarts:false}:await manager(supervisor.pid,platform,env);
 const running=supervisor?{pid:supervisor.pid,version,implementation,startup,path:prefix}:null;
 const status=Status.safeParse(saved);
 const last=current&&status.success&&status.data.to===current.root&&(version!==current.version||status.data.state==='complete')?status.data:null;
 const pending=Boolean(current&&version!==current.version);
 const runningDrains=generations?.draining.length??0;
 const handover=!current?null:last&&(last.state!=='replacing'||router)?last:!supervisor?{state:'unverified',reason:last?'교체 중 감독 프로세스의 실행을 확인하지 못했습니다.':'실행 중인 supervisor를 확인하지 못했습니다.'}:
  !pending?{state:'current',reason:'현재 릴리스의 supervisor가 실행 중입니다.'}:
  runningDrains&&router?{state:'waiting',reason:'이전 Control 세대가 작업을 마무리하는 중입니다.'}:
  env.AGENTOS_EDITION==='container'?{state:'deferred',reason:'컨테이너는 이미지 교체로 갱신합니다.'}:
  implementation==='rust'?{state:'deferred',reason:'Rust supervisor 안의 라우터를 열린 연결과 함께 넘길 수 없어 이전 supervisor를 유지합니다.'}:
  router?{state:'waiting',reason:'활성 세대와 업데이트 수락 기록을 확인하는 중입니다.'}:
  {state:'deferred',reason:(startup?.kind==='launchd'?'launchd':startup?.kind==='systemd'?'systemd':startup?.kind==='standalone'?'기존 독립 실행':'포그라운드/관리자 미확인')+' 모드의 인프로세스 라우터는 열린 연결을 유지한 채 넘길 수 없어 이전 supervisor를 유지합니다.'};
 return {running,handover,hostBridge:bridge?{pid:bridge.pid,version:bridgeVersion,path:bridgePrefix,
  reason:current&&bridgeVersion!==current.version?'사용 중인 브리지 소켓과 요청을 끊지 않기 위해 살아 있는 브리지는 교체하지 않습니다.':null}:null};
}
