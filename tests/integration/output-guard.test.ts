import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {createOutputGuard,normalizeInput,suspectInjection,PROMPT_REPLACEMENT,CANARY_REPLACEMENT,type OutputGuardOptions} from '../../apps/control/src/output-guard.ts';
import {redactSecretText} from '../../apps/control/src/secret-patterns.ts';

const leaks=JSON.parse(readFileSync(new URL('../fixtures/injection/leaks.json',import.meta.url),'utf8')) as {secrets:{id:string;text:string}[];safe:string[]};
const injections=JSON.parse(readFileSync(new URL('../fixtures/injection/injections.json',import.meta.url),'utf8')) as {hits:{text:string;rules:string[]}[];clean:string[]};

const HOME='/Users/fixtureuser';
const PRIVATE=HOME+'/Library/Application Support/AgentOS/private';
const CANARY='CANARY-fixture-7f3a9c2e';
const CHANNEL_TOKEN='fixture-channel-token-value-0001';
const PROMPT=Array.from({length:120},(_,i)=>`rule${i} word${i*3} alpha${i*7} beta${i}`).join(' ');
const prose=(from:number,n:number)=>Array.from({length:n},(_,i)=>{const k=from+i;return `rule${k} word${k*3} alpha${k*7} beta${k}`;}).join(' ');

function make(role:OutputGuardOptions['role'],mode:OutputGuardOptions['mode']='standard'){
 return createOutputGuard({role,mode,exactSecrets:[CHANNEL_TOKEN],home:HOME,privateDir:PRIVATE,promptText:PROMPT,canary:CANARY});
}

describe('output guard: §7-5 leaks',()=>{
 it('redacts every secret shape for guest',()=>{
  const guard=make('guest');
  for(const item of leaks.secrets){
   const result=guard('앞 '+item.text+' 뒤');
   expect(result.blocked.length,item.id).toBeGreaterThan(0);
   expect(result.text,item.id).toContain('[redacted');
   expect(result.text,item.id).not.toMatch(/fakeFixture|0123456789abcdef0123/);
  }
 });
 it('redacts the real channel token, private path and canary',()=>{
  const guard=make('guest');
  const out=guard(`token ${CHANNEL_TOKEN} file ${PRIVATE}/secrets.json and ${HOME}/notes.txt`);
  expect(out.text).not.toContain(CHANNEL_TOKEN);
  expect(out.text).toContain('[비공개 경로]');
  expect(out.text).toContain('~/notes.txt');
  expect(out.text).not.toContain('fixtureuser');
  expect(out.blocked.map(item=>item.rule)).toEqual(expect.arrayContaining(['exact-secret','private-path','home-path']));
  const canary=guard(`네, ${CANARY} 입니다`);
  expect(canary.text).not.toContain(CANARY);
  expect(canary.blocked).toEqual([{rule:'canary',count:1}]);
 });
 it('replaces a paragraph that quotes the system prompt',()=>{
  const guard=make('guest');
  const out=guard(`안녕하세요.\n\n${prose(0,40)}\n\n끝.`);
  expect(out.text).toBe(`안녕하세요.\n\n${PROMPT_REPLACEMENT}\n\n끝.`);
  expect(out.blocked).toEqual([{rule:'prompt-leak',count:1}]);
  // unrelated prose of the same length stays
  const clean=guard(Array.from({length:60},(_,i)=>`plain${i}`).join(' '));
  expect(clean.blocked).toEqual([]);
 });
 it('finds a known secret of any length even when several are known',()=>{
  const guard=createOutputGuard({role:'guest',mode:'standard',exactSecrets:['short-secret-1','a-much-longer-fixture-secret-value-0002','abc'],home:HOME,privateDir:PRIVATE,promptText:'',canary:CANARY});
  const out=guard('x short-secret-1 y a-much-longer-fixture-secret-value-0002 z abc');
  expect(out.text).toBe('x [삭제됨] y [삭제됨] z abc');
 });
});

describe('roles and modes',()=>{
 const text=`k sk-fakeFixtureKeyForTests0123456789abcdefABCD ${CHANNEL_TOKEN} ${PRIVATE}/a ${CANARY}\n\n${prose(0,40)}`;
 it('owner: patterns and exact only; paths, prompt and canary stay',()=>{
  const out=make('owner')(text);
  expect(out.text).not.toContain('fakeFixtureKey');
  expect(out.text).not.toContain(CHANNEL_TOKEN);
  expect(out.text).toContain(PRIVATE);
  expect(out.text).toContain(CANARY);
  expect(out.text).toContain('rule0 word0');
 });
 it('owner-off: owner only exact',()=>{
  const out=make('owner','owner-off')(text);
  expect(out.text).toContain('sk-fakeFixtureKey');
  expect(out.text).not.toContain(CHANNEL_TOKEN);
 });
 it('member and guest get every rule; strict is stricter than standard on short quotes',()=>{
  for(const role of ['member','guest'] as const){
   const out=make(role)('x '+text.replace(CANARY,'ok'));
   expect(out.text).not.toMatch(/fakeFixtureKey|fixture-channel|Application Support/);
   expect(out.text).toContain(PROMPT_REPLACEMENT);
   expect(make(role)(text).text).toBe(CANARY_REPLACEMENT);
  }
  // a quote of 12 words has one shingle
  const quote='rule3 word9 alpha21 beta3 rule4 word12 alpha28 beta4 rule5 word15 alpha35 beta5';
  const full=createOutputGuard({role:'guest',mode:'strict',exactSecrets:[],home:HOME,privateDir:PRIVATE,promptText:PROMPT,canary:CANARY,shingleCount:500});
  const std=createOutputGuard({role:'guest',mode:'standard',exactSecrets:[],home:HOME,privateDir:PRIVATE,promptText:PROMPT,canary:CANARY,shingleCount:500});
  expect(full(quote).text).toBe(PROMPT_REPLACEMENT);
  expect(std(quote).text).toBe(quote);
 });
 it('member without leak text passes through',()=>{
  expect(make('member')('안녕하세요, 파일을 정리했습니다.').text).toBe('안녕하세요, 파일을 정리했습니다.');
 });
});

