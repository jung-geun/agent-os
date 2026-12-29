// Copied verbatim to <home>/rescue/rescue.mjs. Do not import anything from a release.
import {execFile,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {appendFile,copyFile,link,lstat,mkdir,mkdtemp,open,readFile,readlink,realpath,rename,rm,stat,statfs,symlink,unlink,writeFile} from 'node:fs/promises';
import {basename,delimiter,dirname,join,relative,resolve,sep} from 'node:path';
import {homedir} from 'node:os';
import {pipeline} from 'node:stream/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs,promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';

const MiB=1024**2, startupFailure=78, marker='# agentos-install-launcher:';
const releases=home=>join(home,'releases'), rescueDir=home=>join(home,'rescue'), updateDir=home=>join(home,'update');
const priv=(home,file)=>join(home,'private',file);
const current=home=>join(home,'current'), releaseRoot=(home,version,name)=>join(releases(home),version,'lib','node_modules',name);
const dbFiles=['agent-os.db','agent-os.db-wal','agent-os.db-shm','agent-os.db-journal'];
const journalPath=home=>join(rescueDir(home),'interrupted.json');
const phases=['prepared','snapshot-complete','old-prefix-moved','new-prefix-in-place','link-changed','candidate-started','accepted'];
const reached=(j,phase)=>phases.indexOf(j.phase)>=phases.indexOf(phase);
const ps=promisify(execFile);
const validVersion=v=>typeof v==='string'&&v.length<=80&&/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
const validName=v=>typeof v==='string'&&/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_-][a-z0-9_.-]*$/.test(v);
const json=async path=>{try{return JSON.parse(await readFile(path,'utf8'));}catch{return null;}};
const exists=path=>lstat(path).then(()=>true,()=>false);
const alive=pid=>{if(!Number.isSafeInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
const digest=async(path,algorithm='sha256',encoding='hex')=>{const hash=createHash(algorithm);for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest(encoding);};
const matchHash=async(path,expected)=>typeof expected==='string'&&/^[a-f0-9]{64}$/.test(expected)&&await digest(path).then(hash=>hash===expected,()=>false);
const shellQuote=text=>"'"+text.replaceAll("'","'\\''")+"'";
const stamp=()=>new Date().toISOString();
class Refusal extends Error {}

async function sync(path){const file=await open(path,'r');try{await file.sync();}finally{await file.close();}}
async function move(from,to){
 await rename(from,to);await sync(dirname(to));
 if(dirname(from)!==dirname(to))await sync(dirname(from));
}
async function atomic(path,content,mode=0o600){
 const tmp=path+'.'+randomUUID()+'.tmp';
 try{await writeFile(tmp,content,{flag:'wx',mode});await sync(tmp);await move(tmp,path);}finally{await unlink(tmp).catch(()=>{});}
}
const writeJson=(path,value)=>atomic(path,JSON.stringify(value)+'\n');
async function remove(path){await unlink(path).catch(error=>{if(error.code!=='ENOENT')throw error;});await sync(dirname(path));}
async function setCurrent(home,target){
 if(target===null)return remove(current(home));
 const tmp=current(home)+'.rescue-'+randomUUID();
 try{await symlink(target,tmp);await move(tmp,current(home));}finally{await unlink(tmp).catch(()=>{});}
}

// Compatible with the 0.1.60/61 PID file. Never read an owner file that hasn't been written yet.
export async function withUpdateLock(home,work){
 const dir=updateDir(home),path=join(dir,'update.lock');
 await mkdir(dir,{recursive:true,mode:0o700});
 const owner=path+'.'+randomUUID()+'.tmp';
 await writeFile(owner,String(process.pid),{flag:'wx',mode:0o600});
 try{
  try{await link(owner,path);}
  catch(error){
   if(error.code!=='EEXIST')throw error;
   const reap=path+'.reap',busy=()=>new Refusal('다른 agentos update 또는 복구가 진행 중입니다.');
   const held=Number(await readFile(path,'utf8').catch(()=>''));
   if(alive(held))throw busy();
   try{await link(owner,reap);}catch(problem){if(problem.code==='EEXIST')throw busy();throw problem;}
   try{
    const observed=Number(await readFile(path,'utf8').catch(()=>''));
    if(alive(observed))throw busy();
    if(observed===held)await unlink(path).catch(error=>{if(error.code!=='ENOENT')throw error;});
    try{await link(owner,path);}catch(problem){if(problem.code==='EEXIST')throw busy();throw problem;}
   }finally{await unlink(reap).catch(()=>{});}
  }
 }finally{await unlink(owner).catch(()=>{});}
 try{return await work();}finally{await unlink(path).catch(()=>{});}
}
const lockHeld=async home=>alive(Number(await readFile(join(updateDir(home),'update.lock'),'utf8').catch(()=>'')));

export function sumFor(sums,name){
 for(const line of sums.split('\n')){
  const match=/^([a-f0-9]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
  if(match&&match[2]===name)return match[1].toLowerCase();
 }
 return null;
}

// Initial setup may seed; replacements are called only after readiness. Publish the standalone file before the shell wrapper.
export async function installRescue({home,root,env=process.env,launcher,seed=false}){
 home=await realpath(home);root=await realpath(root);
 if(await realpath(current(home)).catch(()=>null)!==root)return false;
 const parts=relative(releases(home),root).split(sep),version=parts[0],name=parts.slice(3).join('/');
 if(!validVersion(version)||parts[1]!=='lib'||parts[2]!=='node_modules'||!validName(name)) return false;
 const file=join(root,'scripts','rescue-runtime.mjs'),template=join(root,'scripts','rescue-launcher.sh');
 const source=await readFile(file).catch(()=>null),shell=await readFile(template,'utf8').catch(()=>null);
 if(!source||!shell)return false;
 const dir=rescueDir(home),program=join(dir,'rescue.mjs'),inventory=join(dir,'install.json');
 const bundle=await exists(join(releases(home),version,'bundle.json'));
 await mkdir(dir,{recursive:true,mode:0o700});
 const existing=await json(inventory);
 if(seed&&(existing?.version&&existing.version!==version||await exists(program)&&!existing)) return false;
 if(!seed||!await exists(program)){
  const currentCopy=await readFile(program).catch(()=>null);
  if(!currentCopy?.equals(source))await atomic(program,source);
 }
 const pinnedLauncher=launcher?resolve(launcher):existing?.launcher;
 if(existing?.version!==version||existing?.bundle!==bundle||existing?.name!==name||existing?.launcher!==pinnedLauncher)await writeJson(inventory,{version,name,bundle,...pinnedLauncher?{launcher:pinnedLauncher}:{}});
 const user=env.HOME??homedir();
 const candidates=new Set([...(pinnedLauncher?[pinnedLauncher]:[]),...(env.AGENTOS_BIN_DIR?[resolve(env.AGENTOS_BIN_DIR,'agentos')]:[]),join(user,'.local','bin','agentos'),...(env.PATH??'').split(delimiter).filter(path=>path.startsWith('/')).map(path=>join(path,'agentos'))]);
 const text=shell.replace('@AGENTOS_HOME@',()=>shellQuote(home));
 for(const path of candidates){
  const info=await lstat(path).catch(()=>null);
  if(info){
   if(!info.isFile()||info.uid!==process.getuid?.())continue;
   const old=(await readFile(path,'utf8').catch(()=>''));
   if(!old.split('\n').some(line=>line.startsWith(marker))||!old.split('\n').includes('home=${AGENT_OS_HOME:-'+shellQuote(home)+'}'))continue;
   if(text===old)continue;
  }else if(!launcher||resolve(launcher)!==path)continue;
  await mkdir(dirname(path),{recursive:true});
  await atomic(path,text,0o755);
 }
 return true;
}

function semver(a,b){
 const split=v=>v.split('+')[0].split(/-(.*)/,2),[ac,ap]=split(a),[bc,bp]=split(b);
 const an=ac.split('.'),bn=bc.split('.');
 for(let i=0;i<3;i++){const x=BigInt(an[i]),y=BigInt(bn[i]);if(x!==y)return x>y?1:-1;}
 if(!ap||!bp)return Number(!ap)-Number(!bp);
 const ax=ap.split('.'),bx=bp.split('.');
 for(let i=0;i<Math.min(ax.length,bx.length);i++){
  const x=ax[i],y=bx[i],xn=/^\d+$/.test(x),yn=/^\d+$/.test(y);
  if(x===y)continue;
  if(xn&&yn){if(BigInt(x)!==BigInt(y)) return BigInt(x)>BigInt(y)?1:-1;continue;}
  return xn!==yn?xn?-1:1:x>y?1:-1;
 }
 return ax.length-bx.length;
}

async function describeInstall(home){
 const saved=await json(join(rescueDir(home),'install.json')),state=await json(join(updateDir(home),'state.json'))??{};
 const oldLink=await readlink(current(home)).catch(()=>null);
 if(oldLink===null&&await exists(current(home)))throw new Refusal('current가 AgentOS 릴리스 링크가 아니어서 그대로 둡니다.');
 const expect=oldLink?resolve(home,oldLink):null,parts=expect?relative(releases(home),expect).split(sep):[];
 if(expect&&(!validVersion(parts[0])||parts[1]!=='lib'||parts[2]!=='node_modules'||!validName(parts.slice(3).join('/'))))throw new Refusal('current가 이 홈의 릴리스가 아니어서 그대로 둡니다.');
 const version=parts[0]??state.current??saved?.version,name=parts.length?parts.slice(3).join('/'):saved?.name;
 if(!validVersion(version)||!validName(name))throw new Refusal('이 홈의 설치 버전 또는 패키지를 확인할 수 없습니다. install.sh를 사용하세요.');
 const root=await realpath(current(home)).catch(()=>null),expected=releaseRoot(home,version,name);
 if(root&&root!==expected)throw new Refusal('current가 다른 설치를 가리킵니다.');
 const bundle=await exists(join(releases(home),version,'bundle.json'))||Boolean(state.registry?.startsWith?.('github:')||saved?.bundle&&saved.name===name);
 return {version,name,bundle,state,root,oldLink};
}
async function manifestOk(root,install,all=false){
 if(!root)return false;
 const m=await json(join(root,'manifest.json'));
 if(m?.format!=='agentos-package/1'||m.name!==install.name||m.version!==install.version||!m.files||!await matchHash(join(root,'package.json'),m.packageJson)) return false;
 const paths=['bin/agentos.mjs',...(m.files['scripts/agentos.js']?['scripts/agentos.js']:m.files['scripts/agentos.ts']?['scripts/agentos.ts']:[])];
 for(const path of all?[...new Set([...paths,...Object.keys(m.files)])]:paths){
  if(!path||path.split('/').some(part=>!part||part==='.'||part==='..')||!await matchHash(join(root,path),m.files[path])) return false;
 }
 return true;
}

async function fetchOk(url,init,ms){
 const response=await fetch(url,{...init,signal:AbortSignal.timeout(ms)}).catch(()=>null);
 if(!response?.ok)throw new Refusal('릴리스 출처에 연결하지 못했습니다.');
 return response;
}
async function bundleTarget(env,version){
 const repo=(env.AGENTOS_RELEASE_REPO??'').trim()||'jung-geun/agent-os',base=new URL((env.AGENTOS_GITHUB_API??'').trim()||'https://api.github.com');
 if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)||!['http:','https:'].includes(base.protocol))throw new Refusal('릴리스 출처 설정을 확인하세요.');
 const token=(env.GH_TOKEN||env.GITHUB_TOKEN||'').trim(),auth=/^[A-Za-z0-9_.-]{1,400}$/.test(token);
 const headers=(accept,api)=>({accept,'x-github-api-version':'2022-11-28','user-agent':'agentos-update',...api&&auth?{authorization:'Bearer '+token}:{}});
 const endpoint=base.href.replace(/\/+$/,'')+'/repos/'+repo+'/releases/';
 const release=await (await fetchOk(endpoint+(version?'tags/v'+encodeURIComponent(version):'latest'),{headers:headers('application/vnd.github+json',true)},4_000)).json();
 const found=release.tag_name?.slice(1);
 if(release.draft||release.prerelease&&!version||!release.tag_name?.startsWith('v')||!validVersion(found)||version&&found!==version)throw new Refusal('설치할 수 없는 릴리스입니다.');
 const platform=process.platform+'-'+process.arch;
 if(!['darwin-arm64','linux-arm64','linux-x64'].includes(platform))throw new Refusal('이 기계용 릴리스 번들이 없습니다.');
 const name='agentos-'+found+'-'+platform+'.tar.gz';
 const asset=release.assets?.find(x=>x.name===name),sums=release.assets?.find(x=>x.name==='SHA256SUMS');
 if(!asset||!sums)throw new Refusal('릴리스에 이 기계용 번들 또는 SHA256SUMS가 없습니다.');
 const urlOf=asset=>{
  const url=new URL(auth?asset.url:asset.browser_download_url);
  // Bearer credentials go only to the configured API host; fetch drops them on cross-origin redirects.
  if(!['http:','https:'].includes(url.protocol)||auth&&url.origin!==base.origin)throw new Refusal('릴리스 파일 주소가 출처와 맞지 않습니다.');
  return url;
 };
 const request={headers:headers('application/octet-stream',auth)};
 return {version:found,name,size:asset.size,url:urlOf(asset),request,async checksum(){
  const expected=sumFor(await (await fetchOk(urlOf(sums),request,10_000)).text(),name);
  if(!expected)throw new Refusal('SHA256SUMS에 이 번들의 체크섬이 없습니다.');
  return async file=>{if(!await matchHash(file,expected))throw new Refusal('SHA256SUMS 체크섬이 다릅니다. 받은 파일은 쓰지 않았습니다.');};
 }};
}
async function npmTarget(install,env,channel,version){
 const remembered=typeof install.state.registry==='string'&&!install.state.registry.startsWith('github:')?install.state.registry:null;
 const npm=env.AGENTOS_NPM??'npm';
 const registry=new URL(env.AGENTOS_NPM_REGISTRY||env.npm_config_registry||remembered||'https://registry.npmjs.org/');
 if(!['http:','https:'].includes(registry.protocol))throw new Refusal('npm 레지스트리 설정을 확인하세요.');
 const url=registry.href.replace(/\/+$/,'')+'/'+install.name.replaceAll('/','%2f');
 const data=await (await fetchOk(url,{headers:{accept:'application/json'}},4_000)).json();
 const found=version??data['dist-tags']?.[channel==='beta'?'beta':'latest'],dist=data.versions?.[found]?.dist;
 if(!validVersion(found)||!dist?.tarball||!(dist.integrity||dist.shasum))throw new Refusal('검증할 수 있는 npm 릴리스가 없습니다.');
 const tarball=new URL(dist.tarball);
 if(!['http:','https:'].includes(tarball.protocol))throw new Refusal('npm 릴리스 파일 주소가 올바르지 않습니다.');
 return {version:found,name:'release.tgz',url:tarball,npm,registry:registry.href,async checksum(){return async file=>{
  const entries=typeof dist.integrity==='string'?dist.integrity.trim().split(/\s+/).map(item=>/^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)/.exec(item)).filter(Boolean):[];
  if(dist.integrity&&!(await Promise.all(entries.map(async([,algo,sri])=>await digest(file,algo,'base64')===sri))).some(Boolean)||dist.shasum&&await digest(file,'sha1')!==String(dist.shasum).toLowerCase())throw new Refusal('npm 무결성 값이 다릅니다. 받은 파일은 쓰지 않았습니다.');
 };}};
}

