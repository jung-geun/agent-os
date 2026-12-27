import {existsSync,mkdirSync} from 'node:fs';
import {mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {chromium,type Browser,type Locator,type Page} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {DiskExplorer} from '../../apps/control/src/disk-explorer.ts';
import {registerDiskExplorerRoutes} from '../../apps/control/src/disk-explorer-routes.ts';
import {registerProjectImportRoutes} from '../../apps/control/src/project-import-routes.ts';
import {ProjectImportService} from '../../apps/control/src/project-imports.ts';
import {answer,tarsusProjectAnswer,tarsusProjectBinding,tarsusProjectList,tarsusProjects,tarsusShowList} from './ui-window-audit-fixtures.ts';

/*
 * 폴더 고르기 and 폴더 올리기 in the chat's project list, in Chrome (docs/project-import.md): the page is served by Vite, its
 * /api/fs and /api/project-imports calls go to the real services on a temporary folder; the rest is answered by fixtures.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.TARSUS_PROJECT_SHOTS??join(root,'.agentos','shots');
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
const project=tarsusProjects[0]!;

describe.skipIf(!chrome)('project folders in Chrome',()=>{
 let browser:Browser,server:ViteDevServer,base:string,world:string,home:string,work:string,local:string,api:FastifyInstance,imports:ProjectImportService;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-project-import-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  mkdirSync(shots,{recursive:true});
  world=await realpath(await mkdtemp(join(tmpdir(),'tarsus-project-import-ui-')));
  home=join(world,'home');work=join(world,'work');local=join(world,'my-app');
  for(const path of [join(home,'code','tarsus-repo'),join(home,'code','띄어쓰기없이아주긴폴더이름'.repeat(5)),join(home,'agentos','private'),join(home,'empty'),work,join(local,'src'),join(local,'node_modules','x')])await mkdir(path,{recursive:true});
  await writeFile(join(local,'README.md'),'hello');await writeFile(join(local,'src','a.ts'),'export {};');await writeFile(join(local,'.env'),'X=1');await writeFile(join(local,'node_modules','x','i.js'),'x');
  const auth={ownerPrincipal:async()=>({id:'owner:x',kind:'owner',permissions:['*'],prefixes:['']}),requireOwnerMutation:async()=>({id:'owner:x',kind:'owner',permissions:['*'],prefixes:['']})} as never;
  imports=new ProjectImportService({targetRoot:join(home,'project-imports'),stagingRoot:join(home,'agentos','private','staging'),journalDir:join(home,'agentos','private','journal'),
   protectedRoots:[join(home,'agentos','private')],project:async id=>id===project.id?{workDir:work,archived:false}:null,freeBytes:async()=>1e12});
  await imports.start();
  api=Fastify();
  api.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal',message:(error as Error).message}}));
  registerProjectImportRoutes(api,{imports,auth});
  registerDiskExplorerRoutes(api,{explorer:new DiskExplorer({home,privateRoots:[join(home,'agentos','private')],keepRoots:[],scans:{} as never}),auth});
  await api.ready();
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();await api?.close();await imports?.close();if(world)await rm(world,{recursive:true,force:true});});

 /** `hold` may keep a request back or answer it itself (a number is a status). */
 async function open(width:number,scheme:'light'|'dark'='light',hold:(method:string,path:string)=>Promise<number|void>|void=()=>{}){
  const mobile=width<=420,page=await browser.newPage({viewport:{width:mobile?width:Math.max(1280,width),height:mobile?844:960},isMobile:mobile,hasTouch:mobile,colorScheme:scheme,locale:'ko-KR',reducedMotion:'reduce'});
  await page.addInitScript(theme=>localStorage.setItem('agent-os.color-scheme.v1',theme),scheme);
  const resolved:unknown[]=[],errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url()),{pathname,searchParams}=url,method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream')){await route.fulfill({contentType:'text/event-stream',body:'retry: 600000\n\n'});return;}
   if(/^\/api\/(fs|project-imports)(\/|$)/.test(pathname)){
    const status=await hold(method,pathname);
    if(status){await route.fulfill({status,json:{error:{code:'test',message:'tarsus-실패'}}}).catch(()=>undefined);return;}
    const data=request.postData(),reply=await api.inject({method:method as 'GET',url:pathname+url.search,...data?{payload:data,headers:{'content-type':'application/json'}}:{}});
    await route.fulfill({status:reply.statusCode,contentType:'application/json',body:reply.body}).catch(()=>undefined);
    return;
   }
   if(pathname==='/api/projects/sidebar/resolve'){resolved.push(request.postDataJSON());await route.fulfill({json:tarsusProjectBinding});return;}
   const result=pathname==='/api/native-agent/sessions'&&searchParams.has('projects')?{body:tarsusProjectList}:tarsusProjectAnswer(method,pathname,searchParams)??answer(method,pathname,searchParams);
   await route.fulfill({status:result?.status??(result?200:404),contentType:'application/json',body:JSON.stringify(result?.body??{error:{code:'not_found',message:'tarsus-fixture'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820${mobile?'&mobile=1':''}`);
  await tarsusShowList(page);
  return {page,resolved,errors,dialog:page.locator('dialog.chat-project-dialog[open]')};
 }
 const fits=async(dialog:Locator)=>{
  expect(await dialog.evaluate(node=>[node,...node.querySelectorAll('*')].filter(item=>{const style=getComputedStyle(item);return item.scrollWidth-item.clientWidth>1&&style.overflowX!=='hidden'&&style.display!=='inline'&&item.clientWidth>0;}).map(item=>item.tagName+'.'+item.className))).toEqual([]);
  expect(await dialog.evaluate(node=>{const box=node.getBoundingClientRect();return box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight;})).toBe(true);
 };
 const newProject=(page:Page)=>page.getByRole('button',{name:'＋ 새 프로젝트',exact:true}).click();
 const uploadTo=(page:Page)=>page.getByRole('button',{name:project.name+' 폴더 올리기',exact:true}).click();
 const pick=(dialog:Locator,path=local)=>dialog.locator('input[type=file]').setInputFiles(path);

 it('chooses a folder by keyboard, never a private one, and makes the project with it',async()=>{
  const {page,dialog,resolved,errors}=await open(1200);
  try{
   await newProject(page);
   await dialog.getByRole('button',{name:'폴더 고르기'}).press('Enter');
   const list=dialog.getByRole('list',{name:'폴더 목록'}),use=dialog.getByRole('button',{name:'이 폴더 사용'});
   await list.getByRole('button',{name:'agentos'}).waitFor();
   expect(await use.isEnabled()).toBe(false);
   await expect.poll(()=>page.evaluate(()=>document.activeElement?.textContent)).toBe('agentos');
   // In: the folder that holds the private one cannot be used, the private one not even opened.
   await page.keyboard.press('Enter');
   const hidden=list.getByRole('button',{name:'private'});await hidden.waitFor();
   expect(await hidden.isEnabled()).toBe(false);expect(await use.isEnabled()).toBe(false);
   await dialog.getByRole('button',{name:'↑ 상위'}).press('Enter');
   await list.getByRole('button',{name:'code'}).waitFor();
   await expect.poll(()=>page.evaluate(()=>document.activeElement?.textContent)).toBe('agentos');
   await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
   await list.getByRole('button',{name:'tarsus-repo'}).click();
   await dialog.getByText('안에 폴더가 없습니다.').waitFor();
   await use.click();
   expect(await dialog.getByLabel('작업 폴더').inputValue()).toBe(join(home,'code','tarsus-repo'));
   expect(await dialog.getByLabel('이름').inputValue()).toBe('tarsus-repo');
   await dialog.getByRole('button',{name:'만들기'}).click();await dialog.waitFor({state:'detached'});
   expect(resolved).toEqual([{name:'tarsus-repo',cwd:join(home,'code','tarsus-repo')}]);expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
 it('Escape in the folder list goes back to the form; a path that is not there says so',async()=>{
  const {page,dialog}=await open(1200);
  try{
   await newProject(page);await dialog.getByLabel('이름').fill('남는 이름');await dialog.getByLabel('작업 폴더').fill('/tarsus-nowhere');
   await dialog.getByRole('button',{name:'폴더 고르기'}).click();
   await dialog.getByRole('alert').filter({hasText:'없는 경로'}).waitFor();
   await dialog.getByRole('button',{name:'홈',exact:true}).click();await dialog.getByRole('list',{name:'폴더 목록'}).waitFor();
   await page.keyboard.press('Escape');
   expect(await dialog.getByLabel('이름').inputValue()).toBe('남는 이름');expect(await dialog.getByLabel('작업 폴더').inputValue()).toBe('/tarsus-nowhere');
  }finally{await page.close();}
 },60_000);
 it('uploads a folder of this computer as a new project, without its secrets and dependencies',async()=>{
  const {page,dialog,resolved,errors}=await open(1200);
  try{
   await newProject(page);await pick(dialog);
   await dialog.getByText('my-app · 파일 2개').waitFor();
   await dialog.getByText('빼고 올리는 파일 2개').click();await dialog.getByText('node_modules/').waitFor();
   await dialog.getByRole('button',{name:'올리고 만들기'}).click();await dialog.waitFor({state:'detached'});
   const path=join(home,'project-imports','my-app');
   expect(resolved).toEqual([{name:'my-app',cwd:path}]);
   expect((await readdir(path,{recursive:true})).sort()).toEqual(['README.md','src','src/a.ts']);
   expect(await readFile(join(path,'README.md'),'utf8')).toBe('hello');expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
 it('shows progress, and cancel leaves nothing behind',async()=>{
  let release=()=>{};
  const held=new Promise<void>(done=>{release=done;});
  const {page,dialog,errors}=await open(1200,'light',(method,path)=>method==='POST'&&path.endsWith('/files')?held:undefined);
  try{
   await uploadTo(page);await pick(dialog);await dialog.getByRole('button',{name:'올리기',exact:true}).click();
   await dialog.getByRole('status').filter({hasText:'올리는 중'}).waitFor();
   expect(await dialog.getByRole('progressbar',{name:'올린 양'}).getAttribute('max')).toBe('15');
   expect(await dialog.getByRole('button',{name:'닫기'}).isEnabled()).toBe(false);
   await page.keyboard.press('Escape');expect(await dialog.count()).toBe(1);
   await dialog.getByRole('button',{name:'취소'}).click();
   await dialog.getByText('올리기를 취소했습니다.').waitFor();
   release();
   expect(await readdir(work)).toEqual([]);
   await expect.poll(()=>readdir(join(home,'agentos','private','staging'))).toEqual([]);expect(errors).toEqual([]);
  }finally{release();await page.close();}
 },60_000);
 it('uploads into a project, asks before touching files that are there, and goes on after a lost connection',async()=>{
  let fail=0;
  const {page,dialog,errors}=await open(1200,'light',async(method,path)=>method==='POST'&&path.endsWith('/files')&&fail-->0?403:undefined);
  try{
   await uploadTo(page);await pick(dialog);await dialog.getByRole('button',{name:'올리기',exact:true}).click();
   await dialog.getByText('파일 2개를 올렸습니다.').waitFor();
   expect((await readdir(join(work,'my-app'),{recursive:true})).sort()).toEqual(['README.md','src','src/a.ts']);
   await writeFile(join(work,'my-app','README.md'),'changed here');
   await pick(dialog);await dialog.getByRole('button',{name:'올리기',exact:true}).click();
   await dialog.getByRole('alert').filter({hasText:'같은 파일이 2개'}).waitFor();
   await dialog.getByRole('button',{name:'기존 파일 두기'}).click();
   await dialog.getByText('이미 있던 2개는 그대로 두었습니다.').waitFor();
   expect(await readFile(join(work,'my-app','README.md'),'utf8')).toBe('changed here');
   await pick(dialog);await dialog.getByRole('button',{name:'올리기',exact:true}).click();
   fail=1;await dialog.getByRole('button',{name:'새 파일로 바꾸기'}).click();
   await dialog.getByRole('alert').filter({hasText:'tarsus-실패'}).waitFor();
   expect(await readFile(join(work,'my-app','README.md'),'utf8')).toBe('changed here');
   await dialog.getByRole('button',{name:'이어서 올리기'}).click();
   await dialog.getByText('그중 2개는 기존 파일을 바꿨습니다.').waitFor();
   expect(await readFile(join(work,'my-app','README.md'),'utf8')).toBe('hello');
   await dialog.getByRole('button',{name:'닫기'}).click();expect(await dialog.count()).toBe(0);expect(errors).toEqual([]);
  }finally{await rm(join(work,'my-app'),{recursive:true,force:true});await page.close();}
 },60_000);
 it('says that a lost upload starts over, and does so',async()=>{
  let lose=true;
  const {page,dialog}=await open(1200,'light',async(method,path)=>{
   // AgentOS restarted: it no longer knows the upload.
   if(lose&&method==='POST'&&path.endsWith('/files')){lose=false;await imports.cancel(path.split('/').at(-2)!);}
  });
  try{
   await uploadTo(page);await pick(dialog);await dialog.getByRole('button',{name:'올리기',exact:true}).click();
   await dialog.getByRole('alert').filter({hasText:'처음부터 다시'}).waitFor();
   await dialog.getByRole('button',{name:'처음부터 다시 올리기'}).click();
   await dialog.getByText('파일 2개를 올렸습니다.').waitFor();
   expect(existsSync(join(work,'my-app','README.md'))).toBe(true);
  }finally{await rm(join(work,'my-app'),{recursive:true,force:true});await page.close();}
 },60_000);
 it.each([[320,'light'],[320,'dark'],[390,'dark'],[720,'light'],[1600,'light'],[1600,'dark']] as const)('fits %ipx in %s mode',async(width,scheme)=>{
  const {page,dialog,errors}=await open(width,scheme);
  try{
   const sidebar=page.locator('.chat-sidebar');
   expect(await sidebar.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
   await newProject(page);await dialog.waitFor();await fits(dialog);
   await page.screenshot({path:join(shots,`tarsus-folder-form-${scheme}-${width}.png`)});
   await dialog.getByRole('button',{name:'폴더 고르기'}).click();
   await dialog.getByRole('list',{name:'폴더 목록'}).getByRole('button',{name:'code'}).click();
   await dialog.getByRole('button',{name:'tarsus-repo'}).waitFor();await fits(dialog);
   await page.screenshot({path:join(shots,`tarsus-folder-picker-${scheme}-${width}.png`)});
   await dialog.getByRole('button',{name:'뒤로'}).click();
   await pick(dialog);await dialog.getByText('빼고 올리는 파일').click();await fits(dialog);
   await page.screenshot({path:join(shots,`tarsus-folder-upload-${scheme}-${width}.png`)});
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
});
