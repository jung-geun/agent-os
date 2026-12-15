import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page,type Route} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {loginSecurityStatus} from './login-security-ui-fixtures.ts';

/*
 * The sign-in page's login-security steps and the 로그인 보안 settings in a real browser (system Chrome), at 420px and 1200px: the
 * password → second factor step (OTP, passkey, backup code, trust this device), the login token page and its #token= handoff, the
 * refused ?token= query, and the settings page with its OTP QR code. Nothing may scroll sideways or leave the viewport.
 * Screenshots: /tmp/agentos-auth-ui/*.png.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-auth-ui';
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);

describe.skipIf(chrome===null)('login security in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;await mkdir(shots,{recursive:true});
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'auth-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    const path=request.url?.split(/[?#]/)[0];
    if(path!=='/sign-in'&&path!=='/settings'&&path!=='/')return next();
    const html=await vite.transformIndexHtml(path,'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/auth-login-ui-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{await server?.close();await browser?.close();});

 const json=(route:Route,body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
 async function page(width:number,options:{mode:string;firstStep:string}){
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
  const tab=await context.newPage();const posts:{path:string;body:unknown}[]=[];const errors:string[]=[];
  tab.on('pageerror',error=>errors.push(error.message));
  await tab.route('**/api/setup/status',route=>json(route,{ownerConfigured:true,setupComplete:true,localSetupUrl:'http://127.0.0.1:4310/sign-in',signInUrl:base+'/sign-in'}));
  await tab.route('**/api/auth/login/options',route=>json(route,{...options,passkeySupported:true}));
  await tab.route('**/api/auth/login/password',route=>{posts.push({path:'password',body:route.request().postDataJSON()});return json(route,{signedIn:false,secondFactor:['totp','passkey','backup-code'],expiresAt:new Date(Date.now()+300000).toISOString()});});
  await tab.route('**/api/auth/login/second-factor',route=>{posts.push({path:'second-factor',body:route.request().postDataJSON()});return json(route,{error:{code:'invalid_second_factor',message:'코드가 올바르지 않거나 이미 사용되었습니다.',retryable:false}},401);});
  await tab.route('**/api/auth/login/token',route=>{posts.push({path:'token',body:route.request().postDataJSON()});return json(route,{error:{code:'invalid_credentials',message:'로그인 토큰이 올바르지 않습니다.',retryable:false}},401);});
  await tab.route('**/api/owner/session',route=>json(route,{csrfToken:'t'}));
  await tab.route('**/api/owner/security',route=>json(route,loginSecurityStatus));
  await tab.route('**/api/owner/security/totp/begin',route=>json(route,{secret:'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',uri:'otpauth://totp/AgentOS:owner?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=AgentOS&algorithm=SHA1&digits=6&period=30',expiresInSeconds:600}));
  return {tab,posts,errors,close:()=>context.close()};
 }
 /** Nothing scrolls sideways and every visible control stays inside the viewport. */
 async function fits(tab:Page){
  return tab.evaluate(()=>{
   const width=document.documentElement.clientWidth,problems:string[]=[];
   if(document.documentElement.scrollWidth>width+1)problems.push('page scrolls sideways: '+document.documentElement.scrollWidth+' > '+width);
   for(const element of document.querySelectorAll('*')){
    const box=element.getBoundingClientRect();if(!box.width||!box.height)continue;
    if(box.left<-1||box.right>width+1)problems.push(element.tagName+' "'+(element.textContent??'').trim().slice(0,30)+'" '+Math.round(box.left)+'..'+Math.round(box.right));
    const style=getComputedStyle(element);if(element.tagName==='BUTTON'&&element.scrollWidth>element.clientWidth+1&&style.overflow!=='visible')problems.push('clipped button '+(element.textContent??'').trim());
   }
   return problems;
  });
 }

 for(const width of [420,1200]){
  it('password → second factor at '+width+'px',async()=>{
   const {tab,posts,errors,close}=await page(width,{mode:'password+2fa',firstStep:'password'});
   try{
    await tab.goto(base+'/sign-in');
    await tab.getByLabel('아이디 또는 이메일').fill('owner');await tab.getByLabel('비밀번호').fill('Owner-login-password-123!');
    await tab.getByRole('button',{name:'다음'}).click();
    await tab.getByRole('heading',{name:'2차 인증'}).waitFor();
    expect(posts[0]).toEqual({path:'password',body:{identity:'owner',password:'Owner-login-password-123!'}});
    await expect(tab.getByRole('radio',{name:'OTP 앱 코드'}).getAttribute('aria-checked')).resolves.toBe('true');
    await tab.getByLabel('OTP 앱의 6자리 코드').fill('123456');
    await tab.getByText('이 기기를 30일 동안 신뢰').click();
    expect(await fits(tab)).toEqual([]);
    await tab.screenshot({path:shots+'/signin-2fa-'+width+'.png',fullPage:true});
    await tab.getByRole('button',{name:'확인',exact:true}).click();
    await tab.getByRole('alert').filter({hasText:'코드가 올바르지 않거나'}).waitFor();
    expect(posts[1]).toEqual({path:'second-factor',body:{totp:'123456',trustDevice:true}});
    await tab.getByRole('radio',{name:'백업 코드'}).click();
    await tab.getByLabel('백업 코드').fill('abcde-fghjk');
    await expect(tab.getByRole('button',{name:'패스키로 확인'}).count()).resolves.toBe(0);
    await tab.getByRole('radio',{name:'패스키'}).click();await tab.getByRole('button',{name:'패스키로 확인'}).waitFor();
    expect(await fits(tab)).toEqual([]);
    await tab.screenshot({path:shots+'/signin-2fa-options-'+width+'.png',fullPage:true});
    expect(errors).toEqual([]);
   }finally{await close();}
  },60000);

  it('login token page, #token= handoff and refused ?token= at '+width+'px',async()=>{
   const {tab,posts,errors,close}=await page(width,{mode:'token',firstStep:'token'});
   try{
    const token='aos_login_'+'A'.repeat(43);
    await tab.goto(base+'/sign-in#token='+token);
    await tab.getByRole('alert').filter({hasText:'로그인 토큰이 올바르지 않습니다'}).waitFor();
    expect(posts).toEqual([{path:'token',body:{token}}]);
    expect(await tab.evaluate(()=>window.location.href)).toBe(base+'/sign-in');
    expect(await fits(tab)).toEqual([]);
    await tab.screenshot({path:shots+'/signin-token-'+width+'.png',fullPage:true});
    posts.length=0;
    await tab.goto(base+'/sign-in?token='+token);
    await tab.getByText('주소의 ?token= 은 보안상 쓰지 않았습니다').waitFor();
    expect(await tab.evaluate(()=>window.location.href)).toBe(base+'/sign-in');
    await tab.waitForTimeout(300);expect(posts).toEqual([]);
    await expect(tab.getByLabel('로그인 토큰').inputValue()).resolves.toBe('');
    expect(errors).toEqual([]);
   }finally{await close();}
  },60000);

  it('로그인 보안 settings with the OTP QR code at '+width+'px',async()=>{
   const {tab,errors,close}=await page(width,{mode:'password+2fa',firstStep:'password'});
   try{
    await tab.goto(base+'/settings');
    await tab.getByRole('heading',{name:'로그인 보안'}).waitFor();
    for(const heading of ['다시 확인','로그인 방식','OTP 앱 (TOTP)','패스키 (WebAuthn)','백업 코드','로그인 토큰','신뢰 기기 (30일)','로그인 세션','최근 기록','잠겼을 때'])await tab.getByRole('heading',{name:heading,exact:true}).waitFor();
    expect(await tab.getByRole('radio',{name:/패스키만/}).isDisabled()).toBe(true);
    await tab.getByRole('button',{name:'다른 앱으로 다시 등록'}).click();
    await tab.getByRole('img',{name:'OTP 앱 등록 QR 코드'}).waitFor();
    const qr=await tab.getByRole('img',{name:'OTP 앱 등록 QR 코드'}).boundingBox();expect(qr!.width).toBeGreaterThanOrEqual(150);
    expect(await fits(tab)).toEqual([]);
    await tab.screenshot({path:shots+'/settings-'+width+'.png',fullPage:true});
    expect(errors).toEqual([]);
   }finally{await close();}
  },60000);
 }
});
