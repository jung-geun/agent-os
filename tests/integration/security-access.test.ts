import Fastify from 'fastify';
import {afterEach,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {resolveRolePolicies} from '@agent-os/contracts/run-policy';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import type {SecurityFixes} from '../../apps/control/src/security-fix.ts';
import {allowTool} from '../../apps/control/src/run-policy.ts';
import {registerSecurityCliRoutes,registerSecurityRoutes,securityFixTool,securityTool} from '../../apps/control/src/security-routes.ts';
import {ControlError,type ControlClient} from '../../scripts/agentos-cli/client.ts';
import {securityCommand} from '../../scripts/agentos-cli/security.ts';
import {fakeOsv,ghsa,npmLock,securityEnv} from './security-fixtures.ts';

/* Who may use the 보안 점검: the owner on the web and in the terminal, the owner and managers through the agent tool, nobody else. */
const cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const work of cleanup.splice(0).reverse())await work();});
const left='GHSA-aaaa-bbbb-cccc';
async function setup(){
 const server=await fakeOsv([ghsa(left,'left','1.0.5','HIGH')],{'npm|left|1.0.0':[left]});cleanup.push(server.close);
 const e=await securityEnv({osv:{base:server.base,wait:async()=>{}}});cleanup.push(e.close);
 await e.write('package-lock.json',npmLock({left:'1.0.0'}));
 let principal={id:'owner:1',kind:'owner',permissions:['*'],prefixes:[]} as unknown as Principal;
 const who=async()=>principal,app=Fastify(),routes:[string,string][]=[];
 app.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')routes.push([method,route.url]);});
 app.setErrorHandler((error,_request,reply)=>{const known=error instanceof AppError?error:null;void reply.code(known?.status??400).send({error:{code:known?.code??'invalid',message:(error as Error).message}});});
 registerSecurityRoutes(app,{security:e.service,auth:{ownerPrincipal:who,requireOwnerMutation:who} as never});
 registerSecurityCliRoutes(app,request=>{if(request.headers.authorization!=='Bearer cli')throw new AppError('unauthorized','no',401);},()=>({security:e.service}));
 await app.ready();cleanup.push(()=>app.close());
 return {...e,app,routes,delegate:()=>{principal={...principal,delegated:true} as unknown as Principal;}};
}
it('web routes are the owner\'s alone, and every route is refused to agents',async()=>{
 const e=await setup();
 expect(e.routes.length).toBe(37);for(const [method,path] of e.routes)expect(agentRoutePolicy(method,path),method+' '+path).toBe('deny');
 const added=await e.app.inject({method:'POST',url:'/api/security-check/targets',payload:{path:e.root}});
 expect(added.statusCode).toBe(201);expect(added.headers['cache-control']).toBe('no-store');
 const scanned=await e.app.inject({method:'POST',url:'/api/security-check/targets/'+added.json().id+'/scan',payload:{wait:true}});
 expect(scanned.json()).toMatchObject({state:'succeeded'});
 expect((await e.app.inject({method:'POST',url:'/api/security-check/targets',payload:{path:e.root,projectId:'x'}})).statusCode).toBe(400);
 e.delegate();
 for(const url of ['/api/security-check','/api/security-check/targets/'+added.json().id])expect((await e.app.inject({url})).statusCode,url).toBe(403);
 expect((await e.app.inject({method:'DELETE',url:'/api/security-check/targets/'+added.json().id})).statusCode).toBe(403);
 expect((await e.app.inject({url:'/api/cli/security-check'})).statusCode).toBe(401);
});
it('the agent tool answers the owner and managers only, and only reads',async()=>{
 const e=await setup(),chat=(manager:boolean)=>({kind:'discord',userId:'1',manager}) as NativeRequester;
 await e.service.add({path:e.root},'owner');
 const run=(requester:NativeRequester|null,role:string,steered:NativeRequester[]=[])=>securityTool(e.service,{runId:'r',sessionId:'s',role:'main',authority:()=>({requester,taintedBy:steered[0]}),runRole:()=>role} as unknown as NativeRunContext);
 const say=async(tool:ReturnType<typeof run>,args:object)=>((await tool.execute('c',args as never)).content[0] as {text:string}).text;
 expect(await say(run({kind:'owner'},'owner'),{action:'list'})).toContain(e.root);
 expect(await say(run(chat(true),'manager'),{action:'scan',target:e.root})).toMatch(/\[높음 · 패키지 · 새로 발견 · 확인 안 됨\] left 1\.0\.0/);
 expect(await say(run({kind:'owner'},'owner'),{action:'findings'})).toContain('1.0.5 이상');
 for(const [requester,role] of [[chat(false),'member'],[chat(false),'guest'],[null,'guest'],[{kind:'automation',id:'x'},'system']] as [NativeRequester|null,string][])await expect(say(run(requester,role),{action:'list'}),role).rejects.toThrow(/소유자와 관리자/);
 await expect(say(run({kind:'owner'},'owner',[chat(false)]),{action:'list'})).rejects.toThrow(/소유자와 관리자/);
 for(const action of ['fix','accept','add','remove'])await expect(say(run({kind:'owner'},'owner'),{action}),action).rejects.toThrow();
 // Preparing a fix: the same people, and it only ever prepares.
 const asked:unknown[]=[],fix=(requester:NativeRequester|null,role:string,steered:NativeRequester[]=[])=>securityFixTool({start:async(...args:unknown[])=>{asked.push(args);return {title:'t',branch:'agentos/security-x'};}} as unknown as SecurityFixes,{runId:'r',sessionId:'s',role:'main',authority:()=>({requester,taintedBy:steered[0]}),runRole:()=>role} as unknown as NativeRunContext),finding='00000000-0000-4000-8000-000000000001';
 expect(await say(fix({kind:'owner'},'owner'),{finding})).toContain('agentos/security-x');expect(asked).toEqual([[finding,{publish:false},expect.any(String)]]);
 for(const [requester,role] of [[chat(false),'member'],[null,'guest'],[{kind:'automation',id:'x'},'system']] as [NativeRequester|null,string][])await expect(say(fix(requester,role),{finding}),role).rejects.toThrow(/소유자와 관리자/);
 await expect(say(fix({kind:'owner'},'owner',[chat(false)]),{finding})).rejects.toThrow(/소유자와 관리자/);await expect(say(fix({kind:'owner'},'owner'),{finding,publish:true})).rejects.toThrow();expect(asked).toHaveLength(1);
 const policies=resolveRolePolicies();
 expect(allowTool(policies.manager,'manager','security_check').allow).toBe(true);
 for(const role of ['member','guest'] as const)for(const tool of ['security_check','security_fix'])expect(allowTool(policies[role],role,tool).allow,role+' '+tool).toBe(false);
});
it('agentos security: naming a folder picks it, findings and gaps are told, high findings end with 3',async()=>{
 const e=await setup(),out:string[]=[],io={out:(line:string)=>{out.push(line);},err:(line:string)=>{out.push('! '+line);},tty:false};
 const client={call:async(method:string,url:string,schema:{parse(value:unknown):unknown},body?:object)=>{
  const reply=await e.app.inject({method:method as 'GET',url,headers:{authorization:'Bearer cli'},...body?{payload:body}:{}});
  if(reply.statusCode>=300)throw new ControlError(reply.statusCode,'x',reply.json().error.message);
  return schema.parse(reply.json());
 }} as unknown as Pick<ControlClient,'call'>;
 const cli=(...argv:string[])=>{out.length=0;return securityCommand(argv,{home:e.home,io:io as never,client,cwd:e.root,pollMs:5});};
 expect(await cli('findings')).toBe(1);
 expect(await cli('scan')).toBe(3);expect(out.join('\n')).toMatch(/osv\.dev[\s\S]*열린 항목 1건 \(높음 1\)[\s\S]*GHSA-aaaa-bbbb-cccc[\s\S]*1\.0\.5 이상/);
 expect(await cli('scan',e.root,'--json')).toBe(3);expect(JSON.parse(out.join('\n'))).toMatchObject({target:{root:e.root,openTotal:1}});expect((await e.service.list()).items).toHaveLength(1);
 expect(await cli('scan','--no-osv')).toBe(3);expect(out.join('\n')).toMatch(/확인하지 못한 것 1개[\s\S]*osv\.dev 조회가 꺼져 있음/);
 expect(await cli('findings','--all')).toBe(0);expect(await cli('scan','a','b')).toBe(2);expect(await cli('help')).toBe(0);
 expect(await cli('rm',e.root)).toBe(0);expect(await cli('list')).toBe(0);expect(out[0]).toContain('점검 대상이 없습니다');
});
