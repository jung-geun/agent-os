import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Dialog,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * 설정 › AI 프로바이더의 "초기화권" (apps/web/src/reset-passes.tsx) in a real browser: the real page, routes and stylesheets in the
 * ui-window-audit harness. The API is answered here; nothing reaches a provider. What is checked: the row of each account
 * (count, expiry, passes), the mode menu with its four modes, the confirmation before "지금 사용" and before an automatic mode,
 * the default-mode section, and that the row fits a 420px window in the light and the dark theme.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const claude=uuid(700),chatgpt=uuid(701);
const inDays=(days:number)=>new Date(Date.now()+days*86400_000).toISOString();
type Mode='auto-on-exhausted'|'before-expiry'|'notify-only'|'ignore';
function overviewState(){
 const state={mode:'notify-only' as Mode,expiryMinutes:30,own:{} as Record<string,Mode>,full:2,audit:[] as Record<string,unknown>[]};
 const body=()=>({settings:{mode:state.mode,expiryMinutes:state.expiryMinutes,expiryHours:Math.max(1,Math.ceil(state.expiryMinutes/60)),accounts:state.own},accounts:[
  {connectionId:claude,label:'Claude owner@example.invalid',providerId:'anthropic',mode:state.own[claude]??state.mode,own:state.own[claude]??null,held:false,summary:(1+state.full)+'장 (가장 빠른 만료 3일 뒤)',
   reading:{checkedAt:new Date().toISOString(),support:'ok',next:'fake-grant-session',passes:[
    {id:'fake-grant-session',kind:'five_hour',count:1,expiresAt:inDays(3),usableNow:false,requiresLimit:true,blockedBy:'needs_limit'},
    ...state.full?[{id:'fake-grant-full',kind:'full',count:state.full,expiresAt:inDays(20),usableNow:true,requiresLimit:false}]:[]]}},
  {connectionId:chatgpt,label:'ChatGPT Pro',providerId:'openai-codex',mode:state.own[chatgpt]??state.mode,own:state.own[chatgpt]??null,held:false,summary:'조회 권한 없음 (로그인에 user:profile 권한이 없습니다 — 구독 로그인으로 다시 연결하면 보입니다)',reading:{checkedAt:new Date().toISOString(),support:'no_scope',passes:[]}}],
  audit:state.audit,notices:[{at:new Date().toISOString(),text:'🎟 Claude owner@example.invalid: 초기화권 3장 (가장 빠른 만료 3일 뒤) — 모드: 알림만.'}]});
 return {state,body};
}

