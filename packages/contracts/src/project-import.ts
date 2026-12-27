import {z} from 'zod';

/*
 * Project file import (docs/project-import.md): the browser sends the files of a folder the owner picked on their own computer, with
 * paths relative to that folder. Nothing appears in a project before the commit, nothing is kept in step afterwards and nothing in
 * the copy is run.
 *
 * Pure data, schemas and decisions shared by Control (project-imports.ts) and the browser (apps/web/src/project-import.ts): the
 * preview the owner sees is computed with the same `planProjectImport` the server enforces. No Node or DOM API here.
 */

const KiB=1024,MiB=1024*KiB,GiB=1024*MiB;

export const projectImportLimits={
 /** Files kept by one import, and entries one manifest may list before the rules. */
 maxFiles:10_000,maxManifestEntries:20_000,
 maxTotalBytes:GiB,maxFileBytes:256*MiB,
 maxPathChars:1024,maxSegmentBytes:255,maxDepth:32,nameMax:255,
 /** The manifest request body (JSON). */
 manifestBodyBytes:8*MiB,
 /** One part of a file, and one request of parts: file bytes before base64. */
 chunkBytes:512*KiB,batchItems:200,batchBytes:2*MiB,batchBodyBytes:3*MiB+256*KiB,
 /** Unfinished imports at once; when all places are taken, one that was quiet for evictMs makes room. */
 maxActive:4,evictMs:2*60_000,
 /** An unfinished import nothing was sent to for this long is removed, and none lives longer than maxAgeMs. */
 idleMs:30*60_000,maxAgeMs:6*3600_000,
 /** How long the record of a finished import is kept (a browser that lost the last answer reads it). */
 keepRecordMs:24*3600_000,
 /** Free space that must remain on the disk after the import. */
 reserveFreeBytes:GiB,
 /** Leading bytes of each file looked at for a private key; the first part of a file holds at least these (or the whole file). */
 sniffBytes:8*KiB,
 /** Paths listed in a response (dropped, rejected, missing); the counts are always complete. */
 maxReported:50,
} as const;

export interface ProjectImportQuota{maxFiles:number;maxTotalBytes:number;maxFileBytes:number}
/** What one import may hold. Only the owner imports. */
export const projectImportQuota:Readonly<ProjectImportQuota>={maxFiles:projectImportLimits.maxFiles,maxTotalBytes:projectImportLimits.maxTotalBytes,maxFileBytes:projectImportLimits.maxFileBytes};

/**
 * What the user may switch on in the preview. Secrets, system files and version-control metadata have no switch: a `.git/config`
 * alone can make a plain `git status` run a command (core.fsmonitor, core.sshCommand) and often holds a token in a remote's URL.
 */
export const ProjectImportOptions=z.object({
 /** Installed dependencies (node_modules, .venv, Pods, …). */
 includeDependencies:z.boolean().default(false),
 /** Build output and tool caches (dist, build, target, .next, __pycache__, …). */
 includeBuild:z.boolean().default(false),
}).strict();
export type ProjectImportOptions=z.infer<typeof ProjectImportOptions>;

/** Why an entry is left out without failing the import. `refused`: an entry with a problem below that the user agreed to leave out. */
export const ProjectImportExclusion=z.enum(['secret','secret-content','vcs','dependency','build','system','refused']);
export type ProjectImportExclusion=z.infer<typeof ProjectImportExclusion>;
/** Why an entry makes the whole manifest unacceptable to the server. */
export const ProjectImportProblem=z.enum(['not-a-file','empty','absolute','traversal','control','backslash','segment','reserved','too-long','too-deep','collision','too-big']);
export type ProjectImportProblem=z.infer<typeof ProjectImportProblem>;

