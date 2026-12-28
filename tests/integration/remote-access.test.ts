import {createSign,generateKeyPairSync,randomUUID,type KeyObject} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer,request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {RemoteAccessConfig,parsePublicOrigin} from '@agent-os/contracts/remote-access';
import {createAuth,authAddresses,type AuthService} from '../../apps/control/src/auth.ts';
import {requestHeaders} from '../../apps/control/src/settings.ts';
import {RemoteAccessService,registerRemoteAccessRoutes} from '../../apps/control/src/remote-access.ts';
import {CloudflareAccessVerifier,TailscalePeerVerifier,parseLsof,takeIdentityHeaders,type CommandRunner,type PeerVerdict} from '../../apps/control/src/remote-access-identity.ts';
import {publicOriginValue,remoteAccessSettingRows} from '../../apps/control/src/remote-access-setting.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {ControlClient} from '../../scripts/agentos-cli/client.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * Remote access (apps/control/src/remote-access.ts): trusted-proxy identity on a real Better Auth (sessions, cookies, CSRF), Cloudflare
 * Access JWT verification against a local JWKS, the Tailscale peer-process check, the predefined command runner (a fake `tailscale` on
 * PATH), and the routes on a real Control (agent credentials refused, CLI routes still refusing proxied requests).
 */

vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

const host='mac.tail1234.ts.net',origin='https://'+host,team='myteam',audience='a'.repeat(64);
const certsUrl='https://myteam.cloudflareaccess.com/cdn-cgi/access/certs';
const keys=generateKeyPairSync('rsa',{modulusLength:2048}),otherKeys=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...keys.publicKey.export({format:'jwk'}),kid:'key-1',alg:'RS256',use:'sig'};
function jwt(claims:Record<string,unknown>,options:{kid?:string;key?:KeyObject;alg?:string}={}){
 const header=Buffer.from(JSON.stringify({alg:options.alg??'RS256',kid:options.kid??'key-1',typ:'JWT'})).toString('base64url');
 const payload=Buffer.from(JSON.stringify(claims)).toString('base64url');
 return header+'.'+payload+'.'+createSign('RSA-SHA256').update(header+'.'+payload).sign(options.key??keys.privateKey).toString('base64url');
}
const nowSeconds=()=>Math.floor(Date.now()/1000);
const goodClaims=(extra:Record<string,unknown>={})=>({aud:[audience],email:'Owner@Example.com',exp:nowSeconds()+600,iat:nowSeconds(),nbf:nowSeconds()-5,iss:'https://myteam.cloudflareaccess.com',type:'app',sub:randomUUID(),...extra});

