import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {DreamStatus} from '@agent-os/contracts/agent-vault-dream';
import {AgentVaultDream,dreamSettingRows,registerAgentVaultDreamRoutes} from '../../apps/control/src/agent-vault-dream.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {localDay} from '../../apps/control/src/skill-workshop.ts';
import {memoryTools} from '../../apps/control/src/native-agent-tools.ts';
import {AgentVault,findVaultBundle,type MemoryNote,type NativeMemory} from '../../apps/control/src/native-memory.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts,type Turn} from './native-model.ts';

const fakeKey=['sk','ant','api03','Zx'.repeat(24)].join('-');
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const delegated:Principal={...owner,delegated:true};
type Row=Record<string,unknown>;

/** An in-memory stand-in for the skill's history/remember/doc_write: durable records are only ever added, documents only created. */
function fakeVault(day:string){
 const records:Row[]=[
  {id:1,kind:'knowledge',scope:'project',project:'agentos-agent',title:'배포 서버',content:'배포 서버는 deploy-a 이다.',createdAt:day+'T01:00:00Z',status:'active'},
  {id:2,kind:'knowledge',scope:'project',project:'agentos-agent',title:'백업 위치',content:'백업은 /Volumes/Old 에 둔다.',createdAt:day+'T01:00:00Z',status:'active'},
  {id:3,kind:'knowledge',scope:'project',project:'agentos-agent',title:'배포 서버 메모',content:'배포 서버는 deploy-a 이다.',createdAt:day+'T01:00:00Z',status:'active'},
  {id:4,kind:'knowledge',scope:'global',title:'시간대',content:'시간대는 Asia/Seoul 이다.',createdAt:day+'T01:00:00Z',status:'active'},
  {id:5,kind:'knowledge',scope:'project',project:'agentos-agent',title:'오래된 사실',content:'대체됨',createdAt:day+'T01:00:00Z',status:'superseded'},
  {id:10,kind:'log',scope:'project',project:'agentos-agent',title:'백업 디스크 교체',content:'Kind: work\n\n백업 위치를 /Volumes/New 로 옮겼다. 토큰 '+fakeKey,eventDate:day},
 ];
 const docs=new Map<string,string>(),calls:{name:string;args:Row}[]=[];
 return {records,docs,calls,tool:async(name:string,args:Row={}):Promise<Row>=>{
  calls.push({name,args});
  if(name==='history')return {records:records.filter(row=>row.kind===args.kind&&row.scope===args.scope&&(args.scope==='global'||row.project===args.project)),hasMore:false};
  if(name==='remember'){const id=records.length+100;records.push({id,kind:'knowledge',scope:args.scope,project:args.project,title:args.title,content:args.content,tags:args.tags,status:'active'});return {ref:'memory:'+id,created:true};}
  if(name==='doc_write'){
   if(args.mode!=='create')throw new Error('dream must only create documents');
   const path=String(args.path);
   if(docs.has(path))throw new AppError('revision_conflict','exists',409);
   docs.set(path,String(args.content));return {path,sha256:createHash('sha256').update(String(args.content)).digest('hex')};
  }
  throw new Error('unexpected vault tool '+name);
 }};
}
const lightReply=JSON.stringify({summary:'백업 디스크를 교체했고 배포 서버 기록이 중복이다.',duplicates:[{refs:['memory:1','memory:999'],note:'없는 ref는 버린다'}],contradictions:[{refs:['memory:2','memory:10'],note:'백업 위치가 다르다'}]});
const deepReply=JSON.stringify({diary:'## 오늘 한 일\n\n- 백업 디스크를 교체했다. 키 '+fakeKey+' 는 적지 않는다.\n\n## 배운 것\n\n- 백업 위치가 바뀌었다.',updates:[{replaces:'memory:2',title:'백업 위치',content:'백업은 /Volumes/New 에 둔다.'},{replaces:'memory:999',title:'없음',content:'버려야 함'},{replaces:'memory:2',title:'중복',content:'같은 ref는 한 번만'}]});
const dreamModel=(light=lightReply,deep=deepReply)=>{
 const seen:ModelStreamRequest[]=[];
 const model=scriptedModel((request):Turn=>{
  seen.push(request);
  const system=systemPromptOf(request);
  if(system.startsWith('You tidy the memory'))return {text:light};
  if(system.startsWith('You write the nightly'))return {text:'```json\n'+deep+'\n```'};
  return {text:'?'};
 });
 return {model,seen,host:{status:async()=>({config:{connectionId,model:nativeSpec.id}}),options:{models:model.api}}};
};

