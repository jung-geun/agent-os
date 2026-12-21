import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/* The Discord settings in a real browser: allowed users listed by name, the search, the users who spoke to the bot without being allowed, and what is saved. */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
const OWNER='123456789012345671',STRANGER='777000777111',MEMBER='999000999222',TYPED='555123456789';
const NOTE='Discord는 봇에게 이메일을 알려주지 않습니다. 이름(표시 이름·@사용자명·서버 별명)과 ID로 구분하세요.';
const user=(id:string,name:string,username:string,extra:Record<string,unknown>={})=>({nicks:[] as {nick:string}[],id,displayName:name+' (@'+username+')',username,globalName:name,resolved:true,avatarUrl:null,bot:false,source:'seen',firstSeen:'2026-12-01T00:00:00.000Z',lastSeen:'2026-12-10T08:30:00.000Z',messageCount:3,lastAddressed:'2026-12-10T08:30:00.000Z',lastPlace:'DM',allowed:false,manager:false,...extra});
const people:Record<string,ReturnType<typeof user>>={
 [OWNER]:user(OWNER,'김제이케이','alex',{allowed:true,nicks:[{guildId:'31313131',guildName:'내 서버',nick:'제이'}]}),
 [STRANGER]:user(STRANGER,'낯선 사람','stranger'),
 [MEMBER]:user(MEMBER,'박민수','minsu',{source:'guild',lastSeen:null,lastAddressed:null,lastPlace:null,messageCount:0,nicks:[{guildId:'31313131',guildName:'내 서버',nick:'민수형'}]}),
 [TYPED]:user(TYPED,'직접 입력한 사람','typed',{source:'lookup',lastSeen:null,lastAddressed:null,lastPlace:null,messageCount:0}),
};
const status={enabled:true,tokenSet:true,allowedUserIds:[OWNER],managerUserIds:[],allowedChannels:[],state:'ready',botName:'봇',error:null,warning:null,greetings:[],inviteUrl:null};

