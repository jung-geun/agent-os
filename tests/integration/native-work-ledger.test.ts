import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeTodoList} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {allWaiting,changesState,FinishGate,lostItems,readLedger} from '../../apps/control/src/native-work-ledger.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

type Item={content:string;status:'pending'|'in_progress'|'completed';waitingOn?:'owner'|'work'};
const item=(content:string,status:Item['status']='in_progress',waitingOn?:Item['waitingOn']):Item=>({content,status,...waitingOn?{waitingOn}:{}});
const todo=(todos:Item[],dropped?:{content:string;reason:string}[])=>({name:'todo_write',args:{todos,...dropped?{dropped}:{}}});
const reminder='[AgentOS] Your todo list still has open items',note='[AgentOS] Open items of your todo list';

describe('work ledger rules',()=>{
 it('keeps open items unless they are dropped with a reason',()=>{
  const before=[item('Fix  auth'),item('done','completed'),item('b','pending')];
  expect(lostItems(before,{todos:[item('fix auth','completed')]})).toMatch(/missing[\s\S]*- b$/);
  expect(lostItems(before,{todos:[item('fix auth')],dropped:[{content:'B',reason:'not needed'}]})).toBeNull();
  expect(NativeTodoList.safeParse({todos:[item('a')],dropped:[{content:'b'}]}).success).toBe(false);
  expect(NativeTodoList.safeParse({todos:[item('a')],dropped:[{content:'b',reason:' '}]}).success).toBe(false);
  expect(NativeTodoList.safeParse({todos:[]}).success).toBe(false);
  expect(NativeTodoList.safeParse({todos:[],dropped:[{content:'b',reason:'not needed'}]}).success).toBe(true);
 });
 it('accepts a waiting mark only for what is really there, and on every open item',()=>{
  const owner=item('a','pending','owner'),work=item('b','pending','work');
  expect(allWaiting([owner,work],{owner:true,work:true})).toBe(true);
  expect(allWaiting([owner],{owner:false,work:true})).toBe(false);
  expect(allWaiting([work],{owner:true,work:false})).toBe(false);
  expect(allWaiting([work,item('c')],{owner:true,work:true})).toBe(false);
 });
 it('stops after two continuations without progress; a list seen before is none',()=>{
  const a=[item('a')],b=[item('a','pending')],gate=new FinishGate(a);
  expect([gate.goesOn(),gate.goesOn(),gate.goesOn()]).toEqual([true,true,false]);
  gate.written(b);expect(gate.goesOn()).toBe(true);
  gate.written(a);gate.written(b);expect([gate.goesOn(),gate.goesOn()]).toEqual([true,false]);
  gate.acted();expect(gate.goesOn()).toBe(true);
 });
 it('tells changes from reading',()=>{
  const changes=(name:string,args:unknown,details?:unknown)=>changesState(name,args,'/w',details);
  expect(changes('exec',{command:'git status'})).toBe(false);expect(changes('exec',{command:'npm install'})).toBe(true);
  expect(changes('exec',{command:'npm install'},{exitCode:1})).toBe(false);
  expect(changes('write_file',{path:'/w/a'})).toBe(true);expect(changes('spawn_agent',{})).toBe(true);
  for(const name of ['read_file','wait_agent','list_agents','todo_write','jobs'])expect(changes(name,{}),name).toBe(false);
 });
 it('adds a table an older Control can live with',async()=>{
  const name='0086_native_work_ledgers.sql';
  expect(classifyMigration(name,await readFile(join(import.meta.dirname,'../../packages/db/migrations',name),'utf8'))).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
 });
});

