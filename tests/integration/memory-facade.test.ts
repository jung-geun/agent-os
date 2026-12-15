import {describe,expect,it} from 'vitest';
import {MemoryFacade} from '../../apps/control/src/memory-facade.ts';
import type {MemoryNote,NativeMemory} from '../../apps/control/src/native-memory.ts';

const note=(title:string):MemoryNote=>({title,content:title+' 내용',kind:'knowledge',date:null,ref:'memory:1'});
function fake(name:string,options:{read?:boolean}={}){
 const calls:string[]=[];
 const memory:NativeMemory={
  status:()=>({state:'ready',detail:name}),
  search:async(query,limit)=>{calls.push('search:'+query+':'+limit);return [note(name)];},
  remember:async input=>{calls.push('remember:'+input.title);return {ref:'memory:9'};},
  record:async input=>{calls.push('record:'+input.slug);},
  ...options.read?{read:async ref=>{calls.push('read:'+ref);return {ref,title:name,content:'c',kind:'knowledge',date:null,scope:'project' as const,project:null,tags:[],truncated:false};}}:{}
 };
 return {memory,calls};
}

describe('memory facade: no provider',()=>{
 it('is unavailable without a fallback: nothing found, journaling skipped, writes refused',async()=>{
  const facade=new MemoryFacade();
  expect(facade.available).toBe(false);expect(facade.provider).toBeNull();
  expect(facade.status().state).toBe('unavailable');
  expect(await facade.search('x',3)).toEqual([]);
  await expect(facade.record({slug:'run-1',title:'t',content:'c'})).resolves.toBeUndefined();
  await expect(facade.remember({title:'t',content:'c'})).rejects.toMatchObject({code:'memory_unavailable',status:503});
  expect(facade.read).toBeUndefined();
 });
 it('answers from the fallback store when there is one',async()=>{
  const old=fake('old-store',{read:true});
  const facade=new MemoryFacade({fallback:old.memory});
  expect(facade.available).toBe(true);
  expect(facade.status()).toEqual({state:'ready',detail:'old-store'});
  expect((await facade.search('q',2))[0]!.title).toBe('old-store');
  await facade.remember({title:'a',content:'b'});await facade.record({slug:'s',title:'t',content:'c'});
  await facade.read!('memory:1');
  expect(old.calls).toEqual(['search:q:2','remember:a','record:s','read:memory:1']);
 });
});

describe('memory facade: one provider',()=>{
 it('delegates search, remember, record and read to the provider and falls back when it leaves',async()=>{
  const old=fake('old-store'),vault=fake('vault',{read:true});
  const changes:(string|null)[]=[];
  const facade=new MemoryFacade({fallback:old.memory,onChange:provider=>changes.push(provider?.id??null)});
  const withdraw=facade.provide('agent-vault',vault.memory);
  expect(facade.provider).toEqual({id:'agent-vault'});
  expect(facade.status().detail).toBe('vault');
  expect((await facade.search('q',4,{kind:'log'}))[0]!.title).toBe('vault');
  await facade.remember({title:'r',content:'c'});await facade.record({slug:'run-2',title:'t',content:'c'});
  const read=facade.read!;await read('memory:5');
  expect(vault.calls).toEqual(['search:q:4','remember:r','record:run-2','read:memory:5']);
  expect(old.calls).toEqual([]);
  withdraw();withdraw();// idempotent
  expect(facade.provider).toBeNull();expect(changes).toEqual(['agent-vault',null]);
  expect((await facade.search('q'))[0]!.title).toBe('old-store');
  // a read function taken while the provider was on does not call the gone provider
  await expect(read('memory:5')).rejects.toMatchObject({code:'memory_unavailable'});
  expect(vault.calls.length).toBe(4);
 });
 it('refuses a second provider, keeps the first, and lets a new one in after withdrawal',async()=>{
  const a=fake('a'),b=fake('b');
  const facade=new MemoryFacade();
  const withdrawA=facade.provide('plugin-a',a.memory);
  expect(()=>facade.provide('plugin-b',b.memory)).toThrowError(expect.objectContaining({code:'memory_provider_conflict',status:409}));
  expect(facade.provider).toEqual({id:'plugin-a'});
  expect((await facade.search('x'))[0]!.title).toBe('a');
  withdrawA();
  const withdrawB=facade.provide('plugin-b',b.memory);
  withdrawA();// the old handle must not remove the new provider
  expect(facade.provider).toEqual({id:'plugin-b'});
  withdrawB();
  expect(()=>facade.provide(' ',a.memory)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
 it('never lets an onChange listener break a registration',()=>{
  const facade=new MemoryFacade({onChange:()=>{throw new Error('listener');}});
  const withdraw=facade.provide('x',fake('x').memory);
  expect(facade.provider).toEqual({id:'x'});withdraw();expect(facade.provider).toBeNull();
 });
});
