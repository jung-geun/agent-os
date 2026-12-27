import {chmod,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import type {SecurityFix} from '@agent-os/contracts/security-check';
import {AutomationService} from '../../apps/control/src/automation.ts';
import {SecuritySchedule,autoFixesPerCheck} from '../../apps/control/src/security-schedule.ts';
import {ControlError} from '../../scripts/agentos-cli/client.ts';
import {securityCommand} from '../../scripts/agentos-cli/security.ts';
import {fakeOsv,ghsa,npmLock,securityEnv} from './security-fixtures.ts';

/* The weekly check of the 보안 점검: an ordinary automation, off until switched on, one notice and only for new high or critical findings. */
const cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const work of cleanup.splice(0).reverse())await work();});
const names=['one','two','three','four','five'],id=(name:string)=>'GHSA-aaaa-bbbb-'+name.padEnd(4,'x').slice(0,4);
async function setup(){
 const server=await fakeOsv([...names.map(name=>ghsa(id(name),name,'1.0.5','HIGH')),ghsa(id('low'),'low','1.0.5','LOW')],Object.fromEntries([...names,'low'].map(name=>['npm|'+name+'|1.0.0',[id(name)]])));cleanup.push(server.close);
 const e=await securityEnv({osv:{base:server.base,wait:async()=>{}}});cleanup.push(e.close);
 const files=new Map<string,string>(),live=join(e.base,'it\'s live'),home=join(e.base,'my "home" $HOME');await mkdir(join(live,'node_modules/.bin'),{recursive:true});await mkdir(home);
 const automations=new AutomationService({store:{get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}},liveRoot:live,agent:{} as never,timers:false} as unknown as ConstructorParameters<typeof AutomationService>[0]);
 await automations.start();cleanup.push(()=>automations.close());
 const fixed:[string,unknown,string][]=[],own=()=>automations.list().items.filter(item=>item.name.startsWith('보안 점검'));
 const schedule=new SecuritySchedule(e.service,{start:async(finding,input,by)=>{fixed.push([finding,input,by]);return {} as SecurityFix;}},{automations,home,notifyOwner:async text=>{e.notices.push(text);}});cleanup.push(()=>schedule.close());
 const run=async(target:string)=>{const {scan,settled}=await schedule.run(target);await settled;return e.service.scanById(scan.id);};
 return {...e,live,home,automations,own,schedule,fixed,run};
}
it('is off until switched on, is one automation of the owner, and goes with its folder',async()=>{
 const e=await setup();await e.write('package-lock.json',npmLock({one:'1.0.0'}));
 const target=await e.service.add({path:e.root},'owner');expect(e.schedule.with(target).schedule).toEqual({enabled:false,autoFix:false,automationId:null});expect(e.own()).toEqual([]);
 await expect(e.schedule.run(target.id)).rejects.toMatchObject({code:'conflict'});await e.schedule.set(target.id,{enabled:false},'owner');expect(e.own()).toEqual([]);
 expect((await e.schedule.set(target.id,{enabled:true},'owner')).schedule).toMatchObject({enabled:true,autoFix:false});await e.schedule.set(target.id,{enabled:true},'owner');
 expect(e.own()).toHaveLength(1);expect(e.own()[0]).toMatchObject({enabled:true,createdBy:'owner',trigger:{type:'cron',expr:'0 9 * * 1'},notify:{when:'failure'}});
 // Other settings leave it alone; what the owner does on the automation screen counts.
 await e.service.update(target.id,{osv:false});expect(e.schedule.with(await e.service.view(await e.service.targetRow(target.id))).schedule?.enabled).toBe(true);
 await e.automations.update(e.own()[0]!.id,{enabled:false});await expect(e.schedule.run(target.id)).rejects.toMatchObject({code:'conflict'});
 await e.schedule.set(target.id,{enabled:true},'owner');expect(e.own()).toHaveLength(1);
 // The automation's command reaches the CLI of the version that runs now, whatever the folders are called.
 const tsx=join(e.live,'node_modules/.bin/tsx');await writeFile(tsx,'#!/bin/sh\nprintf "%s\\n" "$@" > "$AGENTOS_LIVE_ROOT/said"\n');await chmod(tsx,0o755);
 await e.automations.runNow(e.own()[0]!.id);await e.automations.idle();expect((await readFile(join(e.live,'said'),'utf8')).trim().split('\n')).toEqual(['scripts/agentos.ts','security','scheduled',target.id,'--home',e.home]);
 await e.automations.remove(e.own()[0]!.id);await e.schedule.set(target.id,{enabled:true},'owner');expect(e.own()).toHaveLength(1);
 await e.schedule.remove(target.id,'owner');expect(e.own()).toEqual([]);expect((await e.service.list()).items).toEqual([]);
});
it('tells once about new high findings, stays quiet about the rest, and fixes only when that is switched on too',async()=>{
 const e=await setup();await e.write('package-lock.json',npmLock({low:'1.0.0'}));
 const target=await e.service.add({path:e.root},'owner');await e.schedule.set(target.id,{enabled:true},'owner');
 expect((await e.run(target.id)).changes?.new).toHaveLength(1);expect(e.notices).toEqual([]);
 await e.write('package-lock.json',npmLock({low:'1.0.0',one:'1.0.0'}));await e.run(target.id);expect(e.notices).toHaveLength(1);expect(e.notices[0]).toMatch(/새로 발견 1건[\s\S]*\[높음\] one/);
 await e.run(target.id);expect(e.notices).toHaveLength(1);expect(e.fixed).toEqual([]);
 await e.schedule.set(target.id,{enabled:true,autoFix:true},'owner');await e.write('package-lock.json',npmLock(Object.fromEntries([...names,'low'].map(name=>[name,'1.0.0']))));
 await e.run(target.id);expect(e.notices).toHaveLength(2);expect(e.notices[1]).toContain(autoFixesPerCheck+'건을 고치기 시작했습니다');expect(e.fixed).toHaveLength(autoFixesPerCheck);for(const [,input,by] of e.fixed)expect([input,by]).toEqual([{publish:true},'automation']);
 // Switching the check off switches the fixes off.
 expect((await e.schedule.set(target.id,{enabled:false,autoFix:true},'owner')).schedule).toMatchObject({enabled:false,autoFix:false});
});
it('the CLI answers the automation with one line, and with 1 when the check failed',async()=>{
 const scan={id:'s',targetId:'t',kind:'scan',state:'running',trigger:'schedule',startedAt:'x',finishedAt:null,commit:null,covered:[],notChecked:[],notCheckedTotal:0,changes:null,error:null},out:string[]=[];
 const cli=(end:object)=>{out.length=0;return securityCommand(['scheduled','t','--home','/x'],{home:'/x',io:{out:(line:string)=>{out.push(line);},err:(line:string)=>{out.push(line);},tty:false} as never,pollMs:1,client:{call:async(method:string,_url:string,schema:{parse(value:unknown):unknown})=>schema.parse(method==='POST'?scan:{...scan,...end})} as never});};
 expect(await cli({state:'partial',notCheckedTotal:2,changes:{new:['a'],reopened:[],fixed:['b','c']}})).toBe(0);expect(out).toEqual(['새로 발견 1 · 다시 나타남 0 · 고쳐짐 2 · 확인하지 못한 것 2개']);
 expect(await cli({state:'failed',error:'폴더가 없습니다'})).toBe(1);expect(out[0]).toContain('폴더가 없습니다');
 await expect(securityCommand(['scheduled','t'],{home:'/x',io:{out:()=>{},err:()=>{},tty:false} as never,client:{call:async()=>{throw new ControlError(409,'conflict','꺼져 있습니다');}} as never})).rejects.toThrow('꺼져');
});
