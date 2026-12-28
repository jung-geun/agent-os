import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {afterAll,afterEach,beforeAll,describe,expect,it} from 'vitest';
import {StudioInvite,studioFrameIsolation,studioIsolationVerified,StudioLog,studioShareLimits,StudioSharingState,ViewerItem} from '@agent-os/contracts/studio-share';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {studioFrameCsp} from '../../apps/control/src/studio-frame.ts';
import {AttemptWindow,refusalFloorMs,viewerAddress} from '../../apps/control/src/studio-shares.ts';
import {viewerCookieName,viewerHeaders,viewerPageCsp,viewerScriptHashes} from '../../apps/control/src/studio-viewer-routes.ts';
import {acceptBody,cookieOf,phrase,shareHarness,signInBody,type ShareHarness} from './studio-share-harness.ts';

/* Sharing an artifact by link with viewer accounts (docs/artifacts.md "Sharing"): the gate, accounts, sessions, shares, refusals, limits, log. */
let h:ShareHarness;
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const item=(id:string)=>'/shared/api/items/'+id;
const signInUrl='/shared/api/sign-in',sessionUrl='/shared/api/session';
const status=async(answer:Promise<{statusCode:number}>)=>(await answer).statusCode;

describe('the gate',()=>{
 it('is closed in the source, needs both browsers, and Control cannot be told otherwise',async()=>{
  expect(studioFrameIsolation).toEqual({safari:false,firefox:false});
  for(const isolation of [studioFrameIsolation,{safari:true,firefox:false},{safari:false,firefox:true}])expect(studioIsolationVerified(isolation)).toBe(false);
  expect(studioIsolationVerified({safari:true,firefox:true})).toBe(true);
  const main=await readFile(new URL('../../apps/control/src/main.ts',import.meta.url),'utf8');
  expect(main).toContain('new StudioShares({');
  expect(main).not.toContain('isolation:');
 });
 it('while it is closed nothing can be shared or signed in to, even with rows from another time; taking away still works',async()=>{
  const open=await shareHarness();
  try{
   const viewer=await open.account('a@example.com'),cookie=await open.signIn('a@example.com'),artifact=await open.artifact(),share=await open.share(artifact,[viewer]);
   expect(await status(open.viewer('GET',item(share.id),{cookie}))).toBe(200);
   (open.shares as unknown as {options:{isolation:unknown}}).options.isolation=studioFrameIsolation;
   expect(await status(open.viewer('GET',item(share.id),{cookie}))).toBe(401);
   expect(await status(open.viewer('POST',signInUrl,{payload:signInBody('a@example.com')}))).toBe(401);
   const grants:[string,string,unknown][]=[['PUT','/api/studio/artifacts/'+artifact+'/share',{viewerIds:[viewer],version:null,expiresAt:null}],['POST','/api/studio/viewers',{login:'b@example.com'}],['POST','/api/studio/viewers/'+viewer+'/invite',undefined],['PATCH','/api/studio/viewers/'+viewer,{disabled:false}]];
   for(const [method,url,body] of grants){
    const refused=await open.owner(method,url,body);
    expect([refused.statusCode,refused.json().error.code],url).toEqual([409,'sharing_locked']);
   }
   expect(StudioSharingState.parse((await open.owner('GET','/api/studio/sharing')).json())).toMatchObject({open:false,reason:expect.stringContaining('Safari'),publicOrigin:null});
   expect((await open.owner('DELETE','/api/studio/artifacts/'+artifact+'/share')).json()).toEqual({revoked:true});
   expect(await status(open.owner('PATCH','/api/studio/viewers/'+viewer,{disabled:true}))).toBe(200);
   expect(await status(open.owner('DELETE','/api/studio/viewers/'+viewer))).toBe(200);
  }finally{await open.close();}
 },60_000);
});

