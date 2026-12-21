import {createServer,type IncomingMessage,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import Fastify from 'fastify';
import {afterAll,afterEach,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {readResetPasses,resetPassCount,resetPassState,resetPassSummary} from '@agent-os/contracts/reset-passes';
import {fetchClaudeResetPasses,fetchCodexResetPasses,readClaudeResetPasses,readCodexResetPasses,readCodexResetSummary,redeemClaudeResetPass,redeemCodexResetPass,resetRequestId,type Credential} from '@agent-os/providers';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {resetPassNotes,usagesText} from '../../apps/control/src/native-model-overview.ts';
import {registerResetPassRoutes} from '../../apps/control/src/reset-pass-routes.ts';
import {ResetPassService,effectiveMode,passRequestId,passUseKey,planResetPasses,readResetPassSettings,resetPassFile,resetPassLimits,resetPassSettingRows,resetPassStateFile,useBlocked,writeResetPassSettings,type PassConnection,type ResetPassModels} from '../../apps/control/src/reset-passes.ts';

/*
 * Reset passes (owner, 2026-12-20; docs/reset-passes.md). Nothing here talks to a real provider: a local HTTP server plays
 * Anthropic's and ChatGPT's endpoints as the vendors' own clients call them, and the clock is injected.
 */
const hour=3600_000,day=24*hour;
const org='11111111-2222-4333-8444-555555555555';
const signIn=(access:string,extra:Record<string,unknown>={})=>({type:'oauth',access,refresh:'fake-refresh',expires:Date.now()+hour,grantedScope:'user:profile user:inference',...extra}) as unknown as Credential;
const inDays=(days:number,from=Date.now())=>new Date(from+days*day).toISOString();
const minute=60_000,inMinutes=(minutes:number,from=Date.now())=>new Date(from+minutes*minute).toISOString();

interface Grant {id:string;label?:string;resets_total?:number;resets_left:number;ends_at?:string|null;clears?:string[];type?:string;paused?:boolean;usable_now?:boolean;use_requires_limit?:boolean;unavailable_reason?:string|null}
interface Account {five:number;week:number;grants:Grant[];credits:{id:string;status:string;reset_type:string;granted_at:string;expires_at:string}[];scope:boolean}
interface Fake {accounts:Map<string,Account>;gets:string[];posts:{path:string;token:string;body:Record<string,unknown>}[];
 /** How the spending calls answer: the default acts like the provider; the others are failures. */
 post:'ok'|'http500'|'garbled'|'not_limited'|'keep_count'|'rate_limited';seen:Set<string>}
const fake:Fake={accounts:new Map(),gets:[],posts:[],post:'ok',seen:new Set()};
let server:Server,base='';
const readBody=async(request:IncomingMessage)=>{let text='';for await(const chunk of request)text+=String(chunk);return text?JSON.parse(text) as Record<string,unknown>:{};};
beforeAll(async()=>{
 server=createServer((request,response)=>void (async()=>{
  const url=new URL(request.url??'/','http://fake.invalid'),token=String(request.headers.authorization??'').replace(/^Bearer /,''),account=fake.accounts.get(token);
  const send=(status:number,body:unknown)=>{response.writeHead(status,{'content-type':'application/json'});response.end(typeof body==='string'?body:JSON.stringify(body));};
  if(!account)return send(401,{error:'fake unauthorized'});
  if(request.method==='GET'){
   fake.gets.push(url.pathname+url.search);
   if(url.pathname==='/api/oauth/usage'){
    if(!account.scope)return send(403,{error:'fake scope'});
    return send(200,{five_hour:{utilization:account.five,resets_at:inDays(0.1)},seven_day:{utilization:account.week,resets_at:inDays(3)},
     ...url.searchParams.get('cedar_ember')==='1'?{cedar_ember:{eligible:true,at_limit:account.five>=100||account.week>=100,grants:account.grants,next_grant_id:account.grants.find(grant=>grant.resets_left>0)?.id??null,cooldown_until:null}}:{}});
   }
   if(url.pathname==='/wham/rate-limit-reset-credits')return send(200,{available_count:account.credits.filter(credit=>credit.status==='available').length,credits:account.credits});
   return send(404,{});
  }
  const body=await readBody(request);fake.posts.push({path:url.pathname,token,body});
  if(fake.post==='http500')return send(500,{error:'fake failure'});
  if(fake.post==='rate_limited')return send(429,{error:'fake slow down'});
  if(fake.post==='garbled')return send(200,'<html>fake</html>');
  if(url.pathname===`/api/organizations/${org}/reset_rate_limits`){
   if(fake.post==='not_limited')return send(200,{result:'not_limited',reason:'not_limited'});
   const grant=account.grants.find(item=>item.id===body.grant_id);
   if(!grant)return send(200,{result:'ineligible',reason:'unknown_grant'});
   if(fake.seen.has(String(body.request_id))||grant.resets_left<=0)return send(200,{result:'already_used',reason:'already_used',resets_left:grant.resets_left});
   fake.seen.add(String(body.request_id));
   if(fake.post!=='keep_count')grant.resets_left--;
   for(const name of grant.clears??['five_hour']){if(name==='five_hour')account.five=0;if(name==='seven_day')account.week=0;}
   return send(200,{result:'reset',resets_left:grant.resets_left,cleared:grant.clears??['five_hour']});
  }
  if(url.pathname==='/wham/rate-limit-reset-credits/consume'){
   const credit=account.credits.find(item=>item.id===body.credit_id);
   if(!credit)return send(200,{outcome:'no_credit'});
   if(credit.status!=='available')return send(200,{outcome:'already_redeemed'});
   if(account.five<100&&account.week<100)return send(200,{outcome:'nothing_to_reset'});
   credit.status='redeemed';account.five=0;account.week=0;
   return send(200,{outcome:'reset',windows_reset:['primary','secondary']});
  }
  return send(404,{});
 })().catch(()=>{response.statusCode=500;response.end();}));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
});
afterAll(async()=>{await new Promise(resolve=>server.close(resolve));});
afterEach(()=>{fake.accounts.clear();fake.gets.length=0;fake.posts.length=0;fake.post='ok';fake.seen.clear();});
const account=(token:string,patch:Partial<Account>={}):Account=>{const value:Account={five:20,week:30,grants:[],credits:[],scope:true,...patch};fake.accounts.set(token,value);return value;};
const sessionGrant=(patch:Partial<Grant>={}):Grant=>({id:'fake-session',label:'5-hour reset',resets_total:2,resets_left:2,ends_at:inDays(3),clears:['five_hour'],type:'session',paused:false,usable_now:true,use_requires_limit:true,...patch});

describe('reading the providers\' answers',()=>{
 it('reads Claude grants: kind, count, expiry, what the provider says about using them now',()=>{
  const reading=readClaudeResetPasses({five_hour:{utilization:10},cedar_ember:{eligible:true,at_limit:false,next_grant_id:'g-full',cooldown_until:'2026-12-25T00:00:00Z',grants:[
   {id:'g-session',label:'Session reset',resets_total:2,resets_left:2,ends_at:'2026-12-23T09:00:00Z',clears:['five_hour'],type:'session',paused:false,usable_now:false,use_requires_limit:true,unavailable_reason:'needs_limit'},
   {id:'g-full',label:'Full',resets_left:1,ends_at:1798000000,clears:['five_hour','seven_day','seven_day_opus'],type:'full',usable_now:true,use_requires_limit:false},
   {id:'g-weekly',resets_left:1,clears:['seven_day']},
   {id:'g-spent',resets_left:0,type:'session'}]}});
  expect(reading.support).toBe('ok');
  expect(reading.passes.map(pass=>[pass.id,pass.kind,pass.count,pass.usableNow,pass.requiresLimit,pass.blockedBy])).toEqual([
   ['g-session','five_hour',2,false,true,'needs_limit'],['g-full','full',1,true,false,undefined],['g-weekly','weekly',1,undefined,true,undefined]]);
  expect(reading.passes[0]!.expiresAt).toBe('2026-12-23T09:00:00.000Z');
  expect(reading.passes[1]!.expiresAt).toBe(new Date(1798000000*1000).toISOString());
  expect(reading.passes[2]!.expiresAt).toBeUndefined();
  expect([reading.next,reading.atLimit,reading.cooldownUntil]).toEqual(['g-full',false,'2026-12-25T00:00:00.000Z']);
 });
 it('says "none", "ineligible" or "unknown" instead of guessing when the answer is missing or unfamiliar',()=>{
  expect(readClaudeResetPasses({five_hour:{utilization:10}}).support).toBe('none');
  expect(readClaudeResetPasses({cedar_ember:{eligible:false,ineligible_reason:'tier'}})).toMatchObject({support:'ineligible',reason:'tier',passes:[]});
  for(const body of [undefined,null,'text',[1,2],{cedar_ember:'soon'},{cedar_ember:[1]},{cedar_ember:{surprise:true}}])expect(readClaudeResetPasses(body).support).toBe('unknown');
  // Rows that cannot be read are left out; the rest stays.
  const mixed=readClaudeResetPasses({cedar_ember:{eligible:true,grants:[null,7,{id:42},{label:'no id',resets_left:1},{id:'ok',resets_left:'many'},{id:'kept',resets_left:1,paused:true,type:'mystery',ends_at:'not a date'}]}});
  expect(mixed.passes).toEqual([{id:'kept',kind:'unknown',count:1,usableNow:false,requiresLimit:true,blockedBy:'paused'}]);
  expect(readClaudeResetPasses({cedar_ember:{eligible:true,grants:[]}})).toMatchObject({support:'ok',passes:[]});
 });
 it('reads ChatGPT reset credits in the shapes the list may take, and falls back to the usage answer\'s count',()=>{
  const soon=inDays(2),credits=[{id:'c1',status:'available',reset_type:'five_hour',granted_at:inDays(-1),expires_at:soon},{id:'c2',status:'redeemed',reset_type:'weekly',expires_at:soon},
   {credit_id:'c3',reset_type:'full_reset',expires_at:Math.floor(Date.parse(soon)/1000)},{id:'c4',status:'available',reset_type:'weekly',expires_at:inDays(-1)},{id:'c5',status:'redeeming',reset_type:'weekly'},{status:'available'}];
  const reading=readCodexResetPasses({available_count:2,credits});
  expect(reading.support).toBe('ok');
  expect(reading.passes.map(pass=>[pass.id,pass.kind,pass.count])).toEqual([['c1','five_hour',1],['c3','full',1]]);
  expect(reading.passes[1]!.expiresAt).toBe(new Date(Math.floor(Date.parse(soon)/1000)*1000).toISOString());
  expect(reading.total).toBeUndefined();
  expect(readCodexResetPasses(credits).passes).toHaveLength(2);
  expect(readCodexResetPasses({items:[{id:'x',reset_type:'something new'}]}).passes).toEqual([{id:'x',kind:'unknown',count:1}]);
  expect(readCodexResetPasses({available_count:3})).toMatchObject({support:'ok',passes:[],total:3});
  expect(readCodexResetPasses({nothing:true},2)).toMatchObject({support:'ok',passes:[],total:2});
  for(const body of [undefined,'text',{nothing:true}])expect(readCodexResetPasses(body).support).toBe('unknown');
  expect([readCodexResetSummary({rate_limit_reset_credits:{available_count:2}}),readCodexResetSummary({rate_limit:{}}),readCodexResetSummary({rate_limit_reset_credits:{available_count:'2'}})]).toEqual([2,undefined,undefined]);
 });
 it('shows the count and the soonest expiry, or why it is not known; a reading from another generation never throws',()=>{
  const now=Date.parse('2026-12-20T00:00:00Z');
  const reading=readResetPasses({checkedAt:'2026-12-20T00:00:00Z',support:'ok',future:'field',passes:[{id:'a',kind:'five_hour',count:1,expiresAt:'2026-12-23T00:00:00Z',extra:1},{id:'b',kind:'new kind',count:1,expiresAt:'2026-12-30T00:00:00Z'},{id:'gone',kind:'full',count:1,expiresAt:'2026-12-19T00:00:00Z'},{nope:true}]});
  expect(reading?.passes.map(pass=>pass.kind)).toEqual(['five_hour','unknown','full']);
  expect([resetPassCount(reading,now),resetPassSummary(reading,now)]).toEqual([2,'초기화권 2장 (가장 빠른 만료 3일 뒤)']);
  expect(resetPassState(readResetPasses({checkedAt:'x',support:'ok',passes:[],total:2}),now)).toBe('2장');
  expect(resetPassState(readResetPasses({checkedAt:'x',support:'ok',passes:[{id:'a',kind:'full',count:1,expiresAt:'2026-12-20T05:00:00Z'}]}),now)).toBe('1장 (가장 빠른 만료 5시간 뒤)');
  expect(resetPassState(readResetPasses({checkedAt:'x',support:'no_scope',passes:[]}),now)).toMatch(/조회 권한 없음/);
  expect(resetPassState(readResetPasses({checkedAt:'x',support:'unsupported',passes:[]}),now)).toMatch(/지원하지 않습니다/);
  expect(resetPassState(readResetPasses({checkedAt:'x',support:'brand new',passes:'?'}),now)).toMatch(/알 수 없음/);
  expect(resetPassState(null,now)).toMatch(/아직 확인/);
  expect([readResetPasses(undefined),readResetPasses('text'),readResetPasses({support:'ok'}),resetPassSummary(readResetPasses({checkedAt:'x',support:'ok',passes:[]}),now)]).toEqual([null,null,null,null]);
 });
});

describe('the provider calls, against a fake server',()=>{
 it('reads Claude passes with a GET on the usage endpoint and never a POST',async()=>{
  account('fake-token-a',{grants:[sessionGrant()]});
  const reading=await fetchClaudeResetPasses(signIn('fake-token-a'),undefined,{baseUrl:base});
  expect(reading).toMatchObject({support:'ok',next:'fake-session',atLimit:false});
  expect(reading.passes).toMatchObject([{id:'fake-session',kind:'five_hour',count:2,usableNow:true}]);
  expect(fake.gets).toEqual(['/api/oauth/usage?cedar_ember=1&skip_spend=1']);
  expect(fake.posts).toEqual([]);
 });
 it('reports a missing scope, an unsupported connection and an unreadable answer without throwing',async()=>{
  account('fake-token-a',{scope:false});
  expect((await fetchClaudeResetPasses(signIn('fake-token-a'),undefined,{baseUrl:base})).support).toBe('no_scope');
  // A sign-in without user:profile and a setup-token are not even asked.
  expect((await fetchClaudeResetPasses(signIn('fake-token-a',{grantedScope:'user:inference'}),undefined,{baseUrl:base})).support).toBe('no_scope');
  expect((await fetchClaudeResetPasses({type:'token',token:'fake-setup-token'} as unknown as Credential,undefined,{baseUrl:base})).support).toBe('no_scope');
  expect((await fetchClaudeResetPasses({type:'api_key',key:'fake-key'} as unknown as Credential,undefined,{baseUrl:base})).support).toBe('unsupported');
  expect(fake.gets).toHaveLength(1);
  expect(await fetchClaudeResetPasses(signIn('fake-unknown-token'),undefined,{baseUrl:base})).toMatchObject({support:'unknown',reason:'http_401'});
  expect(await fetchClaudeResetPasses(signIn('fake-token-a',{expires:Date.now()-1}),undefined,{baseUrl:base})).toMatchObject({support:'unknown',reason:'token_expired'});
  expect(await fetchClaudeResetPasses(signIn('fake-token-a'),undefined,{baseUrl:'http://127.0.0.1:9',timeoutMs:2000})).toMatchObject({support:'unknown',reason:'unreachable'});
 });
 it('spends a Claude pass with one POST that names the program, the grant and the request id',async()=>{
  const state=account('fake-token-a',{five:100,grants:[sessionGrant()]});
  const input={organizationId:org,passId:'fake-session',requestId:'aos-fake-request-1'};
  expect(await redeemClaudeResetPass(signIn('fake-token-a'),input,undefined,{baseUrl:base})).toEqual({outcome:'reset',consumed:'yes',left:1,cleared:['five_hour']});
  expect(fake.posts).toEqual([{path:`/api/organizations/${org}/reset_rate_limits`,token:'fake-token-a',body:{program:'cedar_ember',grant_id:'fake-session',request_id:'aos-fake-request-1'}}]);
  expect(state.five).toBe(0);
  // The same request id again spends nothing more.
  expect(await redeemClaudeResetPass(signIn('fake-token-a'),input,undefined,{baseUrl:base})).toMatchObject({outcome:'already_used',consumed:'no'});
  expect(state.grants[0]!.resets_left).toBe(1);
 });
 it('never retries and says whether a failed call may have spent the pass',async()=>{
  account('fake-token-a',{five:100,grants:[sessionGrant()]});
  const call=()=>redeemClaudeResetPass(signIn('fake-token-a'),{organizationId:org,passId:'fake-session',requestId:'aos-fake-request-2'},undefined,{baseUrl:base});
  fake.post='http500';expect(await call()).toMatchObject({outcome:'error',consumed:'unknown',status:500});
  fake.post='garbled';expect(await call()).toMatchObject({outcome:'error',consumed:'unknown',reason:'unreadable_answer'});
  fake.post='rate_limited';expect(await call()).toMatchObject({outcome:'rate_limited',consumed:'no'});
  fake.post='not_limited';expect(await call()).toMatchObject({outcome:'not_needed',consumed:'no'});
  expect(fake.posts).toHaveLength(4);
  fake.posts.length=0;
  // Nothing is sent for an id the provider would not accept, an expired sign-in or a token that is not a sign-in.
  expect(await redeemClaudeResetPass(signIn('fake-token-a'),{organizationId:org,passId:'Not A Grant',requestId:'r'},undefined,{baseUrl:base})).toMatchObject({outcome:'unavailable',consumed:'no',reason:'malformed_id'});
  expect(await redeemClaudeResetPass(signIn('fake-token-a'),{organizationId:'../evil',passId:'fake-session',requestId:'r'},undefined,{baseUrl:base})).toMatchObject({outcome:'unavailable',consumed:'no'});
  expect(await redeemClaudeResetPass(signIn('fake-token-a',{expires:1}),{organizationId:org,passId:'fake-session',requestId:'r'},undefined,{baseUrl:base})).toMatchObject({outcome:'auth_error',consumed:'no'});
  expect(await redeemClaudeResetPass({type:'token',token:'fake'} as unknown as Credential,{organizationId:org,passId:'fake-session',requestId:'r'},undefined,{baseUrl:base})).toMatchObject({outcome:'auth_error',consumed:'no'});
  expect(fake.posts).toEqual([]);
  expect(await redeemClaudeResetPass(signIn('fake-token-a'),{organizationId:org,passId:'fake-session',requestId:'r'},undefined,{baseUrl:'http://127.0.0.1:9',timeoutMs:2000})).toMatchObject({outcome:'error',consumed:'unknown',reason:'unreachable'});
 });
 it('reads and spends ChatGPT reset credits',async()=>{
  const state=account('fake-token-c',{five:100,credits:[{id:'credit-1',status:'available',reset_type:'five_hour',granted_at:inDays(-2),expires_at:inDays(5)},{id:'credit-0',status:'redeemed',reset_type:'weekly',granted_at:inDays(-9),expires_at:inDays(1)}]});
  const chatgpt=signIn('fake-token-c',{accountId:'fake-account'});
  const reading=await fetchCodexResetPasses(chatgpt,undefined,{baseUrl:base});
  expect(reading.passes).toMatchObject([{id:'credit-1',kind:'five_hour',count:1}]);
  expect(fake.gets).toEqual(['/wham/rate-limit-reset-credits']);
  expect(await redeemCodexResetPass(chatgpt,{passId:'credit-1',requestId:'aos-fake-request-3'},undefined,{baseUrl:base})).toEqual({outcome:'reset',consumed:'yes',cleared:['primary','secondary']});
  expect(fake.posts).toEqual([{path:'/wham/rate-limit-reset-credits/consume',token:'fake-token-c',body:{redeem_request_id:'aos-fake-request-3',credit_id:'credit-1'}}]);
  expect(await redeemCodexResetPass(chatgpt,{passId:'credit-1',requestId:'aos-fake-request-3'},undefined,{baseUrl:base})).toMatchObject({outcome:'already_used',consumed:'no'});
  state.credits.push({id:'credit-2',status:'available',reset_type:'weekly',granted_at:inDays(0),expires_at:inDays(9)});
  expect(await redeemCodexResetPass(chatgpt,{passId:'credit-2',requestId:'aos-fake-request-4'},undefined,{baseUrl:base})).toMatchObject({outcome:'not_needed',consumed:'no'});
  expect(await redeemCodexResetPass(chatgpt,{passId:'credit-9',requestId:'aos-fake-request-5'},undefined,{baseUrl:base})).toMatchObject({outcome:'unavailable',consumed:'no'});
  // The list endpoint missing: the count of the usage answer is kept, else the connection is "unsupported".
  expect(await fetchCodexResetPasses(chatgpt,undefined,{baseUrl:base+'/gone',summary:2})).toMatchObject({support:'ok',passes:[],total:2});
  expect((await fetchCodexResetPasses(chatgpt,undefined,{baseUrl:base+'/gone'})).support).toBe('unsupported');
  expect((await fetchCodexResetPasses({type:'api_key',key:'fake'} as unknown as Credential,undefined,{baseUrl:base})).support).toBe('unsupported');
 });
});

/** The connections as Control lists them, read from and spent on the fake server through the provider package's own calls. */
function world(){
 const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
 const clock={now:Date.now()},told:string[]=[],connections:PassConnection[]=[],tokens=new Map<string,string>(),reads:string[]=[];
 let n=0;
 const stamp=()=>new Date(clock.now).toISOString();
 const models:ResetPassModels={
  connections:async()=>({items:connections}),
  usage:async id=>{
   const connection=connections.find(item=>item.id===id)!,token=tokens.get(id)!,state=fake.accounts.get(token)!;reads.push(id);
   const reading=connection.providerId==='anthropic'?await fetchClaudeResetPasses(signIn(token),undefined,{baseUrl:base}):await fetchCodexResetPasses(signIn(token),undefined,{baseUrl:base});
   connection.account={state:'ok',usage:{checkedAt:stamp(),fiveHour:{usedPercent:state.five,resetsAt:Math.floor(clock.now/1000)+3600},sevenDay:{usedPercent:state.week,resetsAt:Math.floor(clock.now/1000)+3*86400},status:state.five>=100||state.week>=100?'rejected':'allowed',resetPasses:{...reading,checkedAt:stamp()}}};
   return connection;
  },
  useResetPass:async(id,input)=>{
   const connection=connections.find(item=>item.id===id)!,token=tokens.get(id)!;
   return connection.providerId==='anthropic'?redeemClaudeResetPass(signIn(token),{organizationId:org,...input},undefined,{baseUrl:base}):redeemCodexResetPass(signIn(token),input,undefined,{baseUrl:base});
  },
 };
 const service=new ResetPassService({store,models,notifyOwner:async text=>{told.push(text);},now:()=>clock.now,leader:()=>true});
 /** A subscription connection whose quota was last read now. */
 const add=async(providerId:'anthropic'|'openai',patch:Partial<Account>={},createdAt=clock.now-30*day)=>{
  const id=`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`,token='fake-token-'+n;
  account(token,patch);tokens.set(id,token);
  connections.push({id,label:(providerId==='anthropic'?'Claude':'ChatGPT')+' 구독 '+n,providerId,methodId:'oauth',status:'configured',createdAt:new Date(createdAt).toISOString(),plan:{email:`fake${n}@example.invalid`}});
  await models.usage(id,{assertCurrent:async()=>undefined});reads.length=0;
  return {id,state:fake.accounts.get(token)!};
 };
 const apiKey=()=>{const id=`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`;connections.push({id,label:'API 키',providerId:'anthropic',methodId:'api_key',status:'configured',createdAt:new Date(clock.now-day).toISOString()});return id;};
 const audit=async()=>(JSON.parse(files.get(resetPassStateFile)??'{"audit":[]}') as {audit:{trigger:string;outcome:string;consumed?:string;passId:string;by:string}[]}).audit;
 return {store,files,clock,told,connections,models,service,add,apiKey,audit,reads};
}

describe('the four modes',()=>{
 it('notify-only (the default) never uses a pass and tells the owner once per set of passes',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.tick();await w.service.tick();
  expect(fake.posts).toEqual([]);
  expect(w.told).toHaveLength(1);
  expect(w.told[0]).toMatch(/Claude fake1@example\.invalid: 초기화권 2장 \(가장 빠른 만료 3일 뒤\) — 모드: 알림만/);
  // A run that failed for quota does not use it either: the owner never switched an automatic mode on.
  expect(await w.service.exhausted(a.id)).toBe(false);
  // A new pass is a new set: told once more; the same set after hours is not repeated.
  a.state.grants.push(sessionGrant({id:'fake-full',type:'full',clears:['five_hour','seven_day'],ends_at:inDays(20)}));
  w.clock.now+=2*hour;await w.service.tick();w.clock.now+=2*hour;await w.service.tick();
  expect(w.told).toHaveLength(2);
  expect(w.told[1]).toMatch(/초기화권 4장/);
  expect(fake.posts).toEqual([]);
  // The web screen lists what was told (newest first), also when no chat channel is connected.
  expect((await w.service.overview()).notices?.map(notice=>notice.text)).toEqual([w.told[1],w.told[0]]);
  const quiet=world(),files=quiet.files;
  const silent=new ResetPassService({store:quiet.store,models:quiet.models,now:()=>quiet.clock.now,leader:()=>true});
  await quiet.add('anthropic',{grants:[sessionGrant()]});
  await silent.tick();await silent.tick();
  expect((await silent.overview()).notices).toHaveLength(1);
  expect(JSON.parse(files.get(resetPassStateFile)!).notices).toHaveLength(1);
 });
 it('tries a notice again when the chat channel failed, without listing it twice',async()=>{
  const w=world();let fail=true;const sent:string[]=[];
  const service=new ResetPassService({store:w.store,models:w.models,now:()=>w.clock.now,leader:()=>true,notifyOwner:async text=>{if(fail)throw new Error('fake channel down');sent.push(text);}});
  await w.add('anthropic',{grants:[sessionGrant()]});
  await service.tick();expect(sent).toEqual([]);
  fail=false;await service.tick();await service.tick();
  expect(sent).toHaveLength(1);
  expect((await service.overview()).notices).toHaveLength(1);
 });
 it('tells once when a pass is about to expire, whatever the mode above ignore',async()=>{
  // Expires in 20 minutes: inside the default lead of 30 minutes.
  const w=world();await w.add('anthropic',{grants:[sessionGrant({ends_at:inMinutes(20)})]});
  await w.service.tick();w.clock.now+=5*minute;await w.service.tick();
  expect(w.told).toHaveLength(2);
  expect(w.told.filter(text=>text.startsWith('⏰'))).toHaveLength(1);
  expect(w.told.find(text=>text.startsWith('⏰'))).toMatch(/5시간 한도 초기화권 2장이 .*만료됩니다.*"지금 사용"/);
  expect(fake.posts).toEqual([]);
 });
 it('ignore neither uses nor tells, but the passes are still shown',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant({ends_at:inDays(0.2)})]});
  await w.service.setMode(null,'ignore');
  await w.service.tick();
  expect([w.told,fake.posts]).toEqual([[],[]]);
  expect(await w.service.exhausted(a.id)).toBe(false);
  const view=(await w.service.overview()).accounts[0]!;
  expect([view.mode,view.summary]).toEqual(['ignore','2장 (가장 빠른 만료 5시간 뒤)']);
 });
 it('auto-on-exhausted uses one pass when the account is spent, then goes on',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  await w.service.tick();
  expect(fake.posts).toHaveLength(1);
  expect(fake.posts[0]).toMatchObject({path:`/api/organizations/${org}/reset_rate_limits`,body:{program:'cedar_ember',grant_id:'fake-session'}});
  expect(String(fake.posts[0]!.body.request_id)).toMatch(resetRequestId);
  expect(a.state.five).toBe(0);
  // The quota was read again after the reset, so the account balancer sees the refilled window.
  expect(w.connections[0]!.account?.usage?.fiveHour?.usedPercent).toBe(0);
  expect(w.told.at(-1)).toMatch(/^✅ Claude fake1@example\.invalid: 초기화권을 자동으로 사용했습니다 \(한도 소진\)/);
  expect(await w.audit()).toMatchObject([{trigger:'auto-on-exhausted',outcome:'reset',consumed:'yes',passId:'fake-session',by:'schedule'},{trigger:'mode',outcome:'auto-on-exhausted'}]);
  // Not spent any more: nothing else is used, and the smaller set of passes is not announced again.
  const told=w.told.length;
  w.clock.now+=hour;await w.service.tick();w.clock.now+=hour;await w.service.tick();
  expect(fake.posts).toHaveLength(1);
  expect(w.told).toHaveLength(told);
 });
 it('auto-on-exhausted leaves the pass alone while the account still has quota',async()=>{
  const w=world(),a=await w.add('anthropic',{five:97,week:40,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  await w.service.tick();
  expect(await w.service.exhausted(a.id)).toBe(false);
  expect(fake.posts).toEqual([]);
 });
 it('switches to another subscription first, and uses the pass before a pay-per-use key',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]}),b=await w.add('anthropic',{five:10});
  await w.service.setMode(a.id,'auto-on-exhausted');
  await w.service.tick();
  // The balancer would move the run to the other subscription: no pass.
  expect(await w.service.exhausted(a.id,b.id)).toBe(false);
  expect(fake.posts).toEqual([]);
  // The other subscription is spent too, and what is left is an API key (it costs money): the pass comes first.
  b.state.five=100;await w.models.usage(b.id,{assertCurrent:async()=>undefined});
  const key=w.apiKey();
  expect(await w.service.exhausted(a.id,key)).toBe(true);
  expect(fake.posts).toHaveLength(1);
  expect((await w.audit())[0]).toMatchObject({trigger:'auto-on-exhausted',by:'run',outcome:'reset'});
 });
 it('picks the pass that refills the spent limit',async()=>{
  const w=world(),a=await w.add('anthropic',{five:40,week:100,grants:[sessionGrant({usable_now:false,unavailable_reason:'blocked_seven_day'}),sessionGrant({id:'fake-full',type:'full',clears:['five_hour','seven_day'],resets_left:1,ends_at:inDays(20)})]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  // The fake server names the first live grant as next; it cannot be used now, so the full reset is the one.
  await w.service.tick();
  expect(fake.posts.map(post=>post.body.grant_id)).toEqual(['fake-full']);
  expect(a.state.week).toBe(0);
 });
 it('before-expiry uses a pass that is about to expire whatever quota is left',async()=>{
  const w=world(),a=await w.add('anthropic',{five:5,week:5,grants:[sessionGrant({ends_at:inDays(3),use_requires_limit:false})]});
  await w.service.setMode(a.id,'before-expiry');
  await w.service.tick();
  expect(fake.posts).toEqual([]);
  // The lead is 30 minutes (owner, 2026-12-21): 31 minutes before it expires nothing is spent, 29 minutes before it is.
  w.clock.now+=3*day-31*minute;await w.service.tick();
  expect(fake.posts).toEqual([]);
  w.clock.now+=2*minute;await w.service.tick();
  expect(fake.posts).toHaveLength(1);
  expect(w.told.at(-1)).toMatch(/초기화권을 자동으로 사용했습니다 \(만료 임박\)/);
  expect((await w.audit())[0]).toMatchObject({trigger:'before-expiry',outcome:'reset'});
  // before-expiry is not auto-on-exhausted: a spent account alone uses nothing.
  a.state.five=100;w.clock.now+=-2*day;await w.models.usage(a.id,{assertCurrent:async()=>undefined});
  expect(await w.service.exhausted(a.id)).toBe(false);
  expect(fake.posts).toHaveLength(1);
 });
 it('before-expiry follows agent.resetPassExpiryMinutes (default 30), and the hour setting still works',async()=>{
  const w=world(),a=await w.add('anthropic',{grants:[sessionGrant({ends_at:inMinutes(80),use_requires_limit:false})]});
  await w.service.setMode(a.id,'before-expiry');
  await w.service.tick();expect(fake.posts).toEqual([]);
  expect((await w.service.setExpiryMinutes(90)).settings).toMatchObject({expiryMinutes:90,expiryHours:2});
  await w.service.tick();expect(fake.posts).toHaveLength(1);
  expect(resetPassLimits.tickMs).toBe(5*minute);
 });
 it('before-expiry follows agent.resetPassExpiryHours',async()=>{
  const w=world(),a=await w.add('anthropic',{grants:[sessionGrant({ends_at:inDays(3),use_requires_limit:false})]});
  await w.service.setMode(a.id,'before-expiry');
  await w.service.tick();expect(fake.posts).toEqual([]);
  await w.service.setExpiryHours(100);
  await w.service.tick();expect(fake.posts).toHaveLength(1);
 });
 it('before-expiry only tells when the provider says the pass cannot be used now',async()=>{
  const w=world(),a=await w.add('anthropic',{grants:[sessionGrant({ends_at:inMinutes(25),usable_now:false,unavailable_reason:'needs_limit'})]});
  await w.service.setMode(a.id,'before-expiry');
  await w.service.tick();w.clock.now+=5*minute;await w.service.tick();
  expect(fake.posts).toEqual([]);
  const notices=w.told.filter(text=>text.startsWith('⏰'));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(/needs_limit.*자동으로 쓰지 못했습니다/);
 });
 it('uses a ChatGPT reset credit the same way',async()=>{
  const w=world(),a=await w.add('openai',{five:100,credits:[{id:'credit-1',status:'available',reset_type:'five_hour',granted_at:inDays(-1),expires_at:inDays(6)}]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  await w.service.tick();
  expect(fake.posts).toMatchObject([{path:'/wham/rate-limit-reset-credits/consume',body:{credit_id:'credit-1'}}]);
  expect(String(fake.posts[0]!.body.redeem_request_id)).toMatch(resetRequestId);
  expect(a.state.five).toBe(0);
  expect(w.told.at(-1)).toMatch(/^✅ ChatGPT fake1@example\.invalid/);
 });
});

describe('safety of a use',()=>{
 it('never uses a pass automatically on an account the owner did not switch on',async()=>{
  const w=world(),old=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  // No setting at all, then a default of ignore / notify-only: nothing is ever spent.
  for(const mode of [null,'notify-only','ignore'] as const){
   if(mode)await w.service.setMode(null,mode);
   await w.service.tick();expect(await w.service.exhausted(old.id)).toBe(false);
  }
  expect(fake.posts).toEqual([]);
  // The owner makes an automatic mode the default: it covers the accounts connected by then …
  w.clock.now+=hour;await w.service.setMode(null,'auto-on-exhausted');
  // … but not one connected afterwards, which only notifies until the owner switches it on itself.
  const later=await w.add('anthropic',{five:100,grants:[sessionGrant({id:'fake-later'})]},w.clock.now+hour);
  const settings=await w.service.settings();
  expect(effectiveMode(settings,w.connections[0]!)).toEqual({mode:'auto-on-exhausted',own:null,held:false});
  expect(effectiveMode(settings,w.connections[1]!)).toEqual({mode:'notify-only',own:null,held:true});
  w.clock.now+=2*hour;await w.service.tick();
  expect(fake.posts.map(post=>post.body.grant_id)).toEqual(['fake-session']);
  expect(await w.service.exhausted(later.id)).toBe(false);
  expect(w.told.some(text=>text.startsWith('ℹ️ Claude fake2@example.invalid')&&/알림만/.test(text))).toBe(true);
  expect(fake.posts).toHaveLength(1);
  // Switched on for that account by the owner (and the first account is spent again, so there is nowhere to switch to).
  await w.service.setMode(later.id,'auto-on-exhausted');
  old.state.five=100;await w.models.usage(old.id,{assertCurrent:async()=>undefined});
  expect(await w.service.exhausted(later.id)).toBe(true);
  expect(fake.posts.map(post=>post.body.grant_id)).toEqual(['fake-session','fake-later']);
 });
 it('an account\'s own mode overrides the default, in both directions',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant({id:'fake-a'})]}),b=await w.add('anthropic',{five:100,grants:[sessionGrant({id:'fake-b'})]});
  await w.service.setMode(null,'auto-on-exhausted');await w.service.setMode(a.id,'ignore');
  await w.service.tick();
  expect(fake.posts.map(post=>post.body.grant_id)).toEqual(['fake-b']);
  expect(w.told.some(text=>text.includes('fake1@example.invalid'))).toBe(false);
  // Back to the default: the account follows it again.
  await w.service.setMode(a.id,null);
  expect((await w.service.overview()).accounts.map(item=>[item.mode,item.own])).toEqual([['auto-on-exhausted',null],['auto-on-exhausted',null]]);
  await w.service.setMode(null,'notify-only');await w.service.setMode(b.id,'auto-on-exhausted');
  expect((await w.service.overview()).accounts.map(item=>[item.mode,item.own])).toEqual([['notify-only',null],['auto-on-exhausted','auto-on-exhausted']]);
  expect((await w.audit()).filter(entry=>entry.trigger==='mode').map(entry=>entry.outcome)).toEqual(['auto-on-exhausted','notify-only','default','ignore','auto-on-exhausted']);
 });
 it('sends one request for one pass however many runs hit the limit at once',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  const results=await Promise.all([w.service.exhausted(a.id),w.service.exhausted(a.id),w.service.exhausted(a.id),w.service.tick()]);
  expect(fake.posts).toHaveLength(1);
  expect(results.slice(0,3).filter(Boolean)).toHaveLength(1);
 });
 it('never uses the same pass twice, even when the provider still lists it unchanged',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  fake.post='keep_count';
  await w.service.tick();
  expect(fake.posts).toHaveLength(1);
  // Spent again, and the list still shows the pass with the same count: the recorded use blocks it.
  for(let round=0;round<3;round++){a.state.five=100;w.clock.now+=7*hour;await w.service.tick();expect(await w.service.exhausted(a.id)).toBe(false);}
  expect(fake.posts).toHaveLength(1);
  const key=passUseKey(a.id,{id:'fake-session',count:2,expiresAt:readResetPasses(w.connections[0]!.account?.usage?.resetPasses)!.passes[0]!.expiresAt});
  expect(passRequestId(key)).toBe(fake.posts[0]!.body.request_id);
  expect(passRequestId(key)).toBe(passRequestId(key));
 });
 it('does not retry a failed use: one request, one notice, and the audit keeps it',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  fake.post='http500';
  await w.service.tick();
  fake.post='ok';
  for(let round=0;round<4;round++){w.clock.now+=7*hour;await w.service.tick();expect(await w.service.exhausted(a.id)).toBe(false);}
  expect(fake.posts).toHaveLength(1);
  const failures=w.told.filter(text=>text.startsWith('⚠️'));
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatch(/자동 사용\(한도 소진\)이 되지 않았습니다.*실제로 쓰였는지 확인하지 못했습니다.*다시 시도하지 않습니다/);
  expect((await w.audit())[0]).toMatchObject({trigger:'auto-on-exhausted',outcome:'error',consumed:'unknown'});
  expect(a.state.grants[0]!.resets_left).toBe(2);
 });
 it('holds a pass the provider refused without spending it, instead of asking again at every check',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  fake.post='not_limited';
  await w.service.tick();
  for(let round=0;round<5;round++){w.clock.now+=hour;await w.service.tick();}
  expect(fake.posts).toHaveLength(1);
  expect(w.told.filter(text=>text.startsWith('⚠️'))).toHaveLength(1);
  expect(w.told.find(text=>text.startsWith('⚠️'))).toMatch(/초기화권은 쓰이지 않았습니다/);
  expect(useBlocked({at:new Date(0).toISOString(),requestId:'r',trigger:'auto-on-exhausted',state:'pending'},'auto-on-exhausted',Date.now())).toBe('result_unknown');
  expect(useBlocked({at:new Date(0).toISOString(),requestId:'r',trigger:'auto-on-exhausted',state:'done',outcome:'not_needed',consumed:'no'},'auto-on-exhausted',5*hour)).toBe('recently_refused');
  expect(useBlocked({at:new Date(0).toISOString(),requestId:'r',trigger:'auto-on-exhausted',state:'done',outcome:'not_needed',consumed:'no'},'auto-on-exhausted',7*hour)).toBeNull();
 });
 it('checks again just before using: a reading that changed since the decision uses nothing',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  // The stored reading (taken a minute ago) says spent; the provider's window has reset meanwhile.
  a.state.five=12;
  expect(planResetPasses({connection:w.connections[0]!,connections:w.connections,settings:await w.service.settings(),now:w.clock.now}).use).toMatchObject({trigger:'auto-on-exhausted'});
  await w.service.tick();
  expect(w.reads).toEqual([a.id]);
  expect(fake.posts).toEqual([]);
  // Likewise when the pass is gone by then.
  a.state.five=100;a.state.grants[0]!.resets_left=0;w.connections[0]!.account!.usage!.fiveHour!.usedPercent=100;
  await w.service.tick();
  expect(fake.posts).toEqual([]);
  expect(w.told.filter(text=>/자동/.test(text)&&/사용했습니다|되지 않았습니다/.test(text))).toEqual([]);
 });
 it('"지금 사용" spends the chosen pass once, in any mode, and says why when it does not',async()=>{
  const w=world(),a=await w.add('anthropic',{five:30,grants:[sessionGrant({use_requires_limit:false}),sessionGrant({id:'fake-blocked',usable_now:false,unavailable_reason:'needs_limit'})]});
  await w.service.setMode(null,'ignore');
  fake.post='keep_count';
  const told=w.told.length,result=await w.service.useNow(a.id,'fake-session');
  expect(result).toMatchObject({outcome:'reset',consumed:'yes',passId:'fake-session'});
  expect(fake.posts).toHaveLength(1);
  // A second click on the same pass right away is not sent.
  await expect(w.service.useNow(a.id,'fake-session')).rejects.toMatchObject({code:'reset_pass_not_used',status:409});
  await expect(w.service.useNow(a.id,'fake-blocked')).rejects.toThrow(/지금은 이 초기화권을 쓸 수 없다고/);
  await expect(w.service.useNow(a.id,'fake-missing')).rejects.toThrow(/더 이상 없습니다/);
  expect(fake.posts).toHaveLength(1);
  // The owner did it on the screen: no notification, but the audit has it.
  expect(w.told).toHaveLength(told);
  expect((await w.audit())[0]).toMatchObject({trigger:'manual',by:'owner',outcome:'reset',passId:'fake-session'});
 });
 it('limits automatic attempts to one per account in ten minutes',async()=>{
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  await w.service.setMode(a.id,'auto-on-exhausted');
  expect(await w.service.exhausted(a.id)).toBe(true);
  a.state.five=100;w.clock.now+=3*60_000;
  expect(await w.service.exhausted(a.id)).toBe(false);
  expect(fake.posts).toHaveLength(1);
  w.clock.now+=10*60_000;
  expect(await w.service.exhausted(a.id)).toBe(true);
  expect(fake.posts).toHaveLength(2);
 });
});