describe('trusted-proxy header handling and verifiers',()=>{
 it('strips every tailscale-* and cf-access-* header and drops repeated ones',()=>{
  const headers:Record<string,string|string[]|undefined>={'tailscale-user-login':'a@b','tailscale-user-name':'A','cf-access-jwt-assertion':'x.y.z','cf-access-authenticated-user-email':'a@b, c@d',cookie:'k=v'};
  expect(takeIdentityHeaders(headers)).toEqual({'tailscale-user-login':'a@b','tailscale-user-name':'A','cf-access-jwt-assertion':'x.y.z'});
  expect(headers).toEqual({cookie:'k=v'});
  expect(takeIdentityHeaders({cookie:'k=v'})).toBeNull();
 });
 it('verifies Cloudflare Access tokens against the team keys with issuer, AUD and expiry checks, caching the keys',async()=>{
  const fetches:string[]=[];
  const verifier=new CloudflareAccessVerifier({fetch:async url=>{fetches.push(url);return Response.json({keys:[jwk],public_cert:{kid:'key-1',cert:'…'}});}});
  await expect(verifier.verify(jwt(goodClaims()),{team,audience})).resolves.toMatchObject({email:'owner@example.com'});
  await expect(verifier.verify(jwt(goodClaims({aud:'b'.repeat(64)})),{team,audience})).rejects.toMatchObject({kind:'invalid',message:expect.stringContaining('AUD')});
  await expect(verifier.verify(jwt(goodClaims({iss:'https://evil.cloudflareaccess.com'})),{team,audience})).rejects.toMatchObject({kind:'invalid'});
  await expect(verifier.verify(jwt(goodClaims({exp:nowSeconds()-120})),{team,audience})).rejects.toMatchObject({kind:'invalid',message:expect.stringContaining('만료')});
  await expect(verifier.verify(jwt(goodClaims({nbf:nowSeconds()+3600})),{team,audience})).rejects.toMatchObject({kind:'invalid'});
  await expect(verifier.verify(jwt(goodClaims({email:undefined,common_name:'service-token'})),{team,audience})).rejects.toMatchObject({kind:'invalid'});
  await expect(verifier.verify(jwt(goodClaims(),{key:otherKeys.privateKey}),{team,audience})).rejects.toMatchObject({kind:'invalid',message:expect.stringContaining('서명')});
  // alg confusion: an HS256/none header is refused before any key is used.
  const [,payload]=jwt(goodClaims()).split('.');
  await expect(verifier.verify(Buffer.from(JSON.stringify({alg:'none',kid:'key-1'})).toString('base64url')+'.'+payload+'.AA',{team,audience})).rejects.toMatchObject({kind:'invalid'});
  await expect(verifier.verify(Buffer.from(JSON.stringify({alg:'HS256',kid:'key-1'})).toString('base64url')+'.'+payload+'.AA',{team,audience})).rejects.toMatchObject({kind:'invalid'});
  await expect(verifier.verify('not-a-jwt',{team,audience})).rejects.toMatchObject({kind:'invalid'});
  expect(fetches).toEqual([certsUrl]);
 });
 it('refetches the team keys once for an unknown key id, not on every request, and reports an unreachable endpoint as unavailable',async()=>{
  let now=Date.now(),served=[jwk];const fetches:string[]=[];
  const verifier=new CloudflareAccessVerifier({now:()=>now,fetch:async url=>{fetches.push(url);return Response.json({keys:served});}});
  await verifier.verify(jwt(goodClaims()),{team,audience});
  await expect(verifier.verify(jwt(goodClaims(),{kid:'rotated'}),{team,audience})).rejects.toMatchObject({kind:'invalid'});
  expect(fetches).toHaveLength(1);
  now+=60_000;served=[{...otherKeys.publicKey.export({format:'jwk'}),kid:'rotated',alg:'RS256',use:'sig'}];
  await expect(verifier.verify(jwt(goodClaims(),{kid:'rotated',key:otherKeys.privateKey}),{team,audience})).resolves.toMatchObject({email:'owner@example.com'});
  expect(fetches).toHaveLength(2);
  const down=new CloudflareAccessVerifier({fetch:async()=>{throw new Error('getaddrinfo ENOTFOUND');}});
  await expect(down.verify(jwt(goodClaims()),{team,audience})).rejects.toMatchObject({kind:'unavailable'});
 });
 it('accepts a Tailscale peer only when lsof sees our end and the peer is invisible (root) or a Tailscale-signed program',async()=>{
  const socket={remoteAddress:'127.0.0.1',remotePort:51234,localPort:4310};
  const own='p100\ncnode\nf20\nn127.0.0.1:4310->127.0.0.1:51234\n';
  const peer='p200\ncIPNExtension\nf8\nn127.0.0.1:51234->127.0.0.1:4310\n';
  const lsof=await mkdtemp(join(tmpdir(),'remote-lsof-'));const tool=join(lsof,'lsof');await writeFile(tool,'#!/bin/sh\n');await chmod(tool,0o755);
  const runner=(answers:{list:string;exe?:string;verify?:number;team?:string}):CommandRunner=>async(file,args)=>{
   if(file===tool&&args.includes('-iTCP:51234'))return {code:answers.list?0:1,stdout:answers.list,stderr:''};
   if(file===tool&&args.includes('txt'))return {code:0,stdout:'p200\nf\nn'+(answers.exe??'')+'\n',stderr:''};
   if(args[0]==='--verify')return {code:answers.verify??1,stdout:'',stderr:''};
   if(args[0]==='-dv')return {code:0,stdout:'',stderr:'Executable='+answers.exe+'\nTeamIdentifier='+(answers.team??'not set')+'\n'};
   throw new Error('unexpected '+file+' '+args.join(' '));
  };
  const verifier=(answers:Parameters<typeof runner>[0],platform:NodeJS.Platform='darwin')=>new TailscalePeerVerifier({run:runner(answers),lsof:[tool],codesign:'/usr/bin/codesign',pid:100,platform});
  try{
   expect(await verifier({list:own}).verify(socket)).toMatchObject({ok:true});
   // lsof that cannot see Control's own end (missing, sandboxed) fails closed.
   expect(await verifier({list:''}).verify(socket)).toMatchObject({ok:false});
   expect(await verifier({list:own+peer,exe:'/opt/homebrew/bin/curl',verify:1}).verify(socket)).toMatchObject({ok:false,reason:expect.stringContaining('Tailscale이 아닌')});
   expect(await verifier({list:own+peer,exe:'/Users/me/fake/IPNExtension',verify:0,team:'ABCDE12345'}).verify(socket)).toMatchObject({ok:false});
   expect(await verifier({list:own+peer,exe:'/Applications/Tailscale.app/Contents/PlugIns/IPNExtension.appex/Contents/MacOS/IPNExtension',verify:0,team:'W5364U7YZB'}).verify(socket)).toMatchObject({ok:true});
   expect(await verifier({list:own+peer},'linux').verify(socket)).toMatchObject({ok:false});
   expect(await verifier({list:own+'p100\nf21\nn127.0.0.1:51234->127.0.0.1:4310\n'}).verify(socket)).toMatchObject({ok:false,reason:expect.stringContaining('Control 자신')});
   expect(await verifier({list:own}).verify({...socket,remoteAddress:'192.168.1.5'})).toMatchObject({ok:false});
   expect(parseLsof(own+peer).map(item=>item.pid)).toEqual([100,200]);
  }finally{await rm(lsof,{recursive:true,force:true});}
 });
 it('validates the public origin and the trusted-proxy settings',async()=>{
  expect(parsePublicOrigin('https://mac.tail1234.ts.net/')).toBe('https://mac.tail1234.ts.net');
  for(const bad of ['http://mac.tail1234.ts.net','https://user:pw@x.example','https://x.example/path','https://x.example/?q=1','ftp://x','nope'])expect(()=>parsePublicOrigin(bad),bad).toThrow();
  expect(publicOriginValue(null)).toBeNull();
  expect(()=>publicOriginValue('http://x.example')).toThrow(expect.objectContaining({status:422}));
  expect(RemoteAccessConfig.safeParse({tailscale:{trustIdentity:true,host:null},cloudflare:{trustIdentity:false,team:null,audience:null},allowlist:[]}).success).toBe(false);
  expect(RemoteAccessConfig.safeParse({tailscale:{trustIdentity:false,host:null},cloudflare:{trustIdentity:true,team:null,audience:null},allowlist:['a@b.c']}).success).toBe(false);
  expect(RemoteAccessConfig.parse({tailscale:{trustIdentity:true,host:'Mac.Tail1234.ts.net.'},cloudflare:{trustIdentity:true,team:'https://MyTeam.cloudflareaccess.com/',audience},allowlist:['A@B.c','a@b.c']})).toEqual({tailscale:{trustIdentity:true,host:'mac.tail1234.ts.net'},cloudflare:{trustIdentity:true,team:'myteam',audience},allowlist:['a@b.c']});
  const writes:(string|null)[]=[];
  const [row]=remoteAccessSettingRows({readPublicOrigin:async()=>null,writePublicOrigin:async value=>{writes.push(value);}});
  expect(row).toMatchObject({key:'remote.publicOrigin',who:'owner'});
  expect(row!.parse('https://x.example/')).toBe('https://x.example');
  expect(row!.risk('https://x.example',{kind:'owner'},null)).toContain('https://x.example');
  expect(row!.risk(null,{kind:'owner'},null)).toBeNull();
  await row!.write('https://x.example');expect(writes).toEqual(['https://x.example']);
 });
});

