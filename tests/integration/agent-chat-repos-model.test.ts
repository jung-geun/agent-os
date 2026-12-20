import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {NativeWorktreeInfo,type NativeRun} from '@agent-os/contracts/native-agent';
import {agentWorktree,avatarLetter,avatarTone,avatarTones,dirtyCount,findTree,readRepoState,repoGroups,RepoList,repoTotal,treeSummary,worktreeName} from '../../apps/web/src/agent-chat-repos-model.ts';
import {taskWorktree} from '../../apps/web/src/agent-chat-tasks.ts';
import {WorktreeLine} from '../../apps/web/src/agent-chat-worktree.tsx';
import {buildRunTree,consoleHistoryReducer,type RunView} from '../../apps/web/src/task-console-model.ts';

// The 저장소 section's model (agent-chat-repos-model.ts): reading the list leniently, grouping, the avatar, and the worktree chips
// (↓ behind, uncommitted) that come from the list instead of the `run.worktree` event.
const tree=(id:string,patch:Record<string,unknown>={})=>({id,path:'/w/'+id,name:id,branch:'main',detached:false,head:'abcdef01',upstream:null,ahead:null,behind:null,against:null,dirty:0,untracked:0,compare:null,...patch});
const repo=(id:string,host:string,patch:Record<string,unknown>={})=>({...tree(id),host,git:true,lastCommit:null,sources:['workspace'],worktrees:[],worktreesTruncated:false,...patch});
const session='22222222-2222-4222-8222-222222222222';
const list=RepoList.parse({generatedAt:'2026-12-20T00:00:00.000Z',truncated:false,
 hosts:[{id:'local',label:'이 컴퓨터',kind:'local',online:true,loading:false},{id:'devbox',label:'개발 서버',kind:'dev',online:false,loading:false,error:'연결하지 못했습니다.'},{id:'idle',label:'빈 서버',kind:'dev',online:true,loading:false},{id:'slow',label:'느린 서버',kind:'dev',online:true,loading:true}],
 repos:[repo('alpha','local',{upstream:'origin/main',ahead:2,behind:1,against:'upstream',dirty:1,untracked:2,compare:{ref:'origin/main',label:'origin/main',kind:'upstream'},worktrees:[
  {...tree('wt-agent',{branch:'agentos/fix-1a2b3c4d',ahead:2,behind:3,against:'base',dirty:1,untracked:1,compare:{ref:'abcdef012345',label:'기준 abcdef0',kind:'base'}}),copy:false,missing:false,agent:{sessionId:session,parentSessionId:'p',title:'로그인 고치기',state:'active'}},
  {...tree('wt-plain',{branch:'feat/x',ahead:1,behind:8,against:'main',compare:{ref:'main',label:'main',kind:'main'}}),copy:false,missing:false,agent:null}]}),
  repo('beta','orphan-host')]});