describe('finish gate in the agent loop',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:Parameters<typeof scriptedModel>[0]){
  const model=scriptedModel(decide),service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,projectWakeMs:50,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await service.createSession({});
  const send=(message:string)=>service.submit(session.id,{message,idempotencyKey:randomUUID()});
  const say=async(message:string)=>service.completion((await send(message)).runId,AbortSignal.timeout(20_000));
  return {model,service,session,send,say};
 }
 const last=(request:Parameters<typeof userTexts>[0])=>userTexts(request).at(-1)!;
 const until=async(check:()=>unknown,label:string)=>{for(let i=0;i<400;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out: '+label);};

 it('carries open items into the next run, says so only then, and needs a reason to drop one',async()=>{
  const script:Turn[]=[{tools:[todo([item('첫째','completed'),item('둘째'),item('셋째','pending')])]},{text:'멈춤'},{text:'멈춤'},{text:'멈춤'},
   {tools:[todo([item('새 일')])]},{tools:[todo([item('둘째','completed'),item('새 일','completed')],[{content:'셋째',reason:'필요 없어짐'}])]},{text:'끝'},{text:'안녕하세요'}];
  const {model,session,say}=await make((_request,call)=>script[call]!);
  expect((await say('시작')).finalText).toMatch(/할 일 2개가 남았지만 .*: 둘째, 셋째/);
  expect(last(model.requests[0]!)).not.toContain(note);
  expect(model.requests).toHaveLength(4);
  // Another service on the same database: the list is stored, not remembered.
  expect((await readLedger(f.db,session.id)).todos.map(todo=>todo.content)).toEqual(['첫째','둘째','셋째']);
  expect((await say('다른 이야기')).finalText).toBe('끝');
  const second=last(model.requests[4]!);
  expect(second).toContain('다른 이야기');expect(second).toContain(note);expect(second).toContain('- [in_progress] 둘째');expect(second).not.toContain('첫째');
  const refused=toolResults(model.requests[5]!).at(-1)!.text;
  expect(refused).toContain('- 둘째\n- 셋째');
  expect((await say('안녕')).finalText).toBe('안녕하세요');
  expect(last(model.requests.at(-1)!)).not.toContain(note);
  expect(model.requests).toHaveLength(8);
 });

 it('goes on as long as something changes, however often the agent stops',async()=>{
  const names=['a','b','c','d'],list=(done:number)=>todo(names.map((name,index)=>item(name,index<done?'completed':index===done?'in_progress':'pending')));
  const {model,say}=await make((_request,call)=>call%2?{text:'중간 보고 '+call}:{tools:[list(call/2)]});
  expect((await say('넷 다 해줘')).finalText).toBe('중간 보고 9');
  expect(model.requests).toHaveLength(10);
  expect(model.requests.filter(request=>last(request).startsWith(reminder))).toHaveLength(8);
 });

 it('counts reading as no progress',async()=>{
  const {model,say}=await make((_request,call)=>call===0?{tools:[todo([item('조사')])]}:call%2?{text:'아직'}:{tools:[{name:'list_dir',args:{path:'.'}}]});
  expect((await say('해줘')).finalText).toMatch(/^아직\n\n\(할 일 1개가 남았지만/);
  expect(model.requests).toHaveLength(6);
 });

 it('ends while an open question holds the item, not on the mark alone',async()=>{
  const {model,service,session,say}=await make((_request,call)=>call===0?{tools:[todo([item('배포','in_progress','owner')])]}:call===1?{text:'어디에 배포할까요?'}
   :call===2?{tools:[{name:'ask_user',args:{question:'어디에 배포할까요?',kind:'text',wait:false}}]}:{text:'답을 기다립니다'});
  const result=await say('배포해줘');
  expect(result.state).toBe('succeeded');expect(result.finalText).toContain('답을 기다립니다');expect(result.finalText).not.toContain('할 일');
  expect(service.questions.open(session.id)).toHaveLength(1);
  expect(last(model.requests[2]!)).toContain(reminder);expect(model.requests).toHaveLength(4);
 });

 it('ends while a child works on a marked item; its end wakes the conversation, which goes on with the list',async()=>{
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const main:Turn[]=[{tools:[todo([item('조사 맡기기','in_progress','work')]),{name:'spawn_agent',args:{role:'task',task:'조사'}}]},{text:'맡겼습니다'}];
  const mains:Parameters<typeof userTexts>[0][]=[];
  const {service,session,say}=await make(request=>{
   if(systemPromptOf(request).includes('started by AgentOS Agent'))return {hold,text:'조사 결과'};
   mains.push(request);
   return main[mains.length-1]??(mains.length===3?{text:'NO_REPLY'}:mains.length===4?{tools:[todo([item('조사 맡기기','completed')])]}:{text:'다 끝났습니다'});
  });
  try{
   expect((await say('조사해줘')).finalText).toMatch(/^맡겼습니다/);expect(mains).toHaveLength(2);
  }finally{release();}
  await until(async()=>(await service.detail(session.id)).runs.some(run=>run.finalText==='다 끝났습니다'),'the wake to finish the list');
  expect(last(mains[2]!)).toContain(note);expect(last(mains[2]!)).toContain('waiting on work');
  // The child is gone, so the mark no longer holds: a silent end is sent back.
  expect(last(mains[3]!)).toContain(reminder);
 });

 it('does not push on work the owner stopped until the agent takes the list up again',async()=>{
  const {model,service,session,send,say}=await make((_request,call)=>call===0?{tools:[todo([item('긴 작업')])]}:call===1?{hold:new Promise(()=>undefined),text:''}
   :call===2?{text:'네'}:call===3?{tools:[todo([item('긴 작업','pending')])]}:{text:'계속 중'});
  const accepted=await send('길게 해줘');
  await until(()=>model.requests.length===2,'the second request');
  await service.cancel(accepted.runId);
  expect((await service.completion(accepted.runId)).state).toBe('cancelled');
  expect(model.requests).toHaveLength(2);
  expect(await readLedger(f.db,session.id)).toMatchObject({stopped:true});
  expect((await say('고마워')).finalText).toBe('네');
  expect(model.requests).toHaveLength(3);
  expect(last(model.requests[2]!)).toContain('The owner stopped this work');
  expect((await say('이어서 해줘')).finalText).toContain('할 일 1개가 남았지만');
  expect(model.requests).toHaveLength(7);
  expect(await readLedger(f.db,session.id)).toMatchObject({stopped:false});
 });

 it('leaves plan mode alone, and a rewound run takes its list with it',async()=>{
  const {model,service,session,say}=await make((_request,call)=>call===0?{tools:[todo([item('구현')])]}:{text:'보고'});
  await service.setSessionPermissionMode(session.id,{mode:'plan'});
  expect((await say('계획만')).finalText).toBe('보고');expect(model.requests).toHaveLength(2);
  const [run]=(await service.detail(session.id)).runs;
  await f.db.sql`UPDATE native_runs SET rewound_at=${new Date().toISOString()} WHERE id=${run!.id}`;
  expect((await readLedger(f.db,session.id)).todos).toEqual([]);
 });
});
