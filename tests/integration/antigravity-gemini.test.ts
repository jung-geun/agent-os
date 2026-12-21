import {chmod,mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {AntigravityModelConnectionService} from '../../apps/control/src/antigravity-model-connections.ts';
import {buildAgyPrompt,classifyAgyFailure,parseAgyModels,readAgyOutput,readAgyUsage} from '../../apps/control/src/antigravity-gemini.ts';

/* The Gemini (Antigravity CLI) model connection against a FAKE `agy` shell script (the real CLI is never run here). State goes through marker files. */

const fakeAgy=`#!/bin/sh
d="\${0%/*}"
echo "$1" >> "$d/calls.txt"
case "$1" in
 --version) echo "1.6.1"; exit 0;;
 login) if [ -f "$d/signed-out" ]; then echo "Error: not signed in; run 'agy login' to sign in" >&2; exit 1; fi; exit 0;;
 models) printf '%s\\n' 'gemini-3.5-flash' 'gemini-3.5-pro' 'claude-other'; exit 0;;
 usage) echo '{"plan":"Pro","quota":{"remaining_percent":71,"email":"a@b.c"}}'; exit 0;;
esac
/usr/bin/env > "$d/env.txt"; pwd > "$d/cwd.txt"; printf '%s\\n' "$@" > "$d/args.txt"
mode=ok; [ -f "$d/mode" ] && mode=$(/bin/cat "$d/mode")
case "$mode" in
 ok) printf '%s\\n' '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"안녕"}}' '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"하세요"}}' '{"event":"result","result":{"status":"SUCCESS","response":"안녕하세요","usage":{"total_tokens":7}}}';;
 quota) printf '%s\\n' '{"event":"result","result":{"status":"ERROR","response":"","error":"RESOURCE_EXHAUSTED: quota exceeded"}}'; exit 1;;
esac
`;

let dir:string,root:string,service:AntigravityModelConnectionService;
const authority=()=>({signal:new AbortController().signal,assertCurrent:async()=>undefined});
const request=(text:string)=>({context:{systemPrompt:'sys',messages:[{role:'user',content:text,timestamp:1}],tools:[]},options:{}}) as never;
const calls=async()=>(await readFile(join(dir,'calls.txt'),'utf8').catch(()=>'')).split('\n').filter(Boolean);
const drain=async(iterable:AsyncIterable<{type:string}>)=>{const out:{type:string}[]=[];for await(const event of iterable)out.push(event);return out;};

beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'agy-fake-'));root=await mkdtemp(join(tmpdir(),'agy-root-'));
 await writeFile(join(dir,'agy'),fakeAgy);await chmod(join(dir,'agy'),0o755);
 service=new AntigravityModelConnectionService(join(root,'model-providers'),{antigravity:{binaryPath:join(dir,'agy'),home:root,pathEnv:dir}});
 await mkdir(join(root,'model-providers'),{recursive:true});
});
afterEach(async()=>{await service.close();await rm(dir,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});

describe('agy output readers',()=>{
 it('reads Gemini models out of text and JSON, and leaves other vendors out',()=>{
  expect(parseAgyModels('gemini-3.5-flash\nclaude-x\n* gemini-3.5-pro (default)').map(model=>model.id)).toEqual(['gemini-3.5-flash','gemini-3.5-pro']);
  expect(parseAgyModels(JSON.stringify({models:[{id:'gemini-a',display_name:'A'},'gpt-5']}))).toEqual([{id:'gemini-a',name:'A'}]);
  expect(parseAgyModels('nothing here')).toEqual([]);
 });
 it('classifies failures and reads events',()=>{
  expect(classifyAgyFailure('Error: not signed in',1).type).toBe('authentication_error');
  expect(classifyAgyFailure('RESOURCE_EXHAUSTED',1).type).toBe('rate_limit_error');
  expect(classifyAgyFailure('weird',3).message).toContain('종료 코드 3');
  expect(readAgyOutput('{"event":"result","result":{"status":"SUCCESS","response":"x","usage":{"total_tokens":3}}}\n')).toMatchObject({seen:true,response:'x',totalTokens:3});
  expect(readAgyUsage('{"quota":{"remaining_percent":71,"email":"a@b.c"}}')).toEqual(['quota › remaining_percent: 71']);
 });
 it('reads real CLI quota buckets, not the command envelope token counts',()=>{
  const reply={status:'SUCCESS',usage:{total_tokens:99},command:{name:'usage',data:{groups:[{name:'Gemini',buckets:[
   {name:'Standard',window:'5h',remaining_fraction:0.713,reset_time:'2026-01-01T12:00:00Z',email:'hidden@example.invalid'},
   {id:'weekly',remaining_fraction:0},{name:'Invalid',remaining_fraction:2},{name:'Missing'},
  ]}]}}};
  const lines=['Gemini › Standard (5h): 71.3% 남음 · 초기화 2026-01-01T12:00:00.000Z','Gemini › weekly: 0% 남음'];
  expect(readAgyUsage(JSON.stringify(reply))).toEqual(lines);
  expect(readAgyUsage(JSON.stringify({event:'result',result:reply}))).toEqual(lines);
  expect(readAgyUsage(JSON.stringify({...reply,command:{data:{groups:[]}}}))).toEqual([]);
 });
 it('builds one prompt: system, newest turns, a flag-looking question kept safe',()=>{
  expect(buildAgyPrompt({messages:[{role:'user',content:'-rf'}]})).toBe('질문: -rf');
  const long=buildAgyPrompt({systemPrompt:'S',messages:[{role:'user',content:'a'.repeat(500)},{role:'user',content:'마지막'}]},{maxPromptChars:400,maxSystemChars:100});
  expect(long).toContain('마지막');expect(long).toContain('길이 제한으로 뺐습니다');
 });
});

describe('Gemini (Antigravity CLI) connection',()=>{
 it('detects the install and the login without starting anything else when signed out',async()=>{
  await writeFile(join(dir,'signed-out'),'');
  const status=await service.status();
  expect(status.probe).toMatchObject({installed:true,version:'1.6.1',login:'required'});
  expect(status.canConnect).toBe(false);
  await expect(service.connectAntigravity({})).rejects.toMatchObject({code:'provider_reauthentication_required'});
  const events=await drain(service.antigravity.stream({modelId:'gemini-antigravity-default',context:{messages:[{role:'user',content:'hi'}]}}));
  expect(events.at(-1)).toMatchObject({type:'error'});
  expect((await calls()).filter(call=>['models','usage','-p'].includes(call))).toEqual([]);
 });
 it('connects, lists its models in the connection list, runs a reply in an empty scratch folder without API keys',async()=>{
  process.env.GEMINI_API_KEY='must-not-reach-the-cli';
  try{
   const result=await service.connectAntigravity({name:'내 Gemini'});
   expect(result.created).toBe(true);
   const {items}=await service.connections();
   const mine=items.find(item=>item.providerId==='antigravity-cli') as unknown as {id:string;label:string;status:string;models:{id:string}[]};
   expect(mine).toMatchObject({label:'내 Gemini',status:'configured'});
   expect(mine.models.map(model=>model.id)).toEqual(['gemini-antigravity-default','gemini-3.5-flash','gemini-3.5-pro']);
   const events=await drain(service.streamApproved(mine.id,'gemini-3.5-flash',request('안녕'),authority()));
   expect(events.map(event=>event.type)).toEqual(['start','text_start','text_delta','text_delta','text_end','done']);
   const args=(await readFile(join(dir,'args.txt'),'utf8')).split('\n');
   expect(args).toEqual(expect.arrayContaining(['-p','--output-format','stream-json','--model','gemini-3.5-flash']));
   expect(args).not.toContain('--dangerously-skip-permissions');
   const cwd=(await readFile(join(dir,'cwd.txt'),'utf8')).trim();
   expect(cwd).toContain('agentos-agy-');await expect(stat(cwd)).rejects.toThrow();
   expect(await readFile(join(dir,'env.txt'),'utf8')).not.toContain('GEMINI_API_KEY');
   expect(service.health.get(mine.id)).toBeUndefined();
  }finally{delete process.env.GEMINI_API_KEY;}
 });
 it('uses advertised Gemini effort aliases and preserves pinned legacy aliases',async()=>{
  await service.connectAntigravity({});
  const connection=(await service.antigravity.connection())!;
  // Existing selected raw CLI IDs must stay usable.
  const p=join(dir,'agy');const original=await readFile(p,'utf8');
  await writeFile(p,original.replace("'gemini-3.5-flash' 'gemini-3.5-pro'","'gemini-4-carbon-low' 'gemini-4-carbon-high' 'gemini-pro-orchestrator'"));
  await service.discover(connection.id,authority());
  expect((await service.models(connection.id)).items.find(model=>model.id==='gemini-4-carbon')).toMatchObject({reasoning:true,efforts:['low','high'],defaultEffort:'low'});
  const input={context:{messages:[{role:'user',content:'ok',timestamp:1}],tools:[]},options:{reasoning:'xhigh'}} as never;
  await drain(service.streamApproved(connection.id,'gemini-4-carbon',input,authority()));
  expect((await readFile(join(dir,'args.txt'),'utf8')).trim().split('\n').at(-1)).toBe('gemini-4-carbon-high');
  await drain(service.streamApproved(connection.id,'gemini-4-carbon-low',input,authority()));
  expect((await readFile(join(dir,'args.txt'),'utf8')).trim().split('\n').at(-1)).toBe('gemini-4-carbon-low');
 });
 it('says what a quota failure was and sets the connection aside; check and usage and disconnect work by id',async()=>{
  await service.connectAntigravity({});
  const id=(await service.antigravity.connection())!.id;
  const check=await service.check(id,authority());
  expect(check).toMatchObject({ok:true,stage:'done',models:3});
  expect(await service.usage(id,authority())).toMatchObject({antigravityUsage:{available:true,lines:['plan: Pro','quota › remaining_percent: 71']}});
  expect((await service.connections()).items.find(item=>item.id===id)).toMatchObject({antigravityUsage:{available:true,lines:['plan: Pro','quota › remaining_percent: 71']}});
  await writeFile(join(dir,'mode'),'quota');
  const failed=await service.check(id,authority());
  expect(failed).toMatchObject({ok:false,stage:'inference',code:'provider_rate_limited'});
  expect(failed.message).toContain('한도');
  await service.disconnect(id,authority());
  expect((await service.connections()).items.some(item=>item.providerId==='antigravity-cli')).toBe(false);
  await expect(service.models(id)).rejects.toBeTruthy();
 });
 it('keeps the new routes owner-only for agents',()=>{
  expect(agentRoutePolicy('GET','/api/model-cli/antigravity')).toBe('deny');
  expect(agentRoutePolicy('POST','/api/model-cli/antigravity/connect')).toBe('deny');
 });
});
