import {z} from 'zod';
import {defaultProtectedBranches,GitHostKeys,GitSourceList,GitSourceView,gitSourceKindInfo,gitSourceKinds,type GitSourceKind} from '@agent-os/contracts/git-sources';
import type {Modals} from './tui-app.ts';
import type {ControlClient} from './client.ts';
import {sourceDetail} from './git.ts';

/*
 * `/git` in the agent TUI (docs/tui.md, docs/git-sources.md): the registered Git hosts in a list; choosing one tests, rotates the token
 * or removes it; "새 Git 소스" walks through kind → name → host → token (drawn as dots) or SSH key with its host key → repositories.
 * Through the same CLI routes as `agentos git`; nothing typed here is echoed or kept by the TUI.
 */
const base='/api/cli/git-sources',at=(id:string)=>base+'/'+encodeURIComponent(id);
const Removed=z.object({removed:z.literal(true)}).loose();
const list=(value:string)=>value.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean);

/** Runs the flow; returns the text to show beside the conversation when it ended (null: cancelled). */
export async function gitSourcesFlow(modal:Modals,client:ControlClient):Promise<string|null>{
 const current=await client.call('GET',base,GitSourceList);
 const items=[...current.items.map(item=>({label:item.name+' · '+item.kindLabel,detail:item.host+' · '+(item.usable?'사용 가능':'준비 안 됨')})),{label:'＋ 새 Git 소스 등록',detail:'GitHub · GitLab(자체 호스팅) · Gitea · Bitbucket · 기타'}];
 const chosen=await modal.choose({title:'Git 소스',body:['에이전트의 git clone·pull·push를 AgentOS가 대신 인증합니다. 토큰·키는 에이전트에게 보이지 않습니다.'],items});
 if(chosen===null)return null;
 const source=current.items[chosen];
 if(!source)return add(modal,client);
 const action=await modal.choose({title:source.name,body:sourceDetail(source),items:[{label:'연결 시험'},...source.method==='token'?[{label:'토큰 교체'}]:[],{label:'삭제'}]});
 if(action===null)return null;
 const label=[ '연결 시험',...source.method==='token'?['토큰 교체']:[],'삭제'][action];
 if(label==='연결 시험'){
  const repo=await modal.prompt({title:'연결 시험',body:['저장소 주소를 넣으면 git ls-remote까지 시험합니다 (비우면 인증만).']});if(repo===null)return null;
  return sourceDetail(await client.call('POST',at(source.id)+'/test',GitSourceView,repo.trim()?{repo:repo.trim()}:{})).join('\n');
 }
 if(label==='토큰 교체'){
  const token=await modal.prompt({title:'새 토큰',body:[gitSourceKindInfo[source.kind].tokenHelp],secret:true});if(!token?.trim())return null;
  return sourceDetail(await client.call('POST',at(source.id)+'/token',GitSourceView,{token:token.trim()})).join('\n');
 }
 if(!await modal.confirm({title:'삭제',body:[source.name+'을(를) 지웁니다. 저장된 토큰·AgentOS가 만든 키도 함께 지워집니다.'],action:'삭제'}))return null;
 await client.call('DELETE',at(source.id),Removed);
 return source.name+' 삭제했습니다.';
}

async function add(modal:Modals,client:ControlClient):Promise<string|null>{
 const kindIndex=await modal.choose({title:'종류',items:gitSourceKinds.map(kind=>({label:gitSourceKindInfo[kind].label,detail:gitSourceKindInfo[kind].host??'주소를 직접 입력'}))});
 if(kindIndex===null)return null;
 const kind=gitSourceKinds[kindIndex] as GitSourceKind,info=gitSourceKindInfo[kind];
 const name=await modal.prompt({title:'이름',body:['목록에 보일 이름'],initial:info.label});if(name===null)return null;
 let host:string|undefined;
 if(!info.host){const typed=await modal.prompt({title:'호스트 주소',body:['예: https://gitlab.example.com']});if(!typed?.trim())return null;host=typed.trim();}
 const method=await modal.choose({title:'인증 방식',items:[{label:'토큰 (HTTPS)',detail:info.tokenHelp},{label:'SSH 키',detail:'AgentOS가 새 키를 만들고 공개 키를 보여 줍니다'}]});
 if(method===null)return null;
 const scopes=await modal.prompt({title:'허용 저장소',body:['쉼표로 구분 (예: my-org, team/app). 비우면 인증 정보가 닿는 전부.']});if(scopes===null)return null;
 const branches=await modal.prompt({title:'보호 브랜치',body:['에이전트가 push할 수 없는 브랜치 (쉼표로 구분, 비우면 없음)'],initial:defaultProtectedBranches.join(', ')});if(branches===null)return null;
 const body:Record<string,unknown>={kind,name:name.trim()||info.label,...host?{host}:{},scopes:list(scopes),protectedBranches:list(branches)};
 if(method===0){
  const token=await modal.prompt({title:'토큰',body:[info.tokenHelp,'입력은 점으로 보입니다. keychain:서비스/계정 · op://… · env:이름 · file:/경로 참조도 됩니다.'],secret:true});
  if(!token?.trim())return null;
  return sourceDetail(await client.call('POST',base,GitSourceView,{...body,method:'token',token:token.trim()})).join('\n');
 }
 const hostname=new URL(host??info.host!).hostname;
 const portText=await modal.prompt({title:'SSH 포트',body:[hostname],initial:'22'});if(portText===null)return null;
 const port=Number(portText)||22;
 const keys=await client.call('POST',base+'/host-keys',GitHostKeys,{host:hostname,port});
 const pick=await modal.choose({title:'호스트 키 확인',body:['제공자가 공개한 지문과 같은 것을 고르세요 (다르면 Esc).'],items:keys.keys.map(key=>({label:key.fingerprint,detail:key.type}))});
 if(pick===null)return null;
 const created=await client.call('POST',base,GitSourceView,{...body,method:'ssh',keySource:'generated',sshPort:port,confirmHostKey:keys.keys[pick]!.fingerprint});
 return sourceDetail(created).join('\n');
}
