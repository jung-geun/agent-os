import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AutomationService,type AutomationOptions} from '../../apps/control/src/automation.ts';
import {approvalQuestion,approvalTtlMs,type StoredApproval} from '../../apps/control/src/automation-approval.ts';
import {automationTools} from '../../apps/control/src/automation-tools.ts';
import {askMessage} from '../../apps/control/src/discord-ask.ts';
import {askText} from '../../apps/control/src/channel-common.ts';
import {leadership} from '../../apps/control/src/control-generation.ts';
import {NativeQuestionQueueService} from '../../apps/control/src/native-question-queue.ts';
import {AsyncQuestions} from '../../apps/control/src/native-async.ts';

const cron={type:'cron',expr:'@daily',timezone:'Asia/Seoul'};
const origin={runId:randomUUID(),sessionId:randomUUID()};
const cmd={name:'daily shell',trigger:cron,action:{type:'command',command:'printf approved',cwd:'/tmp'},enabled:true};
const decision=(request:StoredApproval,name:'approve'|'trial'|'refuse'|'revise',reason?:string)=>({decision:name,hash:request.card.hash,...reason?{reason}:{}});

describe('durable automation approvals',()=>{
 let now:number,options:AutomationOptions,service:AutomationService,files:Map<string,string>,requests:ReturnType<typeof vi.fn>;
 const services:AutomationService[]=[];
 async function start(){const value=new AutomationService(options);services.push(value);await value.start();return value;}
 beforeEach(async()=>{
  now=Date.parse('2026-12-23T04:30:00Z');files=new Map();requests=vi.fn(async()=>new Response('test result'));
  options={timers:false,liveRoot:'/tmp',publicUrl:'https://agentos.example',store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},now:()=>new Date(now),fetch:requests as typeof fetch,
   agent:{createSession:async()=>({id:randomUUID()}),getSession:async()=>null,submit:async()=>({runId:randomUUID()}),completion:async()=>({state:'succeeded',finalText:'summary',errorMessage:null})}};
  service=await start();
 });
 afterEach(async()=>{leadership.isLeader=()=>true;await Promise.all(services.splice(0).map(item=>item.close()));});
 async function ask(value:unknown=cmd,id?:string){const out=await service.saveFromAgent(id,value,origin);if(!('request' in out)||!out.request)throw new Error('expected approval request');return out.request;}

 it.each([
  ['cron shell',cmd],
  ['event HTTP',{name:'outbound',trigger:{type:'event',event:'session.created'},action:{type:'webhook',url:'https://receiver.example/exact'},enabled:true}],
  ['inbound webhook agent',{name:'inbound',trigger:{type:'webhook',signature:'github'},action:{type:'agent',prompt:'Describe {{event.body}}'},enabled:true}],
  ['mail skill',{name:'mail',trigger:{type:'email',host:'imap.example',user:'watch@example.test'},action:{type:'skill',skill:'summary',task:'Summarise mail'},enabled:true}],
 ])('leaves a %s off until an owner approves it',async(_kind,input)=>{
  const request=await ask(input),item=service.get(request.card.automationId);
  expect(item.enabled).toBe(false);expect(request.card.ownerOnly).toBe(true);
  expect(request.card.details).toContain(input.name);
  expect(request.card.details).toMatch(/폴더: .+\n컴퓨터: .+\n권한: .+\n모델: .+\n보고: /);
  await expect(service.decideApproval(request.card.id,decision(request,'approve'),'manager')).rejects.toMatchObject({status:403});
  expect(service.get(item.id).enabled).toBe(false);
  const output=await service.decideApproval(request.card.id,decision(request,'approve'),'owner');
  expect(output.result).toMatchObject({waiting:false,message:expect.stringContaining('다음 실행:')});
  expect(service.get(item.id).enabled).toBe(true);expect(service.pendingApprovals()).toHaveLength(0);
 });

 it('shows three computed dates, run frequency and exact inputs; binds both base and candidate',async()=>{
  const a=await ask(),id=a.card.automationId;
  expect(a.card.next).toEqual(['2026-12-23T15:00:00.000Z','2026-12-24T15:00:00.000Z','2026-12-25T15:00:00.000Z']);
  expect(a.card.perDay).toBe(1);expect(a.card.details).toContain('printf approved');
  await expect(service.decideApproval(a.card.id,{decision:'approve',hash:'0'.repeat(64)},'owner')).rejects.toMatchObject({status:409});
  await service.update(id,{name:'owner changed it'},'owner');
  await expect(service.decideApproval(a.card.id,decision(a,'approve'),'owner')).rejects.toMatchObject({status:409});
  expect(service.get(id).enabled).toBe(false);
 });

 it('runs the approved version until the exact change is approved, and invalidates an earlier proposal',async()=>{
  const a=await ask(),id=a.card.automationId;
  await service.decideApproval(a.card.id,decision(a,'approve'),'owner');
  const b=await ask({action:{type:'command',command:'printf first proposal'}},id);
  const c=await ask({action:{type:'command',command:'printf second proposal'},trigger:{...cron,expr:'@hourly'}},id);
  expect(c.card.details).toContain('명령: printf approved → 명령: printf second proposal');
  expect(service.get(id)).toMatchObject({enabled:true,action:{command:'printf approved'},trigger:{expr:'@daily'}});
  await expect(service.decideApproval(b.card.id,decision(b,'approve'),'owner')).rejects.toMatchObject({status:409});
  await service.decideApproval(c.card.id,decision(c,'approve'),'owner');
  expect(service.get(id)).toMatchObject({enabled:true,action:{command:'printf second proposal'},trigger:{expr:'@hourly'}});
  await service.saveFromAgent(id,{enabled:false},origin);expect(service.get(id).enabled).toBe(false);
  const resume=await ask({enabled:true},id);expect(resume.card.operation).toBe('enable');expect(service.get(id).enabled).toBe(false);
 });

 it('runs the proposed command once without enabling or switching the live version',async()=>{
  const a=await ask(),id=a.card.automationId;
  const result=await service.decideApproval(a.card.id,decision(a,'trial'),'owner','interaction:one');
  expect(result.result.waiting).toBe(true);
  expect(await result.completion).toContain('approved');
  expect(service.get(id).enabled).toBe(false);
  expect(service.historyOf(id).items.map(entry=>entry.status)).toEqual(['ok']);
  expect(service.pendingApprovals()[0]?.card.trialResult).toContain('approved');
  const repeat=await service.decideApproval(a.card.id,decision(a,'trial'),'owner','interaction:one');expect(repeat.completion).toBeUndefined();
  expect(service.historyOf(id).items).toHaveLength(1);
 });

 it('refuses with a reason, remembers refusal across restart and never repeats an equivalent definition',async()=>{
  const a=await ask(),id=a.card.automationId;
  await expect(service.decideApproval(a.card.id,decision(a,'refuse'),'owner')).rejects.toThrow();
  const out=await service.decideApproval(a.card.id,decision(a,'refuse','not needed'),'owner');
  expect(out.result.message).toContain('not needed');
  await service.close();service=await start();
  expect(service.get(id).enabled).toBe(false);
  expect(await service.saveFromAgent(id,{enabled:true},origin)).toMatchObject({refused:true});
  const size=service.list().items.length;
  expect(await service.saveFromAgent(undefined,cmd,origin)).toMatchObject({refused:true,saved:{id}});
  expect(service.list().items).toHaveLength(size);
  expect(service.pendingApprovals()).toHaveLength(0);
  const revised=await ask({name:'new daily shell',enabled:true},id);
  expect(await service.decideApproval(revised.card.id,decision(revised,'revise','use a shorter timeout'),'owner')).toMatchObject({result:{waiting:false,message:expect.stringContaining('use a shorter timeout')}});
 });

 it('keeps the request with no time limit, over a restart too; waiting never enables it',async()=>{
  const a=await ask();await service.close();now+=approvalTtlMs-1000;service=await start();
  expect(service.pendingApprovals().map(item=>item.card)).toEqual([a.card]);
  now+=60*approvalTtlMs;expect(service.pendingApprovals()).toHaveLength(1);expect(service.get(a.card.automationId).enabled).toBe(false);
  await service.decideApproval(a.card.id,decision(a,'approve'),'owner');
  expect(service.get(a.card.automationId).enabled).toBe(true);
 });

 it('moves the same pending card to the next Control generation, with one writer',async()=>{
  const old=service,a=await ask();leadership.isLeader=()=>false;const successor=await start();
  await expect(successor.decideApproval(a.card.id,decision(a,'approve'),'owner')).rejects.toMatchObject({status:409});
  await old.releaseWriter();leadership.isLeader=()=>true;
  await expect(successor.decideApproval(a.card.id,decision(a,'approve'),'owner')).rejects.toMatchObject({status:409});
  await successor.takeOver();
  expect(successor.pendingApprovals().map(item=>item.card.hash)).toEqual([a.card.hash]);
  const answers=await Promise.allSettled([old.decideApproval(a.card.id,decision(a,'approve'),'owner'),successor.decideApproval(a.card.id,decision(a,'approve'),'owner'),successor.decideApproval(a.card.id,decision(a,'approve'),'owner')]);
  expect(answers.map(result=>result.status)).toEqual(['rejected','fulfilled','rejected']);
  expect(successor.get(a.card.automationId).enabled).toBe(true);
 });

 it('requests deletion, keeps running until approved, and allows existing manager authority only',async()=>{
  const safe=await service.create({name:'notice',trigger:cron,action:{type:'notify',message:'hi'}},'agent');
  const out=await service.deleteFromAgent(safe.id,origin);if(!('request' in out)||!out.request)throw new Error('expected request');
  expect(out.request.card).toMatchObject({operation:'delete',ownerOnly:false});
  expect(service.get(safe.id).enabled).toBe(true);
  await service.decideApproval(out.request.card.id,decision(out.request,'approve'),'manager');
  expect(()=>service.get(safe.id)).toThrow();
  const owner=await service.create(cmd,'owner');await expect(service.deleteFromAgent(owner.id,origin)).rejects.toMatchObject({status:403});
 });

 it('uses the same durable request for tools and batch answers, not ephemeral confirmation rules',async()=>{
  const cards:StoredApproval[]=[];
  const tool=automationTools(service,{...origin,authority:()=>({requester:{kind:'owner'},taintedBy:{kind:'automation',id:'tainted'}})},async request=>{cards.push(request);}).find(item=>item.name==='automation_save')!;
  const output=await tool.execute('c',{name:'cmd',trigger:'cron',cron:'@daily',action:'command',command:'printf cmd',enabled:true});
  expect(output.content[0]).toMatchObject({text:expect.stringContaining('Approval requested')});
  const a=cards[0]!,b=await ask({ ...cmd,name:'another' });
  const questions=new AsyncQuestions(),queue=new NativeQuestionQueueService({questions:()=>questions,mainSession:async id=>id,titles:async()=>new Map(),send:async()=>{throw new Error('ordinary approvals must not handle schedules');},close:async()=>{},approvals:()=>service.pendingApprovals(),decideApproval:(id,input)=>service.decideApproval(id,input,'owner').then(out=>out.result)});
  expect(questions.allOpen()).toHaveLength(0);expect((await queue.list('all')).questions.map(row=>row.askId).sort()).toEqual([a.card.id,b.card.id].sort());
  expect(await queue.answer({items:[{askId:a.card.id,answer:'항상 허용'},{askId:b.card.id,answer:'한 번 허용'}]})).toMatchObject([{ok:false,status:422},{ok:false,status:422}]);
  expect((await queue.answer({items:[{askId:a.card.id,answer:'켜기'},{askId:b.card.id,answer:'거절: 중복'}]})).map(row=>row.ok)).toEqual([true,true]);
  expect([service.get(a.card.automationId).enabled,service.get(b.card.automationId).enabled]).toEqual([true,false]);
 });

 it('never includes webhook secrets in a card or attachment; chat renderers retain the decision labels',async()=>{
  const a=await ask({name:'hook',trigger:{type:'webhook',signature:'github'},action:{type:'notify',message:'hook received'},enabled:true});
  const {secret,hookId}=await service.rotateSecret(a.card.automationId);
  const question=approvalQuestion(service.pendingApprovals()[0]!.card);
  const rendered=[askMessage(question,'0123456789abcdef'),askText(question,'Slack'),askText(question,'Telegram',200)];
  for(const body of rendered){const text=JSON.stringify(body);expect(text).not.toContain(secret);expect(text).not.toContain(hookId);expect(text).toContain('자동화 승인');}
  expect(askMessage(question,'0123456789abcdef').components.flatMap(row=>(row.components as {label:string}[]).map(item=>item.label))).toEqual(['켜기','한 번 시험 실행','거절','수정 요청','소유자 승인 열기']);
 });
});
