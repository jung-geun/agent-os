import {afterEach,describe,expect,it} from 'vitest';
import {cronPreview,expandCron,nextCronRun,parseCron} from '@agent-os/contracts/automation';
import {AutomationService} from '../../apps/control/src/automation.ts';

const runs=(expr:string,from:string,zone='UTC',count=3)=>{
 const schedule=parseCron(expr),out:string[]=[];
 let cursor:Date|null=new Date(from);
 while(out.length<count&&cursor){cursor=nextCronRun(schedule,cursor,zone);if(cursor)out.push(cursor.toISOString());}
 return out;
};

describe('cron expressions',()=>{
 it('steps, lists and ranges',()=>{
  expect(runs('*/15 * * * *','2025-01-01T00:07:00Z',  'UTC',4)).toEqual(['2025-01-01T00:15:00.000Z','2025-01-01T00:30:00.000Z','2025-01-01T00:45:00.000Z','2025-01-01T01:00:00.000Z']);
  expect(runs('0 8-10/2 * * *','2025-01-01T00:00:00Z')).toEqual(['2025-01-01T08:00:00.000Z','2025-01-01T10:00:00.000Z','2025-01-02T08:00:00.000Z']);
  expect(runs('5,35 12 * * *','2025-01-01T12:05:00Z')).toEqual(['2025-01-01T12:35:00.000Z','2025-01-02T12:05:00.000Z','2025-01-02T12:35:00.000Z']);
  expect(runs('10-12 0 * * *','2025-01-01T00:00:00Z')).toEqual(['2025-01-01T00:10:00.000Z','2025-01-01T00:11:00.000Z','2025-01-01T00:12:00.000Z']);
 });
 it('month and weekday names (7 is Sunday too)',()=>{
  expect(runs('0 0 1 JAN,JUL *','2025-01-01T00:00:00Z',  'UTC',2)).toEqual(['2025-07-01T00:00:00.000Z','2026-01-01T00:00:00.000Z']);
  expect(runs('30 6 * * MON-FRI','2025-01-03T07:00:00Z')).toEqual(['2025-01-06T06:30:00.000Z','2025-01-07T06:30:00.000Z','2025-01-08T06:30:00.000Z']);
  expect(runs('0 0 * * 7','2025-01-01T00:00:00Z',  'UTC',2)).toEqual(['2025-01-05T00:00:00.000Z','2025-01-12T00:00:00.000Z']);
  expect(runs('0 0 * * SUN','2025-01-01T00:00:00Z',  'UTC',1)).toEqual(runs('0 0 * * 0','2025-01-01T00:00:00Z',  'UTC',1));
 });
 it('day-of-month and day-of-week are ORed when both are restricted',()=>{
  expect(runs('0 0 13 * FRI','2025-01-01T00:00:00Z',  'UTC',3)).toEqual(['2025-01-03T00:00:00.000Z','2025-01-10T00:00:00.000Z','2025-01-13T00:00:00.000Z']);
  // With one of them unrestricted (*), only the other counts.
  expect(runs('0 0 13 * *','2025-01-01T00:00:00Z',  'UTC',2)).toEqual(['2025-01-13T00:00:00.000Z','2025-02-13T00:00:00.000Z']);
 });
 it('month ends and leap days',()=>{
  expect(runs('0 0 31 * *','2025-01-31T00:00:00Z',  'UTC',3)).toEqual(['2025-03-31T00:00:00.000Z','2025-05-31T00:00:00.000Z','2025-07-31T00:00:00.000Z']);
  expect(runs('0 0 29 2 *','2025-01-01T00:00:00Z',  'UTC',2)).toEqual(['2028-02-29T00:00:00.000Z','2032-02-29T00:00:00.000Z']);
  expect(runs('0 0 31 2 *','2025-01-01T00:00:00Z')).toEqual([]); // never
 });
 it('uses the time zone: Asia/Seoul is UTC+9 without daylight saving',()=>{
  expect(runs('0 9 * * *','2024-12-31T12:00:00Z','Asia/Seoul',2)).toEqual(['2025-01-01T00:00:00.000Z','2025-01-02T00:00:00.000Z']);
  expect(runs('0 9 * * *','2024-12-31T12:00:00Z','UTC',1)).toEqual(['2025-01-01T09:00:00.000Z']);
  // 09:00 KST on a Friday, then the Monday after.
  expect(runs('0 9 * * MON-FRI','2025-01-03T00:00:00Z','Asia/Seoul',2)).toEqual(['2025-01-06T00:00:00.000Z','2025-01-07T00:00:00.000Z']);
  // Midnight in Seoul is 15:00 UTC the day before.
  expect(runs('0 0 1 * *','2025-01-15T00:00:00Z','Asia/Seoul',1)).toEqual(['2025-01-31T15:00:00.000Z']);
 });
 it('presets expand',()=>{
  expect(expandCron('@daily')).toBe('0 0 * * *');
  expect(expandCron('@hourly')).toBe('0 * * * *');
  expect(expandCron('every 15 minutes')).toBe('*/15 * * * *');
  expect(expandCron('@every 2h')).toBe('0 */2 * * *');
  expect(runs('@weekly','2025-01-01T00:00:00Z',  'UTC',1)).toEqual(['2025-01-05T00:00:00.000Z']);
 });
 it('rejects invalid expressions and zones with a reason',()=>{
  for(const bad of ['60 * * * *','* * * *','*/0 * * * *','foo * * * *','* 24 * * *','* * 0 * *','* * * 13 *','5-1 * * * *','@every 7m','@sometimes','1,,2 * * * *','* * * * 8'])expect(()=>parseCron(bad),bad).toThrow();
  expect(cronPreview('60 * * * *','UTC').valid).toBe(false);
  expect(cronPreview('* * * * *','Mars/Base').valid).toBe(false);
  expect(cronPreview('0 0 31 2 *','UTC').valid).toBe(false);
  const good=cronPreview('0 9 * * *','Asia/Seoul',3,new Date('2025-01-01T00:00:00Z'));
  expect(good).toMatchObject({valid:true,error:null,timezone:'Asia/Seoul'});expect(good.next).toHaveLength(3);
 });
});

