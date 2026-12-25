import {execFileSync} from 'node:child_process';
import {copyFile,mkdtemp,rm,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {copyGitIndex} from '../../apps/control/src/git-index-copy.ts';

it('a copied index still shows an edit of the same size made in the second of the commit',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'git-index-copy-'));
 try{
  const file=join(dir,'a.txt'),index=join(dir,'.git','index'),copy=join(dir,'.git','copy'),at=Math.floor(Date.now()/1000)-60;
  const git=(args:string[],env:Record<string,string>={})=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.com','-c','core.trustctime=false',...args],{cwd:dir,encoding:'utf8',env:{...process.env,...env}});
  git(['init','-q']);await writeFile(file,'one\ntwo\n');await utimes(file,at,at);git(['add','a.txt']);git(['commit','-qm','initial']);
  // The same size and time as the committed file, and an index as old as both.
  await writeFile(file,'one\nTWO\n');await utimes(file,at,at);await utimes(index,at,at);
  const seen=()=>git(['diff','--numstat','HEAD'],{GIT_INDEX_FILE:copy});
  await copyFile(index,copy);expect(seen()).toBe('');// what a plain copy loses
  await copyGitIndex(index,copy);expect(seen()).toContain('a.txt');
 }finally{await rm(dir,{recursive:true,force:true});}
});
