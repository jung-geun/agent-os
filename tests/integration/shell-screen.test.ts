import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import Fastify from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {AppError} from '@agent-os/contracts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerShellScreenRoutes} from '../../apps/control/src/shell-screen-routes.ts';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import {ShellScreenService,shellScreenMemoryBytes,type ScreenDriver} from '../../apps/control/src/shell-screen.ts';
import {integrationFixture,seedComputeCapacity,type IntegrationFixture} from './fixtures.ts';
import {assertComputeBudget,MiB} from '../../apps/control/src/compute-budget.ts';

// Real fresh database, controlled runtime boundary. Real Chromium proof is separate.
describe('AgentOS screen frame and allocation fencing',()=>{
 let f:IntegrationFixture,screen:ShellScreenService;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await screen?.close();await f?.close();},60000);
 function invocation(){return {requestId:randomUUID(),sessionKey:'main:test',sessionId:randomUUID(),nativeExecutionRunId:randomUUID(),toolCallId:randomUUID()};}
 async function setup(){
  let current:{State:{Running:boolean};[key:string]:unknown}|undefined,creates=0,stops=0;
  const image='sha256:'+'a'.repeat(64),id='b'.repeat(64),seccomp=JSON.parse(await readFile(new URL('../../infra/desktop/chromium-seccomp.json',import.meta.url),'utf8'));
  const png=Buffer.alloc(33);Buffer.from([137,80,78,71,13,10,26,10]).copy(png);png.write('IHDR',12);
  let width=1280,height=720,grants=0;
  const driver:ScreenDriver={start:vi.fn(async()=>{width=1280;height=720;}),alive:vi.fn(()=>true),setToken:vi.fn(),command:vi.fn(async(method,params)=>{
   if(method==='Emulation.setDeviceMetricsOverride'){({width,height}=params as {width:number;height:number});return {};}
   if(method==='Page.captureScreenshot'){png.writeUInt32BE(width,16);png.writeUInt32BE(height,20);return {data:png.toString('base64')};}
   return {result:{value:true}};
  }),close:vi.fn(async()=>{})};
  const principals={mint:vi.fn(async()=>({token:'aos_agent_'+String(++grants).padStart(43,'c'),expiresAt:new Date(Date.now()+300000).toISOString()})),revoke:vi.fn(async()=>{})};
  const docker=vi.fn(async(args:string[])=>{
   const output=(value:unknown)=>Buffer.from(JSON.stringify(value));
   if(args[0]==='image')return output([{Id:image,Architecture:'arm64',Os:'linux',Config:{User:'1000:1000'}}]);
   if(args[1]==='ls')return current?output(id):Buffer.alloc(0);
   if(args[1]==='inspect')return output([current]);
   if(args[1]==='create'){
    creates++;const value=(flag:string)=>args[args.indexOf(flag)+1];const labels:{[name:string]:string}={};for(let i=0;i<args.length;i++)if(args[i]==='--label'){const entry=args[i+1]!,split=entry.indexOf('=');labels[entry.slice(0,split)]=entry.slice(split+1);}
    current={Id:id,Name:'/'+value('--name'),Image:image,Config:{Image:image,User:'1000:1000',Entrypoint:['node'],Cmd:['-e','setInterval(()=>{},3600000)'],Labels:labels},HostConfig:{NetworkMode:'none',IpcMode:'private',PidMode:'',Privileged:false,ReadonlyRootfs:true,CapDrop:['ALL'],Memory:shellScreenMemoryBytes,NanoCpus:1000000000,PidsLimit:256,ShmSize:128*MiB,Init:true,SecurityOpt:['no-new-privileges','seccomp='+JSON.stringify(seccomp)],Tmpfs:{'/tmp':'rw'}},Mounts:[],State:{Running:false}};return output(id);
   }
   if(args[1]==='start'){if(!current)throw new Error('Missing fixture container');current.State.Running=true;return Buffer.alloc(0);}
   if(args[1]==='stop'){if(!current)throw new Error('Missing fixture container');stops++;current.State.Running=false;return Buffer.alloc(0);}
   if(args[1]==='rm'){current=undefined;return Buffer.alloc(0);}
   throw new Error('Unexpected Docker command');
  });
  const options={home:f.config.home,controlPort:1234,origin:'http://localhost:1234',image,principals,driver:()=>driver,docker};
  screen=new ShellScreenService(f.db,options);
  return {driver,docker,principals,options,counts:()=>({creates,stops})};
 }
 it.each(['stale','pressure','capacity'] as const)('fails closed on %s capacity without allocation',async mode=>{
  const runtime=await setup();await seedComputeCapacity(f.db,{sampledAt:Date.now()-(mode==='stale'?16000:0),hostPressure:mode==='pressure',dockerMemTotal:mode==='capacity'?1024*MiB:16*1024*MiB});
  await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toMatchObject({code:mode==='capacity'?'capacity_exceeded':'service_unavailable'});
  expect(runtime.counts().creates).toBe(0);expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
 });
 it('rejects superseded, consumed and foreign execution frames before native input',async()=>{
  const {driver}=await setup(),who=invocation();const first=await screen.computer(who,{action:'screenshot'}),latest=await screen.computer(who,{action:'screenshot'});
  await expect(screen.computer(who,{action:'click',frameId:first.frame.frameId,x:10,y:10})).rejects.toMatchObject({code:'screen_stale_frame'});
  await expect(screen.computer(invocation(),{action:'click',frameId:latest.frame.frameId,x:10,y:10})).rejects.toMatchObject({code:'screen_stale_frame'});
  const result=await screen.computer(who,{action:'click',frameId:latest.frame.frameId,x:10,y:10});expect(result.frame.frameId).not.toBe(latest.frame.frameId);
  await expect(screen.computer(who,{action:'click',frameId:latest.frame.frameId,x:10,y:10})).rejects.toMatchObject({code:'screen_stale_frame'});
  expect(vi.mocked(driver.command).mock.calls.filter(call=>call[0]==='Input.dispatchMouseEvent')).toHaveLength(3);
 });
 it('single-flights concurrent start and joined stop and releases the exact reservation',async()=>{
  const runtime=await setup(),who=invocation();await Promise.all([screen.computer(who,{action:'screenshot'}),screen.computer(who,{action:'screenshot'})]);
  expect(runtime.counts().creates).toBe(1);expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen' AND state='held'`).toHaveLength(1);
  await Promise.all([screen.stop(),screen.stop()]);expect(runtime.counts().stops).toBe(1);expect(runtime.driver.close).toHaveBeenCalledTimes(1);expect(runtime.principals.revoke).toHaveBeenCalledTimes(1);
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
 });
 it('pauses admission before joining teardown and does not restart until resume',async()=>{
  const runtime=await setup(),who=invocation();await screen.computer(who,{action:'screenshot'});const paused=screen.pause();
  await expect(screen.computer(who,{action:'screenshot'})).rejects.toMatchObject({code:'service_unavailable'});await paused;
  expect(runtime.counts()).toEqual({creates:1,stops:1});await screen.resume();await seedComputeCapacity(f.db);await screen.computer(who,{action:'screenshot'});expect(runtime.counts().creates).toBe(2);
 });
 it('joins failed startup cleanup before releasing memory and revokes the principal',async()=>{
  const runtime=await setup();vi.mocked(runtime.driver.start).mockRejectedValueOnce(new Error('sandbox qualification failed'));
  await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toThrow('sandbox qualification failed');
  expect(runtime.counts()).toEqual({creates:1,stops:1});expect(runtime.principals.revoke).toHaveBeenCalledTimes(1);expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
 });
 it('exposes only a physically verified allocation with its exact held memory reservation',async()=>{
  await setup();await screen.computer(invocation(),{action:'screenshot'});expect(await screen.allocation()).toBe('b'.repeat(64));
  await f.db.sql`UPDATE compute_reservations SET memory_bytes=1 WHERE resource_kind='shell-screen' AND state='held'`;
  await expect(screen.allocation()).rejects.toMatchObject({code:'service_unavailable'});
 });
 it('retains the browser across turns of one conversation while fencing previous execution frames',async()=>{
  const runtime=await setup(),who=invocation();const first=await screen.computer(who,{action:'screenshot'}),next={...who,requestId:randomUUID(),nativeExecutionRunId:randomUUID(),toolCallId:randomUUID()};
  const second=await screen.computer(next,{action:'screenshot'});expect(runtime.counts().creates).toBe(1);expect(second.frame.desktopId).toBe(first.frame.desktopId);expect(runtime.principals.mint).toHaveBeenCalledTimes(1);
  await expect(screen.computer(who,{action:'click',frameId:first.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
 });
 it('rejects a dead-driver frame and restarts on the next observation without waiting for idle expiry',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'});vi.mocked(runtime.driver.alive).mockReturnValue(false);
  await expect(screen.computer(who,{action:'click',frameId:first.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  await screen.computer(who,{action:'screenshot'});expect(runtime.counts()).toEqual({creates:2,stops:1});
 });
 it('sends native key codes, Enter text, modifier masks and matched key releases',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'});
  const entered=await screen.computer(who,{action:'key',frameId:first.frame.frameId,keys:['Return']});
  expect(runtime.driver.command).toHaveBeenCalledWith('Input.dispatchKeyEvent',expect.objectContaining({type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'}));
  await screen.computer(who,{action:'key',frameId:entered.frame.frameId,keys:['Ctrl','a']});
  expect(runtime.driver.command).toHaveBeenCalledWith('Input.dispatchKeyEvent',expect.objectContaining({type:'rawKeyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2}));
  expect(runtime.driver.command).toHaveBeenCalledWith('Input.dispatchKeyEvent',expect.objectContaining({type:'keyUp',key:'Control',modifiers:0}));
 });
 it('retains uncertain startup allocations and refuses new work until durable recovery succeeds',async()=>{
  const runtime=await setup(),id=randomUUID(),homeHash=createHash('sha256').update(f.config.home).digest('hex').slice(0,8),image='sha256:'+'a'.repeat(64),record={id,generation:1,name:`agent-os-screen-${id}-${homeHash}`,image,imageId:image,homeHash};
  await f.db.tx(async sql=>{await assertComputeBudget(sql,{resourceKind:'shell-screen',resourceId:id,generation:1,memoryBytes:shellScreenMemoryBytes});await sql`INSERT INTO settings(key,value) VALUES('shell-screen-runtime',${sql.json(record)})`;});
  runtime.docker.mockRejectedValueOnce(new Error('Docker offline'));await expect(screen.initialize()).rejects.toThrow('Docker offline');
  runtime.docker.mockRejectedValueOnce(new Error('Docker offline'));await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toThrow('Docker offline');expect(runtime.counts().creates).toBe(0);
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen' AND state='held'`).toHaveLength(1);expect(await f.db.sql`SELECT 1 FROM settings WHERE key='shell-screen-runtime'`).toHaveLength(1);
  await screen.initialize();expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen' AND state='held'`).toHaveLength(0);await seedComputeCapacity(f.db);
  await screen.computer(invocation(),{action:'screenshot'});expect(runtime.counts().creates).toBe(1);
 });
 it.each(['signal','execution-fence'] as const)('dispatches no input when %s cancellation arrives during runtime inspection',async mode=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'}),controller=new AbortController();
  const entered=Promise.withResolvers<void>(),released=Promise.withResolvers<void>(),original=runtime.docker.getMockImplementation()!;let blocked=false;
  runtime.docker.mockImplementation(async args=>{if(args[1]==='inspect'&&!blocked){blocked=true;entered.resolve();await released.promise;}return original(args);});
  const command=screen.computer(who,{action:'type',frameId:first.frame.frameId,text:'must not be entered'},controller.signal);await entered.promise;
  if(mode==='signal')controller.abort();
  else await f.db.sql`INSERT INTO main_execution_fences(native_session_key,native_session_id,native_execution_run_id,reason) VALUES(${who.sessionKey},${who.sessionId},${who.nativeExecutionRunId},'regression_cancelled')`;
  released.resolve();await expect(command).rejects.toMatchObject(mode==='signal'?{name:'AbortError'}:{code:'main_execution_cancelled'});
  expect(vi.mocked(runtime.driver.command).mock.calls.filter(call=>call[0].startsWith('Input.'))).toHaveLength(0);
 });
 it('refuses screenshots and allocation for a durably fenced session',async()=>{
  const runtime=await setup(),who=invocation();await f.db.sql`INSERT INTO main_session_admission_fences(session_key,session_id,reason) VALUES(${who.sessionKey},${who.sessionId},'regression_cancelled')`;
  await expect(screen.computer(who,{action:'screenshot'})).rejects.toMatchObject({code:'main_execution_cancelled'});expect(runtime.counts().creates).toBe(0);
 });
 it('retains ownership and reservation when a persisted-ID container is renamed',async()=>{
  const runtime=await setup();await screen.computer(invocation(),{action:'screenshot'});const original=runtime.docker.getMockImplementation()!;
  runtime.docker.mockImplementation(async args=>{
   if(args[1]==='ls')return args.some(value=>value.startsWith('id='))?Buffer.from('b'.repeat(64)+'\n'):Buffer.alloc(0);
   return original(args);
  });
  try{
   await expect(screen.stop()).rejects.toMatchObject({code:'runtime_identity_mismatch'});
   expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen' AND state='held'`).toHaveLength(1);
   expect(await f.db.sql`SELECT 1 FROM settings WHERE key='shell-screen-runtime'`).toHaveLength(1);expect(runtime.counts().stops).toBe(0);
  }finally{runtime.docker.mockImplementation(original);}
 });
 it.each(['mousePressed','mouseReleased','keyUp'] as const)('requires successful joined teardown after a rejected %s before any fresh frame',async stage=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'}),command=vi.mocked(runtime.driver.command),original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>{if(params&&'type'in params&&params.type===stage)throw new Error('uncertain native input');return original(method,params);});
  vi.mocked(runtime.driver.close).mockRejectedValue(new Error('teardown unconfirmed'));
  const input=stage==='keyUp'?{action:'key',frameId:first.frame.frameId,keys:['Ctrl','a']}:{action:'click',frameId:first.frame.frameId,x:1,y:1};
  await expect(screen.computer(who,input)).rejects.toThrow('teardown unconfirmed');
  await expect(screen.computer(who,{action:'screenshot'})).rejects.toThrow('teardown unconfirmed');
  await expect(screen.assertFrameCurrent(who,first.frame)).rejects.toMatchObject({code:'screen_stale_frame'});
  expect(command.mock.calls.filter(call=>call[0]==='Page.captureScreenshot')).toHaveLength(1);expect(runtime.counts().creates).toBe(1);
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen' AND state='held'`).toHaveLength(1);
  vi.mocked(runtime.driver.close).mockResolvedValue();command.mockImplementation(original);await seedComputeCapacity(f.db);
  const recovered=await screen.computer(who,{action:'screenshot'});expect(recovered.frame.desktopId).not.toBe(first.frame.desktopId);expect(runtime.counts()).toEqual({creates:2,stops:1});
 });
 it('moves the actual CDP pointer and binds dispatch receipts to the consumed frame and allocation',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'});
  const moved=await screen.computer(who,{action:'move',frameId:first.frame.frameId,x:800,y:400});
  expect(runtime.driver.command).toHaveBeenCalledWith('Input.dispatchMouseEvent',{type:'mouseMoved',x:800,y:400});
  expect(moved.receipt).toMatchObject({action:'move',sourceFrameId:first.frame.frameId,frameId:moved.frame.frameId,desktopId:moved.frame.desktopId,generation:moved.frame.generation,controlEpoch:moved.frame.controlEpoch,outcome:'dispatched'});
  expect((await screen.monitor()).cursor).toEqual({x:800,y:400});
 });
 it('runs a batch from one frame with one capture at the end, reports an unchanged screen and pauses for a person',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'}),command=vi.mocked(runtime.driver.command);
  const before=command.mock.calls.length;
  const done=await screen.computer(who,{action:'batch',frameId:first.frame.frameId,actions:[{action:'click',x:10,y:20},{action:'type',text:'Kim'},{action:'key',keys:['Tab']},{action:'double_click',x:30,y:40},{action:'wait',ms:20},{action:'scroll',x:5,y:5,direction:'down',amount:2}]});
  const calls=command.mock.calls.slice(before);
  expect(calls.filter(call=>call[0]==='Input.dispatchMouseEvent').map(call=>(call[1] as {type:string}).type)).toEqual(['mouseMoved','mousePressed','mouseReleased','mouseMoved','mousePressed','mouseReleased','mousePressed','mouseReleased','mouseMoved','mouseWheel']);
  expect(calls).toContainEqual(['Input.insertText',{text:'Kim'}]);
  expect(calls).toContainEqual(['Input.dispatchMouseEvent',expect.objectContaining({type:'mousePressed',x:30,y:40,clickCount:2})]);
  expect(done).toMatchObject({receipt:{action:'batch',sourceFrameId:first.frame.frameId},batch:{completed:6,total:6,stopped:null},unchanged:true});
  // The fixture screen never changes, so the batch reports it as unchanged; the frame still advances.
  expect(done.frame.frameId).not.toBe(first.frame.frameId);
  await expect(screen.computer(who,{action:'click',frameId:first.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  // A person moving their pointer on the shared desktop after the batch began pauses it before the next step.
  let activity=0;Object.assign(runtime.options,{humanActivity:()=>activity});
  command.mockClear();
  const original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>{if(method==='Input.insertText')activity=Date.now()+1;return original(method,params);});
  const paused=await screen.computer(who,{action:'batch',frameId:done.frame.frameId,actions:[{action:'type',text:'a'},{action:'type',text:'b'},{action:'type',text:'c'}]});
  expect(command.mock.calls.filter(call=>call[0]==='Input.insertText')).toEqual([['Input.insertText',{text:'a'}]]);
  expect(paused.batch).toMatchObject({completed:1,total:3,stopped:{index:2,reason:'user'}});
  expect(paused.image.data.length).toBeGreaterThan(0);
 });
 it('checks every batch step before any input: bounds, external risk and frame',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'});
  await expect(screen.computer(who,{action:'batch',frameId:first.frame.frameId,actions:[{action:'click',x:1,y:1},{action:'click',x:5000,y:1}]})).rejects.toMatchObject({code:'screen_out_of_bounds',message:expect.stringContaining('Step 2 (click)')});
  expect(vi.mocked(runtime.driver.command).mock.calls.filter(call=>call[0].startsWith('Input.'))).toHaveLength(0);
  await expect(screen.computer(who,{action:'batch',frameId:randomUUID(),actions:[{action:'wait',ms:1}]})).rejects.toMatchObject({code:'screen_stale_frame'});
  await screen.stop();
  const source={connectionId:randomUUID(),assertCurrent:vi.fn(async()=>{})},seen=await screen.externalComputer(source,{action:'screenshot'});
  await expect(screen.externalComputer(source,{action:'batch',frameId:seen.frame.frameId,actions:[{action:'click',x:1,y:1},{action:'click',x:2,y:2,risk:'payment'}]})).rejects.toMatchObject({code:'screen_owner_approval_required'});
  expect(vi.mocked(runtime.driver.command).mock.calls.filter(call=>call[0].startsWith('Input.'))).toHaveLength(0);
 });
 it('animates the pointer at computer.actionSpeed slow',async()=>{
  const runtime=await setup(),who=invocation();
  Object.assign(runtime.options,{speed:async()=>({gapMs:0,moveSteps:6,moveMs:30,settleIntervalMs:10,settleMaxMs:50})});
  const first=await screen.computer(who,{action:'screenshot'});
  const moved=await screen.computer(who,{action:'move',frameId:first.frame.frameId,x:600,y:300});
  const second=await screen.computer(who,{action:'move',frameId:moved.frame.frameId,x:0,y:0});
  const moves=vi.mocked(runtime.driver.command).mock.calls.filter(call=>call[0]==='Input.dispatchMouseEvent').map(call=>call[1] as {x:number;y:number});
  // The first move jumps (no known pointer); the second travels there in six steps.
  expect(moves).toHaveLength(7);expect(moves[0]).toMatchObject({x:600,y:300});expect(moves.at(-1)).toMatchObject({x:0,y:0});
  expect(second.receipt.action).toBe('move');
 });
 it('owner observation neither starts a browser nor consumes the execution actionable frame',async()=>{
  const runtime=await setup();expect((await screen.monitor()).mode).toBe('idle');expect(runtime.counts().creates).toBe(0);
  const who=invocation(),first=await screen.computer(who,{action:'screenshot'}),observed=await screen.monitor();
  expect(observed.frame?.frameId).not.toBe(first.frame.frameId);
  await screen.assertFrameCurrent(who,first.frame);
  for(const forged of [{...first.frame,desktopId:randomUUID()},{...first.frame,generation:first.frame.generation+1},{...first.frame,controlEpoch:first.frame.controlEpoch+1}])await expect(screen.assertFrameCurrent(who,forged)).rejects.toMatchObject({code:'screen_stale_frame'});
  await expect(screen.computer(who,{action:'move',frameId:observed.frame!.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  await screen.computer(who,{action:'move',frameId:first.frame.frameId,x:1,y:1});
 });
 it('rejects an expired pixel observation before any input dispatch',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'}),now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now+120001);
  try{await expect(screen.computer(who,{action:'type',frameId:first.frame.frameId,text:'stale'})).rejects.toMatchObject({code:'screen_stale_frame'});}
  finally{clock.mockRestore();}
  expect(vi.mocked(runtime.driver.command).mock.calls.filter(call=>call[0].startsWith('Input.'))).toHaveLength(0);
 });
 it.each(['stop','takeover'] as const)('accepts safe-direction owner %s from a stale monitor epoch',async action=>{
  await setup();const first=await screen.computer(invocation(),{action:'screenshot'});await screen.stop();
  const status=await screen.ownerControl({action,expectedEpoch:first.frame.controlEpoch});
  expect(status.mode).toBe('blocked');expect(status.cursor).toBeNull();expect(status.desktopId).toBeNull();
  await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toMatchObject({code:'service_unavailable'});
 });
 it('owner stop immediately revokes and joins the driver while fencing in-flight and queued input',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'});
  const entered=Promise.withResolvers<void>(),released=Promise.withResolvers<void>(),original=runtime.docker.getMockImplementation()!;let blocked=false;
  runtime.docker.mockImplementation(async args=>{if(args[1]==='inspect'&&!blocked){blocked=true;entered.resolve();await released.promise;}return original(args);});
  const action=screen.computer(who,{action:'type',frameId:first.frame.frameId,text:'must never dispatch'}),rejected=expect(action).rejects.toMatchObject({code:'service_unavailable'});
  await entered.promise;
  const queued=screen.computer(who,{action:'screenshot'}),queuedRejected=expect(queued).rejects.toMatchObject({code:'service_unavailable'});
  const stopped=screen.ownerControl({action:'stop',expectedEpoch:first.frame.controlEpoch});
  expect(runtime.principals.revoke).toHaveBeenCalledTimes(1);expect(runtime.driver.close).toHaveBeenCalledTimes(1);
  released.resolve();await rejected;await queuedRejected;
  const status=await stopped;expect(status.mode).toBe('blocked');expect(status.cursor).toBeNull();expect(status.image).toBeNull();expect(status.desktopId).toBeNull();
  expect(vi.mocked(runtime.driver.command).mock.calls.filter(call=>call[0].startsWith('Input.'))).toHaveLength(0);
  await expect(screen.computer(who,{action:'screenshot'})).rejects.toMatchObject({code:'service_unavailable'});
  await screen.resume();await expect(screen.computer(who,{action:'screenshot'})).rejects.toMatchObject({code:'service_unavailable'});
  const allowed=await screen.ownerControl({action:'allow',expectedEpoch:status.controlEpoch});expect(allowed.mode).toBe('idle');expect(runtime.counts().creates).toBe(1);
  await seedComputeCapacity(f.db);const fresh=await screen.computer(who,{action:'screenshot'});
  expect(fresh.frame.desktopId).not.toBe(first.frame.desktopId);expect(fresh.frame.controlEpoch).toBeGreaterThan(first.frame.controlEpoch);
  await expect(screen.computer(who,{action:'move',frameId:first.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
 });
 it('owner block survives a service restart and stale control epochs cannot release it',async()=>{
  const runtime=await setup(),status=await screen.monitor(),stopped=await screen.ownerControl({action:'takeover',expectedEpoch:status.controlEpoch});
  await expect(Promise.resolve().then(()=>screen.ownerControl({action:'allow',expectedEpoch:status.controlEpoch}))).rejects.toMatchObject({code:'screen_epoch_conflict'});
  await screen.close();screen=new ShellScreenService(f.db,runtime.options);await screen.initialize();
  const restarted=await screen.monitor();expect(restarted.mode).toBe('blocked');expect(restarted.controlEpoch).not.toBe(stopped.controlEpoch);
  await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toMatchObject({code:'service_unavailable'});
  expect(runtime.counts().creates).toBe(0);
 });
 it('failed owner teardown remains blocked and retains ownership and memory until an explicit successful retry',async()=>{
  const runtime=await setup(),first=await screen.computer(invocation(),{action:'screenshot'});
  vi.mocked(runtime.driver.close).mockRejectedValue(new Error('driver termination unconfirmed'));
  await expect(screen.ownerControl({action:'stop',expectedEpoch:first.frame.controlEpoch})).rejects.toThrow('driver termination unconfirmed');
  const status=await screen.monitor();expect(status.mode).toBe('uncertain');expect(status.cursor).toBeNull();expect(status.image).toBeNull();
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen' AND state='held'`).toHaveLength(1);
  await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toMatchObject({code:'service_unavailable'});
  vi.mocked(runtime.driver.close).mockResolvedValue();await screen.ownerControl({action:'stop',expectedEpoch:status.controlEpoch});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
 });
 it('registers bounded owner viewports without compute and selects focus transitions before latest visible fallback',async()=>{
  const runtime=await setup(),owner=f.ownerId,a=randomUUID(),b=randomUUID();
  expect((await screen.monitor()).viewport).toEqual({width:1280,height:720,source:'default',clientId:null});
  const first=await screen.viewer(owner,{clientId:a,width:1000,height:600,visible:true,focused:true});
  expect(first.viewport).toMatchObject({width:1000,height:600,source:'owner',clientId:a});expect(runtime.counts().creates).toBe(0);
  await screen.viewer(owner,{clientId:b,width:1200,height:700,visible:true,focused:true});
  expect((await screen.viewer(owner,{clientId:a,width:1000,height:600,visible:true,focused:true})).viewport.clientId).toBe(b);
  await screen.viewer(owner,{clientId:b,width:1200,height:700,visible:true,focused:false});
  expect((await screen.monitor()).viewport.clientId).toBe(a);
  await screen.viewer(owner,{clientId:a,width:1000,height:600,visible:true,focused:false});
  expect((await screen.monitor()).viewport.clientId).toBe(a);
  await screen.removeViewer('another-owner',{clientId:a});expect((await screen.monitor()).viewport.clientId).toBe(a);
  await screen.viewer(owner,{clientId:a,width:1000,height:600,visible:false,focused:false});
  expect((await screen.monitor()).viewport.clientId).toBe(b);
  await screen.removeViewer(owner,{clientId:b});expect((await screen.monitor()).viewport.source).toBe('default');
  for(const input of [{width:319,height:600},{width:1000,height:239},{width:3841,height:2160},{width:3840,height:2161}]){
   expect(()=>screen.viewer(owner,{clientId:a,visible:true,focused:true,...input})).toThrow();
  }
  expect(runtime.counts().creates).toBe(0);
 });
 it('uses actual selected dimensions and synchronously fences coordinates while resize is queued',async()=>{
  const runtime=await setup(),who=invocation(),first=await screen.computer(who,{action:'screenshot'}),clientId=randomUUID();
  expect(first.frame).toMatchObject({width:1280,height:720});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),command=vi.mocked(runtime.driver.command),original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>{if(method==='Emulation.setDeviceMetricsOverride'){entered.resolve();await release.promise;}return original(method,params);});
  const resized=screen.viewer(f.ownerId,{clientId,width:800,height:500,visible:true,focused:true});await entered.promise;
  const stale=screen.computer(who,{action:'move',frameId:first.frame.frameId,x:700,y:400});
  const rejected=expect(stale).rejects.toMatchObject({code:'screen_stale_frame'});release.resolve();await resized;await rejected;
  const next=await screen.computer(who,{action:'screenshot'});expect(next.frame).toMatchObject({width:800,height:500});expect(next.frame.controlEpoch).toBeGreaterThan(first.frame.controlEpoch);
  expect(Buffer.from(next.image.data,'base64').readUInt32BE(16)).toBe(800);
  await expect(screen.computer(who,{action:'move',frameId:next.frame.frameId,x:800,y:10})).rejects.toMatchObject({code:'screen_out_of_bounds'});
  await screen.computer(who,{action:'move',frameId:next.frame.frameId,x:799,y:499});
  expect((await screen.monitor()).cursor).toEqual({x:799,y:499});
  await screen.removeViewer(f.ownerId,{clientId});expect((await screen.monitor()).cursor).toBeNull();
  expect((await screen.computer(who,{action:'screenshot'})).frame).toMatchObject({width:1280,height:720});
 });
 it('expires viewer leases back to default without allocating and retains source browser across resize',async()=>{
  const runtime=await setup(),who=invocation(),clientId=randomUUID();
  await screen.viewer(f.ownerId,{clientId,width:3840,height:2160,visible:true,focused:true});
  const first=await screen.computer(who,{action:'screenshot'});expect(first.frame).toMatchObject({width:3840,height:2160});
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+30001);
  try{
   const monitor=await screen.monitor();expect(monitor.viewport).toMatchObject({width:1280,height:720,source:'default'});
   expect(monitor.frame?.desktopId).toBe(first.frame.desktopId);expect(runtime.counts().creates).toBe(1);
   await expect(screen.computer(who,{action:'click',frameId:first.frame.frameId,x:100,y:100})).rejects.toMatchObject({code:'screen_stale_frame'});
  }finally{clock.mockRestore();}
 });
 it('admits external sources without fabricated Main execution while refusing concurrent source replacement',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:vi.fn(async()=>{})},b={connectionId:randomUUID(),assertCurrent:vi.fn(async()=>{})};
  const [one,two]=await Promise.allSettled([screen.externalComputer(a,{action:'screenshot'}),screen.externalComputer(b,{action:'screenshot'})]);
  expect(one.status).toBe('fulfilled');expect(two).toMatchObject({status:'rejected',reason:{code:'screen_source_conflict'}});expect(runtime.counts()).toEqual({creates:1,stops:0});
  if(one.status!=='fulfilled')throw new Error('First external source was not admitted');
  await expect(screen.externalComputer(b,{action:'click',frameId:one.value.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  const latest=await screen.externalComputer(a,{action:'screenshot'});
  await expect(screen.externalComputer(a,{action:'move',frameId:one.value.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  await screen.externalComputer(a,{action:'move',frameId:latest.frame.frameId,x:100,y:100});
  expect((await screen.monitor()).source).toEqual({kind:'external',id:a.connectionId});
  await expect(screen.computer(invocation(),{action:'screenshot'})).rejects.toMatchObject({code:'screen_source_conflict'});
  expect(runtime.counts()).toEqual({creates:1,stops:0});
 });
 it('rejects consequential external input before allocation or frame consumption without accepting caller approval',async()=>{
  const runtime=await setup(),source={connectionId:randomUUID(),assertCurrent:async()=>{}};
  await expect(screen.externalComputer(source,{action:'click',frameId:randomUUID(),x:10,y:10,risk:'payment',summary:'Synthetic consequential input'})).rejects.toMatchObject({code:'screen_owner_approval_required'});
  expect(runtime.counts()).toEqual({creates:0,stops:0});
  const first=await screen.externalComputer(source,{action:'screenshot'});
  await expect(screen.externalComputer(source,{action:'drag',frameId:first.frame.frameId,start:{x:10,y:10},x:20,y:20,risk:'destructive_delete',summary:'Synthetic consequential drag'})).rejects.toMatchObject({code:'screen_owner_approval_required'});
  expect(runtime.driver.command).not.toHaveBeenCalledWith('Input.dispatchMouseEvent',expect.anything());
  const next=await screen.externalComputer(source,{action:'move',frameId:first.frame.frameId,x:30,y:40});
  expect(next.frame.desktopId).toBe(first.frame.desktopId);
 });
 it('does not stop an active foreign source when an aborted or revoked caller requests observation',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}},controller=new AbortController();
  const first=await screen.externalComputer(a,{action:'screenshot'});controller.abort();
  await expect(screen.externalComputer({connectionId:randomUUID(),assertCurrent:async()=>{}},{action:'screenshot'},controller.signal)).rejects.toMatchObject({name:'AbortError'});
  await expect(screen.externalComputer({connectionId:randomUUID(),assertCurrent:async()=>{throw new AppError('revoked','Revoked',403);}},{action:'screenshot'})).rejects.toMatchObject({code:'revoked'});
  const next=await screen.externalComputer(a,{action:'screenshot'});expect(next.frame.desktopId).toBe(first.frame.desktopId);expect(runtime.counts()).toEqual({creates:1,stops:0});
 });
 it.each([new Error('connection record I/O failed'),new AppError('standalone_control_unavailable','Connection record is temporarily unavailable',503)])('preserves another source allocation and actionable frame when its checker fails transiently: %s',async failure=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:vi.fn(async()=>{})},b={connectionId:randomUUID(),assertCurrent:async()=>{}};
  const first=await screen.externalComputer(a,{action:'screenshot'});
  a.assertCurrent.mockRejectedValueOnce(failure);
  await expect(screen.externalComputer(b,{action:'screenshot'})).rejects.toBe(failure);
  expect(runtime.counts()).toEqual({creates:1,stops:0});expect(runtime.driver.close).not.toHaveBeenCalled();expect(runtime.principals.revoke).not.toHaveBeenCalled();
  expect((await screen.monitor()).source).toEqual({kind:'external',id:a.connectionId});
  const next=await screen.externalComputer(a,{action:'move',frameId:first.frame.frameId,x:10,y:10});
  expect(next.frame.desktopId).toBe(first.frame.desktopId);
 });
 it('allows a new source after an expired or revoked source lease and retains no old actionable frame',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:vi.fn(async()=>{})},b={connectionId:randomUUID(),assertCurrent:async()=>{}};
  const first=await screen.externalComputer(a,{action:'screenshot'});
  a.assertCurrent.mockRejectedValue(new AppError('revoked','Revoked',403));await seedComputeCapacity(f.db);
  const next=await screen.externalComputer(b,{action:'screenshot'});expect(next.frame.desktopId).not.toBe(first.frame.desktopId);
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+120001);
  try{
   await seedComputeCapacity(f.db);const last=await screen.externalComputer({connectionId:randomUUID(),assertCurrent:async()=>{}},{action:'screenshot'});
   expect(last.frame.desktopId).not.toBe(next.frame.desktopId);expect(runtime.counts()).toEqual({creates:3,stops:2});
   await expect(screen.externalComputer(b,{action:'click',frameId:next.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  }finally{clock.mockRestore();}
 });
 it('keeps the active source browser on a neutral in-flight resize while invalidating its old frame',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}},first=await screen.externalComputer(a,{action:'screenshot'});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),command=vi.mocked(runtime.driver.command),original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>{if(method==='Input.dispatchMouseEvent'&&params&&'type'in params&&params.type==='mouseMoved'){entered.resolve();await release.promise;}return original(method,params);});
  const moving=screen.externalComputer(a,{action:'move',frameId:first.frame.frameId,x:100,y:100}),rejected=expect(moving).rejects.toMatchObject({code:'screen_authority_revoked'});await entered.promise;
  const resized=screen.viewer(f.ownerId,{clientId:randomUUID(),width:900,height:600,visible:true,focused:true});release.resolve();await rejected;await resized;
  const next=await screen.externalComputer(a,{action:'screenshot'});expect(next.frame.desktopId).toBe(first.frame.desktopId);expect(next.frame).toMatchObject({width:900,height:600});expect(runtime.counts()).toEqual({creates:1,stops:0});
 });
 it('renews an active source principal before expiry without resetting its browser or allocation',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}},first=await screen.externalComputer(a,{action:'screenshot'}),now=Date.now();
  for(const offset of [90000,180000,270000,291000]){
   const clock=vi.spyOn(Date,'now').mockReturnValue(now+offset);
   try{const next=await screen.externalComputer(a,{action:'screenshot'});expect(next.frame.desktopId).toBe(first.frame.desktopId);}finally{clock.mockRestore();}
  }
  expect(runtime.principals.mint).toHaveBeenCalledTimes(2);expect(runtime.driver.setToken).toHaveBeenCalledTimes(1);
  expect(runtime.principals.revoke).toHaveBeenCalledTimes(1);expect(runtime.counts()).toEqual({creates:1,stops:0});
 });
 it('renews browser authority before expiry without waiting for another tool or extending idle ownership',async()=>{
  const runtime=await setup(),source={connectionId:randomUUID(),assertCurrent:async()=>{}};
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
  try{
   const first=await screen.externalComputer(source,{action:'screenshot'});
   for(let step=0;step<2;step++){await vi.advanceTimersByTimeAsync(90000);await screen.externalComputer(source,{action:'screenshot'});}
   await vi.advanceTimersByTimeAsync(119000);
   expect(runtime.principals.mint).toHaveBeenCalledTimes(2);
   expect(runtime.driver.setToken).toHaveBeenCalledTimes(1);
   expect((await screen.monitor()).frame?.desktopId).toBe(first.frame.desktopId);
   expect(runtime.counts()).toEqual({creates:1,stops:0});
   await vi.advanceTimersByTimeAsync(1001);
   expect((await screen.monitor()).mode).toBe('idle');
   expect(runtime.counts()).toEqual({creates:1,stops:1});
   expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
  }finally{vi.useRealTimers();}
 });
 it('drags with actual held-button motion and releases the button before issuing the next frame',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}},first=await screen.externalComputer(a,{action:'screenshot'});
  const next=await screen.externalComputer(a,{action:'drag',frameId:first.frame.frameId,start:{x:100,y:100},x:600,y:400});
  expect(next.receipt.action).toBe('drag');
  expect(runtime.driver.command).toHaveBeenCalledWith('Input.dispatchMouseEvent',expect.objectContaining({type:'mouseMoved',x:600,y:400,buttons:1,button:'left'}));
  expect(runtime.driver.command).toHaveBeenCalledWith('Input.dispatchMouseEvent',{type:'mouseReleased',x:600,y:400,button:'left',buttons:0,clickCount:1});
  expect((await screen.monitor()).cursor).toEqual({x:600,y:400});
 });
 it('releases a resized drag at its last dispatched position instead of the invalidated shared cursor',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}},first=await screen.externalComputer(a,{action:'screenshot'});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),command=vi.mocked(runtime.driver.command),original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>{
   if(method==='Input.dispatchMouseEvent'&&params&&'type'in params&&params.type==='mouseMoved'&&'buttons'in params&&params.buttons===1){entered.resolve();await release.promise;}
   return original(method,params);
  });
  const dragging=screen.externalComputer(a,{action:'drag',frameId:first.frame.frameId,start:{x:100,y:100},x:600,y:400}),rejected=expect(dragging).rejects.toMatchObject({code:'screen_authority_revoked'});
  try{
   await entered.promise;
   const resized=screen.viewer(f.ownerId,{clientId:randomUUID(),width:900,height:600,visible:true,focused:true});release.resolve();await rejected;await resized;
   expect(command).toHaveBeenCalledWith('Input.dispatchMouseEvent',{type:'mouseReleased',x:150,y:130,button:'left',buttons:0,clickCount:1});
   const next=await screen.externalComputer(a,{action:'screenshot'});
   expect(next.frame).toMatchObject({desktopId:first.frame.desktopId,width:900,height:600});expect(runtime.counts()).toEqual({creates:1,stops:0});
   await expect(screen.externalComputer(a,{action:'click',frameId:first.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
  }finally{release.resolve();command.mockImplementation(original);}
 });
 it('aborts a held external command by joining the owned driver and never publishes its pending frame',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}},controller=new AbortController(),first=await screen.externalComputer(a,{action:'screenshot'});
  const entered=Promise.withResolvers<void>(),released=Promise.withResolvers<void>(),command=vi.mocked(runtime.driver.command),original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>{if(method==='Input.insertText'){entered.resolve();await released.promise;}return original(method,params);});
  vi.mocked(runtime.driver.close).mockImplementation(async()=>{released.resolve();});
  const pending=screen.externalComputer(a,{action:'type',frameId:first.frame.frameId,text:'fixture'},controller.signal),rejected=expect(pending).rejects.toMatchObject({name:'AbortError'});
  await entered.promise;controller.abort();await rejected;
  expect(runtime.driver.close).toHaveBeenCalledTimes(1);expect(runtime.counts()).toEqual({creates:1,stops:1});
  expect((await screen.monitor()).frame).toBeNull();
  await expect(screen.externalComputer(a,{action:'move',frameId:first.frame.frameId,x:1,y:1})).rejects.toMatchObject({code:'screen_stale_frame'});
 });
 it('joins cancellation during driver startup and releases its scoped principal and reservation',async()=>{
  const runtime=await setup(),controller=new AbortController(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  vi.mocked(runtime.driver.start).mockImplementation(async()=>{entered.resolve();await release.promise;});
  vi.mocked(runtime.driver.close).mockImplementation(async()=>{release.resolve();});
  const pending=screen.externalComputer({connectionId:randomUUID(),assertCurrent:async()=>{}},{action:'screenshot'},controller.signal),rejected=expect(pending).rejects.toMatchObject({name:'AbortError'});
  await entered.promise;controller.abort();await rejected;
  expect(runtime.principals.revoke).toHaveBeenCalledTimes(1);expect(runtime.driver.close).toHaveBeenCalledTimes(1);expect(runtime.counts()).toEqual({creates:1,stops:1});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
 });
 it('rejects wrong-sized PNGs after resize and joins cleanup instead of issuing coordinate authority',async()=>{
  const runtime=await setup(),a={connectionId:randomUUID(),assertCurrent:async()=>{}};
  await screen.externalComputer(a,{action:'screenshot'});
  const command=vi.mocked(runtime.driver.command),original=command.getMockImplementation()!;
  command.mockImplementation(async(method,params)=>method==='Emulation.setDeviceMetricsOverride'?{}:original(method,params));
  await expect(screen.viewer(f.ownerId,{clientId:randomUUID(),width:800,height:500,visible:true,focused:true})).rejects.toMatchObject({code:'screen_invalid_image'});
  expect(runtime.counts()).toEqual({creates:1,stops:1});expect((await screen.monitor()).frame).toBeNull();
 });
 it('checks private source validity on browser requests without leaking the stored binding marker into public actors',async()=>{
  await setup();
  const principals=new AgentPrincipalService(f.db,f.config.origin),assertCurrent=vi.fn(async()=>{}),actor={kind:'main' as const,id:'external:'+randomUUID()};
  const grant=await principals.mint({actor,purpose:'screen',assertCurrent}),headers=new Headers({authorization:'Bearer '+grant.token});
  expect((await principals.resolve(headers))?.actor).toEqual(actor);
  assertCurrent.mockRejectedValueOnce(new AppError('standalone_control_unavailable','Connection record read failed',503));
  await expect(principals.resolve(headers)).rejects.toMatchObject({code:'standalone_control_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM agent_principals WHERE revoked_at IS NOT NULL`).toHaveLength(0);
  expect((await principals.resolve(headers))?.actor).toEqual(actor);
  assertCurrent.mockRejectedValue(new AppError('revoked','Source capability was revoked',403));
  await expect(principals.resolve(headers)).rejects.toMatchObject({code:'revoked'});
  expect(await f.db.sql`SELECT 1 FROM agent_principals WHERE revoked_at IS NOT NULL`).toHaveLength(1);
  const other=await principals.mint({actor,purpose:'screen',assertCurrent:async()=>{}});
  const restarted=new AgentPrincipalService(f.db,f.config.origin);
  await expect(restarted.resolve(new Headers({authorization:'Bearer '+other.token}))).rejects.toMatchObject({code:'unauthorized'});
 });
 it('central route authorization denies both delegated purposes and enforces real owner CSRF for control',async()=>{
  await setup();const app=Fastify(),principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);
  try{
   principals.install(app);app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
   registerShellScreenRoutes(app,{screen,auth});registerShellRoutes(app,{shell,auth,origin:f.config.origin});
   const password='fixture-'+randomUUID(),account=randomUUID();
   await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${account},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
   for(const purpose of ['tools','screen'] as const){
    const grant=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose}),headers={authorization:'Bearer '+grant.token};
    expect((await app.inject({url:'/api/shell/screen',headers})).statusCode).toBe(403);
    for(const action of ['stop','takeover','allow'])expect((await app.inject({method:'POST',url:'/api/shell/screen/control',headers,payload:{action,expectedEpoch:0}})).statusCode).toBe(403);
    for(const method of ['POST','DELETE'] as const)expect((await app.inject({method,url:'/api/shell/screen/viewer',headers,payload:{clientId:randomUUID(),width:1000,height:600,visible:true,focused:true}})).statusCode).toBe(403);
   }
   expect((await app.inject({url:'/api/shell/screen'})).statusCode).toBe(401);
   const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));
   expect(login.status).toBe(200);
   const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),headers={cookie,host:new URL(f.config.origin).host,origin:f.config.origin};
   const session=await app.inject({url:'/api/shell/session',headers}),status=await app.inject({url:'/api/shell/screen',headers});
   expect(status.statusCode).toBe(200);expect(status.headers['cache-control']).toBe('no-store');
   const viewer={clientId:randomUUID(),width:1000,height:600,visible:true,focused:true},csrfHeaders={...headers,'x-agent-os-csrf':session.json().csrfToken};
   for(const method of ['POST','DELETE'] as const)expect((await app.inject({method,url:'/api/shell/screen/viewer',headers,payload:method==='POST'?viewer:{clientId:viewer.clientId}})).statusCode).toBe(403);
   const published=await app.inject({method:'POST',url:'/api/shell/screen/viewer',headers:csrfHeaders,payload:viewer});
   expect(published.statusCode).toBe(200);expect(published.json().viewport).toMatchObject({width:1000,height:600,clientId:viewer.clientId});expect(published.json().desktopId).toBeNull();
   const removed=await app.inject({method:'DELETE',url:'/api/shell/screen/viewer',headers:csrfHeaders,payload:{clientId:viewer.clientId}});
   expect(removed.statusCode).toBe(200);expect(removed.json().viewport.source).toBe('default');
   const payload={action:'stop',expectedEpoch:status.json().controlEpoch};
   expect((await app.inject({method:'POST',url:'/api/shell/screen/control',headers,payload})).statusCode).toBe(403);
   const stopped=await app.inject({method:'POST',url:'/api/shell/screen/control',headers:{...headers,'x-agent-os-csrf':session.json().csrfToken},payload});
   expect(stopped.statusCode).toBe(200);expect(stopped.json().mode).toBe('blocked');
  }finally{shell.close();await app.close();}
 });
});
