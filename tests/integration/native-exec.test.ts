import Fastify,{type FastifyInstance} from 'fastify';
import {createServer} from 'node:http';
import {mkdir,readFile,stat,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import {ExecEvent,ExecResult,checkStructuredAnswer,compileOutputSchema,execMessage,extractJson,OutputSchemaError} from '@agent-os/contracts/native-exec';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ApiTokenService,registerApiTokenRoutes} from '../../apps/control/src/api-tokens.ts';
import {registerCliRoutes} from '../../apps/control/src/cli-routes.ts';
import {registerOpenAiCompatRoutes} from '../../apps/control/src/openai-compat-routes.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {NativeExecService,type ExecCaller} from '../../apps/control/src/native-exec.ts';
import {parseCli,UsageError} from '../../scripts/agentos-cli/args.ts';
import {execPrompt} from '../../scripts/agentos-cli/exec.ts';
import {main} from '../../scripts/agentos.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Non-interactive runs (`agentos exec`, native-exec.ts): the real native agent on the scripted model, real SQLite, the real Fastify
 * routes on a socket, and the real CLI entry point (scripts/agentos.ts main) against a temporary home whose private config points at
 * that socket. Tokens in this file are made up (fixture values).
 */

const schema={type:'object',properties:{summary:{type:'string',minLength:1},risk:{type:'integer',minimum:0,maximum:10}},required:['summary','risk'],additionalProperties:false};
const lastUser=(request:ModelStreamRequest)=>userTexts(request).at(-1)??'';
/** Whether the request ends with a tool's result (earlier runs of the same conversation also carry theirs). */
const afterTool=(request:ModelStreamRequest)=>(request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult';

describe('structured output checks (contracts native-exec)',()=>{
 it('finds the JSON in an answer, validates it and words the errors',()=>{
  expect(extractJson('{"a":1}')).toEqual({value:{a:1}});
  expect(extractJson('결과입니다:\n```json\n{"a":2}\n```\n끝')).toEqual({value:{a:2}});
  expect(extractJson('앞말 [1,2] 뒷말')).toEqual({value:[1,2]});
  expect(extractJson('JSON 없음')).toBeUndefined();
  expect(checkStructuredAnswer('{"summary":"ok","risk":3}',schema)).toEqual({ok:true,value:{summary:'ok',risk:3}});
  const bad=checkStructuredAnswer('{"summary":"","risk":11,"extra":true}',schema);
  expect(bad.ok).toBe(false);
  expect(!bad.ok&&bad.errors.join('\n')).toMatch(/summary: .*\n.*risk: .*\n.*extra/s);
  expect(checkStructuredAnswer('그냥 글',schema)).toEqual({ok:false,errors:[expect.stringContaining('JSON 값을 찾지 못했습니다')]});
  expect(()=>compileOutputSchema({type:'bogus'})).toThrow(OutputSchemaError);
  expect(()=>compileOutputSchema({$ref:'#/definitions/missing'})).toThrow(OutputSchemaError);
  expect(()=>compileOutputSchema({type:'object',description:'x'.repeat(70_000)})).toThrow(/KB/);
  const message=execMessage({prompt:'검토해 줘',cwd:'/tmp/work',outputSchema:schema});
  expect(message).toContain('[비대화형 실행]');expect(message).toContain('[작업 폴더] /tmp/work');expect(message).toContain('"required":["summary","risk"]');
  expect(()=>execMessage({prompt:'x'.repeat(31_990),outputSchema:schema})).toThrow(OutputSchemaError);
 });
 it('joins piped stdin to the instruction like codex exec',()=>{
  expect(execPrompt('요약해','line 1\nline 2\n')).toBe('요약해\n\n<stdin>\nline 1\nline 2\n</stdin>');
  expect(execPrompt('','stdin이 지시\n')).toBe('stdin이 지시');
  expect(execPrompt('지시만',null)).toBe('지시만');
  expect(execPrompt('지시만','  \n')).toBe('지시만');
 });
 it('parses exec, -p and their flags; refuses what does not fit',()=>{
  const id='0f0e0d0c-0b0a-4908-8706-050403020100';
  expect(parseCli(['exec','두','단어','--json','--model','fixture','--effort','high','--mode','full','--max-turns','5','--cwd','/tmp','--session',id,'--output-schema','s.json']).command)
   .toEqual({kind:'exec',prompt:'두 단어',continue:false,json:true,quiet:false,stdin:true,model:'fixture',effort:'high',mode:'full',maxTurns:5,cwd:'/tmp',session:id,outputSchema:'s.json'});
  expect(parseCli(['-p','바로','실행','-q','-c']).command).toMatchObject({kind:'exec',prompt:'바로 실행',quiet:true,continue:true});
  expect(parseCli(['exec','-']).command).toMatchObject({kind:'exec',prompt:''});
  for(const argv of [['exec','x','--mode','yolo'],['exec','x','--effort','max'],['exec','x','--max-turns','0'],['exec','x','--session','nope'],['exec','x','--session',id,'--continue'],['exec','x','--json','--quiet'],['exec','--no-stdin'],['exec','x','--fix']])
   expect(()=>parseCli(argv),argv.join(' ')).toThrow(UsageError);
 });
});

describe('agentos exec on the native agent',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,exec:NativeExecService,app:FastifyInstance,tokens:ApiTokenService,port:number,base:string;
 let script:(request:ModelStreamRequest,call:number)=>Turn=()=>({text:'끝'});
 // A second model that reasons, to see the effort a run used (run.started carries it only for reasoning models).
 const thinker={...nativeSpec,id:'fixture-thinker',name:'Fixture thinker',reasoning:true};
 const model=scriptedModel((request,call)=>script(request,call),[nativeSpec,thinker]);
 const owner:ExecCaller={kind:'owner'};
 const freePort=async()=>{const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();await new Promise<void>(done=>server.close(()=>done()));if(!address||typeof address==='string')throw new Error('no port');return address.port;};

 beforeEach(async()=>{
  f=await integrationFixture();model.requests.length=0;script=()=>({text:'끝'});
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  tokens=new ApiTokenService({store:f.store});
  exec=new NativeExecService({agent,store:f.store,tokens});
  port=await freePort();
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.issues[0]?.message??'invalid'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  await registerCliRoutes(app,{agent,settings:{} as never,store:f.store,controlPort:port,exec});
  registerApiTokenRoutes(app,{tokens,auth:{ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner}});
  registerOpenAiCompatRoutes(app,{tokens,agent,exec});
  base=await app.listen({host:'127.0.0.1',port});
  // The CLI finds Control through <home>/private/config.json (the fixture's base home has a complete one).
  const config=JSON.parse((await new PrivateStore(join(f.root,'base-home','private')).get('config.json'))!) as Record<string,unknown>;
  await f.store.set('config.json',JSON.stringify({...config,controlPort:port}));
 },60_000);
 // closeAllConnections: after a client abort, fetch may leave a fresh socket that never sends a request, which server.close would wait for.
 afterEach(async()=>{await agent.close();app.server.closeAllConnections();await app.close();await tokens.settled();await f.close();},60_000);

 const run=async(input:Record<string,unknown>,caller:ExecCaller=owner)=>{
  const events:ExecEvent[]=[];
  const result=await exec.run(input,caller,event=>events.push(ExecEvent.parse(JSON.parse(JSON.stringify(event)))),new AbortController().signal);
  return {result:ExecResult.parse(result),events};
 };

 it('runs to the end and streams started, tool, turn and text events with the result last',async()=>{
  script=request=>toolResults(request).length?{text:'최종: '+lastUser(request).includes('[비대화형 실행]')}:{text:'확인해 볼게요',tools:[{name:'exec',args:{command:'echo exec-ok'}}]};
  const {result,events}=await run({prompt:'echo 해 봐',cwd:'/tmp'});
  expect(result).toMatchObject({ok:true,status:'succeeded',exitCode:0,text:'최종: true',turns:2,error:null});
  expect(events.map(event=>event.type)).toEqual(['started','turn','text','tool.start','tool.end','turn','text','result']);
  expect(events.find(event=>event.type==='tool.start')).toMatchObject({name:'exec',brief:expect.stringContaining('echo exec-ok')});
  expect(events.find(event=>event.type==='tool.end')).toMatchObject({ok:true});
  expect(events.filter(event=>event.type==='text').map(event=>(event as {final:boolean}).final)).toEqual([false,true]);
  expect(userTexts(model.requests[0]!)[0]).toContain('[작업 폴더] /tmp');
  // --continue goes to the same conversation; a named session as well; a token never into the owner's.
  script=()=>({text:'둘째'});
  const again=await run({prompt:'이어서',continue:true});
  expect(again.result).toMatchObject({sessionId:result.sessionId,status:'succeeded',text:'둘째'});
  expect(again.events[0]).toMatchObject({type:'started',continued:true});
  const token:ExecCaller={kind:'token',id:'fixtureTok01',name:'CI',allowedModels:null};
  await expect(exec.run({prompt:'x',sessionId:result.sessionId},token,()=>{},new AbortController().signal)).rejects.toMatchObject({status:404});
  await expect(exec.run({prompt:'x',continue:true},token,()=>{},new AbortController().signal)).rejects.toMatchObject({status:404});
  await expect(exec.run({prompt:'x',mode:'full'},token,()=>{},new AbortController().signal)).rejects.toMatchObject({status:403});
  await expect(exec.run({prompt:'x',model:'other',},{...token,allowedModels:['fixture-*']},()=>{},new AbortController().signal)).rejects.toMatchObject({status:403,code:'model_not_allowed'});
  await expect(exec.run({prompt:'x',outputSchema:{type:'bogus'}},owner,()=>{},new AbortController().signal)).rejects.toMatchObject({status:422,code:'invalid_output_schema'});
 },60_000);

 it('validates the answer against the output schema and asks again once',async()=>{
  script=request=>lastUser(request).includes('[출력 형식 오류]')?{text:'```json\n{"summary":"고침","risk":2}\n```'}:{text:'{"summary":"","risk":42}'};
  const fixed=await run({prompt:'위험도를 매겨',outputSchema:schema});
  expect(fixed.result).toMatchObject({ok:true,status:'succeeded',output:{summary:'고침',risk:2}});
  const retry=fixed.events.find(event=>event.type==='retry');
  expect(retry).toMatchObject({reason:'output_schema',errors:expect.arrayContaining([expect.stringMatching(/^summary: /),expect.stringMatching(/^risk: /)])});
  expect(lastUser(model.requests.at(-1)!)).toContain('[출력 형식 오류]');
  expect(lastUser(model.requests.at(-1)!)).toContain('- risk: ');
  model.requests.length=0;
  script=()=>({text:'JSON은 못 써요'});
  const failed=await run({prompt:'위험도를 매겨',outputSchema:schema});
  expect(failed.result).toMatchObject({ok:false,status:'schema_failed',exitCode:5,errors:[expect.stringContaining('JSON 값을 찾지 못했습니다')]});
  expect(model.requests).toHaveLength(2);
  expect(failed.result.output).toBeUndefined();
 },60_000);

 it('stops at --max-turns before another model reply is needed',async()=>{
  script=(_request,call)=>({text:'계속 '+call,tools:[{name:'exec',args:{command:'echo again'}}]});
  const {result,events}=await run({prompt:'끝없이',maxTurns:2});
  expect(result).toMatchObject({ok:false,status:'max_turns',exitCode:4,error:expect.stringContaining('최대 턴 수(2)')});
  expect(model.requests).toHaveLength(2);
  expect(events.at(-1)).toMatchObject({type:'result',status:'max_turns'});
  const [row]=await f.db.sql`SELECT state FROM native_runs WHERE id=${result.runId}`;
  expect(row?.state).toBe('cancelled');
 },60_000);

 it('fails on a confirmation card unless the mode is full, and gives full back when it ends',async()=>{
  // Inside the work folder: the exec sandbox keeps everything else read-only.
  const target=join(f.config.home,'native-workspace','touched.txt');
  script=request=>afterTool(request)?{text:'만들었습니다'}:{tools:[{name:'exec',args:{command:'touch '+JSON.stringify(target)}}]};
  const blocked=await run({prompt:'파일을 만들어',mode:'manual'});
  expect(blocked.result).toMatchObject({ok:false,status:'blocked',exitCode:3,error:expect.stringContaining('--mode full')});
  expect(blocked.events.find(event=>event.type==='blocked')).toMatchObject({reason:'confirmation_required'});
  const [row]=await f.db.sql`SELECT state FROM native_runs WHERE id=${blocked.result.runId}`;
  expect(row?.state).toBe('cancelled');
  expect(await stat(target).then(()=>true,()=>false)).toBe(false);
  // The same conversation in full: no card, the command runs; afterwards the conversation is back in manual.
  const done=await run({prompt:'다시',sessionId:blocked.result.sessionId,mode:'full'});
  expect(done.result).toMatchObject({ok:true,status:'succeeded',text:'만들었습니다'});
  expect(done.events[0]).toMatchObject({type:'started',mode:'full'});
  expect((await agent.permissionMode(blocked.result.sessionId)).mode).toBe('manual');
  expect(await stat(target).then(()=>true,()=>false)).toBe(true);
 },60_000);

 it('runs a reasoning effort for this run only and chooses the model by name',async()=>{
  const effortOf=async(runId:string|null)=>{const [row]=await f.db.sql`SELECT payload FROM native_events WHERE run_id=${runId} AND type='run.started'`;return (typeof row?.payload==='string'?JSON.parse(row.payload):row?.payload) as {model?:string;effort?:string};};
  const ok=await run({prompt:'모델',model:'fixture-thinker',effort:'xhigh'});
  expect(ok.result.status).toBe('succeeded');
  expect(ok.events[0]).toMatchObject({type:'started',model:'fixture-thinker'});
  expect(await effortOf(ok.result.runId)).toMatchObject({model:'fixture-thinker',effort:'xhigh'});
  expect(agent.execEfforts.size).toBe(0);
  // The next run of the same conversation without --effort uses the shared setting again; the model choice stays with the conversation.
  const next=await run({prompt:'다음',continue:true});
  const second=await effortOf(next.result.runId);
  expect(second.model).toBe('fixture-thinker');
  expect(second.effort).not.toBe('xhigh');
  await expect(exec.run({prompt:'x',model:'no-such-model'},owner,()=>{},new AbortController().signal)).rejects.toMatchObject({status:422,code:'model_not_found'});
 },60_000);

 it('serves POST /v1/agentos/exec to an agent-scope token as JSON Lines and as one JSON answer',async()=>{
  const created=await fetch(base+'/api/api-tokens',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'CI',scope:'agent',expiresInDays:null})});
  const token=String(((await created.json()) as {token:string}).token);
  script=()=>({text:'{"summary":"API","risk":1}'});
  const streamed=await fetch(base+'/v1/agentos/exec',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({prompt:'검토',stream:true,outputSchema:schema})});
  expect(streamed.status).toBe(200);
  expect(streamed.headers.get('content-type')).toContain('application/x-ndjson');
  const lines=(await streamed.text()).split('\n').filter(line=>line.trim());
  const events=lines.map(line=>ExecEvent.parse(JSON.parse(line)));
  expect(events[0]?.type).toBe('started');
  expect(events.at(-1)).toMatchObject({type:'result',ok:true,output:{summary:'API',risk:1}});
  const sessionId=(events[0] as {sessionId:string}).sessionId;
  // One answer; the token may continue its own conversation.
  script=()=>({text:'둘째 답'});
  const once=await fetch(base+'/v1/agentos/exec',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({prompt:'이어서',sessionId})});
  expect(ExecResult.parse(await once.json())).toMatchObject({sessionId,text:'둘째 답',ok:true});
  // Errors before the run are the OpenAI error shape.
  const full=await fetch(base+'/v1/agentos/exec',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({prompt:'x',mode:'full'})});
  expect(full.status).toBe(403);
  expect(((await full.json()) as {error:{type:string}}).error.type).toBe('permission_error');
  const models=await fetch(base+'/api/api-tokens',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'raw',scope:'models',expiresInDays:null})});
  const raw=String(((await models.json()) as {token:string}).token);
  expect((await fetch(base+'/v1/agentos/exec',{method:'POST',headers:{authorization:'Bearer '+raw,'content-type':'application/json'},body:JSON.stringify({prompt:'x'})})).status).toBe(403);
  expect((await fetch(base+'/v1/agentos/exec',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({prompt:'x'})})).status).toBe(401);
 },60_000);

 describe('the CLI (scripts/agentos.ts main) in a temporary home',()=>{
  const cli=async(argv:string[],stdin:string|null=null)=>{
   const out:string[]=[],err:string[]=[];
   const code=await main([...argv,'--home',f.config.home],{out:text=>out.push(text),err:text=>err.push(text),tty:false,styled:false,colour:false,width:100,stdin:async()=>stdin});
   return {code,out,err};
  };
  it('prints only the final answer on stdout, with stdin joined to the instruction',async()=>{
   script=request=>({text:'받은 것: '+(lastUser(request).includes('<stdin>\nfrom pipe\n</stdin>')?'stdin':'없음')});
   const plain=await cli(['exec','요약해'],'from pipe\n');
   expect(plain).toMatchObject({code:0,out:['받은 것: stdin']});
   expect(plain.err.join('\n')).toContain('▶ 대화');
   const quiet=await cli(['-p','요약해','--quiet','--no-stdin'],'ignored');
   expect(quiet).toMatchObject({code:0,out:['받은 것: 없음'],err:[]});
  },60_000);
  it('streams JSON Lines with --json and exits with the result code',async()=>{
   script=(_request,call)=>({text:'턴 '+call,tools:[{name:'exec',args:{command:'echo x'}}]});
   const limited=await cli(['exec','계속','--json','--max-turns','1']);
   expect(limited.code).toBe(4);
   const events=limited.out.map(line=>ExecEvent.parse(JSON.parse(line)));
   expect(events[0]?.type).toBe('started');
   expect(events.at(-1)).toMatchObject({type:'result',status:'max_turns',exitCode:4});
   expect(limited.err).toEqual([]);
  },60_000);
  it('validates --output-schema and prints the JSON; refuses a broken schema file with usage code 2',async()=>{
   const file=join(f.root,'schema.json');await writeFile(file,JSON.stringify(schema));
   script=()=>({text:'{"summary":"CLI","risk":0}'});
   const ok=await cli(['exec','점수','--output-schema',file]);
   expect(ok).toMatchObject({code:0});
   expect(JSON.parse(ok.out[0]!)).toEqual({summary:'CLI',risk:0});
   const broken=join(f.root,'broken.json');await writeFile(broken,'{nope');
   expect((await cli(['exec','점수','--output-schema',broken])).code).toBe(2);
   await writeFile(broken,JSON.stringify({type:'bogus'}));
   const refused=await cli(['exec','점수','--output-schema',broken]);
   expect(refused.code).toBe(2);expect(refused.err.join('\n')).toContain('출력 스키마');
   expect((await cli(['exec'])).code).toBe(2);
  },60_000);
  it('says why a confirmation stopped it (exit 3) and how to continue',async()=>{
   const target=join(f.root,'cli-touch.txt');
   script=request=>toolResults(request).length?{text:'끝'}:{tools:[{name:'exec',args:{command:'touch '+JSON.stringify(target)}}]};
   const blocked=await cli(['exec','만들어','--mode','manual']);
   expect(blocked.code).toBe(3);
   expect(blocked.out).toEqual([]);
   expect(blocked.err.join('\n')).toMatch(/확인이 필요해 멈췄습니다 — .*--mode full.*agentos exec --session/s);
  },60_000);
 });

 const issueToken=async(scope:'agent'|'models'='agent')=>{
  const created=await fetch(base+'/api/api-tokens',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'SDK '+scope,scope,expiresInDays:null})});
  return String(((await created.json()) as {token:string}).token);
 };

 describe('the SDK (packages/sdk) against /v1/agentos/exec',()=>{
  it('runs, streams, keeps a session and returns typed structured output',async()=>{
   const {AgentOS}=await import('../../packages/sdk/src/index.ts');
   const agentos=new AgentOS({baseUrl:base+'/',token:await issueToken()});
   script=request=>afterTool(request)?{text:'SDK 끝'}:{tools:[{name:'exec',args:{command:'echo sdk'}}]};
   const seen:string[]=[];
   const first=await agentos.exec('한 번',{onEvent:event=>seen.push(event.type)});
   expect(first).toMatchObject({ok:true,status:'succeeded',text:'SDK 끝',exitCode:0});
   expect(seen).toEqual(['started','turn','tool.start','tool.end','turn','text','result']);
   // A stream, read to its end, then its result.
   const stream=agentos.stream('스트림');
   const types:string[]=[];
   for await(const event of stream)types.push(event.type);
   expect(types[0]).toBe('started');expect(types.at(-1)).toBe('result');
   await expect(stream.result).resolves.toMatchObject({ok:true});
   // Only the result, nobody iterating.
   await expect(agentos.stream('결과만').result).resolves.toMatchObject({ok:true,text:'SDK 끝'});
   // A session: created by the first call, continued by the next.
   const session=agentos.session();
   expect(session.id).toBeNull();
   script=()=>({text:'첫째'});
   const one=await session.exec('하나');
   expect(session.id).toBe(one.sessionId);
   script=()=>({text:'{"summary":"세션","risk":4}'});
   const two=await session.exec<{summary:string;risk:number}>('둘',{outputSchema:schema});
   expect(two.sessionId).toBe(one.sessionId);
   expect(two.output?.risk).toBe(4);
   // continue: this token's last exec conversation.
   script=()=>({text:'셋째'});
   expect((await agentos.exec('셋',{continue:true})).sessionId).toBe(one.sessionId);
  },60_000);
  it('reports HTTP errors as AgentOSError and fails on a bad run only when asked',async()=>{
   const {AgentOS,AgentOSError}=await import('../../packages/sdk/src/index.ts');
   const token=await issueToken();
   const agentos=new AgentOS({baseUrl:base,token});
   await expect(agentos.exec('x',{mode:'full'})).rejects.toMatchObject({name:'AgentOSError',status:403});
   await expect(new AgentOS({baseUrl:base,token:'aos_api_fakefakefake_'+'f'.repeat(43)}).exec('x')).rejects.toMatchObject({status:401});
   await expect(new AgentOS({baseUrl:base,token:await issueToken('models')}).exec('x')).rejects.toMatchObject({status:403});
   await expect(agentos.exec('x',{outputSchema:{type:'bogus'}})).rejects.toMatchObject({status:400,code:'invalid_output_schema'});
   script=()=>({text:'JSON 아님'});
   const failed=await agentos.exec('x',{outputSchema:schema});
   expect(failed).toMatchObject({ok:false,status:'schema_failed',exitCode:5});
   const thrown=await agentos.exec('x',{outputSchema:schema,throwOnFailure:true}).catch((error:unknown)=>error);
   expect(thrown).toBeInstanceOf(AgentOSError);
   expect(thrown).toMatchObject({code:'schema_failed',result:{status:'schema_failed'}});
  },60_000);
  it('cancels the run on the server when the caller aborts',async()=>{
   const {AgentOS}=await import('../../packages/sdk/src/index.ts');
   const agentos=new AgentOS({baseUrl:base,token:await issueToken()});
   const gate=Promise.withResolvers<void>();
   script=()=>({text:'늦은 답',hold:gate.promise});
   const abort=new AbortController();
   let runId='';
   const stream=agentos.stream('오래 걸림',{signal:abort.signal});
   try{
    const reading=(async()=>{for await(const event of stream)if(event.type==='started'){runId=event.runId;abort.abort();}})();
    await expect(reading).rejects.toMatchObject({name:'AgentOSError'});
    expect(runId).not.toBe('');
    for(let attempt=0;attempt<200;attempt++){const [row]=await f.db.sql`SELECT state FROM native_runs WHERE id=${runId}`;if(row?.state==='cancelled')break;await new Promise(done=>setTimeout(done,25));}
    const [row]=await f.db.sql`SELECT state FROM native_runs WHERE id=${runId}`;
    expect(row?.state).toBe('cancelled');
   }finally{gate.resolve();}
  },60_000);
 });

 describe('the GitHub Action (.github/actions/agentos)',()=>{
  const actionDir=join(process.cwd(),'.github','actions','agentos');
  it('is a well-formed composite action (actionlint-level checks)',async()=>{
   const {parse}=await import('yaml');
   const action=parse(await readFile(join(actionDir,'action.yml'),'utf8')) as {name:string;description:string;inputs:Record<string,{description?:string;required?:boolean;default?:string}>;outputs:Record<string,{description?:string;value:string}>;runs:{using:string;steps:{id?:string;name?:string;shell?:string;run?:string;uses?:string;env?:Record<string,string>}[]}};
   expect(action.name).toBeTruthy();expect(action.description).toBeTruthy();
   expect(action.runs.using).toBe('composite');
   const ids=new Set(action.runs.steps.map(step=>step.id).filter(Boolean));
   for(const step of action.runs.steps){
    if(step.run!==undefined){expect(step.shell,'composite run steps need shell').toBeTruthy();expect(step.run,'no expressions inside run: (script injection)').not.toContain('${{');}
   }
   for(const [name,input] of Object.entries(action.inputs)){expect(input.description,name).toBeTruthy();expect(name).toMatch(/^[a-z][a-z0-9-]*$/);}
   const text=await readFile(join(actionDir,'action.yml'),'utf8');
   for(const match of text.matchAll(/\$\{\{\s*inputs\.([a-z0-9-]+)\s*\}\}/g))expect(Object.keys(action.inputs),'inputs.'+match[1]).toContain(match[1]);
   for(const [name,item] of Object.entries(action.outputs)){
    const step=/^\$\{\{ steps\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+) \}\}$/.exec(item.value);
    expect(step,name).not.toBeNull();expect(ids.has(step![1]),name).toBe(true);
    expect(await readFile(join(actionDir,'run.mjs'),'utf8'),'run.mjs sets '+step![2]).toContain("output('"+step![2]+"'");
   }
   // Every AGENTOS_* the script reads is set by the step.
   const script=await readFile(join(actionDir,'run.mjs'),'utf8'),set=new Set(Object.keys(action.runs.steps[0]!.env??{}));
   for(const match of script.matchAll(/env\.(AGENTOS_[A-Z_]+)/g))expect(set,match[1]).toContain(match[1]);
  });

  it('reviews a pull request diff on a remote AgentOS and posts, then updates, one comment',async()=>{
   const token=await issueToken();
   const calls:{method:string;url:string;accept:string;body:unknown}[]=[];
   let comments:{id:number;body:string}[]=[];
   const github=createServer(async(request,response)=>{
    let text='';for await(const chunk of request)text+=chunk;
    const accept=String(request.headers.accept??'');
    calls.push({method:request.method!,url:request.url!,accept,body:text?JSON.parse(text):null});
    expect(request.headers.authorization).toBe('Bearer ghs_fake_fixture_token');
    const json=(value:unknown,status=200)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
    if(request.url==='/repos/octo/demo/pulls/7'){
     if(accept.includes('diff')){response.writeHead(200,{'content-type':'text/plain'});response.end('diff --git a/app.js b/app.js\n+eval(userInput)\n');return;}
     return json({number:7,title:'Add eval'});
    }
    if(request.url?.startsWith('/repos/octo/demo/issues/7/comments')&&request.method==='GET')return json(comments);
    if(request.url==='/repos/octo/demo/issues/7/comments'&&request.method==='POST'){const body=JSON.parse(text) as {body:string};comments=[{id:41,body:body.body}];return json({id:41,html_url:'https://github.example/octo/demo/pull/7#issuecomment-41'},201);}
    if(request.url==='/repos/octo/demo/issues/comments/41'&&request.method==='PATCH'){comments=[{id:41,body:(JSON.parse(text) as {body:string}).body}];return json({id:41,html_url:'https://github.example/octo/demo/pull/7#issuecomment-41'});}
    json({message:'not found'},404);
   });
   await new Promise<void>(done=>github.listen(0,'127.0.0.1',done));
   const githubUrl='http://127.0.0.1:'+(github.address() as {port:number}).port;
   const event=join(f.root,'event.json');await writeFile(event,JSON.stringify({pull_request:{number:7}}));
   const action=async(extra:Record<string,string>={})=>{
    const outputs=join(f.root,'out-'+randomUUID()),summary=join(f.root,'summary-'+randomUUID());
    await writeFile(outputs,'');await writeFile(summary,'');
    const child=spawn(process.execPath,[join(actionDir,'run.mjs')],{env:{PATH:process.env.PATH??'',GITHUB_ACTION_PATH:actionDir,GITHUB_API_URL:githubUrl,GITHUB_REPOSITORY:'octo/demo',GITHUB_EVENT_PATH:event,GITHUB_OUTPUT:outputs,GITHUB_STEP_SUMMARY:summary,GITHUB_WORKSPACE:f.root,
     GITHUB_TOKEN:'ghs_fake_fixture_token',AGENTOS_URL:base,AGENTOS_API_TOKEN:token,AGENTOS_TASK:'auto',AGENTOS_PROMPT:'보안 위주로',AGENTOS_MAX_TURNS:'10',AGENTOS_COMMENT:'true',AGENTOS_MAX_DIFF_CHARS:'24000',AGENTOS_FAIL_ON_ERROR:'true',...extra}});
    let stdout='';child.stdout.on('data',(chunk:Buffer)=>{stdout+=chunk.toString();});child.stderr.on('data',(chunk:Buffer)=>{stdout+=chunk.toString();});
    const [code]=await once(child,'exit') as [number];
    const raw=await readFile(outputs,'utf8'),values:Record<string,string>={};
    for(const match of raw.matchAll(/^([a-z-]+)<<(AGENTOS_[0-9a-f]+)\n([\s\S]*?)\n\2$/gm))values[match[1]!]=match[3]!;
    return {code,stdout,values,summary:await readFile(summary,'utf8')};
   };
   try{
    script=request=>({text:lastUser(request).includes('+eval(userInput)')&&lastUser(request).includes('추가 지시: 보안 위주로')?'**위험**: app.js의 eval(userInput)은 코드 주입입니다.':'diff를 못 받았습니다'});
    const first=await action();
    expect(first.code,first.stdout).toBe(0);
    expect(first.values).toMatchObject({status:'succeeded',result:'**위험**: app.js의 eval(userInput)은 코드 주입입니다.','exit-code':'0',output:'','comment-url':'https://github.example/octo/demo/pull/7#issuecomment-41'});
    expect(first.values['session-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(comments[0]!.body).toMatch(/^<!-- agentos-action -->\n### 🤖 AgentOS 리뷰\n\n\*\*위험\*\*: app\.js의 eval/);
    expect(first.summary).toContain('eval(userInput)');
    expect(first.stdout).not.toContain(token);
    // The second run edits the same comment.
    script=()=>({text:'고쳐졌습니다'});
    const second=await action();
    expect(second.code,second.stdout).toBe(0);
    expect(calls.filter(call=>call.method==='POST')).toHaveLength(1);
    expect(calls.filter(call=>call.method==='PATCH')).toHaveLength(1);
    expect(comments[0]!.body).toContain('고쳐졌습니다');
    // A run that does not succeed fails the step with the result's exit code, and still says why on the comment.
    await writeFile(join(f.root,'review.schema.json'),JSON.stringify(schema));
    script=()=>({text:'JSON 없이 답합니다'});
    const failed=await action({AGENTOS_TASK:'run',AGENTOS_PROMPT:'점수를 매겨',AGENTOS_OUTPUT_SCHEMA:'review.schema.json'});
    expect(failed.code).toBe(5);
    expect(failed.stdout).toContain('::error::AgentOS 실행이 schema_failed');
    expect(failed.values.status).toBe('schema_failed');
    expect(comments[0]!.body).toContain('**schema_failed**');
   }finally{await new Promise<void>(done=>github.close(()=>done()));}
  },60_000);
 });
});
