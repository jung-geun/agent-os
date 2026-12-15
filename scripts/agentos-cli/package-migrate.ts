import {lstat,readFile,readlink,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {PACKAGE_NAME,channelDistTag} from '@agent-os/contracts/npm-package';
import {detectInstallMethod,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {fetchPackument,pickRegistry,resolveTarget} from '../../apps/control/src/package-registry.ts';
import {currentLink,readUpdateSettings,releaseRoot} from './package-release.ts';
import {serviceDefinition,type UpdateDeps} from './update.ts';

/*
 * `agentos migrate-to-package --dry-run`: what moving a source checkout (this Mac today) to the npm package would change, without
 * changing anything. Data stays where it is (the home, its private/, the vault); only where the code comes from changes:
 *   code      <checkout>                         → <home>/releases/<version>/lib/node_modules/<name> (+ <home>/current)
 *   service   ProgramArguments <checkout>/scripts/agent-os.ts → <home>/current/scripts/agent-os.ts (old definition kept as .bak)
 *   command   ~/.local/bin/agentos → <checkout>/scripts/bin/agentos  → npm's global bin (or <home>/current/bin/agentos.mjs)
 * The checkout itself is never deleted: it stays the way back (docs/install.md "소스 설치에서 옮기기").
 */

const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
export interface MigrationPlan {
 dryRun:true;home:string;from:{installMethod:'source'|'npm'|'container';root:string};
 to:{package:string;version:string|null;versionSource:string;release:string;current:string};
 service:{definition:string|null;kind:string|null;forThisHome:boolean;program:string|null;after:string|null;backup:string|null};
 cli:{path:string;now:string|null;after:string};
 processes:{name:string;entry:string|null;fromThisCheckout:boolean}[];
 data:{unchanged:string[]};
 steps:string[];rollback:string[];warnings:string[];
}

export async function migrationPlan(deps:UpdateDeps,options:{version?:string|undefined;registry?:string|undefined;offline?:boolean}={}):Promise<MigrationPlan>{
 const {home}=deps,env=deps.env??process.env,root=deps.root.length>1?deps.root.replace(/\/+$/,''):deps.root;
 const installMethod=detectInstallMethod({...hostEditionProbe(env),installRoot:root});
 const warnings:string[]=[];
 if(installMethod==='npm')warnings.push('이미 npm 패키지 설치입니다 ('+root+'). 옮길 것이 없습니다.');
 if(installMethod==='container')warnings.push('Docker 이미지입니다 ('+root+'). npm 설치로 옮기지 않습니다 — 데이터는 /data 볼륨에 있고 업데이트는 이미지 교체입니다.');
 // Target version: explicit, else the stable dist-tag (read only), else unknown.
 let version=options.version??null,versionSource=options.version?'--version':'';
 if(!version&&!options.offline){
  try{const registry=await pickRegistry({explicit:options.registry,env});const settings=await readUpdateSettings(home);const target=resolveTarget(await fetchPackument(registry,PACKAGE_NAME,deps.fetch),{channel:settings.channel});version=target.version;versionSource=registry+' ('+channelDistTag[settings.channel]+' 태그)';}
  catch(error){versionSource='알 수 없음: '+(error instanceof Error?error.message:String(error)).split('\n')[0];}
 }
 const release=releaseRoot(home,version??'<version>',PACKAGE_NAME),current=currentLink(home);
 const definition=await serviceDefinition(home,env);
 const after=definition?.program?join(current,'scripts','agent-os.ts'):null;
 if(definition&&!definition.forHome)warnings.push('서비스 정의 '+definition.path+'는 다른 홈을 가리킵니다: 이 홈('+home+')의 이전에는 바꾸지 않습니다.');
 const cliPath=join(env.HOME??homedir(),'.local','bin','agentos');
 const cliNow=await readlink(cliPath).catch(()=>exists(cliPath).then(found=>found?'(일반 파일)':null));
 const processes:MigrationPlan['processes']=[];
 for(const name of ['supervisor','control','host-bridge']){
  const record=await readFile(join(home,'private',name+'-process.json'),'utf8').then(text=>JSON.parse(text) as {entry?:string},(error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')warnings.push(name+' 프로세스 기록을 읽지 못했습니다 ('+error.code+'): 실행 중인지 직접 확인하세요 (agentos status).');return null;});
  if(record)processes.push({name,entry:record.entry??null,fromThisCheckout:Boolean(record.entry?.startsWith(root))});
 }
 if(processes.length)warnings.push('실행 중인 서비스 기록이 있습니다 ('+processes.map(item=>item.name).join(', ')+'): 이전 전에 지금 설치('+root+')의 agentos down 으로 멈춰야 합니다. 기록의 경로가 바뀌기 때문입니다.');
 const realHome=await realpath(home).catch(()=>home);
 return {dryRun:true,home,from:{installMethod,root},
  to:{package:PACKAGE_NAME,version,versionSource:versionSource||'알 수 없음',release,current},
  service:{definition:definition?.path??null,kind:definition?.kind??null,forThisHome:definition?.forHome??false,program:definition?.program??null,after,backup:definition?definition.path+'.source.bak':null},
  cli:{path:cliPath,now:cliNow,after:'npm 전역 bin의 agentos (npm i -g '+PACKAGE_NAME+') → '+join(current,'bin','agentos.mjs')},
  processes,
  data:{unchanged:[join(realHome,'private')+' (설정·비밀·DB agent-os.db·로그)',join(realHome,'vault')+' 또는 config.json의 vault','library, artifacts, runtime, native-agent, vm 등 홈 아래 모든 데이터']},
  steps:[
   '1. 백업: tsx scripts/backup.ts create (지금 설치로) — 그리고 git 커밋/로컬 변경 기록',
   '2. npm i -g '+PACKAGE_NAME+(version?'@'+version:'')+' --ignore-scripts',
   '3. 지금 설치로 서비스 정지: '+root+'/scripts/bin/agentos down',
   '4. agentos setup --home '+home+' (이미 설정된 홈: 설정은 그대로, '+release+' 설치 + current 링크 + 네이티브 도우미)',
   ...definition?['5. 서비스 정의 백업('+definition.path+'.source.bak) 후 agentos service uninstall(지금 설치) → agentos service install(새 경로 '+(after??'')+')']:['5. (서비스 정의 없음) 필요하면 agentos service install'],
   '6. agentos up → agentos doctor (패키지 무결성·current·네이티브 도우미 확인) → agentos update status',
  ],
  rollback:['agentos down (패키지) → 서비스 정의를 .source.bak으로 되돌리거나 '+root+' 에서 pnpm agent-os install-service','current 링크와 releases/는 지워도 데이터에 영향 없음',root+' 체크아웃은 지우지 않으므로 '+root+'/scripts/bin/agentos up 으로 그대로 돌아감'],
  warnings};
}

export async function migrateCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const {values}=parseArgs({args:[...argv],strict:true,options:{'dry-run':{type:'boolean'},json:{type:'boolean'},home:{type:'string'},version:{type:'string'},registry:{type:'string'},offline:{type:'boolean'}}});
 if(!values['dry-run']){deps.io.err('이번 버전은 --dry-run만 합니다: agentos migrate-to-package --dry-run. 실제 이전은 docs/install.md "소스 설치에서 옮기기" 순서대로 하세요.');return 2;}
 const plan=await migrationPlan(deps,{version:values.version,registry:values.registry,offline:Boolean(values.offline)});
 if(values.json){deps.io.out(JSON.stringify(plan,null,2));return 0;}
 const lines=['[dry-run] 소스 → npm 패키지 이전 계획 (아무것도 바꾸지 않았습니다)','',
  '지금: '+(plan.from.installMethod==='source'?'소스 설치':plan.from.installMethod==='container'?'Docker 이미지':'npm 설치')+' '+plan.from.root,
  '패키지: '+plan.to.package+'@'+(plan.to.version??'?')+' ('+plan.to.versionSource+')',
  '코드 위치: '+plan.from.root+' → '+plan.to.release,
  'current 링크: '+plan.to.current+' → '+plan.to.release,
  '서비스 정의: '+(plan.service.definition?plan.service.definition+' ('+plan.service.kind+')\n  실행 파일: '+(plan.service.program??'?')+' → '+(plan.service.after??'?')+'\n  백업: '+plan.service.backup:'없음 (로그인 시 자동 시작이 등록되어 있지 않음)'),
  'agentos 명령: '+plan.cli.path+' (지금: '+(plan.cli.now??'없음')+') → '+plan.cli.after,
  '실행 중 서비스 기록: '+(plan.processes.length?plan.processes.map(item=>item.name+' '+(item.entry??'?')).join(' · '):'없음'),
  '그대로인 데이터: '+plan.data.unchanged.join(' · '),'',
  '순서:',...plan.steps.map(step=>'  '+step),'','되돌리기:',...plan.rollback.map(step=>'  - '+step),
  ...plan.warnings.length?['','주의:',...plan.warnings.map(item=>'  ! '+item)]:[]];
 deps.io.out(lines.join('\n'));
 return 0;
}
