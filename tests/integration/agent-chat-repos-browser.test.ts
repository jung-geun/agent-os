import {fileURLToPath} from 'node:url';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import Fastify,{type FastifyInstance} from 'fastify';
import {registerGitRepoRoutes} from '../../apps/control/src/git-repos-routes.ts';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * The chat sidebar's 저장소 section and the side panel's 저장소 view (agent-chat-repos.tsx) in Chrome, on the audit fixtures: computers
 * as groups, repository rows (letter avatar, name, branch cut with an ellipsis, ↑ green, ↓ red, a dot for uncommitted work), worktree
 * rows under them (⑂, a link to the sub-agent's session), the fold that is remembered, a row pressed → changed files, a diff and
 * commits in the panel, the refresh button and the 30 s refresh that stops for a hidden tab, in light and dark, wide and 420px.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.SIDEBAR_GIT_SHOTS??'/tmp/agentos-sidebar-git';
mkdirSync(shots,{recursive:true});
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
// The fixture's first conversation and its sub-agent that is still at work.
const mainSession=uuid(800),workingChild=uuid(804);

describe.skipIf(chrome===null)('저장소 section and panel',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 interface Opened {page:Page;requests:string[]}
 /** The chat window at `width`; `repos` replaces the list's answer (null: the route does not exist, as on an older server). */
 async function open(width:number,scheme:'light'|'dark',options:{mobile?:boolean;repos?:((body:unknown)=>unknown)|null;clock?:boolean;storage?:Record<string,string>;gitApi?:FastifyInstance}={}):Promise<Opened>{
  const mobile=options.mobile===true,requests:string[]=[];
  const page=await browser.newPage(mobile
   ?{viewport:{width,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,colorScheme:scheme,locale:'ko-KR',timezoneId:'Asia/Seoul'}
   :{viewport:{width:1680,height:1000},deviceScaleFactor:2,colorScheme:scheme,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  if(options.clock)await page.clock.install();
  if(options.storage)await page.addInitScript(values=>{for(const [key,value] of Object.entries(values))if(localStorage.getItem(key)===null)localStorage.setItem(key,value);},options.storage);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname.startsWith('/api/native-agent/git/')||url.pathname.endsWith('/git'))requests.push(request.method()+' '+url.pathname+url.search);
   if(options.gitApi&&url.pathname.endsWith('/git')){
    const response=await options.gitApi.inject({method:'GET',url:url.pathname+url.search});
    return route.fulfill({status:response.statusCode,contentType:'application/json',body:response.body});
   }
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   let body=reply?.body;
   if(url.pathname==='/api/native-agent/git/repos'&&options.repos!==undefined){
    if(options.repos===null)return route.fulfill({status:404,contentType:'application/json',body:JSON.stringify({error:{code:'not_found',message:'없음'}})});
    body=options.repos(body);
   }
   // The sub-agent that is still at work has an isolated worktree: its card and the task panel show the chips.
   if(reply&&url.pathname==='/api/native-agent/sessions/'+mainSession){
    const detail=body as {events:Record<string,unknown>[]};
    body={...detail,lastSeq:41,events:[...detail.events,{seq:41,sessionId:workingChild,runId:uuid(824),parentRunId:uuid(820),role:'task',type:'run.worktree',at:new Date(Date.now()-60_000).toISOString(),
     payload:{mode:'git',state:'active',branch:'agentos/slow-tests-00000824',dir:'/Users/owner/Library/Application Support/AgentOS/worktrees/afterglow/00000824',repo:'/Users/owner/code/afterglow',base:'3f2a1b9c0d1e',snapshot:false,files:3,insertions:42,deletions:7,commits:[{sha:'aaaaaaaaaaaa',subject:'느린 테스트 표시'},{sha:'bbbbbbbbbbbb',subject:'타임아웃 조정'}]}}]};
   }
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820${mobile?'&mobile=1':''}`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  if(!mobile){await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-w',value+'px'),width);await page.waitForTimeout(100);}
  return {page,requests};
 }
 /** A narrow window (and the mobile shell) shows the list as a sheet over the conversation, behind ☰. */
 async function showList(page:Page){
  const toggle=page.locator('.chat-list-toggle:visible');
  if(await toggle.count())await toggle.first().click();
  await page.locator('.chat-sidebar .chat-row').first().waitFor({state:'visible'});
  await page.waitForTimeout(250);
  // The sheet slides in: on a busy computer it still moves after the pause, and positions read one after the other would not match.
  await expect.poll(async()=>{const x=async()=>(await page.locator('.chat-sidebar').boundingBox())?.x,before=await x();await page.waitForTimeout(120);return before!==undefined&&before===await x();},{timeout:10_000}).toBe(true);
 }
 type Box={left:number;right:number;top:number;bottom:number};
 /** Every row of the section: what it shows, where its parts are, and anything drawn outside it. */
 const measure=(page:Page)=>page.locator('.chat-repos .chat-repo-row').evaluateAll(rows=>rows.map(row=>{
  const box=(node:Element|null)=>{if(!node)return null;const rect=node.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom};};
  const text=(selector:string)=>row.querySelector(selector)?.textContent??null,branch=row.querySelector('.chat-repo-branch') as HTMLElement|null,marks=row.querySelector('.chat-repo-marks');
  const color=(selector:string)=>{const node=row.querySelector(selector);return node?getComputedStyle(node).color:null;};
  return {tree:row.getAttribute('data-tree')==='true',name:text('.chat-repo-name'),branch:branch?.textContent??null,branchCut:branch?branch.scrollWidth>branch.clientWidth:false,
   avatar:text('.chat-repo-avatar'),tone:row.querySelector('.chat-repo-avatar')?.getAttribute('data-tone')??null,avatarColor:row.querySelector('.chat-repo-avatar')?getComputedStyle(row.querySelector('.chat-repo-avatar')!).backgroundColor:null,
   ahead:text('.chat-repo-ahead'),behind:text('.chat-repo-behind'),dirty:row.querySelector('.chat-repo-dirty')!==null,warn:row.querySelector('.chat-repo-warn')!==null,
   aheadColor:color('.chat-repo-ahead'),behindColor:color('.chat-repo-behind'),icon:row.querySelector('.chat-repo-main>svg.chat-repo-branch-icon')!==null,agent:row.querySelector('.chat-repo-agent')?.getAttribute('aria-label')??null,
   fold:row.querySelector('.chat-repo-fold')?.getAttribute('aria-expanded')??null,
   row:box(row)!,nameBox:box(row.querySelector('.chat-repo-name'))!,branchBox:box(branch),marksBox:marks&&marks.childElementCount?box(marks):null,foldBox:box(row.querySelector('.chat-repo-fold')),avatarBox:box(row.querySelector('.chat-repo-avatar')),agentBox:box(row.querySelector('.chat-repo-agent')),
   outside:[...row.querySelectorAll('*')].filter(node=>{const rect=node.getBoundingClientRect(),own=row.getBoundingClientRect();return rect.width>0&&(rect.left<own.left-0.5||rect.right>own.right+0.5);}).map(node=>node.className.toString()||node.tagName)};
 }));
 /** Text whose contrast against the surface behind it is below 4.5:1, under `selector` (the letter avatars carry their own fill). */
 const lowContrast=(page:Page,selector:string)=>page.evaluate(scope=>{
  const parse=(value:string)=>{const match=/rgba?\(([^)]+)\)/.exec(value);if(!match)return null;const parts=match[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
  const luminance=(c:{r:number;g:number;b:number})=>{const f=(v:number)=>{const s=v/255;return s<=0.03928?s/12.92:((s+0.055)/1.055)**2.4;};return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);};
  const surface=(node:Element|null):{r:number;g:number;b:number}=>{for(let at=node;at;at=at.parentElement){const bg=parse(getComputedStyle(at).backgroundColor);if(bg&&bg.a>0.95)return bg;}return {r:255,g:255,b:255};};
  const found:string[]=[];
  for(const host of document.querySelectorAll(scope))for(const node of host.querySelectorAll('*')){
   const own=[...node.childNodes].some(child=>child.nodeType===3&&child.textContent!.trim());
   if(!own||!(node as HTMLElement).offsetParent)continue;
   const fg=parse(getComputedStyle(node).color);if(!fg)continue;
   const a=luminance(fg),b=luminance(surface(node)),ratio=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
   if(ratio<4.5)found.push((node.className.toString()||node.tagName)+' "'+node.textContent!.trim().slice(0,20)+'" '+ratio.toFixed(2));
  }
  return found;
 },selector);
 const near=(a:number,b:number,tolerance=0.75)=>Math.abs(a-b)<=tolerance;
 const green=(color:string|null)=>{const [r,g,b]=(color??'').match(/\d+/g)!.map(Number) as [number,number,number];return g>r&&g>b;};
 const red=(color:string|null)=>{const [r,g,b]=(color??'').match(/\d+/g)!.map(Number) as [number,number,number];return r>g&&r>b;};

 for(const scheme of ['light','dark'] as const)it(`groups by computer; repository and worktree rows with avatar, branch, ↑ ↓ and the dot; folds; a row opens the panel (${scheme}, 1200px)`,async()=>{
  const {page,requests}=await open(1200,scheme);
  expect(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))).toBe(scheme);
  const section=page.locator('.chat-sidebar .chat-repos');
  await section.locator('.chat-repo-row').first().waitFor();
  await page.mouse.move(2,2);await page.waitForTimeout(200);
  // Under the session list, above the footer, inside the sidebar.
  const place=await page.evaluate(()=>{const box=(selector:string)=>{const rect=document.querySelector(selector)!.getBoundingClientRect();return {top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right};};return {list:box('.chat-sidebar>ul'),section:box('.chat-repos'),footer:box('.chat-sidebar>footer'),sidebar:box('.chat-sidebar')};});
  expect(place.section.top).toBeGreaterThanOrEqual(place.list.bottom-0.5);expect(place.section.bottom).toBeLessThanOrEqual(place.footer.top+0.5);
  expect(place.section.left).toBeGreaterThanOrEqual(place.sidebar.left-0.5);expect(place.section.right).toBeLessThanOrEqual(place.sidebar.right+0.5);
  // The session list keeps most of the column.
  expect(place.section.bottom-place.section.top).toBeLessThanOrEqual((place.sidebar.bottom-place.sidebar.top)*0.45);
  const head=section.locator('.chat-repos-toggle');
  expect((await head.innerText()).replace(/\s+/g,' ').trim()).toBe('저장소 5');
  expect(await head.getAttribute('aria-expanded')).toBe('true');
  // Computers as groups, in the server's order; one that cannot be reached says so and lists nothing.
  expect(await section.locator('.chat-repo-host').evaluateAll(nodes=>nodes.map(node=>node.textContent))).toEqual(['이 컴퓨터','mac-mini-builder','개발 서버연결 안 됨']);
  expect(await section.getByRole('group').evaluateAll(nodes=>nodes.map(node=>[node.getAttribute('aria-labelledby')!==null,node.querySelectorAll('.chat-repo-row:not([data-tree])').length]))).toEqual([[true,3],[true,2],[true,0]]);
  const rows=await measure(page),repos=rows.filter(row=>!row.tree),trees=rows.filter(row=>row.tree);
  expect(repos.map(row=>[row.avatar,row.name,row.branch])).toEqual([['P','palimpsest','docs/0329-deploy-evidence-and-release-checklist-with-a-long-branch-name'],['A','afterglow','dev'],['A','agentos-next','폴더 · git 아님'],['O','openstack-afterglow','7c1d2e3f'],['I','infra-notes','main']]);
  // The avatar: one letter on a fill picked from the name (the same name always the same fill; white on it reads).
  for(const row of repos){expect(row.tone,row.name!).toMatch(/^[0-7]$/);expect(row.avatarBox!.right-row.avatarBox!.left).toBeCloseTo(18,0);}
  expect(new Set(repos.map(row=>row.avatarColor)).size).toBeGreaterThanOrEqual(3);
  // A long branch is cut with an ellipsis; the name stays whole.
  expect(repos[0]!.branchCut).toBe(true);expect(repos[1]!.branchCut).toBe(false);
  // ↑ ahead in green, ↓ behind in red, a dot for uncommitted work — and nothing for a clean, even branch.
  expect(repos.map(row=>[row.ahead,row.behind,row.dirty])).toEqual([[null,null,false],['↑9',null,true],[null,null,false],[null,null,true],[null,'↓2',false]]);
  expect(green(repos[1]!.aheadColor)).toBe(true);expect(red(repos[4]!.behindColor)).toBe(true);
  // Worktrees under their repository: the branch glyph, the sub-agent's task as the name, ↑ ↓, and a link to its session.
  expect(trees.map(row=>[row.icon,row.name,row.branch,row.ahead,row.behind,row.dirty,row.warn,row.agent])).toEqual([
   [true,'reader-membership','feat/reader-membership-pricing','↑1','↓8',false,false,null],
   [true,'통합 테스트 결과 분석','agentos/slow-tests-00000824','↑2','↓3',true,false,'하위 에이전트 세션 열기: 통합 테스트 결과 분석'],
   [true,'afterglow-old','spike/old',null,null,false,true,null],
   [true,'통합 테스트 전체 실행','복사본','↑4',null,false,false,'하위 에이전트 세션 열기: 통합 테스트 전체 실행']]);
  expect(green(trees[0]!.aheadColor)).toBe(true);expect(red(trees[0]!.behindColor)).toBe(true);
  for(const row of rows){
   expect(row.outside,row.name!).toEqual([]);
   // Name, branch and marks in that order without overlapping; the marks end at the row's right end (before the session link).
   if(row.branchBox)expect(row.nameBox.right,row.name!).toBeLessThanOrEqual(row.branchBox.left+0.5);
   if(row.marksBox){expect(row.branchBox!.right,row.name!).toBeLessThanOrEqual(row.marksBox.left+0.5);expect(row.marksBox.right,row.name!).toBeLessThanOrEqual((row.agentBox?.left??row.row.right)+0.5);}
  }
  // One column for the marks on the repository rows; names start at one x (the chevron slot is fixed).
  const marked=repos.filter(row=>row.marksBox);
  for(const row of marked)expect(near(row.marksBox!.right,marked[0]!.marksBox!.right),row.name!).toBe(true);
  for(const row of repos)expect(near(row.avatarBox!.left,repos[0]!.avatarBox!.left),row.name!).toBe(true);
  expect(repos.map(row=>row.fold)).toEqual([null,'true','true',null,null]);
  for(const row of repos.filter(item=>item.foldBox))expect(row.foldBox!.right).toBeLessThanOrEqual(row.avatarBox!.left+0.5);
  // Worktree rows are indented under their repository.
  for(const row of trees)expect(row.nameBox.left).toBeGreaterThan(repos[0]!.avatarBox!.left);
  expect(await lowContrast(page,'.chat-repos')).toEqual([]);
  expect(await page.evaluate(()=>{const node=document.querySelector('.chat-sidebar')!;return node.scrollWidth<=node.clientWidth;})).toBe(true);
  await page.screenshot({path:`${shots}/${scheme}-1200-sidebar.png`,clip:(await page.locator('.chat-sidebar').boundingBox())!});

  // A repository's chevron folds its worktrees (click, ←/→ on the row); the choice is remembered.
  const afterglow=section.locator('.chat-repo-row:not([data-tree])').nth(1),chevron=afterglow.locator('.chat-repo-fold');
  expect(await chevron.getAttribute('aria-label')).toBe('afterglow의 워크트리 3개 접기');
  expect(await chevron.getAttribute('aria-controls')).toBe(await section.locator('.chat-repo-trees').first().getAttribute('id'));
  await chevron.click();
  expect(await chevron.getAttribute('aria-expanded')).toBe('false');expect(await section.locator('.chat-repo-row[data-tree]').count()).toBe(1);
  await afterglow.locator('.chat-repo-main').focus();await page.keyboard.press('ArrowRight');
  expect(await chevron.getAttribute('aria-expanded')).toBe('true');expect(await section.locator('.chat-repo-row[data-tree]').count()).toBe(4);
  await page.keyboard.press('ArrowLeft');
  expect(await chevron.getAttribute('aria-expanded')).toBe('false');
  expect(JSON.parse((await page.evaluate(()=>localStorage.getItem('agentos.chat.repos')))!)).toEqual({open:true,folded:['0202020202020202']});
  await chevron.click();

  // The row opens the side panel's 저장소 view: where it stands, changed files with +/−, the first file's diff, commits, worktrees.
  await afterglow.locator('.chat-repo-main').click();
  const panel=page.locator('#chat-side-panel');
  await panel.locator('.chat-repo-panel .chat-changes-pre').waitFor();
  expect((await panel.locator('.chat-side-title').innerText()).trim()).toBe('저장소');
  expect(await afterglow.locator('.chat-repo-main').getAttribute('aria-current')).toBe('true');
  expect(await panel.locator('.chat-repo-card-title strong').innerText()).toBe('afterglow');
  expect(await panel.locator('.chat-repo-chips .chat-repo-chip').allInnerTexts()).toEqual(['dev','↑9 앞섬','미커밋 4']);
  expect(await panel.locator('.chat-repo-modes button').evaluateAll(nodes=>nodes.map(node=>[node.textContent,node.getAttribute('aria-pressed')]))).toEqual([['작업 중 변경','true'],['origin/dev 대비','false']]);
  expect(await panel.locator('.chat-changes-files li').count()).toBe(3);
  expect((await panel.locator('.chat-changes-files li').first().innerText()).replace(/\s+/g,' ')).toContain('+42 −7');
  expect(await panel.locator('.chat-changes-diff-title').innerText()).toBe('apps/web/src/reader/membership-pricing-table-with-a-long-file-name.tsx');
  expect(await panel.locator('.chat-diff-line[data-kind="add"]').count()).toBe(3);expect(await panel.locator('.chat-diff-line[data-kind="del"]').count()).toBe(1);
  expect(await panel.locator('.chat-repo-commits li').count()).toBe(6);
  expect(await panel.locator('.chat-repo-commits li[data-unpushed]').count()).toBe(3);
  expect(await panel.locator('.chat-repo-tree-list li').count()).toBe(3);
  // Read only: the view has no control that changes the repository.
  for(const label of await panel.locator('.chat-repo-panel button').allInnerTexts())expect(label).not.toMatch(/커밋하기|푸시|가져오기|병합|되돌리기|체크아웃|삭제|pull|push|fetch|commit|merge|reset/i);
  expect(requests.filter(line=>!line.startsWith('GET '))).toEqual([]);
  // The long diff line scrolls inside its box; the panel itself has no horizontal scroll.
  expect(await page.evaluate(()=>{const body=document.querySelector('#chat-side-panel .chat-panel-body')!,pre=document.querySelector('#chat-side-panel .chat-changes-pre')!;return [body.scrollWidth<=body.clientWidth,pre.scrollWidth>pre.clientWidth];})).toEqual([true,true]);
  expect(await lowContrast(page,'#chat-side-panel .chat-repo-panel')).toEqual([]);
  await page.screenshot({path:`${shots}/${scheme}-1200-panel.png`});
  // Another file, then everything against the upstream.
  await panel.locator('.chat-changes-files button',{hasText:'checkout.ts'}).click();
  await expect.poll(()=>panel.locator('.chat-changes-diff-title').innerText()).toBe('apps/api/src/billing/checkout.ts');
  await panel.getByText('diff가 커서 잘렸습니다.').waitFor();
  await panel.getByRole('button',{name:'origin/dev 대비'}).click();
  await expect.poll(()=>panel.locator('.chat-changes-files li').count()).toBe(6);
  await expect.poll(()=>panel.locator('.chat-repo-commits li').count()).toBe(3);
  expect(requests.some(line=>line.includes('/0202020202020202/diff?base=origin%2Fdev'))).toBe(true);
  expect(requests.some(line=>line.includes('/0202020202020202/log?base=origin%2Fdev'))).toBe(true);
  await panel.locator('.chat-changes-files button',{hasText:'plans.png'}).click();
  await panel.getByText('바이너리 파일이라 내용을 보이지 않습니다.').waitFor();
  await page.screenshot({path:`${shots}/${scheme}-1200-panel-compare.png`,clip:(await panel.boundingBox())!});

  // A worktree from the panel's list, then the sub-agent's worktree from the sidebar: read against the commit it started from.
  await panel.getByRole('button',{name:'origin/dev 대비'}).waitFor();
  await section.locator('.chat-repo-row[data-tree]').nth(1).locator('.chat-repo-main').click();
  await expect.poll(()=>panel.locator('.chat-repo-card-title strong').innerText()).toBe('통합 테스트 결과 분석');
  expect(await panel.locator('.chat-repo-chips .chat-repo-chip').allInnerTexts()).toEqual(['agentos/slow-tests-00000824','↑2 앞섬','↓3 뒤처짐','미커밋 3']);
  expect(await panel.locator('.chat-repo-modes button[aria-pressed="true"]').innerText()).toBe('기준 3f2a1b9 대비');
  await page.screenshot({path:`${shots}/${scheme}-1200-panel-worktree.png`,clip:(await panel.boundingBox())!});
  // The refresh button asks the server to read again now.
  const before=requests.filter(line=>line==='GET /api/native-agent/git/repos?refresh=1').length;
  await section.getByRole('button',{name:'저장소 상태 새로 고침'}).click();
  await expect.poll(()=>requests.filter(line=>line==='GET /api/native-agent/git/repos?refresh=1').length).toBe(before+1);
  // The section folds to its heading, and stays folded after a reload.
  await head.click();
  expect(await head.getAttribute('aria-expanded')).toBe('false');expect(await section.locator('.chat-repo-row').count()).toBe(0);
  await page.screenshot({path:`${shots}/${scheme}-1200-folded.png`,clip:(await page.locator('.chat-sidebar').boundingBox())!});
  await page.reload();
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  await page.locator('.chat-repos .chat-repos-toggle').waitFor();
  expect(await page.locator('.chat-repos .chat-repos-toggle').getAttribute('aria-expanded')).toBe('false');
  expect(await page.locator('.chat-repos .chat-repo-row').count()).toBe(0);
  // The panel came back with the row it showed.
  await expect.poll(()=>page.locator('#chat-side-panel .chat-repo-card-title strong').innerText()).toBe('통합 테스트 결과 분석');
  await page.close();
 },120_000);

 it('renders the real session API: changes against the child checkout HEAD, not its copy baseline or parent',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'changes-browser-')),repo=join(dir,'child'),app=Fastify();
  let page:Page|undefined;
  try{
   mkdirSync(repo);mkdirSync(join(repo,'src'));
   const git=(...args:string[])=>execFileSync('git',['-c','user.name=Fake Test','-c','user.email=fake@example.test',...args],{cwd:repo,env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
   git('init','-q','-b','child-branch');
   const write=(name:string,text:string)=>writeFileSync(join(repo,name),text+'\n');
   write('src/edit','before edit');write('gone','deleted file');write('old-name','renamed file');write('clean','unchanged');
   git('add','.');git('commit','-qm','child checkpoint');git('mv','old-name','new-name');git('rm','-q','gone');
   write('src/edit','after edit');write('src/staged','staged');git('add','src/staged');write('new','untracked file');
   // Placement is injected; every status row, count and patch comes from the real owner route and git process.
   registerGitRepoRoutes(app,{agent:{options:{workspaceRoot:dir},getSession:async(id:string)=>({parentSessionId:id===workingChild?mainSession:null}),
    worktrees:{get:async(id:string)=>id===workingChild?{dir:repo,cwd:join(repo,'src'),mode:'copy',state:'active',gitDir:join(dir,'sidecar'),base:'old-base'}:null},db:{sql:async()=>[]}} as never,
    auth:{ownerPrincipal:async()=>({kind:'owner',id:'owner:test',permissions:['*'],prefixes:[]})} as never});
   ({page}=await open(1200,'light',{gitApi:app}));
   for(const history of await page.locator('.chat-run-history:not([open]) > summary').all())await history.click();
  const folded=page.locator('.chat-work-head[aria-expanded="false"]');while(await folded.count())await folded.first().click();
   await page.locator('.chat-thread-slot .chat-worktree-line').first().click();
   const panel=page.locator('#chat-side-panel');await panel.getByText('child-branch',{exact:true}).waitFor();
   expect(await panel.locator('.chat-repo-card-title small').getAttribute('title')).toBe(join(repo,'src'));
   expect(await panel.innerText()).toContain('child checkpoint');await page.getByRole('button',{name:'변경 사항 5개',exact:true}).waitFor();
   const labels=await panel.locator('.chat-changes-file').allTextContents();expect(labels.sort()).toEqual(['A staged','D gone','M edit','R new-name','?? new'].map(label=>label.replace(' ','')).sort());
   const renamed=panel.getByRole('button',{name:/new-name/});await renamed.click();await panel.locator('.chat-changes-pre').getByText('rename from old-name',{exact:true}).waitFor();
   await panel.getByRole('button',{name:/edit/}).click();await panel.locator('.chat-changes-pre').getByText('+after edit',{exact:true}).waitFor();
   const folder=panel.locator('.chat-file-folder',{hasText:'src/'});await folder.locator('summary').click();expect(await folder.getByRole('button',{name:/edit/}).isVisible()).toBe(false);
  }finally{await page?.close();await app.close();rmSync(dir,{recursive:true,force:true});}
 },60_000);

 for(const scheme of ['light','dark'] as const)for(const mobile of [false,true])it(`session changes follow the child, ${scheme} ${mobile?'420px':'wide'}`,async()=>{
  const {page}=await open(mobile?420:1200,scheme,{mobile});
  const panel=page.locator('#chat-side-panel'),toggle=page.getByRole('button',{name:/^변경 사항 3개$/});
  page.setDefaultTimeout(6000);await toggle.waitFor();
  if(await toggle.getAttribute('aria-pressed')==='true')await toggle.click();
  for(const history of await page.locator('.chat-run-history:not([open]) > summary').all())await history.click();
  const folded=page.locator('.chat-work-head[aria-expanded="false"]');while(await folded.count())await folded.first().click();
  expect(await page.locator('.chat-worktree').getByText('diff 보기').count()).toBe(0);
  const chips=page.locator('.chat-thread-slot .chat-worktree-line').first();
  await chips.click();await panel.getByText('fix/tests',{exact:true}).waitFor();
  expect(await page.locator('.chat-crumb').count()).toBeGreaterThan(0);
  expect(await panel.getByText('최근 커밋',{exact:false}).first().evaluate(el=>el.closest('details')?.open)).toBe(false);
  await panel.getByRole('button',{name:/checkout.ts/}).click();await panel.locator('.chat-changes-pre').getByText(/diff --git.*checkout.ts/).waitFor();
  expect(await panel.locator('.chat-file-folder').count()).toBeGreaterThan(1);
  expect(await panel.locator('.chat-panel-body').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  if(mobile)expect((await panel.boundingBox())!.width).toBeGreaterThanOrEqual(419);
  await page.screenshot({path:`${shots}/changes-${scheme}-${mobile?'420':'1200'}.png`,clip:mobile?(await panel.boundingBox())!:(await page.locator('.agent-chat').boundingBox())!});
  if(mobile)await panel.getByRole('button',{name:'사이드 패널 닫기'}).click();
  await page.locator('.chat-crumb').click();
  if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
  await panel.getByText('main',{exact:true}).first().waitFor();
  if(mobile)await panel.getByRole('button',{name:'사이드 패널 닫기'}).click();
  await page.getByRole('button',{name:/^태스크/}).first().click();
  await page.locator('#chat-side-panel .chat-task').filter({hasText:'통합 테스트 전체를'}).first().click();
  await panel.getByText('git 저장소가 아닙니다 — 복사본의 원본과 비교').waitFor();await panel.getByText('+guide',{exact:true}).waitFor();
  await page.close();
 },90_000);
 it('the session link of a sub-agent\'s worktree opens that sub-agent\'s session; its card shows ↓ behind and uncommitted work',async()=>{
  const {page}=await open(1200,'light');
  const section=page.locator('.chat-sidebar .chat-repos');
  await section.locator('.chat-repo-row').first().waitFor();
  // The card of the sub-agent at work (in the conversation and in the task panel): branch, ↑ commits, files, and from the repository list ↓ and the dot.
  await page.getByRole('button',{name:/^태스크/}).first().click();
  const chips=page.locator('#chat-side-panel .chat-worktree-chip');
  await chips.first().waitFor();
  await expect.poll(()=>chips.evaluateAll(nodes=>nodes.map(node=>[node.getAttribute('data-kind'),node.textContent!.replace(/\s+/g,' ').trim()]))).toEqual([['branch','agentos/slow-tests-00000824'],['commits','↑2 커밋'],['files','3파일 +42 −7'],['behind','↓3 뒤처짐'],['dirty','미커밋 3'],['base','기준 3f2a1b9']]);
  expect(await lowContrast(page,'#chat-side-panel .chat-worktree')).toEqual([]);
  // A long list never squeezes a row that scrolls sideways (the tabs of a project's conversation) to nothing.
  const rowHeight=await page.locator('#chat-side-panel .chat-panel-body').evaluate(body=>{
   const row=document.createElement('div'),tall=document.createElement('div');row.style.overflowX='auto';row.textContent='탭';tall.style.height='3000px';
   body.append(row,tall);const height=row.getBoundingClientRect().height;row.remove();tall.remove();return height;
  });
  expect(rowHeight).toBeGreaterThan(12);
  // Narrow panel: chips wrap instead of shrinking over their text, and model and numbers are not cut.
  for(const panelWidth of [260,320]){
   const cut=await page.locator('#chat-side-panel').evaluate((node,value)=>{
    const tasks=node.querySelector<HTMLElement>('.chat-tasks')!;tasks.style.width=value+'px';
    const out=[...tasks.querySelectorAll<HTMLElement>('.chat-worktree-chip,.chat-worktree-line,.chat-task-stats,.chat-task-model')]
     .filter(item=>item.dataset.kind!=='branch'&&item.scrollWidth>item.clientWidth+1&&getComputedStyle(item).display!=='inline').map(item=>item.className+' '+item.textContent);
    const chips=tasks.querySelectorAll('.chat-worktree-chip').length;tasks.style.width='';return {out,chips};
   },panelWidth);
   expect(cut.chips).toBeGreaterThan(3);expect(cut.out,panelWidth+'px').toEqual([]);
  }
  // Read again when the list refresh replaced the chip meanwhile (a detached node has no colour).
  await expect.poll(async()=>{const color=await page.locator('#chat-side-panel .chat-worktree-chip[data-kind="behind"]').evaluate(node=>getComputedStyle(node).color);return color?red(color):null;},{timeout:10_000}).toBe(true);
  await page.screenshot({path:`${shots}/light-1200-card-chips.png`,clip:(await page.locator('#chat-side-panel').boundingBox())!});
  // The robot button on the worktree row goes to the sub-agent's session (a sub-session: read only).
  const link=section.getByRole('button',{name:'하위 에이전트 세션 열기: 통합 테스트 결과 분석'});
  const box=(await link.boundingBox())!;expect(box.width).toBeGreaterThanOrEqual(22);
  await link.click();
  await page.locator('.chat-readonly').waitFor();
  expect(await page.locator('.chat-sidebar .chat-thread[aria-current="true"] .chat-thread-title').innerText()).toBe('통합 테스트 결과 분석');
  await page.close();
 },120_000);

 for(const scheme of ['light','dark'] as const)it(`a 420px window: the section is in the list sheet, a row closes the sheet and opens the panel over the conversation (${scheme})`,async()=>{
  const {page}=await open(420,scheme);
  await showList(page);
  const section=page.locator('.chat-sidebar .chat-repos');
  await section.locator('.chat-repo-row').first().waitFor();
  const rows=await measure(page),sheet=(await page.locator('.chat-sidebar').boundingBox())!;
  expect(rows.filter(row=>!row.tree).length).toBe(5);
  for(const row of rows){
   expect(row.outside,row.name!).toEqual([]);
   expect(row.row.left).toBeGreaterThanOrEqual(sheet.x-0.5);expect(row.row.right).toBeLessThanOrEqual(sheet.x+sheet.width+0.5);
   if(row.branchBox)expect(row.nameBox.right,row.name!).toBeLessThanOrEqual(row.branchBox.left+0.5);
   if(row.marksBox)expect(row.marksBox.right,row.name!).toBeLessThanOrEqual((row.agentBox?.left??row.row.right)+0.5);
   // The name is never squeezed away by a long branch.
   expect(row.nameBox.right-row.nameBox.left,row.name!).toBeGreaterThanOrEqual(30);
  }
  expect(await lowContrast(page,'.chat-repos')).toEqual([]);
  await page.screenshot({path:`${shots}/${scheme}-420-sidebar.png`});
  await section.locator('.chat-repo-row:not([data-tree])').nth(1).locator('.chat-repo-main').click();
  const panel=page.locator('#chat-side-panel');
  await panel.locator('.chat-repo-panel .chat-changes-pre').waitFor();
  await page.waitForTimeout(300);
  // The sheet is gone and the panel covers the conversation, inside the window, without a horizontal scroll.
  expect(await page.locator('.agent-chat').getAttribute('data-list')).toBe('closed');
  const frame=(await page.locator('#audit-window').boundingBox())!,side=(await panel.boundingBox())!;
  expect(side.x).toBeGreaterThanOrEqual(frame.x-0.5);expect(side.x+side.width).toBeLessThanOrEqual(frame.x+frame.width+0.5);
  expect(await page.evaluate(()=>{const body=document.querySelector('#chat-side-panel .chat-panel-body')!;return [body.scrollWidth<=body.clientWidth,[...document.querySelectorAll('#chat-side-panel .chat-repo-panel *')].filter(node=>{const rect=node.getBoundingClientRect(),own=document.querySelector('#chat-side-panel')!.getBoundingClientRect();return rect.width>0&&!node.closest('.chat-changes-pre')&&(rect.left<own.left-0.5||rect.right>own.right+0.5);}).map(node=>node.className.toString()||node.tagName)];})).toEqual([true,[]]);
  expect(await lowContrast(page,'#chat-side-panel .chat-repo-panel')).toEqual([]);
  await page.screenshot({path:`${shots}/${scheme}-420-panel.png`});
  await page.keyboard.press('Escape');
  await expect.poll(()=>panel.isVisible()).toBe(false);
  await page.close();
 },120_000);

 it('the mobile shell (390px): finger-sized rows and controls',async()=>{
  const {page}=await open(390,'light',{mobile:true});
  await showList(page);
  const section=page.locator('.chat-sidebar .chat-repos');
  await section.locator('.chat-repo-row').first().waitFor();
  const sizes=await page.evaluate(()=>({rows:[...document.querySelectorAll('.chat-repos .chat-repo-main')].map(node=>node.getBoundingClientRect().height),controls:[...document.querySelectorAll('.chat-repos :is(.chat-repo-fold,.chat-repo-agent,.chat-repos-refresh)')].map(node=>{const rect=node.getBoundingClientRect();return Math.min(rect.width,rect.height);})}));
  expect(Math.min(...sizes.rows)).toBeGreaterThanOrEqual(40);expect(Math.min(...sizes.controls)).toBeGreaterThanOrEqual(32);
  for(const row of await measure(page)){expect(row.outside,row.name!).toEqual([]);if(row.agentBox&&row.marksBox)expect(row.marksBox.right).toBeLessThanOrEqual(row.agentBox.left+0.5);}
  await page.screenshot({path:`${shots}/mobile-390.png`});
  await page.close();
 },120_000);

 it('no repository, or a server without the route: the section is not shown at all',async()=>{
  for(const repos of [(body:unknown)=>({...(body as object),repos:[]}),null]){
   const {page,requests}=await open(1200,'light',{repos});
   await page.locator('.chat-sidebar .chat-row').first().waitFor();
   await expect.poll(()=>requests.length).toBeGreaterThan(0);
   await page.waitForTimeout(300);
   expect(await page.locator('.chat-repos').count()).toBe(0);
   // The session list and the footer are as before.
   expect(await page.locator('.chat-sidebar>footer').isVisible()).toBe(true);
   await page.close();
  }
 },120_000);

 it('refreshes the active child at ten seconds only while its changes panel is open and visible',async()=>{
  const {page,requests}=await open(1200,'light',{clock:true});
  await page.getByRole('button',{name:/^태스크/}).first().click();
  await page.locator('#chat-side-panel .chat-worktree-line').click();
  await page.locator('#chat-side-panel .chat-changes-pre').waitFor();
  const reads=()=>requests.filter(line=>line==='GET /api/native-agent/sessions/'+workingChild+'/git').length;
  const before=reads();await page.clock.runFor(10_500);await expect.poll(reads).toBeGreaterThan(before);
  await page.getByRole('button',{name:'사이드 패널 닫기'}).click();const closed=reads();await page.clock.runFor(22_000);expect(reads()).toBe(closed);
  await page.getByRole('button',{name:/^변경 사항/}).click();await page.locator('#chat-side-panel .chat-changes-pre').waitFor();
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'hidden'});document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('visibilitychange'));});
  const hidden=reads();await page.clock.runFor(22_000);expect(reads()).toBe(hidden);await page.close();
 },60_000);
 it('reads the list again every 30 s while the tab shows, not while it is hidden',async()=>{
  const {page,requests}=await open(1200,'light',{clock:true});
  await page.locator('.chat-repos .chat-repo-row').first().waitFor();
  const lists=()=>requests.filter(line=>line==='GET /api/native-agent/git/repos').length;
  const first=lists();expect(first).toBeGreaterThanOrEqual(1);
  await page.clock.runFor(29_000);
  expect(lists()).toBe(first);
  await page.clock.runFor(2_000);
  await expect.poll(lists).toBe(first+1);
  await page.clock.runFor(30_500);
  await expect.poll(lists).toBe(first+2);
  // Hidden: nothing is asked however long it stays so.
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'hidden'});Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('visibilitychange'));});
  const hidden=lists();
  await page.clock.runFor(95_000);
  await page.waitForTimeout(300);
  expect(lists()).toBe(hidden);
  await page.close();
 },120_000);
});
