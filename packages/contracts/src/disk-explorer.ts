import {z} from 'zod';

/*
 * 파일 탐색기 · 디스크 탐색기 (apps/control/src/disk-explorer*.ts, apps/web/src/file-explorer.tsx, apps/web/src/disk-explorer.tsx).
 * Owner-only routes (agent-route-policy 'deny'): agents use exec. Paths are absolute; the server resolves them, refuses AgentOS private
 * state (listed, never entered or previewed) and moves to the macOS Trash only — nothing is ever deleted for good.
 *   GET    /api/fs/places          home, standard folders, AgentOS workspace, volumes (total · used · free)
 *   GET    /api/fs/list?path=&hidden=1&sort=name|size|kind|modified&order=asc|desc
 *   GET    /api/fs/preview?path=   text head, image (via /api/fs/raw), document text (read_document's reader), or why not
 *   GET    /api/fs/raw?path=       an image's bytes for the preview (images only, size-limited)
 *   POST   /api/fs/scan {path, force?}         start (or reuse) a size scan → {id, path}
 *   GET    /api/fs/scan/:id?path=&big=N        progress and the items of one folder inside the scan
 *   DELETE /api/fs/scan/:id                    cancel
 *   POST   /api/fs/trash {path}    move to the Trash (protected paths refused)
 *   POST   /api/fs/reveal {path}   show in Finder (macOS)
 */

export const fsLimits={
 listEntries:5000,previewTextBytes:64*1024,previewDocumentChars:4000,rawImageBytes:25*1024*1024,
 scanTimeMs:15*60_000,scanEntries:30_000_000,scanCacheMs:10*60_000,scanMaxRunning:2,scanMaxKept:12,
 bigFiles:200,folderFiles:400,
} as const;

export const FsEntryKind=z.enum(['dir','file','symlink','other']);
export type FsEntryKind=z.infer<typeof FsEntryKind>;

export interface FsEntry{
 name:string;path:string;kind:FsEntryKind;
 /** Apparent size in bytes for files and symlinks; null for folders (their size comes from a scan). */
 size:number|null;
 modified:number|null;hidden:boolean;
 /** A symlink's target text (never followed for size). */
 target?:string;
 /** AgentOS private state: shown, never entered or previewed. */
 protected?:boolean;
 /** Another volume is mounted here (a scan does not cross it). */
 mount?:boolean;
}
export interface FsListResponse{path:string;parent:string|null;entries:FsEntry[];truncated:boolean;total:number;hiddenCount:number}

export interface FsVolume{path:string;name:string;total:number;used:number;free:number;root:boolean}
export interface FsPlace{id:string;label:string;path:string;icon:'home'|'desktop'|'documents'|'downloads'|'workspace'|'disk'|'applications'}
export interface FsPlacesResponse{home:string;platform:string;canScanRoot:boolean;places:FsPlace[];volumes:FsVolume[]}

export type FsPreview=
 |{kind:'text';path:string;size:number;text:string;more:boolean;mime:string}
 |{kind:'image';path:string;size:number;url:string;mime:string}
 |{kind:'document';path:string;size:number;label:string;text:string;more:boolean}
 |{kind:'folder';path:string;entries:number}
 |{kind:'none';path:string;size:number|null;reason:string};

export const FsScanState=z.enum(['running','done','cancelled','limited','failed']);
export type FsScanState=z.infer<typeof FsScanState>;
/** What a scan item is, for the treemap's colours. */
export type FsCategory='folder'|'cache'|'app'|'media'|'document'|'code'|'archive'|'system'|'other';
export interface FsScanItem{
 name:string;path:string;kind:FsEntryKind;category:FsCategory;
 /** Allocated bytes counted so far (like du); final when done. */
 bytes:number;done:boolean;files:number;
 modified:number|null;
 /** Folders here that could not be read (permission). */
 denied?:number;
 mount?:boolean;protected?:boolean;
}
export interface FsScanResponse{
 id:string;root:string;path:string;state:FsScanState;startedAt:number;elapsedMs:number;
 /** The whole scan: bytes, files, folders, unreadable folders, mounts not crossed. */
 totals:{bytes:number;files:number;dirs:number;denied:number;mounts:number;entries:number};
 /** The folder asked for (path) inside the scan. */
 folder:{path:string;bytes:number;done:boolean;files:number;items:number};
 items:FsScanItem[];
 /** Files of this folder beyond what is listed (a folder with very many files). */
 otherFiles:{count:number;bytes:number};
 bigFiles:{path:string;name:string;bytes:number;modified:number|null;category:FsCategory}[];
 deniedPaths:string[];
 /** Why it stopped early (limited/failed). */
 reason?:string;
 /** Whether subfolders of `path` can be shown from this scan (otherwise open them with a new scan). */
 deeper:boolean;
}

