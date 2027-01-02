import {credentialKindOf,RemoteBundle,remoteCredentialLabels,remoteCredentialKinds,RemoteImportResult,RemoteKnown,schemaProblem,type RemoteCredentialItem,type RemoteReport,type RemoteSessionItem} from '@agent-os/contracts/remote-clone';
import {CloneReceiver} from '../../apps/control/src/remote-clone-seal.ts';
import type {CliIo} from '../agentos.ts';
import {parseRemote,remoteUsage,UsageError,type RemoteCommand} from './args.ts';
import {ControlClient} from './client.ts';
import {agentCaller} from './remote-caller.ts';
import {checkedRemote,identityPath,RemoteRegistry,type Remote} from './remote-registry.ts';
import {fetchClone,foreignLine,inspectRemote,openRemote,type SshRunner} from './remote-ssh.ts';

/*
 * `agentos remote` and the TUI's `/remote` (docs/remote.md): other AgentOS servers over SSH, used like git's remote. Both surfaces run
 * runRemote with their own way to print, to ask and to hand the terminal to ssh.
 */
export interface RemoteDeps {
 home:string;
 out:(text:string)=>void;
 /** Asks the owner to agree; false when there is nobody to ask. */
 confirm:(title:string,body:string[],action:string)=>Promise<boolean>;
 /** A person is at the terminal. Without one only the lists are shown. */
 interactive:boolean;
 /** Whether ssh may ask on the terminal while `show` or `clone` run (the TUI holds the screen then). */
 askDuringReads:boolean;
 /** Gives the terminal to ssh for the time of `work` (the TUI leaves the screen and comes back). */
 terminal:<T>(work:()=>Promise<T>)=>Promise<T>;
 env?:NodeJS.ProcessEnv;
 /** Tests: the ssh program and the Control of this home. */
 ssh?:Pick<SshRunner,'binary'|'env'>;
 client?:()=>Promise<ControlClient>;
}
const humanOnly='등록을 바꾸거나 복제하는 일은 사람이 터미널에서 직접 할 때만 됩니다.';
const where=(remote:Remote)=>remote.target+(remote.port?' 포트 '+remote.port:'')+(remote.home?' · 홈 '+remote.home:'')+(remote.identity?' · 키 '+remote.identity:'');

export function credentialLines(items:readonly RemoteCredentialItem[]):string[]{
 if(!items.length)return ['복제할 수 있는 인증 정보가 없습니다.'];
 return remoteCredentialKinds.flatMap(kind=>{
  const rows=items.filter(item=>item.kind===kind);
  return rows.length?[remoteCredentialLabels[kind],...rows.flatMap(item=>['  '+item.id+'  '+item.label+'  '+item.detail+(item.refused?'  [복제 안 됨: '+item.refused+']':item.rotating?'  [기본 선택에서 제외: 갱신되는 로그인]':''),...item.references.length?['      값은 AgentOS 밖에 있음: '+item.references.join(', ')]:[]])]:[];
 });
}
export const sessionLines=(report:Pick<RemoteReport,'sessions'|'moreSessions'>)=>report.sessions.length
 ?[...report.sessions.map(item=>item.id+'  '+item.updatedAt.slice(0,16).replace('T',' ')+'  메시지 '+item.runs+(item.active?'  [진행 중]':'')+(item.archived?'  [보관]':'')+'  '+item.title),...report.moreSessions?['… 이전 대화 '+report.moreSessions+'개는 표시하지 않았습니다.']:[]]:['대화가 없습니다.'];

/** The listed item an id, or an unambiguous beginning of at least `least` characters, names. */
function pick<T extends {id:string}>(items:readonly T[],given:string,least:number,what:string):T{
 const ref=given.toLowerCase(),exact=items.find(item=>item.id===ref);
 if(exact)return exact;
 const found=ref.length>=least?items.filter(item=>item.id.startsWith(ref)):[];
 if(found.length===1)return found[0]!;
 throw new Error(found.length?what+' ID의 앞부분이 겹칩니다. 더 길게 쓰세요: '+foreignLine(given,80):'원격 서버에 그런 '+what+'이(가) 없습니다: '+foreignLine(given,80));
}

