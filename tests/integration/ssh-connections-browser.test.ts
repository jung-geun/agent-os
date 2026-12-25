import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,sshConnections,sshScan} from './ui-window-audit-fixtures.ts';

/*
 * 설정 › SSH 연결 (apps/web/src/ssh-connections.tsx) in a real browser: the list with its switches, the add dialog with a pasted and an
 * uploaded key, the fingerprint step, and the errors. The API is answered here; no SSH connection is made and the keys are not keys.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const fakeKey=['BEGIN','END'].map(edge=>'-'.repeat(5)+edge+' OPENSSH PRIVATE KEY'+'-'.repeat(5)).join('\nfake-key-body\n');
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.resolve(null));
describe.skipIf(chrome===null)('SSH 연결 in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(path='/agent-settings/dev-hosts',width=900){
  const page=await browser.newPage({viewport:{width:1680,height:1000},locale:'ko-KR'}),errors:string[]=[],sent:{method:string;path:string;body:Record<string,unknown>|null}[]=[];
  const state={items:structuredClone(sshConnections) as Record<string,unknown>[],scan:sshScan(),scanError:null as string|null,keyError:null as string|null,turnOnError:null as null|{code:string;message:string}};
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)}),fail=(message:string,status=422)=>json({error:{code:'fake',message}},status);
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname.startsWith('/api/ssh-connections')){
    if(method==='GET')return json({items:state.items,problem:null});
    const body=request.postData()?request.postDataJSON() as Record<string,unknown>:null;sent.push({method,path:url.pathname,body});
    const [,,,alias,verb]=url.pathname.split('/'),item=state.items.find(row=>row.alias===alias);
    if(url.pathname.endsWith('/check-key'))return state.keyError?fail(state.keyError):json({type:'ssh-ed25519',fingerprint:'SHA256:fakekeyfingerprint'});
    if(url.pathname.endsWith('/scan'))return state.scanError?fail(state.scanError,503):json(state.scan);
    if(!alias){const added={...structuredClone(sshConnections[0]) as Record<string,unknown>,alias:'new',name:body!.name,state:'connected'};state.items.push(added);return json({item:added,error:null});}
    if(verb==='switch'){if(body!.enabled&&state.turnOnError)return json({item,error:state.turnOnError});Object.assign(item!,{enabled:body!.enabled,state:body!.enabled?'connected':'off',detail:null,partial:null});return json({item,error:null});}
    if(method==='DELETE'){state.items=state.items.filter(row=>row!==item);return json({removed:true});}
    return fail('no answer');
   }
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return reply?json(reply.body,reply.status??200):fail('no fixture',method==='GET'?404:409);
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=900`);
  await page.locator('.sshc-row').first().waitFor({timeout:20_000});
  const row=(name:string)=>page.locator('.sshc-row',{has:page.locator('strong',{hasText:name})});
  return {page,errors,sent,state,row};
 }

 it('shows every connection once with its switch and state, also at the old addresses, and turns one off and on',async()=>{
  const {page,errors,sent,state,row}=await open();
  try{
   expect(await page.locator('.sshc-row').count()).toBe(sshConnections.length);
   expect((await page.locator('.sshc-state').allTextContents())).toEqual(['연결됨','연결됨','꺼짐','인증 필요','호스트 키 확인 필요','연결 안 됨','확인 전']);
   const toggle=row('빌드 서버').getByRole('switch');expect(await toggle.isChecked()).toBe(true);expect(await row('jump').getByRole('switch').isChecked()).toBe(false);
   // The long explanations are folded away; the limit of the switch is said in the open.
   expect(await page.getByText('ssh-agent 다시 확인').count()).toBe(0);expect(await page.locator('.sshc-note').textContent()).toMatch(/막지는 못합니다/);
   await toggle.click();await expect.poll(()=>row('빌드 서버').locator('.sshc-state').textContent()).toBe('꺼짐');expect(sent.at(-1)).toEqual({method:'POST',path:'/api/ssh-connections/build-server/switch',body:{enabled:false}});
   state.turnOnError={code:'ssh_auth_failed',message:'공개 키 인증이 거부되었습니다.'};await toggle.click();await row('빌드 서버').getByRole('alert').waitFor();
   expect(await row('빌드 서버').getByRole('alert').textContent()).toMatch(/거부/);expect(await toggle.isChecked()).toBe(false);
   await page.locator('.sshc-advanced > summary').click();await page.getByText('ssh-agent 다시 확인').waitFor();await page.getByText('SSH 실행 기록').waitFor();expect(errors).toEqual([]);
  }finally{await page.close();}
  const old=await open('/external-agents?tab=ssh');try{expect(await old.page.locator('.sshc-row').count()).toBe(sshConnections.length);expect(old.errors).toEqual([]);}finally{await old.page.close();}
 },60_000);
 it('adds a server with a pasted key after the fingerprint was confirmed',async()=>{
  const {page,errors,sent,row}=await open();
  try{
   await page.getByRole('button',{name:'추가',exact:true}).click();const dialog=page.getByRole('dialog',{name:'SSH 연결 추가'});
   await dialog.getByLabel('이름',{exact:true}).fill('새 서버');await dialog.getByLabel('호스트 이름 또는 IP').fill('deploy@server.example.com');await dialog.getByLabel('SSH 포트').fill('2222');
   await dialog.getByRole('button',{name:'인증 키'}).click();await dialog.getByRole('button',{name:'다음'}).click();expect(await dialog.getByRole('alert').textContent()).toMatch(/개인 키/);expect(sent).toEqual([]);
   await dialog.getByLabel('또는 개인 키 붙여 넣기').fill(fakeKey);await dialog.getByRole('button',{name:'다음'}).click();
   const add=dialog.getByRole('button',{name:'확인하고 추가'});await add.waitFor();expect(await add.isDisabled()).toBe(true);
   expect(await dialog.textContent()).toContain(sshScan().keys[0]!.fingerprint);expect(await dialog.textContent()).toContain('SHA256:fakekeyfingerprint');expect(await dialog.textContent()).not.toContain('PRIVATE KEY');
   expect(sent.map(item=>item.path)).toEqual(['/api/ssh-connections/check-key','/api/ssh-connections/scan']);expect(sent[1]!.body).toEqual({host:'deploy@server.example.com',port:2222});
   await dialog.getByRole('checkbox',{name:/같음을 확인했습니다/}).check();
   // Another key needs its own confirmation.
   await dialog.getByRole('radio').nth(1).check();expect(await add.isDisabled()).toBe(true);await dialog.getByRole('radio').nth(0).check();await dialog.getByRole('checkbox',{name:/같음을 확인했습니다/}).check();
   await add.click();await dialog.waitFor({state:'detached'});await row('새 서버').waitFor();
   expect(sent.at(-1)).toEqual({method:'POST',path:'/api/ssh-connections',body:{name:'새 서버',host:'deploy@server.example.com',port:2222,auth:'key',privateKey:fakeKey,confirmFingerprint:sshScan().keys[0]!.fingerprint}});
   expect(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage})+document.body.innerHTML)).not.toContain('fake-key-body');expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
 it('takes a key file, shows why a key is refused, and stops at a changed host key',async()=>{
  const {page,errors,state,sent}=await open();
  try{
   await page.getByRole('button',{name:'추가',exact:true}).click();const dialog=page.getByRole('dialog',{name:'SSH 연결 추가'});
   await dialog.getByLabel('이름',{exact:true}).fill('새 서버');await dialog.getByLabel('호스트 이름 또는 IP').fill('server.example.com');await dialog.getByRole('button',{name:'인증 키'}).click();
   const file=dialog.locator('input[type=file]');await file.setInputFiles({name:'big',mimeType:'text/plain',buffer:Buffer.alloc(20_000,97)});await dialog.getByText(/너무 큽니다/).waitFor();
   await file.setInputFiles({name:'id_fake',mimeType:'text/plain',buffer:Buffer.from(fakeKey)});await dialog.getByText('id_fake').waitFor();expect(await dialog.textContent()).not.toContain('fake-key-body');
   state.keyError='암호(패스프레이즈)가 걸린 키는 저장할 수 없습니다. 터미널에서 ssh-add로 ssh-agent에 추가하세요.';await dialog.getByRole('button',{name:'다음'}).click();await dialog.getByText(/ssh-add/).waitFor();
   state.keyError=null;state.scan=sshScan('mismatch');await dialog.getByRole('button',{name:'다음'}).click();await dialog.getByText(/중간자 공격/).waitFor();
   expect(await dialog.getByRole('button',{name:'확인하고 추가'}).isDisabled()).toBe(true);expect(sent.some(item=>item.path==='/api/ssh-connections')).toBe(false);
   await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
 it('has the row menu with test, edit, key installation and deletion after a confirmation',async()=>{
  const {page,errors,sent,row}=await open('/agent-settings/dev-hosts',420);
  try{
   await row('GPU 서버').locator('.sshc-menu > summary').click();expect(await page.getByRole('menuitem').allTextContents()).toEqual(['연결 시험','편집…','키 설치…','연결 닫기','삭제…']);
   await page.getByRole('menuitem',{name:'편집…'}).click();const edit=page.getByRole('dialog',{name:/편집/});await edit.waitFor();expect(await edit.textContent()).toContain('저장된 키');await page.keyboard.press('Escape');await edit.waitFor({state:'detached'});
   await row('GPU 서버').locator('.sshc-menu > summary').click();await page.getByRole('menuitem',{name:'삭제…'}).click();expect(sent).toEqual([]);
   await page.getByRole('dialog',{name:/삭제/}).getByRole('button',{name:'삭제',exact:true}).click();await expect.poll(()=>row('GPU 서버').count()).toBe(0);expect(sent.at(-1)).toMatchObject({method:'DELETE',path:'/api/ssh-connections/gpu'});expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
});
