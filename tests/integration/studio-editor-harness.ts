import {mkdtemp,rm} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,afterEach,beforeAll,expect} from 'vitest';
import {ZodError} from 'zod';
import {AppError} from '@agent-os/contracts';
import {registerStudioRoutes} from '../../apps/control/src/studio-routes.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {studioContents} from './studio-ui-fixtures.ts';

/* The artifact windows with the real /api/studio routes, for studio-editor-browser.test.ts and studio-files-browser.test.ts. */
export const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.reject(new Error('no Chrome'))).then(browser=>browser,()=>null);
const root=fileURLToPath(new URL('../..',import.meta.url)),csrf='csrf-of-this-test';
export const agent={author:'agent' as const};
export type Kind='document'|'slides'|'spreadsheet'|'data'|'whiteboard';

/** Call inside a describe: starts and stops everything, and fails a test in which the page threw or asked for anything outside. */
export function studioWindow(){
 let f:IntegrationFixture,store:StudioStore,app:FastifyInstance,vite:ViteDevServer,browser:Browser,base:string,dir:string;
 const contexts:BrowserContext[]=[],outside:string[]=[],errors:string[]=[],dialogs:string[]=[];
 beforeAll(async()=>{
  browser=chrome!;dir=await mkdtemp(join(tmpdir(),'studio-editor-'));f=await integrationFixture();store=new StudioStore(f.db);app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):error instanceof ZodError?reply.code(422).send({error:{code:'invalid_input',message:error.issues.map(issue=>issue.message).join(' ')}}):reply.code(500).send({error:{code:'internal',message:String(error)}}));
  registerStudioRoutes(app,{studio:store,auth:{ownerPrincipal:async()=>f.owner,requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-agent-os-csrf')!==csrf)throw new AppError('forbidden','csrf',403);return f.owner;}} as never});
  app.get('/api/me',async()=>({id:'owner'}));app.get('/api/owner/session',async()=>({csrfToken:csrf}));
  await app.listen({host:'127.0.0.1',port:0});
  vite=await createServer({root,cacheDir:join(dir,'cache'),configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false,watch:null,fs:{strict:false},proxy:{'/api':'http://127.0.0.1:'+(app.server.address() as AddressInfo).port}},optimizeDeps:{entries:['tests/integration/studio-viewer-entry.tsx']},
   plugins:[{name:'studio-page',configureServer(server){server.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    response.setHeader('content-type','text/html').end(await server.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/studio-viewer-entry.tsx"></script></body></html>'));
   });}}]});
  await vite.listen();base='http://127.0.0.1:'+(vite.httpServer!.address() as AddressInfo).port;
 },120_000);
 afterEach(async()=>{for(const context of contexts.splice(0))await context.close();const seen=[...outside,...errors];for(const list of [outside,errors,dialogs])list.length=0;expect(seen).toEqual([]);});
 afterAll(async()=>{await browser?.close();await vite?.close();await app?.close();await f?.close();if(dir)await rm(dir,{recursive:true,force:true});},60_000);

 async function open(path:string,width=1200):Promise<Page>{
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR',acceptDownloads:true,permissions:['clipboard-read','clipboard-write']});contexts.push(context);
  const page=await context.newPage();page.setDefaultTimeout(15_000);
  page.on('request',request=>{const url=new URL(request.url());if(/^https?:$/.test(url.protocol)&&url.host!==new URL(base).host)outside.push(request.url());});
  page.on('pageerror',error=>errors.push(String(error)));
  page.on('dialog',dialog=>{dialogs.push(dialog.type());void dialog.accept();});
  await page.goto(base+'/#'+encodeURIComponent(path));
  return page;
 }
 const save=async(kind:Kind)=>(await store.create(studioContents[kind],agent)).artifact;
 const press=(page:Page,name:string)=>page.getByRole('button',{name,exact:true}).click();
 return {
  open,save,press,dialogs,get store(){return store;},
  async edit(kind:Kind){const artifact=await save(kind),page=await open('/studio/'+artifact.id);await press(page,'편집');await page.locator('.studio-editing').waitFor();return {artifact,page};},
  async stored<T>(id:string){const {content}=await store.read(id);return {version:content.version,author:content.author,note:content.note,content:JSON.parse(content.files[content.entry]!) as T};},
  async saveNew(page:Page,version:number){await press(page,'새 버전으로 저장');await page.getByText('버전 '+version+'(으)로 저장했습니다.').waitFor();},
 };
}
