import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,type Browser,type Page} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {remoteClone,remoteDraft,remoteProject,remoteRepositories,remoteSources} from './remote-git-ui-fixtures.ts';
import {answer,tarsusProjectAnswer,tarsusProjectOpened,tarsusProjects,tarsusShowList} from './ui-window-audit-fixtures.ts';

/** "저장소에서 시작하기" and a project's PR/MR dialog in a real browser, over answers of a made-up GitLab. */
const root=fileURLToPath(new URL('../..',import.meta.url)),shots=process.env.TARSUS_PROJECT_SHOTS??join(root,'.agentos','shots');
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
type Change={method:string;path:string;payload:unknown};
type Handler=(change:Change)=>{status?:number;body:unknown}|null;

describe.skipIf(!chrome)('tarsus remote repositories in Chrome',()=>{
 let browser:Browser,server:ViteDevServer,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-remote-git-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');mkdirSync(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});
 async function open(width:number,scheme:'light'|'dark',handler:Handler=()=>null,mobile=false){
  const page=await browser.newPage({viewport:{width:mobile?width:Math.max(1280,width),height:mobile?844:960},isMobile:mobile,hasTouch:mobile,colorScheme:scheme,locale:'ko-KR',reducedMotion:'reduce'});
  await page.addInitScript(theme=>localStorage.setItem('agent-os.color-scheme.v1',theme),scheme);
  const changes:Change[]=[],errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),{pathname,searchParams}=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const change={method,path:pathname,payload:method==='GET'?Object.fromEntries(searchParams):request.postDataJSON()};
   if(method!=='GET')changes.push(change);
   const result=handler(change)??tarsusProjectAnswer(method,pathname,searchParams)??(method==='POST'&&pathname.endsWith('/sidebar/sessions')?{status:201,body:tarsusProjectOpened}:null)??answer(method,pathname,searchParams);
   return route.fulfill({status:result?.status??(result?200:404),contentType:'application/json',body:JSON.stringify(result?.body??{error:{code:'not_found',message:'tarsus-fixture'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820${mobile?'&mobile=1':''}`);await tarsusShowList(page);
  return {page,changes,errors};
 }
 const dialog=(page:Page)=>page.locator('dialog[open]');
 const remote=async(page:Page)=>{await page.getByRole('button',{name:'저장소에서 시작하기'}).click();await dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').first().waitFor();};
 const focused=(page:Page)=>page.evaluate(()=>document.activeElement?.textContent??'');
 const fits=async(page:Page)=>{const box=dialog(page);expect(await box.evaluate(node=>[node,...node.querySelectorAll('*')].filter(item=>item.scrollWidth-item.clientWidth>1&&!['INPUT','TEXTAREA','SELECT','OPTION'].includes(item.tagName)&&getComputedStyle(item).display!=='inline').map(item=>item.tagName+'.'+item.className))).toEqual([]);
  const rect=(await box.boundingBox())!;expect(rect.x).toBeGreaterThanOrEqual(0);expect(rect.x+rect.width).toBeLessThanOrEqual(page.viewportSize()!.width);expect(rect.y+rect.height).toBeLessThanOrEqual(page.viewportSize()!.height);};

 it('picks a repository and a branch with the keyboard, shows the progress, and opens the project',async()=>{
  let looks=0;
  const {page,changes,errors}=await open(1200,'light',({method,path})=>{
   if(method==='POST'&&path==='/api/git-workspaces/clones')return {status:202,body:remoteClone({phase:'check',percent:null})};
   if(method==='GET'&&path.startsWith('/api/git-workspaces/clones/'))return {body:++looks<4?remoteClone():remoteClone({state:'done',phase:'link',percent:null,project:remoteProject,opened:'new'})};
   return null;
  });
  try{
   const entry=page.getByRole('button',{name:'저장소에서 시작하기'});await entry.focus();await page.keyboard.press('Enter');
   // Two hosts: the keyboard starts at the choice of the host, then the search, then the list.
   await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('SELECT');
   await page.getByLabel('저장소 검색').waitFor();await page.keyboard.press('Tab');await page.keyboard.type('billing');
   await expect.poll(()=>dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').count()).toBe(1);
   await page.keyboard.press('Tab');expect(await focused(page)).toContain('billing-and-payments');await page.keyboard.press('Enter');
   await dialog(page).getByText('이 브랜치의 최신 커밋만 빠르게 받습니다.').waitFor();
   const branch=dialog(page).getByRole('combobox',{name:'브랜치'});await expect.poll(()=>branch.inputValue()).toBe('main');await branch.selectOption('develop');
   await dialog(page).getByLabel('전체 기록 받기').press('Space');await dialog(page).getByText('이 브랜치의 커밋을 모두 받습니다.',{exact:false}).waitFor();
   await dialog(page).getByRole('button',{name:'받아서 열기'}).press('Enter');
   await dialog(page).getByText('저장소를 받는 중 42%').waitFor();expect(await focused(page)).toBe('취소');
   await page.getByText('저장소를 받아 프로젝트를 만들었습니다.').waitFor();expect(await dialog(page).count()).toBe(0);
   expect(changes.find(item=>item.path==='/api/git-workspaces/clones')?.payload).toEqual({source:'gitlab',repository:remoteRepositories[0]!.path,branch:'develop',full:true});
   await expect.poll(()=>changes.some(item=>item.path==='/api/projects/'+remoteProject.id+'/sidebar/sessions')).toBe(true);expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('opens the project of a repository that is here already, without a clone',async()=>{
  const {page,changes}=await open(1200,'light');
  try{
   await remote(page);await dialog(page).getByRole('button',{name:/^tarsus\/opened/}).click();
   await dialog(page).getByText('프로젝트 "'+remoteProject.name+'"에서 이미 쓰는 저장소입니다.').waitFor();await dialog(page).getByRole('button',{name:'프로젝트 열기'}).click();
   await page.getByText('이미 연 저장소입니다.',{exact:false}).waitFor();
   // The notice shows before the request for the conversation arrives.
   await expect.poll(()=>changes.map(item=>item.path)).toEqual(['/api/projects/'+remoteProject.id+'/sidebar/sessions']);
  }finally{await page.close();}
 },60_000);

 it('opens a recent repository directly and connects a repository to an existing project only after confirmation',async()=>{
  const project=tarsusProjects[0]!,url='/api/projects/'+project.id+'/git';
  let attached=false;
  const {page,changes,errors}=await open(1200,'light',({method,path})=>{
   if(path===url)return {body:attached?{workDir:'/work/checkout',connection:{source:'gitlab',sourceName:'GitLab',host:'https://gitlab.com',repository:remoteRepositories[0]!.path},git:null}:{workDir:'/work/notes',connection:null,git:null}};
   if(path==='/api/git-workspaces/sources')return {body:{running:null,sources:remoteSources,recent:[{source:'gitlab',repository:remoteRepositories[1]!.path,project:remoteProject}]}};
   if(method==='POST'&&path==='/api/git-workspaces/clones')return {status:202,body:remoteClone({targetProjectId:project.id})};
   if(method==='GET'&&path.startsWith('/api/git-workspaces/clones/')){attached=true;return {body:remoteClone({targetProjectId:project.id,state:'done',project,opened:'existing'})};}
   return null;
  });
  try{
   await remote(page);
   const recent=dialog(page).getByRole('list',{name:'최근 프로젝트 저장소',exact:true});
   await recent.getByRole('button',{name:/tarsus\/opened/}).click();
   await expect.poll(()=>dialog(page).count()).toBe(0);
   expect(changes.some(item=>item.path==='/api/git-workspaces/clones')).toBe(false);
   await tarsusShowList(page);
   await page.getByRole('button',{name:project.name+' 저장소 연결',exact:true}).click();
   await dialog(page).getByText('현재 작업 폴더: /work/notes').waitFor();
   await dialog(page).getByRole('list',{name:'저장소',exact:true}).getByRole('button').first().click();
   const submit=dialog(page).getByRole('button',{name:'이 저장소 연결',exact:true});
   expect(await submit.isDisabled()).toBe(true);
   await dialog(page).getByRole('checkbox',{name:/기존 폴더를 그대로/}).check();
   await submit.click();
   await page.getByRole('button',{name:project.name+' 저장소 변경',exact:true}).waitFor();
   expect(changes.find(item=>item.path==='/api/git-workspaces/clones')?.payload).toMatchObject({source:'gitlab',targetProjectId:project.id,confirmKeepFolder:true,repository:remoteRepositories[0]!.path});
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('cancels a clone, finds a running one again after the dialog was closed, and tells a failure',async()=>{
  let state:'running'|'cancelled'|'failed'='running',started=false;
  const {page,changes,errors}=await open(1200,'dark',({method,path})=>{
   const view=()=>remoteClone(state==='failed'?{state,error:{code:'network_error',message:'저장소를 받지 못했습니다: 연결이 끊겼습니다.'}}:{state});
   if(method==='POST'&&path==='/api/git-workspaces/clones'){started=true;state='running';return {status:202,body:view()};}
   if(path.startsWith('/api/git-workspaces/clones/')){if(method==='DELETE')state='cancelled';return {body:view()};}
   if(path==='/api/git-workspaces/sources'&&started&&state==='running')return {body:{running:view(),sources:[remoteSources[0]]}};
   return null;
  });
  try{
   await remote(page);await dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').first().click();await dialog(page).getByRole('button',{name:'받아서 열기'}).click();
   await dialog(page).getByText('저장소를 받는 중 42%').waitFor();await page.keyboard.press('Escape');await dialog(page).waitFor({state:'detached'});
   await page.getByRole('button',{name:'저장소에서 시작하기'}).click();
   await dialog(page).getByText('저장소를 받는 중 42%').waitFor();await dialog(page).getByRole('button',{name:'취소'}).click();
   await dialog(page).getByRole('list',{name:'저장소'}).waitFor();expect(changes.some(item=>item.method==='DELETE')).toBe(true);
   await dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').first().click();await dialog(page).getByRole('button',{name:'받아서 열기'}).click();
   await dialog(page).getByText('저장소를 받는 중 42%').waitFor();state='failed';
   await dialog(page).getByRole('alert').filter({hasText:'연결이 끊겼습니다.'}).waitFor();
   // The choice is still there to try again.
   await dialog(page).getByRole('button',{name:'받아서 열기'}).waitFor();expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 // ---- what cannot list repositories: an SSH key, no source, an ended sign-in ----
 const ssh=remoteSources[1]!,token={...remoteSources[0]!,id:'github-2',name:'GitHub',host:'https://github.com',provider:'github'};
 const sourceView=(id:string,patch:Record<string,unknown>={})=>({id,name:id,kind:'github',kindLabel:'GitHub',host:'https://github.com',insecureHttp:false,apiUrl:'https://api.github.com',method:'token',username:null,hasToken:true,tokenRef:null,ssh:null,
  scopes:[],protectedBranches:['main'],allowDevHosts:false,caBundle:null,memo:'',oauth:null,usable:true,problem:null,status:null,lastUsedAt:null,addedAt:'2026-12-27T01:00:00.000Z',updatedAt:'2026-12-27T01:00:00.000Z',...patch});
 const sshView=sourceView('ssh',{name:'tarsus SSH',method:'ssh',hasToken:false,scopes:['tarsus-org'],ssh:{keySource:'generated',keyPath:null,publicKey:'ssh-ed25519 AAAAfake tarsus',keyFingerprint:'SHA256:fake',user:'git',port:22,hostname:'github.com',hostKeyFingerprint:'SHA256:fakehost',hostKeyType:'ssh-ed25519'}});
 const loginView=(patch:Record<string,unknown>={})=>({id:'7a000000-0000-4000-8000-0000000000aa',state:'running',kind:'github',host:'https://github.com',protocol:'https',method:'token',device:null,account:'tarsus',steps:[{id:'sign-in',state:'done',note:null},{id:'save',state:'running',note:null}],source:null,hostKeys:null,error:null,code:null,...patch});
 const openDialog=(page:Page)=>page.getByRole('button',{name:'저장소에서 시작하기'}).click();

 it('opens a repository of an SSH key by its address, and refuses another host or one outside the scopes before asking',async()=>{
  const asked:unknown[]=[];
  const {page,changes,errors}=await open(1200,'light',({method,path,payload})=>{
   if(path==='/api/git-workspaces/sources')return {body:{running:null,sources:[ssh]}};
   if(path==='/api/git-workspaces/branches'){asked.push(payload);return null;}
   if(method==='POST'&&path==='/api/git-workspaces/clones')return {status:202,body:remoteClone({source:'ssh',repository:'tarsus-org/app'})};
   if(path.startsWith('/api/git-workspaces/clones/')){return {body:remoteClone({state:'done',phase:'link',percent:null,project:remoteProject,opened:'new'})};}
   return null;
  });
  try{
   await openDialog(page);const field=dialog(page).getByLabel('저장소 주소'),go=dialog(page).getByRole('button',{name:'브랜치 고르기'});await field.waitFor();
   // There is always something to do: type an address, sign in, or go to the settings.
   await dialog(page).getByRole('button',{name:'GitHub·GitLab 로그인'}).waitFor();expect(await dialog(page).getByRole('link',{name:'설정 › Git 소스 ↗'}).getAttribute('href')).toBe('/agent-settings/git-sources');
   await field.fill('https://gitlab.com/tarsus-org/app');await go.click();await dialog(page).getByRole('alert').filter({hasText:'호스트(github.com)가 아닌'}).waitFor();
   await field.fill('someone/else');await field.press('Enter');await dialog(page).getByRole('alert').filter({hasText:'허용하지 않은 저장소입니다'}).waitFor();expect(asked).toEqual([]);
   await field.fill('git@github.com:tarsus-org/app.git');await field.press('Enter');await dialog(page).getByLabel('전체 기록 받기').waitFor();
   expect(asked).toEqual([{source:'ssh',repository:'tarsus-org/app',page:'1'}]);
   // Back: what was typed is still there.
   await dialog(page).getByRole('button',{name:'← 저장소 목록'}).click();expect(await field.inputValue()).toBe('git@github.com:tarsus-org/app.git');await go.click();
   await expect.poll(()=>dialog(page).getByRole('combobox',{name:'브랜치'}).inputValue()).toBe('main');await dialog(page).getByRole('button',{name:'받아서 열기'}).click();
   await page.getByText('저장소를 받아 프로젝트를 만들었습니다.').waitFor();
   expect(changes.find(item=>item.path==='/api/git-workspaces/clones')?.payload).toEqual({source:'ssh',repository:'tarsus-org/app',branch:'main',full:false});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('signs in from an SSH key inside the dialog and comes back to the list of repositories',async()=>{
  let signedIn=false,looks=0;
  const {page,changes,errors}=await open(1200,'light',({method,path})=>{
   if(path==='/api/git-workspaces/sources')return {body:{running:null,sources:signedIn?[ssh,token]:[ssh]}};
   if(path==='/api/git-sources')return {body:{items:signedIn?[sshView,sourceView('github-2')]:[sshView],recent:[],helper:{active:true,note:null}}};
   if(method==='POST'&&path==='/api/git-logins')return {body:loginView()};
   if(path.startsWith('/api/git-logins/')){if(++looks>1)signedIn=true;return {body:signedIn?loginView({state:'done',steps:[{id:'sign-in',state:'done',note:null},{id:'save',state:'done',note:null}],source:sourceView('github-2')}):loginView()};}
   return null;
  });
  try{
   await openDialog(page);await dialog(page).getByRole('button',{name:'GitHub·GitLab 로그인'}).click();
   // HTTPS is chosen (an SSH sign-in keeps no token, so it could not list either) and the scopes of the SSH source stay.
   await dialog(page).getByRole('radio',{name:/^HTTPS/}).waitFor();expect(await dialog(page).getByRole('radio',{name:/^HTTPS/}).isChecked()).toBe(true);
   expect(await dialog(page).getByLabel('허용 저장소 (비우면 전부)').inputValue()).toBe('tarsus-org');expect(await dialog(page).getByRole('button',{name:'Gitea·Bitbucket·기타 직접 입력'}).count()).toBe(0);
   await dialog(page).getByRole('radio',{name:/^토큰 붙여넣기/}).check();await dialog(page).getByLabel('토큰',{exact:false}).and(dialog(page).locator('input[autocomplete^="new-"]')).fill('tarsus-made-up');
   await dialog(page).getByRole('button',{name:'로그인 시작'}).click();
   await dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').first().waitFor();await dialog(page).getByText('연결했습니다. 열 저장소를 고르세요.').waitFor();
   expect(await dialog(page).getByLabel('호스트').inputValue()).toBe('github-2');
   expect(changes.map(item=>item.path)).toEqual(['/api/git-logins']);expect(changes[0]!.payload).toMatchObject({kind:'github',protocol:'https',method:'token',scopes:['tarsus-org'],protectedBranches:['main']});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('offers a sign-in without any source, and a new one when the old has ended or the host refuses the token',async()=>{
  let sources:unknown[]=[],refused=false;
  const {page,changes,errors}=await open(1200,'dark',({method,path})=>{
   if(path==='/api/git-workspaces/sources')return {body:{running:null,sources}};
   if(path==='/api/git-sources')return {body:{items:sources.length?[sourceView('github-2',{name:'GitHub'})]:[],recent:[],helper:{active:true,note:null}}};
   if(path==='/api/git-workspaces/repositories'&&refused)return {status:502,body:{error:{code:'auth_failed',message:'호스트가 등록된 토큰을 거부했습니다 (HTTP 401).'}}};
   if(method==='POST'&&path==='/api/git-logins'){refused=false;sources=[token];return {body:loginView({state:'done',steps:[],source:sourceView('github-2')})};}
   if(path.startsWith('/api/git-logins/'))return {body:loginView({state:'done',steps:[],source:sourceView('github-2')})};
   return null;
  });
  const again=async()=>{
   await dialog(page).getByRole('button',{name:'다시 로그인 · 토큰 교체'}).click();await dialog(page).getByRole('radio',{name:/^토큰 붙여넣기/}).check();
   await dialog(page).locator('input[autocomplete^="new-"]').fill('tarsus-made-up');await dialog(page).getByRole('button',{name:'로그인 시작'}).click();
   await dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').first().waitFor();expect(changes.at(-1)).toMatchObject({path:'/api/git-logins',payload:{source:'github-2',method:'token'}});
   await page.keyboard.press('Escape');await dialog(page).waitFor({state:'detached'});
  };
  try{
   await openDialog(page);await dialog(page).getByText('등록한 GitHub·GitLab이 없습니다.',{exact:false}).waitFor();await dialog(page).getByRole('link',{name:'설정 › Git 소스 ↗'}).waitFor();
   await dialog(page).getByRole('button',{name:'GitHub·GitLab 로그인'}).click();await dialog(page).getByRole('heading',{name:'Git 로그인'}).waitFor();
   await dialog(page).getByRole('button',{name:'← 저장소 목록'}).click();await dialog(page).getByText('등록한 GitHub·GitLab이 없습니다.',{exact:false}).waitFor();await page.keyboard.press('Escape');await dialog(page).waitFor({state:'detached'});
   sources=[{...token,problem:'로그인이 만료되었습니다. 이 소스에서 다시 로그인하세요.',fix:'login'}];
   await openDialog(page);await dialog(page).getByText('로그인이 만료되었습니다.',{exact:false}).waitFor();await again();
   // A search asks the host again; the first list may still be a remembered one.
   refused=true;await openDialog(page);await dialog(page).getByLabel('저장소 검색').fill('service');await dialog(page).getByRole('alert').filter({hasText:'토큰을 거부했습니다'}).waitFor();await again();expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it.each([[320,'light',true],[390,'dark',true],[1200,'light',false]] as const)('fits the address and the sign-in at %ipx in %s (phone %s)',async(width,scheme,mobile)=>{
  const {page,errors}=await open(width,scheme,({path})=>path==='/api/git-workspaces/sources'?{body:{running:null,sources:[ssh]}}:path==='/api/git-sources'?{body:{items:[sshView],recent:[],helper:{active:true,note:null}}}:null,mobile);
  try{
   await openDialog(page);await dialog(page).getByLabel('저장소 주소').waitFor();await fits(page);await page.screenshot({path:join(shots,`tarsus-remote-address-${scheme}-${width}.png`)});
   await dialog(page).getByRole('button',{name:'GitHub·GitLab 로그인'}).click();await dialog(page).getByRole('heading',{name:'Git 로그인'}).waitFor();await fits(page);await page.screenshot({path:join(shots,`tarsus-remote-login-${scheme}-${width}.png`)});
   await dialog(page).getByRole('button',{name:'로그인 시작'}).scrollIntoViewIfNeeded();await page.screenshot({path:join(shots,`tarsus-remote-login-end-${scheme}-${width}.png`)});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('shows branch and changes, sends nothing until the button of the dialog, and keeps what was typed when the branch moved',async()=>{
  let refused=false,head='a'.repeat(40);
  const {page,changes,errors}=await open(1200,'light',({method,path,payload})=>{
   if(!path.endsWith('/git/request'))return null;
   if(method==='GET')return {body:remoteDraft(String((payload as {branch:string}).branch),{head})};
   if(!refused){refused=true;head='b'.repeat(40);return {status:409,body:{error:{code:'branch_moved',message:'확인하는 사이 브랜치가 바뀌었습니다. 내용을 다시 확인하세요.'}}};}
   return {status:201,body:{number:7,url:'https://gitlab.tarsus.example/r/7',created:true}};
  });
  try{
   const line=page.locator('.chat-project .project-git').first();await line.getByText('변경 3개').waitFor();expect(await line.locator('.project-git-branch').textContent()).toContain('tarsus/영수증');
   await line.getByRole('button',{name:tarsusProjects[0]!.name+' MR 만들기'}).click();await dialog(page).getByLabel('제목').waitFor();
   await dialog(page).getByText('커밋하지 않은 변경 3개는 빠집니다.',{exact:false}).waitFor();expect(changes).toEqual([]);
   await dialog(page).getByLabel('제목').fill('tarsus 제목');await dialog(page).getByLabel('내용').fill('tarsus 내용');
   const send=dialog(page).getByRole('button',{name:'MR 만들기'});await send.click();await dialog(page).getByRole('alert').filter({hasText:'브랜치가 바뀌었습니다'}).waitFor();
   expect(await dialog(page).getByLabel('제목').inputValue()).toBe('tarsus 제목');await page.waitForTimeout(300);await send.click();
   const link=dialog(page).getByRole('link',{name:'MR #7 열기 ↗'});await link.waitFor();expect(await link.getAttribute('href')).toBe('https://gitlab.tarsus.example/r/7');
   expect(changes.map(item=>(item.payload as {head:string}).head[0])).toEqual(['a','b']);expect(changes[1]!.payload).toMatchObject({title:'tarsus 제목',body:'tarsus 내용',base:'main'});
   await page.keyboard.press('Escape');await dialog(page).waitFor({state:'detached'});await expect.poll(()=>page.evaluate(()=>document.activeElement?.className)).toBe('project-git-send');expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('says why a protected branch is not sent',async()=>{
  const {page}=await open(1200,'light',({path})=>/\/git$/.test(path)?{body:{git:{branch:'main',changed:0,protected:true,branches:[],remote:{source:'gh',host:'https://github.com',provider:'github',repository:'tarsus/app'}}}}:null);
  try{await page.locator('.project-git-send').first().click();await dialog(page).getByText('지금 브랜치 main은(는) 보호 브랜치라 올리지 않습니다.',{exact:false}).waitFor();expect(await dialog(page).locator('.session-dialog-actions').count()).toBe(0);}finally{await page.close();}
 },60_000);

 it.each([[320,'light',true],[390,'dark',true],[420,'light',false],[760,'dark',false],[1600,'light',false],[1600,'dark',false]] as const)('fits %ipx in %s (phone %s)',async(width,scheme,mobile)=>{
  const {page,errors}=await open(width,scheme,()=>null,mobile);
  try{
   const sidebar=page.locator('.chat-sidebar');await page.locator('.project-git').first().waitFor();expect(await sidebar.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
   await remote(page);await fits(page);await page.screenshot({path:join(shots,`tarsus-remote-list-${scheme}-${width}.png`)});
   await dialog(page).getByRole('list',{name:'저장소'}).getByRole('button').first().click();await dialog(page).getByLabel('전체 기록 받기').waitFor();await fits(page);await page.screenshot({path:join(shots,`tarsus-remote-branch-${scheme}-${width}.png`)});
   await dialog(page).getByRole('button',{name:'닫기',exact:true}).click();await dialog(page).waitFor({state:'detached'});
   await page.locator('.project-git-send').first().click();await dialog(page).getByLabel('제목').waitFor();await fits(page);await page.screenshot({path:join(shots,`tarsus-remote-request-${scheme}-${width}.png`)});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
});
