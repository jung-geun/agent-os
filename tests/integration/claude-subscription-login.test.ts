import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {describePlan,parseAnthropicCode,readAnthropicProfile,refreshAnthropicCredential,startAnthropicLogin} from '@agent-os/providers';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';

const authority={assertCurrent:async()=>{}};
const owner='owner-1',session='session-1';
const personalOrg='04d084f2-0000-4000-8000-000000000000',teamOrg='14d084f2-0000-4000-8000-000000000000';
interface Account {uuid?:string;email:string;organizationId?:string|null;profileAccountId?:string;organization_type?:string;rate_limit_tier?:string;profileStatus?:number}
let accounts:Account[]=[];
const requests:{url:string;body?:Record<string,string>;authorization?:string;userAgent?:string}[]=[];
// The Claude quota endpoint (GET /api/oauth/usage) and how the one-token reading answers ('timeout': no answer in time).
let oauthUsage:{status:number;body?:unknown;wait?:Promise<void>}={status:404},messagesFail:'timeout'|undefined;
let issued=0;
let tokenWait:Promise<void>|undefined, tokenStarted:(()=>void)|undefined;
let usageHeaders:Record<string,string>|undefined={'anthropic-ratelimit-unified-5h-utilization':'0.06','anthropic-ratelimit-unified-5h-reset':'1796576400','anthropic-ratelimit-unified-7d-utilization':'0.21','anthropic-ratelimit-unified-7d-reset':'1796698800','anthropic-ratelimit-unified-status':'allowed'};
let codexUsage:{status:number;body:unknown}={status:200,body:{}},codexAccountHeader:string|null|undefined;
let modelsAnswer:{status:number;organization?:string}={status:200,organization:'04d084f2-0000-4000-8000-000000000000'};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
const nativeFetch=globalThis.fetch;
// Anthropic's token and profile endpoints, answering for whichever account is next in line.
beforeEach(()=>{
 accounts=[];requests.length=0;issued=0;tokenWait=undefined;tokenStarted=undefined;oauthUsage={status:404};messagesFail=undefined;modelsAnswer={status:200,organization:'04d084f2-0000-4000-8000-000000000000'};
 globalThis.fetch=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=String(input instanceof Request?input.url:input),body=typeof init?.body==='string'?JSON.parse(init.body) as Record<string,string>:undefined;
  const authorization=new Headers(init?.headers).get('authorization')??undefined,userAgent=new Headers(init?.headers).get('user-agent')??undefined;requests.push({url,body,authorization,...userAgent?{userAgent}:{}});
  if(url==='https://api.anthropic.com/api/oauth/usage'){await oauthUsage.wait;return json(oauthUsage.body??{},oauthUsage.status);}
  if(url.endsWith('/v1/oauth/token')){
   tokenStarted?.();await tokenWait;
   if(body?.code==='revoked'||body?.refresh_token==='revoked-refresh')return json({error:'invalid_grant',error_description:'secret-detail-from-anthropic'},400);
   const account=accounts[Math.min(issued,accounts.length-1)]!;issued++;
   return json({access_token:`test-oauth-access-${issued}`,refresh_token:`test-oauth-refresh-${issued}`,expires_in:28800,scope:'user:profile user:inference',account:{uuid:account.uuid,email_address:account.email},organization:{uuid:account.organizationId===null?undefined:account.organizationId??personalOrg,name:'Acme Team'}});
  }
  if(url==='https://chatgpt.com/backend-api/wham/usage'){codexAccountHeader=new Headers(init?.headers).get('chatgpt-account-id');return json(codexUsage.body,codexUsage.status);}
  if(url.endsWith('/v1/messages')){if(messagesFail==='timeout')throw new DOMException('The operation was aborted due to timeout','TimeoutError');return new Response('{}',{status:200,headers:usageHeaders});}
  if(url.includes('/v1/models'))return new Response('{}',{status:modelsAnswer.status,headers:modelsAnswer.organization?{'anthropic-organization-id':modelsAnswer.organization}:{}});
  if(url.endsWith('/api/oauth/profile')){
   const account=accounts[Math.max(0,issued-1)]!;if(account.profileStatus)return json({},account.profileStatus);
   return json({account:{uuid:account.profileAccountId??account.uuid,email:account.email},organization:{organization_type:account.organization_type,rate_limit_tier:account.rate_limit_tier}});
  }
  throw new Error('unexpected request '+url);
 }) as typeof fetch;
});
const roots:string[]=[],services:ModelConnectionService[]=[];
afterEach(async()=>{globalThis.fetch=nativeFetch;for(const service of services.splice(0))await service.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function service(){const root=await mkdtemp(join(tmpdir(),'agent-os-claude-login-'));roots.push(root);const models=new ModelConnectionService(join(root,'providers'));services.push(models);return {models,root};}
async function login(models:ModelConnectionService,account:Account,code='the-code',who:[string,string]=[owner,session],connectionId?:string){
 accounts.push(account);
 const started=await models.startClaudeLogin(who[0],who[1],authority,connectionId?{connectionId}:undefined);
 return {started,result:await models.completeClaudeLogin(started.id,who[0],who[1],{code:`${code}#${new URL(started.url).searchParams.get('state')}`},authority)};
}

describe('Claude browser sign-in',()=>{
 it('sends the owner to Anthropic with PKCE and a state that is not the verifier',()=>{
  const {url,verifier,state}=startAnthropicLogin(),params=new URL(url).searchParams;
  expect(new URL(url).origin+new URL(url).pathname).toBe('https://claude.ai/oauth/authorize');
  expect(params.get('code_challenge_method')).toBe('S256');
  expect(params.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'));
  expect(params.get('state')).toBe(state);expect(state).not.toBe(verifier);expect(url).not.toContain(verifier);
  expect(params.get('scope')).toContain('user:inference');expect(params.get('scope')).toContain('user:profile');
 });
 it.each([
  ['abc#st',{code:'abc',state:'st'}],
  ['  abc#st\n',{code:'abc',state:'st'}],
  ['abc',{code:'abc'}],
  ['https://platform.claude.com/oauth/code/callback?code=abc&state=st',{code:'abc',state:'st'}],
  ['code=abc&state=st',{code:'abc',state:'st'}],
 ])('reads the code from what Anthropic shows: %s',(input,expected)=>{expect(parseAnthropicCode(input)).toEqual(expected);});
 it.each(['','   ','#state-only','https://platform.claude.com/oauth/code/callback?state=st'])('rejects input without a code: %j',input=>{
  expect(()=>parseAnthropicCode(input)).toThrowError(expect.objectContaining({code:'provider_auth_input_invalid'}));
 });

 it.each([
  [{organization_type:'claude_max',rate_limit_tier:'default_claude_max_20x'},'Claude Max','20x'],
  [{organization_type:'claude_max',rate_limit_tier:'default_claude_max_5x'},'Claude Max','5x'],
  [{organization_type:'claude_team',rate_limit_tier:'default_raven'},'Claude Team',undefined],
  [{organization_type:'claude_enterprise'},'Claude Enterprise',undefined],
  [{organization_type:'claude_pro',rate_limit_tier:'default_claude_ai'},'Claude Pro',undefined],
 ])('names the plan the account reports: %j',(organization,name,detail)=>{
  const profile=readAnthropicProfile({account:{uuid:'u'},organization});
  const plan=describePlan('anthropic',{type:'oauth',provider:'anthropic',access:'a',refresh:'r',expires:1,subscriptionType:profile.subscriptionType,rateLimitTier:profile.rateLimitTier});
  expect(plan).toMatchObject({name,known:true,...(detail?{detail}:{})});
  if(!detail)expect(plan?.detail).toBeUndefined();
 });
 it('falls back to the account flags, keeps an unfamiliar organization type verbatim, and reads nothing from a malformed profile',()=>{
  expect(readAnthropicProfile({account:{has_claude_max:true}}).subscriptionType).toBe('max');
  expect(readAnthropicProfile({account:{has_claude_pro:true}}).subscriptionType).toBe('pro');
  expect(readAnthropicProfile({organization:{organization_type:'claude_education'}}).subscriptionType).toBe('education');
  expect(readAnthropicProfile('nope')).toEqual({});
  expect(readAnthropicProfile({account:'x',organization:7})).toEqual({});
 });
 it('never claims a plan for a setup-token or API-key connection',()=>{
  expect(describePlan('anthropic',{type:'token',provider:'anthropic',token:'t'})).toEqual({name:'Claude 구독 토큰',known:false});
  expect(describePlan('anthropic',{type:'api_key',provider:'anthropic',key:'k'})).toBeUndefined();
  expect(describePlan('anthropic',{type:'oauth',provider:'anthropic',access:'a',refresh:'r',expires:1})).toMatchObject({known:false});
  expect(describePlan('openai',{type:'oauth',provider:'openai',access:'a',refresh:'r',expires:1,chatgptPlanType:'pro'})).toMatchObject({name:'ChatGPT Pro',known:true});
  expect(describePlan('openai',{type:'oauth',provider:'openai',access:'a',refresh:'r',expires:1})).toBeUndefined();
 });

 it('stores the sign-in under the plan Anthropic reports, with models, without exposing tokens',async()=>{
  const {models,root}=await service();
  const {result}=await login(models,{uuid:'acct-max',email:'max@example.test',organization_type:'claude_max',rate_limit_tier:'default_claude_max_20x'});
  expect(result).toMatchObject({providerId:'anthropic',methodId:'import-oauth',label:'Claude Max 20x · max@example.test',plan:{name:'Claude Max',detail:'20x',known:true,accountId:'acct-max',email:'max@example.test',organization:'Acme Team'}});
  expect(result.models.length).toBeGreaterThan(0);
  const listed=JSON.stringify(await models.connections());
  expect(listed).not.toContain('sk-ant-');expect(listed).toContain('Claude Max');
  const tokenCall=requests.find(item=>item.url.endsWith('/v1/oauth/token'))!;
  expect(tokenCall.body).toMatchObject({grant_type:'authorization_code',code:'the-code'});expect(tokenCall.body!.code_verifier).toBeTruthy();
  expect(requests.find(item=>item.url.endsWith('/api/oauth/profile'))!.authorization).toBe('Bearer test-oauth-access-1');
  const stored=JSON.parse(await readFile(join(root,'providers',result.id,'connection.json'),'utf8'));
  expect(stored.profiles[0].credential).toMatchObject({type:'oauth',subscriptionType:'max',rateLimitTier:'default_claude_max_20x',accountId:'acct-max',email:'max@example.test',displayName:'Acme Team',refresh:'test-oauth-refresh-1'});
 },15_000);
 it('tells Team from Max and keeps two different accounts as two connections',async()=>{
  const {models}=await service();
  await login(models,{uuid:'acct-max',email:'max@example.test',organization_type:'claude_max',rate_limit_tier:'default_claude_max_5x'});
  await login(models,{uuid:'acct-team',email:'team@example.test',organization_type:'claude_team'});
  const labels=(await models.connections()).items.map(item=>item.label).sort();
  expect(labels).toEqual(['Claude Max 5x · max@example.test','Claude Team · team@example.test']);
 },15_000);
 it('replaces the earlier connection when the same account signs in again, e.g. after a plan change',async()=>{
  const {models}=await service();
  const first=await login(models,{uuid:'acct-1',email:'me@example.test',organization_type:'claude_pro'});
  const second=await login(models,{uuid:'acct-1',email:'me@example.test',organization_type:'claude_max',rate_limit_tier:'default_claude_max_20x'});
  expect(second.result.id).toBe(first.result.id);
  const items=(await models.connections()).items;
  expect(items).toHaveLength(1);expect(items[0]).toMatchObject({label:'Claude Max 20x · me@example.test'});
 },15_000);
 it('keeps Personal and Team separate for one account, including quota, and reuses the matching org across restarts',async()=>{
  const {models,root}=await service();
  const account={uuid:'shared-account',email:'me@example.test'};
  const personal={...account,organizationId:personalOrg,organization_type:'claude_pro'};
  const team={...account,organizationId:teamOrg,organization_type:'claude_team'};
  const {result:first}=await login(models,personal),{result:second}=await login(models,team);
  expect(first.id).not.toBe(second.id);
  expect(first.label).toBe('Claude Pro · me@example.test');
  expect(second.label).toBe('Claude Team · me@example.test');
  oauthUsage={status:200,body:{five_hour:{utilization:17}}};
  expect((await models.usage(first.id,authority)).account?.usage?.fiveHour?.usedPercent).toBe(17);
  oauthUsage={status:200,body:{five_hour:{utilization:63}}};
  expect((await models.usage(second.id,authority)).account?.usage?.fiveHour?.usedPercent).toBe(63);
  const quotaCalls=()=>requests.filter(item=>item.url.endsWith('/api/oauth/usage')).map(item=>item.authorization);
  expect(quotaCalls()).toEqual([1,2].map(n=>`Bearer test-oauth-access-${n}`));

  await models.close();
  const restarted=new ModelConnectionService(join(root,'providers'));services.push(restarted);
  expect((await login(restarted,team)).result.id).toBe(second.id);
  expect((await login(restarted,personal,'reconnect',[owner,session],first.id)).result.id).toBe(first.id);
  const items=(await restarted.connections()).items;
  expect(items).toHaveLength(2);
  expect(items.find(item=>item.id===first.id)?.account?.usage?.fiveHour?.usedPercent).toBe(17);
  expect(items.find(item=>item.id===second.id)?.account?.usage?.fiveHour?.usedPercent).toBe(63);
  await restarted.usage(first.id,authority);await restarted.usage(second.id,authority);
  expect(quotaCalls().slice(-2)).toEqual([4,3].map(n=>`Bearer test-oauth-access-${n}`));
 },30_000);
 it('leaves the pinned OAuth connection unchanged on wrong org, wrong account or missing identity',async()=>{
  const {models,root}=await service();
  const personal={uuid:'acct',email:'same@example.test',organizationId:personalOrg,organization_type:'claude_pro'};
  const {result:{id}}=await login(models,personal);
  const path=join(root,'providers',id,'connection.json'),stored=await readFile(path,'utf8');
  const reconnect=(account:Account)=>login(models,account,'reconnect',[owner,session],id);
  for(const changes of [{organizationId:teamOrg},{uuid:'another-account'}]){
   await expect(reconnect({...personal,...changes})).rejects.toMatchObject({code:'provider_claude_identity_mismatch',status:422,message:expect.stringMatching(/다른 Claude 계정이나 조직.*기존 연결은 바뀌지 않았습니다/)});
  }
  for(const changes of [{organizationId:null},{uuid:undefined},{profileAccountId:'different-profile-account'}]){
   await expect(reconnect({...personal,...changes})).rejects.toMatchObject({code:'provider_claude_identity_required',message:expect.stringMatching(/확인할 수 없어.*새 연결로 추가/)});
  }
  expect(await readFile(path,'utf8')).toBe(stored);
  expect((await models.connections()).items).toMatchObject([{id,status:'configured',methodId:'import-oauth'}]);
 },15_000);
 it('never deduplicates incomplete OAuth identity, or lets a pasted import assert it',async()=>{
  const {models,root}=await service();
  const account={uuid:'acct',email:'same@example.test',organizationId:personalOrg,organization_type:'claude_pro'};
  const record={type:'oauth',provider:'anthropic',access:'fake-legacy-access',refresh:'fake-legacy-refresh',expires:Date.now()+28_800_000,accountId:account.uuid};
  const input={format:'openclaw-auth-profiles',providerId:'anthropic',profileId:'anthropic:legacy',record};
  const claimedIdentity={accountId:account.uuid,organizationId:personalOrg};
  await expect(models.importCredential({...input,claudeOAuthIdentity:claimedIdentity},authority)).rejects.toMatchObject({code:'provider_import_invalid'});
  await expect(models.importCredential({...input,record:{...record,organizationId:personalOrg}},authority)).rejects.toMatchObject({code:'provider_import_invalid'});
  const legacy=await models.importCredential(input,authority);
  // A successful inspection without an organization header does not verify the pair.
  modelsAnswer={status:200};
  expect((await models.inspect(legacy.id,authority)).account?.organizationId).toBeUndefined();
  const {result:verified}=await login(models,account);
  expect(verified.id).not.toBe(legacy.id);
  const {result:unverified}=await login(models,{...account,organizationId:null});
  expect(unverified.id).not.toBe(verified.id);
  expect((await login(models,{...account,organizationId:null})).result.id).not.toBe(unverified.id);
  const path=join(root,'providers',legacy.id,'connection.json'),before=await readFile(path,'utf8');
  await expect(login(models,account,'reconnect',[owner,session],legacy.id)).rejects.toMatchObject({code:'provider_claude_identity_required',message:expect.stringMatching(/확인할 수 없어.*새 연결로 추가/)});
  expect(await readFile(path,'utf8')).toBe(before);
  expect((await models.connections()).items).toHaveLength(4);
 },30_000);
 it.each(['explicit reconnect','sign-in without a connection ID'])('upgrades an inspected legacy OAuth row in place via %s',async mode=>{
  const {models,root}=await service();
  const account={uuid:'old-account',email:'same@example.test',organizationId:personalOrg,organization_type:'claude_pro'};
  const legacy=await models.importCredential({format:'openclaw-auth-profiles',providerId:'anthropic',profileId:'anthropic:legacy',record:{type:'oauth',provider:'anthropic',access:'fake-old-access',refresh:'fake-old-refresh',expires:Date.now()+28_800_000,accountId:account.uuid}},authority);
  expect((await models.inspect(legacy.id,authority)).account?.organizationId).toBe(personalOrg);
  oauthUsage={status:200,body:{five_hour:{utilization:31}}};
  expect((await models.usage(legacy.id,authority)).account?.usage?.fiveHour?.usedPercent).toBe(31);
  const path=join(root,'providers',legacy.id,'connection.json'),quotaPath=join(root,'providers',legacy.id,'usage.json');
  const before=await readFile(path,'utf8'),quota=await readFile(quotaPath,'utf8');
  expect(JSON.parse(before).claudeOAuthIdentity).toBeUndefined();
  for(const changes of [{organizationId:teamOrg},{uuid:'other-account'}]){
   await expect(login(models,{...account,...changes},'reconnect',[owner,session],legacy.id)).rejects.toMatchObject({code:'provider_claude_identity_mismatch',status:422,message:expect.stringMatching(/다른 Claude 계정이나 조직.*기존 연결은 바뀌지 않았습니다/)});
  }
  expect(await readFile(path,'utf8')).toBe(before);
  expect(await readFile(quotaPath,'utf8')).toBe(quota);
  const {result}=await login(models,account,'reconnect',[owner,session],mode==='explicit reconnect'?legacy.id:undefined);
  expect(result.id).toBe(legacy.id);
  expect(JSON.parse(await readFile(path,'utf8')).claudeOAuthIdentity).toEqual({accountId:account.uuid,organizationId:personalOrg});
  expect(await readFile(quotaPath,'utf8')).toBe(quota);
  const {items}=await models.connections();
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({id:legacy.id,account:{usage:{fiveHour:{usedPercent:31}}}});
 },30_000);
 it('connects without a plan when Anthropic will not answer the profile lookup, and says so',async()=>{
  const {models}=await service();
  const {result}=await login(models,{uuid:'acct-x',email:'x@example.test',profileStatus:403});
  expect(result.label).toBe('Claude 구독 (플랜 확인 불가) · x@example.test');
  expect(result.plan).toMatchObject({known:false,name:'Claude 구독'});
 });

 it('accepts a code once, only from the owner session that started it, and only for the matching state',async()=>{
  const {models}=await service();accounts.push({uuid:'a',email:'a@example.test',organization_type:'claude_pro'});
  const started=await models.startClaudeLogin(owner,session,authority),state=new URL(started.url).searchParams.get('state');
  await expect(models.completeClaudeLogin(started.id,owner,'other-session',{code:`c#${state}`},authority)).rejects.toMatchObject({code:'forbidden'});
  await expect(models.completeClaudeLogin(started.id,owner,session,{code:'c#some-other-state'},authority)).rejects.toMatchObject({code:'invalid_input'});
  await expect(models.completeClaudeLogin(started.id,owner,session,{code:''},authority)).rejects.toMatchObject({code:'invalid_input'});
  await models.completeClaudeLogin(started.id,owner,session,{code:`c#${state}`},authority);
  await expect(models.completeClaudeLogin(started.id,owner,session,{code:`c#${state}`},authority)).rejects.toMatchObject({code:'not_found'});
 });
 it('reports a rejected code without echoing Anthropic details and stores nothing',async()=>{
  const {models}=await service();accounts.push({uuid:'a',email:'a@example.test'});
  const started=await models.startClaudeLogin(owner,session,authority);
  const failure=await models.completeClaudeLogin(started.id,owner,session,{code:'revoked'},authority).catch(error=>error as Error);
  expect(failure).toMatchObject({code:'provider_reauthentication_required'});expect(String(failure)).not.toContain('secret-detail');
  expect((await models.connections()).items).toHaveLength(0);
 });
 it('caps concurrent sign-ins',async()=>{
  const {models}=await service();
  for(let i=0;i<8;i++)await models.startClaudeLogin(owner,session,authority);
  await expect(models.startClaudeLogin(owner,session,authority)).rejects.toMatchObject({code:'capacity_exceeded'});
 });
});

describe('Claude token refresh',()=>{
 const stored={type:'oauth' as const,provider:'anthropic',access:'old-access',refresh:'old-refresh',expires:1,subscriptionType:'max',accountId:'acct-1'};
 it('rotates both tokens and keeps the plan and account fields',async()=>{
  accounts.push({uuid:'acct-1',email:'a@example.test'});
  const next=await refreshAnthropicCredential(stored);
  expect(next).toMatchObject({access:'test-oauth-access-1',refresh:'test-oauth-refresh-1',subscriptionType:'max',accountId:'acct-1'});
  expect(next.expires).toBeGreaterThan(Date.now());
  expect(requests[0]!.body).toMatchObject({grant_type:'refresh_token',refresh_token:'old-refresh'});
 });
 it('asks for a new sign-in when the refresh token was revoked, without leaking the provider body',async()=>{
  const failure=await refreshAnthropicCredential({...stored,refresh:'revoked-refresh'}).catch(error=>error as Error);
  expect(failure).toMatchObject({code:'provider_reauthentication_required'});expect(String(failure)).not.toContain('secret-detail');
 });
});

const setupToken=(token='sk-ant-oat01-'+'t'.repeat(30))=>({format:'openclaw-auth-profiles',providerId:'anthropic',profileId:'anthropic:token',record:{type:'token',provider:'anthropic',token},label:'Claude Ultra'});
async function until<T>(read:()=>Promise<T|undefined>):Promise<T>{for(let i=0;i<100;i++){const value=await read();if(value!==undefined)return value;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out');}

describe('connections that were added before the plan was read',()=>{
 it('identifies the account of a stored setup-token in the background, without a new sign-in or a plan guess',async()=>{
  const {models}=await service();
  const created=await models.importCredential(setupToken(),authority);
  expect(created.account).toBeUndefined();
  const listed=await models.connections();
  expect(listed.items[0]!.account).toBeUndefined();
  const checked=await until(async()=>(await models.connections()).items[0]!.account);
  expect(checked).toMatchObject({state:'ok',organizationId:'04d084f2-0000-4000-8000-000000000000'});
  const [row]=(await models.connections()).items;
  expect(row).toMatchObject({label:'Claude Ultra',plan:{known:false}});
  expect(requests.filter(item=>item.url.includes('/v1/models'))).toHaveLength(1);
  expect(requests.some(item=>item.url.endsWith('/api/oauth/profile'))).toBe(false);
 });
 it('asks once per connection and again only when the owner asks',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  await models.connections();await until(async()=>(await models.connections()).items[0]!.account);
  await models.connections();await models.connections();
  expect(requests.filter(item=>item.url.includes('/v1/models'))).toHaveLength(1);
  modelsAnswer={status:200,organization:'99999999-0000-4000-8000-000000000000'};
  const again=await models.inspect(id,authority);
  expect(again.account).toMatchObject({state:'ok',organizationId:'99999999-0000-4000-8000-000000000000'});
 });
 it('reports a token Anthropic refuses and an unreachable provider instead of an account',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  modelsAnswer={status:401};
  expect((await models.inspect(id,authority)).account).toMatchObject({state:'rejected'});
  expect((await models.inspect(id,authority)).account?.organizationId).toBeUndefined();
  modelsAnswer={status:503};
  expect((await models.inspect(id,authority)).account).toMatchObject({state:'unreachable'});
 });
 it('does not ask Anthropic about an API-key connection, which has no account to read',async()=>{
  const {models}=await service();
  await models.importCredential({format:'openclaw-auth-profiles',providerId:'anthropic',profileId:'anthropic:key',record:{type:'api_key',provider:'anthropic',key:'sk-ant-api03-'+'k'.repeat(30)}},authority);
  await models.connections();await new Promise(resolve=>setTimeout(resolve,100));
  // An API key has no account to read, so nothing is recorded and nothing is sent.
  expect((await models.connections()).items[0]!.account).toBeUndefined();
  expect(requests.filter(item=>item.url.includes('/v1/models'))).toHaveLength(0);
 });
 it('renames a connection without touching its credential, and refuses an empty name',async()=>{
  const {models,root}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  const before=JSON.parse(await readFile(join(root,'providers',id,'connection.json'),'utf8')).profiles;
  expect(await models.rename(id,{name:'  Claude Team (회사)  '},authority)).toMatchObject({label:'Claude Team (회사)'});
  expect((await models.connections()).items[0]!.label).toBe('Claude Team (회사)');
  expect(JSON.parse(await readFile(join(root,'providers',id,'connection.json'),'utf8')).profiles).toEqual(before);
  await expect(models.rename(id,{name:'   '},authority)).rejects.toMatchObject({code:'invalid_input'});
  await expect(models.rename(id,{name:'x',extra:1},authority)).rejects.toMatchObject({code:'invalid_input'});
 });
 it('shows the plan a stored Codex login already carries, with its account email, whatever the connection is called',async()=>{
  const {models}=await service();
  await models.importCredential({format:'openclaw-auth-profiles',providerId:'openai',profileId:'openai:me',record:{type:'oauth',provider:'openai',access:'a-access',refresh:'a-refresh',expires:Date.now()+3600_000,email:'me@example.test',accountId:'acct-o',chatgptPlanType:'prolite'},label:'Codex Pro'},authority);
  expect((await models.connections()).items[0]).toMatchObject({label:'Codex Pro',plan:{name:'ChatGPT Prolite',known:true,email:'me@example.test'}});
 });
});

describe('quota windows',()=>{
 beforeEach(()=>{usageHeaders={'anthropic-ratelimit-unified-5h-utilization':'0.06','anthropic-ratelimit-unified-5h-reset':'1796576400','anthropic-ratelimit-unified-7d-utilization':'0.21','anthropic-ratelimit-unified-7d-reset':'1796698800','anthropic-ratelimit-unified-status':'allowed'};});
 it('reads the 5-hour and 7-day windows of a setup-token with a one-token request and keeps the account fields',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  await models.inspect(id,authority);
  const result=await models.usage(id,authority);
  expect(result.account).toMatchObject({state:'ok',organizationId:'04d084f2-0000-4000-8000-000000000000',usage:{fiveHour:{usedPercent:6,resetsAt:1796576400},sevenDay:{usedPercent:21,resetsAt:1796698800},status:'allowed'}});
  const call=requests.find(item=>item.url.endsWith('/v1/messages'))!;
  expect(call.body).toMatchObject({max_tokens:1});expect(JSON.stringify(call.body)).toContain('haiku');
  expect((await models.connections()).items[0]!.account?.usage?.sevenDay?.usedPercent).toBe(21);
 });
 it('says so when Anthropic reports no quota windows, and does not record one',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  usageHeaders={};
  await expect(models.usage(id,authority)).rejects.toMatchObject({code:'provider_quota_unavailable'});
  expect((await models.connections()).items[0]!.account?.usage).toBeUndefined();
 });
 const maxAccount={uuid:'acct-max',email:'max@example.test',organization_type:'claude_max',rate_limit_tier:'default_claude_max_20x'};
 it('reads a Claude sign-in from its quota endpoint (no inference), with a short window list and reset times',async()=>{
  const {models}=await service();
  const {result}=await login(models,maxAccount);
  requests.length=0;
  oauthUsage={status:200,body:{five_hour:{utilization:12.5,resets_at:'2026-12-19T05:00:00.000Z'},seven_day:{utilization:27,resets_at:'2026-12-25T18:00:00+00:00'},seven_day_opus:null,extra_usage:{is_enabled:false}}};
  const read=await models.usage(result.id,authority);
  expect(read.account?.usage).toMatchObject({fiveHour:{usedPercent:12.5,resetsAt:Date.parse('2026-12-19T05:00:00.000Z')/1000},sevenDay:{usedPercent:27,resetsAt:Date.parse('2026-12-25T18:00:00Z')/1000},status:'allowed'});
  const call=requests.find(item=>item.url.endsWith('/api/oauth/usage'))!;
  expect(call.authorization).toMatch(/^Bearer test-oauth-access-/);
  expect(requests.some(item=>item.url.endsWith('/v1/messages'))).toBe(false);
  expect((await models.connections()).items[0]!.account?.usage?.sevenDay?.usedPercent).toBe(27);
 });
 it('refreshes explicit zero values without inventing missing windows',async()=>{
  const {models}=await service();
  const {result}=await login(models,maxAccount);
  oauthUsage={status:200,body:{five_hour:{utilization:100},seven_day:{utilization:100}}};
  expect((await models.usage(result.id,authority)).account?.usage?.sevenDay?.usedPercent).toBe(100);
  oauthUsage={status:200,body:{five_hour:{utilization:'0'},seven_day:{utilization:0}}};
  expect((await models.usage(result.id,authority)).account?.usage).toMatchObject({fiveHour:{usedPercent:0},sevenDay:{usedPercent:0},status:'allowed'});
  oauthUsage={status:200,body:{five_hour:{utilization:0},seven_day:{utilization:null}}};
  const partial=(await models.usage(result.id,authority)).account?.usage;
  expect(partial?.fiveHour?.usedPercent).toBe(0);expect(partial?.sevenDay).toBeUndefined();
 });
 it('renews an expired Claude sign-in once, saves the rotated token and reads reset quota',async()=>{
  const {models,root}=await service();const {result}=await login(models,maxAccount);
  const file=join(root,'providers',result.id,'connection.json');
  const stored=JSON.parse(await readFile(file,'utf8'));stored.profiles[0].credential.expires=Date.now()-1000;
  await writeFile(file,JSON.stringify(stored));
  requests.length=0;oauthUsage={status:200,body:{five_hour:{utilization:0},seven_day:{utilization:0}}};
  const [a,b]=await Promise.all([models.usage(result.id,authority),models.usage(result.id,authority)]);
  expect(a.account?.usage?.sevenDay?.usedPercent).toBe(0);expect(b.account?.usage?.sevenDay?.usedPercent).toBe(0);
  expect(requests.filter(item=>item.url.endsWith('/v1/oauth/token'))).toHaveLength(1);
  expect(requests.find(item=>item.url.endsWith('/api/oauth/usage'))?.authorization).toBe('Bearer test-oauth-access-2');
  expect(JSON.parse(await readFile(file,'utf8')).profiles[0].credential.refresh).toBe('test-oauth-refresh-2');
 });
 it('re-reads a Claude token after a concurrent stream releases its lock',async()=>{
  const {models,root}=await service();const {result}=await login(models,maxAccount);
  const file=join(root,'providers',result.id,'connection.json');
  const stored=JSON.parse(await readFile(file,'utf8'));stored.profiles[0].credential.expires=Date.now()-1000;
  await writeFile(file,JSON.stringify(stored));
  const release=await (models.runtime as unknown as {acquire(id:string):Promise<()=>void>}).acquire(result.id);
  const runtime=models.runtime as unknown as {acquire(id:string):Promise<()=>void>};
  const queued=Promise.withResolvers<void>();const acquire=runtime.acquire.bind(runtime);
  const spy=vi.spyOn(runtime,'acquire').mockImplementation(id=>{queued.resolve();return acquire(id);});
  try {
   requests.length=0;oauthUsage={status:200,body:{seven_day:{utilization:0}}};
   const pending=models.usage(result.id,authority);await queued.promise;
   // Simulate the stream saving the new token while holding the same lock.
   stored.profiles[0].credential.expires=Date.now()+3600_000;
   stored.profiles[0].credential.access='stream-renewed';
   await writeFile(file,JSON.stringify(stored));release();
   expect((await pending).account?.usage?.sevenDay?.usedPercent).toBe(0);
   expect(requests.filter(item=>item.url.endsWith('/v1/oauth/token'))).toHaveLength(0);
  } finally { spy.mockRestore();release(); }
 });
 it('saves an already rotating token before runtime shutdown',async()=>{
  const {models,root}=await service();const {result}=await login(models,maxAccount);
  const file=join(root,'providers',result.id,'connection.json');
  const stored=JSON.parse(await readFile(file,'utf8'));stored.profiles[0].credential.expires=Date.now()-1000;
  await writeFile(file,JSON.stringify(stored));
  const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  tokenStarted=()=>started.resolve();tokenWait=resume.promise;
  const reading=models.usage(result.id,authority).catch(()=>undefined);
  await started.promise;
  const closing=models.runtime.close();resume.resolve();await closing;await reading;
  expect(JSON.parse(await readFile(file,'utf8')).profiles[0].credential.refresh).toBe('test-oauth-refresh-2');
 });
 it('does not treat blank utilization headers as zero',async()=>{
  const {models}=await service();const {id}=await models.importCredential(setupToken(),authority);
  usageHeaders={'anthropic-ratelimit-unified-5h-utilization':'','anthropic-ratelimit-unified-7d-utilization':'0'};
  const reading=(await models.usage(id,authority)).account?.usage;
  expect(reading?.fiveHour).toBeUndefined();expect(reading?.sevenDay?.usedPercent).toBe(0);
 });
 it('falls back to the one-token reading, as Claude Code, when the quota endpoint cannot answer',async()=>{
  const {models}=await service();
  const {result}=await login(models,maxAccount);
  requests.length=0;oauthUsage={status:403,body:{error:{message:'scope requirement user:profile'}}};
  const read=await models.usage(result.id,authority);
  expect(read.account?.usage?.sevenDay?.usedPercent).toBe(21);
  expect(requests.find(item=>item.url.endsWith('/v1/messages'))?.userAgent).toMatch(/^claude-cli\/\d+\.\d+\.\d+$/);
 });
 it('with withoutRequest never sends a model request to learn the quota (window-opener.ts: it would start the window it asks about)',async()=>{
  const {models}=await service();
  const {result}=await login(models,maxAccount),{id}=await models.importCredential(setupToken(),authority);
  requests.length=0;oauthUsage={status:200,body:{five_hour:{utilization:0,resets_at:null},seven_day:{utilization:27,resets_at:'2026-12-25T18:00:00+00:00'}}};
  const read=(await models.usage(result.id,authority,{withoutRequest:true})).account?.usage;
  // No window runs: a reading without a reset time.
  expect(read?.fiveHour).toEqual({usedPercent:0});
  oauthUsage={status:403,body:{error:{message:'scope requirement user:profile'}}};
  await expect(models.usage(result.id,authority,{withoutRequest:true})).rejects.toThrow();
  await expect(models.usage(id,authority,{withoutRequest:true})).rejects.toThrow();
  expect(requests.some(item=>item.url.endsWith('/v1/messages'))).toBe(false);
  // Two credentials start two provider workers: about 4.5 s on an idle Linux host, over the default 5 s on a busy one.
 },20_000);
 it('does not wait for the connection lock that a model stream holds, and shares one reading between callers',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  // A stream holds this lock until its reply ends; a reading used to queue behind every stream of the account.
  const release=await (models.runtime as unknown as {acquire(id:string):Promise<()=>void>}).acquire(id);
  try{
   requests.length=0;
   const [first,second]=await Promise.all([models.usage(id,authority),models.usage(id,authority)]);
   expect(first.account?.usage?.fiveHour?.usedPercent).toBe(6);expect(second.account?.usage?.fiveHour?.usedPercent).toBe(6);
   expect(requests.filter(item=>item.url.endsWith('/v1/messages'))).toHaveLength(1);
  }finally{release();}
 });
 it('keeps the last reading and says quietly that it is late when the provider does not answer in time; a reply clears it',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  await models.usage(id,authority);
  messagesFail='timeout';
  const late=await models.usage(id,authority) as {quotaDelay?:{reason:string};account?:{usage?:{sevenDay?:{usedPercent:number}}}};
  expect(late.quotaDelay?.reason).toBe('공급자가 제때 답하지 않음');expect(late.account?.usage?.sevenDay?.usedPercent).toBe(21);
  let item=(await models.connections()).items[0]! as {quotaDelay?:unknown;issues?:{message:string}[];account?:{usage?:unknown}};
  expect(item.quotaDelay).toBeDefined();expect(item.account?.usage).toBeDefined();
  expect((item.issues??[]).some(issue=>issue.message.includes('한도 조회 실패'))).toBe(false);
  // A model reply that worked (watched stream "done") clears the note.
  (models as unknown as {noteOk(id:string):void}).noteOk(id);
  item=(await models.connections()).items[0]! as typeof item;
  expect(item.quotaDelay).toBeUndefined();
 });
 it('shows a refused sign-in as a problem until a reading or a reply works',async()=>{
  const {models}=await service();
  const {result}=await login(models,maxAccount);
  oauthUsage={status:401,body:{}};
  await expect(models.usage(result.id,authority)).rejects.toMatchObject({code:'provider_reauthentication_required'});
  const issues=()=>models.connections().then(list=>(list.items[0] as {issues?:{message:string}[]}).issues??[]);
  expect((await issues()).some(issue=>issue.message.startsWith('한도 조회 실패'))).toBe(true);
  (models as unknown as {noteOk(id:string):void}).noteOk(result.id);
  expect((await issues()).some(issue=>issue.message.startsWith('한도 조회 실패'))).toBe(false);
 });
 const codexLogin=(expires=Date.now()+3600_000)=>({format:'openclaw-auth-profiles',providerId:'openai',profileId:'openai:me',record:{type:'oauth',provider:'openai',access:'codex-access',refresh:'codex-refresh',expires,email:'me@example.test',accountId:'acct-o'}});
 it('reads Codex quota windows of a ChatGPT sign-in from its quota endpoint without inference',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(codexLogin(),authority);
  codexUsage={status:200,body:{plan_type:'pro',rate_limit:{primary_window:{used_percent:12.34,limit_window_seconds:18000,reset_at:1796576400},secondary_window:{used_percent:140,limit_window_seconds:604800,reset_at:1796698800}},credits:{balance:'5'}}};
  const result=await models.usage(id,authority);
  expect(result.account?.usage).toMatchObject({fiveHour:{usedPercent:12.3,windowSeconds:18000,resetsAt:1796576400},sevenDay:{usedPercent:100,windowSeconds:604800},plan:'pro'});
  const call=requests.find(item=>item.url.includes('/wham/usage'))!;
  expect(call.authorization).toBe('Bearer codex-access');expect(codexAccountHeader).toBe('acct-o');
  expect(requests.some(item=>item.url.endsWith('/v1/messages'))).toBe(false);
 });
 it('asks for a new ChatGPT sign-in when the quota endpoint refuses the token, and does not call it with an expired one',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(codexLogin(),authority);
  codexUsage={status:401,body:{}};
  await expect(models.usage(id,authority)).rejects.toMatchObject({code:'provider_reauthentication_required'});
  const expired=await models.importCredential({...codexLogin(Date.now()-1000),profileId:'openai:old'},authority);
  requests.length=0;
  await expect(models.usage(expired.id,authority)).rejects.toMatchObject({code:'provider_quota_unavailable'});
  expect(requests.some(item=>item.url.includes('/wham/usage'))).toBe(false);
 },15_000);
 it('refuses to measure quota on an API-key connection',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential({format:'openclaw-auth-profiles',providerId:'anthropic',profileId:'anthropic:key',record:{type:'api_key',provider:'anthropic',key:'sk-ant-api03-'+'k'.repeat(30)}},authority);
  await expect(models.usage(id,authority)).rejects.toMatchObject({code:'provider_quota_unavailable'});
  expect(requests.some(item=>item.url.endsWith('/v1/messages'))).toBe(false);
 });
});

