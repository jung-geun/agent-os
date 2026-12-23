import {execFile} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readdir,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import Fastify,{type FastifyReply,type FastifyRequest} from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import type {HcRunner} from '../../apps/control/src/agent-terminals.ts';
import {CliAccountRegistry} from '../../apps/control/src/cli-accounts.ts';
import {CliAccountTaskPanes,cliAccountPaneInputRefusal,cliAccountPaneRoutes,registerCliAccountPaneRoutes} from '../../apps/control/src/cli-account-panes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import * as agentPrincipal from '../../apps/control/src/agent-principal.ts';

const run=promisify(execFile);
const headers={'x-test-owner':'yes','x-agent-os-csrf':'fixture'};
const base='/api/cli-account-panes';
// A stand-in for both vendor CLIs: prints the environment and the arguments it was started with. No network, no account.
const fakeCli='#!/bin/sh\n/usr/bin/env\nfor a in "$@"; do echo "ARG=$a"; done\n';
const codeOf=async(work:Promise<unknown>)=>work.then(()=>'ok',error=>error instanceof AppError?error.code:'threw');

describe('CLI account task panes',()=>{
 let dir:string,root:string,bin:string,store:PrivateStore,registry:CliAccountRegistry,panes:CliAccountTaskPanes,app:ReturnType<typeof Fastify>;
 let calls:string[][],hcAvailable:boolean;
 const hc:HcRunner=async args=>{calls.push(args);return {stdout:JSON.stringify({address:'t'+calls.length}),stderr:'',code:0};};
 beforeEach(async()=>{
  dir=await realpath(await mkdtemp(join(tmpdir(),'cli-account-panes-')));
  root=join(dir,'profiles');bin=join(dir,'bin');calls=[];hcAvailable=true;
  await mkdir(bin);
  for(const name of ['claude','codex']){await writeFile(join(bin,name),fakeCli);await chmod(join(bin,name),0o755);}
  store=new PrivateStore(join(dir,'private'));
  registry=new CliAccountRegistry(store);
  panes=new CliAccountTaskPanes({registry,store,profileRoot:root,hc:async()=>hcAvailable?hc:null,home:dir,binDirs:[bin],now:()=>new Date('2026-12-22T00:00:00.000Z')});
  await registry.add({id:'review',label:'Review',cli:'claude-code'});
  await registry.add({id:'second',label:'Second',cli:'claude-code'});
  await registry.add({id:'coding',label:'Coding',cli:'codex',storage:'file'});
  app=Fastify();
  app.setErrorHandler((err:unknown,_req:FastifyRequest,reply:FastifyReply)=>{if(err instanceof AppError)return reply.code(err.status).send({code:err.code});throw err;});
  const ownerPrincipal=async(h:Headers):Promise<Principal>=>{
   if(!h.has('x-test-owner'))throw new AppError('unauthorized','No session',401);
   return {kind:'owner',id:'fixture',permissions:[],prefixes:[],...(h.has('x-test-delegated')?{delegated:true as const}:{})};
  };
  registerCliAccountPaneRoutes(app,{panes,auth:{ownerPrincipal,requireOwnerMutation:async h=>{
   if(h.get('x-agent-os-csrf')!=='fixture')throw new AppError('forbidden','No CSRF',403);
   return ownerPrincipal(h);
  }}});
 });
 afterEach(async()=>{vi.restoreAllMocks();await app.close();await rm(dir,{recursive:true,force:true});});
 const ready=async(id:string,auth:string)=>{
  const prepared=await panes.prepare(id);
  if(prepared.cli==='codex')await writeFile(join(prepared.profileDir,'auth.json'),'fixture, never read',{mode:0o600});
  await panes.activate(id,{auth});
  return prepared;
 };

 it('starts each account with its own profile, a cleared environment and the fixed binary',async()=>{
  const first=await ready('review','subscription'),second=await ready('second','subscription'),third=await ready('coding','chatgpt');
  expect(first).toMatchObject({selector:'CLAUDE_CONFIG_DIR',profileDir:join(root,'claude-code','review'),program:'claude'});
  expect(third).toMatchObject({selector:'CODEX_HOME',profileDir:join(root,'codex','coding')});
  expect(new Set([first.profileDir,second.profileDir,third.profileDir]).size).toBe(3);
  // Variables a login shell could carry never reach the CLI: the fake prints what it really received.
  const seen:Record<string,string>={};
  for(const id of ['review','second','coding']){
   const {argv}=await panes.plan(id,'do the task');
   expect(argv.slice(0,2)).toEqual(['/usr/bin/env','-i']);
   const {stdout}=await run(argv[0]!,argv.slice(1),{env:{...process.env,ANTHROPIC_API_KEY:'fixture-not-a-key',OPENAI_API_KEY:'fixture-not-a-key',CLAUDE_CONFIG_DIR:'/tmp/other',CODEX_HOME:'/tmp/other'}});
   seen[id]=stdout;
   expect(stdout).not.toMatch(/API_KEY|\/tmp\/other/);
  }
  expect(seen.review).toContain('CLAUDE_CONFIG_DIR='+first.profileDir+'\n');
  expect(seen.second).toContain('CLAUDE_CONFIG_DIR='+second.profileDir+'\n');
  expect(seen.review).not.toMatch(/CODEX_HOME/);
  expect(seen.coding).toContain('CODEX_HOME='+third.profileDir+'\n');
  expect(seen.coding).not.toMatch(/CLAUDE_CONFIG_DIR/);
  expect(seen.coding).toContain('ARG=-c\nARG=cli_auth_credentials_store="file"\nARG=exec\nARG=--\nARG=do the task\n');
  expect(seen.review).toContain('ARG=-p\nARG=--\nARG=do the task\n');
  const work=join(dir,'work');await mkdir(work);
  const started=await panes.start('review',{prompt:'do the task',cwd:work,name:'review-task'});
  expect(started).toEqual({address:'t1',name:'review-task',account:'review',cli:'claude-code'});
  const args=calls[0]!,program=args.slice(args.indexOf('--')+1);
  // An ordinary labelled terminal made by the owner: the existing terminal.agents policy and "end only your own" apply as they are.
  expect(args.slice(0,args.indexOf('--'))).toEqual(['run','--bg','--json','--no-parent','--outlive-parent','--label','agentos=1','--label','agentos.kind=agent','--label','agentos.by=owner','--label','agentos.account=review','--name','review-task','--cwd',work]);
  expect(program.slice(-4)).toEqual([join(bin,'claude'),'-p','--','do the task']);
  // No shell and no rc file between hc and the CLI.
  expect(program.filter(part=>/^(?:-l|-c)$|(?:^|\/)(?:zsh|bash|sh)$/.test(part))).toEqual([]);
  expect(await panes.status()).toEqual(expect.arrayContaining([{id:'review',label:'Review',cli:'claude-code',active:true,attestedAt:'2026-12-22T00:00:00.000Z'}]));
 });

 it('does not start what is unregistered, not activated, deactivated or activated in another auth mode',async()=>{
  expect(await codeOf(panes.start('ghost',{prompt:'do the task'}))).toBe('not_found');
  expect(await codeOf(panes.start('../review',{prompt:'do the task'}))).toBe('invalid_input');
  await panes.prepare('review');
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_inactive');
  for(const auth of ['console','api-key','bedrock','vertex','chatgpt','',undefined])expect(await codeOf(panes.activate('review',{auth}))).toBe('cli_account_auth_unsupported');
  expect(await codeOf(panes.activate('review',{auth:'subscription',profileDir:'/tmp/x'}))).toBe('cli_account_auth_unsupported');
  const codex=await panes.prepare('coding');
  for(const auth of ['api-key','subscription','keyring'])expect(await codeOf(panes.activate('coding',{auth}))).toBe('cli_account_auth_unsupported');
  // Codex without its login file would open the login flow inside the pane.
  expect(await codeOf(panes.activate('coding',{auth:'chatgpt'}))).toBe('cli_account_reauth_required');
  await writeFile(join(codex.profileDir,'auth.json'),'fixture',{mode:0o600});
  await panes.activate('coding',{auth:'chatgpt'});
  await rm(join(codex.profileDir,'auth.json'));
  expect(await codeOf(panes.start('coding',{prompt:'do the task'}))).toBe('cli_account_reauth_required');
  await symlink(join(dir,'bin','codex'),join(codex.profileDir,'auth.json'));
  expect(await codeOf(panes.start('coding',{prompt:'do the task'}))).toBe('cli_account_reauth_required');
  await panes.activate('review',{auth:'subscription'});
  await panes.deactivate('review');
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_inactive');
  expect(await codeOf(panes.deactivate('review'))).toBe('not_found');
  // Same ID registered again as the other CLI: the old activation does not carry over.
  await panes.prepare('second');
  await panes.activate('second',{auth:'subscription'});
  await registry.remove('second');
  await registry.add({id:'second',label:'Second',cli:'codex',storage:'file'});
  expect(await codeOf(panes.start('second',{prompt:'do the task'}))).toBe('cli_account_inactive');
  expect(calls).toEqual([]);
 });

 it('refuses linked, replaced, shared or foreign profile folders and options that name paths',async()=>{
  const prepared=await ready('review','subscription');
  // Replaced after activation: another folder under the same name is not the account that was attested.
  await rename(prepared.profileDir,prepared.profileDir+'-old');
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_profile_missing');
  await mkdir(prepared.profileDir,{mode:0o700});
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_inactive');
  await rm(prepared.profileDir,{recursive:true});
  await symlink(prepared.profileDir+'-old',prepared.profileDir);
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_profile_unsafe');
  expect(await codeOf(panes.activate('review',{auth:'subscription'}))).toBe('cli_account_profile_unsafe');
  expect(await codeOf(panes.prepare('review'))).toBe('cli_account_profile_unsafe');
  await rm(prepared.profileDir);
  await rename(prepared.profileDir+'-old',prepared.profileDir);
  await chmod(prepared.profileDir,0o755);
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_profile_unsafe');
  await chmod(prepared.profileDir,0o700);
  expect(await codeOf(panes.start('review',{prompt:'do the task',cwd:prepared.profileDir}))).toBe('forbidden');
  expect(await codeOf(panes.start('review',{prompt:'do the task',cwd:root}))).toBe('forbidden');
  expect(await codeOf(panes.start('review',{prompt:'do the task',cwd:'relative'}))).toBe('invalid_input');
  expect(await codeOf(panes.start('review',{prompt:'do the task',cwd:join(dir,'missing')}))).toBe('invalid_input');
  for(const extra of [{command:'claude /login'},{env:{CLAUDE_CONFIG_DIR:'/tmp/x'}},{profileDir:'/tmp/x'},{program:'/bin/sh'},{name:'Bad Name'},{args:['--dangerously-skip-permissions']}])expect(await codeOf(panes.start('review',{prompt:'do the task',...extra}))).toBe('invalid_input');
  expect(calls).toEqual([]);
  // A missing binary or hc is an error, not a fallback to PATH or to a shell.
  await rm(join(bin,'claude'));
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('service_unavailable');
  await writeFile(join(bin,'claude'),fakeCli,{mode:0o755});
  hcAvailable=false;
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('service_unavailable');
  hcAvailable=true;
  expect((await panes.start('review',{prompt:'do the task'})).address).toBe('t1');
 });

 it('runs headless on one instruction: none, an empty one or a login command starts nothing',async()=>{
  await ready('review','subscription');
  for(const input of [undefined,{},{prompt:'  '},{prompt:'/login'},{prompt:'claude auth login'},{prompt:'x'.repeat(6001)}])expect(await codeOf(panes.start('review',input))).toBe('invalid_input');
  expect(calls).toEqual([]);
  for(const [method,path] of cliAccountPaneRoutes)expect(agentRoutePolicy(method,path)).toBe('deny');
 });

 it('fails closed on an unreadable activation file without replacing it',async()=>{
  await ready('review','subscription');
  const raw=JSON.stringify({version:1,activations:[{id:'review',cli:'claude-code',auth:'console',dev:1,ino:1,attestedAt:'2026-12-22T00:00:00.000Z'}]});
  await store.setAtomic('cli-account-activations.json',raw);
  expect(await codeOf(panes.start('review',{prompt:'do the task'}))).toBe('cli_account_activations_unavailable');
  expect(await codeOf(panes.activate('review',{auth:'subscription'}))).toBe('cli_account_activations_unavailable');
  expect(await codeOf(panes.status())).toBe('cli_account_activations_unavailable');
  expect(await store.get('cli-account-activations.json')).toBe(raw);
  expect(calls).toEqual([]);
 });

 it('keeps every route owner-only: no session, delegated owner, missing CSRF and agents are refused',async()=>{
  await ready('review','subscription');
  const targets=cliAccountPaneRoutes.map(([method,path])=>({method,url:path.replace(':id','review')}));
  expect(targets).toHaveLength(7);
  for(const {method,url} of targets){
   const payload=url.endsWith('/activate')?{auth:'subscription'}:method==='POST'?{}:undefined;
   // The fixture checks CSRF before the session on a mutation, as the real one does.
   expect((await app.inject({method,url,payload})).statusCode).toBe(method==='GET'?401:403);
   expect((await app.inject({method,url,headers:{'x-agent-os-csrf':'fixture'},payload})).statusCode).toBe(401);
   expect((await app.inject({method,url,headers:{...headers,'x-test-delegated':'yes'},payload})).statusCode).toBe(403);
   if(method!=='GET')expect((await app.inject({method,url,headers:{'x-test-owner':'yes'},payload})).statusCode).toBe(403);
   const spy=vi.spyOn(agentPrincipal,'currentAgentAuthority').mockReturnValue({actor:{kind:'subagent',id:'fixture'},purpose:'tools',tokenHash:'fixture',expiresAt:'2099-01-01'});
   expect((await app.inject({method,url,headers,payload})).statusCode).toBe(403);
   spy.mockRestore();
  }
  expect(calls).toEqual([]);
  const list=await app.inject({url:base,headers});
  expect(list.headers['cache-control']).toBe('no-store');
  expect(list.json().accounts.find((item:{id:string})=>item.id==='review')).toMatchObject({active:true});
  // Nothing in a listing tells where a profile is.
  expect(list.body).not.toContain(root);
  const started=await app.inject({method:'POST',url:base+'/review/start',headers,payload:{prompt:'do the task'}});
  expect(started.statusCode).toBe(201);
  expect(started.json()).toEqual({address:'t1',name:null,account:'review',cli:'claude-code'});
  expect(started.body).not.toContain(root);
  expect((await app.inject({method:'POST',url:base+'/review/start',headers,payload:{prompt:'do the task',command:'claude /login'}})).statusCode).toBe(422);
  expect((await app.inject({method:'DELETE',url:base+'/review/activation',headers})).json()).toEqual({id:'review',active:false});
  expect((await app.inject({method:'POST',url:base+'/review/start',headers,payload:{prompt:'do the task'}})).statusCode).toBe(409);
  // Only the folders prepare made exist; the fixture never logged in anywhere.
  expect(await readdir(join(root,'claude-code','review'))).toEqual([]);
 });

 it('checks what is missing without running a CLI or telling where a profile is',async()=>{
  const trace=join(dir,'ran');
  for(const name of ['claude','codex'])await writeFile(join(bin,name),'#!/bin/sh\necho ran >> '+trace+'\n',{mode:0o755});
  const row=async(id:string)=>{const {accounts}=await panes.check();const {profile,login,active,lastUsedAt}=accounts.find(item=>item.id===id)!;return {profile,login,active,lastUsedAt};};
  expect(await row('review')).toEqual({profile:'missing',login:'unknown',active:false,lastUsedAt:null});
  expect(await row('coding')).toMatchObject({profile:'missing',login:'missing'});
  const claude=await panes.prepare('review'),codex=await panes.prepare('coding');
  // Text for the owner's own terminal: quoted for a shell, the plan login for Claude, file storage for Codex.
  expect(claude.loginCommand).toBe('CLAUDE_CONFIG_DIR='+claude.profileDir+' claude auth login --claudeai');
  expect(codex.loginCommand.startsWith('CODEX_HOME='+codex.profileDir+" codex -c '")).toBe(true);
  expect(codex.loginCommand.endsWith('="file"\' login')).toBe(true);
  const spaced=new CliAccountTaskPanes({registry,store,profileRoot:join(dir,"it's a root"),hc:async()=>hc,home:dir,binDirs:[bin]});
  const quoted=await spaced.prepare('review'),shown=await run('/bin/sh',['-c','claude(){ printf %s "$CLAUDE_CONFIG_DIR"; }; '+quoted.loginCommand]);
  expect(shown.stdout).toBe(quoted.profileDir);
  await panes.activate('review',{auth:claude.auth});
  await writeFile(join(codex.profileDir,'auth.json'),'fixture sentinel, never read',{mode:0o600});
  await panes.activate('coding',{auth:codex.auth});
  expect(await row('review')).toMatchObject({profile:'ready',login:'unknown',active:true});
  expect(await row('coding')).toMatchObject({profile:'ready',login:'present',active:true});
  await chmod(join(codex.profileDir,'auth.json'),0o644);
  expect(await row('coding')).toMatchObject({login:'missing'});
  await rename(claude.profileDir,claude.profileDir+'-old');await mkdir(claude.profileDir,{mode:0o700});
  expect(await row('review')).toMatchObject({profile:'changed',active:true});
  await chmod(claude.profileDir,0o755);
  expect(await row('review')).toMatchObject({profile:'unsafe',active:true});
  // A dangling link is told apart from a CLI that is not there, and a working one further on wins over it.
  await rm(join(bin,'codex'));await symlink(join(dir,'gone'),join(bin,'codex'));await rm(join(bin,'claude'));hcAvailable=false;
  const checked=await panes.check();
  expect(checked).toMatchObject({hc:false,clis:[{cli:'claude-code',state:'missing',at:null},{cli:'codex',state:'broken',at:'~/bin/codex'}]});
  const other=join(dir,'other');await mkdir(other);await writeFile(join(other,'codex'),fakeCli,{mode:0o755});
  expect((await new CliAccountTaskPanes({registry,store,profileRoot:root,hc:async()=>hc,home:dir,binDirs:[bin,other]}).check()).clis[1]).toEqual({cli:'codex',state:'ok',at:null});
  await chmod(join(codex.profileDir,'auth.json'),0o600);
  await expect(panes.start('coding',{prompt:'do the task'})).rejects.toThrow('~/bin/codex');
  const answer=await app.inject({url:base+'/check',headers});
  expect(answer.statusCode).toBe(200);expect(answer.headers['cache-control']).toBe('no-store');
  expect(answer.body).not.toContain(root);expect(answer.body).not.toContain('sentinel');
  expect(await readdir(dir)).not.toContain('ran');expect(calls).toEqual([]);
 });

 it('lists only the panes of CLI accounts, with their end, and never a command line',async()=>{
  const claude=await panes.prepare('review');await panes.activate('review',{auth:claude.auth});
  await panes.start('review',{prompt:'secret-looking prompt'});
  expect((await panes.check()).accounts.find(item=>item.id==='review')!.lastUsedAt).toBe('2026-12-22T00:00:00.000Z');
  // A broken last-use file is no record, not an error, and does not stop a start.
  await store.setAtomic('cli-account-last-use.json','{');
  expect((await panes.check()).accounts.every(item=>item.lastUsedAt===null)).toBe(true);
  const labels={agentos:'1','agentos.by':'owner','agentos.account':'review'},raw:Record<string,Record<string,unknown>>={
   t1:{state:'live',labels,created_ms:1_000,argv:['/usr/bin/env','-i','secret-looking prompt']},t2:{state:'finished',labels,created_ms:2_000,finished_ms:5_000,exit_code:0,title:'secret-looking prompt'},
   t3:{state:'finished',labels,created_ms:3_000,finished_ms:4_000,exit_code:1},t4:{state:'finished',labels,created_ms:4_000,finished_ms:4_500,exit_code:null,reason:'killed',signal:1},
   t5:{state:'live',labels:{agentos:'1','agentos.by':'owner'},created_ms:5_000}};
  const asked:string[][]=[];let broken=false;
  const listing=new CliAccountTaskPanes({registry,store,profileRoot:root,home:dir,binDirs:[bin],hc:async()=>async args=>{asked.push(args);
   if(broken)return {stdout:'',stderr:'secret-looking prompt',code:1};
   return args[0]==='ls'?{stdout:JSON.stringify({terminals:[...Object.keys(raw),'t6'].map(address=>({address}))}),stderr:'',code:0}:raw[args[1]!]?{stdout:JSON.stringify({address:args[1],...raw[args[1]!]}),stderr:'',code:0}:{stdout:'',stderr:'gone',code:1};}});
  const result=await listing.tasks();
  expect(asked[0]).toEqual(['ls','--json','--all','--label','agentos=1','--label','agentos.by=owner']);
  expect(result.unread).toBe(1);
  expect(result.tasks.map(item=>[item.address,item.state,item.exitCode])).toEqual([['t4','stopped',null],['t3','failed',1],['t2','done',0],['t1','running',null]]);
  expect(result.tasks[2]).toEqual({address:'t2',name:null,account:'review',state:'done',exitCode:0,startedAt:'1970-01-01T00:00:02.000Z',endedAt:'1970-01-01T00:00:05.000Z'});
  expect(JSON.stringify(result)).not.toContain('secret-looking');
  // One failed read is an error, never "nothing runs".
  broken=true;await expect(listing.tasks()).rejects.toMatchObject({status:503,message:expect.not.stringContaining('secret-looking')});
  hcAvailable=false;expect(await panes.tasks()).toEqual({tasks:[],unread:0});
 });

 it('names the login and logout inputs an account pane must not be given',()=>{
  for(const text of ['/login','  /logout','do this\n/login','claude /login','codex login','claude setup-token','claude auth login','CODEX LOGOUT'])expect(cliAccountPaneInputRefusal(text)).toBeTruthy();
  for(const text of ['fix the login page','read src/login.ts','why does /api/login fail?','codex exec "run tests"'])expect(cliAccountPaneInputRefusal(text)).toBeNull();
 });
});
