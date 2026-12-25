import {execFileSync,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {accessSync,constants} from 'node:fs';
import {chmod,mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {getPriority,tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {CommandAdmission,commandHostPressure} from '../../apps/control/src/exec-admission.ts';
import {groupLeft,jobRunnerAvailable,readExit,readOutput,readPid,runnerState,spawnUnderRunner,stopRunner} from '../../apps/control/src/native-job-process.ts';
import {execNiceness} from '../../apps/control/src/exec-load.ts';
import {samples} from './secret-samples.ts';
import {redactSecretText} from '../../apps/control/src/secret-patterns.ts';

const binary=resolve(process.env.AGENTOS_TEST_JOB_BINARY??'.build/job-runner/job-runner');
if(process.env.AGENTOS_TEST_JOB_BINARY)accessSync(binary,constants.X_OK);
const variants=[{kind:'Node',path:'node',rssLimit:160*1024},...(jobRunnerAvailable(binary)?[{kind:'Rust',path:binary,rssLimit:16*1024}]:[])];
const disk=process.env.AGENTOS_TEST_JOB_FULL_TMPFS;
async function until<T>(probe:()=>Promise<T|false|null|undefined>,description:string):Promise<T>{
 for(const end=Date.now()+15000;Date.now()<end;await sleep(20)){const result=await probe();if(result)return result;}
 throw new Error('timed out waiting for '+description);
}

describe.each(variants)('$kind job runner protocol',({kind,path,rssLimit})=>{
 let root:string;
 const runners:ChildProcess[]=[];
 beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'aos-jr-'));vi.stubEnv('AGENTOS_TEST_JOB_RUNNER',path);});
 afterEach(async()=>{
  for(const child of runners.splice(0))if(child.pid&&(child.exitCode===null&&child.signalCode===null||groupLeft(child.pid,Date.now()))){
   try{process.kill(-child.pid,'SIGKILL');}catch{}
  }
  vi.unstubAllEnvs();vi.restoreAllMocks();await rm(root,{recursive:true,force:true});
 });
 function job(script:string,{dir=join(root,randomUUID()),keep=true,timeoutMs=15_000,local=false}: {dir?:string;keep?:boolean;timeoutMs?:number;local?:boolean}={}){
  const token=randomUUID(),child=spawnUnderRunner({dir,token,keep,mask:()=>[['custom-fixture-value','<masked>']],releasing:()=>false,started:()=>{}},
   {file:'/bin/sh',args:['-c',script],env:{PATH:'/usr/bin:/bin',MY_FIXTURE:'passed'},cwd:root,stdin:'ignore',timeoutMs,local});
  runners.push(child);
  const closed=once(child,'close') as Promise<[number|null,NodeJS.Signals|null]>;
  let out=0,err=0;const errors:Buffer[]=[];
  child.stdout!.on('data',(c:Buffer)=>out+=c.length);
  child.stderr!.on('data',(c:Buffer)=>{err+=c.length;if(err<64*1024)errors.push(c);});
  return {child,closed,dir,token,out:()=>out,errors:()=>Buffer.concat(errors).toString(),keep:()=>child.stdin!.write('keep\n')};
 }

 it('preserves bytes on stdout, decodes invalid UTF-8 for disk, and uses private files and stdin-only secrets',async()=>{
  const fixture=['DB_PASSWORD="extra fixture words"','Bearer Abc1234567890','abc://demo:fixture-value@localhost/','-----BEGIN PRIVATE KEY-----\nopaque fixture\n-----END PRIVATE KEY-----','ghp_'+('F'.repeat(24)), 'custom-fixture-value'].join('\n');
  const script=`printf '\\342\\202\\254\\377\\303tail\\n'; printf '%s\\n' '${fixture}'; printf '%s\\n' "$MY_FIXTURE"; sleep 0.25`;
  const j=job(script);
  expect(await until(()=>readPid(j.dir),'pid marker')).toBe(j.child.pid);
  expect(await runnerState(j.child.pid!,j.token)).toBe(true);
  if(process.platform==='linux')expect(await readFile('/proc/'+j.child.pid+'/cmdline','utf8')).not.toContain('custom-fixture-value');
  expect(await j.closed).toEqual([0,null]);
  expect(j.out()).toBe(10+Buffer.byteLength(fixture)+1+'passed\n'.length);
  expect(await readOutput(j.dir)).toBe('€��tail\n'+redactSecretText(fixture.replace('custom-fixture-value','<masked>'))+'\npassed\n');
  expect((await stat(j.dir)).mode&0o777).toBe(0o700);
  for(const name of ['pid.json','output.txt','exit.json'])expect((await stat(join(j.dir,name))).mode&0o777).toBe(0o600);
 });

 it('matches the shared secret shapes without hiding ordinary output',async()=>{
  const fixture=[...Object.values(samples),'rk_live_'+'F'.repeat(20),'whsec_'+'K'.repeat(24),'ya29.'+'x'.repeat(24),
   'aos_'+'a2a_'+'a'.repeat(12)+'_'+'z'.repeat(24),'aos_'+'api_'+'a'.repeat(12),
   'AKIA'+'F'.repeat(16),'AIza'+'x'.repeat(32),'xoxb-'+'F'.repeat(15),
   'SG.'+'a'.repeat(16)+'.'+'b'.repeat(20),'SHA-256: '+'fc'.repeat(32),
   'A token-shaped run: '+('aB7'.repeat(16)), 'eyJ'+'a'.repeat(8)+'.'+'b'.repeat(8)+'.'+'c'.repeat(6),
   'Token: received from the server after login','token = getpass()','max_tokens=4096000',
   'password: Optional[str] = None','git sha 3f786850e387550fdab836ed7e6dc881de23001b',
  ].join('\n')+'\n';
  await writeFile(join(root,'fixture.txt'),fixture);
  const j=job('cat fixture.txt');expect(await j.closed).toEqual([0,null]);
  expect(await readOutput(j.dir)).toBe(redactSecretText(fixture));
 });

 it('never saves a value the shared patterns mask (generated assignments, seeded)',async()=>{
  let seed=20261225;const next=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed/0x7fffffff;},pick=<T>(list:readonly T[])=>list[Math.floor(next()*list.length)]!;
  const names=['PASS'+'WORD','db_pass'+'word','api_'+'key','API-'+'KEY','x-auth-'+'token','client_'+'secret','service.sec'+'ret','private_'+'key','AUTH','tok'+'en_v2','access'+'Key'];
  const heads=['','$','${','$$','@','@@','%','/','~','../','.','..','*','***','-','_','{{','$(','your','<','a://','x','7','1.2.3.','!','#','+','='];
  const inner=['$','@','://','/',':','.','%','!','#','*','-','_','+','=','~','^','?','|','é','한'],alnum='abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const lines:{line:string;value:string}[]=[];
  for(let n=0;n<4000;n++){
   let value=pick(heads);for(let i=0,size=6+Math.floor(next()*16);i<size;i++)value+=next()<0.12?pick(inner):alnum[Math.floor(next()*alnum.length)]!;
   const quote=pick(['','"',"'"]),name=pick(names),before=pick(['','export ','  ','{"a":1, ','--','?x=1&','- ','set ']);
   lines.push({line:before+(next()<0.2?'"'+name+'"':name)+pick(['=',': ',':',' = ',':=','= '])+quote+value+quote+pick(['','',' ',';',', "b":2}',' # note']),value});
  }
  await writeFile(join(root,'generated.txt'),lines.map(item=>item.line).join('\n')+'\n');
  const j=job('cat generated.txt');expect(await j.closed).toEqual([0,null]);
  const saved=(await readOutput(j.dir))!.split('\n');expect(saved).toHaveLength(lines.length+1);
  const masked=lines.map((item,index)=>({...item,index})).filter(item=>!redactSecretText(item.line).includes(item.value));
  expect(masked.length).toBeGreaterThan(1500);
  expect(masked.filter(item=>saved[item.index]!.includes(item.value)).map(item=>item.line)).toEqual([]);
 },30_000);

 it('streams 100 MiB while bounding runner RSS and persisted output',async()=>{
  const j=job('printf "HEAD\\n"; head -c 104857600 /dev/zero; printf "\\nLAST-LINE\\n"; sleep 0.3');
  let peak=0;
  const sample=async()=>{
   if(process.platform!=='linux')return;
   const status=await readFile('/proc/'+j.child.pid+'/status','utf8').catch(()=>'');
   peak=Math.max(peak,Number(/^VmHWM:\s+(\d+)/m.exec(status)?.[1]??0));
  };
  const measurements=setInterval(()=>void sample(),25);
  try{expect(await j.closed).toEqual([0,null]);}finally{clearInterval(measurements);}
  expect(j.out()).toBe(104857600+'HEAD\n\nLAST-LINE\n'.length);
  if(process.platform==='linux'){expect(peak).toBeGreaterThan(0);expect(peak).toBeLessThan(rssLimit);}
  const text=await readOutput(j.dir);
  expect(text.startsWith('HEAD\n')).toBe(true);
  expect(text).toContain('[... output omitted ...]');
  expect(text.endsWith('LAST-LINE\n')).toBe(true);
  expect(Buffer.byteLength(text)).toBeLessThan(257*1024);
 },30_000);

 it('reads output after the original shell exits and keeps its actual exit status',async()=>{
  const j=job('(sleep 0.2; printf "after-parent\\n"; printf "stderr-too\\n" >&2) & exit 23');
  expect(await j.closed).toEqual([23,null]);
  expect(j.out()).toBe('after-parent\n'.length);
  expect(j.errors()).toBe('stderr-too\n');
  expect(await readOutput(j.dir)).toContain('after-parent\n');
  expect(await readOutput(j.dir)).toContain('stderr-too\n');
  expect(await readExit(j.dir)).toMatchObject({code:23,signal:null,timedOut:false});
 });

 it('times out and kills a TERM-resistant grandchild still holding the pipes after the shell exits',async()=>{
  const j=job('(trap "" TERM; printf "%s\\n" "$PPID" >/dev/null; while :; do sleep 1; done) & echo $!; exit 0',{timeoutMs:200});
  expect(await j.closed).toEqual([null,'SIGKILL']);
  const pid=Number((await readOutput(j.dir)).trim());expect(pid).toBeGreaterThan(1);
  expect(await readExit(j.dir)).toMatchObject({code:null,signal:'SIGKILL',timedOut:true});
  if(process.platform==='linux')await until(async()=>{
   const status=await readFile('/proc/'+pid+'/status','utf8').catch(()=>'');
   return !status||/^State:\s+Z/m.test(status);
  },'grandchild dead');
 },15_000);

 it('recognizes a runner and cancels its process group, preserving cutoff and signal',async()=>{
  const j=job('echo before-cancel; sleep 30');
  await until(async()=>(await readOutput(j.dir)).includes('before-cancel'),'snapshot');
  expect(await stopRunner(j.child.pid!,j.token+'wrong')).toBe(false);
  expect(await stopRunner(j.child.pid!,j.token)).toBe(true);
  expect(await j.closed).toEqual([null,'SIGTERM']);
  expect(await readExit(j.dir)).toMatchObject({code:null,signal:'SIGTERM',timedOut:false,cutOff:true});
 });

 it('recovers a foreground keep message and handles concurrent jobs independently',async()=>{
  const jobs=Array.from({length:12},(_,i)=>job(`sleep 0.3; echo job-${i}`,{keep:false}));
  for(const j of jobs)j.keep();
  await Promise.all(jobs.map(async(j,i)=>{
   expect(await until(()=>readPid(j.dir),'keep marker')).toBe(j.child.pid);
   j.child.stdin!.end();j.child.stdout!.destroy();j.child.stderr!.destroy();
   expect(await j.closed).toEqual([0,null]);
   expect(await readOutput(j.dir)).toBe(`job-${i}\n`);
  }));
 },30_000);

 it('records again although a killed runner left its temporary files in the job folder',async()=>{
  const dir=join(root,'again');await mkdir(dir,{mode:0o700});
  for(const name of ['pid.json','output.txt','exit.json'])await writeFile(join(dir,'.'+name+'.tmp'),'half');
  const j=job('echo again',{dir});expect(await j.closed).toEqual([0,null]);
  expect(await readPid(dir)).toBe(j.child.pid);expect(await readOutput(dir)).toBe('again\n');expect(await readExit(dir)).toMatchObject({code:0});
 });

 it('leaves a pid marker but not a result after SIGKILL of only the runner',async()=>{
  const startedAt=Date.now();
  const j=job('echo before-crash; sleep 30');
  expect(await until(()=>readPid(j.dir),'pid marker')).toBe(j.child.pid);
  await until(async()=>(await readOutput(j.dir)).includes('before-crash'),'snapshot');
  expect(j.child.kill('SIGKILL')).toBe(true);
  expect(await j.closed).toEqual([null,'SIGKILL']);
  expect(await readExit(j.dir)).toBeNull();
  expect(await runnerState(j.child.pid!,j.token)).toBe(false);
  expect(groupLeft(j.child.pid!,startedAt)).toBe(true);
 });

 it('lowers local priority before the shell inherits it',async()=>{
  const j=job('echo $$; sleep 30',{local:true});
  const pid=await until(async()=>Number((await readOutput(j.dir)).trim())||false,'shell pid');
  expect(getPriority(j.child.pid!)).toBeGreaterThanOrEqual(execNiceness);
  expect(getPriority(pid)).toBe(getPriority(j.child.pid!));
  expect(await stopRunner(j.child.pid!,j.token)).toBe(true);
  await j.closed;
 });

 it('finds an unregistered local runner and reserves its slot',async()=>{
  // No trackLocalCommand call: this is the situation when the predecessor launched it.
  vi.spyOn(commandHostPressure,'read').mockResolvedValue(false);
  const j=job('sleep 30',{local:true});
  await until(()=>readPid(j.dir),'local runner');
  const oldScan=execFileSync('/usr/bin/pgrep',['-f',String.raw`native-job-runner\.mjs .* --aos-local$`],{encoding:'utf8'});
  expect(oldScan.trim().split(/\s+/).map(Number)).toContain(j.child.pid);
  const abort=new AbortController();
  const seen:string[]=[];
  const admission=new CommandAdmission(undefined,()=>1,100);
  const waiting=expect(admission.wait(abort.signal,note=>seen.push(note))).rejects.toMatchObject({name:'AbortError'});
  try{await until(async()=>seen.some(note=>note.includes('slots occupied')),'occupied slot');}
  finally{abort.abort();}
  await waiting;
 },20_000);

 it.skipIf(!disk)('keeps running through ENOSPC and does not publish a partial snapshot',async()=>{
  const base=await mkdtemp(join(disk!,'job-'));
  try{
   // Leave three pages: pid + exit fit; even an early output snapshot cannot fit.
   await writeFile(join(base,'filler'),Buffer.alloc(116*1024));
   const j=job('head -c 300000 /dev/zero; printf "complete\\n"',{dir:join(base,'job')});
   expect(await j.closed).toEqual([0,null]);
   expect(j.out()).toBe(300000+'complete\n'.length);
   expect(j.errors(),kind).toMatch(/no space left on device|ENOSPC/i);
   expect(await readOutput(j.dir)).toBe('');
   expect(await readExit(j.dir)).toMatchObject({code:0,signal:null,timedOut:false});
  }finally{await rm(base,{recursive:true,force:true});}
 });
});

