import {describe,expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeReload,UpgradeStep} from '@agent-os/contracts/upgrade';
import {UpgradeProposal as ProposalSchema} from '@agent-os/contracts/upgrade';
import {buildProgress,decidePhase,downtimeText,isLiveUpgrade,reloadLabels,stepEstimates} from '../../apps/web/src/upgrade-progress.ts';
import {invalidationKeys} from '../../apps/web/src/notification-center.ts';

const t0=Date.parse('2026-12-13T10:00:00.000Z');
const at=(seconds:number)=>new Date(t0+seconds*1000).toISOString();
const step=(name:UpgradeStep['name'],state:UpgradeStep['state'],seconds:number):UpgradeStep=>({name,state,detail:'',at:at(seconds)});
const web:UpgradeReload={mode:'web',reasons:['웹 화면 1개 — Control을 다시 시작하지 않습니다.'],downtimeSeconds:0};
const proposal=(state:UpgradeProposal['state'],steps:UpgradeStep[],reload?:UpgradeReload):UpgradeProposal=>ProposalSchema.parse({id:crypto.randomUUID(),proposer:'agent',summary:'x',createdAt:at(-60),expiresAt:at(3600),decidedAt:at(0),files:[],totalBytes:0,migrations:[],...reload?{reload}:{},manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps,result:null});

describe('live upgrades in the web app',()=>{
 it('keeps older proposals (without a reload mode) readable and treats them as full restarts',()=>{
  const old=proposal('pending',[]);
  expect(old.reload).toBeUndefined();expect(isLiveUpgrade(old)).toBe(false);
  expect(isLiveUpgrade(proposal('pending',[],web))).toBe(true);
  expect(isLiveUpgrade(proposal('pending',[],{mode:'restart',reasons:[],downtimeSeconds:60}))).toBe(false);
 });
 it('never blocks the desktop for a live upgrade, but shows its progress in the upgrade window',()=>{
  const running=proposal('running',[step('recheck','ok',1),step('backup','ok',2)],web);
  expect(decidePhase({items:[running],unreachable:false,record:null,now:t0+5000}).kind).toBe('idle');
  expect(decidePhase({items:[running],unreachable:false,record:null,now:t0+5000,includeLive:true}).kind).toBe('running');
  const full=proposal('running',[step('recheck','ok',1)]);
  expect(decidePhase({items:[full],unreachable:false,record:null,now:t0+5000}).kind).toBe('running');
 });
 it('shows the live plan: no stop or start, the web build before the swap',()=>{
  const view=buildProgress(proposal('running',[step('recheck','ok',1),step('backup','ok',2)],web),t0+3000);
  expect(view.steps.map(item=>item.name)).toEqual(['recheck','backup','verify','build','apply','health']);
  const worker=buildProgress(proposal('succeeded',[step('recheck','ok',1),step('backup','ok',2),step('verify','ok',10),step('apply','ok',11),step('health','ok',12)],{mode:'worker',reasons:[],downtimeSeconds:0}),t0+20000);
  expect(worker.steps.map(item=>item.name)).toEqual(['recheck','backup','verify','apply','health']);expect(worker.percent).toBe(100);
  expect(buildProgress(proposal('running',[step('revert','running',1)],web),t0+2000).steps.map(item=>item.name)).toEqual(['revert']);
 });
 it('learns step times separately for live and full upgrades',()=>{
  const fullRun=proposal('succeeded',[step('recheck','ok',1),step('backup','ok',41),step('stop','ok',46),step('apply','ok',47),step('verify','ok',51),step('build','ok',52),step('start','ok',58),step('health','ok',60)]);
  const liveRun=proposal('succeeded',[step('recheck','ok',1),step('backup','ok',2),step('verify','ok',14),step('build','ok',40),step('apply','ok',41),step('health','ok',42)],web);
  expect(stepEstimates([fullRun,liveRun]).backup).toBe(40);
  expect(stepEstimates([fullRun,liveRun],'upgrade',true).backup).toBe(1);
  expect(stepEstimates([fullRun,liveRun],'upgrade',true).build).toBe(26);
 });
 it('labels the mode and the expected interruption for the approval screen',()=>{
  expect(reloadLabels).toMatchObject({web:'웹만 즉시 반영',restart:'전체 재시작'});
  expect(downtimeText(web)).toContain('중단 없음');
  expect(downtimeText({mode:'restart',reasons:[],downtimeSeconds:75})).toContain('1분 15초');
  expect(downtimeText(undefined)).toContain('약 1분');
 });
 it('re-reads the upgrade status as soon as a live upgrade event arrives',()=>{
  expect(invalidationKeys({type:'upgrade.live_applied'})).toEqual(['upgrade']);
 });
});
