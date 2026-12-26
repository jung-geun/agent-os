import {expect,it} from 'vitest';
import {admissionCandidate,CommandAdmission,cpuSaturated,groupUsage,heavySlots,lightCommand,occupied,sampledGroups} from '../../apps/control/src/exec-admission.ts';
const gb=1024**3;
it('reserves local slots based on both RAM and cores, subject to bounded owner override',()=>{
 expect(heavySlots(8,8*gb,'')).toBe(1);expect(heavySlots(8,32*gb,'')).toBe(2);expect(heavySlots(8,8*gb,'3')).toBe(3);expect(heavySlots(2,2*gb,'999')).toBe(1);
 expect(admissionCandidate(true)).toBe(true);expect(admissionCandidate(false)).toBe(false);expect(admissionCandidate(false,120001)).toBe(true);
});
it('uses a recent host CPU delta; falls back to load only for absent or stale observations',()=>{
 const first={at:0,idle:40,total:100};expect(cpuSaturated(first,undefined,9,8)).toBe(true);
 expect(cpuSaturated({at:3000,idle:50,total:200},first,0,8)).toBe(true);
 expect(cpuSaturated({at:3000,idle:51,total:200},first,99,8)).toBe(false);
 expect(cpuSaturated({at:30000,idle:50,total:200},first,0,8)).toBe(false);
});
it('measures sustained process group CPU or RSS; unrelated processes and released groups cannot take slots',()=>{
 const roots=new Set([101,103,105]),sample=(at:number,rows:string)=>({at,busy:false,groups:groupUsage(rows,roots)});
 const a=sample(0,'101 00:01 100\n101 00:04 230\n103 1-00:00:00 410000\n105 00:00 50');
 const b=sample(3000,'101 00:03 200\n101 00:04 210\n103 1-00:00:00 410000\n105 00:00 20\n106 00:30 900000');
 expect(occupied(b,a)).toBe(2);expect(occupied(b,undefined)).toBe(3);expect(occupied(sample(6000,''),b)).toBe(0);
});
it('does not invent an empty machine when ps is missing; a known group remains a probe',()=>{
 const roots=new Set([123]),sample=(at:number,rows:string|null)=>({at,groups:sampledGroups(rows,roots),busy:false});
 const missed=sample(3000,null);expect(occupied(missed,sample(0,'123 0:00 200'))).toBe(1);
 expect(occupied(sample(6000,null),missed)).toBe(1);expect(occupied(sample(6000,'123 0:00 200'),missed)).toBe(1);
 expect(occupied(sample(6000,''),missed)).toBe(0);
});
it('queues in order under pressure, reserves during startup, cancellation needs no slot',async()=>{
 let busy=true;const notes:string[]=[],gate=new CommandAdmission(async()=>({at:performance.now(),busy,groups:new Map()}),()=>1,5);
 const first=gate.wait(undefined,n=>notes.push(n)),c=new AbortController(),second=gate.wait(c.signal),third=gate.wait();
 c.abort();await expect(second).rejects.toThrow();expect(notes).toContain('Waiting: local CPU or memory pressure');busy=false;
 const started=await first;let next=false;void third.then(()=>next=true);await new Promise(r=>setTimeout(r,20));expect(next).toBe(false);
 started();(await third)();expect(notes.at(-1)).toBe('');
});

it('shows waiting command identity only while live; status omits shell text',async()=>{
 const {observeLocal,commandSummary,localCommands}=await import('../../apps/control/src/exec-observation.ts');
 const link={identity:{sessionId:'s1',runId:'r1',jobId:'j-123456',mask:(s:string)=>s.replace('sensitive','[masked]')}} as import('../../apps/control/src/native-job-process.ts').ExecLink;
 const o=observeLocal(link,'echo sensitive')!;try{o.wait('Waiting: test');const view=await localCommands();expect(view.commands).toContainEqual({sessionId:'s1',runId:'r1',jobId:'j-123456',state:'Waiting: test',command:'echo [masked]',cpuPercent:null,rssBytes:null});expect(commandSummary(view)).toContain('s1 / j-123456');expect(commandSummary(view)).not.toContain('echo');}finally{o.close();}
 expect((await localCommands()).commands).toEqual([]);
});

it('serializes two Control generations in the same private home through launcher startup',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');const root=await mkdtemp(join(tmpdir(),'exec-admit-'));
 const gate=()=>new CommandAdmission(async()=>({at:performance.now(),groups:new Map(),busy:false}),()=>1,10);
 try{const release=await gate().wait(undefined,undefined,root),waiting=Promise.withResolvers<void>();let started=false;
  const second=gate().wait(undefined,n=>{if(n.includes('another Control'))waiting.resolve();},root).then(r=>{started=true;r();});await waiting.promise;expect(started).toBe(false);release();await second;
 }finally{await rm(root,{recursive:true,force:true});}
});

it('a slot that is never freed does not hold the queue for ever: the oldest command starts after the longest wait, one at a time',async()=>{
 const limits={maxWaitMs:80,overdueGapMs:120,cpuWaitMs:10_000};
 for(const reading of [{busy:false,groups:new Map([[7,{cpu:0,rss:gb}]])},{busy:true,groups:new Map()}]){
  const gate=new CommandAdmission(async()=>({at:performance.now(),...reading}),()=>1,5,limits),begin=performance.now(),at:number[]=[];
  const starts=[gate.wait(),gate.wait()].map(async(ticket,index)=>{const release=await ticket;at[index]=performance.now()-begin;release();});
  await new Promise(r=>setTimeout(r,40));expect(at).toEqual([]);
  await Promise.all(starts);expect(at[0]).toBeGreaterThanOrEqual(79);expect(at[1]!-at[0]!).toBeGreaterThanOrEqual(115);
 }
});

it('a busy CPU alone holds a command only briefly; a taken slot or short memory holds it on',async()=>{
 const limits={maxWaitMs:60_000,overdueGapMs:60_000,cpuWaitMs:60};
 const started=async(busy:boolean|'cpu',slots:number)=>{
  const gate=new CommandAdmission(async()=>({at:performance.now(),busy,groups:new Map()}),()=>slots,5,limits),stop=new AbortController(),at=performance.now();
  const timer=setTimeout(()=>stop.abort(new Error('still waiting')),400);
  try{(await gate.wait(stop.signal))();return performance.now()-at;}catch{return null;}finally{clearTimeout(timer);}
 };
 const waited=await started('cpu',1);expect(waited).not.toBeNull();expect(waited!).toBeGreaterThanOrEqual(55);
 expect(await started('cpu',0)).toBeNull();expect(await started(true,1)).toBeNull();expect(await started(false,1)).toBeLessThan(55);
});

it('starts a command although the lease between generations cannot be taken (its folder is missing)',async()=>{
 const gate=new CommandAdmission(async()=>({at:performance.now(),busy:false,groups:new Map()}),()=>1,5);
 (await gate.wait(AbortSignal.timeout(2000),undefined,'/nonexistent/agentos-private'))();
});

it('work on another computer and plain waiting take no slot; whatever is not plainly that does',()=>{
 for(const command of ["ssh neo 'cd x; pnpm test $(cat list)'",'sleep 90; ssh vps "tail -3 status" 2>&1 | grep -c ok','A=1 ssh -o X=y vps uptime && echo done'])expect(lightCommand(command),command).toBe(true);
 for(const command of ['pnpm test','ssh neo true; pnpm build','echo $(pnpm build)','echo "$(pnpm build)"','echo `make`','for i in 1 2; do ssh a b; done','bash x.sh','cat <<E\nE','ssh a "unclosed',''])expect(lightCommand(command),command).toBe(false);
});
