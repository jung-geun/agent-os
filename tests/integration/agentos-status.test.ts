import {mkdir,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AutomationEventName,automationEventCatalog} from '@agent-os/contracts/automation';
import {AgentOSStatus,AgentOSVersionTracker,agentosUpdatedEvent,drainNote,parseChangelog,scrub,updateNote,versionSeenFile,type AgentOSStatusDeps} from '../../apps/control/src/agentos-status.ts';
import {installAgentOSStatus,mayReadStatus,statusTool} from '../../apps/control/src/agentos-status-tool.ts';
import {subscribe,type AutomationBusEvent} from '../../apps/control/src/automation-events.ts';
import {ControlGeneration} from '../../apps/control/src/control-generation.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {resolveRolePolicies} from '@agent-os/contracts/run-policy';
import {allowTool} from '../../apps/control/src/run-policy.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults} from './native-model.ts';

/*
 * agentos_status (apps/control/src/agentos-status.ts, agentos-status-tool.ts; docs/agentos-status.md): the summary, history and
 * changelog read from a fake install (update state, generation and process records, generations in the database), nothing secret in
 * what the agent gets, who may read it, and the tracking of updates (journal, automation event, note to working runs).
 * Every name, id and path below is made up.
 */

const changelog=['# Changelog','','## Unreleased','','## [0.1.3] - 2030-01-03','- 셋째 변경.','','## [0.1.2] - 2030-01-02','- **둘째 변경.** 설명.','- 둘째 변경의 다른 줄.','','## [0.1.1] - 2030-01-01','- 첫 변경.',''].join('\n');
const policies=resolveRolePolicies();
const fakeToken='gl'+'pat-'+'FAKEfake0123456789'+'A'.repeat(20);

