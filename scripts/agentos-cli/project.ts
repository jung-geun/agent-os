import {readFile} from 'node:fs/promises';
import {z} from 'zod';
import {ProjectDiscordView,ProjectList,ProjectRunSettings,ProjectRunSettingsView,projectDiscordState} from '@agent-os/contracts/projects';
import {ProjectTodo,ProjectTodoDetail,ProjectTodoList,projectTodoPriorityLabels,projectTodoStateLabels,type ProjectTodoActor} from '@agent-os/contracts/project-todos';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';
import {commandArgs} from './argv.ts';
import {projectSessions,sessionLines,startupWorkspace} from './workspace-project.ts';

/*
 * `agentos project`: the projects and their shared TODO boards (apps/control/src/project-todos.ts) from the terminal, through the CLI
 * routes (/api/cli/projects*, owner CLI token on the loopback). The owner's changes are recorded as "소유자 (CLI)".
 *   list · todo PROJECT [list] [--filter open|all|closed|blocked…] · todo PROJECT show N · todo PROJECT add 제목 [--detail 설명] [--priority low|normal|high]
 *   todo PROJECT done N [결과] · todo PROJECT cancel N [이유] · todo PROJECT reopen N · todo PROJECT assign N none|orchestrator|owner|<대화 ID> · todo PROJECT comment N 내용
 */
const usage='사용법: agentos project list [--json] | project here [--no-create] [--json] | project sessions PROJECT [--json] | project discord PROJECT [CHANNEL_ID|none] [--json] | project discord PROJECT thread SESSION_ID | project todo PROJECT [list] [--filter open|all|closed|blocked] [--json] | todo PROJECT show N | todo PROJECT add 제목 [--detail 설명] [--priority low|normal|high]'
 +' | todo PROJECT done N [결과] | todo PROJECT cancel N [이유] | todo PROJECT reopen N | todo PROJECT assign N none|orchestrator|owner|<대화 ID> | todo PROJECT comment N 내용';
const who=(actor:ProjectTodoActor|null)=>!actor?'-':actor.kind==='orchestrator'?'오케스트레이터':actor.kind==='owner'?actor.label:actor.label.slice(0,40);
export function todoLines(items:readonly ProjectTodo[]):string[]{
 if(!items.length)return ['항목이 없습니다.'];
 return items.map(item=>['#'+item.number,'['+projectTodoStateLabels[item.state]+']',item.priority==='normal'?'':'('+projectTodoPriorityLabels[item.priority]+')',item.title,'담당 '+who(item.assignee),'발의 '+who(item.proposedBy)].filter(Boolean).join('  '));
}

