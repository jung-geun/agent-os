import {describe,expect,it} from 'vitest';
import {defaultActivitySettings,type ActivitySettings} from '@agent-os/contracts/personal-activity';
import {CliAgentSettings} from '@agent-os/contracts/cli-agents';
import {AgentOSSettings,type AgentOSSettingsDeps} from '../../apps/control/src/agentos-settings.ts';
import {applyActivityPatch} from '../../apps/control/src/activity.ts';
import {everywhereSettingRows,secretNote,type EverywhereDeps} from '../../apps/control/src/settings-everywhere.ts';
import {renderSettings} from '../../scripts/agentos-cli/views.ts';
import {parseCli} from '../../scripts/agentos-cli/args.ts';

/* W11 (docs/settings-everywhere.md §5): the settings that were web-only are catalogue rows with who, confirm rules and audit. */
function make(){
 const files=new Map<string,string>(),audits:string[]=[];
 const state={
  limits:{maxRuns:4,maxSandboxes:4,cpu:2,memoryMiB:4096,maxDepth:3,maxChildren:8},
  disabled:new Set<string>(['browser']),
  host:{mode:'manual',revision:1},
  activity:structuredClone(defaultActivitySettings) as ActivitySettings,
  cli:new Map<string,unknown>(),
 };
 const everywhere:EverywhereDeps={
  limits:{get:async()=>({...state.limits}),update:async next=>{state.limits={...next};}},
  tools:{disabled:()=>state.disabled,update:async names=>{state.disabled=new Set(names);}},
  hostPolicy:{get:async()=>({...state.host}),set:async(mode,revision)=>{state.host={mode,revision:revision+1};}},
  activity:{settings:async()=>state.activity,updateSettings:async patch=>{state.activity=applyActivityPatch(state.activity,patch);}},
  cliAgents:{settings:async id=>CliAgentSettings.parse(state.cli.get(id)??{}),updateSettings:async(id,input)=>{state.cli.set(id,CliAgentSettings.parse(input));}},
  env:()=>({platform:'darwin-arm64',home:'/home',origin:'http://localhost',edition:'macos-native'}),
 };
 const deps={agent:{options:{models:{connections:async()=>({items:[]})}}},store:{get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}},audit:async(type:string)=>{audits.push(type);},everywhere} as unknown as AgentOSSettingsDeps;
 return {settings:new AgentOSSettings(deps),state,audits};
}
const set=(settings:AgentOSSettings,key:string,value:unknown,confirm?:boolean)=>settings.ownerSet({key,value,reason:'test',...confirm?{confirm}:{}},'테스트');

