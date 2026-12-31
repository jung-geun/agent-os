import {randomUUID} from 'node:crypto';
import {lstat,mkdir,writeFile} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {CliToken} from '@agent-os/contracts/local-cli';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {authorizeCli} from '../../apps/control/src/cli-routes.ts';
import {ControlClient,ControlError} from '../../scripts/agentos-cli/client.ts';
import {todoLines} from '../../scripts/agentos-cli/project.ts';
import {ProjectTodo,ProjectTodoDetail,ProjectTodoList} from '@agent-os/contracts/project-todos';
import {z} from 'zod';
import {ProjectDiscordView} from '@agent-os/contracts/projects';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * The local owner CLI routes on a real Control (the createControl fixture of host-control-startup): the token Control writes, who may
 * use it (loopback, no proxy or browser headers, never agent credentials) and a settings round trip through the same service as the web.
 */

vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

async function freePort(){const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();await new Promise<void>(done=>server.close(()=>done()));if(!address||typeof address==='string')throw new Error('no port');return address.port;}
/** A raw request, so the test controls every header (node:http adds no Origin or Sec-Fetch-*). */
function raw(port:number,method:string,path:string,headers:Record<string,string>,body?:string):Promise<{status:number;body:string}>{
 const {promise,resolve,reject}=Promise.withResolvers<{status:number;body:string}>();
 const req=request({host:'127.0.0.1',port,method,path,headers:{host:'127.0.0.1:'+port,...headers,...body?{'content-type':'application/json'}:{}}},response=>{let text='';response.setEncoding('utf8');response.on('data',(chunk:string)=>{text+=chunk;});response.on('end',()=>resolve({status:response.statusCode??0,body:text}));});
 req.on('error',reject);req.end(body);
 return promise;
}

