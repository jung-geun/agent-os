import {describe,expect,it} from 'vitest';
import {followUpdate,updateChoices,updateCommand,type UpdateCommandDeps} from '../../scripts/agentos-cli/tui-update.ts';
import type {AvailableRelease,KeptRelease,KeptReleases} from '../../apps/control/src/update-service.ts';
import type {Modals} from '../../scripts/agentos-cli/tui-app.ts';
import {updatePlan,type UpdateActivity,type UpdateProgressView,type UpdateStageName} from '@agent-os/contracts/update-progress';

const release=(version:string,over:Partial<AvailableRelease>={}):AvailableRelease=>({version,publishedAt:null,prerelease:false,notes:null,current:false,kept:false,newer:false,rolledBack:0,installable:true,...over});
const keptItem=(version:string,over:Partial<KeptRelease>={}):KeptRelease=>({version,installedAt:null,current:false,previous:false,rolledBack:0,bundle:true,compat:{downgrade:true,ok:true,reason:null,migrations:[],breaking:[]},...over});
const kept=(items:KeptRelease[]):KeptReleases=>({name:'agentos',current:items.find(item=>item.current)?.version??null,previous:items.find(item=>item.previous)?.version??null,rollbackTarget:items.find(item=>item.previous)?.version??null,keep:3,items});

function harness(input:{kept:KeptReleases;list?:AvailableRelease[];choose?:number|null;confirm?:boolean;running?:boolean}){
 const asides:{text:string;tone?:string|undefined}[]=[],started:{kind:string;version:string}[]=[],asked:{title:string;body:string[];word?:string|undefined}[]=[];
 const modal={choose:async()=>input.choose===undefined?0:input.choose,confirm:async(options:{title:string;body:string[];word?:string|undefined})=>{asked.push(options);return input.confirm??true;},
  prompt:async()=>null,message:async()=>{},wait:async()=>true} as Modals;
 const deps:UpdateCommandDeps={home:'/fake-home',modal,aside:(text,tone)=>{asides.push({text,tone});},
  watcher:{applies:true,operation:async()=>input.running?{kind:'apply',version:'9.9.9',startedAt:'t',running:true,finished:false,log:null}:null,
   operate:async(kind,version)=>{started.push({kind,version});return {kind,version,startedAt:'t'};}} as UpdateCommandDeps['watcher'],
  followMs:0,kept:async()=>input.kept,releases:async()=>({items:input.list??[]})};
 return {deps,asides,started,asked};
}

describe('TUI /update',()=>{
 it('offers new releases to install and kept ones to go back to',()=>{
  const choices=updateChoices([release('1.3.0',{newer:true,notes:'- 새 기능'}),release('1.2.0',{current:true}),release('1.1.0',{kept:true}),release('1.0.0'),release('0.9.0',{installable:false})],
   kept([keptItem('1.2.0',{current:true,compat:null}),keptItem('1.1.0',{previous:true}),keptItem('1.0.5')]));
  expect(choices.map(item=>[item.version,item.kind,item.down])).toEqual([['1.3.0','apply',false],['1.1.0','rollback',true],['1.0.0','apply',true],['1.0.5','rollback',true]]);
 });
 it('installs the chosen version after showing its notes',async()=>{
  const h=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null})]),list:[release('1.3.0',{newer:true,notes:'- 새 기능\n- 고침'})]});
  await updateCommand('',h.deps);
  expect(h.asked[0]!.body.join('\n')).toMatch(/변경 내용:[\s\S]*새 기능/);
  expect(h.asked[0]!.word).toBeUndefined();
  expect(h.started).toEqual([{kind:'apply',version:'1.3.0'}]);
 });
 it('/update rollback goes back to the previous kept release, asking for the version as the word',async()=>{
  const h=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null}),keptItem('1.1.0',{previous:true})])});
  await updateCommand('rollback',h.deps);
  expect(h.asked[0]!.word).toBe('1.1.0');
  expect(h.asked[0]!.body.join('\n')).toMatch(/DB 마이그레이션은 되돌리지 않습니다/);
  expect(h.started).toEqual([{kind:'rollback',version:'1.1.0'}]);
 });
 it('refuses a release that cannot read the database, and starts nothing when cancelled or busy',async()=>{
  const blocked=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null}),keptItem('1.1.0',{previous:true,compat:{downgrade:true,ok:false,reason:'0060_drop 는 확장형이 아님',migrations:[],breaking:[]}})])});
  await updateCommand('rollback 1.1.0',blocked.deps);
  expect(blocked.started).toEqual([]);expect(blocked.asides[0]!.text).toMatch(/되돌릴 수 없습니다.*0060_drop/);
  const cancelled=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null})]),list:[release('1.3.0',{newer:true})],confirm:false});
  await updateCommand('',cancelled.deps);expect(cancelled.started).toEqual([]);
  const busy=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null})]),list:[release('1.3.0',{newer:true})],running:true});
  await updateCommand('',busy.deps);expect(busy.started).toEqual([]);expect(busy.asides[0]!.text).toMatch(/진행 중/);
  const unknown=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null})])});
  await updateCommand('rollback 0.1.0',unknown.deps);expect(unknown.started).toEqual([]);expect(unknown.asides[0]!.tone).toBe('error');
 });
 const at='2026-12-24T00:00:00.000Z';
 const view=(change:Partial<UpdateActivity>,stage?:UpdateStageName):UpdateProgressView=>({format:1,now:at,running:null,drain:null,blocked:null,update:{id:'u',kind:'apply',trigger:'screen',from:'1.2.0',to:'1.3.0',mode:'restart',state:'running',detailed:true,
  stages:updatePlan('restart').map(name=>({name,state:name===stage?'active' as const:'pending' as const,startedAt:null,endedAt:null})),download:null,waiting:false,restarted:null,reason:null,startedAt:at,finishedAt:null,...change}});
 it('says what runs instead of starting a second one, an automatic one too',async()=>{
  const h=harness({kept:kept([keptItem('1.2.0',{current:true,compat:null})]),list:[release('1.3.0',{newer:true})]});
  await updateCommand('',{...h.deps,progress:async()=>({...view({},'health'),blocked:'1.3.0 설치가 진행 중입니다(헬스 확인). 끝난 뒤에 고를 수 있습니다.'})});
  expect(h.started).toEqual([]);expect(h.asides[0]!.text).toContain('헬스 확인');
 });
 it('follows the update it started: a line for each stage, then the result with its reason',async()=>{
  const said:string[]=[],answers=[view({},'download'),view({},'download'),view({},'health'),view({state:'rolled_back',reason:'헬스 확인 실패: 503\n자세히'})];
  await followUpdate({home:'/fake-home',aside:text=>{said.push(text);},progress:async()=>answers.length>1?answers.shift()!:answers[0]!},Date.parse(at),1);
  expect(said).toEqual(['업데이트 · 다운로드…','업데이트 · 헬스 확인…','1.3.0 업데이트에 실패해 이전 버전으로 되돌렸습니다: 헬스 확인 실패: 503 (agentos update status)']);
  // An updater that tells no stages: nothing is made up, and the watch ends.
  said.length=0;await followUpdate({home:'/fake-home',aside:text=>{said.push(text);},progress:async()=>view({detailed:false,stages:[]})},Date.parse(at),1,30);
  expect(said).toEqual([]);
 });
});
