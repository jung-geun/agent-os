import {chmod,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {backupName,checkExternalTarget,copyVerified,pruneBackups,treeSize} from '../../scripts/backup-external.ts';
import {readSettings} from '../../scripts/backup-schedule.ts';
import {builtinAutomations} from '../../apps/control/src/automation.ts';
import {AutomationInput} from '@agent-os/contracts/automation';
import {backupSettingsOf} from '../../apps/web/src/automation-model.ts';

let root='';
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'backup-schedule-'));});
afterEach(async()=>{await chmod(root,0o700).catch(()=>undefined);await rm(root,{recursive:true,force:true});});

async function fakeBackup(parent:string,name:string,extra=''){
 const dir=join(parent,name);await mkdir(join(dir,'private'),{recursive:true});
 await writeFile(join(dir,'manifest.json'),'{"id":"'+name+'"}');await writeFile(join(dir,'private','a.bin'),Buffer.alloc(10_000,7));await writeFile(join(dir,'note.txt'),extra||'x');
 return dir;
}

describe('external copy',()=>{
 it('copies a backup and verifies every file, leaving no partial folder',async()=>{
  const source=await fakeBackup(root,'agentos-backup-20250101T030000Z'),target=join(root,'disk');await mkdir(target);
  const result=await copyVerified(source,target,'agentos-backup-20250101T030000Z');
  expect(result.files).toBe(3);expect(result.bytes).toBe(await treeSize(source));
  expect(await readFile(join(result.path,'private','a.bin'))).toEqual(Buffer.alloc(10_000,7));
  expect((await readdir(target)).filter(name=>name.startsWith('.partial'))).toEqual([]);
  await expect(copyVerified(source,target,'agentos-backup-20250101T030000Z')).rejects.toThrow(/이미/);
 });
 it('removes the partial copy and refuses symlinks',async()=>{
  const source=await fakeBackup(root,'agentos-backup-20250102T030000Z'),target=join(root,'disk');await mkdir(target);
  await symlink('/etc/hosts',join(source,'link'));
  await expect(copyVerified(source,target,'x')).rejects.toThrow(/Symlink/);
  expect(await readdir(target)).toEqual([]);
 });
 it('checks the external folder: exists, is a folder, writable, enough space, outside the AgentOS home',async()=>{
  const disk=join(root,'disk');
  await expect(checkExternalTarget(disk,0)).rejects.toThrow(/없습니다/); // an unplugged disk is never created
  await mkdir(disk);
  await expect(checkExternalTarget('relative/path',0)).rejects.toThrow(/절대/);
  expect(await checkExternalTarget(disk,1024)).toContain('disk');
  expect(await readdir(disk)).toEqual([]); // the write probe is removed
  await expect(checkExternalTarget(disk,Number.MAX_SAFE_INTEGER/2)).rejects.toThrow(/공간/);
  await expect(checkExternalTarget(disk,0,[root])).rejects.toThrow(/겹칩니다/);
  await writeFile(join(root,'file'),'x');
  await expect(checkExternalTarget(join(root,'file'),0)).rejects.toThrow(/폴더가 아닙니다/);
  if(process.getuid?.()!==0){await chmod(disk,0o500);await expect(checkExternalTarget(disk,0)).rejects.toThrow(/쓸 수 없습니다/);await chmod(disk,0o700);}
 });
});

describe('retention',()=>{
 it('keeps the newest N backups made by this feature and nothing else',async()=>{
  const names=['20250101T030000Z','20250102T030000Z','20250103T030000Z','20250104T030000Z'].map(stamp=>'agentos-backup-'+stamp);
  for(const name of names)await fakeBackup(root,name);
  await mkdir(join(root,'agentos-backup-20240101T000000Z')); // no manifest: not ours to delete
  await mkdir(join(root,'photos'));await writeFile(join(root,'agentos-backup-20230101T000000Z'),'a file');
  expect(await pruneBackups(root,2)).toEqual([names[1],names[0]]);
  expect((await readdir(root)).sort()).toEqual(['agentos-backup-20230101T000000Z','agentos-backup-20240101T000000Z',names[2],names[3],'photos'].sort());
  await expect(pruneBackups(root,0)).rejects.toThrow();
  expect(backupName(new Date('2025-03-04T05:06:07.890Z'))).toBe('agentos-backup-20250304T050607Z');
 });
});

describe('scheduled backup settings',()=>{
 it('is a built-in automation that is off by default and whose settings round-trip through the editor model',()=>{
  const item=builtinAutomations('/live','Asia/Seoul','2025-01-01T00:00:00Z').find(entry=>entry.builtin==='backup')!;
  expect(item.enabled).toBe(false);expect(AutomationInput.safeParse({name:item.name,trigger:item.trigger,action:item.action}).success).toBe(true);
  expect(backupSettingsOf(item)).toMatchObject({backupFreq:'daily',backupTime:'03:00',backupKeep:'7',backupDir:'',backupExternal:''});
  const weekly={trigger:{...item.trigger,expr:'30 4 * * 6'},action:{...item.action,env:{AGENTOS_BACKUP_KEEP:'3',AGENTOS_BACKUP_DIR:'/Volumes/A',AGENTOS_BACKUP_EXTERNAL:'/Volumes/B'}}} as unknown as typeof item;
  expect(backupSettingsOf(weekly)).toEqual({backupFreq:'weekly',backupTime:'04:30',backupDay:'6',backupKeep:'3',backupDir:'/Volumes/A',backupExternal:'/Volumes/B'});
 });
 it('reads and validates the environment',()=>{
  expect(readSettings({})).toMatchObject({keep:7,external:undefined});
  expect(readSettings({AGENTOS_BACKUP_KEEP:'3',AGENTOS_BACKUP_DIR:'/tmp/b',AGENTOS_BACKUP_EXTERNAL:' /Volumes/X '})).toEqual({keep:3,dir:'/tmp/b',external:'/Volumes/X'});
  expect(()=>readSettings({AGENTOS_BACKUP_KEEP:'0'})).toThrow();
  expect(()=>readSettings({AGENTOS_BACKUP_KEEP:'x'})).toThrow();
 });
});
