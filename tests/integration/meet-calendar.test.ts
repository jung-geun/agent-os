import Fastify from 'fastify';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {meetLink} from '@agent-os/contracts/meet-calendar';
import {MeetCalendar,parseMeetEvents} from '../../apps/control/src/meet-calendar.ts';
import {registerMeetRoutes} from '../../apps/control/src/meet-routes.ts';
import {McpApprovals} from '../../apps/control/src/mcp-approvals.ts';

const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const account='owner@example.com',now=Date.parse('2026-12-27T08:00:00Z');
const draft={title:'가짜 회의',start:'2026-12-27T09:00:00Z',end:'2026-12-27T10:00:00Z'};
const event={id:'fake-event',summary:draft.title,start:{dateTime:draft.start},end:{dateTime:draft.end},hangoutLink:'https://meet.google.com/abc-defg-hij'};
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const dispose of cleanup.splice(0).reverse())await dispose();});
function fixture(){
 const values=new Map<string,string>(),approvals=new McpApprovals({get:async key=>values.get(key),set:async(key,value)=>{values.set(key,value);}});
 cleanup.push(()=>approvals.close());
 const state={command:'/fake/gog' as string|null,accounts:[{email:account,services:['calendar']}],connectors:[{account,writable:true}]};
 const run=vi.fn(async(_file:string,args:string[])=>({code:0,stderr:'',stdout:JSON.stringify(args[0]==='auth'?{accounts:state.accounts}:args[1]==='create'?{event}:{events:[event]})}));
 const calendar=new MeetCalendar({command:async()=>state.command,run,connectors:()=>state.connectors,approvals,now:()=>now});
 return {calendar,approvals,run,state};
}

describe('Google Meet calendar',()=>{
 it('opens only canonical HTTPS Meet meeting links',()=>{
  expect(meetLink(event.hangoutLink+'?authuser=2#fragment')).toBe(event.hangoutLink);
  for(const link of ['javascript:alert(1)','http://meet.google.com/abc-defg-hij','https://meet.google.com.evil/abc-defg-hij','https://meet.google.com@evil/abc-defg-hij','https://meet.google.com:444/abc-defg-hij','https://meet.google.com//evil','https://meet.google.com/%2e%2e/abc-defg-hij','https://meet.google.com/../abc-defg-hij','https://meet.google.com/redirect','https://meet.google.com/abc-defg-hij\n'])expect(meetLink(link)).toBeNull();
 });
 it('selects video links, drops cancelled, missing, unsafe and past events',()=>{
  const fallback={...event,id:'fallback',hangoutLink:'https://bad.test/',conferenceData:{entryPoints:[{entryPointType:'phone',uri:event.hangoutLink},{entryPointType:'video',uri:'https://meet.google.com/zyx-wvut-srq'}]}};
  expect(parseMeetEvents({events:[event,null,fallback,{...event,status:'cancelled'},{...event,hangoutLink:'https://bad.test/'},{...event,end:{dateTime:'2026-12-25T12:00:00Z'}}]},now).map(x=>[x.id,x.link])).toEqual([[event.id,event.hangoutLink],['fallback','https://meet.google.com/zyx-wvut-srq']]);
 });
 it('shows exact account, missing gog, sign-in, Calendar scope, and read-only separately',async()=>{
  const {calendar,run,state}=fixture();
  expect((await calendar.list()).connection).toMatchObject({account,issue:null,meetScope:false});
  state.command=null;
  expect((await calendar.list()).connection).toMatchObject({account,issue:'no_gog'});
  state.command='/fake/gog';state.accounts=[];
  expect((await calendar.list()).connection).toMatchObject({account,issue:'signed_out'});
  state.accounts=[{email:account,services:['meet']}];
  expect((await calendar.list()).connection).toMatchObject({account,issue:'no_calendar'});
  state.accounts=[{email:account,services:['calendar','meet']}];state.connectors[0]!.writable=false;
  expect(await calendar.list()).toMatchObject({connection:{account,issue:'read_only',meetScope:true},items:[{id:event.id}]});
  await expect(calendar.request(owner.id,draft)).rejects.toMatchObject({status:409});
  expect(run.mock.calls.some(([,args])=>args[1]==='create')).toBe(false);
 });
 it('does not execute before the normal approval and binds it to the exact draft and account',async()=>{
  const {calendar,approvals,run}=fixture();
  const {id}=await calendar.request(owner.id,draft);
  await vi.waitFor(()=>expect(calendar.status(owner.id,id)).toMatchObject({state:'waiting',approvalId:expect.any(String)}));
  const status=calendar.status(owner.id,id);
  if(status.state!=='waiting')throw new Error('expected waiting');
  expect(run.mock.calls.some(([,args])=>args[1]==='create')).toBe(false);
  expect(()=>calendar.status('owner:other',id)).toThrow();
  expect(JSON.parse(approvals.get(status.approvalId!)!.args)).toMatchObject({account,...draft});
  await approvals.decide(status.approvalId!,{decision:'approve-once'},{kind:'owner'});
  await vi.waitFor(()=>expect(calendar.status(owner.id,id)).toMatchObject({state:'created',event:{id:event.id}}));
  expect(run.mock.calls.filter(([,args])=>args[1]==='create')).toEqual([['/fake/gog',expect.arrayContaining(['--with-meet','--account='+account,'--summary='+draft.title]),{timeoutMs:25_000}]]);
 });
 it('refuses delegated reads and mutations without CSRF before probing gog',async()=>{
  const {calendar,run}=fixture(),app=Fastify();cleanup.push(()=>app.close());
  app.setErrorHandler((error,_,reply)=>reply.code(error instanceof AppError?error.status:500).send({}));
  registerMeetRoutes(app,{calendar,auth:{ownerPrincipal:async headers=>headers.has('x-test-delegated')?{...owner,delegated:true}:owner,requireOwnerMutation:async headers=>{
   if(!headers.has('x-agent-os-csrf'))throw new AppError('forbidden','csrf',403);return owner;
  }}});
  expect((await app.inject({url:'/api/meet/calendar',headers:{'x-test-delegated':'yes'}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:'/api/meet/calendar',payload:draft})).statusCode).toBe(403);
  expect(run).not.toHaveBeenCalled();
  expect((await app.inject({url:'/api/meet/calendar'})).statusCode).toBe(200);
 });
});

it('tarsus-meet reads attendees only with Meet scope and a matching ended conference',async()=>{
 const {calendar,run,state}=fixture(),session={link:event.hangoutLink,startedAt:now,stoppedAt:now+300_000};
 expect(await calendar.participants(session)).toEqual([]);
 expect(run.mock.calls.every(([,args])=>args[0]!=='meet')).toBe(true);
 state.accounts=[{email:account,services:['calendar','meet']}];
 const ok=(value:unknown)=>({code:0,stderr:'',stdout:JSON.stringify(value)});
 run.mockImplementation(async(_file,args)=>{
  if(args[0]==='auth')return ok({accounts:state.accounts});
  if(args[1]==='history')return ok({conferences:[{name:'conferenceRecords/ended',startTime:new Date(now-1000).toISOString(),endTime:new Date(now+300_000).toISOString()},{name:'conferenceRecords/active',startTime:new Date(now).toISOString()}]});
  return ok({participants:[{signedinUser:{displayName:'참가자 A'}},{anonymousUser:{displayName:'참가자 B'}}]});
 });
 expect(await calendar.participants(session)).toEqual(['참가자 A','참가자 B']);
 expect(run.mock.calls.some(([,args])=>args[1]==='participants'&&args.includes('--conference=conferenceRecords/ended'))).toBe(true);
});
