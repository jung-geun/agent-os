import {Agent} from '@earendil-works/pi-agent-core';
import {describe,expect,it} from 'vitest';
import {BackgroundJobs,retractSteered,type BackgroundJob} from '../../apps/control/src/native-async.ts';

/* A job that ends just before `jobs wait` begins: its notice is queued already and must not reach the model after the result did. */

const message=(text:string)=>({role:'user' as const,content:[{type:'text' as const,text}],timestamp:1});
const tool={name:'memory_search',label:'m',description:'m',parameters:{},execute:async()=>({content:[{type:'text',text:'the result'}],details:{}})} as never;

function setup(){
 const agent=new Agent({steeringMode:'all',streamFn:()=>{throw new Error('no model here');}} as never),notices=new Map<string,ReturnType<typeof message>>();
 const jobs=new BackgroundJobs({signal:new AbortController().signal,changed:()=>undefined,
  deliver:(job:BackgroundJob,text)=>{const notice=message(text);notices.set(job.id,notice);agent.steer(notice);return true;},
  retract:job=>{const notice=notices.get(job.id);if(notice)retractSteered(agent as never,notice);}});
 const queued=()=>agent.peekQueuedMessages().map(item=>((item as ReturnType<typeof message>).content[0]!).text);
 return {agent,jobs,queued};
}

describe('the completion notice of a background job',()=>{
 it('is taken back when jobs wait returns the result first; other messages stay in order',async()=>{
  const {agent,jobs,queued}=setup();
  agent.steer(message('owner 1'));
  const job=jobs.start(tool,'t1',{query:'a'}),other=jobs.start(tool,'t2',{query:'b'});
  await Promise.all([job.done,other.done]);
  agent.steer(message('owner 2'));agent.followUp(message('later'));
  expect(queued()).toHaveLength(4);
  expect(await jobs.wait({id:job.id})).toContain('the result');
  const left=queued();
  expect(left).toHaveLength(3);
  expect(left[0]).toBe('owner 1');expect(left[1]).toContain(other.id);expect(left[2]).toBe('owner 2');
  await jobs.wait({id:other.id});
  expect(queued()).toEqual(['owner 1','owner 2']);
  agent.clearSteeringQueue();
  expect(queued()).toEqual(['later']);
 });
 it('leaves the queue alone when the model has read the notice already',async()=>{
  const {agent,jobs,queued}=setup(),job=jobs.start(tool,'t1',{query:'a'});
  await job.done;agent.clearSteeringQueue();
  agent.steer(message('owner'));agent.followUp(message('later'));
  await jobs.wait({id:job.id});
  expect(queued()).toEqual(['owner']);
  agent.clearSteeringQueue();
  expect(queued()).toEqual(['later']);
 });
});
