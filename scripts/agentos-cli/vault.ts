import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {AgentVaultUpdateStatus,type AgentVaultUpdateJob} from '@agent-os/contracts/agent-vault-update';
import type {CliIo} from '../agentos.ts';
import {ControlClient,ControlError} from './client.ts';

/*
 * `agentos vault status|update|rollback`: the AgentOS-managed Agent Vault bundle (apps/control/src/agent-vault-updater.ts,
 * docs/agent-vault.md) from the terminal.
 *  - Through Control (/api/cli/agent-vault, owner CLI token on the loopback) whenever it answers: Control pauses its live vault client
 *    around the swap, so the agents pick up the new version with their next memory call.
 *  - Directly on the files when Control does not answer, or its Agent Vault plugin is off: then no client has the bundle open.
 *   status [--check] [--json] · update [--tag vX.Y.Z] [--from DIR | --archive FILE] [--reinstall] [--allow-downgrade] [--json] · rollback [--json]
 */
const usage='사용법: agentos vault [status] [--check] [--json] | update [--tag v1.5.0] [--from 폴더 | --archive 파일.tar.gz] [--reinstall] [--allow-downgrade] [--json] | rollback [--json]';
const states:Record<AgentVaultUpdateJob['state'],string>={running:'진행 중',succeeded:'완료','failed':'실패','rolled-back':'되돌림'};

export function vaultStatusText(status:AgentVaultUpdateStatus):string[]{
 const lines:string[]=[];
 const installed=status.installed;
 lines.push('Agent Vault 번들: '+installed.path);
 lines.push('  설치 버전: '+(installed.found?installed.version??'알 수 없음':'없음')+(installed.managed?' (AgentOS 설치 '+installed.managed.installedAt.slice(0,10)+(installed.managed.commit?', 커밋 '+installed.managed.commit.slice(0,12):'')+')':installed.found?' (직접 복사한 번들)':''));
 if(status.active.path)lines.push('  사용 중: '+(status.active.version??'아직 연결 전')+(status.active.managedFolder?'':' · 다른 위치 '+status.active.path));
 lines.push('  최신 릴리스: '+(status.latest?status.latest.tag+(status.latest.publishedAt?' ('+status.latest.publishedAt.slice(0,10)+')':''):'모름')+(status.checkedAt?' · 확인 '+status.checkedAt.slice(0,16).replace('T',' '):'')+(status.checkError?' · 확인 실패: '+status.checkError:''));
 lines.push('  '+(status.updateAvailable?'새 버전이 있습니다: agentos vault update':status.latest?'최신입니다':'최신 릴리스를 아직 확인하지 않았습니다(agentos vault status --check)')+' · 자동 업데이트 '+status.settings.autoUpdate);
 if(status.job)lines.push('  마지막 작업: '+status.job.kind+' '+(status.job.from??'없음')+' → '+(status.job.to??'?')+' · '+states[status.job.state]+(status.job.state==='running'?' ('+status.job.step+')':'')+(status.job.detail?' — '+status.job.detail:''));
 if(status.backups.length)lines.push('  백업: '+status.backups.map(item=>item.name+(item.version?' ('+item.version+')':'')).join(', '));
 if(status.restartNeeded)lines.push('  ⚠ 설치한 번들을 쓰려면 Agent Vault 플러그인을 껐다 켜거나 Control을 다시 시작하세요.');
 for(const note of status.notes)lines.push('  · '+note);
 return lines;
}

interface Backend {status(check:boolean):Promise<AgentVaultUpdateStatus>;update(input:Record<string,unknown>):Promise<AgentVaultUpdateStatus>;rollback():Promise<AgentVaultUpdateStatus>;local:boolean}

async function control(home:string):Promise<Backend|null>{
 let client:ControlClient;
 try{client=(await ControlClient.forHome(home)).client;}catch{return null;}
 const backend:Backend={local:false,
  status:check=>client.call('GET','/api/cli/agent-vault'+(check?'?check=1':''),AgentVaultUpdateStatus),
  update:input=>client.call('POST','/api/cli/agent-vault/update',AgentVaultUpdateStatus,input),
  rollback:()=>client.call('POST','/api/cli/agent-vault/rollback',AgentVaultUpdateStatus,{})};
 try{await backend.status(false);return backend;}
 catch(error){if(error instanceof ControlError&&(error.code==='unreachable'||error.code==='agent_vault_plugin_off'))return null;throw error;}
}
async function direct(home:string):Promise<Backend>{
 const {PrivateStore}=await import('../../apps/control/src/config.ts');
 const {AgentVaultUpdater}=await import('../../apps/control/src/agent-vault-updater.ts');
 const updater=new AgentVaultUpdater({home,store:new PrivateStore(join(home,'private')),liveClients:false});
 return {local:true,
  status:check=>updater.status({check}),
  update:async input=>{await updater.apply(input,'cli');return updater.status();},
  rollback:async()=>{await updater.rollback('cli');return updater.status();}};
}

export async function vaultCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const args=[...argv];
 const take=(name:string)=>{const index=args.indexOf(name);if(index<0)return undefined;const value=args[index+1];args.splice(index,2);if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');return value;};
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const json=flag('--json'),check=flag('--check'),reinstall=flag('--reinstall'),allowDowngrade=flag('--allow-downgrade');
 const tag=take('--tag'),from=take('--from'),archive=take('--archive');
 const [action='status',...rest]=args;
 if(rest.length||!['status','update','rollback'].includes(action)){io.err(usage);return 2;}
 if(from&&archive){io.err('--from과 --archive 중 하나만 쓰세요.');return 2;}
 const backend=await control(home)??await direct(home);
 const show=(status:AgentVaultUpdateStatus)=>{io.out(json?JSON.stringify(status,null,2):vaultStatusText(status).join('\n'));};
 if(backend.local&&!json&&action!=='status')io.out('Control이 응답하지 않아(또는 Agent Vault 플러그인이 꺼져 있어) 이 터미널에서 직접 '+(action==='update'?'업데이트':'되돌리기')+'합니다.');
 if(action==='status'){show(await backend.status(check));return 0;}
 let status=action==='update'
  ?await backend.update({...tag?{tag}:{},...from?{from:resolve(from)}:{},...archive?{archive:resolve(archive)}:{},...reinstall?{reinstall}:{},...allowDowngrade?{allowDowngrade}:{}})
  :await backend.rollback();
 // Through Control the job runs in the background: follow it (at most 10 minutes).
 const started=status.job?.id;
 for(let waited=0;!backend.local&&status.job?.state==='running'&&waited<600;waited++){
  if(!json&&waited%5===0)io.out('… '+status.job.step);
  await sleep(1000);
  status=await backend.status(false);
 }
 show(status);
 const job=status.job;
 if(!job||job.id!==started&&!backend.local)return 1;
 return job.state==='succeeded'?0:1;
}