describe('signing in over an existing Claude connection',()=>{
 async function signIn(models:ModelConnectionService,account:Account,connectionId?:string){
  accounts.push(account);
  const started=await models.startClaudeLogin(owner,session,authority,connectionId?{connectionId}:undefined);
  return models.completeClaudeLogin(started.id,owner,session,{code:`c#${new URL(started.url).searchParams.get('state')}`},authority);
 }
 it('upgrades a setup-token to a sign-in under the same id, so agent settings that point at it keep working',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential(setupToken(),authority);
  const result=await signIn(models,{uuid:'acct-t',email:'me@example.test',organization_type:'claude_team',rate_limit_tier:'default_claude_max_5x'},id);
  expect(result).toMatchObject({id,methodId:'import-oauth',label:'Claude Team 5x · me@example.test',plan:{name:'Claude Team',detail:'5x',known:true,email:'me@example.test',organization:'Acme Team'}});
  const items=(await models.connections()).items;
  expect(items).toHaveLength(1);expect(items[0]!.id).toBe(id);
 },15_000);
 it('does not turn an API-key connection into a subscription sign-in',async()=>{
  const {models}=await service();
  const {id}=await models.importCredential({format:'openclaw-auth-profiles',providerId:'anthropic',profileId:'anthropic:key',record:{type:'api_key',provider:'anthropic',key:'sk-ant-api03-'+'k'.repeat(30)}},authority);
  await expect(signIn(models,{uuid:'a',email:'a@example.test',organization_type:'claude_pro'},id)).rejects.toMatchObject({code:'provider_route_changed'});
  expect((await models.connections()).items.map(item=>item.methodId)).toEqual(['import-api_key']);
 });
 it('refuses an unknown connection and a connection of another provider',async()=>{
  const {models}=await service();
  await expect(models.startClaudeLogin(owner,session,authority,{connectionId:'11111111-1111-4111-8111-111111111111'})).rejects.toMatchObject({code:'not_found'});
  const {id}=await models.importCredential({format:'openclaw-auth-profiles',providerId:'openai',profileId:'openai:k',record:{type:'api_key',provider:'openai',key:'sk-'+'k'.repeat(30)}},authority);
  await expect(models.startClaudeLogin(owner,session,authority,{connectionId:id})).rejects.toMatchObject({code:'invalid_input'});
  await expect(models.startClaudeLogin(owner,session,authority,{connectionId:'x',other:1})).rejects.toMatchObject({code:'invalid_input'});
 });
});



