import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {isSideCommand,nativeCommands,parseNativeCommand,type NativeEffortSetting,type NativeModelChoice,type NativeModelProvider,type NativeSideAnswer} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const STRANGER='777000777',ROOM='6161616161';

/** Answers side commands itself and every other message with a line of its own. */
class Agent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 readonly sides:{channel:'discord';externalRef:string;message:string}[]=[];
 sideGate:Promise<void>|undefined;
 /** What `/model <value>` set for the conversation ('default' follows the default), and what `/effort <level>` set. */
 model='default';
 effort:NativeEffortSetting='auto';
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){
  this.submits.push(input);
  const value=/^\/model (\S+)$/.exec(input.message)?.[1];
  if(value&&choices.some(choice=>choice.value===value))this.model=value;
  const level=/^\/effort (\S+)$/.exec(input.message)?.[1];
  if(level)this.effort=level as NativeEffortSetting;
  return {runId:randomUUID(),state:'queued' as const,position:0};
 }
 async completion(){const message=this.submits.at(-1)!.message;return {state:'succeeded' as const,finalText:message.startsWith('/effort ')?'추론 강도를 바꿨습니다.':'답: '+message,errorMessage:null,question:null};}
 async side(input:{channel:'discord';externalRef:string;message:string}):Promise<NativeSideAnswer|null>{
  const command=parseNativeCommand(input.message);
  if(!command||!isSideCommand(command))return null;
  this.sides.push(input);
  await this.sideGate;
  // `/model` alone comes with the choices of the model form, like NativeAgentService answers it.
  if(command.name==='model'&&!command.args)return {command:'model',text:'이 대화의 모델: '+this.model+'\n기본 모델: Claude Opus 5.5\n\n(목록)',choices:choices.map(choice=>({...choice,current:choice.value===this.model})),
   providers:providers.map(provider=>({...provider,current:this.model.startsWith(provider.value+'/'),models:provider.models.map(choice=>({...choice,current:choice.value===this.model}))})),
   effort:{setting:this.effort,effective:this.effort==='auto'?'medium':this.effort,supported:['off','low','medium','high'],reasoning:true}};
  return {command:command.name,text:'곁: '+input.message};
 }
}
const choices:NativeModelChoice[]=[
 {value:'default',label:'기본 모델 따르기',group:'',description:'지금 기본: Claude Opus 5.5 · Claude · 계정 2개',current:true},
 {value:'anthropic/claude-opus-5-5',label:'Claude Opus 5.5',group:'Claude · 계정 2개',description:'Claude · 계정 2개 · claude-opus-5-5',current:false},
 {value:'openai-codex/gpt-6.1-sol',label:'GPT-6.1 Sol',group:'Codex',description:'Codex · gpt-6.1-sol',current:false},
];
// The two-step form: each provider with only its own models.
const providers:NativeModelProvider[]=[
 {value:'anthropic',label:'Claude · 계정 2개',description:'모델 2개 · 계정 2개 자동 분산',current:false,models:[choices[1]!,{value:'anthropic/claude-sonnet-5-5',label:'Claude Sonnet 5.5',group:'Claude · 계정 2개',description:'claude-sonnet-5-5',current:false}]},
 {value:'openai-codex',label:'Codex',description:'모델 1개',current:false,models:[choices[2]!]},
];
type Form={content:string;components:{type:number;components:{type:number;custom_id:string;label?:string;placeholder?:string;options?:{label:string;value:string;description?:string;default?:boolean;emoji?:{name:string}}[]}[]}[]};

