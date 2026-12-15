import {randomUUID,createHash} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {searchSessions} from '../../apps/control/src/native-session-search.ts';
import {sessionSearchTool} from '../../apps/control/src/native-web-tools.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

describe('session_search over the native tables',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f.close();},60000);
 const session=async(title:string,parent:string|null=null)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${parent})`;return id;};
 const run=async(sessionId:string,prompt:string,finalText:string|null,role='main',at='2026-01-02T03:04:05.000Z')=>{
  const id=randomUUID(),parent=role==='main'?null:(await f.db.sql`SELECT id FROM native_runs WHERE role='main' LIMIT 1`)[0]!.id;
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,final_text,created_at) VALUES(${id},${sessionId},${parent},${role},${prompt},${createHash('sha256').update(prompt).digest('hex')},'succeeded',${finalText},${at})`;
 };

 it('finds sessions by keyword in titles, requests and answers, ranked, excluding sub-agent internals by default',async()=>{
  const a=await session('Kubernetes 배포'),b=await session('점심 메뉴'),c=await session('Docker 정리');
  await run(a,'kubernetes 클러스터에 배포하는 방법 알려줘','helm chart를 만들고 kubectl apply 로 배포합니다.',undefined,'2026-02-01T00:00:00.000Z');
  await run(b,'점심 뭐 먹을까','김치찌개 어때요?');
  await run(c,'docker 이미지 정리','docker system prune 을 쓰세요. kubernetes 와는 무관합니다.',undefined,'2026-03-01T00:00:00.000Z');
  const sub=await session('조사 하위',a);await run(sub,'kubernetes 내부 조사 secret-internal','결과: secret-internal','task');
  const hits=await searchSessions(f.db,'kubernetes 배포');
  expect(hits.map(hit=>hit.sessionId)).toEqual([a,c]);
  expect(hits[0]).toMatchObject({title:'Kubernetes 배포',date:'2026-02-01',subAgent:false});
  expect(hits[0]!.excerpts.join('\n')).toContain('kubernetes');
  expect(hits.some(hit=>hit.sessionId===sub)).toBe(false);
  expect((await searchSessions(f.db,'secret-internal',{})).length).toBe(0);
  expect((await searchSessions(f.db,'secret-internal',{includeSubAgents:true})).map(hit=>hit.sessionId)).toEqual([sub]);
  expect(await searchSessions(f.db,'없는단어xyz')).toEqual([]);
  expect((await searchSessions(f.db,'kubernetes',{excludeSessionId:a})).map(hit=>hit.sessionId)).toEqual([c]);
 });
 it('the tool formats hits and says so when nothing matches',async()=>{
  const a=await session('날씨 질문');await run(a,'서울 날씨 알려줘','서울은 맑습니다.');
  const tool=sessionSearchTool({db:f.db,sessionId:randomUUID()});
  const found=await tool.execute('1',{query:'날씨'} as never);
  expect((found.content[0] as {text:string}).text).toContain('날씨 질문');expect((found.content[0] as {text:string}).text).toContain(a);
  expect((await tool.execute('2',{query:'zzzz'} as never)).content[0]).toMatchObject({text:expect.stringContaining('맞는 내용이 없습니다')});
 });
});
