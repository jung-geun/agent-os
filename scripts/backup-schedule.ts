import {mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {loadConfig,defaultHome} from '../apps/control/src/config.ts';
import {createBackup} from './backup.ts';
import {backupName,checkExternalTarget,copyVerified,expandHome,pruneBackups,treeSize} from './backup-external.ts';

/*
 * The scheduled backup (the built-in 'backup' automation runs this as a command; it is off until the owner switches it on).
 * Settings arrive as environment variables set by the automation editor:
 *   AGENTOS_BACKUP_KEEP     backups to keep, per folder (default 7)
 *   AGENTOS_BACKUP_DIR      local folder, outside the AgentOS home and vault (default ~/AgentOS-Backups)
 *   AGENTOS_BACKUP_EXTERNAL optional second folder (external disk, iCloud Drive folder); must already exist and be writable
 * What a backup contains (secrets included or not) is decided by createBackup in scripts/backup.ts; this file adds nothing to it.
 */
export function readSettings(env:NodeJS.ProcessEnv){
 const keep=Number(env.AGENTOS_BACKUP_KEEP||7);
 if(!Number.isInteger(keep)||keep<1||keep>365)throw new Error('AGENTOS_BACKUP_KEEP은 1–365 사이의 정수여야 합니다.');
 const dir=resolve(expandHome(env.AGENTOS_BACKUP_DIR?.trim()||join(homedir(),'AgentOS-Backups')));
 const external=env.AGENTOS_BACKUP_EXTERNAL?.trim()?env.AGENTOS_BACKUP_EXTERNAL.trim():undefined;
 return {keep,dir,external};
}

export async function runScheduledBackup(env:NodeJS.ProcessEnv=process.env,now=new Date()){
 const settings=readSettings(env),config=await loadConfig(env.AGENT_OS_HOME?resolve(env.AGENT_OS_HOME):defaultHome());
 const forbidden=[config.home,config.vault];
 // The external folder is checked first so that a missing disk fails in a second instead of after a long backup.
 const externalDir=settings.external?await checkExternalTarget(settings.external,0,forbidden):undefined;
 await mkdir(settings.dir,{recursive:true,mode:0o700});
 const name=backupName(now),summary=await createBackup(config,join(settings.dir,name),false);
 const removedLocal=await pruneBackups(settings.dir,settings.keep);
 let external:{path:string;files:number;bytes:number;removed:string[]}|undefined;
 if(externalDir){
  const bytes=await treeSize(summary.path),checked=await checkExternalTarget(externalDir,bytes,forbidden);
  const copied=await copyVerified(summary.path,checked,name);
  external={...copied,removed:await pruneBackups(checked,settings.keep)};
 }
 return {name,path:summary.path,id:summary.id,keep:settings.keep,removedLocal,external};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)runScheduledBackup().then(result=>console.log(JSON.stringify(result,null,2)),error=>{console.error(error instanceof Error?error.message:'예약 백업에 실패했습니다.');process.exitCode=1;});