describe('sharing',()=>{
 beforeAll(async()=>{h=await shareHarness();},60_000);
 afterEach(()=>{h.clock.ahead=0;});
 afterAll(async()=>{await h.close();});

 it('migration 0058 is expand-only, comes right after 0056 and refers to no owner table',async()=>{
  const dir=join(import.meta.dirname,'../../packages/db/migrations'),name='0058_studio_shares.sql',sql=await readFile(join(dir,name),'utf8');
  expect(classifyMigration(name,sql)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  const files=(await readdir(dir)).filter(file=>file.endsWith('.sql')).sort();expect(files[files.indexOf(name)-1]).toBe('0056_studio_artifacts.sql');
  expect(sql.replace(/--.*$/gm,'')).not.toMatch(/auth_|owner/);
 });

 it('is for the owner alone: every route refuses without the session, and every route is denied to agents',async()=>{
  const id=randomUUID(),routes:[string,string][]=[['GET','/api/studio/sharing'],['GET','/api/studio/sharing/log'],['POST','/api/studio/viewers'],['PATCH','/api/studio/viewers/'+id],['DELETE','/api/studio/viewers/'+id],['POST','/api/studio/viewers/'+id+'/invite'],['POST','/api/studio/viewers/'+id+'/sign-out'],['GET','/api/studio/artifacts/'+id+'/share'],['PUT','/api/studio/artifacts/'+id+'/share'],['DELETE','/api/studio/artifacts/'+id+'/share']];
  for(const [method,url] of routes)expect(await status(h.app.inject({method:method as 'GET',url,...method==='GET'?{}:{payload:{}}})),method+' '+url).toBe(401);
  const rows=agentRoutePolicies.filter(([,path])=>/^\/shared(?:$|\/)|^\/api\/studio\/(?:sharing|viewers|artifacts\/:id\/share)/.test(path));
  expect(rows).toHaveLength(routes.length+9);
  expect(rows.every(([,,policy])=>policy==='deny')).toBe(true);
 });

 it('an invite works once, expires, and is replaced by the next; only hashes are stored',async()=>{
  const first=StudioInvite.parse((await h.owner('POST','/api/studio/viewers',{login:' Invitee@Example.com '})).json()),token=first.url.split('#')[1]!;
  expect(first.viewer).toMatchObject({login:'invitee@example.com',state:'invited',sessions:0,shares:0});
  expect(first.url).toMatch(/\/shared\/invite#aos_invite_[A-Za-z0-9_-]{43}$/);
  expect(await status(h.owner('POST','/api/studio/viewers',{login:'invitee@example.com'}))).toBe(409);
  let from=0;
  const accept=(value:unknown,typed=phrase)=>h.viewer('POST','/shared/api/invite',{payload:acceptBody(value,typed),ip:'192.0.2.'+ ++from});
  expect(await status(accept(token,'short'))).toBe(422);
  const second=StudioInvite.parse((await h.owner('POST','/api/studio/viewers/'+first.viewer.id+'/invite')).json()),fresh=second.url.split('#')[1]!;
  const refusals=[await accept(token),await accept('aos_invite_'+'x'.repeat(43)),await accept('nonsense')];
  h.clock.ahead=(studioShareLimits.inviteHours+1)*3600_000;refusals.push(await accept(fresh));h.clock.ahead=0;
  // Two at once: one wins.
  const both=await Promise.all([accept(fresh),accept(fresh)]);
  expect(both.map(answer=>answer.statusCode).sort()).toEqual([200,410]);
  refusals.push(both.find(answer=>answer.statusCode===410)!,await accept(fresh));
  expect(new Set(refusals.map(answer=>answer.statusCode+answer.body)).size).toBe(1);
  expect(both.find(answer=>answer.statusCode===200)!.json()).toEqual({login:'invitee@example.com'});
  const cookie=await h.signIn('invitee@example.com'),{sql}=h.f.db;
  const dump=JSON.stringify([await sql`SELECT * FROM studio_viewers`,await sql`SELECT * FROM studio_viewer_invites`,await sql`SELECT * FROM studio_viewer_sessions`,await sql`SELECT * FROM studio_share_log`,h.audits]);
  for(const hidden of [token,fresh,phrase,cookie.split('=')[1]!])expect(dump).not.toContain(hidden);
  // Listed without the link, which is shown once.
  expect((await h.owner('GET','/api/studio/sharing')).body).not.toContain('aos_invite_');
  // A new invite replaces a forgotten password and ends the sessions.
  const reset=StudioInvite.parse((await h.owner('POST','/api/studio/viewers/'+first.viewer.id+'/invite')).json());
  expect(await status(h.viewer('GET',sessionUrl,{cookie}))).toBe(200);
  expect(await status(accept(reset.url.split('#')[1],'another long sentence'))).toBe(200);
  expect(await status(h.viewer('GET',sessionUrl,{cookie}))).toBe(401);
  await expect(h.signIn('invitee@example.com')).rejects.toThrow('sign_in_failed');
  await h.signIn('invitee@example.com',{typed:'another long sentence'});
 },60_000);

 it('sessions: strict cookie of their own, expiry, idle end, sign-out with the CSRF token, no change from another site',async()=>{
  await h.account('session@example.com');
  const signed=await h.viewer('POST',signInUrl,{payload:signInBody('SESSION@example.com')}),header=String(signed.headers['set-cookie']),cookie=cookieOf(signed),{csrfToken}=signed.json();
  expect(header).toMatch(/^agentos_viewer=aos_viewer_[\w-]{43}; Max-Age=86400; Path=\/shared; HttpOnly; SameSite=Strict$/);
  expect(viewerCookieName('https://agent.example')).toBe('__Secure-agentos_viewer');
  expect(signed.headers).toMatchObject(viewerHeaders);
  const alive=()=>status(h.viewer('GET',sessionUrl,{cookie}));
  expect(await alive()).toBe(200);
  h.clock.ahead=(studioShareLimits.idleHours*60+1)*60_000;expect(await alive()).toBe(401);
  for(let hours=3;hours<studioShareLimits.sessionHours;hours+=3){h.clock.ahead=hours*3600_000;expect(await alive()).toBe(200);}
  h.clock.ahead=studioShareLimits.sessionHours*3600_000+1;expect(await alive()).toBe(401);
  h.clock.ahead=0;
  const fresh=await h.signIn('session@example.com'),csrf=(await h.viewer('GET',sessionUrl,{cookie:fresh})).json().csrfToken as string;
  const out=(headers:Record<string,string>)=>status(h.viewer('POST','/shared/api/sign-out',{cookie:fresh,headers}));
  expect(csrf).not.toBe(csrfToken);
  expect(await out({})).toBe(403);
  expect(await out({'x-agentos-viewer-csrf':csrfToken})).toBe(403);
  const wrong:Record<string,string>[]=[{origin:'https://evil.example'},{origin:'null'},{'sec-fetch-site':'cross-site'},{'sec-fetch-site':'same-site'},{'x-agentos-viewer':'0'},{'content-type':'text/plain'}];
  for(const bad of wrong){
   expect(await out({'x-agentos-viewer-csrf':csrf,...bad}),JSON.stringify(bad)).toBe(403);
   expect(await status(h.viewer('POST',signInUrl,{payload:signInBody('session@example.com'),headers:bad})),JSON.stringify(bad)).toBe(403);
  }
  expect(await status(h.viewer('GET',sessionUrl,{cookie:fresh,headers:{'sec-fetch-site':'cross-site'}}))).toBe(403);
  expect(await out({'x-agentos-viewer-csrf':csrf})).toBe(200);
  expect(await status(h.viewer('GET',sessionUrl,{cookie:fresh}))).toBe(401);
  // Signing in again in the same browser ends the session before.
  const one=await h.signIn('session@example.com'),two=cookieOf(await h.viewer('POST',signInUrl,{cookie:one,payload:signInBody('session@example.com')}));
  expect(await status(h.viewer('GET',sessionUrl,{cookie:one}))).toBe(401);
  expect(await status(h.viewer('GET',sessionUrl,{cookie:two}))).toBe(200);
  // No more than the limit of sessions at once: the oldest goes.
  for(let count=0;count<studioShareLimits.sessionsPerViewer;count++){h.clock.ahead=(count+1)*1000;await h.signIn('session@example.com');}
  expect(await status(h.viewer('GET',sessionUrl,{cookie:two}))).toBe(401);
 },60_000);

 it('one answer, and no quicker one, for unknown, revoked, expired and foreign links; nothing else is told',async()=>{
  const mine=await h.account('mine@example.com'),other=await h.account('other@example.com'),cookie=await h.signIn('mine@example.com');
  const make=async(title:string,viewers:string[],more={})=>{const id=await h.artifact({title}),share=await h.share(id,viewers,more);return {id,share};};
  const allowed=await make('보이는 것',[mine]),foreign=await make('남의 비공개 제목',[other]),revoked=await make('거둔 제목',[mine]),expired=await make('지난 제목',[mine],{expiresAt:new Date(Date.now()+60_000).toISOString()});
  await h.owner('DELETE','/api/studio/artifacts/'+revoked.id+'/share');
  const ask=async(id:string,suffix='')=>{const from=performance.now(),response=await h.viewer('GET',item(id)+suffix,{cookie});return {seen:response.statusCode+' '+response.body+JSON.stringify({...response.headers,date:''}),ms:performance.now()-from,response};};
  expect(ViewerItem.parse((await ask(allowed.share.id)).response.json()).title).toBe('보이는 것');
  h.clock.ahead=61_000;
  const cases={unknown:randomUUID(),malformed:'not-an-id',foreign:foreign.share.id,revoked:revoked.share.id,expired:expired.share.id,artifact:allowed.id};
  for(const suffix of ['','/frame','/watch']){
   const answers=await Promise.all(Object.values(cases).map(id=>ask(id,suffix)));
   expect(new Set(answers.map(answer=>answer.seen)).size,suffix).toBe(1);
   expect(answers[0]!.response.json()).toEqual({error:{code:'not_found',message:'링크를 열 수 없습니다.',retryable:false}});
   for(const answer of answers)expect(answer.ms).toBeGreaterThanOrEqual(refusalFloorMs-2);
  }
  // Without a session a link that exists and one that does not are the same as well, and so is the page itself.
  for(const id of [allowed.share.id,...Object.values(cases)])expect((await h.viewer('GET',item(id))).json()).toEqual({error:{code:'unauthorized',message:'로그인이 필요합니다.',retryable:false}});
  const pages=await Promise.all([allowed.share.id,cases.unknown].map(async id=>{const page=await h.viewer('GET','/shared/'+id);return page.statusCode+page.body;}));
  expect(new Set(pages).size).toBe(1);
 },60_000);

 it('gives a viewer the shown version and nothing around it',async()=>{
  const viewer=await h.account('reader@example.com'),cookie=await h.signIn('reader@example.com');
  const get=async(id:string)=>{const response=await h.viewer('GET',item(id),{cookie});expect(response.statusCode).toBe(200);expect(response.headers).toMatchObject(viewerHeaders);return {body:response.body,value:ViewerItem.parse(response.json())};};
  const web=await h.artifact({title:'웹',files:{'index.html':'<h1>v1</h1>','draft.txt':'unused draft'},content:undefined,note:'비공개 버전 메모'}),webShare=await h.share(web,[viewer],{version:1});
  await h.studio.update(web,{content:'<h1>v2</h1>',note:'둘째 메모'},{author:'agent'});
  const first=await get(webShare.id);
  expect(first.value).toMatchObject({title:'웹',kind:'web',entry:'index.html',files:{},framed:true});
  expect(Object.keys(first.value).sort()).toEqual(['entry','files','framed','kind','revision','title']);
  const frame=await h.viewer('GET',item(webShare.id)+'/frame',{cookie});
  expect(frame.headers).toMatchObject({'content-security-policy':studioFrameCsp,'cache-control':'no-store','referrer-policy':'no-referrer','x-robots-tag':expect.stringContaining('noindex')});
  expect(frame.body).toContain('v1');expect(frame.body).not.toContain('v2');expect(frame.body).not.toContain('unused draft');
  // The newest version when the owner says so, on the same link; its revision tells the page to load again.
  expect((await h.share(web,[viewer],{version:null})).id).toBe(webShare.id);
  expect((await h.viewer('GET',item(webShare.id)+'/frame',{cookie})).body).toContain('v2');
  expect((await get(webShare.id)).value.revision).not.toBe(first.value.revision);
  const deck=await h.artifact({title:'발표',kind:'slides',content:JSON.stringify({slides:[{layout:'title',elements:[],notes:'발표자만 볼 메모'}]})}),slides=await get((await h.share(deck,[viewer])).id);
  expect(slides.value.framed).toBe(false);
  expect(slides.value.files).toEqual({'slides.json':'{"slides":[{"layout":"title","elements":[]}]}'});
  const code=await h.artifact({title:'코드',kind:'code',content:undefined,files:{'src/a.py':'print(1)'},entry:'src/a.py'}),codeShare=await h.share(code,[viewer]),source=await get(codeShare.id);
  expect(source.value).toMatchObject({entry:'src/a.py',files:{'src/a.py':'print(1)'},framed:false});
  expect(await status(h.viewer('GET',item(codeShare.id)+'/frame',{cookie}))).toBe(404);
  for(const {body} of [first,slides,source])for(const inside of ['비공개','메모','sessionId','runId','sha256','author','createdAt',web,deck,code,'currentVersion','example.com'])expect(body,inside).not.toContain(inside);
 },60_000);

 it('ends at once: revoking, disabling, deleting, signing out, expiry; also for an open page',async()=>{
  const viewer=await h.account('open@example.com');
  await h.app.listen({host:'127.0.0.1',port:0});
  const port=(h.app.server.address() as AddressInfo).port;
  /** An open page: the events its stream tells, until the server ends it. */
  const page=async(cookie:string,shareId:string)=>{
   const events:string[]=[],done=Promise.withResolvers<number>();
   httpRequest({host:'127.0.0.1',port,path:item(shareId)+'/watch',headers:{cookie}},response=>{response.setEncoding('utf8');response.on('data',(text:string)=>{for(const match of text.matchAll(/event: (\w+)/g))events.push(match[1]!);});response.on('end',()=>done.resolve(performance.now()));}).end();
   for(let turn=0;turn<100&&!events.length;turn++)await wait(10);
   expect(events).toEqual(['alive']);
   return {events,done:done.promise};
  };
  const someone=await h.account('someone@example.com');
  const csrfOf=async(cookie:string)=>String((await h.viewer('GET',sessionUrl,{cookie})).json().csrfToken);
  const ways:[string,(ids:{artifact:string;cookie:string})=>Promise<unknown>,number][]=[
   ['revoked',({artifact})=>h.owner('DELETE','/api/studio/artifacts/'+artifact+'/share'),500],
   ['viewer no longer named',({artifact})=>h.share(artifact,[someone]),500],
   ['artifact deleted',({artifact})=>h.owner('DELETE','/api/studio/artifacts/'+artifact+'?confirm=1'),500],
   ['sessions ended by the owner',()=>h.owner('POST','/api/studio/viewers/'+viewer+'/sign-out'),500],
   ['viewer signed out',async({cookie})=>h.viewer('POST','/shared/api/sign-out',{cookie,headers:{'x-agentos-viewer-csrf':await csrfOf(cookie)}}),500],
   ['expired',({artifact})=>h.share(artifact,[viewer],{expiresAt:new Date(Date.now()+500).toISOString()}),3500],
   ['revoked by another Control',({artifact})=>h.f.db.sql`UPDATE studio_shares SET revoked_at=now() WHERE artifact_id=${artifact}`,3000],
   ['viewer disabled',()=>h.owner('PATCH','/api/studio/viewers/'+viewer,{disabled:true}),500],
  ];
  for(const [name,end,within] of ways){
   const artifact=await h.artifact({title:name}),share=(await h.share(artifact,[viewer])).id,cookie=await h.signIn('open@example.com'),open=await page(cookie,share);
   const from=performance.now();
   await end({artifact,cookie});
   const ended=await Promise.race([open.done,wait(within+500).then(()=>Infinity)]);
   expect(ended-from,name).toBeLessThan(within);
   expect(open.events.at(-1),name).toBe('ended');
   for(const suffix of ['','/frame'])expect(await status(h.viewer('GET',item(share)+suffix,{cookie})),name).toBeGreaterThanOrEqual(401);
  }
  // Disabled: no sign-in, same words as for an unknown name; allowed again: the password still works.
  const no=await h.viewer('POST',signInUrl,{payload:signInBody('open@example.com')}),unknown=await h.viewer('POST',signInUrl,{payload:signInBody('nobody@example.com')});
  expect([no.statusCode,no.body]).toEqual([unknown.statusCode,unknown.body]);
  await h.owner('PATCH','/api/studio/viewers/'+viewer,{disabled:false});
  const cookie=await h.signIn('open@example.com');
  // A new version is announced on a link to the newest one, and a revoked link never comes back.
  const artifact=await h.artifact(),old=(await h.share(artifact,[viewer])).id,open=await page(cookie,old);
  await h.studio.update(artifact,{content:'<p>new</p>'},{author:'agent'});
  for(let turn=0;turn<40&&!open.events.includes('changed');turn++)await wait(100);
  expect(open.events).toContain('changed');
  await h.owner('DELETE','/api/studio/artifacts/'+artifact+'/share');
  const again=(await h.share(artifact,[viewer])).id;
  expect(again).not.toBe(old);
  expect([await status(h.viewer('GET',item(old),{cookie})),await status(h.viewer('GET',item(again),{cookie}))]).toEqual([404,200]);
  // An older Control deletes the artifact's rows: the shares go with it.
  await h.f.db.sql`DELETE FROM studio_artifact_versions WHERE artifact_id=${artifact}`;await h.f.db.sql`DELETE FROM studio_artifacts WHERE id=${artifact}`;
  expect(await h.f.db.sql`SELECT id FROM studio_shares WHERE artifact_id=${artifact}`).toHaveLength(0);
 },90_000);

 it('guessing: limits per address and per account, also for many at once; the same for a name that does not exist',async()=>{
  await h.account('target@example.com');
  const attempt=(login:string,ip:string,typed='a wrong sentence')=>status(h.viewer('POST',signInUrl,{payload:signInBody(login,typed),ip}));
  const burst=await Promise.all(Array.from({length:40},()=>attempt('target@example.com','203.0.113.7')));
  expect(burst.filter(code=>code===401)).toHaveLength(10);
  expect(burst.filter(code=>code===429)).toHaveLength(30);
  // Locked out from there with the right one too; another address is not.
  expect(await attempt('target@example.com','203.0.113.7',phrase)).toBe(429);
  expect(await attempt('target@example.com','203.0.113.8',phrase)).toBe(200);
  for(const [index,login] of ['target@example.com','no-such-account@example.com'].entries()){
   const codes:number[]=[];
   for(let n=0;n<24;n++)codes.push(await attempt(login,'203.0.'+index+'.'+n));
   expect(codes.filter(code=>code===401).length,login).toBe(index?20:10);
   expect(codes.at(-1)).toBe(429);
  }
  h.clock.ahead=16*60_000;
  expect(await attempt('target@example.com','203.0.113.7',phrase)).toBe(200);
 },90_000);

 it('an unknown name takes as long as a known one',async()=>{
  await h.account('timing@example.com');
  const times={known:[] as number[],unknown:[] as number[]};
  for(let n=0;n<6;n++)for(const [kind,login] of [['known','timing@example.com'],['unknown','timing-'+n+'@example.com']] as const){
   const from=performance.now();await h.viewer('POST',signInUrl,{payload:signInBody(login,'a wrong sentence'),ip:'198.18.'+n+'.'+kind.length});times[kind].push(performance.now()-from);
  }
  const middle=(list:number[])=>list.sort((a,b)=>a-b)[3]!;
  expect(middle(times.known)/middle(times.unknown)).toBeGreaterThan(.5);
  expect(middle(times.known)/middle(times.unknown)).toBeLessThan(2);
 },60_000);

 it('the log has time, viewer and coarse address, never a typed name, and stays bounded',async()=>{
  const viewer=await h.account('logged@example.com'),artifact=await h.artifact(),share=await h.share(artifact,[viewer]),cookie=await h.signIn('logged@example.com',{ip:'203.0.113.99'}),{sql}=h.f.db;
  for(let n=0;n<3;n++)await h.viewer('GET',item(share.id),{cookie,ip:'203.0.113.99'});
  await h.viewer('GET',item(randomUUID()),{cookie,ip:'203.0.113.99'});
  await h.viewer('POST',signInUrl,{payload:signInBody('typed-into-the-wrong-field','a wrong sentence'),ip:'2001:db8:1:2:3::9'});
  const all=(await h.owner('GET','/api/studio/sharing/log')).json(),{items}=StudioLog.parse(all);
  expect(items[0]).toMatchObject({type:'sign-in-failed',viewer:null,address:'2001:db8:1::*'});
  expect(items[1]).toMatchObject({type:'refused',viewer:'logged@example.com',artifactId:null,address:'203.0.113.*'});
  expect(items[2]).toMatchObject({type:'opened',viewer:'logged@example.com',artifactId:artifact});
  expect(items[3]).toMatchObject({type:'sign-in',viewer:'logged@example.com'});
  expect(JSON.stringify(all)).not.toMatch(/typed-into|203\.0\.113\.99/);
  expect(StudioLog.parse((await h.owner('GET','/api/studio/sharing/log?artifact='+artifact)).json()).items).toHaveLength(1);
  // A flood of failures does not push the openings out, and old lines go.
  const now=new Date().toISOString();
  await h.f.db.tx(async tx=>{for(let n=0;n<1500;n++)await tx`INSERT INTO studio_share_log(at,type,viewer,address) VALUES(${now},'sign-in-failed',NULL,'x')`;});
  await sql`INSERT INTO studio_share_log(at,type,viewer,address) VALUES(${new Date(Date.now()-91*86_400_000).toISOString()},'opened','old','x')`;
  await h.viewer('POST',signInUrl,{payload:signInBody('nobody-here','a wrong sentence'),ip:'192.0.2.77'});
  const [count]=await sql`SELECT count(*) AS n FROM studio_share_log WHERE type IN ('sign-in-failed','sign-in-locked','refused')`;
  expect(Number(count!.n)).toBe(studioShareLimits.logFailures);
  expect(await sql`SELECT id FROM studio_share_log WHERE viewer='old'`).toHaveLength(0);
  expect((await sql`SELECT id FROM studio_share_log WHERE type='opened'`).length).toBeGreaterThan(0);
 },60_000);

 it('refuses shares that make no sense, and a switch for questions, which do not exist',async()=>{
  const viewer=await h.account('sense@example.com'),artifact=await h.artifact(),put=(body:unknown,id=artifact)=>status(h.owner('PUT','/api/studio/artifacts/'+id+'/share',body)),ok={viewerIds:[viewer],version:1,expiresAt:null};
  expect(await put({...ok,viewerIds:[]})).toBe(422);
  expect(await put({...ok,viewerIds:[randomUUID()]})).toBe(404);
  expect(await put({...ok,version:9})).toBe(404);
  expect(await put({...ok,expiresAt:new Date(Date.now()-1000).toISOString()})).toBe(422);
  expect(await put({...ok,questions:true})).toBe(422);
  expect(await put(ok,randomUUID())).toBe(404);
  expect((await h.owner('GET','/api/studio/artifacts/'+artifact+'/share')).json()).toEqual({share:null});
  expect(await put(ok)).toBe(200);
  expect(await status(h.owner('DELETE','/api/studio/viewers/'+viewer))).toBe(200);
  expect((await h.owner('GET','/api/studio/artifacts/'+artifact+'/share')).json().share.viewerIds).toEqual([]);
 },60_000);
});

describe('small parts',()=>{
 it('addresses are coarse',()=>{
  const ips=['203.0.113.9','::ffff:203.0.113.9','127.0.0.1','::1','2001:db8:1:2:3:4:5:6','2001:db8::1','fe80::1%en0',undefined,'x'];
  expect(ips.map(ip=>viewerAddress(ip).shown)).toEqual(['203.0.113.*','203.0.113.*','이 컴퓨터','이 컴퓨터','2001:db8:1::*','2001:db8:0::*','fe80:0:0::*','알 수 없음','알 수 없음']);
  // One IPv6 network is one source, however many addresses it has.
  expect(viewerAddress('2001:db8:1:2::1').key).toBe(viewerAddress('2001:db8:1:2:ffff::9').key);
 });
 it('attempts count from their start and come back on success',()=>{
  let now=0;const window=new AttemptWindow(()=>now,1000),key=[{key:'a',limit:2}];
  expect([window.take(key),window.take(key),window.take(key)]).toEqual([0,0,1]);
  window.giveBack(key);expect(window.take(key)).toBe(0);
  now=1001;expect(window.take(key)).toBe(0);
 });
 it('the page policy allows its own files and the hashed scripts only',()=>{
  const hash='sha256-'+'A'.repeat(43)+'=';
  expect(viewerScriptHashes('<meta name="agentos-script-hashes" content="'+hash+' \'unsafe-inline\' https://evil.example">')).toEqual([hash]);
  const csp=viewerPageCsp([hash]);
  expect(csp).toContain("script-src 'self' '"+hash+"';");
  expect(csp).toContain("default-src 'none'");expect(csp).toContain("frame-ancestors 'none'");
  expect(/script-src[^;]*unsafe/.test(csp)).toBe(false);expect(csp).not.toMatch(/https?:|\*/);
 });
});
