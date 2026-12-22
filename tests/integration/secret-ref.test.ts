import Fastify,{type FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll,afterEach,beforeAll,describe,expect,it} from 'vitest';
import {ZodError} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ProviderCatalogRuntime} from '@agent-os/providers';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {McpServerService} from '../../apps/control/src/mcp-servers.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {clearAnswerCache,webAnswer} from '../../apps/control/src/native-web-answer.ts';
import {clearSearchCache,readWebSearchConfig,updateWebSearchConfig,webSearch,webSearchStatus} from '../../apps/control/src/native-web-search.ts';
import {configureSecretRefs,describeSecret,isSecretRef,parseSecretRef,registerSecretRefRoutes,secretRefKind,SecretRefResolver,type SecretRunner} from '../../apps/control/src/secret-ref.ts';
import {webSearchSecrets} from '../../apps/control/src/web-search-routes.ts';

/*
 * SecretRef (apps/control/src/secret-ref.ts): env/file/keychain/op references, the file policy (0600, owner, < 1 MB, no symbolic
 * links, inside the allowed roots and outside AgentOS's private folder), keychain and 1Password through fake executables, the
 * 60 s cache, the owner-only test route, and the consumers (provider worker, web search, MCP) — and that no value ever leaks.
 */
const cleanup:(()=>Promise<void>)[]=[];
afterAll(async()=>{for(const step of cleanup.splice(0).reverse())await step();configureSecretRefs({});},60_000);
async function scratch(prefix:string){const dir=await realpath(await mkdtemp(join(tmpdir(),prefix)));cleanup.push(()=>rm(dir,{recursive:true,force:true}));return dir;}
async function executable(path:string,body:string){await writeFile(path,'#!/bin/sh\n'+body);await chmod(path,0o755);return path;}
const reasonOf=async(promise:Promise<unknown>)=>{try{await promise;}catch(error){return error as AppError;}throw new Error('expected a failure');};

describe('reference syntax',()=>{
 it('treats only the four prefixes as references, so stored literal secrets keep working',()=>{
  expect(secretRefKind('env:OPENAI_API_KEY')).toBe('env');
  expect(secretRefKind('file:/Users/me/key')).toBe('file');
  expect(secretRefKind('keychain:svc/acct')).toBe('keychain');
  expect(secretRefKind('op://Private/OpenAI/credential')).toBe('op');
  for(const literal of ['sk-proj-abc','BSAxyz','environment:x','ENV:X','op:/x','tvly-env:x',''])expect(isSecretRef(literal)).toBe(false);
  expect(describeSecret('keychain:a/b')).toEqual({set:true,ref:'keychain'});
  expect(describeSecret('literal')).toEqual({set:true,ref:null});
  expect(describeSecret(undefined)).toEqual({set:false,ref:null});
  expect(parseSecretRef('keychain:com.example/api/me')).toEqual({kind:'keychain',service:'com.example/api',account:'me'});
  expect(parseSecretRef('op://Private/OpenAI/section/field')).toEqual({kind:'op',uri:'op://Private/OpenAI/section/field'});
  for(const bad of ['env:1BAD','env:','file:relative/path','file:/a/../b','keychain:noslash','keychain:/acct','keychain:svc/','op://only/two','op://a//c'])
   expect(()=>parseSecretRef(bad)).toThrow(/^참조 해석 실패: /);
 });
});

