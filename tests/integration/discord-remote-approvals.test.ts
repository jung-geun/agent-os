import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {DiscordRemoteApprovals,remotePlanCommands,remotePlanMessage,type RemotePlanCard} from '../../apps/control/src/discord-remote-approvals.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {RemoteAgentService} from '../../apps/control/src/remote-agents.ts';
import type {RemoteHost,RemoteResult,RemoteRun,RemoteShell} from '../../apps/control/src/remote-agents-ssh.ts';
import type {LocalModelConnection,RemoteModelSource} from '../../apps/control/src/remote-agents-models.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/*
 * Remote agent plans as Discord approval cards (discord-remote-approvals.ts) against FakeDiscord and a real RemoteAgentService over a fake
 * SSH transport: the card is posted where the run came from (else the managers' DMs), only managers can press, approval is
 * one press (only a purge asks for the alias), the card follows the job step by step, decisions made in the web console show up, the
 * buttons still work after a restart, and a model plan's API key never reaches Discord.
 */

const DM='77'+OWNER,MEMBER='666666666',STRANGER='555555555';
const gateway:NativeChannelGateway={submitExternal:async()=>{throw new Error('not used');},completion:async()=>({state:'succeeded',finalText:null,errorMessage:null,question:null})};
const owner:Principal={id:'owner-1',kind:'owner',permissions:[],prefixes:[]};
const ok=(output:string,code:number|null=0):RemoteResult=>({code,output,truncated:false,timedOut:false,aborted:false});
const host:RemoteHost={id:randomUUID(),alias:'web1',label:'웹 서버',user:'ubuntu',host:'203.0.113.10',port:22,revision:1,hostKey:{type:'ssh-ed25519',fingerprint:'SHA256:'+'A'.repeat(43)},auth:'host-user'};
const DETECT=['detect=1','os=Linux','arch=x86_64','user=ubuntu','systemd=1','openclaw.bin=/home/ubuntu/.npm-global/bin/openclaw','openclaw.version=OpenClaw 2026.12.1','openclaw.config=/home/ubuntu/.openclaw/openclaw.json','openclaw.unit=openclaw-gateway.service','openclaw.service=active',
 'hermes.unit=hermes-gateway.service','hermes.service=absent','agentos.unit=agentos.service','agentos.service=absent','done=1'].join('\n');
const FAKE_KEY='AQ.Fake.Discord.Key.9Zx:qq7';
type Embed={title:string;description:string;fields:{name:string;value:string}[]};
type Button={type:number;style:number;label:string;custom_id?:string};

class FakeShell implements RemoteShell{
 calls:{script:string;stdin:string}[]=[];
 /** Resolves the wait of a step whose script includes `gate.match`, when set. */
 gate:{match:string;release:()=>void;wait:Promise<void>}|null=null;
 fail:string|null=null;
 async hosts(){return [{...host}];}
 async run(_hostId:string,command:RemoteRun){
  let stdin='';if(typeof command.stdin==='string')stdin=command.stdin;else if(command.stdin){for await(const chunk of command.stdin())stdin+=String(chunk);}
  this.calls.push({script:command.script,stdin});
  if(command.script.includes('P detect 1'))return ok(DETECT);
  if(this.gate&&command.script.includes(this.gate.match))await this.gate.wait;
  // A careless remote CLI that echoes its input: the job log is scrubbed, and Discord never shows the log anyway.
  if(this.fail&&command.script.includes(this.fail))return ok('boom '+stdin,1);
  return ok('done '+stdin);
 }
 hold(match:string){let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});this.gate={match,release,wait};return release;}
}
function memoryStore(){const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};}
const connection:LocalModelConnection={id:randomUUID(),providerId:'openai',label:'회사 OpenAI 키',methodId:'api-key',status:'configured',models:[{id:'gpt-5.4'}]};
const models:RemoteModelSource={connections:async()=>({items:[connection]}),catalog:async()=>({items:[{id:'openai',label:'OpenAI',authMethods:[{id:'api-key',label:'API key',kind:'api_key'}]}]}),remoteApiKey:async()=>({providerId:'openai',label:connection.label,key:FAKE_KEY})};

