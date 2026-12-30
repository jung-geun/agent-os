import {projectList} from './projects-ui-fixtures.ts';
import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,type Browser,type Page} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,tarsusNewChat,tarsusNewProject,tarsusProjectAnswer,tarsusProjectList,tarsusProjects,tarsusShowList,uuid} from './ui-window-audit-fixtures.ts';

const root=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.TARSUS_PROJECT_SHOTS??join(root,'.agentos','shots');
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
const group1=tarsusProjects[0]!,group2=tarsusProjects[1]!,discord='#release-planning';

const longCategory='ReleaseEngineeringWithNoBreaks'.repeat(5),longPath='/work/'+('very-long-source-path'.repeat(25)),planVersion='a'.repeat(64);
const testProject=projectList.items[0]!;

describe.skipIf(!chrome)('tarsus-project sidebar in Chrome',()=>{
 let browser:Browser,server:ViteDevServer,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-project-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  mkdirSync(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,scheme:'light'|'dark',mobile=false,failFirstStart=false,path='/task-console'){
  const page=await browser.newPage({viewport:{width:mobile?width:Math.max(1280,width),height:mobile?844:960},isMobile:mobile,hasTouch:mobile,colorScheme:scheme,locale:'ko-KR',reducedMotion:'reduce'});
  await page.addInitScript(theme=>localStorage.setItem('agent-os.color-scheme.v1',theme),scheme);
  const list:{items:(typeof tarsusProjectList.items[number]|typeof tarsusNewChat)[];sidebar:typeof tarsusProjectList.sidebar}=structuredClone(tarsusProjectList);
  const changes:{method:string;path:string;payload:unknown}[]=[],errors:string[]=[];
  const testProjects={...projectList,items:projectList.items.map((project,index)=>({...project,category:longCategory,categoryKey:'category-'+index}))};
  const suggestions={workDir:longPath,repository:'https://example.invalid/'+longPath};
  let settings:Record<string,unknown>={name:testProject.name,defaults:{environment:{kind:'local'},preferredHarness:'antigravity'},suggestions};
  let pending=true;
  const messenger={key:'discord:bot:guild:channel',platform:'discord',name:'release-alpha',category:longCategory,teamId:'guild',channelId:'channel',present:true,optedOut:false,conflict:null,projectId:null};
  const discovery=()=>({state:pending?'pending':'active',undoable:!pending,channels:[{...messenger,projectId:pending?null:testProject.id}],preview:pending?{
   version:planVersion,items:[{...messenger,action:'create',projectName:messenger.name,workDir:longPath,sessions:[{id:testProject.sessionId,title:'History already in this channel'}]}],
  }:null});
  const ids=list.sidebar.groups as Record<string,string>;
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),{pathname,searchParams}=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({contentType:'text/event-stream',body:'retry: 600000\n\n'});
   let result=tarsusProjectAnswer(method,pathname,searchParams);
   if(path==='/projects'){
    if(pathname==='/api/projects')result={body:testProjects};
    else if(pathname==='/api/projects/messenger')result={body:discovery()};
    else if(pathname.endsWith('/run-settings'))result={body:settings};
   }
   if(pathname==='/api/native-agent/sessions'&&searchParams.has('projects'))result={body:list};
   if(method!=='GET'){
    const payload=request.postDataJSON();changes.push({method,path:pathname,payload});
    if(path==='/projects'&&pathname==='/api/projects/messenger/approve'){
     pending=false;result={body:discovery()};
    }else if(path==='/projects'&&pathname.endsWith('/run-settings')){
     settings={...payload,suggestions};result={body:settings};
    }else if(method==='PUT'&&pathname==='/api/projects/sidebar/order'){
     const projects=list.sidebar.projects,from=projects.findIndex(item=>item.id===payload.projectId),target=payload.beforeId;
     if(from>=0){const [item]=projects.splice(from,1);projects.splice(projects.findIndex(value=>value.id===target)+(payload.after?1:0),0,item!);}
     result={body:{ok:true}};
    }else if(method==='PUT'&&pathname.startsWith('/api/projects/sidebar/sessions/')){
     const id=pathname.split('/').at(-1)!;
     if(payload.projectId)ids[id]=payload.projectId;else delete ids[id];
     result={body:payload};
    }else if(method==='POST'&&(pathname==='/api/projects'||pathname.startsWith('/api/projects/session/'))){
     if(payload.name==='tarsus-refused')return route.fulfill({status:409,json:{error:{code:'conflict',message:'프로젝트를 만들지 못했습니다.'}}});
     const sessionId=pathname.startsWith('/api/projects/session/')?pathname.split('/').at(-1):undefined;
     const project={...tarsusNewProject,id:sessionId?uuid(31900):tarsusNewProject.id,name:payload.name};
     list.sidebar.projects.push(project);
     if(sessionId)ids[sessionId]=project.id;
     result={status:201,body:project};
    }else if(result&&pathname.endsWith('/sidebar/sessions')){
     if(failFirstStart){failFirstStart=false;return route.fulfill({status:503,json:{error:{code:'test_retry',message:'잠시 뒤 다시 시도하세요.'}}});}
     if(!list.items.some(item=>item.id===tarsusNewChat.id)){
      list.items.unshift(tarsusNewChat);ids[tarsusNewChat.id]=group1.id;
     }
    }
   }
   result??=answer(method,pathname,searchParams);
   return route.fulfill({status:result?.status??(result?200:404),contentType:'application/json',body:JSON.stringify(result?.body??{error:{code:'not_found',message:'tarsus-fixture'}})});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=820${mobile?'&mobile=1':''}`);
  if(path==='/task-console')await tarsusShowList(page);
  return {page,changes,errors};
 }
 const fold=(page:Page)=>page.locator('.chat-project-fold').filter({hasText:group1.name});
 const inside=(page:Page,group=group1)=>page.getByRole('list',{name:group.name+' 대화',exact:true});
 const titles=(page:Page)=>page.locator('.chat-sidebar .chat-thread-title').allTextContents();
 async function menu(page:Page,title:string){await page.getByLabel(title+' 메뉴',{exact:true}).click();return page.getByRole('menu',{name:'대화 관리'});}
 async function assertOne(page:Page,title:string){await expect.poll(async()=>(await titles(page)).filter(item=>item===title).length).toBe(1);}

 it('tarsus-groups once, keeps the sub-agent, recognizes the orchestrator and remembers a keyboard fold on reload',async()=>{
  const {page,errors}=await open(1200,'light');
  try{
   await expect.poll(()=>fold(page).getAttribute('aria-expanded')).toBe('true');
   expect(await inside(page).locator(':scope > li').count()).toBeGreaterThan(0);
   expect(await inside(page).getByRole('img',{name:'프로젝트 오케스트레이터'}).count()).toBe(0);
   expect(await page.getByRole('button',{name:group1.name,exact:true}).count()).toBe(1);
   expect(await page.locator('.chat-project-head').filter({hasText:group1.name}).getByRole('img',{name:/작업 중이거나 답/}).count()).toBe(1);
   expect(await inside(page).locator('.chat-subsessions .chat-row').count()).toBe(1);
   expect(await inside(page).locator(':scope > li > .chat-row .chat-thread-title').allTextContents()).toEqual([
    '2026.12 릴리스 준비와 마이그레이션 롤백 경로 검토','tarsus-이전 대화 1','tarsus-이전 대화 2','tarsus-이전 대화 3','tarsus-이전 대화 4']);
   expect(await page.getByText('tarsus-이전 대화 5',{exact:true}).count()).toBe(0);
   await page.getByRole('button',{name:`${group1.name} 더 보기`}).click();await assertOne(page,'tarsus-이전 대화 5');
   const shown=await titles(page);expect(new Set(shown).size).toBe(shown.length);
   await fold(page).press('ArrowLeft');await expect.poll(()=>fold(page).getAttribute('aria-expanded')).toBe('false');
   await page.reload();await tarsusShowList(page);await expect.poll(()=>fold(page).getAttribute('aria-expanded')).toBe('false');
   await fold(page).press('ArrowRight');await expect.poll(()=>fold(page).getAttribute('aria-expanded')).toBe('true');expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('tarsus-opens the project conversation and reorders with keyboard and drag',async()=>{
  const {page,changes,errors}=await open(1200,'light');
  try{
   await page.getByRole('button',{name:group1.name,exact:true}).click();
   const first=page.getByRole('button',{name:group1.name+' 순서 변경'}),second=page.getByRole('button',{name:group2.name+' 순서 변경'});
   await second.focus();await second.press('ArrowUp');
   await expect.poll(()=>changes.some(item=>item.path==='/api/projects/sidebar/order')).toBe(true);
   await expect.poll(async()=>page.locator('.chat-project-name').first().textContent()).toBe(group2.name);
   // Collapse the lists so the two handles are together, and wait for the source to receive real pointer events.
   await page.getByRole('button',{name:group2.name+' 작업 대화 접기/펼치기'}).press('ArrowLeft');
   await second.evaluate(button=>button.scrollIntoView({block:'center'}));await second.hover();
   await first.hover({trial:true});
   const from=(await second.boundingBox())!,to=(await first.boundingBox())!;
   await page.mouse.move(from.x+from.width/2,from.y+from.height/2);await page.mouse.down();
   await page.mouse.move(to.x+to.width/2,to.y+to.height/2-2,{steps:10});
   await page.mouse.move(to.x+to.width/2,to.y+to.height/2);await page.mouse.up();
   await expect.poll(()=>changes.filter(item=>item.path==='/api/projects/sidebar/order').length).toBe(2);
   await expect.poll(async()=>page.locator('.chat-project-name').first().textContent()).toBe(group1.name);
   await page.reload();await tarsusShowList(page);
   await expect.poll(async()=>page.locator('.chat-project-name').first().textContent()).toBe(group1.name);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('tarsus-creates a project without a folder, moves and removes Discord, then opens a project composer before sending',async()=>{
  const {page,changes,errors}=await open(1200,'light',false,true);
  try{
   const newButton=page.getByRole('button',{name:'＋ 새 프로젝트',exact:true});await newButton.click();
   const create=page.getByRole('dialog',{name:'새 프로젝트'});await create.getByLabel('이름').fill(tarsusNewProject.name);
   expect(await create.getByLabel('작업 폴더').count()).toBe(0);
   expect(await create.locator('input[type=file]').count()).toBe(0);
   await create.getByRole('button',{name:'만들기'}).click();
   await page.locator('.chat-project-name').filter({hasText:tarsusNewProject.name}).waitFor();
   expect(changes.filter(item=>item.path==='/api/projects').map(item=>item.payload)).toEqual([{name:tarsusNewProject.name}]);
   await (await menu(page,discord)).getByRole('menuitem',{name:'프로젝트로 옮기기'}).click();
   const move=page.getByRole('dialog',{name:'프로젝트로 옮기기'});await move.getByLabel('프로젝트',{exact:true}).selectOption(group2.id);
   await move.getByRole('button',{name:'옮기기',exact:true}).click();
   await inside(page,group2).getByText(discord,{exact:true}).waitFor();await assertOne(page,discord);
   await (await menu(page,discord)).getByRole('menuitem',{name:'프로젝트에서 빼기'}).click();
   await expect.poll(()=>inside(page,group2).getByText(discord,{exact:true}).count()).toBe(0);await assertOne(page,discord);
   expect(changes.filter(item=>item.method==='PUT').map(item=>item.payload)).toEqual([{projectId:group2.id},{projectId:null}]);
   const plus=page.getByRole('button',{name:`${group1.name} 새 대화`,exact:true});
   await plus.click();await page.locator('.chat-project-start-error').filter({hasText:'잠시 뒤 다시 시도하세요.'}).waitFor();
   await plus.click();
   await page.locator('.chat-composer').getByText('프로젝트 · '+group1.name,{exact:true}).waitFor();
   expect(await page.getByRole('combobox',{name:'에이전트에게 보낼 지시'}).inputValue({timeout:5000})).toBe('');
   expect(changes.filter(item=>item.path.endsWith('/messages'))).toEqual([]);
   const starts=changes.filter(item=>item.path.endsWith('/sidebar/sessions'));expect(starts).toHaveLength(2);
   expect(starts[0]?.payload).toEqual({key:expect.stringMatching(/^[0-9a-f-]{36}$/)});expect(starts[1]?.payload).toEqual(starts[0]?.payload);expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('tarsus-creates a project from the existing session menu and moves the row once',async()=>{
  const {page,changes,errors}=await open(1200,'light');
  try{
   expect(await page.getByLabel('프로젝트 · '+group1.name+' 메뉴',{exact:true}).count()).toBe(0);
   await (await menu(page,discord)).getByRole('menuitem',{name:'이 대화로 프로젝트 만들기…'}).click();
   const dialog=page.getByRole('dialog',{name:'이 대화로 프로젝트 만들기'}),name=dialog.getByLabel('이름');
   expect(await name.inputValue()).toBe(discord);
   await name.fill('tarsus-refused');await dialog.getByRole('button',{name:'만들기'}).click();
   await dialog.getByRole('alert').filter({hasText:'프로젝트를 만들지 못했습니다.'}).waitFor();
   expect(await name.inputValue()).toBe('tarsus-refused');
   await name.fill('tarsus-linked');await dialog.getByRole('button',{name:'만들기'}).click();
   await page.getByRole('list',{name:'tarsus-linked 대화'}).getByText(discord,{exact:true}).waitFor();
   await assertOne(page,discord);
   const sessionId=tarsusProjectList.items.find(item=>item.title===discord)!.id;
   expect(changes.at(-1)).toEqual({method:'POST',path:'/api/projects/session/'+sessionId,payload:{name:'tarsus-linked'}});
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it.each([[1200,'light',false],[1200,'dark',false],[420,'light',false],[420,'dark',false],[390,'dark',true]] as const)('tarsus-fits %ipx in %s mode (phone=%s)',async(width,scheme,mobile)=>{
  const {page,errors}=await open(width,scheme,mobile);
  try{
   const sidebar=page.locator('.chat-sidebar');await page.getByRole('button',{name:group1.name,exact:true}).waitFor();
   expect(await page.locator('html').getAttribute('data-color-scheme')).toBe(scheme);
   expect(await sidebar.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
   expect(await sidebar.locator('.chat-project-name').evaluateAll(nodes=>nodes.every(node=>getComputedStyle(node).whiteSpace==='nowrap'))).toBe(true);
   if(!mobile)await page.locator('#audit-window').screenshot({path:join(shots,`tarsus-projects-${scheme}-${width}.png`)});
   await page.getByRole('button',{name:'＋ 새 프로젝트',exact:true}).click();const dialog=page.locator('dialog.chat-project-dialog[open]');await dialog.waitFor();
   expect(await dialog.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
   if(mobile)await dialog.getByRole('button',{name:'닫기',exact:true}).tap();else await page.keyboard.press('Escape');
   await dialog.waitFor({state:'detached',timeout:5000});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
 it('tarsus-creates from the projects app without a working directory input',async()=>{
  const {page,changes}=await open(1200,'light',false,false,'/projects');
  try{
   await page.getByRole('button',{name:'새 프로젝트',exact:true}).click();
   const form=page.getByRole('form',{name:'새 프로젝트'});
   expect(await form.getByLabel('작업 폴더',{exact:false}).count()).toBe(0);
   await form.getByLabel('이름',{exact:true}).fill('tarsus-managed');
   await form.getByRole('button',{name:'만들기',exact:true}).click();
   await page.getByText('프로젝트 "tarsus-managed"를 만들었습니다.').waitFor();
   expect(changes).toEqual([{method:'POST',path:'/api/projects',payload:{name:'tarsus-managed'}}]);
  }finally{await page.close();}
 },60_000);
 it.each(([320,360,480,720,1000,1600] as const).flatMap(width=>(['light','dark'] as const).map(theme=>[width,theme] as const)))('tarsus-project settings and first confirmation fit %ipx in %s',async(width,theme)=>{
  const {page,changes,errors}=await open(width,theme,width<=480,false,'/projects');
  try{
   const projects=page.locator('.projects'),preview=projects.locator('.project-messenger'),summary=preview.locator(':scope > summary');
   const headings=projects.locator('.projects-category > h2');await headings.first().waitFor();
   expect(await headings.count()).toBeGreaterThanOrEqual(2); // Equal labels are separate provider IDs.
   await summary.press('Enter');await preview.getByText('History already in this channel',{exact:true}).waitFor();
   expect(changes).toEqual([]);
   const panel=projects.locator('.project-run-panel').first(),form=panel.locator('form');
   await panel.locator('summary').press('Enter');await form.waitFor();
   await panel.locator('summary').focus();await page.keyboard.press('Tab');
   expect(await page.evaluate(()=>document.activeElement?.getAttribute('name'))).toBe('name');
   expect(await page.locator('html').getAttribute('data-color-scheme')).toBe(theme);
   for(const node of [projects,preview,panel,form])expect(await node.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
   await preview.locator('section button').press('Enter');
   await expect.poll(()=>changes.find(change=>change.path.endsWith('/approve'))?.payload).toEqual({version:planVersion});
   await form.locator('[name="environment"]').selectOption('dev-host');
   await form.locator('[name="host"]').fill('fake-dev');
   await form.locator('[name="workDir"]').fill('/remote/work directory');
   await form.locator('[name="repository"]').fill('https://example.invalid/team/repo.git');
   await form.locator('[name="branch"]').fill('main');
   await form.locator('button[type="submit"]').press('Enter');
   await form.locator('[role="status"]').waitFor();
   expect(changes.find(change=>change.path.endsWith('/run-settings'))?.payload).toMatchObject({defaults:{environment:{kind:'dev-host',host:'fake-dev'},workDir:'/remote/work directory',repository:'https://example.invalid/team/repo.git',branch:'main'}});
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

});