let server:ViteDevServer|undefined;
// Chrome where it is installed (the Mac); on the dev server Playwright's bundled Chromium with UI_AUDIT_CHROMIUM=1, like ui-window-audit.test.ts.
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.resolve(null));
describe.skipIf(chrome===null)('초기화권 row of AI 프로바이더 in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,scheme:'light'|'dark'='light'){
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  const errors:string[]=[],posts:{path:string;body:Record<string,unknown>}[]=[],dialogs:string[]=[],view=overviewState();
  let accept=true;
  page.on('pageerror',error=>errors.push(error.message));
  page.on('dialog',(dialog:Dialog)=>{dialogs.push(dialog.message());void (accept?dialog.accept():dialog.dismiss());});
  await page.addInitScript(([key,value])=>{try{localStorage.setItem(key!,value!);}catch{/* no storage */}},[colorSchemeStorageKey,scheme]);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname==='/api/reset-passes'&&method==='GET')return json(view.body());
   if(url.pathname.startsWith('/api/reset-passes/')&&method==='POST'){
    const body=request.postDataJSON() as Record<string,unknown>;posts.push({path:url.pathname,body});
    if(url.pathname.endsWith('/settings')){if(typeof body.mode==='string')view.state.mode=body.mode as Mode;if(typeof body.expiryMinutes==='number')view.state.expiryMinutes=body.expiryMinutes;return json(view.body());}
    const id=url.pathname.split('/')[3]!;
    if(url.pathname.endsWith('/mode')){if(body.mode===null)delete view.state.own[id];else view.state.own[id]=body.mode as Mode;return json(view.body());}
    if(body.passId==='fake-grant-full'&&body.confirm===true){view.state.full--;view.state.audit.unshift({at:new Date().toISOString(),connectionId:id,label:'Claude owner@example.invalid',passId:'fake-grant-full',kind:'full',trigger:'manual',by:'owner',outcome:'reset',consumed:'yes',detail:'남은 횟수 '+view.state.full});return json({outcome:'reset',consumed:'yes',passId:'fake-grant-full',detail:'남은 횟수 '+view.state.full,overview:view.body()});}
    return json({error:{code:'reset_pass_not_used',message:'그 초기화권이 더 이상 없습니다 (이미 썼거나 만료됨)'}},409);
   }
   // Everything else on the page (the connections, the providers, the owner's session) is the audit's own fixture.
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return reply?json(reply.body,reply.status??200):json({error:{code:'unmocked',message:'no fixture'}},method==='GET'?404:409);
  });
  await page.goto(`${base}/audit.html?path=%2Fmodel-connections&width=${width}&height=900`);
  await page.locator(`[data-connection="${claude}"]`).getByRole('button',{name:/상세$/}).click({timeout:20_000});
  await page.locator(`[data-reset-pass="${claude}"]`).waitFor({timeout:20_000});
  return {page,errors,posts,dialogs,view,confirm:(value:boolean)=>{accept=value;}};
 }

 it('shows each account\'s passes with count and expiry, and the four modes with what each does',async()=>{
  const {page,errors}=await open(1200);
  try{
   const row=page.locator(`[data-reset-pass="${claude}"]`);
   expect(await row.locator('.reset-pass-state').textContent()).toBe('3장 (가장 빠른 만료 3일 뒤)');
   const lines=row.locator('.reset-pass-list li');
   expect(await lines.count()).toBe(2);
   expect(await lines.nth(0).textContent()).toMatch(/5시간 한도 초기화.*3일 뒤 만료.*한도에 닿아야 사용 가능/);
   expect(await lines.nth(1).textContent()).toMatch(/전체 초기화\(5시간\+주간\) · 2장.*20일 뒤 만료/);
   // The provider says the first one cannot be used now: its button is off.
   expect(await lines.nth(0).getByRole('button',{name:'지금 사용'}).isDisabled()).toBe(true);
   expect(await lines.nth(1).getByRole('button',{name:'지금 사용'}).isEnabled()).toBe(true);
   const select=row.getByRole('combobox',{name:'모드'});
   expect(await select.locator('option').allTextContents()).toEqual(['기본값 따르기 (알림만)','한도 소진 시 자동 사용','만료 임박 시 자동 사용','알림만','무시']);
   expect(await select.inputValue()).toBe('');
   expect(await row.locator('small.muted').textContent()).toMatch(/자동으로 쓰지 않습니다.*한 번씩 알립니다/);
   // An account whose passes cannot be read says why instead of showing nothing.
   await page.getByRole('tablist',{name:'등록된 프로바이더'}).getByRole('tab',{name:/ChatGPT|OpenAI/}).click();
   await page.locator(`[data-connection="${chatgpt}"]`).getByRole('button',{name:/상세$/}).click();
   const other=page.locator(`[data-reset-pass="${chatgpt}"]`);
   expect(await other.locator('.reset-pass-state').textContent()).toMatch(/조회 권한 없음/);
   expect(await other.locator('.reset-pass-list').count()).toBe(0);
   // The default mode below the cards.
   const defaults=page.locator('.reset-pass-defaults');
   expect(await defaults.getByRole('heading',{name:'초기화권'}).count()).toBe(1);
   expect(await defaults.getByRole('combobox',{name:'기본 모드'}).inputValue()).toBe('notify-only');
   expect(await defaults.getByRole('spinbutton',{name:'만료 임박 기준 (분 전)'}).inputValue()).toBe('30');
   // What the owner was told is also on the screen.
   const notices=defaults.locator('[data-reset-pass-notices]');
   await notices.locator('summary').click();
   expect(await notices.locator('li').first().textContent()).toMatch(/초기화권 3장 \(가장 빠른 만료 3일 뒤\) — 모드: 알림만/);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('asks before "지금 사용": cancelling sends nothing, confirming sends one request and shows the result',async()=>{
  const {page,posts,dialogs,confirm,errors}=await open(1200);
  try{
   const row=page.locator(`[data-reset-pass="${claude}"]`),use=row.locator('.reset-pass-list li').nth(1).getByRole('button',{name:'지금 사용'});
   confirm(false);await use.click();
   await expect.poll(()=>dialogs.length).toBe(1);
   expect(dialogs[0]).toMatch(/Claude owner@example\.invalid의 전체 초기화\(5시간\+주간\)권 1장을 지금 사용할까요\?[^]*되돌릴 수 없습니다/);
   await page.waitForTimeout(200);
   expect(posts).toEqual([]);
   confirm(true);await use.click();
   await expect.poll(()=>posts.length).toBe(1);
   expect(posts[0]).toEqual({path:`/api/reset-passes/${claude}/use`,body:{passId:'fake-grant-full',confirm:true}});
   await expect.poll(()=>row.locator('.reset-pass-notice').textContent()).toMatch(/초기화권을 사용했습니다/);
   await expect.poll(()=>row.locator('.reset-pass-state').textContent()).toBe('2장 (가장 빠른 만료 3일 뒤)');
   await expect.poll(()=>row.locator('.reset-pass-list li').nth(1).textContent()).not.toMatch(/2장/);
   // The use is in the record below the cards.
   const audit=page.locator('[data-reset-pass-uses]');
   await audit.locator('summary').click();
   expect(await audit.locator('li').first().textContent()).toMatch(/직접 사용 · Claude owner@example\.invalid.*초기화됨/);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('asks before switching an automatic mode on, for one account and for the default',async()=>{
  const {page,posts,dialogs,confirm,errors}=await open(1200);
  try{
   const row=page.locator(`[data-reset-pass="${claude}"]`),select=row.getByRole('combobox',{name:'모드'});
   confirm(false);await select.selectOption('auto-on-exhausted');
   await expect.poll(()=>dialogs.length).toBe(1);
   expect(dialogs[0]).toMatch(/"한도 소진 시 자동 사용" 모드로 둘까요\?[^]*묻지 않고 초기화권을 사용합니다/);
   expect(posts).toEqual([]);
   expect(await select.inputValue()).toBe('');
   confirm(true);await select.selectOption('auto-on-exhausted');
   await expect.poll(()=>posts.length).toBe(1);
   expect(posts[0]).toEqual({path:`/api/reset-passes/${claude}/mode`,body:{mode:'auto-on-exhausted'}});
   await expect.poll(()=>select.inputValue()).toBe('auto-on-exhausted');
   await expect.poll(()=>row.locator('small.muted').textContent()).toMatch(/다른 구독 계정으로도 넘길 수 없을 때/);
   // A mode that uses nothing needs no question; "기본값 따르기" clears the account's own mode.
   await select.selectOption('ignore');
   await expect.poll(()=>posts.length).toBe(2);
   await select.selectOption('');
   await expect.poll(()=>posts.at(-1)).toEqual({path:`/api/reset-passes/${claude}/mode`,body:{mode:null}});
   expect(dialogs).toHaveLength(2);
   // The default: an automatic mode asks too, and says it covers only the accounts connected now.
   const defaults=page.locator('.reset-pass-defaults'),mode=defaults.getByRole('combobox',{name:'기본 모드'});
   await mode.selectOption('before-expiry');
   await expect.poll(()=>dialogs.length).toBe(3);
   expect(dialogs[2]).toMatch(/지금 연결된 모든 구독 계정[^]*새로 연결하는 계정에는 적용되지 않습니다/);
   await expect.poll(()=>posts.at(-1)).toEqual({path:'/api/reset-passes/settings',body:{mode:'before-expiry'}});
   await expect.poll(()=>select.locator('option').first().textContent()).toBe('기본값 따르기 (만료 임박 시 자동 사용)');
   const lead=defaults.getByRole('spinbutton',{name:'만료 임박 기준 (분 전)'});
   await lead.fill('45');await lead.blur();
   await expect.poll(()=>posts.at(-1)).toEqual({path:'/api/reset-passes/settings',body:{expiryMinutes:45}});
   await lead.fill('0');await lead.blur();
   await expect.poll(()=>defaults.getByRole('alert').textContent()).toMatch(/1~20160/);
   expect(posts.filter(post=>post.path.endsWith('/settings'))).toHaveLength(2);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it.each([['light',420],['dark',420],['dark',1200]] as const)('fits the window in the %s theme at %ipx',async(scheme,width)=>{
  const {page,errors}=await open(width,scheme);
  try{
   expect(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))).toBe(scheme);
   const measured=await page.evaluate(()=>{
    const content=document.getElementById('audit-content')!,frame=content.getBoundingClientRect();
    const boxes=[...document.querySelectorAll('.reset-pass,.reset-pass-list li,.reset-pass-mode select,.reset-pass-list button,.reset-pass-defaults,.reset-pass-fields select,.reset-pass-fields input')].map(node=>node.getBoundingClientRect());
    const text=getComputedStyle(document.querySelector('.reset-pass-state')!),card=getComputedStyle(document.querySelector('.account-detail')!);
    return {count:boxes.length,outside:boxes.filter(box=>box.width<=0||box.left<frame.left-1||box.right>frame.right+1).length,sideways:content.scrollWidth-content.clientWidth,color:text.color,background:card.backgroundColor};
   });
   expect(measured.count).toBeGreaterThanOrEqual(9);
   expect(measured.outside).toBe(0);
   expect(measured.sideways).toBeLessThanOrEqual(1);
   // The text follows the theme's tokens: it is never the same colour as its card.
   expect(measured.color).not.toBe(measured.background);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
});