describe('Discord approval cards for remote agent plans',()=>{
 let base:string,discord:FakeDiscord,service:DiscordChannelService,store:PrivateStore,cards:DiscordRemoteApprovals,shell:FakeShell,remote:RemoteAgentService,events:{type:string;payload:Record<string,unknown>}[];
 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-discord-remote-'));
  discord=new FakeDiscord();await discord.listen();
  store=new PrivateStore(join(base,'control-private'));await store.initialize();
  service=new DiscordChannelService(store,gateway,{apiBase:discord.apiBase,editGapMs:5});
  shell=new FakeShell();events=[];
  remote=new RemoteAgentService({store:memoryStore(),shell,audit:async(type,payload)=>{events.push({type,payload});},sourceRoot:'/opt/agentos',sourceTar:()=>Readable.from(['TARBYTES']),models});
 },30000);
 afterEach(async()=>{await cards?.close();await remote.close();await service?.close();await discord.close();await rm(base,{recursive:true,force:true,maxRetries:3,retryDelay:50});},30000);

 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const open=()=>{cards=new DiscordRemoteApprovals(store,remote,{isManager:id=>service.isManager(id),sessionChannel:async id=>id==='discord-session'?CHANNEL:null,ownerGraceMs:0,intervalMs:40});service.connectCards(cards);};
 const connect=async()=>{
  open();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const caller={actor:'native-main',requester:'Discord 사용자 alex (관리자)',sessionId:'discord-session',runId:'run-1'};
 const propose=async(input:Partial<Parameters<RemoteAgentService['agentPropose']>[1]>={})=>(await remote.agentPropose(caller,{alias:'web1',kind:'openclaw',action:'install',reason:'alex가 web1에 OpenClaw를 설치해 달라고 함',...input})).plan;
 const posted=async(id:string)=>{
  const find=()=>[...discord.messages.entries()].find(([,message])=>JSON.stringify(message.body.components??[]).includes(id)||JSON.stringify(message.body.embeds??[]).includes('#'+id.slice(0,8)));
  await until(()=>!!find(),'card');
  const [messageId,message]=find()!;
  return {id:messageId,channel:message.channel,message,embed:(message.body.embeds as Embed[])[0]!,buttons:(message.body.components as {components:Button[]}[])[0]?.components??[]};
 };
 const current=(id:string)=>{const message=discord.messages.get(id)!,edit=discord.edits.filter(item=>item.message===id).at(-1);return {content:message.content,body:edit?.body??message.body};};
 const editedTo=(id:string,text:string)=>until(()=>current(id).content.includes(text),'edit to '+text);
 const field=(id:string,name:string)=>((current(id).body.embeds as Embed[])[0]!.fields.find(item=>item.name===name)?.value)??'';
 const callback=async(interaction:string)=>{await until(()=>discord.callbacks.some(item=>item.id===interaction),'callback');return discord.callbacks.find(item=>item.id===interaction)!.body;};
 const click=(message:string,customId:string,user=OWNER,channel=CHANNEL)=>discord.interact(3,message,{custom_id:customId,component_type:2},user,channel);
 const modal=(message:string,customId:string,values:Record<string,string>,user=OWNER,channel=CHANNEL)=>discord.interact(5,message,{custom_id:customId,components:Object.entries(values).map(([id,value])=>({type:1,components:[{type:4,custom_id:id,value}]}))},user,channel);
 const planState=async(id:string)=>(await remote.approvalFeed()).find(item=>item.id===id)?.state;
 const stepCalls=()=>shell.calls.filter(call=>!call.script.includes('P detect 1')).length;

 it('posts the plan in the conversation that proposed it, refuses non-managers, approves with one press (no code) once and follows the job to its result',async()=>{
  await connect();
  const plan=await propose({service:true});
  const card=await posted(plan.id);
  expect(card.channel).toBe(CHANNEL);
  expect(card.message.content).toContain('원격 에이전트 작업 승인 요청');
  expect(card.embed.title).toBe('🛰️ OpenClaw 설치 @ web1');
  const names=card.embed.fields.map(item=>item.name);
  expect(names).toEqual(expect.arrayContaining(['서버','에이전트','작업','요청자','이유 (에이전트가 쓴 글)','단계 (4개)','만료']));
  expect(card.embed.fields.find(item=>item.name==='요청자')!.value).toContain('(에이전트 제안)');
  expect(card.embed.fields.find(item=>item.name==='이유 (에이전트가 쓴 글)')!.value).toContain('OpenClaw를 설치해 달라고');
  expect(card.embed.fields.find(item=>item.name==='단계 (4개)')!.value.split('\n')[0]).toMatch(/^1\. 사전 점검/);
  expect(card.buttons.map(button=>[button.label,button.style])).toEqual([['✅ 승인',3],['❌ 거절',4],['📄 명령 보기',2]]);
  expect(discord.in(DM).some(item=>JSON.stringify(item.body).includes(plan.id))).toBe(false);
  const [approve,,commands]=card.buttons as [Button,Button,Button];
  // Not a manager (a stranger, or an allowed user who is no manager): told so, only they see it; a forged form decides nothing either.
  for(const user of [STRANGER,MEMBER]){
   expect(await callback(click(card.id,approve.custom_id!,user))).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('관리자만')}});
   expect(await callback(click(card.id,commands.custom_id!,user))).toMatchObject({type:4,data:{flags:64}});
   expect(await callback(modal(card.id,'rap:'+plan.id+':am',{alias:'web1'},user))).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('관리자만')}});
  }
  expect(await planState(plan.id)).toBe('pending');
  // The commands, only to the manager who asked: every step's exact script.
  const asked=click(card.id,commands.custom_id!),shown=await callback(asked);
  expect(shown).toMatchObject({type:4,data:{flags:64}});
  // What does not fit one message follows as more messages only the clicker sees.
  await until(()=>discord.webhooks.some(item=>item.token==='itok-'+asked),'follow-up with the rest');
  const followups=discord.webhooks.filter(item=>item.token==='itok-'+asked);
  expect(followups.every(item=>item.body.flags===64)).toBe(true);
  const text=JSON.stringify(shown.data)+JSON.stringify(followups.map(item=>item.body));
  for(const step of (await remote.getPlan(owner,plan.id)).steps)expect(text).toContain(JSON.stringify(step.script.split('\n').at(-1)!).slice(1,-1));
  // An ordinary plan: one press approves, no form and no code to type. Two presses at once: one approval, one job (the install step waits so the card shows it running).
  const release=shell.hold('install.sh');
  const first=click(card.id,approve.custom_id!),second=click(card.id,approve.custom_id!);
  await callback(first);await callback(second);
  expect([discord.callbacks.find(item=>item.id===first)!.body.type,discord.callbacks.find(item=>item.id===second)!.body.type].sort()).toEqual([4,6]);
  await editedTo(card.id,'✅ 승인됨 · 실행 중…');
  await until(()=>field(card.id,'진행').includes('⏳'),'running step');
  expect(field(card.id,'진행').split('\n')[0]).toMatch(/^✅ 사전 점검/);
  expect(current(card.id).body.components).toEqual([]);
  release();
  await editedTo(card.id,'🎉 완료');
  expect(field(card.id,'진행').split('\n').every(line=>line.startsWith('✅'))).toBe(true);
  expect(field(card.id,'승인한 사람')).toBe('<@'+OWNER+'>');
  expect(field(card.id,'결과')).toContain('모든 단계가 끝났습니다');
  expect(stepCalls()).toBe(4);
  // Decided: a later press is told so.
  expect(await callback(click(card.id,approve.custom_id!))).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('이미 처리된 요청')}});
  // The audit names the Discord manager who approved.
  expect(events.find(item=>item.type==='remote.agent_plan_resolved'&&item.payload.state==='approved')!.payload.owner).toBe('discord:'+OWNER);
 });

 it('shows a failed step, decisions made in the web console and expiry; the buttons work after a restart; web plans go to managers\' DMs',async()=>{
  await connect();
  // A plan the owner made in the web console: to each manager's DM (not to the allowed user who is no manager).
  const webPlan=await remote.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'install'});
  const dmCard=await posted(webPlan.id);
  expect(dmCard.channel).toBe(DM);
  expect(dmCard.embed.fields.find(item=>item.name==='요청자')!.value).toBe('웹 콘솔 소유자');
  // Every DM of the fake is one channel: one card there means only the manager was asked, not the allowed user who is no manager.
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(discord.in(DM).filter(item=>JSON.stringify(item.body).includes(webPlan.id)).length).toBe(1);
  await remote.rejectPlan(owner,webPlan.id);
  await editedTo(dmCard.id,'❌ 웹에서 거절됨');
  expect(current(dmCard.id).body.components).toEqual([]);
  // Approved in the web console: the card follows the job; a step fails.
  shell.fail='openclaw --version';
  const failing=await propose({service:true});
  const failCard=await posted(failing.id);
  await remote.approvePlan(owner,failing.id,{hash:failing.hash});
  await editedTo(failCard.id,'❌ 실패');
  expect(current(failCard.id).content).toContain('✅ 웹에서 승인됨');
  expect(current(failCard.id).content).toContain('설치 확인');
  expect(field(failCard.id,'진행')).toMatch(/❌ 설치 확인[^\n]*종료 코드 1/);
  expect(field(failCard.id,'진행').split('\n').at(-1)).toMatch(/^⏭️/);
  expect(field(failCard.id,'결과')).toContain('단계가 실패했습니다');
  shell.fail=null;
  // Control restarts between posting and the press: the new instance follows the same message and the old buttons still work.
  const later=await propose({kind:'hermes',action:'update'});
  const laterCard=await posted(later.id);
  await cards.close();
  expect(JSON.parse(await readFile(join(base,'control-private','native-discord-remote-plans.json'),'utf8')).items[later.id].messages).toEqual([{channelId:CHANNEL,messageId:laterCard.id}]);
  open();
  expect(await callback(click(laterCard.id,'rap:'+later.id+':a'))).toEqual({type:6});
  await editedTo(laterCard.id,'🎉 완료');
  expect(current(laterCard.id).content).toContain('✅ 승인됨');
  // Rejected in Discord with a reason.
  const rejecting=await propose({kind:'agentos',action:'update'});
  const rejectCard=await posted(rejecting.id);
  const rejectForm=(await callback(click(rejectCard.id,'rap:'+rejecting.id+':r'))).data as {custom_id:string};
  expect(await callback(modal(rejectCard.id,rejectForm.custom_id,{reason:'지금은 안 돼요'}))).toEqual({type:6});
  await editedTo(rejectCard.id,'❌ 거절됨');
  expect(await planState(rejecting.id)).toBe('rejected');
  expect(field(rejectCard.id,'거절한 사람')).toContain('지금은 안 돼요');
  // Unknown or broken buttons are answered, never left to time out.
  for(const custom_id of ['rap:'+randomUUID()+':a','rap:nonsense'])expect(await callback(discord.interact(3,rejectCard.id,{custom_id,component_type:2},OWNER,CHANNEL))).toMatchObject({type:4,data:{flags:64,content:'이 요청은 더 이상 유효하지 않습니다.'}});
 });

 it('a second plan of a busy agent is queued, shown as waiting, and runs on its own when the first has finished; another agent runs at once',async()=>{
  await connect();
  await remote.detect(owner,host.id);
  const release=shell.hold('openclaw.ai/install.sh');
  const one=await propose({service:true}),two=await propose({kind:'openclaw',action:'update'}),other=await propose({kind:'hermes',action:'install'});
  const [c1,c2,c3]=[await posted(one.id),await posted(two.id),await posted(other.id)];
  expect(await callback(click(c1.id,'rap:'+one.id+':a'))).toEqual({type:6});
  await editedTo(c1.id,'✅ 승인됨 · 실행 중…');
  // The second one is accepted, not refused: the card says it waits behind the first.
  expect(await callback(click(c2.id,'rap:'+two.id+':a'))).toEqual({type:6});
  await editedTo(c2.id,'⏳ 대기 중 · 앞 작업: OpenClaw 설치');
  expect(current(c2.id).body.components).toEqual([]);
  expect(await planState(two.id)).toBe('approved');
  // Another agent of the same server is not held back.
  await callback(click(c3.id,'rap:'+other.id+':a'));
  await editedTo(c3.id,'🎉 완료');
  expect(c2.id).not.toBe(c1.id);
  release();
  await editedTo(c1.id,'🎉 완료');
  await editedTo(c2.id,'🎉 완료');
 });

 it('asks for the server alias before an uninstall that deletes data',async()=>{
  await connect();
  const plan=await propose({kind:'openclaw',action:'uninstall',purge:true});
  const card=await posted(plan.id);
  expect(card.embed.title).toBe('🛰️ OpenClaw 제거 (데이터 삭제 포함) @ web1');
  expect(card.embed.fields.find(item=>item.name==='작업')!.value).toContain('영구 삭제');
  const form=(await callback(click(card.id,'rap:'+plan.id+':a'))).data as {custom_id:string;components:{components:{custom_id:string;label:string}[]}[]};
  expect(card.buttons[0]!.label).toContain('서버 별칭');
  expect(JSON.stringify(form)).not.toContain('확인 코드');
  expect(form.components.map(row=>row.components[0]!.custom_id)).toEqual(['alias']);
  expect(form.components[0]!.components[0]!.label).toContain('web1');
  expect(await callback(modal(card.id,form.custom_id,{alias:'web2'}))).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('서버 별칭(web1)')}});
  expect(await planState(plan.id)).toBe('pending');expect(stepCalls()).toBe(0);
  await callback(modal(card.id,form.custom_id,{alias:'web1'}));
  await editedTo(card.id,'🎉 완료');
  expect(await planState(plan.id)).toBe('approved');
 });

 it('never shows a model plan\'s API key: the card, the commands, the progress and the result carry only the placeholder',async()=>{
  await connect();
  await remote.detect(owner,host.id);
  const {plan}=await remote.agentProposeModel(caller,{agent:'web1:openclaw',connection:'회사 OpenAI 키',reason:'모델 연결해 줘'});
  const card=await posted(plan.id);
  expect(card.embed.fields.find(item=>item.name==='작업')!.value).toContain('회사 OpenAI 키');
  const shown=JSON.stringify(await callback(click(card.id,'rap:'+plan.id+':d')));
  expect(shown).toContain('<비밀값: OpenAI API 키');
  expect(shown).toContain('API 키는 자리표시자로만 보입니다');
  await callback(click(card.id,'rap:'+plan.id+':a'));
  await until(()=>/🎉 완료|❌ 실패/.test(current(card.id).content),'job end');
  // The key did travel, to the key step's stdin only.
  expect(shell.calls.some(call=>call.stdin===FAKE_KEY)).toBe(true);
  const everything=JSON.stringify([discord.requests,discord.callbacks,discord.webhooks,[...discord.messages.values()],discord.edits])+await readFile(join(base,'control-private','native-discord-remote-plans.json'),'utf8');
  expect(everything.includes(FAKE_KEY)).toBe(false);
  expect(everything.includes('AQ.Fake.Discord')).toBe(false);
 });
});