describe('OAuth refresh across Control generations',()=>{
 it('re-reads a rotation after plain invalid_grant, but records an unchanged rejection once across restart',async()=>{
  const maxAccount={uuid:'rotation-account',email:'rotation@example.test',organization_type:'claude_max'};
  const {models:older,root}=await service();
  const {result:{id}}=await login(older,maxAccount);
  const privateRoot=join(root,'providers'),path=join(privateRoot,id,'connection.json');
  const newer=new ModelConnectionService(privateRoot);services.push(newer);
  const notices:string[]=[];
  for(const instance of [older,newer])instance.setReauthenticationNotice(async text=>{notices.push(text);});
  // The overlapping old generation does not know the new cross-generation lock.
  (older.runtime as unknown as {lockRefresh(id:string):Promise<()=>Promise<void>>}).lockRefresh=async()=>async()=>{};
  const setExpired=async(refresh:string)=>{
   const row=JSON.parse(await readFile(path,'utf8'));
   Object.assign(row.profiles[0].credential,{refresh,expires:1});
   await writeFile(path,JSON.stringify(row),{mode:0o600});
  };
  await setExpired('fixture-stale');
  const first=Promise.withResolvers<void>(),rejectStale=Promise.withResolvers<void>();
  let calls=0,usesRotated=0;
  const loop=createServer(async(req,res)=>{
   const send=(status:number,body:unknown)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
   if(req.url==='/token'){
    let text='';for await(const chunk of req)text+=String(chunk);
    const input=JSON.parse(text);
    if(input.refresh_token==='fixture-stale'){
     if(++calls===1){first.resolve();await rejectStale.promise;send(400,{error:'invalid_grant'});}
     else send(200,{access_token:'fixture-access-rotated',refresh_token:'fixture-refresh-rotated',expires_in:3600});
    }else send(400,{error:'invalid_grant'});
   }else if(req.url==='/usage'){
    if(req.headers.authorization==='Bearer fixture-access-rotated')usesRotated++;
    send(200,{five_hour:{utilization:7,resets_at:'2026-12-25T00:00:00Z'}});
   }else send(404,{});
  });
  loop.listen(0,'127.0.0.1');await once(loop,'listening');
  const address=loop.address();if(!address||typeof address==='string')throw new Error('loopback not listening');
  const fallback=globalThis.fetch,origin='http://127.0.0.1:'+address.port;
  globalThis.fetch=async(input,init)=>{
   const url=String(input);
   if(url.endsWith('/v1/oauth/token')&&typeof init?.body==='string'&&JSON.parse(init.body).grant_type==='refresh_token')return nativeFetch(origin+'/token',init);
   if(url.endsWith('/api/oauth/usage'))return nativeFetch(origin+'/usage',init);
   return fallback(input,init);
  };
  try{
   const stale=newer.usage(id,authority);void stale.catch(()=>{});
   await first.promise;
   await expect(older.usage(id,authority)).resolves.toMatchObject({account:{usage:{fiveHour:{usedPercent:7}}}});
   rejectStale.resolve();
   await expect(stale).resolves.toMatchObject({account:{usage:{fiveHour:{usedPercent:7}}}});
   expect(calls).toBe(2);expect(usesRotated).toBe(2);expect(notices).toEqual([]);
   expect((await newer.connections()).items.find(item=>item.id===id)?.health).toBeUndefined();

   await setExpired('fixture-revoked');
   const failures=await Promise.allSettled([older.usage(id,authority),newer.usage(id,authority)]);
   expect(failures).toEqual(Array.from({length:2},()=>expect.objectContaining({status:'rejected',reason:expect.objectContaining({code:'provider_reauthentication_required'})})));
   const restarted=new ModelConnectionService(privateRoot);services.push(restarted);
   restarted.setReauthenticationNotice(async text=>{notices.push(text);});
   const health=(await restarted.connections()).items.find(item=>item.id===id)?.health;
   expect(health).toMatchObject({state:'reauthentication_required',reason:expect.stringContaining('설정 → 모델 연결')});
   expect(health).not.toHaveProperty('until');
   await expect(restarted.usage(id,authority)).rejects.toMatchObject({code:'provider_reauthentication_required'});
   expect(notices).toHaveLength(1);
   await login(restarted,maxAccount,'the-code',[owner,session]);
   expect((await restarted.connections()).items.find(item=>item.id===id)?.health).toBeUndefined();
  }finally{rejectStale.resolve();globalThis.fetch=fallback;loop.closeAllConnections();await new Promise<void>(resolve=>loop.close(()=>resolve()));}
 },30_000);
});