describe('agentos CLI routes on Control',()=>{
 let f:IntegrationFixture,control:Control|undefined,port:number,token:string,client:ControlClient;
 beforeEach(async()=>{
  f=await integrationFixture();
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  port=await freePort();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const webRoot=join(f.root,'web');await mkdir(webRoot,{recursive:true});await writeFile(join(webRoot,'index.html'),'<!doctype html>');
  control=await createControl({...f.config,controlPort:port,mainGatewayPort:await freePort()},{webRoot});
  await control.app.listen({host:'127.0.0.1',port});
  token=(await f.store.get('cli-owner-token'))!;
  client=new ControlClient(port,token);
 },120_000);
 afterEach(async()=>{try{await control?.close();}finally{control=undefined;vi.restoreAllMocks();await f?.close();}},60_000);

 it('writes a fresh owner-only token on start',async()=>{
  expect(CliToken.safeParse(token).success).toBe(true);
  expect((await lstat(join(f.config.privateDir,'cli-owner-token'))).mode&0o777).toBe(0o600);
 });
 it('accepts only the token over a direct loopback connection, and never agent credentials',async()=>{
  const ok=await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token});
  expect(ok.status).toBe(200);
  expect(ok.body).not.toContain(token);
  expect((await raw(port,'GET','/api/cli/overview',{})).status).toBe(401);
  expect((await raw(port,'GET','/api/cli/overview',{authorization:'Bearer aos_cli_'+'x'.repeat(43)})).status).toBe(401);
  expect((await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token,origin:'http://127.0.0.1:'+port})).status).toBe(403);
  expect((await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token,'sec-fetch-site':'same-origin'})).status).toBe(403);
  expect((await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token,'x-forwarded-for':'203.0.113.9'})).status).toBe(403);
  expect((await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token,host:'agentos.example.com'})).status).toBe(403);
 });
 // Each credential case gets its own Control and request budget. Combining the two sweeps
 // exhausts the write bucket before the last routes can exercise their authorization gates.
 for(const credential of ['agent','missing'] as const){
  it(`refuses ${credential==='agent'?'agent credentials':'requests without a token'} on every CLI route`,async()=>{
   const headers:Record<string,string>={};
   if(credential==='agent'){
    const {token:agentToken}=await control!.agentPrincipals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});
    headers.authorization='Bearer '+agentToken;
   }
   const routes=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/cli/'));
   expect(routes.length).toBeGreaterThanOrEqual(11);
   for(const [method,url,policy] of routes){
    expect(policy,url).toBe('deny');
    const path=url.replace(':id',randomUUID()).replace(':key','turns.turns');
    const body=method==='GET'||method==='DELETE'?undefined:'{}';
    expect((await raw(port,method,path,headers,body)).status,method+' '+url).toBe(credential==='agent'?403:401);
   }
  },60_000);
 }
 it('refuses a non-loopback peer even with the right token',()=>{
  const request=(remoteAddress:string,headers:Record<string,string>={})=>({headers:{host:'127.0.0.1:'+port,authorization:'Bearer '+token,...headers},raw:{socket:{remoteAddress}}});
  expect(()=>authorizeCli(request('127.0.0.1'),token,port)).not.toThrow();
  expect(()=>authorizeCli(request('::1',{host:'[::1]:'+port}),token,port)).not.toThrow();
  expect(()=>authorizeCli(request('192.168.1.20'),token,port)).toThrow(expect.objectContaining({status:403}));
  expect(()=>authorizeCli(request('127.0.0.1',{forwarded:'for=1.2.3.4'}),token,port)).toThrow(expect.objectContaining({status:403}));
  expect(()=>authorizeCli(request('127.0.0.1',{authorization:'Bearer '+token+'x'}),token,port)).toThrow(expect.objectContaining({status:401}));
 });
 it('round-trips settings through the owner settings service, audited, with secrets only as set or not',async()=>{
  const before=await client.settings();
  const turns=before.items.find(item=>item.key==='turns.turns');
  expect(turns).toMatchObject({readable:true,who:'manager',guarded:false});
  expect(before.secrets.map(item=>item.key)).toEqual(expect.arrayContaining(['models.credentials','owner.password']));
  const next=turns!.value===150?160:150;
  await expect(client.setSetting('turns.turns',next)).resolves.toMatchObject({key:'turns.turns',old:turns!.value,new:next,changed:true});
  const after=await client.settings();
  expect(after.items.find(item=>item.key==='turns.turns')?.value).toBe(next);
  expect(after.history[0]).toMatchObject({key:'turns.turns',actor:'설치 소유자 (agentos CLI)',status:'applied',new:next});
  await expect(client.setSetting('turns.turns',next)).resolves.toMatchObject({changed:false});
  // Validation is the service's: out of range, unknown key, secret key.
  await expect(client.setSetting('turns.turns',5)).rejects.toMatchObject({status:422,code:'invalid_input'});
  await expect(client.setSetting('nope.nope',1)).rejects.toMatchObject({status:404});
  await expect(client.setSetting('owner.password','x')).rejects.toMatchObject({status:403});
  // A lock-out risk needs confirm; with it the change is applied.
  const restrict=after.items.find(item=>item.key==='agent.restrictToWorkspace')!;
  expect(restrict.guarded).toBe(true);
  if(restrict.value!==true){
   const refused=await client.setSetting('agent.restrictToWorkspace',true).catch((error:unknown)=>error);
   expect(refused).toBeInstanceOf(ControlError);
   expect(refused).toMatchObject({status:409,code:'confirmation_required'});
   await expect(client.setSetting('agent.restrictToWorkspace',true,{confirm:true,reason:'테스트'})).resolves.toMatchObject({changed:true,new:true});
  }
 },60_000);
 it('manages a project\'s TODO board as the owner (agentos project todo)',async()=>{
  const session=randomUUID(),project=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'프로젝트 · CLI','console')`;
  await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${project},'cli-board','CLI board','/tmp','proj-cli-board',${session})`;
  await f.db.sql`UPDATE native_sessions SET project_id=${project} WHERE id=${session}`;
  const made=await client.call('POST','/api/cli/projects/cli-board/todos',ProjectTodo,{title:'배포 체크리스트 정리',priority:'high'});
  expect(made).toMatchObject({number:1,state:'open',proposedBy:{kind:'owner',label:'소유자 (CLI)'}});
  expect(todoLines([made])[0]).toBe('#1  [열림]  (높음)  배포 체크리스트 정리  담당 -  발의 소유자 (CLI)');
  const changed=await client.call('POST','/api/cli/projects/cli-board/todos/1',z.object({todo:ProjectTodo}).loose(),{state:'done',result:'끝'});
  expect(changed.todo).toMatchObject({state:'done',result:'끝'});
  expect((await client.call('GET','/api/cli/projects/cli-board/todos?filter=all',ProjectTodoList)).items).toHaveLength(1);
  expect((await client.call('GET','/api/cli/projects/cli-board/todos/1',ProjectTodoDetail)).history.map(entry=>entry.action)).toEqual(['added','done']);
  await expect(client.call('GET','/api/cli/projects/missing/todos',ProjectTodoList)).rejects.toMatchObject({status:404});
 },60_000);
 it('shows a project without a main Discord channel as not connected and reads the channel choice (agentos project discord)',async()=>{
  const session=randomUUID(),project=randomUUID(),path='/api/cli/projects/cli-discord/discord';
  await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'프로젝트 · CLI','console')`;
  await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${project},'cli-discord','CLI discord','/tmp','proj-cli-discord',${session})`;
  await f.db.sql`UPDATE native_sessions SET project_id=${project} WHERE id=${session}`;
  expect(await client.call('GET',path,ProjectDiscordView)).toMatchObject({discord:null,connected:false,state:expect.stringContaining('연결 안 됨'),problem:expect.any(String),channels:[],conversations:[]});
  await expect(client.call('POST',path,z.unknown(),{category:'4040404040'})).rejects.toMatchObject({status:422});
  await expect(client.call('POST',path+'/thread',z.unknown(),{sessionId:session})).rejects.toMatchObject({status:409});
  expect(await client.call('POST',path,z.object({message:z.string()}).loose(),{channel:'none'})).toMatchObject({message:expect.stringContaining('해제')});
 },60_000);
 it('serves the overview, sessions, a snapshot and the event stream to the CLI',async()=>{
  const overview=await client.overview();
  expect(overview.agent).toMatchObject({enabled:expect.any(Boolean)});
  expect(JSON.stringify(overview)).not.toMatch(/aos_cli_|Bearer/);
  const session=await client.createSession('CLI 테스트');
  expect((await client.sessions()).items.some(item=>item.id===session.id)).toBe(true);
  expect((await client.detail(session.id)).session.title).toBe('CLI 테스트');
  const abort=new AbortController();setTimeout(()=>abort.abort(),300);
  await expect(client.events(session.id,0,()=>{},abort.signal)).resolves.toBe(0);
  await expect(client.detail(randomUUID())).rejects.toMatchObject({status:404});
  const help=await client.side('/help',session.id);
  expect(help.text.length).toBeGreaterThan(10);
 },60_000);
});