it('uses the Node fallback for missing, non-executable, or unlaunchable binaries and warns once per Control',async()=>{
 const root=await mkdtemp(join(tmpdir(),'aos-fallback-'));
 try{
  const src=join(root,'apps/control/src'),path=join(root,'.build/job-runner/job-runner');
  await mkdir(src,{recursive:true});await mkdir(join(root,'.build/job-runner'),{recursive:true});
  // Replicate just the relative install path, not the caller's actual .build directory.
  await writeFile(join(root,'package.json'),'{"type":"module"}');
  await writeFile(join(src,'native-job-process.ts'),(await readFile(new URL('../../apps/control/src/native-job-process.ts',import.meta.url),'utf8'))
   .replace("from '@agent-os/contracts/npm-package'",'from '+JSON.stringify(import.meta.resolve('@agent-os/contracts/npm-package')))
   .replace("from './exec-load.ts'",'from '+JSON.stringify(new URL('../../apps/control/src/exec-load.ts',import.meta.url).href)));
  await writeFile(join(src,'native-job-runner.mjs'),await readFile(new URL('../../apps/control/src/native-job-runner.mjs',import.meta.url)));
  for(const mode of ['missing','non-executable','unlaunchable']){
   if(mode!=='missing')await writeFile(path,'#!/nonexistent-agentos-fixture\n');
   if(mode!=='missing')await chmod(path,mode==='non-executable'?0o600:0o700);
   const output=execFileSync(process.execPath,['--input-type=module','-e',`
    import {spawnUnderRunner} from ${JSON.stringify('file://'+join(src,'native-job-process.ts'))};
    import {once} from 'node:events';
    const warnings=[];process.on('warning',event=>warnings.push(event.code));
    for(let i=0;i<2;i++){
     const p=spawnUnderRunner({dir:${JSON.stringify(root)},token:'fixture',keep:false,mask:()=>[]},
      {file:'/bin/sh',args:['-c','echo fallback'],env:{},stdin:'ignore',timeoutMs:1000});
     p.stdout.pipe(process.stdout,{end:false});
     const [code]=await once(p,'close');if(code!==0)process.exit(1);
    }
    console.log(JSON.stringify(warnings));
   `],{encoding:'utf8',env:{...process.env,NODE_ENV:'production'},stdio:['ignore','pipe','pipe']});
   expect(output,mode).toBe('fallback\nfallback\n["AGENTOS_JOB_RUNNER_FALLBACK"]\n');
  }
 }finally{await rm(root,{recursive:true,force:true});}
},15_000);