describe('Discord slash commands',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:Agent,service:DiscordChannelService,problems:string[];
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-commands-'));store=new PrivateStore(directory);await store.initialize();
  agent=new Agent();problems=[];
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string,limit=250)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const settle=()=>new Promise(resolve=>setTimeout(resolve,250));
 const callbacksOf=(id:string)=>discord.callbacks.filter(item=>item.id===id);
 const editsOf=(id:string)=>discord.webhooks.filter(item=>item.token==='ctok-'+id||item.token==='itok-'+id);

 it('registers the agent commands globally on READY, and not again after a reconnect or restart with the same set',async()=>{
  await until(()=>discord.commandSets.length===1,'registration');
  const {application,body}=discord.commandSets[0]!;
  expect(application).toBe(BOT);
  const list=body as {name:string;type:number;description:string;contexts:number[];integration_types:number[];options?:{name:string;required?:boolean;name_localizations?:Record<string,string>;choices?:{value:string}[]}[]}[];
  // `/voice on|off`, `/pairing` and `/retry` exist only in chat channels (discord-voice.ts, channel-pairing.ts, chat-retry.ts); every other command is the web's too.
  expect(list.map(item=>item.name)).toEqual([...nativeCommands.map(item=>item.name),'voice','pairing','retry','run']);
  for(const item of list){
   expect(item).toMatchObject({type:1,contexts:[0,1],integration_types:[0]});
   expect(item.description.length).toBeLessThanOrEqual(100);
   expect(item.name).toMatch(/^[a-z]+$/);
  }
  const by=(name:string)=>list.find(item=>item.name===name)!;
  // `/usages` (every provider at once) is registered beside `/usage` (this conversation).
  expect(list.map(item=>item.name)).toEqual(expect.arrayContaining(['usage','usages']));
  expect(by('usages').options).toBeUndefined();
  expect(by('btw').options).toEqual([expect.objectContaining({name:'question',name_localizations:{ko:'질문'},description:'물어볼 내용',required:true,type:3})]);
  expect(by('model').options).toEqual([expect.objectContaining({name:'value',required:false,type:3})]);
  expect(by('effort').options![0]!.choices).toBeUndefined();
  expect(by('continue').options![0]).toMatchObject({name:'note',required:false});
  expect(by('fast').options![0]!.choices!.map(item=>item.value)).toEqual(['on','off']);
  expect(by('help').options).toBeUndefined();
  // The user's own commands and skills are ONE command (a name with ":" is not a valid Discord command name, and 100 is the ceiling).
  expect(by('run').options).toEqual([expect.objectContaining({name:'name',required:true,type:3,name_localizations:{ko:'이름'}}),expect.objectContaining({name:'args',required:false,type:3})]);
  expect(list.length).toBeLessThan(100);
  // A fresh identify (invalid session) brings a new READY: the same set is not sent again.
  const identifies=discord.identifies.length;
  discord.closeSocket(4009);
  await until(()=>discord.identifies.length>identifies&&service.status().state==='ready','reconnect');
  await settle();
  // Neither is it after a restart of the service, which reads what was registered from the private store.
  await service.close();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
  await service.start();
  await until(()=>service.status().state==='ready','ready after restart');
  await settle();
  expect(discord.commandSets).toHaveLength(1);
  expect(problems).toEqual([]);
 });

 it('reports a refused registration and tries again on the next READY without dropping the connection',async()=>{
  await service.close();
  await rm(join(directory,'native-discord-commands.json'),{force:true});
  discord.refuseCommands=true;
  const before=discord.requests.filter(request=>request.method==='PUT').length;
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.start();
  await until(()=>problems.some(problem=>problem.includes('슬래시 명령')),'report');
  expect(service.status().state).toBe('ready');
  discord.refuseCommands=false;
  discord.closeSocket(4009);
  await until(()=>discord.requests.filter(request=>request.method==='PUT').length===before+2,'retry');
  await until(()=>discord.commandSets.length>=2,'registered');
 },20_000);

 it('shows a Neon plan with 실행 and 버리기, passes the press on with who pressed, and tells a refusal to the presser alone',async()=>{
  const plan={planId:randomUUID(),revision:3},pressed:unknown[]=[];let refuse=false;
  const side=agent.side.bind(agent);
  agent.side=async input=>input.message.startsWith('/neon')?{command:'neon',text:'Neon의 계획',neon:plan}:side(input);
  Object.assign(agent,{neonAction:async(input:unknown)=>{pressed.push(input);if(refuse)throw new Error('소유자·관리자만 쓸 수 있습니다.');return '보냈습니다';}});
  const id=discord.command('neon',[{name:'value',value:'로그인 개편'}]);
  await until(()=>editsOf(id).length===2,'the plan and its buttons');
  expect(callbacksOf(id)[0]!.body).toEqual({type:5,data:{flags:64}});
  const card=editsOf(id).at(-1)!.body as Form&{flags:number};
  expect(card.flags).toBe(64);expect(card.components[0]!.components.map(item=>item.label)).toEqual(['이 계획 실행','버리기']);
  const press=async(index:number,user?:string)=>{const click=discord.interact(3,'9999999',{custom_id:card.components[0]!.components[index]!.custom_id,component_type:2},user);await until(()=>callbacksOf(click).length===1,'callback');return click;};
  const run=await press(0);
  await until(()=>editsOf(run).length===1,'answer');
  expect(pressed).toEqual([{channel:'discord',externalRef:CHANNEL,userId:OWNER,action:'run',...plan}]);
  expect(editsOf(run)[0]!.body).toMatchObject({content:'보냈습니다',components:[]});
  refuse=true;const refused=await press(1);
  await until(()=>editsOf(refused).length===1,'refusal');
  expect(editsOf(refused)[0]!.body).toMatchObject({content:expect.stringContaining('소유자·관리자만'),flags:64});
  const stranger=await press(0,STRANGER);
  expect(JSON.stringify(callbacksOf(stranger)[0]!.body)).toContain('권한이 없습니다');expect(pressed).toHaveLength(2);
 },20_000);

 it('answers /btw only to the asker: an ephemeral deferral, then the side answer in the original response',async()=>{
  let open!:()=>void;agent.sideGate=new Promise<void>(resolve=>{open=resolve;});
  const id=discord.command('btw',[{name:'question',value:'지금 몇 시야?'}]);
  // Discord gets its deferral while the model is still thinking.
  await until(()=>callbacksOf(id).length===1,'deferral');
  expect(callbacksOf(id)[0]!.body).toEqual({type:5,data:{flags:64}});
  expect(editsOf(id)).toHaveLength(0);
  open();
  await until(()=>editsOf(id).length===1,'edit');
  expect(editsOf(id)[0]).toMatchObject({method:'PATCH',application:BOT,original:true,body:{content:'곁: /btw 지금 몇 시야?'}});
  // Who asked goes along (a `/resume` continues the conversation for them, see native-resume.ts).
  expect(agent.sides).toEqual([{channel:'discord',externalRef:CHANNEL,message:'/btw 지금 몇 시야?',userId:OWNER,sender:expect.any(String)}]);
  expect(agent.submits).toHaveLength(0);
 });

 it('answers a typed side command as a reply without starting a run',async()=>{
  const id=discord.message('/usage');
  await until(()=>discord.in(CHANNEL).length===1,'reply');
  const reply=discord.in(CHANNEL)[0]!;
  expect(reply.content).toBe('-# 💬 곁가지 답변 · 대화 기록에 남지 않습니다\n곁: /usage');
  expect(reply.body.message_reference).toEqual({message_id:id,fail_if_not_exists:false});
  expect(agent.submits).toHaveLength(0);
  // A setting change is a side command too: answered beside, with the sender (checked as a manager on the server), no run.
  discord.message('/model gpt-x');
  await until(()=>discord.in(CHANNEL).length===2,'setting reply');
  expect(agent.sides.at(-1)).toMatchObject({message:'/model gpt-x',userId:OWNER});
  expect(agent.submits).toHaveLength(0);
  // A command that changes the conversation itself is still a message for it.
  discord.message('/clear');
  await until(()=>agent.submits.length===1,'submit');
  expect(agent.submits[0]!.message).toBe('/clear');
 });

 it('sends /run <name> <args> to the agent as the text "/<name> <args>" (the agent expands it), also for namespaces and skills',async()=>{
  const id=discord.command('run',[{name:'name',value:'frontend:component'},{name:'args',value:'Button "primary"'}],{user:{id:OWNER,username:'alex',global_name:'소유자'}});
  await until(()=>editsOf(id).length===1,'edit');
  expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:CHANNEL,message:'/frontend:component Button "primary"',idempotencyKey:'discord:i:'+id});
  expect(editsOf(id)[0]).toMatchObject({body:{content:'답: /frontend:component Button "primary"'}});
  const skill=discord.command('run',[{name:'name',value:'/skill:pdf-tools'}],{user:{id:OWNER,username:'alex',global_name:'소유자'}});
  await until(()=>editsOf(skill).length===1,'skill edit');
  expect(agent.submits[1]).toMatchObject({message:'/skill:pdf-tools'});
  expect(agent.sides).toHaveLength(0);
 });

 it('changes /model with a value beside the conversation: answered only to the asker, no run, nothing kept in the chat',async()=>{
  const id=discord.command('model',[{name:'value',value:'gpt-x'}],{user:{id:OWNER,username:'alex',global_name:'소유자'}});
  await until(()=>editsOf(id).length===1,'edit');
  expect(callbacksOf(id)[0]!.body).toEqual({type:5,data:{flags:64}});
  expect(agent.sides).toEqual([{channel:'discord',externalRef:CHANNEL,message:'/model gpt-x',userId:OWNER,sender:'소유자'}]);
  expect(editsOf(id)[0]).toMatchObject({method:'PATCH',original:true,body:{content:'곁: /model gpt-x'}});
  expect(agent.submits).toHaveLength(0);
 });

 it('refuses a user who is not allowed, and a channel off the list, with a note only they see',async()=>{
  const id=discord.command('usage',[],{},STRANGER);
  await until(()=>callbacksOf(id).length===1,'refusal');
  expect(callbacksOf(id)[0]!.body).toMatchObject({type:4,data:{content:'이 봇을 쓸 권한이 없습니다.',flags:64}});
  discord.channelInfo.set(ROOM,{guild:GUILD,name:'봇-대화',type:0});discord.guildNames.set(GUILD,'내 서버');
  await service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:ROOM,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready');
  const other=discord.command('usage',[],{guild_id:GUILD,channel_id:'6262626262',member:{user:{id:OWNER,username:'alex'}}});
  await until(()=>callbacksOf(other).length===1,'channel refusal');
  expect(callbacksOf(other)[0]!.body).toMatchObject({type:4,data:{flags:64}});
  await settle();
  expect(agent.sides).toHaveLength(0);expect(agent.submits).toHaveLength(0);
 });

 it('tells the agent where a message came from: a DM, and a server channel with names from Discord',async()=>{
  discord.message('DM 안녕',{author:{id:OWNER,username:'alex',global_name:'소유자'}});
  await until(()=>agent.submits.length===1,'dm');
  expect(agent.submits[0]!.origin).toEqual({kind:'dm',channelId:CHANNEL,userId:OWNER,userName:'소유자'});
  discord.channelInfo.set(ROOM,{guild:GUILD,name:'잡담',type:0});discord.guildNames.set(GUILD,'내 서버');
  const say=()=>discord.message('<@'+BOT+'> 서버 안녕',{guild_id:GUILD,channel_id:ROOM,mentions:[{id:BOT}],author:{id:OWNER,username:'alex'},member:{nick:'서버닉'}});
  say();
  await until(()=>agent.submits.length===2,'guild');
  expect(agent.submits[1]!.origin).toEqual({kind:'guild',channelId:ROOM,guildId:GUILD,channelName:'잡담',guildName:'내 서버',userId:OWNER,userName:'서버닉'});
  // The names are looked up once and kept.
  say();
  await until(()=>agent.submits.length===3,'guild again');
  expect(agent.submits[2]!.origin).toMatchObject({channelName:'잡담',guildName:'내 서버'});
  expect(discord.requests.filter(request=>request.method==='GET'&&request.path==='/channels/'+ROOM)).toHaveLength(1);
  // A slash command in a server carries the same origin.
  const id=discord.command('clear',[],{guild_id:GUILD,channel_id:ROOM,member:{nick:'서버닉',user:{id:OWNER,username:'alex'}}});
  await until(()=>editsOf(id).length===1,'clear answered');
  expect(agent.submits[3]).toMatchObject({message:'/clear',externalRef:ROOM,origin:{kind:'guild',channelId:ROOM,guildId:GUILD,channelName:'잡담',guildName:'내 서버',userId:OWNER,userName:'서버닉'}});
 });

 it('uses the names saved with an allowed channel without asking Discord',async()=>{
  discord.channelInfo.set(ROOM,{guild:GUILD,name:'봇-대화',type:0});discord.guildNames.set(GUILD,'내 서버');
  await service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:ROOM,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready');
  const lookups=discord.requests.filter(request=>request.method==='GET'&&request.path==='/channels/'+ROOM).length;
  discord.message('안녕',{guild_id:GUILD,channel_id:ROOM,author:{id:OWNER,username:'alex'}});
  await until(()=>agent.submits.length===1,'submit');
  expect(agent.submits[0]!.origin).toEqual({kind:'guild',channelId:ROOM,guildId:GUILD,channelName:'봇-대화',guildName:'내 서버',userId:OWNER,userName:'alex'});
  expect(discord.requests.filter(request=>request.method==='GET'&&request.path==='/channels/'+ROOM)).toHaveLength(lookups);
 });
 it('answers /model with providers first, then edits the same message to that provider\'s models, back, and applies the choice',async()=>{
  const id=discord.command('model');
  await until(()=>editsOf(id).length===1,'menu');
  expect(callbacksOf(id)[0]!.body).toEqual({type:5,data:{flags:64}});
  const first=editsOf(id)[0]!.body as Form;
  expect(first.content).toContain('모델 선택');
  expect(first.content).toContain('1단계: 프로바이더');
  expect(first.content).toContain('이 대화의 모델: default');
  expect(first.content).toContain('추론 강도: 자동 (medium)');
  // One menu, of providers only (with "기본 모델 따르기"); the effort is not asked for here.
  expect(first.components).toHaveLength(1);
  const select=first.components[0]!.components[0]!;
  expect(select).toMatchObject({type:3,custom_id:'model:provider'});
  expect(select.options!.map(option=>option.value)).toEqual(['default','anthropic','openai-codex']);
  expect(select.options![0]).toMatchObject({label:'기본 모델 따르기',emoji:{name:'✅'}});
  expect(select.options![1]).toMatchObject({label:'Claude · 계정 2개',description:'모델 2개 · 계정 2개 자동 분산'});
  expect(agent.submits).toHaveLength(0);
  // A stranger can neither open a provider nor choose.
  const refused=discord.interact(3,'900000001',{custom_id:'model:provider',component_type:3,values:['openai-codex']},STRANGER);
  await until(()=>callbacksOf(refused).length===1,'refusal');
  expect(callbacksOf(refused)[0]!.body).toMatchObject({type:4,data:{flags:64}});
  expect(editsOf(refused)).toHaveLength(0);
  // Codex: the same message now lists only Codex's models, with a way back.
  const codex=discord.interact(3,'900000001',{custom_id:'model:provider',component_type:3,values:['openai-codex']});
  await until(()=>editsOf(codex).length===1,'codex models');
  expect(callbacksOf(codex)[0]!.body).toEqual({type:6});
  const second=editsOf(codex)[0]!;
  expect(second).toMatchObject({method:'PATCH',original:true});
  const step=second.body as Form;
  expect(step.content).toContain('2단계: **Codex**의 모델');
  expect(step.components[0]!.components[0]).toMatchObject({type:3,custom_id:'model:pick'});
  expect(step.components[0]!.components[0]!.options!.map(option=>option.value)).toEqual(['openai-codex/gpt-6.1-sol']);
  expect(step.components[1]!.components[0]).toMatchObject({type:2,custom_id:'model:back',label:'‹ 프로바이더'});
  expect(agent.submits).toHaveLength(0);
  // Back to the providers.
  const back=discord.interact(3,'900000001',{custom_id:'model:back',component_type:2});
  await until(()=>editsOf(back).length===1,'back');
  expect((editsOf(back)[0]!.body as Form).components[0]!.components[0]!.custom_id).toBe('model:provider');
  // Claude: its two models, newest and most capable first.
  const claude=discord.interact(3,'900000001',{custom_id:'model:provider',component_type:3,values:['anthropic']});
  await until(()=>editsOf(claude).length===1,'claude models');
  expect((editsOf(claude)[0]!.body as Form).components[0]!.components[0]!.options!.map(option=>option.value)).toEqual(['anthropic/claude-opus-5-5','anthropic/claude-sonnet-5-5']);
  // The owner picks: the choice goes to the conversation as a recorded command, and the form says what is in use now with an
  // optional effort menu that stays on "자동" unless touched.
  const picked=discord.interact(3,'900000001',{custom_id:'model:pick',component_type:3,values:['anthropic/claude-opus-5-5']});
  await until(()=>editsOf(picked).length===1,'applied');
  expect(callbacksOf(picked)[0]!.body).toEqual({type:6});
  expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:CHANNEL,message:'/model anthropic/claude-opus-5-5',idempotencyKey:'discord:i:'+picked});
  expect(agent.model).toBe('anthropic/claude-opus-5-5');
  const done=editsOf(picked)[0]!.body as Form;
  expect(done.content).toBe('✅ 모델: Claude Opus 5.5 · Claude · 계정 2개\n-# 추론 강도: 자동 (medium) · 바꾸려면 아래에서 고르세요 (선택 사항)');
  const effort=done.components[0]!.components[0]!;
  expect(effort).toMatchObject({type:3,custom_id:'model:effort'});
  expect(effort.options!.map(option=>option.value)).toEqual(['auto','off','low','medium','high']);
  expect(effort.options![0]).toMatchObject({label:'자동 (모델 기본값 · medium)',default:true});
  // The effort menu sends /effort the same way.
  const level=discord.interact(3,'900000001',{custom_id:'model:effort',component_type:3,values:['high']});
  await until(()=>editsOf(level).length===1,'effort');
  expect(agent.submits[1]!.message).toBe('/effort high');
  expect(editsOf(level)[0]!.body).toMatchObject({content:'✅ 추론 강도: high · 모든 대화의 다음 작업부터',components:[]});
  // A value the form never offered is refused without touching the conversation.
  const odd=discord.interact(3,'900000001',{custom_id:'model:provider',component_type:3,values:['no such/thing']});
  await until(()=>callbacksOf(odd).length===1,'odd');
  expect(callbacksOf(odd)[0]!.body).toMatchObject({type:4,data:{flags:64}});
  expect(agent.submits).toHaveLength(2);
  // Every custom_id, label and description fits Discord's limits.
  for(const form of [first,step,done])for(const row of form.components)for(const item of row.components){
   expect(item.custom_id.length).toBeLessThanOrEqual(100);
   for(const option of item.options??[]){expect(option.label.length).toBeLessThanOrEqual(100);expect((option.description??'').length).toBeLessThanOrEqual(100);expect(option.value.length).toBeLessThanOrEqual(100);}
  }
  expect(problems).toEqual([]);
 });

 it('answers a typed /model with the same form as a reply, and follows the default from the provider menu',async()=>{
  const id=discord.message('/model');
  await until(()=>discord.in(CHANNEL).length===1,'reply');
  const reply=discord.in(CHANNEL)[0]!;
  expect(reply.content.startsWith('-# 💬 곁가지 답변')).toBe(true);
  expect(reply.content).toContain('모델 선택');
  expect(reply.body.message_reference).toEqual({message_id:id,fail_if_not_exists:false});
  expect((reply.body.components as {components:{custom_id:string}[]}[]).map(row=>row.components[0]!.custom_id)).toEqual(['model:provider']);
  agent.model='anthropic/claude-opus-5-5';
  const picked=discord.interact(3,[...discord.messages.keys()][0]!,{custom_id:'model:provider',component_type:3,values:['default']});
  await until(()=>editsOf(picked).length===1,'applied');
  expect(agent.submits.at(-1)!.message).toBe('/model default');
  expect(discord.webhooks.find(item=>item.token==='itok-'+picked)!.body.content).toMatch(/^✅ 모델: 기본 모델 따르기 \(지금 기본: Claude Opus 5\.5 · Claude · 계정 2개\)/);
 });

 it('answers /usages beside the conversation, only to the asker',async()=>{
  const id=discord.command('usages');
  await until(()=>editsOf(id).length===1,'answer');
  expect(callbacksOf(id)[0]!.body).toEqual({type:5,data:{flags:64}});
  expect(editsOf(id)[0]!.body).toMatchObject({content:'곁: /usages'});
  expect(agent.sides.at(-1)!.message).toBe('/usages');
  expect(agent.submits).toHaveLength(0);
 });
});
