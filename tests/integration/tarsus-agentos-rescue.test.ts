import {createHash} from 'node:crypto';
import {execFile,execFileSync,fork,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer,type Server} from 'node:http';
import {mkdir,mkdtemp,readFile,readlink,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,relative,resolve} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {installRescue,main,withUpdateLock} from '../../scripts/rescue-runtime.mjs';
import {watchRescueInstall} from '../../scripts/agentos-cli/rescue-ready.ts';

// All commands run on a fake package in a temporary home; no real service, settings or executable is touched.
const scripts=resolve(import.meta.dirname,'../../scripts'),name='@agentos-ai/agentos';
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const platform=process.platform+'-'+process.arch,old='0.1.61',bad='0.1.62',good='0.1.63';
const asset=(v:string)=>'agentos-'+v+'-'+platform+'.tar.gz';
const pkg=(prefix:string)=>join(prefix,'lib','node_modules',name);
type Behavior='ready'|'bad'|'ordinary';
const launcherBody=(version:string,behavior:Behavior)=>`import {writeFileSync,unlinkSync,appendFileSync,existsSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {join} from 'node:path';
const home=process.env.AGENT_OS_HOME,command=process.argv[2],file=n=>join(home,'private',n);
appendFileSync(file('calls'),${JSON.stringify(version)}+' '+String(command)+'\n');
if(command==='tui'&&process.argv[3]==='oops')process.exit(2);
if(command==='down'){writeFileSync(file('operator-paused'),'down');try{unlinkSync(file('ready'));}catch{}}
if(command==='up'||command==='restart'){
 try{unlinkSync(file('operator-paused'));}catch{}
 if(process.env.TARSUS_MIGRATE==='1'){writeFileSync(file('agent-os.db'),'migrated');writeFileSync(file('agent-os.db-wal'),'migrated WAL');writeFileSync(file('agent-os.db-journal'),'new journal');}
 if(process.env.TARSUS_BUSY==='1'){writeFileSync(file('tarsus-busy'),'started');const limit=Date.now()+10_000;while(!existsSync(file('tarsus-exit'))&&Date.now()<limit)await sleep(25);}
 if('${behavior}'==='ready'&&!process.env.TARSUS_NO_HEALTH)writeFileSync(file('ready'),'${version}');
 if('${behavior}'==='bad'){if('${version}'!=='${old}')writeFileSync(file('agent-os.db'),'changed');process.exit(process.env.AGENTOS_RESCUE_BOOT==='1'?78:0);}
 if('${behavior}'==='ordinary')process.exit(1);
}`.replace("+'\n'", "+'\\n'");
async function fixture(prefix:string,version:string,behavior:Behavior,tools=false){
 const root=pkg(prefix);await mkdir(join(root,'bin'),{recursive:true});await mkdir(join(root,'scripts'));
 const launcher=launcherBody(version,behavior),info=JSON.stringify({name,version}),files:Record<string,string>={'bin/agentos.mjs':sha(launcher)};
 await writeFile(join(root,'bin','agentos.mjs'),launcher);await writeFile(join(root,'package.json'),info);
 if(tools)for(const file of ['rescue-runtime.mjs','rescue-launcher.sh']){const content=await readFile(join(scripts,file));await writeFile(join(root,'scripts',file),content);files['scripts/'+file]=sha(content);}
 await writeFile(join(root,'manifest.json'),JSON.stringify({format:'agentos-package/1',name,version,packageJson:sha(info),files}));
 await writeFile(join(prefix,'bundle.json'),JSON.stringify({format:'agentos-bundle/1',name,version,platform}));
 return root;
}

