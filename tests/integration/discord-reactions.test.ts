import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRunState} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService,invitePermissions} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

const SESSION=randomUUID();

class Agent implements NativeChannelGateway {
 readonly runId=randomUUID();
 listener?:(event:NativeEvent)=>void;
 submits=0;position=0;steerNext=false;
 private seq=0;private finish!:(value:NativeCompletion)=>void;
 private readonly done=new Promise<NativeCompletion>(resolve=>{this.finish=resolve;});
 async submitExternal(){this.submits++;const steered=this.steerNext;return {runId:this.runId,state:'queued' as const,position:this.position,...steered?{steered:true}:{}};}
 async watch(_runId:string,listener:(event:NativeEvent)=>void){this.listener=listener;return ()=>{this.listener=undefined;};}
 completion(){return this.done;}
 emit(type:NativeEvent['type'],payload:Record<string,unknown>){this.listener?.({seq:++this.seq,sessionId:SESSION,runId:this.runId,parentRunId:null,role:'main',type,payload,at:new Date().toISOString()});}
 end(state:NativeRunState,finalText:string|null,errorMessage:string|null=null){this.emit('run.finished',{state,...errorMessage?{errorMessage}:{}});this.finish({state,finalText,errorMessage,question:null});}
}

describe('Discord state reactions',()=>{
 let discord:FakeDiscord,directory:string,agent:Agent,service:DiscordChannelService,problems:string[];
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-react-'));const store=new PrivateStore(directory);await store.initialize();
  agent=new Agent();problems=[];
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,reactionGapMs:5,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<200;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const seq=(message:string)=>discord.reactions.filter(item=>item.message===message).map(item=>(item.method==='PUT'?'+':'-')+item.emoji);
 const now=(message:string)=>[...discord.reactionsOn.get(message)??[]];
 const answered=()=>until(()=>discord.in(CHANNEL).some(message=>message.body.message_reference!==undefined&&message.content!==''&&!message.content.includes('…')),'answer');

 it('a run goes 👀 → ⚡ → ✅ and only ✅ remains',async()=>{
  const id=discord.message('안녕');
  await until(()=>agent.listener!==undefined,'watch');
  await until(()=>now(id).join()==='👀','read');
  agent.emit('run.started',{});
  await until(()=>now(id).join()==='⚡','working');
  agent.end('succeeded','끝났습니다');
  await until(()=>now(id).join()==='✅','done');
  expect(seq(id)).toEqual(['+👀','-👀','+⚡','-⚡','+✅']);
  await answered();
  expect(problems).toEqual([]);
 });

 it('a message queued behind another run gets ⏰, then ⚡',async()=>{
  agent.position=2;
  const id=discord.message('두 번째');
  await until(()=>now(id).join()==='⏰','queued');
  agent.emit('run.started',{});
  await until(()=>now(id).join()==='⚡','working');
  agent.end('succeeded','ok');
  await until(()=>now(id).join()==='✅','done');
  expect(seq(id).slice(0,3)).toEqual(['+👀','-👀','+⏰']);
 });

 it.each([['failed','❌'],['cancelled','🚫'],['interrupted','⚠️']] as const)('a %s run ends with %s',async(state,emoji)=>{
  const id=discord.message('실패할 일');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{});
  agent.end(state,null,'boom');
  await until(()=>now(id).join()===emoji,'final');
  expect(now(id)).toEqual([emoji]);
 });

 it('a steered message follows the run and ends with its final state, without the text acknowledgement',async()=>{
  const first=discord.message('첫 지시');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{});
  await until(()=>now(first).join()==='⚡','working');
  agent.steerNext=true;
  const steered=discord.message('중간 지시');
  await until(()=>now(steered).join()==='⚡','steered working');
  expect(seq(steered)[0]).toBe('+👀');
  agent.end('failed',null,'nope');
  await until(()=>now(steered).join()==='❌'&&now(first).join()==='❌','both failed');
  await answered();
  expect(discord.in(CHANNEL).some(message=>message.content.includes('입력이 전달되었습니다'))).toBe(false);
 });

 it('refused reactions (403) never break the run or its answer; the steered text reply stays',async()=>{
  discord.reactionStatus=403;
  const first=discord.message('첫 지시');
  await until(()=>agent.listener!==undefined,'watch');
  agent.steerNext=true;
  discord.message('중간 지시');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('✅ 입력이 전달되었습니다.')),'text acknowledgement');
  agent.emit('run.started',{});
  agent.end('succeeded','답변입니다');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='답변입니다'),'answer');
  expect(now(first)).toEqual([]);
  expect(problems.filter(problem=>problem.includes('반응'))).toHaveLength(1);
 });

 it('the invite link asks for Add Reactions',()=>{expect(BigInt(invitePermissions)&0x40n).toBe(0x40n);});
});