describe('trusted-proxy identity on a real owner session store',()=>{
 let f:IntegrationFixture,auth:AuthService,app:FastifyInstance,remote:RemoteAccessService,bin:string,argvLog:string;
 let peer:PeerVerdict,events:{type:string;payload:Record<string,unknown>}[],publicWrites:(string|null)[];
 const health=vi.fn(async(url:string,_init?:RequestInit)=>url===origin+'/api/health'?Response.json({status:'ok',service:'agent-os'}):new Response('nope',{status:404}));
 beforeEach(async()=>{
  f=await integrationFixture();
  const config={...f.config,origin,publicUrl:origin};
  auth=await createAuth(config,f.db);
  bin=await mkdtemp(join(tmpdir(),'remote-bin-'));argvLog=join(bin,'argv.log');
  const status=JSON.stringify({Version:'1.78.1-tabc',BackendState:'Running',Self:{DNSName:host+'.',TailscaleIPs:['100.64.0.1','fd7a:115c:a1e0::1'],UserID:7},CurrentTailnet:{Name:'owner@example.com',MagicDNSSuffix:'tail1234.ts.net',MagicDNSEnabled:true},User:{'7':{LoginName:'owner@example.com'}}});
  const serve=JSON.stringify({TCP:{'443':{HTTPS:true}},Web:{[host+':443']:{Handlers:{'/':{Proxy:'http://127.0.0.1:4310'}}}}});
  await writeFile(join(bin,'tailscale'),"#!/bin/sh\nprintf '%s\\n' \"$*\" >> '"+argvLog+"'\ncase \"$*\" in\n 'status --json') printf '%s' '"+status+"';;\n 'serve status --json') printf '%s' '"+serve+"';;\n *) printf 'ran: %s\\n' \"$*\";;\nesac\n");
  await chmod(join(bin,'tailscale'),0o755);
  peer={ok:true,detail:'test peer'};events=[];publicWrites=[];health.mockClear();
  await f.store.set('config.json',JSON.stringify({vault:f.config.vault,publicUrl:origin}));
  remote=await new RemoteAccessService({db:f.db,auth,store:f.store,config:{origin,publicUrl:origin,controlPort:4310},
   audit:async(type,payload)=>{events.push({type,payload});},writePublicOrigin:async value=>{publicWrites.push(value);},
   env:{PATH:bin,HOME:bin},knownPaths:{tailscale:[],cloudflared:[]},cloudflaredMetricsPorts:[],
   fetch:async(url:string,init?:RequestInit)=>url===certsUrl?Response.json({keys:[jwk]}):health(url,init),
   peer:{verify:async()=>peer}}).load();
  app=Fastify({trustProxy:'127.0.0.1'});
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});return reply.code(500).send({error:{code:'internal_error',message:error instanceof Error?error.message:'?'}});});
  remote.install(app);
  app.get('/api/probe',async request=>({principal:await auth.ownerPrincipal(requestHeaders(request)),saw:request.headers['tailscale-user-login']??null}));
  app.post('/api/probe',async request=>auth.requireOwnerMutation(requestHeaders(request)));
  app.get('/api/owner/session',async(request,reply)=>{const response=await auth.handler(new Request(new URL(request.url,origin),{headers:requestHeaders(request)}),authAddresses(request));return reply.code(response.status).send(await response.json());});
  registerRemoteAccessRoutes(app,{remote,auth});
  // The member page and the public files it loads (collaboration-routes.ts).
  app.get('/member',async request=>({cookie:request.headers.cookie??null,saw:request.headers['tailscale-user-login']??null}));
  app.get('/api/member/session',async request=>({cookie:request.headers.cookie??null}));
  app.get('/assets/index-test.js',async()=>'1');app.get('/icon.svg',async()=>'<svg/>');app.get('/memberships',async()=>'x');
  await app.ready();
 },60_000);
 afterEach(async()=>{await app?.close();await f?.close();await rm(bin,{recursive:true,force:true});});

 const enable=(patch:Partial<RemoteAccessConfig>={})=>remote.saveConfig({tailscale:{trustIdentity:true,host:null},cloudflare:{trustIdentity:true,team,audience},allowlist:['owner@example.com'],...patch});
 const tailnet=(login:string,extra:Record<string,string>={})=>({host,'x-forwarded-for':'100.100.7.9','x-forwarded-proto':'https','tailscale-user-login':login,'tailscale-user-name':'Owner',...extra});
 const cookieOf=(setCookie:string|string[]|undefined)=>String(Array.isArray(setCookie)?setCookie[0]:setCookie??'').split(';')[0]!;

 it('ignores and strips the headers while the mode is off',async()=>{
  const response=await app.inject({url:'/api/probe',headers:tailnet('owner@example.com')});
  expect(response.statusCode).toBe(401);
  expect(response.headers['set-cookie']).toBeUndefined();
  const seen=await app.inject({url:'/api/owner/session',headers:{...tailnet('owner@example.com')}});
  expect(seen.statusCode).toBe(401);
 });
 it('ignores spoofed headers from a non-loopback peer even when enabled',async()=>{
  await enable();
  for(const remoteAddress of ['203.0.113.9','192.168.1.20','100.100.7.9']){
   const response=await app.inject({url:'/api/probe',remoteAddress,headers:tailnet('owner@example.com')});
   expect(response.statusCode,remoteAddress).toBe(401);
   expect(response.headers['set-cookie']).toBeUndefined();
  }
  // A forged Cloudflare token from a non-loopback peer is not even looked at.
  expect((await app.inject({url:'/api/probe',remoteAddress:'203.0.113.9',headers:{host,'cf-access-jwt-assertion':'forged.token.value'}})).statusCode).toBe(401);
 });
 it('signs an allowlisted Tailscale login in as the owner with the normal session cookie; writes still need CSRF',async()=>{
  await enable();
  const first=await app.inject({url:'/api/probe',headers:tailnet('Owner@Example.com')});
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({principal:{kind:'owner',id:'owner:'+f.ownerId},saw:null});
  const cookie=cookieOf(first.headers['set-cookie']);
  expect(cookie).toMatch(/^__Secure-better-auth\.session_token=/);
  expect(String(first.headers['set-cookie'])).toMatch(/HttpOnly/);expect(String(first.headers['set-cookie'])).toMatch(/Secure/);
  // The page's parallel requests share the session just issued.
  const again=await app.inject({url:'/api/probe',headers:tailnet('owner@example.com')});
  expect(cookieOf(again.headers['set-cookie'])).toBe(cookie);
  // The cookie alone is an ordinary owner session.
  expect((await app.inject({url:'/api/probe',headers:{host,cookie}})).statusCode).toBe(200);
  const noCsrf=await app.inject({method:'POST',url:'/api/probe',headers:{host,cookie,origin}});
  expect(noCsrf.statusCode).toBe(403);
  const session=await app.inject({url:'/api/owner/session',headers:{host,cookie}});
  expect(session.statusCode).toBe(200);
  const csrf=session.json<{csrfToken:string}>().csrfToken;
  expect((await app.inject({method:'POST',url:'/api/probe',headers:{host,cookie,origin,'x-agent-os-csrf':csrf}})).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url:'/api/probe',headers:{host,cookie,origin:'https://evil.example','x-agent-os-csrf':csrf}})).statusCode).toBe(403);
  // Listed as a Tailscale session, audited as a remote login.
  const listed=await app.inject({url:'/api/remote-access/sessions',headers:{host,cookie}});
  expect(listed.json<{items:{via:string;identity:string|null;current:boolean}[]}>().items).toEqual(expect.arrayContaining([expect.objectContaining({via:'tailscale',identity:'owner@example.com',current:true}),expect.objectContaining({via:'password'})]));
  expect(events.filter(event=>event.type==='remote_access.login')).toHaveLength(1);
  expect(events.find(event=>event.type==='remote_access.login')?.payload).toMatchObject({via:'tailscale',identity:'owner@example.com',client:'100.100.7.9'});
 });
 it('tarsus-member: never signs a member path or a member browser in as the owner, and refuses nobody there',async()=>{
  await enable({allowlist:['owner@example.com','member@example.com']});
  for(const login of ['owner@example.com','member@example.com','stranger@example.com'])for(const url of ['/member','/member?x=1','/api/member/session','/assets/index-test.js','/icon.svg']){
   const response=await app.inject({url,headers:tailnet(login)});
   expect(response.statusCode,login+' '+url).toBe(200);
   expect(response.headers['set-cookie'],login+' '+url).toBeUndefined();
  }
  expect((await app.inject({url:'/member',headers:tailnet('member@example.com')})).json()).toEqual({cookie:null,saw:null});
  // A member's browser on an owner path stays signed out, also with an allowlisted identity.
  const probe=await app.inject({url:'/api/probe',headers:tailnet('member@example.com',{cookie:'agentos_member_session=x.y'})});
  expect(probe.statusCode).toBe(401);expect(probe.headers['set-cookie']).toBeUndefined();
  expect(events.filter(event=>event.type==='remote_access.login'||event.type==='remote_access.refused')).toEqual([]);
  // Only the exact path segment: anything else is an owner path as before.
  expect((await app.inject({url:'/memberships',headers:tailnet('stranger@example.com')})).statusCode).toBe(403);
 });
 it('refuses a trusted identity that is not on the allowlist with 403',async()=>{
  await enable();
  const response=await app.inject({url:'/api/probe',headers:tailnet('stranger@example.com')});
  expect(response.statusCode).toBe(403);
  expect(response.headers['set-cookie']).toBeUndefined();
  expect(events.some(event=>event.type==='remote_access.refused'&&event.payload.identity==='stranger@example.com')).toBe(true);
 });
 it('does not trust Tailscale headers from this machine itself, another host name, an unverified peer, or alongside a bearer credential',async()=>{
  await enable();
  const cases:[string,Record<string,string>][]=[
   ['own tailnet address',tailnet('owner@example.com',{'x-forwarded-for':'100.64.0.1'})],
   ['spoofed XFF chain ending in our own address',tailnet('owner@example.com',{'x-forwarded-for':'100.100.7.9, 100.64.0.1'})],
   ['no X-Forwarded-For',(({'x-forwarded-for':_drop,...rest})=>rest)(tailnet('owner@example.com'))],
   ['public host',tailnet('owner@example.com',{host:'agentos.example.com'})],
   ['another ts.net host',tailnet('owner@example.com',{host:'other.tail1234.ts.net'})],
   ['bearer credential',tailnet('owner@example.com',{authorization:'Bearer something'})],
  ];
  for(const [name,headers] of cases){
   const response=await app.inject({url:'/api/probe',headers});
   expect(response.statusCode,name).toBe(401);
   expect(response.headers['set-cookie'],name).toBeUndefined();
  }
  peer={ok:false,reason:'Tailscale이 아닌 프로그램(curl)이 보낸 요청입니다.'};
  const forged=await app.inject({url:'/api/probe',headers:tailnet('owner@example.com')});
  expect(forged.statusCode).toBe(401);
  expect(events.some(event=>event.type==='remote_access.ignored'&&String(event.payload.summary).includes('curl'))).toBe(true);
  // With the Tailscale way switched off the same headers are ignored.
  peer={ok:true,detail:'test'};
  await enable({tailscale:{trustIdentity:false,host:null}});
  expect((await app.inject({url:'/api/probe',headers:tailnet('owner@example.com')})).statusCode).toBe(401);
 });
 it('signs in a verified Cloudflare Access identity and refuses bad tokens',async()=>{
  await enable();
  const ok=await app.inject({url:'/api/probe',headers:{host:'agentos.example.com','cf-access-jwt-assertion':jwt(goodClaims()),'cf-access-authenticated-user-email':'owner@example.com'}});
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toMatchObject({principal:{kind:'owner'}});
  expect(cookieOf(ok.headers['set-cookie'])).toMatch(/^__Secure-better-auth\.session_token=/);
  const wrongAud=await app.inject({url:'/api/probe',headers:{'cf-access-jwt-assertion':jwt(goodClaims({aud:['c'.repeat(64)]}))}});
  expect(wrongAud.statusCode).toBe(403);
  const mismatch=await app.inject({url:'/api/probe',headers:{'cf-access-jwt-assertion':jwt(goodClaims()),'cf-access-authenticated-user-email':'someone@else.com'}});
  expect(mismatch.statusCode).toBe(403);
  const forgedSig=await app.inject({url:'/api/probe',headers:{'cf-access-jwt-assertion':jwt(goodClaims(),{key:otherKeys.privateKey})}});
  expect(forgedSig.statusCode).toBe(403);
  const notListed=await app.inject({url:'/api/probe',headers:{'cf-access-jwt-assertion':jwt(goodClaims({email:'guest@example.com'}))}});
  expect(notListed.statusCode).toBe(403);
  // The email header alone (no token) proves nothing.
  expect((await app.inject({url:'/api/probe',headers:{'cf-access-authenticated-user-email':'owner@example.com'}})).statusCode).toBe(401);
 });
 it('does not sign in a trusted identity while login security asks for more than a password (login-security.ts)',async()=>{
  await enable();
  const [owner]=await f.db.sql`SELECT user_id FROM owner_settings`;
  await f.db.sql`INSERT INTO auth_login_security(user_id,mode,token_salt,token_hash) VALUES(${owner!.user_id},'token',${'s'.repeat(22)},${'0'.repeat(64)})`;
  const response=await app.inject({url:'/api/probe',headers:{host:'agentos.example.com','cf-access-jwt-assertion':jwt(goodClaims()),'cf-access-authenticated-user-email':'owner@example.com'}});
  expect(response.statusCode).toBe(401);
  expect(response.headers['set-cookie']).toBeUndefined();
  expect(events.some(event=>event.type==='remote_access.ignored')).toBe(true);
  expect((await f.db.sql`SELECT id FROM auth_session WHERE user_id=${owner!.user_id}`).length).toBe(1);
 });
 it('revokes a session from the list and ends remote sessions when the way is switched off',async()=>{
  await enable();
  const first=await app.inject({url:'/api/probe',headers:tailnet('owner@example.com',{'user-agent':'phone'})});
  const phone=cookieOf(first.headers['set-cookie']);
  const second=await app.inject({url:'/api/probe',headers:{'cf-access-jwt-assertion':jwt(goodClaims()),'user-agent':'laptop'}});
  const laptop=cookieOf(second.headers['set-cookie']);
  const csrf=(await app.inject({url:'/api/owner/session',headers:{host,cookie:laptop}})).json<{csrfToken:string}>().csrfToken;
  const items=(await app.inject({url:'/api/remote-access/sessions',headers:{host,cookie:laptop}})).json<{items:{id:string;via:string}[]}>().items;
  const target=items.find(item=>item.via==='tailscale')!;
  expect((await app.inject({method:'POST',url:'/api/remote-access/sessions/'+target.id+'/revoke',headers:{host,cookie:laptop,origin},payload:{}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:'/api/remote-access/sessions/'+target.id+'/revoke',headers:{host,cookie:laptop,origin,'x-agent-os-csrf':csrf},payload:{}})).json()).toEqual({revoked:true});
  expect((await app.inject({url:'/api/probe',headers:{host,cookie:phone}})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url:'/api/remote-access/sessions/'+target.id+'/revoke',headers:{host,cookie:laptop,origin,'x-agent-os-csrf':csrf},payload:{}})).statusCode).toBe(404);
  expect(events.some(event=>event.type==='remote_access.revoke')).toBe(true);
  // Switching Cloudflare off ends the session it issued.
  await enable({cloudflare:{trustIdentity:false,team,audience}});
  expect((await app.inject({url:'/api/probe',headers:{host,cookie:laptop}})).statusCode).toBe(401);
 });
 it('detects Tailscale through the CLI on PATH and runs only the predefined argv after confirm',async()=>{
  const status=await remote.status(true);
  expect(status.tailscale).toMatchObject({installed:true,path:join(bin,'tailscale'),version:'1.78.1',loggedIn:true,login:'owner@example.com',magicDnsName:host,url:origin,serve:{mapped:true,funnel:false}});
  expect(status.commands.find(command=>command.id==='tailscale-serve')).toMatchObject({display:'tailscale serve --bg --https=443 http://127.0.0.1:4310',runnable:true});
  expect(status.commands.filter(command=>command.provider==='cloudflare').every(command=>!command.runnable)).toBe(true);
  expect(status.candidates).toEqual([origin]);
  // Owner-only: no session → 401; a session without CSRF → 403.
  expect((await app.inject({method:'POST',url:'/api/remote-access/commands/tailscale-serve/run',headers:{host,origin},payload:{confirm:true}})).statusCode).toBe(401);
  await enable();
  const login=await app.inject({url:'/api/probe',headers:tailnet('owner@example.com')});
  const owner=cookieOf(login.headers['set-cookie']);
  const csrf=(await app.inject({url:'/api/owner/session',headers:{host,cookie:owner}})).json<{csrfToken:string}>().csrfToken;
  const headers={host,cookie:owner,origin,'x-agent-os-csrf':csrf};
  expect((await app.inject({method:'POST',url:'/api/remote-access/commands/tailscale-serve/run',headers:{host,cookie:owner,origin},payload:{confirm:true}})).statusCode).toBe(403);
  await writeFile(argvLog,'');
  for(const payload of [{},{confirm:false},{confirm:true,args:['--funnel']},{confirm:true,command:'rm -rf /'}])expect((await app.inject({method:'POST',url:'/api/remote-access/commands/tailscale-serve/run',headers,payload})).statusCode,JSON.stringify(payload)).toBe(422);
  for(const id of ['rm','tailscale-funnel','..%2F..%2Fbin%2Fsh'])expect((await app.inject({method:'POST',url:'/api/remote-access/commands/'+id+'/run',headers,payload:{confirm:true}})).statusCode,id).toBe(422);
  const ran=await app.inject({method:'POST',url:'/api/remote-access/commands/tailscale-serve/run',headers,payload:{confirm:true}});
  expect(ran.statusCode).toBe(200);
  expect(ran.json()).toMatchObject({id:'tailscale-serve',ok:true,exitCode:0,output:'ran: serve --bg --https=443 http://127.0.0.1:4310'});
  const off=await app.inject({method:'POST',url:'/api/remote-access/commands/tailscale-serve-off/run',headers,payload:{confirm:true}});
  expect(off.json()).toMatchObject({ok:true,output:'ran: serve --https=443 off'});
  const lines=(await readFile(argvLog,'utf8')).split('\n').filter(Boolean);
  expect(lines.filter(line=>!['status --json','serve status --json'].includes(line))).toEqual(['serve --bg --https=443 http://127.0.0.1:4310','serve --https=443 off']);
  expect(events.filter(event=>event.type==='remote_access.command').map(event=>event.payload.summary)).toEqual(expect.arrayContaining([expect.stringContaining('실행: tailscale serve --bg'),expect.stringContaining('완료: tailscale serve --bg')]));
  // Health checks only reach a detected address.
  const checked=await app.inject({method:'POST',url:'/api/remote-access/health',headers,payload:{url:origin}});
  expect(checked.json()).toMatchObject({url:origin,ok:true,agentOS:true});
  expect(health).toHaveBeenCalledWith(origin+'/api/health',expect.anything());
  expect((await app.inject({method:'POST',url:'/api/remote-access/health',headers,payload:{url:'http://169.254.169.254'}})).statusCode).toBe(422);
  // The public origin: validated https, confirm required for a change.
  expect((await app.inject({method:'PUT',url:'/api/remote-access/public-origin',headers,payload:{publicOrigin:'http://insecure.example'}})).statusCode).toBe(422);
  expect((await app.inject({method:'PUT',url:'/api/remote-access/public-origin',headers,payload:{publicOrigin:'https://agentos.example.com'}})).statusCode).toBe(409);
  const changed=await app.inject({method:'PUT',url:'/api/remote-access/public-origin',headers,payload:{publicOrigin:'https://agentos.example.com/',confirm:true}});
  expect(changed.statusCode).toBe(200);
  expect(publicWrites).toEqual(['https://agentos.example.com']);
 },60_000);
 it('a missing tailscale CLI blocks the run buttons and shows the commands to copy',async()=>{
  await rm(join(bin,'tailscale'));
  const status=await remote.status(true);
  expect(status.tailscale.installed).toBe(false);
  expect(status.commands.filter(command=>command.runnable)).toEqual([]);
  await expect(remote.runPredefined('tailscale-serve')).rejects.toMatchObject({status:409});
 });
});