describe('cron scheduler',()=>{
 let services:AutomationService[]=[];
 afterEach(async()=>{for(const service of services)await service.close();services=[];});
 const memoryStore=()=>{const map=new Map<string,string>();return {map,get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
 async function boot(store:ReturnType<typeof memoryStore>,clock:{now:number}){
  const service=new AutomationService({store,liveRoot:'/tmp',timers:false,now:()=>new Date(clock.now),timezone:'UTC'});
  services.push(service);await service.start();
  for(const item of service.list().items.filter(entry=>entry.builtin))await service.remove(item.id);
  return service;
 }
 const notice=(missed:'skip'|'run_once')=>({name:'c-'+missed,trigger:{type:'cron',expr:'*/10 * * * *',timezone:'UTC',missed},action:{type:'notify',message:'tick'}});

 it('runs a job at its minute, once, and shows its next run',async()=>{
  const clock={now:Date.parse('2025-01-01T00:00:30Z')};
  const service=await boot(memoryStore(),clock);
  const item=await service.create(notice('skip'));
  expect(item.nextRun).toBe('2025-01-01T00:10:00.000Z');
  clock.now=Date.parse('2025-01-01T00:10:05Z');await service.tick();await service.tick();await service.idle();
  const history=service.historyOf(item.id).items;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({reason:'cron',status:'ok',scheduledFor:'2025-01-01T00:10:00.000Z'});
  expect(service.get(item.id).nextRun).toBe('2025-01-01T00:20:00.000Z');
 });
 it('skips a run that is long overdue (sleep) unless missed is run_once',async()=>{
  const clock={now:Date.parse('2025-01-01T00:00:30Z')};
  const service=await boot(memoryStore(),clock);
  const skip=await service.create(notice('skip')),once=await service.create(notice('run_once'));
  clock.now=Date.parse('2025-01-01T01:00:00Z')+30_000; // the Mac slept an hour
  await service.tick();await service.idle();
  expect(service.historyOf(skip.id).items).toHaveLength(0);
  expect(service.historyOf(once.id).items.map(entry=>entry.reason)).toEqual(['missed']);
  expect(service.get(skip.id).nextRun).toBe('2025-01-01T01:10:00.000Z');
 });
 it('survives a restart: jobs missed while Control was down follow the policy, others keep their schedule',async()=>{
  const store=memoryStore(),clock={now:Date.parse('2025-01-01T00:05:00Z')};
  const first=await boot(store,clock);
  const skip=await first.create(notice('skip')),once=await first.create(notice('run_once'));
  await first.tick(); // records the minute it last looked
  await first.close();
  clock.now=Date.parse('2025-01-01T03:02:00Z'); // back after three hours
  const second=await boot(store,clock);
  await second.idle();
  expect(second.historyOf(skip.id).items).toHaveLength(0);
  expect(second.historyOf(once.id).items).toHaveLength(1);
  expect(second.historyOf(once.id).items[0]).toMatchObject({reason:'missed',scheduledFor:'2025-01-01T00:10:00.000Z'});
  expect(second.get(skip.id).nextRun).toBe('2025-01-01T03:10:00.000Z');
  // Another restart straight away does not repeat the catch-up.
  await second.close();
  const third=await boot(store,clock);await third.idle();
  expect(third.historyOf(once.id).items).toHaveLength(1);
 });
 it('does not schedule a disabled job and rejects bad cron settings on save',async()=>{
  const clock={now:Date.parse('2025-01-01T00:00:30Z')};
  const service=await boot(memoryStore(),clock);
  const item=await service.create({...notice('skip'),enabled:false});
  expect(item.nextRun).toBeNull();
  await expect(service.create({...notice('skip'),trigger:{type:'cron',expr:'61 * * * *',timezone:'UTC',missed:'skip'}})).rejects.toMatchObject({status:422});
  await expect(service.create({...notice('skip'),trigger:{type:'cron',expr:'* * * * *',timezone:'Nowhere/City',missed:'skip'}})).rejects.toMatchObject({status:422});
 });
});
