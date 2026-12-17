import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import {parseReportRoute,reportRouteText} from '@agent-os/contracts/report-route';
import {AutomationService,type AutomationAgent,type AutomationProjects,type AutomationReports} from '../../apps/control/src/automation.ts';
import {automationTools} from '../../apps/control/src/automation-tools.ts';
import {reportRoutes} from '../../apps/control/src/report-routes.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';
import {FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {reportBody} from '../../apps/web/src/automation-model.ts';

/*
 * Report routes (packages/contracts/src/report-route.ts): an automation (or its project) names a Discord channel/thread, Telegram chat
 * or Slack channel, and its reports go there instead of the managers' DM; a place that cannot be reached falls back to the DM with
 * the reason. Every id below is made up.
 */
const memoryStore=()=>{const map=new Map<string,string>();return {map,get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const cron={type:'cron',expr:'0 9 * * *',timezone:'Asia/Seoul'} as const;
const ROUTE='discord:1000000001/2000000002',PROJECT='0b9f3c1e-4d55-4c7a-9a43-6f1f5f0d1a11',PROJECT_ROUTE='discord:1000000001/3000000003';

describe('report route values',()=>{
 it('parse the DM, a Discord channel or thread, a Telegram chat and a Slack channel, and nothing else',()=>{
  expect(parseReportRoute('dm')).toEqual({kind:'dm'});
  expect(parseReportRoute(ROUTE)).toEqual({kind:'discord',guildId:'1000000001',channelId:'2000000002'});
  expect(parseReportRoute(ROUTE+'/4000000004')).toEqual({kind:'discord',guildId:'1000000001',channelId:'2000000002',threadId:'4000000004'});
  expect(parseReportRoute('telegram:-100123456')).toEqual({kind:'telegram',chatId:'-100123456'});
  expect(parseReportRoute('slack:C0123ABCD')).toEqual({kind:'slack',channelId:'C0123ABCD'});
  for(const bad of ['discord:1000000001','discord:abc/def','dm2','telegram:','slack:general','https://discord.com/channels/1/2'])expect(parseReportRoute(bad),bad).toBeNull();
  expect(reportRouteText(null)).toBe('보고: 관리자 DM (기본)');
  expect(reportRouteText({route:ROUTE,label:'#보고 (테스트 서버)',from:'project'})).toBe('보고: #보고 (테스트 서버) (프로젝트 기본)');
 });
 it('the web editor sends a route only when it changed, null to drop it, and refuses a malformed one before the server',()=>{
  const original={report:ROUTE} as never;
  expect(reportBody({id:null,original:null,report:''})).toEqual({});
  expect(reportBody({id:null,original:null,report:' '+ROUTE+' '})).toEqual({report:ROUTE});
  expect(reportBody({id:'a',original,report:ROUTE})).toEqual({});
  expect(reportBody({id:'a',original,report:''})).toEqual({report:null});
  expect(reportBody({id:'a',original,report:'dm'})).toEqual({report:'dm'});
  expect(reportBody({id:'a',original,report:'#보고'})).toHaveProperty('problem');
 });
});

describe('report routes in the automation engine',()=>{
 let dir='';const services:AutomationService[]=[];
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'report-route-'));});
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await rm(dir,{recursive:true,force:true});});
 const fakeAgent=():AutomationAgent=>{
  let runs=0;const prompts=new Map<string,string>();
  return {
   createSession:async()=>({id:'00000000-0000-4000-8000-'+String(++runs).padStart(12,'0')}),
   getSession:async()=>({}),
   submit:async(_session,{message})=>{const runId='run-'+(++runs);prompts.set(runId,message);return {runId};},
   completion:async runId=>prompts.get(runId)?.includes('실패')?{state:'failed',finalText:null,errorMessage:'모델 오류'}:{state:'succeeded',finalText:'다 했습니다',errorMessage:null},
  };
 };
 const fakeReports=()=>{
  const state={sent:[] as {route:string;text:string}[],checked:[] as string[],followed:[] as string[],refuse:null as string|null,broken:null as string|null,followBroken:null as string|null};
  const reports:AutomationReports={
   check:async route=>{state.checked.push(route);if(state.refuse)throw new AppError('invalid_input',state.refuse,422);return {route,label:route===PROJECT_ROUTE?'#프로젝트 (테스트 서버)':'#보고 (테스트 서버)'};},
   send:async(route,text)=>{if(state.broken)throw new Error(state.broken);state.sent.push({route,text});},
   follow:async(route,run)=>{if(state.followBroken)throw new Error(state.followBroken);state.followed.push(route+' '+run.name);return true;},
  };
  return {reports,state};
 };
 const projects:AutomationProjects={find:ref=>ref===PROJECT||ref==='demo'?{id:PROJECT,slug:'demo',name:'데모',report:{route:PROJECT_ROUTE,label:'#프로젝트 (테스트 서버)'}}:null};
 const make=async(store=memoryStore())=>{
  const dms:string[]=[],errors:string[]=[];const {reports,state}=fakeReports();
  const service=new AutomationService({store,liveRoot:dir,timers:false,agent:fakeAgent(),notify:async text=>{dms.push(text);},reports,projects,onError:error=>{errors.push(error instanceof Error?error.message:String(error));}});
  services.push(service);await service.start();
  for(const item of service.list().items.filter(entry=>entry.builtin))await service.remove(item.id);
  return {service,dms,state,errors,store};
 };
 const run=async(service:AutomationService,id:string)=>{await service.runNow(id);await service.idle();};

 it('without a route the result line goes to the DM as before; with one it goes there and not to the DM, failures included',async()=>{
  const {service,dms,state}=await make();
  const plain=await service.create({name:'DM 자동화',trigger:cron,action:{type:'agent',prompt:'요약해 줘'},notify:{when:'always'}});
  expect(plain.reportRoute).toEqual({route:'dm',label:'관리자 DM',from:'default'});
  await run(service,plain.id);
  expect(dms).toEqual(['✅ 자동화 "DM 자동화": 성공 — 다 했습니다']);
  expect(state.sent).toEqual([]);
  dms.length=0;
  const routed=await service.create({name:'채널 자동화',trigger:cron,action:{type:'agent',prompt:'요약해 줘'},notify:{when:'always'},report:ROUTE});
  expect(state.checked).toEqual([ROUTE]);
  expect(routed.reportRoute).toEqual({route:ROUTE,label:'#보고 (테스트 서버)',from:'automation'});
  await run(service,routed.id);
  // The run was shown in the channel as it went, so the line there only says how it ended.
  expect(state.followed).toEqual([ROUTE+' 채널 자동화']);
  expect(state.sent).toEqual([{route:ROUTE,text:'✅ 자동화 "채널 자동화": 성공 (실행 내용과 답은 위에 있습니다)'}]);
  const failing=await service.create({name:'실패 자동화',trigger:cron,action:{type:'agent',prompt:'실패해 줘'},notify:{when:'failure'},report:ROUTE});
  await run(service,failing.id);
  expect(state.sent.at(-1)).toEqual({route:ROUTE,text:'⚠️ 자동화 "실패 자동화": 실패 (실행 내용과 답은 위에 있습니다)'});
  // A notify action's own message goes to the route as well.
  const notice=await service.create({name:'알림',trigger:cron,action:{type:'notify',message:'점검 시간입니다'},report:ROUTE});
  await run(service,notice.id);
  expect(state.sent.at(-1)).toEqual({route:ROUTE,text:'점검 시간입니다'});
  expect(dms).toEqual([]);
 });

 it('a place that cannot be reached at run time gets the report in the DM with the reason, never silently dropped',async()=>{
  const {service,dms,state,errors}=await make();
  const notice=await service.create({name:'알림',trigger:cron,action:{type:'notify',message:'점검 시간입니다'},report:ROUTE});
  state.broken='채널을 찾을 수 없습니다 — 삭제되었거나 봇이 그 서버에서 나갔습니다 (HTTP 404)';
  await run(service,notice.id);
  expect(dms).toEqual(['점검 시간입니다\n⚠️ 보고 경로 실패 (#보고 (테스트 서버)): 채널을 찾을 수 없습니다 — 삭제되었거나 봇이 그 서버에서 나갔습니다 (HTTP 404) — 관리자 DM으로 대신 보냅니다.']);
  expect(errors.some(text=>text.startsWith('보고 경로 실패 (자동화 "알림"'))).toBe(true);
  // An agent run that could not be shown there: the owner hears it at once, and the result (with the answer) comes to the DM even
  // though its notify setting would have stayed silent on success.
  dms.length=0;state.broken=null;state.followBroken='봇에게 그 채널을 보거나 글을 쓸 권한이 없습니다 (HTTP 403)';
  const agentRun=await service.create({name:'에이전트',trigger:cron,action:{type:'agent',prompt:'요약해 줘'},notify:{when:'failure'},report:ROUTE});
  await run(service,agentRun.id);
  expect(dms[0]).toBe('⚠️ 자동화 "에이전트": 보고 경로(#보고 (테스트 서버))에 실행을 보여 주지 못했습니다 — 봇에게 그 채널을 보거나 글을 쓸 권한이 없습니다 (HTTP 403). 끝나면 결과를 이 DM으로 보냅니다.');
  expect(dms[1]).toBe('✅ 자동화 "에이전트": 성공 — 다 했습니다\n⚠️ 보고 경로 실패 (#보고 (테스트 서버)): 봇에게 그 채널을 보거나 글을 쓸 권한이 없습니다 (HTTP 403) — 관리자 DM으로 대신 보냅니다.');
  expect(state.sent).toEqual([]);
 });

 it('refuses to save a route the bot cannot reach, and keeps the route checked once while it is unchanged',async()=>{
  const {service,state}=await make();
  state.refuse='봇이 서버 1000000001에 없거나 그 서버를 볼 수 없습니다 (HTTP 404).';
  await expect(service.create({name:'안 됨',trigger:cron,action:{type:'notify',message:'x'},report:ROUTE})).rejects.toThrow(/서버 1000000001에 없거나/);
  expect(service.list().items).toHaveLength(0);
  await expect(service.create({name:'형식 오류',trigger:cron,action:{type:'notify',message:'x'},report:'discord:general'} as never)).rejects.toThrow();
  state.refuse=null;
  const item=await service.create({name:'됨',trigger:cron,action:{type:'notify',message:'x'},report:ROUTE});
  // Renaming does not ask Discord again; a changed route does; null goes back to the default (the DM).
  await service.update(item.id,{name:'이름만 바꿈'});
  expect(state.checked).toEqual([ROUTE,ROUTE]);
  state.refuse='채널 9000000009은(는) 서버 1000000001에 속해 있지 않습니다.';
  await expect(service.update(item.id,{report:'discord:1000000001/9000000009'})).rejects.toThrow(/속해 있지 않습니다/);
  expect(service.get(item.id).report).toBe(ROUTE);
  const cleared=await service.update(item.id,{report:null});
  expect(cleared.reportRoute).toEqual({route:'dm',label:'관리자 DM',from:'default'});
 });

 it('an automation of a project reports to the project route unless it names its own; project notices use it too',async()=>{
  const {service,dms,state}=await make();
  const inherits=await service.create({name:'프로젝트 자동화',trigger:cron,action:{type:'notify',message:'프로젝트 소식'},projectId:PROJECT});
  expect(inherits.reportRoute).toEqual({route:PROJECT_ROUTE,label:'#프로젝트 (테스트 서버)',from:'project'});
  expect(inherits.project).toEqual({id:PROJECT,slug:'demo',name:'데모'});
  await run(service,inherits.id);
  expect(state.sent).toEqual([{route:PROJECT_ROUTE,text:'프로젝트 소식'}]);
  const own=await service.create({name:'자기 경로',trigger:cron,action:{type:'notify',message:'자기 소식'},projectId:PROJECT,report:ROUTE});
  expect(own.reportRoute?.from).toBe('automation');
  const dm=await service.create({name:'DM 고정',trigger:cron,action:{type:'notify',message:'DM 소식'},projectId:PROJECT,report:'dm'});
  expect(dm.reportRoute).toEqual({route:'dm',label:'관리자 DM',from:'automation'});
  await run(service,dm.id);
  expect(dms).toEqual(['DM 소식']);
  await service.notifyProject(PROJECT,'💸 비용 알림');
  expect(state.sent.at(-1)).toEqual({route:PROJECT_ROUTE,text:'💸 비용 알림'});
  await expect(service.create({name:'없는 프로젝트',trigger:cron,action:{type:'notify',message:'x'},projectId:'0b9f3c1e-4d55-4c7a-9a43-000000000000'})).rejects.toThrow(/프로젝트를 찾을 수 없습니다/);
 });

 it('keeps the routes in a file of their own, so automations.json stays readable by an older Control, and reads them back',async()=>{
  const store=memoryStore();
  const first=await make(store);
  const item=await first.service.create({name:'경로 있음',trigger:cron,action:{type:'notify',message:'x'},report:ROUTE,projectId:PROJECT});
  await first.service.idle();
  expect(store.map.get('automations.json')).not.toContain('report');
  expect(JSON.parse(store.map.get('automation-report-routes.json')!)).toEqual({[item.id]:{report:ROUTE,reportLabel:'#보고 (테스트 서버)',projectId:PROJECT}});
  await first.service.close();
  const second=await make(store);
  expect(second.service.get(item.id).reportRoute).toEqual({route:ROUTE,label:'#보고 (테스트 서버)',from:'automation'});
 });

 it('automation_save sets a route or a project only for a manager\'s request',async()=>{
  const {service}=await make();
  const save=(requester:unknown,taintedBy?:unknown)=>automationTools(service,{authority:()=>({requester,taintedBy}) as never}).find(tool=>tool.name==='automation_save')!;
  const input={name:'도구 자동화',trigger:'cron',cron:'0 9 * * *',action:'notify',message:'x',report:ROUTE};
  await expect(save({kind:'discord',userId:'1234567',manager:false}).execute('t1',input)).rejects.toThrow(/owner or a manager/);
  await expect(save({kind:'automation',id:'a'}).execute('t2',input)).rejects.toThrow(/owner or a manager/);
  await expect(save({kind:'owner'},{kind:'discord',userId:'1234567',manager:false}).execute('t3',input)).rejects.toThrow(/message from/);
  expect(service.list().items).toHaveLength(0);
  const done=await save({kind:'discord',userId:'7654321',manager:true}).execute('t4',input);
  expect(JSON.stringify(done.content)).toContain('보고: #보고 (테스트 서버)');
  // Without a route the tool works for anyone it is offered to, as before.
  const {report:_report,...plain}=input;
  await save({kind:'discord',userId:'1234567',manager:false}).execute('t5',{...plain,name:'경로 없음'});
  expect(service.list().items.map(item=>item.reportRoute?.from)).toEqual(['automation','default']);
  // An automation the owner made (or one moved over from OpenClaw): a manager's request may change where it reports, and only that.
  const owners=await service.create({name:'소유자 자동화',trigger:cron,action:{type:'agent',prompt:'요약해 줘'},notify:{when:'always'}});
  await expect(save({kind:'discord',userId:'1234567',manager:false}).execute('t6',{id:owners.id,report:ROUTE})).rejects.toThrow(/owner or a manager/);
  await expect(save({kind:'discord',userId:'7654321',manager:true}).execute('t7',{id:owners.id,report:ROUTE,name:'바꾼 이름'})).rejects.toThrow(/자기가 만든 자동화만/);
  const routed=await save({kind:'discord',userId:'7654321',manager:true}).execute('t8',{id:owners.id,report:ROUTE});
  expect(JSON.stringify(routed.content)).toContain('보고: #보고 (테스트 서버)');
  expect(service.get(owners.id)).toMatchObject({name:'소유자 자동화',createdBy:'owner',report:ROUTE,reportRoute:{from:'automation'}});
  await save({kind:'owner'}).execute('t9',{id:owners.id,project:'demo'});
  expect(service.get(owners.id)).toMatchObject({report:ROUTE,projectId:PROJECT});
  await save({kind:'owner'}).execute('t10',{id:owners.id,report:null});
  expect(service.get(owners.id).reportRoute).toEqual({route:PROJECT_ROUTE,label:'#프로젝트 (테스트 서버)',from:'project'});
 });
});

