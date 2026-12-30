import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {projectDiscordView,projectList} from './projects-ui-fixtures.ts';
import {answer} from './ui-window-audit-fixtures.ts';

/* The owner chooses a project's main Discord channel in the 프로젝트 app (project-discord.tsx): the real page over canned answers. */
const root=fileURLToPath(new URL('../..',import.meta.url)),shots=process.env.TARSUS_PROJECT_SHOTS??join(root,'.agentos','shots');
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);

describe.skipIf(!chrome)('tarsus: choosing the main Discord channel in Chrome',()=>{
 let server:ViteDevServer,base:string;
 beforeAll(async()=>{
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-project-discord-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');mkdirSync(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{await chrome?.close();await server?.close();});

 for(const [name,width,scheme] of [['desktop',1280,'light'],['phone',390,'dark']] as const)it('says what is connected, what choosing does, and connects one channel · '+name,async()=>{
  const page=await chrome!.newPage({viewport:{width,height:900},colorScheme:scheme,locale:'ko-KR',reducedMotion:'reduce'}),sent:unknown[]=[],errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(theme=>localStorage.setItem('agent-os.color-scheme.v1',theme),scheme);
  const project=projectList.items[0]!;let discord:unknown=project.discord;
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),{pathname,searchParams}=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream')){return route.fulfill({contentType:'text/event-stream',body:'retry: 600000\n\n'});}
   if(pathname==='/api/projects'){return route.fulfill({json:{...projectList,items:[{...project,discord},{...projectList.items[1]!,discord:null}]}});}
   if(pathname==='/api/projects/'+project.id+'/discord'){
    if(method==='POST'){sent.push(request.postDataJSON());discord={guildId:'3131313131313131313',categoryId:null,legacyChannelId:null,forumId:null,forumProblem:null,mainChannel:{id:'1449000000000000011',name:'결제-모듈'}};return route.fulfill({json:{project:{},message:'본 대화로 연결했습니다.'}});}
    return route.fulfill({json:{...projectDiscordView,discord}});
   }
   const result=answer(method,pathname,searchParams);
   return result?route.fulfill({status:result.status??200,json:result.body}):route.fulfill({status:404,json:{}});
  });
  await page.goto(base+'/audit.html?path=%2Fprojects&width='+width+'&height=820'+(width<480?'&mobile=1':''));
  const card=page.getByRole('listitem').filter({hasText:project.name}).first();
  await card.getByText(/본 대화 채널 없음 · 이전 카테고리 연결/).waitFor();
  await page.getByText('연결 안 됨 · 본 대화를 메신저에서 볼 수 없습니다').waitFor();
  await card.getByText('Discord 본 대화 채널 고르기').click();
  await card.getByText(/카테고리 연결이 끝나고 다른 채널은 각자의 대화로/).waitFor();
  const select=card.getByLabel('본 대화 채널');await select.waitFor();
  expect(await select.locator('option').evaluateAll(items=>items.map(item=>[(item as HTMLOptionElement).disabled,item.textContent]))).toEqual([
   [false,'채널 선택'],[false,'#결제-모듈-개편-장기-프로젝트-논의'],[true,'#일반 — Discord 설정에서 허용 필요'],[true,'#docs — 프로젝트 "문서 사이트"에서 사용 중']]);
  expect(await card.getByRole('button',{name:'본 대화로 연결'}).isDisabled()).toBe(true);
  await select.selectOption('1449000000000000011');
  await card.locator('.projects-discord').screenshot({path:join(shots,'tarsus-project-discord-'+name+'.png')});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);
  await card.getByRole('button',{name:'본 대화로 연결'}).click();
  await card.getByText('본 대화 채널 #결제-모듈').waitFor();
  expect(sent).toEqual([{channel:'1449000000000000011'}]);expect(errors).toEqual([]);
  await page.close();
 },90_000);
});
