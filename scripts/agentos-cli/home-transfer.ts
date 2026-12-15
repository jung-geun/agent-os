import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod,copyFile,cp,lstat,mkdir,open,readdir,readFile,readlink,realpath,rename,rm,rmdir,stat,writeFile} from 'node:fs/promises';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {readCurrent,updateDir} from './package-release.ts';
import {appliedMigrations,migrationFiles,type CommandOutput} from './update.ts';
import {serviceNames,serviceState} from './doctor.ts';
import {inspectSwitch,type SwitchDeps,type SwitchHost} from './switch-install.ts';

/*
 * Moving an AgentOS home to another home or another machine, for `agentos switch-install --export DIR` / `--import DIR`
 * (scripts/agentos-cli/switch-install.ts). The same-home switch needs none of this: its data stays where it is.
 *
 * export (run where the data is, with a release bundle installed there too):
 *   full     (default) the backup the upgrade runner makes — scripts/backup.ts create, run by the install that runs the home while
 *            Control is up — into DIR/backup: Control DB (verified VACUUM INTO), private/ (settings, secrets, owner-only), vault,
 *            library, artifacts, native-agent (conversations), main-workspace, the gateway state, and the Docker volumes it knows.
 *            backup.ts refuses some homes (no sandbox gateway state, unsettled VZ guests or Linux computers, host operations, …);
 *            the refusal is shown with what --partial would leave out.
 *   partial  services stopped by their own install (`down`), then the same owner-only copy routine backup.ts uses (copyTree: files
 *            0600/0700, no symlinks) for private/, vault, library, artifacts, native-agent, main-workspace and a verified VACUUM INTO
 *            snapshot of the DB (snapshotControlDatabase); native-workspace only with --with-workspace (symlinks kept); services
 *            started again. Left out, and listed in DIR/export.json: VZ guests (vz/), runtimes (runtime/), Docker volumes (Mem0,
 *            isolated agent volumes), logs, update snapshots.
 *   DIR/export.json lists every file with its sha256, what was skipped and why, and the secret references (keychain:, env:, file:,
 *   op://) found: those are references whose values live outside AgentOS and must exist on the new machine too.
 * import (run on the new machine's release-bundle install, into a home without a Control database):
 *   every file checked against export.json (or the backup's manifest.json) → the bundle must know every migration the DB applied →
 *   private/ (an existing private/ from `agentos setup` is kept aside), DB, vault (--vault, or the same place relative to the home),
 *   library, artifacts, native-agent, main-workspace, native-workspace copied owner-only → config.json's vault and the old home path
 *   in private/*.json rewritten to the new home → optional `agentos up` (migrations) + health. Docker volumes are never restored
 *   here (the QA restore, scripts/backup.ts restore, is the only tool for those). Nothing is written when a check fails.
 */

export interface ExportOptions {to:string;partial:boolean;stopActive:boolean;withWorkspace:boolean;json:boolean;healthMs:number}
export interface ImportOptions {from:string;vault:string|null;start:boolean;yes:boolean;json:boolean;healthMs:number}
interface Skipped {what:string;path:string;why:string}
export interface ExportManifest {
 format:'agentos-home-export/1';kind:'full'|'partial';created_at:string;
 source_home:string;source_vault:string|null;install:{root:string;version:string|null}|null;
 migrations:string[];root:string;files:Record<string,string>;included:string[];skipped:Skipped[];secret_refs:Record<string,number>;
}

const describe=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/\s+$/,'');
const tail=(text:string,lines=10)=>text.trim().split('\n').slice(-lines).join('\n');
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
const json=(value:unknown)=>JSON.stringify(value,null,2);
const withSep=(path:string)=>path.endsWith(sep)?path:path+sep;
const inside=(path:string,dir:string)=>path===dir||withSep(path).startsWith(withSep(dir));

/** Paths under private/ that are runtime state of a running install, never data (the same omissions as backup.ts). */
async function privateOmissions(privateDir:string):Promise<Set<string>>{
 const names=await readdir(privateDir).catch(()=>[] as string[]),omit=new Set<string>();
 const fixed=new Set(['host-bridge.sock','operator-paused','supervisor.lock','supervisor-state.json','supervisor-handoff','main-restore-pending','update-backups','agent-os.db','agent-os.db-wal','agent-os.db-shm','agent-os.db-journal']);
 for(const name of names)if(fixed.has(name)||name.endsWith('-process.json')||name.endsWith('.log')||name.endsWith('.lock')||name.endsWith('.pid'))omit.add(join(privateDir,name));
 return omit;
}

