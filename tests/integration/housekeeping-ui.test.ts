import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser} from 'playwright';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {exampleHousekeeping} from './housekeeping-fixtures.ts';
import {answer} from './ui-window-audit-fixtures.ts';
const root=fileURLToPath(new URL('../..',import.meta.url));let server:ViteDevServer,browser:Browser,base:string;
beforeAll(async()=>{browser=await chromium.launch({channel:'chrome'}).catch(()=>chromium.launch());server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'housekeeping-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});await server.listen();base=server.resolvedUrls!.local[0]!;},120000);
afterAll(async()=>{await browser?.close();await server?.close();});
it('420px 설정 창: 종류별 선택, 확인 후 삭제, 보관함에서 되돌리기',async()=>{const v=exampleHousekeeping(),p=await browser.newPage(),calls:string[]=[];
 await p.route(u=>u.pathname==='/audit.html',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><meta charset="utf-8"><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script>'}));
 await p.route(u=>u.pathname.startsWith('/api/'),r=>{const req=r.request(),u=new URL(req.url());let result:unknown=v;if(u.pathname==='/api/housekeeping/apply'){const body=req.postDataJSON();expect(body).toEqual({selected:[{key:'cron:report',revision:'v1'}],action:'delete',confirmDelete:true});calls.push('delete');v.archive.push({id:'fake-archive',name:'주간 보고',action:'delete',expires:Date.now()});v.items.shift();}else if(u.pathname==='/api/housekeeping/restore'){calls.push('restore');v.archive=[];}else if(u.pathname==='/api/owner/session')result={csrfToken:'fake'};else if(u.pathname!=='/api/housekeeping')result=answer(req.method(),u.pathname,u.searchParams)?.body??{};return r.fulfill({json:result});});
 try{await p.goto(base+'audit.html?path=/agent-settings/housekeeping&width=420&height=880');await p.waitForSelector('.hk-pane',{timeout:10000}).catch(async err=>{throw new Error('화면: '+await p.locator('body').innerText()+' · '+err.message);});const pane=p.locator('.hk-pane');await pane.getByRole('button',{name:'크론',exact:true}).click();expect(await pane.locator('article').getByText('문서 분류',{exact:true}).count()).toBe(0);await pane.getByLabel('전체 선택',{exact:true}).check();await pane.getByRole('button',{name:'삭제',exact:true}).click();expect(calls).toEqual([]);await pane.getByRole('button',{name:'삭제 확인'}).click();await pane.getByRole('button',{name:'보관함 (1)'}).click();await pane.getByRole('button',{name:'되돌리기'}).click();await pane.getByText('보관된 항목이 없습니다.').waitFor();expect(calls).toEqual(['delete','restore']);}finally{await p.close();}
},90000);
