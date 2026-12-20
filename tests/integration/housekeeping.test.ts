import {describe,it,expect,vi} from 'vitest';
import {housekeepingDefaults as defaults} from '@agent-os/contracts/housekeeping';
import {classify,DAY,type Facts} from '../../apps/control/src/housekeeping-rules.ts';
import {Housekeeping,type Entry} from '../../apps/control/src/housekeeping.ts';
import {housekeepingTool} from '../../apps/control/src/housekeeping-routes.ts';
import {collectUsage} from '../../apps/control/src/housekeeping-usage.ts';
const now=Date.parse('2026-04-30T00:00:00Z'),ago=(n:number)=>new Date(now-n*DAY).toISOString();
const row=(patch:Partial<Facts>={}):Facts=>({key:'a',kind:'cron',name:'weekly',created:ago(35),lastUsed:null,revision:'a1',actions:['keep','disable','delete','update'],...patch});
const store=()=>{const map=new Map<string,string>();return {map,get:async(k:string)=>map.get(k),set:async(k:string,v:string)=>{map.set(k,v);}};};
describe('순수 판정',()=>{
 it.each([['stale',{}],['failing',{failures:5,lastSuccess:ago(32),lastUsed:ago(1)}],['outdated',{outdated:'v2'}],['dangling',{dangling:'원본 없음'}]] as const)('%s', (reason,patch)=>expect(classify([row(patch)],defaults,now)[0]?.reason).toBe(reason));
 it('중복 원본을 남긴다',()=>{const a=row({key:'a',lastUsed:ago(1),signature:'same'}),b={...a,name:'other',key:'b'};expect(classify([b,a],defaults,now)).toMatchObject([{key:'b',reason:'duplicate'}]);});
 it('최근 성공·사용, 새 항목, 보호/내장, 잘못된 날짜 제외',()=>{for(const facts of [{created:ago(29),dangling:'x'},{builtin:true},{key:'protected'},{lastUsed:ago(1),lastSuccess:ago(7),failures:5},{created:'unknown'}])expect(classify([row(facts)],{...defaults,protected:['protected']},now)).toEqual([]);});
});
function fixture(){let clock=now;const files=store(),notify=vi.fn(async()=>{}),restore=vi.fn(async()=>{}),change=vi.fn(async()=>{});const entries:Entry[]=[{...row(),snapshot:{body:'fake-private-definition'},change}];const svc=new Housekeeping({now:()=>clock,store:files,entries:async()=>entries,notify,restore});return {svc,entries,change,restore,notify,files,advance:(n:number)=>{clock+=n*DAY;}};}
describe('정리 서비스',()=>{
 it('병렬 점검·재시작에도 같은 제안은 한 번만 알림',async()=>{const f=fixture();await Promise.all([f.svc.run('scheduled'),f.svc.run('scheduled'),f.svc.run('owner')]);expect(f.notify).toHaveBeenCalledTimes(1);expect(f.change).not.toHaveBeenCalled();expect((await f.svc.list()).next).toBe(now+7*DAY);});
 it('삭제는 확인 필수, 2건 정의 보관·복원',async()=>{const f=fixture();f.entries.push({...f.entries[0]!,key:'b',name:'other'});const {items}=await f.svc.run('owner');await expect(f.svc.apply(items,'delete')).rejects.toThrow();expect(f.change).not.toHaveBeenCalled();const v=await f.svc.apply(items,'delete',true);expect(v.archive).toHaveLength(2);expect(JSON.stringify(v)).not.toContain('fake-private-definition');await f.svc.restore(v.archive[0]!.id);expect(f.restore).toHaveBeenCalledWith(expect.objectContaining({definition:{body:'fake-private-definition'}}));expect((await f.svc.list()).archive).toHaveLength(1);});
 it('보관 만료는 차단하고 실제 정의도 지운다',async()=>{const f=fixture(),{items}=await f.svc.run('owner'),v=await f.svc.apply(items,'disable');f.advance(30);await expect(f.svc.restore(v.archive[0]!.id)).rejects.toThrow();expect(f.files.map.get('housekeeping.json')).not.toContain('fake-private-definition');});
 it('선택 뒤 사용/정의/보호 변경 감지',async()=>{const f=fixture(),{items}=await f.svc.run('owner');f.entries[0]!.lastUsed=ago(0);await expect(f.svc.apply(items,'disable')).rejects.toThrow();f.entries[0]!.lastUsed=null;await f.svc.settings({protected:['a']});await expect(f.svc.apply(items,'delete',true)).rejects.toThrow();expect(f.change).not.toHaveBeenCalled();});
 it('켜야 자동 끄기, 에이전트 점검은 자동 조치하지 않음',async()=>{const f=fixture();await f.svc.settings({autoDisable:true});await f.svc.run('agent');expect(f.change).not.toHaveBeenCalled();await f.svc.run('scheduled');expect(f.change).toHaveBeenCalledExactlyOnceWith('disable');expect((await f.svc.list()).archive).toHaveLength(1);});
 it('끄면 예약 점검하지 않고 유지는 같은 제안 억제',async()=>{const f=fixture();await f.svc.settings({interval:0});expect((await f.svc.run('scheduled')).items).toEqual([]);const {items}=await f.svc.run('owner');await f.svc.apply(items,'keep');expect((await f.svc.run('owner')).items).toEqual([]);});
 it('에이전트 도구는 apply 거부',async()=>{const f=fixture();await expect(housekeepingTool(f.svc).execute('fake',{action:'apply'})).rejects.toThrow();expect(f.change).not.toHaveBeenCalled();});
});
it('기존 호출·로드·MCP 실패/성공·개발 컴퓨터 사용을 커서 이후만 집계',async()=>{const files=store(),keys=new Set(['mcp:1','mtool:1:t','tool:browser','host:fake']),aliases=new Map<string,[string,string]>([['mcp__fake__t',['mcp:1','mtool:1:t']]]);const sql=vi.fn().mockResolvedValueOnce([{n:4}]).mockResolvedValueOnce([{type:'tool.result',dev_host:'fake',created_at:ago(3)},{type:'tool.result',name:'tool_search',loaded:['browser'],created_at:ago(2)},{type:'tool.result',name:'mcp__fake__t',failed:'false',created_at:ago(2)},{type:'tool.result',name:'mcp__fake__t',failed:'true',created_at:ago(1)}]).mockResolvedValueOnce([{n:4}]);await collectUsage({sql} as never,files,keys,aliases,ago(0));const s=await collectUsage({sql} as never,files,keys,aliases,ago(0));expect(s.usage['mcp:1']).toMatchObject({calls:2,failures:1,success:ago(2),last:ago(1)});expect(s.usage['tool:browser']?.loads).toBe(1);expect(s.usage['host:fake']?.last).toBe(ago(3));expect(sql).toHaveBeenCalledTimes(3);});

