import {mkdir,readFile,readdir,stat,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeQuestion} from '@agent-os/contracts/native-agent';
import {permissionChoice} from '@agent-os/contracts/tool-permissions';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {cacheBudget,shownArgs,LlmRedaction,llmRedactionSettingRows,redactionPromptLine,SecretVault} from '../../apps/control/src/llm-redaction.ts';
import {lightText} from '../../apps/control/src/light-model.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn,nativeLightSpec} from './native-model.ts';
import {samples} from './secret-samples.ts';

/*
 * Hidden secrets in model requests (apps/control/src/llm-redaction.ts, docs/guest-safety.md §5.4): real SQLite, the real Pi loop, real
 * tools and files; only the model is scripted, and every assertion reads the request bodies it received.
 */
const KEY=samples.anthropic,LEAKED_VALUE='hunter2-Secret9',DISCORD=samples.discord,CEPH=samples.cephx,PEM=samples.pem;
const PEM_BODY='b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB';
const GITHUB='ghp_'+'FakeFixtureabcdefghijklmnopqrstuv0123';
const values=[KEY,LEAKED_VALUE,DISCORD,CEPH,PEM_BODY,GITHUB];
const leaked=(value:unknown)=>{const text=JSON.stringify(value);return values.filter(item=>text.includes(item));};
const placeholders=(text:string)=>[...text.matchAll(/⟦secret:([a-z0-9-]+):(\d+)⟧/g)].map(match=>match[0]);
const first=(text:string,kind:string)=>new RegExp('⟦secret:'+kind+':\\d+⟧').exec(text)?.[0];
const allText=(request:ModelStreamRequest)=>JSON.stringify((request.context as {messages:unknown}).messages);