async function clone(command:Extract<RemoteCommand,{action:'clone'}>,remote:Remote,deps:RemoteDeps,run:SshRunner):Promise<number>{
 const client=await (deps.client?.()??(async()=>{const {endpoint}=await ControlClient.forHome(deps.home);return new ControlClient(endpoint.port,endpoint.token,180_000,deps.home);})());
 const report=await inspectRemote(remote,run);
 const credentials=command.credentials==='default'?report.credentials.filter(item=>!item.refused&&!item.rotating):[...new Set((command.credentials??[]).map(id=>pick(report.credentials,id,6,'인증 정보')))];
 const sessions:RemoteSessionItem[]=[...new Set(command.sessions.map(id=>pick(report.sessions,id,6,'대화')))];
 const refused=credentials.find(item=>item.refused);
 if(refused)throw new Error('복제할 수 없는 인증 정보입니다: '+refused.id+' ('+refused.refused+')');
 const known=await client.call('POST','/api/cli/remote/known',RemoteKnown,{install:report.install,sessions:sessions.map(item=>item.id)});
 if(known.install===report.install)throw new Error('이 컴퓨터의 같은 설치입니다. 자기 자신으로는 복제하지 않습니다.');
 const problem=sessions.length?schemaProblem(known.schema,report.schema):null;
 if(problem)throw new Error(problem);
 const wanted=sessions.filter(item=>command.again||!known.sessions[item.id]),skipped=sessions.filter(item=>!wanted.includes(item));
 const left=command.credentials==='default'?report.credentials.filter(item=>!item.refused&&item.rotating):[];
 const body=['서버: '+remote.name+' ('+where(remote)+') · AgentOS v'+report.version,
  ...credentials.length?['','인증 정보 '+credentials.length+'개',...credentials.flatMap(item=>['  '+item.id+'  '+item.label+'  '+item.detail,...item.notes.map(note=>'      ※ '+note)])]:command.credentials?['','복제할 인증 정보가 없습니다.']:[],
  ...left.length?['','기본 선택에서 뺀 로그인 (ID를 직접 적으면 복제)',...left.map(item=>'  '+item.id+'  '+item.label)]:[],
  ...wanted.length?['','대화 '+wanted.length+'개',...wanted.map(item=>'  '+item.id+'  '+item.title+(item.active?'  [진행 중: 여기서는 시작하지 않음]':''))]:[],
  ...skipped.length?['','이미 복제한 대화 (다시 복제하려면 --again)',...skipped.map(item=>'  '+item.id+' → '+known.sessions[item.id]+'  '+item.title)]:[],
  '','이미 있는 항목은 덮어쓰지 않습니다.'];
 if(!credentials.length&&!wanted.length){deps.out(body.join('\n'));return 0;}
 if(command.dryRun){deps.out([...body,'','--dry-run: 아무것도 받거나 저장하지 않았습니다.'].join('\n'));return 0;}
 if(command.yes)deps.out(body.join('\n'));
 else if(!await deps.confirm('원격에서 복제',body,'복제')){deps.out('취소했습니다. 아무것도 받지 않았습니다.');return 1;}
 // The one-time private key is made now and lives in this object only.
 const receiver=new CloneReceiver({credentials:credentials.map(item=>item.id),sessions:wanted.map(item=>item.id)}),plain=receiver.open(await fetchClone(remote,receiver.request,run));
 let bundle:RemoteBundle;
 try{
  let raw:unknown;
  try{raw=JSON.parse(plain.toString('utf8'));}catch{raw=null;}
  const parsed=RemoteBundle.safeParse(raw);
  if(!parsed.success)throw new Error('받은 데이터의 형식이 맞지 않아 아무것도 저장하지 않았습니다. 두 쪽을 같은 버전으로 맞추세요.');
  bundle=parsed.data;
 }finally{plain.fill(0);}
 // Exactly what was shown and agreed to, from the installation that was shown.
 const same=(got:readonly string[],asked:readonly string[])=>got.length===asked.length&&got.every((id,index)=>id===asked[index]);
 if(bundle.install!==report.install||!same(bundle.credentials.map(item=>item.id),receiver.request.credentials)||!same(bundle.sessions.map(item=>item.id),receiver.request.sessions)||bundle.credentials.some(item=>item.kind!==credentialKindOf(item.id)))throw new Error('고른 것과 다른 항목이 들어 있어 아무것도 저장하지 않았습니다.');
 const result=await client.call('POST','/api/cli/remote/import',RemoteImportResult,{remote:remote.name,again:command.again,bundle});
 const words={created:'저장함',skipped:'건너뜀',failed:'실패'} as const;
 deps.out(result.items.flatMap(item=>[words[item.outcome]+'  '+item.id+(item.localId&&item.localId!==item.id?' → '+item.localId:'')+'  '+foreignLine(item.label),...item.notes.map(note=>'      '+foreignLine(note,400))]).join('\n'));
 return result.items.some(item=>item.outcome==='failed')?1:0;
}