const mb=n=>Math.ceil(n/MiB)+' MB';
async function ensureSpace(home,compressed,space){
 let db=0;
 for(const file of dbFiles)db+=(await stat(priv(home,file)).catch(()=>null))?.size??0;
 // Archive, extraction/installed dependencies, both sides of a DB snapshot. Never prune to make room.
 const needed=256*MiB+5*(Number.isSafeInteger(compressed)&&compressed>0?compressed:128*MiB)+2*db;
 for(const path of [home,releases(home),rescueDir(home)]){
  const free=await space(path);
  if(free<needed)throw new Refusal('디스크 공간 부족: '+mb(needed)+' 필요, '+mb(free)+' 남음. 데이터를 지우지 않았습니다.');
 }
}
const freeSpace=async path=>{const {bavail,bsize}=await statfs(path);return bavail*bsize;};

const killGroup=(child,signal)=>{if(child.pid)try{process.kill(-child.pid,signal);}catch{};};
// The CLI can outlive a killed rescue. It cannot touch services until its PID is durable.
const gateImport='data:text/javascript,'+encodeURIComponent(`await new Promise(done=>{
 process.once('disconnect',()=>process.exit(1));
 process.once('message',()=>{process.removeAllListeners('disconnect');process.disconnect();done();});
});`);
function cli(home,root,args,{env,show=false,ms=0,boot=false,entry='bin/agentos.mjs',gate}={}){
 return new Promise((done,reject)=>{
  const child=spawn(process.execPath,[...gate?['--import',gateImport]:[],join(root,entry),...args],{detached:!show,stdio:gate?[...show?['inherit','inherit','inherit']:['ignore','ignore','ignore'],'ipc']:show?'inherit':'ignore',env:{...env,AGENT_OS_HOME:home,AGENTOS_CLI_ROOT:root,AGENTOS_LAUNCHER_HOP:'1',AGENTOS_RESCUE_BOOT:boot?'1':''}});
  let timedOut=false,pending;
  const signalChild=signal=>show?child.kill(signal):killGroup(child,signal);
  const timer=ms?setTimeout(()=>{timedOut=true;signalChild('SIGKILL');},ms):null;
  const finish=(code,signal)=>{if(timer)clearTimeout(timer);void Promise.resolve(pending).then(error=>error?reject(error):done({code,signal,timedOut}));};
  if(gate)child.once('spawn',()=>{pending=gate(child.pid).then(()=>{
   if(child.connected)child.send('go',error=>{if(error)signalChild('SIGTERM');});
  }).catch(error=>{signalChild('SIGKILL');return error;});});
  child.once('error',()=>finish(127,null));child.once('close',(code,signal)=>finish(code??1,signal));
  const interrupt=()=>signalChild('SIGINT'),terminate=()=>signalChild('SIGTERM');
  process.on('SIGINT',interrupt);process.on('SIGTERM',terminate);
  child.once('close',()=>{process.off('SIGINT',interrupt);process.off('SIGTERM',terminate);});
 });
}
function run(program,args,env,ms){
 return new Promise(done=>{
  const child=spawn(program,args,{detached:true,stdio:'ignore',env});
  const timer=setTimeout(()=>killGroup(child,'SIGKILL'),ms);
  child.once('error',()=>{clearTimeout(timer);done(false);});child.once('close',code=>{clearTimeout(timer);done(code===0);});
 });
}
async function records(home,strict=false){
 const read=file=>strict?readFile(priv(home,file),'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT')return null;throw error;}):json(priv(home,file));
 // The detached router owns the supervisor lease even while no supervisor child exists.
 const rows=await Promise.all(['control','supervisor','host-bridge','supervisor-router'].map(async kind=>({kind,...await read(kind+'-process.json')})));
 const gen=await read('generations.json');
 return [...rows,...[gen?.active,...(Array.isArray(gen?.draining)?gen.draining:[])].filter(Boolean).map(row=>({...row,kind:'generation'}))];
}
async function ready(home,ms=800){
 const config=await json(priv(home,'config.json')),port=config?.controlPort??4310;
 if(!config||!Number.isInteger(port)||port<1||port>65535) return false;
 return await fetch('http://127.0.0.1:'+port+'/health/ready',{signal:AbortSignal.timeout(ms),redirect:'error'}).then(response=>response.ok,()=>false);
}
const paused=home=>exists(priv(home,'operator-paused'));
const ownership=(home,row)=>row.home===home&&typeof row.entry==='string'&&[current(home),releases(home)].some(path=>row.entry.startsWith(path+sep));
async function noWriters(home,{foreground=false}={}){
 const rows=(await records(home,true)).filter(row=>alive(row.pid));
 if(!rows.length){const lease=await stat(priv(home,'supervisor.lock')).catch(()=>null);return !lease||Date.now()-lease.mtimeMs>30_000;}
 if(!foreground||rows.some(row=>row.kind!=='supervisor'||row.supervision==='standalone'||!ownership(home,row))) return false;
 const state=await json(priv(home,'supervisor-state.json'));
 return await paused(home)&&rows.every(row=>state?.paused&&state.pid===row.pid&&state.started===row.started);
}