describe('memory tidying (dreaming)',()=>{
 let f:IntegrationFixture,dream:AgentVaultDream|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await dream?.close();dream=undefined;await f.close();},60000);

 it('runs a light and a deep pass, writes the diary and new notes that replace changed ones, never edits anything',async()=>{
  const now=new Date(),day=localDay(now),vault=fakeVault(day),{host,seen}=dreamModel();
  let changed=0;
  dream=new AgentVaultDream({vault,service:{changed:()=>{changed++;}},agent:host,store:f.store,now:()=>now});
  await expect(dream.runNow(delegated)).rejects.toMatchObject({status:403});
  const result=await dream.runNow(owner,{wait:true});
  expect(result).toMatchObject({state:'succeeded',trigger:'manual',day,counts:{logs:1,knowledge:4},diary:'projects/agentos-agent/wiki/dream/'+day+'.md',model:nativeSpec.id});
  // Light pass: the identical notes 1 and 3 by their words, the model's contradiction; an unknown ref is dropped.
  expect(result.light.duplicates.map(item=>item.refs)).toEqual([['memory:1','memory:3']]);
  expect(result.light.contradictions).toEqual([]);// memory:10 is a journal entry, not a durable note: only notes count
  expect(result.light.summary).toContain('백업 디스크');
  // Deep pass: one replacement (the unknown and the repeated ref are dropped), saying which memory it replaces.
  expect(result.replacements).toHaveLength(1);
  expect(result.replacements[0]).toMatchObject({replaces:'memory:2',title:'백업 위치'});
  const kept=vault.calls.filter(call=>call.name==='remember');
  expect(kept).toHaveLength(1);
  expect(String(kept[0]!.args.content)).toContain('replaces memory:2');
  expect(kept[0]!.args).toMatchObject({scope:'project',project:'agentos-agent',tags:['dream']});
  // Only history reads, remember and document creation: nothing is edited or deleted.
  expect([...new Set(vault.calls.map(call=>call.name))].sort()).toEqual(['doc_write','history','remember']);
  const diary=vault.docs.get(result.diary!)!;
  expect(diary).toContain('# 기억 정리 '+day);expect(diary).toContain('## 중복 후보');expect(diary).toContain('memory:1 · memory:3');
  expect(diary).toContain('replaces memory:2');
  expect(diary).not.toContain(fakeKey);
  // What the models read was redacted too.
  for(const request of seen)expect(userTexts(request).join('\n')).not.toContain(fakeKey);
  expect(changed).toBe(1);
  // A second run the same day writes a second diary beside the first.
  const second=await dream.runNow(owner,{wait:true});
  expect(second.diary).toBe('projects/agentos-agent/wiki/dream/'+day+'-2.md');
  const status=DreamStatus.parse(await dream.status(owner));
  expect(status).toMatchObject({available:true,running:false,settings:{enabled:false,hour:4},nextRunAt:null});
  expect(status.last?.id).toBe(second.id);expect(status.history).toHaveLength(2);
 });

 it('runs once a day at the hour (or soon after, after a restart) and not when off',async()=>{
  let clock=new Date(2026,11,12,3,50);
  const vault=fakeVault(localDay(clock)),{host}=dreamModel();
  dream=new AgentVaultDream({vault,agent:host,store:f.store,now:()=>clock,tickMs:3_600_000});
  await dream.start();
  expect(await dream.tick()).toBeNull();// off by default
  await dream.updateSettings({enabled:true});
  expect(await dream.tick()).toBeNull();// before 4:00
  expect((await dream.status(owner)).nextRunAt).toBe(new Date(2026,11,12,4).toISOString());
  clock=new Date(2026,11,12,4,1);
  expect(await dream.tick()).toMatchObject({state:'succeeded',trigger:'schedule',day:'2026-12-12'});
  expect(await dream.tick()).toBeNull();// once a day
  expect((await dream.status(owner)).nextRunAt).toBe(new Date(2026,11,13,4).toISOString());
  clock=new Date(2026,11,13,9,0);
  expect(await dream.tick()).toBeNull();// too long after the hour: waits for tomorrow
  clock=new Date(2026,11,14,6,30);
  expect(await dream.tick()).toMatchObject({trigger:'schedule',day:'2026-12-14'});// a restart at 6:30 catches up
  // Kept across instances.
  const again=new AgentVaultDream({vault,agent:host,store:f.store,now:()=>clock});
  expect((await again.status(owner)).history.map(item=>item.day)).toEqual(['2026-12-14','2026-12-12']);
 });

 it('writes a plain diary when no model answers, skips an empty vault and refuses without Agent Vault',async()=>{
  const now=new Date(),vault=fakeVault(localDay(now));
  dream=new AgentVaultDream({vault,agent:{status:async()=>({config:{connectionId:null,model:null}}),options:{models:{} as never}},store:f.store,now:()=>now});
  const result=await dream.runNow(owner,{wait:true});
  expect(result).toMatchObject({state:'succeeded',model:null,replacements:[]});
  expect(result.detail).toContain('모델 없이');
  expect(vault.docs.get(result.diary!)).toContain('- 백업 디스크 교체');
  const empty={tool:async(name:string)=>name==='history'?{records:[]}:Promise.reject(new Error('no writes'))};
  const quiet=new AgentVaultDream({vault:empty,agent:dreamModel().host,store:f.store});
  expect(await quiet.runNow(owner,{wait:true})).toMatchObject({state:'skipped',diary:null});
  const missing=new AgentVaultDream({vault:undefined,agent:dreamModel().host,store:f.store});
  await expect(missing.runNow(owner)).rejects.toMatchObject({status:503});
  expect((await missing.status(owner)).available).toBe(false);
 });

 it('has owner-only routes and settings rows',async()=>{
  const now=new Date(),vault=fakeVault(localDay(now));
  dream=new AgentVaultDream({vault,agent:dreamModel().host,store:f.store,now:()=>now});
  const app=Fastify();
  const pick=async(headers:Headers)=>headers.get('x-test-agent')?delegated:owner;
  registerAgentVaultDreamRoutes(app,{dream,auth:{ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService});
  expect((await app.inject({method:'GET',url:'/api/agent-vault/dream',headers:{'x-test-agent':'1'}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:'/api/agent-vault/dream/run',headers:{'x-test-agent':'1'}})).statusCode).toBe(403);
  const started=await app.inject({method:'POST',url:'/api/agent-vault/dream/run'});
  expect(started.statusCode).toBe(200);expect(started.json()).toMatchObject({state:'running',trigger:'manual'});
  await dream.whenIdle();
  const status=DreamStatus.parse((await app.inject({method:'GET',url:'/api/agent-vault/dream'})).json());
  expect(status.last).toMatchObject({state:'succeeded'});
  expect((await app.inject({method:'PUT',url:'/api/agent-vault/dream/settings',payload:{hour:5}})).json()).toEqual({enabled:false,hour:5});
  await app.close();
  const rows=dreamSettingRows(f.store);
  expect(rows.map(row=>row.key)).toEqual(['dream.enabled','dream.hour']);
  expect(await rows[1]!.read()).toBe(5);
  await rows[0]!.write(rows[0]!.parse('true'));
  expect(()=>rows[1]!.parse(24)).toThrow();
  expect(await dream.settings()).toEqual({enabled:true,hour:5});
 });
});