describe.skipIf(chrome===null)('Discord user picker in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string,cacheDir:string|undefined;
 const contexts:BrowserContext[]=[];
 const saves:Record<string,unknown>[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  cacheDir=await mkdtemp(join(tmpdir(),'discord-users-vite-'));
  server=await createServer({root,cacheDir,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'users-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/discord-users-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();if(cacheDir)await rm(cacheDir,{recursive:true,force:true,maxRetries:3});});
 const json=(value:unknown,statusCode=200)=>({status:statusCode,contentType:'application/json',body:JSON.stringify(value)});
 async function open(width:number){
  const context=await browser.newContext({viewport:{width,height:900}});
  contexts.push(context);
  const page=await context.newPage();
  await page.route('**/api/owner/session',route=>route.fulfill(json({csrfToken:'t'})));
  await page.route('**/api/native-agent/discord',route=>{
   if(route.request().method()==='PUT'){const body=route.request().postDataJSON() as Record<string,unknown>;saves.push(body);return route.fulfill(json({...status,allowedUserIds:body.allowedUserIds,managerUserIds:body.managerUserIds}));}
   return route.fulfill(json(status));
  });
  await page.route('**/api/native-agent/discord/channels',route=>route.fulfill(json({guilds:[]})));
  await page.route('**/api/native-agent/discord/users**',route=>{
   const url=new URL(route.request().url()),id=/\/users\/(\d+)$/.exec(url.pathname)?.[1],query=url.searchParams.get('query');
   if(id)return route.fulfill(id in people?json(people[id]):json({error:{message:'없음'}},404));
   const extra={guildSearch:{state:'intent_missing',hint:'서버 멤버 검색에는 Server Members Intent를 켜야 합니다.'},emailNote:NOTE};
   if(query)return route.fulfill(json({users:Object.values(people).filter(item=>(item.displayName+item.nicks.map(nick=>nick.nick).join('')).includes(query)),...extra}));
   return route.fulfill(json({users:[people[OWNER],people[STRANGER]],...extra}));
  });
  await page.goto(base);
  await page.locator('summary',{hasText:'Discord 연결'}).click();
  await page.getByRole('list',{name:'허용한 사용자'}).waitFor();
  return page;
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
 const luminance=(color:string)=>{const [r,g,b]=(color.match(/[\d.]+/g)??[]).slice(0,3).map(Number).map(value=>{const v=value/255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;});return 0.2126*r!+0.7152*g!+0.0722*b!;};
 const contrast=(a:string,b:string)=>{const [x,y]=[luminance(a),luminance(b)].sort((p,q)=>q-p);return (x!+0.05)/(y!+0.05);};

 it('shows names instead of ids, approves a refused user in one click, adds from search and by id, and saves both lists',async()=>{
  saves.length=0;
  const page=await open(900);
  const listed=page.getByRole('list',{name:'허용한 사용자'});
  expect(await listed.innerText()).toContain('김제이케이 (@alex)');
  expect(await listed.innerText()).toContain('별명: 내 서버 · 제이');
  expect(await listed.innerText()).toContain(OWNER);
  expect(await page.locator('body').innerText()).toContain('Discord는 봇에게 이메일을 알려주지 않습니다');
  // The refused user who spoke to the bot is offered with one click.
  const recent=page.getByRole('region',{name:'최근 봇에게 말을 건 사용자'});
  expect(await recent.innerText()).toContain('낯선 사람 (@stranger)');
  await recent.getByRole('button',{name:'낯선 사람 (@stranger) 허용'}).click();
  expect(await listed.innerText()).toContain('낯선 사람 (@stranger)');
  await page.getByRole('region',{name:'최근 봇에게 말을 건 사용자'}).waitFor({state:'detached'});
  // Manager toggles.
  await page.getByLabel('낯선 사람 (@stranger) 관리자').check();
  // Typeahead over the known users and server members, with the members-intent hint.
  await page.getByRole('combobox',{name:'사용자 추가'}).fill('민수');
  const results=page.getByRole('list',{name:'검색 결과'});
  await results.waitFor();
  expect(await results.innerText()).toContain('박민수 (@minsu)');
  expect(await page.locator('body').innerText()).toContain('Server Members Intent');
  await results.getByRole('button',{name:'박민수 (@minsu) 추가'}).click();
  // A raw id is resolved after it is typed, then added with the keyboard.
  const search=page.getByRole('combobox',{name:'사용자 추가'});
  await search.fill(TYPED);
  // The list is still showing the previous search, so wait for the looked-up name itself.
  await results.getByText('직접 입력한 사람 (@typed)').waitFor();
  await search.press('Enter');
  expect(await listed.innerText()).toContain('직접 입력한 사람 (@typed)');
  await page.getByLabel('박민수 (@minsu) 관리자').check();
  await page.getByLabel('박민수 (@minsu) 관리자').uncheck();
  // Remove one again.
  await page.getByRole('button',{name:'박민수 (@minsu) 빼기'}).click();
  await page.getByRole('button',{name:'Discord 설정 저장'}).click();
  await page.getByText('저장했습니다.').waitFor();
  expect(saves.at(-1)).toMatchObject({allowedUserIds:[OWNER,STRANGER,TYPED],managerUserIds:[STRANGER]});
  // The text area for ids still works and follows the picker.
  await page.getByText('ID 목록 직접 편집').click();
  expect(await page.getByLabel('허용할 사용자 ID (한 줄에 하나)').inputValue()).toBe([OWNER,STRANGER,TYPED].join('\n'));
  await page.screenshot({path:'/tmp/agentos-discord-users.png'});
 },60000);

 it('stays inside a 420px window, is reachable by keyboard and its small text is readable',async()=>{
  const page=await open(420);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.getByRole('combobox',{name:'사용자 추가'}).focus();
  await page.keyboard.press('Shift+Tab');
  expect(await page.evaluate(()=>document.activeElement?.tagName)).toBe('BUTTON');
  const small=await page.locator('.chat-user-text small').first().evaluate(element=>({color:getComputedStyle(element).color,background:getComputedStyle(element.closest('li')!).backgroundColor}));
  expect(contrast(small.color,small.background)).toBeGreaterThanOrEqual(4.5);
  const copy=await page.locator('.chat-user-copy').first().evaluate(element=>({color:getComputedStyle(element).color,background:getComputedStyle(element).backgroundColor,height:element.getBoundingClientRect().height}));
  expect(contrast(copy.color,copy.background)).toBeGreaterThanOrEqual(4.5);
  expect(copy.height).toBeGreaterThanOrEqual(24);
  await page.getByRole('combobox',{name:'사용자 추가'}).fill('민수');
  await page.getByRole('list',{name:'검색 결과'}).waitFor();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
 },60000);
});
