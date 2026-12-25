import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {answer,replyAuditAnswer} from './ui-window-audit-fixtures.ts';

const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('model replies in the chat timeline',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:process.env.TMPDIR+'/attribution-vite',server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },180_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 it.each(['light','dark'] as const)('shows scoped metadata and safe external results at 390px (%s)',async theme=>{
  const page=await browser.newPage({viewport:{width:390,height:844},locale:'ko-KR'});
  try{
   await page.addInitScript(([key,value])=>localStorage.setItem(key!,value!),[colorSchemeStorageKey,theme]);
   await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
   await page.route(url=>/^\/(?:api|health)\//.test(url.pathname),async route=>{
    if((await route.request().headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
    const url=new URL(route.request().url()),value=replyAuditAnswer('GET',url.pathname)??answer('GET',url.pathname,url.searchParams);
    return route.fulfill({status:value?.status??(value?200:404),contentType:'application/json',body:JSON.stringify(value?.body??{})});
   });
   await page.goto(`${base}/audit.html?path=%2Ftask-console&width=390&height=844&mobile=1`);
   const stretches=page.locator('.chat-reply-meta[data-change]');
   await stretches.nth(1).waitFor({timeout:60_000});
   expect(await stretches.count()).toBe(2);
   expect(await page.locator('html').getAttribute('data-color-scheme')).toBe(theme);
   expect(await stretches.first().locator('summary').innerText()).toContain('입력 396k (캐시 380k) · 출력 1.2k');
   expect(await stretches.nth(1).locator('summary').innerText()).toContain('대체 모델 · GPT-6.2 Sol');
   await stretches.first().locator('summary').focus();await page.keyboard.press('Enter');
   expect(await stretches.first().locator('li').count()).toBe(2);
   expect(await stretches.first().locator('li').nth(1).innerText()).toContain('2턴');
   const external=page.locator('.chat-external-reply').filter({hasText:'외부 도구'});
   await external.locator('summary').focus();await page.keyboard.press('Space');
   expect(await external.locator('p').innerText()).toContain('<img src=x onerror=alert(1)>');
   expect(await external.locator('img').count()).toBe(0);
   const remote=page.locator('.chat-external-reply').filter({hasText:'외부 A2A 에이전트'});
   expect(await remote.count()).toBe(2);
   expect(await remote.first().locator('summary').innerText()).toContain('reviewer · 완료 · Remote Review Model · low · 입력 123 · 출력 40');
   expect(await remote.nth(1).locator('summary').innerText()).toContain('legacy · 완료 · 모델 정보 없음');
   await remote.first().locator('summary').focus();await page.keyboard.press('Enter');
   expect(await remote.first().locator('p').innerText()).toContain('<img src=x onerror=alert(1)>');
   expect(await remote.first().locator('img').count()).toBe(0);
   expect(await page.locator('.chat-external-reply').filter({hasText:'Neon'}).locator('summary').innerText()).toContain('Gemini Neon');
   const workers=page.locator('.chat-external-reply').filter({hasText:'하위 에이전트'});
   expect(await workers.first().locator('summary').innerText()).toContain('Claude Opus');
   expect(await workers.nth(1).locator('summary').innerText()).toContain('모델 정보 없음');
   expect(await page.locator('.chat-external-reply').filter({hasText:'조언 모델'}).locator('summary').innerText()).toContain('모델 정보 없음');
   const summary=page.locator('.chat-reply-meta').filter({hasText:'모델별 사용량'});
   await summary.locator('summary').click();expect(await summary.innerText()).toContain('보조');
   expect(await summary.innerText()).toContain('Remote Review Model · 응답 1회 · 입력 123 · 출력 40');
   expect(await page.locator('.chat-message-body').evaluateAll(nodes=>nodes.every(node=>node.scrollWidth<=node.clientWidth+1))).toBe(true);
  }finally{await page.close();}
 },120_000);
});
