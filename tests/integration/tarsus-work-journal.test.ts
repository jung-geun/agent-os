import {describe,expect,it,vi} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import {makeWorkJournal,reviewWorkJournal} from '../../apps/control/src/work-journal.ts';
import {WorkJournalUpkeep} from '../../apps/control/src/work-journal-housekeeping.ts';
import {AgentVaultService,type VaultBackend} from '../../apps/control/src/agent-vault-service.ts';

const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const delegate:Principal={...owner,delegated:true};
const input={id:'12345678-1234-4321-abcd-001122334455',prompt:'배포 문서 확인',steers:[],systemOnly:false,state:'succeeded',finalText:'백업을 확인했습니다.',question:null,errorCode:null};
const row=(id:number,slug:string,content:string)=>({id,slug,content:'Kind: work\n\n'+content,scope:'project',project:'agentos-agent',kind:'log',title:'기록 '+id,status:'active',sourcePath:null});
const ignored=row(1,'log::2026-12-28:work:run-deadbeef','요청: [AgentOS] 알림입니다.\n명령 출력\n\n결과: NO_REPLY\n\n(대화 xyz, 실행 abc, 토큰 25)');
const owned=row(2,'owner-abcd','요청: [AgentOS] 기록\n\n결과: NO_REPLY');
const pendingEntry=makeWorkJournal({...input,question:'배포를 진행할까요?'})!;
const pending=row(3,pendingEntry.slug,pendingEntry.content);
const doneEntry=makeWorkJournal(input)!;
const done=row(4,doneEntry.slug,doneEntry.content);
const droppedEntry=makeWorkJournal({...input,state:'cancelled',finalText:null})!;
const dropped=row(5,droppedEntry.slug,droppedEntry.content);