export const projectImportExclusionWords:Readonly<Record<ProjectImportExclusion,string>>={
 secret:'비밀 정보로 보이는 파일(이름 기준)',
 'secret-content':'개인 키가 들어 있는 파일(내용 기준)',
 vcs:'버전 관리 메타데이터(.git 등)',
 dependency:'설치된 의존성',
 build:'빌드 결과·캐시',
 system:'운영체제 보조 파일',
 refused:'가져올 수 없어 사용자가 뺀 항목',
};
export const projectImportProblemWords:Readonly<Record<ProjectImportProblem,string>>={
 'not-a-file':'일반 파일이 아님(심볼릭 링크·폴더·장치)',
 empty:'빈 경로 또는 빈 경로 조각',
 absolute:'절대 경로',
 traversal:'상위 폴더(. 또는 ..) 참조',
 control:'제어 문자나 글자 방향을 바꾸는 문자가 들어간 이름',
 backslash:'역슬래시가 들어간 이름',
 segment:'너무 길거나 공백·마침표로 끝나는 이름',
 reserved:'운영체제가 예약한 이름(CON, NUL, AUX, COM1 등)',
 'too-long':'너무 긴 경로',
 'too-deep':'너무 깊은 폴더',
 collision:'대소문자나 유니코드 표기만 다르거나 파일과 폴더가 겹치는 경로',
 'too-big':'파일 하나의 크기 한도 초과',
};

const utf8Length=(text:string)=>{let n=0;for(const ch of text){const c=ch.codePointAt(0)!;n+=c<0x80?1:c<0x800?2:c<0x10000?3:4;}return n;};

/**
 * The key two names share when a file system that ignores case, Unicode form or invisible characters would treat them as one.
 * Wider than any one file system on purpose (NFKC, full upper case first so that ß and ss meet).
 */
export const importPathKey=(path:string):string=>/^[\x20-\x7e]*$/.test(path)?path.toLowerCase()
 :path.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu,'').toUpperCase().toLowerCase().normalize('NFKC');

/** Device names Windows reserves in every folder, with or without an extension. */
const reservedName=(key:string)=>/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9])(?: *\..*)?$/.test(key);

export type ProjectImportPathCheck={ok:true;path:string}|{ok:false;problem:ProjectImportProblem};
/**
 * A relative path as sent by the client, checked and normalised (NFC, `/` separators). Refused: an absolute path or drive, `.`/`..`,
 * an empty segment (leading, trailing or doubled slash), a control, bidirectional or half character, a backslash (a separator on the
 * client's Windows, a surprise on the server otherwise), a reserved device name, a segment that is too long or ends in a space or a
 * dot, too long or too deep a path.
 */
export function checkImportPath(raw:unknown):ProjectImportPathCheck{
 if(typeof raw!=='string'||!raw.length)return {ok:false,problem:'empty'};
 if(/[\0-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|[\ud800-\udfff]/u.test(raw))return {ok:false,problem:'control'};
 if(raw.startsWith('/')||raw.startsWith('\\')||/^[A-Za-z]:/.test(raw))return {ok:false,problem:'absolute'};
 if(raw.includes('\\'))return {ok:false,problem:'backslash'};
 const path=raw.normalize('NFC'),parts=path.split('/');
 // Every segment is looked at for `..` before anything else is said about the path.
 if(parts.some(part=>part==='.'||part==='..'))return {ok:false,problem:'traversal'};
 if(parts.some(part=>!part))return {ok:false,problem:'empty'};
 if(path.length>projectImportLimits.maxPathChars)return {ok:false,problem:'too-long'};
 if(parts.length>projectImportLimits.maxDepth)return {ok:false,problem:'too-deep'};
 for(const part of parts){
  if(utf8Length(part)>projectImportLimits.maxSegmentBytes||/[ .]$/.test(part))return {ok:false,problem:'segment'};
  if(reservedName(importPathKey(part)))return {ok:false,problem:'reserved'};
 }
 return {ok:true,path};
}

/** Folders whose whole content is secret wherever they are. */
const secretDirs=new Set(['.ssh','.gnupg','.aws','.azure','.kube','.gcloud','.password-store']);
const secretNames=new Set(['.envrc','.npmrc','.yarnrc.yml','.pypirc','.netrc','_netrc','.htpasswd','.pgpass','.my.cnf','.boto','.s3cfg','.vault-token','.dockercfg',
 '.git-credentials','credentials','credentials.json','client_secret.json','terraform.tfstate.backup']);
const secretSuffixes=['.pem','.key','.p8','.p12','.pfx','.jks','.keystore','.kdbx','.ppk','.tfstate','.tfvars','.tfvars.json'];
const examples=new Set(['example','sample','template','dist','defaults']);
const vcsNames=new Set(['.git','.hg','.svn','.jj','.bzr','git~1']);
const dependencyDirs=new Set(['node_modules','bower_components','jspm_packages','.pnpm-store','.venv','venv','site-packages','pods','.bundle','.terraform']);
const buildDirs=new Set(['dist','build','out','target','coverage','.output','.build','deriveddata','.next','.nuxt','.svelte-kit','.angular','.vercel','.turbo','.parcel-cache','.cache','.gradle',
 '__pycache__','.tox','.nox','.mypy_cache','.pytest_cache','.ruff_cache','.nyc_output','htmlcov']);
const systemNames=new Set(['.ds_store','thumbs.db','desktop.ini','.spotlight-v100','.trashes','.fseventsd','__macosx']);

function secretFile(name:string,parent:string|undefined):boolean{
 if(secretNames.has(name)||secretSuffixes.some(suffix=>name.endsWith(suffix)&&name.length>suffix.length))return true;
 // .env, .env.local, .env-prod, prod.env; not .env.example or example.env.
 if(name==='.env'||/^\.env[._-]/.test(name)&&!examples.has(name.slice(5)))return true;
 if(name.endsWith('.env')&&!examples.has(name.slice(0,-4).replace(/^.*\./,'')))return true;
 if(/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:[._-].*)?$/.test(name)&&!name.endsWith('.pub'))return true;
 if(/^secrets?\.(?:json|ya?ml|toml|ini|txt)$/.test(name)||/^(?:service[-_]?account|.*firebase-adminsdk).*\.json$/.test(name))return true;
 return name==='config.json'&&parent==='.docker'||name==='auth.json'&&parent==='.codex'||name==='hosts.yml'&&parent==='gh';
}