describe('repository list model',()=>{
 it('reads a list from a newer or an older server: unknown fields are kept out of the way, missing ones get defaults',()=>{
  const newer=RepoList.parse({generatedAt:'x',hosts:[{id:'local',label:'이 컴퓨터',kind:'local',online:true,loading:false,region:'new'}],truncated:false,futureField:{a:1},
   repos:[{...repo('r','local'),stash:3,against:'something-new',worktrees:[{...tree('w'),copy:false,missing:false,agent:null,locked:true}]}]});
  expect(newer.repos[0]).toMatchObject({name:'r',against:'something-new'});expect(newer.repos[0]!.worktrees).toHaveLength(1);
  const older=RepoList.parse({repos:[{id:'r',path:'/r',name:'r',host:'local'}]});
  expect(older).toMatchObject({hosts:[],truncated:false});
  expect(older.repos[0]).toMatchObject({branch:null,ahead:null,behind:null,dirty:null,git:true,worktrees:[],lastCommit:null});
  // A repository whose computer is not in `hosts` still gets a group.
  expect(repoGroups(older).map(group=>[group.host.id,group.repos.length])).toEqual([['local',1]]);
  expect(repoGroups(undefined)).toEqual([]);expect(repoTotal(undefined)).toBe(0);
  // A list that cannot be read at all is an empty one (the section is hidden), never an error in the sidebar.
  expect(RepoList.parse({repos:[{name:'no id'}]}).repos).toEqual([]);expect(RepoList.parse({repos:'x',hosts:3}).repos).toEqual([]);
 });
 it('groups by computer in the server\'s order; a computer without repositories shows only when unreachable or still read',()=>{
  expect(repoGroups(list).map(group=>[group.host.label,group.repos.map(item=>item.name)])).toEqual([['이 컴퓨터',['alpha']],['개발 서버',[]],['느린 서버',[]],['orphan-host',['beta']]]);
  expect(repoTotal(list)).toBe(2);
 });
 it('avatar: the first letter, and a fill that depends only on the name',()=>{
  expect(avatarLetter('palimpsest')).toBe('P');expect(avatarLetter('.dotfiles')).toBe('D');expect(avatarLetter('한글저장소')).toBe('한');expect(avatarLetter('--')).toBe('?');expect(avatarLetter('9lives')).toBe('9');
  const names=['palimpsest','afterglow','agentos-next','infra-notes','openstack-afterglow','docs','web','api','tools','x'];
  for(const name of names){const tone=avatarTone(name);expect(tone).toBe(avatarTone(name));expect(Number.isInteger(tone)&&tone>=0&&tone<avatarTones).toBe(true);}
  expect(new Set(names.map(avatarTone)).size).toBeGreaterThanOrEqual(4);
 });
 it('summaries, counts and lookups',()=>{
  const alpha=list.repos[0]!,[agent,plain]=alpha.worktrees as [typeof alpha.worktrees[0],typeof alpha.worktrees[0]];
  expect(dirtyCount(alpha)).toBe(3);expect(dirtyCount(RepoList.parse({repos:[{id:'r',path:'/r',name:'r',host:'local'}]}).repos[0]!)).toBeNull();
  expect(treeSummary(alpha)).toBe('브랜치 main · 원격 추적 브랜치(origin/main)보다 2커밋 앞섬 · 원격 추적 브랜치(origin/main)보다 1커밋 뒤처짐 · 커밋하지 않은 변경 3개 (새 파일 2)');
  expect(treeSummary(plain)).toBe('브랜치 feat/x · 원본 작업 트리(main)보다 1커밋 앞섬 · 원본 작업 트리(main)보다 8커밋 뒤처짐');
  expect(treeSummary(agent)).toContain('시작한 커밋보다 2커밋 앞섬');
  expect(worktreeName(agent)).toBe('로그인 고치기');expect(worktreeName(plain)).toBe('wt-plain');
  expect(findTree(list,'alpha')).toMatchObject({tree:{id:'alpha'},repo:{id:'alpha'},host:{id:'local'}});
  expect(findTree(list,'wt-plain')).toMatchObject({tree:{id:'wt-plain'},repo:{id:'alpha'}});
  expect(findTree(list,'gone')).toBeNull();expect(findTree(list,null)).toBeNull();expect(findTree(undefined,'alpha')).toBeNull();
  expect(agentWorktree(list,session)?.id).toBe('wt-agent');expect(agentWorktree(list,'other','/w/wt-plain')?.id).toBe('wt-plain');expect(agentWorktree(list,'other')).toBeNull();expect(agentWorktree(undefined,session)).toBeNull();
 });
 it('remembers the fold state, and reads anything else as open',()=>{
  expect(readRepoState(null)).toEqual({open:true,folded:[]});expect(readRepoState('not json')).toEqual({open:true,folded:[]});expect(readRepoState('"x"')).toEqual({open:true,folded:[]});
  expect(readRepoState(JSON.stringify({open:false,folded:['a',1,'b']}))).toEqual({open:false,folded:['a','b']});
  expect(readRepoState(JSON.stringify({open:'no'}))).toEqual({open:true,folded:[]});
 });
});

