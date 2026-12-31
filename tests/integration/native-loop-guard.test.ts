import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {LoopGuard} from '../../apps/control/src/native-loop-guard.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,toolResults,userTexts} from './native-model.ts';

describe('LoopGuard',()=>{
 const call=(n:number,name='read_file',args:unknown={path:'/a'})=>({id:'c'+n,name,args});
 it('warns at 3 identical calls and blocks the 6th; a different call resets; key order does not matter; exempt tools never count',()=>{
  const guard=new LoopGuard(),notes:(string|undefined)[]=[];
  for(let n=1;n<=5;n++){expect(guard.before(call(n,'read_file',n%2?{path:'/a',x:1}:{x:1,path:'/a'}))).toBeUndefined();notes.push(guard.after(call(n),false));}
  expect(notes.map(Boolean)).toEqual([false,false,true,false,false]);
  expect(notes[2]).toContain('[AgentOS]');
  expect(guard.before(call(6,'read_file',{path:'/a',x:1}))).toMatchObject({block:true,reason:expect.stringContaining('6번')});
  // Something else in between starts over.
  expect(guard.before(call(7,'list_dir',{}))).toBeUndefined();
  expect(guard.before(call(8))).toBeUndefined();
  for(let n=0;n<10;n++){expect(guard.before(call(100+n,'todo_write',{}))).toBeUndefined();}
 });
 it('warns when the same call fails 3 times even with other calls between',()=>{
  const guard=new LoopGuard(),notes:(string|undefined)[]=[];
  for(let n=1;n<=3;n++){guard.before(call(n,'exec',{command:'false'}));notes.push(guard.after(call(n,'exec',{command:'false'}),true));guard.before(call(50+n,'list_dir',{}));guard.after(call(50+n,'list_dir',{}),false);}
  expect(notes.map(Boolean)).toEqual([false,false,true]);expect(notes[2]).toContain('실패');
 });
 /** Runs calls in order; each finishes with `result(index)` before the next starts. Notes and refusals by call number (1-based). */
 const play=(guard:LoopGuard,calls:{name:string;args:unknown}[],result:(index:number)=>unknown=index=>'same '+calls[index]!.name)=>{
  const notes=new Map<number,string>(),blocks=new Map<number,string>();
  calls.forEach((item,index)=>{
   const call={id:'p'+index,...item},blocked=guard.before(call);
   if(blocked){blocks.set(index+1,blocked.reason);return;}
   const note=guard.after(call,false,[{type:'text',text:String(result(index))}]);
   if(note)notes.set(index+1,note);
  });
  return {notes,blocks};
 };
 const a={name:'read_file',args:{path:'/a'}},b={name:'exec',args:{command:'cat /a'}},c={name:'list_dir',args:{}};
 it('notes two calls taking turns with the same results at the 3rd round and refuses the 5th round (ping-pong)',()=>{
  const {notes,blocks}=play(new LoopGuard(),Array.from({length:12},(_,index)=>index%2?b:a));
  expect([...notes.keys()]).toEqual([6]);
  expect(notes.get(6)).toContain('read_file → exec');expect(notes.get(6)).toContain('핑퐁');
  expect([...blocks.keys()]).toEqual([10,11,12]);
  expect(blocks.get(10)).toContain('번갈아');expect(blocks.get(10)).toContain('5번째');
 });
 it('sees a three-call cycle too, and a different call starts over',()=>{
  const cycle=Array.from({length:15},(_,index)=>[a,b,c][index%3]!);
  const {notes,blocks}=play(new LoopGuard(),cycle);
  expect([...notes.keys()]).toEqual([9]);expect(notes.get(9)).toContain('read_file → exec → list_dir');
  expect([...blocks.keys()]).toEqual([15]);
  const broken=play(new LoopGuard(),[a,b,a,b,a,{name:'write_file',args:{path:'/x',content:'y'}},b,a,b,a,b,a]);
  expect(broken.blocks.size).toBe(0);
 });
 it('lets alternating calls go on while their results change (polling that makes progress)',()=>{
  const {notes,blocks}=play(new LoopGuard(),Array.from({length:20},(_,index)=>index%2?b:a),index=>'step '+index);
  expect(notes.size).toBe(0);expect(blocks.size).toBe(0);
 });
 it('catches polling the children while nothing changes, however long ago their last step was, and starts over on a change',()=>{
  const wait={name:'wait_agent',args:{runId:'a'}},list={name:'list_agents',args:{}},six=<T,>(item:T)=>Array.from({length:6},()=>item);
  const stuck=play(new LoopGuard(),six(wait),index=>'now: last step ran exec ('+index*60+'s ago)');
  expect([...stuck.notes.keys()]).toEqual([3]);expect([...stuck.blocks.keys()]).toEqual([6]);
  expect(stuck.blocks.get(6)).toContain('waitingOn');
  expect([...play(new LoopGuard(),six(list)).blocks.keys()]).toEqual([6]);
  const moving=play(new LoopGuard(),Array.from({length:20},()=>wait),index=>'step '+index);
  expect(moving.notes.size+moving.blocks.size).toBe(0);
  // Four times the same, then news: the count starts at the news.
  expect([...play(new LoopGuard(),Array.from({length:9},()=>wait),index=>index<4?'old':'new').blocks.keys()]).toEqual([]);
  // Another set of working children is another question, also right after a refusal.
  const guard=new LoopGuard();
  for(let n=1;n<=6;n++){const item={id:'s'+n,...wait,state:'a,b'},blocked=guard.before(item);if(n<6)guard.after(item,false,'same');else expect(blocked?.block).toBe(true);}
  expect(guard.before({id:'s7',...wait,state:'b'})).toBeUndefined();
 });
});

describe('loop guard in the agent loop',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});await writeFile(join(workspace,'a.txt'),'hello');},60000);
 afterEach(async()=>{await service?.close();await f.close();},60000);
 it('steers a note after the third identical call, blocks the sixth, and offers the web tools',async()=>{
  const model=scriptedModel((_request,call)=>call<7?{tools:[{name:'read_file',args:{path:join(workspace,'a.txt')}}]}:{text:'다른 방법을 쓰겠습니다.'});
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'반복해 보세요',idempotencyKey:'loop-1'});
  const done=await service.completion(accepted.runId);
  expect(done.finalText).toContain('다른 방법');
  const requests=model.requests;
  // web_search and web_fetch from the start; session_search is optional (found with tool_search, native-prompt.ts) and not listed.
  expect(toolNamesOf(requests[0]!)).toEqual(expect.arrayContaining(['web_search','web_fetch','tool_search']));
  expect(JSON.stringify((requests[0]!.context as {tools:unknown[]}).tools)).not.toContain('session_search');
  // The note reaches the model right after the third result, once.
  const notes=userTexts(requests.at(-1)!).filter(text=>text.startsWith('[AgentOS]')&&text.includes('3번 연속'));
  expect(notes).toHaveLength(1);
  expect(userTexts(requests[3]!).some(text=>text.includes('3번 연속'))).toBe(true);
  expect(userTexts(requests[2]!).some(text=>text.includes('3번 연속'))).toBe(false);
  const results=toolResults(requests.at(-1)!);
  expect(results).toHaveLength(7);
  expect(results.slice(0,5).every(result=>result.text.includes('hello'))).toBe(true);
  expect(results[5]!.text).toContain('차단');expect(results[6]!.text).toContain('차단');
 },60000);
});