describe('what the remote plan card shows',()=>{
 const base=(extra:Partial<RemotePlanCard>={}):RemotePlanCard=>({id:randomUUID(),hostId:randomUUID(),alias:'web1',target:'ubuntu@203.0.113.10:22',hostRevision:1,kind:'agentos',kindLabel:'AgentOS',action:'install',options:{service:true,purge:false},hash:'ab'.repeat(32),model:null,
  origin:{kind:'agent',actor:'native-main',requester:'Discord `alex` ||spoiler||'},reason:'```sh rm -rf``` 하지 마',state:'pending',createdAt:'2026-12-14T00:00:00.000Z',expiresAt:'2026-12-15T00:00:00.000Z',resolvedAt:null,jobId:null,error:null,
  steps:[{id:'a',label:'긴 단계',shell:'bash',script:'echo 1\n'.repeat(1500)+'```',timeoutMs:60000,stdin:null,note:null},...Array.from({length:12},(_,index)=>({id:'s'+index,label:'단계 '+index,shell:'sh' as const,script:'true '+index,timeoutMs:1000,stdin:null,note:null}))],
  purgeConfirm:null,warnings:['경고 `코드`'],job:null,...extra} as RemotePlanCard);
 it('escapes text the agent wrote and keeps within Discord limits',()=>{
  const message=remotePlanMessage(base(),{decided:null});
  const embed=message.embeds[0]!;
  const reason=embed.fields.find(item=>item.name==='이유 (에이전트가 쓴 글)')!.value;
  expect(reason).toContain('\\`\\`\\`sh');
  expect(embed.fields.find(item=>item.name==='요청자')!.value).toContain('\\|\\|spoiler\\|\\|');
  for(const item of embed.fields)expect(item.value.length).toBeLessThanOrEqual(1024);
 });
 it('splits long scripts over several embeds and messages without losing any of it',()=>{
  const plan=base(),messages=remotePlanCommands(plan);
  expect(messages.length).toBeGreaterThan(1);
  const embeds=messages.flatMap(item=>item.embeds as {title:string;description:string}[]);
  for(const item of messages){
   const list=item.embeds as {title:string;description:string}[];
   expect(list.length).toBeLessThanOrEqual(10);
   expect(list.reduce((sum,embed)=>sum+embed.title.length+embed.description.length,0)).toBeLessThanOrEqual(6000);
   expect(item.flags).toBe(64);
  }
  for(const embed of embeds)expect(embed.description.length).toBeLessThanOrEqual(4096);
  const long=embeds.filter(embed=>embed.title.startsWith('1. 긴 단계')).map(embed=>/```bash\n([\s\S]*)\n```$/.exec(embed.description)![1]).join('');
  expect(long).toBe(plan.steps[0]!.script.replaceAll('```','ˋˋˋ'));
  expect(embeds.filter(embed=>/^\d+\. 단계 /.test(embed.title))).toHaveLength(12);
 });
});
