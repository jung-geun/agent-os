import {describe,expect,it} from 'vitest';
import {updateChoices,updateCommand,type UpdateCommandDeps} from '../../scripts/agentos-cli/tui-update.ts';
import type {AvailableRelease,KeptRelease,KeptReleases} from '../../apps/control/src/update-service.ts';
import type {Modals} from '../../scripts/agentos-cli/tui-app.ts';

const release=(version:string,over:Partial<AvailableRelease>={}):AvailableRelease=>({version,publishedAt:null,prerelease:false,notes:null,current:false,kept:false,newer:false,rolledBack:0,installable:true,...over});
const keptItem=(version:string,over:Partial<KeptRelease>={}):KeptRelease=>({version,installedAt:null,current:false,previous:false,rolledBack:0,bundle:true,compat:{downgrade:true,ok:true,reason:null,migrations:[],breaking:[]},...over});
const kept=(items:KeptRelease[]):KeptReleases=>({name:'agentos',current:items.find(item=>item.current)?.version??null,previous:items.find(item=>item.previous)?.version??null,rollbackTarget:items.find(item=>item.previous)?.version??null,keep:3,items});

function harness(input:{kept:KeptReleases;list?:AvailableRelease[];choose?:number|null;confirm?:boolean;running?:boolean}){
 const asides:{text:string;tone?:string|undefined}[]=[],started:{kind:string;version:string}[]=[],asked:{title:string;body:string[];word?:string|undefined}[]=[];
 const modal={choose:async()=>input.choose===undefined?0:input.choose,confirm:async(options:{title:string;body:string[];word?:string|undefined})=>{asked.push(options);return input.confirm??true;},
  prompt:async()=>null,message:async()=>{}} as Modals;
 const deps:UpdateCommandDeps={home:'/fake-home',modal,aside:(text,tone)=>{asides.push({text,tone});},
  watcher:{applies:true,operation:async()=>input.running?{kind:'apply',version:'9.9.9',startedAt:'t',running:true,finished:false,log:null}:null,
   operate:async(kind,version)=>{started.push({kind,version});return {kind,version,startedAt:'t'};}} as UpdateCommandDeps['watcher'],
  kept:async()=>input.kept,releases:async()=>({items:input.list??[]})};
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
});