describe('worktree chips of a sub-agent card: ↓ behind and uncommitted work',()=>{
 const at=(second:number)=>new Date(Date.UTC(2026,11,20,0,0,second)).toISOString();
 const row=(id:string,patch:Partial<NativeRun>):NativeRun=>({id,sessionId:'11111111-1111-4111-8111-111111111111',parentRunId:null,role:'main',prompt:'p',state:'running',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:at(0),startedAt:at(0),finishedAt:null,attachments:[],...patch});
 const info=(patch:Partial<NativeWorktreeInfo>={}):NativeWorktreeInfo=>({mode:'git',state:'active',branch:'agentos/fix-1a2b3c4d',dir:'/w/wt-agent',repo:'/w/alpha',base:'abcdef012345',snapshot:false,files:3,insertions:10,deletions:2,commits:[{sha:'0123456789ab',subject:'fix'}],...patch});
 function child(payload:NativeWorktreeInfo):RunView{
  const main='33333333-3333-4333-8333-333333333333',run='44444444-4444-4444-8444-444444444444';
  const runs=[row(main,{}),row(run,{sessionId:session,parentRunId:main,role:'coding'})];
  const events=[{seq:1,sessionId:session,runId:run,parentRunId:main,role:'coding' as const,type:'run.worktree' as const,payload:{...payload},at:at(1)}];
  const detail={session:{id:'11111111-1111-4111-8111-111111111111',title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at(0),updatedAt:at(0)},runs,events,lastSeq:1,truncated:false};
  return buildRunTree(consoleHistoryReducer(null,{type:'snapshot',detail:detail as never})!)[0]!.children[0]!;
 }
 it('the event schema is unchanged and strict, so the live state is read from the repository list instead',()=>{
  // An older console refuses a `run.worktree` payload with fields it does not know (and then shows no worktree line at all).
  expect(NativeWorktreeInfo.safeParse(info()).success).toBe(true);
  expect(NativeWorktreeInfo.safeParse({...info(),behind:3}).success).toBe(false);
  expect(NativeWorktreeInfo.safeParse({...info(),dirty:1}).success).toBe(false);
 });
 it('adds ↓ and 미커밋 between the files and the base while the worktree exists; nothing without the list or once merged or removed',()=>{
  const view=child(info());
  expect(taskWorktree(view)!.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','base']);
  expect(taskWorktree(view,null)!.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','base']);
  const live=taskWorktree(view,{behind:3,dirty:1,untracked:1,against:'main',compareLabel:'dev'})!;
  expect(live.chips.map(chip=>[chip.kind,chip.label])).toEqual([['branch','agentos/fix-1a2b3c4d'],['commits','↑1 커밋'],['files','3파일'],['behind','↓3 뒤처짐'],['dirty','미커밋 2'],['base','기준 abcdef0']]);
  expect(live.chips.find(chip=>chip.kind==='behind')!.title).toContain('원본(dev)이 갈라진 뒤 3커밋 앞서 나갔습니다');
  expect(taskWorktree(view,{behind:0,dirty:0,untracked:0})!.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','base']);
  expect(taskWorktree(view,{behind:null,dirty:null,untracked:null})!.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','base']);
  expect(taskWorktree(child(info({state:'finished'})),{behind:2,dirty:0,untracked:0})!.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','behind','base']);
  for(const state of ['merged','removed'] as const)expect(taskWorktree(child(info({state})),{behind:3,dirty:1,untracked:1})!.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','base','state']);
 });
 it('the card renders without a query client (another window, a test): the chips of the event only',()=>{
  const html=renderToStaticMarkup(createElement(WorktreeLine,{view:child(info()),onOpen:()=>undefined}));
  expect(html).toContain('agentos/fix-1a2b3c4d');expect(html).toContain('↑1 커밋');
  expect(html).not.toContain('뒤처짐');expect(html).not.toContain('미커밋');
 });
});