/** sha256 of every file under `root` (symbolic links as "-> target"), relative paths. */
async function hashFiles(root:string):Promise<Record<string,string>>{
 const files:Record<string,string>={};
 const walk=async(path:string)=>{
  for(const name of (await readdir(path)).sort()){
   const full=join(path,name),info=await lstat(full),rel=relative(root,full);
   if(info.isSymbolicLink())files[rel]='-> '+await readlink(full);
   else if(info.isDirectory())await walk(full);
   else if(info.isFile()){const hash=createHash('sha256'),file=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);try{for await(const chunk of file.createReadStream({autoClose:false}))hash.update(chunk);}finally{await file.close();}files[rel]=hash.digest('hex');}
  }
 };
 await walk(root);
 return files;
}

/** Counts of secret references (values kept outside AgentOS) in private/ text files and the database. */
async function secretReferences(paths:string[]):Promise<Record<string,number>>{
 const counts:Record<string,number>={keychain:0,env:0,file:0,op:0};
 const patterns:[string,RegExp][]=[['keychain',/"keychain:[^"\s]+"/g],['env',/"env:[A-Za-z_][A-Za-z0-9_]*"/g],['file',/"file:\/[^"\s]+"/g],['op',/"op:\/\/[^"\s]+"/g]];
 for(const path of paths){
  const info=await stat(path).catch(()=>null);if(!info?.isFile()||info.size>512*1048576)continue;
  const text=(await readFile(path)).toString('latin1');
  for(const [kind,pattern] of patterns)counts[kind]!+=(text.match(pattern)??[]).length;
 }
 return counts;
}
async function textFilesUnder(dir:string):Promise<string[]>{
 const out:string[]=[];
 const walk=async(path:string,depth:number)=>{for(const name of await readdir(path).catch(()=>[] as string[])){const full=join(path,name),info=await lstat(full).catch(()=>null);if(!info)continue;if(info.isDirectory()&&depth<3)await walk(full,depth+1);else if(info.isFile()&&/\.(json|db)$/.test(name))out.push(full);}};
 await walk(dir,0);
 return out;
}

// ---- export ----
export async function exportHome(deps:SwitchDeps,host:SwitchHost,options:ExportOptions):Promise<number>{
 const {home,io}=deps,now=deps.now??Date.now,privateDir=join(home,'private');
 const config=await readFile(join(privateDir,'config.json'),'utf8').then(text=>JSON.parse(text) as {vault?:string},()=>null);
 if(!config)throw new Error(join(privateDir,'config.json')+' 이 없습니다: 내보낼 AgentOS 홈이 아닙니다');
 const vault=config.vault?await realpath(config.vault).catch(()=>config.vault!):null;
 const dest=resolve(options.to);
 if(inside(dest,home)||vault&&inside(dest,vault)||inside(home,dest))throw new Error('내보낼 폴더는 AgentOS 홈과 vault 밖이어야 합니다: '+dest);
 if(await exists(dest)&&(await readdir(dest)).length)throw new Error('내보낼 폴더가 비어 있지 않습니다: '+dest+' (새 폴더 이름을 주세요)');
 const plan=await inspectSwitch(deps,host,{stopActive:options.stopActive,backup:'full',now:now()});
 // Who runs the home now: the source install, the bundle, or nobody.
 const sourceRoot=plan.source?.root??null,bundleAlive=plan.records.some(item=>item.fromBundle&&item.alive),anyAlive=plan.records.some(item=>item.alive);
 const cli=(args:string[],timeoutMs:number):Promise<CommandOutput>=>sourceRoot?host.source(sourceRoot,'agent-os.ts',args,timeoutMs):host.bundle(args,timeoutMs);
 const install=sourceRoot?{root:sourceRoot,version:plan.source!.version}:{root:plan.bundle.current,version:plan.bundle.version};
 const say=(text:string)=>{if(!options.json)io.out(text);};
 const runs=plan.checks.find(check=>check.id==='work');
 if(runs&&!runs.ok)throw new Error('진행 중 작업: '+runs.detail+' (아무것도 바꾸지 않았습니다)');
 await mkdir(dest,{recursive:true,mode:0o700});await chmod(dest,0o700);
 const skipped:Skipped[]=[],included:string[]=[];
 const skip=async(what:string,path:string,why:string)=>{if(await exists(path))skipped.push({what,path,why});};
 let kind:'full'|'partial',root:string,migrations:string[]=[];
 if(!options.partial){
  if(!plan.controlAlive&&!bundleAlive)throw new Error('전체 백업(scripts/backup.ts)은 Control이 켜져 있어야 합니다. 서비스가 꺼져 있으면 --partial 로 내보내세요 (정지 상태 복사)');
  const target=join(dest,'backup');
  say('· 전체 백업 (업그레이드 실행기와 같은 scripts/backup.ts, '+(sourceRoot?'소스 설치가':'번들이')+' 실행) → '+target+' …');
  // The bundle by its real path: backup.ts runs its main only when argv[1] is the module's own (resolved) file.
  const result=await host.source(sourceRoot??plan.bundle.root,'backup.ts',['create','--to',target,...options.stopActive?['--stop-active']:[]],6*3_600_000);
  const made=await exists(join(target,'manifest.json'));
  if(result.code!==0||!made){
   await rm(target,{recursive:true,force:true});await rmdir(dest).catch(()=>{});
   const left=['VZ 게스트·Linux 컴퓨터 디스크 (vz/)','런타임 (runtime/: 새 설치가 다시 받음)','Docker 볼륨 (Mem0 Postgres·history, 격리 에이전트 작업 볼륨)','로그·업데이트 스냅샷',options.withWorkspace?'':'작업 폴더 native-workspace (--with-workspace 로 포함)'].filter(Boolean);
   throw new Error('전체 백업이 거절되었습니다 (아무것도 바꾸지 않았습니다):\n'+(result.code!==0?tail(result.stderr||result.stdout,6):'backup.ts 가 끝났지만 manifest.json 이 없습니다')+'\n\n정지 상태 복사로 내보내려면: agentos switch-install --export '+dest+' --partial'+(options.stopActive?' --stop-active':'')+'\n  넘어가는 것: Control DB, 비공개 설정·비밀값(private/, 소유자 전용 권한), vault, 대화 기록(native-agent), library, artifacts, main-workspace\n  넘어가지 않는 것: '+left.join(', '));
  }
  kind='full';root='backup';
  const manifest=JSON.parse(await readFile(join(target,'manifest.json'),'utf8')) as {control_database?:{migrations?:string[]}};
  migrations=manifest.control_database?.migrations??[];
  included.push('backup.ts 전체 백업: Control DB, private/, vault, library, artifacts, native-agent, main-workspace, gateway 상태, Docker 볼륨(백업에 있지만 --import 는 복원하지 않음)');
  await skip('작업 폴더',join(home,'native-workspace'),'backup.ts 가 넣지 않음 (에이전트가 쓰는 임시 작업 공간; 필요하면 --partial --with-workspace)');
 }else{
  kind='partial';root='.';
  const {copyTree,snapshotControlDatabase}=await import('../backup.ts');
  let stopped=false;
  if(anyAlive){
   say('· 서비스 정지 ('+(sourceRoot?'소스 설치':'번들')+'의 down) …');
   const down=await cli(['down',...options.stopActive?['--stop-active']:[]],600_000);
   if(down.code!==0){const resumed=await cli(['up'],600_000).then(out=>out.code===0,()=>false);await rmdir(dest).catch(()=>{});throw new Error('서비스가 정지를 거절해 내보내지 않았습니다'+(resumed?' (서비스 계속 동작)':'')+':\n'+tail(down.stderr||down.stdout,6));}
   stopped=true;
  }
  let failure:unknown=null;
  try{
   say('· 복사 (owner-only, backup.ts 의 copyTree) …');
   await copyTree(privateDir,join(dest,'private'),await privateOmissions(privateDir));included.push('private/ (설정·비밀값, 소유자 전용)');
   if(await exists(join(privateDir,'agent-os.db'))){const verdict=await snapshotControlDatabase(join(privateDir,'agent-os.db'),join(dest,'private','agent-os.db'));migrations=verdict.migrations;included.push('Control DB (VACUUM INTO, 무결성 확인, 마이그레이션 '+migrations.length+'개)');}
   if(vault&&await exists(vault)){await copyTree(vault,join(dest,'vault'));included.push('vault ('+vault+')');}
   for(const [name,what] of [['native-agent','대화 기록'],['library','라이브러리'],['artifacts','산출물'],['main-workspace','메인 작업 공간']] as const){
    if(await exists(join(home,name))){await copyTree(join(home,name),join(dest,name));included.push(what+' ('+name+'/)');}
   }
   if(options.withWorkspace&&await exists(join(home,'native-workspace'))){await cp(join(home,'native-workspace'),join(dest,'native-workspace'),{recursive:true,verbatimSymlinks:true,preserveTimestamps:true});await chmod(join(dest,'native-workspace'),0o700);included.push('작업 폴더 (native-workspace/, 심볼릭 링크 유지)');}
   else await skip('작업 폴더',join(home,'native-workspace'),'--with-workspace 로 포함 (크고, 에이전트가 쓰는 임시 작업 공간)');
  }catch(error){failure=error;}
  if(stopped){
   say('· 서비스 다시 시작 …');
   const up=await cli(['up'],600_000).catch(error=>({code:1,stdout:'',stderr:describe(error)}));
   const health=up.code===0?await host.healthy(options.healthMs):{ok:false,detail:tail(up.stderr||up.stdout,4)};
   say('  '+(health.ok?'✓ ':'! ')+'서비스: '+health.detail);
  }
  if(failure){await rm(dest,{recursive:true,force:true});throw new Error('내보내기 실패 (내보낸 폴더는 지웠습니다; 원본은 그대로): '+describe(failure));}
 }
 await skip('VZ 게스트·Linux 컴퓨터 디스크',join(home,'vz'),'기계에 묶인 가상 머신 이미지: 새 기계에서 다시 만듭니다 (등록 정보는 DB에 있어 목록에는 남고 디스크는 없음)');
 await skip('런타임',join(home,'runtime'),'Node·OpenClaw 등 실행 파일: 새 설치(install.sh)가 다시 받습니다');
 if(kind==='partial'&&await exists(join(privateDir,'mem0-api-key')))skipped.push({what:'Mem0 Docker 볼륨',path:'docker:agent-os_*',why:'--partial 은 Docker 볼륨을 넣지 않습니다 (Mem0 기억은 새 기계에서 비어 시작)'});
 const secretRefs=await secretReferences(await textFilesUnder(join(dest,kind==='full'?'backup':'.','private')).then(async list=>[...list,...await textFilesUnder(join(dest,'backup','databases'))]));
 const manifest:ExportManifest={format:'agentos-home-export/1',kind,created_at:new Date(now()).toISOString(),source_home:home,source_vault:vault,install,migrations,root,
  files:kind==='partial'?await hashFiles(dest):{},included,skipped,secret_refs:secretRefs};
 delete manifest.files['export.json'];
 await writeFile(join(dest,'export.json'),json(manifest)+'\n',{mode:0o600});
 const refs=Object.entries(secretRefs).filter(([,count])=>count>0);
 io.out(options.json?json({state:'exported',dir:dest,manifest:{...manifest,files:Object.keys(manifest.files).length}}):[
  '','내보내기 완료 ('+(kind==='full'?'전체 백업':'정지 상태 복사')+'): '+dest,
  '넘어가는 것:',...included.map(line=>'  ✓ '+line),
  ...skipped.length?['넘어가지 않는 것:',...skipped.map(item=>'  ✗ '+item.what+' ('+item.path+'): '+item.why)]:[],
  ...refs.length?['외부 비밀값 참조 (값은 AgentOS 밖에 있음 — 새 기계에도 같은 키체인 항목·환경 변수·파일·1Password 가 있어야 함): '+refs.map(([kind,count])=>kind+' '+count+'곳').join(', ')]:[],
  '⚠️ 이 폴더에는 비밀값(토큰·키)이 들어 있습니다 (소유자 전용 권한). 옮길 때도 권한을 지키세요.',
  '다른 기계로: rsync -a --chmod=go-rwx \''+dest+'/\' <새기계>:\''+dest+'/\'',
  '새 기계에서: install.sh 로 번들 설치 → agentos switch-install --import \''+dest+'\' --dry-run → agentos switch-install --import \''+dest+'\' --start'].join('\n'));
 return 0;
}

// ---- import ----
interface Source {kind:'full'|'partial';root:string;db:string;privateDir:string;vault:string|null;sourceHome:string;sourceVault:string|null;migrations:string[];files:Record<string,string>;skipped:Skipped[]}
async function readExport(dir:string):Promise<Source>{
 const exported=await readFile(join(dir,'export.json'),'utf8').then(text=>JSON.parse(text) as ExportManifest,()=>null);
 let root:string,kind:'full'|'partial',files:Record<string,string>,skipped:Skipped[]=[];
 if(exported){
  if(exported.format!=='agentos-home-export/1')throw new Error('export.json 형식이 아닙니다: '+dir);
  kind=exported.kind;root=resolve(dir,exported.root);skipped=exported.skipped;files=exported.files;
 }else if(await exists(join(dir,'manifest.json'))){kind='full';root=resolve(dir);files={};}
 else throw new Error(dir+' 에 export.json(agentos switch-install --export) 도 manifest.json(scripts/backup.ts) 도 없습니다');
 const backup=kind==='full'?JSON.parse(await readFile(join(root,'manifest.json'),'utf8')) as {source_home?:string;source_vault?:string;files?:Record<string,string>;control_database?:{file?:string;migrations?:string[]}}:null;
 if(backup){
  if(!backup.control_database?.file)throw new Error('SQLite 이전 형식의 백업(PostgreSQL 덤프)은 가져올 수 없습니다');
  files=backup.files??{};
 }
 const db=backup?join(root,backup.control_database!.file!):join(root,'private','agent-os.db');
 return {kind,root,db,privateDir:join(root,'private'),vault:await exists(join(root,'vault'))?join(root,'vault'):null,
  sourceHome:exported?.source_home??backup?.source_home??'',sourceVault:exported?.source_vault??backup?.source_vault??null,
  migrations:exported?.migrations??backup?.control_database?.migrations??[],files,skipped};
}
async function verifyFiles(root:string,files:Record<string,string>,full:boolean):Promise<string[]>{
 const actual=await hashFiles(root),problems:string[]=[];
 for(const [path,hash] of Object.entries(files))if(actual[path]!==hash)problems.push(path+(actual[path]===undefined?' (없음)':' (내용 다름)'));
 if(!full)for(const path of Object.keys(actual))if(!(path in files)&&path!=='export.json')problems.push(path+' (목록에 없음)');
 return problems;
}

export async function importHome(deps:SwitchDeps,host:SwitchHost,options:ImportOptions&{dryRun:boolean}):Promise<number>{
 const {home,io}=deps,now=deps.now??Date.now,privateDir=join(home,'private');
 const current=await readCurrent(home);
 if(!current)throw new Error(join(home,'current')+' 링크가 없습니다. 먼저 설치 명령(install.sh)으로 릴리스 번들을 설치하세요.');
 const from=resolve(options.from),source=await readExport(from);
 const checks:{title:string;ok:boolean;detail:string}[]=[];
 const add=(title:string,ok:boolean,detail:string)=>checks.push({title,ok,detail});
 // The target home: no data, nothing running.
 const hasDb=await exists(join(privateDir,'agent-os.db'));
 add('대상 홈',!hasDb,hasDb?join(privateDir,'agent-os.db')+' 가 이미 있습니다: 데이터가 있는 홈에는 가져오지 않습니다 (빈 홈에서만)':home+(await exists(privateDir)?' (setup 으로 만든 private/ 는 private.before-import-<시각> 으로 비켜 둠)':' (비어 있음)'));
 const alive:string[]=[];for(const name of serviceNames){const state=await serviceState(privateDir,name,current.root);if(state.record&&state.alive)alive.push(name+' pid '+state.record.pid);}
 add('실행 중인 서비스',!alive.length,alive.length?alive.join(', ')+' — agentos down 뒤에 하세요':'없음');
 // Integrity of what was exported.
 const problems=Object.keys(source.files).length?await verifyFiles(source.root,source.files,source.kind==='full'):['파일 목록이 없습니다'];
 add('내보낸 파일 확인 (sha256)',!problems.length,problems.length?problems.slice(0,5).join(', ')+(problems.length>5?' 외 '+(problems.length-5)+'개':''):Object.keys(source.files).length+'개 일치');
 // The bundle must know every migration the database applied.
 const {verifyControlDatabase}=await import('../backup.ts');
 let applied:string[]=[];
 try{applied=verifyControlDatabase(source.db).migrations;}catch(error){add('Control DB',false,describe(error));}
 const known=new Set(await migrationFiles(current.root)),unknown=applied.filter(name=>!known.has(name));
 if(applied.length)add('DB 마이그레이션',!unknown.length,unknown.length?'번들 '+current.version+'이(가) 모르는 마이그레이션: '+unknown.join(', ')+' — 더 새 번들이 필요합니다':'적용 '+applied.length+'개 모두 번들이 앎, 시작 때 새로 적용: '+[...known].filter(name=>!applied.includes(name)).length+'개');
 // Where the vault goes.
 let vaultTarget:string|null=null;
 if(source.vault){
  const relativeVault=source.sourceVault&&source.sourceHome&&inside(source.sourceVault,source.sourceHome)?join(home,relative(source.sourceHome,source.sourceVault)):null;
  vaultTarget=options.vault?resolve(options.vault):relativeVault??source.sourceVault;
  const busy=vaultTarget?await readdir(vaultTarget).then(names=>names.length>0,()=>false):false;
  add('vault 위치',Boolean(vaultTarget)&&!busy,!vaultTarget?'--vault 경로를 주세요':busy?vaultTarget+' 가 비어 있지 않습니다 — --vault 로 다른 곳을 주세요':vaultTarget);
 }
 const failed=checks.filter(check=>!check.ok);
 const say=(text:string)=>{if(!options.json)io.out(text);};
 const header=['AgentOS 데이터 가져오기: '+from+' ('+(source.kind==='full'?'전체 백업':'정지 상태 복사')+', 원래 홈 '+source.sourceHome+') → '+home+' (번들 '+current.version+')','','점검:',...checks.map(check=>'  '+(check.ok?'✓':'✗')+' '+check.title+': '+check.detail),
  ...source.skipped.length?['','원래 기계에서 넘어오지 않은 것:',...source.skipped.map(item=>'  ✗ '+item.what+': '+item.why)]:[],
  ...source.kind==='full'?['  · 백업의 Docker 볼륨(Mem0·에이전트 볼륨)은 여기서 복원하지 않습니다 (Mem0 기억은 비어 시작)']:[]];
 if(options.dryRun||failed.length){
  io.out(options.json?json({state:options.dryRun?'dry_run':'refused',ok:!failed.length,checks}):[...header,'',failed.length?'✗ 점검을 통과하지 못해 가져오지 않습니다 (아무것도 바꾸지 않았습니다).':'점검 통과. 실행: agentos switch-install --import \''+from+'\''+(options.vault?' --vault \''+options.vault+'\'':'')+' --start'].join('\n'));
  return failed.length?1:0;
 }
 say(header.join('\n'));
 if(!options.yes){
  if(!io.ask){io.err('가져오기는 확인이 필요합니다: --yes');return 1;}
  if(!/^(y|yes|예|네)$/i.test((await io.ask('\n'+home+' 에 가져올까요? [y/N] ')).trim())){io.out('가져오지 않았습니다.');return 1;}
 }
 const {copyTree}=await import('../backup.ts');
 const done:string[]=[];
 const stamp=new Date(now()).toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z');
 await mkdir(home,{recursive:true,mode:0o700});
 if(await exists(privateDir)){const aside=join(home,'private.before-import-'+stamp);await rename(privateDir,aside);done.push('기존 private/ → '+aside);}
 await copyTree(source.privateDir,privateDir);
 if(source.kind==='full'){await copyFile(source.db,join(privateDir,'agent-os.db'),constants.COPYFILE_EXCL);await chmod(join(privateDir,'agent-os.db'),0o600);}
 done.push('private/ (설정·비밀값·DB, 소유자 전용)');
 if(source.vault&&vaultTarget){await mkdir(dirname(vaultTarget),{recursive:true});await rmdir(vaultTarget).catch(()=>{});await copyTree(source.vault,vaultTarget);done.push('vault → '+vaultTarget);}
 for(const name of ['native-agent','library','artifacts','main-workspace']){
  const from=join(source.root,name);if(!await exists(from))continue;
  if(await exists(join(home,name))){if((await readdir(join(home,name))).length){done.push('! '+name+'/ 이 이미 있어 '+name+'.before-import-'+stamp+' 로 비켜 둠');await rename(join(home,name),join(home,name+'.before-import-'+stamp));}else await rmdir(join(home,name));}
  await copyTree(from,join(home,name));done.push(name+'/');
 }
 if(await exists(join(source.root,'native-workspace'))){await cp(join(source.root,'native-workspace'),join(home,'native-workspace'),{recursive:true,verbatimSymlinks:true,preserveTimestamps:true,force:false,errorOnExist:false});done.push('native-workspace/');}
 for(const name of ['library','artifacts','runtime'])await mkdir(join(home,name),{recursive:true,mode:0o700});
 // Paths: the vault in config.json, and the old home in private/*.json (the database is left alone and counted).
 const configPath=join(privateDir,'config.json'),config=JSON.parse(await readFile(configPath,'utf8')) as Record<string,unknown>;
 if(vaultTarget)config.vault=vaultTarget;
 await writeFile(configPath,JSON.stringify(config,null,2),{mode:0o600});
 let rewritten=0,dbMentions=0;
 if(source.sourceHome&&source.sourceHome!==home){
  const from=[source.sourceHome,JSON.stringify(source.sourceHome).slice(1,-1)],to=[home,JSON.stringify(home).slice(1,-1)];
  for(const name of (await readdir(privateDir)).filter(item=>item.endsWith('.json'))){
   const path=join(privateDir,name),text=await readFile(path,'utf8');let next=text;
   for(let index=0;index<2;index++)next=next.split(from[index]!+'/').join(to[index]!+'/').split('"'+from[index]!+'"').join('"'+to[index]!+'"');
   if(next!==text){await writeFile(path,next,{mode:0o600});rewritten++;}
  }
  const dbPath=join(privateDir,'agent-os.db');
  dbMentions=(await stat(dbPath).then(info=>info.size,()=>0))<2*1073741824?(await readFile(dbPath).catch(()=>Buffer.alloc(0))).toString('latin1').split(source.sourceHome).length-1:0;
  done.push('설정 파일 '+rewritten+'개의 옛 홈 경로를 새 홈으로 바꿈'+(dbMentions?' · DB 안의 옛 홈 경로 '+dbMentions+'곳은 그대로 (대화 기록의 작업 경로 등; 같은 경로로 홈을 만들면 문제 없음)':''));
 }
 await mkdir(updateDir(home),{recursive:true,mode:0o700});
 await writeFile(join(updateDir(home),'import.json'),json({at:new Date(now()).toISOString(),from,kind:source.kind,sourceHome:source.sourceHome,vault:vaultTarget,done,applied:applied.length})+'\n',{mode:0o600});
 let started='';
 if(options.start){
  say('· 번들로 시작 (agentos up, 마이그레이션 적용) …');
  const up=await host.bundle(['up'],600_000);
  const health=up.code===0?await host.healthy(options.healthMs):{ok:false,detail:tail(up.stderr||up.stdout,6)};
  started=(health.ok?'시작됨: ':'시작 실패: ')+health.detail;
  if(!health.ok){io.err('가져온 데이터는 '+home+' 에 그대로 있습니다. '+started+'\n확인: agentos doctor · private/supervisor.log');return 1;}
 }
 const migrated=await appliedMigrations(home);
 io.out(options.json?json({state:'imported',home,done,started,migrations:migrated?.length??null}):['','가져오기 완료: '+home,...done.map(line=>'  · '+line),...started?['  · '+started]:[],
  '다음: '+(options.start?'':'agentos up (마이그레이션 적용) → ')+'agentos service install (로그인 시 자동 시작) → agentos status'].join('\n'));
 return 0;
}
