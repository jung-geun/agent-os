import Fastify,{type FastifyInstance} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {ZodError} from 'zod';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {StorageCleaner} from '../../apps/control/src/storage-clean.ts';
import {registerStorageCleanRoutes,registerStorageOperatorRoutes} from '../../apps/control/src/storage-clean-routes.ts';
import {parseCli} from '../../scripts/agentos-cli/args.ts';
import {cleanCommand,worktreeLines} from '../../scripts/agentos-cli/clean.ts';

const path='/api/housekeeping/storage',operator='/api/operator/storage',authHeader='Bearer fixture-maintenance';
const owner:Principal={kind:'owner',id:'fixture-owner',permissions:[],prefixes:[]};
let home:string,app:FastifyInstance,service:StorageCleaner,privateDir:string,accepting:boolean;
beforeEach(async()=>{
 home=await realpath(await mkdtemp(join(tmpdir(),'storage-api-')));privateDir=join(home,'private');await mkdir(privateDir);
 accepting=true;app=Fastify();service=new StorageCleaner({home,leader:()=>true,openPaths:async()=>[]});
 app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:error instanceof ZodError?422:500).send({error:{message:error instanceof Error?error.message:'error'}}));
 const principal=async(headers:Headers):Promise<Principal>=>{
  const kind=headers.get('x-fixture-role');if(!kind)throw new AppError('unauthorized','missing owner',401);
  if(kind==='owner')return owner;if(kind==='delegated')return {...owner,delegated:true};
  throw new AppError('forbidden','not owner',403);
 };
 registerStorageCleanRoutes(app,{service,auth:{ownerPrincipal:principal,requireOwnerMutation:async headers=>{
  const p=await principal(headers);if(headers.get('x-agent-os-csrf')!=='fixture-csrf')throw new AppError('forbidden','missing csrf',403);return p;
 }}});
 const store=new PrivateStore(privateDir);await store.create('maintenance-token','fixture-maintenance');
 registerStorageOperatorRoutes(app,{service,store,accepting:()=>accepting});
});
afterEach(async()=>{await app.close();await service.close();await rm(home,{recursive:true,force:true});});

it('denies agents for every storage route including the local CLI adapter',()=>{
 for(const [method,url] of [['GET',path],['POST',path+'/preview'],['POST',path+'/apply'],['POST',path+'/restore'],['POST',path+'/cancel'],['PUT',path+'/settings'],['POST',operator+'/preview'],['POST',operator+'/apply'],['GET',path+'/worktrees'],['PUT',path+'/worktrees'],['POST',operator+'/worktrees']] as const)expect(agentRoutePolicy(method,url)).toBe('deny');
});
it('web route checks owner session, non-delegation, CSRF and payload before work',async()=>{
 const preview=vi.spyOn(service,'preview');
 expect((await app.inject({url:path})).statusCode).toBe(401);
 expect((await app.inject({url:path,headers:{'x-fixture-role':'delegated'}})).statusCode).toBe(403);
 expect((await app.inject({url:path,headers:{'x-fixture-role':'owner'}})).headers['cache-control']).toBe('no-store');
 const post={method:'POST',url:path+'/preview'} as const;
 expect((await app.inject({...post,payload:{},headers:{'x-fixture-role':'owner'}})).statusCode).toBe(403);
 const headers={'x-fixture-role':'owner','x-agent-os-csrf':'fixture-csrf'};
 expect((await app.inject({...post,payload:{areas:['../owner']},headers})).statusCode).toBe(422);
 expect(preview).not.toHaveBeenCalled();
 expect((await app.inject({...post,payload:{areas:['worktree']},headers})).statusCode).toBe(200);
 expect(preview).toHaveBeenCalledExactlyOnceWith(['worktree']);
});
it('operator requires loopback, rejects forwarded requests and pauses writes during maintenance',async()=>{
 const post={method:'POST',url:operator+'/preview',payload:{}} as const;
 expect((await app.inject(post)).statusCode).toBe(403);
 expect((await app.inject({...post,remoteAddress:'192.0.2.10',headers:{authorization:authHeader}})).statusCode).toBe(403);
 expect((await app.inject({...post,headers:{authorization:authHeader,'x-forwarded-for':'192.0.2.10'}})).statusCode).toBe(403);
 expect((await app.inject({...post,headers:{authorization:authHeader}})).statusCode).toBe(200);
 accepting=false;
 expect((await app.inject({...post,url:operator+'/apply',headers:{authorization:authHeader}})).statusCode).toBe(409);
});
it('terminal dry-run only requests preview and accepts repeated areas',async()=>{
 const {command}=parseCli(['clean','--dry-run','--area','worktree','--area','build-cache,node-modules','--json'],false);
 expect(command).toEqual({kind:'clean',dryRun:true,areas:['worktree','build-cache','node-modules'],json:true});
 expect(()=>parseCli(['clean','--area','invalid'],false)).toThrow('--area');
 const origin=await app.listen({host:'127.0.0.1',port:0}),port=Number(new URL(origin).port),output:string[]=[];
 const preview=vi.spyOn(service,'preview'),apply=vi.spyOn(service,'apply');
 if(command.kind!=='clean')throw new Error('wrong command');
 expect(await cleanCommand(command,{privateDir,origin,controlPort:port},{out:text=>{output.push(text);}})).toBe(0);
 expect(preview).toHaveBeenCalledExactlyOnceWith(command.areas);expect(apply).not.toHaveBeenCalled();
 expect(JSON.parse(output[0]!)).toMatchObject({preview:{items:[]},entry:null});
});
it('worktrees per repository: only the owner reads them and sets the number of folders; the terminal prints them',async()=>{
 let limit=8,swept=0;const row={repo:'/owner/project',busy:1,free:2,kept:[{path:'/home/worktrees/project/1',branch:'agentos/x',why:'git이 모르는, 다시 만들 수 없는 파일이 있습니다.',files:['.env']}],unmanaged:[{path:'/private/tmp/ag-x',branch:null}]};
 const kept=new StorageCleaner({home,leader:()=>true,openPaths:async()=>[],worktrees:{limit:async()=>limit,setLimit:async value=>{limit=value;},overview:async()=>[row],sweep:async()=>{swept++;}}});
 try{
  expect(await kept.worktrees()).toEqual({limit:8,repos:[row]});await expect(kept.worktrees(65)).rejects.toThrow();
  expect(await kept.worktrees(3)).toEqual({limit:3,repos:[row]});expect(swept).toBe(1);await kept.tick();expect(swept).toBe(2);
  expect(worktreeLines({limit:3,repos:[row]})).toEqual(['작업 폴더(git 워크트리) · 저장소마다 3개까지 남겨 둠','/owner/project · 사용 중 1 · 비어 있음 2 · 남김 1 · 직접 만든 것 1',
   '  남김 · /home/worktrees/project/1 — git이 모르는, 다시 만들 수 없는 파일이 있습니다. .env','  직접 만든 것 · /private/tmp/ag-x']);
 }finally{await kept.close();}
 expect((await app.inject({url:path+'/worktrees'})).statusCode).toBe(401);
 expect((await app.inject({method:'POST',url:operator+'/worktrees',payload:{}})).statusCode).toBe(403);
 expect((await app.inject({method:'POST',url:operator+'/worktrees',payload:{},headers:{authorization:authHeader}})).json()).toEqual({limit:0,repos:[]});
});
