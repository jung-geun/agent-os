import {describe,expect,it} from 'vitest';
import {badgeLabels,checkSummary,connectionBadge,connectionFailureHint,connectionFix,connectionKindOf,connectionKinds,keyShapeWarning,normalizeFixCode,pickCheckModel,providerGuides} from '@agent-os/contracts/model-connection-guide';
import {parseProviderFailure,providerFailureText} from '@agent-os/providers/provider-errors';
import {identityMismatchText} from '../../packages/runner/src/harness/pi-model-stream.ts';
import {connectionHintFor} from '../../apps/control/src/connection-failure-hint.ts';
import {connectCommand,renderCheck,rowBadge,type CheckRow,type CliConnection} from '../../scripts/agentos-cli/connect-guide.ts';

/*
 * The first-time guide of model connections (packages/contracts/src/model-connection-guide.ts): error code → cause, fix and links per
 * connection kind; the badge a connection shows; the hint a failed run's message gets in chats and Discord; `agentos connect --check`.
 * All names, keys and ids here are made up.
 */
const conn=(over:Partial<CliConnection>={}):CliConnection=>({id:'00000000-0000-4000-8000-000000000001',providerId:'openai',label:'테스트 OpenAI 키',methodId:'api-key',methodKind:'api_key',status:'configured',models:[],...over});

