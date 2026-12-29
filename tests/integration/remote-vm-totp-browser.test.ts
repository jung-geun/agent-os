import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/* 설정 → 원격 VM, OpenStack with OTP in a real browser against a fake API: asked for a code, expiry warning, renewal, disconnect. */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
const DAY=24*3600_000,iso=(days:number)=>new Date(Date.now()+days*DAY).toISOString();
const made=(name:string,days:number,state:'ok'|'soon'|'expired')=>({id:'c1',name,user:'demo',project:'lab',createdAt:iso(-1),expiresAt:iso(days),state,leftovers:[]});

describe.skipIf(chrome===null)('원격 VM: OTP가 켜진 OpenStack 계정',()=>{
 let server:ViteDevServer,base='';
 beforeAll(async()=>{
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'remote-vm-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    response.setHeader('content-type','text/html').end(await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>t</title></head><body><div id="root"></div><script type="module" src="/tests/integration/remote-vm-entry.tsx"></script></body></html>'));
   });}}]});
  await server.listen();base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{await server?.close();await chrome?.close();});

 it('asks for the code, sends it once, warns before expiry, renews and disconnects',async()=>{
  const context=await chrome!.newContext({viewport:{width:390,height:844},locale:'ko-KR'}),page=await context.newPage();
  const secret='typed-by-owner',sent:{method:string;path:string;body:any}[]=[],errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  let account:any=null;
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),path=new URL(request.url()).pathname,method=request.method(),body=request.postDataJSON();
   const json=(value:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
   if(path==='/api/owner/session')return json({csrfToken:'csrf'});
   if(method!=='GET')sent.push({method,path,body});
   if(path==='/api/remote-vm/accounts'&&method==='POST'){
    if(!body.passcode)return json({error:{code:'remote_vm_otp_required',message:'일회용 코드를 입력하세요'}},409);
    if(body.passcode==='000000')return json({error:{code:'remote_vm_otp_rejected',message:'코드가 맞지 않습니다'}},422);
    account={id:'a1',provider:'openstack',label:body.label,createdAt:iso(0),updatedAt:iso(0),settings:{authUrl:body.authUrl,method:'application_credential',applicationCredentialId:'c1'},secrets:{password:{set:false,ref:null},applicationCredentialSecret:{set:true,ref:null}},maxCreated:5,created:0,lastTest:null,credential:made('agentos-first',5,'soon')};
    return json(account);
   }
   if(path==='/api/remote-vm/accounts')return json({accounts:account?[account]:[],providers:[],defaultMaxCreated:5,billingWarning:'과금 안내'});
   if(path.endsWith('/credential')){account={...account,credential:made('agentos-second',30,'ok')};return json(account);}
   if(method==='DELETE'){account=null;return json({removed:true,leftRunning:0,credentialsLeft:[],note:'agentos-second 남음'});}
   if(path.endsWith('/vms'))return json({vms:[],created:0,maxCreated:5});
   return json({});
  });
  await page.goto(base);
  await page.getByRole('tab',{name:'OpenStack'}).click();
  await page.getByLabel('계정 이름').fill('os-lab');await page.getByLabel('Keystone 인증 URL').fill('https://keystone.example.invalid/v3');
  await page.getByLabel('사용자 이름').fill('demo');await page.getByLabel('비밀번호',{exact:true}).and(page.locator('input:not([type=radio])')).fill(secret);await page.getByLabel('프로젝트 이름').fill('lab');
  await page.getByRole('button',{name:'계정 저장'}).click();
  await page.getByRole('alert').filter({hasText:'일회용 코드를 입력하세요'}).waitFor();
  const code=page.getByLabel(/일회용 코드/);expect(await code.getAttribute('required')).not.toBeNull();
  const save=page.getByRole('button',{name:'자격 증명 만들고 저장'});
  await code.fill('12');expect(await save.isDisabled()).toBe(true);
  await code.fill('000000');await save.click();
  await page.getByRole('alert').filter({hasText:'코드가 맞지 않습니다'}).waitFor();expect(await code.inputValue()).toBe('');
  await code.fill('123456');await page.getByLabel(/유효 기간/).fill('14');await save.click();
  await page.getByRole('alert').filter({hasText:'곧 만료됩니다'}).waitFor();
  expect(sent.at(-1)!.body).toMatchObject({passcode:'123456',credentialDays:14,password:secret});

  await page.getByRole('button',{name:'자격 증명 갱신…'}).click();
  await page.getByLabel('비밀번호',{exact:true}).fill(secret);await page.getByLabel(/일회용 코드/).fill('654321');
  await page.getByRole('button',{name:'새 자격 증명으로 갱신'}).click();
  await page.getByText('agentos-second').waitFor();expect(await page.getByText('곧 만료됩니다').count()).toBe(0);
  expect(sent.at(-1)).toMatchObject({path:'/api/remote-vm/accounts/a1/credential',body:{password:secret,passcode:'654321',days:30}});
  if(process.env.REMOTE_VM_SHOT)await page.screenshot({path:process.env.REMOTE_VM_SHOT,fullPage:true});

  await page.getByRole('button',{name:'계정 제거…'}).click();
  await page.getByLabel('계정 이름을 정확히 입력하세요').fill('os-lab');
  await page.getByRole('button',{name:'os-lab 제거'}).click();
  await page.getByText('agentos-second 남음').waitFor();expect(sent.at(-1)!.body).toEqual({confirm:'os-lab'});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);
  expect(errors).toEqual([]);await context.close();
 },60000);
});
