#!/usr/bin/env node
// agentos — the npm package's command (bin/agentos.mjs, copied here by scripts/build-npm-package.ts). Plain JavaScript on purpose:
// it must run before anything is set up (no TypeScript loader, no workspace links yet).
//
//  1. <home>/current exists and is another release than this one → hand the whole command to that release (the npm global copy
//     is only a bootstrap, like Claude Code's npm package; the services and `agentos update` work on <home>/releases).
//  2. `agentos setup` / `agentos install` (also `npx <package> install`) from a package that is not a release yet → copy this
//     package to <home>/releases/<version>/lib/node_modules/<name>, link its workspace packages and continue there
//     (scripts/agentos-cli/package-setup.ts finishes: manifest check, native helpers, current link, configuration).
//  3. Otherwise run scripts/agentos.js of this package (emitted JavaScript) or, without it, scripts/agentos.ts with its own tsx loader, on the pinned Node of the home when there is one.
// No install scripts (postinstall) are used anywhere: npm 12 blocks them by default and they run with the installer's rights.
import {spawn,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,renameSync,symlinkSync,lstatSync,cpSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const args=process.argv.slice(2);
const fail=(message,code=1)=>{process.stderr.write('agentos: '+message+'\n');process.exit(code);};
const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));

function homeDir(){
 let home=process.env.AGENT_OS_HOME;
 for(let index=0;index<args.length;index++){
  if(args[index]==='--home'&&args[index+1])home=args[index+1];
  else if(args[index].startsWith('--home='))home=args[index].slice(7);
 }
 if(!home){
  const xdg=process.env.XDG_DATA_HOME&&isAbsolute(process.env.XDG_DATA_HOME)?process.env.XDG_DATA_HOME:join(homedir(),'.local','share');
  home=process.platform==='linux'?join(xdg,'agentos'):join(homedir(),'Library','Application Support','AgentOS');
 }
 return resolve(home);
}
const home=homeDir();
const realOrNull=path=>{try{return realpathSync(path);}catch{return null;}};
const releaseRoot=version=>join(home,'releases',version,'lib','node_modules',...pkg.name.split('/'));
const isRelease=realOrNull(join(home,'releases'))!==null&&(root+sep).startsWith(realpathSync(join(home,'releases'))+sep);
const command=args.find(arg=>!arg.startsWith('-')&&arg!==home&&!args.some((other,index)=>other==='--home'&&args[index+1]===arg));

// The Docker image runs this global copy in place (AGENTOS_EDITION=container, infra/docker/agentos): it is installed, not a bootstrap.
const imageInstall=process.env.AGENTOS_EDITION?.trim().toLowerCase()==='container';
if(args.includes('--version')&&!isRelease&&!existsSync(join(home,'current'))){process.stdout.write('agentos '+pkg.version+' ('+root+(imageInstall?', Docker 이미지':', 아직 설치 안 됨: agentos setup')+')\n');process.exit(0);}

// 1. Hand over to the active release.
const current=realOrNull(join(home,'current'));
const selfInstall=command==='setup'||command==='install';
if(!process.env.AGENTOS_LAUNCHER_HOP&&!isRelease&&!imageInstall&&!selfInstall&&existsSync(join(home,'rescue','rescue.mjs'))){
 const node=pinnedNode()??process.execPath;
 run(node,[join(home,'rescue','rescue.mjs'),...args],{AGENT_OS_HOME:home,AGENTOS_NODE_BIN:dirname(node)});
}
else if(!process.env.AGENTOS_LAUNCHER_HOP&&current&&current!==root&&!selfInstall&&existsSync(join(current,'bin','agentos.mjs')))
 run(process.execPath,[join(current,'bin','agentos.mjs'),...args],{AGENTOS_LAUNCHER_HOP:'1'});
