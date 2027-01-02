import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readdir,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join,resolve} from 'node:path';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {ProviderCatalogRuntime} from '@agent-os/providers';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {GitSourceService} from '../../apps/control/src/git-sources.ts';
import {idleTodos} from '../../apps/control/src/native-work-ledger.ts';
import {CloneReceiver,seal} from '../../apps/control/src/remote-clone-seal.ts';
import {ControlClient} from '../../scripts/agentos-cli/client.ts';
import {remoteCommandLine} from '../../scripts/agentos-cli/remote.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * `agentos remote` between two real Controls with homes of their own. The fake ssh records its arguments and runs the remote command in a
 * clean environment, as sshd does: the other end is the real `agentos remote-serve`. Every secret here is made up.
 */
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

const root=resolve(import.meta.dirname,'../..');
async function freePort(){const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();await new Promise<void>(done=>server.close(()=>done()));if(!address||typeof address==='string')throw new Error('no port');return address.port;}
const fake={api:'sk-fake-'+'a1'.repeat(20),access:'fake-access-'+'b2'.repeat(20),refresh:'fake-refresh-'+'c3'.repeat(20),git:'ghp_fake'+'d4'.repeat(16),gitRefresh:'ghr_fake'+'e5'.repeat(16),mcp:'mcp-fake-'+'f6'.repeat(16),mcpAccess:'mcp-access-'+'a7'.repeat(16),telegram:'123456789:'+'Fa_ke'.repeat(8)};
const ids={api:randomUUID(),oauth:randomUUID(),ref:randomUUID(),mcp:randomUUID(),mcpOauth:randomUUID()};
const s={main:randomUUID(),child:randomUUID(),live:randomUUID()};
const r={done:randomUUID(),child:randomUUID(),hidden:randomUUID(),live:randomUUID(),liveQueued:randomUUID()};
const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.from('fake-image-bytes')]);
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');