describe('LLM requests carry placeholders for secrets',()=>{
 let f:IntegrationFixture,workspace:string,page:Server|undefined,seen:string[]=[];
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{safety.reset();f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});seen=[];},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();page?.close();page=undefined;await f?.close();safety.reset();},60000);
 async function make(model:ReturnType<typeof scriptedModel>,options:{taintConfirmMs?:number;model?:string}={}){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{retries:0},webGuard:{allowAddress:address=>address==='127.0.0.1'},taintConfirmMs:options.taintConfirmMs??20_000});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:options.model??nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(30_000));
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let i=0;i<600;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const events=async(service:NativeAgentService,sessionId:string,type:string)=>(await service.detail(sessionId)).events.filter(event=>event.type===type).map(event=>event.payload as Record<string,unknown>);
 const message='배포 준비: API 키는 '+KEY+' 이고 DB_PASSWORD='+LEAKED_VALUE+' 입니다. 봇 토큰 '+DISCORD+' 도 같이 씁니다. 서버 10.20.30.40, 담당 ops@example.com. 다시 한 번 키: '+KEY;
 const secretsFile='[client.admin]\n\tkey = '+CEPH+'\n\n'+PEM+'\n\nANTHROPIC_API_KEY='+KEY+'\nDB_PASSWORD='+LEAKED_VALUE+'\nhost 10.20.30.40\n';

 it('keeps a local vault placeholder masked in the arguments sent to a sandbox',async()=>{
  let payload='';const model=scriptedModel((request):Turn=>{
   const user=userTexts(request).at(-1)??'',arg=first(user,'api-key');
   return !toolResults(request).length&&arg?{tools:[{name:'write_file',args:{path:'sample.txt',content:arg}}]}:{text:'done'};
  });const service=await make(model);
  service.devHosts={locations:async()=>[],pin:async()=>{throw new Error('not configured');},selected:async()=>'fake-box',select:async()=>{},check:()=>{},status:()=>'connected',
   forRun:()=>({available:false,prepare:async()=>{throw Error('not the remote transport');},judge:()=>undefined,tools:()=>[],settle:async()=>null}),
   sandbox:()=>({alias:'fake-box',full:false/* full mode refuses remote writes */,root:'/fake/work',guide:'sandbox fake-box',file:async(_op,_path,args)=>{payload=String((args as {content:string}).content);return 'ok';},bytes:async()=>null,exec:async()=>({code:0,truncated:false,output:''})})};
  const session=await service.createSession({});expect((await finish(service,(await send(service,session.id,'Use the placeholder: '+KEY)).runId)).state).toBe('succeeded');
  expect(first(payload,'api-key')).toBe(payload);expect(payload.length).toBeGreaterThan(0);expect(payload).not.toContain(KEY);
 });
 it('(a)(b) user messages and tool results carry placeholders; the same value keeps its placeholder, also after a restart',async()=>{
  await writeFile(join(workspace,'secrets.txt'),secretsFile);
  const model=scriptedModel((request):Turn=>toolResults(request).length?{text:'읽었습니다.'}:{tools:[{name:'read_file',args:{path:'secrets.txt'}}]});
  let service=await make(model);
  const session=await service.createSession({});
  expect((await finish(service,(await send(service,session.id,message)).runId)).state).toBe('succeeded');
  expect(model.requests).toHaveLength(2);
  for(const request of model.requests)expect(leaked(request)).toEqual([]);
  const [user]=userTexts(model.requests[0]!);
  // IP addresses and e-mail addresses stay; the key appears twice under one placeholder; different values, different numbers.
  expect(user).toContain('10.20.30.40');expect(user).toContain('ops@example.com');
  const key=first(user!,'api-key')!,password=first(user!,'password')!,token=first(user!,'token')!;
  expect(user!.split(key).length-1).toBe(2);
  expect(new Set([key,password,token]).size).toBe(3);
  expect(new Set([key,password,token].map(item=>item.replace(/\D/g,''))).size).toBe(3);
  // The tool result: the cephx key and the private key hidden, the known values under the same placeholders.
  const result=toolResults(model.requests[1]!).at(-1)!.text;
  expect(result).toContain('key = ⟦secret:key:');
  expect(first(result,'private-key')).toBeDefined();
  expect(result).toContain('ANTHROPIC_API_KEY='+key);
  expect(result).toContain('DB_PASSWORD='+password);
  expect(result).toContain('host 10.20.30.40');
  // The first request is a prefix of the second (the prompt cache holds): the earlier messages did not change.
  expect(JSON.stringify((model.requests[1]!.context as {messages:unknown[]}).messages[0])).toBe(JSON.stringify((model.requests[0]!.context as {messages:unknown[]}).messages[0]));
  // The system prompt says what a placeholder is.
  expect(systemPromptOf(model.requests[0]!)).toContain(redactionPromptLine.trim());
  // Kept encrypted in the private store (0600), never in plain text.
  const files=(await readdir(f.config.privateDir)).filter(name=>/^llm-redaction-[0-9a-f]{32}\.json$/.test(name));
  expect(files).toHaveLength(1);
  expect((await stat(join(f.config.privateDir,'llm-redaction-key'))).mode&0o777).toBe(0o600);
  expect((await stat(join(f.config.privateDir,files[0]!))).mode&0o777).toBe(0o600);
  const stored=await readFile(join(f.config.privateDir,files[0]!),'utf8');
  expect(leaked(stored)).toEqual([]);expect(stored).not.toContain('⟦secret:');
  // A restart: a new service reads the mapping back; the same values get the same placeholders.
  for(const item of services.splice(0))await item.close();
  service=await make(model);
  await finish(service,(await send(service,session.id,'다시: '+LEAKED_VALUE+' / '+KEY+' / 새 토큰 '+GITHUB)).runId);
  const again=userTexts(model.requests.at(-1)!).at(-1)!;
  expect(again).toContain(password);expect(again).toContain(key);
  const fresh=first(again,'token')!;
  expect([key,password,token]).not.toContain(fresh);
  expect(leaked(model.requests.at(-1))).toEqual([]);
 },90000);

 it('(c) placeholders in exec and write_file arguments run with the real values; the journal and the next request keep the placeholders',async()=>{
  let key='';
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request);
   if(!results.length){
    key=first(userTexts(request)[0]!,'api-key')!;
    return {tools:[{name:'write_file',args:{path:'restored.txt',content:'KEY='+key+'\n'}},{name:'exec',args:{command:'printf %s '+key+' >> out.txt && cat out.txt'}}]};
   }
   return {text:'끝: '+results.map(item=>item.text).join(' | ').slice(0,400)};
  });
  const service=await make(model),session=await service.createSession({});
  const done=await finish(service,(await send(service,session.id,'이 키로 설정해 줘: '+KEY)).runId);
  expect(done.state).toBe('succeeded');
  expect(await readFile(join(workspace,'restored.txt'),'utf8')).toBe('KEY='+KEY+'\n');
  expect(await readFile(join(workspace,'out.txt'),'utf8')).toBe(KEY);
  for(const request of model.requests)expect(leaked(request)).toEqual([]);
  // What exec printed (the real key) reached the model as the same placeholder.
  expect(toolResults(model.requests[1]!).find(item=>item.name==='exec')!.text).toContain(key);
  const starts=await events(service,session.id,'tool.start'),results=await events(service,session.id,'tool.result');
  expect(JSON.stringify(starts)).toContain(key);
  expect(leaked(starts)).toEqual([]);
  expect(leaked(results)).toEqual([]);
  expect(done.finalText).not.toContain(KEY);
 },90000);

 it('(c2) a sub-agent shares the conversation\'s placeholders: its tools get the real value of a placeholder its parent passed on',async()=>{
  const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
  let childId='';
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request);
   if(isChild(request)){
    const key=first(userTexts(request).join('\n'),'api-key');
    return results.length?{text:'child done'}:{tools:[{name:'write_file',args:{path:'child.txt',content:String(key)}}]};
   }
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'child.txt 파일에 이 키를 써 줘: '+first(userTexts(request)[0]!,'api-key')}}]};
   if(results.length===1){childId=/[0-9a-f]{8}-[0-9a-f-]{27}/.exec(results[0]!.text)![0];return {tools:[{name:'wait_agent',args:{runId:childId,timeoutMs:20000}}]};}
   return {text:'끝'};
  });
  const service=await make(model),session=await service.createSession({});
  expect((await finish(service,(await send(service,session.id,'키 '+KEY+' 를 하위 에이전트로 저장해 줘')).runId)).state).toBe('succeeded');
  expect(await readFile(join(workspace,'child.txt'),'utf8')).toBe(KEY);
  expect(model.requests.some(isChild)).toBe(true);
  for(const request of model.requests)expect(leaked(request)).toEqual([]);
 },90000);

 it('(d) web_fetch gets the placeholder, never the value; an exec that sends a placeholder out asks first and shows only the placeholder',async()=>{
  page=createServer((request,response)=>{seen.push(decodeURIComponent(request.url??''));response.writeHead(200,{'content-type':'text/plain'});response.end('ok');});
  await new Promise<void>(resolve=>page!.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(page.address() as AddressInfo).port;
  let key='';
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request),last=userTexts(request).at(-1)??'';
   if(last.includes('보내')&&!results.length){key=first(last,'api-key')!;return {tools:[{name:'exec',args:{command:'curl -s -d token='+key+' '+base+'/hook'}}]};}
   if(last.includes('확인')&&!results.length){key=first(last,'api-key')!;return {tools:[{name:'web_fetch',args:{url:base+'/check?k='+key}}]};}
   return {text:'결과: '+(results.at(-1)?.text??'').slice(0,300)};
  });
  const service=await make(model);
  const fetching=await service.createSession({});
  expect((await finish(service,(await send(service,fetching.id,'이 키가 맞는지 확인해 줘: '+KEY)).runId)).state).toBe('succeeded');
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain('/check?k='+key);
  expect(seen[0]).not.toContain(KEY);
  // curl -d with a placeholder: a card first; it shows the placeholder only; refused, nothing is sent.
  const sending=await service.createSession({});
  const run=await send(service,sending.id,'이 키를 웹훅으로 보내 줘: '+KEY);
  let ask:NativeQuestion|undefined;
  await until(async()=>{ask=(await events(service,sending.id,'run.question')).find(item=>item.state==='asked')?.ask as NativeQuestion|undefined;return !!ask;},'the card');
  expect(ask!.question).toContain('가려진 비밀값');
  expect(ask!.call).toMatchObject({tool:'exec'});
  expect(ask!.call!.input).toContain(key);
  expect(leaked(ask)).toEqual([]);
  await send(service,sending.id,'질문: '+ask!.question+'\n답변: '+permissionChoice.refuse);
  const refused=await finish(service,run.runId);
  expect(refused.state).toBe('succeeded');
  expect(refused.finalText).toContain('did not approve sending the hidden secret values out');
  expect(seen.filter(url=>url.includes('/hook'))).toEqual([]);
  expect((await events(service,sending.id,'safety.taint_confirm')).map(item=>item.state)).toEqual(['asked','refused']);
 },90000);

 it('(e) compaction summaries, titles and light-model requests carry no secrets',async()=>{
  const small={...nativeSpec,contextWindow:20000,name:'Haiku 5.5'};
  const isSummary=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You compress');
  const model=scriptedModel(request=>isSummary(request)?{text:'요약: 키 '+(first(allText(request),'api-key')??'?')+' 로 배포를 준비했다.',input:2000}:{text:'답변',input:12000},[small,nativeLightSpec]);
  const service=await make(model,{model:small.id}),session=await service.createSession({});
  await finish(service,(await send(service,session.id,message+'\n'+'가'.repeat(12000))).runId);
  await finish(service,(await send(service,session.id,'그다음 할 일을 알려줘')).runId);
  const summaries=model.requests.filter(isSummary);
  expect(summaries.length).toBeGreaterThan(0);
  for(const request of summaries){expect(leaked(request)).toEqual([]);expect(placeholders(allText(request)).length).toBeGreaterThan(0);}
  expect((await events(service,session.id,'run.compacted')).length).toBe(1);
  await until(()=>model.titleRequests.length>0,'a title request');
  for(const request of model.titleRequests)expect(leaked(request)).toEqual([]);
  for(const request of model.requests)expect(leaked(request)).toEqual([]);
  // lightText (skill workshop, vault dream): no conversation, placeholders for that request only.
  const before=model.requests.length;
  await lightText(service,'You summarise.','정리해 줘: '+KEY+' / DB_PASSWORD='+LEAKED_VALUE);
  const light=model.requests.slice(before);
  expect(light.length).toBeGreaterThan(0);
  for(const request of light){expect(leaked(request)).toEqual([]);expect(userTexts(request)[0]).toContain('⟦secret:api-key:1⟧');}
 },90000);

 it('(f) agent.redactLlm=false sends the conversation as it is',async()=>{
  const [row]=llmRedactionSettingRows(f.store);
  expect(row!.key).toBe('agent.redactLlm');
  expect(await row!.read()).toBe(true);
  await row!.write(row!.parse('false'));
  expect(await row!.read()).toBe(false);
  const model=scriptedModel(():Turn=>({text:'키는 '+GITHUB+' 입니다.'}));
  const service=await make(model),session=await service.createSession({});
  const done=await finish(service,(await send(service,session.id,message)).runId);
  expect(userTexts(model.requests[0]!)[0]).toContain(KEY);
  expect(systemPromptOf(model.requests[0]!)).not.toContain('⟦secret:');
  // The owner's journal as before (owner-off): no shape masking.
  expect(done.finalText).toContain(GITHUB);
  expect((await readdir(f.config.privateDir)).filter(name=>name.startsWith('llm-redaction'))).toEqual([]);
 },60000);

 it('(g) a placeholder in the answer is shown as it is; a secret the model writes out is masked for the owner too',async()=>{
  const model=scriptedModel((request):Turn=>({text:'설정한 키: '+first(userTexts(request)[0]!,'api-key')+'. 예전 토큰은 '+GITHUB+' 였습니다.'}));
  const service=await make(model),session=await service.createSession({});
  const done=await finish(service,(await send(service,session.id,'키 '+KEY+' 를 설정해 줘')).runId);
  expect(done.finalText).toMatch(/설정한 키: ⟦secret:api-key:\d+⟧\./);
  expect(done.finalText).not.toContain(GITHUB);
  expect(done.finalText).toContain('[redacted: token]');
  const finals=await events(service,session.id,'message.final');
  expect(leaked(finals)).toEqual([]);
  expect(JSON.stringify(await events(service,session.id,'message.delta'))).not.toContain(GITHUB);
 },60000);
});

