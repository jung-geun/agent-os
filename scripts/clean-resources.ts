import {parseArgs} from 'node:util';
import {lstat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {Database} from '@agent-os/db';
import {loadConfig,defaultHome} from '../apps/control/src/config.ts';
import {controlDatabasePresent} from './services.ts';
import {SystemMemoryService} from '../apps/control/src/system-memory.ts';
import type {DiskCleanupPreview} from '../apps/control/src/system-memory-cleanup.ts';

export async function cleanResources(options:{home?:string;apply?:boolean;confirm?:(preview:DiskCleanupPreview)=>Promise<string>}={},platform:NodeJS.Platform=process.platform){
 // The npm content-cache cleanup and its native helper exist only on the macOS host; elsewhere report that nothing was done.
 if(platform==='linux')return {mode:'unsupported' as const,platform,note:'Resource cleanup runs only on the macOS installation host (npm content cache helper .build/metrics/cache-cleanup). Nothing was read or changed on this Linux host.'};
 if(platform!=='darwin')throw Error('This cleanup operates only on its macOS installation host');
 const config=await loadConfig(options.home??defaultHome()),privateInfo=await lstat(config.privateDir);
 if(!privateInfo.isDirectory()||privateInfo.isSymbolicLink()||privateInfo.uid!==process.getuid?.())throw Error('Installation owner is required');
 if(!await controlDatabasePresent(config))throw Error('Control database is absent; run up once before cleanup');
 const db=new Database(config.databasePath),service=new SystemMemoryService({db,privateDir:config.privateDir});
 try{
  const preview=await service.diskPreview();
  if(!options.apply)return {mode:'dry-run',preview,note:'No memory or disk mutation. Apply requires interactive confirmation of this exact preview; filesystem sync and privileged purge remain separate explicit owner UI actions.'};
  if(!preview.selectedFiles)return {mode:'apply',state:'no_candidates',preview};
  if(!options.confirm||await options.confirm(preview)!=='DELETE_SELECTED_MAC_CACHE '+preview.id)throw Error('Exact preview confirmation is required; no action started');
  await service.start({action:'cleanup',previewId:preview.id,confirmation:'DELETE_SELECTED_MAC_CACHE'});
  const status=await service.close();
  return {mode:'apply',preview,operation:status.operation,note:'No broad npm clean, pnpm prune, Docker prune, APFS snapshot removal, backup deletion, sudoers change or memory-admission bypass was performed.'};
 }finally{await service.close();await db.close();}
}
/** Keep the JSON receipt even when a settled host operation did not succeed. */
export function reportCleanupReceipt(result:{mode:string;state?:string;operation?:{state:string}|null},output:(text:string)=>void=console.log):number{
 output(JSON.stringify(result,null,2));
 return result.mode==='apply'&&result.state!=='no_candidates'&&result.operation?.state!=='completed'?1:0;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const {values}=parseArgs({args:process.argv.slice(2),options:{home:{type:'string'},apply:{type:'boolean'},help:{type:'boolean'}},strict:true,allowPositionals:false});
 if(values.help)console.log('node --import tsx scripts/clean-resources.ts [--home AGENTOS_HOME] [--apply]\nDefault: read-only finite old npm content-cache preview. --apply requires a TTY and typed preview-specific confirmation. No whole-cache clean, pnpm prune, Docker prune, model/user-file/backup/snapshot deletion or privileged purge.');
 else try{
  if(values.apply&&!process.stdin.isTTY)throw Error('Apply requires an interactive owner terminal; use the owner UI for remote confirmation');
  const result=await cleanResources({home:values.home,apply:values.apply,confirm:async preview=>{
   console.log(JSON.stringify(preview,null,2));const terminal=createInterface({input:process.stdin,output:process.stdout});
   try{return await terminal.question('Delete only these selected cache files? Type DELETE_SELECTED_MAC_CACHE '+preview.id+': ');}finally{terminal.close();}
  }});
  process.exitCode=reportCleanupReceipt(result);
 }catch(error){console.error(error instanceof Error?error.message:'Resource cleanup failed');process.exitCode=1;}
}