describe('settings, text and routes',()=>{
 const memory=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};
 it('reads missing, older and damaged settings as the safe default',async()=>{
  const fallback={mode:'notify-only',modeSetAt:null,expiryMinutes:30,expiryHours:1,accounts:{}};
  const store=memory();
  expect(await readResetPassSettings(undefined)).toEqual(fallback);
  expect(await readResetPassSettings(store)).toEqual(fallback);
  for(const text of ['not json','[]','null','{"mode":"use-everything","expiryHours":-3,"accounts":"all"}']){store.files.set(resetPassFile,text);expect(await readResetPassSettings(store)).toEqual(fallback);}
  store.files.set(resetPassFile,JSON.stringify({mode:'before-expiry',expiryHours:48,future:true,accounts:{'00000000-0000-4000-8000-000000000001':'ignore','00000000-0000-4000-8000-000000000002':'new-mode'}}));
  expect(await readResetPassSettings(store)).toEqual({mode:'before-expiry',modeSetAt:null,expiryMinutes:48*60,expiryHours:48,accounts:{'00000000-0000-4000-8000-000000000001':'ignore'}});
  // The old default (24 hours, what a file without a choice carries) becomes the new 30 minutes; a lead in minutes is read as it is.
  store.files.set(resetPassFile,JSON.stringify({mode:'notify-only',expiryHours:24,accounts:{}}));
  expect(await readResetPassSettings(store)).toMatchObject({expiryMinutes:30,expiryHours:1});
  store.files.set(resetPassFile,JSON.stringify({mode:'notify-only',expiryHours:2,expiryMinutes:45,accounts:{}}));
  expect(await readResetPassSettings(store)).toMatchObject({expiryMinutes:45,expiryHours:1});
  store.files.set(resetPassFile,JSON.stringify({mode:'before-expiry',expiryHours:48,future:true,accounts:{'00000000-0000-4000-8000-000000000001':'ignore','00000000-0000-4000-8000-000000000002':'new-mode'}}));
  // An automatic default without the time it was chosen (a hand-edited file) covers no account.
  expect(effectiveMode(await readResetPassSettings(store),{id:'x',createdAt:'2026-01-01T00:00:00Z'})).toEqual({mode:'notify-only',own:null,held:true});
 });
 it('offers the settings as owner-only rows: the default mode, the hours and the per-account modes',async()=>{
  const store=memory(),rows=Object.fromEntries(resetPassSettingRows(store).map(row=>[row.key,row]));
  expect(Object.keys(rows)).toEqual(['agent.resetPassMode','agent.resetPassExpiryHours','agent.resetPassExpiryMinutes','agent.resetPassAccounts']);
  expect(Object.values(rows).map(row=>row.who)).toEqual(['owner','owner','owner','owner']);
  const mode=rows['agent.resetPassMode']!,hours=rows['agent.resetPassExpiryHours']!,accounts=rows['agent.resetPassAccounts']!;
  expect(await mode.read()).toBe('notify-only');
  expect([mode.parse('auto-on-exhausted'),mode.parse(' Ignore '),mode.parse('알림만'),mode.parse('만료')]).toEqual(['auto-on-exhausted','ignore','notify-only','before-expiry']);
  expect(()=>mode.parse('always')).toThrow(AppError);
  await mode.write('before-expiry');
  expect(await readResetPassSettings(store)).toMatchObject({mode:'before-expiry',modeSetAt:expect.stringMatching(/^20/)});
  expect([hours.parse('48'),hours.parse(12.4)]).toEqual([48,12]);
  for(const bad of ['0','9999','soon'])expect(()=>hours.parse(bad)).toThrow(AppError);
  await hours.write(48);
  const minutes=rows['agent.resetPassExpiryMinutes']!;
  expect(await minutes.read()).toBe(48*60);
  expect([minutes.parse('30'),minutes.parse(12.4)]).toEqual([30,12]);
  for(const bad of ['0','99999','soon'])expect(()=>minutes.parse(bad)).toThrow(AppError);
  await minutes.write(30);
  expect(await readResetPassSettings(store)).toMatchObject({expiryMinutes:30,expiryHours:1});
  await hours.write(48);
  const id='00000000-0000-4000-8000-000000000001';
  const parsed=accounts.parse(JSON.stringify({[id]:'auto',['00000000-0000-4000-8000-000000000002']:null}));
  expect(parsed).toEqual({[id]:'auto-on-exhausted','00000000-0000-4000-8000-000000000002':null});
  for(const bad of ['{}','[1]','{"not-an-id":"ignore"}',JSON.stringify({[id]:'sometimes'})])expect(()=>accounts.parse(bad)).toThrow(AppError);
  await accounts.write(parsed);
  expect(await readResetPassSettings(store)).toMatchObject({mode:'before-expiry',expiryHours:48,accounts:{[id]:'auto-on-exhausted'}});
  await writeResetPassSettings(store,{accounts:{[id]:null}});
  expect((await readResetPassSettings(store)).accounts).toEqual({});
 });
 it('adds the passes to /usages as one line under the account, leaving the data shape alone',()=>{
  const now=Date.parse('2026-12-20T00:00:00Z'),id='00000000-0000-4000-8000-000000000001';
  const reading={checkedAt:'2026-12-20T00:00:00Z',support:'ok',passes:[{id:'a',kind:'five_hour',count:2,expiresAt:'2026-12-23T00:00:00Z'}]};
  const notes=resetPassNotes([{id,status:'configured',models:[],account:{usage:{checkedAt:'2026-12-20T00:00:00Z',resetPasses:reading} as never}},{id:'other',status:'configured',models:[],account:{usage:{checkedAt:'x',resetPasses:{checkedAt:'x',support:'none',passes:[]}} as never}},{id:'plain',status:'configured',models:[]}],now);
  expect([...notes]).toEqual([[id,'초기화권 2장 (가장 빠른 만료 3일 뒤)']]);
  const usages={checkedAt:'2026-12-20T00:00:00.000Z',providers:[{key:'anthropic',name:'Claude',state:'ok' as const,accounts:[{connectionId:id,label:'fake@example.invalid',plan:'Max 5x',state:'ok' as const,checkedAt:'2026-12-20T00:00:00.000Z',windows:[{key:'fiveHour',label:'5h',usedPercent:40,resetsAt:null}],preferred:false,cooling:false}]}]};
  expect(usagesText(usages,now,notes)).toContain(' 60% 남음\n  초기화권 2장 (가장 빠른 만료 3일 뒤)\n');
  expect(usagesText(usages,now)).not.toContain('초기화권');
 });
 it('keeps agents away from every reset-pass route and asks for the confirmation before a use',async()=>{
  for(const [method,path] of [['GET','/api/reset-passes'],['POST','/api/reset-passes/settings'],['POST','/api/reset-passes/:id/mode'],['POST','/api/reset-passes/:id/use']] as const)expect(agentRoutePolicy(method,path)).toBe('deny');
  const w=world(),a=await w.add('anthropic',{five:100,grants:[sessionGrant()]});
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code((error as {statusCode?:number}).statusCode??500).send({error:{code:'error'}}));
  let principal:{kind:string;delegated?:boolean}={kind:'owner'};
  registerResetPassRoutes(app,{resetPasses:w.service,auth:{ownerPrincipal:async()=>principal,requireOwnerMutation:async()=>principal} as never});
  try{
   const list=await app.inject({url:'/api/reset-passes'});
   expect(list.statusCode).toBe(200);
   expect(list.headers['cache-control']).toBe('no-store');
   expect(list.json()).toMatchObject({settings:{mode:'notify-only',expiryMinutes:30,accounts:{}},accounts:[{connectionId:a.id,mode:'notify-only',own:null,held:false,summary:'2장 (가장 빠른 만료 3일 뒤)'}],audit:[]});
   expect((await app.inject({method:'POST',url:`/api/reset-passes/${a.id}/mode`,payload:{mode:'before-expiry'}})).json().accounts[0]).toMatchObject({mode:'before-expiry',own:'before-expiry'});
   expect((await app.inject({method:'POST',url:'/api/reset-passes/settings',payload:{mode:'ignore',expiryHours:72}})).json().settings).toMatchObject({mode:'ignore',expiryHours:72,expiryMinutes:4320});
   expect((await app.inject({method:'POST',url:'/api/reset-passes/settings',payload:{expiryMinutes:30}})).json().settings).toMatchObject({expiryMinutes:30,expiryHours:1});
   for(const payload of [{mode:'everything'},{expiryHours:0},{expiryMinutes:0},{expiryMinutes:30.5},{surprise:1}])expect((await app.inject({method:'POST',url:'/api/reset-passes/settings',payload})).statusCode).toBe(422);
   // Without `confirm: true` (the screen's confirmation dialog) nothing is spent.
   for(const payload of [{passId:'fake-session'},{passId:'fake-session',confirm:false},{confirm:true}])expect((await app.inject({method:'POST',url:`/api/reset-passes/${a.id}/use`,payload})).statusCode).toBe(422);
   expect(fake.posts).toEqual([]);
   const used=await app.inject({method:'POST',url:`/api/reset-passes/${a.id}/use`,payload:{passId:'fake-session',confirm:true}});
   expect(used.json()).toMatchObject({outcome:'reset',consumed:'yes',overview:{accounts:[{summary:'1장 (가장 빠른 만료 3일 뒤)'}]}});
   expect(fake.posts).toHaveLength(1);
   expect((await app.inject({method:'POST',url:'/api/reset-passes/not-a-uuid/use',payload:{passId:'x',confirm:true}})).statusCode).toBeGreaterThanOrEqual(400);
   // Not the owner, or a delegated principal: refused before anything is read.
   principal={kind:'agent'};expect((await app.inject({url:'/api/reset-passes'})).statusCode).toBe(403);
   principal={kind:'owner',delegated:true};expect((await app.inject({method:'POST',url:`/api/reset-passes/${a.id}/use`,payload:{passId:'fake-session',confirm:true}})).statusCode).toBe(403);
   expect(fake.posts).toHaveLength(1);
  }finally{await app.close();}
 });
});
