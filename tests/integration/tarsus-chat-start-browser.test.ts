import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,type Browser,type Page} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,tarsusMissingCli,tarsusNewChat,tarsusProjectAnswer,tarsusProjectList,tarsusProjects,tarsusRecommendations,tarsusShowList,uuid} from './ui-window-audit-fixtures.ts';

/**
 * The start screen of an empty chat (agent-chat-start.tsx) and the choice of who works (agent-chat-harness.tsx) in a real browser on the
 * audit fixtures: nothing goes out before the owner sends it, each harness takes its own path, and what was typed or attached stays.
 * TARSUS_START_SHOTS=<dir> also saves the screens.
 */
const root=fileURLToPath(new URL('../..',import.meta.url)),made=uuid(999),field='에이전트에게 보낼 지시',shots=process.env.TARSUS_START_SHOTS;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
type Sent={method:string;path:string;body:Record<string,unknown>};
type Reply={status?:number;body:unknown};
const problem=(status:number,code:string,message:string):Reply=>({status,body:{error:{code,message}}});

describe.skipIf(!chrome)('tarsus-start screen of an empty chat',()=>{
 let browser:Browser,server:ViteDevServer,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-start-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },180_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(options:{width?:number;mobile?:boolean;scheme?:'light'|'dark';start?:boolean;projects?:boolean;recommend?:unknown;reply?:(sent:Sent)=>Reply|null}={}){
  const {width=1200,mobile=false,scheme='light'}=options,sent:Sent[]=[],errors:string[]=[];
  const page=await browser.newPage({viewport:{width:mobile?width:Math.max(1280,width),height:mobile?844:960},isMobile:mobile,hasTouch:mobile,colorScheme:scheme,locale:'ko-KR',reducedMotion:'reduce'});
  await page.addInitScript(theme=>localStorage.setItem('agent-os.color-scheme.v1',theme),scheme);
  page.on('pageerror',error=>errors.push(error.message));
  const list=structuredClone(tarsusProjectList) as {items:unknown[];sidebar:{groups:Record<string,string>}};
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  const respond=(item:Sent,query:URLSearchParams):Reply|null=>{
   const {method,path}=item,own=options.reply?.(item);
   if(own)return own;
   if(method==='GET'&&path==='/api/native-agent/execution-hosts')return {body:{items:[]}};
   if(method==='POST'&&path==='/api/native-agent/sessions')return {status:201,body:{id:made,title:String(item.body.title),channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}};
   if(method==='POST'&&/\/(messages|tasks)$/.test(path))return {status:202,body:{runId:uuid(998),state:'running',position:0}};
   if(method==='POST'&&path==='/api/native-agent/attachments')return {status:201,body:{id:uuid(997),name:String(item.body.name),mimeType:'text/plain',bytes:4}};
   if(method==='PUT'&&path.endsWith('/harness'))return {body:item.body};
   if(method==='POST'&&path==='/api/chat-start/recommendations/dismiss')return {body:{ok:true}};
   if(options.projects){
    if(path==='/api/native-agent/sessions'&&query.has('projects'))return {body:list};
    if(method==='POST'&&path.endsWith('/sidebar/sessions')){
     list.items.unshift(tarsusNewChat);list.sidebar.groups[tarsusNewChat.id]=tarsusProjects[0]!.id;
    }
    const project=tarsusProjectAnswer(method,path,query);
    if(project)return project as Reply;
   }
   if(method!=='GET')return problem(409,'conflict','시험');
   if(path==='/api/chat-start/recommendations'&&options.recommend!==(void 0))return {body:options.recommend};
   // A signed-in CLI agent and one that is not installed.
   if(path==='/api/native-agent/cli-agents')return {body:{items:[...(answer('GET',path,query)!.body as {items:unknown[]}).items,tarsusMissingCli]}};
   if(path==='/api/model-connections'){
    const all=(answer('GET',path,query)!.body as {items:{providerId:string}[]}).items.filter(entry=>entry.providerId!=='antigravity-cli');
    return {body:{items:[...all,{id:uuid(731),providerId:'antigravity-cli',label:'Gemini (Antigravity CLI)',status:'configured',models:[{id:'gemini-antigravity-default',name:'기본'},{id:'gemini-4-flash',name:'Gemini 4 Flash',antigravityEffortAliases:{medium:'gemini-4-flash-medium'}}]}]}};
   }
   // The new conversation is not listed yet when its first message goes out.
   if(path.startsWith('/api/native-agent/sessions/'+made))return problem(404,'not_found','없음');
   return answer('GET',path,query) as Reply|null;
  };
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream')===true){await route.fulfill({contentType:'text/event-stream',body:'retry: 600000\n\n'});return;}
   let body:Record<string,unknown>={};
   if(method!=='GET')try{body=JSON.parse(request.postData()??'{}') as Record<string,unknown>;}catch{/* no JSON body */}
   const item={method,path:url.pathname,body};
   if(method!=='GET')sent.push(item);
   const reply=respond(item,url.searchParams)??problem(404,'not_found','tarsus-fixture');
   await route.fulfill({status:reply.status??200,contentType:'application/json',body:JSON.stringify(reply.body)});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820${mobile?'&mobile=1':''}`);
  await page.locator('.chat-composer').waitFor({timeout:60_000});
  if(options.start!==false){await page.locator('.chat-new').dispatchEvent('click');await page.locator('.chat-stage[data-start]').waitFor();}
  const box=page.getByRole('combobox',{name:field});
  const shot=async(name:string)=>{if(shots){await page.waitForTimeout(250);await page.screenshot({path:join(shots,name+'.png')});}};
  return {page,sent,errors,box,shot,ran:()=>sent.filter(item=>/\/(messages|tasks)$/.test(item.path)),sessions:()=>sent.filter(item=>item.path==='/api/native-agent/sessions')};
 }
 const focused=(page:Page)=>page.evaluate(()=>document.activeElement?.getAttribute('aria-label')??'');
 const running=(page:Page)=>page.locator('.chat-stage:not([data-start])').waitFor({state:'attached'});
 const card=(page:Page,title:string)=>page.locator('.chat-recommend-card').filter({hasText:title});

 it('tarsus-puts the composer in the middle with who works, the model and the permission mode, and recommends without sending or replacing',async()=>{
  const {page,sent,errors,box}=await open();
  try{
   await page.locator('.chat-recommend').waitFor();
   const place=await page.evaluate(()=>{
    const at=(selector:string)=>document.querySelector(selector)!.getBoundingClientRect(),main=at('.chat-main'),box=at('.chat-composer-box'),row=at('.chat-composer-status');
    return {head:at('.chat-start-head h2').bottom,top:box.top,bottom:box.bottom,row:row.bottom,recommend:at('.chat-recommend').top,off:Math.abs((box.left+box.right)/2-(main.left+main.right)/2),share:(box.top-main.top)/main.height,composers:document.querySelectorAll('.chat-composer').length};
   });
   expect(place.head).toBeLessThanOrEqual(place.top);expect(place.recommend).toBeGreaterThan(place.row);expect(place.off).toBeLessThan(2);
   expect(place.share).toBeGreaterThan(.12);expect(place.share).toBeLessThan(.6);expect(place.composers).toBe(1);
   const row=page.locator('.chat-composer-status');
   expect(await row.getByRole('button',{name:/^일할 에이전트 AgentOS 에이전트/}).isVisible()).toBe(true);
   expect(await row.getByRole('button',{name:/^모델 /}).isVisible()).toBe(true);expect(await row.locator('.perm-mode-chip').isVisible()).toBe(true);
   // No empty panel beside a chat nothing was said in; the old fixed examples are gone.
   expect(await page.locator('.agent-chat').getAttribute('data-side')).toBe('closed');
   expect(await page.locator('.chat-main').innerText()).not.toContain('디스크 사용량을 확인하고');
   // A first message goes into the composer, in place of an earlier one but never of the owner's words.
   await card(page,'tarsus-배포 스크립트').click();
   await expect.poll(()=>box.inputValue()).toBe(tarsusRecommendations.items[1]!.draft);await expect.poll(()=>focused(page)).toBe(field);
   await card(page,'tarsus-릴리스 노트 초안').click();await expect.poll(()=>box.inputValue()).toBe(tarsusRecommendations.items[3]!.draft);
   await box.fill('내가 적은 글');await card(page,'tarsus-배포 스크립트').click();
   await expect.poll(()=>box.inputValue()).toBe('내가 적은 글\n\n'+tarsusRecommendations.items[1]!.draft);
   expect(sent).toEqual([]);
   await page.getByRole('button',{name:'추천에서 빼기: tarsus-배포 스크립트'}).click();
   await expect.poll(()=>sent.at(-1)).toMatchObject({path:'/api/chat-start/recommendations/dismiss',body:{id:tarsusRecommendations.items[1]!.id}});
   // A question is answered in its own conversation.
   await card(page,'tarsus-결제 화면 개편').click();await running(page);await page.locator('.chat-turn').first().waitFor();
   expect(sent.filter(item=>/messages|tasks/.test(item.path))).toEqual([]);expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it('tarsus-shows no recommendations when there are none (agent.suggestions off, nothing unfinished, an older Control)',async()=>{
  for(const setup of [{recommend:{items:[]}},{reply:(item:Sent)=>item.path==='/api/chat-start/recommendations'?problem(404,'not_found','없음'):null}]){
   const {page,errors,box}=await open(setup);
   try{
    await page.waitForTimeout(400);
    expect(await page.locator('.chat-recommend').count()).toBe(0);expect(await box.isVisible()).toBe(true);expect(errors).toEqual([]);
   }finally{await page.close();}
  }
 },90_000);

 it('tarsus-keeps the draft and the attachment of a refused first message, tries again in the same conversation, and keeps the composer and its focus',async()=>{
  let refuse=true;
  const {page,box,ran,sessions}=await open({reply:item=>/\/messages$/.test(item.path)&&refuse?problem(409,'capacity_exceeded','동시에 실행할 수 있는 작업 수가 가득 찼습니다.'):null});
  try{
   await page.locator('.chat-composer').evaluate(node=>{(node as HTMLElement&{same?:boolean}).same=true;});
   await page.locator('.chat-composer input[type=file]').setInputFiles({name:'tarsus-memo.txt',mimeType:'text/plain',buffer:Buffer.from('memo')});
   await page.getByText('tarsus-memo.txt').first().waitFor();
   await box.fill('정렬 함수');await expect.poll(()=>page.locator('.chat-send').isEnabled()).toBe(true);await box.press('Enter');
   await page.getByText('가득 찼습니다').waitFor();
   expect(await box.inputValue()).toBe('정렬 함수');expect(await page.getByText('tarsus-memo.txt').count()).toBeGreaterThan(0);
   refuse=false;await box.press('Enter');await running(page);
   expect(ran()).toHaveLength(2);expect(ran()[1]).toMatchObject({path:'/api/native-agent/sessions/'+made+'/messages',body:{message:'정렬 함수',attachmentIds:[uuid(997)]}});
   expect(sessions()).toHaveLength(1);
   expect(await page.locator('.chat-composer').evaluate(node=>(node as HTMLElement&{same?:boolean}).same)).toBe(true);
   await expect.poll(()=>box.inputValue()).toBe('');await expect.poll(()=>focused(page)).toBe(field);
   // The conversation of AgentOS's own agent has no choice of who works under its composer.
   expect(await page.locator('.chat-harness-button').count()).toBe(0);
  }finally{await page.close();}
 },90_000);

 it('tarsus-hands the message to the chosen CLI agent, names one that is not installed without offering it, and asks where the permission mode asks',async()=>{
  const {page,box,ran,sent,sessions,errors,shot}=await open({reply:item=>/\/tasks$/.test(item.path)&&item.body.approved!==true?problem(409,'cli_confirmation_required','권한 모드가 "수동"입니다. 맡길까요?'):null});
  try{
   const button=page.locator('.chat-harness-button'),menu=page.locator('.chat-harness-menu');
   await button.focus();await page.keyboard.press('Enter');await menu.getByText('이 대화에만 적용').waitFor();
   await expect.poll(()=>page.evaluate(()=>document.activeElement?.getAttribute('aria-checked'))).toBe('true');
   const missing=menu.getByRole('menuitemradio',{name:/Muse Code/});
   expect(await missing.isDisabled()).toBe(true);expect(await missing.innerText()).toContain('설치되어 있지 않습니다.');
   expect(await menu.getByRole('menuitem',{name:/Muse Code 연결 설정 열기/}).isVisible()).toBe(true);
   await shot('harness');
   await page.keyboard.press('Escape');expect(await menu.evaluate(node=>node.matches(':popover-open'))).toBe(false);
   await expect.poll(()=>page.evaluate(()=>document.activeElement?.classList.contains('chat-harness-button'))).toBe(true);
   await page.keyboard.press('Enter');await expect.poll(()=>page.evaluate(()=>document.activeElement?.getAttribute('aria-checked'))).toBe('true');
   await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
   await expect.poll(()=>button.innerText()).toContain('Antigravity');
   // The CLI brings its own models: the picker of AgentOS's models gives way, and AgentOS's name for the default is not offered as one.
   expect(await page.getByRole('button',{name:/^모델 /}).count()).toBe(0);
   const models=page.getByRole('combobox',{name:'Antigravity 모델'});
   expect(await models.locator('option').allInnerTexts()).toEqual(['CLI 기본 모델','Gemini 4 Flash']);
   await models.selectOption({label:'Gemini 4 Flash'});
   expect(await page.locator('.chat-harness-note').innerText()).toContain('AgentOS의 확인 없이');await shot('cli');
   await box.fill('테스트를 고쳐 줘');expect(await page.getByRole('button',{name:'Antigravity에 맡기기',exact:true}).isEnabled()).toBe(true);
   await box.press('Enter');
   const ask=page.getByRole('group',{name:'CLI 에이전트에 맡기기 확인'});await ask.waitFor();expect(await box.inputValue()).toBe('테스트를 고쳐 줘');
   await ask.getByRole('button',{name:'맡기기'}).click();await running(page);
   expect(ran().map(item=>item.path)).toEqual(['/api/chat-start/sessions/'+made+'/tasks','/api/chat-start/sessions/'+made+'/tasks']);
   expect(ran()[1]!.body).toEqual({message:'테스트를 고쳐 줘',idempotencyKey:expect.any(String),attachmentIds:[],harness:'antigravity',model:'gemini-4-flash-medium',approved:true});
   expect(sessions()).toHaveLength(1);
   // The choice stays with this conversation and is no default for the next one.
   await expect.poll(()=>sent.find(item=>item.path==='/api/chat-start/sessions/'+made+'/harness')?.body).toEqual({harness:'antigravity',model:'gemini-4-flash-medium'});
   expect(await button.innerText()).toContain('Antigravity');
   await page.locator('.chat-new').dispatchEvent('click');await page.locator('.chat-stage[data-start]').waitFor();
   expect(await button.innerText()).toContain('AgentOS');expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it('tarsus-opens on a new chat of a project too, and leaves a running conversation as it was',async()=>{
  const {page,box,ran,errors}=await open({projects:true,start:false});
  try{
   await tarsusShowList(page);
   expect(await page.locator('.chat-stage[data-start]').count()).toBe(0);expect(await page.locator('.chat-harness-button').count()).toBe(0);
   await page.getByRole('button',{name:tarsusProjects[0]!.name+' 새 대화',exact:true}).click();
   await page.locator('.chat-stage[data-start]').waitFor();
   await page.locator('.chat-composer').getByText('프로젝트 · '+tarsusProjects[0]!.name,{exact:true}).waitFor();
   await box.fill('이 프로젝트를 점검해 줘');await box.press('Enter');
   await expect.poll(()=>ran().map(item=>item.path)).toEqual(['/api/native-agent/sessions/'+tarsusNewChat.id+'/messages']);expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it('tarsus-start-picker searches projects and sends the retained draft to the created project session',async()=>{
  const {page,box,sent,ran,errors}=await open({projects:true});
  try{
   await box.fill('프로젝트 초안');
   await page.locator('.chat-composer input[type=file]').setInputFiles({name:'tarsus-project.txt',mimeType:'text/plain',buffer:Buffer.from('memo')});
   await page.getByText('tarsus-project.txt').first().waitFor();
   await expect.poll(()=>page.locator('.chat-send').isEnabled()).toBe(true);
   await page.locator('.chat-start-picker summary').click();
   const picker=page.getByRole('region',{name:'처음부터 시작하기'});
   await picker.getByLabel('검색').fill(tarsusProjects[0]!.name);
   await picker.getByRole('button',{name:tarsusProjects[0]!.name,exact:true}).click();
   await expect.poll(()=>sent.filter(item=>item.path.endsWith('/sidebar/sessions')).length).toBe(1);
   await expect.poll(()=>box.inputValue()).toBe('프로젝트 초안');
   expect(await page.getByText('tarsus-project.txt').count()).toBeGreaterThan(0);
   await box.press('Enter');
   await expect.poll(()=>ran().map(item=>item.path)).toEqual(['/api/native-agent/sessions/'+tarsusNewChat.id+'/messages']);
   expect(ran()[0]!.body.attachmentIds).toEqual([uuid(997)]);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it('tarsus-does not silently discard the selected SSH host when starting a project or repository',async()=>{
  const {page,box,sent,errors}=await open({projects:true,reply:({path})=>path==='/api/native-agent/execution-hosts'?{body:{items:[{alias:'buildbox',label:'Build box',online:true}]}}:null});
  try{
   await page.getByLabel('실행 위치',{exact:true}).selectOption('buildbox');
   await box.fill('원격 초안');
   await page.locator('.chat-start-picker summary').click();
   await page.getByRole('region',{name:'처음부터 시작하기'}).getByRole('button',{name:tarsusProjects[0]!.name,exact:true}).click();
   await page.getByRole('region',{name:'처음부터 시작하기'}).getByRole('alert').getByText(/SSH 실행 위치를 선택한 상태에서는 프로젝트 대화를 시작할 수 없습니다/).waitFor();
   expect(sent.filter(item=>item.path.endsWith('/sidebar/sessions'))).toEqual([]);
   expect(await box.inputValue()).toBe('원격 초안');
   await page.getByRole('button',{name:'GitHub·GitLab 저장소에서 시작하기'}).click();
   await page.getByRole('region',{name:'처음부터 시작하기'}).getByRole('alert').getByText(/SSH 실행 위치를 선택한 상태에서는 저장소에서 시작할 수 없습니다/).waitFor();
   expect(await page.getByRole('dialog',{name:'저장소에서 시작하기'}).count()).toBe(0);
   expect(await page.getByLabel('실행 위치',{exact:true}).inputValue()).toBe('buildbox');expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it('tarsus-sends the explicitly selected SSH execution host even after the first request reports offline',async()=>{
  let offline=true;
  const {page,box,ran,sent,errors}=await open({reply:({method,path})=>{
   if(path==='/api/native-agent/execution-hosts')return {body:{items:[{alias:'buildbox',label:'Build box',online:false}]}};
   if(method==='POST'&&path==='/api/native-agent/sessions'&&offline)return problem(503,'sandbox_disconnected','SSH 호스트 buildbox에 연결할 수 없습니다.');
   return null;
  }});
  try{
   const picker=page.getByLabel('실행 위치',{exact:true});expect(await picker.inputValue()).toBe('local');
   await picker.selectOption('buildbox');
   await box.fill('원격 작업 초안');await box.press('Enter');
   await page.getByText('SSH 호스트 buildbox에 연결할 수 없습니다.').waitFor();
   expect(await box.inputValue()).toBe('원격 작업 초안');expect(await picker.inputValue()).toBe('buildbox');expect(ran()).toEqual([]);
   offline=false;await box.press('Enter');await expect.poll(()=>ran().length).toBe(1);
   const creates=sent.filter(item=>item.method==='POST'&&item.path==='/api/native-agent/sessions');
   expect(creates.map(item=>item.body.executionHost)).toEqual(['buildbox','buildbox']);
   expect(ran()[0]!.path).toBe('/api/native-agent/sessions/'+made+'/messages');expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it('tarsus-start-picker opens the existing git flow with the keyboard',async()=>{
  const {page,errors}=await open();
  try{
   await page.locator('.chat-start-picker summary').focus();await page.keyboard.press('Enter');
   await page.getByRole('button',{name:'GitHub·GitLab 저장소에서 시작하기'}).click();
   await page.getByRole('dialog',{name:'저장소에서 시작하기'}).waitFor();
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);

 it.each([[320,'light',false],[420,'dark',false],[760,'light',false],[1200,'dark',false],[1600,'light',false],[320,'dark',true],[390,'light',true]] as const)('tarsus-fits %ipx in %s mode (phone=%s) with its menus inside the window',async(width,scheme,mobile)=>{
  const {page,errors,shot}=await open({width,scheme,mobile});
  try{
   await page.locator('.chat-recommend').waitFor();await shot(`start-${width}-${scheme}${mobile?'-phone':''}`);
   const measure=()=>page.evaluate(()=>{
    const stage=document.querySelector('.chat-stage')!,edge=stage.getBoundingClientRect();
    const out=[...stage.querySelectorAll<HTMLElement>('.chat-composer button,.chat-composer select,.chat-composer textarea,.chat-recommend button')].filter(node=>node.getClientRects().length>0&&!node.closest('[popover]')).map(node=>({node:node.className||node.tagName,box:node.getBoundingClientRect()}));
    return {sideways:stage.scrollWidth-stage.clientWidth,page:document.documentElement.scrollWidth-innerWidth,outside:out.filter(({box})=>box.left<edge.left-1||box.right>edge.right+1).map(item=>item.node),small:out.filter(({box})=>box.height<24||box.width<24).map(item=>item.node)};
   });
   expect(await measure()).toEqual({sideways:0,page:0,outside:[],small:[]});
   await page.locator('.chat-start-picker summary').click();
   const pickerFits=await page.locator('.chat-start-picker').evaluate(node=>{const edge=node.closest('.chat-stage')!.getBoundingClientRect();return [...node.querySelectorAll<HTMLElement>('summary,input,button')].filter(item=>item.getClientRects().length>0).every(item=>{const box=item.getBoundingClientRect();return box.left>=edge.left-1&&box.right<=edge.right+1&&box.height>=24;});});
   expect(pickerFits).toBe(true);
   await page.locator('.chat-start-picker summary').click();
   for(const [button,menu] of [['.chat-harness-button','.chat-harness-menu'],['.chat-model-button:not(.chat-harness-button)','.chat-model-picker'],['.perm-mode-chip','.perm-mode-menu'],['.chat-composer-icon','.chat-plus-menu']] as const){
    await page.locator('.chat-composer '+button).click();await page.locator(menu+':popover-open[data-placed]').waitFor();
    const at=await page.locator(menu).evaluate(node=>{const {left,right,top,bottom}=node.getBoundingClientRect();return left>=0&&top>=0&&right<=innerWidth&&bottom<=innerHeight;});
    expect(at,menu).toBe(true);await page.keyboard.press('Escape');
   }
   await page.locator('.chat-harness-button').click();await page.getByRole('menuitemradio',{name:/Antigravity/}).click();
   await page.locator('.chat-harness-model').waitFor();await shot(`cli-${width}-${scheme}${mobile?'-phone':''}`);
   expect(await measure()).toEqual({sideways:0,page:0,outside:[],small:[]});expect(errors).toEqual([]);
  }finally{await page.close();}
 },90_000);
});