describe('error code → guide',()=>{
 it('folds the codes of every layer onto one name',()=>{
  for(const code of ['insufficient_quota','billing_error','quota_exceeded','provider_billing'])expect(normalizeFixCode(code)).toBe('provider_billing');
  for(const code of ['auth_failed','authentication_error','invalid_api_key','API_KEY_INVALID','provider_reauthentication_required'])expect(normalizeFixCode(code)).toBe('provider_auth');
  for(const code of ['model_not_found','not_found_error','model_unavailable'])expect(normalizeFixCode(code)).toBe('provider_not_found');
  expect(normalizeFixCode(undefined)).toBe('provider_error');
 });
 it('insufficient_quota on an API key: pay-per-use, the billing page, and the subscription instead',()=>{
  const fix=connectionFix('insufficient_quota',{providerId:'openai',kind:'api'});
  expect(fix.badge).toBe('quota');
  expect(fix.title).toBe('크레딧·쿼터 부족');
  expect(fix.cause).toContain('이 연결은 API 키(종량제)입니다');
  expect(fix.cause).toContain('구독이 있어도 API 크레딧은 따로');
  expect(fix.links.map(link=>link.url)).toContain('https://platform.openai.com/settings/organization/billing/overview');
  expect(fix.actions).toEqual(['billing','add_subscription','test']);
  expect(fix.steps.join(' ')).toContain('구독 로그인 연결을 추가');
 });
 it('the same code on a subscription is the plan window, with the usage page',()=>{
  const fix=connectionFix('provider_billing',{providerId:'anthropic',kind:'subscription'});
  expect(fix.title).toBe('구독 한도 소진');
  expect(fix.links[0]?.url).toBe('https://claude.ai/settings/usage');
  expect(fix.actions).not.toContain('billing');
 });
 it('a provider without a subscription route offers no "add subscription"',()=>{
  const fix=connectionFix('insufficient_quota',{providerId:'google',kind:'api'});
  expect(fix.actions).not.toContain('add_subscription');
  expect(fix.cause).not.toContain('구독이 있어도');
 });
 it('expired sign-in: 다시 로그인 on a subscription, a new key on an API key',()=>{
  expect(connectionFix('authentication_error',{providerId:'openai',kind:'subscription'})).toMatchObject({badge:'auth',title:'다시 로그인 필요',actions:['relogin','test']});
  const key=connectionFix('provider_auth',{providerId:'openai',kind:'api'});
  expect(key).toMatchObject({badge:'auth',title:'API 키 거부됨',actions:['new_key','test']});
  expect(key.links[0]?.url).toBe('https://platform.openai.com/api-keys');
 });
 it('model not found and the host stream mismatch point to the model list',()=>{
  expect(connectionFix('model_not_found',{kind:'subscription'}).actions).toContain('refresh_models');
  const mismatch=connectionFix('runtime_identity_mismatch',{});
  expect(mismatch.title).toBe('모델 정보 불일치');
  expect(mismatch.steps[0]).toContain('모델 목록 갱신');
 });
 it('a local server that is off says which server and address',()=>{
  const fix=connectionFix('ECONNREFUSED',{providerId:'ollama',kind:'local'});
  expect(fix.title).toBe('로컬 서버에 연결 안 됨');
  expect(fix.steps.join(' ')).toContain('http://127.0.0.1:11434');
  expect(fix.links[0]?.url).toBe('https://ollama.com/download');
 });
 it('every guide link is https',()=>{
  for(const guide of Object.values(providerGuides))for(const url of [guide.subscription?.usageUrl,guide.subscription?.planUrl,guide.apiKey?.keyUrl,guide.apiKey?.billingUrl,guide.apiKey?.limitsUrl,guide.local?.downloadUrl])if(url)expect(url).toMatch(/^https:\/\//);
 });
});

describe('kinds, badges and the check sentence',()=>{
 it('recommends the subscription first and gives each kind a cost',()=>{
  expect(connectionKinds.map(kind=>kind.id)).toEqual(['subscription','api','local']);
  expect(connectionKinds[0]!.recommended).toBe(true);
  for(const kind of connectionKinds)expect(kind.cost.length).toBeGreaterThan(5);
 });
 it('kind of a stored connection',()=>{
  expect(connectionKindOf({methodId:'device-code',methodKind:'device_code'})).toBe('subscription');
  expect(connectionKindOf({methodId:'api-key',methodKind:'api_key'})).toBe('api');
  expect(connectionKindOf({methodId:'import-api_key'})).toBe('api');
  expect(connectionKindOf({methodId:'no-auth'})).toBe('local');
  expect(connectionKindOf({methodId:'whatever',plan:{name:'Max'}})).toBe('subscription');
  expect(connectionKindOf({methodId:'aws-sdk',methodKind:'custom'})).toBe('other');
 });
 it('badge: 정상 · 한도 소진 · 인증 필요 · 오류 · 확인 전, and a newer success clears an old failure',()=>{
  const at=(minutes:number)=>new Date(Date.UTC(2026,0,1,0,minutes)).toISOString();
  expect(connectionBadge({status:'configured',activity:{lastOkAt:at(5)}},'api')).toBe('ok');
  expect(connectionBadge({status:'configured',activity:{lastOkAt:at(1),lastFailure:{at:at(5),code:'provider_billing'}}},'api')).toBe('quota');
  expect(connectionBadge({status:'configured',activity:{lastOkAt:at(9),lastFailure:{at:at(5),code:'provider_billing'}}},'api')).toBe('ok');
  expect(connectionBadge({status:'configured',account:{state:'expired'}},'subscription')).toBe('auth');
  expect(connectionBadge({status:'configured',health:{code:'provider_auth'}},'api')).toBe('auth');
  expect(connectionBadge({status:'configured'},'api')).toBe('unknown');
  expect(connectionBadge({status:'disconnected'},'api')).toBe('off');
  // A passing overload is not the connection's state.
  expect(connectionBadge({status:'configured',activity:{lastFailure:{at:at(5),code:'provider_overloaded'}},verification:'discovered'},'api')).toBe('ok');
  expect(badgeLabels.quota).toBe('한도 소진');
 });
 it('says the check in plain words',()=>{
  expect(checkSummary({ok:true,stage:'done',models:12,model:'tiny-model',ms:820,quota:{fiveHourLeft:63.2,sevenDayLeft:40},checkedAt:'2026-01-01T00:00:00Z'})).toBe('연결됨 · 쓸 수 있는 모델 12개 · 짧은 질문 응답 0.8초 (tiny-model) · 5시간 한도 63% 남음 · 7일 한도 40% 남음');
  expect(checkSummary({ok:false,stage:'inference',models:3,code:'provider_billing',message:'크레딧 부족',checkedAt:'2026-01-01T00:00:00Z'})).toBe('연결은 됐지만 실제 호출 실패 · 모델 3개 확인 — 크레딧 부족');
 });
 it('checks with the smallest model',()=>{
  expect(pickCheckModel([{id:'big-pro'},{id:'model-mini'},{id:'model-nano'}])?.id).toBe('model-nano');
  expect(pickCheckModel([{id:'claude-opus-x'},{id:'claude-haiku-x'}])?.id).toBe('claude-haiku-x');
  expect(pickCheckModel([{id:'b',cost:{input:5,output:5}},{id:'a',cost:{input:1,output:1}}])?.id).toBe('a');
 });
 it('warns about a key of the wrong shape without echoing it',()=>{
  expect(keyShapeWarning('openai','sk-proj-abc')).toBeNull();
  const wrong=keyShapeWarning('openai','AIzaFAKEFAKEFAKE');
  expect(wrong).toContain('Gemini (Google) 키처럼 보입니다');
  expect(wrong).not.toContain('AIzaFAKE');
  expect(keyShapeWarning('anthropic','sk-ant-oat01-fake')).toContain('구독 토큰');
  expect(keyShapeWarning('openai','sk-proj abc')).toContain('공백');
 });
});

describe('failed run text in chats and Discord',()=>{
 it('names the connection, its kind and where to fix it after the provider text',async()=>{
  const failure=parseProviderFailure('billing_error (429): insufficient quota (insufficient_quota)');
  expect(failure.code).toBe('provider_billing');
  const models={connections:async()=>({items:[{id:'c-1',methodId:'api-key',label:'테스트 OpenAI 키'}]})};
  const hint=await connectionHintFor(models,failure.code,{providerId:'openai',connectionId:'c-1'});
  expect(hint).toContain('연결: 테스트 OpenAI 키 (API 키)');
  expect(hint).toContain('이 연결은 API 키(종량제)입니다');
  expect(hint).toContain('https://platform.openai.com/settings/organization/billing/overview');
  expect(hint).toContain('/model-connections');
  expect(hint).toContain('agentos connect --check');
  // The provider text keeps its bracket with the code (retry and failover read it).
  expect(providerFailureText(failure,'OpenAI')).toContain('[provider_billing · insufficient quota (insufficient_quota)]');
 });
 it('no hint for transient errors, and none when the list cannot be read',async()=>{
  expect(connectionFailureHint('provider_overloaded',{kind:'api'})).toBeNull();
  expect(await connectionHintFor({connections:async()=>{throw new Error('down');}},'provider_billing',{connectionId:'x'})).toBeNull();
 });
 it('the host stream mismatch says both identities and what to do',()=>{
  const text=identityMismatchText({id:'gpt-a',provider:'openai-codex',api:'openai-codex-responses'},{model:'gpt-b',provider:'openai-codex',api:'openai-responses'});
  expect(text).toContain('Host stream differs from the selected model specification');
  expect(text).toContain('모델 gpt-a → gpt-b');
  expect(text).toContain('API openai-codex-responses → openai-responses');
  expect(text).toContain('모델 목록 갱신');
 });
});

describe('agentos connect',()=>{
 const io=()=>{const out:string[]=[],err:string[]=[];return {out,err,io:{out:(text:string)=>out.push(text),err:(text:string)=>err.push(text),tty:false,styled:false,colour:false,width:120}};};
 it('--check prints the table and the fix for each failed connection, exit 1 on a failure',async()=>{
  const {out,io:cliIo}=io();
  const list=[conn(),conn({id:'00000000-0000-4000-8000-000000000002',providerId:'anthropic',label:'테스트 Claude 구독',methodId:'oauth',methodKind:'oauth',plan:{name:'Max'}}),conn({id:'00000000-0000-4000-8000-000000000003',label:'해제된 연결',status:'disconnected'})];
  const code=await connectCommand(['--check'],{io:cliIo,list:async()=>list,webUrl:async()=>'http://127.0.0.1:4310/model-connections',
   check:async id=>id.endsWith('1')?{ok:false,stage:'inference',models:30,model:'gpt-mini',code:'provider_billing',message:'모델 공급자 오류: OpenAI: 크레딧·쿼터가 부족합니다',checkedAt:'2026-01-01T00:00:00Z'}:{ok:true,stage:'done',models:5,model:'claude-haiku',ms:600,quota:{fiveHourLeft:80},checkedAt:'2026-01-01T00:00:00Z'}});
  expect(code).toBe(1);
  const text=out.join('\n');
  expect(text).toMatch(/이름\s+종류\s+상태\s+결과/);
  expect(text).toMatch(/테스트 OpenAI 키\s+API 키 · openai\s+한도 소진/);
  expect(text).toMatch(/테스트 Claude 구독\s+구독 · anthropic\s+정상\s+연결됨 · 쓸 수 있는 모델 5개/);
  expect(text).toMatch(/해제된 연결\s+API 키 · openai\s+연결 해제됨/);
  expect(text).toContain('■ 테스트 OpenAI 키 — 크레딧·쿼터 부족 (provider_billing)');
  expect(text).toContain('결제·크레딧 페이지: https://platform.openai.com/settings/organization/billing/overview');
  expect(text).toContain('문제 1개');
 });
 it('--check --json carries the badge and the fix',async()=>{
  const {out,io:cliIo}=io();
  const code=await connectCommand(['--check','--json','--no-inference'],{io:cliIo,list:async()=>[conn()],webUrl:async()=>'',check:async(_id,inference)=>{expect(inference).toBe(false);return {ok:true,stage:'models',models:4,checkedAt:'2026-01-01T00:00:00Z'};}});
  expect(code).toBe(0);
  const parsed=JSON.parse(out.join('\n')) as {items:{badge:string;kind:string;check:{models:number}}[]};
  expect(parsed.items[0]).toMatchObject({badge:'ok',kind:'api',check:{models:4}});
 });
 it('no connections: says how to start',()=>{
  expect(renderCheck([]).join('\n')).toContain('agentos connect');
 });
 it('row badge falls back to what Control knew when not checked',()=>{
  const row:CheckRow={connection:conn({account:{state:'expired'}}),kind:'subscription'};
  expect(rowBadge(row)).toBe('auth');
 });
 it('without a terminal prints the kinds and the next commands; --provider prints that provider\'s steps',async()=>{
  const first=io();
  expect(await connectCommand([],{io:first.io,list:async()=>[],webUrl:async()=>'http://127.0.0.1:4310/model-connections',check:async()=>{throw new Error('unused');}})).toBe(0);
  const text=first.out.join('\n');
  expect(text).toContain('1) 구독 로그인 [추천]');
  expect(text).toContain('비용: 쓴 만큼 과금');
  expect(text).toContain('agentos connect --provider openai');
  const second=io();
  await connectCommand(['--provider','openai'],{io:second.io,list:async()=>[],webUrl:async()=>'http://127.0.0.1:4310/model-connections',check:async()=>{throw new Error('unused');}});
  const steps=second.out.join('\n');
  expect(steps).toContain('[구독]');
  expect(steps).toContain('http://127.0.0.1:4310/model-connections?provider=openai&mode=subscription');
  expect(steps).toContain('[API 키]');
  expect(steps).toContain('https://platform.openai.com/api-keys');
  expect(steps).toContain('agentos model add --provider openai --key-file');
  expect(steps).toContain('API 키는 대체');
 });
 it('interactive: kind → provider → key file goes to agentos model add, then checks',async()=>{
  const answers=['2','1','/tmp/agentos-test-key'];
  const {out,io:base}=io();
  const added:string[][]=[];
  const code=await connectCommand([],{io:{...base,tty:true,ask:async()=>answers.shift()??''},list:async()=>added.length?[conn()]:[],webUrl:async()=>'http://127.0.0.1:4310/model-connections',
   check:async()=>({ok:true,stage:'done',models:7,model:'gpt-mini',ms:500,checkedAt:'2026-01-01T00:00:00Z'}),addKey:async args=>{added.push(args);return 0;}});
  expect(code).toBe(0);
  expect(added).toEqual([['add','--provider','openai','--key-file','/tmp/agentos-test-key','--default']]);
  const text=out.join('\n');
  expect(text).toContain('② 프로바이더 · API 키');
  expect(text).toContain('③ ChatGPT · OpenAI에서 할 일');
  expect(text).toContain('연결됨 · 쓸 수 있는 모델 7개');
  expect(text).toContain('⑤ 다음 할 일');
 });
 it('refuses unknown arguments',async()=>{
  const {err,io:cliIo}=io();
  expect(await connectCommand(['--bogus'],{io:cliIo,list:async()=>[],webUrl:async()=>'',check:async()=>{throw new Error('unused');}})).toBe(2);
  expect(err.join('\n')).toContain('--bogus');
 });
});