async function snapshot(home,work){
 const files=[];
 for(const file of dbFiles){
  const source=priv(home,file),info=await onDisk(source);
  if(!info)continue;
  if(!info.isFile())throw journalProblem(home);
  const dest=join(work,file);await copyFile(source,dest);await sync(dest);files.push(file);
 }
 await sync(work);
 return files;
}
async function restore(home,work,files,replaced){
 const aside=join(work,'failed-database');await mkdir(aside,{recursive:true,mode:0o700});
 if(!(await onDisk(aside))?.isDirectory())throw journalProblem(home);
 await sync(work);
 for(const file of dbFiles){
  const path=priv(home,file),saved=join(aside,file);
  // Once in the aside directory, the failed candidate's files are never overwritten on retry.
  if(replaced.includes(file)&&!await onDisk(saved))await move(path,saved);
  if(files.includes(file)&&!await exists(path)){
   const temporary=path+'.rescue-'+randomUUID();
   await copyFile(join(work,file),temporary);await sync(temporary);await move(temporary,path);
  }
 }
}

// Used only when the release parser cannot run. A malformed start command is not a recovery request.
function startCommand(args,tty){
 try{
  const {values,positionals,tokens}=parseArgs({args,allowPositionals:true,tokens:true,options:{home:{type:'string'},graceful:{type:'boolean'},wait:{type:'string'},'no-resume':{type:'boolean'},yes:{type:'boolean'},confirm:{type:'boolean'},json:{type:'boolean'},'stop-active':{type:'boolean'}}});
  if(tokens.some(token=>token.kind==='option'&&token.name==='home'&&(!token.value||token.value.startsWith('-')))) return null;
  const [command,...rest]=positionals,options=Object.keys(values).filter(key=>key!=='home');
  if(command==='rescue'&&!rest.length&&!options.length)return command;
  if(command==='up'&&!rest.length&&!options.length)return command;
  if(command==='down'&&!rest.length&&options.every(key=>key==='stop-active'))return command;
  if(command==='restart'&&!rest.length&&(values.wait===undefined||values.graceful&&/^\d+$/.test(values.wait)&&Number(values.wait)<=3600)) return command;
  if(tty&&!options.length&&(!command||command==='tui'&&rest.length<=1&&(!rest.length||['chat','setup','settings','status','models'].includes(rest[0])))) return 'tui';
 }catch{}
 return null;
}