describe('independent release rescue',()=>{
 let base:string,server:Server,home:string,root:string,latest:string,url:string,port:number,launcher:string,env:NodeJS.ProcessEnv,badSum:boolean;
 let requests:string[],out:string[],assets:Map<string,Buffer>;
 const initialTarget=()=>relative(home,root);
 const paths=()=>requests.filter(p=>p.endsWith('.tar.gz'));
 const start=(args:string[],options:Parameters<typeof main>[1]={})=>main(args,{env,tty:false,healthMs:80,io:text=>out.push(text),...options});
 const runLauncher=(args:string[])=>new Promise<{code:number;stderr:string}>(done=>execFile(launcher,args,{env},(error,_stdout,stderr)=>done({code:error?Number(error.code):0,stderr})));
 beforeEach(async()=>{
  base=await realpath(await mkdtemp(join(tmpdir(),'tarsus-agentos-rescue-')));home=join(base,'AgentOS home');launcher=join(base,'user','.local','bin','agentos');
  requests=[];out=[];assets=new Map();latest=good;badSum=false;
  await mkdir(join(home,'private'),{recursive:true});await mkdir(join(home,'update'));
  root=await fixture(join(home,'releases',old),old,'bad',true);
  await symlink(initialTarget(),join(home,'current'));await writeFile(join(home,'private','agent-os.db'),'original');
  await writeFile(join(home,'update','state.json'),JSON.stringify({current:old,successfulRuns:[old,'0.1.60']}));
  for(const [version,behavior] of [[old,'ready'],[bad,'bad'],[good,'ready']] as const){
   const folder=join(base,'fixtures','v'+version),archive=join(base,asset(version));
   await fixture(folder,version,behavior,version!==old);
   execFileSync('tar',['-czf',archive,'-C',dirname(folder),'v'+version],{env:{...process.env,COPYFILE_DISABLE:'1'}});
   assets.set(version,await readFile(archive));
  }
  server=createServer((req,res)=>{void (async()=>{
   const path=req.url??'';requests.push(path);
   const send=(status:number,body:Buffer|string)=>{res.writeHead(status,{'content-length':Buffer.byteLength(body)});res.end(body);};
   if(path==='/health/ready')return send(await readFile(join(home,'private','ready')).then(()=>200,()=>503),'{}');
   if(path.includes('/repos/example/agentos/releases/')){
    const version=path.endsWith('/latest')?latest:path.split('/v').at(-1)!,bytes=assets.get(version);
    if(!bytes)return send(404,'{}');
    const info=(file:string,size:number)=>({name:file,size,url:url+'/'+version+'/'+file,browser_download_url:url+'/'+version+'/'+file});
    return send(200,JSON.stringify({tag_name:'v'+version,assets:[info(asset(version),bytes.length),info('SHA256SUMS',64)]}));
   }
   const [,version,file]=path.split('/'),bytes=assets.get(version!);
   if(bytes&&file==='SHA256SUMS')return send(200,(badSum?'0'.repeat(64):sha(bytes))+' *'+asset(version!)+'\n');
   if(bytes&&file===asset(version!)) return send(200,bytes);
   return send(404,'');
  })().catch(()=>res.destroy());});
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  port=(server.address() as {port:number}).port;url='http://127.0.0.1:'+port;
  await writeFile(join(home,'private','config.json'),JSON.stringify({controlPort:port}));
  env={HOME:join(base,'user'),AGENT_OS_HOME:home,PATH:dirname(process.execPath)+':/usr/bin:/bin',AGENTOS_RELEASE_REPO:'example/agentos',AGENTOS_GITHUB_API:url};
  expect(await installRescue({home,root,env,launcher,seed:true})).toBe(true);
 });
 afterEach(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await rm(base,{force:true,recursive:true});});

 // Pause the actual standalone process at an on-disk operation, not at an injected production callback.
 const crash=async(point:string,command='rescue',extra:NodeJS.ProcessEnv={})=>{
  const preloader=join(base,'tarsus-crash.mjs');
  await writeFile(preloader,`import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
const home=process.env.AGENT_OS_HOME,point=process.env.TARSUS_POINT, journal=join(home,'rescue','interrupted.json');
const rename=fs.rename,fetch=globalThis.fetch;
const pause=async()=>{process.send('checkpoint');await new Promise(done=>process.once('message',done));};
const read=async()=>JSON.parse(await fs.readFile(journal,'utf8'));
fs.rename=async(from,to)=>{
 await rename(from,to);
 if(to===journal){
  const j=await read();
  if(point===j.phase)await pause();
  if(point==='live-candidate'&&j.phase==='candidate-started'){
   const timer=setInterval(async()=>{if(await fs.stat(join(home,'private','tarsus-busy')).then(()=>true,()=>false)){clearInterval(timer);await pause();}},20);
  }
 }
 if(point==='gap-old-prefix'&&to.endsWith('/replaced-release')||point==='gap-new-prefix'&&from.startsWith(join(home,'releases','.rescue-'))||
    point==='gap-link'&&to===join(home,'current')||point==='gap-restore'&&from.includes('/private/agent-os.db.rescue-'))await pause();
};
syncBuiltinESMExports();
globalThis.fetch=async(url,options)=>{
 if(point==='after-candidate-up'&&String(url).endsWith('/health/ready')&&await read().then(j=>j.phase==='candidate-started',()=>false))await pause();
 return fetch(url,options);
};`);
  const child=fork(join(home,'rescue','rescue.mjs'),[command],{env:{...env,...extra,TARSUS_POINT:point},execArgv:['--import',preloader],silent:true});
  let stderr='';child.stderr?.on('data',chunk=>{stderr+=String(chunk);});child.stdout?.resume();
  await new Promise<void>((done,reject)=>{
   const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error(point+' timed out: '+stderr));},6_000);
   let reached=false;
   child.on('message',message=>{if(message==='checkpoint'){reached=true;child.kill('SIGKILL');}});
   child.once('error',error=>{clearTimeout(timer);reject(error);});
   child.once('exit',(code,signal)=>{
    clearTimeout(timer);
    if(reached&&signal==='SIGKILL')done();else reject(new Error(point+' exited '+code+'/'+signal+': '+stderr));
   });
  });
 };
 const db=(suffix='')=>join(home,'private','agent-os.db'+suffix);
 const interrupted=()=>join(home,'rescue','interrupted.json');
 const journal=async()=>JSON.parse(await readFile(interrupted(),'utf8')) as {phase:string;work:string;child?:{pid:number}};
 const expectExited=async(pid:number)=>{
  await expect.poll(()=>{
   try{return execFileSync('/bin/ps',['-p',String(pid),'-o','state='],{stdio:['ignore','pipe','ignore']}).toString().trim();}catch{return '';}
  },{timeout:2_000}).toMatch(/^(?:Z|$)/);
 };
 const damaged='tarsus-original damaged launcher';
 const damage=()=>writeFile(join(root,'bin','agentos.mjs'),damaged);
 const stops=async()=>await readFile(join(home,'private','calls'),'utf8').then(text=>text.split('\n').filter(line=>line.endsWith(' down')).length,()=>0);

 it.each([
  ['prepared','up'],['snapshot-complete','restart'],['old-prefix-moved','tui'],['new-prefix-in-place','rescue'],
  ['link-changed','up'],['candidate-started','restart'],['after-candidate-up','up'],
  ['gap-old-prefix','up'],['gap-new-prefix','up'],['gap-link','up'],
 ] as const)('SIGKILL at %s undoes the switch and %s repairs the home',async(point,command)=>{
  latest=old;await damage();await writeFile(db('-wal'),'original WAL');await writeFile(db('-shm'),'original SHM');
  await crash(point,'rescue',{TARSUS_MIGRATE:'1',TARSUS_NO_HEALTH:'1'});
  const j=await journal(),work=join(home,'rescue',j.work),started=point==='after-candidate-up';
  if(point==='candidate-started'&&j.child)await expectExited(j.child.pid);
  if(started)expect(await readFile(db(),'utf8')).toBe('migrated');
  if(j.phase!=='candidate-started')await writeFile(db(),'no candidate wrote this');
  latest=good;
  expect(await start([command],{tty:command==='tui'}),out.join('\n')).toBe(0);
  expect(await readFile(join(root,'bin','agentos.mjs'),'utf8')).toBe(damaged);
  expect(await readlink(join(home,'current'))).toBe(relative(home,pkg(join(home,'releases',good))));
  expect(await readFile(db(),'utf8')).toBe(j.phase==='candidate-started'?'original':'no candidate wrote this');
  expect(await readFile(db('-wal'),'utf8')).toBe('original WAL');expect(await readFile(db('-shm'),'utf8')).toBe('original SHM');
  if(started){
   expect(await readFile(join(work,'failed-database','agent-os.db'),'utf8')).toBe('migrated');
   expect(await readFile(join(work,'failed-database','agent-os.db-journal'),'utf8')).toBe('new journal');
   await expect(readFile(db('-journal'))).rejects.toMatchObject({code:'ENOENT'});
  }
  await expect(readFile(interrupted())).rejects.toMatchObject({code:'ENOENT'});
  expect(await start(['up'])).toBe(0);expect(paths()).toHaveLength(2);
 });
 it('SIGKILL after acceptance finalizes state, retaining the candidate and its DB even after the service exits',async()=>{
  await crash('accepted','rescue',{TARSUS_MIGRATE:'1'});
  expect((await journal()).phase).toBe('accepted');await rm(join(home,'private','ready'));
  expect(await start(['up']),out.join('\n')).toBe(0);
  expect(await readlink(join(home,'current'))).toContain(good);
  expect(await readFile(db(),'utf8')).toBe('migrated');
  expect(JSON.parse(await readFile(join(home,'update','state.json'),'utf8'))).toMatchObject({current:good,successfulRuns:[good,old,'0.1.60']});
  await expect(readFile(interrupted())).rejects.toMatchObject({code:'ENOENT'});
  expect(await start(['up'])).toBe(0);expect(paths()).toHaveLength(1);
 });
 it('accepts a healthy candidate with a matching live Control identity after SIGKILL',async()=>{
  await crash('after-candidate-up','rescue',{TARSUS_MIGRATE:'1'});
  const entry=join(home,'current','apps','control','src','tarsus-control.mjs');
  await mkdir(dirname(entry),{recursive:true});await writeFile(entry,'setInterval(()=>{},1000);');
  const child=spawn(process.execPath,[entry,home],{env,stdio:'ignore'});
  await once(child,'spawn');
  try{
   const pid=child.pid!,ps=(field:string)=>execFileSync('/bin/ps',['-p',String(pid),'-o',field],{env:{...env,LANG:'C',LC_ALL:'C'}}).toString().trim();
   const proc=process.platform==='linux'?await readFile('/proc/'+pid+'/stat','utf8'):null;
   const started=proc?'boot+'+proc.slice(proc.lastIndexOf(')')+2).trim().split(/\s+/)[19]:ps('lstart=');
   await writeFile(join(home,'private','control-process.json'),JSON.stringify({home,entry,pid,started,command:ps('command=')}));
   expect(await start(['rescue']),out.join('\n')).toBe(0);
   expect(out.join('\n')).toContain('중단된 복구 완료');expect(await stops()).toBe(0);
   expect(await readFile(db(),'utf8')).toBe('migrated');expect(await readlink(join(home,'current'))).toContain(good);
   await expect(readFile(interrupted())).rejects.toMatchObject({code:'ENOENT'});
   expect(await start(['up'])).toBe(0);expect(paths()).toHaveLength(1);
  }finally{const exit=once(child,'exit');child.kill('SIGKILL');await exit;}
 });
 it('rolls back again safely after SIGKILL while restoring the database',async()=>{
  await crash('after-candidate-up','rescue',{TARSUS_MIGRATE:'1',TARSUS_NO_HEALTH:'1'});
  const j=await journal();await crash('gap-restore','up');
  expect(await readlink(join(home,'current'))).toBe(initialTarget());expect(await readFile(db(),'utf8')).toBe('original');
  expect(await start(['up']),out.join('\n')).toBe(0);expect(paths()).toHaveLength(2);
  expect(await readFile(join(home,'rescue',j.work,'failed-database','agent-os.db'),'utf8')).toBe('migrated');
  expect(await readFile(db(),'utf8')).toBe('original');expect(await start(['up'])).toBe(0);
 });
 it('a truncated journal refuses starts, preserves data, and directs update to rescue',async()=>{
  await writeFile(interrupted(),'{"format":1,"phase":');
  for(const [args,tty] of [[['up'],false],[['restart'],false],[['tui'],true],[['rescue'],false]] as const){
   expect(await start([...args],{tty})).toBe(1);expect(out.at(-1)).toContain(interrupted());
  }
  expect(await start(['update'])).toBe(1);expect(out.at(-1)).toContain('agentos rescue');
  expect(await readlink(join(home,'current'))).toBe(initialTarget());expect(await readFile(db(),'utf8')).toBe('original');
  expect(await readFile(interrupted(),'utf8')).toBe('{"format":1,"phase":');expect(requests).toEqual([]);
 });
 it('a live writer belonging to another install blocks the rollback even if readiness answers',async()=>{
  await crash('after-candidate-up','rescue',{TARSUS_MIGRATE:'1'});
  const record=join(home,'private','control-process.json'),before=await readFile(interrupted(),'utf8');
  await writeFile(record,JSON.stringify({pid:process.pid,home:base,entry:join(base,'foreign','apps','control','src','main.js')}));
  expect(await start(['up'])).toBe(1);expect(out.at(-1)).toContain('agentos down --home');expect(out.at(-1)).toContain('agentos rescue --home');
  expect(await readFile(interrupted(),'utf8')).toBe(before);expect(await readFile(db(),'utf8')).toBe('migrated');
  expect(await readlink(join(home,'current'))).toContain(good);expect(await stops()).toBe(0);expect(paths()).toHaveLength(1);
 });
 it('tarsus-rescue-router-lease: does not restore the DB while a supervisor router is still alive',async()=>{
  await crash('after-candidate-up','rescue',{TARSUS_MIGRATE:'1',TARSUS_NO_HEALTH:'1'});
  const before=await readFile(interrupted(),'utf8');
  const record=join(home,'private','supervisor-router-process.json');
  await writeFile(record,JSON.stringify({pid:process.pid,home,entry:join(root,'scripts','supervisor-runner.ts')}));
  expect(await start(['up'])).toBe(1);
  // The refused rollback only records which probe it ran (child); phase, links and the DB copy stay as they were.
  const kept=(text:string)=>{const {child:_,...rest}=JSON.parse(text) as Record<string,unknown>;return rest;};
  expect(kept(await readFile(interrupted(),'utf8'))).toEqual(kept(before));
  expect(await readFile(db(),'utf8')).toBe('migrated');
  expect(await readlink(join(home,'current'))).toContain(good);
 });
 it('an orphaned candidate CLI that is still writing blocks rollback until it exits',async()=>{
  await crash('live-candidate','rescue',{TARSUS_MIGRATE:'1',TARSUS_NO_HEALTH:'1',TARSUS_BUSY:'1'});
  const {child}=await journal();expect(child).toBeDefined();
  try{
   expect(await start(['up'])).toBe(1);expect(out.at(-1)).toContain('agentos down --home');
   expect(await readFile(db(),'utf8')).toBe('migrated');expect(await readlink(join(home,'current'))).toContain(good);
  }finally{await writeFile(join(home,'private','tarsus-exit'),'');await expectExited(child!.pid);}
  expect(await start(['up']),out.join('\n')).toBe(0);expect(await readFile(db(),'utf8')).toBe('original');expect(paths()).toHaveLength(2);
 });
 it('an explicit down after an interruption also survives reconciliation',async()=>{
  await crash('after-candidate-up','rescue',{TARSUS_MIGRATE:'1'});
  expect(await start(['down']),out.join('\n')).toBe(0);
  expect(await start(['tui'],{tty:true}),out.join('\n')).toBe(0);
  expect(await readFile(join(home,'private','operator-paused'),'utf8')).toBe('down');
  expect(await readFile(db(),'utf8')).toBe('original');expect(await readlink(join(home,'current'))).toBe(initialTarget());
  expect(paths()).toHaveLength(1);
 });
 it('an operator pause predating the crash survives reconciliation when opening the TUI',async()=>{
  const pause=join(home,'private','operator-paused');await writeFile(pause,'tarsus deliberate pause\n');
  await crash('link-changed');expect(await start(['tui'],{tty:true}),out.join('\n')).toBe(0);
  expect(await readFile(pause,'utf8')).toBe('tarsus deliberate pause\n');expect(await readlink(join(home,'current'))).toBe(initialTarget());
  expect(await readFile(db(),'utf8')).toBe('original');expect(paths()).toHaveLength(1);await expect(readFile(interrupted())).rejects.toMatchObject({code:'ENOENT'});
 });

 it('the installer can seed rescue through the current symlink',async()=>{
  await rm(join(home,'rescue'),{recursive:true});await rm(launcher);
  const cli=join(home,'current','scripts','rescue-runtime.mjs');
  await new Promise<void>((done,reject)=>execFile(process.execPath,[cli,'--install-launcher',home,launcher],{env},error=>error?reject(error):done()));
  expect(await readFile(launcher,'utf8')).toContain('independent rescue v1');
  expect(await readFile(join(home,'rescue','rescue.mjs'),'utf8')).toContain('Do not import anything from a release');
 });
 it('the shell launcher rescues a corrupt launcher.mjs and runs the newer release',async()=>{
  await writeFile(join(root,'bin','agentos.mjs'),'this is not JavaScript');
  const result=await runLauncher(['up']);
  expect(result.code,result.stderr).toBe(0);expect(paths()).toHaveLength(1);
  expect(await readlink(join(home,'current'))).toContain(good);
  expect(await readFile(join(home,'rescue','last.json'),'utf8')).toContain('복구 완료');
 });
 it.each(['missing','dangling'] as const)('agentos rescue works with %s current',async kind=>{
  if(kind==='missing')await rm(join(home,'current'));else await rm(root,{recursive:true});
  expect(await start(['rescue'])).toBe(0);expect(await readlink(join(home,'current'))).toContain(good);
 });
 it('failed candidate readiness restores the link and database, skips the bad version twice, and tries the next',async()=>{
  latest=bad;
  expect(await start(['up'])).not.toBe(0);expect(out.join(' ')).toContain('헬스 확인');
  expect(await readlink(join(home,'current'))).toBe(initialTarget());
  expect(await readFile(join(home,'private','agent-os.db'),'utf8')).toBe('original');
  expect(await start(['up'])).not.toBe(0);expect(paths()).toHaveLength(1);
  expect(await start(['rescue'])).not.toBe(0);expect(paths()).toHaveLength(2);
  expect(await start(['rescue'])).not.toBe(0);expect(out.join(' ')).toContain('두 번 실패');expect(paths()).toHaveLength(2);
  latest=good;expect(await start(['up'])).toBe(0);expect(paths()).toHaveLength(3);
 });
 it('when no release is newer, offers a kept version but does not switch intact files or DB',async()=>{
  latest=old;expect(await start(['restart'])).not.toBe(0);
  expect(out.join(' ')).toContain('더 새 버전이 없고');expect(out.join(' ')).toContain('agentos update rollback --version 0.1.60');
  expect(paths()).toHaveLength(0);expect(await readlink(join(home,'current'))).toBe(initialTarget());
 });
 it('when no release is newer, repairs damaged files with a verified copy of the same version',async()=>{
  latest=old;await writeFile(join(root,'bin','agentos.mjs'),'bad');
  expect(await start(['rescue'])).toBe(0);expect(paths()).toHaveLength(1);
  expect(await readlink(join(home,'current'))).toBe(initialTarget());
  expect(await readFile(join(home,'private','ready'),'utf8')).toBe(old);
 });
 it('a checksum mismatch changes neither current nor database',async()=>{
  badSum=true;expect(await start(['rescue'])).not.toBe(0);
  expect(out.join(' ')).toContain('SHA256SUMS 체크섬이 다릅니다');
  expect(await readlink(join(home,'current'))).toBe(initialTarget());
  expect(await readFile(join(home,'private','agent-os.db'),'utf8')).toBe('original');
 });
 it('full disk says how much is needed before any archive download',async()=>{
  expect(await start(['rescue'],{space:async()=>1024})).not.toBe(0);
  expect(out.join(' ')).toMatch(/디스크 공간 부족: \d+ MB 필요/);expect(paths()).toHaveLength(0);
 });
 it('concurrent starts share the normal update lock and download only once',async()=>{
  await rm(join(home,'current'));
  await withUpdateLock(home,async()=>{expect(await start(['up'])).not.toBe(0);expect(requests).toEqual([]);});
  const statuses=await Promise.all([start(['up']),start(['up']),start(['rescue'])]);
  expect(statuses.filter(code=>code===0)).toHaveLength(1);expect(paths()).toHaveLength(1);
 });
 it('usage error, ordinary exit 1, and TUI after down do not look for a rescue update',async()=>{
  await rm(join(home,'releases',old),{recursive:true});await fixture(join(home,'releases',old),old,'ordinary');
  expect(await start(['up'])).toBe(1);
  expect(await start(['tui','oops'],{tty:true})).toBe(2);
  expect(await start(['down'])).toBe(0);
  expect(await start([],{tty:true})).toBe(0);expect(requests).toHaveLength(0);
 });
 it('an expected Control that is gone triggers rescue on TUI entry, not a fresh or slow start',async()=>{
  expect(await start(['tui'],{tty:true})).toBe(0);expect(paths()).toHaveLength(0);
  const owner=join(home,'private','supervisor-process.json'),entry=join(home,'current','scripts','agent-os.js');
  await writeFile(owner,JSON.stringify({pid:process.pid,entry,home}));
  expect(await start(['tui'],{tty:true})).toBe(0);expect(paths()).toHaveLength(0);
  await writeFile(owner,JSON.stringify({pid:2147483647,entry,home}));
  expect(await start(['tui','settings'],{tty:true})).toBe(0);expect(paths()).toHaveLength(1);
  expect(await readFile(join(home,'private','calls'),'utf8')).toContain(good+' tui');
 });
 it.each(['0.1.60','0.1.61'])('a %s-style successful update replaces only the marked launcher after health',async from=>{
  await rm(join(home,'rescue'),{recursive:true});
  const oldLauncher=`#!/bin/sh\n# agentos-install-launcher: legacy\nhome=\${AGENT_OS_HOME:-'${home}'}\n`;
  const custom=join(base,'custom','agentos');await mkdir(dirname(custom));await writeFile(custom,'owner script');
  await writeFile(launcher,oldLauncher);
  const next=await fixture(join(home,'releases',good),good,'ready',true);
  await rm(join(home,'current'));await symlink(relative(home,next),join(home,'current'));
  // Simulate the readiness and state written by the legacy updater, not the new updater's callback.
  await writeFile(join(home,'update','state.json'),JSON.stringify({current:good,successfulRuns:[good,from]}));
  await writeFile(join(home,'private','ready'),good);
  const saved=process.env.AGENTOS_BIN_DIR,oldPath=process.env.PATH;
  process.env.AGENTOS_BIN_DIR=dirname(launcher);process.env.PATH=dirname(custom)+':'+oldPath;
  try{await watchRescueInstall(home,next,port);}finally{
   if(saved===undefined)delete process.env.AGENTOS_BIN_DIR;else process.env.AGENTOS_BIN_DIR=saved;
   if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath;
  }
  expect(await readFile(launcher,'utf8')).toContain('independent rescue v1');
  expect(await readFile(join(home,'rescue','rescue.mjs'),'utf8')).toContain('Do not import anything from a release');
  expect(await readFile(custom,'utf8')).toBe('owner script');
 });
});
