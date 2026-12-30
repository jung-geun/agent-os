import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,open,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {openProcessPaths,procPaths} from '../../scripts/agentos-cli/process-paths.ts';

// Without lsof (minimal Linux installs) every release counted as in use, so `agentos update` refused a release it had already prepared.
describe('paths of running processes without lsof',()=>{
 let base='';
 beforeEach(async()=>{base=await realpath(await mkdtemp(join(tmpdir(),'process-paths-')));});
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

 it('reads cwd, executable, open and mapped files; drops sockets and the deleted mark; skips what it may not read',async()=>{
  const proc=join(base,'proc'),dir=join(proc,'12');
  await mkdir(join(dir,'fd'),{recursive:true});await mkdir(join(proc,'13'));await mkdir(join(proc,'sys'));
  await symlink('/rel/a',join(dir,'cwd'));await symlink('/rel/bin/node (deleted)',join(dir,'exe'));
  await symlink('/rel/log file',join(dir,'fd','1'));await symlink('socket:[99]',join(dir,'fd','2'));
  await writeFile(join(dir,'maps'),'7f00-7f01 r-xp 00000000 08:01 42                 /rel/lib/x y.node\n7f02-7f03 rw-p 00000000 00:00 0 \n7f04-7f05 rw-p 00000000 00:00 0   [heap]\n');
  expect((await procPaths(proc)).sort()).toEqual(['/rel/a','/rel/bin/node','/rel/lib/x y.node','/rel/log file']);
  await expect(procPaths(join(base,'none'))).rejects.toThrow(/ENOENT/);
 });

 it.runIf(process.platform==='linux')('finds a live process and its open file in the real /proc, and is what openProcessPaths uses or agrees with',async()=>{
  const cwd=join(base,'work'),file=join(base,'held');await mkdir(cwd);
  const handle=await open(file,'w'),child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd,stdio:'ignore'});
  try{
   await new Promise(done=>child.once('spawn',done));
   for(const paths of [await procPaths(),await openProcessPaths()])expect(paths).toEqual(expect.arrayContaining([cwd,file]));
  }finally{child.kill('SIGKILL');await handle.close();}
 });
});