export async function runRemote(command:RemoteCommand,deps:RemoteDeps):Promise<number>{
 if(agentCaller(deps.env??process.env))throw new Error('에이전트는 remote 명령을 쓸 수 없습니다. '+humanOnly);
 if(command.action==='help'){deps.out(remoteUsage);return 0;}
 const registry=new RemoteRegistry(deps.home);
 if(['add','set','remove','clone','open'].includes(command.action)&&!deps.interactive)throw new Error(humanOnly);
 const runner=(ask:boolean):SshRunner=>({...deps.ssh,ask});
 const test=(remote:Remote)=>deps.terminal(()=>inspectRemote(remote,runner(true)));
 switch(command.action){
  case 'list':{
   const items=await registry.list();
   deps.out(command.json?JSON.stringify(items,null,2):items.map(item=>item.name+'  '+where(item)).join('\n')||'등록한 서버가 없습니다. agentos remote add 이름 user@host');
   return 0;
  }
  case 'add':{
   const remote=checkedRemote({name:command.name,target:command.target,port:command.port??null,identity:command.identity?await identityPath(command.identity):null,home:command.home??null});
   await registry.free(remote.name);
   const report=await test(remote);
   await registry.add(remote);
   deps.out('등록했습니다: '+remote.name+' ('+where(remote)+') · AgentOS v'+report.version+' · 인증 정보 '+report.credentials.length+'개 · 대화 '+(report.sessions.length+report.moreSessions)+'개');
   return 0;
  }
  case 'set':{
   const before=await registry.get(command.name);
   const next=checkedRemote({...before,name:command.rename??before.name,target:command.target??before.target,port:command.port===undefined?before.port:command.port,
    identity:command.identity===undefined?before.identity:command.identity===null?null:await identityPath(command.identity),home:command.home===undefined?before.home:command.home});
   if(next.name!==before.name)await registry.free(next.name);
   if(next.target!==before.target||next.port!==before.port||next.identity!==before.identity||next.home!==before.home)await test(next);
   await registry.replace(before.name,next);
   deps.out('바꿨습니다: '+next.name+' ('+where(next)+')');
   return 0;
  }
  case 'remove':await registry.remove(command.name);deps.out('등록을 지웠습니다: '+command.name+' (원격 서버와 이미 복제한 항목은 그대로입니다)');return 0;
  case 'show':case 'sessions':case 'credentials':{
   const remote=await registry.get(command.name),report=await inspectRemote(remote,runner(deps.askDuringReads));
   if(command.json){deps.out(JSON.stringify(command.action==='show'?report:command.action==='sessions'?report.sessions:report.credentials,null,2));return 0;}
   deps.out((command.action==='sessions'?sessionLines(report):command.action==='credentials'?credentialLines(report.credentials)
    :[remote.name+' ('+where(remote)+')','AgentOS v'+report.version+' · 데이터베이스 '+report.schema.latest.slice(0,4),'','인증 정보 (값은 표시하지 않음)',...credentialLines(report.credentials),'','대화',...sessionLines(report)]).join('\n'));
   return 0;
  }
  case 'clone':return clone(command,await registry.get(command.name),deps,runner(deps.askDuringReads));
  case 'open':{
   const remote=await registry.get(command.name);
   const session=command.session&&!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(command.session)?pick((await inspectRemote(remote,runner(deps.askDuringReads))).sessions,command.session,6,'대화').id:command.session;
   const code=await deps.terminal(()=>openRemote(remote,session,runner(true)));
   if(code!==0)deps.out(code===255?'SSH 연결이 끊겼거나 실패했습니다. 터미널에서 agentos remote show '+remote.name+' 로 확인하세요.':'원격 화면이 종료 코드 '+code+'(으)로 끝났습니다.');
   return code===0?0:1;
  }
 }
}

export async function remoteCommandLine(argv:readonly string[],{home,io,...given}:{home:string;io:CliIo}&Partial<Pick<RemoteDeps,'env'|'ssh'|'client'>>):Promise<number>{
 let command:RemoteCommand;
 try{command=parseRemote(argv);}catch(error){if(error instanceof UsageError){io.err(error.message);return 2;}throw error;}
 const interactive=io.tty&&!!io.ask;
 return runRemote(command,{home,out:io.out,interactive,askDuringReads:interactive,terminal:work=>work(),...given,
  confirm:async(_title,body,action)=>{io.out(body.join('\n'));return !!io.ask&&/^(?:y|yes|ㅛ)$/i.test((await io.ask('\n'+action+'할까요? (y/N) ')).trim());}});
}