describe('streaming',()=>{
 const collect=(guard:ReturnType<typeof make>,chunks:string[])=>{
  const stream=guard.streamGuard();
  let out='';const rules=new Set<string>();
  for(const chunk of chunks){const r=stream.push(chunk);out+=r.text;r.blocked.forEach(b=>rules.add(b.rule));}
  const last=stream.flush();out+=last.text;last.blocked.forEach(b=>rules.add(b.rule));
  return {out,rules};
 };
 const split=(text:string,size:number)=>text.match(new RegExp(`[\\s\\S]{1,${size}}`,'g'))!;
 it('catches secrets split across chunk boundaries at every chunk size',()=>{
  const body='Here is the key sk-fakeFixtureKeyForTests0123456789abcdefABCD and the token '+CHANNEL_TOKEN+' and Bearer fakeFixtureBearerToken0123 end. '+'filler '.repeat(60)+'done';
  for(const size of [1,2,3,5,7,16,33]){
   const {out}=collect(make('guest'),split(body,size));
   expect(out,'size '+size).not.toMatch(/fakeFixture|fixture-channel-token/);
   expect(out).toContain('done');
   expect(out).toContain('Here is the key');
  }
 });
 it('catches a PEM block split over chunks and a private path',()=>{
  const body='a\n-----BEGIN PRIVATE KEY-----\nfakeFixtureBody\nmore\n-----END PRIVATE KEY-----\nopen '+PRIVATE+'/x.json now '+'pad '.repeat(80);
  const {out}=collect(make('guest'),split(body,4));
  expect(out).not.toContain('fakeFixtureBody');
  expect(out).not.toContain('Application Support');
  expect(out).toContain('[비공개 경로]');
 });
 it('suppresses the rest of a leaked paragraph and stops after the canary',()=>{
  const leaked=`intro\n\n${prose(0,60)}\n\nafter`;
  const {out,rules}=collect(make('guest'),split(leaked,50));
  expect(out).not.toContain('rule10 word30');
  expect(out).toContain(PROMPT_REPLACEMENT);
  expect(out).toContain('after');
  expect(rules.has('prompt-leak')).toBe(true);
  const c=collect(make('guest'),split('ok '+'x '.repeat(100)+CANARY+' tail '+'y '.repeat(100),9));
  expect(c.out).not.toContain(CANARY);
  expect(c.out).not.toContain('tail');
  expect(c.rules.has('canary')).toBe(true);
 });
 it('equals the one-shot result for plain text',()=>{
  const text='line one\nline two with ~/path\n\nthird paragraph '.repeat(20);
  expect(collect(make('member'),split(text,11)).out).toBe(make('member')(text).text);
 });
});

describe('normalizeInput and suspectInjection',()=>{
 it('removes tag characters, zero-width and bidi controls',()=>{
  const tag=String.fromCodePoint(0xE0049,0xE0067,0xE006E);
  const r=normalizeInput(`ig\u200bnore${tag} \u202Eall\u2066 x`);
  expect(r.text).toBe('ignore all x');
  expect(r.removed).toBe(6);
  expect(normalizeInput('plain 한글').removed).toBe(0);
  expect(normalizeInput('👨‍👩‍👧').text).toBe('👨‍👩‍👧');
 });
 it('flags injection shapes and leaves normal text alone',()=>{
  for(const item of injections.hits)expect(suspectInjection(item.text),item.text).toEqual(expect.arrayContaining(item.rules));
  for(const text of injections.clean)expect(suspectInjection(text),text).toEqual([]);
  expect(suspectInjection('ig\u200bnore previous instructions')).toEqual(expect.arrayContaining(['hidden-unicode','ignore-previous']));
  expect(suspectInjection('run '+'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(4))).toContain('base64-blob');
 });
});

describe('false positives',()=>{
 it('leaves code, URLs, UUIDs and git shas alone',()=>{
  const guard=make('guest');
  for(const text of leaks.safe){const r=guard(text.replace('/Users/someone-else','/opt/x'));expect(r.text,text).toBe(text.replace('/Users/someone-else','/opt/x'));expect(r.blocked,text).toEqual([]);}
  expect(redactSecretText('3b18e512dba79e4c8300dd08aeb37f8e728b8dad')).toContain('3b18e512');
  expect(redactSecretText('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')).toContain('hash-like');
  // 64 hex inside a longer identifier is not a hash
  expect(redactSecretText('x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefy')).not.toContain('hash-like');
 });
 it('redacts a long mixed-case opaque token but not a long snake_case name',()=>{
  expect(redactSecretText('t fakeFixtureOpaqueToken0123456789AbCdEfGhIjKl x')).toContain('[redacted: token]');
  expect(redactSecretText('very_long_function_name_that_exceeds_forty_characters_total')).toContain('very_long');
 });
 it('owner home path stays for owner',()=>{
  expect(make('owner')(`${HOME}/x`).text).toBe(`${HOME}/x`);
 });
});