async function result(home,text,io){
 const line=stamp()+' '+text;
 await appendFile(join(rescueDir(home),'rescue.log'),line+'\n',{mode:0o600}).catch(()=>{});
 await writeJson(join(rescueDir(home),'last.json'),{line}).catch(()=>{});
 io(text);
}
const keptAdvice=install=>{
 const kept=install.state.successfulRuns?.find?.(v=>validVersion(v)&&semver(v,install.version)<0);
 return kept?' 보관한 '+kept+'로 돌아가려면 DB 호환성을 확인하는 agentos update rollback --version '+kept+'를 사용하세요(CLI도 고장 났으면 먼저 설치 파일을 복구하세요).':' 자동으로 이전 버전으로 내리지 않습니다.';
};

async function waitReady(home,limit){
 const deadline=Date.now()+limit;
 do{if(await ready(home,Math.max(1,Math.min(800,deadline-Date.now()))))return true;await sleep(Math.min(250,Math.max(1,deadline-Date.now())));}
 while(Date.now()<deadline);
 return false;
}
async function foreignService(home,env){
 const user=env.HOME??homedir(),xdg=env.XDG_CONFIG_HOME?.startsWith('/')?env.XDG_CONFIG_HOME:join(user,'.config');
 const unit=process.platform==='darwin'?join(user,'Library','LaunchAgents','ai.agent-os.control.plist'):join(xdg,'systemd','user','agentos.service');
 const text=await readFile(unit,'utf8').catch(()=>'');
 if(!text.includes(home)&&!text.includes(home.replaceAll('&','&amp;')))return false;
 const entry=/([^"<>\n]+)\/scripts\/agent-os\.[tj]s/.exec(text)?.[1]?.trim();
 return Boolean(entry&&entry!==current(home)&&!entry.startsWith(releases(home)+sep));
}
async function stopForRescue(home,install,env,gate){
 if(await foreignService(home,env))throw new Refusal('이 홈의 로그인 서비스는 다른 설치가 사용합니다. 서비스를 바꾸지 않았습니다.');
 if(await noWriters(home,{foreground:true})&&!await ready(home))return;
 if(!install.root)throw new Refusal('실행 중인 서비스의 소유권을 확인할 수 없어 그대로 둡니다.');
 const active=await records(home,true);
 if(active.some(row=>row.kind!=='generation'&&alive(row.pid)&&!ownership(home,row)))throw new Refusal('다른 설치의 서비스를 건드리지 않았습니다.');
 const manifest=await json(join(install.root,'manifest.json'));
 // It is safe to bypass a damaged wrapper if the compiled CLI itself still matches the old manifest.
 const entry=await matchHash(join(install.root,'scripts','agentos.js'),manifest?.files?.['scripts/agentos.js'])?'scripts/agentos.js':await manifestOk(install.root,install)?'bin/agentos.mjs':null;
 if(!entry)throw new Refusal('기존 서비스를 안전하게 정지할 수 없어 그대로 둡니다.');
 await cli(home,install.root,['down'],{env,entry,ms:135_000,gate});
 if(!await noWriters(home,{foreground:true})||await ready(home))throw new Refusal('진행 중인 작업 또는 종료되지 않은 서비스를 그대로 뒀습니다.');
}
async function candidateReady(home,root,env,healthMs,gate){
 // The normal CLI starts its own services and confirms ownership as well as readiness. Do not accept an unrelated HTTP 200.
 const entry=await exists(join(root,'scripts','agentos.js'))?'scripts/agentos.js':'bin/agentos.mjs';
 if((await cli(home,root,['up'],{env:{...env,AGENTOS_RESCUE_SWITCH:'1'},ms:healthMs+250_000,gate,entry})).code!==0)return false;
 return await waitReady(home,healthMs);
}

const rescueCommand=home=>'agentos rescue --home '+shellQuote(home);
const downCommand=home=>'agentos down --home '+shellQuote(home);
const journalProblem=home=>new Refusal('복구 기록을 확인할 수 없습니다: '+journalPath(home)+'. 이 파일과 attempt-* 사본을 보존하고 내용을 확인하세요. DB나 기록을 지우지 마세요.');
const writerProblem=home=>new Refusal('실행 중인 서비스 또는 복구 명령을 안전하게 멈출 수 없습니다. 작업이 끝난 뒤 '+downCommand(home)+' 을 실행하고, 정지에 성공하면 '+rescueCommand(home)+' 를 실행하세요. 정지에 실패하면 '+priv(home,'supervisor.log')+' 와 '+priv(home,'control.log')+' 를 확인하세요.');
export async function hasRescueJournal(home){
 return await lstat(journalPath(home)).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
}
const dbList=files=>Array.isArray(files)&&new Set(files).size===files.length&&files.every(file=>dbFiles.includes(file));
const onDisk=async path=>await lstat(path).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
const attemptWork=(home,j)=>join(rescueDir(home),j.work);
const attemptStage=(home,j)=>join(releases(home),j.stage);
const candidateLink=(home,j)=>relative(home,releaseRoot(home,j.version,j.name));
async function readJournal(home){
 const problem=()=>journalProblem(home);
 try{
  if(!(await onDisk(journalPath(home)))?.isFile())throw problem();
  const j=await json(journalPath(home));
  if(j?.format!==1||!phases.includes(j.phase)||!validVersion(j.from)||!validVersion(j.version)||!validName(j.name)||
   typeof j.work!=='string'||!/^attempt-[A-Za-z0-9]{6}$/.test(j.work)||typeof j.stage!=='string'||!/^\.rescue-[0-9a-f-]{36}$/.test(j.stage)||
   typeof j.local!=='boolean'||typeof j.hadPrefix!=='boolean'||j.local&&!j.hadPrefix||
   j.oldLink!==null&&(typeof j.oldLink!=='string'||resolve(home,j.oldLink)!==releaseRoot(home,j.from,j.name))||
   j.pause!==null&&(typeof j.pause!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(j.pause))||
   j.child!==null&&(!Number.isSafeInteger(j.child?.pid)||j.child.pid<=0||typeof j.child.started!=='string'||typeof j.child.command!=='string')||
   typeof j.restored!=='boolean'||j.restored&&j.rollbackCount===null||j.phase==='accepted'&&typeof j.acceptedAt!=='string'||
   j.rollbackCount!==null&&(!Number.isSafeInteger(j.rollbackCount)||j.rollbackCount<0||j.phase==='accepted')||
   !dbList(j.databaseFiles)||!dbList(j.replacedDatabaseFiles)||!reached(j,'snapshot-complete')&&j.databaseFiles.length)throw problem();
  const work=attemptWork(home,j);
  if(await realpath(work)!==work||!(await stat(work)).isDirectory())throw problem();
  for(const file of j.databaseFiles)if(!(await onDisk(join(work,file)))?.isFile())throw problem();
  return j;
 }catch{throw problem();}
}
async function saveJournal(home,j,change={}){
 const next={...j,...change};await writeJson(journalPath(home),next);Object.assign(j,next);
}
async function identity(pid){
 const options={timeout:1_000,env:{PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'}};
 const [start,command]=await Promise.all(['lstart=','command='].map(field=>ps('/bin/ps',['-p',String(pid),'-o',field],options).then(r=>r.stdout.trim(),()=>'')));
 const proc=process.platform==='linux'?await readFile('/proc/'+pid+'/stat','utf8').catch(()=>''):'';
 const fields=proc.slice(proc.lastIndexOf(')')+2).trim().split(/\s+/);
 if(fields[0]==='Z'||command.endsWith('<defunct>'))return {dead:true};
 return start&&command?{started:fields[19]?'boot+'+fields[19]:start,command}:null;
}
function journalGate(home,j,phase=j.phase){
 return async pid=>{
  const owner=await identity(pid);
  if(!owner||owner.dead)throw writerProblem(home);
  await saveJournal(home,j,{phase,child:{pid,...owner}});
 };
}
async function assertNoChild(home,j){
 if(!j.child||!alive(j.child.pid))return;
 const actual=await identity(j.child.pid);
 // A recycled PID is not the old CLI. If it cannot be identified, leave everything alone.
 if(alive(j.child.pid)&&(!actual||!actual.dead&&actual.started===j.child.started))throw writerProblem(home);
}
async function readCurrentLink(home){
 try{return await readlink(current(home));}catch(error){if(error.code==='ENOENT')return null;throw journalProblem(home);}
}
async function healthyCandidate(home,j,root,env){
 if(await foreignService(home,env)||await paused(home)||await realpath(current(home)).catch(()=>null)!==root||!await manifestOk(root,j,true))return false;
 const rows=(await records(home,true)).filter(row=>alive(row.pid));
 if(rows.some(row=>row.kind!=='generation'&&!ownership(home,row)))return false;
 const control=rows.find(row=>row.kind==='control');
 if(!control||!control.entry||await realpath(dirname(control.entry)).catch(()=>null)!==join(root,'apps','control','src'))return false;
 const actual=await identity(control.pid);
 return Boolean(actual?.command&&actual.started===control.started&&actual.command===control.command&&actual.command.includes(control.entry)&&await ready(home));
}
async function accept(home,j,env){
 const root=releaseRoot(home,j.version,j.name),state=await json(join(updateDir(home),'state.json'))??{};
 const next={...state,current:j.version,successfulRuns:[j.version,...(state.successfulRuns??[]).filter(item=>item!==j.version)],
  releases:[{version:j.version,installedAt:j.acceptedAt},...(state.releases??[]).filter(item=>item.version!==j.version)].slice(0,20),last:{at:j.acceptedAt,from:j.from,to:j.version,outcome:'succeeded',error:null}};
 await writeJson(join(updateDir(home),'state.json'),next);
 await remove(journalPath(home));
 await installRescue({home,root,env}).catch(()=>{});
 return {version:j.version,root};
}
async function undo(home,j,env){
 const active=await describeInstall(home),link=active.oldLink;
 if(link!==j.oldLink&&link!==candidateLink(home,j))throw journalProblem(home);
 if(await exists(priv(home,'main-restore-pending')))throw new Refusal('데이터 복원이 진행 중입니다. '+priv(home,'main-restore-pending')+' 와 '+journalPath(home)+' 를 확인하세요.');
 try{await stopForRescue(home,active,env,journalGate(home,j));}catch{throw writerProblem(home);}
 // Fence a login supervisor before inspecting the DB or changing current, even after reboot.
 await atomic(priv(home,'operator-paused'),'rescue');
 if(!await noWriters(home,{foreground:true})||await ready(home))throw writerProblem(home);
 const wasStarted=reached(j,'candidate-started'),stateFile=join(updateDir(home),'state.json'),state=await json(stateFile)??{};
 if(j.rollbackCount===null){
  const replacedDatabaseFiles=[];
  if(wasStarted)for(const file of dbFiles)if(await onDisk(priv(home,file)))replacedDatabaseFiles.push(file);
  await saveJournal(home,j,{rollbackCount:wasStarted?(Number(state.rolledBack?.[j.version])||0)+1:0,replacedDatabaseFiles,child:null});
 }
 const work=attemptWork(home,j),prefix=join(releases(home),j.version),oldPrefix=join(work,'replaced-release'),failed=join(work,'failed-release');
 if(!j.local){
  const backup=await onDisk(oldPrefix),aside=await onDisk(failed),staged=await onDisk(attemptStage(home,j)),installed=await onDisk(prefix);
  if([backup,aside,staged,installed].some(info=>info&&!info.isDirectory())||!j.hadPrefix&&backup||
   j.hadPrefix&&!backup&&!aside&&reached(j,'old-prefix-moved'))throw journalProblem(home);
  if(installed&&!aside&&!staged&&(backup||!j.hadPrefix))await move(prefix,failed);
  if(backup){if(await onDisk(prefix))throw journalProblem(home);await move(oldPrefix,prefix);}
  if(Boolean(await onDisk(prefix))!==j.hadPrefix)throw journalProblem(home);
 }
 if(await readCurrentLink(home)!==j.oldLink)await setCurrent(home,j.oldLink);
 if(wasStarted&&reached(j,'snapshot-complete')){
  await restore(home,work,j.databaseFiles,j.replacedDatabaseFiles);
  await writeJson(stateFile,{...state,rolledBack:{...state.rolledBack,[j.version]:Math.max(j.rollbackCount,Number(state.rolledBack?.[j.version])||0)}});
 }
 await saveJournal(home,j,{restored:true,child:null});
 await finishUndo(home,j);
}
async function finishUndo(home,j){
 if(j.pause===null)await remove(priv(home,'operator-paused'));else await atomic(priv(home,'operator-paused'),Buffer.from(j.pause,'base64'));
 await remove(journalPath(home));
 await rm(attemptStage(home,j),{recursive:true,force:true}).catch(()=>{});
}
async function settle(home,{env,io}){
 const j=await readJournal(home),root=releaseRoot(home,j.version,j.name);
 await assertNoChild(home,j);
 if(j.phase==='accepted'||j.rollbackCount===null&&reached(j,'candidate-started')&&await healthyCandidate(home,j,root,env).catch(()=>false)){
  if(await readCurrentLink(home)!==candidateLink(home,j))throw journalProblem(home);
  if(j.phase!=='accepted')await saveJournal(home,j,{phase:'accepted',acceptedAt:stamp(),child:null});
  const accepted=await accept(home,j,env);
  await result(home,'중단된 복구 완료: '+j.from+' → '+j.version,io);
  return {accepted};
 }
 if(j.restored)await finishUndo(home,j);else await undo(home,j,env);
 await result(home,'중단된 복구를 되돌렸습니다: '+j.from,io);
 return {interrupted:j.version};
}

async function recover(home,install,{env,space,healthMs,io,explicit,cliBroken,interrupted,resume}){
 const file=join(rescueDir(home),'attempt.json'),history=await json(file)??{},now=Date.now();
 if(!explicit&&history.sourceRetryAt>now)throw new Refusal('릴리스 출처 확인을 잠시 미룹니다.');
 if(!await exists(priv(home,'config.json')))throw new Refusal('아직 설정되지 않았습니다. install.sh와 agentos setup을 사용하세요.');
 if(await exists(priv(home,'main-restore-pending')))throw new Refusal('데이터 복원이 진행 중이어서 그대로 둡니다.');
 const settings=await json(priv(home,'package-update-settings.json'));
 const get=version=>install.bundle?bundleTarget(env,version):npmTarget(install,env,settings?.channel,version);
 let target,local=false;
 try{
  target=await get();
  if(semver(target.version,install.version)<=0){
   const sameRoot=releaseRoot(home,install.version,install.name),intact=await manifestOk(sameRoot,install,true);
   if(install.root&&intact&&!cliBroken)throw new Refusal('더 새 버전이 없고 현재 릴리스 파일은 정상입니다.'+keptAdvice(install));
   if(!install.root&&intact){target={version:install.version};local=true;}
   else if(target.version!==install.version)target=await get(install.version);
  }
 }catch(error){
  if(!(error instanceof Refusal)||error.message.startsWith('릴리스 출처에'))await writeJson(file,{...history,sourceRetryAt:now+30_000}).catch(()=>{});
  throw error;
 }
 const version=target.version,prior=history.candidates?.[version]??{},tries=Number(prior.tries)||0;
 if((install.state.rolledBack?.[version]??0)>=2||tries>=2)throw new Refusal(version+'은(는) 두 번 실패하여 건너뜁니다. 더 새 버전이 나오면 시도합니다.'+keptAdvice(install));
 if(!explicit&&version!==interrupted&&prior.retryAt>now)throw new Refusal(version+' 복구를 잠시 미룹니다.');
 await mkdir(releases(home),{recursive:true,mode:0o700});
 await ensureSpace(home,target.size,space);
 const work=await mkdtemp(join(rescueDir(home),'attempt-')),stage=join(releases(home),'.rescue-'+randomUUID());
 const prefix=join(releases(home),version),newRoot=releaseRoot(home,version,install.name);
 let j;
 try{
  await writeJson(file,{candidates:{...history.candidates,[version]:{tries:tries+1,retryAt:now+60_000*2**tries}}});
  if(!local){
   io('AgentOS 복구: '+version+' 검증된 파일을 준비합니다.');
   const verify=await target.checksum(),response=await fetchOk(target.url,target.request,1_800_000);
   await ensureSpace(home,target.size??Number(response.headers.get('content-length')),space);
   const archive=join(work,target.name);
   await pipeline(response.body,createWriteStream(archive,{flags:'wx',mode:0o600}));await verify(archive);
   await mkdir(stage,{mode:0o700});
   const ok=install.bundle?await run('tar',['-xzf',archive,'-C',stage,'--strip-components=1'],env,180_000):
    await run(target.npm,['install','--global','--prefix',stage,archive,'--ignore-scripts','--omit=dev','--no-audit','--no-fund','--loglevel=error','--registry',target.registry],env,300_000);
   await unlink(archive);
   if(!ok)throw new Refusal('검증된 파일을 설치하지 못했습니다.');
   if(install.bundle){const meta=await json(join(stage,'bundle.json'));if(meta?.format!=='agentos-bundle/1'||meta.version!==version||meta.name!==install.name||meta.platform!==process.platform+'-'+process.arch)throw new Refusal('번들 내용이 릴리스와 다릅니다.');}
   const root=join(stage,'lib','node_modules',install.name);
   if(!await manifestOk(root,{...install,version},true)||(await cli(home,root,['package','verify'],{env,ms:120_000})).code!==0)throw new Refusal('새 릴리스 파일 검사에 실패했습니다.');
  }
  const pause=await readFile(priv(home,'operator-paused')).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(!explicit&&!resume&&pause)throw new Refusal('사용자가 서비스를 멈춰서 복구를 미룹니다.');
  const hadPrefix=Boolean(await onDisk(prefix));
  j={format:1,phase:'prepared',from:install.version,version,name:install.name,work:basename(work),stage:basename(stage),
   oldLink:install.oldLink,local,hadPrefix,pause:pause?.toString('base64')??null,databaseFiles:[],replacedDatabaseFiles:[],child:null,rollbackCount:null,restored:false};
  await saveJournal(home,j);
  try{await stopForRescue(home,install,env,journalGate(home,j));}catch{throw writerProblem(home);}
  await atomic(priv(home,'operator-paused'),'rescue');
  if(!await noWriters(home,{foreground:true})||await ready(home))throw writerProblem(home);
  await saveJournal(home,j,{phase:'snapshot-complete',databaseFiles:await snapshot(home,work),child:null});
  if(!local&&hadPrefix)await move(prefix,join(work,'replaced-release'));
  await saveJournal(home,j,{phase:'old-prefix-moved'});
  if(!local)await move(stage,prefix);
  await saveJournal(home,j,{phase:'new-prefix-in-place'});
  await setCurrent(home,candidateLink(home,j));
  await saveJournal(home,j,{phase:'link-changed'});
  io('AgentOS 복구: '+version+' 시작과 헬스를 확인합니다.');
  if(!await candidateReady(home,newRoot,env,healthMs,journalGate(home,j,'candidate-started')))throw new Refusal('새 릴리스가 헬스 확인을 통과하지 못했습니다.');
  await saveJournal(home,j,{phase:'accepted',acceptedAt:stamp(),child:null});
 }catch(error){
  if(!j){await rm(stage,{recursive:true,force:true}).catch(()=>{});await rm(work,{recursive:true,force:true}).catch(()=>{});}
  else if(j.phase!=='accepted'&&reached(j,'snapshot-complete')){
   await assertNoChild(home,j);
   await undo(home,j,env).catch(problem=>{throw problem instanceof Refusal?problem:journalProblem(home);});
   if(j.pause===null&&install.root&&await manifestOk(install.root,install))await cli(home,install.root,['up'],{env,ms:healthMs+5_000});
  }
  throw error;
 }
 return await accept(home,j,env);
}

const startupRecord=home=>join(rescueDir(home),'startup-failed.json');
async function tuiFailure(home,version){
 if(await paused(home)||await ready(home))return false;
 // Not-yet-configured, deliberately stopped, and an initial/slow start do not establish an outage.
 const rows=await records(home);
 const owner=rows.find(row=>row.kind==='supervisor'),control=rows.find(row=>row.kind==='control');
 if(!ownership(home,owner)&&!ownership(home,control)&&(await json(startupRecord(home)))?.version!==version)return false;
 const stale=!alive(owner.pid)&&!alive(control.pid);
 const state=await json(priv(home,'supervisor-state.json'));
 const reports=state?.pid===owner.pid&&state?.started===owner.started?state?.lastError:null;
 // A live supervisor gets the normal three-minute startup window; isolated transient failures stay with it.
 if(!stale&&!(reports?.count>=90))return false;
 return !await waitReady(home,2_000)&&!await paused(home);
}

export async function main(args=process.argv.slice(2),{env=process.env,tty=Boolean(process.stdin.isTTY&&process.stdout.isTTY),io=text=>process.stderr.write('agentos: '+text+'\n'),space=freeSpace,healthMs=180_000}={}){
 if(args[0]==='--install-launcher'&&args.length===3){
  const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  return await installRescue({home:args[1],root,env,launcher:args[2],seed:true})?0:1;
 }
 const home=await realpath(resolve(env.AGENT_OS_HOME??'.')).catch(()=>resolve(env.AGENT_OS_HOME??'.'));
 const action=startCommand(args,tty),command=action==='down'?null:action,enabled=env.AGENTOS_DISABLE_UPDATES!=='1'&&env.AGENTOS_EDITION?.trim().toLowerCase()!=='container';
 let explicit=command==='rescue';
 const normal=async root=>{
  if(root)return (await cli(home,root,args,{env,show:true})).code;
  io('current 릴리스가 없습니다. agentos rescue로 복구하세요.');return 127;
 };
 let settled={};
 // The independent launcher can give this advice even if the release CLI or current is missing.
 const positional=args.filter((arg,index)=>arg!=='--home'&&!arg.startsWith('--home=')&&args[index-1]!=='--home');
 const update=positional[0]==='update'&&!['status','list','check'].includes(positional[1]);
 try{
  if(action==='down')return await withUpdateLock(home,async()=>{
   const root=await realpath(current(home)).catch(()=>null);
   if(!await hasRescueJournal(home))return normal(root);
   const j=await readJournal(home);
   const install=await describeInstall(home);
   await assertNoChild(home,j);
   if(!await manifestOk(root,install))throw writerProblem(home);
   await saveJournal(home,j,{pause:Buffer.from('down').toString('base64')});
   return (await cli(home,root,args,{env,show:true,gate:journalGate(home,j)})).code;
  });
  if((command||update)&&await hasRescueJournal(home)){
   if(update){io('중단된 복구가 있습니다. 업데이트하기 전에 '+rescueCommand(home)+' 를 실행하세요.');return 1;}
   settled=await withUpdateLock(home,async()=>await hasRescueJournal(home)?await settle(home,{env,io}):{});
  }
 }catch(error){io(error instanceof Refusal?error.message:journalProblem(home).message);return 1;}
 const root=await realpath(current(home)).catch(()=>null);
 if((settled.interrupted||settled.accepted)&&await paused(home)&&(explicit||command==='tui')){
  io('사용자가 서비스를 멈춘 상태를 유지합니다. 다시 시작하려면 agentos up --home '+shellQuote(home)+' 을 실행하세요.');
  if(explicit)return 0;
  return root&&await manifestOk(root,await describeInstall(home))?normal(root):1;
 }
 if(settled.accepted&&explicit){
  if(await ready(home))return 0;
  explicit=false;args=['up'];
 }
 const resume=(command==='up'||command==='restart')&&await paused(home);
 if(!command||!enabled){if(explicit){io('이 설치에서는 복구 업데이트가 꺼져 있습니다.');return 1;}return normal(root);}
 if(await lockHeld(home)){
  if(command==='tui'&&root&&!await hasRescueJournal(home))return normal(root);
  io('업데이트 또는 복구가 진행 중입니다. 끝난 뒤 다시 실행하세요.');return 1;
 }
 let install;
 try{install=await describeInstall(home);}catch(error){io(error instanceof Refusal?error.message:'설치 상태를 읽을 수 없습니다.');return 1;}
 let previousCode=1,reason=null,cliBroken=false;
 const intact=await manifestOk(root,install);
 if(settled.interrupted)reason='중단된 복구를 다시 시도합니다';
 else if(!explicit){
  if(command==='tui'&&await paused(home))return normal(root);
  if(!intact)reason='실행 파일 또는 current 손상';
  else if(command==='tui'&&await tuiFailure(home,install.version))reason='Control이 준비되지 않음';
  else{
   const started=Date.now();
   const invocation=await cli(home,root,args,{env,show:true,boot:true});previousCode=invocation.code;
   if(invocation.signal)return previousCode;
   const legacyTimeout=invocation.code===1&&command!=='tui'&&Date.now()-started>=120_000&&await tuiFailure(home,install.version);
   if((invocation.code===startupFailure||legacyTimeout)&&!await paused(home)&&!await ready(home)){
    reason='서비스 시작 실패';
    await writeJson(startupRecord(home),{version:install.version}).catch(()=>{});
   }else if(invocation.code===0&&command!=='tui')await unlink(startupRecord(home)).catch(()=>{});
   else if(invocation.code!==0&&invocation.code!==2){
    const probe=await cli(home,root,['--version'],{env,ms:3_000});
    if(probe.code!==0&&!probe.timedOut&&!probe.signal){reason='릴리스 CLI를 불러올 수 없음';cliBroken=true;}
   }
   if(!reason)return previousCode;
  }
 }else if(intact&&await ready(home)&&await manifestOk(root,install,true)){
  const probe=await cli(home,root,['--version'],{env,ms:3_000});
  if(probe.code===0){io('현재 릴리스와 Control이 정상입니다. 업데이트하려면 agentos update를 사용하세요.');return 0;}
  cliBroken=!probe.timedOut&&!probe.signal;
 }
 const recoverOptions={env,space,healthMs,io,explicit,cliBroken,interrupted:settled.interrupted,resume};
 try{
  const repaired=await withUpdateLock(home,async()=>{
   if(await hasRescueJournal(home))throw new Refusal('중단된 복구가 있습니다. '+rescueCommand(home)+' 를 실행하세요.');
   const now=await describeInstall(home);
   if(now.oldLink!==install.oldLink||now.version!==install.version)throw new Refusal('다른 시작 명령이 이미 릴리스를 바꿨습니다. 다시 실행하세요.');
   if(!explicit&&command==='tui'&&await paused(home))throw new Refusal('사용자가 서비스를 멈춰서 복구를 미룹니다.');
   await mkdir(rescueDir(home),{recursive:true,mode:0o700});
   io('AgentOS 복구: '+(reason??'직접 요청')+' · '+now.version);
   const repaired=await recover(home,now,recoverOptions);
   await unlink(startupRecord(home)).catch(()=>{});
   await result(home,'복구 완료: '+now.version+' → '+repaired.version,io);
   return repaired;
  });
  return command==='tui'?(await cli(home,repaired.root,args,{env:{...env,AGENTOS_TUI_REEXEC:'1'},show:true})).code:0;
 }catch(error){
  const text=error instanceof Refusal?error.message:'복구를 마치지 못했습니다. 기존 설치와 데이터를 보존했습니다.';
  if(await lockHeld(home))io(text);else await result(home,'복구: '+text,io);
  return command==='tui'&&intact&&previousCode!==0&&reason==='Control이 준비되지 않음'&&!await hasRescueJournal(home)?(await cli(home,root,args,{env:{...env,AGENTOS_TUI_REEXEC:'1'},show:true})).code:previousCode;
 }
}

if(process.argv[1]&&(import.meta.url===pathToFileURL(process.argv[1]).href||fileURLToPath(import.meta.url)===await realpath(process.argv[1]).catch(()=>null))){
 process.exitCode=await main().catch(()=>{process.stderr.write('agentos: 독립 복구를 실행하지 못했습니다. 홈 설정과 디스크를 확인하세요.\n');return 1;});
}
