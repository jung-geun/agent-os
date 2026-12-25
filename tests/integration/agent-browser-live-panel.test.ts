import {fileURLToPath} from 'node:url';
import {chromium,type Browser,type WebSocketRoute} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';

const enabled=process.env.AGENTOS_REAL_CHROME_LIVE==='1';
const root=fileURLToPath(new URL('../..',import.meta.url));
const tab='LIVECHROME01',url='http://127.0.0.1:39999/local';

describe.skipIf(!enabled)('live browser panel in chat',()=>{
 let chrome:Browser,vite:ViteDevServer,base:string;
 beforeAll(async()=>{
  chrome=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true});
  vite=await createServer({root,configFile:false,logLevel:'error',cacheDir:'node_modules/.vite/browser-live-panel',server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null}});
  await vite.listen();base=vite.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },60_000);
 afterAll(async()=>{await chrome?.close();await vite?.close();});
 it('fits 320px, renders frames, routes Chrome input and clears on sandbox fallback',async()=>{
  const page=await chrome.newPage({viewport:{width:1100,height:900}});
  const requests:{path:string;body:unknown}[]=[],input:unknown[]=[];
  let stream:WebSocketRoute|undefined;
  const json=(event:object)=>stream?.send(JSON.stringify(event));
  try{
   await page.routeWebSocket('**/api/browser/stream',ws=>{
    stream=ws;ws.onMessage(message=>input.push(JSON.parse(String(message))));
    json({type:'hello',engine:'chrome',running:false,control:{mode:'agent',epoch:4}});
   });
   await page.route('**/audit-live.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></html>'}));
   await page.route('**/api/**',async route=>{
    const request=route.request(),parsed=new URL(request.url()),path=parsed.pathname;
    if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({contentType:'text/event-stream',body:'retry: 600000\n\n'});
    if(path==='/api/browser/control'||path==='/api/browser/input'){
     const body=request.postDataJSON();requests.push({path:path+parsed.search,body});
     if(body.action==='takeover')json({type:'control',control:{mode:'owner',epoch:5}});
     return route.fulfill({json:{}});
    }
    if(path==='/api/browser')return route.fulfill({json:{state:'stopped',control:{mode:'agent',epoch:8},tabs:[],page:null,image:null,startedAt:null,memoryBytes:1,error:null,sampledAt:new Date().toISOString()}});
    if(path==='/api/browser/engine')return route.fulfill({json:{settings:{engine:'chrome',headless:true,profileDir:null},defaults:{profileDir:'/tmp/fixture'},chrome:{path:null,running:false,owned:false,headless:null},agentBrowser:{path:null,version:null},lastError:null}});
    const fixture=answer(request.method(),path,parsed.searchParams);
    return route.fulfill({status:fixture?200:404,json:fixture?.body??{error:{code:'unmocked',message:'없음'}}});
   });
   await page.addInitScript(()=>localStorage.setItem('agentos.chat.side','session'));
   await page.goto(base+'/audit-live.html?path=%2Ftask-console&width=1000&height=820');
   await page.getByRole('button',{name:'보기',exact:true}).click();
   const panel=page.locator('.chat-panel-side[data-view="browser"]');
   await panel.getByText('이 패널은 Chrome을 시작하지 않습니다.',{exact:false}).waitFor();
   expect((await panel.boundingBox())?.width).toBe(320);
   expect(await panel.getByRole('button',{name:'시작',exact:true}).count()).toBe(0);
   expect(await panel.locator('.agent-browser-address').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
   json({type:'started'});json({type:'tabs',active:tab,tabs:[{id:tab,title:'Local page',url}]});
   const jpg=await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=200;canvas.height=100;return canvas.toDataURL('image/jpeg').split(',')[1]!;});
   const metadata=Buffer.from(JSON.stringify({tab,w:200,h:100,seq:1})),header=Buffer.alloc(3);header[0]=1;header.writeUInt16BE(metadata.length,1);
   stream!.send(Buffer.concat([header,metadata,Buffer.from(jpg,'base64')]));
   await panel.getByRole('img',{name:'브라우저 화면: Local page'}).waitFor();
   expect(await panel.getByRole('link',{name:'외부 브라우저에서 열기'}).getAttribute('href')).toBe(url);
   expect(await panel.getByRole('button',{name:'뒤로'}).isDisabled()).toBe(true);
   await panel.getByRole('button',{name:'직접 제어',exact:true}).click();
   await panel.getByRole('button',{name:'새로 고침'}).click();
   expect(requests).toEqual([
    {path:'/api/browser/control?engine=chrome',body:{action:'takeover',expectedEpoch:4}},
    {path:'/api/browser/input?engine=chrome',body:{expectedEpoch:5,input:{kind:'reload'}}},
   ]);
   await panel.getByRole('textbox',{name:'브라우저 키보드 입력'}).focus();await page.keyboard.type('x');
   await expect.poll(()=>input).toContainEqual(expect.objectContaining({type:'input',tab,epoch:5,input:expect.objectContaining({t:'k',text:'x'})}));
   await panel.getByRole('button',{name:'화면 확대'}).click();
   await panel.getByRole('button',{name:'화면 축소'}).click();
   json({type:'ended',reason:'stopped'});json({type:'hello',engine:'sandbox',running:false,control:{mode:'agent',epoch:8}});
   await panel.getByRole('button',{name:'시작',exact:true}).waitFor();
   expect(await panel.locator('canvas').isHidden()).toBe(true);
   expect(await panel.getByRole('button',{name:'뒤로'}).isDisabled()).toBe(true);
   expect(await panel.getByRole('link',{name:'외부 브라우저에서 열기'}).count()).toBe(0);
  }finally{await page.close();}
 },45_000);
});