describe('tarsus-work-journal',()=>{
 it('writes three individually bounded fields, omitting boilerplate and pasted output',()=>{
  const entry=makeWorkJournal({...input,prompt:'요청 목표: '+('긴 요청 '.repeat(100))+'\n\n[AgentOS] 자동 안내',
   finalText:'\u27eatool-result source=exec\u27eb\nPASTED OUTPUT\n\u27ea/tool-result\u27eb\n```log\nMORE OUTPUT\n```\n[AgentOS] wake\n정리 완료 '+('상세 '.repeat(100))+' \u27e6tool-result source=exec id=call#id\u27e7\nPASTED SQUARE OUTPUT\n\u27e6/tool-result#id\u27e7\n**다음 단계:** 검토'});
  expect(entry!.content.split('\n')).toHaveLength(3);
  expect(entry!.content.length).toBeLessThan(500);
  expect(entry!.content).toMatch(/^요청: 요청 목표: .*\n결과: 정리 완료 .*\n남은 일: 검토$/);
  expect(entry!.content).not.toMatch(/AgentOS|PASTED|MORE OUTPUT/);
 });
 it('uses the trigger provenance to skip a quiet wake but not a person or a wake with something new',()=>{
  const wake={...input,prompt:'[AgentOS] 알림\n예전 결과',systemOnly:true,finalText:''};
  expect(makeWorkJournal(wake)).toBeNull();
  expect(makeWorkJournal({...wake,finalText:'Nothing new.'})).toBeNull();
  expect(makeWorkJournal({...wake,finalText:'새 소식 없습니다.'})).toBeNull();
  expect(makeWorkJournal({...wake,finalText:'다음 단계: 담당자 검토'})?.content).toContain('남은 일: 담당자 검토');
  expect(makeWorkJournal({...wake,finalText:'## 다음 단계\n- 담당자 검토'})?.content).toBe('요청: —\n결과: 답변 없음\n남은 일: 담당자 검토');
  expect(makeWorkJournal({...wake,finalText:'새 결과를 확인했습니다.'})?.content).toBe('요청: —\n결과: 새 결과를 확인했습니다.\n남은 일: 없음');
  expect(makeWorkJournal({...wake,systemOnly:false,steers:['사람이 보낸 요청']})?.content).toContain('요청: 사람이 보낸 요청');
  expect(makeWorkJournal({...input,finalText:null})).not.toBeNull();
 });
 it('classifies native logs only and retains explicit cancellation and open items',()=>{
  expect([pending,done,ignored,dropped].map(entry=>reviewWorkJournal(entry)?.state)).toEqual(['pending','done','ignored','dropped']);
  const withTasks=makeWorkJournal({...input,openTasks:['승인 확인','백업 검토']})!;
  expect(withTasks.content).toContain('남은 일: 승인 확인 외 1건');
  expect(reviewWorkJournal(row(6,withTasks.slug,withTasks.content))?.state).toBe('pending');
  expect(reviewWorkJournal(owned)).toBeNull();
  expect(reviewWorkJournal({...ignored,sourcePath:'imported.md'})).toBeNull();
  expect(reviewWorkJournal(ignored)).toMatchObject({archived:true,content:'요청: —\n결과: 답변 없음\n남은 일: 없음'});
  expect(reviewWorkJournal({...ignored,content:'요청: [AgentOS] 알림입니다.\n\n결과: \n\n(대화 xyz, 실행 abc, 토큰 25)'})?.archived).toBe(true);
  expect(reviewWorkJournal({...ignored,content:'요청: [AgentOS] 알림\n\n중간에 받은 지시:\n- 배포 확인\n\n결과: NO_REPLY'})?.archived).toBe(false);
 });
 it('reports once daily, is owner-only, and never writes over source content',async()=>{
  let day=28,value:string|undefined;
  const store={get:async()=>value,set:vi.fn(async(_file:string,text:string)=>{value=text;})};
  const tool=vi.fn(async(_name:string,_args:Record<string,unknown>)=>({records:[ignored,owned,pending,done,dropped],hasMore:false}));
  const service=new WorkJournalUpkeep({vault:{tool},store,now:()=>new Date(Date.UTC(2026,11,day))});
  await Promise.all([service.tick(),service.tick()]);await service.tick();
  expect(tool.mock.calls).toEqual([['history',{scope:'project',project:'agentos-agent',kind:'log',limit:25,offset:0}]]);
  expect(store.set).toHaveBeenCalledTimes(1);
  expect(await service.status(owner)).toMatchObject({counts:{pending:1,done:1,ignored:1,dropped:1},scanned:5,archived:1});
  expect(value).not.toContain('NO_REPLY');
  await expect(service.status(delegate)).rejects.toMatchObject({status:403});
  day++;await new WorkJournalUpkeep({vault:{tool},store,now:()=>new Date(Date.UTC(2026,11,day))}).tick();
  expect(tool).toHaveBeenCalledTimes(2);
 });
 it('hides noise by default without changing the original or skipping owner entries across pages',async()=>{
  const records=[ignored,owned,pending,done,dropped];
  const tool=vi.fn(async(_name:string,{offset,limit}:Record<string,unknown>)=>({records:records.slice(Number(offset),Number(offset)+Number(limit)),hasMore:false}));
  const service=new AgentVaultService({tool} as unknown as VaultBackend);
  const first=await service.journal(owner,{limit:1});
  expect(first).toMatchObject({items:[{ref:'memory:2'}],hasMore:true,nextOffset:2});
  expect(await service.journal(owner,{offset:first.nextOffset,limit:2})).toMatchObject({items:[{ref:'memory:3',workState:'pending'},{ref:'memory:4',workState:'done'}],nextOffset:4});
  expect(await service.journal(owner,{view:'archived'})).toMatchObject({items:[{ref:'memory:1',workState:'ignored',status:'archived'}]});
  expect(ignored.content).toContain('명령 출력');
  expect(tool.mock.calls.every(([name])=>name==='history')).toBe(true);
 });
});
