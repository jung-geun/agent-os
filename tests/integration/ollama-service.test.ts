import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import Fastify from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {OllamaConnectionService,registerOllamaRoutes} from '../../apps/control/src/ollama-connections.ts';

/*
 * Connecting a local Ollama server end to end: probe, store through the real provider worker, list the models, read the status, and
 * check that the proxy token is stored only in the connection's private file and appears in no answer. A fake Ollama on 127.0.0.1.
 */
const TOKEN='proxy-token-abcdef0123456789';
let root='',server:ReturnType<typeof createServer>,url='',models:ModelConnectionService,ollama:OllamaConnectionService;
const authority={assertCurrent:async()=>{}};
beforeAll(async()=>{
 root=await mkdtemp(join(tmpdir(),'ollama-service-'));
 server=createServer((request,response)=>{
  response.setHeader('content-type','application/json');
  if(request.url==='/api/version')response.end('{"version":"0.12.3"}');
  else if(request.url==='/api/tags')response.end(JSON.stringify({models:[{name:'qwen3:8b',size:5e9},{name:'llama3.2:3b',size:2e9}]}));
  else if(request.url==='/api/show')response.end('{"capabilities":["completion","tools"],"model_info":{"x.context_length":32768}}');
  else if(request.url==='/api/ps')response.end('{"models":[]}');
  else{response.statusCode=404;response.end('{}');}
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 url='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const privateRoot=join(root,'providers');
 models=new ModelConnectionService(privateRoot);
 ollama=new OllamaConnectionService(models,{privateRoot});
},60_000);
afterAll(async()=>{await models?.close();await new Promise(done=>server.close(done));await rm(root,{recursive:true,force:true});},60_000);

describe('local Ollama connection',()=>{
 it('probes, connects, lists models and reads the status without exposing the token',async()=>{
  const probe=await ollama.probe({kind:'local',url,token:TOKEN});
  expect(probe).toMatchObject({ok:true,modelCount:2});
  const connected=await ollama.connect({kind:'local',url,token:TOKEN,name:'테스트 서버'},authority);
  expect(connected).toMatchObject({replaced:false,connection:{providerId:'ollama',label:'테스트 서버'}});
  expect(connected.models).toBeGreaterThanOrEqual(2);
  const status=await ollama.status(connected.connection.id);
  expect(status).toMatchObject({ok:true,providerId:'ollama',kind:'local'});
  expect((await ollama.list()).items.length).toBe(1);
  expect(JSON.stringify([probe,connected,status,await models.connections()])).not.toContain(TOKEN);
  // The same address twice would split one server's queue: refused.
  await expect(ollama.connect({kind:'local',url},authority)).rejects.toMatchObject({code:'revision_conflict'});
 },90_000);
 it('refuses cloud without a key and local addresses that are metadata',async()=>{
  await expect(ollama.probe({kind:'cloud'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(ollama.probe({kind:'cloud',token:'k',url:'http://127.0.0.1:1'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(ollama.probe({kind:'local',url:'http://169.254.169.254'})).rejects.toMatchObject({code:'ollama_address_denied'});
  expect((await readdir(join(root,'providers'))).length).toBeGreaterThan(0);
 });
});

it('requires a direct owner and CSRF before any Ollama provider access',async()=>{
 const app=Fastify(),http=vi.fn(async()=>({status:200,text:'{"models":[]}'}));
 const service=new OllamaConnectionService({} as ModelConnectionService,{privateRoot:'unused',http});
 const ownerPrincipal=async(headers:Headers):Promise<Principal>=>({id:'owner:test',kind:'owner',permissions:['*'],prefixes:[''],...(headers.get('cookie')==='test=delegated'?{delegated:true as const}:{})});
 const requireOwnerMutation=async(headers:Headers)=>{
  if(headers.get('origin')!=='http://localhost'||headers.get('x-agent-os-csrf')!=='test')throw new AppError('forbidden','CSRF required',403);
  return ownerPrincipal(headers);
 };
 app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:error.code}):reply.send(error));
 registerOllamaRoutes(app,{ollama:service,auth:{ownerPrincipal,requireOwnerMutation}});
 const probe=(headers:Record<string,string>)=>app.inject({method:'POST',url:'/api/model-connections/ollama/probe',headers,payload:{kind:'local'}});
 const csrf={origin:'http://localhost','x-agent-os-csrf':'test'};
 try{
  expect((await probe(csrf)).statusCode).toBe(401);
  expect((await probe({cookie:'test=owner'})).statusCode).toBe(403);
  expect((await probe({...csrf,cookie:'test=delegated'})).statusCode).toBe(403);
  expect((await probe({...csrf,cookie:'test=owner',authorization:'Bearer fixture'})).statusCode).toBe(403);
  expect(http).not.toHaveBeenCalled();
  expect((await probe({...csrf,cookie:'test=owner'})).statusCode).toBe(200);
  expect(http).toHaveBeenCalled();
 }finally{await app.close();}
});