export const FsPathInput=z.object({path:z.string().min(1).max(4096)}).strict();
export const FsScanInput=z.object({path:z.string().min(1).max(4096),force:z.boolean().optional()}).strict();
export const FsListQuery=z.object({path:z.string().min(1).max(4096).optional(),hidden:z.enum(['0','1']).optional(),sort:z.enum(['name','size','kind','modified']).optional(),order:z.enum(['asc','desc']).optional()});
export const FsScanQuery=z.object({path:z.string().min(1).max(4096).optional(),big:z.coerce.number().int().min(0).max(fsLimits.bigFiles).optional()});

const extensions:Readonly<Record<Exclude<FsCategory,'folder'|'system'|'other'>,readonly string[]>>={
 media:['jpg','jpeg','png','gif','heic','heif','webp','tif','tiff','raw','cr2','nef','dng','psd','svg','bmp','mov','mp4','m4v','mkv','avi','webm','mp3','m4a','aac','wav','flac','aiff','ogg','logicx','photoslibrary','fcpbundle'],
 document:['pdf','doc','docx','hwp','hwpx','pages','key','numbers','ppt','pptx','xls','xlsx','odt','ods','odp','md','txt','rtf','csv','epub'],
 archive:['zip','dmg','iso','tar','gz','tgz','bz2','xz','zst','7z','rar','pkg','xip','sparseimage','sparsebundle','img','vmdk','qcow2','vdi','ipsw'],
 code:['ts','tsx','js','mjs','cjs','json','py','rs','go','swift','c','h','cpp','java','kt','rb','sh','sql','db','sqlite','wasm','o','a','dylib','so','node','map','lock'],
 app:['app','framework','bundle','appex','plugin','kext'],
 cache:['cache','tmp','log','crash','ips'],
};
const extensionCategory=new Map<string,FsCategory>(Object.entries(extensions).flatMap(([category,list])=>list.map(ext=>[ext,category as FsCategory] as const)));
const cacheNames=/^(\.?caches?|tmp|temp|\.tmp|deriveddata|\.npm|\.pnpm-store|\.yarn|\.gradle|\.cargo|\.rustup|\.m2|\.cocoapods|logs?|\.trash|node_modules|__pycache__|\.next|\.turbo|build|dist|target)$/i;
const mediaNames=/^(movies|music|pictures|photos|videos|음악|사진|동영상)$/i;
const documentNames=/^(documents|desktop|downloads|문서|데스크탑|다운로드|icloud drive.*|mobile documents)$/i;
const codeNames=/^(code|src|source|projects|developer|repos|\.git|go|workspace|github)$/i;
const systemNames=/^(library|system|private|usr|bin|sbin|opt|etc|var|cores|dev|volumes|\.vol|\.?docker|containers|group containers|application support)$/i;
/** A treemap colour group for a name: by extension for files, by well-known names for folders (Caches, node_modules, Movies, *.app…). */
export function fsCategoryOf(name:string,kind:FsEntryKind):FsCategory{
 const dot=name.lastIndexOf('.'),ext=dot>0?name.slice(dot+1).toLowerCase():'';
 if(kind==='dir'){
  if(ext&&(extensions.app as readonly string[]).includes(ext)||/^applications$/i.test(name))return 'app';
  if(ext==='photoslibrary'||ext==='fcpbundle'||ext==='logicx'||mediaNames.test(name))return 'media';
  if(cacheNames.test(name))return 'cache';
  if(documentNames.test(name))return 'document';
  if(codeNames.test(name))return 'code';
  if(systemNames.test(name))return 'system';
  if(ext==='sparsebundle')return 'archive';
  return 'folder';
 }
 if(kind!=='file')return 'other';
 return extensionCategory.get(ext)??'other';
}
