import {afterEach,beforeEach,expect,it} from 'vitest';
import {lstat,mkdtemp,mkdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {retainedNativeHostState} from '../../scripts/backup.ts';

let home:string,privateDir:string;
beforeEach(async()=>{home=await realpath(await mkdtemp(join(tmpdir(),'aos-host-backup-')));privateDir=join(home,'private');await mkdir(privateDir);});
afterEach(async()=>{await rm(home,{recursive:true,force:true});});
it('does not require or create retired native directories for a host-only installation',async()=>{
 expect(await retainedNativeHostState(home,privateDir)).toBe(false);
 await expect(lstat(join(privateDir,'main-openclaw'))).rejects.toMatchObject({code:'ENOENT'});
 await expect(lstat(join(home,'main-workspace'))).rejects.toMatchObject({code:'ENOENT'});
});
it('refuses an incomplete historical pair instead of silently dropping native state',async()=>{
 await mkdir(join(privateDir,'main-openclaw'));
 await expect(retainedNativeHostState(home,privateDir)).rejects.toThrow();
 await mkdir(join(home,'main-workspace'));
 await expect(retainedNativeHostState(home,privateDir)).rejects.toMatchObject({code:'ENOENT'});
 await writeFile(join(privateDir,'main-openclaw','openclaw.json'),'{}');
 expect(await retainedNativeHostState(home,privateDir)).toBe(true);
});
it('refuses symlink-backed retired state even if both targets exist',async()=>{
 await mkdir(join(home,'outside'));await writeFile(join(home,'outside','openclaw.json'),'{}');
 await symlink(join(home,'outside'),join(privateDir,'main-openclaw'));await mkdir(join(home,'main-workspace'));
 await expect(retainedNativeHostState(home,privateDir)).rejects.toThrow();
});
it('archives the native agent transcripts when present, skips them when the feature was never used, and still refuses symlinks',async()=>{
 const {copyTreeIfPresent}=await import('../../scripts/backup.ts');
 const target=join(home,'backup');await mkdir(target);
 await copyTreeIfPresent(join(home,'native-agent'),join(target,'native-agent'));
 await expect(lstat(join(target,'native-agent'))).rejects.toMatchObject({code:'ENOENT'});
 await mkdir(join(home,'native-agent','sessions'),{recursive:true});await writeFile(join(home,'native-agent','sessions','a.json'),'[]');
 await copyTreeIfPresent(join(home,'native-agent'),join(target,'native-agent'));
 expect((await lstat(join(target,'native-agent','sessions','a.json'))).isFile()).toBe(true);
 await symlink(join(home,'outside'),join(home,'native-agent','sessions','link'));
 await expect(copyTreeIfPresent(join(home,'native-agent'),join(target,'again'))).rejects.toThrow(/Symlink backup is unsupported/);
});