it('MCP 부모·자식 보호: 새 도구는 서버 재시험만 허용하고, 보호한 도구는 서버 끄기도 막는다',()=>{
 const parent=row({kind:'mcp',key:'mcp:1',outdated:'도구 변경'}),child=row({kind:'tool',key:'mtool:1:new',group:parent.key,created:ago(1)});
 expect(classify([parent,child],defaults,now)).toMatchObject([{key:parent.key,actions:['keep','update']}]);
 for(const key of [parent.key,child.key])expect(classify([parent,child],{...defaults,protected:[key]},now)).toEqual([]);
});
it('실행 훅은 합성 표시명이 같아도 명령이 다르면 중복으로 세지 않는다',()=>{
 const a=row({kind:'hook',syntheticName:true,lastUsed:ago(1),signature:'one'});
 expect(classify([a,{...a,key:'other',signature:'two'}],defaults,now)).toEqual([]);
});
it('재시작 후 기존 알림을 재사용하고 유지한 부분집합을 다시 알리지 않는다',async()=>{
 const f=fixture();f.entries.push({...f.entries[0]!,key:'other',name:'second'});
 const view=await f.svc.run('owner'),first=await f.svc.notice();expect(first?.title).toBe('정리 제안 2건');
 expect(JSON.stringify(first)).not.toContain('fake-private-definition');await f.svc.apply([view.items[0]!],'keep');
 const restarted=new Housekeeping({store:f.files,now:()=>now,entries:async()=>f.entries,restore:f.restore,notify:f.notify});
 await restarted.run('agent');expect(await restarted.notice()).toEqual(first);expect(f.notify).toHaveBeenCalledTimes(1);
});
it('부모와 도구를 함께 끄면 보관은 한 번, 복원 유예 동안 둘 다 정리하지 않는다',async()=>{
 const f=fixture(),parent=f.entries[0]!;parent.kind='mcp';f.entries.push({...parent,key:'child',name:'tool',kind:'tool',group:parent.key});
 const v=await f.svc.apply((await f.svc.run('owner')).items,'disable');expect(v.archive).toHaveLength(1);expect(v.items).toEqual([]);
 await f.svc.restore(v.archive[0]!.id);expect((await f.svc.run('owner')).items).toEqual([]);
});
it('SSH 별칭은 설정 파일만 읽고 불완전한 Include로 대상 없음을 단정하지 않는다',async()=>{
 const {configuredHostAliases}=await import('../../apps/control/src/ssh-hosts.ts');
 const fake=(text:string)=>({read:async(p:string)=>p.endsWith('/config')?text:undefined,list:async()=>[]});
 expect(await configuredHostAliases('/fake',fake('Host fake-worker'))).toEqual(new Set(['fake-worker']));
 expect(await configuredHostAliases('/fake',fake('Include absent'))).toBeNull();
});