/** What is left out and where: `root` is the outermost folder (or the file itself) the rule took, so a preview can say `node_modules` once. */
export interface ProjectImportLeftOut{reason:ProjectImportExclusion;root:string;folder:boolean}
/**
 * Whether a relative path is left out of an import, or null when it is kept. Secrets, system files and version-control metadata always
 * are; installed dependencies and build output unless the option says otherwise. Names are compared as importPathKey does.
 */
export function importLeftOut(path:string,options:Partial<ProjectImportOptions>={}):ProjectImportLeftOut|null{
 const raw=path.split('/'),parts=raw.map(importPathKey),last=parts.length-1,name=parts[last]!;
 const at=(reason:ProjectImportExclusion,index:number):ProjectImportLeftOut=>({reason,root:raw.slice(0,index+1).join('/'),folder:index<last});
 for(let i=0;i<=last;i++){
  const part=parts[i]!,folder=i<last,next=parts[i+1];
  if(vcsNames.has(part)&&(folder||part.startsWith('.')))return at('vcs',i);
  if(secretDirs.has(part)&&folder)return at('secret',i);
  if(systemNames.has(part))return at('system',i);
  if(!folder)continue;
  if(!options.includeDependencies){
   if(dependencyDirs.has(part))return at('dependency',i);
   if(i+1<last&&(part==='vendor'&&next==='bundle'||part==='.yarn'&&next==='cache'))return at('dependency',i+1);
  }
  if(!options.includeBuild&&buildDirs.has(part))return at('build',i);
 }
 if(secretFile(name,parts[last-1]))return at('secret',last);
 return name.startsWith('._')?at('system',last):null;
}
export const importExclusion=(path:string,options:Partial<ProjectImportOptions>={}):ProjectImportExclusion|null=>importLeftOut(path,options)?.reason??null;

/** Whether the first bytes of a file hold a private key (PEM, OpenSSH, PGP), whatever the file is called. */
export function looksLikePrivateKey(head:Uint8Array):boolean{
 let text='';
 const end=Math.min(head.length,projectImportLimits.sniffBytes);
 for(let i=0;i<end;i++)text+=String.fromCharCode(head[i]!);
 return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(text)||/^PuTTY-User-Key-File-/m.test(text);
}

export const ProjectImportEntryKind=z.enum(['file','directory','symlink','other']);
/** One selected file: its path relative to the picked folder and its size. A browser can only send `file`; any other kind is refused. */
export const ProjectImportEntry=z.object({path:z.string().max(4096),size:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),kind:ProjectImportEntryKind.default('file')}).strict();
export type ProjectImportEntry=z.infer<typeof ProjectImportEntry>;