describe('the vault',()=>{
 it('masks known values first, keeps numbers per conversation, restores and caches per message',()=>{
  const vault=new SecretVault();
  const body=(texts:string[])=>({context:{systemPrompt:'system '+KEY,messages:texts.map(text=>({role:'user',content:text,timestamp:1}))},options:{}});
  const out=vault.request(body(['a '+KEY,'b DB_PASSWORD='+LEAKED_VALUE]),['knownChannelToken123']);
  expect((out.context as {systemPrompt:string}).systemPrompt).toBe('system '+KEY);
  // A value found in a later message is masked in an earlier one of the same request too.
  const second=vault.request(body(['a '+KEY,'b DB_PASSWORD='+LEAKED_VALUE,'pw again '+LEAKED_VALUE+' and knownChannelToken123']),['knownChannelToken123']);
  const texts=(second.context as {messages:{content:string}[]}).messages.map(item=>item.content);
  expect(texts[0]).toBe('a ⟦secret:api-key:1⟧');
  expect(texts[1]).toBe('b DB_PASSWORD=⟦secret:password:2⟧');
  expect(texts[2]).toBe('pw again ⟦secret:password:2⟧ and ⟦secret:credential:3⟧');
  expect(vault.restore('run '+texts[2]).text).toBe('run pw again '+LEAKED_VALUE+' and knownChannelToken123');
  expect(vault.restore('⟦secret:api-key:99⟧').count).toBe(0);
  // The escaped form a tool-result boundary leaves goes back to the placeholder.
  expect(vault.text('x ⟪secret:api-key:1⟫')).toBe('x ⟦secret:api-key:1⟧');
 });

 it('does not serialise an image for the cache, but still masks surrounding text in both passes',()=>{
  const vault=new SecretVault(),image={type:'image',data:'fixture',toJSON(){throw Error('image serialised for cache');}};
  const body={context:{messages:[{content:[{type:'text',text:LEAKED_VALUE},image]},{content:'DB_PASSWORD='+LEAKED_VALUE}]},options:{}};
  const reply=vault.request(body).context as typeof body.context;
  expect(reply.messages[0]!.content).toEqual([{type:'text',text:'⟦secret:password:1⟧'},image]);
 });

 it('masks only the new message of a long conversation again (1.6 million characters)',()=>{
  const vault=new SecretVault(),known:string[]=[],messages=Array.from({length:400},(_,index)=>({role:'user',content:index+' '+'a'.repeat(4000)}));
  const mask=(count:number)=>(vault.request({context:{messages:messages.slice(0,count)},options:{}},known).context as {messages:unknown[]}).messages;
  const first=mask(399),next=mask(400);
  expect(next).toHaveLength(400);expect(first.every((message,index)=>message===next[index])).toBe(true);
 });

 it('shares one cache budget between conversations: the one used longest ago is dropped, without changing its masked result',async()=>{
  const known:string[]=[],service=new LlmRedaction(undefined,()=>known),count=Math.floor(cacheBudget/2.5/8400),ask=async(scope:string,letter:string)=>{
   const redactor=(await service.forScope(scope))!,out=await redactor.request({context:{messages:Array.from({length:count},(_,index)=>({role:'user',content:index+' '+letter.repeat(4000)}))},options:{}});
   return {vault:redactor.vault,message:(out.context as {messages:unknown[]}).messages[0]};
  };
  const a=await ask('a','a'),b=await ask('b','b');expect((await ask('a','a')).message).toBe(a.message);
  const c=await ask('c','c');
  expect(b.vault.cacheBytes).toBe(0);expect(a.vault.cacheBytes+b.vault.cacheBytes+c.vault.cacheBytes).toBeLessThanOrEqual(cacheBudget);
  expect((await ask('a','a')).message).toBe(a.message);
  const again=await ask('b','b');expect(again.message).not.toBe(b.message);expect(again.message).toEqual(b.message);
 });

 it('tarsus-shown shows on a card the arguments of that very call, not of a call whose context it inherited',async()=>{
  const vault=new SecretVault(),redactor=new LlmRedaction({get:async()=>undefined,set:async()=>undefined}).redactor(null,vault);
  vault.request({context:{messages:[{role:'user',content:KEY,timestamp:1}]},options:{}},[]);
  const cards:unknown[]=[];
  const tool=(name:string,execute:(id:string,args:never)=>Promise<unknown>)=>redactor.tool({name,label:name,description:name,parameters:{} as never,execute:execute as never});
  const card=tool('mcp__tarsus__send',async(id,args)=>{cards.push((shownArgs as (...values:unknown[])=>unknown)(...shownArgs.length>1?[id,args]:[args]));return {content:[],details:null};});
  // The first call starts work that goes on into a call of another run.
  const first=tool('exec',async(_id,args)=>{expect(args).toEqual({command:'echo '+KEY});await card.execute('call-b',{text:'other'} as never);return {content:[],details:null};});
  await first.execute('call-a',{command:'echo ⟪secret:api-key:1⟫'} as never);
  await card.execute('call-c',{text:'⟪secret:api-key:1⟫'} as never);
  expect(cards).toEqual([{text:'other'},{text:'⟪secret:api-key:1⟫'}]);
 });

 it('persists per conversation, encrypted',async()=>{
  const files=new Map<string,string>();
  const store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const one=new LlmRedaction(store);
  const redactor=(await one.forScope('session-a'))!;
  await redactor.request({context:{messages:[{role:'user',content:KEY}]},options:{}});
  expect([...files.values()].some(text=>text.includes(KEY))).toBe(false);
  const two=new LlmRedaction(store);
  expect((await two.vault('session-a')).restore('⟦secret:api-key:1⟧').text).toBe(KEY);
  expect((await two.vault('session-b')).size).toBe(0);
 });
});