// 2. Bootstrap: make this package a release, then continue there.
else if(selfInstall&&!isRelease&&!process.env.AGENTOS_LAUNCHER_HOP){
 const target=releaseRoot(pkg.version);
 if(!existsSync(join(target,'manifest.json'))){
  const staging=target+'.staging-'+process.pid;
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  rmSync(staging,{recursive:true,force:true});
  copyTree(root,staging);
  linkWorkspace(staging);
  renameSync(staging,target);
 }else linkWorkspace(target);
 run(process.execPath,[join(target,'bin','agentos.mjs'),...args],{AGENTOS_LAUNCHER_HOP:'1',AGENTOS_BOOTSTRAP_FROM:root});
}
else{
 if(!isRelease&&!selfInstall&&!['--help','-h','help','--version'].some(flag=>args.includes(flag))&&!process.env.AGENTOS_PACKAGE_DIRECT)
  fail('아직 설치되지 않았습니다. 먼저 agentos setup 을 실행하세요 (홈: '+home+'). 이 명령은 패키지를 '+join(home,'releases')+' 에 설치하고 서비스가 쓰는 '+join(home,'current')+' 링크를 만듭니다.',2);
 linkWorkspace(root,true);
 // Emitted JavaScript (scripts/build-js.ts) when the package has it: no tsx loader and no esbuild child. Otherwise the TypeScript through tsx.
 const compiled=join(root,'scripts','agentos.js');
 if(existsSync(compiled)&&process.env.AGENTOS_ENTRY!=='tsx')run(pinnedNode()??process.execPath,['--enable-source-maps',compiled,...args],{AGENTOS_CLI_ROOT:root});
 else{
  const loader=join(root,'node_modules','tsx','dist','loader.mjs');
  if(!existsSync(loader))fail('tsx 로더가 없습니다: '+loader+' — 패키지 의존성이 설치되지 않았습니다. agentos update --repair 또는 npm install -g '+pkg.name+'@'+pkg.version+' 후 agentos setup 을 다시 실행하세요.',127);
  run(pinnedNode()??process.execPath,['--import',loader,join(root,'scripts','agentos.ts'),...args],{AGENTOS_CLI_ROOT:root});
 }
}

/** The pinned Node of the AgentOS home (<home>/runtime/node/node-v24*), which the services also use; AGENTOS_NODE_BIN wins. */
function pinnedNode(){
 const explicit=process.env.AGENTOS_NODE_BIN;
 if(explicit&&existsSync(join(explicit,'node')))return join(explicit,'node');
 let found=null;
 try{for(const name of readdirSync(join(home,'runtime','node')).sort())if(name.startsWith('node-v24')&&existsSync(join(home,'runtime','node',name,'bin','node')))found=join(home,'runtime','node',name,'bin','node');}catch{}
 return found;
}
/** packages/<dir> → node_modules/@agent-os/<dir> and vendor/<dir> → node_modules/<name> (scripts/agentos-cli/package-release.ts linkWorkspace). */
function linkWorkspace(base,quiet=false){
 for(const group of ['packages','vendor']){
  let names=[];
  try{names=readdirSync(join(base,group));}catch{continue;}
  for(const dir of names){
   let name;
   try{name=JSON.parse(readFileSync(join(base,group,dir,'package.json'),'utf8')).name;}catch{continue;}
   if(typeof name!=='string'||!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)||(group==='packages'&&!name.startsWith('@agent-os/')))continue;
   const link=join(base,'node_modules',...name.split('/')),source=join(base,group,dir),target=relative(dirname(link),source);
   try{const info=lstatSync(link);if(info.isSymbolicLink()&&realOrNull(link)===realOrNull(source))continue;rmSync(link,{recursive:true,force:true});}catch{}
   try{mkdirSync(dirname(link),{recursive:true});symlinkSync(target,link);}
   catch(error){if(!quiet)throw error;}
  }
 }
}
/** A copy that clones on APFS / reflink filesystems (cp -c / --reflink=auto) and falls back to a plain copy. */
function copyTree(from,to){
 const attempts=process.platform==='darwin'?[['-cR'],['-R']]:[['-a','--reflink=auto'],['-a']];
 for(const flags of attempts){
  const result=spawnSync('cp',[...flags,from,to],{stdio:['ignore','ignore','pipe']});
  if(result.status===0)return;
  rmSync(to,{recursive:true,force:true});
 }
 cpSync(from,to,{recursive:true,verbatimSymlinks:true});
}
function run(program,argv,env){
 const child=spawn(program,argv,{stdio:'inherit',env:{...process.env,...env}});
 // Ctrl+C reaches the child from the terminal itself (same process group); only forward what is sent to this process alone.
 process.on('SIGINT',()=>{});
 for(const signal of ['SIGTERM','SIGHUP'])process.on(signal,()=>{try{child.kill(signal);}catch{}});
 child.on('error',error=>fail(String(error&&error.message||error)));
 child.on('exit',(code,signal)=>{if(signal){process.kill(process.pid,signal);return;}process.exit(code??1);});
}