describe('report routes on Discord (fake Discord)',()=>{
 const REPORT='7070707070',ELSEWHERE='7171717171',FORUM='7272727272',POST='7373737373',OTHER_GUILD='82828282',MEMBER='246813579';
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService,channel:DiscordChannelService,automations:AutomationService,dms:string[];
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'report-route-discord-'));
  discord.guildNames.set(GUILD,'테스트 서버');discord.guildNames.set(OTHER_GUILD,'다른 서버');
  discord.channelInfo.set(REPORT,{guild:GUILD,name:'보고',type:0});
  discord.channelInfo.set(ELSEWHERE,{guild:OTHER_GUILD,name:'남의 채널',type:0});
  discord.channelInfo.set(FORUM,{guild:GUILD,name:'포럼',type:15});
  discord.channelInfo.set(POST,{guild:GUILD,name:'글',type:11,parent:FORUM});
 },60000);
 afterEach(async()=>{await automations?.close();await channel?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true});await f.close();},60000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=500)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const pick={question:'어느 쪽으로 보고할까요?',kind:'single',allowOther:true,options:[{label:'짧게'},{label:'자세히'}]};
 /** Held while a question asked without waiting (ask_user wait:false) is out, so its answer reaches the run still working. */
 let liveHold:Promise<void>=Promise.resolve();
 const start=async()=>{
  const model=scriptedModel((request:ModelStreamRequest):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('에 답이 왔습니다'))return {text:'반영: '+last};
   if(last.includes('같이 진행')){
    const results=toolResults(request);
    if(!results.length)return {tools:[{name:'ask_user',args:{...pick,wait:false}},{name:'list_dir',args:{path:'.'}}]};
    return results.length===2?{hold:liveHold,tools:[{name:'list_dir',args:{path:'./.'}}]}:{text:'답 없이 끝남'};
   }
   // ask_user waits for its answer in the same call (0.1.24): the answer comes back as the tool result.
   if(last.includes('질문해')){const results=toolResults(request);return results.length?{text:'받음: '+results.at(-1)!.text}:{tools:[{name:'ask_user',args:{...pick,wait:true}}]};}
   if(last.includes('보고 테스트'))return {text:'보고 답: 완료했습니다'};
   return {text:'받음: '+last};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  channel=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:()=>{}});
  await channel.start();
  await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER]});
  await until(()=>channel.status().state==='ready','ready');
  dms=[];
  automations=new AutomationService({store:memoryStore(),liveRoot:directory,timers:false,agent,notify:async text=>{dms.push(text);},reports:reportRoutes({discord:channel})});
  await automations.start();
  for(const item of automations.list().items.filter(entry=>entry.builtin))await automations.remove(item.id);
 };
 const route=(...ids:string[])=>'discord:'+ids.join('/');
 const title=(message:{body:Record<string,unknown>})=>(message.body.embeds as {title?:string}[]|undefined)?.[0]?.title??'';
 const cards=()=>[...discord.messages.entries()].filter(([,message])=>message.channel===REPORT&&Array.isArray(message.body.components)&&(message.body.components as unknown[]).length>0&&title(message).startsWith('❓'));
 const buttonsOf=(message:{body:Record<string,unknown>})=>(message.body.components as {components:{custom_id:string}[]}[]).flatMap(row=>row.components);
 const inReport=(text:string)=>discord.in(REPORT).some(message=>message.content.includes(text));

 it('checks the server, the channel and that the channel is in that server when a route is saved',async()=>{
  await start();
  const save=(report:string)=>automations.create({name:'경로 확인',trigger:cron,action:{type:'notify',message:'x'},report});
  await expect(save(route('91919191',REPORT))).rejects.toThrow(/봇이 서버 91919191에 없거나/);
  await expect(save(route(GUILD,'7979797979'))).rejects.toThrow(/채널 7979797979을\(를\) 볼 수 없습니다/);
  await expect(save(route(GUILD,ELSEWHERE))).rejects.toThrow(/서버 31313131에 속해 있지 않습니다/);
  await expect(save(route(GUILD,FORUM))).rejects.toThrow(/포럼입니다/);
  await expect(save(route(GUILD,REPORT,POST))).rejects.toThrow(/스레드가 아닙니다/);
  expect(automations.list().items).toHaveLength(0);
  expect((await save(route(GUILD,FORUM,POST))).reportRoute?.label).toBe('#포럼 › 글 (테스트 서버)');
  expect((await save(route(GUILD,REPORT))).reportRoute).toEqual({route:route(GUILD,REPORT),label:'#보고 (테스트 서버)',from:'automation'});
 },60000);

 it('an agent automation with a route shows its run, answer and result line in that channel and nothing in the DM',async()=>{
  await start();
  const plain=await automations.create({name:'DM 자동화',trigger:cron,action:{type:'agent',prompt:'보고 테스트 (DM)'},notify:{when:'always'}});
  await automations.runNow(plain.id);await automations.idle();
  expect(dms).toEqual(['✅ 자동화 "DM 자동화": 성공 — 보고 답: 완료했습니다']);
  expect(discord.in(REPORT)).toHaveLength(0);
  dms.length=0;
  const routed=await automations.create({name:'채널 자동화',trigger:cron,action:{type:'agent',prompt:'보고 테스트 (채널)'},notify:{when:'always'},report:route(GUILD,REPORT)});
  await automations.runNow(routed.id);await automations.idle();
  await until(()=>inReport('보고 답: 완료했습니다'),'the answer in the report channel');
  await until(()=>inReport('✅ 자동화 "채널 자동화": 성공 (실행 내용과 답은 위에 있습니다)'),'the result line in the report channel');
  expect(inReport('⚙️ 자동화 "채널 자동화" 실행 — 결과를 이 채널로 보고합니다.')).toBe(true);
  expect(dms).toEqual([]);
 },60000);

 it('a question card on the route is answered by managers only, into the automation\'s own conversation',async()=>{
  await start();
  const item=await automations.create({name:'질문 자동화',trigger:cron,action:{type:'agent',prompt:'질문해 줘',sessionMode:'dedicated'},notify:{when:'failure'},report:route(GUILD,REPORT)});
  // The run waits on its question (ask_user waits in the call), so the card is on the route while it works.
  await automations.runNow(item.id);
  await until(()=>cards().length===1,'question card in the report channel');
  const [id,message]=cards()[0]!;
  expect(title(message)).toContain(pick.question);
  // Someone in that channel who is not a manager gets a note only they see; nothing reaches the agent.
  discord.interact(3,id,{custom_id:buttonsOf(message)[1]!.custom_id,component_type:2},MEMBER,REPORT);
  await until(()=>discord.callbacks.some(callback=>JSON.stringify(callback.body).includes('관리자만 답할 수 있습니다')),'refusal note');
  await until(()=>automations.list().items[0]?.last?.sessionId!==undefined,'the automation conversation');
  const sessionId=automations.list().items[0]!.last!.sessionId!;
  expect((await agent.detail(sessionId)).runs).toHaveLength(1);
  // A manager's click answers the waiting call of that run (no new run), and its answer is shown in the channel.
  discord.interact(3,id,{custom_id:buttonsOf(message)[1]!.custom_id,component_type:2},OWNER,REPORT);
  await until(()=>inReport('받음:')&&inReport('자세히'),'the run\'s answer in the report channel');
  await automations.idle();
  expect((await agent.detail(sessionId)).runs).toHaveLength(1);
  // The channel's own conversation was never used: no Discord session exists.
  expect((await agent.listSessions()).items.filter(session=>session.channel==='discord')).toHaveLength(0);
  expect(dms).toEqual([]);
 },60000);

 it('a question asked while the run goes on is posted on the route at once, and a manager\'s click goes into that run',async()=>{
  let release!:()=>void;liveHold=new Promise<void>(resolve=>{release=resolve;});
  await start();
  const item=await automations.create({name:'진행 중 질문',trigger:cron,action:{type:'agent',prompt:'같이 진행해 줘'},notify:{when:'always'},report:route(GUILD,REPORT)});
  await automations.runNow(item.id);
  await until(()=>cards().length===1,'live question card in the report channel');
  const [id,message]=cards()[0]!;
  discord.interact(3,id,{custom_id:buttonsOf(message)[0]!.custom_id,component_type:2},OWNER,REPORT);
  await until(async()=>{const last=automations.list().items[0]?.last;return !!last?.sessionId&&agent.questions.open(last.sessionId).length===0;},'answer taken');
  release();
  await automations.idle();
  await until(()=>inReport('반영: [AgentOS] 질문 q-'),'answer used by the same run, shown in the report channel');
  // One run: the answer went into the work in progress instead of starting another.
  const sessionId=automations.list().items[0]!.last!.sessionId!;
  expect((await agent.detail(sessionId)).runs).toHaveLength(1);
  await until(()=>inReport('✅ 자동화 "진행 중 질문": 성공 (실행 내용과 답은 위에 있습니다)'),'result line');
  expect(dms).toEqual([]);
 },60000);

 it('a route that breaks after it was saved (channel deleted) falls back to the DM with the reason',async()=>{
  await start();
  const notice=await automations.create({name:'알림',trigger:cron,action:{type:'notify',message:'점검 시간입니다'},report:route(GUILD,REPORT)});
  const work=await automations.create({name:'에이전트',trigger:cron,action:{type:'agent',prompt:'보고 테스트'},notify:{when:'failure'},report:route(GUILD,REPORT)});
  // The channel is deleted after both were saved.
  discord.refuseMessagesIn.set(REPORT,404);discord.channelInfo.delete(REPORT);
  await automations.runNow(notice.id);await automations.idle();
  expect(dms).toEqual(['점검 시간입니다\n⚠️ 보고 경로 실패 (#보고 (테스트 서버)): 채널을 찾을 수 없습니다 — 삭제되었거나 봇이 그 서버에서 나갔습니다 (HTTP 404) — 관리자 DM으로 대신 보냅니다.']);
  // An agent run whose channel is gone: told at once, and the result with its answer comes to the DM (its notify setting says
  // failures only, but the answer would be lost otherwise).
  dms.length=0;
  await automations.runNow(work.id);await automations.idle();
  expect(dms[0]).toMatch(/^⚠️ 자동화 "에이전트": 보고 경로\(#보고 \(테스트 서버\)\)에 실행을 보여 주지 못했습니다 — 채널을 찾을 수 없습니다/);
  expect(dms[1]).toMatch(/^✅ 자동화 "에이전트": 성공 — 보고 답: 완료했습니다\n⚠️ 보고 경로 실패 \(#보고 \(테스트 서버\)\): 채널을 찾을 수 없습니다/);
  // Saving is checked on Discord: the deleted channel is refused now.
  await expect(automations.create({name:'다시',trigger:cron,action:{type:'notify',message:'x'},report:route(GUILD,REPORT)})).rejects.toThrow(/볼 수 없습니다/);
 },60000);
});