export interface ProjectImportPlan{
 /** Kept files, in manifest order; `index` is the position in the manifest that was planned. */
 accepted:{index:number;path:string;size:number}[];
 /** Left out by a rule (not an error). */
 dropped:({index:number;path:string}&ProjectImportLeftOut)[];
 /** Unsafe or impossible entries: the server refuses a manifest that has any. */
 rejected:{index:number;path:string;problem:ProjectImportProblem}[];
 files:number;bytes:number;
 droppedBy:Record<ProjectImportExclusion,number>;
 /** Over the limits (the server refuses). */
 over:{files:boolean;bytes:boolean};
 quota:ProjectImportQuota;
}
export const noneLeftOut=():Record<ProjectImportExclusion,number>=>({secret:0,'secret-content':0,vcs:0,dependency:0,build:0,system:0,refused:0});

/**
 * Sorts a manifest into kept, left out and refused entries and measures it against the limits. The browser shows this as the preview;
 * Control runs it again on what arrives and trusts nothing else.
 */
export function planProjectImport(entries:readonly {path:string;size:number;kind?:string|undefined}[],options:Partial<ProjectImportOptions>={},quota:ProjectImportQuota=projectImportQuota):ProjectImportPlan{
 const plan:ProjectImportPlan={accepted:[],dropped:[],rejected:[],files:0,bytes:0,droppedBy:noneLeftOut(),over:{files:false,bytes:false},quota};
 const fileKeys=new Set<string>(),dirSpelling=new Map<string,string>();
 entries.forEach((entry,index)=>{
  const shown=typeof entry.path==='string'?entry.path.slice(0,200):'';
  const drop=(path:string,left:ProjectImportLeftOut)=>{plan.dropped.push({index,path,...left});plan.droppedBy[left.reason]++;};
  if((entry.kind??'file')!=='file'){plan.rejected.push({index,path:shown,problem:'not-a-file'});return;}
  const checked=checkImportPath(entry.path);
  if(!checked.ok){
   // An awkward but harmless name inside node_modules and the like is left out with it.
   const left=['segment','reserved','too-long','too-deep'].includes(checked.problem)?importLeftOut(entry.path.normalize('NFC'),options):null;
   if(left)drop(shown,left);else plan.rejected.push({index,path:shown,problem:checked.problem});
   return;
  }
  const path=checked.path,left=importLeftOut(path,options);
  if(left){drop(path,left);return;}
  if(!Number.isSafeInteger(entry.size)||entry.size<0||entry.size>quota.maxFileBytes){plan.rejected.push({index,path,problem:'too-big'});return;}
  // One spelling per folder and per file: a second spelling, or a file where a folder is, would merge or overwrite on the server.
  const parts=path.split('/'),key=importPathKey(path),dirs:[string,string][]=[];
  let clash=fileKeys.has(key)||dirSpelling.has(key);
  for(let i=1;i<parts.length&&!clash;i++){
   const dir=parts.slice(0,i).join('/'),dirKey=importPathKey(dir),known=dirSpelling.get(dirKey);
   if(fileKeys.has(dirKey)||known!==undefined&&known!==dir)clash=true;else dirs.push([dirKey,dir]);
  }
  if(clash){plan.rejected.push({index,path,problem:'collision'});return;}
  for(const [dirKey,dir] of dirs)dirSpelling.set(dirKey,dir);
  fileKeys.add(key);
  plan.accepted.push({index,path,size:entry.size});plan.files++;plan.bytes+=entry.size;
 });
 plan.over={files:plan.files>quota.maxFiles,bytes:plan.bytes>quota.maxTotalBytes};
 return plan;
}

/** A folder name for the managed copy: letters, digits, `.`, `_`, `-` of the project name (NFC), never hidden; `project` when nothing is left. */
export function importDirName(name:string):string{
 const base=[...name.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu,'-').replace(/^[-.]+|[-.]+$/g,'')].slice(0,60).join('').replace(/[-.]+$/,'');
 return !base?'project':reservedName(importPathKey(base))?'project-'+base:base;
}

const count=z.number().int().nonnegative();
const LeftOutCounts=z.object({secret:count,'secret-content':count,vcs:count,dependency:count,build:count,system:count,refused:count});

