import {chmod,mkdir,mkdtemp,readdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyReply,type FastifyRequest} from 'fastify';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import type {HcRunner} from '../../apps/control/src/agent-terminals.ts';
import {CliAccountRegistry,registerCliAccountRoutes} from '../../apps/control/src/cli-accounts.ts';
import {CliAccountTaskPanes,registerCliAccountPaneRoutes} from '../../apps/control/src/cli-account-panes.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {cliAccountState,elapsedText,type CliAccountRow} from '../../apps/web/src/cli-accounts.tsx';
import {answer} from './ui-window-audit-fixtures.ts';

/*
 * 설정 › CLI 계정 (apps/web/src/cli-accounts.tsx) in a real browser against the real routes, with fake CLIs that write a file when they
 * run and a fake hc. Nothing signs in, no model is called, and the fakes must never have been started by the screen.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const sentinel='fixture-login-file-content';

describe('CLI 계정 states',()=>{
 const row=(over:Partial<CliAccountRow>={}):CliAccountRow=>({id:'a',label:'A',cli:'codex',active:true,attestedAt:null,lastUsedAt:null,profile:'ready',login:'present',...over});
 it('shows the first thing in the way and lets only a complete account start',()=>{
  const ok={cli:'codex',state:'ok',at:null} as const,label=(over:Partial<CliAccountRow>,cli:Parameters<typeof cliAccountState>[1]=ok)=>{const state=cliAccountState(row(over),cli);return state.label+(state.usable?'+':'');};
  expect(label({})).toBe('사용 중+');
  expect(label({active:false})).toBe('준비됨');
  expect(label({active:false,profile:'missing',login:'missing'})).toBe('등록됨');
  expect(label({profile:'missing',login:'missing'})).toBe('폴더 없음');
  expect(label({login:'missing'})).toBe('로그인 필요');
  expect(label({profile:'changed'})).toBe('폴더 바뀜');
  expect(label({profile:'unsafe'})).toBe('폴더 확인 필요');
  expect(label({},{cli:'codex',state:'missing',at:null})).toBe('CLI 없음');
  expect(label({},{cli:'codex',state:'broken',at:'~/.local/bin/codex'})).toBe('CLI 손상');
  expect([elapsedText(-5),elapsedText(12_400),elapsedText(185_000),elapsedText(3_720_000)]).toEqual(['0초','12초','3분 5초','1시간 2분']);
 });
});

let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.resolve(null));
describe.skipIf(chrome===null)('CLI 계정 in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function setup(width=1200){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'cli-accounts-browser-'))),bin=join(dir,'bin'),work=join(dir,'work');
  await mkdir(bin);await mkdir(work);
  // A CLI that leaves a trace: any run started from the screen would show.
  for(const name of ['claude','codex']){await writeFile(join(bin,name),`#!/bin/sh\necho ran >> '${join(dir,'cli-ran')}'\n`);await chmod(join(bin,name),0o755);}
  const store=new PrivateStore(join(dir,'private')),registry=new CliAccountRegistry(store);
  const terminals:{address:string;state:string;exit_code:number|null;created_ms:number;finished_ms:number|null;labels:Record<string,string>;argv:string[]}[]=[],hcCalls:string[][]=[],hcState={installed:true};
  const hc:HcRunner=async args=>{
   hcCalls.push(args);const ok=(value:unknown)=>({stdout:JSON.stringify(value),stderr:'',code:0});
   if(args[0]==='ls')return ok({terminals:terminals.map(({address,state})=>({address,state}))});
   if(args[0]==='get')return ok(terminals.find(item=>item.address===args[1]));
   const split=args.indexOf('--'),labels=Object.fromEntries(args.slice(0,split).flatMap((value,index)=>value==='--label'?[args[index+1]!.split('=') as [string,string]]:[]));
   terminals.push({address:'t'+(terminals.length+1),state:'live',exit_code:null,created_ms:Date.now()-65_000,finished_ms:null,labels,argv:args.slice(split+1)});
   return ok({address:'t'+terminals.length});
  };
  const panes=new CliAccountTaskPanes({registry,store,profileRoot:join(dir,'profiles'),hc:async()=>hcState.installed?hc:null,home:dir,binDirs:[bin]});
  const app=Fastify();
  app.setErrorHandler((error:unknown,_request:FastifyRequest,reply:FastifyReply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});throw error;});
  const owner=async():Promise<Principal>=>({kind:'owner',id:'fixture',permissions:[],prefixes:[]});
  const auth={ownerPrincipal:owner,requireOwnerMutation:owner};
  registerCliAccountRoutes(app,{registry,auth});registerCliAccountPaneRoutes(app,{panes,auth});
  const context=await browser.newContext({viewport:{width:1680,height:1000},locale:'ko-KR',permissions:['clipboard-read','clipboard-write']});
  const page=await context.newPage(),errors:string[]=[],bodies:string[]=[],terminalCalls:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname.startsWith('/api/cli-account')){
    const reply=await app.inject({method:method as 'GET',url:url.pathname,...request.postData()?{headers:{'content-type':'application/json'},payload:request.postData()!}:{}});
    bodies.push(reply.body);return route.fulfill({status:reply.statusCode,contentType:'application/json',body:reply.body});
   }
   const terminal=url.pathname.match(/^\/api\/agent-terminals\/(t\d+)\/(kill|ghostty)$/);
   if(terminal&&method==='POST'){
    terminalCalls.push(terminal[2]+' '+terminal[1]);
    if(terminal[2]==='kill')Object.assign(terminals.find(item=>item.address===terminal[1])!,{state:'finished',finished_ms:Date.now()});
    return json({ok:true});
   }
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return reply?json(reply.body,reply.status??200):json({error:{code:'fake',message:'no fixture'}},method==='GET'?404:409);
  });
  const load=async()=>{await page.goto(`${base}/audit.html?path=${encodeURIComponent('/agent-settings/cli-accounts')}&width=${width}&height=900`);await page.getByRole('heading',{name:'작업 패널'}).waitFor({timeout:20_000});await page.locator('.clia-accounts,.clia .mac-empty').first().waitFor();};
  const row=(id:string)=>page.locator(`tr[data-account="${id}"]`),state=(id:string)=>row(id).locator('.clia-state').textContent();
  const activate=async(id:string)=>{const prepared=await panes.prepare(id);if(prepared.cli==='codex')await writeFile(join(prepared.profileDir,'auth.json'),sentinel,{mode:0o600});await panes.activate(id,{auth:prepared.auth});return prepared;};
  return {dir,bin,work,page,errors,bodies,terminalCalls,terminals,hcCalls,hcState,registry,panes,load,row,state,activate,
   close:async()=>{await context.close();await app.close();await rm(dir,{recursive:true,force:true});}};
 }
 const focused=(page:Page)=>page.evaluate(()=>document.activeElement?.getAttribute('aria-label')??document.activeElement?.textContent??'');

 it('registers an account and guides the login without running or reading anything',async()=>{
  const {page,errors,bodies,dir,registry,panes,hcCalls,load,row,state,close}=await setup();
  try{
   await load();await page.getByRole('button',{name:'계정 추가'}).click();
   const add=page.getByRole('dialog',{name:'CLI 계정 추가'});await expect.poll(()=>add.getByLabel('별칭').evaluate(node=>node===document.activeElement)).toBe(true);
   await page.keyboard.type('회사 계정');expect(await add.getByLabel('ID',{exact:true}).inputValue()).toBe('claude-1');await page.keyboard.press('Enter');
   // Straight on to the login guide of the new account.
   const guide=page.getByRole('dialog',{name:/로그인 안내/});await guide.waitFor();
   expect(await registry.list()).toEqual([{id:'claude-1',label:'회사 계정',cli:'claude-code'}]);
   const enable=guide.getByRole('button',{name:'사용 켜기'}),done=guide.getByRole('checkbox');expect(await enable.isDisabled()).toBe(true);expect(await done.isDisabled()).toBe(true);
   await guide.getByRole('button',{name:'폴더 준비'}).click();
   const command=await guide.getByLabel('로그인 명령').inputValue();expect(command).toBe(`CLAUDE_CONFIG_DIR=${join(dir,'profiles','claude-code','claude-1')} claude auth login --claudeai`);
   await guide.getByRole('button',{name:'명령 복사'}).click();await guide.getByText('복사했습니다.').waitFor();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(command);
   expect(await guide.textContent()).toMatch(/AgentOS는 이 명령을 실행하지 않습니다/);expect(await enable.isDisabled()).toBe(true);
   await expect.poll(()=>state('claude-1')).toBe('준비됨');
   await done.check();await enable.click();await guide.waitFor({state:'detached'});await expect.poll(()=>state('claude-1')).toBe('사용 중');
   expect((await panes.status())[0]!.active).toBe(true);
   // Off is immediate; on asks for the login again.
   const toggle=row('claude-1').getByRole('switch',{name:'회사 계정'});await toggle.click();await expect.poll(()=>state('claude-1')).toBe('준비됨');
   await toggle.click();await guide.waitFor();expect(await toggle.isChecked()).toBe(false);await page.keyboard.press('Escape');await guide.waitFor({state:'detached'});
   await expect.poll(()=>toggle.evaluate(node=>node===document.activeElement)).toBe(true);
   // Neither CLI ran, no terminal was made, and the profile is as empty as it was made.
   expect(await readdir(dir)).not.toContain('cli-ran');expect(hcCalls.filter(args=>args[0]==='run')).toEqual([]);expect(await readdir(join(dir,'profiles','claude-code','claude-1'))).toEqual([]);
   expect(bodies.join('\n')).not.toMatch(/https?:\/\/|token/i);expect(errors).toEqual([]);
  }finally{await close();}
 },90_000);

 it('starts one instruction on the chosen account, lists it, opens it and stops it after a question',async()=>{
  const {page,errors,bodies,registry,activate,work,terminals,terminalCalls,hcCalls,load,row,close}=await setup();
  try{
   await registry.add({id:'claude-1',label:'회사 계정',cli:'claude-code'});await registry.add({id:'codex-1',label:'개인 Codex',cli:'codex',storage:'file'});await activate('claude-1');await activate('codex-1');
   await load();await page.getByRole('button',{name:'개인 Codex 작업 시작'}).click();
   const dialog=page.getByRole('dialog',{name:/작업 시작/});expect(await dialog.textContent()).toMatch(/비밀번호·토큰·키를 적지 마세요/);
   await dialog.getByLabel('작업 지시').fill('codex login');await dialog.getByLabel('작업 폴더').fill(work);
   const go=dialog.getByRole('button',{name:'작업 시작'});await go.click();expect(await dialog.getByRole('alert').textContent()).toMatch(/소유자가 자신의 터미널에서.*다른 계정이나 유료 API로 대신 실행하지 않았습니다/);
   await dialog.getByLabel('작업 지시').fill('fixture prompt text');await dialog.getByLabel('작업 폴더').fill(join(work,'missing'));await go.click();await dialog.getByText(/작업 폴더가 없습니다/).waitFor();
   expect(hcCalls.filter(args=>args[0]==='run')).toEqual([]);
   // Escape with a written instruction asks first.
   await page.keyboard.press('Escape');await dialog.getByRole('button',{name:'계속 입력'}).click();
   await dialog.getByLabel('작업 폴더').fill(work);await go.click();await dialog.waitFor({state:'detached'});
   const task=page.locator('tr[data-task="t1"]');await task.waitFor();
   expect(terminals[0]!.labels['agentos.account']).toBe('codex-1');expect(terminals[0]!.argv.at(-1)).toBe('fixture prompt text');
   expect(await task.textContent()).toMatch(/개인 Codex.*실행 중.*1분 \d+초/);await expect.poll(()=>row('codex-1').textContent()).not.toContain('기록 없음');
   await task.getByRole('button',{name:'t1 터미널 열기'}).click();await page.getByText(/이 Mac에 열었습니다/).waitFor();expect(terminalCalls).toEqual(['ghostty t1']);
   const stop=task.getByRole('button',{name:'t1 중지'}),ask=page.getByRole('dialog',{name:'t1 작업 중지'});
   await stop.click();await expect.poll(()=>focused(page)).toBe('취소');await page.keyboard.press('Enter');await ask.waitFor({state:'detached'});expect(terminalCalls).toEqual(['ghostty t1']);await expect.poll(()=>focused(page)).toBe('t1 중지');
   await stop.click();await ask.getByRole('button',{name:'작업 중지'}).click();await expect.poll(()=>task.locator('.clia-state').textContent()).toBe('중지됨');expect(terminalCalls).toEqual(['ghostty t1','kill t1']);
   await expect.poll(()=>focused(page)).toBe('t1 결과 명령 복사');
   // The answers never carry the instruction, the login file or a command line.
   expect(bodies.join('\n')).not.toMatch(new RegExp(sentinel+'|fixture prompt text|auth\\.json|/usr/bin/env'));expect(errors).toEqual([]);
  }finally{await close();}
 },90_000);

 it('says what is wrong: a dangling link, no hc, a missing login, an open folder, a failed run; and removes metadata only',async()=>{
  const {page,errors,registry,activate,bin,dir,terminals,hcState,load,row,state,close}=await setup(420);
  try{
   await registry.add({id:'claude-1',label:'회사 계정',cli:'claude-code'});await registry.add({id:'codex-1',label:'개인 Codex',cli:'codex',storage:'file'});
   const claude=await activate('claude-1'),codex=await activate('codex-1');
   terminals.push({address:'t1',state:'finished',exit_code:1,created_ms:1_000_000,finished_ms:1_003_000,labels:{agentos:'1','agentos.by':'owner','agentos.account':'claude-1'},argv:['claude']});
   await rm(join(codex.profileDir,'auth.json'));await chmod(claude.profileDir,0o755);await load();
   expect(await state('codex-1')).toBe('로그인 필요');expect(await state('claude-1')).toBe('폴더 확인 필요');
   for(const name of ['회사 계정','개인 Codex'])expect(await page.getByRole('button',{name:name+' 작업 시작'}).isDisabled()).toBe(true);
   expect(await page.locator('tr[data-task="t1"]').textContent()).toMatch(/실패종료 코드 1.*만료/);
   await page.getByRole('button',{name:'회사 계정 로그인 안내'}).click();const guide=page.getByRole('dialog',{name:/로그인 안내/});await guide.getByRole('button',{name:'폴더 준비'}).click();
   expect(await guide.getByRole('alert').textContent()).toContain('확인할 위치: '+claude.profileDir);await page.keyboard.press('Escape');await guide.waitFor({state:'detached'});
   await rm(join(bin,'codex'));await symlink(join(dir,'gone'),join(bin,'codex'));await rm(join(bin,'claude'));hcState.installed=false;await load();
   expect(await state('codex-1')).toBe('CLI 손상');expect(await row('codex-1').textContent()).toContain('~/bin/codex 링크나 파일이 깨져 있습니다');expect(await state('claude-1')).toBe('CLI 없음');
   expect(await page.getByRole('alert').first().textContent()).toMatch(/herdr-core\(hc\)가 설치되어 있지 않아/);
   await page.getByRole('button',{name:'회사 계정 삭제'}).click();const ask=page.getByRole('dialog',{name:'"회사 계정" 삭제'});expect(await ask.textContent()).toMatch(/등록 정보만 지웁니다.*프로필 폴더와 로그인.*그대로 남습니다/);
   await ask.getByRole('button',{name:'목록에서 삭제'}).click();await row('claude-1').waitFor({state:'detached'});
   expect((await registry.list()).map(item=>item.id)).toEqual(['codex-1']);expect(await readdir(join(dir,'profiles','claude-code'))).toEqual(['claude-1']);
   await expect.poll(()=>focused(page)).toBe('계정');
   expect(await page.evaluate(()=>{const node=document.querySelector('.desktop-window-content')!;return node.scrollWidth<=node.clientWidth;})).toBe(true);expect(errors).toEqual([]);
  }finally{await close();}
 },90_000);
});
