import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {afterAll,describe,expect,it} from 'vitest';
import {classifyOllamaAddress,normalizeOllamaUrl,ollamaFailure,ollamaModelInfo,ollamaCatalogEntry,ollamaModelWarnings,OLLAMA_LOCAL_URL} from '../../packages/contracts/src/ollama.ts';
import {ollamaHttp,probeOllama,type OllamaHttp} from '../../apps/control/src/ollama-connections.ts';
import {ollamaCommand} from '../../scripts/agentos-cli/ollama-connect.ts';

/*
 * Ollama connections: address rules, the model listing of a server (fake Ollama on 127.0.0.1 and an injected transport), failure
 * words, and that no key or token reaches a result, a message or the CLI output. Keys here are made up; no real Ollama is called.
 */
const KEY='ollama-test-key-0123456789';
const seen:{path:string;auth?:string|undefined}[]=[];
const servers:ReturnType<typeof createServer>[]=[];
async function fake(handler?:(request:IncomingMessage,response:ServerResponse)=>boolean){
 const server=createServer((request,response)=>{
  seen.push({path:request.url??'',auth:request.headers.authorization});
  if(handler?.(request,response))return;
  response.setHeader('content-type','application/json');
  if(request.url==='/api/version'){response.end('{"version":"0.12.3"}');return;}
  if(request.url==='/api/tags'){response.end(JSON.stringify({models:[{name:'qwen3:8b',size:5_200_000_000,details:{parameter_size:'8B',quantization_level:'Q4_K_M'}},{name:'nomic-embed-text',size:274_000_000},{name:'gpt-oss:120b-cloud'}]}));return;}
  if(request.url==='/api/show'){
   let text='';request.on('data',chunk=>{text+=chunk;}).on('end',()=>{
    const name=(JSON.parse(text) as {model:string}).model;
    response.end(JSON.stringify(name==='nomic-embed-text'?{capabilities:['embedding'],model_info:{'bert.context_length':2048}}:{capabilities:['completion','tools'],model_info:{'qwen3.context_length':40960}}));
   });return;
  }
  if(request.url==='/api/ps'){response.end('{"models":[{"name":"qwen3:8b"}]}');return;}
  response.statusCode=404;response.end('{}');
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');servers.push(server);
 return 'http://127.0.0.1:'+(server.address() as {port:number}).port;
}
afterAll(async()=>{await Promise.all(servers.map(server=>new Promise(done=>server.close(done))));});

describe('addresses',()=>{
 it('normalizes a bare host to the Ollama port and strips api paths',()=>{
  expect(normalizeOllamaUrl('192.168.0.20')).toMatchObject({ok:true,url:'http://192.168.0.20:11434'});
  expect(normalizeOllamaUrl('http://localhost:11434/api/tags/')).toMatchObject({ok:true,url:'http://localhost:11434'});
  expect(normalizeOllamaUrl('https://ollama.example.com/v1')).toMatchObject({ok:true,url:'https://ollama.example.com'});
 });
 it('refuses metadata, link-local, credentials in the URL and odd numeric hosts',()=>{
  for(const bad of ['http://169.254.169.254','http://[fe80::1]:11434','http://metadata.google.internal','http://user:pw@127.0.0.1','http://127.0.0.1?x=1','ftp://127.0.0.1','http://0.0.0.0:11434'])
   expect(normalizeOllamaUrl(bad).ok,bad).toBe(false);
  // WHATWG URL canonicalizes numeric forms, so the checked address is the one that is contacted.
  expect(normalizeOllamaUrl('http://2130706433')).toMatchObject({ok:true,url:'http://127.0.0.1:80'.replace(':80','')});
  expect(classifyOllamaAddress('::ffff:169.254.169.254')).toBe('metadata');
  expect(classifyOllamaAddress('10.1.2.3')).toBe('private');
  expect(classifyOllamaAddress('127.0.0.1')).toBe('loopback');
  expect(classifyOllamaAddress('8.8.8.8')).toBe('public');
 });
});

describe('model facts',()=>{
 it('reads tools, context, embedding-only and cloud tags',()=>{
  const model=ollamaModelInfo({name:'qwen3:8b'},{capabilities:['completion','tools'],model_info:{'qwen3.context_length':40960}})!;
  expect(model).toMatchObject({tools:true,contextWindow:40960,embeddingOnly:false,cloud:false});
  expect(ollamaModelInfo({name:'x-cloud'},null)).toMatchObject({cloud:true,tools:null});
  expect(ollamaModelInfo({name:'e'},{capabilities:['embedding']})!.embeddingOnly).toBe(true);
  expect(ollamaModelWarnings(ollamaModelInfo({name:'a'},{capabilities:['completion']})!).length).toBe(1);
  expect(ollamaCatalogEntry(model,'local').contextTokens).toBe(32_768);
  expect(ollamaCatalogEntry(model,'cloud').billing).toBe('subscription');
 });
});

describe('probe',()=>{
 it('lists a local server\'s models with capabilities and loaded state, sending the proxy token as Bearer',async()=>{
  const url=await fake();
  const result=await probeOllama({kind:'local',url,token:KEY});
  expect(result).toMatchObject({ok:true,reachable:true,version:'0.12.3',modelCount:2,loaded:['qwen3:8b']});
  expect(result.models.map(model=>model.id)).toEqual(['qwen3:8b','nomic-embed-text','gpt-oss:120b-cloud']);
  expect(result.models.find(model=>model.id==='nomic-embed-text')!.embeddingOnly).toBe(true);
  expect(seen.some(row=>row.auth==='Bearer '+KEY)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(KEY);
 });
 it('reports a refused connection in words, not a stack',async()=>{
  const url=await fake();const port=Number(new URL(url).port);
  await Promise.all(servers.splice(0).map(server=>new Promise(done=>server.close(done))));
  const result=await probeOllama({kind:'local',url:'http://127.0.0.1:'+port});
  expect(result).toMatchObject({ok:false,reachable:false,failure:{code:'ollama_refused'}});
  expect(result.failure!.hint).toContain('ollama');
 });
 it('says the key was refused (cloud 401) and never echoes it',async()=>{
  const http:OllamaHttp=async({url})=>url.endsWith('/api/version')?{status:200,text:'{"version":"0.12.3"}'}:{status:401,text:'{"error":"unauthorized '+KEY+'"}'};
  const result=await probeOllama({kind:'cloud',url:'https://ollama.com',token:KEY,http});
  expect(result).toMatchObject({ok:false,failure:{code:'ollama_auth'}});
  expect(JSON.stringify(result)).not.toContain(KEY);
 });
 it('rejects a non-Ollama answer and a redirect',async()=>{
  const notOllama:OllamaHttp=async({url})=>url.endsWith('/api/version')?{status:404,text:''}:{status:200,text:'<html>'};
  expect((await probeOllama({kind:'local',url:OLLAMA_LOCAL_URL,http:notOllama})).failure?.code).toBe('ollama_bad_response');
  const redirect:OllamaHttp=async({url})=>url.endsWith('/api/version')?{status:200,text:'{}'}:{status:302,text:''};
  expect((await probeOllama({kind:'local',url:OLLAMA_LOCAL_URL,http:redirect})).failure?.code).toBe('ollama_redirect');
 });
 it('a reachable server without models is not ok',async()=>{
  const http:OllamaHttp=async({url})=>url.endsWith('/api/tags')?{status:200,text:'{"models":[]}'}:{status:200,text:'{"version":"1.0.0"}'};
  expect(await probeOllama({kind:'local',url:OLLAMA_LOCAL_URL,http})).toMatchObject({ok:false,reachable:true,modelCount:0,failure:{code:'ollama_no_models'}});
 });
 it('the real guarded transport reaches loopback but refuses a metadata address',async()=>{
  const url=await fake();
  expect((await ollamaHttp({url:url+'/api/version',method:'GET',timeoutMs:3000})).status).toBe(200);
  await expect(ollamaHttp({url:'http://169.254.169.254/api/version',method:'GET',timeoutMs:3000})).rejects.toThrow();
 });
 it('failure words cover timeout and DNS',()=>{
  expect(ollamaFailure('local',{error:'TIMEOUT'}).code).toBe('ollama_timeout');
  expect(ollamaFailure('cloud',{error:'ENOTFOUND'}).code).toBe('ollama_dns');
 });
});

describe('agentos model ollama',()=>{
 const run=async(argv:string[],call:(method:'GET'|'POST',path:string,body?:unknown)=>Promise<unknown>)=>{
  const out:string[]=[],err:string[]=[];
  const code=await ollamaCommand(argv,{home:'/nonexistent',io:{out:text=>out.push(text),err:text=>err.push(text)},call});
  return {code,out:out.join('\n'),err:err.join('\n')};
 };
 it('refuses a key argument, a cloud address and a missing key file',async()=>{
  const call=async()=>({});
  expect((await run(['connect','--cloud','--key',KEY],call)).code).toBe(2);
  expect((await run(['connect','--cloud','--url','http://x'],call)).err).toContain('주소를 받지 않습니다');
  expect((await run(['connect','--cloud'],call)).err).toContain('--key-file');
  expect((await run(['connect'],call)).err).toContain('--cloud 또는 --local');
 });
 it('connects a local server and prints the model list',async()=>{
  const calls:unknown[]=[];
  const result=await run(['connect','--local','--url','192.168.0.20'],async(method,path,body)=>{calls.push([method,path,body]);return {connection:{id:'c1',label:'Ollama (192.168.0.20:11434)',providerId:'ollama'},replaced:false,models:1,warnings:[],probe:{ok:true,reachable:true,kind:'local',url:'http://192.168.0.20:11434',modelCount:1,checkedAt:'',models:[{id:'qwen3:8b',tools:true,embeddingOnly:false,billing:'local',warnings:[]}]}};});
  expect(result.code).toBe(0);expect(result.out).toContain('qwen3:8b');
  expect(calls).toEqual([['POST','/api/cli/ollama/connect',{kind:'local',url:'192.168.0.20'}]]);
 });
 it('a failed probe exits 1 and the output never contains the key',async()=>{
  const {mkdtemp,writeFile}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'ollama-key-'));const file=join(dir,'key');await writeFile(file,KEY+'\n',{mode:0o600});
  const result=await run(['probe','--cloud','--key-file',file],async(_m,_p,body)=>{expect(body).toEqual({kind:'cloud',token:KEY});throw new Error('HTTP 401 '+KEY);});
  expect(result.code).toBe(1);expect(result.err+result.out).not.toContain(KEY);
 });
});
