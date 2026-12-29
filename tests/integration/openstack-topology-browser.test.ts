import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {topologyAnswer} from './openstack-topology-audit.ts';

/*
 * 설정 › 원격 VM › 네트워크 연결 (apps/web/src/openstack-topology.tsx) in a real browser: where the cables end on a wide window, the card
 * layout of a phone, filtering and the read-only requests. Fake data; no cloud is contacted. TOPOLOGY_SHOTS=<folder> keeps screenshots.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.TOPOLOGY_SHOTS;
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.resolve(null));
describe.skipIf(chrome===null)('OpenStack 네트워크 연결 in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  if(shots)await mkdir(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open({width=990,mobile=false,scheme='light',fail=false}:{width?:number;mobile?:boolean;scheme?:'light'|'dark';fail?:boolean}={}){
  const page=await browser.newPage({viewport:mobile?{width,height:844}:{width:1680,height:1000},locale:'ko-KR',colorScheme:scheme,hasTouch:mobile});
  const errors:string[]=[],requests:string[]=[],state={fail};
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname.startsWith('/api/remote-vm/')){
    requests.push(method+' '+url.pathname);
    if(state.fail&&url.pathname.endsWith('/topology'))return json({error:{code:'remote_vm_auth_failed',message:'OpenStack 인증 실패 (401)'}},401);
   }
   const reply=topologyAnswer(method,url.pathname)??(method==='GET'?answer(method,url.pathname,url.searchParams):null);
   return reply?json(reply.body,reply.status??200):json({error:{code:'fake',message:'no fixture'}},method==='GET'?404:409);
  });
  // Chrome drops every request in flight when a network interface of the host changes (a container starting on a shared machine): open again.
  let interrupted=false;page.on('requestfailed',request=>{if(request.failure()?.errorText==='net::ERR_NETWORK_CHANGED')interrupted=true;});
  const address=`${base}/audit.html?path=${encodeURIComponent('/agent-settings/remote-vm')}&width=${width}&height=900${mobile?'&mobile=1':''}`;
  for(let attempt=0;attempt<4;attempt++){interrupted=false;errors.length=0;requests.length=0;await page.goto(address);if(!interrupted)break;}
  await page.getByRole('button',{name:'네트워크 연결',exact:true}).click({timeout:20_000});
  return {page,errors,requests,state};
 }
 /** Nothing scrolls sideways: the window, the settings pane and the diagram. */
 const overflow=(page:Page)=>page.evaluate(()=>[...document.querySelectorAll('#audit-content, .mac-content, .otp, .otp-board')].filter(element=>element.scrollWidth>element.clientWidth+1).map(element=>element.className+' '+element.scrollWidth+'>'+element.clientWidth));
 /** Each port: where its cable starts and ends, and the middle of the column of the network it goes to. */
 const cables=(page:Page)=>page.evaluate(()=>[...document.querySelectorAll<HTMLElement>('.otp-port')].map(port=>{
  const cable=port.querySelector<HTMLElement>('.otp-cable')!,box=cable.getBoundingClientRect(),socket=port.querySelector('.otp-jack>.otp-socket')!.getBoundingClientRect(),row=port.getBoundingClientRect();
  const head=document.querySelector(`.otp-rail-head>span[data-network="${cable.dataset.network}"]`)?.getBoundingClientRect();
  return {network:cable.dataset.network,state:cable.dataset.state,left:box.left,right:box.right,width:box.width,middle:box.top+box.height/2,socketRight:socket.right,socketMiddle:socket.top+socket.height/2,target:head?head.left+head.width/2:null,top:row.top,bottom:row.bottom,line:getComputedStyle(cable).borderTopStyle};
 }));
 const shoot=async(page:Page,name:string)=>{if(shots)await page.locator('#audit-window').screenshot({path:join(shots,name+'.png')});};

 it('draws each cable from its port to the column of its network in the settings window as it opens',async()=>{
  const {page,errors,requests}=await open();
  try{
   await page.locator('.otp-board[data-fit="rails"] .otp-rail-head').waitFor({timeout:10_000});
   expect(await page.locator('.otp-rail-head').isVisible()).toBe(true);
   const drawn=await cables(page);expect(drawn.length).toBeGreaterThanOrEqual(10);
   for(const cable of drawn){
    expect(Math.abs(cable.right-cable.target!),'ends at its network').toBeLessThanOrEqual(2);
    expect(Math.abs(cable.left-cable.socketRight),'starts at the device socket').toBeLessThanOrEqual(2);
    expect(Math.abs(cable.middle-cable.socketMiddle),'level with the socket').toBeLessThanOrEqual(4);
    expect(cable.middle).toBeGreaterThan(cable.top);expect(cable.middle).toBeLessThan(cable.bottom);
   }
   expect(new Set(drawn.map(cable=>cable.target)).size).toBe(4);
   expect(drawn.find(cable=>cable.state==='down')!.line).toBe('dashed');expect(drawn.find(cable=>cable.state==='up')!.line).toBe('solid');expect(drawn.find(cable=>cable.state==='error')!.line).toBe('double');
   // The network's name at the end of a cable stays for screen readers only.
   expect((await page.locator('.otp-far').first().boundingBox())!.width).toBeLessThanOrEqual(1);
   expect(await overflow(page)).toEqual([]);
   // Each network's line runs unbroken past every device row.
   const gaps=await page.evaluate(()=>{const columns=new Map<number,DOMRect[]>();for(const rail of document.querySelectorAll('.otp-board .otp-rail')){const box=rail.getBoundingClientRect(),key=Math.round(box.left);columns.set(key,[...columns.get(key)??[],box]);}
    return [...columns.values()].map(boxes=>{boxes.sort((a,b)=>a.top-b.top);return Math.max(0,...boxes.slice(1).map((box,index)=>box.top-boxes[index]!.bottom));});});
   expect(gaps.length).toBe(4);expect(Math.max(...gaps)).toBeLessThanOrEqual(2);
   await shoot(page,'wide');
   // Scrolled down the list, the column names stay at the top of the pane.
   await page.locator('.otp-device').last().evaluate(element=>element.scrollIntoView({block:'end'}));
   const head=(await page.locator('.otp-rail-head').boundingBox())!,pane=(await page.locator('.mac-content').boundingBox())!;
   expect(head.y).toBeGreaterThanOrEqual(pane.y-1);expect(head.y).toBeLessThan(pane.y+pane.height/2);
   expect(requests.filter(item=>!item.startsWith('GET '))).toEqual([]);expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('keeps the columns aligned in a maximised window and switches to cards in a narrow one',async()=>{
  const wide=await open({width:1500});
  try{
   await wide.page.locator('.otp-board').waitFor({timeout:10_000});
   for(const cable of await cables(wide.page))expect(Math.abs(cable.right-cable.target!)).toBeLessThanOrEqual(2);
   expect(await overflow(wide.page)).toEqual([]);
   await shoot(wide.page,'maximised');
  }finally{await wide.page.close();}
  const narrow=await open({width:420});
  try{
   await narrow.page.locator('.otp-board').waitFor({timeout:10_000});
   expect((await narrow.page.locator('.otp').boundingBox())!.width).toBeLessThan(480);
   expect(await narrow.page.locator('.otp-rail-head').isVisible()).toBe(false);
   expect(await overflow(narrow.page)).toEqual([]);
   await shoot(narrow.page,'narrow-window');
  }finally{await narrow.page.close();}
 },90_000);

 it('reads as port → cable → network cards on a phone, without sideways scrolling, in both themes',async()=>{
  for(const scheme of ['light','dark'] as const){
   const {page,errors}=await open({width:390,mobile:true,scheme});
   try{
    await page.locator('.otp-board').waitFor({timeout:10_000});
    expect(await page.locator('.otp-rail-head').isVisible()).toBe(false);
    const far=page.locator('.otp-device',{hasText:'tarsus-web-01'}).locator('.otp-far');
    expect(await far.allTextContents()).toEqual(['tarsus-app-tier-network-with-a-rather-long-name-for-layout','tarsus-private']);
    expect((await far.last().boundingBox())!.width).toBeGreaterThan(60);
    for(const cable of await cables(page))expect(cable.width).toBeGreaterThanOrEqual(24);
    expect(await overflow(page)).toEqual([]);
    for(const control of await page.locator('.otp button, .otp select, .rvm .mac-segmented>button').all())expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    expect(errors).toEqual([]);
    await shoot(page,'phone-'+scheme);
   }finally{await page.close();}
  }
 },90_000);

 it('filters by a switch or the list, shows service devices on request and keeps the VM list one click away',async()=>{
  const {page,errors,requests}=await open();
  try{
   const devices=page.locator('.otp-device');await devices.first().waitFor({timeout:10_000});
   const all=await devices.count();
   const db=page.getByRole('button',{name:'tarsus-db 데이터베이스 전용망',exact:true});
   await db.click();expect(await db.getAttribute('aria-pressed')).toBe('true');
   expect(await page.locator('.otp-device-name strong').allTextContents()).toEqual(['tarsus-router-inner','tarsus-db-01']);
   for(const cable of await cables(page))expect(Math.abs(cable.right-cable.target!)).toBeLessThanOrEqual(2);
   await page.getByLabel('네트워크',{exact:true}).selectOption('');expect(await devices.count()).toBe(all);
   await page.getByRole('checkbox',{name:/네트워크 서비스 2개/}).check();expect(await devices.count()).toBe(all+2);
   await page.getByRole('group',{name:'보기'}).getByRole('button',{name:'VM',exact:true}).click();await page.getByRole('button',{name:'VM 만들기…'}).waitFor();
   expect(await page.locator('.otp').count()).toBe(0);
   expect(requests.filter(item=>!item.startsWith('GET '))).toEqual([]);expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('says why it could not read and reads again',async()=>{
  const {page,errors,state}=await open({fail:true});
  try{
   const alert=page.locator('.otp [role="alert"]');await alert.waitFor({timeout:10_000});
   expect(await alert.textContent()).toMatch(/불러오지 못했습니다: OpenStack 인증 실패/);
   expect(await page.locator('.otp-board').count()).toBe(0);
   state.fail=false;await page.getByRole('button',{name:'새로 고침',exact:true}).click();
   await page.locator('.otp-board').waitFor({timeout:10_000});expect(await alert.count()).toBe(0);expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
});