describe('W11 settings rows',()=>{
 it('lists the new rows and no source means no rows',async()=>{
  const {settings}=make();
  const keys=(await settings.entries()).items.map(item=>item.key);
  for(const key of ['limits.maxRuns','limits.memoryMiB','tools.disabled','host.approvalPolicy','activity.enabled','activity.collect.windowTitles','activity.exclude.domains','cliAgents.antigravity.settings','env.platform'])expect(keys,key).toContain(key);
  expect(everywhereSettingRows(undefined)).toEqual([]);
  expect(everywhereSettingRows({}).length).toBe(0);
 });
 it('limits: lowering applies, raising needs confirm, out of range is refused',async()=>{
  const {settings,state,audits}=make();
  await set(settings,'limits.maxRuns',2);
  expect(state.limits.maxRuns).toBe(2);
  await expect(set(settings,'limits.maxRuns',8)).rejects.toMatchObject({code:'confirmation_required'});
  expect(state.limits.maxRuns).toBe(2);
  await set(settings,'limits.maxRuns',8,true);
  expect(state.limits.maxRuns).toBe(8);
  await expect(set(settings,'limits.cpu',99)).rejects.toMatchObject({code:'invalid_input'});
  expect(audits.filter(type=>type==='agentos_settings.set').length).toBeGreaterThanOrEqual(2);
  expect((await settings.history(1))[0]).toMatchObject({key:'limits.maxRuns',old:2,new:8,status:'applied'});
 });
 it('tools: switching off is free, switching a tool back on needs confirm',async()=>{
  const {settings,state}=make();
  await set(settings,'tools.disabled','["browser","web_search"]');
  expect([...state.disabled].sort()).toEqual(['browser','web_search']);
  await expect(set(settings,'tools.disabled','browser')).rejects.toMatchObject({code:'confirmation_required'});
  await set(settings,'tools.disabled','browser',true);
  expect([...state.disabled]).toEqual(['browser']);
  await expect(set(settings,'tools.disabled',5)).rejects.toMatchObject({code:'invalid_input'});
 });
 it('host policy: owner row, widening needs confirm, tightening does not',async()=>{
  const {settings,state}=make();
  await expect(set(settings,'host.approvalPolicy','automatic')).rejects.toMatchObject({code:'confirmation_required'});
  await set(settings,'host.approvalPolicy','automatic',true);
  expect(state.host).toEqual({mode:'automatic',revision:2});
  await set(settings,'host.approvalPolicy','manual');
  expect(state.host.mode).toBe('manual');
  await expect(set(settings,'host.approvalPolicy','sometimes')).rejects.toMatchObject({code:'invalid_input'});
 });
 it('activity: collecting needs confirm, exclusions removed need confirm, retention is validated',async()=>{
  const {settings,state}=make();
  await expect(set(settings,'activity.enabled',true)).rejects.toMatchObject({code:'confirmation_required'});
  await set(settings,'activity.enabled',true,true);
  expect(state.activity.enabled).toBe(true);
  await set(settings,'activity.collect.apps',false);
  await expect(set(settings,'activity.collect.windowTitles',true)).rejects.toMatchObject({code:'confirmation_required'});
  await expect(set(settings,'activity.exclude.domains','paypal.com')).rejects.toMatchObject({code:'confirmation_required'});
  await set(settings,'activity.exclude.domains',[...defaultActivitySettings.exclude.domains,'example.com']);
  expect(state.activity.exclude.domains).toContain('example.com');
  await expect(set(settings,'activity.retentionDays',0)).rejects.toMatchObject({code:'invalid_input'});
  await expect(set(settings,'activity.intervalSec',20,true)).resolves.toMatchObject({changed:false});
 });
 it('CLI agents: a patch merges; changing the program needs confirm; bad values are refused',async()=>{
  const {settings,state}=make();
  await set(settings,'cliAgents.antigravity.settings',{timeoutMs:600000,autoUpdate:true});
  expect(state.cli.get('antigravity')).toMatchObject({timeoutMs:600000,autoUpdate:true,binaryPath:null});
  await expect(set(settings,'cliAgents.antigravity.settings',{binaryPath:'/tmp/x'})).rejects.toMatchObject({code:'confirmation_required'});
  await set(settings,'cliAgents.antigravity.settings',{binaryPath:'/tmp/x'},true);
  expect(state.cli.get('antigravity')).toMatchObject({binaryPath:'/tmp/x',timeoutMs:600000});
  await expect(set(settings,'cliAgents.antigravity.settings',{binaryPath:'relative'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(set(settings,'cliAgents.antigravity.settings',{nope:1})).rejects.toMatchObject({code:'invalid_input'});
 });
 it('env rows are read-only',async()=>{
  const {settings}=make();
  expect(await settings.get('env.platform')).toContain('darwin-arm64');
  await expect(set(settings,'env.platform','x')).rejects.toMatchObject({status:403});
 });
 it('secrets stay out of the rows and say why they are web-only',async()=>{
  const {settings}=make();
  const {items,secrets}=await settings.entries();
  expect(items.some(item=>/token|password|apiKey/i.test(item.key))).toBe(false);
  expect(secrets.find(item=>item.key==='models.credentials')).toBeDefined();
  expect(secretNote('models.credentials')).toContain('agentos model add');
  expect(renderSettings({items:[],secrets},{width:100}).join('\n')).toContain('agentos model add');
  expect(secretNote('discord.token')).toContain('웹 콘솔');
 });
});

describe('agentos settings CLI',()=>{
 it('parses history and --yes',()=>{
  expect(parseCli(['settings','history']).command).toMatchObject({kind:'settings',action:'history'});
  expect(parseCli(['settings','set','limits.maxRuns','8','--yes']).command).toMatchObject({kind:'settings',action:'set',key:'limits.maxRuns',value:'8',confirm:true});
  expect(parseCli(['settings','set','limits.maxRuns','8']).command).toMatchObject({confirm:false});
  expect(()=>parseCli(['settings','history','x'])).toThrow();
 });
});