describe('agentos_status',()=>{
 let f:IntegrationFixture,home:string,root:string;
 const now=Date.parse('2030-01-02T12:00:00.000Z');
 beforeEach(async()=>{
  f=await integrationFixture();
  home=f.config.home;root=join(home,'releases','0.1.2','lib','node_modules','agentos');
  await mkdir(root,{recursive:true});await writeFile(join(root,'CHANGELOG.md'),changelog);
  await symlink(join(home,'releases','0.1.2','lib','node_modules','agentos'),join(home,'current'));
  await mkdir(join(home,'update'),{recursive:true});
  await writeFile(join(home,'update','state.json'),JSON.stringify({registry:'github:example/agentos',current:'0.1.2',previous:'0.1.1',lastCheckAt:'2030-01-02T10:00:00.000Z',latest:{channel:'stable',version:'0.1.2'},rolledBack:{'0.1.0':1},downloaded:{version:'0.1.3',tarball:join(home,'update','cache','x.tgz'),integrity:'sha512-x'},
   last:{at:'2030-01-02T11:00:00.000Z',from:'0.1.1',to:'0.1.2',outcome:'succeeded',error:null},releases:[{version:'0.1.2',installedAt:'2030-01-02T10:59:00.000Z'},{version:'0.1.1',installedAt:'2030-01-01T09:00:00.000Z'}]}));
  await writeFile(join(home,'update','check.json'),JSON.stringify({at:'2030-01-02T11:30:00.000Z',channel:'stable',distTag:'github:example/agentos',current:'0.1.2',latest:'0.1.3',available:true,downloaded:null,error:null,source:'github',applying:null}));
  await f.store.set('supervisor-state.json',JSON.stringify({generations:1,paused:false,lastError:{message:'Control 시작 실패 '+fakeToken+' at '+home+'/private/x.log for owner@example.com',at:'2030-01-02T08:00:00.000Z',count:2}}));
  await f.store.set('generations.json',JSON.stringify({format:1,active:{id:'g-0.1.2-aaaa1111',version:'0.1.2',root,port:41001,pid:101},draining:[{id:'g-0.1.1-bbbb2222',version:'0.1.1',root,port:41002,pid:102,drainStartedAt:'2030-01-02T11:00:00.000Z'}],updatedAt:'2030-01-02T11:00:00.000Z'}));
  await f.store.set('host-bridge-process.json',JSON.stringify({pid:process.pid,started:'2030-01-02T09:00:00.000Z',command:'node',executable:'node',entry:root+'/x.ts',home}));
  await f.store.set('supervisor-process.json',JSON.stringify({pid:2147483646,started:'2030-01-02T09:00:00.000Z',command:'node',executable:'node',entry:root+'/y.ts',home}));
  await f.store.set('package-update-settings.json',JSON.stringify({channel:'stable',auto:'apply'}));
  await f.store.set('generation-result.json',JSON.stringify({id:'switch-0001',outcome:'promoted',reason:null,active:'g-0.1.2-aaaa1111',draining:'g-0.1.1-bbbb2222',ownedByDraining:1}));
  const beat=new Date().toISOString();
  await f.db.sql`INSERT INTO control_generations(id,version,root,port,pid,state,started_at,heartbeat_at,promoted_at) VALUES('g-0.1.2-aaaa1111','0.1.2',${root},41001,101,'active','2030-01-02T10:59:30.000Z',${beat},'2030-01-02T11:00:00.000Z')`;
  await f.db.sql`INSERT INTO control_generations(id,version,root,port,pid,state,started_at,heartbeat_at,drain_started_at) VALUES('g-0.1.1-bbbb2222','0.1.1',${root},41002,102,'draining','2030-01-01T09:00:00.000Z',${beat},'2030-01-02T11:00:00.000Z')`;
  await f.db.sql`INSERT INTO control_generations(id,version,root,port,pid,state,started_at,heartbeat_at,ended_at) VALUES('g-0.1.0-cccc3333','0.1.0',${root},41003,103,'retired','2029-12-31T09:00:00.000Z','2029-12-31T09:00:00.000Z','2030-01-01T09:00:30.000Z')`;
  const session=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'t','console')`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,owner_generation) VALUES(${randomUUID()},${session},'main','p',${'a'.repeat(64)},'running','g-0.1.1-bbbb2222')`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,owner_generation) VALUES(${randomUUID()},${session},'main','q',${'b'.repeat(64)},'queued','g-0.1.2-aaaa1111')`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,finished_at) VALUES(${randomUUID()},${session},'main','r',${'c'.repeat(64)},'failed',${new Date(now-3600_000).toISOString()})`;
 },60000);
 afterEach(async()=>{await f?.close();},60000);

 const deps=(over:Partial<AgentOSStatusDeps>={}):AgentOSStatusDeps=>({
  version:'0.1.2',root,home,store:f.store,db:f.db,installMethod:()=>'npm',edition:()=>'macOS 데스크톱',startedAt:now-2*3600_000-5*60_000,now:()=>now,
  generation:()=>({id:'g-0.1.2-aaaa1111',state:'active',leader:true}),
  channels:()=>({discord:{enabled:true,state:'connected',error:null},telegram:{enabled:true,state:'error',error:'401 Unauthorized bot1234567890:'+'B'.repeat(35)+' owner@example.com'},slack:{enabled:false,state:'stopped',error:null}}),
  agent:{liveRuns:()=>2,openQuestions:()=>({questions:1,confirmCards:1}),toolRules:async()=>3},
  collector:async()=>({enabled:true,phase:'running',running:true}),
  ...over,
 });
 it('reports estimated storage above the owner budget without exposing paths',async()=>{
  const summary=await new AgentOSStatus(deps({storageBudget:async()=>({used:12*1024**3,limit:10*1024**3,exceeded:true})})).summary();
  expect(summary).toContain('12.0 GiB / 10.0 GiB · ⚠️ AgentOS 저장 공간 예산 초과');
  expect(summary).not.toContain(home);
 });
 const secretFree=(text:string)=>{
  expect(text).not.toContain(home);
  expect(text).not.toMatch(/\/Users\/(?!<사용자>)|\/home\/(?!<사용자>)/);
  expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  expect(text).not.toContain(fakeToken);
  expect(text).not.toContain('B'.repeat(35));
  expect(text).not.toContain('github:example');
  expect(text).not.toContain('x.tgz');
 };

 it('summary: versions, release, generations, services, migration, channels, counts, collector and errors',async()=>{
  const text=await new AgentOSStatus(deps()).summary();
  expect(text).toContain('AgentOS (실행 중인 Control): 0.1.2 · 설치 방식 npm · macOS 데스크톱');
  expect(text).toMatch(/설치된 릴리스: current 0\.1\.2 · 이전 0\.1\.1/);
  expect(text).toMatch(/최신 릴리스: 0\.1\.3 — 새 버전 있음 \(확인 2030-01-02 20:30, GitHub 릴리스\)/);
  expect(text).toContain('업데이트 설정: update.auto=apply · 채널 stable · 무중단 auto');
  expect(text).toContain('마지막 agentos update: 2030-01-02 20:00 0.1.1 → 0.1.2 성공');
  expect(text).toContain('무중단 업데이트: 가능 · 이 Control 세대 g-0.1.2-aaaa1111 (active, 리더)');
  expect(text).toMatch(/▶ 활성 0\.1\.2 \(g-0\.1\.2-aaaa1111\) · 실행 1개/);
  expect(text).toMatch(/⏳ drain 중 0\.1\.1 \(g-0\.1\.1-bbbb2222\) · 남은 실행 1개 · 2030-01-02 20:00/);
  expect(text).not.toContain('g-0.1.0-cccc3333');
  expect(text).toMatch(/서비스: Control 실행 중 \(가동 2시간 5분, .*\) · supervisor 멈춤 \(기록의 프로세스가 없음\).*최근 오류 2030-01-02 17:00 \(2회\).* · host-bridge 실행 중/);
  expect(text).toMatch(/DB 마이그레이션: \d{4}_[a-z0-9_]+ \(적용 \d+개\)/);
  expect(text).toMatch(/채널: Discord connected · Telegram error \(.*\) · Slack 꺼짐/);
  expect(text).toContain('실행: 진행 중 1개 · 대기열 1개 (이 프로세스 2개) · 열린 질문 1개 · 열린 확인 카드 1개');
  expect(text).toContain('허용 규칙(항상 허용/거절): 3개');
  expect(text).toContain('수집기(Prometheus): 켜짐 · 상태 running · 실행 중');
  expect(text).toContain('최근 24시간 오류: 실패한 실행 1개 · 중단된 실행 0개');
  expect(text).not.toContain('전체 권한');
  secretFree(text);
  // Conversations in 전체 권한 (and a default of full) are said on the runs line, only when there are any.
  const agent=deps().agent!;
  const full=await new AgentOSStatus(deps({agent:{...agent,fullAccess:async()=>({sessions:2,byDefault:false})}})).summary();
  expect(full).toContain('열린 확인 카드 1개 · ⚠ 전체 권한: 대화 2개');
  const byDefault=await new AgentOSStatus(deps({agent:{...agent,fullAccess:async()=>({sessions:0,byDefault:true})}})).summary();
  expect(byDefault).toContain('· ⚠ 전체 권한: 새 대화 기본값');
  const none=await new AgentOSStatus(deps({agent:{...agent,fullAccess:async()=>({sessions:0,byDefault:false})}})).summary();
  expect(none).not.toContain('전체 권한');
 });

 it('summary: an item that cannot be read says why, the others still show',async()=>{
  await f.store.set('generations.json','{not json');
  const broken={get:async(name:string)=>{if(name==='supervisor-state.json')throw new Error('EACCES: permission denied, open '+home+'/private/supervisor-state.json');return f.store.get(name);}};
  const text=await new AgentOSStatus(deps({store:broken,db:undefined,generation:()=>null,channels:undefined,agent:undefined,collector:async()=>{throw new Error('collector down');}})).summary();
  expect(text).toMatch(/무중단 업데이트: 불가 \(supervisor 상태 알 수 없음 \(EACCES: permission denied, open <홈>\/private\/supervisor-state\.json\)/);
  expect(text).toContain('세대: 알 수 없음 (데이터베이스 없음)');
  expect(text).toContain('DB 마이그레이션: 알 수 없음 (데이터베이스 없음)');
  expect(text).toContain('수집기(Prometheus): 알 수 없음 (collector down)');
  expect(text).toContain('채널: Discord 없음 · Telegram 없음 · Slack 없음');
  expect(text).toContain('AgentOS (실행 중인 Control): 0.1.2');
  secretFree(text);
 });

 it('history: update detections, the update record, generation switches and Control starts',async()=>{
  const tracker=new AgentOSVersionTracker({version:'0.1.2',store:f.store,readUpdateState:async()=>null,record:async(type,payload)=>{const {appendEvent}=await import('@agent-os/db');await appendEvent(f.db.sql,{type,payload:payload as never});},publish:()=>{},notify:()=>{},isLeader:()=>true,mode:()=>'zero_downtime',generation:()=>'g-0.1.2-aaaa1111',now:()=>now});
  await tracker.started();
  await f.store.set(versionSeenFile,JSON.stringify({version:'0.1.1',lastAt:null,key:null}));
  await tracker.check();
  const text=await new AgentOSStatus(deps()).history();
  expect(text).toMatch(/업데이트 감지 기록[^\n]*\n {2}2030-01-02 21:00 0\.1\.1 → 0\.1\.2 성공 \(무중단\)/);
  expect(text).toContain('마지막 결과: 2030-01-02 20:00 0.1.1 → 0.1.2 성공');
  expect(text).toContain('설치한 릴리스(최근순): 0.1.2 2030-01-02 19:59, 0.1.1 2030-01-01 18:00');
  expect(text).toContain('되돌려진 버전: 0.1.0 1회');
  expect(text).toMatch(/0\.1\.0 \(g-0\.1\.0-cccc3333\) retired · 시작 .* · 종료 2030-01-01 18:00/);
  expect(text).toContain('supervisor 마지막 전환 결과: 전환 성공 · 활성 g-0.1.2-aaaa1111 · drain g-0.1.1-bbbb2222 (남은 실행 1)');
  expect(text).toMatch(/Control 시작 기록[^\n]*\n {2}\S+ \S+ 0\.1\.2 \(세대 g-0\.1\.2-aaaa1111, 무중단 전환\)/);
  secretFree(text);
 });

 it('changes: the CHANGELOG sections since the version before the update, capped',async()=>{
  const status=new AgentOSStatus(deps());
  const text=await status.changes();
  expect(text).toContain('AgentOS 변경 내역 (0.1.1 → 0.1.2, CHANGELOG.md 발췌)');
  expect(text).toContain('## 0.1.2 (2030-01-02)');
  expect(text).toContain('둘째 변경의 다른 줄');
  expect(text).not.toContain('0.1.3');
  expect(text).not.toContain('첫 변경');
  const wide=await status.changes('0.1.0');
  expect(wide).toContain('## 0.1.1');
  expect(wide).not.toContain('셋째');
  expect((await status.changes('0.1.0',140)).length).toBeLessThanOrEqual(200);
  expect(await status.changes('0.1.2')).toContain('CHANGELOG 항목이 없습니다');
  expect(parseChangelog(changelog).map(section=>section.version)).toEqual(['Unreleased','0.1.3','0.1.2','0.1.1']);
 });

 it('scrubs secrets, the home directory, user paths and e-mail addresses',()=>{
  const out=scrub('fail '+fakeToken+' in /Users/someone/Library/x and /home/someone/y, mail someone@example.org',300);
  expect(out).not.toContain(fakeToken);
  expect(out).toContain('/Users/<사용자>/Library/x');
  expect(out).toContain('/home/<사용자>/y');
  expect(out).toContain('<이메일>');
 });

 const runOf=(over:Partial<NativeRunContext>={}):NativeRunContext=>({runId:randomUUID(),sessionId:randomUUID(),role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{},...over} as NativeRunContext);
 it('shows scrubbed command labels to the owner, identifiers only to other status readers',async()=>{
  const {observeLocal}=await import('../../apps/control/src/exec-observation.ts');
  const observation=observeLocal({identity:{sessionId:'s-local',runId:'r-local',jobId:'j-local',mask:value=>value}},'pytest /home/example/private/case.py')!;
  try{for(const role of ['owner','manager','system'] as const){
   const result=await statusTool(new AgentOSStatus(deps()),runOf({runRole:()=>role})).execute('c',{},undefined as never);
   const text=(result.content[0] as {text:string}).text;expect(text).toContain('s-local / j-local');expect(text.includes('pytest')).toBe(role==='owner');expect(text).not.toContain('/home/example/');
  }}finally{observation.close();}
 });
 it('only the owner, a manager or an automation may read it; members and guests are refused and never offered it',async()=>{
  const status=new AgentOSStatus(deps());
  const tool=(run:NativeRunContext)=>statusTool(status,run);
  for(const role of ['guest','member'] as const){
   const run=runOf({runRole:()=>role});
   expect(mayReadStatus(run).ok).toBe(false);
   await expect(tool(run).execute('c1',{action:'summary'},undefined as never)).rejects.toThrow(/소유자·관리자/);
   expect(allowTool(policies[role],role,'agentos_status',{guestChatOnly:false}).allow).toBe(false);
  }
  for(const role of ['owner','manager','system'] as const){
   expect(mayReadStatus(runOf({runRole:()=>role})).ok).toBe(true);
   expect(allowTool(policies[role],role,'agentos_status').allow).toBe(true);
  }
  // Older wiring without runRole: the requester decides, and a non-manager's message steered in refuses.
  expect(mayReadStatus(runOf({authority:()=>({requester:{kind:'discord',userId:'u-1',manager:false} as never,taintedBy:undefined})})).ok).toBe(false);
  expect(mayReadStatus(runOf({authority:()=>({requester:{kind:'owner'},taintedBy:{kind:'discord',userId:'u-2',manager:false} as never})})).ok).toBe(false);
  expect(mayReadStatus(runOf({authority:()=>({requester:{kind:'automation',id:'a-1'},taintedBy:undefined})})).ok).toBe(true);
  expect(mayReadStatus(runOf({authority:()=>({requester:{kind:'automation',id:'a-1',untrusted:true},taintedBy:undefined})})).ok).toBe(false);
  const result=await tool(runOf({runRole:()=>'owner'})).execute('c2',{},undefined as never);
  expect((result.content[0] as {text:string}).text).toContain('AgentOS (실행 중인 Control): 0.1.2');
  const history=await tool(runOf({runRole:()=>'manager'})).execute('c3',{action:'history'},undefined as never);
  expect((history.content[0] as {text:string}).text).toContain('AgentOS 이력');
 });

 it('tracks updates: journal, automation event, a note for working runs, each change once',async()=>{
  const recorded:{type:string;payload:Record<string,unknown>}[]=[],notes:string[]=[],bus:AutomationBusEvent[]=[];
  const off=subscribe(event=>{bus.push(event);});
  let last:{at:string;from:string|null;to:string|null;outcome:string;error:string|null}|null={at:new Date(now-60_000).toISOString(),from:'0.1.1',to:'0.1.2',outcome:'succeeded',error:null};
  let leader=true,version='0.1.2';
  const make=()=>new AgentOSVersionTracker({version,store:f.store,readUpdateState:async()=>({last}),record:async(type,payload)=>{recorded.push({type,payload});},publish:(event,data)=>{void import('../../apps/control/src/automation-events.ts').then(bus=>bus.publish(event,data));},notify:text=>{notes.push(text);},isLeader:()=>leader,mode:()=>'zero_downtime',now:()=>now});
  try{
   // A follower never checks.
   leader=false;expect(await make().check()).toEqual([]);leader=true;
   // First run of the feature: the update that just put this version in place is told once.
   let found=await make().check();
   expect(found.map(item=>[item.from,item.to,item.outcome])).toEqual([['0.1.1','0.1.2','succeeded']]);
   expect(await make().check()).toEqual([]);
   // The next release comes up beside the old one (zero-downtime): the version changed; the CLI's record of it later is the same change.
   version='0.1.3';
   found=await make().check();
   expect(found).toMatchObject([{from:'0.1.2',to:'0.1.3',outcome:'succeeded',mode:'zero_downtime'}]);
   last={at:new Date(now).toISOString(),from:'0.1.2',to:'0.1.3',outcome:'succeeded',error:null};
   expect(await make().check()).toEqual([]);
   // A failed try of 0.1.4 that was rolled back (the running version stays).
   last={at:new Date(now+1000).toISOString(),from:'0.1.3',to:'0.1.4',outcome:'rolled_back',error:'health check failed: /health/ready 503\nmore'};
   found=await make().check();
   expect(found).toMatchObject([{from:'0.1.3',to:'0.1.4',outcome:'rolled_back'}]);
   await new Promise(resolve=>setTimeout(resolve,20));
   expect(recorded.map(item=>item.type)).toEqual([agentosUpdatedEvent,agentosUpdatedEvent,agentosUpdatedEvent]);
   expect(bus.filter(event=>event.event===agentosUpdatedEvent).map(event=>event.data.outcome)).toEqual(['succeeded','succeeded','rolled_back']);
   expect(notes).toEqual([
    updateNote({from:'0.1.1',to:'0.1.2',outcome:'succeeded',mode:'zero_downtime',error:null,at:''}),
    updateNote({from:'0.1.2',to:'0.1.3',outcome:'succeeded',mode:'zero_downtime',error:null,at:''}),
    updateNote({from:'0.1.3',to:'0.1.4',outcome:'rolled_back',mode:null,error:'health check failed: /health/ready 503',at:''}),
   ]);
   expect(notes[1]).toBe('[AgentOS] AgentOS가 0.1.2 → 0.1.3(으)로 업데이트되었습니다 (무중단 전환). 버전·상태·변경 내역은 agentos_status로 확인하세요.');
   expect(notes[2]).toContain('0.1.4 업데이트가 실패해 0.1.3(으)로 되돌려졌습니다 (health check failed: /health/ready 503)');
   // The event can trigger automations.
   expect(AutomationEventName.parse('agentos.updated')).toBe('agentos.updated');
   expect(automationEventCatalog().items.find(item=>item.event==='agentos.updated')?.fields).toEqual(['from','to','outcome','mode','error','at','version']);
  }finally{off();}
 });

 it('a draining generation is told which version took over',async()=>{
  const gen=new ControlGeneration(f.db,{id:'g-0.1.1-dddd4444',version:'0.1.1',root,port:41010,pid:process.pid},'active',f.store);
  await gen.registry.register('active');
  const called:string[]=[];gen.onDrain=id=>{called.push(id);};
  await gen.drain('g-0.1.2-aaaa1111');await gen.drain('g-0.1.2-aaaa1111');
  await new Promise(resolve=>setTimeout(resolve,20));
  expect(called).toEqual(['g-0.1.2-aaaa1111']);
  expect(drainNote('0.1.1','0.1.2')).toBe('[AgentOS] AgentOS 0.1.2이(가) 활성화되었습니다 (무중단 업데이트 0.1.1 → 0.1.2). 지금 이 작업은 이전 버전 0.1.1에서 끝까지 진행되고, 새 메시지부터 새 버전이 처리합니다.');
  await gen.close();
 });

 it('a working main run reads the update note before its next step, and the tool is optional with a one-line guide',async()=>{
  const workspace=join(home,'native-workspace');await mkdir(workspace,{recursive:true});
  let open!:()=>void;const hold=new Promise<void>(resolve=>{open=resolve;});
  let entered!:()=>void;const inside=new Promise<void>(resolve=>{entered=resolve;});
  const model=scriptedModel(request=>{
   if(!toolResults(request).length){entered();return {hold,tools:[{name:'list_dir',args:{path:'.'}}]};}
   return {text:'ok'};
  });
  const agent=new NativeAgentService(f.db,{home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  installAgentOSStatus(agent,new AgentOSStatus(deps()));
  await agent.start();
  try{
   await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
   const session=await agent.createSession({});
   const run=await agent.submit(session.id,{message:'작업해 줘',idempotencyKey:'k-1'});
   await inside;
   const note=updateNote({from:'0.1.1',to:'0.1.2',outcome:'succeeded',mode:'zero_downtime',error:null,at:''});
   expect(agent.liveRunCount()).toBe(1);
   expect(agent.noticeLiveRuns(note)).toBe(1);
   open();
   const done=await agent.completion(run.runId,AbortSignal.timeout(30_000));
   expect(done.state).toBe('succeeded');
   const second=model.requests.at(-1)!;
   expect(JSON.stringify((second.context as {messages:unknown[]}).messages)).toContain('0.1.1 → 0.1.2(으)로 업데이트되었습니다');
   // Not loaded at the start: found with tool_search (not listed anywhere), with the guide line in the main prompt.
   const first=model.requests[0]!;
   const tools=((first.context as {tools?:{name:string;description:string}[]}).tools??[]);
   expect(tools.map(tool=>tool.name)).not.toContain('agentos_status');
   expect(tools.map(tool=>tool.name)).toContain('tool_search');
   expect(tools.find(tool=>tool.name==='tool_search')?.description).not.toContain('agentos_status');
   expect(String((first.context as {systemPrompt?:string}).systemPrompt)).toContain('agentos_status (never exec into private/)');
  }finally{await agent.close();}
 },60000);
});