async function freePort(){const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();await new Promise<void>(done=>server.close(()=>done()));if(!address||typeof address==='string')throw new Error('no port');return address.port;}
function raw(port:number,method:string,path:string,headers:Record<string,string>,body?:string):Promise<{status:number;body:string}>{
 const {promise,resolve,reject}=Promise.withResolvers<{status:number;body:string}>();
 const req=httpRequest({host:'127.0.0.1',port,method,path,headers:{host:'127.0.0.1:'+port,...headers,...body?{'content-type':'application/json'}:{}}},response=>{let text='';response.setEncoding('utf8');response.on('data',(chunk:string)=>{text+=chunk;});response.on('end',()=>resolve({status:response.statusCode??0,body:text}));});
 req.on('error',reject);req.end(body);
 return promise;
}

describe('remote access routes on a real Control',()=>{
 let f:IntegrationFixture,control:Control|undefined,port:number;
 beforeEach(async()=>{
  f=await integrationFixture();
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  port=await freePort();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const webRoot=join(f.root,'web');await mkdir(webRoot,{recursive:true});await writeFile(join(webRoot,'index.html'),'<!doctype html>');
  control=await createControl({...f.config,controlPort:port,mainGatewayPort:await freePort()},{webRoot});
  await control.app.listen({host:'127.0.0.1',port});
 },120_000);
 afterEach(async()=>{try{await control?.close();}finally{control=undefined;vi.restoreAllMocks();await f?.close();}},60_000);

 it('registers every remote-access route owner-only: agent credentials 403, no session 401',async()=>{
  const {token:agentToken}=await control!.agentPrincipals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});
  const routes=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/remote-access'));
  expect(routes.map(([method,url])=>method+' '+url).sort()).toEqual(['GET /api/remote-access','GET /api/remote-access/sessions','POST /api/remote-access/commands/:id/run','POST /api/remote-access/health','POST /api/remote-access/sessions/:id/revoke','PUT /api/remote-access/public-origin','PUT /api/remote-access/settings']);
  for(const [method,url,policy] of routes){
   expect(policy,url).toBe('deny');
   const path=url.replace(':id',url.includes('commands')?'tailscale-serve':randomUUID());
   const body=method==='GET'?undefined:'{}';
   expect((await raw(port,method,path,{authorization:'Bearer '+agentToken},body)).status,method+' '+url).toBe(403);
   // Without a session: 401, or 403 first for a write without the console's Origin (requireOwnerMutation).
   expect(method==='GET'?[401]:[401,403],method+' '+url+' anonymous').toContain((await raw(port,method,path,{},body)).status);
  }
 },60_000);
 it('keeps the CLI routes refusing proxied requests and strips identity headers before them; lists remote.publicOrigin as an owner-only guarded setting',async()=>{
  const token=(await f.store.get('cli-owner-token'))!;
  const proxied=await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token,'x-forwarded-for':'100.100.7.9','tailscale-user-login':'owner@example.com'});
  expect(proxied.status).toBe(403);
  expect((await raw(port,'GET','/api/cli/overview',{'tailscale-user-login':'owner@example.com','cf-access-jwt-assertion':jwt(goodClaims())})).status).toBe(401);
  expect((await raw(port,'GET','/api/cli/overview',{authorization:'Bearer '+token,'tailscale-user-login':'owner@example.com'})).status).toBe(200);
  // Off by default: identity headers alone never sign anyone in.
  expect((await raw(port,'GET','/api/remote-access',{'tailscale-user-login':'owner@example.com','x-forwarded-for':'100.100.7.9'})).status).toBe(401);
  const settings=await new ControlClient(port,token).settings();
  expect(settings.items.find(item=>item.key==='remote.publicOrigin')).toMatchObject({who:'owner',guarded:true,group:'원격 접속'});
 },60_000);
});
