import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import type {DevHostService} from './dev-hosts.ts';
import {relayEnvironment} from './git-relay.ts';
import {maskRelay,relayNotes,type GitSourceService} from './git-sources.ts';
import type {GitExec} from './native-agent-tools.ts';
import type {NativeRunContext} from './native-requester.ts';

/*
 * The agent side of Git 소스 (git-sources.ts, docs/git-sources.md):
 *  - exec (native-agent-tools.ts): a command that mentions git gets a relay session (git-relay.ts) — git config sending the registered
 *    hosts to the relay, its capability revoked when the command ends. On a development computer the relay is reached through a
 *    remote forward on the shared SSH connection, for sources the owner allowed there. The command never holds a token or key.
 *  - git_sources (read): the registered hosts, their scopes and protected branches — never a credential, never a key path.
 *  - Owner's and managers' runs only, and not after a message from anyone else was steered in (a prompt injection must not reach the
 *    owner's repositories): run-policy.ts ownerTools hides git_sources from others; gitForRun gives them no session.
 */

const text=(value:string,details:Record<string,unknown>|null=null)=>({content:[{type:'text' as const,text:value}],details});
const trusted=(run:NativeRunContext)=>{const role=run.runRole?.();if(role!=='owner'&&role!=='manager')return false;return run.authority().taintedBy===undefined;};
const GitSourcesInput=z.object({}).strict();

/** Relay sessions of one run's exec calls (undefined: the run may not use the owner's Git credentials at all). */
export function gitForRun(service:GitSourceService,devHosts:DevHostService|undefined,run:NativeRunContext):GitExec|undefined{
 if(!trusted(run))return undefined;
 return {
  open:async alias=>{
   if(!trusted(run))return null;
   const session=await service.session({label:alias??'local',remote:alias!==undefined,sessionId:run.sessionId,runId:run.runId,role:run.runRole?.()??null});
   if(!session)return null;
   try{
    let httpPort=session.httpPort,sshPort=session.sshPort;
    if(alias!==undefined){
     if(!devHosts)throw new AppError('invalid_input','개발 컴퓨터가 연결되어 있지 않습니다.',422);
     await devHosts.reconcile?.();devHosts.require(alias);
     [httpPort=0,sshPort=0]=await devHosts.connections.forward(alias,[session.httpPort,session.sshPort]);devHosts.require(alias);
    }
    const httpBase='http://127.0.0.1:'+httpPort;
    return {env:relayEnvironment({httpBase,sshPort,cap:session.cap,sources:session.sources}),mask:value=>maskRelay(value,session,httpBase),notes:()=>relayNotes(session.events),close:()=>session.revoke()};
   }catch(error){session.revoke();throw error;}
  },
 };
}

export function gitSourcesTool(service:GitSourceService,run:NativeRunContext):AgentTool{
 return {
  name:'git_sources',label:'git_sources',executionMode:'sequential',replay:'never',
  description:'Git hosts the owner registered (GitHub, GitLab, self-hosted GitLab, Gitea …): host, allowed repositories, protected branches. Plain git clone/pull/push/fetch in exec to these hosts authenticates by itself — never ask for, print or configure a token or key.',
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(GitSourcesInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();GitSourcesInput.parse(args??{});
   if(!trusted(run))throw new AppError('forbidden','Git 소스는 소유자·관리자의 실행에서만 쓸 수 있습니다.',403);
   const items=await service.usable();
   if(!items.length)return text('No Git host is registered. The owner adds them in 설정 › Git 소스 (or `agentos git add`). Public repositories still work without one.',{sources:0});
   const lines=items.map(item=>'- '+item.name+' ('+item.kindLabel+', '+item.host+(item.method==='ssh'&&item.ssh?', ssh '+item.ssh.user+'@'+item.ssh.hostname+(item.ssh.port!==22?':'+item.ssh.port:''):'')+')'
    +'\n  repositories: '+(item.scopes.length?item.scopes.join(', '):'all the credential can reach')
    +'\n  protected branches (push refused; push a branch and open a PR/MR): '+(item.protectedBranches.length?item.protectedBranches.join(', '):'none')
    +(item.allowDevHosts?'\n  also on development computers (exec host)':''));
   return text(items.length+' Git host'+(items.length>1?'s':'')+' registered. Use ordinary URLs ('+(items[0]!.method==='ssh'&&items[0]!.ssh?'git@'+items[0]!.ssh.hostname+':org/repo.git':items[0]!.host+'/org/repo.git')+'); AgentOS adds the authentication. A refused request is explained in a [AgentOS git] line of the exec output.\n'+lines.join('\n'),{sources:items.length});
  },
 };
}

/** Prompt line: how many hosts are registered (the list itself is git_sources' answer). */
export function gitSourcesPromptLine(count:number):string{
 return count?'\nGit hosts: '+count+' registered by the owner (git_sources). git clone/pull/push to them authenticates through AgentOS; never handle tokens or keys yourself. Clone with --depth 1 unless you need history.':'';
}
export interface GitAuthHook {forRun(run:NativeRunContext):GitExec|undefined}
/** Wiring (main.ts, after installDevHosts): exec's relay sessions, git_sources and the prompt line. */
export function installGitSources(agent:{gitAuth:GitAuthHook|undefined;runTools:(run:NativeRunContext)=>AgentTool[];extraGuide:(role:NativeRole)=>string},service:GitSourceService,devHosts?:DevHostService){
 agent.gitAuth={forRun:run=>gitForRun(service,devHosts,run)};
 const before=agent.runTools;
 agent.runTools=run=>[...before(run),gitSourcesTool(service,run)];
 const guide=agent.extraGuide;
 agent.extraGuide=role=>guide(role)+gitSourcesPromptLine(service.relaySources().length);
}