interface Side {f:IntegrationFixture;control:Control;port:number}
async function side(seed?:(f:IntegrationFixture)=>Promise<void>):Promise<Side>{
 const f=await integrationFixture(),port=await freePort();
 await f.store.set('config.json',JSON.stringify({vault:f.config.vault,controlPort:port}));
 await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
 const webRoot=join(f.root,'web');await mkdir(webRoot,{recursive:true});await writeFile(join(webRoot,'index.html'),'<!doctype html>');
 await seed?.(f);
 const control=await createControl({...f.config,controlPort:port,mainGatewayPort:await freePort()},{webRoot});
 await control.app.listen({host:'127.0.0.1',port});
 return {f,control,port};
}
async function seedCredentials(f:IntegrationFixture){
 const runtime=new ProviderCatalogRuntime({privateRoot:join(f.config.privateDir,'model-providers')}),authority={assertCurrent:async()=>undefined};
 const row={createdAt:'2026-12-01T00:00:00.000Z',environment:{},route:null,models:[],routeIdentity:null,privateOrigins:[],serviceAccount:null};
 await runtime.restorePortable({...row,id:ids.api,providerId:'openai',label:'회사 키',methodId:'api-key',profiles:[{profileId:'openai:default',credential:{type:'api_key',provider:'openai',key:fake.api}}]},authority);
 await runtime.restorePortable({...row,id:ids.oauth,providerId:'anthropic',label:'Claude Max',methodId:'import-oauth',profiles:[{profileId:'anthropic:me',credential:{type:'oauth',provider:'anthropic',access:fake.access,refresh:fake.refresh,expires:4102444800000}}]},authority);
 await runtime.restorePortable({...row,id:ids.ref,providerId:'openai',label:'키체인 키',methodId:'api-key',profiles:[{profileId:'openai:ref',credential:{type:'api_key',provider:'openai',key:'keychain:agentos/openai'}}]},authority);
 await runtime.close();
 const git=await new GitSourceService({store:f.store,privateDir:f.config.privateDir}).load();
 await git.create({kind:'github',method:'token',name:'hub',scopes:['org/a'],token:fake.git});
 await git.create({kind:'github',method:'token',name:'web',scopes:['org/b'],token:'gho_fake'+'x'.repeat(20)},{refreshToken:fake.gitRefresh,expiresAt:'2099-01-01T00:00:00.000Z',clientId:'c',scopes:null});
 await git.create({kind:'gitea',host:'https://git.example.com',method:'ssh',name:'deploy'});
 await git.close();
 const at='2026-12-01T00:00:00.000Z',common={enabled:true,tools:{allow:[],deny:[]},requireApproval:false,toolPolicies:{},mainOnly:false,timeoutMs:60000,createdAt:at,updatedAt:at};
 await f.store.set('mcp-servers.json',JSON.stringify({servers:[{...common,enabled:false,id:ids.mcp,name:'notes',transport:'stdio',command:'/usr/bin/true',args:['x'],env:{API_TOKEN:fake.mcp}},{...common,enabled:false,id:ids.mcpOauth,name:'docs',transport:'http',url:'https://mcp.example.com/mcp',oauth:true,headers:{}}]}));
 await f.store.set('mcp-oauth.json',JSON.stringify({servers:{[ids.mcpOauth]:{url:'https://mcp.example.com/mcp',client:{client_id:'dyn'},tokens:{access_token:fake.mcpAccess,refresh_token:'mcp-refresh-fake',token_type:'bearer'},tokensAt:at,loggedInAt:at}}}));
 await f.store.set('native-telegram-token',fake.telegram);
}
/** Two conversations: one that ended (with a sub-agent, an attachment, a hidden message), one at work with everything that could fire. */
async function seedSessions({f}:Side){
 const {sql}=f.db,home=join(f.config.home,'native-agent'),attachment=randomUUID(),at='2026-12-20T00:00:00.000Z';
 const run=(id:string,session:string,prompt:string,state:string,more:{parent?:string;final?:string;rewound?:string}={})=>sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,idempotency_key,prompt,prompt_hash,state,final_text,created_at,started_at,finished_at,rewound_at,total_tokens) VALUES(${id},${session},${more.parent??null},${more.parent?'task':'main'},${more.parent?null:'discord:'+id},${prompt},${hash(prompt)},${state},${more.final??null},${at},${at},${state==='running'||state==='queued'?null:at},${more.rewound??null},777)`;
 const event=(session:string,id:string,type:string,payload:unknown)=>sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${session},${id},${type},${JSON.stringify(payload)},${new Date().toISOString()})`;
 await sql`INSERT INTO native_sessions(id,title,channel,external_ref,connection_id,model,permission_mode,full_access_until,pinned_at,created_at,updated_at) VALUES(${s.main},'지난 대화','discord','9876543210',${ids.api},'gpt','auto','forever',${at},${at},${at})`;
 await sql`INSERT INTO native_sessions(id,title,channel,parent_session_id,created_at,updated_at) VALUES(${s.child},'하위','console',${s.main},${at},${at})`;
 await sql`INSERT INTO native_sessions(id,title,channel,created_at,updated_at) VALUES(${s.live},'진행 중 대화','console',${at},${at})`;
 await run(r.done,s.main,'첫 질문','succeeded',{final:'첫 답'});await run(r.child,s.child,'하위 작업','succeeded',{parent:r.done,final:'하위 답'});await run(r.hidden,s.main,'숨긴 질문','succeeded',{rewound:at});
 await event(s.main,r.done,'run.queued',{position:0,attachments:[{id:attachment,name:'a.png'}],origin:{kind:'guild',channelId:'9876543210'},requester:{kind:'automation',id:'auto-1'},typed:true});
 await event(s.main,r.done,'tool.start',{name:'spawn_agent',toolCallId:'t1',input:{session:s.child}});
 await event(s.main,r.done,'message.final',{text:'첫 답 ⟦secret:api-key:3⟧'});await event(s.main,r.done,'model.usage',{input:5});await event(s.main,r.done,'run.finished',{state:'succeeded'});
 await event(s.main,r.hidden,'message.final',{text:'숨긴 답'});await event(s.child,r.child,'message.final',{text:'하위 답'});
 await sql`INSERT INTO native_checkpoints(id,session_id,run_id,path,state,before_hash,before_content,created_at) VALUES(${randomUUID()},${s.main},${r.done},'/work/a.txt','tracked',${hash('old')},'old',${at})`;
 await mkdir(join(home,'sessions'),{recursive:true});await mkdir(join(home,'attachments','runs'),{recursive:true});
 const attachments=await attachmentRoot(f);await mkdir(join(attachments,'runs'),{recursive:true});
 const item={id:attachment,name:'a.png',mimeType:'image/png',bytes:png.length};
 await writeFile(join(attachments,attachment+'.png'),png);await writeFile(join(attachments,attachment+'.json'),JSON.stringify(item));
 await writeFile(join(attachments,'runs',r.done+'.json'),JSON.stringify([item,{...item,id:randomUUID(),name:'gone.png'}]));
 await writeFile(join(home,'sessions',s.main+'.json'),JSON.stringify([{role:'user',content:[{type:'text',text:'첫 질문 '+join(attachments,attachment+'.png')}],timestamp:1},{role:'assistant',content:[{type:'text',text:'첫 답 ⟦secret:api-key:3⟧'}],api:'a',provider:'p',model:'m',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2}]));
 // At work, with a queued message, an open question, a confirmation card, a background job, a loop's ledger and a TODO that wakes.
 const other=randomUUID();
 await run(other,s.live,'끝난 일','succeeded',{final:'끝'});await run(r.live,s.live,'긴 작업','running');await run(r.liveQueued,s.live,'다음 일','queued');
 await event(s.live,r.live,'run.started',{});await event(s.live,r.live,'run.question',{askId:'ask-1',state:'asked',toolCallId:'q1',ask:{question:'계속할까요?',kind:'single',options:[{label:'예'},{label:'아니오'}]}});
 await event(s.live,r.live,'safety.taint_confirm',{askId:'ask-1',state:'asked'});await event(s.live,r.live,'run.job',{jobId:'j1',state:'running'});
 await sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,state,started_at) VALUES('b1','j1',${r.live},${s.live},${s.live},'exec','t','sleep','{}','running',${at})`;
 await sql`INSERT INTO native_work_ledgers(run_id,session_id,todos,updated_at) VALUES(${other},${s.live},${JSON.stringify([{id:'a'.repeat(32),content:'나중 일',status:'pending',phase:'deferred',autoEligible:true,by:{kind:'owner'}}])},${at})`;
}
const attachmentRoot=async(f:IntegrationFixture)=>{const {NativeAgentService}=await import('../../apps/control/src/native-agent.ts');return new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:f.root,protectedRoots:[],environment:{kind:'bare_metal',evidence:['t']},models:{} as never,store:f.store,audit:async()=>{}}).attachments.root;};

describe('agentos remote between two installations',()=>{
 let there:Side,here:Side,ssh:string,log:string,tamper:string,tmp:string;
 const cli=async(line:string,options:{answer?:string;ssh?:string}={})=>{
  const out:string[]=[],err:string[]=[],asked:string[]=[];
  const code=await remoteCommandLine(line.split(' '),{home:here.f.config.home,env:{},ssh:{binary:options.ssh??ssh,env:{PATH:process.env.PATH}},
   io:{out:text=>{out.push(text);},err:text=>{err.push(text);},tty:true,styled:false,colour:false,width:100,ask:async question=>{asked.push(question);return options.answer??'y';}}}).catch((error:Error)=>{err.push(error.message);return 1;});
  return {code,out:out.join('\n'),err:err.join('\n'),asked};
 };
 /** Everything a clone could have written here. */
 const state=async()=>{
  const files:string[]=[];
  for(const dir of [here.f.config.privateDir,join(here.f.config.home,'native-agent')])for(const name of await readdir(dir,{recursive:true}).catch(()=>[] as string[]))if(!/agent-os\.db|oauth-refresh|agent-vault|model-arena/.test(name)&&!(await lstat(join(dir,name))).isDirectory())files.push(name+' '+hash((await readFile(join(dir,name))).toString('base64')));
  const count=async(table:string)=>Number((await here.f.db.sql.unsafe<{n:number}[]>('SELECT count(*) AS n FROM '+table))[0]!.n);
  return {files:files.sort(),sessions:await count('native_sessions'),runs:await count('native_runs'),events:await count('native_events')};
 };
 beforeAll(async()=>{
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  there=await side(seedCredentials);await seedSessions(there);here=await side();
  const user=join(here.f.root,'remote-user');
  // Short: tsx puts a socket in it.
  tmp=await mkdtemp('/tmp/aos-r-');
  await mkdir(join(user,'.local','bin'),{recursive:true});await symlink(join(root,'scripts','bin','agentos'),join(user,'.local','bin','agentos'));
  ssh=join(here.f.root,'ssh');log=join(here.f.root,'ssh.log');tamper=join(here.f.root,'ssh-tamper');
  const body=(filter:string)=>`#!/bin/bash\nprintf '%s\\n' "$@" >>'${log}'\nfor last; do :; done\nenv -i HOME='${user}' TMPDIR='${tmp}' PATH="/usr/bin:/bin" AGENTOS_NODE_BIN='${resolve(process.execPath,'..')}' /bin/sh -c "$last" ${filter}\n`;
  await writeFile(ssh,body(''));await chmod(ssh,0o755);
  // Flips one byte of the sealed part of a clone; the status line and the inventory pass unchanged.
  await writeFile(tamper,body(`| '${process.execPath}' -e 'const c=[];process.stdin.on("data",d=>c.push(d)).on("end",()=>{const b=Buffer.concat(c);if(b.indexOf("\\"protocol\\"")<0)b[b.length-20]^=1;process.stdout.write(b);})'`));await chmod(tamper,0o755);
  const added=await cli('add lab me@lab.example --home '+there.f.config.home);
  expect(added.err).toBe('');expect(added.out).toContain('등록했습니다: lab');
 },180_000);
 afterAll(async()=>{await there?.control.close().catch(()=>undefined);await here?.control.close().catch(()=>undefined);vi.restoreAllMocks();await there?.f.close();await here?.f.close();if(tmp)await rm(tmp,{recursive:true,force:true});},120_000);

 it('lists credentials without values, and never the secrets of the installation itself',async()=>{
  const {out,code}=await cli('show lab');
  expect(code).toBe(0);
  for(const label of ['회사 키','Claude Max','키체인 키','hub','web','deploy','notes','docs','Telegram','지난 대화','진행 중 대화'])expect(out).toContain(label);
  for(const value of Object.values(fake))expect(out).not.toContain(value);
  expect(out).not.toMatch(/auth-secret|owner-token|bridge|postgres|recovery|maintenance|하위$/m);
  const listed=JSON.parse((await cli('credentials lab --json')).out) as {id:string;rotating:boolean}[];
  expect(listed.map(item=>item.id.split(':')[0]).filter(kind=>!['model','git','mcp','channel'].includes(kind!))).toEqual([]);
  expect(listed.filter(item=>item.rotating).map(item=>item.id).sort()).toEqual(['git:web','mcp:'+ids.mcpOauth,'model:'+ids.oauth].sort());
  const client=new ControlClient(there.port,(await there.f.store.get('cli-owner-token'))!);
  for(const id of ['channel:auth','channel:discord','git:nope'])await expect(client.bytes('/api/cli/remote/export',{...new CloneReceiver({credentials:[id],sessions:[]}).request},1e6),id).rejects.toThrow('복제할 수 없는');
  await expect(client.bytes('/api/cli/remote/export',{...new CloneReceiver({credentials:[],sessions:[]}).request,credentials:['secret:auth-secret']},1e6)).rejects.toThrow('형식이 맞지');
 },60_000);
 it('writes nothing for a dry run, a refusal and a tampered stream',async()=>{
  const before=await state();
  const dry=await cli('clone lab --credentials --session '+s.main+' --dry-run');
  expect(dry.code).toBe(0);expect(dry.out).toContain('기본 선택에서 뺀 로그인');expect(dry.out).toContain('model:'+ids.oauth);
  const no=await cli('clone lab --credentials',{answer:''});expect(no.out).toContain('취소했습니다');
  const bad=await cli('clone lab --credentials --session '+s.main+' --yes',{ssh:tamper});
  expect(bad.code).toBe(1);expect(bad.err).toContain('아무것도 저장하지 않았습니다');
  expect(await state()).toEqual(before);
 },90_000);
 it('clones the default credentials through their own stores, and keeps what is here the next time',async()=>{
  const {code,out,err,asked}=await cli('clone lab --credentials');
  expect(err).toBe('');expect(code).toBe(0);expect(asked).toHaveLength(1);
  expect(out).not.toContain('저장함  model:'+ids.oauth);expect(out).toContain('키체인(keychain:)');
  const dir=here.f.config.privateDir,stored=JSON.parse(await readFile(join(dir,'model-providers',ids.api,'connection.json'),'utf8'));
  expect(stored).toMatchObject({status:'configured',label:'회사 키'});expect(stored.profiles[0].credential.key).toBe(fake.api);
  expect((await lstat(join(dir,'model-providers',ids.api,'connection.json'))).mode&0o777).toBe(0o600);
  expect(JSON.parse(await readFile(join(dir,'model-providers',ids.ref,'connection.json'),'utf8')).profiles[0].credential.key).toBe('keychain:agentos/openai');
  await expect(lstat(join(dir,'model-providers',ids.oauth))).rejects.toThrow();
  expect(JSON.parse((await here.f.store.get('git-sources-secrets.json'))!).tokens).toEqual({hub:fake.git});
  for(const file of ['git-sources-secrets.json','mcp-servers.json','native-telegram-token','git-sources-keys/deploy'])expect((await lstat(join(dir,file))).mode&0o777,file).toBe(0o600);
  expect(await readFile(join(dir,'git-sources-keys','deploy'),'utf8')).toBe(await readFile(join(there.f.config.privateDir,'git-sources-keys','deploy'),'utf8'));
  expect(JSON.parse((await here.f.store.get('mcp-servers.json'))!).servers).toEqual([expect.objectContaining({name:'notes',enabled:false,env:{API_TOKEN:fake.mcp}})]);
  expect(await here.f.store.get('native-telegram-token')).toBe(fake.telegram);expect(JSON.parse((await here.f.store.get('native-telegram.json'))!)).toMatchObject({enabled:false,allowedUserIds:[]});
  // Changed here since: a second clone leaves it alone.
  const git=JSON.parse((await here.f.store.get('git-sources.json'))!);expect(Object.keys(git.sources).sort()).toEqual(['deploy','hub']);
  const before=await state(),again=await cli('clone lab --credentials --yes');
  expect(again.code).toBe(0);expect(again.out).not.toContain('저장함');expect(again.out).toContain('이미 있어 그대로');
  expect(await state()).toEqual(before);
 },120_000);
 it('clones a rotating login only when it is named, with a warning',async()=>{
  const {code,out}=await cli('clone lab --credentials model:'+ids.oauth+' git:web mcp:'+ids.mcpOauth+' --yes');
  expect(code).toBe(0);expect(out).toContain('한쪽 로그인이 풀릴 수 있습니다');
  expect(JSON.parse((await here.f.store.get('mcp-oauth.json'))!).servers[ids.mcpOauth].tokens.access_token).toBe(fake.mcpAccess);
  expect(JSON.parse((await here.f.store.get('git-sources-oauth.json'))!).grants.web.refreshToken).toBe(fake.gitRefresh);
 },60_000);
 it('clones a conversation that can be read and continued, and nothing that could start',async()=>{
  const {code,out,err}=await cli('clone lab --session '+s.main.slice(0,13)+' '+s.live+' --yes');
  expect(err).toBe('');expect(code).toBe(0);expect(out).toContain('gone.png');expect(out).toContain('되감아 숨긴 메시지 1개');expect(out).toContain('진행 중이던 작업 2개');
  const {sql}=here.f.db;
  expect((await sql`SELECT id,parent_session_id,channel,external_ref,connection_id,model,permission_mode,full_access_until,pinned_at,project_id FROM native_sessions WHERE id IN (${s.main},${s.child}) ORDER BY parent_session_id IS NOT NULL`).map(row=>({...row}))).toEqual([
   {id:s.main,parent_session_id:null,channel:'console',external_ref:null,connection_id:null,model:null,permission_mode:null,full_access_until:null,pinned_at:null,project_id:null},
   {id:s.child,parent_session_id:s.main,channel:'console',external_ref:null,connection_id:null,model:null,permission_mode:null,full_access_until:null,pinned_at:null,project_id:null}]);
  const runs=new Map((await sql`SELECT id,state,idempotency_key,total_tokens,finished_at FROM native_runs`).map(row=>[String(row.id),row]));
  expect(runs.has(r.hidden)).toBe(false);expect(runs.get(r.done)).toMatchObject({state:'succeeded',idempotency_key:null,total_tokens:0});
  for(const id of [r.live,r.liveQueued])expect(runs.get(id)).toMatchObject({state:'interrupted'});
  const events=(await sql`SELECT type,payload FROM native_events ORDER BY seq`).map(row=>({type:String(row.type),payload:typeof row.payload==='string'?JSON.parse(row.payload):row.payload}));
  expect(events.map(event=>event.type)).not.toEqual(expect.arrayContaining(['run.question']));
  for(const type of ['run.question','run.job','safety.taint_confirm','model.usage'])expect(events.some(event=>event.type===type),type).toBe(false);
  const queued=events.find(event=>event.type==='run.queued')!.payload;expect(Object.keys(queued).sort()).toEqual(['attachments','position']);
  for(const table of ['native_background_jobs','native_work_ledgers','native_goals','native_loops','native_channel_deliveries'])expect((await sql.unsafe<{n:number}[]>('SELECT count(*) AS n FROM '+table))[0]!.n,table).toBe(0);
  expect(await idleTodos(sql,'2099-01-01T00:00:00.000Z')).toEqual([]);
  expect((await sql`SELECT state,skip_reason,before_content FROM native_checkpoints`).map(row=>({...row}))).toEqual([{state:'skipped',skip_reason:'remote',before_content:null}]);
  expect(JSON.stringify(events)).not.toContain('⟦secret:');expect(JSON.stringify(events)).toContain('원격 비밀값 api-key 3');
  // The model's context names the attachment where it is now.
  const transcript=await readFile(join(here.f.config.home,'native-agent','sessions',s.main+'.json'),'utf8'),path=/(\/[^"]+\.png)/.exec(transcript)![1]!;
  expect(path.startsWith(here.f.config.home)).toBe(true);expect((await readFile(path)).equals(png)).toBe(true);expect(transcript).not.toContain('⟦secret:');
  expect(queued.attachments[0].id).toBe(/([0-9a-f-]{36})\.png/.exec(path)![1]);
  // Read through the ordinary route, and no run appears by itself or after the service's own recovery.
  const client=new ControlClient(here.port,(await here.f.store.get('cli-owner-token'))!),detail=await client.detail(s.main);
  expect(detail.runs.map(run=>run.finalText)).toEqual(expect.arrayContaining(['첫 답']));
  expect((await sql`SELECT count(*) AS n FROM native_runs WHERE state IN ('queued','running')`)[0]!.n).toBe(0);
  const count=runs.size;await new Promise(done=>setTimeout(done,500));expect((await sql`SELECT count(*) AS n FROM native_runs`)[0]!.n).toBe(count);
  const origin=await sql`SELECT origin_session_id,remote_name FROM native_remote_clones WHERE session_id=${s.main}`;expect(origin[0]).toMatchObject({origin_session_id:s.main,remote_name:'lab'});
 },90_000);
 it('does not copy a conversation twice by itself; --again makes a second one with new ids',async()=>{
  const before=await state(),twice=await cli('clone lab --session '+s.main+' --yes');
  expect(twice.code).toBe(0);expect(twice.out).toContain('이미 복제한 대화');expect(await state()).toEqual(before);
  const again=await cli('clone lab --session '+s.main+' --again --yes');expect(again.err).toBe('');expect(again.code).toBe(0);
  const {sql}=here.f.db,copies=await sql`SELECT session_id FROM native_remote_clones WHERE origin_session_id=${s.main} ORDER BY cloned_at,rowid`;
  expect(copies).toHaveLength(2);const copy=String(copies[1]!.session_id);expect(copy).not.toBe(s.main);
  const [child]=await sql`SELECT id FROM native_sessions WHERE parent_session_id=${copy}`;expect(child!.id).not.toBe(s.child);
  // The ids inside an event follow the copy.
  const [start]=await sql`SELECT json_extract(payload,'$.input.session') AS id FROM native_events WHERE session_id=${copy} AND type='tool.start'`;expect(start!.id).toBe(child!.id);
  await expect(sql`SELECT title FROM native_sessions WHERE id=${s.main}`).resolves.toMatchObject([{title:'지난 대화'}]);
 },90_000);
 it('refuses a different database, foreign items and an unknown kind, and writes nothing',async()=>{
  const before=await state(),client=new ControlClient(here.port,(await here.f.store.get('cli-owner-token'))!);
  await there.f.db.sql`INSERT INTO aos_migrations(name) VALUES('9999_future.sql')`;
  try{const {code,err}=await cli('clone lab --session '+s.main+' --again --yes');expect(code).toBe(1);expect(err).toContain('이 컴퓨터의 AgentOS를 업데이트');}
  finally{await there.f.db.sql`DELETE FROM aos_migrations WHERE name='9999_future.sql'`;}
  const known=await client.call('GET','/api/cli/remote/inventory',(await import('@agent-os/contracts/remote-clone')).RemoteInventory),bundle={protocol:1,install:'i-'+'f'.repeat(32),schema:known.schema,credentials:[] as unknown[],sessions:[] as unknown[]};
  const {z}=await import('zod');
  const send=(change:Partial<typeof bundle>)=>client.call('POST','/api/cli/remote/import',z.unknown(),{remote:'lab',again:false,bundle:{...bundle,...change}});
  await expect(send({credentials:[{kind:'file',id:'file:auth-secret',value:fake.api}]})).rejects.toThrow(/^(?!.*sk-fake).*아무것도 저장하지/);
  await expect(send({install:known.install})).rejects.toThrow('자기 자신');
  // A large body is not even read without the owner's token.
  const big=await fetch('http://127.0.0.1:'+here.port+'/api/cli/remote/import',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer wrong'},body:JSON.stringify('x'.repeat(2_000_000))});
  expect([401,403]).toContain(big.status);
  // A variable that would load code into the provider worker.
  const evil=await send({credentials:[{kind:'model',id:'model:'+randomUUID(),connection:{id:randomUUID(),providerId:'openai',label:'x',methodId:'api-key',createdAt:'2026-12-01T00:00:00.000Z',environment:{NODE_OPTIONS:'--require /tmp/x'},route:null,profiles:[],models:[],routeIdentity:null,privateOrigins:[],serviceAccount:null}}]}) as {items:{outcome:string}[]};
  expect(evil.items[0]!.outcome).toBe('failed');
  expect(await state()).toEqual(before);
 },60_000);
 it('gives a different item under a taken id or name a new one, and keeps the item that is here',async()=>{
  const {z}=await import('zod'),{RemoteInventory}=await import('@agent-os/contracts/remote-clone'),client=new ControlClient(here.port,(await here.f.store.get('cli-owner-token'))!);
  const schema=(await client.call('GET','/api/cli/remote/inventory',RemoteInventory)).schema,read=async(name:string)=>JSON.parse((await here.f.store.get(name))!),at='2026-12-01T00:00:00.000Z';
  const before={git:(await read('git-sources.json')).sources.hub,mcp:(await read('mcp-servers.json')).servers.find((item:{name:string})=>item.name==='notes'),model:await readFile(join(here.f.config.privateDir,'model-providers',ids.api,'connection.json'),'utf8')};
  const connection={id:ids.api,providerId:'anthropic',label:'다른 것',methodId:'api-key',createdAt:at,environment:{},route:null,profiles:[{profileId:'anthropic:x',credential:{type:'api_key',provider:'anthropic',key:'sk-other-fake'}}],models:[],routeIdentity:null,privateOrigins:[],serviceAccount:null};
  const {status:_status,lastUsedAt:_used,...entry}=before.git;
  const result=await client.call('POST','/api/cli/remote/import',z.object({items:z.array(z.object({id:z.string(),outcome:z.string(),localId:z.string().nullable()}).loose())}),{remote:'lab',again:false,bundle:{protocol:1,install:'i-'+'e'.repeat(32),schema,sessions:[],credentials:[
   {kind:'model',id:'model:'+ids.api,connection},
   {kind:'git',id:'git:hub',source:{entry:{...entry,kind:'gitea',host:'https://other.example.com'},token:'other-fake-token',grant:null,privateKey:null,knownHost:null}},
   {kind:'mcp',id:'mcp:'+ids.mcp,server:{...before.mcp,command:'/usr/bin/false',env:{}},oauth:null}]}});
  expect(result.items.map(item=>item.outcome)).toEqual(['created','created','created']);
  expect(result.items.every(item=>item.localId!==item.id)).toBe(true);
  expect((await read('git-sources.json')).sources.hub).toEqual(before.git);expect((await read('git-sources-secrets.json')).tokens.hub).toBe(fake.git);
  const servers=(await read('mcp-servers.json')).servers as {name:string}[];expect(servers.find(item=>item.name==='notes')).toEqual(before.mcp);expect(servers.find(item=>item.name==='notes-2')).toMatchObject({command:'/usr/bin/false',enabled:false});
  expect(await readFile(join(here.f.config.privateDir,'model-providers',ids.api,'connection.json'),'utf8')).toBe(before.model);
 },60_000);
 it('leaves no secret in arguments, logs, temporary files or the databases\' journals',async()=>{
  const args=await readFile(log,'utf8');
  expect(args).toContain('remote-serve');expect(args).not.toContain('cli-owner');
  expect(await readdir(tmp)).toEqual(expect.not.arrayContaining([expect.stringMatching(/clone|secret|bundle/)]));
  const audit=JSON.stringify([...await here.f.db.sql`SELECT type,payload FROM events`,...await there.f.db.sql`SELECT type,payload FROM events`]);
  const temporary=await new Promise<string>(done=>execFile('grep',['-rlE',Object.values(fake).slice(0,7).join('|'),tmp],(_error,stdout)=>done(stdout)));
  expect(temporary).toBe('');
  for(const value of Object.values(fake)){expect(args).not.toContain(value);expect(audit).not.toContain(value);}
  expect(audit).toContain('remote.clone_sent');expect(audit).toContain('remote.clone_received');
  const token=(await there.f.store.get('cli-owner-token'))!;expect(args+audit).not.toContain(token);
  expect(seal(new CloneReceiver({credentials:['git:hub'],sessions:[]}).request,Buffer.from(fake.git)).includes(Buffer.from(fake.git))).toBe(false);
 });
});