describe('resolving',()=>{
 it('env: reads the given environment, caches 60 s and does not cache failures',async()=>{
  let now=1_000_000;const env:NodeJS.ProcessEnv={W2_KEY:'first-env-secret'};
  const resolver=new SecretRefResolver({env,now:()=>now});
  expect(await resolver.resolve('env:W2_KEY')).toBe('first-env-secret');
  env.W2_KEY='second-env-secret';
  expect(await resolver.resolve('env:W2_KEY')).toBe('first-env-secret');
  now+=60_001;
  expect(await resolver.resolve('env:W2_KEY')).toBe('second-env-secret');
  expect(await resolver.resolve('plain-literal-value')).toBe('plain-literal-value');
  const missing=await reasonOf(resolver.resolve('env:W2_MISSING'));
  expect(missing).toBeInstanceOf(AppError);expect(missing.message).toBe('참조 해석 실패: env 변수 없음');expect(missing.code).toBe('secret_ref_unresolved');
  env.W2_MISSING='now-there';
  expect(await resolver.resolve('env:W2_MISSING')).toBe('now-there');
  env.W2_EMPTY='';
  expect((await reasonOf(resolver.resolve('env:W2_EMPTY'))).message).toBe('참조 해석 실패: env 변수 없음');
 });

 it('file: needs an owner 0600 regular file under 1 MB inside the allowed roots, outside the private folder, without symbolic links',async()=>{
  const root=await scratch('secret-ref-file-'),home=join(root,'home'),privateDir=join(home,'agentos','private'),outside=join(root,'outside');
  await mkdir(privateDir,{recursive:true});await mkdir(outside);
  const resolver=new SecretRefResolver({allowedRoots:[home],protectedRoots:[privateDir]});
  const put=async(path:string,content:string|Buffer,mode=0o600)=>{await writeFile(path,content);await chmod(path,mode);return path;};
  const good=await put(join(home,'key.txt'),'file-secret-value\n\n');
  expect(await resolver.resolve('file:'+good)).toBe('file-secret-value');
  await put(join(home,'crlf.txt'),'crlf-secret\r\n');
  expect(await resolver.resolve('file:'+join(home,'crlf.txt'))).toBe('crlf-secret');
  const expectFailure=async(ref:string,reason:RegExp)=>{const error=await reasonOf(resolver.resolve(ref));expect(error.message).toMatch(/^참조 해석 실패: /);expect(error.message).toMatch(reason);expect(error.message).not.toContain('secret-value');};
  await expectFailure('file:'+await put(join(home,'open.txt'),'open-secret-value',0o644),/0600/);
  await expectFailure('file:'+await put(join(home,'group.txt'),'group-secret-value',0o640),/0600/);
  await symlink(good,join(home,'link.txt'));
  await expectFailure('file:'+join(home,'link.txt'),/심볼릭 링크는 쓸 수 없음/);
  await symlink(home,join(root,'home-link'));
  await expectFailure('file:'+join(root,'home-link','key.txt'),/경로에 심볼릭 링크가 있음/);
  await expectFailure('file:'+await put(join(outside,'key.txt'),'outside-secret-value'),/홈 폴더 안/);
  await expectFailure('file:'+await put(join(privateDir,'auth-secret'),'private-secret-value'),/비공개 폴더/);
  await expectFailure('file:'+await put(join(home,'big.txt'),Buffer.alloc(1024*1024,97)),/1MB/);
  await expectFailure('file:'+join(home,'missing.txt'),/file 없음/);
  await expectFailure('file:'+home,/일반 파일이 아님/);
  await expectFailure('file:'+home+'/../home/key.txt',/정규화된 절대 경로/);
  await expectFailure('file:'+await put(join(home,'empty.txt'),'\n'),/비어 있음/);
  // The default policy only allows the owner's home: a temporary folder outside it is refused.
  expect((await reasonOf(new SecretRefResolver().resolve('file:'+good))).message).toMatch(/홈 폴더 안/);
 });

 it('keychain: runs security without a shell (fake executable), maps exit 44 to 항목 없음 and times out',async()=>{
  const dir=await scratch('secret-ref-keychain-'),log=join(dir,'args.log'),marker=join(dir,'pwned');
  const security=await executable(join(dir,'security'),`printf '%s\\n' "$@" > '${log}'
if [ "$3" = "svc/with/slash" ] && [ "$5" = "me" ]; then printf 'kc-secret-value\\n'; exit 0; fi
if [ "$3" = "slow" ]; then sleep 3; exit 0; fi
if [ "$3" = "denied" ]; then echo "kc-secret-value in stderr" >&2; exit 51; fi
exit 44
`);
  const resolver=new SecretRefResolver({security,platform:'darwin'});
  expect(await resolver.resolve('keychain:svc/with/slash/me')).toBe('kc-secret-value');
  expect((await readFile(log,'utf8')).trim().split('\n')).toEqual(['find-generic-password','-s','svc/with/slash','-a','me','-w']);
  expect((await reasonOf(resolver.resolve('keychain:nothing/me'))).message).toBe('참조 해석 실패: keychain 항목 없음');
  const denied=await reasonOf(resolver.resolve('keychain:denied/me'));
  expect(denied.message).toMatch(/^참조 해석 실패: keychain 을 읽지 못함/);expect(denied.message).not.toContain('kc-secret-value');
  expect((await reasonOf(new SecretRefResolver({security,platform:'darwin',keychainTimeoutMs:500}).resolve('keychain:slow/me'))).message).toMatch(/시간 초과/);
  // Shell syntax in a reference is just an argument.
  await reasonOf(resolver.resolve(`keychain:$(touch ${marker})/me`));
  await expect(stat(marker)).rejects.toMatchObject({code:'ENOENT'});
  expect((await readFile(log,'utf8')).split('\n')[2]).toBe(`$(touch ${marker})`);
  // Linux reads the keyring through libsecret (next test); any other platform has no keychain.
  expect((await reasonOf(new SecretRefResolver({security,platform:'freebsd'}).resolve('keychain:svc/with/slash/me'))).message).toMatch(/macOS/);
  expect((await reasonOf(new SecretRefResolver({security:join(dir,'absent'),platform:'darwin'}).resolve('keychain:a/b'))).message).toMatch(/security 명령을 찾을 수 없음/);
 });

 it('keychain: on Linux runs libsecret secret-tool lookup (fake executable), maps a miss and a missing secret-tool',async()=>{
  const dir=await scratch('secret-ref-libsecret-'),bin=join(dir,'bin'),empty=join(dir,'empty'),log=join(dir,'args.log'),marker=join(dir,'pwned');await mkdir(bin);await mkdir(empty);
  await executable(join(bin,'secret-tool'),`printf '%s\\n' "$@" > '${log}'
env > '${log}.env'
[ "$1" = "lookup" ] && [ "$2" = "service" ] && [ "$4" = "account" ] || exit 2
if [ "$3" = "svc/with/slash" ] && [ "$5" = "me" ]; then printf 'ss-secret-value'; exit 0; fi
if [ "$3" = "slow" ]; then sleep 3; exit 0; fi
if [ "$3" = "empty" ]; then exit 0; fi
echo "ss-secret-value in stderr" >&2; exit 1
`);
  const env={HOME:'/home/me',USER:'me',XDG_RUNTIME_DIR:'/run/user/1000',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus',AGENTOS_TOKEN:'control-only'};
  const resolver=new SecretRefResolver({path:bin,platform:'linux',env,security:join(dir,'never-security')});
  expect(await resolver.resolve('keychain:svc/with/slash/me')).toBe('ss-secret-value');
  expect((await readFile(log,'utf8')).trim().split('\n')).toEqual(['lookup','service','svc/with/slash','account','me']);
  // Only what reaches the session bus goes along, never Control's own secrets.
  const seen=await readFile(log+'.env','utf8');
  expect(seen).toContain('DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus');expect(seen).toContain('XDG_RUNTIME_DIR=/run/user/1000');expect(seen).not.toContain('control-only');
  const missing=await reasonOf(resolver.resolve('keychain:nothing/me'));
  expect(missing.message).toMatch(/^참조 해석 실패: keyring 항목 없음/);expect(missing.message).not.toContain('ss-secret-value');
  expect((await reasonOf(resolver.resolve('keychain:empty/me'))).message).toBe('참조 해석 실패: keyring 항목 없음');
  expect((await reasonOf(new SecretRefResolver({path:bin,platform:'linux',env,keychainTimeoutMs:500}).resolve('keychain:slow/me'))).message).toMatch(/시간 초과/);
  await reasonOf(resolver.resolve(`keychain:$(touch ${marker})/me`));
  await expect(stat(marker)).rejects.toMatchObject({code:'ENOENT'});
  expect((await reasonOf(new SecretRefResolver({path:empty,platform:'linux',env}).resolve('keychain:svc/with/slash/me'))).message).toBe('참조 해석 실패: keychain 은 Linux 에서 libsecret 의 secret-tool 로 읽음: secret-tool 이 설치되어 있지 않음 (Fedora: sudo dnf install libsecret)');
  // An explicit secret-tool path wins over PATH; an injected runner sees the same minimal environment.
  const calls:{file:string;args:string[];env:NodeJS.ProcessEnv}[]=[];
  const run:SecretRunner=async(file,args,options)=>{calls.push({file,args,env:options.env});return {code:0,stdout:'runner-secret\n'};};
  expect(await new SecretRefResolver({run,platform:'linux',env,secretTool:'/opt/libsecret/secret-tool'}).resolve('keychain:a/b')).toBe('runner-secret');
  expect(calls[0]).toEqual({file:'/opt/libsecret/secret-tool',args:['lookup','service','a','account','b'],env:{HOME:'/home/me',USER:'me',XDG_RUNTIME_DIR:'/run/user/1000',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
 });

 it('op://: uses `op read` only when op is on the PATH, with a time limit (fake executable)',async()=>{
  const dir=await scratch('secret-ref-op-'),bin=join(dir,'bin'),empty=join(dir,'empty');await mkdir(bin);await mkdir(empty);
  await executable(join(bin,'op'),`[ "$1" = "read" ] && [ "$2" = "--no-newline" ] || exit 2
case "$3" in
 op://Private/OpenAI/credential) printf 'op-secret-value'; exit 0;;
 op://slow/*) sleep 3; exit 0;;
esac
echo "[ERROR] op-secret-value not found" >&2; exit 1
`);
  const resolver=new SecretRefResolver({path:bin,opTimeoutMs:500});
  expect(await resolver.resolve('op://Private/OpenAI/credential')).toBe('op-secret-value');
  const missing=await reasonOf(resolver.resolve('op://Private/Other/credential'));
  expect(missing.message).toBe('참조 해석 실패: 1Password 항목을 읽지 못함 (항목 없음 또는 op 로그인 필요)');
  expect((await reasonOf(resolver.resolve('op://slow/item/field'))).message).toMatch(/시간 초과/);
  expect((await reasonOf(new SecretRefResolver({path:empty}).resolve('op://Private/OpenAI/credential'))).message).toBe('참조 해석 실패: 1Password CLI(op)가 설치되어 있지 않음');
 });

 it('an injected runner sees the minimal environment, never Control secrets',async()=>{
  const calls:{file:string;args:string[];env:NodeJS.ProcessEnv}[]=[];
  const run:SecretRunner=async(file,args,options)=>{calls.push({file,args,env:options.env});return {code:0,stdout:'runner-secret\n'};};
  const resolver=new SecretRefResolver({run,platform:'darwin',env:{HOME:'/Users/me',USER:'me',AGENTOS_TOKEN:'control-only',OP_SESSION_x:'s'}});
  expect(await resolver.resolve('keychain:a/b')).toBe('runner-secret');
  expect(calls[0]).toMatchObject({file:'/usr/bin/security',args:['find-generic-password','-s','a','-a','b','-w']});
  expect(calls[0]!.env).toEqual({HOME:'/Users/me',USER:'me',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'});
 });

 it('test() reports ok/kind only and never the value',async()=>{
  const resolver=new SecretRefResolver({env:{W2_T:'tested-secret-value'}});
  const ok=await resolver.test('env:W2_T');
  expect(ok).toEqual({ok:true,kind:'env'});
  expect(JSON.stringify(ok)).not.toContain('tested-secret-value');
  expect(await resolver.test('env:W2_NONE')).toEqual({ok:false,kind:'env',error:'참조 해석 실패: env 변수 없음'});
  expect(await resolver.test('just-a-literal')).toMatchObject({ok:false,kind:null});
 });
});

describe('POST /api/secrets/resolve-test',()=>{
 let app:FastifyInstance;
 beforeAll(async()=>{
  configureSecretRefs({env:{W2_ROUTE:'route-secret-value'}});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   return reply.code(500).send({message:String(error)});
  });
  // The stub stands in for AuthService.requireOwnerMutation: same-origin + CSRF are its job.
  registerSecretRefRoutes(app,{auth:{requireOwnerMutation:async(headers:Headers)=>{
   if(headers.get('x-agent-os-csrf')!=='csrf-ok')throw new AppError('forbidden','Owner CSRF token is required',403);
   const who=headers.get('x-who');
   return {kind:who==='agent'?'agent':'owner',id:'owner',permissions:[],prefixes:[],...who==='delegated'?{delegated:true}:{}} as never;
  }}});
  await app.ready();
 });
 afterAll(async()=>{await app.close();configureSecretRefs({});});
 const post=(body:unknown,headers:Record<string,string>={'x-agent-os-csrf':'csrf-ok'})=>app.inject({method:'POST',url:'/api/secrets/resolve-test',headers,payload:body as object});

 it('answers the owner with ok/kind and never the value',async()=>{
  const ok=await post({ref:'env:W2_ROUTE'});
  expect(ok.statusCode).toBe(200);expect(ok.json()).toEqual({ok:true,kind:'env'});
  expect(ok.headers['cache-control']).toBe('no-store');expect(ok.body).not.toContain('route-secret-value');
  expect((await post({ref:'env:W2_NOPE'})).json()).toEqual({ok:false,kind:'env',error:'참조 해석 실패: env 변수 없음'});
  expect((await post({ref:'literal'})).json()).toMatchObject({ok:false,kind:null});
  expect((await post({nope:1})).statusCode).toBe(422);
 });
 it('refuses without the CSRF token, and refuses agents and delegated principals',async()=>{
  expect((await post({ref:'env:W2_ROUTE'},{})).statusCode).toBe(403);
  for(const who of ['agent','delegated']){
   const denied=await post({ref:'env:W2_ROUTE'},{'x-agent-os-csrf':'csrf-ok','x-who':who});
   expect(denied.statusCode).toBe(403);expect(denied.body).not.toContain('route-secret-value');
  }
 });
});

describe('consumers',()=>{
 afterEach(()=>{configureSecretRefs({});clearSearchCache();clearAnswerCache();});

 it('web search: a reference is stored as written, shown by kind only and resolved for the request',async()=>{
  configureSecretRefs({env:{W2_BRAVE:'brave-secret-value'}});
  const seen:string[]=[];
  const server=createServer((request,response)=>{seen.push(String(request.headers['x-subscription-token']??request.headers.authorization??''));
   response.writeHead(200,{'content-type':'application/json'});
   response.end(new URL(request.url!,'http://x').pathname==='/chat/completions'?'{}':JSON.stringify({web:{results:[{title:'T',url:'https://r.example/1',description:'d'}]}}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');cleanup.push(()=>new Promise(done=>server.close(()=>done())));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port,guard={allowAddress:(address:string)=>address==='127.0.0.1'};
  const map=new Map<string,string>(),store={get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};
  await updateWebSearchConfig(store,{provider:'brave',braveKey:'env:W2_BRAVE',perplexityKey:'keychain:nothing-here/me'});
  expect(map.get('web-search.json')).toContain('env:W2_BRAVE');expect(map.get('web-search.json')).not.toContain('brave-secret-value');
  const status=webSearchStatus(await readWebSearchConfig(store));
  expect(status).toMatchObject({braveKey:'설정됨',refs:{braveKey:'env',tavilyKey:null,perplexityKey:'keychain'}});
  expect(JSON.stringify(status)).not.toMatch(/W2_BRAVE|brave-secret-value|nothing-here/);
  expect(await webSearchSecrets(store)).toContainEqual({key:'web.search.braveKey',state:'설정됨 · 참조: env'});
  const outcome=await webSearch(store,'q',3,{endpoints:{brave:base},guard});
  expect(outcome.results[0]!.url).toBe('https://r.example/1');expect(seen).toEqual(['brave-secret-value']);
  // A reference that does not resolve: the error names the backend and the reason only.
  await updateWebSearchConfig(store,{braveKey:'env:W2_NOT_SET',failover:false});clearSearchCache();
  const failed=await reasonOf(webSearch(store,'q2',3,{endpoints:{brave:base},guard}));
  expect(failed.message).toBe('웹 검색에 실패했습니다. Brave Search: API 키 참조 해석 실패: env 변수 없음 검색어를 바꾸거나 다른 모드로 다시 시도하세요.');
  expect(failed.message).not.toMatch(/W2_NOT_SET|brave-secret-value/);
  // Answer mode: the failing reference is noted, then the link search answers.
  await updateWebSearchConfig(store,{provider:'perplexity',braveKey:'env:W2_BRAVE'});
  const answer=await webAnswer(store,'q3',3,{endpoints:{perplexity:base,brave:base},guard,keys:{gemini:async()=>undefined,openai:async()=>undefined,anthropic:async()=>undefined}});
  expect(answer.notes.join(' ')).toContain('참조 해석 실패');expect(JSON.stringify(answer)).not.toMatch(/brave-secret-value|nothing-here/);
  await expect(updateWebSearchConfig(store,{tavilyKey:'keychain:noslash'})).rejects.toThrow(/keychain 형식 오류/);
 });

 it('MCP: a stdio server gets the resolved env value; a missing reference fails without the value',async()=>{
  configureSecretRefs({env:{W2_MCP:'mcp-secret-12'}});
  const dir=await scratch('secret-ref-mcp-'),store=new PrivateStore(join(dir,'private'));await store.initialize();
  const service=new McpServerService(store);await service.start();cleanup.push(()=>service.close());
  const fixture=fileURLToPath(new URL('./mcp-fixture-server.mjs',import.meta.url));
  await service.create({name:'fixture',transport:'stdio',command:process.execPath,args:[fixture],env:[{name:'FIXTURE_SECRET',value:'env:W2_MCP'}]});
  const tools=await service.runTools({runId:'r1',sessionId:'s1',role:'main'});
  const echo=await tools.tools.find(tool=>tool.name==='mcp__fixture__echo')!.execute('t1',{text:'hi'},undefined) as {content:{text:string}[]};
  expect(echo.content[0]!.text).toBe('echo: hi (secret 13 chars)');
  expect(await readFile(join(dir,'private','mcp-servers.json'),'utf8').catch(()=>'')).not.toContain('mcp-secret-12');
  const broken=await service.create({name:'broken',transport:'stdio',command:process.execPath,args:[fixture],env:[{name:'FIXTURE_SECRET',value:'env:W2_MCP_NONE'}]});
  const failure=await reasonOf(service.runtime.get(broken.id)!.connect({timeoutMs:5000}));
  expect(failure.message).toBe('환경 변수 FIXTURE_SECRET: 참조 해석 실패: env 변수 없음');
 },30_000);
});

// ---- the provider worker: an API key stored as a reference is resolved by the host for the request only ----
describe('model connection API key reference',()=>{
 const requests:IncomingMessage['headers'][]=[];
 const sse=(response:ServerResponse,type:string,data:unknown)=>response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
 async function fakeAnthropic(){
  const server=createServer(async(request,response)=>{
   for await(const _chunk of request){/* drain */}
   if(!request.url?.startsWith('/v1/messages')){response.statusCode=404;response.end('{}');return;}
   requests.push(request.headers);
   response.setHeader('content-type','text/event-stream');
   sse(response,'message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:'claude-opus-5-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:3,output_tokens:0}}});
   sse(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
   sse(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'ok'}});
   sse(response,'content_block_stop',{type:'content_block_stop',index:0});
   sse(response,'message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}});
   sse(response,'message_stop',{type:'message_stop'});response.end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  cleanup.push(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
 }
 async function connection(origin:string,key:string){
  const root=await scratch('secret-ref-provider-'),providers=join(root,'providers'),id=randomUUID(),preload=join(root,'preload.mjs');
  await writeFile(preload,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};\n`);
  await mkdir(join(providers,id),{recursive:true,mode:0o700});
  const model={id:'claude-opus-5-5',name:'claude-opus-5-5',provider:'anthropic',api:'anthropic-messages',baseUrl:origin,reasoning:false,input:['text'],contextWindow:200000,maxTokens:8192,cost:{input:3,output:15,cacheRead:0.3,cacheWrite:3.75}};
  await writeFile(join(providers,id,'connection.json'),JSON.stringify({id,status:'configured',verification:'unverified',createdAt:new Date().toISOString(),providerId:'anthropic',label:'Anthropic API key',methodId:'import-api_key',
   environment:{NODE_OPTIONS:`--import ${preload}`},config:{models:{providers:{anthropic:{baseUrl:origin,models:[]}}}},privateOrigins:[origin],
   profiles:[{profileId:'anthropic:key',credential:{type:'api_key',provider:'anthropic',key}}],routeIdentity:{providerId:'anthropic',methodId:'import-api_key',baseUrl:origin},models:[model]}),{mode:0o600});
  return {providers,id};
 }
 const drain=async(stream:AsyncIterable<unknown>)=>{const events:unknown[]=[];for await(const event of stream)events.push(event);return events;};
 const context={messages:[{role:'user' as const,content:'hi',timestamp:Date.now()}]};

 it('sends the resolved key, keeps only the reference on disk and shows only its kind',async()=>{
  const origin=await fakeAnthropic(),{providers,id}=await connection(origin,'env:W2_ANTHROPIC_KEY');
  const asked:string[]=[];
  const resolver=new SecretRefResolver({env:{W2_ANTHROPIC_KEY:'sk-ant-api03-resolved-secret'}});
  const runtime=new ProviderCatalogRuntime({privateRoot:providers,resolveSecret:async ref=>{asked.push(ref);return resolver.resolve(ref);}});
  cleanup.push(()=>runtime.close());
  requests.length=0;
  await drain(runtime.stream(id,'claude-opus-5-5',context,{maxTokens:64},{assertCurrent:()=>undefined}));
  expect(asked).toEqual(['env:W2_ANTHROPIC_KEY']);
  expect(requests.at(-1)!['x-api-key']).toBe('sk-ant-api03-resolved-secret');
  const stored=await readFile(join(providers,id,'connection.json'),'utf8');
  expect(stored).toContain('env:W2_ANTHROPIC_KEY');expect(stored).not.toContain('resolved-secret');
  const listed=(await runtime.connections()).find(item=>item.id===id)!;
  expect(listed.secretRef).toBe('env');expect(JSON.stringify(listed)).not.toMatch(/W2_ANTHROPIC_KEY|resolved-secret/);
 },60_000);

 it('fails with the short reason (no value) when the reference does not resolve, through ModelConnectionService',async()=>{
  const origin=await fakeAnthropic(),{providers,id}=await connection(origin,'env:W2_ANTHROPIC_MISSING');
  const models=new ModelConnectionService(providers,{resolveSecret:ref=>new SecretRefResolver({env:{}}).resolve(ref)});
  cleanup.push(()=>models.close());
  const listed=(await models.connections()).items.find(item=>item.id===id)!;
  expect(listed).toMatchObject({secretRef:'env'});
  requests.length=0;
  const error=await reasonOf(drain(models.streamApproved(id,'claude-opus-5-5',{context:{messages:[{role:'user',content:'hi',timestamp:Date.now()}]},options:{maxTokens:32}},{assertCurrent:async()=>undefined,signal:new AbortController().signal},64)));
  expect(error).toBeInstanceOf(AppError);expect(error.message).toBe('참조 해석 실패: env 변수 없음');
  expect(requests).toHaveLength(0);
 },60_000);
});