describe('memory_search active_recall',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f.close();},60000);
 const memory=(notes:MemoryNote[]):NativeMemory=>({status:()=>({state:'ready',detail:''}),search:async()=>notes,remember:async()=>({}),record:async()=>{}});
 it('adds the owner\'s earlier conversations when the vault finds little, for the main agent only',async()=>{
  const sessionId=randomUUID(),other=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},'지금 대화','console'),(${other},'Grafana 설정','console')`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,final_text) VALUES(${randomUUID()},${other},'main','grafana 대시보드 포트 알려줘',${createHash('sha256').update('grafana').digest('hex')},'succeeded','grafana는 3000번 포트입니다.')`;
  const [search]=memoryTools(memory([]),{db:f.db,sessionId});
  const plain=await search!.execute('1',{query:'grafana'} as never);
  expect((plain.content[0] as {text:string}).text).toBe('No matching memory.');
  const recalled=await search!.execute('2',{query:'grafana',active_recall:true} as never);
  const text=(recalled.content[0] as {text:string}).text;
  expect(text).toContain('지난 대화');expect(text).toContain('Grafana 설정');expect(text).toContain(other);
  expect((recalled.details as {sessions:string[]}).sessions).toEqual([other]);
  // Enough vault results: no conversation search.
  const many=Array.from({length:3},(_,index)=>({title:'grafana '+index,content:'x',kind:'knowledge' as const,date:null,ref:'memory:'+(index+1)}));
  const [full]=memoryTools(memory(many),{db:f.db,sessionId});
  expect((await full!.execute('3',{query:'grafana',active_recall:true} as never)).details).not.toHaveProperty('sessions');
  // A sub-agent (no recall source) is told why.
  const [child]=memoryTools(memory([]));
  expect(((await child!.execute('4',{query:'grafana',active_recall:true} as never)).content[0] as {text:string}).text).toContain('only for the main agent');
 });
});