/** What a commit does with files that are already in the project: refuse and say so (default), keep them, or replace them. */
export const ProjectImportOnConflict=z.enum(['refuse','skip','overwrite']);
export type ProjectImportOnConflict=z.infer<typeof ProjectImportOnConflict>;

/**
 * POST /api/project-imports. Without `projectId` the import becomes a new folder named after `name`; with it, the folder `name`
 * inside that project's work folder. The client sends the kept files only and `leftOut` as counts, so the names of secrets never
 * leave the owner's computer; listed entries the rules leave out are dropped and added to those counts.
 */
export const ProjectImportCreate=z.object({
 name:z.string().trim().min(1).max(projectImportLimits.nameMax).refine(value=>!/[\0-\x1f\x7f]/.test(value),'이름에 제어 문자를 쓸 수 없습니다.'),
 projectId:z.uuid().optional(),
 options:ProjectImportOptions.default({includeDependencies:false,includeBuild:false}),
 files:z.array(ProjectImportEntry).min(1).max(projectImportLimits.maxManifestEntries),
 leftOut:LeftOutCounts.partial().strict().default({}),
}).strict();
export type ProjectImportCreate=z.input<typeof ProjectImportCreate>;

/**
 * POST /api/project-imports/:id/files: parts of files, base64. `index` is the file's position in the import's `files` list (the
 * create response), `offset` must be exactly what the server already has of that file: parts of one file arrive in order.
 */
export const ProjectImportBatch=z.object({items:z.array(z.object({index:count,offset:count,
 data:z.string().max(Math.ceil(projectImportLimits.chunkBytes/3)*4)}).strict()).min(1).max(projectImportLimits.batchItems)}).strict();
export type ProjectImportBatch=z.infer<typeof ProjectImportBatch>;
export const ProjectImportCommit=z.object({onConflict:ProjectImportOnConflict.default('refuse')}).strict();

/** What a finished import left: `path` is the folder that holds the files. */
export const ProjectImportResult=z.object({path:z.string(),projectId:z.string().nullable(),
 /** Files put there, those of them that replaced one, and those left behind because one was there. */
 written:count,replaced:count,skipped:count,bytes:count,dropped:LeftOutCounts});
export type ProjectImportResult=z.infer<typeof ProjectImportResult>;

export const ProjectImportStatus=z.object({
 id:z.uuid(),name:z.string(),state:z.enum(['receiving','committing','committed']),
 /** When an unfinished import is removed if nothing more arrives; null once it is finished. */
 expiresAt:z.string().nullable(),
 files:z.object({expected:count,complete:count}),bytes:z.object({expected:count,received:count}),
 dropped:LeftOutCounts,result:ProjectImportResult.nullable(),
});
export type ProjectImportStatus=z.infer<typeof ProjectImportStatus>;

/** The create response: the kept files in upload order (`index` in a batch is the position in this list) and the files already there. */
export const ProjectImportCreated=z.object({import:ProjectImportStatus,files:z.array(z.object({path:z.string(),size:count})),
 conflicts:z.object({count,sample:z.array(z.string())})});
export type ProjectImportCreated=z.infer<typeof ProjectImportCreated>;
/** GET /api/project-imports/:id/files: how much of each file the server has, in the same order; where an interrupted upload goes on. */
export const ProjectImportProgress=z.object({files:z.array(z.object({path:z.string(),size:count,received:count,dropped:ProjectImportExclusion.nullable()}))});
export type ProjectImportProgress=z.infer<typeof ProjectImportProgress>;
/** The batch response: per part what the server now has of that file; `dropped` when its content turned out to be a private key. */
export const ProjectImportBatchResult=z.object({
 items:z.array(z.object({index:count,received:count,complete:z.boolean(),dropped:ProjectImportExclusion.nullable()})),
 files:z.object({expected:count,complete:count}),bytes:z.object({expected:count,received:count}),
});
export type ProjectImportBatchResult=z.infer<typeof ProjectImportBatchResult>;

/** The HTTP surface (project-import-routes.ts): the owner's own session; changes also need the CSRF header. */
export const projectImportRoutes={
 create:'/api/project-imports',
 one:(id:string)=>'/api/project-imports/'+encodeURIComponent(id),
 files:(id:string)=>'/api/project-imports/'+encodeURIComponent(id)+'/files',
 commit:(id:string)=>'/api/project-imports/'+encodeURIComponent(id)+'/commit',
} as const;