export async function projectCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const {args,take,flag}=commandArgs(argv);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const json=flag('--json'),filter=take('--filter'),detail=take('--detail'),priority=take('--priority');
 const [area='list',...rest]=args;
 const {client}=await ControlClient.forHome(home);
 const print=(value:unknown,lines:string[])=>io.out(json?JSON.stringify(value,null,2):lines.join('\n'));
 if(area==='list'||area==='ls'){
  if(rest.length){io.err(usage);return 2;}
  const list=await client.call('GET','/api/cli/projects',ProjectList);
  print(list.items,list.items.length?list.items.map(item=>[item.slug,item.name,'['+item.state+']','TODO '+item.openTodos+'건 열림','Discord: '+projectDiscordState(item.discord).state].join('  ')):['프로젝트가 없습니다.']);
  return 0;
 }
 // `project here`: the project of the current folder and its conversations from here (the workspace spine, workspace-project.ts).
 if(area==='here'){
  const found=await startupWorkspace(client,{create:!flag('--no-create')});
  print(found,found.kind==='project'?['프로젝트 "'+found.project.name+'" ('+found.project.slug+')'+(found.created?' — 새로 만들었습니다':'')+' · 폴더 '+found.workspace.root+(found.project.lastHarness?' · 마지막 하니스 '+found.project.lastHarness:''),...sessionLines(found.sessions)]
   :found.kind==='neutral'?['이 폴더는 프로젝트가 아닙니다 ('+found.reason+').'+(found.detail?' '+found.detail:'')]
   :found.kind==='ambiguous'?['이 폴더('+found.root+')를 작업 폴더로 쓰는 프로젝트가 여럿입니다. 하나를 골라 연결해야 합니다:',...found.candidates.map(item=>'  '+item.slug+'  '+item.name)]
   :found.kind==='unbound'?['이 폴더('+found.root+')는 어느 프로젝트에도 연결되어 있지 않습니다.'+(found.remote?' Control과 다른 컴퓨터의 폴더라 자동으로 만들지 않습니다.':'')]
   :['Control에서 프로젝트를 확인하지 못했습니다: '+found.detail]);
  return found.kind==='unavailable'?1:0;
 }
 if(area==='settings'){
  if(rest.length<1||rest.length>2){io.err('사용법: agentos project settings PROJECT [설정.json]');return 2;}
  const path='/api/cli/projects/'+encodeURIComponent(rest[0]!)+'/run-settings';
  const saved=rest[1]?await client.call('PUT',path,ProjectRunSettingsView,ProjectRunSettings.parse(JSON.parse(await readFile(rest[1],'utf8')))):await client.call('GET',path,ProjectRunSettingsView);
  io.out(JSON.stringify(saved,null,2));return 0;
 }
 // `project discord`: which Discord channel is the project's main conversation (docs/orchestrators.md §14).
 if(area==='discord'){
  const [project,action,session]=rest;
  if(!project||rest.length>3||(action==='thread')!==(typeof session==='string')){io.err('사용법: agentos project discord PROJECT [CHANNEL_ID|none] | agentos project discord PROJECT thread SESSION_ID');return 2;}
  const path='/api/cli/projects/'+encodeURIComponent(project)+'/discord';
  if(action==='thread'){
   const opened=await client.call('POST',path+'/thread',z.object({threadId:z.string(),created:z.boolean()}),{sessionId:session});
   print(opened,[(opened.created?'Discord 스레드로 열었습니다: ':'이미 열려 있는 스레드입니다: ')+opened.threadId]);
   return 0;
  }
  if(action){
   const changed=await client.call('POST',path,z.object({message:z.string()}).loose(),{channel:action});
   print(changed,[changed.message]);
   return 0;
  }
  const view=await client.call('GET',path,ProjectDiscordView);
  print(view,[(view.connected?'연결됨: ':'연결 안 됨: ')+view.state,...view.problem?['⚠️ '+view.problem]:[],
   ...view.channels.length?['고를 수 있는 채널 (agentos project discord '+project+' CHANNEL_ID):',...view.channels.map(item=>'  '+item.id+'  #'+item.name+'  '+(item.guildName??item.guildId)+(item.category?' / '+item.category:'')+(item.projectName?'  [프로젝트 "'+item.projectName+'"에서 사용 중]':!item.usable?'  [Discord 설정에서 허용 필요]':item.requireMention?'  [멘션 필요]':''))]:[],
   ...view.conversations.length?['작업 대화 (agentos project discord '+project+' thread SESSION_ID):',...view.conversations.map(item=>'  '+item.id+'  '+item.title+(item.threadId?'  → 스레드 '+item.threadId:''))]:[]]);
  return 0;
 }
 if(area==='sessions'){
  if(rest.length!==1){io.err(usage);return 2;}
  const list=await projectSessions(client,rest[0]!);
  print(list,['프로젝트 "'+list.project.name+'" 대화 '+list.items.length+'개'+(list.project.lastHarness?' · 마지막 하니스 '+list.project.lastHarness:''),...list.items.length?sessionLines(list.items):['대화가 없습니다.']]);
  return 0;
 }
 if(area!=='todo'&&area!=='todos'){io.err(usage);return 2;}
 const [project,action='list',...more]=rest;
 if(!project){io.err(usage);return 2;}
 const base='/api/cli/projects/'+encodeURIComponent(project)+'/todos';
 const one=(value:string|undefined)=>{if(!value||!/^#?\d+$/.test(value))throw new Error('항목 번호(N)가 필요합니다.');return value.replace('#','');};
 if(action==='list'||action==='ls'){
  const list=await client.call('GET',base+(filter?'?filter='+encodeURIComponent(filter):''),ProjectTodoList);
  const c=list.counts;
  print(list,['프로젝트 "'+list.project.name+'" TODO — 열림 '+c.open+' · 맡음 '+c.claimed+' · 진행 중 '+c.in_progress+' · 막힘 '+c.blocked+' · 완료 '+c.done+' · 취소 '+c.cancelled,...todoLines(list.items)]);
  return 0;
 }
 if(action==='show'){
  const found=await client.call('GET',base+'/'+one(more[0]),ProjectTodoDetail);
  print(found,[...todoLines([found.todo]),...found.todo.detail?[found.todo.detail]:[],...found.todo.result?['결과: '+found.todo.result]:[],'기록:',...found.history.map(entry=>'- '+entry.at.slice(0,16).replace('T',' ')+'  '+who(entry.actor)+'  '+entry.action+(entry.note?': '+entry.note:''))]);
  return 0;
 }
 if(action==='add'){
  const title=more.join(' ').trim();
  if(!title){io.err('사용법: agentos project todo PROJECT add 제목 [--detail 설명] [--priority low|normal|high]');return 2;}
  const made=await client.call('POST',base,ProjectTodo,{title,...detail?{detail}:{},...priority?{priority}:{}});
  print(made,['추가했습니다: '+todoLines([made])[0]]);
  return 0;
 }
 const change:Record<string,unknown>|null=action==='done'?{state:'done',...more.slice(1).join(' ').trim()?{result:more.slice(1).join(' ').trim()}:{}}
  :action==='cancel'?{state:'cancelled',...more.slice(1).join(' ').trim()?{result:more.slice(1).join(' ').trim()}:{}}
  :action==='reopen'?{state:'open'}
  :action==='assign'?(more[1]?{assignee:more[1]}:null)
  :action==='comment'?(more.slice(1).join(' ').trim()?{comment:more.slice(1).join(' ').trim()}:null):null;
 if(!change){io.err(usage);return 2;}
 const changed=await client.call('POST',base+'/'+one(more[0]),z.object({todo:ProjectTodo}).loose(),change);
 print(changed,['바꿨습니다: '+todoLines([changed.todo])[0]]);
 return 0;
}