const bundle=await findVaultBundle([process.env.AGENTOS_VAULT_BUNDLE??'',join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault'),join(homedir(),'.agents','skills','agent-vault')].filter(Boolean));
describe.skipIf(bundle===null)('memory tidying over the real Agent Vault skill (temporary vault)',()=>{
 let f:IntegrationFixture,dir:string,vault:AgentVault;
 beforeEach(async()=>{f=await integrationFixture();dir=await mkdtemp(join(tmpdir(),'aos-vault-dream-'));vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});},60000);
 afterEach(async()=>{await vault.close();await rm(dir,{recursive:true,force:true});await f.close();},60000);
 it('writes the diary document and a replacing note the skill accepts',async()=>{
  const old=await vault.remember({title:'백업 위치',content:'백업은 /Volumes/Old 에 둔다.'});
  await vault.record({slug:'run-backup',title:'백업 디스크 교체',content:'백업 위치를 /Volumes/New 로 옮겼다.'});
  const deep=JSON.stringify({diary:'## 오늘 한 일\n\n- 백업 디스크 교체',updates:[{replaces:old.ref,title:'백업 위치 (변경)',content:'백업은 /Volumes/New 에 둔다.'}]});
  const dream=new AgentVaultDream({vault,agent:dreamModel(JSON.stringify({summary:'백업 디스크 교체',duplicates:[],contradictions:[]}),deep).host,store:f.store});
  const result=await dream.runNow(owner,{wait:true});
  expect(result).toMatchObject({state:'succeeded'});
  expect(result.counts.knowledge).toBeGreaterThanOrEqual(1);expect(result.counts.logs).toBeGreaterThanOrEqual(1);
  expect(result.replacements).toHaveLength(1);
  const note=await vault.read(result.replacements[0]!.ref);
  expect(note.content).toContain('replaces '+old.ref);
  const diary=await vault.read(result.diary!);
  expect(diary.content).toContain('백업 디스크 교체');
  // The old note is still there, unchanged.
  expect((await vault.read(old.ref)).content).toContain('/Volumes/Old');
  await dream.close();
 },120_000);
});
